"use strict";

// Pending tasks, preferences, plans, and credit-pack presentation

// Extracted from main.js lines 6818-7160.

const __recto_account = require("../account.js");
const __recto_backend_model = require("./model.js");
const __recto_document_metadata = require("../document/metadata.js");
const __recto_settings_defaults = require("../settings/defaults.js");
const __recto_ui_i18n = require("../ui/i18n.js");
const __recto_zotero_metadata = require("../zotero/metadata.js");

function isBackendTaskNotFoundError(error) {
	return !!error && /Backend HTTP 404\b/.test(String((error && error.message) || ""));
}

function classifyRecoveredBackendTaskStatus(status) {
	const normalized = String(status || "").trim().toLowerCase();
	if (normalized === "ready") return "ready";
	if (__recto_backend_model.BACKEND_ABANDONED_PRE_SUBMIT_STATUSES.has(normalized)) return "abandoned";
	if (__recto_backend_model.BACKEND_TERMINAL_NON_READY_STATUSES.has(normalized)) return "terminal";
	return "pending";
}

function sanitizePersistedPendingTask(task) {
	const out = {};
	if (!task || typeof task !== "object") return out;
	for (const key of __recto_backend_model.PENDING_BACKEND_TASK_FIELDS) {
		if (task[key] == null) continue;
		if (key === "progressMode") {
			if (["convert", "translate", "combined"].includes(task[key])) out[key] = task[key];
			continue;
		}
		if (key === "ownerAccountId") {
			const owner = __recto_document_metadata.normalizeRectoUuid(task[key]);
			if (owner) out[key] = owner;
			continue;
		}
		if (key === "zoteroMetadata") {
			const metadata = __recto_zotero_metadata.normalizeZoteroItemMetadata(task[key]);
			if (metadata) out[key] = metadata;
			continue;
		}
		out[key] = task[key];
	}
	return out;
}

// Local intents have no backend taskId and never contain credentials or file contents.
// Only executing intents without a creation barrier may return to waiting.
// Receipt persistence removes the intent atomically BEFORE any upload.
function normalizeLocalTaskIntents(value) {
	if (value?.version !== 1 || !Array.isArray(value.items)) return [];
	const ids = new Set();
	return value.items.flatMap(item => {
		const id = __recto_document_metadata.normalizeRectoUuid(item?.id), accountId = __recto_document_metadata.normalizeRectoUuid(item?.accountId);
		const task = sanitizePersistedPendingTask(item?.task);
		if (!id || !accountId || !task.recordId || !/^[a-f0-9]{64}$/.test(item.inputHash || "") || ids.has(id)) return [];
		ids.add(id);
		return [{ id, batchId: __recto_document_metadata.normalizeRectoUuid(item.batchId) || id, accountId,
			backendBaseUrl: String(item.backendBaseUrl || ""), libraryBase: String(item.libraryBase || ""),
			createdAt: String(item.createdAt || ""), state: item.state === "blocked" || item.failure === "creation" ? "blocked" : "waiting",
			failure: ["source", "input", "execution", "creation"].includes(item.failure) ? item.failure : "",
			inputHash: item.inputHash, sidecarHash: /^[a-f0-9]{64}$/.test(item.sidecarHash || "") ? item.sidecarHash : "",
			task: JSON.parse(JSON.stringify(task)) }];
	});
}

function rollbackPendingBackendTaskChanges(current, previous, applied, taskIds) {
	let restored = current.slice();
	for (const taskId of taskIds.filter(Boolean)) {
		if (restored.find(entry => entry.taskId === taskId) !== applied.find(entry => entry.taskId === taskId)) continue;
		restored = restored.filter(entry => entry.taskId !== taskId);
		const before = previous.find(entry => entry.taskId === taskId);
		if (before) restored.splice(Math.min(previous.indexOf(before), restored.length), 0, before);
	}
	return restored;
}

function rollbackObjectChanges(current, previous, applied) {
	const restored = { ...current };
	for (const key of new Set([...Object.keys(previous || {}), ...Object.keys(applied || {})])) {
		if (previous?.[key] === applied?.[key] || current?.[key] !== applied?.[key]) continue;
		if (Object.prototype.hasOwnProperty.call(previous || {}, key)) restored[key] = previous[key];
		else delete restored[key];
	}
	return restored;
}

function normalizeBackendProcessingStage(value) {
	return ["queued", "processing", "finalizing"].includes(value) ? value : "";
}

function normalizeTaskWorkflowStage(value) {
	return ["processing", "summary", "translation", "finalizing"].includes(value) ? value : "";
}

function resolveBackendProcessingStage(status, stage) {
	const value = String(status || "").toLowerCase();
	if (["queued", "processing_submitted", "processing", "submitted"].includes(value)) {
		return normalizeBackendProcessingStage(stage) || (value === "queued" ? "queued" : "processing");
	}
	return "";
}

function normalizePendingBackendTasks(list) {
	if (!Array.isArray(list)) return [];
	const seen = new Set();
	const out = [];
	for (const item of list) {
		const taskId = item && item.taskId != null ? String(item.taskId).trim() : "";
		if (!taskId || seen.has(taskId)) continue;
		seen.add(taskId);
		// 写回失败的计数与 blocked 标记必须一起持久化：确定性失败的判定要跨重启成立，
		// 否则每次重开 Obsidian 都会重新开始 15 秒一轮的空转（T81-R）。
		const failureCount = Math.max(0, Number(item && item.failureCount) || 0);
		out.push({
			taskId,
			recordId: String((item && item.recordId) || ""),
			status: String((item && item.status) || ""),
			processingStage: normalizeBackendProcessingStage(item && item.processingStage),
			workflowStage: normalizeTaskWorkflowStage(item && item.workflowStage),
			task: sanitizePersistedPendingTask(item && item.task),
			createdAt: String((item && item.createdAt) || ""),
			lastFailure: String((item && item.lastFailure) || ""),
			failureCount,
			blocked: !!(item && item.blocked),
			// 归属的前台运行 id。重启后不会有任何运行匹配得上，条目自然现身——那时它确实滞留。
			ownerRunId: String((item && item.ownerRunId) || ""),
		});
	}
	return out;
}

// T82-D-R：界面上只剩一个语言下拉，摘要与译文共用它——分成两个下拉是让人为一件事选两次。
// 后端契约保持两个字段，这里把同一个值填给两边；老数据里若残留不一致的译文语言，下一次 PATCH 就被抹平，
// 不需要迁移。BACKEND_OUTPUT_LANGUAGES 是 BACKEND_TRANSLATION_TARGET_LANGUAGES 的子集，取值永远合法。
// T86-D-A：`noteStructure` 与 `glossaryEnabled` 不再发——后端**没有任何代码读它们**（唯一的
// 消费者 `buildPromptContext` 全仓无人调用），发过去只是往 preferences 表里存一个谁也不看的值。
function getBackendPreferencesPayload(settings) {
	const s = settings || {};
	if (s.documentLanguages && s.documentLanguages.version === 1) return {
		documentLanguages: __recto_document_metadata.migrateDocumentLanguages(s),
		summaryDepth: __recto_backend_model.normalizeBackendChoice(s.summaryDepth, __recto_backend_model.BACKEND_SUMMARY_DEPTHS, __recto_settings_defaults.DEFAULT_SETTINGS.summaryDepth),
		translationStyle: "faithful",
	};
	const outputLanguage = __recto_backend_model.normalizeBackendChoice(s.backendOutputLanguage, __recto_backend_model.BACKEND_OUTPUT_LANGUAGES, __recto_settings_defaults.DEFAULT_SETTINGS.backendOutputLanguage);
	return {
		outputLanguage,
		summaryDepth: __recto_backend_model.normalizeBackendChoice(s.summaryDepth, __recto_backend_model.BACKEND_SUMMARY_DEPTHS, __recto_settings_defaults.DEFAULT_SETTINGS.summaryDepth),
		translationTargetLanguage: __recto_backend_model.normalizeBackendChoice(
			outputLanguage,
			__recto_backend_model.BACKEND_TRANSLATION_TARGET_LANGUAGES,
			__recto_settings_defaults.DEFAULT_SETTINGS.backendTranslationTargetLanguage
		),
		// T86-D-A：「翻译风格」那个下拉已删（三个塞进 prompt 却没有任何定义的英文单词），但与上面两个
		// 不同，**后端翻译真的在读这个字段**。只删界面会把曾经选过 technical / readable 的用户永久钉在
		// 一个再也改不回来的风格上，所以这里钉死默认值：建任务前必 PATCH 一次，下一次转换或翻译就把
		// 所有人拉回 faithful。
		translationStyle: "faithful",
	};
}

function applyBackendPreferencesToSettings(settings, preferences) {
	if (!settings || !preferences || typeof preferences !== "object") return settings;
	if (settings.documentLanguages && settings.documentLanguages.version === 1) {
		// A legacy response cannot erase independent local choices.
		return settings;
	}
	settings.backendOutputLanguage = __recto_backend_model.normalizeBackendChoice(
		preferences.outputLanguage,
		__recto_backend_model.BACKEND_OUTPUT_LANGUAGES,
		settings.backendOutputLanguage || __recto_settings_defaults.DEFAULT_SETTINGS.backendOutputLanguage
	);
	settings.summaryDepth = __recto_backend_model.normalizeBackendChoice(
		preferences.summaryDepth,
		__recto_backend_model.BACKEND_SUMMARY_DEPTHS,
		settings.summaryDepth || __recto_settings_defaults.DEFAULT_SETTINGS.summaryDepth
	);
	settings.backendTranslationTargetLanguage = __recto_backend_model.normalizeBackendChoice(
		preferences.translationTargetLanguage,
		__recto_backend_model.BACKEND_TRANSLATION_TARGET_LANGUAGES,
		settings.backendTranslationTargetLanguage || __recto_settings_defaults.DEFAULT_SETTINGS.backendTranslationTargetLanguage
	);
	// T86-D-A：后端仍会在响应里回带 noteStructure / translationStyle / glossaryEnabled（那几列还在表上），
	// 这里一个都不再收——本地没有对应设置项了，收回来只会在 data.json 里长出一个界面上改不到的键。
	return settings;
}

function normalizeBackendPlansCache(value) {
	const plans = Array.isArray(value) ? value : [];
	return plans.map(plan => {
		const item = plan && typeof plan === "object" ? plan : {};
		const code = String(item.code || "").trim();
		if (!code) return null;
		const paymentProviders = Array.isArray(item.paymentProviders) ? item.paymentProviders.map(provider => ({
			provider: String((provider && provider.provider) || "").trim().toLowerCase(),
			mode: String((provider && provider.mode) || "").trim().toLowerCase(),
			enabled: !!(provider && provider.enabled),
		})).filter(provider => provider.provider) : [];
		return {
			id: String(item.id || "").trim(),
			code,
			displayName: String(item.displayName || item.name || code).trim(),
			description: String(item.description || "").trim(),
			quotaAmount: Number.isFinite(Number(item.quotaAmount)) ? Number(item.quotaAmount) : 0,
			unit: String(item.unit || "点").trim(),
			translationPages: item.translationPages !== null
				&& item.translationPages !== undefined
				&& item.translationPages !== ""
				&& Number.isFinite(Number(item.translationPages))
				? Number(item.translationPages)
				: null,
			mockOnly: item.mockOnly === true,
			priceCents: Number.isFinite(Number(item.priceCents)) ? Number(item.priceCents) : 0,
			currency: String(item.currency || "CNY").trim(),
			paymentProviders,
			suggestedPayment: normalizeBackendSuggestedPayment(item.suggestedPayment),
		};
	}).filter(Boolean);
}

// 后端按访问地区给的建议显示价（T94-W）：卡片显示它，购买时把同一付款方式带给付款页，
// 两处价格才对得上。老后端不给这个字段，就退回套餐本身的人民币价、付款方式由网页自己判断。
function normalizeBackendSuggestedPayment(value) {
	if (!value || typeof value !== "object") return null;
	const provider = String(value.provider || "").trim().toLowerCase();
	const priceCents = Number(value.priceCents);
	if (provider !== "wechat" && provider !== "paddle") return null;
	if (!Number.isInteger(priceCents) || priceCents <= 0) return null;
	return {
		provider,
		priceCents,
		currency: String(value.currency || "CNY").trim().toUpperCase(),
		taxIncluded: value.taxIncluded !== false,
	};
}

function getBackendSelectedPlan(settings) {
	const plans = normalizeBackendPlansCache(settings && settings.backendPlansCache);
	if (!plans.length) return null;
	const selectedCode = String((settings && settings.backendSelectedPlanCode) || "").trim();
	return plans.find(plan => plan.code === selectedCode)
		|| plans.find(plan => Number(plan.priceCents) > 0)
		|| plans[0];
}

function applyBackendPlansToSettings(settings, payload) {
	if (!settings) return [];
	const plans = normalizeBackendPlansCache(payload);
	settings.backendPlansCache = plans;
	const selected = getBackendSelectedPlan(settings);
	settings.backendSelectedPlanCode = selected ? selected.code : "";
	return plans;
}

function formatBackendPlanPrice(plan) {
	const priceCents = Number(plan && plan.priceCents) || 0;
	if (priceCents <= 0) return __recto_ui_i18n.rectoUiText("plan.free");
	// 去掉尾随的零：定价是 9.9 就写 ¥9.9，写成 ¥9.90 在卡片上只是噪音。
	const amount = String(Number((priceCents / 100).toFixed(2)));
	const currency = String((plan && plan.currency) || "CNY").toUpperCase();
	if (currency === "CNY") return `¥${amount}`;
	return currency === "USD" ? `US$${amount}` : `${amount} ${currency}`;
}

function formatTranslationPages(value) {
	if (value === null || value === undefined || value === "") return "—";
	const pages = Number(value);
	if (!Number.isFinite(pages)) return "—";
	const normalized = Math.max(0, pages);
	return String(Number(normalized.toFixed(3)));
}

function projectTranslationPagesFromCredits(credits, perPage) {
	const amount = __recto_account.toBackendCreditNumber(credits);
	const unit = Number(perPage);
	if (amount === null || !Number.isFinite(unit) || unit <= 0) return null;
	return amount / unit;
}

// ── T82-A-A 套餐目录与额度显示 ─────────
// 点数始终是内部计费单位，界面只显示精确翻译页（T118 起不再有会员兼容模式的百分比）。

// T82-A-S 尾巴豁免：后端在额度只差一点点时补足并把这一篇做完。界面照旧不说点数
// （不变量 13），只如实说「已为你补足、额度已用完」。
function backendTaskUsedTailExemption(response) {
	return (Number(response && response.tailExemptionCredits) || 0) > 0;
}

// T87-1-A 额度包卡片的展示预设（方案 B：行式价目真机看过后改回卡片）：卡 = 页数 +
// 价格 + 约 N 篇 + 按钮，无图标、无 kicker、无特性列表——卖点「长期有效，可叠加」整页
// 只在购买区顶部说一次。推荐档带角标与描边高亮。
const CREDIT_PACK_PRESENTATION = {
	translation_20: { papersText: "约 1 篇普通论文" },
	translation_400: { badge: "推荐", featured: true, papersText: "约 20 篇普通论文" },
	translation_1000: { papersText: "约 50 篇普通论文" },
};

function buildBackendCreditPackCatalog(plans) {
	const normalized = normalizeBackendPlansCache(plans);
	const cards = Object.keys(CREDIT_PACK_PRESENTATION).map(code => {
		const plan = normalized.find(item => item.code === code);
		if (!plan) return null;
		const preset = CREDIT_PACK_PRESENTATION[code];
		const pages = plan.translationPages !== null
			? plan.translationPages
			: projectTranslationPagesFromCredits(plan.quotaAmount, 1000);
		const quote = plan.suggestedPayment;
		const shown = quote || plan;
		return {
			kind: "credit-pack",
			code: plan.code,
			label: __recto_ui_i18n.rectoUiText("plan.pages", { count: formatTranslationPages(pages) }),
			badge: preset.badge ? __recto_ui_i18n.rectoUiText("plan.recommended") : "",
			featured: !!preset.featured,
			papersText: __recto_ui_i18n.rectoUiText(`plan.packEstimate.${{ translation_20: 1, translation_400: 20, translation_1000: 50 }[code]}`),
			price: formatBackendPlanPrice(shown),
			taxNote: quote && !quote.taxIncluded ? __recto_ui_i18n.rectoUiText("plan.taxAtCheckout") : "",
			paymentProvider: quote ? quote.provider : "",
			priceCents: Number(plan.priceCents) || 0,
			translationPages: pages,
			displayCurrency: String(shown.currency || "CNY").toUpperCase(),
			unitPrice: Number(shown.priceCents) > 0 && pages > 0 ? Number(shown.priceCents) / 100 / pages : 0,
		};
	}).filter(Boolean);
	return annotateCreditPackUnitPrices(cards);
}

// T109：每张卡给出「每页单价」，三档同币种时再给出相对最小包省多少。币种混排（海外用户
// 小包走微信人民币价、大包走美元价）时跨币种比价不成立，只写单价、不写省多少。
function formatCreditPackUnitPrice(amount, currency) {
	// 一元以下写到厘（0.145），否则四舍五入后小包与中包看不出差别；先放大取整，避开浮点把 0.145 截成 0.14。
	const digits = amount < 1 ? 3 : 2;
	const text = (Math.round(amount * 10 ** digits) / 10 ** digits).toFixed(digits);
	if (currency === "CNY") return `¥${text}`;
	return currency === "USD" ? `US$${text}` : `${text} ${currency}`;
}

function annotateCreditPackUnitPrices(cards) {
	const priced = cards.filter(card => card.unitPrice > 0);
	const sameCurrency = priced.length > 1 && priced.every(card => card.displayCurrency === priced[0].displayCurrency);
	const base = sameCurrency
		? priced.reduce((min, card) => (card.translationPages < min.translationPages ? card : min), priced[0])
		: null;
	return cards.map(card => {
		const unitPriceText = card.unitPrice > 0
			? __recto_ui_i18n.rectoUiText("plan.perPage", { price: formatCreditPackUnitPrice(card.unitPrice, card.displayCurrency) })
			: "";
		const saving = base && card !== base && card.unitPrice > 0
			? Math.round((1 - card.unitPrice / base.unitPrice) * 100)
			: 0;
		return { ...card, unitPriceText, savingText: saving >= 5 ? __recto_ui_i18n.rectoUiText("plan.save", { percent: saving }) : "" };
	});
}

Object.defineProperty(module.exports, "isBackendTaskNotFoundError", {
	enumerable: true,
	configurable: true,
	get() { return isBackendTaskNotFoundError; },
});
Object.defineProperty(module.exports, "classifyRecoveredBackendTaskStatus", {
	enumerable: true,
	configurable: true,
	get() { return classifyRecoveredBackendTaskStatus; },
});
Object.defineProperty(module.exports, "sanitizePersistedPendingTask", {
	enumerable: true,
	configurable: true,
	get() { return sanitizePersistedPendingTask; },
});
Object.defineProperty(module.exports, "normalizeLocalTaskIntents", {
	enumerable: true,
	configurable: true,
	get() { return normalizeLocalTaskIntents; },
});
Object.defineProperty(module.exports, "rollbackPendingBackendTaskChanges", {
	enumerable: true,
	configurable: true,
	get() { return rollbackPendingBackendTaskChanges; },
});
Object.defineProperty(module.exports, "rollbackObjectChanges", {
	enumerable: true,
	configurable: true,
	get() { return rollbackObjectChanges; },
});
Object.defineProperty(module.exports, "normalizeBackendProcessingStage", {
	enumerable: true,
	configurable: true,
	get() { return normalizeBackendProcessingStage; },
});
Object.defineProperty(module.exports, "normalizeTaskWorkflowStage", {
	enumerable: true,
	configurable: true,
	get() { return normalizeTaskWorkflowStage; },
});
Object.defineProperty(module.exports, "resolveBackendProcessingStage", {
	enumerable: true,
	configurable: true,
	get() { return resolveBackendProcessingStage; },
});
Object.defineProperty(module.exports, "normalizePendingBackendTasks", {
	enumerable: true,
	configurable: true,
	get() { return normalizePendingBackendTasks; },
});
Object.defineProperty(module.exports, "getBackendPreferencesPayload", {
	enumerable: true,
	configurable: true,
	get() { return getBackendPreferencesPayload; },
});
Object.defineProperty(module.exports, "applyBackendPreferencesToSettings", {
	enumerable: true,
	configurable: true,
	get() { return applyBackendPreferencesToSettings; },
});
Object.defineProperty(module.exports, "normalizeBackendPlansCache", {
	enumerable: true,
	configurable: true,
	get() { return normalizeBackendPlansCache; },
});
Object.defineProperty(module.exports, "normalizeBackendSuggestedPayment", {
	enumerable: true,
	configurable: true,
	get() { return normalizeBackendSuggestedPayment; },
});
Object.defineProperty(module.exports, "getBackendSelectedPlan", {
	enumerable: true,
	configurable: true,
	get() { return getBackendSelectedPlan; },
});
Object.defineProperty(module.exports, "applyBackendPlansToSettings", {
	enumerable: true,
	configurable: true,
	get() { return applyBackendPlansToSettings; },
});
Object.defineProperty(module.exports, "formatBackendPlanPrice", {
	enumerable: true,
	configurable: true,
	get() { return formatBackendPlanPrice; },
});
Object.defineProperty(module.exports, "formatTranslationPages", {
	enumerable: true,
	configurable: true,
	get() { return formatTranslationPages; },
});
Object.defineProperty(module.exports, "projectTranslationPagesFromCredits", {
	enumerable: true,
	configurable: true,
	get() { return projectTranslationPagesFromCredits; },
});
Object.defineProperty(module.exports, "backendTaskUsedTailExemption", {
	enumerable: true,
	configurable: true,
	get() { return backendTaskUsedTailExemption; },
});
Object.defineProperty(module.exports, "CREDIT_PACK_PRESENTATION", {
	enumerable: true,
	configurable: true,
	get() { return CREDIT_PACK_PRESENTATION; },
});
Object.defineProperty(module.exports, "buildBackendCreditPackCatalog", {
	enumerable: true,
	configurable: true,
	get() { return buildBackendCreditPackCatalog; },
});
Object.defineProperty(module.exports, "formatCreditPackUnitPrice", {
	enumerable: true,
	configurable: true,
	get() { return formatCreditPackUnitPrice; },
});
Object.defineProperty(module.exports, "annotateCreditPackUnitPrices", {
	enumerable: true,
	configurable: true,
	get() { return annotateCreditPackUnitPrices; },
});