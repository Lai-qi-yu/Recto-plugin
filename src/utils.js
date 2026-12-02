"use strict";

// Frontmatter, filename, Zotero path, and settings utilities

// Extracted from main.js lines 4391-4705.

const __recto_runtime = require("./runtime.js");
const __recto_settings_defaults = require("./settings/defaults.js");
const __recto_ui_i18n = require("./ui/i18n.js");

// ═══════════════════════════════════════════════════════════════════
// AI Adapter
// ═══════════════════════════════════════════════════════════════════

function upsertFrontmatterField(text, key, value) {
	const line = `${key}: "${value || ""}"`;
	if (!text.startsWith("---")) return `---\n${line}\n---\n\n${text}`;
	const end = text.indexOf("\n---", 3);
	if (end === -1) return text;
	const fm = text.substring(0, end);
	const rest = text.substring(end);
	const re = new RegExp(`^${key}:.*$`, "m");
	if (re.test(fm)) return fm.replace(re, line) + rest;
	return `${fm}\n${line}${rest}`;
}

function fillLinks(aiText, sourceLink, pdfLink, chLink) {
	let out = aiText
		.replace("SOURCE_PLACEHOLDER", sourceLink)
		.replace("PDF_PLACEHOLDER", pdfLink)
		.replace("CH_PLACEHOLDER", chLink || "");
	return upsertFrontmatterField(out, "ch", chLink || "");
}

function fallbackStem(originalName) {
	return sanitizeStem(originalName.replace(/\.pdf$/i, ""));
}

// T124：maxLength / linkSafe 只给命名规则用；不传时与旧版逐字节一致——「题名」预设与
// 「清除记录后重新导入」靠同一个 stem 认回旧目录（canReclaimImportedPaperFolder），改了就认不回来。
function sanitizeStem(name, options = {}) {
	const maxLength = Number.isInteger(options.maxLength) && options.maxLength > 0 ? options.maxLength : 40;
	let s = String(name || "")
		.replace(/\.pdf$/i, "")
		.replace(/[\r\n\t]+/g, " ")
		.replace(/[\\/:*?"<>|\u2028\u2029\u2215\u2044]/g, " ")
		// wikilink 里 # ^ [ ] 有语法含义，文件名带上它们就链不上。
		.replace(options.linkSafe ? /[#^[\]]/g : /(?!)/g, " ")
		.replace(/\s+/g, " ")
		.trim()
		.replace(/[. ]+$/g, "");
	if (!s || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(s)) s = "未命名论文";
	s = s.substring(0, maxLength).replace(/[. ]+$/g, "");
	return s || "未命名论文";
}


function bufferToArrayBuffer(buf) {
	return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
}

function validateVaultRelativeFolder(raw) {
	const original = String(raw || "").trim();
	const text = original.replace(/\\/g, "/");
	if (!text) throw __recto_ui_i18n.createRectoUiError("error.folderEmpty");
	if (__recto_runtime.nodePath.isAbsolute(original) || /^[A-Za-z]:/.test(text) || text.startsWith("//"))
		throw __recto_ui_i18n.createRectoUiError("error.folderRelative");
	const clean = __recto_runtime.obsidian.normalizePath(text).replace(/^\/+|\/+$/g, "");
	if (!clean || clean === "." || clean.split("/").some(part => part === "." || part === ".."))
		throw __recto_ui_i18n.createRectoUiError("error.folderSegments");
	return clean;
}

function normalizeZoteroLocalPath(raw, options = {}) {
	const platform = options.platform || process.platform;
	const path = platform === "win32" ? __recto_runtime.nodePath.win32 : __recto_runtime.nodePath.posix;
	const env = options.env || process.env;
	const home = options.homeDir ?? (platform === "win32"
		? env.USERPROFILE || (env.HOMEDRIVE && env.HOMEPATH && `${env.HOMEDRIVE}${env.HOMEPATH}`)
		: env.HOME) ?? (!options.env ? require("os").homedir() : "");
	let text = String(raw || "").trim();
	if ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith("'") && text.endsWith("'"))) text = text.slice(1, -1);
	if (/^~(?:[\\/]|$)/.test(text) && home) text = home + text.slice(1);
	if (platform === "win32") text = text.replace(/%([^%]+)%/g, (match, key) => {
		const name = Object.keys(env).find(name => name.toLowerCase() === key.toLowerCase());
		return name ? env[name] : match;
	});
	// Never turn an incomplete input (or another OS's path) into a path under Obsidian's cwd.
	if (!text || text.includes("\0") || !path.isAbsolute(text)) return "";
	if (platform === "win32" && !/^(?:[A-Za-z]:[\\/]|[\\/]{2}[^\\/]+[\\/][^\\/]+)/.test(text)) return "";
	return path.normalize(text);
}

function normalizeZoteroDataDirCandidate(raw, options = {}) {
	const path = (options.platform || process.platform) === "win32" ? __recto_runtime.nodePath.win32 : __recto_runtime.nodePath.posix;
	const resolved = normalizeZoteroLocalPath(raw, options);
	if (!resolved) return "";
	// A custom data root can itself be named storage; its database takes precedence.
	if (path.basename(resolved).toLowerCase() !== "storage"
		|| isRegularFile(path.join(resolved, "zotero.sqlite"), options.fs || options.io || __recto_runtime.fs)) return resolved;
	return path.dirname(resolved);
}

function isReadableDirectory(target, io = __recto_runtime.fs) {
	try {
		const stat = io.statSync(target);
		if (!stat || !stat.isDirectory()) return false;
		if (typeof io.accessSync === "function") io.accessSync(target, __recto_runtime.fs.constants.R_OK);
		return true;
	} catch {
		return false;
	}
}

function isRegularFile(target, io = __recto_runtime.fs) {
	try {
		const stat = io.statSync(target);
		return !!stat && stat.isFile();
	} catch {
		return false;
	}
}

function readZoteroDetectionText(target, io) {
	try {
		const stat = io.statSync(target);
		if (!stat.isFile() || stat.size > 2 * 1024 * 1024) return "";
		return io.readFileSync(target, "utf8");
	} catch { return ""; }
}

function parseZoteroDirectoryPrefs(text) {
	const prefs = {};
	const uncommented = String(text || "").replace(/"(?:[^"\\]|\\.)*"|\/\*[\s\S]*?\*\/|\/\/[^\r\n]*/g,
		token => token.startsWith("/") ? token.replace(/[^\r\n]/g, " ") : token);
	// Parse only the two required preferences; never evaluate prefs.js or expose its other values.
	for (const line of uncommented.split(/\r?\n/)) {
		const match = line.match(/^\s*user_pref\("extensions\.zotero\.(useDataDir|dataDir)",\s*(true|false|"(?:[^"\\]|\\.)*")\s*\);\s*(?:\/\/.*)?$/);
		if (!match) continue;
		try { prefs[match[1]] = JSON.parse(match[2]); } catch { /* Ignore malformed literals. */ }
	}
	return prefs;
}

function collectZoteroProfileDirs(root, options) {
	const { io, path } = options;
	const profiles = new Set();
	let incomplete = false;
	const registry = path.join(root, "profiles.ini");
	const registryText = readZoteroDetectionText(registry, io);
	if (!registryText) {
		try { io.statSync(registry); incomplete = true; }
		catch (error) { if (error.code && error.code !== "ENOENT" && error.code !== "ENOTDIR") incomplete = true; }
	}
	let section = null;
	const sections = [];
	for (const line of registryText.split(/\r?\n/)) {
		const header = line.trim().match(/^\[([^\]]+)\]$/);
		if (header) { section = {}; if (/^Profile\d+$/i.test(header[1])) sections.push(section); continue; }
		const entry = line.match(/^\s*(Path|IsRelative)\s*=\s*(.*?)\s*$/);
		if (section && entry) section[entry[1]] = entry[2];
	}
	if (sections.length > 64) incomplete = true;
	for (const entry of sections.slice(0, 64)) {
		if (!entry.Path) { incomplete = true; continue; }
		const target = entry.IsRelative === "0" ? entry.Path : path.resolve(root, entry.Path);
		const normalized = normalizeZoteroLocalPath(target, options);
		if (normalized) profiles.add(normalized);
		else incomplete = true;
	}
	// An intact registry is authoritative; fallback supports old/unregistered standard profiles.
	if (!profiles.size) {
		try {
			const entries = io.readdirSync(path.join(root, "Profiles"), { withFileTypes: true }).filter(entry => entry.isDirectory());
			if (entries.length > 64) incomplete = true;
			for (const entry of entries.slice(0, 64)) {
				profiles.add(path.join(root, "Profiles", entry.name));
			}
		} catch (error) { if (error.code && error.code !== "ENOENT" && error.code !== "ENOTDIR") incomplete = true; }
	}
	return { dirs: Array.from(profiles), incomplete };
}

function buildZoteroDefaultPathCandidates(options = {}) {
	const io = options.fs || __recto_runtime.fs;
	const env = options.env || process.env;
	const platform = options.platform || process.platform;
	const path = platform === "win32" ? __recto_runtime.nodePath.win32 : __recto_runtime.nodePath.posix;
	const home = options.homeDir ?? (platform === "win32"
		? env.USERPROFILE || (env.HOMEDRIVE && env.HOMEPATH && `${env.HOMEDRIVE}${env.HOMEPATH}`)
		: env.HOME) ?? (!options.env ? require("os").homedir() : "");
	const context = { ...options, platform, env, homeDir: home, path, io };
	const roots = [];
	let unresolvedProfile = false;
	const addRoot = (rawPath, source, priority) => {
		if (!String(rawPath || "").trim()) return;
		roots.push({ rawPath, source, priority });
	};
	if (Array.isArray(options.additionalRoots)) {
		options.additionalRoots.forEach((rawPath, index) => addRoot(rawPath, "additional", index));
	}
	if (home) addRoot(path.join(home, "Zotero"), "home", 10);
	const profileRoots = [];
	if (platform === "win32") {
		if (env.HOMEDRIVE && env.HOMEPATH) addRoot(path.join(`${env.HOMEDRIVE}${env.HOMEPATH}`, "Zotero"), "windows-home-path", 20);
		const appData = env.APPDATA || (home && path.join(home, "AppData", "Roaming"));
		if (appData) {
			profileRoots.push(path.join(appData, "Zotero", "Zotero"));
			addRoot(path.join(appData, "Zotero"), "windows-appdata", 30);
		}
	} else if (home) {
		profileRoots.push(platform === "darwin" ? path.join(home, "Library", "Application Support", "Zotero") : path.join(home, ".zotero", "zotero"));
	}
	for (const profileRoot of profileRoots) {
		const profiles = collectZoteroProfileDirs(profileRoot, context);
		unresolvedProfile ||= profiles.incomplete;
		for (const profile of profiles.dirs) {
			const text = readZoteroDetectionText(path.join(profile, "prefs.js"), io);
			const prefs = parseZoteroDirectoryPrefs(text);
			if (prefs.useDataDir === true) {
				const configured = normalizeZoteroLocalPath(prefs.dataDir, context);
				if (configured) addRoot(configured, "profile-config", 0);
				else unresolvedProfile = true;
			} else if (!text) {
				unresolvedProfile = true;
			}
			// Legacy data is a fallback, never a replacement for an inaccessible configured library.
			addRoot(path.join(profile, "zotero"), "profile-legacy", 40);
		}
	}

	const seen = new Map();
	for (const root of roots) {
		const dataDir = normalizeZoteroDataDirCandidate(root.rawPath, context);
		if (!dataDir) continue;
		const storageDir = path.join(dataDir, "storage");
		const databasePath = path.join(dataDir, "zotero.sqlite");
		let hasDatabase = isRegularFile(databasePath, io);
		try { if (hasDatabase && io.accessSync) io.accessSync(databasePath, __recto_runtime.fs.constants.R_OK); }
		catch { hasDatabase = false; }
		if (!hasDatabase || !isReadableDirectory(dataDir, io)) {
			if (root.source === "profile-config") unresolvedProfile = true;
			continue;
		}
		const storageReadable = isReadableDirectory(storageDir, io);
		const rank = (hasDatabase ? 0 : 1000) + root.priority;
		const candidate = {
			dataDir,
			storageDir,
			source: root.source,
			hasDatabase,
			storageReadable,
			rank,
		};
		let canonical = storageDir;
		try { if (io.realpathSync) canonical = path.join(io.realpathSync(dataDir), "storage"); } catch { /* Keep lexical path. */ }
		const key = platform === "win32" ? canonical.toLowerCase() : canonical;
		const existing = seen.get(key);
		if (!existing || candidate.rank < existing.rank) seen.set(key, candidate);
	}
	return Array.from(seen.values()).map(candidate => ({ ...candidate, autoSelect: !unresolvedProfile }))
		.sort((a, b) => a.rank - b.rank || a.storageDir.localeCompare(b.storageDir));
}

function selectZoteroSourceCandidate(candidates) {
	const valid = (Array.isArray(candidates) ? candidates : []).filter(candidate => candidate.hasDatabase === true);
	if (valid.some(candidate => candidate.autoSelect === false)) return null;
	const configured = valid.filter(candidate => candidate.source === "profile-config");
	return configured.length === 1 ? configured[0] : configured.length ? null : valid.length === 1 ? valid[0] : null;
}

function isReadableZoteroSource(source, io = __recto_runtime.fs) {
	const dataDir = normalizeZoteroDataDirCandidate(source, { fs: io });
	if (!dataDir || !isReadableDirectory(dataDir, io)) return false;
	const dbPath = __recto_runtime.nodePath.join(dataDir, "zotero.sqlite");
	if (!isRegularFile(dbPath, io)) return false;
	try { if (io.accessSync) io.accessSync(dbPath, __recto_runtime.fs.constants.R_OK); } catch { return false; }
	// A new or cloud-only library may not have storage yet. Detection must not create it.
	return true;
}

function isLocalHttpHost(hostname) {
	const h = String(hostname || "").toLowerCase().replace(/^\[|\]$/g, "");
	return h === "localhost" || h === "127.0.0.1" || h === "::1";
}

function validateApiUrl(raw, label) {
	const text = String(raw || "").trim();
	if (!text) throw new Error(`${label || "API URL"} 不能为空`);
	let u;
	try { u = new URL(text); }
	catch { throw new Error(`${label || "API URL"} 格式无效`); }
	if (u.protocol === "https:") return text;
	if (u.protocol === "http:" && isLocalHttpHost(u.hostname)) return text;
	throw new Error(`${label || "API URL"} 必须使用 HTTPS；HTTP 仅允许 localhost/127.0.0.1/::1`);
}

// 本地 BYOK 时代下线后遗留的旧设置键（源自 v1.0.0 的 LEGACY_BYOK_SETTING_KEYS）。
// 只按这份**显式名单**删除，绝不能再按 /apiKey$/i 之类的后缀通配清理：
// mineruApiKey 与 translationApiKey 现在是正式的供应商设置，后缀通配会把用户的密钥删掉。
// （mineruApiKey 在 v1.0.0 时也是 BYOK 键，当时随本地 BYOK 一起清掉；现在重新启用，所以不在名单里。）
// 新增供应商设置前，先确认它不在这份名单里。
const OBSOLETE_LOCAL_SETTING_KEYS = new Set([
	"processingMode", "providerApiKeys", "aiApiKey",
	"modelVersion", "language", "uploadConcurrency", "aiConcurrency",
	"aiProvider", "aiBaseUrl", "aiModel", "summaryPrompt",
	"translationPrompt", "translationRepairPrompt", "translationChineseRepairPrompt",
	"translationRepairMarkdown", "translationRepairChinese", "translationOverwriteExisting",
	"translationSkipChinese", "singleFileOutputMode", "singleFileOutputFolder", "resultConcurrency",
	// T118：会员兼容模式下线，只剩额度制。
	"backendBillingMode", "backendCreditsPerPaper", "backendMembershipPlanCode", "backendMembershipPlanName",
	"backendMembershipExpiresAt", "backendMembershipPeriodEnd", "backendMembershipIsTrial",
]);

function stripObsoleteLocalSettings(settings) {
	if (!settings || typeof settings !== "object") return false;
	let changed = false;
	for (const key of Object.keys(settings)) {
		if (!OBSOLETE_LOCAL_SETTING_KEYS.has(key)) continue;
		// 兜底：名单里的键只要已经变回现役设置（例如新的供应商字段），就绝不能删。
		// 名单是历史快照，默认设置才是"现在还在用"的唯一真相。
		if (Object.prototype.hasOwnProperty.call(__recto_settings_defaults.DEFAULT_SETTINGS, key)) continue;
		delete settings[key];
		changed = true;
	}
	if (settings.ribbonButtons && typeof settings.ribbonButtons === "object") {
		for (const key of ["translateSelected", "singleFile"]) {
			if (!Object.prototype.hasOwnProperty.call(settings.ribbonButtons, key)) continue;
			delete settings.ribbonButtons[key];
			changed = true;
		}
	}
	return changed;
}

function normalizeBackendBaseUrl(raw) {
	return validateApiUrl(String(raw || __recto_settings_defaults.DEFAULT_BACKEND_BASE_URL).trim(), "Recto 后端地址").replace(/\/+$/g, "");
}

Object.defineProperty(module.exports, "upsertFrontmatterField", {
	enumerable: true,
	configurable: true,
	get() { return upsertFrontmatterField; },
});
Object.defineProperty(module.exports, "fillLinks", {
	enumerable: true,
	configurable: true,
	get() { return fillLinks; },
});
Object.defineProperty(module.exports, "fallbackStem", {
	enumerable: true,
	configurable: true,
	get() { return fallbackStem; },
});
Object.defineProperty(module.exports, "sanitizeStem", {
	enumerable: true,
	configurable: true,
	get() { return sanitizeStem; },
});
Object.defineProperty(module.exports, "bufferToArrayBuffer", {
	enumerable: true,
	configurable: true,
	get() { return bufferToArrayBuffer; },
});
Object.defineProperty(module.exports, "validateVaultRelativeFolder", {
	enumerable: true,
	configurable: true,
	get() { return validateVaultRelativeFolder; },
});
Object.defineProperty(module.exports, "normalizeZoteroLocalPath", {
	enumerable: true,
	configurable: true,
	get() { return normalizeZoteroLocalPath; },
});
Object.defineProperty(module.exports, "normalizeZoteroDataDirCandidate", {
	enumerable: true,
	configurable: true,
	get() { return normalizeZoteroDataDirCandidate; },
});
Object.defineProperty(module.exports, "isReadableDirectory", {
	enumerable: true,
	configurable: true,
	get() { return isReadableDirectory; },
});
Object.defineProperty(module.exports, "isRegularFile", {
	enumerable: true,
	configurable: true,
	get() { return isRegularFile; },
});
Object.defineProperty(module.exports, "readZoteroDetectionText", {
	enumerable: true,
	configurable: true,
	get() { return readZoteroDetectionText; },
});
Object.defineProperty(module.exports, "parseZoteroDirectoryPrefs", {
	enumerable: true,
	configurable: true,
	get() { return parseZoteroDirectoryPrefs; },
});
Object.defineProperty(module.exports, "collectZoteroProfileDirs", {
	enumerable: true,
	configurable: true,
	get() { return collectZoteroProfileDirs; },
});
Object.defineProperty(module.exports, "buildZoteroDefaultPathCandidates", {
	enumerable: true,
	configurable: true,
	get() { return buildZoteroDefaultPathCandidates; },
});
Object.defineProperty(module.exports, "selectZoteroSourceCandidate", {
	enumerable: true,
	configurable: true,
	get() { return selectZoteroSourceCandidate; },
});
Object.defineProperty(module.exports, "isReadableZoteroSource", {
	enumerable: true,
	configurable: true,
	get() { return isReadableZoteroSource; },
});
Object.defineProperty(module.exports, "isLocalHttpHost", {
	enumerable: true,
	configurable: true,
	get() { return isLocalHttpHost; },
});
Object.defineProperty(module.exports, "validateApiUrl", {
	enumerable: true,
	configurable: true,
	get() { return validateApiUrl; },
});
Object.defineProperty(module.exports, "OBSOLETE_LOCAL_SETTING_KEYS", {
	enumerable: true,
	configurable: true,
	get() { return OBSOLETE_LOCAL_SETTING_KEYS; },
});
Object.defineProperty(module.exports, "stripObsoleteLocalSettings", {
	enumerable: true,
	configurable: true,
	get() { return stripObsoleteLocalSettings; },
});
Object.defineProperty(module.exports, "normalizeBackendBaseUrl", {
	enumerable: true,
	configurable: true,
	get() { return normalizeBackendBaseUrl; },
});