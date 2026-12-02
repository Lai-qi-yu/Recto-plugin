"use strict";

// OpenAI-compatible translation provider.
//
// The provider translates the exact segment list of a Recto sidecar and then
// re-renders the result with the same alignment contract Recto cloud uses, so
// library files, reading views and translation validation keep working.

const __recto_backend_model = require("../backend/model.js");
const __recto_translation_validation = require("../translation/validation.js");
const { normalizeOpenAiConfig } = require("./index.js");
const { requestJson } = require("./http.js");

const TEMPLATE_VERSION = "openai-chat-completions-v1";

function chunkSegments(items, maxChars) {
	const chunks = [];
	let current = [];
	let size = 0;
	for (const item of items) {
		const length = String(item.text || "").length + String(item.id || "").length + 40;
		if (current.length && size + length > maxChars) {
			chunks.push(current);
			current = [];
			size = 0;
		}
		current.push(item);
		size += length;
	}
	if (current.length) chunks.push(current);
	return chunks;
}

function extractJson(text) {
	const raw = String(text || "").trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
	try { return JSON.parse(raw); }
	catch { }
	const start = raw.indexOf("{");
	const end = raw.lastIndexOf("}");
	if (start >= 0 && end > start) {
		try { return JSON.parse(raw.slice(start, end + 1)); }
		catch { }
	}
	return null;
}

function messageContent(payload) {
	const message = payload && payload.choices && payload.choices[0] && payload.choices[0].message;
	const content = message && message.content;
	if (typeof content === "string") return content;
	if (Array.isArray(content)) return content.map(part => typeof part === "string" ? part : part && part.text || "").join("");
	return "";
}

async function requestTranslations(config, language, languageName, items, signal) {
	const system = [
		"You are a precise academic translator.",
		`Translate every item from its source language into ${languageName} (${language}).`,
		"Keep Markdown, LaTeX math, citations, URLs, code spans, image links and inline formatting exactly as they are.",
		"Do not merge, split, reorder or omit items. Translate the visible prose only.",
		"Return strict JSON only: {\"translations\":[{\"id\":\"<id>\",\"text\":\"<translation>\"}]}.",
	].join(" ");
	const user = JSON.stringify({ items: items.map(item => ({ id: item.id, text: item.text })) });
	const body = {
		model: config.model,
		temperature: config.temperature,
		messages: [
			{ role: "system", content: system },
			{ role: "user", content: user },
		],
		response_format: { type: "json_object" },
	};
	const headers = { "Content-Type": "application/json", "Accept": "application/json" };
	if (config.apiKey) headers.Authorization = `Bearer ${config.apiKey}`;
	let response;
	try {
		response = await requestJson(config.endpoint, {
			method: "POST", label: "Translation request", headers, body: JSON.stringify(body),
			timeoutMs: 180000, signal,
		});
	} catch (error) {
		if (error.status === 400 && /response_format/i.test(error.message)) {
			delete body.response_format;
			response = await requestJson(config.endpoint, {
				method: "POST", label: "Translation request", headers, body: JSON.stringify(body),
				timeoutMs: 180000, signal,
			});
		} else throw error;
	}
	const parsed = extractJson(messageContent(response.data));
	const translations = parsed && (Array.isArray(parsed.translations) ? parsed.translations : Array.isArray(parsed) ? parsed : null);
	if (!translations) throw new Error("Translation provider returned an unreadable response");
	const map = new Map();
	for (const item of translations) {
		const id = String(item && item.id || "");
		const text = String(item && item.text == null ? "" : item.text);
		if (id) map.set(id, text);
	}
	return map;
}

function buildAlignment(sidecar, language, derivations) {
	const quality = derivations.some(item => ["partial", "source-fallback"].includes(item.status))
		? __recto_translation_validation.getRectoTranslationQuality(derivations)
		: null;
	const status = quality ? "degraded" : "complete";
	const alignment = {
		schema: __recto_backend_model.RECTO_TRANSLATION_ALIGNMENT_SCHEMA,
		version: 1,
		ruleset: __recto_backend_model.RECTO_TRANSLATION_ALIGNMENT_RULESET,
		documentId: sidecar.document.id,
		sourceRevisionId: sidecar.sourceRevision.id,
		language,
		templateVersion: TEMPLATE_VERSION,
		status,
		derivations,
	};
	if (quality) alignment.quality = quality;
	return alignment;
}

async function translateSidecarWithOpenAi(options = {}) {
	const sidecar = options.sidecar;
	const settings = options.settings || {};
	const config = normalizeOpenAiConfig(settings);
	const language = String(options.language || "").trim();
	const languageName = String(options.languageName || language).trim();
	if (!sidecar || !sidecar.document || !sidecar.sourceRevision) throw new Error("Translation requires a Recto sidecar");
	if (!language) throw new Error("Translation target language is missing");
	const signal = options.signal;
	const log = typeof options.onProgress === "function" ? options.onProgress : () => {};
	const blocks = (sidecar.blocks || []).filter(block => block && block.normalized && block.normalized.visible)
		.sort((left, right) => Number(left.normalized.outputOrder) - Number(right.normalized.outputOrder));
	const metadataPreserveIds = __recto_translation_validation.getRectoTranslationMetadataPreserveBlockIds(blocks);
	const derivations = blocks.map((block, index) => {
		const strategy = __recto_translation_validation.getRectoTranslationBlockStrategy(block, metadataPreserveIds);
		const segments = __recto_translation_validation.getRectoTranslationSourceSegments(block).map(item => ({ ...item }));
		const ordinal = String(block.ordinal).padStart(__recto_backend_model.RECTO_ANCHOR_WIDTH, "0");
		const anchor = block.normalized.projection === "anchored" ? `rc-${ordinal}` : null;
		return {
			id: `${sidecar.sourceRevision.id}:derivation:translation:${String(index).padStart(__recto_backend_model.RECTO_ANCHOR_WIDTH, "0")}`,
			targetBlockId: `${sidecar.sourceRevision.id}:translation:${language.toLowerCase()}:${String(index).padStart(__recto_backend_model.RECTO_ANCHOR_WIDTH, "0")}`,
			kind: "translation",
			language,
			templateVersion: TEMPLATE_VERSION,
			outputOrder: index,
			derived_from: [block.id],
			mapping: "one-to-one",
			status: strategy === "preserve" ? "preserved" : "translated",
			anchor,
			segments,
		};
	});
	const pending = [];
	for (const derivation of derivations) {
		if (derivation.status === "preserved") continue;
		for (const segment of derivation.segments) {
			if (segment.translate && String(segment.text || "").trim()) {
				pending.push({ id: `${derivation.id}\u0000${segment.key}`, text: segment.text, derivation, segment });
			}
		}
	}
	const translated = new Map();
	if (pending.length) {
		const chunks = chunkSegments(pending, config.maxCharsPerRequest);
		for (const [index, chunk] of chunks.entries()) {
			if (signal && signal.aborted) throw new Error("Translation cancelled");
			log(`Translation: ${index + 1}/${chunks.length}`);
			const result = await requestTranslations(config, language, languageName, chunk, signal);
			for (const item of chunk) {
				if (result.has(item.id)) translated.set(item.id, result.get(item.id));
			}
		}
	}
	for (const derivation of derivations) {
		if (derivation.status === "preserved") continue;
		let changed = 0, missing = 0;
		for (const segment of derivation.segments) {
			if (!segment.translate) continue;
			const key = `${derivation.id}\u0000${segment.key}`;
			if (translated.has(key)) {
				const text = translated.get(key);
				if (String(text || "").trim()) { segment.text = text; changed += 1; }
				else { missing += 1; segment.text = ""; }
			} else if (String(segment.text || "").trim()) missing += 1;
		}
		if (!changed && missing) {
			for (const segment of derivation.segments) {
				const original = pending.find(item => item.id === `${derivation.id}\u0000${segment.key}`);
				if (original) segment.text = original.text;
			}
			derivation.status = "source-fallback";
			derivation.issues = ["PROVIDER_MISSING_TRANSLATION"];
		} else if (missing) {
			for (const segment of derivation.segments) {
				const original = pending.find(item => item.id === `${derivation.id}\u0000${segment.key}`);
				if (original && !String(segment.text || "").trim()) segment.text = original.text;
			}
			derivation.status = "partial";
			derivation.issues = ["PROVIDER_MISSING_TRANSLATION"];
		}
	}
	const alignment = buildAlignment(sidecar, language, derivations);
	const preparedSidecar = {
		...sidecar,
		derivations: [
			...(sidecar.derivations || []).filter(item => !(item && item.kind === "translation" && item.language === language)),
			...derivations,
		],
		translationAlignment: {
			schema: alignment.schema,
			version: 1,
			ruleset: alignment.ruleset,
			language,
			status: alignment.status,
			templateVersion: TEMPLATE_VERSION,
			derivationCount: derivations.length,
			...(alignment.quality ? { quality: alignment.quality } : {}),
		},
	};
	const blockById = new Map(blocks.map(block => [block.id, block]));
	const translationMarkdown = __recto_translation_validation.renderRectoTranslationMarkdown(preparedSidecar, alignment, blockById);
	__recto_translation_validation.validateRectoTranslationAlignment(preparedSidecar, alignment, translationMarkdown);
	return { translationMarkdown, translationAlignment: alignment, sidecar: preparedSidecar };
}

module.exports = {
	TEMPLATE_VERSION,
	chunkSegments,
	extractJson,
	translateSidecarWithOpenAi,
};
