"use strict";

// Translation rendering, validation, formula fallback, and sidecar bundles

// Extracted from main.js lines 6113-6816.

const __recto_backend_model = require("../backend/model.js");
const __recto_document_markdown = require("../document/markdown.js");
const __recto_document_metadata = require("../document/metadata.js");
const __recto_runtime = require("../runtime.js");

// 与 tools/text-structure-v1.js 的 formulaSourceLatex 同一份口径（T84-D-A）。
// 当前解析输入的 `content.math` 是裸 LaTeX，`content.text` **自带 `$$` 定界符**；回退到 text 时不剥掉，
// 渲染时再包一层就成了 `$$\n$$…$$\n$$`，整块无法渲染（全库 1429 个行间公式里 507 个撞上）。
// 形状不是「首尾恰好一对定界符」就原样返回，宁可维持旧行为也不切坏没见过的形态。
function stripRectoFormulaDelimiters(value) {
	const text = String(value || "").trim();
	for (const [open, close] of [["$$", "$$"], ["\\[", "\\]"]]) {
		if (text.length <= open.length + close.length || !text.startsWith(open) || !text.endsWith(close)) continue;
		const inner = text.slice(open.length, text.length - close.length);
		if (inner.includes(open) || inner.includes(close)) return text;
		return inner.trim();
	}
	return text;
}

function getRectoFormulaSourceLatex(block) {
	const content = block && block.content;
	const math = String((content && content.math) || "");
	return math ? math : stripRectoFormulaDelimiters(String((content && content.text) || ""));
}

function getRectoTranslationSourceSegments(block) {
	const make = (key, text, translate, kind) => ({
		sourceBlockId: block.id,
		key,
		text: String(text == null ? "" : text),
		translate: !!translate,
		kind,
	});
	if (["formula", "code"].includes(block.type)) {
		const repaired = block.type === "formula" && block.contentObject && block.contentObject.preferredRepresentation === "latex-ai-repair"
			&& Array.isArray(block.contentObject.representations)
			? block.contentObject.representations.find(item => item && item.kind === "latex-ai-repair" && item.latex)
			: null;
		const body = block.type === "formula"
			? String((repaired && repaired.latex) || getRectoFormulaSourceLatex(block) || "")
			: String(block.content && (block.content.text || block.content.markup) || "");
		return [make("body", body, false, "body")];
	}
	if (["table", "image", "chart"].includes(block.type)) {
		const parts = getRectoTranslationObjectParts(block);
		return parts.map(part => make(`part:${part.id}`, part.text, true, part.kind));
	}
	if (block.type === "list") {
		const items = Array.isArray(block.content && block.content.listItems)
			? block.content.listItems.map(value => block.content.listType === "source_markdown" ? String(value || "").replace(/\r/g, "") : String(value || "").trim()).filter(Boolean)
			: [String(block.normalized && block.normalized.text || "").trim()].filter(Boolean);
		return items.map((text, index) => make(`item:${String(index).padStart(4, "0")}`, text, true, "list-item"));
	}
	const text = String(block.normalized && block.normalized.text || "").trim();
	return text ? [make("text", text, true, "text")] : [];
}

function getRectoTranslationPlainMetadataText(value) {
	return String(value == null ? "" : value)
		.replace(/\r\n?/g, "\n")
		.trim()
		.replace(/<sup\b[^>]*>[\s\S]*?<\/sup>/gi, " ")
		.replace(/<\/?[A-Za-z][^>]*>/g, " ")
		.replace(/\s+/g, " ")
		.trim();
}

function containsRectoTranslationEmailAddress(value) {
	return /@(?:[A-Za-z0-9-]+\.)+[A-Za-z]{2,}\b/.test(String(value || ""));
}

function hasRectoTranslatableTextOutsideEmail(value) {
	const withoutEmail = String(value || "")
		.replace(/\S*@(?:[A-Za-z0-9-]+\.)+[A-Za-z]{2,}\b/g, " ")
		.replace(/[{}\[\],;:()]/g, " ");
	return /[A-Za-z]{3,}/.test(withoutEmail);
}

// T159：下面这组 preserve 判别是 tools/translation-alignment-v1.js（与后端逐字节相同的共享核）的
// 内联副本，口径必须与 `metadataPreserveBlockIds` / `blockStrategy` 逐块一致——插件判「要翻译」而
// 后端判「保留」时，这道防篡改门就漏看那块；反过来则会把诚实的译文拒收（用户已付费却写不进库）。
// tests/translation-alignment-v1.test.js 的 testPreserveStrategyParity 逐块比对两边，改一边就得改另一边。
const RECTO_TRANSLATION_AUTHOR_FUNCTION_WORDS = new Set(["a", "an", "and", "as", "at", "by", "for", "from", "in", "of", "on", "or", "the", "to", "with"]);

// T84-D 放宽：词数上限取消、虚词按比例容忍且只数小写的（大写 `A.` 在名单里是名字首字母）。
function getRectoTranslationAuthorLineSignal(value) {
	const text = getRectoTranslationPlainMetadataText(value);
	if (!text || /[!?]/.test(text)) return null;
	const words = text.match(/\p{L}[\p{L}'’\-]*/gu) || [];
	if (words.length < 8) return null;
	const functionWordCount = words.filter(word =>
		!/^\p{Lu}/u.test(word) && RECTO_TRANSLATION_AUTHOR_FUNCTION_WORDS.has(word.toLowerCase())
	).length;
	if (functionWordCount > Math.floor(words.length * 0.02)) return null;
	const nameLike = words.filter(word => /^\p{Lu}/u.test(word)).length;
	return { words: words.length, nameLikeRatio: nameLike / words.length };
}

function looksLikeRectoTranslationFrontMatterAuthorLine(value) {
	const signal = getRectoTranslationAuthorLineSignal(value);
	if (!signal) return false;
	if (/[;:]/.test(getRectoTranslationPlainMetadataText(value)) && signal.words <= 40) return false;
	return signal.words <= 40 && signal.nameLikeRatio >= 0.8;
}

// 几十上百个首字母大写、几乎不含虚词的词只可能是作者名单，不再要求位于首页标题之后。
function looksLikeRectoTranslationAuthorRosterBlock(block, value) {
	if (block.type === "title") return false;
	const signal = getRectoTranslationAuthorLineSignal(value);
	return !!signal && signal.words >= 40 && signal.nameLikeRatio >= 0.9;
}

// T84-D：整段都是数学的段落原样保留；剥掉数学与 LaTeX 命令后还剩 ≥3 个字母（或任一汉字）才算有话可译。
const RECTO_TRANSLATION_MATH_SPAN_PATTERN = /\$\$[\s\S]*?\$\$|\\\[[\s\S]*?\\\]|\\\([\s\S]*?\\\)|\$[^$\n]+\$/g;

function hasRectoTranslatableProse(value) {
	const stripped = String(value == null ? "" : value)
		.replace(RECTO_TRANSLATION_MATH_SPAN_PATTERN, " ")
		.replace(/<\/?[A-Za-z][^>]*>/g, " ")
		.replace(/\\[A-Za-z]+/g, " ");
	if (/\p{Script=Han}/u.test(stripped)) return true;
	return (stripped.match(/\p{L}/gu) || []).length >= 3;
}

function looksLikeRectoTranslationContactFootnote(block, value) {
	if (block.type !== "page-footnote") return false;
	const text = getRectoTranslationPlainMetadataText(value).replace(/^[^A-Za-z]+/, "");
	return /^(?:e-?mail(?:\s+address)?|email|corresponding\s+author)\b/i.test(text);
}

function looksLikeRectoTranslationUrlOnlyFootnote(value) {
	const text = getRectoTranslationPlainMetadataText(value).replace(/^(?:\d+\s*)+/, "");
	const url = text.match(/^https?:\/\/\S+/i);
	if (!url) return false;
	const remainder = text.slice(url[0].length).trim();
	if (!remainder) return true;
	return /^[A-Za-z0-9._~:/?#\[\]@!$&'()*+,;=%-]+$/.test(remainder)
		&& /[./?#=&%]/.test(remainder);
}

function looksLikeRectoTranslationIdentifierOnlyTitle(block, value) {
	if (block.type !== "title") return false;
	const text = getRectoTranslationPlainMetadataText(value).replace(/^(?:[A-Z]\.)?\d+(?:\.\d+)*\.?\s*/i, "");
	const tokens = text.match(/[A-Za-z][A-Za-z0-9]*(?:[.-][A-Za-z0-9]+)*/g) || [];
	if (!tokens.length) return false;
	return tokens.every(token => {
		if (/^v?\d+(?:\.\d+)*$/i.test(token)) return true;
		if (/\d/.test(token)) return true;
		const letters = token.replace(/[^A-Za-z]/g, "");
		const hasInternalCaps = /[a-z]/.test(letters) && (letters.slice(1).match(/[A-Z]/g) || []).length >= 1;
		if (hasInternalCaps) return true;
		return tokens.length === 1 && /^[A-Z]{2,5}$/.test(letters);
	});
}

function getRectoTranslationHeadingLevel(block) {
	return Math.max(1, Math.min(6, Number(
		block && block.normalized && block.normalized.heading && block.normalized.heading.level
		|| block && block.content && block.content.headingLevel
		|| 2
	)));
}

function getRectoTranslationMetadataPreserveBlockIds(blocks) {
	const ids = new Set();
	const documentTitleIndex = blocks.findIndex(block => block.type === "title" && getRectoTranslationHeadingLevel(block) === 1);
	const nextTitleIndex = documentTitleIndex < 0
		? -1
		: blocks.findIndex((block, index) => index > documentTitleIndex && block.type === "title");
	for (const [index, block] of blocks.entries()) {
		const text = String(block.normalized && block.normalized.text || "").replace(/\r\n?/g, "\n").trim();
		if (looksLikeRectoTranslationContactFootnote(block, text)
			|| looksLikeRectoTranslationUrlOnlyFootnote(text)
			|| looksLikeRectoTranslationIdentifierOnlyTitle(block, text)) {
			ids.add(block.id);
			continue;
		}
		if (looksLikeRectoTranslationAuthorRosterBlock(block, text)) {
			ids.add(block.id);
			continue;
		}
		const inFrontMatter = documentTitleIndex >= 0
			&& index > documentTitleIndex
			&& (nextTitleIndex < 0 || index < nextTitleIndex)
			&& block.pageIndex === 0;
		if (inFrontMatter && (looksLikeRectoTranslationFrontMatterAuthorLine(text)
			|| (containsRectoTranslationEmailAddress(text) && !hasRectoTranslatableTextOutsideEmail(text)))) ids.add(block.id);
	}
	return ids;
}

function getRectoTranslationBlockStrategy(block, metadataPreserveIds) {
	const segments = getRectoTranslationSourceSegments(block);
	if (block.type === "list" && String(block.content && block.content.listType || "").trim().toLowerCase() === "reference_list") return "preserve";
	if (["formula", "code"].includes(block.type)) return "preserve";
	if (metadataPreserveIds && metadataPreserveIds.has(block.id)) return "preserve";
	if (["table", "image", "chart"].includes(block.type)) return segments.length ? "translate-parts" : "preserve";
	if (!segments.length) return "preserve";
	if (!segments.some(item => item.translate && hasRectoTranslatableProse(item.text))) return "preserve";
	return "translate-text";
}

function getRectoTranslationObjectParts(block) {
	if (block && block.contentObject && Array.isArray(block.contentObject.parts)) {
		const parts = block.contentObject.parts.map(part => ({ ...part }));
		for (const [kind, key] of [["caption", "captions"], ["footnote", "footnotes"]]) {
			const values = Array.isArray(block.content && block.content[key])
				? block.content[key].map(value => String(value == null ? "" : value).replace(/\r\n?/g, "\n").trim()).filter(Boolean)
				: [];
			const matching = parts.filter(part => part && part.kind === kind);
			if (matching.length !== values.length) continue;
			matching.forEach((part, index) => { part.text = values[index]; });
		}
		return parts;
	}
	const parts = [];
	for (const kind of ["caption", "footnote"]) {
		const key = kind === "caption" ? "captions" : "footnotes";
		for (const [index, text] of (block && block.content && Array.isArray(block.content[key]) ? block.content[key] : []).entries()) {
			const clean = String(text == null ? "" : text).replace(/\r\n?/g, "\n").trim();
			if (clean) parts.push({ id: `${block.id}:${kind}:${String(index).padStart(2, "0")}`, kind, text: clean });
		}
	}
	return parts;
}

function renderRectoTranslationDerivation(sidecar, blockById, derivation) {
	const clean = value => String(value == null ? "" : value).replace(/\r\n?/g, "\n").trim();
	const values = new Map(derivation.segments.map(item => [`${item.sourceBlockId}\u0000${item.key}`, item.text]));
	const sources = derivation.derived_from.map(id => blockById.get(id));
	const suffix = derivation.anchor ? ` ^${derivation.anchor}` : "";
	if (sources.length !== 1 || derivation.mapping === "one-to-many") {
		const texts = derivation.segments.filter(item => item.translate).map(item => clean(item.text)).filter(Boolean);
		if (!texts.length) return "";
		if (sources.length === 1 && sources[0].type === "list") {
			return texts.map((text, index) => `- ${text}${derivation.anchor && index === texts.length - 1 ? suffix : ""}`).join("\n");
		}
		return `${texts.join("\n\n")}${suffix}`;
	}
	const block = sources[0];
	const resourcePath = resourceId => {
		const resource = (sidecar.resources || []).find(item => item && item.id === resourceId);
		return resource ? String(resource.path || "") : "";
	};
	const representation = kind => block && block.contentObject && Array.isArray(block.contentObject.representations)
		? block.contentObject.representations.find(item => item && item.kind === kind)
		: null;
	const translatedParts = () => {
		const parts = getRectoTranslationObjectParts(block);
		return {
			captions: parts.filter(part => part.kind === "caption").map(part => values.get(`${block.id}\u0000part:${part.id}`) ?? part.text).filter(Boolean),
			footnotes: parts.filter(part => part.kind === "footnote").map(part => values.get(`${block.id}\u0000part:${part.id}`) ?? part.text).filter(Boolean),
		};
	};
	if (block.type === "title") {
		const text = values.get(`${block.id}\u0000text`) ?? clean(block.normalized.text);
		const level = Number(block.normalized.heading && block.normalized.heading.level) || 2;
		return text ? `${"#".repeat(Math.max(1, Math.min(6, level)))} ${text}${suffix}` : "";
	}
	if (["paragraph", "page-footnote", "unknown"].includes(block.type)) {
		const text = values.get(`${block.id}\u0000text`) ?? clean(block.normalized.text);
		return text ? `${text}${suffix}` : "";
	}
	if (block.type === "list") {
		const sourceMarkdown = block.content && block.content.listType === "source_markdown";
		const items = derivation.segments.filter(item => item.sourceBlockId === block.id).map(item => sourceMarkdown ? String(item.text || "").replace(/\r/g, "") : clean(item.text)).filter(Boolean);
		const prefix = sourceMarkdown || clean(block.content && block.content.listType).toLowerCase() === "reference_list" ? "" : "- ";
		return items.map((item, index) => `${prefix}${item}${derivation.anchor && index === items.length - 1 ? suffix : ""}`).join("\n");
	}
	if (block.type === "formula") {
		const preferred = block.contentObject && block.contentObject.preferredRepresentation;
		if (preferred === "formula-snapshot") {
			const snapshot = representation("formula-snapshot");
			const path = snapshot ? resourcePath(snapshot.resourceId) : "";
			return path ? `![recto-formula-snapshot](${path})` : "";
		}
		const repaired = preferred === "latex-ai-repair" ? representation("latex-ai-repair") : null;
		const math = String((repaired && repaired.latex) || values.get(`${block.id}\u0000body`) || "").trim();
		return math ? `$$\n${math}\n$$${derivation.anchor ? `\n^${derivation.anchor}` : ""}` : "";
	}
	if (block.type === "code") {
		const code = String(values.get(`${block.id}\u0000body`) || "").trim();
		return renderRectoCodeBlock(sidecar, block, code);
	}
	if (block.type === "table") {
		const parts = translatedParts();
		const caption = parts.captions.length ? `${parts.captions.join(" ")}${suffix}` : "";
		const preferred = block.contentObject && block.contentObject.preferredRepresentation;
		let table = String(block.content && block.content.markup || "").trim();
		if (preferred === "markdown-table") {
			const item = representation("markdown-table");
			table = item ? item.markdown : table;
		} else if (preferred === "table-snapshot") {
			const item = representation("table-snapshot");
			const path = item ? resourcePath(item.resourceId) : "";
			table = path ? `![recto-table-snapshot](${path})` : table;
		}
		return [caption, table, ...parts.footnotes].filter(Boolean).join("\n\n");
	}
	if (["image", "chart"].includes(block.type)) {
		const parts = translatedParts();
		const item = representation("image-resource");
		let path = "";
		if (item) {
			path = resourcePath(item.resourceId);
		} else {
			const relation = (sidecar.relations || []).find(entry => entry && entry.fromBlockId === block.id && entry.type === "uses-resource"
				&& entry.to && entry.to.kind === "resource" && entry.role === "primary")
				|| (sidecar.relations || []).find(entry => entry && entry.fromBlockId === block.id && entry.type === "uses-resource"
					&& entry.to && entry.to.kind === "resource");
			path = relation ? resourcePath(relation.to.id) : "";
		}
		const image = path ? item ? `![recto-object-image](${path})` : `![](${path})` : "";
		const caption = parts.captions.length ? `${parts.captions.join(" ")}${suffix}` : "";
		return [image, caption, ...parts.footnotes].filter(Boolean).join("\n\n");
	}
	return "";
}

function renderRectoCodeBlock(sidecar, block, body) {
	// Old Sidecars freeze the original code projection, including empty blocks.
	if (!block.contentObject) {
		const content = block.content || {};
		const code = String(body ?? (content.text || content.markup || "")).trim();
		const language = String(content.codeLanguage || "").replace(/\r\n?/g, "\n").trim();
		return code ? `\`\`\`${language}\n${code}\n\`\`\`` : "";
	}
	if (block.contentObject && block.contentObject.preferredRepresentation === "code-snapshot") {
		const snapshot = (block.contentObject.representations || []).find(item => item.kind === "code-snapshot");
		const resource = snapshot && (sidecar.resources || []).find(item => item.id === snapshot.resourceId);
		if (resource && resource.path) {
			const image = `![recto-code-snapshot](${resource.path})`;
			return snapshot.includesParts ? image : [...(block.content.captions || []), image, ...(block.content.footnotes || [])].filter(Boolean).join("\n\n");
		}
	}
	const content = block.content || {};
	const code = String(body ?? (content.text || content.markup || "")).trim();
	const language = /^[\w+-]*$/.test(content.codeLanguage || "") ? content.codeLanguage || "" : "";
	const runs = code.match(/`{3,}/g) || [];
	const fence = "`".repeat(Math.max(3, ...runs.map(run => run.length + 1)));
	const alreadyFenced = /^(`{3,}|~{3,})[^\n]*\n[\s\S]*\n\1$/.test(code);
	const rendered = code ? alreadyFenced ? code : `${fence}${language}\n${code}\n${fence}`
		: "> [!warning]\n> Code/algorithm content unavailable. See the original PDF.";
	return [...(content.captions || []), rendered, ...(content.footnotes || [])].filter(Boolean).join("\n\n");
}

function renderRectoTranslationMarkdown(sidecar, alignment, blockById) {
	const rendered = alignment.derivations
		.map(item => renderRectoTranslationDerivation(sidecar, blockById, item))
		.filter(Boolean);
	return [
		"---",
		`recto-document-id: ${alignment.documentId}`,
		`recto-source-revision-id: ${alignment.sourceRevisionId}`,
		"recto-sidecar: recto/sidecar-v1.json",
		`recto-translation-language: ${alignment.language}`,
		`recto-translation-alignment: ${__recto_backend_model.RECTO_TRANSLATION_ALIGNMENT_RULESET}`,
		"---",
		"",
		rendered.join("\n\n"),
	].join("\n");
}

function normalizeRectoTranslationIssueCodes(value) {
	if (!Array.isArray(value)) return [];
	return Array.from(new Set(value
		.map(item => String(item || "").trim())
		.filter(code => /^[A-Z][A-Z0-9_]{0,63}$/.test(code))))
		.sort();
}

function getRectoTranslationQuality(derivations) {
	const fallbackSourceBlockIds = Array.from(new Set((derivations || [])
		.filter(item => item && ["partial", "source-fallback"].includes(item.status))
		.flatMap(item => item.derived_from || [])));
	const quality = {
		translatedDerivationCount: (derivations || []).filter(item => item.status === "translated").length,
		preservedDerivationCount: (derivations || []).filter(item => item.status === "preserved").length,
		partialDerivationCount: (derivations || []).filter(item => item.status === "partial").length,
		sourceFallbackDerivationCount: (derivations || []).filter(item => item.status === "source-fallback").length,
		fallbackBlockCount: fallbackSourceBlockIds.length,
		fallbackSourceBlockIds,
	};
	const fallbackIssueMap = new Map();
	for (const item of (derivations || []).filter(item => item && ["partial", "source-fallback"].includes(item.status))) {
		const issues = normalizeRectoTranslationIssueCodes(item.issues);
		if (!issues.length) continue;
		for (const sourceBlockId of item.derived_from || []) {
			fallbackIssueMap.set(sourceBlockId, normalizeRectoTranslationIssueCodes([
				...(fallbackIssueMap.get(sourceBlockId) || []),
				...issues,
			]));
		}
	}
	if (fallbackIssueMap.size) {
		quality.fallbackIssues = fallbackSourceBlockIds
			.filter(sourceBlockId => fallbackIssueMap.has(sourceBlockId))
			.map(sourceBlockId => ({ sourceBlockId, issues: fallbackIssueMap.get(sourceBlockId) }));
		quality.fallbackIssueCounts = {};
		for (const item of quality.fallbackIssues) {
			for (const issue of item.issues) quality.fallbackIssueCounts[issue] = (quality.fallbackIssueCounts[issue] || 0) + 1;
		}
	}
	return quality;
}

function validateRectoTranslationAlignment(sidecar, alignment, markdown) {
	const fail = message => {
		const error = new Error(`译文块级对齐无效：${message}`);
		error.code = "RECTO_TRANSLATION_ALIGNMENT_INVALID";
		throw error;
	};
	if (!alignment || alignment.schema !== __recto_backend_model.RECTO_TRANSLATION_ALIGNMENT_SCHEMA || alignment.version !== 1
		|| alignment.ruleset !== __recto_backend_model.RECTO_TRANSLATION_ALIGNMENT_RULESET || !Array.isArray(alignment.derivations) || !alignment.derivations.length) fail("契约或派生关系缺失");
	if (!sidecar || !sidecar.document || !sidecar.sourceRevision || alignment.documentId !== sidecar.document.id || alignment.sourceRevisionId !== sidecar.sourceRevision.id) fail("文档或来源修订不匹配");
	if (!/^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{2,8})?$/.test(String(alignment.language || ""))
		|| !String(alignment.templateVersion || "").trim() || String(alignment.templateVersion).length > 200) fail("语言或模板版本无效");
	const blocks = (sidecar.blocks || []).filter(block => block && block.normalized && block.normalized.visible)
		.sort((left, right) => Number(left.normalized.outputOrder) - Number(right.normalized.outputOrder));
	const metadataPreserveIds = getRectoTranslationMetadataPreserveBlockIds(blocks);
	const blockById = new Map(blocks.map(block => [block.id, block]));
	const blockOrder = new Map(blocks.map((block, index) => [block.id, index]));
	const sourceSegments = new Map();
	for (const block of blocks) for (const item of getRectoTranslationSourceSegments(block)) sourceSegments.set(`${item.sourceBlockId}\u0000${item.key}`, item);
	const sourceCoverage = new Map(blocks.map(block => [block.id, 0]));
	const segmentCoverage = new Map(Array.from(sourceSegments.keys(), key => [key, 0]));
	const ids = new Set();
	const targets = new Set();
	let previousSourceStart = -1;
	if (alignment.derivations.length > Math.max(1, blocks.length * 4)) fail("派生关系数量超限");
	for (const [index, item] of alignment.derivations.entries()) {
		if (!item || item.kind !== "translation" || ids.has(item.id) || targets.has(item.targetBlockId) || item.outputOrder !== index
			|| !Array.isArray(item.derived_from) || !item.derived_from.length || !Array.isArray(item.segments)) fail("派生身份、顺序或结构错误");
		if (item.language !== alignment.language || item.templateVersion !== alignment.templateVersion
			|| !["translated", "partial", "preserved", "source-fallback"].includes(item.status)) fail("派生元数据错误");
		if (item.issues != null) {
			const issues = normalizeRectoTranslationIssueCodes(item.issues);
			if (!["partial", "source-fallback"].includes(item.status) || !issues.length || issues.length > 16
				|| JSON.stringify(issues) !== JSON.stringify(item.issues)) fail("回退原因无效");
		}
		const expectedId = `${alignment.sourceRevisionId}:derivation:translation:${String(index).padStart(__recto_backend_model.RECTO_ANCHOR_WIDTH, "0")}`;
		const expectedTarget = `${alignment.sourceRevisionId}:translation:${alignment.language.toLowerCase()}:${String(index).padStart(__recto_backend_model.RECTO_ANCHOR_WIDTH, "0")}`;
		if (item.id !== expectedId || item.targetBlockId !== expectedTarget) fail("派生目标身份错误");
		const sourceIndexes = item.derived_from.map(sourceId => blockOrder.get(sourceId));
		if (sourceIndexes.some(value => !Number.isInteger(value))) fail("派生关系引用未知原文块");
		for (let sourceIndex = 1; sourceIndex < sourceIndexes.length; sourceIndex++) if (sourceIndexes[sourceIndex] !== sourceIndexes[sourceIndex - 1] + 1) fail("多对一来源不相邻");
		if (sourceIndexes[0] < previousSourceStart) fail("派生关系顺序错误");
		previousSourceStart = sourceIndexes[0];
		for (const sourceId of item.derived_from) {
			if (!blockById.has(sourceId)) fail("派生关系引用未知原文块");
			sourceCoverage.set(sourceId, sourceCoverage.get(sourceId) + 1);
		}
		const seen = new Set();
		let changedTranslatable = false;
		for (const segment of item.segments) {
			const identity = `${segment && segment.sourceBlockId}\u0000${segment && segment.key}`;
			const source = sourceSegments.get(identity);
			if (!source || !item.derived_from.includes(segment.sourceBlockId) || seen.has(identity) || typeof segment.text !== "string"
				|| segment.translate !== source.translate || segment.kind !== source.kind) fail("译文片段身份错误");
			if ((!source.translate || item.status === "preserved" || item.status === "source-fallback") && segment.text !== source.text) fail("保留内容被改写");
			if (["translated", "partial"].includes(item.status) && source.translate && String(source.text || "").trim() && !String(segment.text || "").trim()) fail("译文片段为空");
			if (source.translate && segment.text !== source.text) changedTranslatable = true;
			seen.add(identity);
			segmentCoverage.set(identity, segmentCoverage.get(identity) + 1);
		}
		if (item.status === "partial" && !changedTranslatable) fail("局部回退块没有保留任何有效译文");
		const preservedSources = item.derived_from.filter(sourceId =>
			getRectoTranslationBlockStrategy(blockById.get(sourceId), metadataPreserveIds) === "preserve"
		);
		if (preservedSources.length && (item.derived_from.length !== 1 || item.status !== "preserved")) fail("不可翻译块的派生策略被改变");
		ids.add(item.id);
		targets.add(item.targetBlockId);
	}
	for (const count of sourceCoverage.values()) if (!count) fail("遗漏原文块");
	for (const count of segmentCoverage.values()) if (!count) fail("遗漏原文片段");
	for (const block of blocks) {
		if (getRectoTranslationBlockStrategy(block, metadataPreserveIds) === "preserve"
			&& sourceCoverage.get(block.id) !== 1) fail("不可翻译块的映射数量被改变");
	}
	const useIndex = new Map();
	const seenAnchors = new Set();
	for (const item of alignment.derivations) {
		const primary = blockById.get(item.derived_from[0]);
		const count = sourceCoverage.get(primary.id);
		const expectedMapping = item.derived_from.length > 1 ? "many-to-one" : count > 1 ? "one-to-many" : "one-to-one";
		if (item.mapping !== expectedMapping) fail("一对一/一对多/多对一声明错误");
		const ordinal = String(primary.ordinal).padStart(__recto_backend_model.RECTO_ANCHOR_WIDTH, "0");
		const currentUse = useIndex.get(primary.id) || 0;
		useIndex.set(primary.id, currentUse + 1);
		const expectedAnchor = primary.normalized.projection === "anchored" ? `rc-${ordinal}${currentUse ? `-d${String(currentUse + 1).padStart(2, "0")}` : ""}` : null;
		if ((item.anchor || null) !== expectedAnchor) fail("译文锚点与原文块不对应");
		if (item.anchor) {
			if (seenAnchors.has(item.anchor)) fail("译文锚点重复");
			const matches = String(markdown || "").match(new RegExp(`\\^${item.anchor}(?![A-Za-z0-9-])`, "g")) || [];
			if (matches.length !== 1) fail("译文 Markdown 缺少唯一锚点");
			seenAnchors.add(item.anchor);
		}
	}
	const binding = __recto_document_metadata.parseRectoFrontmatter(markdown);
	const translationFrontmatter = {};
	const frontmatterMatch = String(markdown || "").match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
	if (frontmatterMatch) for (const line of frontmatterMatch[1].split(/\r?\n/)) {
		const match = line.match(/^([a-z0-9-]+):\s*(.*?)\s*$/i);
		if (match) translationFrontmatter[match[1]] = match[2];
	}
	if (!binding || binding.documentId !== alignment.documentId || binding.sourceRevisionId !== alignment.sourceRevisionId
		|| translationFrontmatter["recto-translation-language"] !== alignment.language
		|| translationFrontmatter["recto-translation-alignment"] !== __recto_backend_model.RECTO_TRANSLATION_ALIGNMENT_RULESET) fail("译文 Markdown 修订绑定错误");
	const sidecarDerivations = (sidecar.derivations || []).filter(item => item && item.kind === "translation" && item.language === alignment.language);
	if (JSON.stringify(sidecarDerivations) !== JSON.stringify(alignment.derivations)) fail("结果包与 Sidecar 派生关系不一致");
	const normalizedMarkdown = String(markdown || "").replace(/\r\n?/g, "\n").trimEnd();
	const expectedMarkdown = renderRectoTranslationMarkdown(sidecar, alignment, blockById)
		.replace(/\r\n?/g, "\n")
		.trimEnd();
	if (normalizedMarkdown !== expectedMarkdown) fail("译文 Markdown 与派生内容不一致");
	const expectedStatus = alignment.derivations.some(item => ["partial", "source-fallback"].includes(item.status)) ? "degraded" : "complete";
	const expectedQuality = getRectoTranslationQuality(alignment.derivations);
	const alignmentHasQuality = alignment.quality != null;
	const sidecarHasQuality = sidecar.translationAlignment && sidecar.translationAlignment.quality != null;
	if (alignmentHasQuality !== sidecarHasQuality
		|| (alignmentHasQuality && (JSON.stringify(alignment.quality) !== JSON.stringify(expectedQuality)
			|| JSON.stringify(sidecar.translationAlignment.quality) !== JSON.stringify(expectedQuality)))
		|| (!alignmentHasQuality && alignment.derivations.some(item => item.status === "partial"))) fail("翻译质量摘要不一致");
	if (alignment.status !== expectedStatus || !sidecar.translationAlignment || sidecar.translationAlignment.ruleset !== __recto_backend_model.RECTO_TRANSLATION_ALIGNMENT_RULESET
		|| sidecar.translationAlignment.language !== alignment.language || sidecar.translationAlignment.status !== alignment.status
		|| sidecar.translationAlignment.templateVersion !== alignment.templateVersion
		|| sidecar.translationAlignment.derivationCount !== alignment.derivations.length) fail("翻译能力统计不一致");
	return { status: alignment.status, derivationCount: alignment.derivations.length, anchors: seenAnchors };
}

// 阅读模式在 tex2chtml 前对 .math 的 innerHTML 走 Vd（只反转义 &amp;|&lt;|&gt;|&quot;）。
// 写回检测若跳过同一预处理，含实体的 LaTeX 会与阅读通道结论分叉。
const RECTO_MATH_HTML_ENTITY_RE = /&(amp|lt|gt|quot);/g;
const RECTO_MATH_HTML_ENTITIES = { "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"' };
function unescapeRectoMathHtmlEntities(source) {
	return String(source || "").replace(RECTO_MATH_HTML_ENTITY_RE, entity => RECTO_MATH_HTML_ENTITIES[entity] || entity);
}

function isObsidianMathRenderFailure(rendered) {
	return !rendered || !!(rendered.querySelector && rendered.querySelector("mjx-merror, .math-error, .MathJax_Error"));
}

// 写回检测必须对齐阅读模式：先 loadMathJax，再 Vd 式预处理，renderMath 后 finishRenderMath。
// 缺 loadMathJax 时 MathJax.tex2chtml 直接抛错，会把可读公式（含 \tag）整批误杀成截图。
async function applyObsidianFormulaFallbacks(sidecar, markdown, renderMath = __recto_runtime.obsidian.renderMath, hooks = {}) {
	if (!sidecar || !sidecar.contentObjectification || typeof renderMath !== "function") return { sidecar, markdown, failedBlockIds: [] };
	const loadMathJax = hooks.loadMathJax !== undefined
		? hooks.loadMathJax
		: (typeof __recto_runtime.obsidian.loadMathJax === "function" ? () => __recto_runtime.obsidian.loadMathJax() : null);
	const finishRenderMath = hooks.finishRenderMath !== undefined
		? hooks.finishRenderMath
		: (typeof __recto_runtime.obsidian.finishRenderMath === "function" ? () => __recto_runtime.obsidian.finishRenderMath() : null);
	// MathJax 装不上就别整批误杀；阅读打开后同一 $$ 仍可渲。真坏公式留给阅读态暴露。
	if (typeof loadMathJax === "function") {
		try {
			await loadMathJax();
		} catch {
			return { sidecar, markdown, failedBlockIds: [] };
		}
	}
	const output = JSON.parse(JSON.stringify(sidecar));
	let outputMarkdown = String(markdown || "");
	const failedBlockIds = [];
	try {
		for (const block of output.blocks || []) {
			const object = block && block.type === "formula" && block.contentObject;
			if (!object || !["latex-original", "latex-ai-repair"].includes(object.preferredRepresentation)) continue;
			const repaired = object.representations.find(item => item.kind === "latex-ai-repair");
			const latex = String((object.preferredRepresentation === "latex-ai-repair" && repaired && repaired.latex) || getRectoFormulaSourceLatex(block) || "").trim();
			const renderSource = unescapeRectoMathHtmlEntities(latex);
			let failed = false;
			try {
				const rendered = renderMath(renderSource, true);
				failed = isObsidianMathRenderFailure(rendered);
			} catch {
				failed = true;
			}
			object.formulaValidation = object.formulaValidation || {};
			object.formulaValidation.render = { status: failed ? "failed" : "passed", engine: "Obsidian MathJax" };
			if (!failed) continue;
			failedBlockIds.push(block.id);
			const snapshot = object.representations.find(item => item.kind === "formula-snapshot" && item.resourceId);
			const resource = snapshot && (output.resources || []).find(item => item.id === snapshot.resourceId);
			if (!resource) continue;
			const anchorMarkdown = `^rc-${String(block.ordinal).padStart(__recto_backend_model.RECTO_ANCHOR_WIDTH, "0")}`;
			const formulaMarkdown = `$$\n${latex}\n$$\n${anchorMarkdown}`;
			const fallbackMarkdown = `![recto-formula-snapshot](${resource.path})`;
			if (!outputMarkdown.includes(formulaMarkdown)) continue;
			outputMarkdown = outputMarkdown.replace(formulaMarkdown, fallbackMarkdown);
			object.preferredRepresentation = "formula-snapshot";
			block.normalized.projection = "omitted";
			block.normalized.projectionReason = "formula-render-failed-snapshot-fallback";
		}
	} finally {
		if (typeof finishRenderMath === "function") {
			try { await finishRenderMath(); } catch { /* 样式刷失败不影响降级结论 */ }
		}
	}
	if (output.structureRepair && output.structureRepair.report) {
		const report = output.structureRepair.report;
		report.anchoredBlocks = output.blocks.filter(block => block.normalized && block.normalized.projection === "anchored").length;
		report.omittedBlocks = output.blocks.filter(block => block.normalized && block.normalized.projection === "omitted").length;
		report.omissionReasons = {};
		for (const block of output.blocks.filter(block => block.normalized && block.normalized.projection === "omitted")) {
			const reason = block.normalized.projectionReason || "projection-omitted";
			report.omissionReasons[reason] = (report.omissionReasons[reason] || 0) + 1;
		}
		output.capabilities.markdownProjection = report.omittedBlocks ? "partial" : "complete";
	}
	if (output.contentObjectification && output.contentObjectification.report) {
		const preferred = {};
		for (const block of output.blocks.filter(block => block.contentObject)) {
			const kind = block.contentObject.preferredRepresentation;
			preferred[kind] = (preferred[kind] || 0) + 1;
		}
		output.contentObjectification.report.preferredRepresentations = preferred;
	}
	return { sidecar: output, markdown: outputMarkdown, failedBlockIds };
}

// 只翻译时不重跑 MathJax：当初转换写回的本地 sidecar 已经把渲染失败的公式块定格成
// formula-snapshot + projection omitted，块 id 直接从这份既有事实里读回来，译文才能拿到
// 与正文一致的降级集合。重跑渲染会在不同 Obsidian 版本上给出不同结果，那才是漂移来源。
function collectRectoFormulaSnapshotBlockIds(sidecar) {
	const blocks = sidecar && Array.isArray(sidecar.blocks) ? sidecar.blocks : [];
	return blocks
		.filter(block => block && block.normalized
			&& block.normalized.projectionReason === "formula-render-failed-snapshot-fallback")
		.map(block => block.id)
		.filter(Boolean);
}

function applyObsidianTranslationFormulaFallbacks(sidecar, alignment, markdown, failedBlockIds) {
	if (!alignment || !Array.isArray(failedBlockIds) || !failedBlockIds.length) return { sidecar, alignment, markdown };
	const outputSidecar = JSON.parse(JSON.stringify(sidecar));
	const outputAlignment = JSON.parse(JSON.stringify(alignment));
	let outputMarkdown = String(markdown || "");
	for (const blockId of failedBlockIds) {
		const block = (outputSidecar.blocks || []).find(item => item && item.id === blockId);
		if (!block || !block.contentObject || block.contentObject.preferredRepresentation !== "formula-snapshot"
			|| !block.normalized || block.normalized.projection !== "omitted") continue;
		const derivation = outputAlignment.derivations.find(item => item && item.mapping === "one-to-one"
			&& Array.isArray(item.derived_from) && item.derived_from.length === 1 && item.derived_from[0] === blockId);
		if (!derivation) throw new Error("译文公式截图降级缺少一对一派生关系");
		const body = derivation.segments.find(item => item && item.sourceBlockId === blockId && item.key === "body");
		const snapshot = block.contentObject.representations.find(item => item && item.kind === "formula-snapshot" && item.resourceId);
		const resource = snapshot && (outputSidecar.resources || []).find(item => item && item.id === snapshot.resourceId);
		if (!body || !resource) throw new Error("译文公式截图降级缺少公式正文或截图资源");
		const formulaMarkdown = `$$\n${String(body.text || "").trim()}\n$$${derivation.anchor ? `\n^${derivation.anchor}` : ""}`;
		const fallbackMarkdown = `![recto-formula-snapshot](${resource.path})`;
		// 生产只翻译路径：本地 sidecar 转换时已降级，后端按 formula-snapshot 生成的译文
		// 已经是截图，没有 $$ 可替换。视为已对齐，只清锚点；两者都没有才是真故障。
		if (!outputMarkdown.includes(formulaMarkdown)) {
			if (!outputMarkdown.includes(fallbackMarkdown)) {
				throw new Error("译文公式截图降级无法定位原公式块");
			}
		} else {
			outputMarkdown = outputMarkdown.replace(formulaMarkdown, fallbackMarkdown);
		}
		derivation.anchor = null;
		const sidecarDerivation = (outputSidecar.derivations || []).find(item => item && item.id === derivation.id);
		if (!sidecarDerivation) throw new Error("译文公式截图降级缺少 Sidecar 派生记录");
		sidecarDerivation.anchor = null;
	}
	return { sidecar: outputSidecar, alignment: outputAlignment, markdown: outputMarkdown };
}

async function normalizeBackendSidecarBundle(result, writableResources, markdown) {
	if (!result || !result.sidecar) return null;
	const formulaPrepared = await applyObsidianFormulaFallbacks(result.sidecar, markdown);
	const preparedSidecar = formulaPrepared.sidecar;
	const preparedMarkdown = formulaPrepared.markdown;
	const validated = __recto_document_markdown.validateRectoSidecar(preparedSidecar);
	__recto_document_markdown.assertRectoPublicArtifactContract(preparedSidecar);
	const evidence = result.evidenceSnapshot;
	if (!evidence || typeof evidence !== "object" || !evidence.contentBase64) throw new Error("Sidecar 证据快照缺失");
	const evidenceManifest = evidence.manifest;
	if (!evidenceManifest || evidenceManifest.format !== "recto-evidence" || evidenceManifest.version !== 2 || evidenceManifest.codec !== "gzip") throw new Error("Evidence 公共契约版本无效");
	const buffer = Buffer.from(String(evidence.contentBase64), "base64");
	if (!buffer.length || buffer.length > __recto_backend_model.RECTO_EVIDENCE_MAX_BYTES) throw new Error("Sidecar 证据快照大小无效");
	if (buffer.length < 2 || buffer[0] !== 0x1f || buffer[1] !== 0x8b) throw new Error("Sidecar 证据快照不是 gzip");
	const sha256 = __recto_runtime.crypto.createHash("sha256").update(buffer).digest("hex");
	if (sha256 !== String(evidence.sha256 || "").toLowerCase() || Number(evidence.sizeBytes) !== buffer.length) throw new Error("Sidecar 证据快照校验失败");
	const sidecarManifest = preparedSidecar.sourceRevision && preparedSidecar.sourceRevision.evidenceSnapshot;
	if (!sidecarManifest || sidecarManifest.format !== "recto-evidence" || sidecarManifest.version !== 2
		|| sidecarManifest.codec !== "gzip" || sidecarManifest.sha256 !== sha256) throw new Error("Sidecar 与证据快照不匹配");
	const writablePaths = new Set(writableResources.map(resource => resource.relativePath));
	for (const resourcePath of validated.resourcePaths) if (!writablePaths.has(resourcePath)) throw new Error(`Sidecar 引用资源缺失: ${resourcePath}`);
	const writableByPath = new Map(writableResources.map(resource => [resource.relativePath, resource]));
	for (const resource of preparedSidecar.resources || []) {
		if (!resource.media) continue;
		const writable = writableByPath.get(String(resource.path || "").replace(/\\/g, "/"));
		if (!writable || Number(resource.media.sizeBytes) !== writable.data.length || String(resource.media.sha256) !== __recto_runtime.crypto.createHash("sha256").update(writable.data).digest("hex")) throw new Error("Sidecar 资源媒体元数据与结果包不一致");
	}
	let projection = null;
	if (preparedSidecar.structureRepair) {
		projection = __recto_document_metadata.resolveRectoMarkdownProjection(preparedMarkdown, preparedSidecar);
		if (projection.status !== "ready") {
			const error = new Error(`后端 Markdown 投影无效: ${projection.issues.join(", ")}`);
			error.code = "RECTO_PROJECTION_INVALID";
			throw error;
		}
	}
	return {
		...validated,
		projection,
		markdown: preparedMarkdown,
		formulaRenderFailures: formulaPrepared.failedBlockIds,
		evidenceBuffer: buffer,
		sidecarText: `${JSON.stringify(preparedSidecar, null, 2)}\n`,
	};
}

Object.defineProperty(module.exports, "stripRectoFormulaDelimiters", {
	enumerable: true,
	configurable: true,
	get() { return stripRectoFormulaDelimiters; },
});
Object.defineProperty(module.exports, "getRectoFormulaSourceLatex", {
	enumerable: true,
	configurable: true,
	get() { return getRectoFormulaSourceLatex; },
});
Object.defineProperty(module.exports, "getRectoTranslationSourceSegments", {
	enumerable: true,
	configurable: true,
	get() { return getRectoTranslationSourceSegments; },
});
Object.defineProperty(module.exports, "getRectoTranslationPlainMetadataText", {
	enumerable: true,
	configurable: true,
	get() { return getRectoTranslationPlainMetadataText; },
});
Object.defineProperty(module.exports, "containsRectoTranslationEmailAddress", {
	enumerable: true,
	configurable: true,
	get() { return containsRectoTranslationEmailAddress; },
});
Object.defineProperty(module.exports, "hasRectoTranslatableTextOutsideEmail", {
	enumerable: true,
	configurable: true,
	get() { return hasRectoTranslatableTextOutsideEmail; },
});
Object.defineProperty(module.exports, "RECTO_TRANSLATION_AUTHOR_FUNCTION_WORDS", {
	enumerable: true,
	configurable: true,
	get() { return RECTO_TRANSLATION_AUTHOR_FUNCTION_WORDS; },
});
Object.defineProperty(module.exports, "getRectoTranslationAuthorLineSignal", {
	enumerable: true,
	configurable: true,
	get() { return getRectoTranslationAuthorLineSignal; },
});
Object.defineProperty(module.exports, "looksLikeRectoTranslationFrontMatterAuthorLine", {
	enumerable: true,
	configurable: true,
	get() { return looksLikeRectoTranslationFrontMatterAuthorLine; },
});
Object.defineProperty(module.exports, "looksLikeRectoTranslationAuthorRosterBlock", {
	enumerable: true,
	configurable: true,
	get() { return looksLikeRectoTranslationAuthorRosterBlock; },
});
Object.defineProperty(module.exports, "RECTO_TRANSLATION_MATH_SPAN_PATTERN", {
	enumerable: true,
	configurable: true,
	get() { return RECTO_TRANSLATION_MATH_SPAN_PATTERN; },
});
Object.defineProperty(module.exports, "hasRectoTranslatableProse", {
	enumerable: true,
	configurable: true,
	get() { return hasRectoTranslatableProse; },
});
Object.defineProperty(module.exports, "looksLikeRectoTranslationContactFootnote", {
	enumerable: true,
	configurable: true,
	get() { return looksLikeRectoTranslationContactFootnote; },
});
Object.defineProperty(module.exports, "looksLikeRectoTranslationUrlOnlyFootnote", {
	enumerable: true,
	configurable: true,
	get() { return looksLikeRectoTranslationUrlOnlyFootnote; },
});
Object.defineProperty(module.exports, "looksLikeRectoTranslationIdentifierOnlyTitle", {
	enumerable: true,
	configurable: true,
	get() { return looksLikeRectoTranslationIdentifierOnlyTitle; },
});
Object.defineProperty(module.exports, "getRectoTranslationHeadingLevel", {
	enumerable: true,
	configurable: true,
	get() { return getRectoTranslationHeadingLevel; },
});
Object.defineProperty(module.exports, "getRectoTranslationMetadataPreserveBlockIds", {
	enumerable: true,
	configurable: true,
	get() { return getRectoTranslationMetadataPreserveBlockIds; },
});
Object.defineProperty(module.exports, "getRectoTranslationBlockStrategy", {
	enumerable: true,
	configurable: true,
	get() { return getRectoTranslationBlockStrategy; },
});
Object.defineProperty(module.exports, "getRectoTranslationObjectParts", {
	enumerable: true,
	configurable: true,
	get() { return getRectoTranslationObjectParts; },
});
Object.defineProperty(module.exports, "renderRectoTranslationDerivation", {
	enumerable: true,
	configurable: true,
	get() { return renderRectoTranslationDerivation; },
});
Object.defineProperty(module.exports, "renderRectoCodeBlock", {
	enumerable: true,
	configurable: true,
	get() { return renderRectoCodeBlock; },
});
Object.defineProperty(module.exports, "renderRectoTranslationMarkdown", {
	enumerable: true,
	configurable: true,
	get() { return renderRectoTranslationMarkdown; },
});
Object.defineProperty(module.exports, "normalizeRectoTranslationIssueCodes", {
	enumerable: true,
	configurable: true,
	get() { return normalizeRectoTranslationIssueCodes; },
});
Object.defineProperty(module.exports, "getRectoTranslationQuality", {
	enumerable: true,
	configurable: true,
	get() { return getRectoTranslationQuality; },
});
Object.defineProperty(module.exports, "validateRectoTranslationAlignment", {
	enumerable: true,
	configurable: true,
	get() { return validateRectoTranslationAlignment; },
});
Object.defineProperty(module.exports, "RECTO_MATH_HTML_ENTITY_RE", {
	enumerable: true,
	configurable: true,
	get() { return RECTO_MATH_HTML_ENTITY_RE; },
});
Object.defineProperty(module.exports, "RECTO_MATH_HTML_ENTITIES", {
	enumerable: true,
	configurable: true,
	get() { return RECTO_MATH_HTML_ENTITIES; },
});
Object.defineProperty(module.exports, "unescapeRectoMathHtmlEntities", {
	enumerable: true,
	configurable: true,
	get() { return unescapeRectoMathHtmlEntities; },
});
Object.defineProperty(module.exports, "isObsidianMathRenderFailure", {
	enumerable: true,
	configurable: true,
	get() { return isObsidianMathRenderFailure; },
});
Object.defineProperty(module.exports, "applyObsidianFormulaFallbacks", {
	enumerable: true,
	configurable: true,
	get() { return applyObsidianFormulaFallbacks; },
});
Object.defineProperty(module.exports, "collectRectoFormulaSnapshotBlockIds", {
	enumerable: true,
	configurable: true,
	get() { return collectRectoFormulaSnapshotBlockIds; },
});
Object.defineProperty(module.exports, "applyObsidianTranslationFormulaFallbacks", {
	enumerable: true,
	configurable: true,
	get() { return applyObsidianTranslationFormulaFallbacks; },
});
Object.defineProperty(module.exports, "normalizeBackendSidecarBundle", {
	enumerable: true,
	configurable: true,
	get() { return normalizeBackendSidecarBundle; },
});