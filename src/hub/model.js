"use strict";

// Hub filters, entries, notes store, flags, and sorting

// Extracted from main.js lines 8736-9577.

const __recto_document_metadata = require("../document/metadata.js");
const __recto_hub_progress = require("./progress.js");
const __recto_library_naming = require("../library/naming.js");
const __recto_library_paths = require("../library/paths.js");
const __recto_runtime = require("../runtime.js");
const __recto_settings_defaults = require("../settings/defaults.js");
const __recto_ui_i18n = require("../ui/i18n.js");
const __recto_zotero_metadata = require("../zotero/metadata.js");

// ═══════════════════════════════════════════════════════════════════
// Hub（T58）：列表、筛选与排序的纯函数，视图与测试共用
// ═══════════════════════════════════════════════════════════════════

const RECTO_HUB_VIEW_TYPE = "recto-hub";
// 「最近」与其余三项一样是一个可筛的状态（T86-C）：正在读/已读/未读是手动标的，
// 「最近」是插件自己记的——**我操作过的**（打开过、转换过）。放在同一列里因此说得通，
// 那一列从头到尾只有一种点击语义（选一个状态，列表跟着变短），不掺排序入口。
const HUB_STATUS_FILTERS = ["all", "recent", "reading", "read", "unread"];
// **没有时间窗口**（2026-08-19 用户拍板，第三轮）。第二轮做过一个 30 天的窗口，撤了——
// 只要「导入」不算操作，「操作过的」本来就是真子集（没打开过没转换过的永远不在里面），
// 窗口是多余的一层，还得给纯函数层铺一整套 `nowMs` 管道。判据因此退化成「有没有记录」。
const HUB_STATUS_FILTER_LABELS = { recent: "最近" };
// 启动恢复打开的标签也会发 file-open，静默这一段把它们挡掉（见 `touchPaperReadAt`）。
const HUB_ACTIVITY_STARTUP_QUIET_MS = 5000;
// 同一篇在这段时间内重复打开不重复盖章，省掉来回切标签造成的写盘。
const HUB_ACTIVITY_RESTAMP_MIN_MS = 60 * 1000;
// 打开文件是高频动作，攒一下再落盘。
const HUB_ACTIVITY_SAVE_DEBOUNCE_MS = 2000;
// T86-B：原来还有一项「未转换」，删了。四个 chip 本来就是互相重叠的集合、不是分区，
// 而「未转换」是「待处理」的真子集；两个批次动作各自还会再筛一次（转换只取未转换的，
// 翻译只取「未转换的 + 已转换无译文的」），所以在「待处理」里全选再按，与旧路径逐字等价，
// 也不会重复计费。未转换的行整条标题压暗，混在「待处理」里仍然一眼分得出。
const HUB_CONVERSION_FILTERS = ["all", "converted", "translated", "todo"];
const HUB_CONVERSION_LABELS = {
	all: "全部",
	converted: "已转换",
	translated: "有译文",
	todo: "待处理",
};
// 详情栏作者列到第几位收起：Zotero 的长作者表在 300px 栏里能铺十几行，
// 后面的作者对读者基本没有信息量（T81 第二轮用户反馈）。
// T176：详情栏默认只列前两位作者，其余收成「+n」，点开看全部——作者行不再占掉三四行把按钮推下去。
const HUB_DETAIL_AUTHOR_LIMIT = 2;
// 队列条的状态措辞。ready 是「后端已完成、等本地写回」，不能说成「进行中」。
const HUB_QUEUE_KIND_LABELS = {
	pending: "处理中",
	ready: "等待写回",
	terminal: "已失败",
	abandoned: "未提交",
};
// 列表分块渲染的块大小之外，键盘上下键可能一次跨过多个未渲染块，这里限制单次补渲染的块数。
const HUB_KEYBOARD_CHUNK_LIMIT = 40;
// PageUp / PageDown 一次跨几行（T86-B）。**是常量，不是按视口高度算的**——行高与可视高度都要
// 从 DOM 量，而 Hub 视图层不做几何测量（同一条守则挡住了窄栏的宽度判断），常量还能直接被测试钉住。
const HUB_KEYBOARD_PAGE_STEP = 10;
// 分类抽屉 hover 关闭的宽限：鼠标从开关走向卡片的路上有一瞬谁都没 hover 到，没有它就会闪。
const HUB_NAV_HOVER_CLOSE_MS = 250;
// 列头即排序入口（T69 方案 C 表格分栏），因此排序键与列一一对应。
const HUB_SORT_KEYS = ["status", "title", "author", "venue", "year"];
// 「最近」没有列（T86-C）：它排的是「我最近碰过哪些」，不是论文自带的属性，也没地方再塞一列
// ——五列在窄栏已经摘到只剩标题。**它没有自己的排序入口**：nav 的「最近」是个筛选项，
// 选中它时顺带把排序切成这一个（永远从新到旧，不给正反序开关）。所以 `renderHead` 只画
// `HUB_SORT_KEYS`，而校验与 `sortHubEntries` 用两者的并集——写反了要么表格凭空多一列，
// 要么持久化的「最近」被判非法、回落成按标题。
const HUB_VIEW_SORT_KEYS = ["recent"];
const HUB_ALL_SORT_KEYS = [...HUB_SORT_KEYS, ...HUB_VIEW_SORT_KEYS];
const HUB_SORT_LABELS = { status: "阅读状态", title: "标题", author: "作者", venue: "期刊", year: "年月", recent: "最近" };
// 年份点一下先看最新，其余列点一下先看正序。「最近」同理——它就是为了看最新才存在的。
const HUB_SORT_DEFAULT_DESC = { year: true, recent: true };
const HUB_STATUS_SORT_ORDER = { reading: 0, unread: 1, read: 2 };

function normalizeHubViewState(raw) {
	const value = raw && typeof raw === "object" ? raw : {};
	const sort = HUB_ALL_SORT_KEYS.includes(value.sort) ? value.sort : __recto_settings_defaults.HUB_VIEW_STATE_DEFAULT.sort;
	return {
		collectionPath: typeof value.collectionPath === "string" ? value.collectionPath : "",
		includeSubcollections: typeof value.includeSubcollections === "boolean" ? value.includeSubcollections : true,
		status: HUB_STATUS_FILTERS.includes(value.status) ? value.status : __recto_settings_defaults.HUB_VIEW_STATE_DEFAULT.status,
		// T145：转换状态 chips 行已删，界面上再没有入口能设它。旧 data.json 里存的「有译文」「待处理」
		// 若照旧恢复，列表会被一个看不见的条件筛短，所以一律回到「全部」。键仍保留，旧状态读写不报错。
		conversion: __recto_settings_defaults.HUB_VIEW_STATE_DEFAULT.conversion,
		// T155：按附加标记筛选。左栏有对应行、面包屑有一条，看得见，所以跨会话记住；未知值回到不筛。
		flag: HUB_PAPER_FLAGS.some(item => item.id === value.flag) ? value.flag : __recto_settings_defaults.HUB_VIEW_STATE_DEFAULT.flag,
		sort,
		descending: typeof value.descending === "boolean" ? value.descending : !!HUB_SORT_DEFAULT_DESC[sort],
		collapsedPaths: Array.isArray(value.collapsedPaths)
			? [...new Set(value.collapsedPaths.filter(path => typeof path === "string" && path.trim()))].sort()
			: [],
	};
}

// Zotero 的题名字段允许 HTML（<i>、<sub>、<sup>）与字符实体，直接显示会把标签露出来；
// 抓不到题名时 Zotero 还会写占位串，也不该当成标题展示。两者都只在展示层处理，不回写论文对象。
const HUB_PLACEHOLDER_TITLES = new Set(["[no title found]", "no title found", "untitled", "无标题"]);
const HUB_MISSING_TITLE_TEXT = "（无标题）";
function localizeHubTitle(title) {
	return title === HUB_MISSING_TITLE_TEXT ? __recto_ui_i18n.rectoUiText("hub.untitledPaper") : title;
}

function stripHubTitleMarkup(text) {
	const raw = String(text || "");
	if (!raw) return "";
	return __recto_zotero_metadata.cleanDisplayText(raw
		.replace(/<[^<>]{1,60}>/g, "")
		.replace(/&lt;/g, "<")
		.replace(/&gt;/g, ">")
		.replace(/&quot;/g, "\"")
		.replace(/&#0?39;/g, "'")
		.replace(/&nbsp;/g, " ")
		.replace(/&amp;/g, "&"));
}

function isHubPlaceholderTitle(text) {
	return HUB_PLACEHOLDER_TITLES.has(String(text || "").trim().toLowerCase());
}

function pickHubTitle(...candidates) {
	for (const candidate of candidates) {
		const cleaned = stripHubTitleMarkup(candidate);
		if (cleaned && !isHubPlaceholderTitle(cleaned)) return cleaned;
	}
	return "";
}

const TRANSLATED_TITLE_PREFIX_BYTES = 8192;

function readFilePrefixSync(absPath, maxBytes = TRANSLATED_TITLE_PREFIX_BYTES) {
	let fd;
	try {
		fd = __recto_runtime.fs.openSync(absPath, "r");
		const buf = Buffer.alloc(maxBytes);
		const n = __recto_runtime.fs.readSync(fd, buf, 0, maxBytes, 0);
		return buf.slice(0, n).toString("utf8");
	} catch {
		return "";
	} finally {
		if (fd !== undefined) __recto_runtime.fs.closeSync(fd);
	}
}

function stripYamlFrontmatterPrefix(text) {
	const raw = String(text || "");
	if (!raw.startsWith("---")) return raw;
	const end = raw.indexOf("\n---", 3);
	if (end === -1) return raw;
	const after = raw.indexOf("\n", end + 4);
	return after === -1 ? "" : raw.slice(after + 1);
}

// 译文标题只来自 ch-*.md 文档标题块（ATX `#`），剥掉 ^rc- 锚点。
// 不读摘要 filename——那是旧版 AI 现编短名，不是译文（T81）。
function extractRectoTranslatedTitle(markdown) {
	const body = stripYamlFrontmatterPrefix(markdown);
	const match = body.match(/^\s*#(?!#)[ \t]+(.+?)\s*$/m);
	if (!match) return "";
	const heading = String(match[1] || "").replace(/\s*\^rc-\d{6}\s*$/, "").trim();
	return stripHubTitleMarkup(heading);
}

// 真有译文才填：en 与 ch 都在且路径不同。中文源正文也是 ch-*.md，相同则仍为 null。
function resolveTranslatedTitleFromPaperFiles(vaultBasePath, chPath, sourcePath, originalTitle) {
	const ch = String(chPath || "").replace(/\\/g, "/");
	const source = String(sourcePath || "").replace(/\\/g, "/");
	if (!ch || !source || ch === source) return null;
	const chAbs = __recto_runtime.nodePath.join(vaultBasePath, ch);
	const sourceAbs = __recto_runtime.nodePath.join(vaultBasePath, source);
	if (!__recto_runtime.fs.existsSync(chAbs) || !__recto_runtime.fs.existsSync(sourceAbs)) return null;
	const title = extractRectoTranslatedTitle(readFilePrefixSync(chAbs));
	if (!title) return null;
	const original = stripHubTitleMarkup(originalTitle);
	if (original && title === original) return null;
	return title;
}

function extractHubTranslationQuality(sidecar) {
	const summary = sidecar && sidecar.translationAlignment;
	if (!summary || !["complete", "degraded"].includes(summary.status)) return null;
	const summaryFallbackIds = summary.quality && Array.isArray(summary.quality.fallbackSourceBlockIds)
		? __recto_zotero_metadata.uniqueStrings(summary.quality.fallbackSourceBlockIds)
		: [];
	const derivationFallbackIds = __recto_zotero_metadata.uniqueStrings((Array.isArray(sidecar.derivations) ? sidecar.derivations : [])
		.filter(item => item && item.kind === "translation" && item.language === summary.language
			&& ["partial", "source-fallback"].includes(item.status))
		.flatMap(item => Array.isArray(item.derived_from) ? item.derived_from : []));
	const fallbackBlockCount = summaryFallbackIds.length || derivationFallbackIds.length;
	if (summary.status === "complete" && fallbackBlockCount === 0) return { status: "complete", fallbackBlockCount: 0 };
	if (summary.status === "degraded" && fallbackBlockCount > 0) return { status: "degraded", fallbackBlockCount };
	return null;
}

function normalizeHubTranslationQuality(raw, hasTranslation) {
	if (!hasTranslation) return { status: "none", fallbackBlockCount: 0 };
	const quality = raw && typeof raw === "object" ? raw : null;
	const fallbackBlockCount = Number(quality && quality.fallbackBlockCount);
	if (quality && quality.status === "complete" && fallbackBlockCount === 0) {
		return { status: "complete", fallbackBlockCount: 0 };
	}
	if (quality && quality.status === "degraded" && Number.isInteger(fallbackBlockCount) && fallbackBlockCount > 0) {
		return { status: "partial", fallbackBlockCount };
	}
	return { status: "unknown", fallbackBlockCount: 0 };
}

// T86-C：「我最近操作过它」。**这不是论文的属性，是我和论文的关系**——年份是出版年，
// 答不了「上周在读的那篇叫什么」。合成一个派生值而不是几个排序键，是因为列头只有五格、
// 窄栏还要摘列。
//
// **导入不算操作**（2026-08-19 用户拍板，第三轮，有实测支撑）：`zoteroImportedAt` 记的不是
// 「我什么时候拿到这篇」，而是「插件什么时候第一次见到它」，也就是几次批量同步的时刻。
// 开发库实测 143 篇只有 **3 个不同的时间戳、最大一簇 87 篇**——把它算进来，结果就是 87 篇
// 并列第一、并列之后按标题兜底，用户看到的是一整屏字母序。摘掉它之后连锁解决三件事：
// 排序不再有巨型并列、「操作过的」永远是真子集（于是不需要时间窗口）、这一栏名副其实。
// `importedAt` 仍然采集、仍然投影出来，只是不进 `lastActivityAt`——将来要做「最近导入」
// 是另一件事，不该靠污染这一个值来顺带实现。
//
// 两个轴的历史都不完整：`convertedAt` 与 `readingTouchedAt` 都是 T86-C 才开始写。缺席一律
// 是空串（不是 0、不是 now），既不进「最近」也在排序时沉底。**别给存量补值**——能用的只有
// 文件 mtime，而网盘同步/备份还原/git checkout 都会把它刷成同一批，又是一堵墙（用户拍板不回填）。
// 净效果：刚发版时「最近」是空的，用一次涨一条。这不是 bug，是没有历史可编。
//
// ISO 8601 UTC 字符串定长同格式，字典序即时间序，所以直接比字符串，不 new Date。
const HUB_ACTIVITY_KIND_LABELS = { reading: "阅读", converted: "转换" };

function resolveHubEntryActivity(entry) {
	const importedAt = String((entry && entry.importedAt) || "");
	const convertedAt = String((entry && entry.convertedAt) || "");
	const readingTouchedAt = String((entry && entry.readingTouchedAt) || "");
	let lastActivityAt = "";
	let lastActivityKind = "";
	// 同一时刻打平时按「阅读 > 转换」取：越靠前越是「我主动做的事」，说给用户听更有信息量。
	for (const [kind, at] of [["reading", readingTouchedAt], ["converted", convertedAt]]) {
		if (at && at > lastActivityAt) {
			lastActivityAt = at;
			lastActivityKind = kind;
		}
	}
	return { importedAt, convertedAt, readingTouchedAt, lastActivityAt, lastActivityKind };
}

// 详情栏那行「最近」。「最近」这个排序键没有列头，不说清是哪个轴、多久以前，用户只能自己猜
// 为什么这几篇排在最上面——而三个轴里有两个（转换、阅读）并不是他刚做的那件事。
function describeHubActivity(entry, nowMs) {
	const at = String((entry && entry.lastActivityAt) || "");
	if (!at) return "";
	const ms = Date.parse(at);
	if (!Number.isFinite(ms)) return "";
	const age = __recto_hub_progress.formatHubQueueAge(Math.max(0, (Number(nowMs) || 0) - ms));
	const label = HUB_ACTIVITY_KIND_LABELS[entry && entry.lastActivityKind] || "";
	return label ? `${age} · ${label}` : age;
}

const HUB_NOTES_FILE = "hub-notes-v1.json";

// Shared on-disk contract with the Zotero information row and the local batch skill.
function parseZoteroQuickNoteExtra(extra) {
	const text = String(extra || "").replace(/\r\n?/g, "\n");
	const start = "[Recto Quick Note v1]", end = "[/Recto Quick Note]";
	const present = text.includes(start) || text.includes(end);
	if (!present) return { present: false, valid: true, extra: text };
	const begins = text.split(start).length - 1, ends = text.split(end).length - 1;
	const from = text.indexOf(start), to = text.indexOf(end);
	if (begins !== 1 || ends !== 1 || to < from) return { present: true, valid: false, extra: "" };
	return { present: true, valid: true,
		notes: text.slice(from + start.length, to).replace(/^\n|\n$/g, ""),
		extra: (text.slice(0, from) + text.slice(to + end.length)).trim() };
}

function getZoteroQuickNoteSource(extra, parentKey, legacyNotes) {
	const parsed = parseZoteroQuickNoteExtra(extra);
	if (parsed.present) return parsed.valid ? { noteKey: `extra:${parentKey}`, notes: parsed.notes } : null;
	return selectZoteroQuickNote(legacyNotes);
}

function parseHubNotesFile(text, recordId) {
	if (text === null) return { notes: "" };
	const data = JSON.parse(text);
	if (!data || data.schema !== "recto-hub-notes" || data.version !== 1
		|| data.recordId !== recordId || typeof data.notes !== "string") throw new Error("Invalid Hub notes document");
	return data;
}

// Only a deliberately named child note is shared with Recto; ordinary Zotero notes stay out.
function parseZoteroQuickNote(item) {
	const data = item && (item.data || item);
	if (!data || data.deleted || data.itemType !== "note" || typeof data.note !== "string") return null;
	const entities = { amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'", nbsp: " ", ndash: "\u2013", mdash: "\u2014" };
	const lines = data.note.replace(/<!--[^]*?-->/g, "").replace(/<(script|style)\b[^>]*>[^]*?<\/\1\s*>/gi, "")
		.replace(/<br\b[^>]*>|<\/(?:p|div|h[1-6]|li|blockquote|pre)\s*>/gi, "\n").replace(/<[^>]*>/g, "")
		.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (raw, code) => {
			if (code[0] !== "#") return entities[code.toLowerCase()] ?? raw;
			const value = parseInt(code.slice(code[1].toLowerCase() === "x" ? 2 : 1), code[1].toLowerCase() === "x" ? 16 : 10);
			return value >= 0 && value <= 0x10ffff ? String.fromCodePoint(value) : raw;
		}).replace(/\r\n?/g, "\n").split("\n").map(line => line.replace(/[\t ]+$/g, ""));
	while (lines.length && !lines[0].trim()) lines.shift();
	if (!["recto 速记", "recto quick note"].includes(String(lines.shift() || "").trim().toLowerCase())) return null;
	return { noteKey: String(item.key || data.key || ""), notes: lines.join("\n").replace(/^\n+|\n+$/g, "") };
}

function selectZoteroQuickNote(items) {
	const matches = (items || []).map(parseZoteroQuickNote).filter(Boolean);
	// A duplicated name has no obvious authority; leave the local quick note alone.
	return matches.length === 1 ? matches[0] : null;
}

// Record-bound drafts survive view changes and failed saves. Unknown disk fields are preserved,
// but only notes are read by the Hub; titles and summaries always come from their original sources.
class RectoHubNotesStore {
	constructor(read, write, changed = () => {}) {
		this.read = read;
		this.write = write;
		this.changed = changed;
		this.records = new Map();
	}
	get(recordId, refresh = false) {
		let state = this.records.get(recordId);
		if (!state) {
			state = { saved: { notes: "" }, draft: null, base: "", status: "idle", error: "", timer: null };
			this.records.set(recordId, state);
			refresh = true;
		}
		if (refresh) {
			try {
				state.saved = this.read(recordId);
				if (state.error === "read") { state.error = ""; state.status = "idle"; }
			} catch { state.error = "read"; state.status = "error"; }
		}
		return { notes: state.draft ?? state.saved.notes, status: state.status, error: state.error };
	}
	update(recordId, text, composing = false, expected) {
		this.get(recordId);
		const state = this.records.get(recordId);
		if (state.draft === null) state.base = expected ?? state.saved.notes;
		state.draft = text;
		state.status = "pending";
		state.error = "";
		this.cancelTimer(recordId);
		if (!composing) state.timer = setTimeout(() => this.flush(recordId), 500);
		this.changed(recordId);
	}
	cancelTimer(recordId) {
		const state = this.records.get(recordId);
		if (state) { clearTimeout(state.timer); state.timer = null; }
	}

	initializeFromZotero(recordId, source) {
		this.get(recordId, true);
		const state = this.records.get(recordId);
		if (state.error === "read") return "error";
		if (state.draft !== null) return "draft";
		const disk = state.saved;
		if (disk.zoteroQuickNote || disk.notes !== "") return "preserved";
		const notes = source && typeof source.notes === "string" ? source.notes : "";
		const next = { ...disk, notes, zoteroQuickNote: { initialized: true, noteKey: source?.noteKey || "", contentHash: __recto_document_metadata.documentContentHash(notes) } };
		try {
			this.write(recordId, next);
			state.saved = next;
			state.status = "saved";
			state.error = "";
		} catch {
			state.status = "error";
			state.error = "write";
			return "error";
		}
		this.changed(recordId);
		return "imported";
	}
	flush(recordId, force = false) {
		const state = this.records.get(recordId);
		if (!state || state.draft === null) return true;
		this.cancelTimer(recordId);
		try {
			const disk = this.read(recordId);
			if (!force && disk.notes !== state.base && disk.notes !== state.draft) {
				const error = new Error("Concurrent Hub note edit");
				error.conflict = true;
				throw error;
			}
			const next = { ...disk, notes: state.draft };
			if (disk.notes !== next.notes) this.write(recordId, next);
			state.saved = next;
			state.draft = null;
			state.status = "saved";
			state.error = "";
		} catch (error) {
			state.status = "error";
			state.error = error && error.conflict ? "conflict" : "write";
		}
		this.changed(recordId);
		return state.status !== "error";
	}
	flushAll() { for (const id of this.records.keys()) this.flush(id); }
	forget(recordId) { this.cancelTimer(recordId); this.records.delete(recordId); }
}

const HUB_PAPER_FLAGS = Object.freeze([
	{ id: "important", icon: "star" },
	{ id: "reproduce", icon: "flask-conical" },
	{ id: "cite", icon: "quote" },
	{ id: "verify", icon: "circle-help" },
]);

function normalizeHubPaperFlags(value) {
	return HUB_PAPER_FLAGS.map(flag => flag.id).filter(id => Array.isArray(value) && value.includes(id));
}

function normalizeHubPaperFlagStore(value) {
	return Object.fromEntries(Object.entries(value && typeof value === "object" && !Array.isArray(value) ? value : {})
		.map(([id, flags]) => [id, normalizeHubPaperFlags(flags)]).filter(([id, flags]) => id && flags.length));
}

// 标题遵循「原文原型」契约：titleOriginal 恒为原文，展示用译文兜底原文，排序一律用原文。
function normalizeHubEntry(raw) {
	const entry = raw || {};
	const stem = String(entry.stem || "");
	const titleOriginal = pickHubTitle(entry.zoteroTitle, entry.frontmatterTitle, stem) || HUB_MISSING_TITLE_TEXT;
	const displayTitle = pickHubTitle(entry.title) || titleOriginal;
	const titleTranslated = displayTitle && displayTitle !== titleOriginal ? displayTitle : "";
	const collections = __recto_zotero_metadata.uniqueStrings(entry.collections);
	const hasTranslation = !!entry.translationPath;
	const translationQuality = normalizeHubTranslationQuality(entry.translationQuality, hasTranslation);
	const activity = resolveHubEntryActivity(entry);
	const publicationDate = __recto_zotero_metadata.getZoteroPublicationDate(entry.zoteroMetadata, entry.year);
	return {
		recordId: String(entry.recordId || entry.folder || stem),
		stem,
		title: displayTitle || titleOriginal || stem,
		notes: typeof entry.notes === "string" ? entry.notes : "",
		titleOriginal: titleOriginal || stem,
		titleTranslated,
		authors: __recto_zotero_metadata.uniqueStrings(Array.isArray(entry.authors) ? entry.authors : [entry.authors]),
		year: publicationDate.slice(0, 4),
		publicationDate,
		venue: __recto_zotero_metadata.cleanDisplayText(entry.venue),
		category: __recto_zotero_metadata.cleanDisplayText(entry.category),
		collectionOverride: entry.rectoCollectionOverride === true,
		collections: collections.length ? collections : [__recto_settings_defaults.UNFILED_COLLECTION],
		zoteroCollectionPaths: collections.length ? collections : [__recto_settings_defaults.UNFILED_COLLECTION],
		zoteroCollectionPathParts: __recto_zotero_metadata.getZoteroCollectionPathParts(entry),
		readingKey: String(entry.readingKey || ""),
		readingStatus: normalizeReadingStatus(entry.readingStatus),
		paperFlags: normalizeHubPaperFlags(entry.paperFlags),
		conversionStatus: entry.conversionStatus === "converted" ? "converted" : "unconverted",
		hasTranslation,
		translationStatus: translationQuality.status,
		translationFallbackBlockCount: translationQuality.fallbackBlockCount,
		hasPartialTranslation: translationQuality.status === "partial",
		// T83-L：整数才是真的数过；旧条目没有这个字段，保持 null＝「未知」，界面上一个字不显示。
		unrecognizedSymbolCount: Number.isInteger(entry.unrecognizedSymbolCount) && entry.unrecognizedSymbolCount >= 0
			? entry.unrecognizedSymbolCount
			: null,
		// DOI 与网址只从 Zotero 原字段投影出来展示，键名就是 Zotero 自己的 fieldName；
		// 属于「原文原型」的只读投影，不回写论文对象。
		doi: __recto_zotero_metadata.getZoteroMetadataField(entry.zoteroMetadata, "DOI"),
		url: __recto_zotero_metadata.getZoteroMetadataField(entry.zoteroMetadata, "url"),
		// T155：只给搜索用的标识符与主题词，界面不显示。arXiv 号取 Zotero 的 archiveID（Recto 自己
		// 导入 arXiv 论文时也写这里）；称呼要读命名设置，由插件层算好传进来。
		arxivId: __recto_zotero_metadata.getZoteroMetadataField(entry.zoteroMetadata, "archiveID"),
		citekey: __recto_library_naming.getPaperNamingCitekey(entry),
		citeLabel: __recto_zotero_metadata.cleanDisplayText(entry.citeLabel),
		tags: __recto_zotero_metadata.uniqueStrings((entry.zoteroMetadata && Array.isArray(entry.zoteroMetadata.tags) ? entry.zoteroMetadata.tags : [])
			.map(tag => tag && tag.name)),
		keywords: __recto_zotero_metadata.uniqueStrings(Array.isArray(entry.keywords) ? entry.keywords : [entry.keywords]),
		summaryBrief: __recto_zotero_metadata.cleanDisplayText(entry.summaryBrief),
		// T100-S：原文摘要（书目字段，作者写的），与 br- 的 AI 摘要互不替代。
		abstract: __recto_zotero_metadata.getZoteroMetadataField(entry.zoteroMetadata, __recto_zotero_metadata.ZOTERO_ABSTRACT_FIELD),
		summaryPath: String(entry.summaryPath || ""),
		translationPath: String(entry.translationPath || ""),
		translations: Array.isArray(entry.translations) ? entry.translations : [],
		sourcePath: String(entry.sourcePath || ""),
		pdfPath: String(entry.pdfPath || ""),
		// T86-C：三个时间戳只以派生值的形式对外——排序、详情栏都只看 lastActivityAt 与 lastActivityKind。
		importedAt: activity.importedAt,
		convertedAt: activity.convertedAt,
		readingTouchedAt: activity.readingTouchedAt,
		lastActivityAt: activity.lastActivityAt,
		lastActivityKind: activity.lastActivityKind,
	};
}

function buildHubEntries(rawEntries) {
	return (rawEntries || []).map(normalizeHubEntry);
}

// T88-F: selection and artifact roles are shared by mouse/keyboard menus and tests.
function resolveHubContextSelection(visible, selectedIds, targetId) {
	if (!visible.some(entry => entry.recordId === targetId)) return [];
	const ids = selectedIds instanceof Set ? selectedIds : new Set(selectedIds || []);
	return ids.has(targetId) ? visible.filter(entry => ids.has(entry.recordId)) : visible.filter(entry => entry.recordId === targetId);
}

function getHubContextActionLockKeys(entries, action) {
	if (action === "delete") return ["process"];
	if (["convert", "translate"].includes(action)) return entries.map(entry => `intake:${entry.recordId}`);
	if (action.startsWith("copy:")) return ["clipboard"];
	// T130：引用补全整批一次落盘，同一时间只跑一批。
	if (action === "cite:fill") return ["cite:fill"];
	if (action.startsWith("reveal:")) return [action];
	if (action.startsWith("flag:")) return entries.map(entry => `flags:${entry.recordId}`);
	if (action.startsWith("status:")) return entries.map(entry => `status:${entry.readingKey || entry.recordId}`);
	return [];
}

function isHubContextActionBlocked(entries, action, state = {}) {
	const processing = ["convert", "translate", "delete"].includes(action);
	if (processing && state.processing) return true;
	if (entries.some(entry => state.reimportIds?.has(entry.recordId))) return true;
	if (action === "delete" && entries.some(entry => state.localRecordIds?.has(entry.recordId))) return true;
	return getHubContextActionLockKeys(entries, action).some(key => state.locks?.has(key));
}

function collectHubContextFiles(entries, role, baseFolder, vault, verifyDisk = false) {
	const paths = [], files = [], seen = new Set();
	let missing = 0;
	const root = vault?.adapter?.getBasePath?.() || vault?.adapter?.basePath;
	const keys = { pdf: "pdfPath", source: "sourcePath", translation: "translationPath", summary: "summaryPath" };
	for (const entry of entries) {
		try {
			if (!root || !entry.stem || /[\\/]/.test(entry.stem) || entry.stem === "." || entry.stem === "..") throw new Error();
			const folder = __recto_library_paths.getPaperFolderVaultPath(baseFolder, entry.stem);
			const path = role === "folder" ? folder : entry[keys[role]];
			if (!path || (role !== "folder" && !path.startsWith(__recto_zotero_metadata.toVaultFolderPrefix(folder)))) throw new Error();
			const absolute = __recto_runtime.nodePath.resolve(root, path);
			const relative = __recto_runtime.nodePath.relative(__recto_runtime.nodePath.resolve(root, folder), absolute);
			const fromRoot = __recto_runtime.nodePath.relative(__recto_runtime.nodePath.resolve(root), absolute);
			if (__recto_runtime.nodePath.isAbsolute(relative) || relative === ".." || relative.startsWith(`..${__recto_runtime.nodePath.sep}`)
				|| __recto_runtime.nodePath.isAbsolute(fromRoot) || fromRoot === ".." || fromRoot.startsWith(`..${__recto_runtime.nodePath.sep}`)) throw new Error();
			const file = vault.getAbstractFileByPath(path);
			if (!file || (role === "folder" ? !Array.isArray(file.children) : Array.isArray(file.children))) throw new Error();
			if (verifyDisk) {
				const stat = __recto_runtime.fs.statSync(absolute);
				if (role === "folder" ? !stat.isDirectory() : !stat.isFile()) throw new Error();
			}
			if (!seen.has(absolute)) { seen.add(absolute); paths.push(absolute); files.push(file); }
		} catch { missing++; }
	}
	return { paths, files, missing };
}

// Native file clipboard, not text paths. Payload travels through stdin, never shell source.
// Windows FileDrop: learn.microsoft.com/dotnet/api/system.windows.forms.clipboard.setfiledroplist
// macOS NSURL/NSPasteboard: Apple's Pasteboard Programming Guide (Writing to a Pasteboard).
function buildHubFileClipboardCommand(platform = process.platform) {
	if (platform === "win32") {
		const script = `$ErrorActionPreference = 'Stop'
try {
 Add-Type -AssemblyName System.Windows.Forms
 $json = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadToEnd()))
 $paths = ConvertFrom-Json -InputObject $json
 if ($paths.Count -eq 0) { throw 'empty' }
 $list = New-Object System.Collections.Specialized.StringCollection
 foreach ($path in $paths) {
  if (-not [IO.File]::Exists($path)) { throw 'missing' }
  [void]$list.Add($path)
 }
 $data = New-Object System.Windows.Forms.DataObject
 $data.SetFileDropList($list)
 $effect = New-Object IO.MemoryStream
 $effect.Write([byte[]](1,0,0,0), 0, 4)
 $effect.Position = 0
 $data.SetData('Preferred DropEffect', $effect)
 [Windows.Forms.Clipboard]::SetDataObject($data, $true, 5, 100)
} catch { exit 1 }`;
		return { command: __recto_runtime.nodePath.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
			args: ["-NoProfile", "-NonInteractive", "-STA", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")] };
	}
	if (platform === "darwin") {
		const script = `ObjC.import('AppKit'); ObjC.import('Foundation');
const input = $.NSFileHandle.fileHandleWithStandardInput.readDataToEndOfFile;
const encoded = $.NSString.alloc.initWithDataEncoding(input, $.NSUTF8StringEncoding).js;
const bytes = $.NSData.alloc.initWithBase64EncodedStringOptions($(encoded), 0);
const paths = JSON.parse($.NSString.alloc.initWithDataEncoding(bytes, $.NSUTF8StringEncoding).js);
if (!paths.length) throw Error('empty');
const urls = $.NSMutableArray.alloc.init;
paths.forEach(function(path) {
 if (!$.NSFileManager.defaultManager.fileExistsAtPath($(path))) throw Error('missing');
 urls.addObject($.NSURL.fileURLWithPath($(path)));
});
const board = $.NSPasteboard.generalPasteboard;
board.clearContents;
if (!board.writeObjects(urls)) throw Error('clipboard');`;
		return { command: "/usr/bin/osascript", args: ["-l", "JavaScript", "-e", script] };
	}
	return null;
}

function writeHubFilesToClipboard(paths, platform = process.platform, spawn = require("child_process").spawn) {
	const spec = buildHubFileClipboardCommand(platform);
	if (!spec || !paths.length) return Promise.reject(new Error("clipboard-unavailable"));
	return new Promise((resolve, reject) => {
		const child = spawn(spec.command, spec.args, { windowsHide: true, shell: false, stdio: ["pipe", "ignore", "ignore"] });
		const timer = setTimeout(() => { child.kill(); reject(new Error("clipboard-timeout")); }, 10000);
		child.once("error", () => { clearTimeout(timer); reject(new Error("clipboard-failed")); });
		child.once("close", code => { clearTimeout(timer); code === 0 ? resolve() : reject(new Error("clipboard-failed")); });
		child.stdin.on("error", () => {}); // EPIPE is reported by process exit; never expose filenames/stderr.
		child.stdin.end(Buffer.from(JSON.stringify(paths), "utf8").toString("base64"));
	});
}

function showHubContextMenu(menu, event, anchor) {
	if (!event || event.type === "keydown") {
		// Menu placement only; Hub responsive layout still has no JS width decisions.
		const rect = anchor.getBoundingClientRect();
		menu.showAtPosition({ x: rect.left + 24, y: rect.bottom }, anchor.ownerDocument);
	} else menu.showAtMouseEvent(event);
}

// User-triggered Explorer activation only, restricted to the exact requested folder.
// SetForegroundWindow respects Windows foreground-lock policy; never synthesize Alt or set topmost.
function buildHubFolderFocusCommand() {
	const script = `$ErrorActionPreference = 'Stop'
try {
 $target = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadToEnd()))
 if (-not [IO.Directory]::Exists($target)) { exit 1 }
 $target = [IO.Path]::GetFullPath($target).TrimEnd([char]92)
 Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class RectoExplorerFocus {
 [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
 [DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr hWnd, int command);
 [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
 [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
}
'@
 $shell = New-Object -ComObject Shell.Application
 for ($attempt = 0; $attempt -lt 20; $attempt++) {
  foreach ($browser in $shell.Windows()) {
   try {
    if ([IO.Path]::GetFileName($browser.FullName) -ine 'explorer.exe') { continue }
    $folder = [IO.Path]::GetFullPath($browser.Document.Folder.Self.Path).TrimEnd([char]92)
    if ($folder -ine $target) { continue }
    $handle = [IntPtr]$browser.HWND
    if ([RectoExplorerFocus]::IsIconic($handle)) { [void][RectoExplorerFocus]::ShowWindowAsync($handle, 9) }
    [void][RectoExplorerFocus]::SetForegroundWindow($handle)
    Start-Sleep -Milliseconds 50
    if ([RectoExplorerFocus]::GetForegroundWindow() -eq $handle) { exit 0 }
   } catch { }
  }
  Start-Sleep -Milliseconds 100
 }
 exit 1
} catch { exit 1 }`;
	return { command: __recto_runtime.nodePath.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
		args: ["-NoProfile", "-NonInteractive", "-STA", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")] };
}

function focusHubFolderWindow(absolutePath, spawn = require("child_process").spawn) {
	return new Promise(resolve => {
		const spec = buildHubFolderFocusCommand();
		let child;
		try { child = spawn(spec.command, spec.args, { windowsHide: true, shell: false, stdio: ["pipe", "ignore", "ignore"] }); }
		catch { resolve(false); return; }
		const timer = setTimeout(() => { child.kill(); resolve(false); }, 6000);
		child.once("error", () => { clearTimeout(timer); resolve(false); });
		child.once("close", code => { clearTimeout(timer); resolve(code === 0); });
		child.stdin.on("error", () => {});
		child.stdin.end(Buffer.from(absolutePath, "utf8").toString("base64"));
	});
}

async function openHubSystemFolder(absolutePath, shell, platform = process.platform, focus = focusHubFolderWindow) {
	if (platform === "darwin") {
		if (!shell?.openExternal) throw new Error("folder-open-unavailable");
		await shell.openExternal(require("url").pathToFileURL(absolutePath).href, { activate: true });
		return true;
	}
	if (!shell?.openPath || await shell.openPath(absolutePath)) throw new Error("folder-open-failed");
	return platform === "win32" ? focus(absolutePath) : true;
}

// Popovers use their owning window; Hub layout breakpoints remain CSS-only.
function positionHubFlagPopover(menu, anchor) {
	const rect = anchor.getBoundingClientRect(), win = anchor.ownerDocument.defaultView;
	const width = menu.offsetWidth, height = menu.offsetHeight, gap = 4;
	menu.style.left = `${Math.max(gap, Math.min(rect.left - 8, win.innerWidth - width - gap))}px`;
	menu.style.top = `${Math.max(gap, rect.bottom + height + gap <= win.innerHeight ? rect.bottom + gap : rect.top - height - gap)}px`;
}

// Content sizes both menus; the button group only anchors their right edge.
function positionHubActionMenu(menu, anchor) {
	const rect = anchor.getBoundingClientRect(), win = anchor.ownerDocument.defaultView, gap = 4;
	menu.style.left = `${Math.max(gap, Math.min(rect.right - menu.offsetWidth, win.innerWidth - menu.offsetWidth - gap))}px`;
	menu.style.top = `${Math.max(gap, rect.bottom + menu.offsetHeight + gap <= win.innerHeight ? rect.bottom + gap : rect.top - menu.offsetHeight - gap)}px`;
}

// 搜索词拆词（与 splitHubQueryMatches 同源）。粘贴进来的 DOI / arXiv 链接先剥成裸号：
// 研究者最常粘的是 `https://doi.org/10.…`、`doi: 10.…`、`arxiv.org/abs/1706.03762v5`，
// 而条目上存的是裸 DOI 与 Zotero 的 `archiveID`（arXiv:1706.03762）。
function hubQueryTerms(query) {
	return String(query || "").trim().toLowerCase()
		.replace(/\b(doi|arxiv):\s+/g, "$1:")
		.split(/\s+/).filter(Boolean)
		.map(term => {
			let text = term;
			try { text = decodeURIComponent(term); } catch { /* 保留原文 */ }
			const doi = text.match(/^(?:https?:\/\/)?(?:dx\.)?(?:doi\.org\/|doi:)(10\.\S+)$/);
			if (doi) return doi[1];
			const arxiv = text.match(/^(?:https?:\/\/)?(?:www\.)?(?:arxiv\.org\/(?:abs|pdf)\/|arxiv:)(\S+?)(?:v\d+)?(?:\.pdf)?\/?$/);
			return arxiv ? arxiv[1] : text;
		})
		.filter(Boolean);
}

// T155：除了显示在列表里的字段，标识符（DOI、arXiv 号、引用键、称呼）与主题词（Zotero 标签、
// AI 关键词、AI 一句话简述）也进搜索。原文摘要不进：太长，子串 AND 匹配下常用词几乎全库命中。
function hubEntryMatchesQuery(entry, query) {
	const terms = hubQueryTerms(query);
	if (!terms.length) return true;
	const haystack = [
		entry.title, entry.titleOriginal, entry.venue, entry.category, entry.publicationDate, entry.year, entry.stem, entry.notes,
		entry.doi, entry.arxivId, entry.citekey, entry.citeLabel, entry.summaryBrief,
		...(entry.authors || []), ...(entry.collections || []), ...(entry.tags || []), ...(entry.keywords || []),
	].join(" ").toLowerCase();
	return terms.every(term => haystack.includes(term));
}

function hubEntryInCollection(entry, collectionPath, includeSubcollections = true) {
	const path = String(collectionPath || "");
	if (!path) return true;
	const paths = __recto_zotero_metadata.getZoteroCollectionPathParts(entry);
	if (__recto_zotero_metadata.normalizeZoteroCollectionName(path) === __recto_settings_defaults.UNFILED_COLLECTION) return paths.length === 0;
	const selected = __recto_zotero_metadata.splitZoteroCollectionPath(path);
	return paths.some(parts => (includeSubcollections !== false ? selected.length <= parts.length : selected.length === parts.length)
		&& selected.every((part, index) => parts[index] === part));
}

// 「最近」的判定：**有没有操作记录**，不看多久以前。没有窗口就不需要时钟，这一档因此是
// 纯粹的、可确定测试的谓词。空值（从没打开过也没转换过）永远不在其中——这正是它能长期
// 保持为真子集的原因。
function hubEntryHasActivity(entry) {
	return !!String((entry && entry.lastActivityAt) || "");
}

function filterHubEntries(entries, filters = {}) {
	const status = HUB_STATUS_FILTERS.includes(filters.status) ? filters.status : "all";
	const conversion = HUB_CONVERSION_FILTERS.includes(filters.conversion) ? filters.conversion : "all";
	const flag = HUB_PAPER_FLAGS.some(item => item.id === filters.flag) ? filters.flag : "";
	return (entries || []).filter(entry => {
		if (flag && !(entry.paperFlags || []).includes(flag)) return false;
		if (status === "recent" && !hubEntryHasActivity(entry)) return false;
		if (status !== "all" && status !== "recent" && entry.readingStatus !== status) return false;
		if (conversion === "converted" && entry.conversionStatus !== "converted") return false;
		if (conversion === "translated" && !entry.hasTranslation) return false;
		// 待处理 = 转换/翻译两个操作还能对它做点什么的：未转换的，或已转换但没译文的。
		if (conversion === "todo" && entry.conversionStatus === "converted" && entry.hasTranslation) return false;
		if (!hubEntryInCollection(entry, filters.collectionPath, filters.includeSubcollections)) return false;
		return hubEntryMatchesQuery(entry, filters.query);
	});
}

// 空态专用（T86-B）：搜索词在筛选之外还命中几篇。四个条件是 AND，所以在「电力系统」里搜一篇
// 归在别的分类下的论文，得到的是「没有匹配的论文」——而它明明在库里，只是被分类挡住了。
// 这里只数「按搜索词能命中、却被其余条件挡掉」的那些，**不改筛选语义**，改的只是空态怎么说话。
function countHubEntriesMatchingQueryOnly(entries, filters = {}) {
	const query = String(filters.query || "").trim();
	if (!query) return 0;
	const visible = new Set(filterHubEntries(entries, filters).map(entry => entry.recordId));
	return (entries || []).filter(entry => hubEntryMatchesQuery(entry, query) && !visible.has(entry.recordId)).length;
}

// 标题排序一律用原文：切到译文显示时如果跟着中文重排，点一下前后对不上号。
// 这是显示层的事——`papers.jsonl` 的落盘顺序与去重键同样以原文为准（数据契约 2026-07-26）。
function compareHubTitles(a, b) {
	return String(a.titleOriginal || a.title || "").localeCompare(String(b.titleOriginal || b.title || ""), "zh-Hans-CN")
		|| String(a.recordId || "").localeCompare(String(b.recordId || ""));
}

// 作者列只显示「首位姓氏 + 等」：Zotero 的长作者表撑爆行宽是列表凌乱的主因之一。
function formatHubAuthors(authors) {
	const list = (authors || []).map(item => __recto_zotero_metadata.cleanDisplayText(item)).filter(Boolean);
	if (!list.length) return "";
	const first = list[0].split(",")[0].trim() || list[0];
	return list.length > 1 ? __recto_ui_i18n.rectoUiText("hub.authorsEtAl", { name: first }) : first;
}

function compareHubText(a, b) {
	return String(a || "").localeCompare(String(b || ""), "zh-Hans-CN");
}

// 空值一律沉底，不随正反序翻上来——否则倒序时满屏都是没作者/没期刊的条目。
function compareHubOptionalText(valueA, valueB, descending) {
	if (!valueA && !valueB) return 0;
	if (!valueA) return 1;
	if (!valueB) return -1;
	return compareHubText(valueA, valueB) * (descending ? -1 : 1);
}

function sortHubEntries(entries, sortKey, descending = false) {
	const key = HUB_ALL_SORT_KEYS.includes(sortKey) ? sortKey : "title";
	const flip = descending ? -1 : 1;
	const list = (entries || []).slice();
	const byTitle = (a, b) => compareHubTitles(a, b);
	if (key === "title") return list.sort((a, b) => byTitle(a, b) * flip);
	if (key === "recent") {
		// 没有时间戳的沉底，正反序都沉——倒序时如果它们翻上来，满屏都是「不知道什么时候的」，
		// 而这一档恰恰是存量论文的常态。与作者/期刊列的空值处理是同一条约定。
		return list.sort((a, b) => {
			const atA = String(a.lastActivityAt || "");
			const atB = String(b.lastActivityAt || "");
			if (!atA && !atB) return byTitle(a, b);
			if (!atA) return 1;
			if (!atB) return -1;
			return (atA < atB ? -1 : atA > atB ? 1 : 0) * flip || byTitle(a, b);
		});
	}
	if (key === "status") {
		return list.sort((a, b) =>
			((HUB_STATUS_SORT_ORDER[a.readingStatus] ?? 3) - (HUB_STATUS_SORT_ORDER[b.readingStatus] ?? 3)) * flip
			|| byTitle(a, b));
	}
	if (key === "author") {
		return list.sort((a, b) =>
			compareHubOptionalText(formatHubAuthors(a.authors), formatHubAuthors(b.authors), descending)
			|| byTitle(a, b));
	}
	if (key === "venue") {
		return list.sort((a, b) => compareHubOptionalText(a.venue, b.venue, descending) || byTitle(a, b));
	}
	return list.sort((a, b) => {
		const dateA = __recto_zotero_metadata.formatPublicationYearMonth(a.publicationDate || a.year);
		const dateB = __recto_zotero_metadata.formatPublicationYearMonth(b.publicationDate || b.year);
		if (!dateA && !dateB) return byTitle(a, b);
		if (!dateA) return 1;
		if (!dateB) return -1;
		const yearDiff = Number(dateA.slice(0, 4)) - Number(dateB.slice(0, 4));
		if (yearDiff) return yearDiff * flip;
		// In the same year, unknown months follow known ones in either direction.
		return compareHubOptionalText(dateA.slice(5, 7), dateB.slice(5, 7), descending) || byTitle(a, b);
	});
}

function summarizeHubEntries(entries) {
	const summary = { total: 0, converted: 0, unconverted: 0, translated: 0, recent: 0, reading: 0, read: 0, unread: 0 };
	for (const entry of entries || []) {
		summary.total++;
		summary[entry.conversionStatus === "converted" ? "converted" : "unconverted"]++;
		if (entry.hasTranslation) summary.translated++;
		if (hubEntryHasActivity(entry)) summary.recent++;
		summary[normalizeReadingStatus(entry.readingStatus)]++;
	}
	return summary;
}

// T155：左栏「标记」各行的计数，口径同 summarizeHubEntries（当前分类范围内）。
function countHubPaperFlags(entries) {
	const counts = Object.fromEntries(HUB_PAPER_FLAGS.map(flag => [flag.id, 0]));
	for (const entry of entries || []) {
		for (const id of normalizeHubPaperFlags(entry.paperFlags)) counts[id]++;
	}
	return counts;
}

function normalizeReadingStatus(value) {
	return __recto_settings_defaults.READING_STATUS_SEQUENCE.includes(value) ? value : "unread";
}

Object.defineProperty(module.exports, "RECTO_HUB_VIEW_TYPE", {
	enumerable: true,
	configurable: true,
	get() { return RECTO_HUB_VIEW_TYPE; },
});
Object.defineProperty(module.exports, "HUB_STATUS_FILTERS", {
	enumerable: true,
	configurable: true,
	get() { return HUB_STATUS_FILTERS; },
});
Object.defineProperty(module.exports, "HUB_STATUS_FILTER_LABELS", {
	enumerable: true,
	configurable: true,
	get() { return HUB_STATUS_FILTER_LABELS; },
});
Object.defineProperty(module.exports, "HUB_ACTIVITY_STARTUP_QUIET_MS", {
	enumerable: true,
	configurable: true,
	get() { return HUB_ACTIVITY_STARTUP_QUIET_MS; },
});
Object.defineProperty(module.exports, "HUB_ACTIVITY_RESTAMP_MIN_MS", {
	enumerable: true,
	configurable: true,
	get() { return HUB_ACTIVITY_RESTAMP_MIN_MS; },
});
Object.defineProperty(module.exports, "HUB_ACTIVITY_SAVE_DEBOUNCE_MS", {
	enumerable: true,
	configurable: true,
	get() { return HUB_ACTIVITY_SAVE_DEBOUNCE_MS; },
});
Object.defineProperty(module.exports, "HUB_CONVERSION_FILTERS", {
	enumerable: true,
	configurable: true,
	get() { return HUB_CONVERSION_FILTERS; },
});
Object.defineProperty(module.exports, "HUB_CONVERSION_LABELS", {
	enumerable: true,
	configurable: true,
	get() { return HUB_CONVERSION_LABELS; },
});
Object.defineProperty(module.exports, "HUB_DETAIL_AUTHOR_LIMIT", {
	enumerable: true,
	configurable: true,
	get() { return HUB_DETAIL_AUTHOR_LIMIT; },
});
Object.defineProperty(module.exports, "HUB_QUEUE_KIND_LABELS", {
	enumerable: true,
	configurable: true,
	get() { return HUB_QUEUE_KIND_LABELS; },
});
Object.defineProperty(module.exports, "HUB_KEYBOARD_CHUNK_LIMIT", {
	enumerable: true,
	configurable: true,
	get() { return HUB_KEYBOARD_CHUNK_LIMIT; },
});
Object.defineProperty(module.exports, "HUB_KEYBOARD_PAGE_STEP", {
	enumerable: true,
	configurable: true,
	get() { return HUB_KEYBOARD_PAGE_STEP; },
});
Object.defineProperty(module.exports, "HUB_NAV_HOVER_CLOSE_MS", {
	enumerable: true,
	configurable: true,
	get() { return HUB_NAV_HOVER_CLOSE_MS; },
});
Object.defineProperty(module.exports, "HUB_SORT_KEYS", {
	enumerable: true,
	configurable: true,
	get() { return HUB_SORT_KEYS; },
});
Object.defineProperty(module.exports, "HUB_VIEW_SORT_KEYS", {
	enumerable: true,
	configurable: true,
	get() { return HUB_VIEW_SORT_KEYS; },
});
Object.defineProperty(module.exports, "HUB_ALL_SORT_KEYS", {
	enumerable: true,
	configurable: true,
	get() { return HUB_ALL_SORT_KEYS; },
});
Object.defineProperty(module.exports, "HUB_SORT_LABELS", {
	enumerable: true,
	configurable: true,
	get() { return HUB_SORT_LABELS; },
});
Object.defineProperty(module.exports, "HUB_SORT_DEFAULT_DESC", {
	enumerable: true,
	configurable: true,
	get() { return HUB_SORT_DEFAULT_DESC; },
});
Object.defineProperty(module.exports, "HUB_STATUS_SORT_ORDER", {
	enumerable: true,
	configurable: true,
	get() { return HUB_STATUS_SORT_ORDER; },
});
Object.defineProperty(module.exports, "normalizeHubViewState", {
	enumerable: true,
	configurable: true,
	get() { return normalizeHubViewState; },
});
Object.defineProperty(module.exports, "HUB_PLACEHOLDER_TITLES", {
	enumerable: true,
	configurable: true,
	get() { return HUB_PLACEHOLDER_TITLES; },
});
Object.defineProperty(module.exports, "HUB_MISSING_TITLE_TEXT", {
	enumerable: true,
	configurable: true,
	get() { return HUB_MISSING_TITLE_TEXT; },
});
Object.defineProperty(module.exports, "localizeHubTitle", {
	enumerable: true,
	configurable: true,
	get() { return localizeHubTitle; },
});
Object.defineProperty(module.exports, "stripHubTitleMarkup", {
	enumerable: true,
	configurable: true,
	get() { return stripHubTitleMarkup; },
});
Object.defineProperty(module.exports, "isHubPlaceholderTitle", {
	enumerable: true,
	configurable: true,
	get() { return isHubPlaceholderTitle; },
});
Object.defineProperty(module.exports, "pickHubTitle", {
	enumerable: true,
	configurable: true,
	get() { return pickHubTitle; },
});
Object.defineProperty(module.exports, "TRANSLATED_TITLE_PREFIX_BYTES", {
	enumerable: true,
	configurable: true,
	get() { return TRANSLATED_TITLE_PREFIX_BYTES; },
});
Object.defineProperty(module.exports, "readFilePrefixSync", {
	enumerable: true,
	configurable: true,
	get() { return readFilePrefixSync; },
});
Object.defineProperty(module.exports, "stripYamlFrontmatterPrefix", {
	enumerable: true,
	configurable: true,
	get() { return stripYamlFrontmatterPrefix; },
});
Object.defineProperty(module.exports, "extractRectoTranslatedTitle", {
	enumerable: true,
	configurable: true,
	get() { return extractRectoTranslatedTitle; },
});
Object.defineProperty(module.exports, "resolveTranslatedTitleFromPaperFiles", {
	enumerable: true,
	configurable: true,
	get() { return resolveTranslatedTitleFromPaperFiles; },
});
Object.defineProperty(module.exports, "extractHubTranslationQuality", {
	enumerable: true,
	configurable: true,
	get() { return extractHubTranslationQuality; },
});
Object.defineProperty(module.exports, "normalizeHubTranslationQuality", {
	enumerable: true,
	configurable: true,
	get() { return normalizeHubTranslationQuality; },
});
Object.defineProperty(module.exports, "HUB_ACTIVITY_KIND_LABELS", {
	enumerable: true,
	configurable: true,
	get() { return HUB_ACTIVITY_KIND_LABELS; },
});
Object.defineProperty(module.exports, "resolveHubEntryActivity", {
	enumerable: true,
	configurable: true,
	get() { return resolveHubEntryActivity; },
});
Object.defineProperty(module.exports, "describeHubActivity", {
	enumerable: true,
	configurable: true,
	get() { return describeHubActivity; },
});
Object.defineProperty(module.exports, "HUB_NOTES_FILE", {
	enumerable: true,
	configurable: true,
	get() { return HUB_NOTES_FILE; },
});
Object.defineProperty(module.exports, "parseZoteroQuickNoteExtra", {
	enumerable: true,
	configurable: true,
	get() { return parseZoteroQuickNoteExtra; },
});
Object.defineProperty(module.exports, "getZoteroQuickNoteSource", {
	enumerable: true,
	configurable: true,
	get() { return getZoteroQuickNoteSource; },
});
Object.defineProperty(module.exports, "parseHubNotesFile", {
	enumerable: true,
	configurable: true,
	get() { return parseHubNotesFile; },
});
Object.defineProperty(module.exports, "parseZoteroQuickNote", {
	enumerable: true,
	configurable: true,
	get() { return parseZoteroQuickNote; },
});
Object.defineProperty(module.exports, "selectZoteroQuickNote", {
	enumerable: true,
	configurable: true,
	get() { return selectZoteroQuickNote; },
});
Object.defineProperty(module.exports, "RectoHubNotesStore", {
	enumerable: true,
	configurable: true,
	get() { return RectoHubNotesStore; },
});
Object.defineProperty(module.exports, "HUB_PAPER_FLAGS", {
	enumerable: true,
	configurable: true,
	get() { return HUB_PAPER_FLAGS; },
});
Object.defineProperty(module.exports, "normalizeHubPaperFlags", {
	enumerable: true,
	configurable: true,
	get() { return normalizeHubPaperFlags; },
});
Object.defineProperty(module.exports, "normalizeHubPaperFlagStore", {
	enumerable: true,
	configurable: true,
	get() { return normalizeHubPaperFlagStore; },
});
Object.defineProperty(module.exports, "normalizeHubEntry", {
	enumerable: true,
	configurable: true,
	get() { return normalizeHubEntry; },
});
Object.defineProperty(module.exports, "buildHubEntries", {
	enumerable: true,
	configurable: true,
	get() { return buildHubEntries; },
});
Object.defineProperty(module.exports, "resolveHubContextSelection", {
	enumerable: true,
	configurable: true,
	get() { return resolveHubContextSelection; },
});
Object.defineProperty(module.exports, "getHubContextActionLockKeys", {
	enumerable: true,
	configurable: true,
	get() { return getHubContextActionLockKeys; },
});
Object.defineProperty(module.exports, "isHubContextActionBlocked", {
	enumerable: true,
	configurable: true,
	get() { return isHubContextActionBlocked; },
});
Object.defineProperty(module.exports, "collectHubContextFiles", {
	enumerable: true,
	configurable: true,
	get() { return collectHubContextFiles; },
});
Object.defineProperty(module.exports, "buildHubFileClipboardCommand", {
	enumerable: true,
	configurable: true,
	get() { return buildHubFileClipboardCommand; },
});
Object.defineProperty(module.exports, "writeHubFilesToClipboard", {
	enumerable: true,
	configurable: true,
	get() { return writeHubFilesToClipboard; },
});
Object.defineProperty(module.exports, "showHubContextMenu", {
	enumerable: true,
	configurable: true,
	get() { return showHubContextMenu; },
});
Object.defineProperty(module.exports, "buildHubFolderFocusCommand", {
	enumerable: true,
	configurable: true,
	get() { return buildHubFolderFocusCommand; },
});
Object.defineProperty(module.exports, "focusHubFolderWindow", {
	enumerable: true,
	configurable: true,
	get() { return focusHubFolderWindow; },
});
Object.defineProperty(module.exports, "openHubSystemFolder", {
	enumerable: true,
	configurable: true,
	get() { return openHubSystemFolder; },
});
Object.defineProperty(module.exports, "positionHubFlagPopover", {
	enumerable: true,
	configurable: true,
	get() { return positionHubFlagPopover; },
});
Object.defineProperty(module.exports, "positionHubActionMenu", {
	enumerable: true,
	configurable: true,
	get() { return positionHubActionMenu; },
});
Object.defineProperty(module.exports, "hubQueryTerms", {
	enumerable: true,
	configurable: true,
	get() { return hubQueryTerms; },
});
Object.defineProperty(module.exports, "hubEntryMatchesQuery", {
	enumerable: true,
	configurable: true,
	get() { return hubEntryMatchesQuery; },
});
Object.defineProperty(module.exports, "hubEntryInCollection", {
	enumerable: true,
	configurable: true,
	get() { return hubEntryInCollection; },
});
Object.defineProperty(module.exports, "hubEntryHasActivity", {
	enumerable: true,
	configurable: true,
	get() { return hubEntryHasActivity; },
});
Object.defineProperty(module.exports, "filterHubEntries", {
	enumerable: true,
	configurable: true,
	get() { return filterHubEntries; },
});
Object.defineProperty(module.exports, "countHubEntriesMatchingQueryOnly", {
	enumerable: true,
	configurable: true,
	get() { return countHubEntriesMatchingQueryOnly; },
});
Object.defineProperty(module.exports, "compareHubTitles", {
	enumerable: true,
	configurable: true,
	get() { return compareHubTitles; },
});
Object.defineProperty(module.exports, "formatHubAuthors", {
	enumerable: true,
	configurable: true,
	get() { return formatHubAuthors; },
});
Object.defineProperty(module.exports, "compareHubText", {
	enumerable: true,
	configurable: true,
	get() { return compareHubText; },
});
Object.defineProperty(module.exports, "compareHubOptionalText", {
	enumerable: true,
	configurable: true,
	get() { return compareHubOptionalText; },
});
Object.defineProperty(module.exports, "sortHubEntries", {
	enumerable: true,
	configurable: true,
	get() { return sortHubEntries; },
});
Object.defineProperty(module.exports, "summarizeHubEntries", {
	enumerable: true,
	configurable: true,
	get() { return summarizeHubEntries; },
});
Object.defineProperty(module.exports, "countHubPaperFlags", {
	enumerable: true,
	configurable: true,
	get() { return countHubPaperFlags; },
});
Object.defineProperty(module.exports, "normalizeReadingStatus", {
	enumerable: true,
	configurable: true,
	get() { return normalizeReadingStatus; },
});