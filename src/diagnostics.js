"use strict";

// Diagnostics, host probes, public errors, and retry helpers

// Extracted from main.js lines 7778-8258.

const __recto_document_metadata = require("./document/metadata.js");
const __recto_reader_compare = require("./reader/compare.js");
const __recto_runtime = require("./runtime.js");
const __recto_settings_defaults = require("./settings/defaults.js");
const __recto_ui_i18n = require("./ui/i18n.js");

const MAX_SANITIZED_LOG_TEXT_LENGTH = 2000;

function sanitizeLogText(value) {
	let s = String(value == null ? "" : value);
	s = s.replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [redacted]");
	s = s.replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, "[redacted-jwt]");
	s = s.replace(/\bsk-[A-Za-z0-9._-]{8,}\b/g, "sk-[redacted]");
	s = s.replace(
		/("?(?:api[_-]?key|token|authorization|file_urls?|full_zip_url|uploadUrl|zip)"?\s*:\s*)(\[[^\]\r\n]*\]|"[^"\r\n]*"|'[^'\r\n]*'|[^,}\s]+)/gi,
		"$1[redacted]"
	);
	s = s.replace(/((?:上传URL|zip)\s*:\s*)\S+/gi, "$1[redacted]");
	s = s.replace(/(https?:\/\/[^\s"'<>?)]+)\?([^\s"'<>)]*)/g, "$1?[redacted]");
	s = s.replace(/\b[A-Za-z]:[\\/][^\s"'<>|)；，。]+/g, "[redacted-path]");
	s = s.replace(/(^|[\s("'=])\/(?!\/)(?:[^/\s"'<>]+\/)+[^\s"'<>)]*/g, "$1[redacted-path]");
	if (s.length > MAX_SANITIZED_LOG_TEXT_LENGTH) {
		s = `${s.slice(0, MAX_SANITIZED_LOG_TEXT_LENGTH)}...[truncated ${s.length - MAX_SANITIZED_LOG_TEXT_LENGTH} chars]`;
	}
	return s;
}

// T88-J: only machine fields and plugin source locations are diagnostics. Exception prose,
// custom fields and response bodies may contain a document or credentials and never leave here.
const RECTO_DIAGNOSTIC_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const RECTO_DIAGNOSTIC_MAX_BATCH_BYTES = 60000;
const RECTO_DIAGNOSTIC_METRICS = ["items", "pages", "characters", "bytes", "attempt", "failureCount", "httpStatus", "durationMs", "dropped", "expiredUnacknowledged", "queueResets", "neededPages", "availablePages", "shortfallPages"];
function rectoDiagnosticTag(value, fallback = "unknown") {
	return typeof value === "string" && /^[a-zA-Z][a-zA-Z0-9_.:-]{0,79}$/.test(value) ? value : fallback;
}
function rectoDiagnosticMetrics(value) {
	const out = {};
	for (const key of RECTO_DIAGNOSTIC_METRICS) {
		const n = value && value[key];
		if (typeof n === "number" && Number.isFinite(n) && n >= 0 && n <= 1e12) out[key] = n;
	}
	return out;
}
function buildRectoDiagnosticError(error, depth = 0) {
	if (!error || depth > 2) return null;
	const frames = [];
	for (const line of String(error.stack || "").split("\n").slice(1, 16)) {
		const hit = /\b(?:main\.js|plugin:recto):(\d+):(\d+)/.exec(line);
		if (!hit) continue;
		const symbol = /^\s*at\s+([a-zA-Z_$][\w.$<>]*)\s/.exec(line)?.[1] || "anonymous";
		frames.push({ symbol: rectoDiagnosticTag(symbol), module: "main.js", line: Number(hit[1]), column: Number(hit[2]) });
	}
	return { name: ["Error", "TypeError", "SyntaxError", "RangeError", "ReferenceError", "URIError", "EvalError", "AggregateError", "AbortError", "DOMException"].includes(error.name) ? error.name : "Error", code: classifyRectoDiagnosticError(error),
		publicCode: /^[A-Z][A-Z0-9_]{1,79}$/.test(error.backendErrorCode || "") ? error.backendErrorCode : "unknown",
		uiKey: Object.prototype.hasOwnProperty.call(__recto_ui_i18n.RECTO_UI_MESSAGES.en, error.rectoUiKey || "") ? error.rectoUiKey : "unknown", frames,
		cause: error.cause === error ? null : buildRectoDiagnosticError(error.cause, depth + 1) };
}
function classifyRectoDiagnosticError(error) {
	if (error?.code) return /^[A-Z][A-Z0-9_]{1,79}$/.test(error.code) ? error.code : "UNCLASSIFIED_EXCEPTION";
	if (error?.backendErrorCode) return rectoDiagnosticTag(error.backendErrorCode, "BACKEND_REQUEST_FAILED");
	if (error?.rectoUiKey) return "LOCAL_PRODUCT_ERROR";
	const message = String(error?.message || "");
	for (const [pattern, code] of [
		[/输出文件已存在|output file already exists/i, "OUTPUT_ALREADY_EXISTS"],
		[/Response too large/i, "RESPONSE_TOO_LARGE"],
		[/Request deadline exceeded/i, "REQUEST_DEADLINE_EXCEEDED"],
		[/Selected PDF is not readable/i, "PDF_INPUT_UNAVAILABLE"],
		[/Selected Sidecar is not uploadable/i, "SIDECAR_INPUT_INVALID"],
		[/Translation input changed during selection/i, "SOURCE_REVISION_MISMATCH"],
		[/原文.*改变|source changed/i, "SOURCE_REVISION_MISMATCH"],
		[/原文与目标语言相同|languages are the same/i, "SAME_TARGET_LANGUAGE"],
		[/译文.*已存在|已有.*译文|target.*already exists|translation already exists/i, "TARGET_ALREADY_EXISTS"],
		[/找不到原文|Source file is missing/i, "SOURCE_FILE_MISSING"],
		[/请先购买翻译页|额度不足|not enough|insufficient credits/i, "INSUFFICIENT_CREDITS"],
		[/24\s*(?:MiB|MB)|sidecar.*too large/i, "SIDECAR_TOO_LARGE"],
		[/Sidecar|结构信息|源 Markdown|translation alignment|译文.*校验|对齐.*校验/i, "DOCUMENT_STRUCTURE_INVALID"],
		[/不支持.*语言|language.*unavailable|未确认.*语言|confirm.*language/i, "LANGUAGE_CAPABILITY_UNAVAILABLE"],
		[/polling timed out/i, "TASK_POLL_TIMEOUT"],
		[/ECONN|ENOTFOUND|network|timed?\s*out/i, "NETWORK_FAILURE"],
	]) if (pattern.test(message)) return code;
	return error?.name === "TypeError" ? "JS_TYPE_ERROR" : error?.name === "SyntaxError" ? "JS_SYNTAX_ERROR" : "UNCLASSIFIED_EXCEPTION";
}
function buildRectoDiagnosticEvent(context, input = {}) {
	return {
		eventId: __recto_runtime.crypto.randomUUID(), operationId: __recto_document_metadata.normalizeRectoUuid(context.operationId),
		taskId: __recto_document_metadata.normalizeRectoUuid(Object.prototype.hasOwnProperty.call(input, "taskId") ? input.taskId : context.taskId) || null,
		itemId: __recto_document_metadata.normalizeRectoUuid(context.itemId) || null,
		scope: input.scope || context.scope || "phase",
		artifacts: normalizeRectoDiagnosticArtifacts(input.artifacts),
		occurredAt: new Date().toISOString(), operation: rectoDiagnosticTag(context.operation),
		stage: rectoDiagnosticTag(input.stage || context.stage), outcome: input.outcome || "stage",
		code: rectoDiagnosticTag(input.code), pluginVersion: /^\d+(?:\.\d+){1,3}$/.test(context.pluginVersion) ? context.pluginVersion : null,
		platform: ["win32", "darwin", "linux", "android", "ios"].includes(process.platform) ? process.platform : null,
		buildId: /^[a-f0-9]{64}$/.test(context.buildId || "") ? context.buildId : null,
		appVersion: /^\d+(?:\.\d+){1,3}$/.test(__recto_runtime.obsidian.apiVersion || "") ? __recto_runtime.obsidian.apiVersion : null,
		metrics: rectoDiagnosticMetrics(input.metrics), error: buildRectoDiagnosticError(input.error),
		requestId: __recto_document_metadata.normalizeRectoUuid(input.requestId) || null,
		requestState: ["not_sent", "sending", "responded", "transport_failed"].includes(input.requestState) ? input.requestState : "not_sent",
		route: input.route || null, method: input.method || null,
	};
}
function normalizeRectoDiagnosticArtifacts(value) {
	const out = {};
	for (const key of ["translation", "summary"]) {
		if (["succeeded", "failed", "degraded", "skipped"].includes(value?.[key])) out[key] = value[key];
	}
	return out;
}
function normalizeStoredDiagnosticEntry(entry) {
	const e = entry?.event;
	if (!e || !__recto_document_metadata.normalizeRectoUuid(e.eventId) || !__recto_document_metadata.normalizeRectoUuid(e.operationId) || !Number.isFinite(Date.parse(e.occurredAt))
		|| !["started", "stage", "succeeded", "failed", "blocked", "skipped", "cancelled", "interrupted"].includes(e.outcome)) return null;
	const cleanError = (error, depth = 0) => {
		if (!error || depth > 2) return null;
		return { name: ["Error", "TypeError", "SyntaxError", "RangeError", "ReferenceError", "URIError", "EvalError", "AggregateError", "AbortError", "DOMException"].includes(error.name) ? error.name : "Error",
			code: /^[A-Z][A-Z0-9_]{1,79}$/.test(error.code || "") ? error.code : "UNCLASSIFIED_EXCEPTION",
			publicCode: /^[A-Z][A-Z0-9_]{1,79}$/.test(error.publicCode || "") ? error.publicCode : "unknown",
			uiKey: Object.prototype.hasOwnProperty.call(__recto_ui_i18n.RECTO_UI_MESSAGES.en, error.uiKey || "") ? error.uiKey : "unknown",
			frames: (Array.isArray(error.frames) ? error.frames : []).slice(0, 15).filter(f => f?.module === "main.js" && Number.isSafeInteger(f.line) && f.line > 0 && Number.isSafeInteger(f.column) && f.column > 0)
				.map(f => ({ symbol: rectoDiagnosticTag(f.symbol), module: "main.js", line: f.line, column: f.column })), cause: cleanError(error.cause, depth + 1) };
	};
	const route = typeof e.route === "string" && /^\/api\/v1\/tasks(?:\/(?:translation|capabilities|:taskId(?:\/(?:upload|sidecar|submit|run-real|result|result\/ack|cancel|retry))?))?$/.test(e.route) ? e.route : null;
	return { userId: __recto_document_metadata.normalizeRectoUuid(entry.userId) || null, attempts: Math.max(0, Math.min(20, Number(entry.attempts) || 0)), nextAttemptAt: Math.max(0, Math.min(Date.now() + 3600000, Number(entry.nextAttemptAt) || 0)),
		event: { eventId: e.eventId, operationId: e.operationId, taskId: __recto_document_metadata.normalizeRectoUuid(e.taskId) || null, occurredAt: new Date(e.occurredAt).toISOString(),
			itemId: __recto_document_metadata.normalizeRectoUuid(e.itemId) || null, scope: ["operation", "item", "phase", "request"].includes(e.scope) ? e.scope : "phase", artifacts: normalizeRectoDiagnosticArtifacts(e.artifacts),
			operation: rectoDiagnosticTag(e.operation), stage: rectoDiagnosticTag(e.stage), outcome: e.outcome, code: rectoDiagnosticTag(e.code),
			pluginVersion: /^\d+(?:\.\d+){1,3}$/.test(e.pluginVersion || "") ? e.pluginVersion : null,
			buildId: /^[a-f0-9]{64}$/.test(e.buildId || "") ? e.buildId : null, appVersion: /^\d+(?:\.\d+){1,3}$/.test(e.appVersion || "") ? e.appVersion : null,
			platform: ["win32", "darwin", "linux", "android", "ios"].includes(e.platform) ? e.platform : null,
			metrics: rectoDiagnosticMetrics(e.metrics), error: cleanError(e.error), requestId: __recto_document_metadata.normalizeRectoUuid(e.requestId) || null,
			requestState: ["not_sent", "sending", "responded", "transport_failed"].includes(e.requestState) ? e.requestState : "not_sent", route, method: ["GET", "POST"].includes(e.method) ? e.method : null } };
}

class RectoDiagnosticQueue {
	constructor(filePath, send, account) {
		this.filePath = filePath; this.send = send; this.account = account;
		this.state = null; this.serial = Promise.resolve(); this.flushing = null;
		this.persistenceFailures = 0; this.stopped = false;
		this.dirty = false;
	}
	mutate(callback) {
		const work = this.serial.then(async () => {
			if (!this.state) {
				try {
					const bytes = await __recto_runtime.fs.promises.readFile(this.filePath);
					if (bytes.length > 2 * 1024 * 1024) { const error = new Error("Invalid diagnostic queue"); error.code = "DIAGNOSTIC_QUEUE_CORRUPT"; throw error; }
					const parsed = JSON.parse(bytes.toString("utf8"));
					if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.entries)) { const error = new Error("Invalid diagnostic queue"); error.code = "DIAGNOSTIC_QUEUE_CORRUPT"; throw error; }
					const entries = parsed.entries.map(normalizeStoredDiagnosticEntry).filter(Boolean).slice(-250);
					this.state = { version: 1, entries, dropped: Math.max(0, Number(parsed.dropped) || 0) + parsed.entries.length - entries.length,
						expiredUnacknowledged: Math.max(0, Number(parsed.expiredUnacknowledged) || 0), queueResets: Math.max(0, Number(parsed.queueResets) || 0) };
					this.dirty = JSON.stringify(this.state) !== bytes.toString("utf8");
				} catch (error) {
					const corrupt = error instanceof SyntaxError || error.code === "DIAGNOSTIC_QUEUE_CORRUPT";
					if (error.code !== "ENOENT" && !corrupt) throw error; // disk access failures remain fail open
					this.state = { version: 1, dropped: 0, expiredUnacknowledged: 0, queueResets: corrupt ? 1 : 0, entries: [] };
					this.dirty = corrupt;
				}
			}
			const next = JSON.parse(JSON.stringify(this.state));
			const result = callback(next);
			const encoded = JSON.stringify(next);
			if (!this.dirty && encoded === JSON.stringify(this.state)) return result;
			const temp = `${this.filePath}.tmp`;
			const handle = await __recto_runtime.fs.promises.open(temp, "w", 0o600);
			try { await handle.writeFile(encoded, "utf8"); await handle.sync(); }
			finally { await handle.close(); }
			await __recto_runtime.fs.promises.rename(temp, this.filePath);
			this.state = JSON.parse(encoded);
			this.dirty = false;
			return result;
		});
		this.serial = work.catch(() => { this.persistenceFailures++; });
		return work;
	}
	pruneExpired(state, now) {
		const before = state.entries.length;
		state.entries = state.entries.filter(e => now - Date.parse(e.event.occurredAt) < RECTO_DIAGNOSTIC_TTL_MS);
		const expired = before - state.entries.length;
		state.dropped = (state.dropped || 0) + expired;
		state.expiredUnacknowledged = (state.expiredUnacknowledged || 0) + expired;
	}
	async append(userId, event) {
		return this.mutate(state => {
			const now = Date.now();
			this.pruneExpired(state, now);
			event.metrics = { ...event.metrics, dropped: (state.dropped || 0) + this.persistenceFailures, expiredUnacknowledged: state.expiredUnacknowledged || 0, queueResets: state.queueResets || 0 };
			state.entries.push({ userId: __recto_document_metadata.normalizeRectoUuid(userId) || null, event, attempts: 0, nextAttemptAt: 0 });
			while (state.entries.length > 250 || Buffer.byteLength(JSON.stringify(state)) > 1024 * 1024) {
				// Keep failures/blocks ahead of routine stages, then preserve terminal evidence.
				const priority = e => ["failed", "blocked", "interrupted"].includes(e.event.outcome) ? 2 : ["started", "stage"].includes(e.event.outcome) ? 0 : 1;
				const lowest = Math.min(...state.entries.map(priority));
				state.entries.splice(state.entries.findIndex(e => priority(e) === lowest), 1);
				state.dropped = (state.dropped || 0) + 1;
			}
			if (state.entries.length) state.entries[state.entries.length - 1].event.metrics.dropped = (state.dropped || 0) + this.persistenceFailures;
		});
	}
	async flush() {
		if (this.stopped) return;
		if (this.flushing) return this.flushing;
		const work = (async () => { for (let i = 0; i < 6 && !this.stopped; i++) { if (!await this.flushOnce()) break; } })();
		this.flushing = work;
		try { await work; } finally { if (this.flushing === work) this.flushing = null; }
	}
	async flushOnce() {
		const account = this.account();
		const selected = await this.mutate(state => {
			const now = Date.now();
			this.pruneExpired(state, now);
			const batch = [];
			for (const entry of state.entries.filter(e => account?.allowed && account?.token && e.userId && e.userId === account.userId && e.nextAttemptAt <= now)) {
				const bytes = Buffer.byteLength(JSON.stringify({ events: [...batch.map(e => e.event), entry.event] }), "utf8");
				if (bytes > RECTO_DIAGNOSTIC_MAX_BATCH_BYTES) {
					if (batch.length) break;
					// An unexpected oversized single entry must not block the rest of the queue.
					state.entries = state.entries.filter(e => e !== entry);
					state.dropped = (state.dropped || 0) + 1;
					continue;
				}
				batch.push(entry);
				if (batch.length === 10) break;
			}
			return batch;
		});
		if (!selected.length || this.stopped) return;
		const ids = new Set(selected.map(e => e.event.eventId));
		let ack = new Set();
		let expiredAck = new Set();
		try {
			this.controller = new AbortController();
			const receipt = await this.send(selected.map(e => e.event), account, this.controller.signal);
			if (receipt?.version === 1 && Array.isArray(receipt.acceptedEventIds) && Array.isArray(receipt.expiredEventIds)) {
				ack = new Set([...receipt.acceptedEventIds, ...receipt.expiredEventIds].filter(id => ids.has(id)));
				expiredAck = new Set(receipt.expiredEventIds.filter(id => ids.has(id) && !receipt.acceptedEventIds.includes(id)));
			}
		} catch { /* no recursive diagnostics, no toast, no business signal */ }
		finally { this.controller = null; }
		await this.mutate(state => {
			const expired = state.entries.filter(e => e.userId === account.userId && expiredAck.has(e.event.eventId)).length;
			state.dropped = (state.dropped || 0) + expired;
			state.expiredUnacknowledged = (state.expiredUnacknowledged || 0) + expired;
			state.entries = state.entries.filter(e => e.userId !== account.userId || !ack.has(e.event.eventId));
			for (const e of state.entries) if (e.userId === account.userId && ids.has(e.event.eventId)) {
				e.attempts = Math.min(20, e.attempts + 1);
				e.nextAttemptAt = Date.now() + Math.min(3600000, 15000 * 2 ** (e.attempts - 1));
			}
		});
		return ack.size;
	}
	stop() { this.stopped = true; this.controller?.abort(); }
}

// T157：宿主能力探针。Recto 有几处依赖 Obsidian / Electron 的未公开内部，各处都有降级兜底，
// 所以降级本身是静默的——Obsidian 一升版，用户只会觉得「双栏又跳了」「不自动更新了」。
// 这里只做体检、不修：每项返回 ok / missing（接口不在）/ broken（接口在但实测不灵）。
// 上报与去重在 RectoPlugin.reportRectoHostCapabilities；隔离真机门是 `node tools/native-harness.js host-probe`。
const RECTO_HOST_CAPABILITIES = ["async_context", "self_reload", "drag_manager", "settings_tab", "command_registry", "preview_renderer", "editor_cm"];
const RECTO_HOST_CAPABILITY_STATES = ["ok", "missing", "broken"];

// 上下文传递（`createRectoContextScope`）坏了，操作归属与诊断链会一起丢，所以要实跑：跨两种 await 还拿得到才算 ok。
async function probeRectoAsyncContext() {
	let hooks = null;
	try { hooks = require("v8").promiseHooks || null; } catch {}
	if (!hooks || typeof hooks.createHook !== "function") return "missing";
	const scope = __recto_runtime.createRectoContextScope(), marker = {};
	try {
		const kept = await scope.run(marker, async () => {
			await Promise.resolve();
			await new Promise(resolve => setTimeout(resolve, 0));
			return scope.getStore() === marker;
		});
		return kept ? "ok" : "broken";
	} catch { return "broken"; }
}

// 方法名与各调用点的守卫一致：reloadRectoPluginSelf、startHubFileDrag、openRectoSettings /
// refreshSettingsTabIfOpen、refreshUiLanguage。调用点改了依赖，这里同步改。
function probeRectoHostApis(app) {
	const has = (object, names) => !!object && names.every(name => typeof object[name] === "function");
	return {
		self_reload: has(app && app.plugins, ["disablePlugin", "enablePlugin"]) ? "ok" : "missing",
		drag_manager: has(app && app.dragManager, ["dragFile", "dragFiles", "onDragStart"]) ? "ok" : "missing",
		settings_tab: has(app && app.setting, ["open", "openTabById", "close"]) && Array.isArray(app.setting.pluginTabs) ? "ok" : "missing",
		command_registry: app && app.commands && app.commands.commands && typeof app.commands.commands === "object" ? "ok" : "missing",
	};
}

// 阅读视图保位守卫：真挂一次再卸掉，判据就是守卫自己的 attach()，不另写一套结构检查。
function probeRectoPreviewRenderer(view) {
	const guard = new __recto_reader_compare.RectoPreviewResizeGuard(view);
	if (!guard.renderer) return null;
	const attached = guard.attach();
	guard.detach();
	return attached ? "ok" : "missing";
}

// 编辑视图像素对齐：与双栏运行时同一判据（resolveRectoMdCoord）。
function probeRectoEditorCoords(view) {
	const coord = __recto_reader_compare.resolveRectoMdCoord(view);
	return coord === "editor-pixel" ? "ok" : coord === "editor-line" ? "missing" : null;
}

function getSanitizedErrorMessage(error) {
	return sanitizeLogText(error && error.message ? error.message : error);
}

const USER_FACING_TECHNICAL_ERROR_PATTERN = /(?:\b(?:backend|http|json|api|endpoint|route|url|task\s*id|stack|trace|token|bearer|hmac|signature|sqlite|postgres(?:ql)?|mysql|redis|prisma|nestjs?|nginx|cloudflare|provider|model|sidecar)\b|后端|接口地址|任务\s*ID|服务端原文|供应商|上游服务|模型|\[redacted-|<\/?html|https?:\/\/|[A-Za-z]:[\\/]|\\\\[^\\\s]+\\|\/(?:Users|home|var|tmp|www|etc)\/)/i;

const BACKEND_PUBLIC_ERROR_KEYS = Object.freeze({
	INSUFFICIENT_CREDITS: "error.insufficientCredits", TASK_NOT_FOUND: "error.taskExpired",
	TASK_NOT_READY: "error.taskNotReady", NO_TRANSLATABLE_CONTENT: "error.noTranslatableContent",
	SAME_TARGET_LANGUAGE: "error.sameTargetLanguage", PDF_REQUIRED: "error.pdfRequired",
	DOCUMENT_LANGUAGE_CONFIRMATION_REQUIRED: "error.languageConfirmation", DOCUMENT_OCR_LANGUAGE_UNSUPPORTED: "error.ocrLanguage",
	DOCUMENT_OCR_SOURCE_UNSUPPORTED: "error.ocrSourceUnsupported", DOCUMENT_OCR_TEXT_UNREADABLE: "error.ocrUnreadable",
	DOCUMENT_LANGUAGE_CONTRACT_UNSUPPORTED: "error.languageContract", DOCUMENT_SOURCE_REVISION_MISMATCH: "error.sourceRevision",
	DOCUMENT_FORMAT_UNSUPPORTED: "error.documentFormat",
	PDF_INVALID: "error.pdfInvalid", PDF_TOO_LARGE: "error.pdfTooLarge",
	PLAN_UNAVAILABLE: "error.planUnavailable", PLAN_NOT_PURCHASABLE: "error.planNotPurchasable",
	CHECKOUT_EXPIRED: "error.checkoutExpired", ORDER_NOT_FOUND: "error.orderNotFound",
	PAYMENT_UNAVAILABLE: "error.paymentUnavailable", PAYMENT_METHOD_UNAVAILABLE: "error.paymentMethodUnavailable",
	TASK_STATE_CONFLICT: "error.taskStateConflict", PAGE_LIMIT_EXCEEDED: "error.pageLimitExceeded",
	TRANSLATION_PAGE_LIMIT_EXCEEDED: "error.translationPageLimitExceeded",
	TASK_QUEUE_TIMEOUT: "error.queueTimeout", TASK_RUNNING_TIMEOUT: "error.runningTimeout",
	TASK_QUERY_UNAVAILABLE: "error.queryUnavailable", TASK_SUBMISSION_UNCERTAIN: "error.submissionUncertain",
	TASK_PROCESSING_FAILED: "error.remoteTask", SESSION_EXPIRED: "error.sessionExpired",
	TASK_RESULT_INCOMPLETE: "error.resultIncomplete",
	RATE_LIMITED: "error.busy", SERVICE_UNAVAILABLE: "error.unavailable",
	REQUEST_INVALID: "error.requestInvalid", RESOURCE_NOT_FOUND: "error.resourceUnavailable",
});

function normalizeBackendPublicError(code, params) {
	const cleanCode = String(code || "").trim();
	if (!Object.prototype.hasOwnProperty.call(BACKEND_PUBLIC_ERROR_KEYS, cleanCode)) return null;
	const clean = {};
	if (cleanCode === "PAGE_LIMIT_EXCEEDED") {
		if (!Number.isSafeInteger(params && params.limit) || params.limit <= 0 || params.limit > 10000) return null;
		clean.limit = params.limit;
	}
	if (cleanCode === "TRANSLATION_PAGE_LIMIT_EXCEEDED") {
		if (!Number.isSafeInteger(params && params.pages) || params.pages <= 0 || params.pages > 10000
			|| !Number.isSafeInteger(params && params.limit) || params.limit <= 0 || params.limit > 10000) return null;
		clean.pages = params.pages;
		clean.limit = params.limit;
	}
	if (cleanCode === "TASK_STATE_CONFLICT") {
		if (!/^(?:created|uploaded|queued|processing_submitted|processing|ready|failed|canceled|expired|retrying)$/.test(String(params && params.status || ""))) return null;
		clean.status = params.status;
	}
	return { code: cleanCode, params: clean };
}

function createBackendHttpError(status, bodyText) {
	let body = null;
	try { body = JSON.parse(String(bodyText || "")); } catch { /* gateway text is never user copy */ }
	let publicError = normalizeBackendPublicError(body && body.code, body && body.params);
	if (!publicError && body && /^insufficient credits\.?$/i.test(String(body.message || ""))) {
		publicError = normalizeBackendPublicError("INSUFFICIENT_CREDITS", {});
	}
	// Keep the status prefix for retry and 404 classification; never embed server diagnostics.
	const error = new Error(`Backend HTTP ${status}: ${publicError ? publicError.code : "REQUEST_FAILED"}`);
	error.httpStatus = status;
	if (publicError) {
		error.backendErrorCode = publicError.code;
		error.backendErrorParams = publicError.params;
	} else if (body && typeof body.code === "string") {
		error.backendErrorCode = "UNKNOWN";
	}
	return error;
}

function backendPublicErrorText(code, params, locale = __recto_ui_i18n.activeRectoUiLocale) {
	const item = normalizeBackendPublicError(code, params);
	if (!item) return __recto_ui_i18n.translateRectoUi(locale, "error.default");
	const safeParams = { ...item.params };
	if (item.code === "TASK_STATE_CONFLICT") {
		const status = item.params.status || "processing";
		safeParams.status = locale === "zh-CN"
			? ({ created: "创建中", uploaded: "已上传", queued: "排队中", processing_submitted: "提交中", processing: "处理中", ready: "已完成", failed: "失败", canceled: "已取消", expired: "已过期", retrying: "重试中" }[status] || "处理中")
			: status.replace(/_/g, " ");
	}
	return __recto_ui_i18n.translateRectoUi(locale, BACKEND_PUBLIC_ERROR_KEYS[item.code], safeParams);
}

function getUserFacingErrorMessage(error, fallback = __recto_ui_i18n.rectoUiText("error.default")) {
	if (error && error.backendErrorCode) return backendPublicErrorText(error.backendErrorCode, error.backendErrorParams);
	const safeFallback = __recto_ui_i18n.activeRectoUiLocale === "en" && /[\u3400-\u9fff]/.test(String(fallback || ""))
		? __recto_ui_i18n.rectoUiText("error.default") : fallback;
	if (error && error.rectoUiKey) return __recto_ui_i18n.rectoUiText(error.rectoUiKey, error.rectoUiParams);
	const code = String((error && error.code) || "").trim().toUpperCase();
	if (code === "RECTO_CLOUD_CONSENT_REQUIRED") return __recto_ui_i18n.rectoUiText("error.cloudConsent");
	if (code === "RECTO_REMOTE_TASK_FAILED") return __recto_ui_i18n.rectoUiText("error.remoteTask");
	const message = getSanitizedErrorMessage(error).trim();
	if (!message) return safeFallback;
	if (/insufficient credits/i.test(message) || /账户额度不足/.test(message)) {
		return __recto_ui_i18n.rectoUiText("error.insufficientCredits");
	}
	const httpStatus = message.match(/\bBackend HTTP (\d{3})\b/i);
	if (httpStatus) {
		const status = Number(httpStatus[1]);
		if (status === 401 || status === 403) return __recto_ui_i18n.rectoUiText("error.sessionExpired");
		if (status === 404) return __recto_ui_i18n.rectoUiText("error.taskExpired");
		if (status === 408 || status === 425 || status === 429) return __recto_ui_i18n.rectoUiText("error.busy");
		if (status >= 500) return __recto_ui_i18n.rectoUiText("error.unavailable");
		return __recto_ui_i18n.rectoUiText("error.invalidSubmission");
	}
	if (isCancellationError(error)) return __recto_ui_i18n.rectoUiText("error.cancelled");
	if (isRetryableBackendRequestError(error)) return __recto_ui_i18n.rectoUiText("error.network");
	if (USER_FACING_TECHNICAL_ERROR_PATTERN.test(message)) return safeFallback;
	// 本地校验大多已经是短中文句；纯英文自由文本通常来自运行时或服务端，不能原样进界面。
	if (!/[\u3400-\u9fff]/.test(message)) return safeFallback;
	if (__recto_ui_i18n.activeRectoUiLocale === "en") {
		const key = __recto_ui_i18n.RECTO_UI_ZH_STATIC_KEYS.get(message);
		return key ? __recto_ui_i18n.rectoUiText(key) : safeFallback;
	}
	return message.slice(0, 200);
}

function localizeStoredUiError(message, fallback = __recto_ui_i18n.rectoUiText("error.default")) {
	const value = String(message || "").trim();
	if (!value) return "";
	if (__recto_ui_i18n.activeRectoUiLocale === "en" && /[\u3400-\u9fff]/.test(value)) {
		return getUserFacingErrorMessage(new Error(value), fallback);
	}
	if (__recto_ui_i18n.activeRectoUiLocale === "zh-CN" && !/[\u3400-\u9fff]/.test(value)) {
		const key = __recto_ui_i18n.RECTO_UI_EN_STATIC_KEYS.get(value);
		return key ? __recto_ui_i18n.rectoUiText(key) : fallback;
	}
	return value;
}

// T85-R：这道门原来盖在**每一次**后端请求上（`backendRequest` 开头无条件断言），于是登录、
// 看额度、买套餐、提反馈都会先被「请先同意 Recto 云端处理说明」挡一下——而它们一个字节的
// 论文内容都不上传。判据收敛到论文处理链路本身：`/api/v1/tasks*` 是创建 / 上传 PDF / 提交 /
// 轮询 / 领结果 / ack / 取消 / 重试 / 翻译，只有它们会把 PDF 或正文送出去。
// **按前缀判而不是枚举豁免名单**：将来新增的任务类端点自动落在门内，新增的账号类端点自动豁免，
// 漏写一条的后果永远是「多问一次」而不是「悄悄上传」。
function requiresCloudProcessingConsent(path) {
	return String(path || "").startsWith("/api/v1/tasks");
}

function createCloudConsentRequiredError() {
	const error = new Error("Cloud processing consent is required");
	error.code = "RECTO_CLOUD_CONSENT_REQUIRED";
	return error;
}

// 后端错误体是 NestJS 的 {message, error, statusCode}。原样拼进错误信息，用户看到的就是
// 一坨读不懂的英文 JSON（T81-W 的真实故障：翻译额度不足只显示成 Backend HTTP 400: {...}）。
// 这里只取 message，并把已知的几种翻成可执行的中文。点数不出现在文案里——2026-07-31
// 用户已拍板点数退为内部计费单位，界面不再暴露。
const BACKEND_ERROR_MESSAGE_ZH = {
	"insufficient credits.": "账户额度不足，本次处理未开始（未扣费）。请先充值，再在 Hub 里单独重试。",
};


function isCancellationError(error, signal) {
	if (signal && signal.aborted) return true;
	if (!error) return false;
	const message = String(error.message || error);
	return error.name === "AbortError"
		|| error.code === "ABORT_ERR"
		|| message === "任务已取消"
		|| /已卸载，任务已取消/.test(message)
		|| /operation (was )?aborted/i.test(message);
}

function isRetryableBackendRequestError(error) {
	if (!error) return false;
	const message = String(error.message || error);
	const httpStatus = message.match(/\bBackend HTTP (\d{3})\b/i);
	if (httpStatus) {
		const status = Number(httpStatus[1]);
		return status === 408 || status === 425 || status === 429 || status >= 500;
	}
	const code = String(error.code || "").toUpperCase();
	if (["REQUEST_TIMEOUT", "REQUEST_DEADLINE_EXCEEDED", "RESPONSE_INTERRUPTED"].includes(code)) return true;
	if (/\bnet::ERR_(?:CONNECTION_(?:CLOSED|RESET|REFUSED|ABORTED|TIMED_OUT|FAILED)|NAME_NOT_RESOLVED|INTERNET_DISCONNECTED|NETWORK_CHANGED|PROXY_CONNECTION_FAILED|TUNNEL_CONNECTION_FAILED|TIMED_OUT)\b/.test(message)) return true;
	if (["ECONNRESET", "ETIMEDOUT", "EAI_AGAIN", "ENETUNREACH", "ENOTFOUND", "ECONNREFUSED", "EPIPE"].includes(code)) return true;
	return /Request (?:timeout|deadline exceeded)|socket hang up|network socket disconnected|\b(?:ECONNRESET|ETIMEDOUT|EAI_AGAIN|ENETUNREACH|ENOTFOUND|ECONNREFUSED|EPIPE)\b/i.test(message);
}

function getPollIntervalMs(settings) {
	const raw = Number(settings && settings.pollIntervalMs);
	const value = Number.isFinite(raw) && raw > 0 ? raw : __recto_settings_defaults.DEFAULT_SETTINGS.pollIntervalMs;
	return Math.min(10000, Math.max(3000, value));
}

Object.defineProperty(module.exports, "MAX_SANITIZED_LOG_TEXT_LENGTH", {
	enumerable: true,
	configurable: true,
	get() { return MAX_SANITIZED_LOG_TEXT_LENGTH; },
});
Object.defineProperty(module.exports, "sanitizeLogText", {
	enumerable: true,
	configurable: true,
	get() { return sanitizeLogText; },
});
Object.defineProperty(module.exports, "RECTO_DIAGNOSTIC_TTL_MS", {
	enumerable: true,
	configurable: true,
	get() { return RECTO_DIAGNOSTIC_TTL_MS; },
});
Object.defineProperty(module.exports, "RECTO_DIAGNOSTIC_MAX_BATCH_BYTES", {
	enumerable: true,
	configurable: true,
	get() { return RECTO_DIAGNOSTIC_MAX_BATCH_BYTES; },
});
Object.defineProperty(module.exports, "RECTO_DIAGNOSTIC_METRICS", {
	enumerable: true,
	configurable: true,
	get() { return RECTO_DIAGNOSTIC_METRICS; },
});
Object.defineProperty(module.exports, "rectoDiagnosticTag", {
	enumerable: true,
	configurable: true,
	get() { return rectoDiagnosticTag; },
});
Object.defineProperty(module.exports, "rectoDiagnosticMetrics", {
	enumerable: true,
	configurable: true,
	get() { return rectoDiagnosticMetrics; },
});
Object.defineProperty(module.exports, "buildRectoDiagnosticError", {
	enumerable: true,
	configurable: true,
	get() { return buildRectoDiagnosticError; },
});
Object.defineProperty(module.exports, "classifyRectoDiagnosticError", {
	enumerable: true,
	configurable: true,
	get() { return classifyRectoDiagnosticError; },
});
Object.defineProperty(module.exports, "buildRectoDiagnosticEvent", {
	enumerable: true,
	configurable: true,
	get() { return buildRectoDiagnosticEvent; },
});
Object.defineProperty(module.exports, "normalizeRectoDiagnosticArtifacts", {
	enumerable: true,
	configurable: true,
	get() { return normalizeRectoDiagnosticArtifacts; },
});
Object.defineProperty(module.exports, "normalizeStoredDiagnosticEntry", {
	enumerable: true,
	configurable: true,
	get() { return normalizeStoredDiagnosticEntry; },
});
Object.defineProperty(module.exports, "RectoDiagnosticQueue", {
	enumerable: true,
	configurable: true,
	get() { return RectoDiagnosticQueue; },
});
Object.defineProperty(module.exports, "RECTO_HOST_CAPABILITIES", {
	enumerable: true,
	configurable: true,
	get() { return RECTO_HOST_CAPABILITIES; },
});
Object.defineProperty(module.exports, "RECTO_HOST_CAPABILITY_STATES", {
	enumerable: true,
	configurable: true,
	get() { return RECTO_HOST_CAPABILITY_STATES; },
});
Object.defineProperty(module.exports, "probeRectoAsyncContext", {
	enumerable: true,
	configurable: true,
	get() { return probeRectoAsyncContext; },
});
Object.defineProperty(module.exports, "probeRectoHostApis", {
	enumerable: true,
	configurable: true,
	get() { return probeRectoHostApis; },
});
Object.defineProperty(module.exports, "probeRectoPreviewRenderer", {
	enumerable: true,
	configurable: true,
	get() { return probeRectoPreviewRenderer; },
});
Object.defineProperty(module.exports, "probeRectoEditorCoords", {
	enumerable: true,
	configurable: true,
	get() { return probeRectoEditorCoords; },
});
Object.defineProperty(module.exports, "getSanitizedErrorMessage", {
	enumerable: true,
	configurable: true,
	get() { return getSanitizedErrorMessage; },
});
Object.defineProperty(module.exports, "USER_FACING_TECHNICAL_ERROR_PATTERN", {
	enumerable: true,
	configurable: true,
	get() { return USER_FACING_TECHNICAL_ERROR_PATTERN; },
});
Object.defineProperty(module.exports, "BACKEND_PUBLIC_ERROR_KEYS", {
	enumerable: true,
	configurable: true,
	get() { return BACKEND_PUBLIC_ERROR_KEYS; },
});
Object.defineProperty(module.exports, "normalizeBackendPublicError", {
	enumerable: true,
	configurable: true,
	get() { return normalizeBackendPublicError; },
});
Object.defineProperty(module.exports, "createBackendHttpError", {
	enumerable: true,
	configurable: true,
	get() { return createBackendHttpError; },
});
Object.defineProperty(module.exports, "backendPublicErrorText", {
	enumerable: true,
	configurable: true,
	get() { return backendPublicErrorText; },
});
Object.defineProperty(module.exports, "getUserFacingErrorMessage", {
	enumerable: true,
	configurable: true,
	get() { return getUserFacingErrorMessage; },
});
Object.defineProperty(module.exports, "localizeStoredUiError", {
	enumerable: true,
	configurable: true,
	get() { return localizeStoredUiError; },
});
Object.defineProperty(module.exports, "requiresCloudProcessingConsent", {
	enumerable: true,
	configurable: true,
	get() { return requiresCloudProcessingConsent; },
});
Object.defineProperty(module.exports, "createCloudConsentRequiredError", {
	enumerable: true,
	configurable: true,
	get() { return createCloudConsentRequiredError; },
});
Object.defineProperty(module.exports, "BACKEND_ERROR_MESSAGE_ZH", {
	enumerable: true,
	configurable: true,
	get() { return BACKEND_ERROR_MESSAGE_ZH; },
});
Object.defineProperty(module.exports, "isCancellationError", {
	enumerable: true,
	configurable: true,
	get() { return isCancellationError; },
});
Object.defineProperty(module.exports, "isRetryableBackendRequestError", {
	enumerable: true,
	configurable: true,
	get() { return isRetryableBackendRequestError; },
});
Object.defineProperty(module.exports, "getPollIntervalMs", {
	enumerable: true,
	configurable: true,
	get() { return getPollIntervalMs; },
});