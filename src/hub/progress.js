"use strict";

// Batch progress, Hub selection, and queue display

// Extracted from main.js lines 9583-9907.

const __recto_backend_model = require("../backend/model.js");
const __recto_backend_tasks = require("../backend/tasks.js");
const __recto_diagnostics = require("../diagnostics.js");
const __recto_hub_model = require("./model.js");
const __recto_settings_defaults = require("../settings/defaults.js");
const __recto_ui_i18n = require("../ui/i18n.js");
const __recto_zotero_metadata = require("../zotero/metadata.js");

// ── 批次进度模型（T81 第三轮） ───────────────────────────────────────
//
// 权重取 T81-C 基线的量级：解析是压倒性的长阶段，翻译次之，其余都很短。
// 不要译文时把翻译那份摊给解析，否则进度条会在 83% 处直接跳到底。
const BATCH_PHASE_WEIGHTS = { submit: 0.02, upload: 0.08, processing: 0.55, summary: 0.15, translation: 0.17, write: 0.03 };
const BATCH_PHASE_LABELS = {
	submit: "提交",
	upload: "上传",
	queued: "云端排队",
	finalizing: "整理结果",
	processing: "解析",
	summary: "摘要",
	translation: "翻译",
	write: "写回",
};
const BATCH_DISPLAY_TEXT_KEYS = Object.freeze({
	"一键导入 Zotero 论文库": "progress.importZotero",
	"转换": "progress.convert", "转换并翻译": "progress.convertTranslate", "翻译": "progress.translate",
	"扫描 Zotero": "progress.scanZotero", "扫描": "progress.scan",
	"等待选择": "progress.waitChoice", "建立论文对象": "progress.createObjects",
	"建档": "progress.createRecord", "等待确认": "progress.waitConfirm",
	"保存论文对象": "progress.saveObjects", "导入本地 PDF": "progress.importPdf",
	"复制 PDF": "progress.copyPdf", "写入索引": "progress.writeIndex",
	"Zotero 导入完成": "progress.importDone", "Zotero 导入待修复": "progress.importIncomplete",
	"Zotero 导入已中断": "progress.importCancelled", "提交译文": "progress.submitTranslation",
	"上传论文内容": "progress.uploadContent", "排队": "progress.queue",
	"取译文": "progress.fetchTranslation", "写回译文": "progress.writeTranslation",
	"取结果": "progress.fetchResult", "已完成": "progress.finished",
	"已中止": "progress.stopped", "已失败": "progress.failedStatus",
	"已完成一篇": "progress.completedOne", "上一篇失败": "progress.previousFailed",
	"云端继续处理": "progress.cloudPending",
	"云端排队": "progress.phase.queued", "整理结果": "progress.phase.finalizing",
});
function localizeBatchDisplayText(value, fallbackKey = "progress.inProgress") {
	const raw = String(value || "");
	const key = BATCH_DISPLAY_TEXT_KEYS[raw];
	if (key) return __recto_ui_i18n.rectoUiText(key);
	const failed = raw.match(/^完成，(\d+) 篇失败$/);
	if (failed) return __recto_ui_i18n.rectoUiText("progress.finishedWithFailures", { count: failed[1] });
	const groups = raw.match(/^(\d+) 组多 PDF$/);
	if (groups) return __recto_ui_i18n.rectoUiText("progress.pdfGroups", { count: groups[1] });
	const papers = raw.match(/^(\d+) 篇(待复制)?$/);
	if (papers) return __recto_ui_i18n.rectoUiText(papers[2] ? "progress.pendingCopy" : "progress.paperCount", { count: papers[1] });
	return !fallbackKey || __recto_ui_i18n.activeRectoUiLocale === "zh-CN" || !/[\u3400-\u9fff]/.test(raw) ? raw : __recto_ui_i18n.rectoUiText(fallbackKey);
}
// 旧后端缺少 processingStage 时按原公开状态回退；排队与解析分别显示。
const BACKEND_STATUS_PHASES = {
	awaiting_upload: "upload",
	uploaded: "queued",
	queued: "queued",
	processing_submitted: "processing",
	processing: "processing",
	summary_running: "summary",
	translation_running: "translation",
	ready: "write",
};
const BATCH_PHASE_ORDER = ["submit", "upload", "processing", "summary", "translation", "write"];
// setStage 传的中文阶段名 → 权重键。导入等非转换任务传别的字符串，取不到就保持原阶段。
const BATCH_STAGE_PHASES = {
	提交: "submit",
	上传: "upload",
	排队: "queued",
	解析: "processing",
	摘要: "summary",
	翻译: "translation",
	取结果: "write",
	写回: "write",
	读取文档: "submit",
	读取论文内容: "submit",
	提交译文: "submit",
	上传论文内容: "upload",
	取译文: "write",
	写回译文: "write",
};
// setStage 与 setProgress 共用的同一条判定，绝不各写一份（T85-B 修的就是它们漂开之后的事故：
// setProgress 曾无条件写死 phase = "submit"，把一键导入的「扫描 / 建档 / 复制 PDF」三个真阶段
// 全丢掉，状态栏画出「12/214 ▱▱▱ 3% · 提交」——百分比是假的，「提交」是转换流水线的术语）。
// 转换流水线用 done / failed 报「一篇结束、下一篇还没开始」，它们不是阶段名：单独归到流水线
// 起点 submit 上，进度就停在「已完成 N 篇」的边界。其余认不出的阶段名一律 phase 留空，
// describeBatchStatusLine 于是不画进度条、只如实报阶段文字——不假装有可加权的进度。
function resolveBatchProgressStage(stage) {
	const text = String(stage || "");
	if (text === "done") return { phase: "submit", stage: "已完成一篇" };
	if (text === "failed") return { phase: "submit", stage: "上一篇失败" };
	return { phase: BATCH_STAGE_PHASES[text] || "", stage: text };
}

// 电子风字符进度条：状态栏里没法画 DOM 进度条，用方块拼；spinner 负责「长阶段还活着」。
const BATCH_BAR_GLYPHS = { full: "▰", empty: "▱" };
const BATCH_BAR_WIDTH = 8;
const BATCH_SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

// 单篇内部的完成比例。子进度只在它所属的那个阶段里插值，拿不到就停在阶段起点——
// 长阶段里假装匀速爬是骗人的，让 spinner 表示「在动」更诚实。
function computeBatchItemFraction(phase, wantsTranslation, sub, wantsSummary = true, translateOnly = false) {
	const weights = translateOnly ? { submit: 0.02, upload: 0.08, processing: 0, summary: 0, translation: 0.85, write: 0.05 } : { ...BATCH_PHASE_WEIGHTS };
	if (!wantsTranslation) {
		weights.processing += weights.translation;
		weights.translation = 0;
	}
	// T83-I：关掉摘要时同理——不摊掉这 0.15，进度条会在摘要那一格空等再直接跳到底。
	if (!wantsSummary) {
		weights.processing += weights.summary;
		weights.summary = 0;
	}
	const total = BATCH_PHASE_ORDER.reduce((sum, key) => sum + weights[key], 0) || 1;
	const index = BATCH_PHASE_ORDER.indexOf(phase);
	if (index < 0) return 0;
	let done = 0;
	for (let i = 0; i < index; i++) done += weights[BATCH_PHASE_ORDER[i]];
	const inner = sub && Number(sub.total) > 0
		? Math.max(0, Math.min(1, Number(sub.done) / Number(sub.total)))
		: 0;
	done += weights[phase] * inner;
	return Math.max(0, Math.min(1, done / total));
}

// 篇间按文件字节数加权：等分会让一篇 40 页和一篇 4 页推动同样多，进度与实际耗时严重脱节。
// 字节数取不到就退回等分。
function computeBatchProgressFraction(state) {
	const sizes = Array.isArray(state && state.sizes) ? state.sizes.map(value => Math.max(0, Number(value) || 0)) : [];
	const total = Math.max(0, Number(state && state.total) || sizes.length);
	if (!total) return 0;
	if (Number(state.current) >= total) return 1;
	const index = Math.max(0, Math.min(total - 1, Number(state && state.index) || 0));
	const useSizes = sizes.length === total && sizes.every(value => value > 0);
	const weights = useSizes ? sizes : new Array(total).fill(1);
	const sum = weights.reduce((acc, value) => acc + value, 0) || 1;
	let done = 0;
	for (let i = 0; i < index; i++) done += weights[i];
	done += weights[index] * computeBatchItemFraction(state.phase, state.wantsTranslation, state.sub, state.wantsSummary !== false, state.translateOnly === true);
	return Math.max(0, Math.min(1, done / sum));
}

function renderBatchBar(fraction, width = BATCH_BAR_WIDTH) {
	const size = Math.max(1, Number(width) || BATCH_BAR_WIDTH);
	const filled = Math.max(0, Math.min(size, Math.round(Math.max(0, Math.min(1, Number(fraction) || 0)) * size)));
	return BATCH_BAR_GLYPHS.full.repeat(filled) + BATCH_BAR_GLYPHS.empty.repeat(size - filled);
}

// 状态栏一行：spinner + 标签 + 字符条 + 篇数 + 阶段（子进度有就带上真实数字）。
function describeBatchStatusLine(progress, tick = 0) {
	const snapshot = progress && typeof progress === "object" ? progress : null;
	if (!snapshot || !snapshot.label) return "";
	if (snapshot.finished) return __recto_ui_i18n.rectoUiText("progress.prefix", { status: localizeBatchDisplayText(snapshot.stage || "已完成", "progress.finished") });
	const fraction = Number.isFinite(snapshot.fraction) ? snapshot.fraction : 0;
	const spinner = BATCH_SPINNER_FRAMES[Math.abs(Math.floor(tick)) % BATCH_SPINNER_FRAMES.length];
	const counter = snapshot.total > 1 ? ` ${Math.min(snapshot.total, snapshot.index + 1)}/${snapshot.total}` : "";
	// 阶段不在转换流水线里（导入、删除等复用同一个进度条）时不画进度条：
	// 那些操作没有可加权的阶段，画出来的百分比是假的。
	if (!snapshot.phase) return `${spinner} ${localizeBatchDisplayText(snapshot.label, "progress.defaultLabel")}${counter}${snapshot.stage ? ` · ${localizeBatchDisplayText(snapshot.stage)}` : ""}`;
	const phaseLabel = __recto_ui_i18n.rectoUiText(`progress.phase.${snapshot.phase}`);
	const sub = snapshot.sub && Number(snapshot.sub.total) > 0
		? ` ${snapshot.sub.done}/${snapshot.sub.total}${snapshot.phase === "processing" ? __recto_ui_i18n.rectoUiText("progress.pages") : ""}`
		: "";
	const failed = snapshot.failed ? ` · ${__recto_ui_i18n.rectoUiText("progress.failed", { count: snapshot.failed })}` : "";
	if (!sub || ["queued", "finalizing"].includes(snapshot.phase)) {
		return `${spinner} ${localizeBatchDisplayText(snapshot.label, "progress.defaultLabel")}${counter} · ${phaseLabel}${failed}`;
	}
	return `${spinner} ${localizeBatchDisplayText(snapshot.label, "progress.defaultLabel")}${counter} ${renderBatchBar(fraction)} ${Math.round(fraction * 100)}% · ${phaseLabel}${sub}${failed}`;
}

// ── Hub 多选与批量操作（T81 第二轮） ─────────────────────────────────

// Shift 范围选：锚点与目标都必须在当前可见列表里，否则不选（筛选变了就不该凭旧锚点选东西）。
function resolveHubRangeSelection(visible, anchorRecordId, targetRecordId) {
	const list = visible || [];
	const from = list.findIndex(entry => entry.recordId === anchorRecordId);
	const to = list.findIndex(entry => entry.recordId === targetRecordId);
	if (from < 0 || to < 0) return [];
	const start = Math.min(from, to);
	const end = Math.max(from, to);
	return list.slice(start, end + 1).map(entry => entry.recordId);
}

// 批量面板的分组。已转换但没译文的单独一档：它和「未转换」的差别在于只需要翻译一段
// （T81-S 起可以只翻译），转换那段既不重跑也不重复计费，所以两者的篇数必须分开算。
function summarizeHubSelection(entries) {
	const summary = { total: 0, unconverted: 0, convertedWithoutTranslation: 0, translated: 0, partialTranslation: 0 };
	for (const entry of entries || []) {
		summary.total++;
		if (entry.conversionStatus !== "converted") summary.unconverted++;
		else if (entry.hasPartialTranslation) summary.partialTranslation++;
		else if (entry.hasTranslation) summary.translated++;
		else summary.convertedWithoutTranslation++;
	}
	return summary;
}

// 筛选面包屑：分类与阅读状态是两个独立维度，同时生效时必须两条都摆出来，
// 否则用户只看到高亮的那一个，会以为另一个没在筛（T81 第二轮用户报告的困扰）。
function describeHubFilterCrumbs(filters = {}) {
	const crumbs = [];
	const status = __recto_hub_model.HUB_STATUS_FILTERS.includes(filters.status) ? filters.status : "all";
	const conversion = __recto_hub_model.HUB_CONVERSION_FILTERS.includes(filters.conversion) ? filters.conversion : "all";
	if (status !== "all") {
		crumbs.push({ key: "status", label: __recto_hub_model.HUB_STATUS_FILTER_LABELS[status] || __recto_settings_defaults.READING_STATUS_LABELS[status] || status });
	}
	if (conversion !== "all") crumbs.push({ key: "conversion", label: __recto_hub_model.HUB_CONVERSION_LABELS[conversion] || conversion });
	if (__recto_hub_model.HUB_PAPER_FLAGS.some(item => item.id === filters.flag)) crumbs.push({ key: "flag", label: __recto_ui_i18n.rectoUiText(`hub.flag.${filters.flag}`) });
	const collectionPath = String(filters.collectionPath || "");
	if (collectionPath) crumbs.push({ key: "collection", label: __recto_zotero_metadata.splitZoteroCollectionPath(collectionPath).join(" / ") });
	const query = String(filters.query || "").trim();
	if (query) crumbs.push({ key: "query", label: `“${query}”` });
	return crumbs;
}

// 搜索命中高亮：把一行文本切成命中/未命中片段。命中判定与 hubEntryMatchesQuery 同源
// （空白拆词、大小写不敏感），否则会出现「筛进来了但一个词都不高亮」。
function splitHubQueryMatches(text, query) {
	const source = String(text == null ? "" : text);
	const terms = __recto_hub_model.hubQueryTerms(query);
	if (!source || !terms.length) return [{ text: source, match: false }];
	const lower = source.toLowerCase();
	const hits = [];
	for (const term of terms) {
		let from = 0;
		for (;;) {
			const at = lower.indexOf(term, from);
			if (at < 0) break;
			hits.push([at, at + term.length]);
			from = at + 1;
		}
	}
	if (!hits.length) return [{ text: source, match: false }];
	hits.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
	const merged = [];
	for (const [start, end] of hits) {
		const last = merged[merged.length - 1];
		if (last && start <= last[1]) last[1] = Math.max(last[1], end);
		else merged.push([start, end]);
	}
	const parts = [];
	let cursor = 0;
	for (const [start, end] of merged) {
		if (start > cursor) parts.push({ text: source.substring(cursor, start), match: false });
		parts.push({ text: source.substring(start, end), match: true });
		cursor = end;
	}
	if (cursor < source.length) parts.push({ text: source.substring(cursor), match: false });
	return parts;
}

// 详情栏作者收行：按人数截断而不是按视觉行数，展开与否都能准确说出藏了几位。
function describeHubAuthorLines(authors, limit = __recto_hub_model.HUB_DETAIL_AUTHOR_LIMIT) {
	const list = (authors || []).map(item => __recto_zotero_metadata.cleanDisplayText(item)).filter(Boolean);
	const max = Math.max(1, Number(limit) || __recto_hub_model.HUB_DETAIL_AUTHOR_LIMIT);
	if (list.length <= max) return { shown: list, hidden: 0, total: list.length };
	return { shown: list.slice(0, max), hidden: list.length - max, total: list.length };
}

// DOI 既可能存成裸号也可能存成整条链接；展示一律用裸号，跳转一律补 doi.org。
function describeHubIdentifier(kind, value) {
	const raw = __recto_zotero_metadata.cleanDisplayText(value);
	if (!raw) return null;
	if (kind === "doi") {
		const bare = raw.replace(/^\s*(?:doi:\s*)?(?:https?:\/\/(?:dx\.)?doi\.org\/)?/i, "").trim();
		if (!bare) return null;
		return { kind, text: bare, url: `https://doi.org/${encodeURI(bare)}` };
	}
	return { kind, text: raw, url: /^https?:\/\//i.test(raw) ? raw : "" };
}

// 队列条只做一件事：把「已提交但还没写回本地」这份持久化状态显示出来（关掉 Obsidian 也不丢）。
// 进度归状态栏，这里不再画进度轨道——两者寿命完全不同，混在一条里就是第三轮用户抱怨的杂乱。
//
// T81-R 撤掉了「超过 18 小时就警告」：按时长警告是噪音——Obsidian 开着且已登录时恢复自己
// 每 15 秒就写回了，19 小时前提交、刚回来正常写回的任务被弹红字毫无意义；而真正该说话的是
// 「恢复被卡住」这件事，它与时长无关（30 分钟前提交但没登录才是危险的）。
// 因此现在只按**原因**报警：写回反复失败（blocked）或恢复受阻（没登录/连不上）。
// 24 小时窗口改为在上传确认弹窗里一次性告知，见 confirmBackendRealProviderRun。
const HUB_QUEUE_RESULT_TTL_HOURS = 24;

function formatHubQueueAge(ageMs) {
	const minutes = Math.floor(Math.max(0, Number(ageMs) || 0) / 60000);
	if (minutes < 1) return __recto_ui_i18n.rectoUiText("time.justNow");
	if (minutes < 60) return __recto_ui_i18n.rectoUiText("time.minutesAgo", { count: minutes });
	const hours = Math.floor(minutes / 60);
	if (hours < 24) return __recto_ui_i18n.rectoUiText("time.hoursAgo", { count: hours });
	return __recto_ui_i18n.rectoUiText("time.daysAgo", { count: Math.floor(hours / 24) });
}

// activeRunId：当前正在跑的那一批的身份。归属它的条目不进队列条——它们正被前台循环盯着，
// 显示成「已提交待写回 · 立即恢复」是错的（T81-T：用户截图里状态栏「2/2 99% 写回」和队列条
// 「待写回 4 分钟前」说的是同一篇）。批次结束、崩溃或重启后没有运行匹配得上，条目立刻现身，
// 那时它确实滞留、显示才对。过滤只发生在显示层，登记数据一个字不动。
function buildHubQueueView(pendingTasks, nowMs = 0, activeRunId = "") {
	const now = Number(nowMs) || 0;
	const owner = String(activeRunId || "");
	const rows = [];
	for (const entry of __recto_backend_tasks.normalizePendingBackendTasks(pendingTasks)) {
		if (owner && entry.ownerRunId === owner) continue;
		const task = entry.task || {};
		const createdMs = Date.parse(entry.createdAt || "");
		const ageMs = now && Number.isFinite(createdMs) ? Math.max(0, now - createdMs) : null;
		rows.push({
			taskId: entry.taskId,
			recordId: entry.recordId || String(task.recordId || ""),
			name: String(task.name || task.recordId || entry.recordId || __recto_ui_i18n.rectoUiText("hub.untitledPaper")),
			status: entry.status,
			processingStage: __recto_backend_tasks.resolveBackendProcessingStage(entry.status, entry.processingStage),
			kind: (task.resumeTranslationSubmit || task.resumeConversionSubmit) && __recto_backend_model.BACKEND_ABANDONED_PRE_SUBMIT_STATUSES.has(String(entry.status).toLowerCase())
				? "pending" : __recto_backend_tasks.classifyRecoveredBackendTaskStatus(entry.status),
			ageMs,
			ageText: ageMs === null ? "" : formatHubQueueAge(ageMs),
			// blocked = 写回反复以同一个错误失败，自动重试已停止，需要用户处置。
			blocked: !!entry.blocked,
			failure: entry.lastFailure
				? __recto_diagnostics.getUserFacingErrorMessage(entry.lastFailure, __recto_ui_i18n.rectoUiText("error.writeback"))
				: "",
		});
	}
	const counts = { pending: 0, ready: 0, failed: 0, blocked: 0 };
	let oldestAgeMs = null;
	for (const row of rows) {
		if (row.kind === "ready") counts.ready++;
		else if (row.kind === "pending") counts.pending++;
		else counts.failed++;
		if (row.blocked) counts.blocked++;
		if (row.ageMs !== null && (oldestAgeMs === null || row.ageMs > oldestAgeMs)) oldestAgeMs = row.ageMs;
	}
	return {
		rows,
		counts,
		oldestAgeMs,
		oldestAgeText: oldestAgeMs === null ? "" : formatHubQueueAge(oldestAgeMs),
		empty: !rows.length,
	};
}

Object.defineProperty(module.exports, "BATCH_PHASE_WEIGHTS", {
	enumerable: true,
	configurable: true,
	get() { return BATCH_PHASE_WEIGHTS; },
});
Object.defineProperty(module.exports, "BATCH_PHASE_LABELS", {
	enumerable: true,
	configurable: true,
	get() { return BATCH_PHASE_LABELS; },
});
Object.defineProperty(module.exports, "BATCH_DISPLAY_TEXT_KEYS", {
	enumerable: true,
	configurable: true,
	get() { return BATCH_DISPLAY_TEXT_KEYS; },
});
Object.defineProperty(module.exports, "localizeBatchDisplayText", {
	enumerable: true,
	configurable: true,
	get() { return localizeBatchDisplayText; },
});
Object.defineProperty(module.exports, "BACKEND_STATUS_PHASES", {
	enumerable: true,
	configurable: true,
	get() { return BACKEND_STATUS_PHASES; },
});
Object.defineProperty(module.exports, "BATCH_PHASE_ORDER", {
	enumerable: true,
	configurable: true,
	get() { return BATCH_PHASE_ORDER; },
});
Object.defineProperty(module.exports, "BATCH_STAGE_PHASES", {
	enumerable: true,
	configurable: true,
	get() { return BATCH_STAGE_PHASES; },
});
Object.defineProperty(module.exports, "resolveBatchProgressStage", {
	enumerable: true,
	configurable: true,
	get() { return resolveBatchProgressStage; },
});
Object.defineProperty(module.exports, "BATCH_BAR_GLYPHS", {
	enumerable: true,
	configurable: true,
	get() { return BATCH_BAR_GLYPHS; },
});
Object.defineProperty(module.exports, "BATCH_BAR_WIDTH", {
	enumerable: true,
	configurable: true,
	get() { return BATCH_BAR_WIDTH; },
});
Object.defineProperty(module.exports, "BATCH_SPINNER_FRAMES", {
	enumerable: true,
	configurable: true,
	get() { return BATCH_SPINNER_FRAMES; },
});
Object.defineProperty(module.exports, "computeBatchItemFraction", {
	enumerable: true,
	configurable: true,
	get() { return computeBatchItemFraction; },
});
Object.defineProperty(module.exports, "computeBatchProgressFraction", {
	enumerable: true,
	configurable: true,
	get() { return computeBatchProgressFraction; },
});
Object.defineProperty(module.exports, "renderBatchBar", {
	enumerable: true,
	configurable: true,
	get() { return renderBatchBar; },
});
Object.defineProperty(module.exports, "describeBatchStatusLine", {
	enumerable: true,
	configurable: true,
	get() { return describeBatchStatusLine; },
});
Object.defineProperty(module.exports, "resolveHubRangeSelection", {
	enumerable: true,
	configurable: true,
	get() { return resolveHubRangeSelection; },
});
Object.defineProperty(module.exports, "summarizeHubSelection", {
	enumerable: true,
	configurable: true,
	get() { return summarizeHubSelection; },
});
Object.defineProperty(module.exports, "describeHubFilterCrumbs", {
	enumerable: true,
	configurable: true,
	get() { return describeHubFilterCrumbs; },
});
Object.defineProperty(module.exports, "splitHubQueryMatches", {
	enumerable: true,
	configurable: true,
	get() { return splitHubQueryMatches; },
});
Object.defineProperty(module.exports, "describeHubAuthorLines", {
	enumerable: true,
	configurable: true,
	get() { return describeHubAuthorLines; },
});
Object.defineProperty(module.exports, "describeHubIdentifier", {
	enumerable: true,
	configurable: true,
	get() { return describeHubIdentifier; },
});
Object.defineProperty(module.exports, "HUB_QUEUE_RESULT_TTL_HOURS", {
	enumerable: true,
	configurable: true,
	get() { return HUB_QUEUE_RESULT_TTL_HOURS; },
});
Object.defineProperty(module.exports, "formatHubQueueAge", {
	enumerable: true,
	configurable: true,
	get() { return formatHubQueueAge; },
});
Object.defineProperty(module.exports, "buildHubQueueView", {
	enumerable: true,
	configurable: true,
	get() { return buildHubQueueView; },
});