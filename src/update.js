"use strict";

// Self-update decisions, manifests, and release asset downloads

// Extracted from main.js lines 7171-7462.

const __recto_diagnostics = require("./diagnostics.js");
const __recto_runtime = require("./runtime.js");

// ── T84-E-A 插件自更新 ─────────────────────────────────────────────
// Obsidian 社区插件不自动更新，而且是**故意**的（官方帮助页原话：「For security purposes,
// community plugins don't update automatically.」）。所以这套东西的两条底线是：默认只提醒，
// 用户明确点头之后才自动；更新包只从社区目录指向的同一个 GitHub Release 拉，不另建分发通道。
//
// **下载量口径是实测出来的**（2026-08-14，拿本仓七个版本逐个核对）：社区商店的累计下载量
// = 各 Release 里 `manifest.json` **这一个资产**的下载次数之和（main.js 与 styles.css 都对不上，
// 逐版本比对与合计都只有 manifest.json 吻合）。所以三件套必须从 Release 资产地址真下一次，
// 一次真实升级正好计一次，与官方更新路径等价。**同一版本绝不重复拉**——那是刷数据，不是更新。
const RECTO_PLUGIN_RELEASE_REPO = "jensen-zheng-cmd/Recto-plugin";
// 顺序即写盘顺序，manifest **必须最后写**：它是「这一版装好了」的提交标记。中途断电最坏
// 是新代码配旧版本号，插件照样跑得起来，下次启动会被再检出来重装一次。
const RECTO_PLUGIN_RELEASE_FILES = ["main.js", "styles.css", "manifest.json"];
const RECTO_PLUGIN_UPDATE_MAX_BYTES = 16 * 1024 * 1024;
// 启动查一次、不轮询。排在 Zotero 自动检查（10 秒）之后，别让三件事挤在同一秒。
const RECTO_PLUGIN_UPDATE_STARTUP_DELAY_MS = 20000;
// 过渡幕布的兜底存活上限。实测自重载约 1.2 秒，给到 6 秒是宽裕；到点必消失。
const RECTO_PLUGIN_UPDATE_VEIL_MAX_MS = 6000;

// 版本号只认纯数字段，最多四段——`1.6.5.2` 这种四段号在 Obsidian 生态里真实存在。带
// `-beta` / `+build` 的一律判成「读不懂」，读不懂就不更新：宁可不动，也不能凭一个比不出
// 大小的字符串去覆盖用户的插件。
function isRectoPluginVersion(value) {
	return /^\d+(?:\.\d+){0,3}$/.test(String(value == null ? "" : value).trim());
}

function compareRectoPluginVersions(a, b) {
	const parse = value => String(value == null ? "" : value).trim().split(".").map(part => Number(part) || 0);
	const left = parse(a);
	const right = parse(b);
	const length = Math.max(left.length, right.length);
	for (let i = 0; i < length; i += 1) {
		const l = left[i] || 0;
		const r = right[i] || 0;
		if (l !== r) return l < r ? -1 : 1;
	}
	return 0;
}

// `/api/v1/me` 顺带回带的那一段（T84-E-A B 段）。读不懂的值一律归零成空串，
// 后面所有判定都建立在「空 = 不知道 = 什么都不做」上。
function normalizeRectoClientRelease(value) {
	const raw = value && typeof value === "object" && !Array.isArray(value) ? value : {};
	const pick = key => {
		const text = String(raw[key] == null ? "" : raw[key]).trim();
		return isRectoPluginVersion(text) ? text : "";
	};
	return { latest: pick("latest"), minSupported: pick("minSupported") };
}

// 存进 settings 的更新状态。只有版本号字符串与一个布尔，不碰任何凭据（不变量 6 仍成立）。
function normalizeRectoPluginUpdateState(value) {
	const raw = value && typeof value === "object" && !Array.isArray(value) ? value : {};
	const version = key => {
		const text = String(raw[key] == null ? "" : raw[key]).trim();
		return isRectoPluginVersion(text) ? text : "";
	};
	return {
		autoUpdate: raw.autoUpdate === true,
		ignoredVersion: version("ignoredVersion"),
		// 自更新装完留给「下一个实例」的一次性提示。热重载与重启走的是同一条路：
		// 说这句话的必须是新代码，旧实例说完就被卸了，用户根本看不到。
		installedNotice: version("installedNotice"),
		// 上一次失败的短码，**只为排障**，界面永不显示。写的是插件自己造的字符串
		// （`update-http-403` 这类）或已脱敏的异常消息，不转发任何服务端原文。
		lastFailure: String(raw.lastFailure == null ? "" : raw.lastFailure).trim().slice(0, 120),
		// 拉黑的版本：这一版试过、且是**终局性失败**（永远装不上）。连同当时的 Obsidian
		// 版本一起记——`app-too-old` 会随用户升级 Obsidian 自愈，届时自动解封。
		blockedVersion: version("blockedVersion"),
		blockedAppVersion: version("blockedAppVersion"),
	};
}

/**
 * 会自愈的失败（网络抖动、GitHub 抽风）与**终局性**失败要分开对待。
 *
 * 终局性 = 同一个包再下一百遍也是同一个结果：tag 打错、包不是我们的、包不完整、Obsidian
 * 太老。这类必须记下来别再自动重试——不只是白费流量，**每重试一轮就把这一版的
 * `manifest.json` 下载数顶高一次**，等于被动刷数据，正好砸在「诚实的净增」上。
 */
const RECTO_PLUGIN_UPDATE_TERMINAL_FAILURES = new Set([
	"update-manifest-wrong-id",
	"update-manifest-bad-version",
	"update-manifest-version-mismatch",
	"update-manifest-not-newer",
	"update-manifest-current-unreadable",
	"update-manifest-app-too-old",
	"update-main-incomplete",
]);

function isRectoPluginUpdateTerminalFailure(message) {
	return RECTO_PLUGIN_UPDATE_TERMINAL_FAILURES.has(String(message == null ? "" : message).trim());
}

/**
 * 截断检测：`main.js` 必须以一句 `module.exports = X;` 收尾。下了一半的文件必然丢掉这个
 * 结尾，而这条判据不绑定具体类名，也不依赖响应头（走 `requestUrl` 时 Chromium 可能已解压，
 * Content-Length 对不上账）。
 *
 * **这不是「任何插件都满足」的形状**——`module.exports = class Recto {};` 就不满足。所以
 * `tests/plugin-update.test.js` 拿仓库**真实的** `main.js` 跑同一个函数护住它：改了收尾形状
 * 而没改这里，等于发一版让所有开了自动更新的用户静默失败，并掉进「每次启动重下一遍」的循环。
 */
function looksLikeCompleteRectoPluginBundle(text) {
	return /module\.exports\s*=\s*[A-Za-z_$][\w$]*\s*;?\s*$/.test(String(text == null ? "" : text));
}

/**
 * 该不该动、动到哪一版。纯判定，没有 IO，`tests/plugin-update.test.js` 直接测。
 *
 * `busy`（有批次在跑）时即使开了自动更新也一律让路：自重载会走 `onunload`，那里会 abort
 * 掉活动操作。断在半路的批次靠 `pendingBackendTasks` 恢复，与用户直接关掉 Obsidian 是同
 * 一条路——但没有任何理由主动去撞它，已冻结的额度是真钱。让过这一次，下次启动再更新。
 */
function decideRectoPluginUpdate(input) {
	const source = input && typeof input === "object" ? input : {};
	const current = String(source.current == null ? "" : source.current).trim();
	const release = normalizeRectoClientRelease(source.client);
	const state = normalizeRectoPluginUpdateState(source.update);
	const readable = isRectoPluginVersion(current);
	const decision = {
		action: "none",
		target: "",
		reason: "",
		// minSupported 本次只留代码路径、不设值（B 段不给它值）：没有版本分布数据之前，
		// 任何强制门槛都是拍脑袋。两个版本号有一个读不懂就一律不拦。
		belowMinSupported: readable
			&& !!release.minSupported
			&& compareRectoPluginVersions(current, release.minSupported) < 0,
	};
	if (!readable) {
		decision.reason = "current-unreadable";
		return decision;
	}
	if (!release.latest) {
		decision.reason = "no-latest";
		return decision;
	}
	if (compareRectoPluginVersions(release.latest, current) <= 0) {
		decision.reason = "up-to-date";
		return decision;
	}
	decision.target = release.latest;
	// 终局性失败拉黑：这一版试过、永远装不上，就别再每次启动把三件套重下一遍——白费流量，
	// 还会让这一版的 `manifest.json` 下载数被动虚增。**瞬时网络失败不进这里**，下次启动
	// 照常再试。人工重试入口是设置页的「检查更新」（它会先解封）；Obsidian 版本变了也自动解封。
	const appVersionRaw = String(source.appVersion == null ? "" : source.appVersion).trim();
	const appVersion = isRectoPluginVersion(appVersionRaw) ? appVersionRaw : "";
	if (state.blockedVersion
		&& compareRectoPluginVersions(state.blockedVersion, release.latest) >= 0
		&& state.blockedAppVersion === appVersion) {
		decision.reason = "blocked";
		return decision;
	}
	if (state.autoUpdate) {
		decision.action = source.busy ? "none" : "auto";
		decision.reason = source.busy ? "busy" : "auto";
		return decision;
	}
	// 忽略过的版本不再打扰；但更新的版本比忽略的还新时要重新提醒。
	if (state.ignoredVersion && compareRectoPluginVersions(state.ignoredVersion, release.latest) >= 0) {
		decision.reason = "ignored";
		return decision;
	}
	decision.action = "notify";
	decision.reason = "notify";
	return decision;
}

// tag 与 `manifest.version` 严格同名、无 `v` 前缀（AGENT_WORKFLOW 的 Plugin release gate
// 第 5 步定死的），所以资产地址可以直接拼出来，一次 GitHub API 都不用调。
function buildRectoReleaseAssetUrl(version, file, repo = RECTO_PLUGIN_RELEASE_REPO) {
	return `https://github.com/${repo}/releases/download/${encodeURIComponent(version)}/${encodeURIComponent(file)}`;
}

// 写盘前的最后一道门：远端 manifest 必须是同一个插件、正是我们要的那一版、且确实比当前新。
function validateRectoUpdateManifest(text, options = {}) {
	const expectedId = String(options.expectedId || "").trim();
	const expectedVersion = String(options.expectedVersion || "").trim();
	const currentVersion = String(options.currentVersion || "").trim();
	let parsed = null;
	try {
		parsed = JSON.parse(String(text || ""));
	} catch (error) {
		return { ok: false, version: "", reason: "invalid-json" };
	}
	if (!parsed || typeof parsed !== "object") return { ok: false, version: "", reason: "invalid-json" };
	const version = String(parsed.version == null ? "" : parsed.version).trim();
	if (String(parsed.id || "").trim() !== expectedId) return { ok: false, version, reason: "wrong-id" };
	if (!isRectoPluginVersion(version)) return { ok: false, version, reason: "bad-version" };
	if (expectedVersion && version !== expectedVersion) return { ok: false, version, reason: "version-mismatch" };
	if (!isRectoPluginVersion(currentVersion)) return { ok: false, version, reason: "current-unreadable" };
	if (compareRectoPluginVersions(version, currentVersion) <= 0) return { ok: false, version, reason: "not-newer" };
	// Obsidian 自带的更新路径会挡「你的 app 版本太低」；我们绕过了它，就得自己把这道门补回来。
	// 装上一个跑不起来的版本，插件连同它自己的更新入口一并消失，用户在应用内没有任何回头路。
	// 两个版本号有一个读不懂就放行——宁可漏挡，不可误伤。
	const minApp = String(parsed.minAppVersion == null ? "" : parsed.minAppVersion).trim();
	const appVersion = String(options.appVersion || "").trim();
	if (isRectoPluginVersion(minApp) && isRectoPluginVersion(appVersion)
		&& compareRectoPluginVersions(appVersion, minApp) < 0) {
		return { ok: false, version, reason: "app-too-old" };
	}
	return { ok: true, version, reason: "" };
}

/**
 * 更新包的下载：**先走 `obsidian.requestUrl`，node 的 `https` 只作兜底。**
 *
 * 这个顺序是实测逼出来的（2026-08-14）：机器上挂着代理时，更新稳定死在 `update-timeout`
 * ——`requestUrl` 跑在 Electron/Chromium 的网络栈上，**会用系统代理**；而 node 的 `https`
 * 不读任何代理设置，只裸连，于是在大陆直连 GitHub 的路上卡满 60 秒。
 *
 * 换个说法就是这条判据：**Obsidian 自己能更新插件，我们就能更新**——它下载 Release 资产
 * 走的正是同一个网络栈。反过来，node 那条路在少数环境里（企业代理、纯 IPv6）根本不通。
 *
 * node 版留作兜底，并且多一层 Content-Length 对账；`requestUrl` 那条对不上这个账（Chromium
 * 可能已替我们解过压），所以截断检测另有一道「main.js 必须以 module.exports 收尾」兜住。
 * 不复用 `nativeRequest`：它既不跟跳转、也不交出响应头，而 GitHub 的资产地址必定 302。
 */
async function requestRectoReleaseAsset(url) {
	if (typeof __recto_runtime.obsidian.requestUrl === "function") {
		try {
			return await requestRectoReleaseAssetViaObsidian(url);
		} catch (error) {
			console.warn("Recto: requestUrl download failed, falling back to node https",
				__recto_diagnostics.sanitizeLogText(String((error && error.message) || error)));
		}
	}
	return await requestRectoReleaseAssetViaNode(url);
}

async function requestRectoReleaseAssetViaObsidian(url) {
	const response = await __recto_runtime.obsidian.requestUrl({
		url,
		method: "GET",
		headers: { Accept: "application/octet-stream" },
		throw: false,
	});
	const status = response ? response.status : 0;
	if (status !== 200) throw new Error(`update-http-${status}`);
	const body = Buffer.from(response.arrayBuffer);
	if (!body.length) throw new Error("update-empty");
	if (body.length > RECTO_PLUGIN_UPDATE_MAX_BYTES) throw new Error("update-too-large");
	return body;
}

function requestRectoReleaseAssetViaNode(url, depth = 0) {
	return new Promise((resolve, reject) => {
		const target = new URL(url);
		if (target.protocol !== "https:") {
			reject(new Error("update-insecure-url"));
			return;
		}
		const req = __recto_runtime.https.request({
			hostname: target.hostname,
			port: target.port || 443,
			path: target.pathname + target.search,
			method: "GET",
			headers: { "User-Agent": "Recto-Obsidian-Plugin", Accept: "application/octet-stream" },
		}, res => {
			if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
				res.resume();
				if (depth >= 5) {
					reject(new Error("update-too-many-redirects"));
					return;
				}
				requestRectoReleaseAssetViaNode(new URL(res.headers.location, url).toString(), depth + 1).then(resolve, reject);
				return;
			}
			if (res.statusCode !== 200) {
				res.resume();
				reject(new Error(`update-http-${res.statusCode}`));
				return;
			}
			const declared = Number(res.headers["content-length"]);
			const chunks = [];
			let total = 0;
			res.on("data", chunk => {
				total += chunk.length;
				if (total > RECTO_PLUGIN_UPDATE_MAX_BYTES) {
					req.destroy(new Error("update-too-large"));
					return;
				}
				chunks.push(chunk);
			});
			res.on("end", () => {
				const body = Buffer.concat(chunks);
				if (Number.isFinite(declared) && declared !== body.length) {
					reject(new Error("update-truncated"));
					return;
				}
				resolve(body);
			});
			res.on("error", reject);
		});
		req.on("error", reject);
		// 兜底路径不值得等太久：主路径已经试过一轮，这里再卡 60 秒只是把失败拖长。
		req.setTimeout(30000, () => req.destroy(new Error("update-timeout")));
		req.end();
	});
}

Object.defineProperty(module.exports, "RECTO_PLUGIN_RELEASE_REPO", {
	enumerable: true,
	configurable: true,
	get() { return RECTO_PLUGIN_RELEASE_REPO; },
});
Object.defineProperty(module.exports, "RECTO_PLUGIN_RELEASE_FILES", {
	enumerable: true,
	configurable: true,
	get() { return RECTO_PLUGIN_RELEASE_FILES; },
});
Object.defineProperty(module.exports, "RECTO_PLUGIN_UPDATE_MAX_BYTES", {
	enumerable: true,
	configurable: true,
	get() { return RECTO_PLUGIN_UPDATE_MAX_BYTES; },
});
Object.defineProperty(module.exports, "RECTO_PLUGIN_UPDATE_STARTUP_DELAY_MS", {
	enumerable: true,
	configurable: true,
	get() { return RECTO_PLUGIN_UPDATE_STARTUP_DELAY_MS; },
});
Object.defineProperty(module.exports, "RECTO_PLUGIN_UPDATE_VEIL_MAX_MS", {
	enumerable: true,
	configurable: true,
	get() { return RECTO_PLUGIN_UPDATE_VEIL_MAX_MS; },
});
Object.defineProperty(module.exports, "isRectoPluginVersion", {
	enumerable: true,
	configurable: true,
	get() { return isRectoPluginVersion; },
});
Object.defineProperty(module.exports, "compareRectoPluginVersions", {
	enumerable: true,
	configurable: true,
	get() { return compareRectoPluginVersions; },
});
Object.defineProperty(module.exports, "normalizeRectoClientRelease", {
	enumerable: true,
	configurable: true,
	get() { return normalizeRectoClientRelease; },
});
Object.defineProperty(module.exports, "normalizeRectoPluginUpdateState", {
	enumerable: true,
	configurable: true,
	get() { return normalizeRectoPluginUpdateState; },
});
Object.defineProperty(module.exports, "RECTO_PLUGIN_UPDATE_TERMINAL_FAILURES", {
	enumerable: true,
	configurable: true,
	get() { return RECTO_PLUGIN_UPDATE_TERMINAL_FAILURES; },
});
Object.defineProperty(module.exports, "isRectoPluginUpdateTerminalFailure", {
	enumerable: true,
	configurable: true,
	get() { return isRectoPluginUpdateTerminalFailure; },
});
Object.defineProperty(module.exports, "looksLikeCompleteRectoPluginBundle", {
	enumerable: true,
	configurable: true,
	get() { return looksLikeCompleteRectoPluginBundle; },
});
Object.defineProperty(module.exports, "decideRectoPluginUpdate", {
	enumerable: true,
	configurable: true,
	get() { return decideRectoPluginUpdate; },
});
Object.defineProperty(module.exports, "buildRectoReleaseAssetUrl", {
	enumerable: true,
	configurable: true,
	get() { return buildRectoReleaseAssetUrl; },
});
Object.defineProperty(module.exports, "validateRectoUpdateManifest", {
	enumerable: true,
	configurable: true,
	get() { return validateRectoUpdateManifest; },
});
Object.defineProperty(module.exports, "requestRectoReleaseAsset", {
	enumerable: true,
	configurable: true,
	get() { return requestRectoReleaseAsset; },
});
Object.defineProperty(module.exports, "requestRectoReleaseAssetViaObsidian", {
	enumerable: true,
	configurable: true,
	get() { return requestRectoReleaseAssetViaObsidian; },
});
Object.defineProperty(module.exports, "requestRectoReleaseAssetViaNode", {
	enumerable: true,
	configurable: true,
	get() { return requestRectoReleaseAssetViaNode; },
});