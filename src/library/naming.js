"use strict";

// Paper naming templates, stems, and rename planning

// Extracted from main.js lines 10532-10832.

const __recto_hub_model = require("../hub/model.js");
const __recto_utils = require("../utils.js");
const __recto_zotero_metadata = require("../zotero/metadata.js");

// ═══════════════════════════════════════════════════════════════════
// T124 论文命名规则：纯函数，只读论文对象 / 导入任务上的 Zotero 原型字段，不碰 vault。
// 规格：archive/specs/T124-PAPER-NAMING.md
// ═══════════════════════════════════════════════════════════════════

const PAPER_NAMING_PRESETS = ["title", "author-year", "author-year-title", "citekey", "custom"];
const PAPER_NAMING_TEMPLATES = {
	"author-year": "{author} {year}",
	"author-year-title": "{author} {year} - {title}",
	citekey: "{citekey}",
};
// 老用户升级后保持「title」（DEFAULT_SETTINGS），只有新安装取这个值（loadPluginData）。
const PAPER_NAMING_NEW_INSTALL_PRESET = "author-year-title";
// stem 在路径里出现两次（目录名 + 文件名），再加库路径与 images/recto-region-<24hex>.png，
// 超过 60 会逼近 Windows 260 的路径上限。「题名」预设仍是旧的 40。
const PAPER_NAMING_MAX_LENGTH = 60;
// 撞名时作者最多展开到第几位（APA 7 的消歧做法），再撞才加 a/b。
const PAPER_NAMING_MAX_LISTED_AUTHORS = 3;
const PAPER_NAMING_TOKEN_RE = /\{(author|year|title|shortTitle|citekey)\}/g;
const PAPER_NAMING_STEM_OPTIONS = { maxLength: PAPER_NAMING_MAX_LENGTH, linkSafe: true };

function normalizePaperNamingSettings(value) {
	const raw = value && typeof value === "object" && !Array.isArray(value) ? value : {};
	const preset = PAPER_NAMING_PRESETS.includes(raw.preset) ? raw.preset : "title";
	const template = String(raw.template || "").replace(/[\r\n\t]+/g, " ").trim().slice(0, 200);
	return { preset, template };
}

function isPaperNamingCjk(text) {
	return /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/.test(String(text || ""));
}

// 从「Michal Aharon」「Aharon, Michal」这类整名里取姓；中日韩整名原样保留。
function paperNamingSurnameFromFullName(value) {
	const text = String(value || "").trim();
	if (!text || isPaperNamingCjk(text)) return text;
	if (text.includes(",")) return text.split(",")[0].trim();
	const parts = text.split(/\s+/);
	return parts[parts.length - 1];
}

function getPaperNamingAuthorNames(source) {
	const creators = Array.isArray(source?.zoteroMetadata?.creators) ? source.zoteroMetadata.creators : [];
	const ofType = type => creators.filter(creator => creator && creator.creatorType === type);
	const picked = ofType("author").length ? ofType("author") : (ofType("editor").length ? ofType("editor") : creators);
	const names = picked.map(creator => {
		const last = String(creator.lastName || "").trim();
		const first = String(creator.firstName || "").trim();
		// 中文署名惯例用全名（陈明等 2022），Zotero 常把它拆成姓 + 名两栏。
		if (last && isPaperNamingCjk(last) && (!first || isPaperNamingCjk(first))) return `${last}${first}`;
		return last || paperNamingSurnameFromFullName(creator.name);
	}).filter(Boolean);
	if (names.length) return names;
	return (Array.isArray(source?.authors) ? source.authors : []).map(paperNamingSurnameFromFullName).filter(Boolean);
}

// depth = 1 是 Harvard 正文引用：1 人 Smith；2 人 Smith & Jones；3 人及以上 Smith et al.
// depth ≥ 2 只用于撞名消歧：列出前 depth 位，列不完再接 et al.。
function formatPaperNamingAuthor(names, depth = 1) {
	const list = (names || []).filter(Boolean);
	if (!list.length) return "";
	const cjk = isPaperNamingCjk(list[0]);
	const etAl = cjk ? "等" : " et al.";
	const joinAll = items => {
		if (items.length === 1) return items[0];
		if (cjk) return items.join("、");
		return `${items.slice(0, -1).join(", ")} & ${items[items.length - 1]}`;
	};
	if (list.length <= 2) return joinAll(list);
	const shown = Math.max(1, Math.min(depth, list.length));
	if (shown >= list.length) return joinAll(list);
	return `${list.slice(0, shown).join(cjk ? "、" : ", ")}${etAl}`;
}

// 题名里的 LaTeX 外壳（真实库：`$rm K$-SVD` → `K-SVD`）。
function cleanPaperNamingTitle(text) {
	return __recto_hub_model.stripHubTitleMarkup(text)
		.replace(/\$([^$]*)\$/g, (_, inner) => inner
			.replace(/\\?(?:mathrm|mathit|mathbf|mathcal|text|rm|it|bf)\b\s*/g, "")
			.replace(/[{}\\]/g, ""))
		.replace(/\s+/g, " ")
		.trim();
}

function getPaperNamingCitekey(source) {
	const fields = source?.zoteroMetadata?.fields || {};
	const native = String(fields.citationKey || "").trim();
	if (native) return native;
	// Better BibTeX 把引用键写进 Extra 的 `Citation Key: xxx` 一行。
	const match = String(fields.extra || "").match(/^\s*Citation Key:\s*(\S+)\s*$/im);
	return match ? match[1] : "";
}

function collectPaperNamingFields(source) {
	const date = __recto_zotero_metadata.getZoteroPublicationDate(source?.zoteroMetadata, source?.year);
	const year = (String(date || "").match(/\d{4}/) || [""])[0];
	const fileTitle = String(source?.name || "").replace(/\.[^./\\]+$/, "");
	const title = cleanPaperNamingTitle(source?.zoteroTitle) || fileTitle;
	const shortTitle = cleanPaperNamingTitle(__recto_zotero_metadata.getZoteroMetadataField(source?.zoteroMetadata, "shortTitle")) || title;
	return { authorNames: getPaperNamingAuthorNames(source), year: year || "n.d.", hasYear: !!year,
		title, shortTitle, citekey: getPaperNamingCitekey(source) };
}

function resolvePaperNamingTemplate(naming, fields) {
	if (naming.preset === "title") return "";
	if (naming.preset === "custom") return naming.template || PAPER_NAMING_TEMPLATES["author-year-title"];
	if (naming.preset === "citekey" && !fields.citekey) return PAPER_NAMING_TEMPLATES["author-year"];
	return PAPER_NAMING_TEMPLATES[naming.preset] || "";
}

function renderPaperNamingTemplate(template, values) {
	return String(template || "")
		.replace(PAPER_NAMING_TOKEN_RE, (_, key) => values[key] || "")
		.replace(/\s+/g, " ")
		// 某个变量为空时，别留下孤零零的分隔符（`Smith 2020 -`）。
		.replace(/^[\s\-–—_,;:|]+|[\s\-–—_,;:|]+$/g, "")
		.trim();
}

// 超长时尽量在词边界截（不把 Overcomplete 截成 Overco）；中文没有空格，按字截。
function truncatePaperNamingStem(text) {
	let s = __recto_utils.sanitizeStem(text, { ...PAPER_NAMING_STEM_OPTIONS, maxLength: 1000 });
	if (s.length > PAPER_NAMING_MAX_LENGTH) {
		s = s.slice(0, PAPER_NAMING_MAX_LENGTH);
		const space = s.lastIndexOf(" ");
		if (space >= PAPER_NAMING_MAX_LENGTH * 0.6) s = s.slice(0, space);
		s = s.replace(/[\s\-–—_,;:|]+$/g, "");
	}
	return __recto_utils.sanitizeStem(s, PAPER_NAMING_STEM_OPTIONS);
}

// 候选按优先级排好：基础名 → 展开作者 → 年份加字母。都占用时由 allocateUniquePaperStem 兜底加哈希。
// 「题名」预设、或模板要作者而论文没有作者时返回空数组，调用方退回旧的题名逻辑。
function buildPaperStemCandidates(source, namingSettings) {
	const naming = normalizePaperNamingSettings(namingSettings);
	const fields = collectPaperNamingFields(source);
	const template = resolvePaperNamingTemplate(naming, fields);
	if (!template) return [];
	const usesAuthor = /\{author\}/.test(template);
	if (usesAuthor && !fields.authorNames.length) return [];
	const render = (depth, letter) => {
		const author = formatPaperNamingAuthor(fields.authorNames, depth);
		const year = `${fields.year}${letter}`;
		const text = renderPaperNamingTemplate(template, { ...fields, author, year });
		if (!text) return null;
		return { stem: truncatePaperNamingStem(text),
			label: fields.authorNames.length ? `${author} ${year}` : "" };
	};
	const out = [];
	const push = candidate => {
		if (candidate && !out.some(item => item.stem === candidate.stem)) out.push(candidate);
	};
	push(render(1, ""));
	if (usesAuthor) {
		const maxDepth = Math.min(PAPER_NAMING_MAX_LISTED_AUTHORS, fields.authorNames.length);
		for (let depth = 2; depth <= maxDepth; depth++) push(render(depth, ""));
	}
	if (/\{year\}/.test(template) && fields.hasYear) {
		for (const letter of "bcdefghijklmnopqrstuvwxyz") push(render(1, letter));
	}
	return out;
}

// 称呼（Harvard `Author Year`）：写进 src 的 aliases、papers.jsonl 的 cite_label 与 Hub「复制引用」。
// stem 若正是某个消歧候选（展开作者 / 2022b），称呼跟着它走，否则取基础称呼。
function getPaperCitationLabel(source, stem, namingSettings) {
	const fields = collectPaperNamingFields(source);
	if (!fields.authorNames.length) return "";
	const naming = normalizePaperNamingSettings(namingSettings);
	if (stem && naming.preset !== "title") {
		const hit = buildPaperStemCandidates(source, naming).find(candidate => candidate.stem === stem);
		if (hit && hit.label) return hit.label;
	}
	return `${formatPaperNamingAuthor(fields.authorNames, 1)} ${fields.year}`;
}

// ───────────────────────────────────────────────────────────────────
// T124 改名事务用的纯函数：算出目录内要改名的文件、把文本里指向旧路径的引用换成新路径。
// ───────────────────────────────────────────────────────────────────

// 目录内按 stem 命名的文件：`<stem>.pdf`、`<stem>.md`、`<前缀>-<stem>.md`（src- / zh- / note- / br- …）。
// images/、recto/ 等子目录的文件名与 stem 无关，随目录一起搬走即可。
function planPaperRenameFileMoves(fileNames, oldStem, newStem) {
	const moves = [];
	for (const name of fileNames || []) {
		if (name === `${oldStem}.pdf` || name === `${oldStem}.md`) {
			moves.push([name, `${newStem}${name.slice(oldStem.length)}`]);
			continue;
		}
		const suffix = `-${oldStem}.md`;
		if (!name.endsWith(suffix)) continue;
		const prefix = name.slice(0, -suffix.length);
		if (/^[a-z][a-z0-9-]*$/.test(prefix)) moves.push([name, `${prefix}-${newStem}.md`]);
	}
	return moves;
}

function escapePaperRenameRegExp(text) {
	return String(text).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// mapping = { oldFolder, newFolder, files: [[旧库内路径, 新库内路径], …] }。
// 覆盖 Recto 自己写的三种形态：全路径 wikilink / 嵌入（`![[论文库/旧/images/x.png]]`）、
// frontmatter 与 sidecar 里的纯路径字符串、Canvas JSON 的 `"file"`；另加用户常写的
// 「最短路径」wikilink（`[[src-旧]]`、`[[旧.pdf|别名]]`）与 URL 编码的 Markdown 链接。
// 幂等：文本里已经没有旧路径时原样返回，所以中断后重跑、或反向映射回滚都安全。
function rewritePaperPathReferences(text, mapping) {
	let out = String(text ?? "");
	const oldFolder = String(mapping?.oldFolder || "");
	const newFolder = String(mapping?.newFolder || "");
	const files = (mapping?.files || []).filter(pair => pair && pair[0] && pair[1] && pair[0] !== pair[1])
		.sort((a, b) => b[0].length - a[0].length);
	const replaceAll = (from, to) => { if (from && from !== to && out.includes(from)) out = out.split(from).join(to); };
	// Markdown 链接里的路径：Obsidian 只把空格编成 %20；别的工具可能整串 encodeURI。
	const encoders = [value => value, value => value.replace(/ /g, "%20"), value => encodeURI(value)];
	const replaceEncoded = (from, to) => {
		const done = new Set();
		for (const encode of encoders) {
			const a = encode(from);
			if (done.has(a)) continue;
			done.add(a);
			replaceAll(a, encode(to));
		}
	};
	for (const [from, to] of files) {
		replaceEncoded(from, to);
		// wikilink 可以省掉 .md：`[[论文库/旧/src-旧|…]]`
		if (/\.md$/i.test(from)) {
			const bare = from.replace(/\.md$/i, ""), bareTo = to.replace(/\.md$/i, "");
			out = out.replace(new RegExp(`${escapePaperRenameRegExp(bare)}(?=[\\]|#^])`, "g"), () => bareTo);
		}
	}
	if (oldFolder && newFolder && oldFolder !== newFolder) {
		replaceEncoded(`${oldFolder}/`, `${newFolder}/`);
	}
	const basenames = new Map();
	for (const [from, to] of files) {
		const a = from.slice(from.lastIndexOf("/") + 1), b = to.slice(to.lastIndexOf("/") + 1);
		basenames.set(a, b);
		if (/\.md$/i.test(a)) basenames.set(a.replace(/\.md$/i, ""), b.replace(/\.md$/i, ""));
	}
	if (basenames.size) {
		out = out.replace(/(\[\[)([^\[\]|#^\n/]+)(?=[\]|#^])/g, (whole, open, target) => {
			const mapped = basenames.get(target.trim());
			return mapped ? `${open}${mapped}` : whole;
		});
	}
	return out;
}

// 原文 frontmatter 的 aliases：支持 `aliases: ["a", "b"]`、`aliases: a` 与块列表 `aliases:\n  - a`。
// 只在值真的变了时才改写，免得把用户的块列表格式无端改成行内。
function locatePaperAliases(text) {
	const source = String(text ?? "");
	if (!source.startsWith("---\n")) return null;
	const end = source.indexOf("\n---", 3);
	if (end < 0) return null;
	const lines = source.slice(4, end).split("\n");
	const index = lines.findIndex(line => /^aliases\s*:/.test(line));
	const unquote = value => String(value).trim().replace(/^(["'])(.*)\1$/, "$2").trim();
	let count = 0, values = null;
	if (index >= 0) {
		count = 1;
		const rest = lines[index].replace(/^aliases\s*:\s*/, "").trim();
		if (rest.startsWith("[")) {
			try { values = JSON.parse(rest); } catch { values = rest.replace(/^\[|\]$/g, "").split(",").map(unquote); }
		} else if (rest) values = [unquote(rest)];
		else {
			values = [];
			for (let j = index + 1; j < lines.length && /^\s+-\s*/.test(lines[j]); j++, count++) values.push(unquote(lines[j].replace(/^\s+-\s*/, "")));
		}
		values = (Array.isArray(values) ? values : []).map(value => String(value ?? "").trim()).filter(Boolean);
	}
	return { source, end, lines, index, count, values };
}

function readPaperRenameAliases(text) {
	const located = locatePaperAliases(text);
	return located ? located.values : null;
}

function updatePaperRenameAliases(text, change = {}) {
	const located = locatePaperAliases(text);
	if (!located) return String(text ?? "");
	const { source, end, lines, index, count, values } = located;
	const current = values || [];
	let next = current.filter(value => !change.remove || value !== change.remove);
	if (change.add && !next.includes(change.add)) next.push(change.add);
	if (values !== null && next.length === current.length && next.every((value, i) => value === current[i])) return source;
	if (values === null && !next.length) return source;
	const out = lines.slice();
	if (!next.length && change.dropIfEmpty) out.splice(index, count);
	else if (index >= 0) out.splice(index, count, `aliases: ${JSON.stringify(next)}`);
	else out.push(`aliases: ${JSON.stringify(next)}`);
	return `---\n${out.join("\n")}${source.slice(end)}`;
}

function swapPaperRenameHashes(text, hashMap) {
	let out = String(text ?? "");
	for (const [from, to] of hashMap || []) if (from && out.includes(from)) out = out.split(from).join(to);
	return out;
}

function paperRenameEntryIds(entry) {
	return Array.isArray(entry?.recordIds) && entry.recordIds.length ? entry.recordIds : [entry?.recordId].filter(Boolean);
}

Object.defineProperty(module.exports, "PAPER_NAMING_PRESETS", {
	enumerable: true,
	configurable: true,
	get() { return PAPER_NAMING_PRESETS; },
});
Object.defineProperty(module.exports, "PAPER_NAMING_TEMPLATES", {
	enumerable: true,
	configurable: true,
	get() { return PAPER_NAMING_TEMPLATES; },
});
Object.defineProperty(module.exports, "PAPER_NAMING_NEW_INSTALL_PRESET", {
	enumerable: true,
	configurable: true,
	get() { return PAPER_NAMING_NEW_INSTALL_PRESET; },
});
Object.defineProperty(module.exports, "PAPER_NAMING_MAX_LENGTH", {
	enumerable: true,
	configurable: true,
	get() { return PAPER_NAMING_MAX_LENGTH; },
});
Object.defineProperty(module.exports, "PAPER_NAMING_MAX_LISTED_AUTHORS", {
	enumerable: true,
	configurable: true,
	get() { return PAPER_NAMING_MAX_LISTED_AUTHORS; },
});
Object.defineProperty(module.exports, "PAPER_NAMING_TOKEN_RE", {
	enumerable: true,
	configurable: true,
	get() { return PAPER_NAMING_TOKEN_RE; },
});
Object.defineProperty(module.exports, "PAPER_NAMING_STEM_OPTIONS", {
	enumerable: true,
	configurable: true,
	get() { return PAPER_NAMING_STEM_OPTIONS; },
});
Object.defineProperty(module.exports, "normalizePaperNamingSettings", {
	enumerable: true,
	configurable: true,
	get() { return normalizePaperNamingSettings; },
});
Object.defineProperty(module.exports, "isPaperNamingCjk", {
	enumerable: true,
	configurable: true,
	get() { return isPaperNamingCjk; },
});
Object.defineProperty(module.exports, "paperNamingSurnameFromFullName", {
	enumerable: true,
	configurable: true,
	get() { return paperNamingSurnameFromFullName; },
});
Object.defineProperty(module.exports, "getPaperNamingAuthorNames", {
	enumerable: true,
	configurable: true,
	get() { return getPaperNamingAuthorNames; },
});
Object.defineProperty(module.exports, "formatPaperNamingAuthor", {
	enumerable: true,
	configurable: true,
	get() { return formatPaperNamingAuthor; },
});
Object.defineProperty(module.exports, "cleanPaperNamingTitle", {
	enumerable: true,
	configurable: true,
	get() { return cleanPaperNamingTitle; },
});
Object.defineProperty(module.exports, "getPaperNamingCitekey", {
	enumerable: true,
	configurable: true,
	get() { return getPaperNamingCitekey; },
});
Object.defineProperty(module.exports, "collectPaperNamingFields", {
	enumerable: true,
	configurable: true,
	get() { return collectPaperNamingFields; },
});
Object.defineProperty(module.exports, "resolvePaperNamingTemplate", {
	enumerable: true,
	configurable: true,
	get() { return resolvePaperNamingTemplate; },
});
Object.defineProperty(module.exports, "renderPaperNamingTemplate", {
	enumerable: true,
	configurable: true,
	get() { return renderPaperNamingTemplate; },
});
Object.defineProperty(module.exports, "truncatePaperNamingStem", {
	enumerable: true,
	configurable: true,
	get() { return truncatePaperNamingStem; },
});
Object.defineProperty(module.exports, "buildPaperStemCandidates", {
	enumerable: true,
	configurable: true,
	get() { return buildPaperStemCandidates; },
});
Object.defineProperty(module.exports, "getPaperCitationLabel", {
	enumerable: true,
	configurable: true,
	get() { return getPaperCitationLabel; },
});
Object.defineProperty(module.exports, "planPaperRenameFileMoves", {
	enumerable: true,
	configurable: true,
	get() { return planPaperRenameFileMoves; },
});
Object.defineProperty(module.exports, "escapePaperRenameRegExp", {
	enumerable: true,
	configurable: true,
	get() { return escapePaperRenameRegExp; },
});
Object.defineProperty(module.exports, "rewritePaperPathReferences", {
	enumerable: true,
	configurable: true,
	get() { return rewritePaperPathReferences; },
});
Object.defineProperty(module.exports, "locatePaperAliases", {
	enumerable: true,
	configurable: true,
	get() { return locatePaperAliases; },
});
Object.defineProperty(module.exports, "readPaperRenameAliases", {
	enumerable: true,
	configurable: true,
	get() { return readPaperRenameAliases; },
});
Object.defineProperty(module.exports, "updatePaperRenameAliases", {
	enumerable: true,
	configurable: true,
	get() { return updatePaperRenameAliases; },
});
Object.defineProperty(module.exports, "swapPaperRenameHashes", {
	enumerable: true,
	configurable: true,
	get() { return swapPaperRenameHashes; },
});
Object.defineProperty(module.exports, "paperRenameEntryIds", {
	enumerable: true,
	configurable: true,
	get() { return paperRenameEntryIds; },
});