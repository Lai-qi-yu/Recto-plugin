"use strict";

// Paragraph alignment, compare sessions, and translation targets

// Extracted from main.js lines 5094-5480.

const __recto_account = require("../account.js");
const __recto_backend_tasks = require("../backend/tasks.js");
const __recto_document_markdown = require("./markdown.js");
const __recto_document_metadata = require("./metadata.js");
const __recto_reader_editor_extensions = require("../reader/editor-extensions.js");
const __recto_settings_defaults = require("../settings/defaults.js");
const __recto_ui_i18n = require("../ui/i18n.js");
const __recto_zotero_database = require("../zotero/database.js");

// 对照阅读的「行↔块」映射：只读 Markdown 本身（frontmatter 修订绑定 + 行尾短锚点），
// 不依赖 Sidecar。sidecar 目录已是可 Sync 的 `recto/`（T82-B 去掉点前缀），但映射仍只读 md，
// 以便在尚未同步 sidecar 的设备上也能对齐。
const RECTO_ALIGNMENT_ANCHOR_PATTERN = /(?:^|\s)\^rc-(\d{6})(?:-d(\d{2}))?\s*$/;
const RECTO_ALIGNMENT_BLOCKING_ISSUES = new Set([
	"source-binding-missing", "translation-binding-missing", "document-mismatch", "revision-mismatch",
]);

function scanRectoAlignmentBlocks(markdown, verifyMarkers = false) {
	const text = String(markdown || "");
	const lines = text.split("\n");
	const markerEnds = verifyMarkers ? new Set(__recto_reader_editor_extensions.findRectoAnchorRanges(text).map(range => range.to)) : null;
	let cursor = 0;
	if (lines[0]?.replace(/\r$/, "") === "---") {
		const end = lines.findIndex((line, index) => index > 0 && line.replace(/\r$/, "") === "---");
		if (end > 0) cursor = end + 1;
	}
	const blocks = [];
	let lineOffset = 0;
	let blockStart = -1;
	for (let line = 0; line < lines.length; line++) {
		const text = lines[line];
		const lineStart = lineOffset;
		lineOffset += text.length + 1;
		if (line < cursor) continue;
		if (!text.trim()) {
			blockStart = -1;
			continue;
		}
		if (blockStart < 0) blockStart = line;
		const match = text.match(RECTO_ALIGNMENT_ANCHOR_PATTERN);
		if (!match || (markerEnds && !markerEnds.has(lineStart + text.trimEnd().length))) continue;
		blocks.push({
			ordinal: Number(match[1]),
			ordinalText: match[1],
			derivation: match[2] ? Number(match[2]) : 0,
			startLine: blockStart,
			anchorLine: line,
		});
		blockStart = -1;
	}
	return blocks;
}

function buildRectoAlignmentIndex(markdown, verifyMarkers) {
	const binding = __recto_document_metadata.parseRectoFrontmatter(markdown);
	const blocks = scanRectoAlignmentBlocks(markdown, verifyMarkers);
	const byOrdinal = new Map();
	const duplicates = [];
	const seenMarkers = new Set();
	for (const block of blocks) {
		// 一对多派生（^rc-000012-d02）对齐到首块；完全相同的标记才算重复。
		if (!byOrdinal.has(block.ordinal)) byOrdinal.set(block.ordinal, block);
		const marker = `${block.ordinal}:${block.derivation}`;
		if (seenMarkers.has(marker)) duplicates.push(block.ordinalText);
		seenMarkers.add(marker);
	}
	return { binding, blocks, byOrdinal, duplicates };
}

// 两侧顺序变了时保留最多的一组同序锚点，避免向下滚动却把对侧往上拉。
function selectRectoOrderedPairs(pairs) {
	const ends = [];
	const previous = [];
	for (let index = 0; index < pairs.length; index++) {
		const line = pairs[index].translation.anchorLine;
		let low = 0;
		let high = ends.length;
		while (low < high) {
			const middle = (low + high) >>> 1;
			if (pairs[ends[middle]].translation.anchorLine < line) low = middle + 1;
			else high = middle;
		}
		previous[index] = low > 0 ? ends[low - 1] : -1;
		ends[low] = index;
	}
	const ordered = [];
	for (let index = ends.at(-1) ?? -1; index >= 0; index = previous[index]) ordered.push(pairs[index]);
	return ordered.reverse();
}

function createRectoAlignmentMap(sourceMarkdown, translationMarkdown, sourceEdited = false) {
	const source = buildRectoAlignmentIndex(sourceMarkdown, sourceEdited);
	const translation = buildRectoAlignmentIndex(translationMarkdown, sourceEdited);
	const issues = [];
	const sourceBound = Boolean(source.binding && source.binding.documentId && source.binding.sourceRevisionId);
	const translationBound = Boolean(translation.binding && translation.binding.documentId && translation.binding.sourceRevisionId);
	if (!sourceBound) issues.push("source-binding-missing");
	if (!translationBound) issues.push("translation-binding-missing");
	if (sourceBound && translationBound) {
		if (source.binding.documentId !== translation.binding.documentId) issues.push("document-mismatch");
		else if (source.binding.sourceRevisionId !== translation.binding.sourceRevisionId) issues.push("revision-mismatch");
	}
	let pairs = [];
	const ambiguous = new Set([...source.duplicates, ...translation.duplicates]);
	for (const block of source.byOrdinal.values()) {
		const partner = translation.byOrdinal.get(block.ordinal);
		if (partner && (!sourceEdited || !ambiguous.has(block.ordinalText))) {
			pairs.push({ ordinal: block.ordinal, ordinalText: block.ordinalText, source: block, translation: partner });
		}
	}
	if (sourceEdited) pairs = selectRectoOrderedPairs(pairs);
	const unmatchedSource = source.byOrdinal.size - pairs.length;
	const unmatchedTranslation = translation.byOrdinal.size - pairs.length;
	for (const value of source.duplicates) issues.push(`duplicate-source-anchor:${value}`);
	for (const value of translation.duplicates) issues.push(`duplicate-translation-anchor:${value}`);
	if (unmatchedSource) issues.push(`unmatched-source-blocks:${unmatchedSource}`);
	if (unmatchedTranslation) issues.push(`unmatched-translation-blocks:${unmatchedTranslation}`);
	const blocked = issues.some(issue => RECTO_ALIGNMENT_BLOCKING_ISSUES.has(issue));
	const bySourceLine = [...pairs].sort((left, right) => left.source.anchorLine - right.source.anchorLine);
	const byTranslationLine = [...pairs].sort((left, right) => left.translation.anchorLine - right.translation.anchorLine);
	assignRectoAlignmentSpans(bySourceLine, "source");
	assignRectoAlignmentSpans(byTranslationLine, "translation");
	return {
		status: blocked || (!pairs.length && !sourceEdited) ? "unavailable" : (issues.length || sourceEdited ? "degraded" : "ready"),
		sourceEdited,
		syncOrdinals: sourceEdited ? new Set(pairs.map(pair => pair.ordinal)) : null,
		issues,
		stats: {
			pairs: pairs.length,
			sourceBlocks: source.byOrdinal.size,
			translationBlocks: translation.byOrdinal.size,
			unmatchedSource,
			unmatchedTranslation,
		},
		bySourceLine,
		byTranslationLine,
	};
}

// 块跨度用于块内插值：只映射到块首行会让对侧「滚几次才跳一次」。
function assignRectoAlignmentSpans(list, side) {
	for (let index = 0; index < list.length; index++) {
		const block = list[index][side];
		const nextStart = list[index + 1] ? list[index + 1][side].startLine : block.anchorLine + 2;
		block.span = Math.max(1, nextStart - block.startLine);
	}
}

function lookupRectoAlignmentPair(map, side, line) {
	const list = map && (side === "translation" ? map.byTranslationLine : map.bySourceLine);
	if (!Array.isArray(list) || !list.length) return null;
	const target = Number(line);
	if (!Number.isFinite(target)) return null;
	// 取「起始行 <= 目标行」的最后一个块，即视口顶行真正所在的块；目标行在首块之上时取首块。
	// 早期实现按「锚点行 >= 目标行」查找：段落在 Markdown 里是一整行、起始行与锚点行相同，
	// 一旦滚过该行就会选中下一块并把块内进度夹成 0，表现为对侧一段一段跳且总是段首贴顶。
	let low = 0;
	let high = list.length - 1;
	let found = 0;
	while (low <= high) {
		const middle = (low + high) >> 1;
		if (list[middle][side].startLine <= target) {
			found = middle;
			low = middle + 1;
		} else high = middle - 1;
	}
	return list[found];
}

function lookupRectoAlignmentByOrdinal(map, ordinal) {
	const list = map && map.bySourceLine;
	if (!Array.isArray(list)) return null;
	return list.find(pair => pair.ordinal === Number(ordinal)) || null;
}

// 按「块内进度」插值而不是只对齐块首行，滚动才连续；两侧块高不同，块内为线性近似、块边界精确。
function resolveRectoAlignmentScroll(map, fromSide, line) {
	const pair = lookupRectoAlignmentPair(map, fromSide, line);
	if (!pair) return null;
	const toSide = fromSide === "source" ? "translation" : "source";
	const from = pair[fromSide];
	const to = pair[toSide];
	const progress = Math.min(1, Math.max(0, (Number(line) - from.startLine) / from.span));
	return { ordinal: pair.ordinal, ordinalText: pair.ordinalText, line: to.startLine + (progress * to.span) };
}

// 全局折线映射：以两侧当前都渲染出来的对齐块像素 top 为节点，分段线性把驱动侧 scrollTop 映射到对侧。
// 大块（整页图片）也是多节点连续插值，不到块边界才跳；节点外用边段斜率外推，保证一侧动另一侧总跟着动。
// 阅读视图懒渲染，节点只覆盖视口附近约十几个块，但对齐只需在视口附近成立即可。
function mapRectoKnotScroll(knots, driverScrollTop) {
	if (!Array.isArray(knots) || !knots.length) return null;
	const x = Number(driverScrollTop);
	if (!Number.isFinite(x)) return null;
	if (knots.length === 1) return knots[0].follow + (x - knots[0].driver);
	let lo = 0;
	let hi = knots.length - 1;
	if (x <= knots[0].driver) { lo = 0; hi = 1; }
	else if (x >= knots[hi].driver) { lo = knots.length - 2; hi = knots.length - 1; }
	else {
		while (lo + 1 < hi) {
			const mid = (lo + hi) >> 1;
			if (knots[mid].driver <= x) lo = mid; else hi = mid;
		}
	}
	const a = knots[lo];
	const b = knots[hi];
	const span = b.driver - a.driver;
	if (span <= 0) return a.follow;
	const t = (x - a.driver) / span;
	return a.follow + t * (b.follow - a.follow);
}

// 对齐参考点（像素）：不再永远按视野顶端锚点（中文短、每段都比英文高一点），而是随下滑从顶端
// 过渡到视口 focusRatio 处（中偏上），让中部文段基本对齐、上部中文略低、下部中文略高，更好对照。
// 文首 scroll≈0 时偏移为 0（顶端对齐），下滑约 focusRatio 屏高后固定，中间线性过渡。两栏可不同高，
// 用同一屏幕比例换算对侧偏移。
function computeRectoAlignAnchor(driverScroll, driverClientHeight, followClientHeight, focusRatio) {
	const scroll = Math.max(0, Number(driverScroll) || 0);
	const driverHeight = Number(driverClientHeight) || 0;
	const followHeight = Number(followClientHeight) || 0;
	if (!(driverHeight > 0)) return { driverPx: 0, followPx: 0 };
	const driverPx = Math.min(scroll, driverHeight * focusRatio);
	return { driverPx, followPx: (driverPx / driverHeight) * followHeight };
}

// 对照阅读的重启记忆：只存两侧文件路径。重启后 Obsidian 自己会恢复打开的标签/分栏，
// 我们按路径找回那两个叶子重新挂上会话即可；任一路径缺失即视为无记录。
function normalizeRectoCompareSessions(value) {
	const state = value && typeof value === "object" && !Array.isArray(value) ? value : {};
	const readPair = (entry, keys) => {
		if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;
		const result = {};
		for (const key of keys) {
			const path = String(entry[key] || "").trim();
			if (!path) return null;
			result[key] = path;
		}
		return result;
	};
	return {
		dualPane: readPair(state.dualPane, ["sourcePath", "translationPath"]),
		pdfCompare: readPair(state.pdfCompare, ["pdfPath", "mdPath"]),
	};
}

// 驱动方锁：谁在滚谁说了算，被动侧的滚动事件一律不回推，否则两侧互相纠正会抖动、向上滚会被弹回。
function decideRectoScrollDriver(driver, side) {
	if (driver && driver !== side) return { accept: false, driver };
	return { accept: true, driver: side };
}

// ── T56 PDF 对照阅读：点译文/原文块 → PDF 跳到来源页并叠一层淡出框（单向）。
// 数据只来自 Sidecar 的 page + bbox，不重新解析、不猜页。以下均为纯函数，便于单测。

// 从论文任一文件名取 stem：PDF、原文 en-、译文 ch-、摘要 br- 都进入同一对照模式。
function resolveRectoPaperStem(fileName) {
	const name = String(fileName || "");
	if (/\.pdf$/i.test(name)) return name.replace(/\.pdf$/i, "") || null;
	if (!/\.md$/i.test(name)) return null;
	const base = name.replace(/\.md$/i, "");
	for (const prefix of [__recto_settings_defaults.EN_MARKDOWN_PREFIX, __recto_settings_defaults.CH_MARKDOWN_PREFIX, __recto_settings_defaults.SUMMARY_FILE_PREFIX]) {
		if (base.startsWith(prefix)) return base.slice(prefix.length) || null;
	}
	return null;
}

// ── T84-S 翻译任意 Markdown ────────────────────────────────────────
// 判据只有一个：任务上带没带 `markdownPath`。与 T84 的 `isRectoExternalTask` 同一个套路——
// 一个字段决定走哪条分叉，免得多处各判各的。
function isRectoMarkdownTranslationTask(task) {
	return !!String((task && task.markdownPath) || "").trim();
}

/**
 * 与 `buildExternalPdfRecordId` 同一个道理：`recordId` 正是 `hasPendingBackendTaskForRecord`
 * 的键，**没有它守卫直接返回空、等于零重复提交防护**——连点两次命令就会提交两个任务、扣两次费。
 * 由 vault 相对路径确定性派生（不是随机、也不是文件名：同名文件在不同目录是两篇）。
 */
// 提交前报价用的估算分母，与后端 `TRANSLATION_CHARS_PER_CREDIT` 是同一个数，**改一边要改两边**
// （同不变量 11 那几个跨仓数字）。这条路比 PDF 强的地方就在于 md 已经在手上、动手前就能数字符，
// 所以能在花钱之前给出量级。**真实计费一律以后端重算为准**（不变量 11：客户端估的量不参与计费），
// 这里刻意不排除 preserve 单元，估出来只会略高——宁可多报也不要少报。
const RECTO_TRANSLATION_CHARS_PER_PAGE = 3000;

/** 提交前的量级估算：非代码/公式块的正文长度 → 等效页数。只用于报价文案。 */
function estimateRectoMarkdownTranslationPages(markdown) {
	const body = __recto_document_markdown.stripRectoMarkdownFrontMatter(String(markdown == null ? "" : markdown).replace(/\r\n?/g, "\n")).body;
	const chars = __recto_document_markdown.splitRectoMarkdownBlocks(body)
		.filter(piece => piece.kind !== "code" && piece.kind !== "formula")
		.reduce((total, piece) => total + piece.text.length, 0);
	return { chars, pages: chars > 0 ? Math.max(1, Math.ceil(chars / RECTO_TRANSLATION_CHARS_PER_PAGE)) : 0 };
}

function estimateRectoSidecarTranslationPages(sidecarText) {
	try {
		const sidecar = typeof sidecarText === "string" ? JSON.parse(sidecarText) : sidecarText;
		const pages = sidecar && Array.isArray(sidecar.pages) ? sidecar.pages.length : 0;
		return pages > 0 ? pages : null;
	} catch {
		return null;
	}
}

// Selection planning never removes persisted tasks or outputs. Each record is considered once.
function partitionRectoBatchTasks(tasks, state = {}) {
	const runnable = [], skipped = [], seen = new Set();
	const pending = new Set(state.pendingRecordIds || []);
	const completed = new Set(state.completedRecordIds || []);
	for (const original of tasks || []) {
		const task = { ...original, recordId: String(original.recordId || original.folder || original.name || "") };
		if (seen.has(task.recordId)) continue;
		seen.add(task.recordId);
		const reason = pending.has(task.recordId) ? "pending" : completed.has(task.recordId) ? "completed"
			: !task.recordId || (state.checkPdf !== false && !task.translateOnly && !task.path) ? "unavailable" : "";
		if (reason) skipped.push({ task, reason });
		else runnable.push(task);
	}
	return { runnable, skipped };
}

function describeTranslationQuote(settings, requiredPages) {
	const view = __recto_account.describeBackendAccountView(settings);
	const required = Number(requiredPages);
	if (!Number.isFinite(required) || required <= 0) {
		return { active: false, known: false, required: 0, available: null, shortfall: 0, text: "" };
	}
	const balance = view.translationPages;
	const known = !!(balance && balance.known);
	const available = known ? balance.available : null;
	const shortfall = known ? Math.max(0, required - available) : 0;
	const requiredText = __recto_backend_tasks.formatTranslationPages(required);
	let text = __recto_ui_i18n.rectoUiText("markdown.quote", { required: requiredText });
	if (known) text += __recto_ui_i18n.rectoUiText("markdown.quoteAvailable", { available: __recto_backend_tasks.formatTranslationPages(available) });
	if (shortfall > 0) text += __recto_ui_i18n.rectoUiText("markdown.quoteShortfall", { shortfall: __recto_backend_tasks.formatTranslationPages(shortfall) });
	return { active: true, known, required, available, shortfall, text };
}

function buildRectoMarkdownRecordId(markdownPath) {
	const normalized = String(markdownPath == null ? "" : markdownPath).replace(/\\/g, "/").trim();
	return normalized ? `md::${__recto_zotero_database.shortStableId(normalized.toLowerCase(), 12)}` : "";
}

/**
 * 译文落点：**原文同目录**的 `ch-<stem>.md`。
 *
 * 原文若本来就是我们自己的产物 `en-<stem>.md`（T84 的库外转换、库内论文），译文就叫
 * `ch-<stem>.md`——与库内命名逐字一致，于是**双栏靠既有的前缀配对就能认出来，不需要任何新逻辑**。
 * 用户自己的 `我的剪藏.md` 则得到 `ch-我的剪藏.md`，那条要靠译文 frontmatter 里记的原文路径配对。
 */
function resolveRectoMarkdownTranslationTarget(markdownPath, language = null) {
	const clean = String(markdownPath || "").replace(/\\/g, "/").replace(/\/+/g, "/");
	if (!clean || !/\.md$/i.test(clean)) return null;
	const slash = clean.lastIndexOf("/");
	const folder = slash >= 0 ? clean.slice(0, slash) : "";
	const name = (slash >= 0 ? clean.slice(slash + 1) : clean).replace(/\.md$/i, "");
	if (!name) return null;
	const fromRectoSource = name.startsWith(__recto_settings_defaults.EN_MARKDOWN_PREFIX);
	const stem = language && name.startsWith("src-") ? name.slice(4) : fromRectoSource ? name.slice(__recto_settings_defaults.EN_MARKDOWN_PREFIX.length) : name;
	if (!stem) return null;
	// 已经是译文的不该再翻一次——`ch-` 开头意味着这就是上一次的产物。
	if (!language && name.startsWith(__recto_settings_defaults.CH_MARKDOWN_PREFIX)) return null;
	return {
		folder,
		sourceName: name,
		stem,
		fromRectoSource,
		targetPath: language ? __recto_document_metadata.documentArtifactPath(folder, stem, language.prefix) : `${folder ? `${folder}/` : ""}${__recto_settings_defaults.CH_MARKDOWN_PREFIX}${stem}.md`,
	};
}

// T84-S：译文 frontmatter 记一条原文路径，**双栏配对靠它**——用户的「我的剪藏.md」剥不出
// `en-`/`ch-` 前缀，既有的命名约定永远配不上它。库内产物与 `en-<stem>.md` 的补译不写这一条，
// 它们本来就靠命名配对（库内行为因此一个字不变）。值走 JSON 双引号：路径里可能有空格、冒号
// 或中文，裸写会把 YAML 解析弄坏。
const RECTO_TRANSLATION_SOURCE_PATH_KEY = "recto-source-path";
function withRectoTranslationSourcePath(markdown, sourcePath) {
	const clean = String(sourcePath || "").trim();
	const text = String(markdown == null ? "" : markdown);
	if (!clean || !/^---\n/.test(text)) return text;
	const end = text.indexOf("\n---", 3);
	if (end < 0) return text;
	return `${text.slice(0, end)}\n${RECTO_TRANSLATION_SOURCE_PATH_KEY}: ${JSON.stringify(clean)}${text.slice(end)}`;
}

Object.defineProperty(module.exports, "RECTO_ALIGNMENT_ANCHOR_PATTERN", {
	enumerable: true,
	configurable: true,
	get() { return RECTO_ALIGNMENT_ANCHOR_PATTERN; },
});
Object.defineProperty(module.exports, "RECTO_ALIGNMENT_BLOCKING_ISSUES", {
	enumerable: true,
	configurable: true,
	get() { return RECTO_ALIGNMENT_BLOCKING_ISSUES; },
});
Object.defineProperty(module.exports, "scanRectoAlignmentBlocks", {
	enumerable: true,
	configurable: true,
	get() { return scanRectoAlignmentBlocks; },
});
Object.defineProperty(module.exports, "buildRectoAlignmentIndex", {
	enumerable: true,
	configurable: true,
	get() { return buildRectoAlignmentIndex; },
});
Object.defineProperty(module.exports, "selectRectoOrderedPairs", {
	enumerable: true,
	configurable: true,
	get() { return selectRectoOrderedPairs; },
});
Object.defineProperty(module.exports, "createRectoAlignmentMap", {
	enumerable: true,
	configurable: true,
	get() { return createRectoAlignmentMap; },
});
Object.defineProperty(module.exports, "assignRectoAlignmentSpans", {
	enumerable: true,
	configurable: true,
	get() { return assignRectoAlignmentSpans; },
});
Object.defineProperty(module.exports, "lookupRectoAlignmentPair", {
	enumerable: true,
	configurable: true,
	get() { return lookupRectoAlignmentPair; },
});
Object.defineProperty(module.exports, "lookupRectoAlignmentByOrdinal", {
	enumerable: true,
	configurable: true,
	get() { return lookupRectoAlignmentByOrdinal; },
});
Object.defineProperty(module.exports, "resolveRectoAlignmentScroll", {
	enumerable: true,
	configurable: true,
	get() { return resolveRectoAlignmentScroll; },
});
Object.defineProperty(module.exports, "mapRectoKnotScroll", {
	enumerable: true,
	configurable: true,
	get() { return mapRectoKnotScroll; },
});
Object.defineProperty(module.exports, "computeRectoAlignAnchor", {
	enumerable: true,
	configurable: true,
	get() { return computeRectoAlignAnchor; },
});
Object.defineProperty(module.exports, "normalizeRectoCompareSessions", {
	enumerable: true,
	configurable: true,
	get() { return normalizeRectoCompareSessions; },
});
Object.defineProperty(module.exports, "decideRectoScrollDriver", {
	enumerable: true,
	configurable: true,
	get() { return decideRectoScrollDriver; },
});
Object.defineProperty(module.exports, "resolveRectoPaperStem", {
	enumerable: true,
	configurable: true,
	get() { return resolveRectoPaperStem; },
});
Object.defineProperty(module.exports, "isRectoMarkdownTranslationTask", {
	enumerable: true,
	configurable: true,
	get() { return isRectoMarkdownTranslationTask; },
});
Object.defineProperty(module.exports, "RECTO_TRANSLATION_CHARS_PER_PAGE", {
	enumerable: true,
	configurable: true,
	get() { return RECTO_TRANSLATION_CHARS_PER_PAGE; },
});
Object.defineProperty(module.exports, "estimateRectoMarkdownTranslationPages", {
	enumerable: true,
	configurable: true,
	get() { return estimateRectoMarkdownTranslationPages; },
});
Object.defineProperty(module.exports, "estimateRectoSidecarTranslationPages", {
	enumerable: true,
	configurable: true,
	get() { return estimateRectoSidecarTranslationPages; },
});
Object.defineProperty(module.exports, "partitionRectoBatchTasks", {
	enumerable: true,
	configurable: true,
	get() { return partitionRectoBatchTasks; },
});
Object.defineProperty(module.exports, "describeTranslationQuote", {
	enumerable: true,
	configurable: true,
	get() { return describeTranslationQuote; },
});
Object.defineProperty(module.exports, "buildRectoMarkdownRecordId", {
	enumerable: true,
	configurable: true,
	get() { return buildRectoMarkdownRecordId; },
});
Object.defineProperty(module.exports, "resolveRectoMarkdownTranslationTarget", {
	enumerable: true,
	configurable: true,
	get() { return resolveRectoMarkdownTranslationTarget; },
});
Object.defineProperty(module.exports, "RECTO_TRANSLATION_SOURCE_PATH_KEY", {
	enumerable: true,
	configurable: true,
	get() { return RECTO_TRANSLATION_SOURCE_PATH_KEY; },
});
Object.defineProperty(module.exports, "withRectoTranslationSourcePath", {
	enumerable: true,
	configurable: true,
	get() { return withRectoTranslationSourcePath; },
});