"use strict";

// Public extension API and library-change events

// Extracted from main.js lines 10309-10526.

const __recto_diagnostics = require("../diagnostics.js");
const __recto_runtime = require("../runtime.js");
const __recto_utils = require("../utils.js");

// ── T139 公开插件 API（只读）与事件 ──────────────────────────────────────
// 给依赖 Recto 的其他插件与脚本用：`app.plugins.plugins.recto.api`。契约全文在 docs/EXTENDING.md。
// 这是插件里**唯一承诺稳定的代码面**：内部 src/ 可以随便重构，这一层的名字、参数与返回形状在同一
// 主版本内只增不改，破坏性变更才升主版本（tests/public-contract.test.js 守着）。
// 论文条目与 papers.jsonl 是同一份数据（getPaperJsonlEntries），文件与 API 不会各说各话。
// 不写入：只有读取、打开已有文件 / 在 Hub 定位、选中事件与扩展点（T142，1.1.0）；不提供任何写入、转换、
// 翻译或账号相关的入口，也不暴露会话凭据。扩展点只让外部代码画自己的东西，不额外开放 Recto 的能力。
const RECTO_PUBLIC_API_VERSION = "1.1.0";
const RECTO_PAPER_SCHEMA_VERSION = 1;
const RECTO_PUBLIC_EVENTS = Object.freeze(["library-changed", "hub-selection-changed"]);
// T142：openPaper 能打开的文件；都只打开已存在的文件，不创建任何东西（笔记缺失时返回 false）。
const RECTO_PUBLIC_OPEN_TARGETS = Object.freeze(["source", "translation", "pdf", "summary", "note"]);
const RECTO_EXTENSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$/;
// 生命周期事件只走 workspace：拿到 api 之前、或旧 api 失效之后也能听到。
const RECTO_API_READY_EVENT = "recto:api-ready";
const RECTO_API_UNLOAD_EVENT = "recto:api-unload";

// 交给外部的一律是新拷贝：调用方改了返回值，不能顺带改到插件内部状态。
function cloneRectoPublicValue(value) {
	return value === undefined || value === null ? value : JSON.parse(JSON.stringify(value));
}

// 纯核：旧的 papers.jsonl 文本 → 新条目，得出新增 / 移除 / 改了哪些字段。
// 旧文本里解析不了的行当作不存在；字段按 JSON 值比较，键的顺序不算变化。
function diffPaperJsonlEntries(previousText, nextEntries) {
	const before = new Map();
	for (const line of String(previousText || "").split("\n")) {
		if (!line.trim()) continue;
		try {
			const entry = JSON.parse(line);
			if (entry && typeof entry.record_id === "string") before.set(entry.record_id, entry);
		} catch {}
	}
	const added = [];
	const changed = [];
	const seen = new Set();
	for (const entry of Array.isArray(nextEntries) ? nextEntries : []) {
		const recordId = entry && typeof entry.record_id === "string" ? entry.record_id : "";
		if (!recordId || seen.has(recordId)) continue;
		seen.add(recordId);
		const old = before.get(recordId);
		if (!old) {
			added.push(recordId);
			continue;
		}
		const keys = new Set([...Object.keys(old), ...Object.keys(entry)]);
		const fields = [...keys].filter(key => JSON.stringify(old[key]) !== JSON.stringify(entry[key])).sort();
		if (fields.length) changed.push({ recordId, fields });
	}
	const removed = [...before.keys()].filter(recordId => !seen.has(recordId));
	return { added, removed, changed };
}

// 返回 { api, dispose }。api 挂到插件实例上，dispose 只给插件自己在卸载时调用。
function createRectoPublicApi(plugin) {
	let active = true;
	const assertActive = () => {
		if (!active) throw new Error("Recto API is no longer active (Recto was unloaded or reloaded). Get a fresh reference from app.plugins.plugins.recto.api.");
	};
	// 论文库文件夹设置不合法时（例如被改成绝对路径），只读接口返回空，不抛设置校验错误。
	const libraryFolder = () => {
		try { return __recto_utils.validateVaultRelativeFolder(plugin.settings && plugin.settings.baseFolder); }
		catch { return null; }
	};
	const entries = () => (libraryFolder() === null ? [] : plugin.getPaperJsonlEntries());
	// T142 扩展点注册表：Hub 读它画菜单项与详情区块；dispose 时整表清空，扩展要在下一次 api-ready 重新注册。
	const registry = { menuItems: [], detailSections: [] };
	plugin.publicExtensions = registry;
	const refreshDetails = () => {
		try { for (const view of plugin.getOpenHubViews ? plugin.getOpenHubViews() : []) view.renderDetail?.(); }
		catch (error) { console.warn("Recto: extension refresh failed", __recto_diagnostics.getSanitizedErrorMessage(error)); }
	};
	const register = (list, spec, kind, fields, onChange) => {
		assertActive();
		if (!spec || typeof spec !== "object") throw new TypeError(`Recto API: ${kind} needs an options object`);
		const id = typeof spec.id === "string" ? spec.id : "";
		if (!RECTO_EXTENSION_ID_PATTERN.test(id)) throw new TypeError(`Recto API: ${kind} id must match ${RECTO_EXTENSION_ID_PATTERN} (use "<your-plugin-id>.<name>")`);
		if (list.some(item => item.id === id)) throw new Error(`Recto API: ${kind} "${id}" is already registered`);
		const item = Object.freeze({ id, ...fields(spec) });
		list.push(item);
		onChange();
		let removed = false;
		return () => {
			if (removed) return;
			removed = true;
			const index = list.indexOf(item);
			if (index >= 0) { list.splice(index, 1); onChange(); }
		};
	};
	const optionalText = (value, name) => {
		if (value === undefined || value === null || value === "") return "";
		if (typeof value !== "string") throw new TypeError(`Recto API: ${name} must be a string`);
		return value;
	};
	const optionalFunction = (value, name) => {
		if (value === undefined || value === null) return null;
		if (typeof value !== "function") throw new TypeError(`Recto API: ${name} must be a function`);
		return value;
	};
	const api = {
		version: RECTO_PUBLIC_API_VERSION,
		schemaVersion: RECTO_PAPER_SCHEMA_VERSION,
		events: RECTO_PUBLIC_EVENTS,
		isActive() {
			return active;
		},
		getLibraryFolder() {
			assertActive();
			return libraryFolder();
		},
		getPapers() {
			assertActive();
			return cloneRectoPublicValue(entries());
		},
		getPaper(recordId) {
			assertActive();
			const id = String(recordId || "");
			const hit = id ? entries().find(entry => entry.record_id === id) : null;
			return hit ? cloneRectoPublicValue(hit) : null;
		},
		// 条目里的 *_path 相对于论文库文件夹；转成 vault 路径后可交给 app.vault.getAbstractFileByPath。
		resolveLibraryPath(relativePath) {
			assertActive();
			const folder = libraryFolder();
			const text = String(relativePath || "").trim().replace(/\\/g, "/");
			if (!folder || !text || text.startsWith("/") || /^[A-Za-z]:/.test(text)) return null;
			if (text.split("/").some(part => part === ".." || part === ".")) return null;
			return __recto_runtime.obsidian.normalizePath(`${folder}/${text}`);
		},
		on(event, callback) {
			assertActive();
			if (!RECTO_PUBLIC_EVENTS.includes(event)) throw new Error(`Unknown Recto event: ${event}`);
			if (typeof callback !== "function") throw new TypeError("Recto API: callback must be a function");
			const ref = plugin.app.workspace.on(`recto:${event}`, callback);
			return () => plugin.app.workspace.offref(ref);
		},
		// ── 1.1.0：打开、定位与扩展点 ──
		// 论文文件夹里的任何文件（原文、译文、PDF、笔记、图片……）→ 所属论文；不在论文文件夹里返回 null。
		getPaperForPath(vaultPath) {
			assertActive();
			if (libraryFolder() === null) return null;
			const recordId = plugin.findRecordIdForVaultPath(vaultPath);
			return recordId ? api.getPaper(recordId) : null;
		},
		async openPaper(recordId, target) {
			assertActive();
			if (!RECTO_PUBLIC_OPEN_TARGETS.includes(target)) throw new TypeError(`Recto API: openPaper target must be one of ${RECTO_PUBLIC_OPEN_TARGETS.join(", ")}`);
			if (libraryFolder() === null) return false;
			return await plugin.openPaperForPublicApi(String(recordId || ""), target);
		},
		async revealInHub(recordId) {
			assertActive();
			if (libraryFolder() === null) return false;
			return await plugin.revealPaperInHub(String(recordId || ""));
		},
		getHubSelection() {
			assertActive();
			return [...plugin.getPublicHubSelection()];
		},
		registerPaperMenuItem(spec) {
			return register(registry.menuItems, spec, "paper menu item", options => {
				const title = optionalText(options.title, "title");
				if (!title) throw new TypeError("Recto API: paper menu item needs a title");
				const onClick = optionalFunction(options.onClick, "onClick");
				if (!onClick) throw new TypeError("Recto API: paper menu item needs onClick");
				return { title, icon: optionalText(options.icon, "icon"), when: optionalFunction(options.when, "when"), onClick };
			}, () => {});
		},
		registerPaperDetailSection(spec) {
			return register(registry.detailSections, spec, "paper detail section", options => {
				const render = optionalFunction(options.render, "render");
				if (!render) throw new TypeError("Recto API: paper detail section needs render");
				return { title: optionalText(options.title, "title"), render };
			}, refreshDetails);
		},
	};
	return {
		api: Object.freeze(api),
		dispose() {
			active = false;
			const hadSections = registry.detailSections.length > 0;
			registry.menuItems.length = 0;
			registry.detailSections.length = 0;
			if (plugin.publicExtensions === registry) plugin.publicExtensions = null;
			if (hadSections) refreshDetails();
		},
	};
}

// 扩展回调的统一外壳：同步抛错与异步 reject 都在这里兜住，返回 false 让调用方降级显示；
// 扩展出错只影响它自己那一项，Hub 其余部分照常工作。
function runRectoExtensionCallback(id, callback, onError) {
	const fail = error => {
		console.warn(`Recto: extension "${id}" failed`, __recto_diagnostics.getSanitizedErrorMessage(error));
		if (typeof onError === "function") {
			try { onError(error); } catch {}
		}
	};
	try {
		const result = callback();
		if (result && typeof result.then === "function") result.then(undefined, fail);
		return true;
	} catch (error) {
		fail(error);
		return false;
	}
}

// 选中变化通知：同一份选中只发一次；监听方抛错不影响 Hub。
function emitRectoHubSelectionChanged(workspace, recordIds) {
	if (!workspace || typeof workspace.trigger !== "function") return;
	try { workspace.trigger("recto:hub-selection-changed", { recordIds: [...recordIds] }); }
	catch (error) { console.warn("Recto: hub-selection-changed listener failed", __recto_diagnostics.getSanitizedErrorMessage(error)); }
}

// 论文库变化通知：只在 papers.jsonl 内容真的变了时发；监听方抛错不能影响写盘流程。
function emitRectoLibraryChanged(workspace, previousText, nextEntries, path) {
	const diff = diffPaperJsonlEntries(previousText, nextEntries);
	if (!diff.added.length && !diff.removed.length && !diff.changed.length) return null;
	const payload = { ...diff, path };
	if (!workspace || typeof workspace.trigger !== "function") return payload;
	try { workspace.trigger("recto:library-changed", payload); }
	catch (error) { console.warn("Recto: library-changed listener failed", __recto_diagnostics.getSanitizedErrorMessage(error)); }
	return payload;
}

Object.defineProperty(module.exports, "RECTO_PUBLIC_API_VERSION", {
	enumerable: true,
	configurable: true,
	get() { return RECTO_PUBLIC_API_VERSION; },
});
Object.defineProperty(module.exports, "RECTO_PAPER_SCHEMA_VERSION", {
	enumerable: true,
	configurable: true,
	get() { return RECTO_PAPER_SCHEMA_VERSION; },
});
Object.defineProperty(module.exports, "RECTO_PUBLIC_EVENTS", {
	enumerable: true,
	configurable: true,
	get() { return RECTO_PUBLIC_EVENTS; },
});
Object.defineProperty(module.exports, "RECTO_PUBLIC_OPEN_TARGETS", {
	enumerable: true,
	configurable: true,
	get() { return RECTO_PUBLIC_OPEN_TARGETS; },
});
Object.defineProperty(module.exports, "RECTO_EXTENSION_ID_PATTERN", {
	enumerable: true,
	configurable: true,
	get() { return RECTO_EXTENSION_ID_PATTERN; },
});
Object.defineProperty(module.exports, "RECTO_API_READY_EVENT", {
	enumerable: true,
	configurable: true,
	get() { return RECTO_API_READY_EVENT; },
});
Object.defineProperty(module.exports, "RECTO_API_UNLOAD_EVENT", {
	enumerable: true,
	configurable: true,
	get() { return RECTO_API_UNLOAD_EVENT; },
});
Object.defineProperty(module.exports, "cloneRectoPublicValue", {
	enumerable: true,
	configurable: true,
	get() { return cloneRectoPublicValue; },
});
Object.defineProperty(module.exports, "diffPaperJsonlEntries", {
	enumerable: true,
	configurable: true,
	get() { return diffPaperJsonlEntries; },
});
Object.defineProperty(module.exports, "createRectoPublicApi", {
	enumerable: true,
	configurable: true,
	get() { return createRectoPublicApi; },
});
Object.defineProperty(module.exports, "runRectoExtensionCallback", {
	enumerable: true,
	configurable: true,
	get() { return runRectoExtensionCallback; },
});
Object.defineProperty(module.exports, "emitRectoHubSelectionChanged", {
	enumerable: true,
	configurable: true,
	get() { return emitRectoHubSelectionChanged; },
});
Object.defineProperty(module.exports, "emitRectoLibraryChanged", {
	enumerable: true,
	configurable: true,
	get() { return emitRectoLibraryChanged; },
});