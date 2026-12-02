"use strict";

// Citation styles, bibliography, BibTeX/RIS, and metadata checks

// Extracted from main.js lines 10839-11562.

const __recto_library_intake = require("./intake.js");
const __recto_library_naming = require("./naming.js");
const __recto_zotero_metadata = require("../zotero/metadata.js");

// ═══════════════════════════════════════════════════════════════════
// T129 论文引用格式：纯函数。论文对象（Zotero 同形元数据）→ CSL-JSON 条目 →
// GB/T 7714-2015 / APA 7 / IEEE / MLA 9 参考文献，以及 BibTeX / RIS / CSL-JSON 导出。
// 只读 folderMap 里的 Zotero 原型字段（不变量第 1 条），不联网、不改元数据；题名大小写按库里原样（与 Zotero 一致）。
// ═══════════════════════════════════════════════════════════════════

const PAPER_CITATION_STYLES = ["gb7714", "apa", "ieee", "mla"];
const PAPER_CITATION_EXPORTS = ["bibtex", "ris", "csl-json"];
// 斜体标记：排版时包住期刊名/书名，纯文本里去掉，HTML 里换成 <i>（粘进 Word 保留斜体，同 Zotero 快速复制）。
const PAPER_CITATION_ITALIC_OPEN = "\u0002";
const PAPER_CITATION_ITALIC_CLOSE = "\u0003";
const PAPER_CITATION_CSL_TYPES = {
	journalArticle: "article-journal", magazineArticle: "article-magazine", newspaperArticle: "article-newspaper",
	conferencePaper: "paper-conference", book: "book", bookSection: "chapter", thesis: "thesis", report: "report",
	preprint: "article", webpage: "webpage", blogPost: "post-weblog", patent: "patent", manuscript: "manuscript",
	document: "document", encyclopediaArticle: "entry-encyclopedia", dictionaryEntry: "entry-dictionary",
};
const PAPER_CITATION_IEEE_MONTHS = ["Jan.", "Feb.", "Mar.", "Apr.", "May", "Jun.", "Jul.", "Aug.", "Sep.", "Oct.", "Nov.", "Dec."];

function normalizePaperCitationStyle(value) {
	return PAPER_CITATION_STYLES.includes(value) ? value : "auto";
}

// 「跟随界面语言」：中文界面默认 GB/T 7714，其余 APA。
function resolvePaperCitationStyle(value, locale) {
	const style = normalizePaperCitationStyle(value);
	if (style !== "auto") return style;
	return /^zh/i.test(String(locale || "")) ? "gb7714" : "apa";
}

function paperCitationItalic(text) {
	return text ? `${PAPER_CITATION_ITALIC_OPEN}${text}${PAPER_CITATION_ITALIC_CLOSE}` : "";
}

function paperCitationPlainText(text) {
	return String(text || "").split(PAPER_CITATION_ITALIC_OPEN).join("").split(PAPER_CITATION_ITALIC_CLOSE).join("");
}

function paperCitationHtml(text) {
	return String(text || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
		.split(PAPER_CITATION_ITALIC_OPEN).join("<i>").split(PAPER_CITATION_ITALIC_CLOSE).join("</i>");
}

// T164：写进笔记的参考文献。题名里的 * _ ` $ < 与 [[ == ~~ 会被 Obsidian 当成格式，转义；斜体段写成 *…*，
// 阅读视图里复制进 Word 仍是斜体。单个方括号（[J]、[C]、行首 [1]）后面不跟 ( 或 [ 就不是链接，不转义，源码保持干净。
function paperCitationMarkdown(text) {
	const escape = part => part.replace(/([\\`*_<$])/g, "\\$1").replace(/\[(?=\[)|\](?=[([])|(==|~~)/g, match => match.split("").map(ch => `\\${ch}`).join(""));
	return String(text || "").split(PAPER_CITATION_ITALIC_OPEN).map((chunk, index) => {
		if (!index) return escape(chunk);
		const close = chunk.indexOf(PAPER_CITATION_ITALIC_CLOSE);
		if (close < 0) return escape(chunk);
		const inner = escape(chunk.slice(0, close)).trim();
		return `${inner ? `*${inner}*` : ""}${escape(chunk.slice(close + 1))}`;
	}).join("");
}

function normalizePaperCitationDoi(value) {
	return String(value || "").trim().replace(/^(?:https?:\/\/(?:dx\.)?doi\.org\/|doi:\s*)/i, "").replace(/[.,;]+$/, "");
}

// 整名（「Aharon, Michal」「Michal Aharon」）拆成 CSL 姓名；中日韩整名与单个词保持 literal。
function paperCitationNameFromText(value) {
	const text = String(value || "").trim();
	if (!text) return null;
	if (__recto_library_naming.isPaperNamingCjk(text)) return { literal: text };
	const comma = text.match(/^([^,]+),\s*(.+)$/);
	if (comma) return { family: comma[1].trim(), given: comma[2].trim() };
	const parts = text.split(/\s+/);
	if (parts.length < 2) return { literal: text };
	return { family: parts.pop(), given: parts.join(" ") };
}

function paperCitationNameFromCreator(creator) {
	const family = String(creator?.lastName || "").trim();
	const given = String(creator?.firstName || "").trim();
	if (family && given) return { family, given };
	if (family) return __recto_library_naming.isPaperNamingCjk(family) ? { literal: family } : { family };
	return paperCitationNameFromText(creator?.name);
}

function getPaperCitationField(fields, ...names) {
	for (const name of names) {
		const value = String(fields?.[name] || "").trim();
		if (value) return value;
	}
	return "";
}

// 论文对象 → CSL-JSON 条目（https://citeproc-js.readthedocs.io/en/latest/csl-json/markup.html）。
// 字段名按 Zotero 自己的 CSL 映射取；没有元数据的旧导入退回 zoteroTitle / authors / year / venue。
function buildPaperCslItem(source, id = "") {
	const metadata = mergePaperCitationSupplement(__recto_zotero_metadata.normalizeZoteroItemMetadata(source?.zoteroMetadata), source?.citationSupplement);
	const fields = metadata.fields || {};
	const zoteroType = metadata.itemType || "journalArticle";
	const type = PAPER_CITATION_CSL_TYPES[zoteroType] || "document";
	const item = { id: String(id || source?.recordId || source?.stem || ""), type };
	const fileTitle = String(source?.name || "").replace(/\.[^./\\]+$/, "");
	item.title = __recto_library_naming.cleanPaperNamingTitle(getPaperCitationField(fields, "title") || source?.zoteroTitle) || fileTitle || String(source?.stem || "");
	const creators = metadata.creators || [];
	const ofType = kind => creators.filter(creator => creator.creatorType === kind).map(paperCitationNameFromCreator).filter(Boolean);
	let authors = ofType("author");
	if (!authors.length && !creators.length) authors = (Array.isArray(source?.authors) ? source.authors : []).map(paperCitationNameFromText).filter(Boolean);
	if (!authors.length) authors = creators.filter(creator => creator.creatorType !== "editor").map(paperCitationNameFromCreator).filter(Boolean);
	if (authors.length) item.author = authors;
	const editors = ofType("editor");
	if (editors.length) item.editor = editors;
	const date = __recto_zotero_metadata.getZoteroPublicationDate(metadata, source?.year);
	const dateMatch = String(date || "").match(/^(\d{4})(?:-(\d{2}))?/);
	if (dateMatch) item.issued = { "date-parts": [dateMatch[2] ? [Number(dateMatch[1]), Number(dateMatch[2])] : [Number(dateMatch[1])]] };
	const container = getPaperCitationField(fields, "publicationTitle", "proceedingsTitle", "bookTitle", "websiteTitle", "blogTitle",
		"encyclopediaTitle", "dictionaryTitle", "forumTitle", "programTitle");
	const venue = String(source?.venue || "").trim();
	const publisher = getPaperCitationField(fields, "publisher", "university", "institution", "repository");
	if (container) item["container-title"] = container;
	else if (venue && venue !== publisher && !["book", "thesis", "report", "article"].includes(type)) item["container-title"] = venue;
	const map = [["volume", "volume"], ["issue", "issue"], ["pages", "page"], ["edition", "edition"], ["place", "publisher-place"],
		["ISBN", "ISBN"], ["ISSN", "ISSN"], ["url", "URL"], ["language", "language"], ["series", "collection-title"],
		["conferenceName", "event-title"], ["journalAbbreviation", "container-title-short"]];
	for (const [from, to] of map) {
		const value = getPaperCitationField(fields, from);
		if (value) item[to] = value;
	}
	if (publisher) item.publisher = publisher;
	const genre = getPaperCitationField(fields, "thesisType", "reportType");
	if (genre) item.genre = genre;
	const number = getPaperCitationField(fields, "reportNumber", "patentNumber", "archiveID", "number");
	if (number) item.number = number;
	const extraDoi = String(fields.extra || "").match(/^\s*DOI:\s*(\S+)\s*$/im);
	const doi = normalizePaperCitationDoi(getPaperCitationField(fields, "DOI") || (extraDoi && extraDoi[1]));
	if (doi) item.DOI = doi;
	const arxiv = (String(fields.archiveID || "").match(/^arxiv:\s*(\S+)$/i) || (doi.match(/^10\.48550\/arxiv\.(.+)$/i)) || [])[1];
	if (arxiv) {
		item.number = `arXiv:${arxiv}`;
		if (type === "article" && !item.publisher) item.publisher = "arXiv";
		if (!item.URL) item.URL = `https://arxiv.org/abs/${arxiv}`;
	}
	const citekey = __recto_library_naming.getPaperNamingCitekey({ zoteroMetadata: metadata });
	if (citekey) item["citation-key"] = citekey;
	return item;
}

function paperCitationYear(item) {
	const part = item?.issued?.["date-parts"]?.[0];
	return part && part[0] ? String(part[0]) : "";
}

function paperCitationMonth(item) {
	const part = item?.issued?.["date-parts"]?.[0];
	return part && part[1] ? Number(part[1]) : 0;
}

function paperCitationArxivId(item) {
	return (String(item?.number || "").match(/^arXiv:(.+)$/i) || [])[1] || "";
}

function paperCitationIsCjkItem(item) {
	const first = item?.author?.[0];
	return __recto_library_naming.isPaperNamingCjk(item?.title) || __recto_library_naming.isPaperNamingCjk(first && (first.literal || first.family));
}

// 名的首字母：「John Andrew」→ J. A.；「Jean-Paul」→ J.-P.；dots=false 时为 GB/T 的「J A」。
function paperCitationInitials(given, dots = true) {
	return String(given || "").split(/\s+/).filter(Boolean).map(part => part.split("-").filter(Boolean)
		.map(piece => `${piece.replace(/[.]/g, "").charAt(0).toUpperCase()}${dots ? "." : ""}`).join("-")).join(" ");
}

function paperCitationCjkName(name) {
	return name.literal || `${name.family || ""}${name.given || ""}`;
}

function paperCitationNameIsCjk(name) {
	return __recto_library_naming.isPaperNamingCjk(name.literal || name.family);
}

// 句末补标点：已经以 . ? ! 结尾就不再加，避免「et al..」「Learning?.」。
function paperCitationEnd(text, mark = ".") {
	const value = String(text || "").trim();
	if (!value) return "";
	const plain = paperCitationPlainText(value);
	return /[.?!。？！]$/.test(plain) ? value : `${value}${mark}`;
}

function paperCitationPages(item, dash) {
	return String(item?.page || "").replace(/\s*[-–—~]+\s*/g, dash);
}

function paperCitationLink(item) {
	if (item.DOI) return `https://doi.org/${item.DOI}`;
	return item.URL || "";
}

function paperCitationOrdinal(value) {
	const text = String(value || "").trim();
	if (!/^\d+$/.test(text)) return text;
	const n = Number(text);
	const suffix = n % 100 >= 11 && n % 100 <= 13 ? "th" : ({ 1: "st", 2: "nd", 3: "rd" })[n % 10] || "th";
	return `${n}${suffix}`;
}

// ── GB/T 7714-2015（顺序编码制条目） ─────────────────────────────────
// 著者：西文姓全大写 + 名首字母（无点），中文全名；超过 3 人列前 3 人加「, 等」或「, et al.」（按文献语种）。
function formatGbtNames(names, cjkItem) {
	const list = (names || []).map(name => {
		if (paperCitationNameIsCjk(name)) return paperCitationCjkName(name);
		if (name.literal) return name.literal;
		const initials = paperCitationInitials(name.given, false);
		return `${String(name.family || "").toUpperCase()}${initials ? ` ${initials}` : ""}`;
	}).filter(Boolean);
	if (list.length <= 3) return list.join(", ");
	return `${list.slice(0, 3).join(", ")}, ${cjkItem ? "等" : "et al."}`;
}

function formatGbtPublication(item) {
	const place = item["publisher-place"] || "";
	const publisher = item.publisher || "";
	const head = place && publisher ? `${place}: ${publisher}` : (place || publisher);
	const year = paperCitationYear(item);
	return [head, year].filter(Boolean).join(", ");
}

function formatGbtEntry(item) {
	const cjk = paperCitationIsCjkItem(item);
	const authors = formatGbtNames(item.author, cjk);
	const year = paperCitationYear(item);
	const pages = paperCitationPages(item, "-");
	const title = item.title;
	const arxiv = paperCitationArxivId(item);
	let body;
	switch (item.type) {
		case "article-journal": case "article-magazine": case "article-newspaper": {
			let tail = [item["container-title"], year].filter(Boolean).join(", ");
			if (item.volume) tail += `${tail ? ", " : ""}${item.volume}`;
			// 无卷有期时写「2020(3)」，期号紧跟年份。
			if (item.issue) tail += `(${item.issue})`;
			if (pages) tail += `: ${pages}`;
			body = `${title}[${item.type === "article-newspaper" ? "N" : "J"}]${tail ? `. ${tail}` : ""}`;
			break;
		}
		case "paper-conference": {
			const venue = item["container-title"] || item["event-title"] || "";
			const pub = formatGbtPublication(item);
			body = `${title}[C]${venue ? `//${venue}` : ""}${pub ? `. ${pub}` : ""}${pages ? `: ${pages}` : ""}`;
			break;
		}
		case "chapter": {
			const editors = formatGbtNames(item.editor, cjk);
			const book = [editors, item["container-title"]].filter(Boolean).join(". ");
			const pub = formatGbtPublication(item);
			body = `${title}[M]${book ? `//${book}` : ""}${pub ? `. ${pub}` : ""}${pages ? `: ${pages}` : ""}`;
			break;
		}
		case "book": {
			const edition = item.edition ? (/^\d+$/.test(item.edition) ? (cjk ? `${item.edition}版` : `${paperCitationOrdinal(item.edition)} ed`) : item.edition) : "";
			body = [`${title}[M]`, edition, formatGbtPublication(item)].filter(Boolean).join(". ");
			break;
		}
		case "thesis": body = [`${title}[D]`, formatGbtPublication(item)].filter(Boolean).join(". "); break;
		case "report": body = [`${title}[R]`, formatGbtPublication(item)].filter(Boolean).join(". "); break;
		case "patent": body = [`${title}[P]`, item.number, year].filter(Boolean).join(". "); break;
		case "article":
			// 预印本：GB/T 7714 没有专门类型，按国内常见写法（Google 学术 / 百度学术同款）「[J]. arXiv preprint arXiv:xxxx, 年」。
			body = arxiv ? `${title}[J]. arXiv preprint arXiv:${arxiv}${year ? `, ${year}` : ""}`
				: [`${title}[EB/OL]`, [item.publisher, year].filter(Boolean).join(", "), item.URL].filter(Boolean).join(". ");
			break;
		case "webpage": case "post-weblog":
			body = [`${title}[EB/OL]`, [item["container-title"] || item.publisher, year].filter(Boolean).join(", "), item.URL].filter(Boolean).join(". ");
			break;
		default:
			body = [`${title}[Z]`, [item["container-title"] || item.publisher, year].filter(Boolean).join(", ")].filter(Boolean).join(". ");
	}
	const doi = item.DOI && !(item.type === "article" && arxiv) ? ` DOI:${item.DOI}.` : "";
	return `${authors ? `${paperCitationEnd(authors)} ` : ""}${paperCitationEnd(body)}${doi}`;
}

// ── APA 7 ─────────────────────────────────────────────────────────────
function formatApaName(name) {
	if (paperCitationNameIsCjk(name)) return paperCitationCjkName(name);
	if (name.literal) return name.literal;
	const initials = paperCitationInitials(name.given, true);
	return initials ? `${name.family}, ${initials}` : name.family;
}

// 1 人 A；2 人 A, & B；3–20 人 A, B, & C；21 人及以上列前 19 人，「. . .」，再接最后一人。
function formatApaNames(names) {
	const list = (names || []).map(formatApaName).filter(Boolean);
	if (list.length <= 1) return list.join("");
	if (list.length > 20) return `${list.slice(0, 19).join(", ")}, . . . ${list[list.length - 1]}`;
	return `${list.slice(0, -1).join(", ")}, & ${list[list.length - 1]}`;
}

function formatApaEditors(names) {
	const list = (names || []).map(name => paperCitationNameIsCjk(name) || name.literal ? paperCitationCjkName(name)
		: `${paperCitationInitials(name.given, true)} ${name.family}`.trim()).filter(Boolean);
	if (!list.length) return "";
	const joined = list.length <= 2 ? list.join(" & ") : `${list.slice(0, -1).join(", ")}, & ${list[list.length - 1]}`;
	return `${joined} (${list.length > 1 ? "Eds." : "Ed."}), `;
}

function formatApaEntry(item) {
	const authors = formatApaNames(item.author);
	const year = paperCitationYear(item);
	const date = `(${year || "n.d."})`;
	const pages = paperCitationPages(item, "–");
	const link = paperCitationLink(item);
	const italicTitle = paperCitationItalic(item.title);
	const edition = item.edition ? ` (${paperCitationOrdinal(item.edition)} ed.)` : "";
	let work;
	switch (item.type) {
		case "article-journal": case "article-magazine": case "article-newspaper": {
			let source = paperCitationItalic(item["container-title"] || "");
			if (item.volume) source += `${source ? ", " : ""}${paperCitationItalic(item.volume)}`;
			if (item.issue) source += `(${item.issue})`;
			if (pages) source += `${source ? ", " : ""}${pages}`;
			work = [paperCitationEnd(item.title), paperCitationEnd(source)];
			break;
		}
		case "paper-conference": case "chapter": {
			const container = paperCitationItalic(item["container-title"] || item["event-title"] || "");
			const inPart = container ? `In ${item.type === "chapter" ? formatApaEditors(item.editor) : ""}${container}${pages ? ` (pp. ${pages})` : ""}` : "";
			work = [paperCitationEnd(item.title), paperCitationEnd(inPart), paperCitationEnd(item.publisher)];
			break;
		}
		case "book": work = [paperCitationEnd(`${italicTitle}${edition}`), paperCitationEnd(item.publisher)]; break;
		case "thesis": {
			const kind = [item.genre || "Doctoral dissertation", item.publisher].filter(Boolean).join(", ");
			work = [paperCitationEnd(`${italicTitle} [${kind}]`)];
			break;
		}
		case "report":
			work = [paperCitationEnd(`${italicTitle}${item.number ? ` (Report No. ${item.number})` : ""}`), paperCitationEnd(item.publisher)];
			break;
		default:
			work = [paperCitationEnd(italicTitle), paperCitationEnd(item["container-title"] || item.publisher)];
	}
	// 作者末尾不是缩写点（中文全名、机构作者）时补句点：「赵六. (2024).」，同 APA 机构作者写法。
	const lead = authors ? `${paperCitationEnd(authors)} ${date}.` : `${paperCitationEnd(work.shift())} ${date}.`;
	return [lead, ...work, link].filter(Boolean).join(" ");
}

// ── IEEE ──────────────────────────────────────────────────────────────
function formatIeeeNames(names) {
	const list = (names || []).map(name => paperCitationNameIsCjk(name) || name.literal ? paperCitationCjkName(name)
		: `${paperCitationInitials(name.given, true)} ${name.family}`.trim()).filter(Boolean);
	if (list.length > 6) return `${list[0]} et al.`;
	if (list.length <= 2) return list.join(" and ");
	return `${list.slice(0, -1).join(", ")}, and ${list[list.length - 1]}`;
}

function formatIeeeEntry(item) {
	const authors = formatIeeeNames(item.author);
	const year = paperCitationYear(item);
	const month = paperCitationMonth(item);
	const date = [month ? PAPER_CITATION_IEEE_MONTHS[month - 1] : "", year].filter(Boolean).join(" ");
	const pages = paperCitationPages(item, "–");
	const pagePart = pages ? `${/[–-]/.test(pages) ? "pp." : "p."} ${pages}` : "";
	const doi = item.DOI ? `doi: ${item.DOI}` : "";
	const quoted = `“${item.title},”`;
	const place = item["publisher-place"] || "";
	const pub = place && item.publisher ? `${place}: ${item.publisher}` : (item.publisher || place);
	let parts;
	let lead = quoted;
	switch (item.type) {
		case "article-journal": case "article-magazine": case "article-newspaper":
			parts = [paperCitationItalic(item["container-title"] || ""), item.volume ? `vol. ${item.volume}` : "",
				item.issue ? `no. ${item.issue}` : "", pagePart, date, doi];
			break;
		case "paper-conference":
			parts = [item["container-title"] || item["event-title"] ? `in ${paperCitationItalic(item["container-title"] || item["event-title"])}` : "",
				place, date, pagePart, doi];
			break;
		case "chapter": {
			const editors = formatIeeeNames(item.editor);
			parts = [item["container-title"] ? `in ${paperCitationItalic(item["container-title"])}` : "",
				editors ? `${editors}, ${item.editor.length > 1 ? "Eds." : "Ed."}` : "", pub, year, pagePart, doi];
			break;
		}
		case "book":
			lead = `${paperCitationItalic(item.title)}${item.edition ? `, ${paperCitationOrdinal(item.edition)} ed` : ""}.`;
			parts = [pub ? `${pub}, ${year}`.replace(/, $/, "") : year, doi];
			break;
		case "thesis":
			parts = [item.genre || "Ph.D. dissertation", item.publisher, place, year];
			break;
		case "report":
			parts = [item.publisher, place, item.number ? `Rep. ${item.number}` : "", date, doi];
			break;
		case "article": {
			const arxiv = paperCitationArxivId(item);
			parts = [date, arxiv ? paperCitationItalic(`arXiv:${arxiv}`) : (item.publisher || ""), arxiv ? "" : doi];
			break;
		}
		default:
			parts = [item["container-title"] || item.publisher || "", date, doi];
	}
	const rest = parts.filter(Boolean).join(", ");
	let body;
	if (lead === quoted) body = rest ? `${quoted} ${rest}.` : `“${paperCitationEnd(item.title)}”`;
	else body = rest ? `${lead} ${rest}.` : lead;
	if (!item.DOI && item.URL && !["article"].includes(item.type)) body += ` [Online]. Available: ${item.URL}`;
	return authors ? `${authors}, ${body}` : body;
}

// ── MLA 9 ─────────────────────────────────────────────────────────────
function formatMlaNames(names) {
	const list = names || [];
	if (!list.length) return "";
	const inverted = name => paperCitationNameIsCjk(name) || name.literal ? paperCitationCjkName(name)
		: (name.given ? `${name.family}, ${name.given}` : name.family);
	const natural = name => paperCitationNameIsCjk(name) || name.literal ? paperCitationCjkName(name)
		: `${name.given || ""} ${name.family || ""}`.trim();
	if (list.length === 1) return inverted(list[0]);
	if (list.length === 2) return `${inverted(list[0])}, and ${natural(list[1])}`;
	return `${inverted(list[0])}, et al.`;
}

function formatMlaEntry(item) {
	const authors = formatMlaNames(item.author);
	const year = paperCitationYear(item);
	const pages = paperCitationPages(item, "-");
	const link = paperCitationLink(item);
	let segments;
	switch (item.type) {
		case "book": {
			const edition = item.edition ? (/^\d+$/.test(item.edition) ? `${paperCitationOrdinal(item.edition)} ed.` : item.edition) : "";
			segments = [paperCitationEnd(paperCitationItalic(item.title)), paperCitationEnd([edition, item.publisher, year].filter(Boolean).join(", ")), link ? paperCitationEnd(link) : ""];
			break;
		}
		case "thesis":
			segments = [paperCitationEnd(paperCitationItalic(item.title)), paperCitationEnd(year), paperCitationEnd([item.publisher, item.genre].filter(Boolean).join(", ")), link ? paperCitationEnd(link) : ""];
			break;
		default: {
			const editors = item.type === "chapter" && item.editor?.length
				? `edited by ${item.editor.map(name => paperCitationNameIsCjk(name) || name.literal ? paperCitationCjkName(name) : `${name.given || ""} ${name.family || ""}`.trim()).join(" and ")}` : "";
			const container = paperCitationItalic(item["container-title"] || (item.type === "article" ? item.publisher : "") || "");
			const source = [container, editors, item.volume ? `vol. ${item.volume}` : "", item.issue ? `no. ${item.issue}` : "",
				["book", "chapter", "report"].includes(item.type) ? item.publisher : "", year, pages ? `pp. ${pages}` : "", link].filter(Boolean).join(", ");
			segments = [`“${paperCitationEnd(item.title)}”`, paperCitationEnd(source)];
		}
	}
	return [authors ? paperCitationEnd(authors) : "", ...segments].filter(Boolean).join(" ");
}

function formatPaperCitationEntry(item, style) {
	if (style === "apa") return formatApaEntry(item);
	if (style === "ieee") return formatIeeeEntry(item);
	if (style === "mla") return formatMlaEntry(item);
	return formatGbtEntry(item);
}

function paperCitationSortKey(item) {
	const first = item.author?.[0];
	const name = first ? (first.literal || first.family || "") : item.title;
	return `${String(name).toLowerCase()}\u0000${paperCitationYear(item)}\u0000${String(item.title || "").toLowerCase()}`;
}

// 参考文献表：GB/T 7714、IEEE 按给定顺序编号 [1] [2]；APA、MLA 按第一作者字母排序、不编号。
// 返回 { text, html, markdown }：纯文本给剪贴板，HTML 带斜体给 Word / 网页编辑器，markdown 写进笔记（条目间空一行）。
// options.alwaysNumber：只有一篇也编 [1]（T164 笔记正文里已经写了 [1]，表里要对得上）。
function formatPaperBibliography(items, style, options = {}) {
	const list = (items || []).filter(Boolean);
	const numbered = style === "gb7714" || style === "ieee";
	const ordered = numbered ? list : [...list].sort((a, b) => paperCitationSortKey(a).localeCompare(paperCitationSortKey(b), "en"));
	const entries = ordered.map(item => formatPaperCitationEntry(item, style));
	const number = numbered && (list.length > 1 || options.alwaysNumber === true);
	const prefix = index => number ? `[${index + 1}] ` : "";
	return {
		text: entries.map((entry, index) => `${prefix(index)}${paperCitationPlainText(entry)}`).join("\n"),
		html: entries.map((entry, index) => `<div>${prefix(index)}${paperCitationHtml(entry)}</div>`).join(""),
		markdown: entries.map((entry, index) => `${prefix(index)}${paperCitationMarkdown(entry)}`).join("\n\n"),
		segments: entries.map((entry, index) => [{ text: prefix(index), italic: false }, ...splitPaperCitationItalic(entry)].filter(part => part.text)),
	};
}

// 预览用：带斜体标记的条目拆成 { text, italic } 段，界面逐段建节点（不拼 HTML）。
function splitPaperCitationItalic(text) {
	return String(text || "").split(PAPER_CITATION_ITALIC_OPEN).flatMap((chunk, index) => {
		const close = index ? chunk.indexOf(PAPER_CITATION_ITALIC_CLOSE) : -1;
		if (close < 0) return [{ text: chunk, italic: false }];
		return [{ text: chunk.slice(0, close), italic: true }, { text: chunk.slice(close + 1), italic: false }];
	}).filter(part => part.text);
}

// ── T164 正文引用标记 ─────────────────────────────────────────────────
// 顺序编码制（GB/T 7714、IEEE）：编号由调用方按正文首次出现给定，相邻的合并、连号压成区间——
// GB/T「[1,3-5]」，IEEE「[1], [3]–[5]」。著者-出版年制（APA、MLA）：括号里多篇用分号隔开。
function compressPaperCitationNumbers(numbers) {
	const sorted = [...new Set((numbers || []).filter(n => Number.isInteger(n) && n > 0))].sort((a, b) => a - b);
	const runs = [];
	for (const n of sorted) {
		const last = runs[runs.length - 1];
		if (last && n === last[1] + 1) last[1] = n; else runs.push([n, n]);
	}
	return runs;
}

function paperCitationInTextName(item, style) {
	const names = (item.author || []).filter(Boolean);
	const name = person => paperCitationNameIsCjk(person) || person.literal ? paperCitationCjkName(person) : String(person.family || person.given || "");
	if (!names.length) {
		const title = String(item.title || "").trim();
		const short = title.split(/\s+/).length > 4 ? `${title.split(/\s+/).slice(0, 4).join(" ")}…` : title;
		return short ? `“${short}”` : "";
	}
	if (paperCitationIsCjkItem(item)) return names.length === 1 ? name(names[0]) : `${name(names[0])}等`;
	if (names.length === 1) return name(names[0]);
	if (names.length === 2) return `${name(names[0])} ${style === "mla" ? "and" : "&"} ${name(names[1])}`;
	return `${name(names[0])} et al.`;
}

// items：这一处要标的论文（CSL 条目，顺序即正文顺序）；numbers：与 items 同序的编号（仅顺序编码制用）。
function formatPaperInTextCitation(items, style, numbers = []) {
	const list = (items || []).filter(Boolean);
	if (style === "gb7714" || style === "ieee") {
		const runs = compressPaperCitationNumbers(numbers);
		if (!runs.length) return "";
		if (style === "gb7714") return `[${runs.map(([a, b]) => a === b ? `${a}` : (b === a + 1 ? `${a},${b}` : `${a}-${b}`)).join(",")}]`;
		return runs.map(([a, b]) => a === b ? `[${a}]` : (b === a + 1 ? `[${a}], [${b}]` : `[${a}]–[${b}]`)).join(", ");
	}
	const parts = list.map(item => {
		const name = paperCitationInTextName(item, style);
		if (style === "mla") return name;
		return `${name}${name ? ", " : ""}${paperCitationYear(item) || "n.d."}`;
	}).filter(Boolean);
	return parts.length ? `(${parts.join("; ")})` : "";
}

// ── 导出：BibTeX / RIS / CSL-JSON ──────────────────────────────────────
function paperCitationBibtexEscape(text) {
	return String(text || "").replace(/\\/g, "\\textbackslash{}").replace(/([&%#_$])/g, "\\$1");
}

function paperCitationAscii(text) {
	return String(text || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]/g, "");
}

const PAPER_CITATION_KEY_STOPWORDS = new Set(["a", "an", "the", "on", "of", "for", "and", "in", "to", "with", "via", "from", "towards", "toward"]);

// 有 Zotero / Better BibTeX 引用键就用；没有就生成「姓年份题名首词」（vaswani2017attention），同批撞键加 a/b。
function buildPaperCitationKey(item) {
	if (item["citation-key"]) return item["citation-key"];
	const first = item.author?.[0];
	const family = paperCitationAscii(first ? (first.family || first.literal) : "") || "ref";
	const word = String(item.title || "").split(/[\s:]+/).map(paperCitationAscii).find(token => token && !PAPER_CITATION_KEY_STOPWORDS.has(token)) || "";
	return `${family}${paperCitationYear(item) || "nd"}${word}`;
}

// T164：全库唯一、稳定的引用键（papers.jsonl 的 csl.id、复制 / 导出的 BibTeX、笔记 .bib 都用它）。
// Better BibTeX 键原样保留并先占住；生成的「姓年份首词」撞了按入库先后加 a、b……（入库时间先写先得、之后不变），
// 所以新加一篇论文不会挤动已有论文的键——写作笔记里的 [@key]、Overleaf 里的 \cite{key} 不会断。
function paperCitationKeySuffix(n) {
	return n < 26 ? "abcdefghijklmnopqrstuvwxyz"[n] : String(n);
}

function assignPaperCitationKeys(folderMap) {
	const rows = [];
	for (const [recordId, info] of Object.entries(folderMap || {})) {
		if (!info || !info.stem) continue;
		const item = buildPaperCslItem({ stem: info.stem, ...info }, recordId);
		rows.push({ recordId, item, orphaned: info.zoteroSyncState === "orphaned" ? 1 : 0,
			addedAt: String(info.zoteroImportedAt || info.localPdfImportedAt || "") });
	}
	const keys = new Map();
	const taken = new Set();
	for (const row of rows) {
		const key = row.item["citation-key"];
		if (key && !taken.has(key)) { keys.set(row.recordId, key); taken.add(key); }
	}
	const pending = rows.filter(row => !keys.has(row.recordId))
		.sort((a, b) => (a.orphaned - b.orphaned) || a.addedAt.localeCompare(b.addedAt) || a.recordId.localeCompare(b.recordId));
	for (const row of pending) {
		const base = buildPaperCitationKey({ ...row.item, "citation-key": "" });
		let key = base;
		for (let n = 0; taken.has(key); n++) key = `${base}${paperCitationKeySuffix(n)}`;
		keys.set(row.recordId, key);
		taken.add(key);
	}
	return keys;
}

function paperCitationBibtexName(name) {
	if (name.literal) return `{${paperCitationBibtexEscape(name.literal)}}`;
	return [name.family, name.given].filter(Boolean).map(paperCitationBibtexEscape).join(", ");
}

function formatPaperBibtexEntry(item, key) {
	const arxiv = paperCitationArxivId(item);
	const genre = String(item.genre || "");
	const types = { "article-journal": "article", "article-magazine": "article", "article-newspaper": "article", "paper-conference": "inproceedings",
		book: "book", chapter: "incollection", report: "techreport" };
	const type = item.type === "thesis" ? (/master|硕士/i.test(genre) ? "mastersthesis" : "phdthesis") : (types[item.type] || "misc");
	const containerField = type === "article" ? "journal" : (type === "inproceedings" || type === "incollection" ? "booktitle" : "");
	const publisherField = type === "phdthesis" || type === "mastersthesis" ? "school" : (type === "techreport" ? "institution" : "publisher");
	const fields = [
		["author", (item.author || []).map(paperCitationBibtexName).join(" and ")],
		["editor", type === "incollection" ? (item.editor || []).map(paperCitationBibtexName).join(" and ") : ""],
		["title", paperCitationBibtexEscape(item.title)],
		[containerField, containerField ? paperCitationBibtexEscape(item["container-title"] || item["event-title"]) : ""],
		["year", paperCitationYear(item)],
		["volume", item.volume], ["number", type === "techreport" ? item.number : item.issue],
		["pages", paperCitationPages(item, "--")],
		[publisherField, item.type === "article" && arxiv ? "" : paperCitationBibtexEscape(item.publisher)],
		["address", paperCitationBibtexEscape(item["publisher-place"])],
		["edition", item.edition], ["isbn", item.ISBN], ["issn", item.ISSN],
		["doi", item.DOI], ["url", item.URL],
		["eprint", arxiv], ["archiveprefix", arxiv ? "arXiv" : ""],
	].filter(([name, value]) => name && value);
	return `@${type}{${key},\n${fields.map(([name, value]) => `  ${name} = {${value}}`).join(",\n")}\n}`;
}

function formatPaperRisEntry(item) {
	const types = { "article-journal": "JOUR", "article-magazine": "MGZN", "article-newspaper": "NEWS", "paper-conference": "CPAPER",
		book: "BOOK", chapter: "CHAP", thesis: "THES", report: "RPRT", webpage: "ELEC", patent: "PAT" };
	const lines = [["TY", types[item.type] || "GEN"]];
	const name = person => person.literal || [person.family, person.given].filter(Boolean).join(", ");
	for (const author of item.author || []) lines.push(["AU", name(author)]);
	for (const editor of item.editor || []) lines.push(["ED", name(editor)]);
	lines.push(["TI", item.title]);
	if (item["container-title"]) lines.push(["T2", item["container-title"]]);
	const year = paperCitationYear(item);
	const month = paperCitationMonth(item);
	if (year) lines.push(["PY", year]);
	if (year && month) lines.push(["DA", `${year}/${String(month).padStart(2, "0")}`]);
	const [start, end] = paperCitationPages(item, "-").split("-");
	for (const [tag, value] of [["VL", item.volume], ["IS", item.issue], ["SP", start], ["EP", end], ["PB", item.publisher],
		["CY", item["publisher-place"]], ["SN", item.ISSN || item.ISBN], ["ET", item.edition], ["DO", item.DOI], ["UR", item.URL]]) {
		if (value) lines.push([tag, value]);
	}
	lines.push(["ER", ""]);
	return lines.map(([tag, value]) => `${tag}  - ${value}`.trimEnd()).join("\n");
}

function formatPaperCitationExport(items, format) {
	const list = (items || []).filter(Boolean);
	if (format === "csl-json") return JSON.stringify(list, null, 2);
	if (format === "ris") return list.map(formatPaperRisEntry).join("\n\n");
	const used = new Map();
	return list.map(item => {
		const base = buildPaperCitationKey(item);
		const count = used.get(base) || 0;
		used.set(base, count + 1);
		const key = count ? `${base}${"abcdefghijklmnopqrstuvwxyz"[Math.min(count, 25) - 1]}` : base;
		return formatPaperBibtexEntry(item, key);
	}).join("\n\n");
}

// ── T130 引用信息体检与补全 ─────────────────────────────────────────────
// 书目字段是只写一次的原型（CODEMAP 不变量第 1 条），补来的字段另存 folderMap 的 citationSupplement；
// 排引用时只填原型的空缺，原型字段始终优先（以后 Zotero / 用户补上了就以它为准）。
const PAPER_CITATION_SUPPLEMENT_FIELDS = ["publicationTitle", "proceedingsTitle", "bookTitle", "volume", "issue", "pages",
	"date", "DOI", "publisher", "place", "ISSN", "ISBN", "journalAbbreviation"];
const PAPER_CITATION_CONTAINER_FIELDS = ["publicationTitle", "proceedingsTitle", "bookTitle"];
// 批量补全时两次 Crossref 请求之间的间隔（毫秒）。
const PAPER_CITATION_FILL_GAP_MS = 250;

function mergePaperCitationSupplement(metadata, supplement) {
	const base = metadata || { itemType: "", fields: {}, creators: [], tags: [] };
	const extra = supplement && typeof supplement === "object" ? __recto_zotero_metadata.normalizeZoteroItemMetadata(supplement) : null;
	if (!extra) return base;
	return {
		...base,
		itemType: extra.itemType || base.itemType,
		fields: { ...extra.fields, ...base.fields },
		creators: base.creators && base.creators.length ? base.creators : extra.creators,
	};
}

// 一条完整引用（GB/T 7714 与 APA 的共同要求）至少要有哪些字段。预印本只要作者与年份。
const PAPER_CITATION_REQUIRED_FIELDS = {
	"article-journal": ["author", "year", "journal", "volume", "pages"],
	"paper-conference": ["author", "year", "proceedings", "pages"],
	chapter: ["author", "year", "book", "pages", "publisher"],
	book: ["author", "year", "publisher", "place"],
	thesis: ["author", "year", "school"],
	report: ["year", "institution"],
};

function checkPaperCitationMetadata(item) {
	const required = PAPER_CITATION_REQUIRED_FIELDS[item?.type] || ["author", "year"];
	const has = {
		author: !!(item?.author && item.author.length), year: !!paperCitationYear(item),
		journal: !!item?.["container-title"], proceedings: !!(item?.["container-title"] || item?.["event-title"]), book: !!item?.["container-title"],
		volume: !!item?.volume, pages: !!item?.page, publisher: !!item?.publisher, school: !!item?.publisher, institution: !!item?.publisher,
		place: !!item?.["publisher-place"],
	};
	return required.filter(key => !has[key]);
}

// 题名检索的候选里挑同一篇：题名相似度 ≥ 0.9，两边都有年份时相差不超过 1 年（在线先行与正式出版跨年）。
function pickPaperCitationCrossrefMatch(candidates, item) {
	const year = Number(paperCitationYear(item)) || 0;
	return (Array.isArray(candidates) ? candidates : []).find(candidate => {
		if (!candidate || __recto_library_intake.paperIntakeSimilarity((candidate.title || [])[0], item?.title) < 0.9) return false;
		const parts = ((candidate.published || candidate.issued || {})["date-parts"] || [])[0] || [];
		const found = Number(parts[0]) || 0;
		return !year || !found || Math.abs(found - year) <= 1;
	}) || null;
}

// Crossref 条目 → 只含原型空缺的补充字段；没有任何新东西返回 null。
// 原型没有任何出处字段时才采用 Crossref 的条目类型（本地建档缺类型时默认记成期刊论文）。
function buildPaperCitationSupplement(source, crossref) {
	const built = __recto_library_intake.buildPaperIntakeMetadata({ crossref });
	if (!built || !built.metadata) return null;
	const found = { ...built.metadata.fields };
	const firstOf = value => String(Array.isArray(value) ? value[0] || "" : value || "").trim();
	if (crossref.publisher) found.publisher = String(crossref.publisher).trim();
	if (crossref["publisher-location"]) found.place = String(crossref["publisher-location"]).trim();
	if (firstOf(crossref.ISSN)) found.ISSN = firstOf(crossref.ISSN);
	if (firstOf(crossref.ISBN)) found.ISBN = firstOf(crossref.ISBN);
	if (firstOf(crossref["short-container-title"])) found.journalAbbreviation = firstOf(crossref["short-container-title"]);
	const current = mergePaperCitationSupplement(__recto_zotero_metadata.normalizeZoteroItemMetadata(source?.zoteroMetadata), source?.citationSupplement);
	const hasContainer = PAPER_CITATION_CONTAINER_FIELDS.some(name => current.fields[name]);
	const fields = {};
	for (const name of PAPER_CITATION_SUPPLEMENT_FIELDS) {
		if (!found[name] || current.fields[name]) continue;
		// 已有出处时不再加另一种出处字段（期刊论文不该同时冒出会议录名）。
		if (PAPER_CITATION_CONTAINER_FIELDS.includes(name) && hasContainer) continue;
		fields[name] = found[name];
	}
	const creators = current.creators && current.creators.length ? [] : built.metadata.creators;
	const itemType = !hasContainer && built.metadata.itemType && built.metadata.itemType !== current.itemType ? built.metadata.itemType : "";
	if (!Object.keys(fields).length && !creators.length && !itemType) return null;
	const previous = source?.citationSupplement && typeof source.citationSupplement === "object" ? source.citationSupplement : {};
	return {
		source: "crossref",
		itemType: itemType || previous.itemType || "",
		fields: { ...(previous.fields || {}), ...fields },
		creators: creators.length ? creators : (previous.creators || []),
	};
}

Object.defineProperty(module.exports, "PAPER_CITATION_STYLES", {
	enumerable: true,
	configurable: true,
	get() { return PAPER_CITATION_STYLES; },
});
Object.defineProperty(module.exports, "PAPER_CITATION_EXPORTS", {
	enumerable: true,
	configurable: true,
	get() { return PAPER_CITATION_EXPORTS; },
});
Object.defineProperty(module.exports, "PAPER_CITATION_ITALIC_OPEN", {
	enumerable: true,
	configurable: true,
	get() { return PAPER_CITATION_ITALIC_OPEN; },
});
Object.defineProperty(module.exports, "PAPER_CITATION_ITALIC_CLOSE", {
	enumerable: true,
	configurable: true,
	get() { return PAPER_CITATION_ITALIC_CLOSE; },
});
Object.defineProperty(module.exports, "PAPER_CITATION_CSL_TYPES", {
	enumerable: true,
	configurable: true,
	get() { return PAPER_CITATION_CSL_TYPES; },
});
Object.defineProperty(module.exports, "PAPER_CITATION_IEEE_MONTHS", {
	enumerable: true,
	configurable: true,
	get() { return PAPER_CITATION_IEEE_MONTHS; },
});
Object.defineProperty(module.exports, "normalizePaperCitationStyle", {
	enumerable: true,
	configurable: true,
	get() { return normalizePaperCitationStyle; },
});
Object.defineProperty(module.exports, "resolvePaperCitationStyle", {
	enumerable: true,
	configurable: true,
	get() { return resolvePaperCitationStyle; },
});
Object.defineProperty(module.exports, "paperCitationItalic", {
	enumerable: true,
	configurable: true,
	get() { return paperCitationItalic; },
});
Object.defineProperty(module.exports, "paperCitationPlainText", {
	enumerable: true,
	configurable: true,
	get() { return paperCitationPlainText; },
});
Object.defineProperty(module.exports, "paperCitationHtml", {
	enumerable: true,
	configurable: true,
	get() { return paperCitationHtml; },
});
Object.defineProperty(module.exports, "paperCitationMarkdown", {
	enumerable: true,
	configurable: true,
	get() { return paperCitationMarkdown; },
});
Object.defineProperty(module.exports, "normalizePaperCitationDoi", {
	enumerable: true,
	configurable: true,
	get() { return normalizePaperCitationDoi; },
});
Object.defineProperty(module.exports, "paperCitationNameFromText", {
	enumerable: true,
	configurable: true,
	get() { return paperCitationNameFromText; },
});
Object.defineProperty(module.exports, "paperCitationNameFromCreator", {
	enumerable: true,
	configurable: true,
	get() { return paperCitationNameFromCreator; },
});
Object.defineProperty(module.exports, "getPaperCitationField", {
	enumerable: true,
	configurable: true,
	get() { return getPaperCitationField; },
});
Object.defineProperty(module.exports, "buildPaperCslItem", {
	enumerable: true,
	configurable: true,
	get() { return buildPaperCslItem; },
});
Object.defineProperty(module.exports, "paperCitationYear", {
	enumerable: true,
	configurable: true,
	get() { return paperCitationYear; },
});
Object.defineProperty(module.exports, "paperCitationMonth", {
	enumerable: true,
	configurable: true,
	get() { return paperCitationMonth; },
});
Object.defineProperty(module.exports, "paperCitationArxivId", {
	enumerable: true,
	configurable: true,
	get() { return paperCitationArxivId; },
});
Object.defineProperty(module.exports, "paperCitationIsCjkItem", {
	enumerable: true,
	configurable: true,
	get() { return paperCitationIsCjkItem; },
});
Object.defineProperty(module.exports, "paperCitationInitials", {
	enumerable: true,
	configurable: true,
	get() { return paperCitationInitials; },
});
Object.defineProperty(module.exports, "paperCitationCjkName", {
	enumerable: true,
	configurable: true,
	get() { return paperCitationCjkName; },
});
Object.defineProperty(module.exports, "paperCitationNameIsCjk", {
	enumerable: true,
	configurable: true,
	get() { return paperCitationNameIsCjk; },
});
Object.defineProperty(module.exports, "paperCitationEnd", {
	enumerable: true,
	configurable: true,
	get() { return paperCitationEnd; },
});
Object.defineProperty(module.exports, "paperCitationPages", {
	enumerable: true,
	configurable: true,
	get() { return paperCitationPages; },
});
Object.defineProperty(module.exports, "paperCitationLink", {
	enumerable: true,
	configurable: true,
	get() { return paperCitationLink; },
});
Object.defineProperty(module.exports, "paperCitationOrdinal", {
	enumerable: true,
	configurable: true,
	get() { return paperCitationOrdinal; },
});
Object.defineProperty(module.exports, "formatGbtNames", {
	enumerable: true,
	configurable: true,
	get() { return formatGbtNames; },
});
Object.defineProperty(module.exports, "formatGbtPublication", {
	enumerable: true,
	configurable: true,
	get() { return formatGbtPublication; },
});
Object.defineProperty(module.exports, "formatGbtEntry", {
	enumerable: true,
	configurable: true,
	get() { return formatGbtEntry; },
});
Object.defineProperty(module.exports, "formatApaName", {
	enumerable: true,
	configurable: true,
	get() { return formatApaName; },
});
Object.defineProperty(module.exports, "formatApaNames", {
	enumerable: true,
	configurable: true,
	get() { return formatApaNames; },
});
Object.defineProperty(module.exports, "formatApaEditors", {
	enumerable: true,
	configurable: true,
	get() { return formatApaEditors; },
});
Object.defineProperty(module.exports, "formatApaEntry", {
	enumerable: true,
	configurable: true,
	get() { return formatApaEntry; },
});
Object.defineProperty(module.exports, "formatIeeeNames", {
	enumerable: true,
	configurable: true,
	get() { return formatIeeeNames; },
});
Object.defineProperty(module.exports, "formatIeeeEntry", {
	enumerable: true,
	configurable: true,
	get() { return formatIeeeEntry; },
});
Object.defineProperty(module.exports, "formatMlaNames", {
	enumerable: true,
	configurable: true,
	get() { return formatMlaNames; },
});
Object.defineProperty(module.exports, "formatMlaEntry", {
	enumerable: true,
	configurable: true,
	get() { return formatMlaEntry; },
});
Object.defineProperty(module.exports, "formatPaperCitationEntry", {
	enumerable: true,
	configurable: true,
	get() { return formatPaperCitationEntry; },
});
Object.defineProperty(module.exports, "paperCitationSortKey", {
	enumerable: true,
	configurable: true,
	get() { return paperCitationSortKey; },
});
Object.defineProperty(module.exports, "formatPaperBibliography", {
	enumerable: true,
	configurable: true,
	get() { return formatPaperBibliography; },
});
Object.defineProperty(module.exports, "splitPaperCitationItalic", {
	enumerable: true,
	configurable: true,
	get() { return splitPaperCitationItalic; },
});
Object.defineProperty(module.exports, "compressPaperCitationNumbers", {
	enumerable: true,
	configurable: true,
	get() { return compressPaperCitationNumbers; },
});
Object.defineProperty(module.exports, "paperCitationInTextName", {
	enumerable: true,
	configurable: true,
	get() { return paperCitationInTextName; },
});
Object.defineProperty(module.exports, "formatPaperInTextCitation", {
	enumerable: true,
	configurable: true,
	get() { return formatPaperInTextCitation; },
});
Object.defineProperty(module.exports, "paperCitationBibtexEscape", {
	enumerable: true,
	configurable: true,
	get() { return paperCitationBibtexEscape; },
});
Object.defineProperty(module.exports, "paperCitationAscii", {
	enumerable: true,
	configurable: true,
	get() { return paperCitationAscii; },
});
Object.defineProperty(module.exports, "PAPER_CITATION_KEY_STOPWORDS", {
	enumerable: true,
	configurable: true,
	get() { return PAPER_CITATION_KEY_STOPWORDS; },
});
Object.defineProperty(module.exports, "buildPaperCitationKey", {
	enumerable: true,
	configurable: true,
	get() { return buildPaperCitationKey; },
});
Object.defineProperty(module.exports, "paperCitationKeySuffix", {
	enumerable: true,
	configurable: true,
	get() { return paperCitationKeySuffix; },
});
Object.defineProperty(module.exports, "assignPaperCitationKeys", {
	enumerable: true,
	configurable: true,
	get() { return assignPaperCitationKeys; },
});
Object.defineProperty(module.exports, "paperCitationBibtexName", {
	enumerable: true,
	configurable: true,
	get() { return paperCitationBibtexName; },
});
Object.defineProperty(module.exports, "formatPaperBibtexEntry", {
	enumerable: true,
	configurable: true,
	get() { return formatPaperBibtexEntry; },
});
Object.defineProperty(module.exports, "formatPaperRisEntry", {
	enumerable: true,
	configurable: true,
	get() { return formatPaperRisEntry; },
});
Object.defineProperty(module.exports, "formatPaperCitationExport", {
	enumerable: true,
	configurable: true,
	get() { return formatPaperCitationExport; },
});
Object.defineProperty(module.exports, "PAPER_CITATION_SUPPLEMENT_FIELDS", {
	enumerable: true,
	configurable: true,
	get() { return PAPER_CITATION_SUPPLEMENT_FIELDS; },
});
Object.defineProperty(module.exports, "PAPER_CITATION_CONTAINER_FIELDS", {
	enumerable: true,
	configurable: true,
	get() { return PAPER_CITATION_CONTAINER_FIELDS; },
});
Object.defineProperty(module.exports, "PAPER_CITATION_FILL_GAP_MS", {
	enumerable: true,
	configurable: true,
	get() { return PAPER_CITATION_FILL_GAP_MS; },
});
Object.defineProperty(module.exports, "mergePaperCitationSupplement", {
	enumerable: true,
	configurable: true,
	get() { return mergePaperCitationSupplement; },
});
Object.defineProperty(module.exports, "PAPER_CITATION_REQUIRED_FIELDS", {
	enumerable: true,
	configurable: true,
	get() { return PAPER_CITATION_REQUIRED_FIELDS; },
});
Object.defineProperty(module.exports, "checkPaperCitationMetadata", {
	enumerable: true,
	configurable: true,
	get() { return checkPaperCitationMetadata; },
});
Object.defineProperty(module.exports, "pickPaperCitationCrossrefMatch", {
	enumerable: true,
	configurable: true,
	get() { return pickPaperCitationCrossrefMatch; },
});
Object.defineProperty(module.exports, "buildPaperCitationSupplement", {
	enumerable: true,
	configurable: true,
	get() { return buildPaperCitationSupplement; },
});