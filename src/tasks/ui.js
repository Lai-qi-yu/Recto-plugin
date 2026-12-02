"use strict";

// Task progress, feedback panel, and status-bar progress

// Extracted from main.js lines 36251-36981.

const __recto_backend_tasks = require("../backend/tasks.js");
const __recto_diagnostics = require("../diagnostics.js");
const __recto_document_alignment = require("../document/alignment.js");
const __recto_hub_progress = require("../hub/progress.js");
const __recto_library_external = require("../library/external.js");
const __recto_ui_brand = require("../ui/brand.js");
const __recto_ui_i18n = require("../ui/i18n.js");

// ═══════════════════════════════════════════════════════════════════
// Status Bar Progress (non-blocking)
// ═══════════════════════════════════════════════════════════════════

// 状态栏进度条同时是 Hub 队列条的数据源（T81 第二轮）：每次更新都把同一份快照写到
// plugin.batchProgress 并通知订阅者。单写者、两个渲染者，两处不可能显示得不一样。
// 批次进度的唯一写者（T81 第三轮）：状态栏显示字符进度条 + spinner，
// 同一份快照挂到 plugin.batchProgress 供 Hub 队列条读取——单写者、两个渲染者，两处不可能不一致。
// 取消不再挂在点击上：默认无按钮，悬停才浮出「取消未开始的 N 篇」（软取消，不打断在跑的那篇）。
// One native status-bar entry owns the session queue. Rows are keyed by paper identity;
// progress updates never replace focused controls or reset the popup's scroll position.
// Display-only workflow. Business receipts, locks and billing keep their original owners.
// Weights are time estimates, never a clock-driven claim of work completed. Three complete,
// uninterrupted local observations enable a rolling median for subsequent similar tasks.
function taskWorkflowIdentity(task = {}) {
	return String(task.recordId || task.markdownPath || task.folder || task.name || "");
}

function taskWorkflowMode(task = {}) {
	return ["convert", "translate", "combined"].includes(task.progressMode) ? task.progressMode
		: task.translateOnly ? "translate" : task.requestTranslation ? "combined" : "convert";
}

function taskWorkflowPlan(task = {}) {
	const mode = taskWorkflowMode(task), both = mode === "combined", translate = mode !== "convert";
	const phases = [["prepare", 2]];
	if (mode !== "translate") phases.push(["submit", 1], ["upload", 2], ["processing", both ? 27 : 75],
		["finalizing", both ? 3 : 10], [both ? "source_download" : "download", 2], [both ? "source_write" : "write", 3]);
	if (translate) {
		phases.push(["translation_prepare", 1], ["translation_submit", 1], ["translation_upload", 2]);
		if (task.requestSummary) phases.push(["summary", both ? 10 : 15]);
		phases.push(["translation", (both ? 53 : 73) - (task.requestSummary ? (both ? 10 : 15) : 0)],
			["translation_finalizing", 2], ["download", 1], ["write", 3]);
	}
	phases.push(["ack", 1]);
	const total = phases.reduce((sum, [, value]) => sum + value, 0);
	return phases.map(([phase, weight]) => ({ phase, weight: weight / total }));
}

function taskWorkflowPhase(phase, leg, mode) {
	if (leg === "translation") {
		if (["prepare", "submit", "upload", "queued", "finalizing"].includes(phase)) return `translation_${phase}`;
		if (phase === "processing") return "translation";
	} else if (mode === "combined" && ["download", "write"].includes(phase)) return `source_${phase}`;
	return phase;
}

function taskWorkflowFraction(plan, phase, sub) {
	const key = phase === "queued" ? "processing" : phase === "translation_queued"
		? (plan.some(item => item.phase === "summary") ? "summary" : "translation") : phase;
	const index = plan.findIndex(item => item.phase === key);
	if (index < 0) return 0;
	const measured = sub && Number.isFinite(Number(sub.done)) && Number(sub.total) > 0;
	const inner = measured ? Math.max(0, Math.min(1, Number(sub.done) / Number(sub.total))) : 0;
	return Math.min(0.99, plan.slice(0, index).reduce((sum, item) => sum + item.weight, 0) + plan[index].weight * inner);
}

class RectoTaskProgress {
	constructor() { this.items = new Map(); this.timings = new Map(); }
	get(task) { return this.items.get(typeof task === "string" ? task : taskWorkflowIdentity(task)); }
	update(task, patch = {}, now = Date.now()) {
		const key = taskWorkflowIdentity(task);
		if (!key) return null;
		let state = this.items.get(key);
		const mode = taskWorkflowMode(task);
		if (!state || patch.reset || (state.phase === "prepare" && (state.mode !== mode || state.summary !== !!task.requestSummary))) {
			const plan = taskWorkflowPlan(task);
			const pages = Number(task.translationQuotePages || task.estimatedPages) || 0;
			const profile = `${mode}:${!!task.requestSummary}:${pages ? pages <= 10 ? "short" : pages <= 30 ? "medium" : "long" : "unknown"}`;
			const samples = this.timings.get(profile) || [];
			if (samples.length >= 3) {
				const totals = samples.map(sample => Object.values(sample).reduce((sum, value) => sum + value, 0)).sort((a, b) => a - b);
				const medianTotal = totals[Math.floor(totals.length / 2)];
				const estimates = plan.map(item => {
					const values = samples.map(sample => sample[item.phase]).filter(value => value > 0).sort((a, b) => a - b);
					// Polling can miss short stages. Keep their prior share instead of
					// requiring every millisecond-long transition to be observed.
					return values.length >= 3 ? values[Math.floor(values.length / 2)] : item.weight * medianTotal;
				});
				if (estimates.every(value => value > 0)) {
					const total = estimates.reduce((sum, value) => sum + value, 0);
					plan.forEach((item, index) => { item.weight = estimates[index] / total; });
				}
			}
			state = { key, mode, summary: !!task.requestSummary, plan, profile, phase: "prepare", fraction: 0,
				leg: mode === "translate" ? "translation" : "conversion", sub: null, retrying: false,
				at: now, durations: {}, learnable: patch.phase === "prepare", done: false };
			this.items.set(key, state);
		}
		if (!state.done && !state.retrying && !["queued", "translation_queued", "local_waiting", "confirm"].includes(state.phase)) {
			state.durations[state.phase] = (state.durations[state.phase] || 0) + Math.max(0, now - state.at);
		}
		state.at = now;
		if (state.done && patch.phase && !patch.done) { state.done = false; state.learnable = false; }
		if (patch.leg) state.leg = patch.leg;
		if (patch.phase) state.phase = patch.mapped ? patch.phase : taskWorkflowPhase(patch.phase, state.leg, state.mode);
		if (Object.prototype.hasOwnProperty.call(patch, "sub")) state.sub = patch.sub;
		else if (patch.phase) state.sub = null;
		if (Object.prototype.hasOwnProperty.call(patch, "retrying")) state.retrying = !!patch.retrying;
		if (patch.retrying || patch.phase === "confirm") state.learnable = false;
		state.fraction = Math.max(state.fraction, taskWorkflowFraction(state.plan, state.phase, state.sub));
		if (patch.done && !state.done) {
			state.done = true;
			if (patch.success) {
				state.fraction = 1;
				const observedWork = (state.mode === "translate" || state.durations.processing > 0)
					&& (state.mode === "convert" || state.durations.translation > 0);
				if (state.learnable && observedWork) {
					const samples = this.timings.get(state.profile) || [];
					this.timings.set(state.profile, [...samples, state.durations].slice(-12));
				}
			}
		}
		return state;
	}
}

function taskWorkflowLabel(state) {
	if (state.retrying) return __recto_ui_i18n.rectoUiText("feedback.retrying");
	const phase = state.phase;
	if (phase === "confirm") return __recto_ui_i18n.rectoUiText("progress.waitConfirm");
	if (phase === "local_waiting") return __recto_ui_i18n.rectoUiText("feedback.waiting");
	if (["prepare", "translation_prepare"].includes(phase)) return __recto_ui_i18n.rectoUiText("feedback.preparing");
	if (phase === "ack") return __recto_ui_i18n.rectoUiText("progress.phase.write");
	if (["download", "source_download"].includes(phase)) return __recto_ui_i18n.rectoUiText("progress.fetchResult");
	if (phase === "source_write") return __recto_ui_i18n.rectoUiText("progress.phase.write");
	return __recto_ui_i18n.rectoUiText(`progress.phase.${phase.replace(/^translation_/, "")}`);
}

function renderTaskWorkflowMeter(bar, fill, state, visible, label) {
	bar.hidden = !visible;
	if (!visible) return;
	const measured = !!(state?.sub && Number(state.sub.total) > 0 && Number.isFinite(Number(state.sub.done)));
	const waiting = !state || ["queued", "translation_queued", "local_waiting", "confirm"].includes(state.phase);
	const moving = !!state && !state.done && !state.retrying && !waiting && !measured;
	const fraction = state?.fraction || 0;
	bar.toggleClass("is-indeterminate", moving);
	bar.toggleClass("is-paused", !!state?.retrying);
	bar.style.setProperty("--rc-task-progress", `${fraction * 100}%`);
	fill.style.transform = `scaleX(${fraction})`;
	bar.setAttribute("role", "progressbar");
	bar.setAttribute("aria-label", label);
	bar.setAttribute("aria-valuetext", label);
	bar.setAttribute("aria-valuemin", "0"); bar.setAttribute("aria-valuemax", "100");
	if (moving || waiting || state?.retrying) bar.removeAttribute("aria-valuenow");
	else bar.setAttribute("aria-valuenow", String(Math.round(fraction * 100)));
}

class RectoTaskFeedback {
	constructor(plugin) {
		this.plugin = plugin;
		this.rows = new Map();
		this.recent = new Map();
		this.busy = new Set();
		this.open = false;
		this.el = plugin.addStatusBarItem();
		this.el.addClass("recto-ui", "rc-task-status");
		// T160 导览「转换」一章：亮区对准这里讲「进度看右下角」。
		this.el.dataset.rcTour = "task-status";
		this.el.tabIndex = 0;
		this.el.setAttribute("role", "button");
		this.el.setAttribute("aria-haspopup", "dialog");
		this.icon = this.el.createSpan({ cls: "rc-task-status-icon" });
		this.text = this.el.createSpan({ cls: "rc-task-status-text" });
		this.meter = this.el.createSpan({ cls: "rc-task-status-meter" });
		this.meterFill = this.meter.createSpan({ cls: "rc-task-meter-fill" });
		this.doc = this.el.ownerDocument;
		this.popup = this.doc.body.createDiv({ cls: "recto-ui rc-task-popup" });
		this.popup.setAttribute("role", "dialog");
		this.popup.setAttribute("aria-label", __recto_ui_i18n.rectoUiText("feedback.title"));
		this.popup.inert = true;
		const head = this.popup.createDiv({ cls: "rc-task-head" });
		this.title = head.createSpan({ cls: "rc-task-title" });
		this.clear = head.createEl("button", { cls: "rc-task-action" });
		this.cancel = head.createEl("button", { cls: "rc-task-action rc-task-cancel" });
		this.close = head.createEl("button", { cls: "rc-task-action rc-task-close", text: "×" });
		this.list = this.popup.createDiv({ cls: "rc-task-list" });
		__recto_ui_i18n.bindRectoInlineFeedback(this, "cancel-waiting", this.popup);
		for (const key of ["recovery", "settlement", "output"]) __recto_ui_i18n.bindRectoInlineFeedback(plugin, key, this.popup);
		this.cancel.addEventListener("click", () => this.perform("cancel-waiting", () => plugin.cancelQueuedTasksFromCommand()));
		this.clear.addEventListener("click", () => {
			for (const [key, item] of this.recent) if (["success", "skipped"].includes(item.status)) this.recent.delete(key);
			if (plugin.batchProgress?.finished) this.dismissedProgress = plugin.batchProgress;
			if (!this.models().length) { this.setOpen(false, true); return; }
			this.render();
		});
		this.close.addEventListener("click", () => this.setOpen(false, true));
		this.el.addEventListener("click", () => this.setOpen(!this.open));
		this.el.addEventListener("keydown", event => {
			if (["Enter", " ", "ArrowUp"].includes(event.key)) {
				event.preventDefault(); this.setOpen(true); this.close.focus();
			}
		});
		this.onKey = event => {
			if (event.key === "Escape" && this.open) { event.preventDefault(); event.stopPropagation(); this.setOpen(false, true); }
		};
		this.onOutside = event => {
			if (this.open && !this.popup.contains(event.target) && !this.el.contains(event.target)) this.setOpen(false);
		};
		this.onResize = () => { if (this.open) this.position(); };
		this.doc.addEventListener("keydown", this.onKey);
		this.doc.addEventListener("pointerdown", this.onOutside);
		this.doc.defaultView.addEventListener("resize", this.onResize);
	}

	identity(task) { return String(task.recordId || task.markdownPath || task.folder || task.name); }
	remember(result) {
		this.plugin.notificationBatches?.record(result);
		queueMicrotask(() => this.plugin.notificationBatches?.flush());
		if (result.status === "pending" || result.status === "waiting") return;
		const key = this.identity(result.task);
		(this.plugin.taskWorkflowProgress ||= new RectoTaskProgress()).update(result.task, { done: true, success: result.status === "success" });
		this.recent.delete(key);
		this.recent.set(key, { ...result, key, name: result.task.name || key });
		while ([...this.recent.values()].filter(item => item.status === "success").length > 20) {
			const oldest = [...this.recent].find(([, item]) => item.status === "success");
			this.recent.delete(oldest[0]);
		}
		if (result.status === "success") {
			// T177：第一篇转好 → 右下角发「去读读看」的邀请（只对走过「开始转换了」的新用户，只发一次）。
			this.plugin.noteRectoPaperReady?.(result.task);
			this.successBadgeUntil = Date.now() + 15000;
			if (this.successTimer) clearTimeout(this.successTimer);
			this.successTimer = setTimeout(() => { this.successTimer = null; this.render(); }, 15000);
			this.successTimer?.unref?.();
		}
		this.render();
	}

	async openResult(model) {
		const p = this.plugin, task = model.task;
		if (!__recto_library_external.isRectoExternalTask(task) && !__recto_document_alignment.isRectoMarkdownTranslationTask(task)) {
			const entry = p.getHubEntries([task.recordId])[0];
			if (entry) return await p.openHubPaper(entry, "auto");
		} else {
			const folder = __recto_document_alignment.isRectoMarkdownTranslationTask(task) ? null : p.app.vault.getAbstractFileByPath(p.resolveTaskPaperFolder(task, model.stem));
			const target = task.translationPath || (__recto_document_alignment.isRectoMarkdownTranslationTask(task) ? __recto_document_alignment.resolveRectoMarkdownTranslationTarget(task.markdownPath, task.languageContract?.target).targetPath : "");
			const file = (target && p.app.vault.getAbstractFileByPath(target)) || (folder && p.findOriginalMarkdownInPaperFolder(folder));
			if (file) return await p.openRectoFile(file);
		}
		__recto_ui_i18n.showRectoNotice(__recto_ui_i18n.rectoUiText("hub.fileMissing"), { tone: "attention" });
	}

	models() {
		const p = this.plugin, models = new Map();
		const tracker = p.taskWorkflowProgress ||= new RectoTaskProgress();
		for (const [key, item] of p.hubTaskRequests || []) if (!item.awaitingConfirmation && !item.cancelled && !item.accepted) models.set(key, { key, name: item.name, status: "preparing", preparing: item });
		for (const item of p.localTaskIntents || []) {
			const key = this.identity(item.task);
			models.set(key, { key, name: item.task.name || key, status: item.state, local: item, reason: this.recent.get(key)?.reason });
		}
		const view = __recto_hub_progress.buildHubQueueView(p.pendingBackendTasks, Date.now(), "");
		for (const item of view.rows) {
			const key = String(item.recordId || item.taskId);
			const recoveryFeedback = p.pendingBackendRecoveryFeedback?.get(item.taskId);
			const receipt = p.pendingBackendTasks.find(entry => entry.taskId === item.taskId);
			models.set(key, { key, name: item.name, task: receipt.task, receipt, status: recoveryFeedback ? "blocked" : this.recent.get(key)?.status === "partial" ? "partial" : item.blocked ? "blocked" : ["failed", "terminal"].includes(item.kind) ? "failed" : "pending", cloud: item, recoveryFeedback, reason: recoveryFeedback?.reason });
		}
		const progress = p.batchProgress;
		if (progress && !progress.finished && !progress.taskDone && (progress.recordId || !models.size)) {
			const key = progress.recordId || "active-operation";
			models.set(key, { ...models.get(key), key, name: progress.taskName || progress.detail || __recto_hub_progress.localizeBatchDisplayText(progress.label), status: "executing", progress });
		}
		for (const [key, item] of this.recent) if (!models.has(key)) models.set(key, item);
		if (progress?.finished && progress.outcome !== "pending" && progress !== this.dismissedProgress && !models.size) models.set("last-operation", { key: "last-operation", name: __recto_hub_progress.localizeBatchDisplayText(progress.label), status: progress.outcome || (progress.failed ? "failed" : "success"), finishedStage: progress.stage });
		for (const model of models.values()) {
			if (model.key === "active-operation") continue;
			const task = model.task || model.local?.task || model.progress?.task || { recordId: model.key,
				translateOnly: model.progress?.phase === "translation", requestTranslation: model.preparing?.action === "translate" };
			let state = tracker.get(model.key);
			if (!state && (model.cloud || model.progress || model.preparing || model.status === "executing")) {
				let phase = model.progress?.phase || model.receipt?.workflowStage || model.cloud?.processingStage || __recto_hub_progress.BACKEND_STATUS_PHASES[model.cloud?.status] || "prepare";
				if (model.cloud?.status === "ready") phase = "download";
				if (model.cloud?.status === "translation_handoff") phase = "translation_prepare";
				if (model.cloud?.status === "ack_pending") phase = "ack";
				state = tracker.update(task, { phase, sub: model.progress?.sub || null, retrying: model.progress?.retrying || false });
			}
			model.workflow = state;
			if (["executing", "pending"].includes(model.status)) model.status = state && ["queued", "translation_queued"].includes(state.phase) ? "waiting" : "executing";
		}
		// Prune abandoned/replaced display state; recent results already have a bounded lifetime.
		for (const key of tracker.items.keys()) if (!models.has(key)) tracker.items.delete(key);
		const priority = { executing: 0, preparing: 1, waiting: 2, pending: 2, blocked: 3, failed: 3, partial: 3, success: 4 };
		return [...models.values()].sort((a, b) => (priority[a.status] ?? 4) - (priority[b.status] ?? 4)
			|| (a.status === "waiting" && b.status === "waiting" ? Number(!!b.cloud) - Number(!!a.cloud) : 0));
	}

	async perform(key, run) {
		if (this.busy.has(key) || this.plugin.isUnloading) return;
		const focused = this.doc.activeElement;
		__recto_ui_i18n.setRectoInlineFeedback(this, key, "");
		this.busy.add(key); this.render();
		try { await run(); }
		catch (error) { __recto_ui_i18n.setRectoInlineFeedback(this, key, __recto_diagnostics.getUserFacingErrorMessage(error)); }
		finally {
			this.busy.delete(key);
			if (!this.plugin.isUnloading) {
				this.render();
				if (this.open && this.doc.activeElement === this.doc.body && focused && focused !== this.doc.body) {
					(focused.isConnected && !focused.disabled ? focused : this.close).focus({ preventScroll: true });
				}
			}
		}
	}

	createRow(key) {
		const el = this.list.createDiv({ cls: "rc-task-row" });
		const icon = el.createSpan({ cls: "rc-task-row-icon" });
		const name = el.createSpan({ cls: "rc-task-name" });
		const status = el.createSpan({ cls: "rc-task-phase" });
		const action = el.createEl("button", { cls: "rc-task-action" });
		const extra = el.createEl("button", { cls: "rc-task-action" });
		const dismiss = el.createEl("button", { cls: "rc-task-action" });
		const bar = el.createDiv({ cls: "rc-task-meter" });
		const fill = bar.createDiv({ cls: "rc-task-meter-fill" });
		const details = el.createEl("details", { cls: "rc-task-details" });
		const summary = details.createEl("summary", { text: __recto_ui_i18n.rectoUiText("notice.details") });
		const reason = details.createEl("p");
		const row = { el, icon, name, status, action, extra, dismiss, bar, fill, details, summary, reason };
		action.addEventListener("click", () => { if (row.run) void this.perform(key, row.run); });
		extra.addEventListener("click", () => { if (row.extraRun) void this.perform(key, row.extraRun); });
		dismiss.addEventListener("click", () => { if (row.dismissRun) void this.perform(key, row.dismissRun); });
		this.rows.set(key, row);
		return row;
	}

	render() {
		if (this.plugin.isUnloading) return;
		const models = this.models(), p = this.plugin, live = new Set();
		this.title.setText(__recto_ui_i18n.rectoUiText("feedback.title"));
		this.close.setAttribute("aria-label", __recto_ui_i18n.rectoUiText("feedback.close"));
		this.popup.setAttribute("aria-label", __recto_ui_i18n.rectoUiText("feedback.title"));
		this.cancel.setText(__recto_ui_i18n.rectoUiText("feedback.cancelWaiting"));
		this.cancel.hidden = !models.some(item => item.preparing || item.local && item.local.state !== "executing");
		this.cancel.disabled = this.busy.has("cancel-waiting") || !!p.rectoPluginUpdateInstalling;
		this.clear.setText(__recto_ui_i18n.rectoUiText("feedback.clearCompleted"));
		this.clear.hidden = ![...this.recent.values()].some(item => ["success", "skipped"].includes(item.status));
		for (const model of models) {
			const key = model.key; live.add(key);
			const row = this.rows.get(key) || this.createRow(key);
			row.name.setText(model.name || key);
			row.name.title = model.name || key;
			const progress = model.progress;
			let status = __recto_ui_i18n.rectoUiText(model.status === "partial" && model.partialKind === "translation" ? "feedback.translationIncomplete" : `feedback.${model.status}`);
			if (model.finishedStage) status = __recto_hub_progress.localizeBatchDisplayText(model.finishedStage);
			if (model.local?.state === "waiting" && p.localTaskNetworkRetryAt > Date.now()) status = __recto_ui_i18n.rectoUiText("feedback.retrying");
			if (progress) status = progress.retrying ? __recto_ui_i18n.rectoUiText("feedback.retrying") : progress.phase
				? __recto_ui_i18n.rectoUiText(`progress.phase.${progress.phase}`) : __recto_hub_progress.localizeBatchDisplayText(progress.stage || __recto_ui_i18n.rectoUiText("feedback.preparing"));
			if (model.cloud && !progress && !["partial", "failed", "blocked"].includes(model.status)) status = __recto_ui_i18n.rectoUiText(`hub.queueStatus.${model.cloud.processingStage || model.cloud.kind}`);
			if (model.recoveryFeedback && !progress) status = model.recoveryFeedback.signIn ? __recto_ui_i18n.rectoUiText("account.signInRequired") : __recto_diagnostics.localizeStoredUiError(model.reason);
			const cloudBusy = !!(model.cloud && p.isPendingBackendTaskActionBusy(model.cloud.taskId));
			if (model.cloud && !progress && (this.busy.has(key) || p.isPendingBackendTaskRecovering(model.cloud.taskId))) status = __recto_ui_i18n.rectoUiText("feedback.recovering");
			const workflow = model.workflow;
			if (workflow && !["success", "failed", "blocked", "partial", "skipped"].includes(model.status)) status = taskWorkflowLabel(workflow);
			if (model.status === "waiting" && model.local) status = __recto_ui_i18n.rectoUiText(p.localTaskNetworkRetryAt > Date.now() ? "feedback.retrying" : "feedback.waiting");
			const sub = workflow?.sub || progress?.sub;
			const measured = !!(sub && Number(sub.total) > 0 && Number.isFinite(Number(sub.done)) && !workflow?.retrying && ["executing", "preparing"].includes(model.status));
			if (measured) status += ` ${Math.min(Number(sub.total), Math.max(0, Number(sub.done)))}/${sub.total}`;
			row.status.setText(status);
			row.status.hidden = model.status === "success";
			row.status.title = model.recoveryFeedback ? __recto_diagnostics.localizeStoredUiError(model.reason) : model.cloud?.blocked ? __recto_ui_i18n.rectoUiText("hub.writebackFailureDetail", { error: model.cloud.failure || __recto_ui_i18n.rectoUiText("error.writeback"), hours: __recto_hub_progress.HUB_QUEUE_RESULT_TTL_HOURS }) : model.reason || status;
			const detail = this.rectoInlineFeedback?.get(key) || model.reason || model.recoveryFeedback?.reason
				|| (model.local?.failure === "source" ? __recto_ui_i18n.rectoUiText("queue.sourceChanged") : model.local?.state === "blocked" ? __recto_ui_i18n.rectoUiText("notice.taskFailed") : "")
				|| (model.cloud?.blocked ? __recto_diagnostics.localizeStoredUiError(model.cloud.failure || __recto_ui_i18n.rectoUiText("error.writeback")) : "")
				|| (model.status === "partial" ? __recto_ui_i18n.rectoTaskResultText([model]) : "");
			row.summary.setText(__recto_ui_i18n.rectoUiText("notice.details"));
			row.reason.setText(detail);
			row.details.hidden = !detail;
			row.el.dataset.state = model.status;
			row.icon.setText(model.status === "success" ? "✓" : ["failed", "blocked", "partial"].includes(model.status) ? "!" : "·");
			row.icon.toggleClass("is-working", !workflow?.retrying && ["executing", "preparing"].includes(model.status));
			const barState = ["failed", "blocked", "partial"].includes(model.status) && workflow ? { ...workflow, retrying: true } : workflow;
			renderTaskWorkflowMeter(row.bar, row.fill, barState, !!workflow && !["waiting", "skipped", "success"].includes(model.status), status);
			let label = "", extraLabel = ""; row.run = null; row.extraRun = null; row.dismissRun = null;
			if (model.preparing) {
				label = "×"; row.run = () => p.cancelPreparingTask(key);
			} else if (model.local && model.local.state !== "executing") {
				label = "×"; row.run = () => p.cancelLocalTaskIntent(model.local.id);
				if (model.local.state === "blocked" && model.local.failure !== "source") {
					extraLabel = __recto_ui_i18n.rectoUiText("feedback.retry");
					row.extraRun = async () => {
						await p.withOperationContext("retry-local-task", async () => p.updateLocalTaskIntents(previous => {
							p.throwIfUnloaded();
							return previous.map(item => item.id === model.local.id && item.state === "blocked" ? { ...item, state: "waiting", failure: "" } : item);
						}), { independent: true });
						p.scheduleLocalTaskQueue();
					};
				}
			} else if (model.cloud && !progress) {
				if (model.recoveryFeedback?.signIn) {
					label = __recto_ui_i18n.rectoUiText("account.signIn");
					row.run = () => p.openAccountModal({ onChange: () => {
						p.pendingBackendLifecycleCheckAt?.delete(model.cloud.taskId);
						void p.recoverPendingBackendTasksFromCommand(model.cloud.taskId);
					} });
				} else {
					label = __recto_ui_i18n.rectoUiText(model.cloud.blocked ? "feedback.retry" : model.cloud.kind === "ready" ? "feedback.recover" : "feedback.check");
					row.run = () => model.cloud.blocked ? p.retryBlockedPendingBackendTasks(model.cloud.taskId) : p.recoverPendingBackendTasksFromCommand(model.cloud.taskId);
				}
				if (model.cloud.blocked) {
					extraLabel = __recto_ui_i18n.rectoUiText("hub.abandon"); row.extraRun = () => p.abandonPendingBackendTask(model.cloud.taskId);
				}
			} else if (["success", "partial"].includes(model.status) && model.task?.recordId) {
				label = __recto_ui_i18n.rectoUiText("feedback.open");
				row.run = () => this.openResult(model);
				if (model.status === "partial" && model.retryTranslation && !__recto_library_external.isRectoExternalTask(model.task)) {
					extraLabel = __recto_ui_i18n.rectoUiText("feedback.retry"); row.extraRun = () => {
						const entries = p.getHubEntries([model.task.recordId]);
						return p.runHubTaskIntake("translate", entries, (ids, operation, options) => p.runHubTranslateForRecords(ids, { ...options, operation }));
					};
				}
			}
			if (!model.cloud && !model.local && !model.preparing && ["failed", "partial", "skipped"].includes(model.status)) {
				const dismissResult = () => { this.recent.delete(key); this.dismissedProgress = p.batchProgress; this.render(); };
				if (row.extraRun) row.dismissRun = dismissResult;
				else { extraLabel = "×"; row.extraRun = dismissResult; }
			}
			row.action.setText(label);
			row.action.setAttribute("aria-label", `${label === "×" ? __recto_ui_i18n.rectoUiText("dialog.cancel") : label} ${model.name}`);
			row.action.hidden = !row.run;
			row.action.disabled = this.busy.has(key) || cloudBusy;
			row.extra.setText(extraLabel);
			row.extra.hidden = !row.extraRun;
			row.extra.disabled = row.action.disabled;
			row.extra.setAttribute("aria-label", `${extraLabel} ${model.name}`);
			row.extra.title = model.cloud?.blocked ? __recto_ui_i18n.rectoUiText("hub.abandonHint") : extraLabel;
			row.dismiss.setText("×");
			row.dismiss.hidden = !row.dismissRun;
			row.dismiss.disabled = row.action.disabled;
			row.dismiss.setAttribute("aria-label", `${__recto_ui_i18n.rectoUiText("feedback.close")} ${model.name}`);
		}
		for (const [key, row] of this.rows) if (!live.has(key)) {
			if (row.el.contains(this.doc.activeElement)) this.close.focus();
			row.el.remove(); this.rows.delete(key);
		}
		// Reorder only when state priority changes, and restore focus if moving a live
		// DOM node detached it. Polling the same state never moves a row.
		const focused = this.doc.activeElement, scroll = this.list.scrollTop;
		models.forEach((model, index) => {
			const el = this.rows.get(model.key).el;
			if (this.list.children[index] !== el) this.list.insertBefore(el, this.list.children[index] || null);
		});
		if (focused && this.list.contains(focused) && this.doc.activeElement !== focused) focused.focus({ preventScroll: true });
		this.list.scrollTop = scroll;
		const active = models.find(item => item.status === "executing" || item.status === "preparing");
		const waiting = models.filter(item => item.status === "waiting").length;
		const cloud = models.filter(item => item.cloud).length;
		const attention = models.some(item => ["blocked", "failed", "partial"].includes(item.status));
		const unfinished = models.some(item => !["success", "skipped"].includes(item.status));
		this.el.hidden = !this.open && !unfinished && Date.now() >= (this.successBadgeUntil || 0);
		this.icon.toggleClass("is-working", !!active);
		const recentSuccess = models.some(item => item.status === "success") && Date.now() < (this.successBadgeUntil || 0);
		__recto_ui_brand.setChromeIcon(this.icon, active ? "loader-circle" : attention ? "triangle-alert" : cloud ? "cloud" : waiting ? "clock" : recentSuccess ? "check" : "list");
		const label = active ? this.rows.get(active.key).status.textContent : attention ? __recto_ui_i18n.rectoUiText("feedback.blocked") : cloud ? __recto_ui_i18n.rectoUiText("feedback.pending") : recentSuccess ? __recto_ui_i18n.rectoUiText("feedback.success") : "";
		this.text.setText(`${__recto_ui_i18n.rectoUiText("feedback.title")}${label ? ` · ${label}` : ""}${waiting ? ` · ${__recto_ui_i18n.rectoUiText("feedback.waiting")} ${waiting}` : ""}`);
		const selected = active || models.find(item => ["failed", "blocked", "partial"].includes(item.status)) || models.find(item => item.status === "waiting") || models.find(item => item.status === "success");
		const labelText = selected ? `${selected.name} · ${this.rows.get(selected.key).status.textContent}` : __recto_ui_i18n.rectoUiText("feedback.title");
		const meterState = selected?.workflow ? { ...selected.workflow,
			retrying: selected.workflow.retrying || ["failed", "blocked", "partial"].includes(selected.status) } : null;
		renderTaskWorkflowMeter(this.meter, this.meterFill, meterState, !!selected && !["success", "skipped"].includes(selected.status), labelText);
		this.el.title = labelText;
		this.el.setAttribute("aria-label", `${__recto_ui_i18n.rectoUiText("feedback.title")} · ${labelText}`);
		this.el.setAttribute("aria-expanded", String(this.open));
		if (this.open) this.position();
	}

	position() {
		const rect = this.el.getBoundingClientRect(), win = this.doc.defaultView;
		const maxRight = Math.max(8, win.innerWidth - this.popup.getBoundingClientRect().width - 8);
		this.popup.style.right = `${Math.min(maxRight, Math.max(8, win.innerWidth - rect.right))}px`;
		this.popup.style.bottom = `${Math.max(8, win.innerHeight - rect.top + 6)}px`;
	}
	setOpen(value, focus = false) {
		this.open = value;
		this.popup.inert = !value;
		this.popup.setAttribute("aria-hidden", String(!value));
		this.popup.toggleClass("is-open", value);
		if (focus) this.el.focus();
		this.render();
	}
	destroy() {
		if (this.successTimer) clearTimeout(this.successTimer);
		this.doc.removeEventListener("keydown", this.onKey);
		this.doc.removeEventListener("pointerdown", this.onOutside);
		this.doc.defaultView.removeEventListener("resize", this.onResize);
		this.popup.remove(); this.el.remove();
	}
}

class StatusBarProgress {
	constructor(plugin, total, label = "", sizes = []) {
		this.plugin = plugin;
		plugin.activeStatusProgress = this;
		this.total = total;
		this.logs = [];
		this.label = label;
		this.current = 0;
		this.index = 0;
		this.failed = 0;
		this.stage = "";
		this.detail = "";
		// 空 phase = 不属于转换流水线（导入/删除等），此时不画进度条，只报阶段文字。
		this.phase = "";
		this.sub = null;
		// T83-I：这一轮跑不跑摘要，决定进度条要不要把摘要那一格摊给解析。
		this.wantsSummary = true;
		this.sizes = Array.isArray(sizes) ? sizes.slice() : [];
		this.queuedRemaining = Math.max(0, total - 1);
		this.tick = 0;
		this.feedback = plugin.ensureTaskFeedback?.();
		this.statusBarEl = this.feedback ? this.feedback.el : plugin.addStatusBarItem();
		if (!this.feedback) this.statusBarEl.addClass("rc-statusbar");
		this.buildStatusBar();
		this.publish();
		// spinner 每 120ms 走一格：长阶段里没有真进度可爬，至少让用户看出「它还活着」。
		if (!this.feedback) this.spinnerTimer = setInterval(() => {
			this.tick++;
			this.renderStatusBar();
		}, 120);
		if (this.spinnerTimer && typeof this.spinnerTimer.unref === "function") this.spinnerTimer.unref();
	}

	buildStatusBar() {
		if (this.feedback) return;
		this.statusBarEl.empty();
		// 浮层是 display:none，只由 `.rc-statusbar:hover` / `:focus-within` 打开；而 display:none 的
		// 子树不可聚焦，状态栏自己又没有 tabindex，于是 `:focus-within` 永远不会被键盘触发——
		// 「取消未开始的 N 篇」那个按钮此前键盘完全够不到。给容器一个 tab 位，焦点一落浮层就展开，
		// 再 Tab 一下就到按钮上。另有一条同名命令兜底（键盘用户未必会想到去 Tab 状态栏）。
		// **不挂 aria-label**：那会盖掉里面这行随批次实时变化的状态文字，读屏用户反而听不到进度。
		this.statusBarEl.tabIndex = 0;
		this.textEl = this.statusBarEl.createSpan({ cls: "rc-statusbar-text" });
		this.popoverEl = this.statusBarEl.createDiv({ cls: "rc-statusbar-popover" });
		this.popoverTextEl = this.popoverEl.createDiv({ cls: "rc-statusbar-popover-text" });
		this.popoverButtonEl = this.popoverEl.createEl("button", { text: __recto_ui_i18n.rectoUiText("command.cancelQueued") });
		this.popoverButtonEl.addEventListener("click", (event) => {
			event.stopPropagation();
			this.requestCancel();
		});
		this.renderStatusBar();
	}

	renderStatusBar() {
		if (this.feedback) { this.feedback.render(); return; }
		if (!this.textEl) return;
		const snapshot = this.lastPublished;
		this.textEl.setText(__recto_hub_progress.describeBatchStatusLine(snapshot, this.tick) || "Recto");
		if (!this.popoverEl) return;
		const remaining = this.queuedRemaining;
		const done = !!(snapshot && snapshot.finished);
		const stopping = !!(this.operation && this.operation.stopAfterCurrent);
		// 论文名常常超过 40 字，硬截会截得像另一个名字；截了就加省略号说明它被截过。
		const detail = this.detail.length > 40 ? `${this.detail.substring(0, 40)}…` : this.detail;
		const stage = `${this.phase ? __recto_ui_i18n.rectoUiText(`progress.phase.${this.phase}`) : __recto_hub_progress.localizeBatchDisplayText(this.stage)}${detail ? ` · ${__recto_hub_progress.localizeBatchDisplayText(detail, null)}` : ""}`;
		// 只剩在跑的那篇时按钮直接消失——强制中止已于 T81-U 删除。这一步必须把「不用管它」说出来，
		// 否则用户只看见按钮没了，会以为卡住了没出路。
		this.popoverTextEl.setText(done
			? __recto_hub_progress.localizeBatchDisplayText(snapshot.stage || "已完成", "progress.finished")
			: (this.operation && !remaining ? `${stage} · ${__recto_ui_i18n.rectoUiText("progress.currentWillFinish")}` : stage));
		this.popoverButtonEl.setText(stopping ? __recto_ui_i18n.rectoUiText("progress.cancelRequested") : __recto_ui_i18n.rectoUiText("progress.cancelQueued", { count: remaining }));
		this.popoverButtonEl.toggleClass("is-hidden", done || !this.operation || !remaining);
		this.popoverButtonEl.disabled = stopping;
	}

	publish(patch = {}) {
		this.lastPublished = {
			task: this.task,
			recordId: this.task ? String(this.task.recordId || this.task.markdownPath || this.task.folder || this.task.name) : "",
			taskName: this.task?.name || "",
			retrying: !!this.retrying,
			label: this.label || (this.operation && this.operation.label) || __recto_ui_i18n.rectoUiText("progress.defaultLabel"),
			stage: this.stage,
			detail: this.detail,
			phase: this.phase,
			sub: this.sub,
			current: this.current,
			index: this.index,
			total: this.total,
			failed: this.failed,
			queuedRemaining: this.queuedRemaining,
			finished: false,
			cancellable: !!this.operation,
			taskDone: !!this.taskDone,
			...patch,
		};
		this.lastPublished.fraction = this.lastPublished.finished
			? 1
			: __recto_hub_progress.computeBatchProgressFraction({
				current: this.lastPublished.current,
				translateOnly: this.translateOnly,
				index: this.lastPublished.index,
				total: this.lastPublished.total,
				sizes: this.sizes,
				phase: this.lastPublished.phase,
				sub: this.lastPublished.sub,
				wantsTranslation: this.wantsTranslation,
				wantsSummary: this.wantsSummary !== false,
			});
		if (this.operation) this.operation.progress = this.lastPublished;
		if (this.plugin.activeStatusProgress === this) this.plugin.batchProgress = this.lastPublished;
		if (this.task && !this.taskDone && !this.lastPublished.finished) {
			this.plugin.publishTaskWorkflow?.(this.task, { phase: this.stage === "取结果" || this.stage === "取译文" ? "download" : this.phase,
				leg: this.workflowLeg || (this.task.translateOnly ? "translation" : "conversion"), sub: this.sub, retrying: !!this.retrying });
		}
		this.renderStatusBar();
		if (typeof this.plugin.notifyTaskQueueChanged === "function") this.plugin.notifyTaskQueueChanged();
	}

	// 完成后延时清理，但只清自己那份：万一延时期间已经开了新一轮，不能把新快照抹掉。
	clearPublished() {
		if (!this.plugin.batchProgress || this.plugin.batchProgress !== this.lastPublished) return;
		this.plugin.batchProgress = null;
		if (typeof this.plugin.notifyTaskQueueChanged === "function") this.plugin.notifyTaskQueueChanged();
	}

	setWantsTranslation(value) {
		this.wantsTranslation = !!value;
		this.publish();
	}

	setTask(task) {
		this.task = task;
		this.workflowLeg = task.translateOnly ? "translation" : "conversion";
		this.itemPartial = "";
		this.taskDone = false;
		this.retrying = false;
		this.setStage("提交", task.name);
	}

	setRetrying(value) { this.retrying = !!value; this.publish(); }

	// T83-I：这一轮会不会跑摘要。只翻译的批次与关掉摘要的转换批次都是 false。
	setWantsSummary(value) {
		this.wantsSummary = !!value;
		this.publish();
	}

	// 还没开始的篇数：软取消要报的就是它。
	setQueuedRemaining(count) {
		this.queuedRemaining = Math.max(0, Number(count) || 0);
		if (this.operation) this.operation.queuedRemaining = this.queuedRemaining;
		this.publish();
	}

	enableCancel(operation) {
		this.operation = operation;
		if (!this.label) this.label = operation && operation.label ? operation.label : "";
		operation.queuedRemaining = this.queuedRemaining;
		this.statusBarEl.addClass("is-cancellable");
		this.publish();
	}

	// 悬停里的按钮只做一件事：软取消（丢掉还没开始的篇，在跑的那篇跑完并写回）。
	// 强制中止已于 T81-U 删除——在跑的那篇即使真卡住，也是一条全自动的出路：
	// 插件轮询约 10 分钟就放弃并继续下一篇，后端硬超时把停滞任务判失败并全额释放冻结额度，
	// 下一轮恢复看到 failed 即丢弃登记，那篇论文重新可转换。不必让用户自己动手终止。
	requestCancel() {
		const operation = this.operation;
		if (!operation || operation.controller.signal.aborted) return false;
		if (this.queuedRemaining <= 0 || operation.stopAfterCurrent) return false;
		this.plugin.requestStopAfterCurrent(this.operation);
		this.renderStatusBar();
		return true;
	}

	disableCancel() {
		this.operation = null;
		this.statusBarEl.removeClass("is-cancellable");
		this.publish();
	}

	setStage(stage, detail) {
		// 认得的阶段才进流水线权重；导入/删除等复用同一个进度条，它们的阶段名不在表里，
		// phase 置空后进度条不画，只报阶段文字——不假装有可加权的进度。
		const resolved = __recto_hub_progress.resolveBatchProgressStage(stage);
		this.stage = resolved.stage;
		this.detail = String(detail || "");
		this.phase = resolved.phase;
		this.sub = null;
		this.publish();
	}

	// 后端公开状态 + 可选阶段/子进度。缺失进度清除旧快照，解析仅显示已知真实页数。
	setBackendPhase(status, progress, processingStage, workflowStage) {
		const phase = __recto_backend_tasks.normalizeTaskWorkflowStage(workflowStage) || __recto_backend_tasks.resolveBackendProcessingStage(status, processingStage) || __recto_hub_progress.BACKEND_STATUS_PHASES[String(status || "").toLowerCase()];
		if (!phase) return;
		this.sub = null;
		this.phase = phase;
		this.stage = __recto_hub_progress.BATCH_PHASE_LABELS[phase] || this.stage;
		if (progress && Number(progress.total) > 0 && (!progress.phase || progress.phase === phase)) {
			this.sub = { done: Math.max(0, Number(progress.done) || 0), total: Number(progress.total) };
		}
		this.publish();
	}

	setProgress(cur, tot, stage) {
		this.taskDone = !!this.task;
		this.current = cur;
		this.total = tot;
		this.index = Math.min(Math.max(0, tot - 1), cur);
		if (stage === "failed") this.failed++;
		// 阶段判定与 setStage 走同一条 resolveBatchProgressStage：转换流水线的 done / failed 仍
		// 停在「已完成 N 篇」的边界（phase = submit），导入等非流水线阶段则 phase 留空、阶段文字
		// 如实显示，不再被写死成「提交」并画出一个假百分比。
		const resolved = __recto_hub_progress.resolveBatchProgressStage(stage);
		this.phase = resolved.phase;
		this.sub = null;
		this.stage = resolved.stage;
		this.detail = "";
		this.publish();
	}

	log(msg) {
		const safe = __recto_diagnostics.sanitizeLogText(msg);
		this.logs.push(safe);
	}

	stopSpinner() {
		if (this.spinnerTimer) clearInterval(this.spinnerTimer);
		this.spinnerTimer = null;
	}

	setFinished(text, outcome = "") {
		this.operation = null;
		this.stage = String(text || "已完成");
		this.detail = "";
		this.stopSpinner();
		this.statusBarEl.removeClass("is-cancellable");
		this.publish({ finished: true, cancellable: false, stage: this.stage, outcome });
		this.finishTimer = setTimeout(() => {
			if (!this.feedback) this.statusBarEl.remove();
			this.clearPublished();
			if (this.plugin.activeStatusProgress === this) this.plugin.activeStatusProgress = null;
		}, 15000);
		this.finishTimer?.unref?.();
	}

	remove() {
		this.stopSpinner();
		if (this.finishTimer) clearTimeout(this.finishTimer);
		if (!this.feedback) this.statusBarEl.remove();
		this.clearPublished();
		if (this.plugin.activeStatusProgress === this) this.plugin.activeStatusProgress = null;
	}
}

Object.defineProperty(module.exports, "taskWorkflowIdentity", {
	enumerable: true,
	configurable: true,
	get() { return taskWorkflowIdentity; },
});
Object.defineProperty(module.exports, "taskWorkflowMode", {
	enumerable: true,
	configurable: true,
	get() { return taskWorkflowMode; },
});
Object.defineProperty(module.exports, "taskWorkflowPlan", {
	enumerable: true,
	configurable: true,
	get() { return taskWorkflowPlan; },
});
Object.defineProperty(module.exports, "taskWorkflowPhase", {
	enumerable: true,
	configurable: true,
	get() { return taskWorkflowPhase; },
});
Object.defineProperty(module.exports, "taskWorkflowFraction", {
	enumerable: true,
	configurable: true,
	get() { return taskWorkflowFraction; },
});
Object.defineProperty(module.exports, "RectoTaskProgress", {
	enumerable: true,
	configurable: true,
	get() { return RectoTaskProgress; },
});
Object.defineProperty(module.exports, "taskWorkflowLabel", {
	enumerable: true,
	configurable: true,
	get() { return taskWorkflowLabel; },
});
Object.defineProperty(module.exports, "renderTaskWorkflowMeter", {
	enumerable: true,
	configurable: true,
	get() { return renderTaskWorkflowMeter; },
});
Object.defineProperty(module.exports, "RectoTaskFeedback", {
	enumerable: true,
	configurable: true,
	get() { return RectoTaskFeedback; },
});
Object.defineProperty(module.exports, "StatusBarProgress", {
	enumerable: true,
	configurable: true,
	get() { return StatusBarProgress; },
});