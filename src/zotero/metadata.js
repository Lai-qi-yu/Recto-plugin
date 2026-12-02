"use strict";

// Zotero metadata, collection trees, and collection overrides

// Extracted from main.js lines 8264-8730.

const __recto_library_intake = require("../library/intake.js");
const __recto_runtime = require("../runtime.js");
const __recto_settings_defaults = require("../settings/defaults.js");

function cleanYamlScalar(value) {
	let s = String(value || "").trim();
	if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'")))
		s = s.substring(1, s.length - 1);
	return s.replace(/\\"/g, '"').trim();
}

function parseSimpleFrontmatter(text) {
	if (!text || !text.startsWith("---")) return {};
	const end = text.indexOf("\n---", 3);
	if (end === -1) return {};
	const fm = text.substring(3, end).split(/\r?\n/);
	const out = {};
	let listKey = "";
	for (const line of fm) {
		const m = line.match(/^([A-Za-z0-9_\u4e00-\u9fa5-]+):\s*(.*)$/);
		if (m) {
			listKey = "";
			if (!m[2]) {
				out[m[1]] = [];
				listKey = m[1];
				continue;
			}
			if (m[2].trim() === "|" || m[2].trim() === ">") continue;
			out[m[1]] = cleanYamlScalar(m[2]);
			continue;
		}
		const item = line.match(/^\s*-\s+(.+)$/);
		if (item && listKey && Array.isArray(out[listKey])) {
			out[listKey].push(cleanYamlScalar(item[1]));
		} else if (line.trim()) {
			listKey = "";
		}
	}
	return out;
}

function cleanDisplayText(text) {
	return String(text || "").replace(/\s+/g, " ").trim();
}

function extractYearFromDateText(value) {
	const match = String(value || "").match(/\b(19|20)\d{2}\b/);
	return match ? match[0] : "";
}

// Zotero SQLite dates may start with YYYY-MM-DD (00 = unknown), followed by the original text.
// See zotero/utilities date.js: isMultipart / multipartToSQL. Do not use Date.parse: it guesses
// missing components and locale-dependent numeric dates, and timezone conversion can change the month.
function formatPublicationYearMonth(value) {
	const text = String(value ?? "").trim();
	const multipart = text.match(/^(\d{4})-(0\d|1[0-2])-(0\d|[12]\d|3[01]) /);
	const numeric = multipart || text.match(/^(\d{4})[-/.](\d{1,2})(?:[-/.]\d{1,2})?(?:T\d{2}:\d{2}[^\s]*)?$/)
		|| text.match(/^(\d{4})\s*年\s*(\d{1,2})\s*月(?:\s*\d{1,2}\s*日)?$/);
	if (numeric) {
		if (numeric[1] === "0000") return "";
		const month = Number(numeric[2]);
		return month >= 1 && month <= 12 ? `${numeric[1]}-${String(month).padStart(2, "0")}` : numeric[1];
	}
	const years = [...text.matchAll(/(?:^|[^\d])(\d{4})(?!\d)/g)].map(match => match[1]);
	if (years.length !== 1 || years[0] === "0000") return "";
	const year = years[0];
	const monthNames = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
	const named = text.match(/^(?:(\d{1,2})(?:st|nd|rd|th)?[\s.-]+)?(January|February|March|April|May|June|July|August|September|October|November|December|Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sept?|Oct|Nov|Dec)\.?(?:[\s.-]+(\d{1,2})(?:st|nd|rd|th)?)?[,\s.-]+(\d{4})$/i)
		|| text.match(/^(\d{4})[\s.-]+(January|February|March|April|May|June|July|August|September|October|November|December|Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sept?|Oct|Nov|Dec)\.?(?:[\s.-]+\d{1,2})?$/i);
	if (named) return `${year}-${String(monthNames.indexOf(named[2].slice(0, 3).toLowerCase()) + 1).padStart(2, "0")}`;
	const monthYear = text.match(/^(\d{1,2})[/.\-](\d{4})$/);
	if (monthYear && Number(monthYear[1]) >= 1 && Number(monthYear[1]) <= 12) {
		return `${year}-${monthYear[1].padStart(2, "0")}`;
	}
	const yearLast = text.match(/^(\d{1,2})([/.\-])(\d{1,2})\2\d{4}$/);
	if (yearLast) {
		const a = Number(yearLast[1]), b = Number(yearLast[3]);
		const month = a > 12 && a <= 31 ? b : b > 12 && b <= 31 || a === b ? a : 0;
		if (month >= 1 && month <= 12) return `${year}-${String(month).padStart(2, "0")}`;
	}
	// Seasons, ranges and ambiguous numeric dates retain only a known year; never invent a month.
	return year;
}

function getZoteroPublicationDate(metadata, legacyYear) {
	const date = getZoteroMetadataField(metadata, "date");
	if (date) return formatPublicationYearMonth(date);
	// Older imports kept just the Zotero year. Summary frontmatter is not a bibliographic source.
	const year = String(legacyYear ?? "").trim();
	return /^\d{4}$/.test(year) && year !== "0000" ? year : "";
}

function uniqueStrings(values) {
	return Array.from(new Set((values || []).map(v => String(v || "").trim()).filter(Boolean)));
}

// Zotero 自身的 baseFieldMappings 把这些类型专属字段映射到 publicationTitle / publisher 基础字段
// （本机 Zotero userdata schema 125 只读核对）。统一 venue 按此顺序投影，未列出的类型保持原字段不投影。
const ZOTERO_VENUE_FIELD_NAMES = [
	"publicationTitle", "proceedingsTitle", "bookTitle", "encyclopediaTitle", "dictionaryTitle",
	"blogTitle", "websiteTitle", "forumTitle", "programTitle",
	"university", "institution", "repository", "publisher",
];
const ZOTERO_ABSTRACT_FIELD = "abstractNote";
const ZOTERO_TAG_TYPE_AUTOMATIC = 1;
const ZOTERO_ITEM_TYPE_LABELS = {
	journalArticle: "期刊论文",
	conferencePaper: "会议论文",
	bookSection: "图书章节",
	book: "图书",
	thesis: "学位论文",
	report: "报告",
	preprint: "预印本",
	manuscript: "手稿",
	document: "文档",
};
const ZOTERO_INDEX_MAX_TAGS = 5;
const ZOTERO_INDEX_MAX_AUTHORS = 3;

function formatZoteroCreatorName(creator) {
	if (!creator || typeof creator !== "object") return "";
	const last = String(creator.lastName || "").trim();
	const first = String(creator.firstName || "").trim();
	if (last && first) return `${last}, ${first}`;
	return last || first;
}

function normalizeZoteroItemMetadata(value) {
	if (!value || typeof value !== "object" || Array.isArray(value)) return null;
	const fields = {};
	const rawFields = value.fields && typeof value.fields === "object" && !Array.isArray(value.fields) ? value.fields : {};
	for (const [name, fieldValue] of Object.entries(rawFields)) {
		const key = String(name || "").trim();
		const text = String(fieldValue == null ? "" : fieldValue).trim();
		if (key && text) fields[key] = text;
	}
	const creators = (Array.isArray(value.creators) ? value.creators : [])
		.map(creator => {
			if (!creator || typeof creator !== "object") return null;
			const name = String(creator.name || "").trim() || formatZoteroCreatorName(creator);
			if (!name) return null;
			const out = { creatorType: String(creator.creatorType || "").trim(), name };
			const last = String(creator.lastName || "").trim();
			const first = String(creator.firstName || "").trim();
			if (last) out.lastName = last;
			if (first) out.firstName = first;
			return out;
		})
		.filter(Boolean);
	const tagNames = new Set();
	const tags = (Array.isArray(value.tags) ? value.tags : [])
		.map(tag => {
			if (!tag || typeof tag !== "object") return null;
			const name = String(tag.name || "").trim();
			if (!name || tagNames.has(name)) return null;
			tagNames.add(name);
			return { name, type: tag.type === "automatic" ? "automatic" : "manual" };
		})
		.filter(Boolean)
		.sort((a, b) => a.name.localeCompare(b.name, "zh-Hans-CN"));
	const itemType = String(value.itemType || "").trim();
	if (!itemType && !Object.keys(fields).length && !creators.length && !tags.length) return null;
	return { itemType, fields, creators, tags };
}

function getZoteroMetadataField(metadata, fieldName) {
	return metadata && metadata.fields ? String(metadata.fields[fieldName] || "").trim() : "";
}

function getZoteroMetadataVenue(metadata) {
	for (const fieldName of ZOTERO_VENUE_FIELD_NAMES) {
		const value = getZoteroMetadataField(metadata, fieldName);
		if (value) return value;
	}
	return "";
}

function getZoteroMetadataAuthors(metadata) {
	const creators = (metadata && metadata.creators) || [];
	const authors = creators.filter(creator => creator.creatorType === "author");
	return (authors.length ? authors : creators).map(creator => creator.name);
}

function normalizeZoteroCollectionName(value) {
	const text = String(value || "").trim();
	if (!text) return "";
	const parts = text.split(/\s+\/\s+/).map(p => p.trim()).filter(Boolean);
	if (text === __recto_settings_defaults.UNFILED_COLLECTION) return __recto_settings_defaults.UNFILED_COLLECTION;
	if (parts.length && parts.every(p => p === "未分类" || p === "未匹配" || p === __recto_settings_defaults.UNFILED_COLLECTION))
		return __recto_settings_defaults.UNFILED_COLLECTION;
	return text;
}

function normalizeZoteroCollectionFields(meta) {
	const structured = getZoteroStructuredCollectionParts(meta);
	const normalizeName = structured ? value => String(value || "").trim() : normalizeZoteroCollectionName;
	const paths = uniqueStrings(meta && meta.zoteroCollectionPaths).map(normalizeName).filter(Boolean);
	const collections = uniqueStrings(meta && meta.zoteroCollections).map(normalizeName).filter(Boolean);
	const normalizedPaths = paths.length ? paths : (collections.length ? collections : [__recto_settings_defaults.UNFILED_COLLECTION]);
	const normalizedCollections = collections.length ? collections : normalizedPaths;
	return {
		...meta,
		zoteroCollections: normalizedCollections,
		zoteroCollectionPaths: normalizedPaths,
		zoteroCollectionPathParts: structured || [],
	};
}

function getZoteroCollectionSortTitle(entry) {
	return entry.item.zoteroTitle || entry.item.stem || entry.item.name || "";
}

function splitZoteroCollectionPath(value) {
	const normalized = normalizeZoteroCollectionName(value) || __recto_settings_defaults.UNFILED_COLLECTION;
	if (normalized === __recto_settings_defaults.UNFILED_COLLECTION) return [__recto_settings_defaults.UNFILED_COLLECTION];
	if (normalized.startsWith("recto-collection:")) {
		try {
			const parts = JSON.parse(normalized.slice("recto-collection:".length));
			if (Array.isArray(parts) && parts.length && parts.every(part => typeof part === "string" && part)) return parts;
		} catch { /* Legacy display path, not an encoded selector. */ }
	}
	// Zotero 路径写者仅用「 / 」连接层级；普通斜杠属于分类名称。
	const parts = normalized.split(/\s+\/\s+/).map(part => part.trim()).filter(Boolean);
	return parts.length ? parts : [__recto_settings_defaults.UNFILED_COLLECTION];
}

function getZoteroStructuredCollectionParts(item) {
	const structured = item && item.zoteroCollectionPathParts;
	if (Array.isArray(structured) && structured.length
		&& structured.every(parts => Array.isArray(parts) && parts.length && parts.every(part => typeof part === "string" && part))) {
		return structured;
	}
	return null;
}

function getZoteroCollectionPathParts(item) {
	const structured = getZoteroStructuredCollectionParts(item);
	if (structured) return structured;
	const paths = uniqueStrings(item && (item.zoteroCollectionPaths?.length ? item.zoteroCollectionPaths
		: item.collections?.length ? item.collections : item.zoteroCollections));
	// 无真实分类用空集合表达，不能伪造一个与真实同名分类相撞的层级。
	return paths.map(splitZoteroCollectionPath).filter(parts => parts.length !== 1 || parts[0] !== __recto_settings_defaults.UNFILED_COLLECTION);
}

function getZoteroCollectionPathKey(parts) {
	// 名称本身含层级分隔符时使用无歧义的选择键；界面仍显示原始名称。
	return parts.some(part => /\s\/|\/\s/.test(part) || part === "/" || part.startsWith("recto-collection:")
		|| ["未分类", "未匹配", __recto_settings_defaults.UNFILED_COLLECTION].includes(part))
		? `recto-collection:${JSON.stringify(parts)}` : parts.join(" / ");
}

function buildZoteroCollectionTree(items, extraPaths = []) {
	const root = { children: new Map(), items: [] };
	// T106：Recto 记住的空分类也要成节点，否则新建后无处可拖。
	for (const parts of normalizeRectoCollectionParts(extraPaths)) {
		let node = root;
		for (let depth = 1; depth <= parts.length; depth++) {
			const nodePath = getZoteroCollectionPathKey(parts.slice(0, depth));
			if (!node.children.has(nodePath)) {
				node.children.set(nodePath, { name: parts[depth - 1], path: nodePath, children: new Map(), items: [], itemIndexes: new Set() });
			}
			node = node.children.get(nodePath);
		}
	}
	for (let i = 0; i < (items || []).length; i++) {
		const item = items[i];
		const visitedPaths = new Set();
		const paths = getZoteroCollectionPathParts(item);
		for (const parts of paths.length ? paths : [[]]) {
			const unfiled = !parts.length;
			const normalizedPath = unfiled ? __recto_settings_defaults.UNFILED_COLLECTION : getZoteroCollectionPathKey(parts);
			if (visitedPaths.has(normalizedPath)) continue;
			visitedPaths.add(normalizedPath);
			let node = root;
			const pathParts = [];
			for (const part of unfiled ? [__recto_settings_defaults.UNFILED_COLLECTION] : parts) {
				pathParts.push(part);
				const nodePath = unfiled ? __recto_settings_defaults.UNFILED_COLLECTION : getZoteroCollectionPathKey(pathParts);
				if (!node.children.has(nodePath)) {
					node.children.set(nodePath, {
						name: part,
						path: nodePath,
						children: new Map(),
						items: [],
						itemIndexes: new Set(),
					});
				}
				node = node.children.get(nodePath);
				// 同一输入论文可属于父子/兄弟分类，每个祖先只计一次。
				node.itemIndexes.add(i);
			}
			node.items.push({ item, index: i });
		}
	}
	return mapZoteroCollectionTree(root).children;
}

function mapZoteroCollectionTree(node) {
	const items = (node.items || []).slice().sort((a, b) =>
		getZoteroCollectionSortTitle(a).localeCompare(getZoteroCollectionSortTitle(b), "zh-Hans-CN"));
	const children = Array.from((node.children || new Map()).values())
		.sort((a, b) => a.name.localeCompare(b.name, "zh-Hans-CN"))
		.map(mapZoteroCollectionTree);
	const count = node.itemIndexes ? node.itemIndexes.size : 0;
	return {
		name: node.name || "",
		path: node.path || "",
		count,
		items,
		children,
	};
}

function collectZoteroCollectionTreeItems(node, out = []) {
	for (const entry of node.items || []) out.push(entry);
	for (const child of node.children || []) collectZoteroCollectionTreeItems(child, out);
	return out;
}


// T132：用户在 Recto 里删除的 Zotero 论文，按附件键记下（值只留题名与时间，供设置页列出），同步不再导入。
// Zotero 里的条目不动；设置页「恢复同步」或「添加论文」再次加入同一附件时清除。
function normalizeRemovedZoteroPapers(value) {
	const out = {};
	if (!value || typeof value !== "object" || Array.isArray(value)) return out;
	for (const [key, item] of Object.entries(value)) {
		const id = String(key || "").trim();
		if (!id) continue;
		out[id] = { title: String(item && item.title || "").trim(), removedAt: String(item && item.removedAt || "") };
	}
	return out;
}

// 扫描计划里去掉已删除的附件；已在论文库里的记录（同一附件下没删的另一份 PDF）照常同步。
function filterRemovedZoteroCandidates(candidates, folderMap, removed) {
	const map = normalizeRemovedZoteroPapers(removed);
	return (candidates || []).filter(candidate => (folderMap && folderMap[candidate.recordId]) || !map[candidate.folder]);
}
// T105：Hub 当前选中的分类 → 添加论文的目标分类；没选分类或选的是「未分类」时为 []。
function hubCollectionPathToParts(path) {
	const value = String(path || "");
	if (!value || value === __recto_settings_defaults.UNFILED_COLLECTION) return [];
	const parts = splitZoteroCollectionPath(value);
	return parts.length === 1 && parts[0] === __recto_settings_defaults.UNFILED_COLLECTION ? [] : parts;
}

// ═══════════════════════════════════════════════════════════════════
// T106 分类管理：纯核
//
// Zotero 带来的分类字段仍是不可变原型，Recto 不写回 Zotero（用户拍板：写回要求 Zotero 常驻运行，
// 而迁移方向是逐步以 Recto 为主）。在 Recto 里改过分类的论文写 `rectoCollectionPathParts`
// （数组；空数组＝未分类），此后以它为准，Zotero 同步不再改这篇的分类；删掉它即恢复 Zotero 分类。
// 分类本身另存 `rectoCollections`：`paths` 是 Recto 记住的分类（含空分类），`renames` 是
// 重命名/移动分类留下的前缀规则，只作用于未覆盖的 Zotero 论文——Zotero 那边还是旧名字，
// 没有规则的话旧名字会随同步回来，之后同步进来的新论文也落不到新名字下。规则按先后依次套用。
// ═══════════════════════════════════════════════════════════════════

function normalizeRectoCollectionParts(value) {
	const out = [];
	const seen = new Set();
	for (const path of Array.isArray(value) ? value : []) {
		if (!Array.isArray(path)) continue;
		const parts = path.map(part => String(part || "").trim()).filter(Boolean);
		const key = JSON.stringify(parts);
		if (!parts.length || seen.has(key)) continue;
		seen.add(key);
		out.push(parts);
	}
	return out;
}

function normalizeRectoCollectionStore(value) {
	const source = value && typeof value === "object" && !Array.isArray(value) ? value : {};
	return {
		paths: normalizeRectoCollectionParts(source.paths),
		renames: (Array.isArray(source.renames) ? source.renames : []).map(rule => ({
			from: normalizeRectoCollectionParts([rule && rule.from])[0],
			to: normalizeRectoCollectionParts([rule && rule.to])[0],
		})).filter(rule => rule.from && rule.to),
	};
}

function isRectoCollectionWithin(parts, prefix) {
	return !!prefix && parts.length >= prefix.length && prefix.every((part, index) => parts[index] === part);
}

function replaceRectoCollectionPrefix(parts, from, to) {
	return isRectoCollectionWithin(parts, from) ? [...to, ...parts.slice(from.length)] : parts;
}

function hasRectoCollectionOverride(info) {
	return !!info && Array.isArray(info.rectoCollectionPathParts);
}

function resolveRectoCollectionParts(info, store, recordId = "") {
	if (hasRectoCollectionOverride(info)) return normalizeRectoCollectionParts(info.rectoCollectionPathParts);
	const parts = getZoteroCollectionPathParts(normalizeZoteroCollectionFields(info || {}));
	if (__recto_library_intake.isLocalPaperRecord(info, recordId)) return normalizeRectoCollectionParts(parts);
	const renames = (store && store.renames) || [];
	return normalizeRectoCollectionParts(parts.map(path =>
		renames.reduce((current, rule) => replaceRectoCollectionPrefix(current, rule.from, rule.to), path)));
}

function describeRectoCollectionParts(parts) {
	return { paths: parts.length ? parts.map(path => path.join(" / ")) : [__recto_settings_defaults.UNFILED_COLLECTION], parts };
}

// 论文的分类变化。move：移出来源分类（含子分类时连同其下）再放入目标；add：加入目标；
// remove：移出来源分类；set：只留目标（空＝未分类）。来源为空时 move 等同 add。
function applyRectoPaperCollectionChange(current, change) {
	const target = normalizeRectoCollectionParts([change.target])[0] || null;
	const source = normalizeRectoCollectionParts([change.source])[0] || null;
	const include = change.includeSubcollections !== false;
	const inSource = parts => !!source && (include ? isRectoCollectionWithin(parts, source)
		: parts.length === source.length && isRectoCollectionWithin(parts, source));
	const kept = ["move", "remove"].includes(change.mode) ? current.filter(parts => !inSource(parts)) : current;
	if (change.mode === "set") return target ? [target] : [];
	if (change.mode === "remove" || !target) return normalizeRectoCollectionParts(kept);
	return normalizeRectoCollectionParts([...kept, target]);
}

function sameRectoCollectionParts(a, b) {
	return JSON.stringify(normalizeRectoCollectionParts(a)) === JSON.stringify(normalizeRectoCollectionParts(b));
}

// 所有已存在的分类路径（含祖先），用于重名判断与选择框。
function collectRectoCollectionPaths(pathLists) {
	const seen = new Map();
	for (const list of pathLists) {
		for (const parts of list) {
			for (let depth = 1; depth <= parts.length; depth++) {
				const prefix = parts.slice(0, depth);
				seen.set(JSON.stringify(prefix), prefix);
			}
		}
	}
	return [...seen.values()].sort((a, b) => a.join(" / ").localeCompare(b.join(" / "), "zh-Hans-CN"));
}

function validateRectoCollectionName(name) {
	const value = String(name || "").trim();
	if (!value) return { error: "collections.nameEmpty" };
	if (/\s\/\s/.test(value) || value === __recto_settings_defaults.UNFILED_COLLECTION) return { error: "collections.nameInvalid" };
	return { name: value };
}

function findZoteroCollectionTreeNode(nodes, path) {
	for (const node of nodes || []) {
		if (node.path === path) return node;
		const found = findZoteroCollectionTreeNode(node.children, path);
		if (found) return found;
	}
	return null;
}

/**
 * 「某个 vault 目录的前缀」——一定带尾斜杠（T86-C 第三轮）。
 *
 * **不要写 `obsidian.normalizePath(`${folder}/`)`**：`normalizePath` 会把首尾斜杠一起去掉，
 * 拼出来的前缀是 `论文库` 而不是 `论文库/`。后果有两层，而且都很安静：
 *   ① `path.substring(prefix.length)` 会多留一个前导斜杠，`split("/")[0]` 得到空串——
 *      靠这一步取子目录名的代码全部静默失效；
 *   ② `startsWith("论文库")` 会连 `论文库2/…` 一起认下。
 * 真机上表现为「功能就是不工作、但一条错都不报」，`isPaperIndexMarkdownPath` 与
 * `resolveRecordIdForVaultPath` 各踩过一次。T86-D 起所有 Obsidian 测试壳共用真实语义的
 * `tools/obsidian-normalize-path.js`，再写出这种调用会在测试里暴露。
 */
function toVaultFolderPrefix(folder) {
	const clean = __recto_runtime.obsidian.normalizePath(String(folder || ""));
	return clean === "/" ? "/" : `${clean}/`;
}

Object.defineProperty(module.exports, "cleanYamlScalar", {
	enumerable: true,
	configurable: true,
	get() { return cleanYamlScalar; },
});
Object.defineProperty(module.exports, "parseSimpleFrontmatter", {
	enumerable: true,
	configurable: true,
	get() { return parseSimpleFrontmatter; },
});
Object.defineProperty(module.exports, "cleanDisplayText", {
	enumerable: true,
	configurable: true,
	get() { return cleanDisplayText; },
});
Object.defineProperty(module.exports, "extractYearFromDateText", {
	enumerable: true,
	configurable: true,
	get() { return extractYearFromDateText; },
});
Object.defineProperty(module.exports, "formatPublicationYearMonth", {
	enumerable: true,
	configurable: true,
	get() { return formatPublicationYearMonth; },
});
Object.defineProperty(module.exports, "getZoteroPublicationDate", {
	enumerable: true,
	configurable: true,
	get() { return getZoteroPublicationDate; },
});
Object.defineProperty(module.exports, "uniqueStrings", {
	enumerable: true,
	configurable: true,
	get() { return uniqueStrings; },
});
Object.defineProperty(module.exports, "ZOTERO_VENUE_FIELD_NAMES", {
	enumerable: true,
	configurable: true,
	get() { return ZOTERO_VENUE_FIELD_NAMES; },
});
Object.defineProperty(module.exports, "ZOTERO_ABSTRACT_FIELD", {
	enumerable: true,
	configurable: true,
	get() { return ZOTERO_ABSTRACT_FIELD; },
});
Object.defineProperty(module.exports, "ZOTERO_TAG_TYPE_AUTOMATIC", {
	enumerable: true,
	configurable: true,
	get() { return ZOTERO_TAG_TYPE_AUTOMATIC; },
});
Object.defineProperty(module.exports, "ZOTERO_ITEM_TYPE_LABELS", {
	enumerable: true,
	configurable: true,
	get() { return ZOTERO_ITEM_TYPE_LABELS; },
});
Object.defineProperty(module.exports, "ZOTERO_INDEX_MAX_TAGS", {
	enumerable: true,
	configurable: true,
	get() { return ZOTERO_INDEX_MAX_TAGS; },
});
Object.defineProperty(module.exports, "ZOTERO_INDEX_MAX_AUTHORS", {
	enumerable: true,
	configurable: true,
	get() { return ZOTERO_INDEX_MAX_AUTHORS; },
});
Object.defineProperty(module.exports, "formatZoteroCreatorName", {
	enumerable: true,
	configurable: true,
	get() { return formatZoteroCreatorName; },
});
Object.defineProperty(module.exports, "normalizeZoteroItemMetadata", {
	enumerable: true,
	configurable: true,
	get() { return normalizeZoteroItemMetadata; },
});
Object.defineProperty(module.exports, "getZoteroMetadataField", {
	enumerable: true,
	configurable: true,
	get() { return getZoteroMetadataField; },
});
Object.defineProperty(module.exports, "getZoteroMetadataVenue", {
	enumerable: true,
	configurable: true,
	get() { return getZoteroMetadataVenue; },
});
Object.defineProperty(module.exports, "getZoteroMetadataAuthors", {
	enumerable: true,
	configurable: true,
	get() { return getZoteroMetadataAuthors; },
});
Object.defineProperty(module.exports, "normalizeZoteroCollectionName", {
	enumerable: true,
	configurable: true,
	get() { return normalizeZoteroCollectionName; },
});
Object.defineProperty(module.exports, "normalizeZoteroCollectionFields", {
	enumerable: true,
	configurable: true,
	get() { return normalizeZoteroCollectionFields; },
});
Object.defineProperty(module.exports, "getZoteroCollectionSortTitle", {
	enumerable: true,
	configurable: true,
	get() { return getZoteroCollectionSortTitle; },
});
Object.defineProperty(module.exports, "splitZoteroCollectionPath", {
	enumerable: true,
	configurable: true,
	get() { return splitZoteroCollectionPath; },
});
Object.defineProperty(module.exports, "getZoteroStructuredCollectionParts", {
	enumerable: true,
	configurable: true,
	get() { return getZoteroStructuredCollectionParts; },
});
Object.defineProperty(module.exports, "getZoteroCollectionPathParts", {
	enumerable: true,
	configurable: true,
	get() { return getZoteroCollectionPathParts; },
});
Object.defineProperty(module.exports, "getZoteroCollectionPathKey", {
	enumerable: true,
	configurable: true,
	get() { return getZoteroCollectionPathKey; },
});
Object.defineProperty(module.exports, "buildZoteroCollectionTree", {
	enumerable: true,
	configurable: true,
	get() { return buildZoteroCollectionTree; },
});
Object.defineProperty(module.exports, "mapZoteroCollectionTree", {
	enumerable: true,
	configurable: true,
	get() { return mapZoteroCollectionTree; },
});
Object.defineProperty(module.exports, "collectZoteroCollectionTreeItems", {
	enumerable: true,
	configurable: true,
	get() { return collectZoteroCollectionTreeItems; },
});
Object.defineProperty(module.exports, "normalizeRemovedZoteroPapers", {
	enumerable: true,
	configurable: true,
	get() { return normalizeRemovedZoteroPapers; },
});
Object.defineProperty(module.exports, "filterRemovedZoteroCandidates", {
	enumerable: true,
	configurable: true,
	get() { return filterRemovedZoteroCandidates; },
});
Object.defineProperty(module.exports, "hubCollectionPathToParts", {
	enumerable: true,
	configurable: true,
	get() { return hubCollectionPathToParts; },
});
Object.defineProperty(module.exports, "normalizeRectoCollectionParts", {
	enumerable: true,
	configurable: true,
	get() { return normalizeRectoCollectionParts; },
});
Object.defineProperty(module.exports, "normalizeRectoCollectionStore", {
	enumerable: true,
	configurable: true,
	get() { return normalizeRectoCollectionStore; },
});
Object.defineProperty(module.exports, "isRectoCollectionWithin", {
	enumerable: true,
	configurable: true,
	get() { return isRectoCollectionWithin; },
});
Object.defineProperty(module.exports, "replaceRectoCollectionPrefix", {
	enumerable: true,
	configurable: true,
	get() { return replaceRectoCollectionPrefix; },
});
Object.defineProperty(module.exports, "hasRectoCollectionOverride", {
	enumerable: true,
	configurable: true,
	get() { return hasRectoCollectionOverride; },
});
Object.defineProperty(module.exports, "resolveRectoCollectionParts", {
	enumerable: true,
	configurable: true,
	get() { return resolveRectoCollectionParts; },
});
Object.defineProperty(module.exports, "describeRectoCollectionParts", {
	enumerable: true,
	configurable: true,
	get() { return describeRectoCollectionParts; },
});
Object.defineProperty(module.exports, "applyRectoPaperCollectionChange", {
	enumerable: true,
	configurable: true,
	get() { return applyRectoPaperCollectionChange; },
});
Object.defineProperty(module.exports, "sameRectoCollectionParts", {
	enumerable: true,
	configurable: true,
	get() { return sameRectoCollectionParts; },
});
Object.defineProperty(module.exports, "collectRectoCollectionPaths", {
	enumerable: true,
	configurable: true,
	get() { return collectRectoCollectionPaths; },
});
Object.defineProperty(module.exports, "validateRectoCollectionName", {
	enumerable: true,
	configurable: true,
	get() { return validateRectoCollectionName; },
});
Object.defineProperty(module.exports, "findZoteroCollectionTreeNode", {
	enumerable: true,
	configurable: true,
	get() { return findZoteroCollectionTreeNode; },
});
Object.defineProperty(module.exports, "toVaultFolderPrefix", {
	enumerable: true,
	configurable: true,
	get() { return toVaultFolderPrefix; },
});