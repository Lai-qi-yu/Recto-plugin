"use strict";

// Paper intake, DOI/arXiv resolution, metadata, and browser handoff

// Extracted from main.js lines 12311-13064.

const __recto_document_metadata = require("../document/metadata.js");
const __recto_runtime = require("../runtime.js");
const __recto_ui_i18n = require("../ui/i18n.js");
const __recto_update = require("../update.js");
const __recto_zotero_metadata = require("../zotero/metadata.js");

// ═══ T100：文献入库（Paper Intake）纯核 ═══════════════════════════════════════════
// 只取合法公开全文：OpenAlex / Unpaywall / Semantic Scholar / Crossref / arXiv / 出版社 OA 直链 /
// 落地页 citation_pdf_url。不带 cookie、不登录、不处理验证码；拿不到的进待补队列，由用户在
// 自己的浏览器下载后经收件箱配对。设计与原型见 archive/specs/T100-PAPER-INTAKE.md。
const PAPER_INTAKE_MAX_PDF_BYTES = 120 * 1024 * 1024;
const PAPER_INTAKE_MAX_ATTEMPTS = 14;
const PAPER_INTAKE_VERSION_RANK = Object.freeze({ publishedVersion: 0, acceptedVersion: 1, submittedVersion: 2 });
const PAPER_INTAKE_SOURCE_RANK = Object.freeze({
	unpaywall: 0, openalex: 1, semantic_scholar: 2, crossref: 3, landing_meta: 4, publisher_rule: 5, arxiv: 6,
});
const PAPER_INTAKE_EDITIONS = Object.freeze({
	publishedVersion: "publisher_version", acceptedVersion: "author_manuscript", submittedVersion: "author_preprint",
});
// 顺序即解释优先级：一篇的多次失败里，排在前面的那一类最能说明它为什么没拿到。
const PAPER_INTAKE_REASONS = Object.freeze([
	"identity_mismatch", "bot_check", "access_required", "title_unresolved", "link_unresolved", "no_oa_version", "not_pdf",
	"unreadable", "rate_limited", "link_dead", "server_error", "network", "no_candidates", "zotero_write_failed", "pdf_unidentified",
]);
const PAPER_INTAKE_BOT_MARKERS = Object.freeze([
	"just a moment", "cf-chl", "challenge-platform", "captcha", "are you a robot", "verify you are human",
	"unusual traffic", "perfdrive", "radware", "bot protection", "access to this page has been denied",
	"enable javascript and cookies",
]);
const PAPER_INTAKE_ACCESS_MARKERS = Object.freeze([
	"institutional login", "institutional access", "sign in to access", "log in to access", "purchase this article",
	"buy article", "buy this article", "get access", "subscribe to", "access denied", "you do not have access",
	"rent this article", "purchase pdf",
]);
const PAPER_INTAKE_ARXIV_ID = "([0-9]{4}\\.[0-9]{4,5}|[a-z][a-z-]*(?:\\.[a-z]{2})?/[0-9]{7})";
const PAPER_INTAKE_ARXIV_URL = new RegExp(`(?:arxiv\\.org/(?:abs|pdf)/|doi\\.org/10\\.48550/arxiv\\.)${PAPER_INTAKE_ARXIV_ID}`, "i");
const PAPER_INTAKE_DOI_IN_TEXT = /\b(10\.\d{4,9}\/[^\s"<>]+)/gi;
const PAPER_INTAKE_CROSSREF_TYPES = Object.freeze({
	"journal-article": "journalArticle", "proceedings-article": "conferencePaper", "posted-content": "preprint",
	"book-chapter": "bookSection", book: "book", monograph: "book", report: "report", dissertation: "thesis",
});

function normalizePaperIntakeDoi(value) {
	let text = String(value || "").trim();
	try { text = decodeURIComponent(text); } catch { /* 保留原文 */ }
	text = text.replace(/^(?:https?:\/\/(?:dx\.)?doi\.org\/|doi:\s*)/i, "").replace(/[.,;)\]]+$/, "");
	return /^10\.\d{4,9}\/\S+$/.test(text) ? text.toLowerCase() : "";
}

function normalizePaperIntakeArxivId(value) {
	const text = String(value || "").trim();
	const match = text.match(PAPER_INTAKE_ARXIV_URL)
		|| text.match(new RegExp(`^(?:arxiv:\\s*)?${PAPER_INTAKE_ARXIV_ID}(?:v\\d+)?$`, "i"));
	return match ? match[1].toLowerCase() : "";
}

function paperIntakeWords(value) {
	const text = String(value || "").normalize("NFKD").toLowerCase();
	return new Set(text.match(/[a-z0-9]+|[一-鿿]/g) || []);
}

function paperIntakeTitleKey(value) {
	const text = String(value || "").normalize("NFKD").toLowerCase();
	return (text.match(/[a-z0-9]+|[一-鿿]/g) || []).join(" ");
}

function paperIntakeSimilarity(a, b) {
	const x = paperIntakeWords(a);
	const y = paperIntakeWords(b);
	let both = 0;
	for (const word of x) if (y.has(word)) both++;
	return both / Math.max(1, x.size + y.size - both);
}

function paperIntakeRowKey(row) {
	return normalizePaperIntakeDoi(row && row.doi) || (row && row.arxivId ? `arxiv:${row.arxivId}`
		: row && row.url ? `url:${String(row.url).trim()}` : paperIntakeTitleKey(row && row.title));
}

// 一行一篇：DOI（含 doi.org 链接）、arXiv（ID 或链接）、论文页链接（T105）或题名。同一篇重复粘贴只留一条。
function parsePaperIntakeInput(text) {
	const rows = [];
	const seen = new Set();
	for (const rawLine of String(text || "").split(/\r?\n/)) {
		const line = rawLine.trim();
		if (!line || line.startsWith("#")) continue;
		const doiMatch = line.match(/10\.\d{4,9}\/[^\s"<>]+/);
		const doi = normalizePaperIntakeDoi(doiMatch ? doiMatch[0] : "");
		const arxivFromDoi = doi.startsWith("10.48550/arxiv.") ? doi.slice("10.48550/arxiv.".length) : "";
		const arxivId = arxivFromDoi || (doi ? "" : normalizePaperIntakeArxivId(line));
		const url = !doi && !arxivId && /^https?:\/\/\S+$/i.test(line) ? line : "";
		const row = doi && !arxivFromDoi ? { kind: "doi", doi, arxivId: "", title: "", raw: line }
			: arxivId ? { kind: "arxiv", doi: "", arxivId, title: "", raw: line }
				: url ? { kind: "url", doi: "", arxivId: "", title: "", url, raw: line }
					: { kind: "title", doi: "", arxivId: "", title: line, raw: line };
		if (row.kind === "title" && paperIntakeWords(line).size < 2) continue;
		const key = paperIntakeRowKey(row);
		if (!key || seen.has(key)) continue;
		seen.add(key);
		rows.push(row);
	}
	return rows;
}

function addPaperIntakeCandidate(list, url, source, version, note = "") {
	let href = String(url || "").trim();
	let from = source;
	let edition = version || "publishedVersion";
	const arxiv = href.match(PAPER_INTAKE_ARXIV_URL);
	if (arxiv) {
		href = `https://arxiv.org/pdf/${arxiv[1]}`;
		from = "arxiv";
		edition = "submittedVersion";
	}
	if (!/^https?:\/\//i.test(href) || list.some(candidate => candidate.url === href)) return list;
	list.push({ url: href, source: from, version: edition, note: String(note || "") });
	return list;
}

function collectOpenAlexPaperIntake(work) {
	const out = { candidates: [], landings: [], isOa: false, landing: "", arxivId: "", doi: "", title: "" };
	if (!work || typeof work !== "object") return out;
	out.isOa = !!(work.open_access && work.open_access.is_oa);
	out.doi = normalizePaperIntakeDoi(work.doi);
	out.title = String(work.title || work.display_name || "");
	for (const location of Array.isArray(work.locations) ? work.locations : []) {
		if (!location || typeof location !== "object") continue;
		const landing = String(location.landing_page_url || "");
		const arxiv = landing.match(PAPER_INTAKE_ARXIV_URL);
		if (arxiv && !out.arxivId) out.arxivId = arxiv[1].toLowerCase();
		if (landing && !out.landing && !arxiv) out.landing = landing;
		if (location.pdf_url) {
			addPaperIntakeCandidate(out.candidates, location.pdf_url, "openalex", location.version,
				location.source && location.source.display_name);
		} else if (location.is_oa && landing) {
			out.landings.push({ url: landing, version: location.version || "" });
		}
	}
	return out;
}

function collectUnpaywallPaperIntake(data) {
	const out = { candidates: [], landings: [], isOa: false };
	if (!data || typeof data !== "object") return out;
	out.isOa = !!data.is_oa;
	for (const location of Array.isArray(data.oa_locations) ? data.oa_locations : []) {
		if (!location || typeof location !== "object") continue;
		if (location.url_for_pdf) addPaperIntakeCandidate(out.candidates, location.url_for_pdf, "unpaywall", location.version, location.host_type);
		else if (location.url_for_landing_page) out.landings.push({ url: location.url_for_landing_page, version: location.version || "" });
	}
	return out;
}

function collectSemanticScholarPaperIntake(data) {
	const out = { candidates: [], arxivId: "" };
	if (!data || typeof data !== "object") return out;
	const pdf = data.openAccessPdf && data.openAccessPdf.url;
	if (pdf) addPaperIntakeCandidate(out.candidates, pdf, "semantic_scholar", "", data.openAccessPdf.status);
	const arxiv = data.externalIds && data.externalIds.ArXiv;
	if (arxiv) out.arxivId = String(arxiv).toLowerCase();
	return out;
}

function collectCrossrefPaperIntake(message) {
	const out = { candidates: [], isOa: false, publisher: "" };
	if (!message || typeof message !== "object") return out;
	out.publisher = String(message.publisher || "");
	if ((message.license || []).some(license => /creativecommons\.org/i.test(String(license && license.URL || "")))) out.isOa = true;
	for (const link of Array.isArray(message.link) ? message.link : []) {
		if (!link || link["content-type"] !== "application/pdf") continue;
		const url = String(link.URL || "");
		const version = /[-_]aam\b|accepted/i.test(url) ? "acceptedVersion" : "publishedVersion";
		addPaperIntakeCandidate(out.candidates, url, "crossref", version, link["intended-application"]);
	}
	return out;
}

// 只对站内开放的文章生效的直链规则；付费文章会被归为 access_required，正好成为待补线索。
function paperIntakePublisherRuleUrls(doi, landing = "") {
	const id = normalizePaperIntakeDoi(doi);
	const urls = [];
	if (id) {
		const prefix = id.split("/")[0];
		if (["10.1007", "10.1038", "10.1186"].includes(prefix)) urls.push(`https://link.springer.com/content/pdf/${id}.pdf`);
		if (["10.1002", "10.1111", "10.1049"].includes(prefix)) urls.push(`https://onlinelibrary.wiley.com/doi/pdfdirect/${id}`);
		if (prefix === "10.3389") urls.push(`https://www.frontiersin.org/articles/${id}/pdf`);
		if (prefix === "10.1088") urls.push(`https://iopscience.iop.org/article/${id}/pdf`);
	}
	if (/mdpi\.com/i.test(String(landing || ""))) urls.push(`${String(landing).replace(/\/+$/, "")}/pdf`);
	return urls;
}

function decodePaperIntakeXmlText(value) {
	return String(value || "").replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
		.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, "\"").replace(/&#39;|&apos;/g, "'").replace(/&amp;/g, "&")
		.replace(/\s+/g, " ").trim();
}

function parseArxivAtomPaperIntake(xml) {
	const entries = [];
	for (const match of String(xml || "").matchAll(/<entry\b[^>]*>([\s\S]*?)<\/entry>/gi)) {
		const body = match[1];
		const pick = tag => {
			const found = body.match(new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)<\\/${tag}>`, "i"));
			return found ? decodePaperIntakeXmlText(found[1]) : "";
		};
		const id = normalizePaperIntakeArxivId(pick("id"));
		if (!id) continue;
		const authors = [...body.matchAll(/<author\b[^>]*>[\s\S]*?<name>([\s\S]*?)<\/name>[\s\S]*?<\/author>/gi)]
			.map(author => decodePaperIntakeXmlText(author[1]));
		entries.push({ id, title: pick("title"), published: pick("published"), summary: pick("summary"), authors });
	}
	return entries;
}

function rankPaperIntakeCandidates(candidates) {
	const rank = candidate => [
		PAPER_INTAKE_VERSION_RANK[candidate.version] ?? 1,
		PAPER_INTAKE_SOURCE_RANK[candidate.source] ?? 9,
	];
	return [...(candidates || [])].map((candidate, index) => ({ candidate, index })).sort((a, b) => {
		const x = rank(a.candidate);
		const y = rank(b.candidate);
		return x[0] - y[0] || x[1] - y[1] || a.index - b.index;
	}).map(item => item.candidate);
}

function classifyPaperIntakeResponse(response = {}) {
	if (response.error) return "network";
	const status = Number(response.status) || 0;
	const head = String(response.text || "").slice(0, 200000).toLowerCase();
	const headers = response.headers || {};
	if (status === 429) return "rate_limited";
	if (status === 404 || status === 410) return "link_dead";
	if (headers["cf-mitigated"] || PAPER_INTAKE_BOT_MARKERS.some(marker => head.includes(marker))) return "bot_check";
	if ([401, 402, 403].includes(status) || PAPER_INTAKE_ACCESS_MARKERS.some(marker => head.includes(marker))) return "access_required";
	if (status >= 500) return "server_error";
	if (Number(response.byteLength) > PAPER_INTAKE_MAX_PDF_BYTES) return "unreadable";
	return "not_pdf";
}

function extractPaperIntakeCitationPdfUrl(html, baseUrl) {
	for (const tag of String(html || "").slice(0, 400000).match(/<meta\b[^>]*>/gi) || []) {
		if (!/name\s*=\s*["']citation_pdf_url["']/i.test(tag)) continue;
		const content = tag.match(/content\s*=\s*["']([^"']+)["']/i);
		if (!content) continue;
		try { return new URL(decodePaperIntakeXmlText(content[1]), baseUrl).href; } catch { return ""; }
	}
	return "";
}

// T105：不含 DOI 的论文页链接（如 IEEE 的 document/<编号>）从页面的引用元数据读 DOI 与题名；
// 只认 citation_* / Dublin Core / PRISM 标记和页面内嵌数据里的 "doi" 字段，不从正文里猜。
function extractPaperIntakeLandingIdentity(html) {
	const text = String(html || "").slice(0, 600000);
	const meta = {};
	for (const tag of text.match(/<meta\b[^>]*>/gi) || []) {
		const name = (tag.match(/\b(?:name|property)\s*=\s*["']([^"']+)["']/i) || [])[1];
		const content = (tag.match(/\bcontent\s*=\s*["']([^"']*)["']/i) || [])[1];
		if (!name || content === undefined) continue;
		const key = name.toLowerCase();
		if (!(key in meta)) meta[key] = decodePaperIntakeEntities(content).trim();
	}
	const doiOf = value => normalizePaperIntakeDoi((String(value || "").match(/10\.\d{4,9}\/[^\s"<>]+/) || [""])[0]);
	let doi = "";
	for (const key of ["citation_doi", "dc.identifier", "prism.doi", "bepress_citation_doi"]) {
		doi = doiOf(meta[key]);
		if (doi) break;
	}
	if (!doi) doi = doiOf((text.match(/"doi"\s*:\s*"(10\.\d{4,9}\/[^"\s]+)"/i) || [])[1]);
	const arxivId = normalizePaperIntakeArxivId(meta.citation_arxiv_id || "");
	const title = String(meta.citation_title || meta["dc.title"] || "").replace(/\s+/g, " ").trim().slice(0, 500);
	return { doi, arxivId, title };
}

function isPaperIntakePdfBytes(bytes) {
	if (!bytes || bytes.length < 5) return false;
	return bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46 && bytes[4] === 0x2d;
}

function getPaperIntakeCreatorWords(creator) {
	if (!creator || typeof creator !== "object") return new Set();
	return paperIntakeWords(creator.name || `${creator.firstName || ""} ${creator.lastName || ""}`);
}

// 与 zotero-local-batch 的 ingest_ready.inspect_pdf 同一道门：前 6 页题名词覆盖 ≥ 0.8；
// 有作者时要求任一作者命中；题名不足 4 个词又没有作者时不自动接受；没有文字层交给人工。
function checkPaperIntakePdfIdentity(input = {}) {
	const text = String(input.text || "");
	const title = String(input.title || "");
	const creators = Array.isArray(input.creators) ? input.creators : [];
	if (!text.trim()) return { ok: false, reason: "identity_mismatch" };
	const found = paperIntakeWords(text);
	const expected = paperIntakeWords(title);
	let hit = 0;
	for (const word of expected) if (found.has(word)) hit++;
	if (!expected.size || hit / expected.size < 0.8) return { ok: false, reason: "identity_mismatch" };
	const authorSets = creators.map(getPaperIntakeCreatorWords).filter(set => set.size);
	if (authorSets.length) {
		const matched = authorSets.some(set => {
			let count = 0;
			for (const word of set) if (found.has(word)) count++;
			return count >= Math.min(2, set.size);
		});
		if (!matched) return { ok: false, reason: "identity_mismatch" };
	} else if (expected.size < 4) {
		return { ok: false, reason: "identity_mismatch" };
	}
	const titleKey = paperIntakeTitleKey(title);
	return { ok: true, authorsChecked: authorSets.length > 0, titlePhrase: titleKey.split(" ").length >= 4 && ` ${paperIntakeTitleKey(text)} `.includes(` ${titleKey} `),
		arxivStamp: /arXiv:\s*\d{4}\.\d{4,5}/.test(text.slice(0, 6000)) };
}

// ═══════════════════════════════════════════════════════════════════
// T107 拖入 PDF：从文件本身认出是哪一篇
//
// 线索按可信度排：PDF 自带信息里的 DOI → 前两页正文的 DOI（按出现先后，最多两个）→ arXiv 号 →
// PDF 自带题名 → 第 1 页字号最大的那一行。只看前两页，参考文献里的 DOI 才不会混进来；
// 凭线索查到的元数据还要过正文核对（checkPaperIntakePdfIdentity），对不上就换下一条线索。
// ═══════════════════════════════════════════════════════════════════

function isPaperIntakeInfoTitle(value) {
	const text = String(value || "").replace(/\s+/g, " ").trim();
	if (text.length < 12 || text.length > 300) return false;
	if (/\.(docx?|tex|pdf|dvi|indd)\b|^microsoft word|^untitled|^manuscript\b|^(?:title|paper|article|doi)$/i.test(text)) return false;
	return paperIntakeWords(text).size >= 3;
}

// items：第 1 页的文字块 { str, size, x, y, width }（阅读顺序）。同一行相邻块之间有空隙才补空格，
// 否则 pdf.js 把一个词拆成两块时题名会变成「Deno ising」，检索就对不上了。
function pickPaperIntakeTitleLine(items) {
	const rows = (Array.isArray(items) ? items : []).map(item => ({
		text: String(item && item.str || ""), size: Number(item && item.size) || 0,
		x: Number(item && item.x) || 0, y: Number(item && item.y) || 0, width: Number(item && item.width) || 0,
	})).filter(item => item.text.trim() && item.size > 0);
	const sizes = [...new Set(rows.map(item => Math.round(item.size * 2) / 2))].sort((a, b) => b - a);
	for (const size of sizes.slice(0, 4)) {
		let text = "";
		let previous = null;
		for (const item of rows) {
			if (Math.abs(item.size - size) > 0.5) continue;
			const sameLine = previous && Math.abs(item.y - previous.y) < size * 0.5;
			const gap = sameLine ? item.x - (previous.x + previous.width) : Infinity;
			text += !previous ? item.text : gap > size * 0.15 ? ` ${item.text}` : item.text;
			previous = item;
		}
		text = text.replace(/\s+/g, " ").trim();
		if (text.length >= 12 && text.length <= 300 && paperIntakeWords(text).size >= 3) return text;
	}
	return "";
}

function collectPaperIntakeFileHints(input = {}) {
	const info = input.info || {};
	const hints = [];
	const seen = new Set();
	const push = hint => {
		const key = paperIntakeRowKey(hint);
		if (!key || seen.has(key)) return;
		seen.add(key);
		hints.push(hint);
	};
	const dois = text => [...String(text || "").matchAll(PAPER_INTAKE_DOI_IN_TEXT)].map(match => normalizePaperIntakeDoi(match[1])).filter(Boolean);
	for (const doi of dois([info.doi, info.subject, info.keywords, info.xmp].filter(Boolean).join(" ")).slice(0, 1)) push({ kind: "doi", doi });
	for (const doi of dois(input.head).slice(0, 2)) push({ kind: "doi", doi });
	const arxiv = String(input.head || "").match(/arXiv:\s*([0-9]{4}\.[0-9]{4,5})(?:v\d+)?/i);
	if (arxiv) push({ kind: "arxiv", arxivId: normalizePaperIntakeArxivId(arxiv[1]) });
	if (isPaperIntakeInfoTitle(info.title)) push({ kind: "title", title: String(info.title).replace(/\s+/g, " ").trim() });
	if (input.titleLine) push({ kind: "title", title: input.titleLine });
	return hints.slice(0, 4);
}

function isRectoFileDrag(event) {
	const types = event && event.dataTransfer && event.dataTransfer.types;
	return !!types && [...types].includes("Files");
}

// 拖入结果一句话：加入几篇到哪个分类，另有几篇已在库中、几篇待补、几个不是 PDF。
function describePaperIntakeDropReport(report, target) {
	const parts = [];
	if (report.added.length) parts.push(__recto_ui_i18n.rectoUiText("paperIntake.dropAdded", { count: report.added.length, target }));
	if (report.duplicates.length) parts.push(__recto_ui_i18n.rectoUiText("paperIntake.dropDuplicates", { count: report.duplicates.length }));
	if (report.waiting.length) parts.push(__recto_ui_i18n.rectoUiText("paperIntake.dropWaiting", { count: report.waiting.length }));
	if ((report.notPdf || []).length) parts.push(__recto_ui_i18n.rectoUiText("paperIntake.dropNotPdf", { count: report.notPdf.length }));
	return parts.join(__recto_ui_i18n.rectoUiText("paperIntake.dropJoin")) || __recto_ui_i18n.rectoUiText("paperIntake.dropNothing");
}

// 同一个文件（字节相同）已经在库里：Zotero 导入与本地论文入库都记了 zoteroPdfContentHash。
function findPaperIntakeFileDuplicate(folderMap, contentHash) {
	if (!contentHash) return "";
	for (const [recordId, info] of Object.entries(folderMap || {})) {
		if (!info || !info.stem || info.zoteroSyncState === "orphaned") continue;
		if (info.zoteroPdfContentHash === contentHash || info.contentHash === contentHash) return recordId;
	}
	return "";
}

// 认不出时待补条目与「按文件加入」用的题名：第 1 页大字 → PDF 自带题名 → 文件名。
function guessPaperIntakeFileTitle(input = {}) {
	if (input.titleLine) return input.titleLine;
	if (isPaperIntakeInfoTitle(input.info && input.info.title)) return String(input.info.title).replace(/\s+/g, " ").trim();
	return String(input.fileName || "").replace(/\.pdf$/i, "").replace(/[_]+/g, " ").trim() || "PDF";
}

function resolvePaperIntakeReason(attempts, context = {}) {
	if (!context.hasDoi && !context.hadCandidates) return "title_unresolved";
	if (!context.hadCandidates) return context.isOa ? "no_candidates" : "no_oa_version";
	const seen = new Set((attempts || []).map(attempt => attempt.result));
	return PAPER_INTAKE_REASONS.find(reason => seen.has(reason)) || "no_candidates";
}

function splitPaperIntakePersonName(name) {
	const text = String(name || "").replace(/\s+/g, " ").trim();
	if (!text) return null;
	if (text.includes(",")) {
		const [lastName, firstName] = text.split(",").map(part => part.trim());
		return { creatorType: "author", firstName: firstName || "", lastName };
	}
	if (/[一-鿿]/.test(text) && !/\s/.test(text)) return { creatorType: "author", firstName: "", lastName: text };
	const parts = text.split(" ");
	const lastName = parts.pop();
	return { creatorType: "author", firstName: parts.join(" "), lastName };
}

function formatPaperIntakeDateParts(parts) {
	const values = Array.isArray(parts) ? parts.filter(value => Number.isFinite(Number(value))) : [];
	if (!values.length) return "";
	return values.slice(0, 3).map((value, index) => index === 0 ? String(value) : String(value).padStart(2, "0")).join("-");
}

// 产出与 Zotero 父条目同形的元数据（itemType / fields / creators），Hub、papers.jsonl、引用格式
// 都不必区分来源；`source=local` 只决定同步与重新导入怎么走（TASKS.md 数据契约 T100 修订）。
function buildPaperIntakeMetadata(input = {}) {
	const crossref = input.crossref && typeof input.crossref === "object" ? input.crossref : null;
	const openalex = input.openalex && typeof input.openalex === "object" ? input.openalex : null;
	const arxiv = input.arxiv && typeof input.arxiv === "object" ? input.arxiv : null;
	const row = input.row || {};
	const fields = {};
	let itemType = "journalArticle";
	let creators = [];
	let origin = "input";
	if (crossref && (crossref.title || []).length) {
		origin = "crossref";
		itemType = PAPER_INTAKE_CROSSREF_TYPES[crossref.type] || "journalArticle";
		fields.title = decodePaperIntakeXmlText(crossref.title[0]);
		const venue = decodePaperIntakeXmlText((crossref["container-title"] || [])[0] || "");
		if (venue) fields[itemType === "conferencePaper" ? "proceedingsTitle" : itemType === "bookSection" ? "bookTitle" : "publicationTitle"] = venue;
		const date = formatPaperIntakeDateParts(((crossref.published || crossref.issued || {})["date-parts"] || [])[0]);
		if (date) fields.date = date;
		for (const [from, to] of [["volume", "volume"], ["issue", "issue"], ["page", "pages"]]) {
			if (crossref[from]) fields[to] = String(crossref[from]);
		}
		creators = (crossref.author || []).map(author => author && (author.family || author.name) ? {
			creatorType: "author", firstName: String(author.given || ""), lastName: String(author.family || author.name || ""),
		} : null).filter(Boolean);
	} else if (openalex && (openalex.title || openalex.display_name)) {
		origin = "openalex";
		itemType = openalex.type === "preprint" ? "preprint" : "journalArticle";
		fields.title = String(openalex.title || openalex.display_name);
		const venue = openalex.primary_location && openalex.primary_location.source && openalex.primary_location.source.display_name;
		if (venue) fields[itemType === "preprint" ? "repository" : "publicationTitle"] = String(venue);
		if (openalex.publication_date || openalex.publication_year) fields.date = String(openalex.publication_date || openalex.publication_year);
		creators = (openalex.authorships || []).map(item => splitPaperIntakePersonName(item && item.author && item.author.display_name)).filter(Boolean);
	} else if (arxiv && arxiv.title) {
		origin = "arxiv";
		itemType = "preprint";
		fields.title = arxiv.title;
		fields.repository = "arXiv";
		if (arxiv.published) fields.date = String(arxiv.published).slice(0, 10);
		creators = (arxiv.authors || []).map(splitPaperIntakePersonName).filter(Boolean);
	}
	if (!fields.title && row.title) fields.title = String(row.title);
	if (!fields.title) return null;
	const doi = normalizePaperIntakeDoi(input.doi || row.doi || (crossref && crossref.DOI) || (openalex && openalex.doi));
	const arxivId = row.arxivId || input.arxivId || (arxiv && arxiv.id) || "";
	if (doi && !doi.startsWith("10.48550/")) fields.DOI = doi;
	fields.url = fields.DOI ? `https://doi.org/${fields.DOI}` : arxivId ? `https://arxiv.org/abs/${arxivId}` : "";
	if (arxivId && itemType === "preprint") fields.archiveID = `arXiv:${arxivId}`;
	return { metadata: __recto_zotero_metadata.normalizeZoteroItemMetadata({ itemType, fields, creators }), origin };
}

function createPaperIntakeRecordId(row, randomHex) {
	const seed = paperIntakeRowKey(row) || String(row && row.raw || "");
	const suffix = String(randomHex || "").replace(/[^a-f0-9]/gi, "").slice(0, 8);
	return `local-${__recto_document_metadata.documentContentHash(seed).slice(0, 12)}${suffix ? `-${suffix}` : ""}`;
}

function isLocalPaperRecord(info, recordId = "") {
	return !!(info && info.source === "local") || String(recordId || "").startsWith("local-");
}

function normalizePaperIntakeCollectionParts(value) {
	return (Array.isArray(value) ? value : [])
		.map(path => (Array.isArray(path) ? path : __recto_zotero_metadata.splitZoteroCollectionPath(String(path || "")))
			.map(part => String(part || "").trim()).filter(Boolean))
		.filter(path => path.length);
}

// 本地论文走与 Zotero 导入同一个建档核（commitZoteroImportTasks）：同形字段 + source=local。
function buildLocalPaperImportTask(input = {}) {
	const metadata = __recto_zotero_metadata.normalizeZoteroItemMetadata(input.metadata) || { itemType: "journalArticle", fields: {}, creators: [], tags: [] };
	const title = __recto_zotero_metadata.getZoteroMetadataField(metadata, "title") || String(input.title || "");
	const parts = normalizePaperIntakeCollectionParts(input.collectionParts);
	const fileName = String(input.fileName || "paper.pdf");
	const task = {
		recordId: input.recordId,
		folder: input.recordId,
		path: input.path,
		name: fileName,
		sourceFileName: fileName,
		source: "local",
		zoteroTitle: title,
		year: __recto_zotero_metadata.extractYearFromDateText(__recto_zotero_metadata.getZoteroMetadataField(metadata, "date")),
		authors: __recto_zotero_metadata.getZoteroMetadataAuthors(metadata),
		venue: __recto_zotero_metadata.getZoteroMetadataVenue(metadata),
		zoteroMetadata: metadata,
		zoteroCollections: parts.map(path => path[path.length - 1]),
		zoteroCollectionPaths: parts.map(path => path.join(" / ")),
		zoteroCollectionPathParts: parts,
		...(input.contentHash ? { contentHash: input.contentHash } : {}),
	};
	return { ...task, ...__recto_zotero_metadata.normalizeZoteroCollectionFields(task) };
}

function findPaperIntakeDuplicate(folderMap, row, metadata) {
	const doi = normalizePaperIntakeDoi((metadata && __recto_zotero_metadata.getZoteroMetadataField(metadata, "DOI")) || row && row.doi);
	const titleKey = paperIntakeTitleKey((metadata && __recto_zotero_metadata.getZoteroMetadataField(metadata, "title")) || row && row.title);
	for (const [recordId, info] of Object.entries(folderMap || {})) {
		if (!info || !info.stem || info.zoteroSyncState === "orphaned") continue;
		const existingDoi = normalizePaperIntakeDoi(__recto_zotero_metadata.getZoteroMetadataField(__recto_zotero_metadata.normalizeZoteroItemMetadata(info.zoteroMetadata), "DOI"));
		if (doi && existingDoi && doi === existingDoi) return recordId;
		if (titleKey && titleKey.split(" ").length >= 4 && paperIntakeTitleKey(info.zoteroTitle) === titleKey) return recordId;
	}
	return "";
}

// 收件箱只看开头：题名与 DOI 都在首页附近。整 6 页的词袋会让「Deep reinforcement learning for power
// system: An overview」这种通用题名在任何一篇相关论文里都凑齐全部词（T100 真机实测误配）。
function fingerprintPaperIntakePdfText(text) {
	const value = String(text || "");
	const head = value.slice(0, 6000);
	const dois = new Set();
	for (const match of value.slice(0, 20000).matchAll(PAPER_INTAKE_DOI_IN_TEXT)) {
		const doi = normalizePaperIntakeDoi(match[1]);
		if (doi) dois.add(doi);
	}
	return { words: paperIntakeWords(head), key: ` ${paperIntakeTitleKey(head)} `, dois };
}

// 收件箱配对：正文 DOI 命中 2 分 > 开头出现完整题名 1.5 分 > 开头题名词覆盖率；一个文件或一篇论文
// 出现多个同分候选时不猜，交给用户确认。
function matchPaperIntakeInbox(pending, files) {
	const scores = [];
	(pending || []).forEach((item, pendingIndex) => {
		const doi = normalizePaperIntakeDoi(item && item.doi);
		const expected = paperIntakeWords(item && item.title);
		(files || []).forEach((file, fileIndex) => {
			if (!file || !file.words) return;
			let score = 0;
			const titleKey = paperIntakeTitleKey(item && item.title);
			if (doi && file.dois && file.dois.has(doi)) score = 2;
			else if (titleKey.split(" ").length >= 4 && file.key && file.key.includes(` ${titleKey} `)) score = 1.5;
			else if (expected.size) {
				let hit = 0;
				for (const word of expected) if (file.words.has(word)) hit++;
				score = hit / expected.size;
			}
			if (score >= 0.9) scores.push({ pendingIndex, fileIndex, score });
		});
	});
	const matches = [];
	const review = [];
	(pending || []).forEach((item, pendingIndex) => {
		const hits = scores.filter(entry => entry.pendingIndex === pendingIndex).sort((a, b) => b.score - a.score);
		if (!hits.length) return;
		const top = hits.filter(entry => entry.score === hits[0].score);
		const contested = scores.some(entry => entry.fileIndex === top[0].fileIndex && entry.pendingIndex !== pendingIndex
			&& entry.score >= top[0].score);
		if (top.length > 1 || contested) review.push({ pendingIndex, fileIndexes: top.map(entry => entry.fileIndex) });
		else matches.push({ pendingIndex, fileIndex: top[0].fileIndex, score: top[0].score });
	});
	return { matches, review };
}

// T185：一批里同时查 3 篇（原来一篇查完才查下一篇，30 篇约 8 分钟）；最多提前查好 6 篇等着按顺序入库，
// 内存里同时留的 PDF 不超过这个数。
const PAPER_INTAKE_RESOLVE_CONCURRENCY = 3;
const PAPER_INTAKE_RESOLVE_AHEAD = 6;
// 同一网站的请求排队、留间隔，并发不会变成对同一家的突发请求：arXiv API 要求两次请求至少隔 3 秒，
// Semantic Scholar 未登录时限流很紧，出版商网站并发高了更容易触发人机验证。三家开放元数据 API 允许并发，不排队。
// 出版商默认隔 2 秒：T185 真机对比里，同一批 6 篇 Elsevier 按 0.5 秒间隔取件多撞了一次人机验证；
// 串行时代同一家的两次请求之间本来就隔着好几秒。arxiv.org 取 PDF 不设人机验证，1 秒即可。
const PAPER_INTAKE_HOST_GAP_MS = { "export.arxiv.org": 3000, "api.semanticscholar.org": 1100, "arxiv.org": 1000 };
const PAPER_INTAKE_DEFAULT_HOST_GAP_MS = 2000;
const PAPER_INTAKE_CONCURRENT_HOSTS = new Set(["api.openalex.org", "api.crossref.org", "api.unpaywall.org"]);

function paperIntakeHostPolicy(url) {
	let host = "";
	try { host = new URL(String(url || "")).hostname.toLowerCase(); } catch { return null; }
	if (!host || PAPER_INTAKE_CONCURRENT_HOSTS.has(host)) return null;
	return { host, gapMs: PAPER_INTAKE_HOST_GAP_MS[host] ?? PAPER_INTAKE_DEFAULT_HOST_GAP_MS };
}

// T100-R：「在浏览器中取件」的任务号。Recto 打开 <链接>#recto-intake=<任务号>，浏览器扩展把 PDF 存成
// 下载目录/Recto/recto-<任务号>.pdf；收件箱按文件名直接对应到这一篇（仍要过前两页核验）。
const PAPER_INTAKE_BROWSER_BATCH = 10;
const PAPER_INTAKE_BROWSER_GAP_MS = 6000;
// 浏览器自动去重会写成「recto-xxx (1).pdf」，同样认；.json 是扩展从出版商页面读到的摘要与关键词。
const PAPER_INTAKE_BROWSER_FILE = /^recto-([a-f0-9]{12})(?: \(\d+\))?\.(pdf|json)$/i;
const PAPER_INTAKE_NO_FILE_HINT_MS = 5 * 60 * 1000;
// T125：已配置的中转文件夹取件 15 秒仍没收到本批文件，就顺带去候选位置找（用户可能换了浏览器或改了下载位置）。
// 只有别处真出现本批任务号文件才改，提早找不会认错，只多读两三个目录。
const PAPER_INTAKE_REDETECT_MS = 15 * 1000;
const PAPER_INTAKE_SYSTEM_FILES = Object.freeze([".ds_store", "thumbs.db", "desktop.ini"]);
const PAPER_INTAKE_ABSTRACT_MIN = 80;
const PAPER_INTAKE_ABSTRACT_MAX = 12000;
const PAPER_INTAKE_PAGE_META_MAX_BYTES = 256 * 1024;
// 摘要来源优先级：出版商页面（扩展读取）> Crossref > arXiv > Semantic Scholar > OpenAlex 重建。
const PAPER_INTAKE_ABSTRACT_SOURCES = Object.freeze(["page", "crossref", "arxiv", "semantic_scholar", "openalex"]);

// T100-S：任务号 = 论文身份 + 待补条目自己的随机数。同一篇删掉后再添加会得到新任务号，
// 收件箱里旧请求留下的文件就不会被当成新请求的结果；没有随机数的旧条目沿用 T100-R 的算法。
function paperIntakeBrowserToken(id, nonce = "") {
	return __recto_document_metadata.documentContentHash(`browser:${String(id || "")}${nonce ? `:${nonce}` : ""}`).slice(0, 12);
}

// 「指定程序」的合法形态：可执行文件（Windows / Linux），或 macOS 的 .app 应用包（是文件夹）。
function describePaperIntakeBrowserProgram(program, platform = process.platform) {
	const value = String(program || "").trim();
	if (!value) return "";
	try {
		const stat = __recto_runtime.fs.statSync(value);
		if (platform === "darwin" && /\.app\/?$/i.test(value) && stat.isDirectory()) return "app";
		return stat.isFile() ? "file" : "";
	} catch { return ""; }
}

function parsePaperIntakeBrowserFile(name) {
	const match = String(name || "").match(PAPER_INTAKE_BROWSER_FILE);
	return match ? { token: match[1].toLowerCase(), ext: match[2].toLowerCase() } : null;
}

function decodePaperIntakeEntities(value) {
	return String(value || "")
		.replace(/&#x([0-9a-f]+);/gi, (_, hex) => { const code = parseInt(hex, 16); return code > 0 && code < 0x110000 ? String.fromCodePoint(code) : " "; })
		.replace(/&#(\d+);/g, (_, dec) => { const code = Number(dec); return code > 0 && code < 0x110000 ? String.fromCodePoint(code) : " "; })
		.replace(/&nbsp;/g, " ").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, "\"").replace(/&#39;|&apos;/g, "'").replace(/&amp;/g, "&");
}

// 摘要清洗：去掉 JATS/HTML 标签与开头的「Abstract」字样，保留段落；太短、太长或只有版权声明的一律不要。
function cleanPaperIntakeAbstract(value) {
	let text = String(value || "");
	if (!text.trim()) return "";
	text = text.replace(/<(jats:)?title\b[^>]*>[\s\S]*?<\/(jats:)?title>/gi, " ")
		.replace(/<\/?(jats:)?(p|sec)\b[^>]*>/gi, "\n").replace(/<br\s*\/?>/gi, "\n").replace(/<[^>]+>/g, " ");
	text = decodePaperIntakeEntities(text);
	const paragraphs = text.split(/\n+/).map(line => line.replace(/\s+/g, " ").trim()).filter(Boolean);
	text = paragraphs.join("\n\n").replace(/^(abstract|summary|摘要)\s*[:：.—–-]?\s*/i, "").trim();
	if (text.length < PAPER_INTAKE_ABSTRACT_MIN || text.length > PAPER_INTAKE_ABSTRACT_MAX) return "";
	if (/^(©|\(c\)|copyright)/i.test(text) && text.length < 400) return "";
	return text;
}

function rebuildOpenAlexAbstract(index) {
	if (!index || typeof index !== "object" || Array.isArray(index)) return "";
	const words = [];
	let count = 0;
	for (const [word, positions] of Object.entries(index)) {
		if (!Array.isArray(positions)) return "";
		for (const position of positions) {
			if (!Number.isInteger(position) || position < 0 || position > 5000) return "";
			words[position] = word;
			if (++count > 5000) return "";
		}
	}
	// 稀疏数组的 some() 会跳过空位，必须逐位检查：有空位说明索引不完整，宁可不要。
	for (let index = 0; index < words.length; index++) if (words[index] === undefined) return "";
	return words.join(" ");
}

function cleanPaperIntakeKeywords(value) {
	const raw = (Array.isArray(value) ? value : [value]).flatMap(item => String(item || "").split(/[;,；，]/));
	const seen = new Set();
	const out = [];
	for (const item of raw) {
		const name = decodePaperIntakeEntities(String(item || "")).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
		const key = name.toLowerCase();
		if (name.length < 2 || name.length > 80 || /^\d+$/.test(name) || seen.has(key)) continue;
		seen.add(key);
		out.push(name);
		if (out.length >= 20) break;
	}
	return out;
}

// 只补缺：已有摘要（如 Agent 给的已核实元数据）不被覆盖；页面摘要（force）优先于数据库来源。
function applyPaperIntakeFieldEnrichment(metadata, enrichment = {}, sources = {}) {
	const base = __recto_zotero_metadata.normalizeZoteroItemMetadata(metadata);
	if (!base) return { metadata: base, sources: { ...sources } };
	const fields = { ...base.fields };
	const nextSources = { ...sources };
	const abstract = (enrichment.abstracts || []).map(item => ({ source: item.source, text: cleanPaperIntakeAbstract(item.text) }))
		.filter(item => item.text && PAPER_INTAKE_ABSTRACT_SOURCES.includes(item.source))
		.sort((a, b) => PAPER_INTAKE_ABSTRACT_SOURCES.indexOf(a.source) - PAPER_INTAKE_ABSTRACT_SOURCES.indexOf(b.source))[0];
	if (abstract && (!fields[__recto_zotero_metadata.ZOTERO_ABSTRACT_FIELD] || (abstract.source === "page" && nextSources[__recto_zotero_metadata.ZOTERO_ABSTRACT_FIELD] && nextSources[__recto_zotero_metadata.ZOTERO_ABSTRACT_FIELD] !== "input"))) {
		fields[__recto_zotero_metadata.ZOTERO_ABSTRACT_FIELD] = abstract.text;
		nextSources[__recto_zotero_metadata.ZOTERO_ABSTRACT_FIELD] = abstract.source;
	} else if (fields[__recto_zotero_metadata.ZOTERO_ABSTRACT_FIELD] && !nextSources[__recto_zotero_metadata.ZOTERO_ABSTRACT_FIELD]) {
		nextSources[__recto_zotero_metadata.ZOTERO_ABSTRACT_FIELD] = "input";
	}
	const tags = [...base.tags];
	const keywords = cleanPaperIntakeKeywords(enrichment.keywords || []);
	for (const name of keywords) {
		if (!tags.some(tag => tag.name.toLowerCase() === name.toLowerCase())) tags.push({ name, type: "automatic" });
	}
	if (keywords.length) nextSources.tags = "page";
	return { metadata: __recto_zotero_metadata.normalizeZoteroItemMetadata({ ...base, fields, tags }), sources: nextSources };
}

// 扩展写的页面元数据只当数据读：限定字段与类型，长度在清洗时再卡一次。
function parsePaperIntakePageMetadata(text) {
	let data;
	try { data = JSON.parse(String(text || "")); } catch { return null; }
	if (!data || typeof data !== "object" || Array.isArray(data) || data.version !== 1) return null;
	const abstract = typeof data.abstract === "string" ? data.abstract.slice(0, 20000) : "";
	const keywords = Array.isArray(data.keywords) ? data.keywords.filter(item => typeof item === "string").slice(0, 40) : [];
	// T128：扩展顺带读到的论文身份（题名、DOI、作者），供只有论文页链接的待补认出是哪篇。
	const title = typeof data.title === "string" ? data.title.replace(/\s+/g, " ").trim().slice(0, 500) : "";
	const doi = typeof data.doi === "string" ? normalizePaperIntakeDoi(data.doi) : "";
	const authors = Array.isArray(data.authors) ? data.authors.filter(item => typeof item === "string" && item.trim()).map(item => item.trim().slice(0, 120)).slice(0, 50) : [];
	if (!abstract && !keywords.length && !title && !doi) return null;
	return { abstract, keywords, title, doi, authors };
}

// T128 起「只有论文页链接」的待补也交给扩展：它从页面读题名、DOI、作者，收件时据此认出是哪篇再核对 PDF。
function buildPaperIntakeBrowserUrl(item) {
	if (!item || item.localFile) return "";
	const token = paperIntakeBrowserToken(item.id, item.browserNonce);
	const doi = normalizePaperIntakeDoi(item.doi);
	let base = doi && !doi.startsWith("10.48550/") ? `https://doi.org/${doi}`
		: item.arxivId ? `https://arxiv.org/abs/${item.arxivId}` : (item.links || []).find(link => /^https?:\/\//i.test(link)) || "";
	if (!base) return "";
	return `${base}${base.includes("#") ? "&" : "#"}recto-intake=${token}`;
}

// T183：Edge/Chrome 缓存解压扩展的后台脚本，Recto 改写 companions/ 里的扩展文件后浏览器仍跑旧代码，要用户在扩展页手动重新加载。
// 是否该提醒一次：内置版本比基准新。基准 = 上次提醒过的版本；没有记录时用本会话覆盖前磁盘上的版本（首次启用本功能时不误报）。
function paperIntakeExtensionReloadDue({ embedded = "", previousDisk = "", noticed = "" } = {}) {
	if (!__recto_update.isRectoPluginVersion(embedded)) return false;
	const baseline = __recto_update.isRectoPluginVersion(noticed) ? noticed : __recto_update.isRectoPluginVersion(previousDisk) ? previousDisk : "";
	return !!baseline && __recto_update.compareRectoPluginVersions(embedded, baseline) > 0;
}

function readRectoCompanionManifestVersion(text) {
	try {
		const version = JSON.parse(String(text == null ? "" : text)).version;
		return __recto_update.isRectoPluginVersion(version) ? String(version).trim() : "";
	} catch { return ""; }
}

function paperIntakeTokenFromFileName(name) {
	const parsed = parsePaperIntakeBrowserFile(name);
	return parsed && parsed.ext === "pdf" ? parsed.token : "";
}

Object.defineProperty(module.exports, "PAPER_INTAKE_MAX_PDF_BYTES", {
	enumerable: true,
	configurable: true,
	get() { return PAPER_INTAKE_MAX_PDF_BYTES; },
});
Object.defineProperty(module.exports, "PAPER_INTAKE_MAX_ATTEMPTS", {
	enumerable: true,
	configurable: true,
	get() { return PAPER_INTAKE_MAX_ATTEMPTS; },
});
Object.defineProperty(module.exports, "PAPER_INTAKE_VERSION_RANK", {
	enumerable: true,
	configurable: true,
	get() { return PAPER_INTAKE_VERSION_RANK; },
});
Object.defineProperty(module.exports, "PAPER_INTAKE_SOURCE_RANK", {
	enumerable: true,
	configurable: true,
	get() { return PAPER_INTAKE_SOURCE_RANK; },
});
Object.defineProperty(module.exports, "PAPER_INTAKE_EDITIONS", {
	enumerable: true,
	configurable: true,
	get() { return PAPER_INTAKE_EDITIONS; },
});
Object.defineProperty(module.exports, "PAPER_INTAKE_REASONS", {
	enumerable: true,
	configurable: true,
	get() { return PAPER_INTAKE_REASONS; },
});
Object.defineProperty(module.exports, "PAPER_INTAKE_BOT_MARKERS", {
	enumerable: true,
	configurable: true,
	get() { return PAPER_INTAKE_BOT_MARKERS; },
});
Object.defineProperty(module.exports, "PAPER_INTAKE_ACCESS_MARKERS", {
	enumerable: true,
	configurable: true,
	get() { return PAPER_INTAKE_ACCESS_MARKERS; },
});
Object.defineProperty(module.exports, "PAPER_INTAKE_ARXIV_ID", {
	enumerable: true,
	configurable: true,
	get() { return PAPER_INTAKE_ARXIV_ID; },
});
Object.defineProperty(module.exports, "PAPER_INTAKE_ARXIV_URL", {
	enumerable: true,
	configurable: true,
	get() { return PAPER_INTAKE_ARXIV_URL; },
});
Object.defineProperty(module.exports, "PAPER_INTAKE_DOI_IN_TEXT", {
	enumerable: true,
	configurable: true,
	get() { return PAPER_INTAKE_DOI_IN_TEXT; },
});
Object.defineProperty(module.exports, "PAPER_INTAKE_CROSSREF_TYPES", {
	enumerable: true,
	configurable: true,
	get() { return PAPER_INTAKE_CROSSREF_TYPES; },
});
Object.defineProperty(module.exports, "normalizePaperIntakeDoi", {
	enumerable: true,
	configurable: true,
	get() { return normalizePaperIntakeDoi; },
});
Object.defineProperty(module.exports, "normalizePaperIntakeArxivId", {
	enumerable: true,
	configurable: true,
	get() { return normalizePaperIntakeArxivId; },
});
Object.defineProperty(module.exports, "paperIntakeWords", {
	enumerable: true,
	configurable: true,
	get() { return paperIntakeWords; },
});
Object.defineProperty(module.exports, "paperIntakeTitleKey", {
	enumerable: true,
	configurable: true,
	get() { return paperIntakeTitleKey; },
});
Object.defineProperty(module.exports, "paperIntakeSimilarity", {
	enumerable: true,
	configurable: true,
	get() { return paperIntakeSimilarity; },
});
Object.defineProperty(module.exports, "paperIntakeRowKey", {
	enumerable: true,
	configurable: true,
	get() { return paperIntakeRowKey; },
});
Object.defineProperty(module.exports, "parsePaperIntakeInput", {
	enumerable: true,
	configurable: true,
	get() { return parsePaperIntakeInput; },
});
Object.defineProperty(module.exports, "addPaperIntakeCandidate", {
	enumerable: true,
	configurable: true,
	get() { return addPaperIntakeCandidate; },
});
Object.defineProperty(module.exports, "collectOpenAlexPaperIntake", {
	enumerable: true,
	configurable: true,
	get() { return collectOpenAlexPaperIntake; },
});
Object.defineProperty(module.exports, "collectUnpaywallPaperIntake", {
	enumerable: true,
	configurable: true,
	get() { return collectUnpaywallPaperIntake; },
});
Object.defineProperty(module.exports, "collectSemanticScholarPaperIntake", {
	enumerable: true,
	configurable: true,
	get() { return collectSemanticScholarPaperIntake; },
});
Object.defineProperty(module.exports, "collectCrossrefPaperIntake", {
	enumerable: true,
	configurable: true,
	get() { return collectCrossrefPaperIntake; },
});
Object.defineProperty(module.exports, "paperIntakePublisherRuleUrls", {
	enumerable: true,
	configurable: true,
	get() { return paperIntakePublisherRuleUrls; },
});
Object.defineProperty(module.exports, "decodePaperIntakeXmlText", {
	enumerable: true,
	configurable: true,
	get() { return decodePaperIntakeXmlText; },
});
Object.defineProperty(module.exports, "parseArxivAtomPaperIntake", {
	enumerable: true,
	configurable: true,
	get() { return parseArxivAtomPaperIntake; },
});
Object.defineProperty(module.exports, "rankPaperIntakeCandidates", {
	enumerable: true,
	configurable: true,
	get() { return rankPaperIntakeCandidates; },
});
Object.defineProperty(module.exports, "classifyPaperIntakeResponse", {
	enumerable: true,
	configurable: true,
	get() { return classifyPaperIntakeResponse; },
});
Object.defineProperty(module.exports, "extractPaperIntakeCitationPdfUrl", {
	enumerable: true,
	configurable: true,
	get() { return extractPaperIntakeCitationPdfUrl; },
});
Object.defineProperty(module.exports, "extractPaperIntakeLandingIdentity", {
	enumerable: true,
	configurable: true,
	get() { return extractPaperIntakeLandingIdentity; },
});
Object.defineProperty(module.exports, "isPaperIntakePdfBytes", {
	enumerable: true,
	configurable: true,
	get() { return isPaperIntakePdfBytes; },
});
Object.defineProperty(module.exports, "getPaperIntakeCreatorWords", {
	enumerable: true,
	configurable: true,
	get() { return getPaperIntakeCreatorWords; },
});
Object.defineProperty(module.exports, "checkPaperIntakePdfIdentity", {
	enumerable: true,
	configurable: true,
	get() { return checkPaperIntakePdfIdentity; },
});
Object.defineProperty(module.exports, "isPaperIntakeInfoTitle", {
	enumerable: true,
	configurable: true,
	get() { return isPaperIntakeInfoTitle; },
});
Object.defineProperty(module.exports, "pickPaperIntakeTitleLine", {
	enumerable: true,
	configurable: true,
	get() { return pickPaperIntakeTitleLine; },
});
Object.defineProperty(module.exports, "collectPaperIntakeFileHints", {
	enumerable: true,
	configurable: true,
	get() { return collectPaperIntakeFileHints; },
});
Object.defineProperty(module.exports, "isRectoFileDrag", {
	enumerable: true,
	configurable: true,
	get() { return isRectoFileDrag; },
});
Object.defineProperty(module.exports, "describePaperIntakeDropReport", {
	enumerable: true,
	configurable: true,
	get() { return describePaperIntakeDropReport; },
});
Object.defineProperty(module.exports, "findPaperIntakeFileDuplicate", {
	enumerable: true,
	configurable: true,
	get() { return findPaperIntakeFileDuplicate; },
});
Object.defineProperty(module.exports, "guessPaperIntakeFileTitle", {
	enumerable: true,
	configurable: true,
	get() { return guessPaperIntakeFileTitle; },
});
Object.defineProperty(module.exports, "resolvePaperIntakeReason", {
	enumerable: true,
	configurable: true,
	get() { return resolvePaperIntakeReason; },
});
Object.defineProperty(module.exports, "splitPaperIntakePersonName", {
	enumerable: true,
	configurable: true,
	get() { return splitPaperIntakePersonName; },
});
Object.defineProperty(module.exports, "formatPaperIntakeDateParts", {
	enumerable: true,
	configurable: true,
	get() { return formatPaperIntakeDateParts; },
});
Object.defineProperty(module.exports, "buildPaperIntakeMetadata", {
	enumerable: true,
	configurable: true,
	get() { return buildPaperIntakeMetadata; },
});
Object.defineProperty(module.exports, "createPaperIntakeRecordId", {
	enumerable: true,
	configurable: true,
	get() { return createPaperIntakeRecordId; },
});
Object.defineProperty(module.exports, "isLocalPaperRecord", {
	enumerable: true,
	configurable: true,
	get() { return isLocalPaperRecord; },
});
Object.defineProperty(module.exports, "normalizePaperIntakeCollectionParts", {
	enumerable: true,
	configurable: true,
	get() { return normalizePaperIntakeCollectionParts; },
});
Object.defineProperty(module.exports, "buildLocalPaperImportTask", {
	enumerable: true,
	configurable: true,
	get() { return buildLocalPaperImportTask; },
});
Object.defineProperty(module.exports, "findPaperIntakeDuplicate", {
	enumerable: true,
	configurable: true,
	get() { return findPaperIntakeDuplicate; },
});
Object.defineProperty(module.exports, "fingerprintPaperIntakePdfText", {
	enumerable: true,
	configurable: true,
	get() { return fingerprintPaperIntakePdfText; },
});
Object.defineProperty(module.exports, "matchPaperIntakeInbox", {
	enumerable: true,
	configurable: true,
	get() { return matchPaperIntakeInbox; },
});
Object.defineProperty(module.exports, "PAPER_INTAKE_RESOLVE_CONCURRENCY", {
	enumerable: true,
	configurable: true,
	get() { return PAPER_INTAKE_RESOLVE_CONCURRENCY; },
});
Object.defineProperty(module.exports, "PAPER_INTAKE_RESOLVE_AHEAD", {
	enumerable: true,
	configurable: true,
	get() { return PAPER_INTAKE_RESOLVE_AHEAD; },
});
Object.defineProperty(module.exports, "PAPER_INTAKE_HOST_GAP_MS", {
	enumerable: true,
	configurable: true,
	get() { return PAPER_INTAKE_HOST_GAP_MS; },
});
Object.defineProperty(module.exports, "PAPER_INTAKE_DEFAULT_HOST_GAP_MS", {
	enumerable: true,
	configurable: true,
	get() { return PAPER_INTAKE_DEFAULT_HOST_GAP_MS; },
});
Object.defineProperty(module.exports, "PAPER_INTAKE_CONCURRENT_HOSTS", {
	enumerable: true,
	configurable: true,
	get() { return PAPER_INTAKE_CONCURRENT_HOSTS; },
});
Object.defineProperty(module.exports, "paperIntakeHostPolicy", {
	enumerable: true,
	configurable: true,
	get() { return paperIntakeHostPolicy; },
});
Object.defineProperty(module.exports, "PAPER_INTAKE_BROWSER_BATCH", {
	enumerable: true,
	configurable: true,
	get() { return PAPER_INTAKE_BROWSER_BATCH; },
});
Object.defineProperty(module.exports, "PAPER_INTAKE_BROWSER_GAP_MS", {
	enumerable: true,
	configurable: true,
	get() { return PAPER_INTAKE_BROWSER_GAP_MS; },
});
Object.defineProperty(module.exports, "PAPER_INTAKE_BROWSER_FILE", {
	enumerable: true,
	configurable: true,
	get() { return PAPER_INTAKE_BROWSER_FILE; },
});
Object.defineProperty(module.exports, "PAPER_INTAKE_NO_FILE_HINT_MS", {
	enumerable: true,
	configurable: true,
	get() { return PAPER_INTAKE_NO_FILE_HINT_MS; },
});
Object.defineProperty(module.exports, "PAPER_INTAKE_REDETECT_MS", {
	enumerable: true,
	configurable: true,
	get() { return PAPER_INTAKE_REDETECT_MS; },
});
Object.defineProperty(module.exports, "PAPER_INTAKE_SYSTEM_FILES", {
	enumerable: true,
	configurable: true,
	get() { return PAPER_INTAKE_SYSTEM_FILES; },
});
Object.defineProperty(module.exports, "PAPER_INTAKE_ABSTRACT_MIN", {
	enumerable: true,
	configurable: true,
	get() { return PAPER_INTAKE_ABSTRACT_MIN; },
});
Object.defineProperty(module.exports, "PAPER_INTAKE_ABSTRACT_MAX", {
	enumerable: true,
	configurable: true,
	get() { return PAPER_INTAKE_ABSTRACT_MAX; },
});
Object.defineProperty(module.exports, "PAPER_INTAKE_PAGE_META_MAX_BYTES", {
	enumerable: true,
	configurable: true,
	get() { return PAPER_INTAKE_PAGE_META_MAX_BYTES; },
});
Object.defineProperty(module.exports, "PAPER_INTAKE_ABSTRACT_SOURCES", {
	enumerable: true,
	configurable: true,
	get() { return PAPER_INTAKE_ABSTRACT_SOURCES; },
});
Object.defineProperty(module.exports, "paperIntakeBrowserToken", {
	enumerable: true,
	configurable: true,
	get() { return paperIntakeBrowserToken; },
});
Object.defineProperty(module.exports, "describePaperIntakeBrowserProgram", {
	enumerable: true,
	configurable: true,
	get() { return describePaperIntakeBrowserProgram; },
});
Object.defineProperty(module.exports, "parsePaperIntakeBrowserFile", {
	enumerable: true,
	configurable: true,
	get() { return parsePaperIntakeBrowserFile; },
});
Object.defineProperty(module.exports, "decodePaperIntakeEntities", {
	enumerable: true,
	configurable: true,
	get() { return decodePaperIntakeEntities; },
});
Object.defineProperty(module.exports, "cleanPaperIntakeAbstract", {
	enumerable: true,
	configurable: true,
	get() { return cleanPaperIntakeAbstract; },
});
Object.defineProperty(module.exports, "rebuildOpenAlexAbstract", {
	enumerable: true,
	configurable: true,
	get() { return rebuildOpenAlexAbstract; },
});
Object.defineProperty(module.exports, "cleanPaperIntakeKeywords", {
	enumerable: true,
	configurable: true,
	get() { return cleanPaperIntakeKeywords; },
});
Object.defineProperty(module.exports, "applyPaperIntakeFieldEnrichment", {
	enumerable: true,
	configurable: true,
	get() { return applyPaperIntakeFieldEnrichment; },
});
Object.defineProperty(module.exports, "parsePaperIntakePageMetadata", {
	enumerable: true,
	configurable: true,
	get() { return parsePaperIntakePageMetadata; },
});
Object.defineProperty(module.exports, "buildPaperIntakeBrowserUrl", {
	enumerable: true,
	configurable: true,
	get() { return buildPaperIntakeBrowserUrl; },
});
Object.defineProperty(module.exports, "paperIntakeExtensionReloadDue", {
	enumerable: true,
	configurable: true,
	get() { return paperIntakeExtensionReloadDue; },
});
Object.defineProperty(module.exports, "readRectoCompanionManifestVersion", {
	enumerable: true,
	configurable: true,
	get() { return readRectoCompanionManifestVersion; },
});
Object.defineProperty(module.exports, "paperIntakeTokenFromFileName", {
	enumerable: true,
	configurable: true,
	get() { return paperIntakeTokenFromFileName; },
});