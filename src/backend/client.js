"use strict";

// Backend JSON and multipart requests

// Extracted from main.js lines 7632-7776.

const __recto_diagnostics = require("../diagnostics.js");
const __recto_net_http = require("../net/http.js");
const __recto_runtime = require("../runtime.js");
const __recto_ui_i18n = require("../ui/i18n.js");
const __recto_utils = require("../utils.js");

// T171：发往 Recto 后端的每个请求都带上插件版本与界面语言。后端只在已登录的请求上，按北京时间
// 每人每天记一行「来过」（留存与版本分布），不记请求内容。版本在 onload 时从 manifest 设进来。
let rectoClientPluginVersion = "";
function setRectoClientPluginVersion(version) {
	const text = String(version || "").trim();
	rectoClientPluginVersion = /^\d+(?:\.\d+){1,3}$/.test(text) ? text : "";
}
function rectoClientHeaders() {
	const headers = {};
	if (rectoClientPluginVersion) headers["X-Recto-Plugin-Version"] = rectoClientPluginVersion;
	const locale = typeof __recto_ui_i18n.activeRectoUiLocale === "string" ? __recto_ui_i18n.activeRectoUiLocale : "";
	if (/^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})?$/.test(locale)) headers["X-Recto-Ui-Locale"] = locale;
	return headers;
}

async function requestBackendJson(settings, path, options = {}) {
	const baseUrl = __recto_utils.normalizeBackendBaseUrl(settings && settings.backendBaseUrl);
	const cleanPath = String(path || "");
	const url = `${baseUrl}${cleanPath.startsWith("/") ? cleanPath : `/${cleanPath}`}`;
	const body = options.body == null ? null : JSON.stringify(options.body);
	const headers = { Accept: "application/json", ...rectoClientHeaders(), ...(options.headers || {}) };
	if (body != null) headers["Content-Type"] = "application/json";
	if (settings && settings.backendSessionToken && !options.noAuth) {
		headers.Authorization = `Bearer ${settings.backendSessionToken}`;
	}
	const response = await __recto_net_http.nativeRequest(
		url,
		options.method || "GET",
		body,
		headers,
		options.timeout || 30000,
		{
			signal: options.signal,
			maxBytes: options.maxBytes || 1024 * 1024,
			decompressResponse: !!options.decompressResponse,
			deadlineMs: options.deadlineMs || options.timeout || 30000,
		}
	);
	const text = String(response.bodyText || "").trim();
	if (response.status < 200 || response.status >= 300) {
		// 前缀 `Backend HTTP <status>` 必须保留：isRetryableBackendRequestError 与
		// isBackendTaskNotFoundError 都靠它分类，去掉会让重试与 404 判定一起失效。
		throw __recto_diagnostics.createBackendHttpError(response.status, text);
	}
	if (!text) return null;
	try {
		return JSON.parse(text);
	} catch {
		const error = new Error("Backend returned invalid JSON");
		error.code = "INVALID_BACKEND_JSON";
		error.httpStatus = response.status;
		error.responseReceived = true;
		throw error;
	}
}

function normalizeMultipartToken(value, fallback) {
	return String(value || fallback || "file")
		.replace(/["\r\n]/g, "_")
		.slice(0, 160);
}

// T83-J-B：截断必须保住扩展名。裸切会把正好压线的长名字切成 `….p`，
// 后端按扩展名判 PDF 就会回 400「Only PDF uploads are accepted」。
function truncateNameKeepingExtension(value, maxChars) {
	const name = String(value || "");
	if (name.length <= maxChars) return name;
	const dot = name.lastIndexOf(".");
	const ext = dot > 0 ? name.slice(dot) : "";
	if (!ext || ext.length >= maxChars) return name.slice(0, maxChars);
	return `${name.slice(0, maxChars - ext.length).trimEnd()}${ext}`;
}

// T83-J-B：文件名要同时给 ASCII 回退与 RFC 5987 的 `filename*`。
// 只写裸 UTF-8 字节的话 busboy 会按 latin1 读——服务端拿到的既是乱码、字符数还比实际多，
// 一个 120 字符含中文的名字会膨胀到 122，撞上后端 120 的截断上限、把 `.pdf` 切掉。
function buildMultipartFilenameParams(filename) {
	const clean = truncateNameKeepingExtension(String(filename || "paper.pdf").replace(/["\r\n]/g, "_"), 160) || "paper.pdf";
	const ascii = clean.replace(/[^\x20-\x7E]/g, "_");
	const encoded = encodeURIComponent(clean).replace(/['()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
	return `filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

function buildMultipartBody(fields, files, boundary) {
	const chunks = [];
	const pushText = (value) => chunks.push(Buffer.from(value, "utf8"));
	for (const [name, value] of Object.entries(fields || {})) {
		pushText(`--${boundary}\r\n`);
		pushText(`Content-Disposition: form-data; name="${normalizeMultipartToken(name, "field")}"\r\n\r\n`);
		pushText(`${String(value)}\r\n`);
	}
	for (const file of files || []) {
		pushText(`--${boundary}\r\n`);
		pushText(`Content-Disposition: form-data; name="${normalizeMultipartToken(file.name, "file")}"; ${buildMultipartFilenameParams(file.filename)}\r\n`);
		pushText(`Content-Type: ${String(file.contentType || "application/octet-stream")}\r\n\r\n`);
		chunks.push(Buffer.isBuffer(file.data) ? file.data : Buffer.from(file.data || ""));
		pushText("\r\n");
	}
	pushText(`--${boundary}--\r\n`);
	return Buffer.concat(chunks);
}

async function requestBackendMultipartJson(settings, path, parts, options = {}) {
	const baseUrl = __recto_utils.normalizeBackendBaseUrl(settings && settings.backendBaseUrl);
	const cleanPath = String(path || "");
	const url = `${baseUrl}${cleanPath.startsWith("/") ? cleanPath : `/${cleanPath}`}`;
	const boundary = `recto-${__recto_runtime.crypto.randomBytes(12).toString("hex")}`;
	const body = buildMultipartBody(options.fields || {}, parts || [], boundary);
	const headers = {
		Accept: "application/json",
		"Content-Type": `multipart/form-data; boundary=${boundary}`,
		"Content-Length": body.length,
		...rectoClientHeaders(),
		...(options.headers || {}),
	};
	if (settings && settings.backendSessionToken && !options.noAuth) {
		headers.Authorization = `Bearer ${settings.backendSessionToken}`;
	}
	const response = await __recto_net_http.nativeRequest(
		url,
		options.method || "POST",
		body,
		headers,
		options.timeout || 120000,
		{
			signal: options.signal,
			maxBytes: options.maxBytes || 1024 * 1024,
			deadlineMs: options.deadlineMs || options.timeout || 120000,
		}
	);
	const text = String(response.bodyText || "").trim();
	if (response.status < 200 || response.status >= 300) {
		// 前缀 `Backend HTTP <status>` 必须保留：isRetryableBackendRequestError 与
		// isBackendTaskNotFoundError 都靠它分类，去掉会让重试与 404 判定一起失效。
		throw __recto_diagnostics.createBackendHttpError(response.status, text);
	}
	if (!text) return null;
	try {
		return JSON.parse(text);
	} catch {
		const error = new Error("Backend returned invalid JSON");
		error.code = "INVALID_BACKEND_JSON";
		error.httpStatus = response.status;
		error.responseReceived = true;
		throw error;
	}
}

Object.defineProperty(module.exports, "rectoClientPluginVersion", {
	enumerable: true,
	configurable: true,
	get() { return rectoClientPluginVersion; },
	set(value) { rectoClientPluginVersion = value; },
});
Object.defineProperty(module.exports, "setRectoClientPluginVersion", {
	enumerable: true,
	configurable: true,
	get() { return setRectoClientPluginVersion; },
});
Object.defineProperty(module.exports, "rectoClientHeaders", {
	enumerable: true,
	configurable: true,
	get() { return rectoClientHeaders; },
});
Object.defineProperty(module.exports, "requestBackendJson", {
	enumerable: true,
	configurable: true,
	get() { return requestBackendJson; },
});
Object.defineProperty(module.exports, "normalizeMultipartToken", {
	enumerable: true,
	configurable: true,
	get() { return normalizeMultipartToken; },
});
Object.defineProperty(module.exports, "truncateNameKeepingExtension", {
	enumerable: true,
	configurable: true,
	get() { return truncateNameKeepingExtension; },
});
Object.defineProperty(module.exports, "buildMultipartFilenameParams", {
	enumerable: true,
	configurable: true,
	get() { return buildMultipartFilenameParams; },
});
Object.defineProperty(module.exports, "buildMultipartBody", {
	enumerable: true,
	configurable: true,
	get() { return buildMultipartBody; },
});
Object.defineProperty(module.exports, "requestBackendMultipartJson", {
	enumerable: true,
	configurable: true,
	get() { return requestBackendMultipartJson; },
});