"use strict";

// Note references, manuscripts, and bibliography output

// Extracted from main.js lines 11567-11750.

const __recto_runtime = require("../runtime.js");

// ── T164 笔记参考文献与成稿副本 ─────────────────────────────────────
// 判定与文本变换写在这里（纯函数，挂进 __test）；读 metadataCache、写文件、弹窗在 plugin/note-references.js。
// 一篇写作笔记里「引用了哪些论文」= 指向论文文件的双链 / 嵌入（含 T162 摘录的 #^rc- 链接）+ 库里存在的 @citekey，
// 按正文首次出现排序去重。笔记本身只在标记块里改；成稿是另一个文件，原笔记一个字不动。
const NOTE_REFERENCES_BLOCK_OPEN = "<!-- recto:references -->";
const NOTE_REFERENCES_BLOCK_CLOSE = "<!-- /recto:references -->";
const NOTE_MANUSCRIPT_MARKER = "<!-- recto:manuscript";
const NOTE_BIB_MARKER = "% Recto:";

// 笔记里 Recto 自己维护的参考文献块。只认「恰好一对、先开后合」；不成对返回 { malformed: true }，
// 调用方拒绝写入——宁可提示，也不在半截标记旁再追加一块。
function findNoteReferencesBlock(text) {
	const value = String(text || "");
	const count = marker => value.split(marker).length - 1;
	const opens = count(NOTE_REFERENCES_BLOCK_OPEN), closes = count(NOTE_REFERENCES_BLOCK_CLOSE);
	if (!opens && !closes) return null;
	const start = value.indexOf(NOTE_REFERENCES_BLOCK_OPEN);
	const close = value.indexOf(NOTE_REFERENCES_BLOCK_CLOSE);
	if (opens !== 1 || closes !== 1 || close < start) return { malformed: true };
	return { start, end: close + NOTE_REFERENCES_BLOCK_CLOSE.length };
}

// 代码、公式、HTML 注释与参考文献块里的字不算引用：换成等长空白（保留换行），下标不变。
function maskNoteReferenceText(text) {
	let value = String(text || "");
	const blank = match => match.replace(/[^\n]/g, " ");
	const block = findNoteReferencesBlock(value);
	if (block && !block.malformed) value = value.slice(0, block.start) + blank(value.slice(block.start, block.end)) + value.slice(block.end);
	return value
		.replace(/^([ \t]*)(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:\n[ \t]*\2[^\n]*|(?![\s\S]))/gm, blank)
		.replace(/\$\$[\s\S]*?\$\$/g, blank)
		.replace(/<!--[\s\S]*?-->/g, blank)
		.replace(/(`+)[^`\n][\s\S]*?\1/g, blank)
		.replace(/(^|[^\\$])\$(?!\s)[^$\n]+?\$(?!\d)/g, (match, lead) => lead + blank(match.slice(lead.length)));
}

// Pandoc 引用：[@a; @b] 整组（组内只有引用键才整组认）与裸 @key。键的字符规则同 Pandoc：
// 字母数字下划线开头，中间可有 :.#$%&-+?<>~/，结尾的标点不算键。只认 knownKeys 里有的——邮箱、@某人不会被当成引用。
const NOTE_CITEKEY_PATTERN = "[A-Za-z0-9_][\\w:.#$%&+?<>~/-]*";

function trimNoteCitekey(key) {
	return String(key || "").replace(/[:.#$%&+?<>~/-]+$/, "");
}

// 方括号组：组里全是引用键且都认得 → 整组一处（成稿里整组换成标记）；组里有不认得的键或带页码等文字
// （[see @a, p. 3]）→ 认得的键照样计入参考文献，但成稿里原样保留（keep），交给用户或 Pandoc。
function scanNoteCitekeys(text, knownKeys) {
	const masked = maskNoteReferenceText(text);
	const known = knownKeys instanceof Map ? knownKeys : new Map();
	const found = [];
	const groups = [];
	const keyOnly = new RegExp(`^-?@(${NOTE_CITEKEY_PATTERN})$`);
	for (const match of masked.matchAll(/\[([^[\]\n]*@[^[\]\n]*)\](?!\()/g)) {
		const start = match.index, end = match.index + match[0].length;
		const keys = match[1].split(";").map(part => trimNoteCitekey((part.trim().match(keyOnly) || [])[1]));
		const whole = keys.every(key => key && known.has(key));
		if (whole) found.push({ start, end, keys, kind: "citekey", keep: false, original: String(text).slice(start, end) });
		groups.push({ start, end, whole });
	}
	const barePattern = new RegExp(`(^|[^\\w@.\\\\\\]])-?@(${NOTE_CITEKEY_PATTERN})`, "g");
	for (const match of masked.matchAll(barePattern)) {
		const key = trimNoteCitekey(match[2]);
		if (!known.has(key)) continue;
		const start = match.index + match[1].length;
		const end = match.index + match[0].length - (match[2].length - key.length);
		const group = groups.find(item => start > item.start && start < item.end);
		if (group?.whole) continue;
		found.push({ start, end, keys: [key], kind: "citekey", keep: !!group, original: String(text).slice(start, end) });
	}
	return found.sort((a, b) => a.start - b.start);
}

// 链接上用户自己写的文字：[[目标|文字]] 的「文字」、[文字](目标) 的「文字」。只有符号（如摘录的 ↩）不算。
function getNoteLinkAlias(original) {
	const text = String(original || "");
	const wiki = text.match(/^!?\[\[[^\]|]*\|([^\]]*)\]\]$/);
	const markdown = !wiki && text.match(/^!?\[([^\]]*)\]\(/);
	const alias = String((wiki && wiki[1]) || (markdown && markdown[1]) || "").trim();
	return /[\p{L}\p{N}]/u.test(alias) ? alias : "";
}

// links：[{ start, end, original, link, embed }]（壳从 metadataCache 的 links / embeds 转来）；
// resolveLink(link) → recordId 或 ""；citekeys：Map<键, recordId>。
// 返回 { order: [recordId…]（首次出现顺序）, occurrences: [{ start, end, recordIds, kind, original, alias }], ignored, stale }。
// ignored = 不是论文的普通链接（按目标去重，不含嵌入，嵌入多是图片）。
function collectNoteReferences({ text, links = [], resolveLink = () => "", citekeys = new Map() } = {}) {
	const masked = maskNoteReferenceText(text);
	const occurrences = [];
	const ignored = new Set();
	let stale = 0;
	for (const link of links) {
		if (!link || !Number.isInteger(link.start) || !Number.isInteger(link.end) || link.end <= link.start) continue;
		// 偏移来自 metadataCache；笔记刚改过、索引还没跟上时对不上原文，这一条不算（计入 stale，壳提示稍后再试）。
		if (String(text || "").slice(link.start, link.end) !== link.original) { stale++; continue; }
		if (!masked.slice(link.start, link.end).trim()) continue;
		const recordId = resolveLink(link.link);
		if (!recordId) {
			if (!link.embed) ignored.add(String(link.link || "").split("#")[0]);
			continue;
		}
		occurrences.push({ start: link.start, end: link.end, recordIds: [recordId], kind: link.embed ? "embed" : "link",
			original: link.original, alias: link.embed ? "" : getNoteLinkAlias(link.original) });
	}
	for (const hit of scanNoteCitekeys(text, citekeys)) {
		occurrences.push({ start: hit.start, end: hit.end, recordIds: hit.keys.map(key => citekeys.get(key)), kind: "citekey", keep: hit.keep, original: hit.original, alias: "" });
	}
	occurrences.sort((a, b) => a.start - b.start);
	const order = [];
	for (const occurrence of occurrences) for (const id of occurrence.recordIds) if (!order.includes(id)) order.push(id);
	return { order, occurrences, ignored: [...ignored].filter(Boolean).length, stale };
}

// 成稿：论文链接换成正文引用标记，文末附参考文献；原笔记里的参考文献块去掉（由新生成的那份代替）。
// 规则：没写别名的链接与 @key → 换成标记；写了别名的链接 → 保留别名、后面加标记（「Vaswani 等[1]」）；
// 嵌入 → 原样保留、后面加标记。只隔空白的相邻标记合并成一个（「[1][2]」→「[1,2]」）。
// formatMarker(recordIds) 由调用方按格式给出（顺序编码制用编号，著者-出版年制用作者年份）。
function buildNoteManuscript({ text, occurrences = [], formatMarker, bibliography = "", heading = "", sourcePath = "" }) {
	let value = String(text || "");
	const pieces = [];
	let cursor = 0;
	let group = null;
	const flush = () => {
		if (!group) return;
		pieces.push(formatMarker(group.recordIds));
		group = null;
	};
	for (const occurrence of occurrences) {
		// keep：带页码等文字或混有不认得键的 Pandoc 组，计入参考文献但原样留在成稿里（算作普通文字）。
		if (occurrence.start < cursor || occurrence.keep) continue;
		const gap = value.slice(cursor, occurrence.start);
		const mergeable = occurrence.kind !== "embed" && !occurrence.alias;
		if (group && mergeable && !gap.trim()) {
			for (const id of occurrence.recordIds) if (!group.recordIds.includes(id)) group.recordIds.push(id);
			cursor = occurrence.end;
			continue;
		}
		flush();
		pieces.push(gap);
		if (occurrence.kind === "embed") {
			pieces.push(occurrence.original, " ", formatMarker(occurrence.recordIds));
		} else if (occurrence.alias) {
			pieces.push(occurrence.alias, formatMarker(occurrence.recordIds));
		} else {
			group = { recordIds: [...occurrence.recordIds] };
		}
		cursor = occurrence.end;
	}
	flush();
	pieces.push(value.slice(cursor));
	value = pieces.join("");
	const block = findNoteReferencesBlock(value);
	if (block && !block.malformed) value = value.slice(0, block.start) + value.slice(block.end);
	const frontmatter = value.match(/^---\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/);
	const head = frontmatter ? frontmatter[0] : "";
	const body = value.slice(head.length).replace(/\s+$/, "");
	const marker = `${NOTE_MANUSCRIPT_MARKER} from: ${String(sourcePath).replace(/-->/g, "")} -->`;
	const tail = bibliography ? `\n\n## ${heading}\n\n${bibliography}` : "";
	return `${head}${marker}\n\n${body.replace(/^\s*\n/, "")}${tail}\n`;
}

// 插入 / 更新笔记末尾的参考文献块：有块就整块替换，没有就追加到末尾。块外一个字不动。
function planNoteReferencesBlock(text, { heading, bibliography }) {
	const value = String(text || "");
	const block = findNoteReferencesBlock(value);
	if (block && block.malformed) return { error: "malformed" };
	const content = `${NOTE_REFERENCES_BLOCK_OPEN}\n## ${heading}\n\n${bibliography}\n\n${NOTE_REFERENCES_BLOCK_CLOSE}`;
	if (block) return { text: value.slice(0, block.start) + content + value.slice(block.end), updated: true };
	const lead = !value.trim() ? "" : value.endsWith("\n\n") ? "" : value.endsWith("\n") ? "\n" : "\n\n";
	return { text: `${value}${lead}${content}\n`, updated: false };
}

function buildNoteBibFile(bibtex, sourcePath) {
	return `${NOTE_BIB_MARKER} generated from "${String(sourcePath).replace(/[\r\n"]/g, " ")}". Re-exporting overwrites this file.\n\n${bibtex}\n`;
}

// 输出文件名候选：「笔记名（成稿）.md」「笔记名.bib」，再「… 2」「… 3」。壳按顺序试：不存在就新建，
// 存在且是 Recto 生成的（带标记）就覆盖，别人的文件绝不覆盖、试下一个。
function noteOutputCandidates(notePath, suffix, extension, count = 20) {
	const path = String(notePath || "");
	const slash = path.lastIndexOf("/");
	const folder = slash >= 0 ? path.slice(0, slash + 1) : "";
	const base = path.slice(folder.length).replace(/\.md$/i, "");
	return Array.from({ length: count }, (_, index) => `${folder}${base}${suffix}${index ? ` ${index + 1}` : ""}.${extension}`);
}
function sqliteFileUri(filePath) {
	const p = encodeURI(__recto_runtime.nodePath.resolve(filePath).replace(/\\/g, "/")).replace(/#/g, "%23").replace(/\?/g, "%3F");
	return `file:${p}?mode=ro`;
}

Object.defineProperty(module.exports, "NOTE_REFERENCES_BLOCK_OPEN", {
	enumerable: true,
	configurable: true,
	get() { return NOTE_REFERENCES_BLOCK_OPEN; },
});
Object.defineProperty(module.exports, "NOTE_REFERENCES_BLOCK_CLOSE", {
	enumerable: true,
	configurable: true,
	get() { return NOTE_REFERENCES_BLOCK_CLOSE; },
});
Object.defineProperty(module.exports, "NOTE_MANUSCRIPT_MARKER", {
	enumerable: true,
	configurable: true,
	get() { return NOTE_MANUSCRIPT_MARKER; },
});
Object.defineProperty(module.exports, "NOTE_BIB_MARKER", {
	enumerable: true,
	configurable: true,
	get() { return NOTE_BIB_MARKER; },
});
Object.defineProperty(module.exports, "findNoteReferencesBlock", {
	enumerable: true,
	configurable: true,
	get() { return findNoteReferencesBlock; },
});
Object.defineProperty(module.exports, "maskNoteReferenceText", {
	enumerable: true,
	configurable: true,
	get() { return maskNoteReferenceText; },
});
Object.defineProperty(module.exports, "NOTE_CITEKEY_PATTERN", {
	enumerable: true,
	configurable: true,
	get() { return NOTE_CITEKEY_PATTERN; },
});
Object.defineProperty(module.exports, "trimNoteCitekey", {
	enumerable: true,
	configurable: true,
	get() { return trimNoteCitekey; },
});
Object.defineProperty(module.exports, "scanNoteCitekeys", {
	enumerable: true,
	configurable: true,
	get() { return scanNoteCitekeys; },
});
Object.defineProperty(module.exports, "getNoteLinkAlias", {
	enumerable: true,
	configurable: true,
	get() { return getNoteLinkAlias; },
});
Object.defineProperty(module.exports, "collectNoteReferences", {
	enumerable: true,
	configurable: true,
	get() { return collectNoteReferences; },
});
Object.defineProperty(module.exports, "buildNoteManuscript", {
	enumerable: true,
	configurable: true,
	get() { return buildNoteManuscript; },
});
Object.defineProperty(module.exports, "planNoteReferencesBlock", {
	enumerable: true,
	configurable: true,
	get() { return planNoteReferencesBlock; },
});
Object.defineProperty(module.exports, "buildNoteBibFile", {
	enumerable: true,
	configurable: true,
	get() { return buildNoteBibFile; },
});
Object.defineProperty(module.exports, "noteOutputCandidates", {
	enumerable: true,
	configurable: true,
	get() { return noteOutputCandidates; },
});
Object.defineProperty(module.exports, "sqliteFileUri", {
	enumerable: true,
	configurable: true,
	get() { return sqliteFileUri; },
});