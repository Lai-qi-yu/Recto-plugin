"use strict";

// Backend task fields, document language, and processing stages

// Extracted from main.js lines 4709-4783.

const BACKEND_OUTPUT_LANGUAGES = ["zh-CN", "en-US"];
const BACKEND_SUMMARY_DEPTHS = ["brief", "standard", "detailed"];
const BACKEND_TRANSLATION_TARGET_LANGUAGES = ["zh-CN", "en-US", "ja-JP"];

function normalizeBackendChoice(value, allowed, fallback) {
	return allowed.includes(value) ? value : fallback;
}

// 后端偶尔会返回 mock 占位结果（开发环境或数据异常）。真实任务拿到它绝不能写回、更不能 ack，
// 否则会把已付费的真结果换成一份空壳。调用方一律传 true——插件侧已经没有 mock 运行路径。
function shouldRejectBackendMockResult(result, requireRealResult) {
	return requireRealResult === true && result && result.mockOnly === true;
}

const BACKEND_TERMINAL_NON_READY_STATUSES = new Set(["failed", "canceled", "expired"]);
const BACKEND_ABANDONED_PRE_SUBMIT_STATUSES = new Set(["awaiting_upload", "uploaded"]);
// 同一个写回错误连续出现这么多轮，就当成确定性失败：停止 15 秒一轮的空转，
// 改为在 Hub 里明确标出并给「放弃这个任务」的出口。瞬时错误（网络、没登录）远达不到这个次数。
const PENDING_BACKEND_DETERMINISTIC_FAILURES = 3;
const PENDING_BACKEND_LIFECYCLE_CHECK_MS = 60 * 60 * 1000;
const RECTO_METADATA_DIRECTORY = "recto";
const RECTO_SIDECAR_FILE = "sidecar-v1.json";
const RECTO_EVIDENCE_FILE = "evidence-v2.json.gz";
const RECTO_ANCHOR_WIDTH = 6;
const RECTO_DOCUMENT_ID_KEY = "recto-document-id";
const RECTO_SOURCE_REVISION_ID_KEY = "recto-source-revision-id";
// 论文结构文件仍是当前写回与对照契约的一部分；普通 Properties 面板由样式隐藏其内部字段。
const RECTO_SIDECAR_KEY = "recto-sidecar";
const RECTO_TRANSLATION_ALIGNMENT_SCHEMA = "recto-translation-alignment";
const RECTO_TRANSLATION_ALIGNMENT_RULESET = "recto-translation-alignment-v1";
const RECTO_EVIDENCE_MAX_BYTES = 16 * 1024 * 1024;
// 与后端译文任务的 sidecar 上传上限保持一致（tasks.controller.ts SIDECAR_MAX_BYTES）。
const RECTO_SIDECAR_MAX_BYTES = 24 * 1024 * 1024;
const RECTO_MAX_BLOCKS = 100000;
const RECTO_MAX_RESOURCES = 4096;

const ZOTERO_TASK_FIELDS = [
	"zoteroAttachmentKey", "zoteroItemKey", "zoteroTitle", "zoteroAttachmentPath",
	"zoteroAttachmentFileName", "year", "authors", "venue", "zoteroCollections", "zoteroCollectionPaths", "zoteroCollectionPathParts",
	"zoteroMetadata",
];

// T83-N：后端 profile id 的两个合法值。插件只提交这两个字符串之一，规则白名单与版本全在后端。
const RECTO_POSTPROCESS_PROFILE_STANDARD = "standard";
const RECTO_POSTPROCESS_PROFILE_BASIC = "basic";

// requestTranslation 必须跟着任务持久化：Hub 的「翻译」按钮是按批次要译文的，
// 重启恢复时若退回全局设置，写回校验就会和当初提交的意图不一致。
// translateOnly 与 stem 同理（T81-S）：恢复时必须知道这是一个只写译文的任务、写进哪一篇，
// 否则会拿它去跑转换写回，卡在「缺少源 Markdown」上反复重试。
// postprocessProfile 同理（T83-N）：它是**提交那一刻**的选择，重启后若退回当前设置，
// 用户中途改了总开关就会让恢复的那一篇与后端固化的 profile 对不上。
// T84：`outputRoot` / `keepSourcePdf` 同理，而且是库外任务**唯一**的写回落点来源——
// 库内论文靠 stem + baseFolder 就能算出目录，库外只能靠登记里这一条。裁掉它，重启恢复
// 就不知道往哪写。**降级风险记在这里**：`sanitizePersistedPendingTask` 按白名单裁剪，
// 用户降回不认识这两个字段的旧插件版本时它们会被裁掉（见 AGENT_WORKFLOW.md 的 Ship order）。
const PENDING_BACKEND_TASK_FIELDS = [
	"progressMode",
	"ownerAccountId",
	"diagnosticOperationId",
	"diagnosticUserId",
	"diagnosticItemId",
	"languageContract", "sourcePath", "translationPath", "sourceContentHash", "sourceRevisionId", "namingVersion",
	"name", "recordId", "folder", "path", "fileSize", "sourceFileName", "documentId", "requestTranslation",
	"translateOnly", "stem", "postprocessProfile", "outputRoot", "keepSourcePdf",
	"requestSummary", "summaryLanguage", "summaryDepth", "protectExistingTranslation",
	"resumeTranslationSubmit",
	"resumeConversionSubmit", "localInputHash", "localResultStatus", "localPartialKind",
	// T84-S：翻译任意 Markdown。`markdownPath` 是这条分叉的唯一判据，也是写回落点的来源；
	// `markdownDocumentId` 用于写回时的身份校验（本地没有 sidecar 文件可比对）；
	// `markdownWriteAnchors` 是提交那一刻的选择，与 postprocessProfile 同理——用户中途改了
	// 设置，恢复的那一篇仍按当初提交的走，否则会往原文里补写一批当时没答应的锚点。
	"markdownPath", "markdownDocumentId", "markdownWriteAnchors",
	...ZOTERO_TASK_FIELDS,
];

Object.defineProperty(module.exports, "BACKEND_OUTPUT_LANGUAGES", {
	enumerable: true,
	configurable: true,
	get() { return BACKEND_OUTPUT_LANGUAGES; },
});
Object.defineProperty(module.exports, "BACKEND_SUMMARY_DEPTHS", {
	enumerable: true,
	configurable: true,
	get() { return BACKEND_SUMMARY_DEPTHS; },
});
Object.defineProperty(module.exports, "BACKEND_TRANSLATION_TARGET_LANGUAGES", {
	enumerable: true,
	configurable: true,
	get() { return BACKEND_TRANSLATION_TARGET_LANGUAGES; },
});
Object.defineProperty(module.exports, "normalizeBackendChoice", {
	enumerable: true,
	configurable: true,
	get() { return normalizeBackendChoice; },
});
Object.defineProperty(module.exports, "shouldRejectBackendMockResult", {
	enumerable: true,
	configurable: true,
	get() { return shouldRejectBackendMockResult; },
});
Object.defineProperty(module.exports, "BACKEND_TERMINAL_NON_READY_STATUSES", {
	enumerable: true,
	configurable: true,
	get() { return BACKEND_TERMINAL_NON_READY_STATUSES; },
});
Object.defineProperty(module.exports, "BACKEND_ABANDONED_PRE_SUBMIT_STATUSES", {
	enumerable: true,
	configurable: true,
	get() { return BACKEND_ABANDONED_PRE_SUBMIT_STATUSES; },
});
Object.defineProperty(module.exports, "PENDING_BACKEND_DETERMINISTIC_FAILURES", {
	enumerable: true,
	configurable: true,
	get() { return PENDING_BACKEND_DETERMINISTIC_FAILURES; },
});
Object.defineProperty(module.exports, "PENDING_BACKEND_LIFECYCLE_CHECK_MS", {
	enumerable: true,
	configurable: true,
	get() { return PENDING_BACKEND_LIFECYCLE_CHECK_MS; },
});
Object.defineProperty(module.exports, "RECTO_METADATA_DIRECTORY", {
	enumerable: true,
	configurable: true,
	get() { return RECTO_METADATA_DIRECTORY; },
});
Object.defineProperty(module.exports, "RECTO_SIDECAR_FILE", {
	enumerable: true,
	configurable: true,
	get() { return RECTO_SIDECAR_FILE; },
});
Object.defineProperty(module.exports, "RECTO_EVIDENCE_FILE", {
	enumerable: true,
	configurable: true,
	get() { return RECTO_EVIDENCE_FILE; },
});
Object.defineProperty(module.exports, "RECTO_ANCHOR_WIDTH", {
	enumerable: true,
	configurable: true,
	get() { return RECTO_ANCHOR_WIDTH; },
});
Object.defineProperty(module.exports, "RECTO_DOCUMENT_ID_KEY", {
	enumerable: true,
	configurable: true,
	get() { return RECTO_DOCUMENT_ID_KEY; },
});
Object.defineProperty(module.exports, "RECTO_SOURCE_REVISION_ID_KEY", {
	enumerable: true,
	configurable: true,
	get() { return RECTO_SOURCE_REVISION_ID_KEY; },
});
Object.defineProperty(module.exports, "RECTO_SIDECAR_KEY", {
	enumerable: true,
	configurable: true,
	get() { return RECTO_SIDECAR_KEY; },
});
Object.defineProperty(module.exports, "RECTO_TRANSLATION_ALIGNMENT_SCHEMA", {
	enumerable: true,
	configurable: true,
	get() { return RECTO_TRANSLATION_ALIGNMENT_SCHEMA; },
});
Object.defineProperty(module.exports, "RECTO_TRANSLATION_ALIGNMENT_RULESET", {
	enumerable: true,
	configurable: true,
	get() { return RECTO_TRANSLATION_ALIGNMENT_RULESET; },
});
Object.defineProperty(module.exports, "RECTO_EVIDENCE_MAX_BYTES", {
	enumerable: true,
	configurable: true,
	get() { return RECTO_EVIDENCE_MAX_BYTES; },
});
Object.defineProperty(module.exports, "RECTO_SIDECAR_MAX_BYTES", {
	enumerable: true,
	configurable: true,
	get() { return RECTO_SIDECAR_MAX_BYTES; },
});
Object.defineProperty(module.exports, "RECTO_MAX_BLOCKS", {
	enumerable: true,
	configurable: true,
	get() { return RECTO_MAX_BLOCKS; },
});
Object.defineProperty(module.exports, "RECTO_MAX_RESOURCES", {
	enumerable: true,
	configurable: true,
	get() { return RECTO_MAX_RESOURCES; },
});
Object.defineProperty(module.exports, "ZOTERO_TASK_FIELDS", {
	enumerable: true,
	configurable: true,
	get() { return ZOTERO_TASK_FIELDS; },
});
Object.defineProperty(module.exports, "RECTO_POSTPROCESS_PROFILE_STANDARD", {
	enumerable: true,
	configurable: true,
	get() { return RECTO_POSTPROCESS_PROFILE_STANDARD; },
});
Object.defineProperty(module.exports, "RECTO_POSTPROCESS_PROFILE_BASIC", {
	enumerable: true,
	configurable: true,
	get() { return RECTO_POSTPROCESS_PROFILE_BASIC; },
});
Object.defineProperty(module.exports, "PENDING_BACKEND_TASK_FIELDS", {
	enumerable: true,
	configurable: true,
	get() { return PENDING_BACKEND_TASK_FIELDS; },
});