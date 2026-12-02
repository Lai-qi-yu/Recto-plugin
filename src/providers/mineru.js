"use strict";

// MinerU PDF-to-Markdown provider.
//
// Uses the documented batch flow:
//   POST /api/v4/file-urls/batch  -> batch_id + upload URLs
//   PUT  <upload URL>             -> upload the PDF (auto-submits)
//   GET  /api/v4/extract-results/batch/{batch_id} -> state + full_zip_url
//   GET  <full_zip_url>           -> full.md + images

const fs = require("fs");
const { nodePath, crypto } = require("../runtime.js");
const { normalizeMineruConfig } = require("./index.js");
const { requestJson, requestBuffer } = require("./http.js");
const { readZipEntries, readZipEntryData, sha256 } = require("./zip.js");

const DONE_STATES = new Set(["done"]);
const FAILED_STATES = new Set(["failed"]);
const IMAGE_EXTENSION_PATTERN = /\.(png|jpe?g|gif|webp|bmp|svg)$/i;

function sleep(ms, signal) {
	return new Promise((resolve, reject) => {
		if (signal && signal.aborted) { reject(new Error("Request cancelled")); return; }
		const timer = setTimeout(resolve, Math.max(0, Number(ms) || 0));
		if (signal) signal.addEventListener("abort", () => { clearTimeout(timer); reject(new Error("Request cancelled")); }, { once: true });
	});
}

function mineruError(payload, fallback) {
	const message = payload && (payload.msg || payload.message || payload.error || payload.data);
	return new Error(typeof message === "string" && message.trim() ? message.trim() : fallback);
}

function assertMineruSuccess(payload, label) {
	if (!payload || typeof payload !== "object") throw new Error(`${label}: empty response`);
	const code = payload.code;
	if (code !== undefined && code !== null && String(code) !== "0") throw mineruError(payload, `${label} failed with code ${code}`);
	return payload.data || {};
}

function suggestedStemFromMarkdown(markdown, fileName) {
	const title = String(markdown || "").split(/\r?\n/).map(line => line.trim())
		.find(line => /^#\s+\S/.test(line));
	if (title) return title.replace(/^#\s+/, "").replace(/[*_`]/g, "").trim();
	return nodePath.basename(String(fileName || "paper.pdf"), nodePath.extname(String(fileName || ""))) || "paper";
}

async function submitBatch(config, fileName, dataId, signal) {
	const url = `${config.baseUrl}/api/v4/file-urls/batch`;
	const body = {
		files: [{ name: fileName, data_id: dataId, is_ocr: config.ocr }],
		model_version: config.modelVersion,
		language: config.language,
		enable_formula: config.formula,
		enable_table: config.table,
	};
	const response = await requestJson(url, {
		method: "POST",
		label: "MinerU batch submission",
		headers: {
			"Authorization": `Bearer ${config.apiKey}`,
			"Content-Type": "application/json",
			"Accept": "application/json",
		},
		body: JSON.stringify(body),
		timeoutMs: 60000,
		signal,
	});
	const data = assertMineruSuccess(response.data, "MinerU batch submission");
	const batchId = String(data.batch_id || "").trim();
	const uploadUrls = Array.isArray(data.file_urls) ? data.file_urls : [];
	if (!batchId || !uploadUrls.length) throw new Error("MinerU did not return a batch id or upload URL");
	return { batchId, uploadUrl: String(uploadUrls[0] || "") };
}

async function uploadPdf(uploadUrl, bytes, signal) {
	if (!uploadUrl) throw new Error("MinerU upload URL is empty");
	const response = await requestBuffer(uploadUrl, {
		method: "PUT",
		headers: { "Content-Length": String(bytes.length) },
		body: bytes,
		timeoutMs: 180000,
		signal,
	});
	if (response.status < 200 || response.status >= 300) {
		throw new Error(`MinerU PDF upload failed (${response.status})`);
	}
}

function normalizeExtractResult(payload) {
	const data = assertMineruSuccess(payload, "MinerU batch status");
	const results = Array.isArray(data.extract_result) ? data.extract_result : data.extract_result ? [data.extract_result] : [];
	return results;
}

async function pollBatch(config, batchId, fileName, signal, onProgress) {
	const deadline = Date.now() + config.timeoutMinutes * 60000;
	const url = `${config.baseUrl}/api/v4/extract-results/batch/${encodeURIComponent(batchId)}`;
	let lastState = "";
	while (Date.now() < deadline) {
		const response = await requestJson(url, {
			method: "GET",
			label: "MinerU batch status",
			headers: { "Authorization": `Bearer ${config.apiKey}`, "Accept": "application/json" },
			timeoutMs: 30000,
			signal,
		});
		const results = normalizeExtractResult(response.data);
		const result = results.find(item => String(item && item.file_name || "") === fileName) || results[0] || null;
		if (result) {
			const state = String(result.state || "").toLowerCase();
			if (state !== lastState) {
				lastState = state;
				if (onProgress) onProgress(`MinerU: ${state || "processing"}${result.extract_progress ? ` (${result.extract_progress})` : ""}`);
			}
			if (DONE_STATES.has(state)) {
				const zipUrl = String(result.full_zip_url || "").trim();
				if (!zipUrl) throw new Error("MinerU finished without a result archive");
				return { zipUrl, result };
			}
			if (FAILED_STATES.has(state)) throw new Error(`MinerU conversion failed: ${result.err_msg || "unknown error"}`);
		}
		await sleep(config.pollIntervalSeconds * 1000, signal);
	}
	throw new Error(`MinerU conversion timed out after ${config.timeoutMinutes} minutes`);
}

function extractArchive(zipBuffer) {
	const entries = readZipEntries(zipBuffer);
	const markdownEntry = entries.find(entry => /(^|\/)full\.md$/i.test(entry.name)) || entries.find(entry => /\.md$/i.test(entry.name));
	if (!markdownEntry) throw new Error("MinerU result archive does not contain a Markdown file");
	const prefix = markdownEntry.name.includes("/") ? markdownEntry.name.slice(0, markdownEntry.name.lastIndexOf("/") + 1) : "";
	const markdown = readZipEntryData(zipBuffer, markdownEntry).toString("utf8");
	const resources = [];
	for (const entry of entries) {
		// Only images are kept: the result archive also carries JSON side files that
		// have no place in a paper folder.
		if (entry === markdownEntry || !IMAGE_EXTENSION_PATTERN.test(entry.name)) continue;
		const relativePath = prefix && entry.name.startsWith(prefix) ? entry.name.slice(prefix.length) : entry.name;
		if (!relativePath || relativePath.startsWith(".")) continue;
		const data = readZipEntryData(zipBuffer, entry);
		resources.push({ path: relativePath, contentBase64: data.toString("base64"), sizeBytes: data.length, sha256: sha256(data) });
	}
	return { markdown, resources };
}

async function convertPdfWithMineru(options = {}) {
	const settings = options.settings || {};
	const config = normalizeMineruConfig(settings);
	const pdfPath = String(options.pdfPath || "");
	if (!pdfPath) throw new Error("MinerU conversion requires a local PDF path");
	const fileName = String(options.fileName || nodePath.basename(pdfPath) || "paper.pdf");
	const bytes = await fs.promises.readFile(pdfPath);
	const signal = options.signal;
	const log = typeof options.onProgress === "function" ? options.onProgress : () => {};
	log("MinerU: requesting upload URL");
	const submitted = await submitBatch(config, fileName, `recto-${Date.now()}`, signal);
	log("MinerU: uploading PDF");
	await uploadPdf(submitted.uploadUrl, bytes, signal);
	log("MinerU: waiting for extraction");
	const ready = await pollBatch(config, submitted.batchId, fileName, signal, log);
	log("MinerU: downloading result archive");
	const archive = await requestBuffer(ready.zipUrl, { method: "GET", timeoutMs: 180000, signal });
	if (archive.status < 200 || archive.status >= 300) throw new Error(`MinerU result download failed (${archive.status})`);
	const extracted = extractArchive(archive.body);
	return {
		sourceMarkdown: extracted.markdown,
		resources: extracted.resources,
		suggestedStem: suggestedStemFromMarkdown(extracted.markdown, fileName),
		metadata: { provider: "mineru", batchId: submitted.batchId },
	};
}

module.exports = { convertPdfWithMineru, extractArchive, suggestedStemFromMarkdown };
