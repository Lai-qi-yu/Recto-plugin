"use strict";

// Markdown outlines, paper-note templates, and language detection

// Extracted from main.js lines 13798-13944.

const __recto_hub_model = require("../hub/model.js");

function extractMarkdownHeadingOutline(mdContent) {
	const headings = [];
	let fence = null;
	for (const raw of __recto_hub_model.stripYamlFrontmatterPrefix(String(mdContent || "")).split(/\r?\n/)) {
		const marker = raw.match(/^\s{0,3}(`{3,}|~{3,})(.*)$/);
		if (marker && (!fence || (marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()))) {
			fence = fence ? null : marker[1];
			continue;
		}
		if (fence) continue;
		const line = raw.replace(/[ \t]+\^rc-[a-zA-Z0-9-]+[ \t]*$/, "");
		const heading = line.match(/^\s{0,3}(#{1,6})(?!#)[ \t]*(.*?)\s*$/);
		if (heading && heading[2].trim()) headings.push(line.trim());
	}
	return headings.join("\n\n");
}












































function stripMarkdownForLanguage(mdText) {
	let text = mdText.replace(/^---[\s\S]*?---\s*/m, "");
	text = text.replace(/```[\s\S]*?```/g, " ");
	text = text.replace(/~~~[\s\S]*?~~~/g, " ");
	text = text.replace(/\$\$[\s\S]*?\$\$/g, " ");
	text = text.replace(/`[^`]*`/g, " ");
	text = text.replace(/!\[[^\]]*]\([^)]+\)/g, " ");
	text = text.replace(/\[\[[^\]]+]]/g, " ");
	text = text.replace(/\[[^\]]+]\([^)]+\)/g, " ");
	text = text.replace(/https?:\/\/\S+/g, " ");
	text = text.replace(/[|#>*_\-+=~^$()[\]{}\\/:;,.!?'"0-9]/g, " ");
	return text.replace(/\s+/g, " ").trim().substring(0, 6000);
}

function detectMarkdownLanguage(mdText, threshold) {
	const sample = stripMarkdownForLanguage(mdText);
	const chars = Array.from(sample).filter(ch => /[\p{Script=Han}A-Za-z]/u.test(ch));
	if (chars.length < 80) return "unknown";
	const zh = chars.filter(ch => /\p{Script=Han}/u.test(ch)).length;
	return zh / chars.length >= (threshold || 0.35) ? "zh" : "non-zh";
}


// ── T141 论文笔记模板（公开契约 docs/EXTENDING.md §7）──────────────────────
// 用户在论文库根目录放一份 paper-note-template.md，新建论文笔记时就用它；没有就保持内置的空白 / 大纲。
// 模板文件归用户所有，Recto 只读不写。占位符只增不改（CODEMAP 不变量 28）。
// 语法：{{name}} 插入纯文本（列表用「, 」连接）；{{name|json}} 插入 JSON 值，可直接写进 frontmatter。
// 不认识的 {{…}} 原样保留——Templater、核心模板插件等其他工具的语法不会被吃掉。
const PAPER_NOTE_TEMPLATE_FILE = "paper-note-template.md";
const PAPER_NOTE_TEMPLATE_PLACEHOLDERS = Object.freeze([
	"record_id", "title", "title_original", "title_zh", "authors", "year", "venue", "citekey", "cite_label",
	"category", "keywords", "collections", "summary_brief", "reading_status", "doi", "url", "date",
	"pdf_link", "source_link", "translation_link", "summary_link", "outline",
]);

// 纯核：模板文本 + 占位符取值 → 笔记初始内容。appendOutline 时模板里没写 {{outline}} 就把大纲接在末尾，
// 用户选了「章节大纲」样式却换来一篇没有大纲的笔记，会以为功能坏了。
function renderPaperNoteTemplate(template, values, options = {}) {
	const known = values && typeof values === "object" ? values : {};
	let outlineUsed = false;
	const text = String(template ?? "").replace(/\{\{\s*([a-z_]+)\s*(?:\|\s*(json)\s*)?\}\}/g, (match, name, filter) => {
		if (!PAPER_NOTE_TEMPLATE_PLACEHOLDERS.includes(name)) return match;
		if (name === "outline") outlineUsed = true;
		const value = known[name];
		if (filter === "json") return JSON.stringify(value === undefined ? null : value);
		if (Array.isArray(value)) return value.join(", ");
		return value === undefined || value === null ? "" : String(value);
	});
	const outline = String(known.outline || "");
	if (!options.appendOutline || outlineUsed || !outline) return text;
	const body = text.replace(/\s+$/, "");
	return body ? `${body}\n\n${outline}\n` : outline;
}

// 纯核：papers.jsonl 条目 → 占位符取值。links 由调用方按 Obsidian 的链接设置生成好传进来。
function buildPaperNoteTemplateValues(record, extras = {}) {
	const entry = record && typeof record === "object" ? record : {};
	const fields = entry.zotero && entry.zotero.fields && typeof entry.zotero.fields === "object" ? entry.zotero.fields : {};
	const list = value => (Array.isArray(value) ? value.filter(item => typeof item === "string" && item) : []);
	const text = value => (typeof value === "string" && value ? value : null);
	const now = extras.now instanceof Date ? extras.now : new Date();
	const pad = number => String(number).padStart(2, "0");
	return {
		record_id: text(entry.record_id),
		title: text(entry.title_zh) || text(entry.title_original),
		title_original: text(entry.title_original),
		title_zh: text(entry.title_zh),
		authors: list(entry.authors),
		year: text(entry.year),
		venue: text(entry.venue),
		citekey: text(entry.citekey),
		cite_label: text(entry.cite_label),
		category: text(entry.category),
		keywords: list(entry.keywords),
		collections: list(entry.collections),
		summary_brief: text(entry.summary_brief),
		reading_status: text(entry.reading_status),
		doi: text(fields.DOI),
		url: text(fields.url),
		date: `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`,
		pdf_link: text(extras.pdf_link) || "",
		source_link: text(extras.source_link) || "",
		translation_link: text(extras.translation_link) || "",
		summary_link: text(extras.summary_link) || "",
		outline: text(extras.outline) || "",
	};
}

Object.defineProperty(module.exports, "extractMarkdownHeadingOutline", {
	enumerable: true,
	configurable: true,
	get() { return extractMarkdownHeadingOutline; },
});
Object.defineProperty(module.exports, "stripMarkdownForLanguage", {
	enumerable: true,
	configurable: true,
	get() { return stripMarkdownForLanguage; },
});
Object.defineProperty(module.exports, "detectMarkdownLanguage", {
	enumerable: true,
	configurable: true,
	get() { return detectMarkdownLanguage; },
});
Object.defineProperty(module.exports, "PAPER_NOTE_TEMPLATE_FILE", {
	enumerable: true,
	configurable: true,
	get() { return PAPER_NOTE_TEMPLATE_FILE; },
});
Object.defineProperty(module.exports, "PAPER_NOTE_TEMPLATE_PLACEHOLDERS", {
	enumerable: true,
	configurable: true,
	get() { return PAPER_NOTE_TEMPLATE_PLACEHOLDERS; },
});
Object.defineProperty(module.exports, "renderPaperNoteTemplate", {
	enumerable: true,
	configurable: true,
	get() { return renderPaperNoteTemplate; },
});
Object.defineProperty(module.exports, "buildPaperNoteTemplateValues", {
	enumerable: true,
	configurable: true,
	get() { return buildPaperNoteTemplateValues; },
});