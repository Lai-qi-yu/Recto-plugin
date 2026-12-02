"use strict";

// Document identity, language, frontmatter, and format baselines

// Extracted from main.js lines 4785-5090.

const __recto_backend_model = require("../backend/model.js");
const __recto_runtime = require("../runtime.js");
const __recto_ui_i18n = require("../ui/i18n.js");
const __recto_zotero_metadata = require("../zotero/metadata.js");

function normalizeRectoUuid(value) {
	const clean = String(value || "").trim().toLowerCase();
	return /^[a-f0-9]{8}-[a-f0-9]{4}-[1-5][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(clean) ? clean : "";
}

// 文档语言独立保存；仅全新安装时由 Obsidian 语言初始化。
function normalizeDocumentLanguage(value) {
	const input = typeof value === "string" ? { id: value } : value;
	if (!input || typeof input.id !== "string") return null;
	const raw = input.id.trim();
	if (/^custom-[a-f0-9]{64}$/.test(raw)) {
		const name = String(input.name || "").normalize("NFC").trim();
		if (!name || name.length > 120 || /[\x00-\x1f\x7f]/.test(name) || input.confirmed !== true) return null;
		const id = `custom-${__recto_runtime.crypto.createHash("sha256").update(name.toLocaleLowerCase("en")).digest("hex")}`;
		return id === raw ? { id, name, prefix: id, confirmed: true } : null;
	}
	const aliases = { "zh-cn": "zh-Hans", "zh-sg": "zh-Hans", "zh-tw": "zh-Hant", "zh-hk": "zh-Hant", "zh-mo": "zh-Hant", "en-us": "en", "en-gb": "en", "ja-jp": "ja", "简体中文": "zh-Hans", "繁体中文": "zh-Hant", "英语": "en", "英文": "en", "日语": "ja", "english": "en", "japanese": "ja", "simplified chinese": "zh-Hans", "traditional chinese": "zh-Hant" };
	let id = aliases[raw.toLowerCase()] || raw;
	if (!/^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/i.test(id) || /^(?:und|mul|zxx|unknown|jp|zht)$/i.test(id)) return null;
	try {
		const locale = new Intl.Locale(id);
		id = locale.baseName;
		if (locale.language === "zh") {
			const script = locale.script || (/^(TW|HK|MO)$/.test(locale.region || "") ? "Hant" : /^(CN|SG)$/.test(locale.region || "") ? "Hans" : "");
			id = script ? `zh-${script}` : "zh";
		} else id = locale.script && locale.script !== new Intl.Locale(locale.language).maximize().script ? `${locale.language}-${locale.script}` : locale.language;
		const name = new Intl.DisplayNames(["en"], { type: "language", fallback: "none" }).of(id);
		if (!name || name === id) return null;
		return { id, name, prefix: id === "zh-Hans" ? "zh" : id === "zh-Hant" ? "zht" : ["ch", "br", "src"].includes(id.toLowerCase()) ? `lang-${id.toLowerCase()}` : id.toLowerCase() };
	} catch { return null; }
}

function migrateDocumentLanguages(settings, remote = {}) {
	const current = settings.documentLanguages || {};
	const validTarget = value => { const target = normalizeDocumentLanguage(value); return target && target.id !== "zh" ? target : null; };
	const legacy = value => ["zh-CN", "en-US", "ja-JP"].includes(value) ? validTarget(value) : null;
	const target = validTarget(current.translationTarget) || validTarget(remote.documentLanguages && remote.documentLanguages.translationTarget)
		|| legacy(settings.backendOutputLanguage) || validTarget(remote.translationTargetLanguage)
		|| legacy(settings.backendTranslationTargetLanguage) || legacy(remote.outputLanguage) || normalizeDocumentLanguage("zh-Hans");
	const summary = normalizeDocumentLanguage(current.summaryLanguage || remote.documentLanguages?.summaryLanguage);
	if (current.unifiedOutput === true) return { version: 1, unifiedOutput: true, translationTarget: target, summaryLanguage: target.id, ocrLanguage: "auto" };
	return { version: 1, translationTarget: target, summaryLanguage: summary && ["zh-Hans", "en"].includes(summary.id) ? summary.id : "zh-Hans", ocrLanguage: typeof current.ocrLanguage === "string" ? current.ocrLanguage : (remote.documentLanguages?.ocrLanguage || "ch") };
}

// T88-D: bounded, local-only evidence from body text; OCR packs are unrelated.
function detectDocumentSourceLanguage(markdown) {
	const text = String(markdown || "").replace(/^\uFEFF?---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/, "")
		.replace(/<!--[\s\S]*?-->/g, "").replace(/^\s*(`{3,}|~{3,})[^\n]*\n[\s\S]*?^\s*\1[^\n]*(?:\n|$)/gm, "")
		.replace(/\$\$[\s\S]*?\$\$|\\\[[\s\S]*?\\\]/g, " ").replace(/\$[^$\n]+\$|`[^`\n]+`/g, " ")
		.replace(/^\s*#{1,6}\s*(?:references|bibliography|\u53c2\u8003\u6587\u732e|\u53c3\u8003\u6587\u737b)\s*\^?[^\n]*\n[\s\S]*$/im, "")
		.replace(/!?\[[^\]]*\]\([^)]*\)|!?\[\[[^\]]*\]\]|https?:\/\/\S+|\^rc-[\w-]+/g, " ")
		.replace(/^\s*(?:#{1,6}\s|\|).*$/gm, "").replace(/\s+/g, " ").trim();
	if (!text) return { language: null, strong: false };
	const lexicons = {
		en: "the of and to is for that with are this as by on be can from which these we our was were has have their not",
		fr: "le la les des une est sont dans pour avec cette ces nous notre sur qui que aux du par pas",
		de: "der die das den dem des und ist sind mit für von auf ein eine einer einem wird werden nicht auch sich",
		es: "el los las una es son para con esta este estos estas que del por se como más pero sus",
		pt: "os as uma são para com esta este estes estas que dos das pelo pela não mais também entre",
		it: "il lo gli una sono per con questa questo questi queste che della delle degli nel nella non più",
		nl: "het een van en zijn voor met deze dit die dat wordt worden niet ook door bij als",
	};
	const dictionaries = Object.entries(lexicons).map(([id, words]) => [id, new Set(words.split(" "))]);
	const classify = sample => {
		const letters = sample.match(/\p{L}/gu) || [];
		if (letters.length < 40) return null;
		const count = pattern => letters.filter(ch => pattern.test(ch)).length;
		const han = count(/\p{Script=Han}/u), kana = count(/[\p{Script=Hiragana}\p{Script=Katakana}]/u);
		if (kana >= 5 && (kana + han) / letters.length > 0.5) return "ja";
		if (han / letters.length > 0.45) {
			// Distinct forms only; shared Han characters cannot establish writing form.
			const simplified = new Set(sample.match(/[\u8fd9\u4e3a\u56fd\u5b66\u672f\u7535\u7f51\u4e0e\u4e2a\u65f6\u8fdb\u53d1\u5e94\u5bf9\u540e\u4ece\u73b0\u6570\u5b9e\u5173\u8fc7\u79cd\u4f53\u53d8\u4f20\u4f18\u8f83\u5c06\u4e1a\u4e1c\u573a\u98ce\u65e0\u4e8e]/g) || []).size;
			const traditional = new Set(sample.match(/[\u9019\u70ba\u570b\u5b78\u8853\u96fb\u7db2\u8207\u500b\u6642\u9032\u767c\u61c9\u5c0d\u5f8c\u5f9e\u73fe\u6578\u5be6\u95dc\u904e\u7a2e\u9ad4\u8b8a\u50b3\u512a\u8f03\u5c07\u696d\u6771\u5834\u98a8\u7121\u65bc]/g) || []).size;
			if (simplified >= 3 && simplified > traditional * 3) return "zh-Hans";
			if (traditional >= 3 && traditional > simplified * 3) return "zh-Hant";
			return "zh";
		}
		for (const [pattern, id] of [[/\p{Script=Hangul}/u, "ko"], [/\p{Script=Greek}/u, "el"], [/\p{Script=Thai}/u, "th"],
			[/\p{Script=Hebrew}/u, "he"], [/\p{Script=Armenian}/u, "hy"], [/\p{Script=Georgian}/u, "ka"], [/\p{Script=Tamil}/u, "ta"], [/\p{Script=Telugu}/u, "te"]]) {
			if (count(pattern) / letters.length > 0.7) return id;
		}
		// Cyrillic/Arabic/Devanagari identify scripts, not a unique language. Stay uncertain.
		if (count(/\p{Script=Latin}/u) / letters.length < 0.85) return null;
		const words = sample.toLocaleLowerCase("en").match(/\p{L}+/gu) || [];
		const ranked = dictionaries.map(([id, dict]) => {
			const hits = words.filter(word => dict.has(word));
			return { id, count: hits.length, distinct: new Set(hits).size };
		}).sort((a, b) => b.count - a.count);
		const best = ranked[0];
		return best.count >= 6 && best.distinct >= 4 && best.count / words.length >= 0.1 && best.count > ranked[1].count * 1.35 ? best.id : null;
	};
	const totalChunks = Math.ceil(text.length / 1200), votes = new Map();
	let sampled = 0;
	for (let i = 0; i < Math.min(9, totalChunks); i++) {
		const index = totalChunks <= 9 ? i : Math.round(i * (totalChunks - 1) / 8);
		const sample = text.slice(index * 1200, (index + 1) * 1200);
		if ((sample.match(/\p{L}/gu) || []).length < 40) continue;
		sampled++;
		const id = classify(sample);
		if (id) votes.set(id, (votes.get(id) || 0) + 1);
	}
	const best = [...votes].sort((a, b) => b[1] - a[1])[0];
	if (!best || best[1] / sampled < 0.7) return { language: null, strong: false };
	return { language: normalizeDocumentLanguage(best[0]), strong: best[1] >= 2 };
}

function resolveDocumentSourceLanguage(markdown, zoteroMetadata) {
	const raw = __recto_zotero_metadata.getZoteroMetadataField(zoteroMetadata, "language");
	const aliases = { chinese: "zh", "中文": "zh", french: "fr", german: "de", spanish: "es", portuguese: "pt", italian: "it", korean: "ko", russian: "ru" };
	// Zotero's computerProgram language means programming language, not publication language.
	const candidate = zoteroMetadata?.itemType === "computerProgram" ? null : normalizeDocumentLanguage(aliases[raw.toLowerCase()] || raw.replace(/_/g, "-"));
	const detected = detectDocumentSourceLanguage(markdown);
	if (candidate && candidate.id !== "zh") {
		if (detected.strong && detected.language && detected.language.id !== "zh" && detected.language.id !== candidate.id) {
			return { source: detected.language, evidence: "detected" };
		}
		return { source: candidate, evidence: "zotero" };
	}
	if (detected.language && detected.language.id !== "zh") return { source: detected.language, evidence: "detected" };
	return { source: normalizeDocumentLanguage("en"), evidence: "fallback" };
}

function documentArtifactPath(folder, stem, prefix) {
	if (!/^[a-z][a-z0-9-]*$/.test(prefix) || prefix.length > 72) throw new Error("Invalid document language prefix");
	const safeStem = String(stem || "").normalize("NFC");
	if (!safeStem || /[\\/:*?"<>|\x00-\x1f]/.test(safeStem) || /[. ]$/.test(safeStem)) throw new Error("Invalid document stem");
	// Never truncate: a path that cannot fit must be rejected, not made to collide.
	if (`${prefix}-${safeStem}.md`.length > 240) throw new Error("Document filename is too long");
	return __recto_runtime.obsidian.normalizePath(`${folder}/${prefix}-${safeStem}.md`);
}

function documentContentHash(markdown) {
	return __recto_runtime.crypto.createHash("sha256").update(String(markdown)).digest("hex");
}

function isRectoGeneratedSource(file, markdown) {
	return /^src-.+\.md$/i.test(file.name) && __recto_zotero_metadata.parseSimpleFrontmatter(markdown)["recto-artifact-role"] === "source";
}

function withDocumentArtifactMetadata(markdown, fields) {
	let text = String(markdown).replace(/\r\n/g, "\n");
	if (!text.startsWith("---\n")) text = `---\n---\n\n${text}`;
	const end = text.indexOf("\n---", 3);
	if (end < 0) throw new Error("Invalid artifact frontmatter");
	let head = text.slice(4, end);
	for (const [key, value] of Object.entries(fields)) {
		head = head.replace(new RegExp(`^${key}:.*(?:\\n|$)`, "gm"), "");
		head += `\n${key}: ${JSON.stringify(value)}`;
	}
	return `---\n${head.trim()}${text.slice(end)}`;
}

function documentLanguageText(zh, en) { return __recto_ui_i18n.activeRectoUiLocale === "en" ? en : zh; }

function confirmedDocumentLanguage(value) {
	const standard = normalizeDocumentLanguage(value);
	if (standard) return standard;
	const name = String(value || "").normalize("NFC").trim();
	const matches = new Set();
	for (const locale of ["en", "zh-CN"]) {
		const names = new Intl.DisplayNames([locale], { type: "language", fallback: "none" });
		for (let a = 97; a <= 122; a++) for (let b = 97; b <= 122; b++) {
			const tag = String.fromCharCode(a, b);
			if (names.of(tag)?.toLocaleLowerCase("en") === name.toLocaleLowerCase("en")) matches.add(tag);
		}
	}
	if (matches.size === 1) return normalizeDocumentLanguage([...matches][0]);
	const id = `custom-${__recto_runtime.crypto.createHash("sha256").update(name.toLocaleLowerCase("en")).digest("hex")}`;
	return normalizeDocumentLanguage({ id, name, confirmed: true });
}

function createRectoDocumentId() {
	if (typeof __recto_runtime.crypto.randomUUID === "function") return __recto_runtime.crypto.randomUUID();
	const bytes = __recto_runtime.crypto.randomBytes(16);
	bytes[6] = (bytes[6] & 0x0f) | 0x40;
	bytes[8] = (bytes[8] & 0x3f) | 0x80;
	const hex = bytes.toString("hex");
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function parseRectoFrontmatter(markdown) {
	const text = String(markdown || "");
	if (!text.startsWith("---\n") && !text.startsWith("---\r\n")) return null;
	const lines = text.split(/\r?\n/);
	const end = lines.indexOf("---", 1);
	if (end < 0) return null;
	const values = {};
	for (const line of lines.slice(1, end)) {
		const match = line.match(/^([a-z0-9-]+):\s*(.*?)\s*$/i);
		if (!match) continue;
		let value = match[2];
		if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
		if ([__recto_backend_model.RECTO_DOCUMENT_ID_KEY, __recto_backend_model.RECTO_SOURCE_REVISION_ID_KEY, __recto_backend_model.RECTO_SIDECAR_KEY].includes(match[1])) values[match[1]] = value;
	}
	return {
		documentId: String(values[__recto_backend_model.RECTO_DOCUMENT_ID_KEY] || "").trim(),
		sourceRevisionId: String(values[__recto_backend_model.RECTO_SOURCE_REVISION_ID_KEY] || "").trim(),
		sidecarPath: String(values[__recto_backend_model.RECTO_SIDECAR_KEY] || "").trim(),
	};
}

function scanRectoBlockAnchors(markdown) {
	const anchors = [];
	const duplicateOrdinals = new Set();
	const seen = new Set();
	String(markdown || "").split(/\r?\n/).forEach((line, lineIndex) => {
		const match = line.match(/(?:^|\s)\^rc-(\d{6})\s*$/);
		if (!match) return;
		const ordinalText = match[1];
		if (seen.has(ordinalText)) duplicateOrdinals.add(ordinalText);
		seen.add(ordinalText);
		anchors.push({
			ordinal: Number(ordinalText),
			ordinalText,
			line: lineIndex,
			kind: "native",
			marker: `^rc-${ordinalText}`,
		});
	});
	return { anchors, duplicateOrdinals: [...duplicateOrdinals].sort() };
}

function resolveRectoMarkdownProjection(markdown, sidecar) {
	const binding = parseRectoFrontmatter(markdown);
	if (!binding || !binding.documentId || !binding.sourceRevisionId) return { status: "unbound", binding, anchors: [], issues: ["frontmatter-binding-missing"] };
	if (!sidecar || !sidecar.document || !sidecar.sourceRevision) return { status: "sidecar-missing", binding, anchors: [], issues: ["sidecar-missing"] };
	if (binding.documentId !== sidecar.document.id || binding.sourceRevisionId !== sidecar.sourceRevision.id) {
		return { status: "revision-mismatch", binding, anchors: [], issues: ["frontmatter-sidecar-revision-mismatch"] };
	}
	const scan = scanRectoBlockAnchors(markdown);
	const sidecarBlocks = Array.isArray(sidecar.blocks) ? sidecar.blocks : [];
	const blocks = new Map(sidecarBlocks.map(block => [block.ordinal, block]));
	const issues = scan.duplicateOrdinals.map(value => `duplicate-anchor:${value}`);
	const anchors = scan.anchors.map(anchor => {
		const block = blocks.get(anchor.ordinal);
		if (!block) issues.push(`unknown-anchor:${anchor.ordinalText}`);
		else if (block.normalized && block.normalized.projection === "omitted") issues.push(`unexpected-anchor:${anchor.ordinalText}`);
		return { ...anchor, blockId: block ? block.id : null };
	});
	const anchored = new Set(scan.anchors.map(anchor => anchor.ordinal));
	for (const block of blocks.values()) {
		const projection = block && block.normalized && block.normalized.projection;
		if (projection === "omitted") continue;
		if (!anchored.has(block.ordinal)) issues.push(`missing-anchor:${String(block.ordinal).padStart(__recto_backend_model.RECTO_ANCHOR_WIDTH, "0")}`);
	}
	return { status: issues.length ? "degraded" : "ready", binding, anchors, issues };
}

// ── T166 原文「只差格式记号」算同一版本 ─────────────────────────────
// 库内论文翻译上传的是论文目录里的 Sidecar，不是 src- 正文；正文的哈希只是用来确认「原文没被换掉、没改结构」。
// 用户在原文上高亮 / 加粗（== ** __ ~~ * _）不改变内容与结构，却会让逐字哈希对不上。
// 基线 = { neutral: 去掉格式记号后的指纹, hashes: 同一指纹下见过的逐字哈希 }，只在 Recto 往原文写格式、
// 以及翻译提交时（指纹一致）往里加哈希；从没被 Recto 写过格式的原文没有基线，校验与原来完全一样。
// 任意 Markdown 翻译（输入就是正文本身）不会有基线，仍逐字严格校验。
const RECTO_SOURCE_FORMAT_BASELINE_MAX_HASHES = 64;

function documentFormatNeutralHash(markdown) {
	return documentContentHash(String(markdown || "").replace(/\r\n/g, "\n").replace(/[*_~=]/g, ""));
}

function normalizeRectoSourceFormatBaseline(baseline) {
	if (!baseline || typeof baseline !== "object" || !/^[a-f0-9]{64}$/.test(String(baseline.neutral || ""))) return null;
	const hashes = Array.isArray(baseline.hashes) ? baseline.hashes.filter(hash => /^[a-f0-9]{64}$/.test(String(hash))) : [];
	return hashes.length ? { neutral: baseline.neutral, hashes } : null;
}

// 原文现在的内容是否还算「记录里那一版」：逐字相同，或记录的哈希在基线里且现在的指纹没变。
function rectoSourceMatchesRecordedHash(markdown, expectedHash, baseline) {
	if (!expectedHash) return false;
	if (documentContentHash(markdown) === expectedHash) return true;
	const known = normalizeRectoSourceFormatBaseline(baseline);
	return !!known && known.hashes.includes(expectedHash) && known.neutral === documentFormatNeutralHash(markdown);
}

// 两个记录下来的哈希是否只差格式（两者都在同一基线里）。手上没有正文时用。
function rectoSourceHashesEquivalent(a, b, baseline) {
	if (a === b) return true; // 两边都没记（旧任务）也按原来的「相等」处理
	if (!a || !b) return false;
	const known = normalizeRectoSourceFormatBaseline(baseline);
	return !!known && known.hashes.includes(a) && known.hashes.includes(b);
}

function capRectoSourceFormatHashes(hashes) {
	if (hashes.length <= RECTO_SOURCE_FORMAT_BASELINE_MAX_HASHES) return hashes;
	// 最早的几个对应转换 / 翻译当时记下的哈希，留着；中间的丢掉。
	return [...hashes.slice(0, 8), ...hashes.slice(-(RECTO_SOURCE_FORMAT_BASELINE_MAX_HASHES - 8))];
}

// Recto 往原文写格式时调用：before / after 只差格式记号。指纹和已有基线不同（中间正文被人改过）就从 before 重新起一条基线，
// 这样「改过正文」的版本不会被算成和记录一致——记录里的哈希不在新基线里。
function updateRectoSourceFormatBaseline(baseline, beforeMarkdown, afterMarkdown) {
	const neutral = documentFormatNeutralHash(beforeMarkdown);
	if (documentFormatNeutralHash(afterMarkdown) !== neutral) return normalizeRectoSourceFormatBaseline(baseline);
	const known = normalizeRectoSourceFormatBaseline(baseline);
	const hashes = known && known.neutral === neutral ? [...known.hashes] : [];
	for (const hash of [documentContentHash(beforeMarkdown), documentContentHash(afterMarkdown)]) if (!hashes.includes(hash)) hashes.push(hash);
	return { neutral, hashes: capRectoSourceFormatHashes(hashes) };
}

// 翻译提交时：正文与基线指纹一致，就把这一刻的哈希（会被冻进任务与译文记录）也记进基线。
function addRectoSourceFormatBaselineHash(baseline, markdown) {
	const known = normalizeRectoSourceFormatBaseline(baseline);
	if (!known || known.neutral !== documentFormatNeutralHash(markdown)) return known;
	const hash = documentContentHash(markdown);
	return known.hashes.includes(hash) ? known : { neutral: known.neutral, hashes: capRectoSourceFormatHashes([...known.hashes, hash]) };
}

Object.defineProperty(module.exports, "normalizeRectoUuid", {
	enumerable: true,
	configurable: true,
	get() { return normalizeRectoUuid; },
});
Object.defineProperty(module.exports, "normalizeDocumentLanguage", {
	enumerable: true,
	configurable: true,
	get() { return normalizeDocumentLanguage; },
});
Object.defineProperty(module.exports, "migrateDocumentLanguages", {
	enumerable: true,
	configurable: true,
	get() { return migrateDocumentLanguages; },
});
Object.defineProperty(module.exports, "detectDocumentSourceLanguage", {
	enumerable: true,
	configurable: true,
	get() { return detectDocumentSourceLanguage; },
});
Object.defineProperty(module.exports, "resolveDocumentSourceLanguage", {
	enumerable: true,
	configurable: true,
	get() { return resolveDocumentSourceLanguage; },
});
Object.defineProperty(module.exports, "documentArtifactPath", {
	enumerable: true,
	configurable: true,
	get() { return documentArtifactPath; },
});
Object.defineProperty(module.exports, "documentContentHash", {
	enumerable: true,
	configurable: true,
	get() { return documentContentHash; },
});
Object.defineProperty(module.exports, "isRectoGeneratedSource", {
	enumerable: true,
	configurable: true,
	get() { return isRectoGeneratedSource; },
});
Object.defineProperty(module.exports, "withDocumentArtifactMetadata", {
	enumerable: true,
	configurable: true,
	get() { return withDocumentArtifactMetadata; },
});
Object.defineProperty(module.exports, "documentLanguageText", {
	enumerable: true,
	configurable: true,
	get() { return documentLanguageText; },
});
Object.defineProperty(module.exports, "confirmedDocumentLanguage", {
	enumerable: true,
	configurable: true,
	get() { return confirmedDocumentLanguage; },
});
Object.defineProperty(module.exports, "createRectoDocumentId", {
	enumerable: true,
	configurable: true,
	get() { return createRectoDocumentId; },
});
Object.defineProperty(module.exports, "parseRectoFrontmatter", {
	enumerable: true,
	configurable: true,
	get() { return parseRectoFrontmatter; },
});
Object.defineProperty(module.exports, "scanRectoBlockAnchors", {
	enumerable: true,
	configurable: true,
	get() { return scanRectoBlockAnchors; },
});
Object.defineProperty(module.exports, "resolveRectoMarkdownProjection", {
	enumerable: true,
	configurable: true,
	get() { return resolveRectoMarkdownProjection; },
});
Object.defineProperty(module.exports, "RECTO_SOURCE_FORMAT_BASELINE_MAX_HASHES", {
	enumerable: true,
	configurable: true,
	get() { return RECTO_SOURCE_FORMAT_BASELINE_MAX_HASHES; },
});
Object.defineProperty(module.exports, "documentFormatNeutralHash", {
	enumerable: true,
	configurable: true,
	get() { return documentFormatNeutralHash; },
});
Object.defineProperty(module.exports, "normalizeRectoSourceFormatBaseline", {
	enumerable: true,
	configurable: true,
	get() { return normalizeRectoSourceFormatBaseline; },
});
Object.defineProperty(module.exports, "rectoSourceMatchesRecordedHash", {
	enumerable: true,
	configurable: true,
	get() { return rectoSourceMatchesRecordedHash; },
});
Object.defineProperty(module.exports, "rectoSourceHashesEquivalent", {
	enumerable: true,
	configurable: true,
	get() { return rectoSourceHashesEquivalent; },
});
Object.defineProperty(module.exports, "capRectoSourceFormatHashes", {
	enumerable: true,
	configurable: true,
	get() { return capRectoSourceFormatHashes; },
});
Object.defineProperty(module.exports, "updateRectoSourceFormatBaseline", {
	enumerable: true,
	configurable: true,
	get() { return updateRectoSourceFormatBaseline; },
});
Object.defineProperty(module.exports, "addRectoSourceFormatBaselineHash", {
	enumerable: true,
	configurable: true,
	get() { return addRectoSourceFormatBaselineHash; },
});