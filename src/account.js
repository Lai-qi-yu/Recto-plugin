"use strict";

// Account, credits, checkout, and sign-in state helpers

// Extracted from main.js lines 7471-7628.

const __recto_backend_tasks = require("./backend/tasks.js");
const __recto_diagnostics = require("./diagnostics.js");
const __recto_ui_brand = require("./ui/brand.js");
const __recto_ui_i18n = require("./ui/i18n.js");

// ── T59 账号视图模型 ────────────────────────────────────────────────
// 账号与额度散在十几个 settings 字段里；账号弹窗、Hub 额度徽章与设置页入口
// 都读这一份，避免三处各写一遍「算不算已登录 / 额度算不算已知」的口径。
// T82-A 起这里不再有订单：下单、二维码与订单状态全部在账号网页上，插件不碰订单。

// 额度默认值是 null；Number(null) 是 0 且「有限」，直接 Number.isFinite 会把「没读过额度」
// 误判成「额度为 0」，所以未知与零必须在这里就分开。
function toBackendCreditNumber(value) {
	if (value === null || value === undefined || value === "") return null;
	const number = Number(value);
	return Number.isFinite(number) ? number : null;
}

// 会话过期只按**本地时钟**算，所以它只用来提示与降级显示，绝不拿它去清凭据——
// 机器时钟歪掉时那会把还能用的会话一起丢掉。真正的过期判定仍在后端（401）。
// 没有 expiresAt（旧安装，或登录响应没带）一律当作没过期，不许猜。
function isBackendSessionExpired(expiresAt, now = Date.now()) {
	const text = String(expiresAt || "").trim();
	if (!text) return false;
	const time = Date.parse(text);
	if (!Number.isFinite(time)) return false;
	return time <= (Number.isFinite(now) ? now : Date.now());
}

function describeTranslationPageBalance(input = {}) {
	const loggedIn = input.loggedIn === true;
	const unknown = { known: false, available: null, held: null, availableText: "—", heldText: "—", tone: "unknown" };
	if (!loggedIn) return { ...unknown, tone: "signed-out" };
	const perPage = Number(input.creditsPerTranslationPage);
	const projectedAvailable = __recto_backend_tasks.projectTranslationPagesFromCredits(input.availableCredits, perPage);
	const projectedHeld = __recto_backend_tasks.projectTranslationPagesFromCredits(input.heldCredits, perPage);
	const available = projectedAvailable !== null
		? projectedAvailable
		: toBackendCreditNumber(input.availableTranslationPages);
	const held = projectedHeld !== null
		? projectedHeld
		: (toBackendCreditNumber(input.heldTranslationPages) ?? 0);
	if (available === null) return unknown;
	return {
		known: true,
		available,
		held,
		availableText: __recto_backend_tasks.formatTranslationPages(available),
		heldText: __recto_backend_tasks.formatTranslationPages(held),
		tone: available <= 0 ? "empty" : (available < 5 ? "low" : "ok"),
	};
}

function describeBackendAccountView(settings, now = Date.now()) {
	const s = settings && typeof settings === "object" ? settings : {};
	const loggedIn = !!String(s.backendSessionToken || "").trim();
	// 「有 token」不等于「登得进去」：过期之后状态灯、额度徽章、弹窗都还在说「已登录」，
	// 而任何一次请求都会 401。loggedIn 保持原语义（有没有凭据），过期另记一位。
	const sessionExpired = loggedIn && isBackendSessionExpired(s.backendSessionExpiresAt, now);
	const availableCredits = toBackendCreditNumber(s.backendLastAvailableCredits);
	const heldCredits = toBackendCreditNumber(s.backendLastHeldCredits);
	const creditsPerTranslationPage = Number(s.backendCreditsPerTranslationPage) > 0
		? Number(s.backendCreditsPerTranslationPage)
		: 0;
	const creditsKnown = loggedIn && availableCredits !== null;
	const plans = __recto_backend_tasks.normalizeBackendPlansCache(s.backendPlansCache);
	const translationPages = describeTranslationPageBalance({
		loggedIn,
		availableCredits,
		heldCredits,
		creditsPerTranslationPage,
		availableTranslationPages: s.backendAvailableTranslationPages,
		heldTranslationPages: s.backendHeldTranslationPages,
	});
	let creditsText = __recto_ui_i18n.rectoUiText("account.signedOut");
	if (loggedIn && !translationPages.known) creditsText = __recto_ui_i18n.rectoUiText("account.pagesUnknown");
	else if (translationPages.known) {
		// T87-1-A：冻结不对用户显示——任务在途时可用页数已按预扣下降，失败退回时数字自然回升。
		creditsText = __recto_ui_i18n.rectoUiText("account.pagesAvailable", { count: translationPages.availableText });
	}
	return {
		loggedIn,
		sessionExpired,
		email: String(s.backendAccountEmail || "").trim(),
		emailVerified: !!s.backendAccountEmailVerified,
		sessionExpiresAt: String(s.backendSessionExpiresAt || "").trim(),
		availableCredits,
		heldCredits,
		creditsPerTranslationPage,
		translationPages,
		creditsKnown,
		creditsEmpty: translationPages.known && translationPages.available <= 0,
		creditsText,
		lastError: s.backendLastError
			? __recto_diagnostics.getUserFacingErrorMessage(s.backendLastError, __recto_ui_i18n.rectoUiText("account.actionFailed"))
			: "",
		plans,
		paidPlans: plans.filter(plan => Number(plan.priceCents) > 0),
		selectedPlan: __recto_backend_tasks.getBackendSelectedPlan(s),
		inviteCode: loggedIn ? String(s.backendInviteCode || "").trim() : "",
	};
}

// Hub 工具栏的常驻额度徽章：未登录时它就是登录入口，额度为零时要看得出来。
// 额度制直接显示翻译页，只渲染后端下发的账本投影（T118 起不再有会员兼容模式的百分比圆环）。
function describeHubCreditsBadge(settings) {
	const view = describeBackendAccountView(settings);
	if (!view.loggedIn) {
		return { tone: "signed-out", text: __recto_ui_i18n.rectoUiText("account.signIn"), title: __recto_ui_i18n.rectoUiText("account.signInHint"), known: false };
	}
	// 过期的会话与没登录同一种处境：出路都是重新登录一次。徽章与账号面板必须说同一句话，
	// 否则徽章画着剩余页数、面板却是登录页。
	if (view.sessionExpired) {
		return { tone: "signed-out", text: __recto_ui_i18n.rectoUiText("account.signIn"), title: __recto_ui_i18n.rectoUiText("account.sessionExpiredHint"), known: false };
	}
	const suffix = `${view.email ? __recto_ui_i18n.rectoUiText("account.signedInEmail", { email: view.email }) : ""}${__recto_ui_i18n.rectoUiText("account.openPanelHint")}`;
	const pages = view.translationPages;
	if (!pages || !pages.known) {
		return { mode: "pages", tone: "unknown", text: __recto_ui_i18n.rectoUiText("account.pagesLabel"), title: `${__recto_ui_i18n.rectoUiText("account.pagesUnknown")}; ${suffix}`, known: false };
	}
	// T87-1-A：title 里同样不提冻结——徽章、账号面板、设置摘要对同一份余额只说一句话。
	return {
		mode: "pages",
		tone: pages.tone,
		text: __recto_ui_i18n.rectoUiText("account.pagesCount", { count: pages.availableText }),
		title: __recto_ui_i18n.rectoUiText("account.pagesHint", { count: pages.availableText, suffix }),
		known: true,
	};
}

// 浏览器登录的等待态：轮询是唯一的传输通道，深链只是「立刻醒一次」的加速信号。
// 有效登录、没有待办交接单、单子过期、超出重试上限，四种情况都必须停表。
// 「有效」不含会话过期：过期账号画成登录侧（loggedIn 仍为 true，凭据归后端 401 清），
// 点「在浏览器中登录」之后必须轮询，否则界面写着等待、表却没在跑。
function decideBrowserLoginPoll(view, handoff, attempt = 0, maxAttempts = __recto_ui_brand.BROWSER_LOGIN_POLL_MAX_ATTEMPTS, now = Date.now()) {
	if (!view || (view.loggedIn && !view.sessionExpired)) return { poll: false, reason: "signed-in" };
	if (!handoff || !handoff.handoffId) return { poll: false, reason: "no-handoff" };
	const expiresAt = Date.parse(String(handoff.expiresAt || ""));
	if (Number.isFinite(expiresAt) && expiresAt <= now) return { poll: false, reason: "expired" };
	if (Number(attempt) >= Number(maxAttempts)) return { poll: false, reason: "timeout" };
	return { poll: true, reason: "waiting" };
}

function snapshotCheckoutBilling(settings) {
	const s = settings && typeof settings === "object" ? settings : {};
	// 付款到账的信号：可用额度或发放额度任一变化（T118 起不再看会员档位与到期时间）。
	return {
		availableCredits: toBackendCreditNumber(s.backendLastAvailableCredits),
		grantedCredits: toBackendCreditNumber(s.backendLastGrantedCredits),
	};
}

function checkoutBillingChanged(before, after) {
	if (!before || !after) return false;
	return before.availableCredits !== after.availableCredits
		|| before.grantedCredits !== after.grantedCredits;
}

function decideCheckoutBillingPoll(started, attempt = 0, maxAttempts = __recto_ui_brand.CHECKOUT_BILLING_POLL_MAX_ATTEMPTS) {
	if (!started) return { poll: false, reason: "idle" };
	if (Number(attempt) >= Number(maxAttempts)) return { poll: false, reason: "timeout" };
	return { poll: true, reason: "waiting" };
}

// 深链回跳只认「当前这张交接单」：id 对不上就当噪音丢掉，不去动任何状态。
function matchesPendingHandoff(handoff, params) {
	const incoming = String((params && (params.handoff || params.handoffId)) || "").trim();
	if (!incoming) return false;
	return !!handoff && String(handoff.handoffId || "").trim() === incoming;
}

Object.defineProperty(module.exports, "toBackendCreditNumber", {
	enumerable: true,
	configurable: true,
	get() { return toBackendCreditNumber; },
});
Object.defineProperty(module.exports, "isBackendSessionExpired", {
	enumerable: true,
	configurable: true,
	get() { return isBackendSessionExpired; },
});
Object.defineProperty(module.exports, "describeTranslationPageBalance", {
	enumerable: true,
	configurable: true,
	get() { return describeTranslationPageBalance; },
});
Object.defineProperty(module.exports, "describeBackendAccountView", {
	enumerable: true,
	configurable: true,
	get() { return describeBackendAccountView; },
});
Object.defineProperty(module.exports, "describeHubCreditsBadge", {
	enumerable: true,
	configurable: true,
	get() { return describeHubCreditsBadge; },
});
Object.defineProperty(module.exports, "decideBrowserLoginPoll", {
	enumerable: true,
	configurable: true,
	get() { return decideBrowserLoginPoll; },
});
Object.defineProperty(module.exports, "snapshotCheckoutBilling", {
	enumerable: true,
	configurable: true,
	get() { return snapshotCheckoutBilling; },
});
Object.defineProperty(module.exports, "checkoutBillingChanged", {
	enumerable: true,
	configurable: true,
	get() { return checkoutBillingChanged; },
});
Object.defineProperty(module.exports, "decideCheckoutBillingPoll", {
	enumerable: true,
	configurable: true,
	get() { return decideCheckoutBillingPoll; },
});
Object.defineProperty(module.exports, "matchesPendingHandoff", {
	enumerable: true,
	configurable: true,
	get() { return matchesPendingHandoff; },
});