"use strict";

// Setup status, Zotero candidates, and imported PDF tasks

// Extracted from main.js lines 13383-13621.

const __recto_account = require("../account.js");
const __recto_backend_model = require("../backend/model.js");
const __recto_library_paths = require("./paths.js");
const __recto_net_http = require("../net/http.js");
const __recto_runtime = require("../runtime.js");
const __recto_ui_i18n = require("../ui/i18n.js");
const __recto_zotero_intake = require("../zotero/intake.js");
const __recto_zotero_metadata = require("../zotero/metadata.js");

/**
 * 「设置里的论文库文件夹指错了」的判据（纯函数，壳只负责取值）。
 *
 * 只在**有论文记录、而那个目录里一篇都找不到**时成立。`trackBaseFolderRename` 覆盖了在 Obsidian
 * 里改名那条路，剩下两种它收不到的——外部改名（资源管理器 / git / 同步盘）与「改名时插件没加载」——
 * 全落在这里。**正常情况下它永远不该成立**：所以判据取的是「一个论文子目录都没有」而不是
 * 「篇数对不上」，宁可漏报也不要在正常库上误报。
 *
 * `missing`（目录根本不存在）与 `empty`（目录在但没有任何论文子目录）分开报：前者多半是改名或
 * 移动，后者多半是指到了一个别的空目录。
 */
function describeBaseFolderMismatch(input = {}) {
	const recordCount = Math.max(0, Number(input.recordCount) || 0);
	if (!recordCount) return null;
	const baseFolder = String(input.baseFolder || "").trim();
	if (!baseFolder) return null;
	if (input.baseFolderExists === false) {
		return { kind: "missing", baseFolder, recordCount };
	}
	if (input.paperFolderCount === 0) {
		return { kind: "empty", baseFolder, recordCount };
	}
	return null;
}

function describeBaseFolderMismatchText(mismatch) {
	if (!mismatch) return "";
	return mismatch.kind === "missing"
		? __recto_ui_i18n.rectoUiText("hub.folderMissing", { folder: mismatch.baseFolder, count: mismatch.recordCount })
		: __recto_ui_i18n.rectoUiText("hub.folderEmpty", { folder: mismatch.baseFolder, count: mismatch.recordCount });
}

function describeSetupStatusLights(input = {}) {
	const settings = input.settings && typeof input.settings === "object" ? input.settings : {};
	const zotero = input.zotero && typeof input.zotero === "object" ? input.zotero : {};
	const view = __recto_account.describeBackendAccountView(settings, input.now);
	// 过期了还画绿灯说「已登录」是彻头彻尾的假状态：此刻任何一次请求都会 401。
	const account = view.sessionExpired
		? { key: "account", state: "warning", text: __recto_ui_i18n.rectoUiText("account.sessionExpired"), icon: "circle-alert" }
		: (view.loggedIn
			? { key: "account", state: "ready", text: __recto_ui_i18n.rectoUiText("account.statusSignedIn"), icon: "check" }
			: { key: "account", state: "warning", text: __recto_ui_i18n.rectoUiText("account.statusSignedOut"), icon: "circle-dashed" });

	const pendingAmbiguous = Math.max(0, Number(zotero.pendingAmbiguous) || 0);
	const pendingOrphaned = Math.max(0, Number(zotero.pendingOrphaned) || 0);
	const pendingTotal = pendingAmbiguous + pendingOrphaned;
	const importedCount = Math.max(0, Number(zotero.importedCount) || 0);
	const pathConfigured = zotero.pathConfigured === true;
	const checkStatus = String(zotero.checkStatus || "").trim();
	const relative = __recto_zotero_intake.formatZoteroSyncRelativeTime(zotero.lastCheckAt, input.now);
	let zoteroLight;
	if (!pathConfigured) {
		zoteroLight = { key: "zotero", state: "warning", text: __recto_ui_i18n.rectoUiText("account.statusZoteroSetup"), icon: "circle-dashed" };
	} else if (zotero.connectionState === "permission") {
		zoteroLight = { key: "zotero", state: "warning", text: __recto_ui_i18n.rectoUiText("account.statusZoteroPermission"), icon: "circle-alert" };
	} else if (pendingTotal > 0) {
		zoteroLight = { key: "zotero", state: "warning", text: __recto_ui_i18n.rectoUiText("account.statusZoteroPending", { count: pendingTotal }), icon: "circle-alert" };
	} else if (checkStatus === "degraded") {
		zoteroLight = { key: "zotero", state: "warning", text: __recto_ui_i18n.rectoUiText("account.statusZoteroCheckFailed"), icon: "circle-alert" };
	} else if (importedCount > 0 && checkStatus === "ok") {
		zoteroLight = {
			key: "zotero",
			state: "ready",
			text: relative ? __recto_ui_i18n.rectoUiText("account.statusZoteroSyncedAt", { time: relative }) : __recto_ui_i18n.rectoUiText("account.statusZoteroSynced"),
			icon: "check",
		};
	} else if (importedCount <= 0) {
		// 走到这里 pathConfigured 一定为真（上面第一条已经拦掉未配置），所以不能再说「待配置」——
		// 路径配好但一篇没导入时，「开始使用」因 isSetupConfigured("zotero") 判真而**不显示**
		// Zotero 那一步，灯却催你去配置，两边直接打架。差的是导入，就说导入。
		zoteroLight = { key: "zotero", state: "warning", text: __recto_ui_i18n.rectoUiText("account.statusZoteroImport"), icon: "circle-dashed" };
	} else {
		zoteroLight = { key: "zotero", state: "unknown", text: __recto_ui_i18n.rectoUiText("account.statusZoteroCheck"), icon: "circle-dashed" };
	}

	let credits;
	if (!view.loggedIn || view.sessionExpired) {
		credits = { key: "credits", state: "unknown", text: __recto_ui_i18n.rectoUiText("account.statusCreditsUnknown"), icon: "circle-dashed" };
	} else if (!view.translationPages || !view.translationPages.known) {
		credits = { key: "credits", state: "unknown", text: __recto_ui_i18n.rectoUiText("account.statusPagesUnknown"), icon: "circle-dashed" };
	} else if (view.creditsEmpty) {
		credits = { key: "credits", state: "warning", text: __recto_ui_i18n.rectoUiText("account.statusPagesLow"), icon: "circle-alert" };
	} else {
		credits = {
			key: "credits",
			state: "ready",
			text: __recto_ui_i18n.rectoUiText("account.statusPagesAvailable", { count: view.translationPages.availableText }),
			icon: "check",
		};
	}

	return { account, zotero: zoteroLight, credits };
}

async function dedupeZoteroPdfCandidates(candidates, signal = null, folderMap = {}) {
	const all = (candidates || []).map(candidate => ({ ...candidate }));
	const byParent = new Map();
	for (const candidate of all) {
		const parentKey = __recto_zotero_metadata.cleanDisplayText(candidate.zoteroItemKey);
		if (!parentKey) continue;
		if (!byParent.has(parentKey)) byParent.set(parentKey, []);
		byParent.get(parentKey).push(candidate);
	}
	const removed = new Set();
	for (const group of byParent.values()) {
		if (group.length < 2) continue;
		const byHash = new Map();
		for (const candidate of group) {
			if (signal && signal.aborted) throw new Error("任务已取消");
			const hash = candidate.contentHash || await __recto_net_http.hashFileSha256(candidate.path, signal);
			candidate.contentHash = hash;
			if (!byHash.has(hash)) byHash.set(hash, []);
			byHash.get(hash).push(candidate);
		}
		for (const duplicates of byHash.values()) {
			if (duplicates.length < 2) continue;
			duplicates.sort((a, b) => (
				Number(!!folderMap[b.recordId]) - Number(!!folderMap[a.recordId])
				|| Number(!!b.isRecommended) - Number(!!a.isRecommended)
				|| String(a.recordId || "").localeCompare(String(b.recordId || ""))
			));
			const selected = duplicates[0];
			selected.duplicateAttachments = duplicates.slice(1).map(file => ({
				recordId: file.recordId,
				folder: file.folder,
				name: file.name,
			}));
			selected.duplicateFileNames = __recto_zotero_metadata.uniqueStrings([
				...(selected.duplicateFileNames || []),
				...duplicates.slice(1).map(file => file.name),
			]);
			for (const duplicate of duplicates.slice(1)) {
				if (!folderMap[duplicate.recordId]) removed.add(duplicate.recordId);
			}
		}
	}
	return all.filter(candidate => !removed.has(candidate.recordId));
}

function resolveImportedZoteroPdfPath(storageRoot, attachmentKey, fileName) {
	const rawRoot = String(storageRoot || "").trim();
	const folder = String(attachmentKey || "").trim();
	const name = String(fileName || "").trim();
	if (!rawRoot || !folder || !name || __recto_runtime.nodePath.extname(name).toLowerCase() !== ".pdf") return "";
	if (__recto_runtime.nodePath.basename(folder) !== folder || __recto_runtime.nodePath.basename(name) !== name) return "";
	const root = __recto_runtime.nodePath.resolve(rawRoot);
	const target = __recto_runtime.nodePath.resolve(root, folder, name);
	try {
		const realpath = __recto_runtime.fs.realpathSync.native || __recto_runtime.fs.realpathSync;
		const realRoot = realpath(root);
		const realTarget = realpath(target);
		const relative = __recto_runtime.nodePath.relative(realRoot, realTarget);
		if (!relative || relative.startsWith(`..${__recto_runtime.nodePath.sep}`) || relative === ".." || __recto_runtime.nodePath.isAbsolute(relative)) return "";
		return realTarget;
	} catch {
		return "";
	}
}

async function getReadableFileSize(filePath) {
	if (!filePath) return 0;
	try {
		const stat = await __recto_runtime.fs.promises.stat(filePath);
		return stat.isFile() ? stat.size : 0;
	} catch {
		return 0;
	}
}

function resolveVaultRelativeAbsolutePath(vaultBasePath, vaultPath) {
	const rawRoot = String(vaultBasePath || "").trim();
	const rawPath = String(vaultPath || "").trim().replace(/\\/g, "/");
	if (!rawRoot || !rawPath || rawPath.startsWith("/") || /^[A-Za-z]:/.test(rawPath)) return "";
	const segments = rawPath.split("/");
	if (segments.some(part => !part || part === "." || part === "..")) return "";
	const root = __recto_runtime.nodePath.resolve(rawRoot);
	const target = __recto_runtime.nodePath.resolve(root, ...segments);
	const relative = __recto_runtime.nodePath.relative(root, target);
	if (!relative || relative.startsWith(`..${__recto_runtime.nodePath.sep}`) || relative === ".." || __recto_runtime.nodePath.isAbsolute(relative)) return "";
	return target;
}

function resolveImportedVaultPdfPath(vaultBasePath, vaultPath) {
	if (__recto_runtime.nodePath.extname(String(vaultPath || "")).toLowerCase() !== ".pdf") return "";
	const root = __recto_runtime.nodePath.resolve(String(vaultBasePath || ""));
	const target = resolveVaultRelativeAbsolutePath(root, vaultPath);
	if (!target) return "";
	try {
		const realpath = __recto_runtime.fs.realpathSync.native || __recto_runtime.fs.realpathSync;
		const realRoot = realpath(root);
		const realTarget = realpath(target);
		const relative = __recto_runtime.nodePath.relative(realRoot, realTarget);
		if (!relative || relative.startsWith(`..${__recto_runtime.nodePath.sep}`) || relative === ".." || __recto_runtime.nodePath.isAbsolute(relative)) return "";
		return realTarget;
	} catch {
		return "";
	}
}

function findImportedPdfVaultPath(vaultBasePath, baseFolder, info) {
	if (!info || !info.stem) return "";
	const candidates = __recto_zotero_metadata.uniqueStrings([
		info.localPdfPath,
		__recto_runtime.obsidian.normalizePath(`${__recto_library_paths.getPaperFolderVaultPath(baseFolder, info.stem)}/${info.stem}.pdf`),
	]);
	for (const candidate of candidates) {
		if (resolveImportedVaultPdfPath(vaultBasePath, candidate)) return __recto_runtime.obsidian.normalizePath(candidate);
	}
	return "";
}

function buildImportedPdfTasks(folderMap, convertedFolders, vaultBasePath, isReadable = null) {
	const converted = new Set(convertedFolders || []);
	const canRead = typeof isReadable === "function"
		? isReadable
		: (filePath) => {
			try { return __recto_runtime.fs.statSync(filePath).isFile(); }
			catch { return false; }
		};
	const tasks = [];
	let missing = 0;
	for (const [recordId, info] of Object.entries(folderMap || {})) {
		if (!info || !info.stem || converted.has(recordId) || info.conversionStatus === "converted") continue;
		if (info.conversionStatus !== "unconverted" || info.zoteroSyncState === "orphaned") continue;
		const attachmentKey = info.zoteroAttachmentKey || String(recordId).split("::")[0];
		const sourceFileName = info.sourceFileName || info.originalName;
		const localPdfPath = __recto_runtime.obsidian.normalizePath(String(info.localPdfPath || ""));
		const filePath = resolveImportedVaultPdfPath(vaultBasePath, localPdfPath);
		if (!filePath || !canRead(filePath)) {
			missing++;
			continue;
		}
		tasks.push({
			recordId,
			folder: attachmentKey,
			path: filePath,
			name: sourceFileName,
			sourceFileName,
			localPdfPath,
			...Object.fromEntries(__recto_backend_model.ZOTERO_TASK_FIELDS
				.filter(key => info[key] != null)
				.map(key => [key, info[key]])),
		});
	}
	tasks.sort((a, b) => (
		String(a.zoteroTitle || a.name).localeCompare(String(b.zoteroTitle || b.name), "zh-Hans-CN")
		|| String(a.recordId).localeCompare(String(b.recordId))
	));
	return { tasks, missing };
}

Object.defineProperty(module.exports, "describeBaseFolderMismatch", {
	enumerable: true,
	configurable: true,
	get() { return describeBaseFolderMismatch; },
});
Object.defineProperty(module.exports, "describeBaseFolderMismatchText", {
	enumerable: true,
	configurable: true,
	get() { return describeBaseFolderMismatchText; },
});
Object.defineProperty(module.exports, "describeSetupStatusLights", {
	enumerable: true,
	configurable: true,
	get() { return describeSetupStatusLights; },
});
Object.defineProperty(module.exports, "dedupeZoteroPdfCandidates", {
	enumerable: true,
	configurable: true,
	get() { return dedupeZoteroPdfCandidates; },
});
Object.defineProperty(module.exports, "resolveImportedZoteroPdfPath", {
	enumerable: true,
	configurable: true,
	get() { return resolveImportedZoteroPdfPath; },
});
Object.defineProperty(module.exports, "getReadableFileSize", {
	enumerable: true,
	configurable: true,
	get() { return getReadableFileSize; },
});
Object.defineProperty(module.exports, "resolveVaultRelativeAbsolutePath", {
	enumerable: true,
	configurable: true,
	get() { return resolveVaultRelativeAbsolutePath; },
});
Object.defineProperty(module.exports, "resolveImportedVaultPdfPath", {
	enumerable: true,
	configurable: true,
	get() { return resolveImportedVaultPdfPath; },
});
Object.defineProperty(module.exports, "findImportedPdfVaultPath", {
	enumerable: true,
	configurable: true,
	get() { return findImportedPdfVaultPath; },
});
Object.defineProperty(module.exports, "buildImportedPdfTasks", {
	enumerable: true,
	configurable: true,
	get() { return buildImportedPdfTasks; },
});