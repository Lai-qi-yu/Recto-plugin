"use strict";

// External PDF output roots, stems, records, and duplicates

// Extracted from main.js lines 13638-13792.

const __recto_runtime = require("../runtime.js");
const __recto_settings_defaults = require("../settings/defaults.js");
const __recto_utils = require("../utils.js");
const __recto_zotero_database = require("../zotero/database.js");

// ═══════════════════════════════════════════════════════════════════
// T84 库外 PDF：纯核
//
// 库外 PDF 的产物是**普通文件夹**，不是论文对象——不写 folderMap / convertedFolders，
// 不进 papers.jsonl，不出现在 Hub 列表。原因不是省事：Hub 的唯一组织轴是 Zotero 分类树
// （filters.collectionPath + buildZoteroCollectionTree），而 collection 属于 Zotero 不可变原型、
// 全插件没有一处能写，所以塞进 Hub 只会得到一批永远不能归类的条目。而对照阅读**本来就不
// 依赖论文对象**（startRectoDualPane 只认同目录的 en-/ch- 配对，readRectoPdfCompareData 只认
// md 同级的 recto/sidecar-v1.json），所以不进论文库并不损失可读性。完整论证见 TASKS.md T84。
// ═══════════════════════════════════════════════════════════════════

// 与论文库文件夹共用同一套校验：绝对路径、盘符、UNC、`.` 与 `..` 路径段一律不接受。
// 只 strip 斜杠是不够的——`../外面` 能原样活下来，而它会把产物写到 vault 外去，
// 而「输出根必须在 vault 内」是硬约束（wikilink 只在库内解析）。这里不抛错、只回退默认，
// 因为它同时服务于设置值与运行期解析；要给用户反馈的那一处另外调 validateVaultRelativeFolder。
function sanitizeExternalOutputFolder(value) {
	try {
		return __recto_utils.validateVaultRelativeFolder(value);
	} catch {
		return __recto_settings_defaults.DEFAULT_EXTERNAL_OUTPUT_FOLDER;
	}
}

/**
 * 解析这一次库外转换往哪写。返回的 `root` 一律是 **vault 相对路径**；`ask` 模式返回空串，
 * 由壳去弹目录选择器。`source` 模式在源 PDF 不在 vault 内时**如实回退**到固定目录并把
 * `fellBackFrom` 报出来——库外 PDF 大多本来就在 vault 外，静默改写输出位置会让用户找不到产物。
 */
function resolveExternalOutputRoot(mode, options = {}) {
	const fixed = sanitizeExternalOutputFolder(options.fixedFolder);
	const key = Object.prototype.hasOwnProperty.call(__recto_settings_defaults.EXTERNAL_OUTPUT_MODES, String(mode || "")) ? String(mode) : "fixed";
	if (key === "ask") return { root: "", mode: "ask", fellBackFrom: "" };
	if (key === "source") {
		const sourceFolder = String(options.sourceVaultFolder == null ? "" : options.sourceVaultFolder).trim();
		if (!sourceFolder) return { root: fixed, mode: "fixed", fellBackFrom: "source" };
		return { root: __recto_runtime.obsidian.normalizePath(sourceFolder), mode: "source", fellBackFrom: "" };
	}
	return { root: fixed, mode: "fixed", fellBackFrom: "" };
}

/**
 * 库外任务的 recordId 由源 PDF 的**绝对路径确定性派生**。不能用随机 id：`recordId` 正是
 * `hasPendingBackendTaskForRecord` 与去重记录的键，随机 id 意味着同一篇 PDF 可以被无限次
 * 重复提交、重复扣费。大小写归一是为了 Windows（同一个文件两种写法要算同一篇）。
 */
function buildExternalPdfRecordId(absolutePath) {
	const normalized = String(absolutePath == null ? "" : absolutePath).replace(/\\/g, "/").trim();
	return normalized ? `local::${__recto_zotero_database.shortStableId(normalized.toLowerCase(), 12)}` : "";
}

// 判据只有一个：任务上带没带 outputRoot。带了就是库外任务，写回、建档、翻译三处都据此分叉。
function isRectoExternalTask(task) {
	return !!(task && typeof task.outputRoot === "string" && task.outputRoot);
}

/**
 * 库外产物的目录名。与库内那条（allocateUniquePaperStem）刻意分开：库内要查 folderMap 与
 * 全局 stem 预留，库外只需要「这个输出根下这个名字空不空」。撞名追加 -2…-999。
 */
function allocateExternalPaperStem(desiredStem, outputRoot, exists, reserved) {
	const base = __recto_utils.sanitizeStem(desiredStem);
	const root = String(outputRoot || "");
	const taken = candidate => {
		const path = __recto_runtime.obsidian.normalizePath(`${root}/${candidate}`);
		if (reserved && typeof reserved.has === "function" && reserved.has(path)) return true;
		return typeof exists === "function" ? !!exists(path) : false;
	};
	if (!taken(base)) return base;
	for (let index = 2; index <= 999; index++) {
		const candidate = __recto_utils.sanitizeStem(`${base}-${index}`);
		if (!taken(candidate)) return candidate;
	}
	throw new Error(`输出目录下同名文件夹过多，无法为「${base}」分配新目录`);
}

/**
 * 把选中的文件列表变成批次任务。`outputRoot` 与 `keepSourcePdf` 都在**提交任务之前**就定下来
 * 并随任务持久化（PENDING_BACKEND_TASK_FIELDS），所以三种输出模式（含「每次询问」）都与
 * 重启恢复兼容——恢复时不需要再问一次往哪写。
 */
function buildExternalPdfTasks(files, options = {}) {
	// 空输出根必须**失败关闭**：`isRectoExternalTask` 的判据就是「outputRoot 非空」，
	// 空串会让这批任务被当成库内任务——写进论文库、还建出论文对象。库根目录经
	// getVaultRelativePath 正好返回空串，所以必须在 normalizePath 把它变成 "/" 之前拦住。
	const rawOutputRoot = String(options.outputRoot || "");
	if (!rawOutputRoot) return [];
	const outputRoot = __recto_runtime.obsidian.normalizePath(rawOutputRoot);
	const requestTranslation = options.requestTranslation === true;
	const keepSourcePdf = options.keepSourcePdf === true;
	const tasks = [];
	const seen = new Set();
	for (const file of files || []) {
		const absolutePath = String((file && file.path) || "").trim();
		if (!absolutePath) continue;
		const recordId = buildExternalPdfRecordId(absolutePath);
		// 同一次多选里选到同一个文件两次就只留一份，否则会被扣两次费。
		if (!recordId || seen.has(recordId)) continue;
		seen.add(recordId);
		const fallbackName = absolutePath.split(/[\\/]/).pop() || "paper.pdf";
		const name = String((file && file.name) || "").trim() || fallbackName;
		tasks.push({
			recordId,
			folder: recordId,
			path: absolutePath,
			name,
			sourceFileName: name,
			fileSize: Math.max(0, Number(file && file.size) || 0),
			outputRoot,
			keepSourcePdf,
			requestTranslation,
		});
	}
	return tasks;
}

/**
 * 去重记录。**它不是论文对象**——只有「哪个 PDF 转到哪去了」这一件事，不参与任何投影层，
 * 存在的唯一目的是在花钱之前问一句「这篇你已经转过了」。上限之外丢最旧的，不让它无界增长。
 */
const EXTERNAL_CONVERSION_HISTORY_LIMIT = 500;

function normalizeExternalConversions(value) {
	if (!Array.isArray(value)) return [];
	const out = [];
	const seen = new Set();
	for (const item of value) {
		const recordId = String((item && item.recordId) || "").trim();
		if (!recordId || seen.has(recordId)) continue;
		seen.add(recordId);
		out.push({
			recordId,
			sourcePath: String((item && item.sourcePath) || ""),
			outputFolder: String((item && item.outputFolder) || ""),
			convertedAt: String((item && item.convertedAt) || ""),
		});
	}
	return out.slice(-EXTERNAL_CONVERSION_HISTORY_LIMIT);
}

function findExternalConversionRecord(records, recordId) {
	const id = String(recordId || "").trim();
	if (!id) return null;
	return (Array.isArray(records) ? records : []).find(item => item && item.recordId === id) || null;
}

function upsertExternalConversionRecord(records, entry) {
	const normalized = normalizeExternalConversions(records).filter(item => item.recordId !== String((entry && entry.recordId) || ""));
	normalized.push({
		recordId: String((entry && entry.recordId) || ""),
		sourcePath: String((entry && entry.sourcePath) || ""),
		outputFolder: String((entry && entry.outputFolder) || ""),
		convertedAt: String((entry && entry.convertedAt) || ""),
	});
	return normalized.slice(-EXTERNAL_CONVERSION_HISTORY_LIMIT);
}

/**
 * 已经转过的那几篇要不要再转一遍——纯判定，壳只负责把结果拿去弹窗。
 * 返回 `duplicates` 供文案使用，`fresh` 是没转过的那些。
 */
function splitExternalDuplicateTasks(tasks, records) {
	const fresh = [];
	const duplicates = [];
	for (const task of tasks || []) {
		const existing = findExternalConversionRecord(records, task && task.recordId);
		if (existing) duplicates.push({ task, existing });
		else fresh.push(task);
	}
	return { fresh, duplicates };
}

Object.defineProperty(module.exports, "sanitizeExternalOutputFolder", {
	enumerable: true,
	configurable: true,
	get() { return sanitizeExternalOutputFolder; },
});
Object.defineProperty(module.exports, "resolveExternalOutputRoot", {
	enumerable: true,
	configurable: true,
	get() { return resolveExternalOutputRoot; },
});
Object.defineProperty(module.exports, "buildExternalPdfRecordId", {
	enumerable: true,
	configurable: true,
	get() { return buildExternalPdfRecordId; },
});
Object.defineProperty(module.exports, "isRectoExternalTask", {
	enumerable: true,
	configurable: true,
	get() { return isRectoExternalTask; },
});
Object.defineProperty(module.exports, "allocateExternalPaperStem", {
	enumerable: true,
	configurable: true,
	get() { return allocateExternalPaperStem; },
});
Object.defineProperty(module.exports, "buildExternalPdfTasks", {
	enumerable: true,
	configurable: true,
	get() { return buildExternalPdfTasks; },
});
Object.defineProperty(module.exports, "EXTERNAL_CONVERSION_HISTORY_LIMIT", {
	enumerable: true,
	configurable: true,
	get() { return EXTERNAL_CONVERSION_HISTORY_LIMIT; },
});
Object.defineProperty(module.exports, "normalizeExternalConversions", {
	enumerable: true,
	configurable: true,
	get() { return normalizeExternalConversions; },
});
Object.defineProperty(module.exports, "findExternalConversionRecord", {
	enumerable: true,
	configurable: true,
	get() { return findExternalConversionRecord; },
});
Object.defineProperty(module.exports, "upsertExternalConversionRecord", {
	enumerable: true,
	configurable: true,
	get() { return upsertExternalConversionRecord; },
});
Object.defineProperty(module.exports, "splitExternalDuplicateTasks", {
	enumerable: true,
	configurable: true,
	get() { return splitExternalDuplicateTasks; },
});