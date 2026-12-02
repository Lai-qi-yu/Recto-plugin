"use strict";

// Decision, account, feedback, Zotero, PDF-choice, rename, and note-reference modals

// Extracted from main.js lines 34395-36236.

const __recto_account = require("./account.js");
const __recto_backend_tasks = require("./backend/tasks.js");
const __recto_diagnostics = require("./diagnostics.js");
const __recto_document_metadata = require("./document/metadata.js");
const __recto_hub_model = require("./hub/model.js");
const __recto_library_citations = require("./library/citations.js");
const __recto_library_intake = require("./library/intake.js");
const __recto_library_naming = require("./library/naming.js");
const __recto_runtime = require("./runtime.js");
const __recto_ui_brand = require("./ui/brand.js");
const __recto_ui_i18n = require("./ui/i18n.js");
const __recto_zotero_database = require("./zotero/database.js");
const __recto_zotero_intake = require("./zotero/intake.js");

function refreshRectoModalPreservingInteraction(modal, render) {
	const root = modal && modal.contentEl;
	if (!root) return render();
	const scroll = root.scrollTop;
	const controls = typeof root.querySelectorAll === "function"
		? Array.from(root.querySelectorAll("button, input, textarea, select, [tabindex]")) : [];
	const active = typeof document !== "undefined" ? document.activeElement : null;
	const focusIndex = controls.indexOf(active);
	const inputValue = focusIndex >= 0 && active && /^(INPUT|TEXTAREA)$/i.test(String(active.tagName || "")) ? active.value : null;
	const selectionStart = inputValue !== null && Number.isInteger(active.selectionStart) ? active.selectionStart : null;
	const selectionEnd = inputValue !== null && Number.isInteger(active.selectionEnd) ? active.selectionEnd : null;
	render();
	root.scrollTop = scroll;
	if (focusIndex < 0 || typeof root.querySelectorAll !== "function") return;
	const next = Array.from(root.querySelectorAll("button, input, textarea, select, [tabindex]"))[focusIndex];
	if (!next) return;
	if (inputValue !== null && "value" in next) next.value = inputValue;
	if (typeof next.focus === "function") next.focus();
	if (selectionStart !== null && selectionEnd !== null && typeof next.setSelectionRange === "function") {
		next.setSelectionRange(selectionStart, selectionEnd);
	}
}

// T100：「添加论文」弹窗。输入 → 逐篇进度 → 结果；下方常驻待补队列（打开链接 / 重试 / 移除 / 检查收件箱）。
// T105：Hub 工具栏「添加」展开的快速添加。论文加到 Hub 当前选中的分类；回车开始，进度逐行显示在框内。
// 框关掉不影响后台处理；重新打开时接着显示这一批的进度。
class RectoPaperIntakeQuickAdd {
	constructor(plugin, options = {}) {
		this.plugin = plugin;
		this.getTarget = typeof options.getTarget === "function" ? options.getTarget : () => [];
		this.onRequestClose = typeof options.onRequestClose === "function" ? options.onRequestClose : () => {};
		this.inputText = "";
		this.running = false;
		this.progressRows = [];
		this.error = "";
	}

	render(container) {
		this.el = container;
		container.empty();
		this.labelEl = container.createDiv({ cls: "recto-intake-quick-label" });
		this.renderTarget();
		this.inputEl = container.createEl("textarea", { cls: "recto-intake-quick-input" });
		this.inputEl.rows = 1;
		this.inputEl.placeholder = __recto_ui_i18n.rectoUiText("paperIntake.quickAddPlaceholder");
		this.inputEl.value = this.inputText;
		this.inputEl.readOnly = this.running;
		this.inputEl.setAttribute("aria-label", __recto_ui_i18n.rectoUiText("paperIntake.open"));
		this.inputEl.addEventListener("input", () => { this.inputText = this.inputEl.value; this.error = ""; });
		this.inputEl.addEventListener("keydown", event => {
			if (event.key !== "Enter" || event.shiftKey || event.isComposing) return;
			event.preventDefault();
			void this.submit();
		});
		const footer = container.createDiv({ cls: "recto-intake-quick-footer" });
		if (this.plugin.isPaperIntakeZoteroReady()) {
			const row = footer.createEl("label", { cls: "recto-intake-quick-zotero" });
			const box = row.createEl("input");
			box.type = "checkbox";
			box.checked = this.plugin.settings.paperIntakeDestination === "zotero";
			box.addEventListener("change", () => {
				this.plugin.settings.paperIntakeDestination = box.checked ? "zotero" : "local";
				void this.plugin.save();
			});
			row.createSpan({ text: __recto_ui_i18n.rectoUiText("paperIntake.alsoZotero") });
		}
		// T107：不习惯拖动时从这里选本地 PDF，和拖入走同一条路。
		const pick = footer.createEl("button", { cls: "recto-intake-quick-pick", text: __recto_ui_i18n.rectoUiText("paperIntake.pickPdf") });
		pick.setAttr("type", "button");
		pick.disabled = this.running;
		pick.addEventListener("click", () => { void this.submitFiles(); });
		this.submitEl = footer.createEl("button", { cls: "mod-cta recto-intake-quick-submit", text: __recto_ui_i18n.rectoUiText("paperIntake.add") });
		this.submitEl.setAttr("type", "button");
		this.submitEl.disabled = this.running;
		this.submitEl.addEventListener("click", () => { void this.submit(); });
		this.progressEl = container.createDiv({ cls: "recto-intake-progress" });
		this.renderProgress();
	}

	renderTarget() {
		if (!this.labelEl) return;
		const parts = this.getTarget();
		const target = parts.length ? parts[parts.length - 1] : __recto_ui_i18n.rectoUiText("paperIntake.unfiled");
		this.labelEl.setText(__recto_ui_i18n.rectoUiText("paperIntake.quickAddLabel", { target }));
		this.labelEl.setAttribute("title", parts.length ? parts.join(" / ") : target);
	}

	focus() {
		if (this.inputEl && typeof this.inputEl.focus === "function") this.inputEl.focus();
	}

	async submit() {
		if (this.running) return;
		const rows = __recto_library_intake.parsePaperIntakeInput(this.inputText);
		if (!rows.length) return;
		const parts = this.getTarget();
		const collectionParts = parts.length ? [parts] : [];
		const destination = this.plugin.isPaperIntakeZoteroReady() && this.plugin.settings.paperIntakeDestination === "zotero" ? "zotero" : "local";
		this.running = true;
		this.error = "";
		this.progressRows = rows.map(row => ({ key: __recto_library_intake.paperIntakeRowKey(row), doi: row.doi, title: row.title,
			label: row.doi || (row.arxivId ? `arXiv:${row.arxivId}` : row.url || row.title), state: "queued" }));
		if (this.inputEl) this.inputEl.readOnly = true;
		if (this.submitEl) this.submitEl.disabled = true;
		this.renderProgress();
		try {
			const report = await this.plugin.addPapersFromIntake(rows.map(row => ({ ...row, collectionParts, destination })), {
				onProgress: event => {
					const item = this.progressRows[event.index];
					if (!item) return;
					item.state = event.state;
					if (event.title) item.label = event.title;
					if (event.reason) item.reason = event.reason;
					this.renderProgress();
				},
			});
			if (report) {
				// 记下待补条目的题名与 DOI，之后它被加入时才认得出来。
				const waitingById = new Map(report.waiting.map(item => [item.id, item]));
				const failedKeys = new Set(report.failed.map(item => __recto_library_intake.paperIntakeRowKey(item.row)));
				for (const row of this.progressRows) {
					const item = waitingById.get(row.key);
					if (item) Object.assign(row, { state: "waiting", reason: item.reason, title: item.title, doi: item.doi || row.doi, label: item.title || row.label });
					else if (failedKeys.has(row.key)) row.state = "failed";
				}
				// 待补的已记进左栏「待补 PDF」，留在框里只会被重复提交；只有失败的才留着让用户改。
				if (!report.failed.length) {
					this.inputText = "";
					if (this.inputEl) this.inputEl.value = "";
				}
			}
		} catch (error) {
			this.error = __recto_diagnostics.getUserFacingErrorMessage(error, __recto_ui_i18n.rectoUiText("paperIntake.failed"));
		} finally {
			this.running = false;
			if (this.inputEl) this.inputEl.readOnly = false;
			if (this.submitEl) this.submitEl.disabled = false;
			this.renderProgress();
		}
	}

	async submitFiles() {
		if (this.running) return;
		const picked = await this.plugin.pickExternalPdfFiles();
		if (!picked.length) return;
		const parts = this.getTarget();
		const destination = this.plugin.isPaperIntakeZoteroReady() && this.plugin.settings.paperIntakeDestination === "zotero" ? "zotero" : "local";
		this.running = true;
		this.error = "";
		this.progressRows = [];
		this.renderProgress();
		try {
			const report = await this.plugin.addPaperIntakeFiles(picked, {
				collectionParts: parts.length ? [parts] : [], destination,
				onRows: rows => {
					this.progressRows = rows.map(row => ({ key: row.pendingId, label: row.fileName, state: "queued", isFile: true }));
					this.renderProgress();
				},
				onProgress: event => {
					const item = this.progressRows[event.index];
					if (!item) return;
					item.state = event.state;
					if (event.title) item.label = event.title;
					if (event.reason) item.reason = event.reason;
					this.renderProgress();
				},
			});
			if (report) {
				const waitingById = new Map(report.waiting.map(item => [item.id, item]));
				for (const row of this.progressRows) {
					const item = waitingById.get(row.key);
					if (item) Object.assign(row, { state: "waiting", reason: item.reason, title: item.title, label: item.title || row.label });
				}
				if ((report.notPdf || []).length) this.error = __recto_ui_i18n.rectoUiText("paperIntake.dropNotPdf", { count: report.notPdf.length });
			}
		} catch (error) {
			this.error = __recto_diagnostics.getUserFacingErrorMessage(error, __recto_ui_i18n.rectoUiText("paperIntake.failed"));
		} finally {
			this.running = false;
			this.renderProgress();
		}
	}

	// 待补条目在别处被补齐（中转文件夹、浏览器取件）时，框里对应的行跟着改成「已加入」。
	reconcile() {
		if (this.running || !this.progressRows.length) return;
		this.progressRows = __recto_zotero_intake.reconcilePaperIntakeProgress(this.progressRows, this.plugin.getPaperIntakePending(), this.plugin.folderMap);
		this.renderProgress();
	}

	renderProgress() {
		if (!this.progressEl) return;
		this.progressEl.empty();
		if (this.progressRows.length) {
			const list = this.progressEl.createEl("ul", { cls: "recto-intake-rows" });
			for (const row of this.progressRows) {
				const item = list.createEl("li", { cls: `recto-intake-row is-${row.state}` });
				item.createSpan({ cls: "recto-intake-row-label", text: row.label });
				const stateKey = row.isFile && ["resolving", "ready"].includes(row.state) ? `file_${row.state}` : row.state;
				const state = item.createSpan({ cls: "recto-intake-row-state", text: __recto_ui_i18n.rectoUiText(`paperIntake.state.${stateKey}`) });
				if (row.state === "waiting" && row.reason) state.setAttribute("title", __recto_ui_i18n.rectoUiText(`paperIntake.reason.${row.reason}`));
			}
		}
		if (!this.error) return;
		const box = this.progressEl.createDiv({ cls: "recto-intake-error" });
		__recto_ui_brand.setChromeIcon(box.createSpan({ cls: "rc-icon" }), "triangle-alert");
		box.createSpan({ text: this.error });
	}
}

// T105：Hub 左栏「待补 PDF」对应的主区面板：取件、重试与逐条处理。
class RectoPaperIntakePendingPanel {
	constructor(plugin, options = {}) {
		this.plugin = plugin;
		this.onBack = typeof options.onBack === "function" ? options.onBack : null;
		this.running = false;
		this.busyIds = new Set();
		this.drafts = new Map();
		// T128：只有链接的待补，输入框默认收起；用户点「填写 DOI 或题名」展开的条目记在这里。
		this.editOpen = new Set();
	}

	render(container) {
		this.el = container;
		container.empty();
		const pending = this.plugin.getPaperIntakePending();
		const head = container.createDiv({ cls: "recto-intake-pending-head" });
		if (this.onBack) {
			const back = head.createEl("button", { cls: "recto-intake-icon-button recto-intake-pending-back", attr: { type: "button", "aria-label": __recto_ui_i18n.rectoUiText("paperIntake.back"), title: __recto_ui_i18n.rectoUiText("paperIntake.back") } });
			__recto_ui_brand.setChromeIcon(back, "arrow-left");
			back.addEventListener("click", () => this.onBack());
		}
		head.createDiv({ cls: "recto-intake-pending-title", text: __recto_ui_i18n.rectoUiText("paperIntake.pendingTitle", { count: pending.length }) });
		const actions = head.createDiv({ cls: "recto-intake-pending-actions" });
		const browserFetch = actions.createEl("button", { cls: "mod-cta", text: __recto_ui_i18n.rectoUiText("paperIntake.browserFetch") });
		browserFetch.setAttr("type", "button");
		browserFetch.setAttr("title", __recto_ui_i18n.rectoUiText("paperIntake.browserFetchHint"));
		browserFetch.disabled = this.running;
		browserFetch.addEventListener("click", () => this.runAction(browserFetch, () => this.plugin.fetchPaperIntakeInBrowser()));
		const retryAll = this.iconButton(actions, "refresh-cw", __recto_ui_i18n.rectoUiText("paperIntake.retryAll"));
		retryAll.addEventListener("click", () => this.runAction(retryAll, () => this.plugin.retryPaperIntakePending()));
		const more = this.iconButton(actions, "more-horizontal", __recto_ui_i18n.rectoUiText("paperIntake.more"));
		more.addEventListener("click", event => this.openMoreMenu(event, more));
		const list = container.createEl("ul", { cls: "recto-intake-pending-list" });
		for (const item of pending) this.renderItem(list, item);
	}

	iconButton(parent, icon, label, id = "") {
		const button = parent.createEl("button", { cls: "recto-intake-icon-button", attr: { type: "button", "aria-label": label, title: label } });
		__recto_ui_brand.setChromeIcon(button, icon);
		button.disabled = this.running || (!!id && this.busyIds.has(id));
		return button;
	}

	describeCollection(item) {
		const parts = (item.collectionParts || [])[0] || [];
		return parts.length ? parts[parts.length - 1] : __recto_ui_i18n.rectoUiText("paperIntake.unfiled");
	}

	renderItem(list, item) {
		const row = list.createEl("li", { cls: "recto-intake-pending-row" });
		const copy = row.createDiv({ cls: "recto-intake-pending-copy" });
		// 题名没找到、拖入的 PDF 认不出：没有链接可开，只能原地填题名或 DOI 再查，输入框常驻。
		// T128：只有链接的待补和其他待补一样能浏览器取件、选本地 PDF、重查；输入框退成备用，默认收起，
		// 浏览器取回的文件认不出（rejectedFile）或用户点「填写 DOI 或题名」时才展开。
		const editable = item.reason === "title_unresolved" || !!item.localFile;
		const linkOnly = item.reason === "link_unresolved" && !item.localFile;
		const showEdit = editable || (linkOnly && (!!item.rejectedFile || this.editOpen.has(item.id)));
		if (item.reason !== "title_unresolved") copy.createDiv({ cls: "recto-intake-pending-name", text: item.title || item.doi || item.arxivId });
		// T125：正在浏览器中取件的那几篇，显示取件状态而不是当初进待补的原因（「网站拦截了自动下载」说的是 Recto 自己下载那一次）。
		const fetching = typeof this.plugin.isPaperIntakeFetchingInBrowser === "function" && this.plugin.isPaperIntakeFetchingInBrowser(item);
		const status = fetching ? __recto_ui_i18n.rectoUiText("paperIntake.fetchingInBrowser") : __recto_ui_i18n.rectoUiText(`paperIntake.reason.${item.reason}`);
		const reason = copy.createDiv({ cls: "recto-intake-pending-reason", text: `${status} · ${this.describeCollection(item)}` });
		const hint = fetching ? [__recto_ui_i18n.rectoUiText("paperIntake.fetchingInBrowserHint")]
			: [__recto_ui_i18n.rectoUiText(`paperIntake.action.${item.reason}`), item.incompleteSources.length ? __recto_ui_i18n.rectoUiText("paperIntake.incomplete") : ""].filter(Boolean);
		reason.setAttribute("title", hint.join("\n"));
		// 有展开内容（输入框或未通过核验的文件）的行，右侧按钮贴顶，不悬在中间。
		if (showEdit || item.rejectedFile) row.addClass("has-extra");
		if (item.rejectedFile) {
			const rejectedRow = copy.createDiv({ cls: "recto-intake-pending-rejected" });
			rejectedRow.createSpan({ text: __recto_ui_i18n.rectoUiText("paperIntake.rejectedFile", { file: item.rejectedFile.split(/[\\/]/).pop() }) });
			// 「仍然加入」「丢弃」一起换行，不被拆到两行。
			const rejectedActions = rejectedRow.createDiv({ cls: "recto-intake-pending-rejected-actions" });
			const useButton = rejectedActions.createEl("button", { text: __recto_ui_i18n.rectoUiText("paperIntake.useRejected") });
			useButton.setAttr("type", "button");
			useButton.disabled = this.running || this.busyIds.has(item.id);
			useButton.addEventListener("click", () => this.runAction(useButton, () => this.plugin.usePaperIntakeRejectedFile(item.id), item.id));
			const discardButton = rejectedActions.createEl("button", { text: __recto_ui_i18n.rectoUiText("paperIntake.discardRejected") });
			discardButton.setAttr("type", "button");
			discardButton.disabled = this.running || this.busyIds.has(item.id);
			discardButton.addEventListener("click", () => this.runAction(discardButton, () => this.plugin.discardPaperIntakeRejectedFile(item.id), item.id));
		}
		if (showEdit) this.renderEdit(copy, item);
		const buttons = row.createDiv({ cls: "recto-intake-pending-buttons" });
		if (item.localFile) {
			// T107：拖入的 PDF 已在手，不需要浏览器取件或另选文件；认不出也可以按文件直接加入。
			const asFile = buttons.createEl("button", { cls: "recto-intake-pending-asfile", text: __recto_ui_i18n.rectoUiText("paperIntake.addAsFile") });
			asFile.setAttr("type", "button");
			asFile.setAttr("title", __recto_ui_i18n.rectoUiText("paperIntake.addAsFileHint"));
			asFile.disabled = this.running || this.busyIds.has(item.id);
			asFile.addEventListener("click", () => this.runAction(asFile, () => this.plugin.addPaperIntakeFileAsIs(item.id), item.id));
			const retry = this.iconButton(buttons, "refresh-cw", __recto_ui_i18n.rectoUiText("paperIntake.retry"), item.id);
			retry.addEventListener("click", () => this.runAction(retry, () => this.plugin.retryPaperIntakePending([item.id]), item.id));
		} else if (!editable) {
			// 编辑按钮放最前：右对齐时其余图标与上下行对齐。
			if (linkOnly && !item.rejectedFile) {
				const label = __recto_ui_i18n.rectoUiText(showEdit ? "paperIntake.editClose" : "paperIntake.editOpen");
				const edit = this.iconButton(buttons, "pencil", label, item.id);
				edit.setAttribute("aria-pressed", showEdit ? "true" : "false");
				edit.toggleClass && edit.toggleClass("is-active", showEdit);
				edit.addEventListener("click", () => {
					if (this.editOpen.has(item.id)) this.editOpen.delete(item.id);
					else { this.editOpen.add(item.id); this.focusEditId = item.id; }
					if (this.el) this.render(this.el);
				});
			}
			if (__recto_library_intake.buildPaperIntakeBrowserUrl(item)) {
				const open = this.iconButton(buttons, "external-link", __recto_ui_i18n.rectoUiText("paperIntake.openLink"), item.id);
				open.setAttribute("title", __recto_ui_i18n.rectoUiText("paperIntake.openLinkHint"));
				open.addEventListener("click", () => {
					try { void this.plugin.fetchPaperIntakeInBrowser([item.id]); }
					catch (error) { __recto_ui_i18n.showRectoNotice(__recto_diagnostics.getUserFacingErrorMessage(error, __recto_ui_i18n.rectoUiText("paperIntake.failed")), { tone: "error" }); }
				});
			}
			const attach = this.iconButton(buttons, "file-up", __recto_ui_i18n.rectoUiText("paperIntake.attach"), item.id);
			attach.addEventListener("click", () => this.runAction(attach, () => this.plugin.attachPaperIntakePdf(item.id), item.id));
			const retry = this.iconButton(buttons, "refresh-cw", __recto_ui_i18n.rectoUiText("paperIntake.retry"), item.id);
			retry.addEventListener("click", () => this.runAction(retry, () => this.plugin.retryPaperIntakePending([item.id]), item.id));
		}
		const remove = this.iconButton(buttons, "x", __recto_ui_i18n.rectoUiText("paperIntake.remove"), item.id);
		remove.addEventListener("click", () => this.runAction(remove, () => this.plugin.removePaperIntakePending([item.id]), item.id));
	}

	renderEdit(copy, item) {
		const form = copy.createDiv({ cls: "recto-intake-pending-edit" });
		const input = form.createEl("input", { cls: "recto-intake-pending-input" });
		input.type = "text";
		input.value = this.drafts.has(item.id) ? this.drafts.get(item.id) : item.reason === "title_unresolved" && !item.localFile ? item.title : "";
		input.placeholder = __recto_ui_i18n.rectoUiText("paperIntake.editPlaceholder");
		input.setAttribute("aria-label", __recto_ui_i18n.rectoUiText("paperIntake.editPlaceholder"));
		input.disabled = this.running || this.busyIds.has(item.id);
		input.addEventListener("input", () => this.drafts.set(item.id, input.value));
		if (this.focusEditId === item.id) {
			this.focusEditId = "";
			setTimeout(() => { if (typeof input.focus === "function") input.focus(); }, 0);
		}
		const retry = form.createEl("button", { text: __recto_ui_i18n.rectoUiText("paperIntake.retryEdited") });
		retry.setAttr("type", "button");
		retry.disabled = this.running || this.busyIds.has(item.id);
		const go = () => {
			const text = String(input.value || "").trim();
			if (!text) return;
			this.drafts.delete(item.id);
			this.runAction(retry, () => this.plugin.editPaperIntakePending(item.id, text), item.id);
		};
		retry.addEventListener("click", go);
		input.addEventListener("keydown", event => {
			if (event.key !== "Enter" || event.isComposing) return;
			event.preventDefault();
			go();
		});
	}

	openMoreMenu(event, anchor) {
		const menu = new __recto_runtime.obsidian.Menu();
		menu.addItem(item => item.setTitle(__recto_ui_i18n.rectoUiText("paperIntake.checkInbox")).setIcon("folder-search").onClick(() => this.runAction(null, async () => {
			// T125：已配置的文件夹里没有本批文件而别处有时，也会改到那里。
			await this.plugin.detectPaperIntakeInbox();
			const result = await this.plugin.checkPaperIntakeInbox({ force: true });
			if (result && !result.skipped && !result.matched) __recto_ui_i18n.showRectoNotice(__recto_ui_i18n.rectoUiText("paperIntake.inboxNone"), { tone: "attention" });
		})));
		menu.addItem(item => item.setTitle(__recto_ui_i18n.rectoUiText("paperIntake.cleanInbox")).setIcon("trash-2").onClick(() => this.runAction(null, async () => {
			const result = await this.plugin.cleanPaperIntakeInbox();
			__recto_ui_i18n.showRectoNotice(__recto_ui_i18n.rectoUiText("paperIntake.inboxCleaned", { count: result.cleaned }), { tone: "success" });
		})));
		__recto_hub_model.showHubContextMenu(menu, event && event.detail === 0 ? null : event, anchor);
	}

	async runAction(button, action, id = "") {
		if (this.running) return;
		this.running = true;
		if (id) this.busyIds.add(id);
		if (button) button.disabled = true;
		try { await action(); }
		catch (error) { __recto_ui_i18n.showRectoNotice(__recto_diagnostics.getUserFacingErrorMessage(error, __recto_ui_i18n.rectoUiText("paperIntake.failed")), { tone: "error" }); }
		finally {
			this.running = false;
			if (id) this.busyIds.delete(id);
			if (this.el && this.plugin.getPaperIntakePending().length) this.render(this.el);
		}
	}
}

class RectoDecisionModal extends __recto_runtime.obsidian.Modal {
	constructor(plugin, options, resolve) {
		super(plugin.app);
		this.plugin = plugin;
		this.optionsFactory = typeof options === "function" ? options : () => options || {};
		this.resolve = typeof resolve === "function" ? resolve : () => {};
		this.resolved = false;
	}

	onOpen() {
		this.plugin.trackUiModal?.(this);
		this.options = this.optionsFactory();
		if (this.modalEl && this.modalEl.addClass) {
			this.modalEl.addClass("recto-decision-modal");
			this.modalEl.addClass("recto-ui");
			if (this.options.variant === "batch-confirm") this.modalEl.addClass("recto-batch-confirm-modal");
		}
		if (typeof this.setTitle === "function") this.setTitle(String(this.options.title || __recto_ui_i18n.rectoUiText("dialog.confirm")));
		const { contentEl } = this;
		contentEl.empty();
		contentEl.addClass("recto-ui");
		contentEl.addClass("recto-decision-content");
		if (this.options.intro) contentEl.createEl("p", { cls: "recto-decision-intro", text: String(this.options.intro) });
		const details = Array.isArray(this.options.details) ? this.options.details.filter(Boolean) : [];
		if (details.length) {
			const list = contentEl.createEl("ul", { cls: "recto-decision-list" });
			for (const detail of details) list.createEl("li", { text: String(detail) });
		}
		if (this.options.note) contentEl.createDiv({ cls: "recto-decision-note", text: String(this.options.note) });
		if (this.options.languageChoice) {
			const row = contentEl.createEl("label");
			row.createSpan({ text: __recto_document_metadata.documentLanguageText("语言名称或标准标签", "Language name or standard tag") });
			const input = row.createEl("input", { type: "text" });
			input.value = this.languageInput || "";
			input.placeholder = "en / zh-Hans / zh-Hant / ja";
			input.maxLength = 120;
			input.addEventListener("input", () => { this.languageInput = input.value; __recto_ui_i18n.setRectoInlineFeedback(this, "language", ""); });
			const confirmation = contentEl.createEl("label");
			const check = confirmation.createEl("input", { type: "checkbox" });
			check.checked = this.languageConfirmed === true;
			check.addEventListener("change", () => { this.languageConfirmed = check.checked; __recto_ui_i18n.setRectoInlineFeedback(this, "language", ""); });
			confirmation.createSpan({ text: __recto_document_metadata.documentLanguageText("我确认此名称明确表示所需语言及书写形式", "I confirm this name specifies the intended language and writing form") });
		}
		__recto_ui_i18n.bindRectoInlineFeedback(this, "language", contentEl);
		const actions = contentEl.createDiv({ cls: "recto-decision-actions" });
		let preferred = null;
		let firstSafe = null;
		let firstAny = null;
		for (const action of this.options.actions || []) {
			const button = actions.createEl("button", {
				text: String(action.label || __recto_ui_i18n.rectoUiText("dialog.continue")),
				cls: action.cta ? "mod-cta" : (action.warning ? "mod-warning" : ""),
			});
			button.setAttr("type", "button");
			button.addEventListener("click", () => this.finish(action.value));
			if (!firstAny) firstAny = button;
			if (!firstSafe && !action.warning) firstSafe = button;
			if (!preferred && action.defaultFocus) preferred = button;
		}
		// 原来建完按钮就结束，弹窗打开时没有任何焦点，键盘用户要按好几下 Tab 才够得到动作。
		// 默认落在**第一个非危险动作**上（现有十处动作组的第一项都是「取消 / 暂不启用 / 跳过此版本」
		// 这类安全项），绝不自动聚焦 warning 按钮——那等于把删除放在回车底下。
		// 需要落在别的项上时由调用方标 `defaultFocus: true`（如「保留现有记录」）。
		const focusTarget = preferred || firstSafe || firstAny;
		if (!this.isUiRefreshing && focusTarget && typeof focusTarget.focus === "function") focusTarget.focus();
	}
	refreshUiLanguage() {
		this.isUiRefreshing = true;
		try { refreshRectoModalPreservingInteraction(this, () => this.onOpen()); }
		finally { this.isUiRefreshing = false; }
	}

	finish(value) {
		if (this.resolved) return;
		if (value === true && this.options.languageChoice) {
			const language = this.languageConfirmed && __recto_document_metadata.confirmedDocumentLanguage(this.languageInput);
			if (!language || language.id === "zh") {
				__recto_ui_i18n.setRectoInlineFeedback(this, "language", __recto_ui_i18n.rectoUiText("notice.languageInvalid"));
				return;
			}
			value = { language };
		}
		this.resolved = true;
		this.resolve(value);
		this.close();
	}

	onClose() {
		this.plugin.untrackUiModal?.(this);
		if (!this.resolved) {
			this.resolved = true;
			this.resolve(null);
		}
		this.contentEl.empty();
	}
}

// T85-E：反馈主阵地完整留在插件内。Hub 顶栏不加第三个图标；设置页是主入口，
// 账号弹窗底部是弱入口。表单与 QQ 同一页；快速开始不进本弹窗，由 T85 仅在初次安装触发。
class RectoHelpFeedbackModal extends __recto_runtime.obsidian.Modal {
	constructor(plugin) {
		super(plugin.app);
		this.plugin = plugin;
		this.closed = false;
		this.submitting = false;
		this.category = "issue";
		this.viewVersion = 0;
	}

	onOpen() {
		this.plugin.trackUiModal?.(this);
		this.closed = false;
		if (this.modalEl && this.modalEl.addClass) {
			this.modalEl.addClass("recto-help-modal");
			this.modalEl.addClass("recto-ui");
		}
		if (typeof this.setTitle === "function") this.setTitle(__recto_ui_i18n.rectoUiText("settings.feedback"));
		if (this.titleEl && this.titleEl.createSpan) {
			this.titleEl.addClass("recto-help-heading");
			const mark = this.titleEl.createSpan({ cls: "recto-help-heading-mark" });
			mark.innerHTML = __recto_ui_brand.RECTO_MARK_MARKUP;
			if (this.titleEl.prepend) this.titleEl.prepend(mark);
		}
		this.render();
	}
	refreshUiLanguage() {
		const message = this.contentEl.querySelector("textarea");
		const draft = message ? message.value : "";
		this.isUiRefreshing = true;
		try {
			refreshRectoModalPreservingInteraction(this, () => {
				if (typeof this.setTitle === "function") this.setTitle(__recto_ui_i18n.rectoUiText("settings.feedback"));
				if (this.titleEl && this.titleEl.createSpan) {
					const mark = this.titleEl.createSpan({ cls: "recto-help-heading-mark" });
					mark.innerHTML = __recto_ui_brand.RECTO_MARK_MARKUP;
					if (this.titleEl.prepend) this.titleEl.prepend(mark);
				}
				this.render();
			});
		} finally {
			this.isUiRefreshing = false;
		}
		const next = this.contentEl.querySelector("textarea");
		if (next) next.value = draft;
	}

	render() {
		this.viewVersion += 1;
		const { contentEl } = this;
		contentEl.empty();
		contentEl.addClass("recto-ui");
		contentEl.addClass("recto-help-content");
		const signedIn = this.plugin.hasBackendAccountSession();
		if (signedIn) this.renderForm(contentEl);
		else {
			this.renderSignedOut(contentEl);
			this.renderContact(contentEl);
		}
	}

	renderSignedOut(parent) {
		const box = parent.createDiv({ cls: "recto-help-signed-out" });
		const login = box.createEl("button", { text: __recto_ui_i18n.rectoUiText("feedback.signIn"), cls: "mod-cta" });
		login.setAttr("type", "button");
		login.addEventListener("click", () => {
			this.close();
			this.plugin.openAccountModal();
		});
	}

	renderContact(parent) {
		const row = parent.createDiv({ cls: "recto-help-contact" });
		row.createSpan({ cls: "recto-help-contact-label", text: __recto_ui_i18n.rectoUiText("feedback.contact") });
		row.createSpan({ cls: "recto-help-contact-number", text: `QQ ${__recto_ui_brand.RECTO_SUPPORT_QQ}` });
		const copyButton = row.createEl("button", { text: __recto_ui_i18n.rectoUiText("hub.copy") });
		copyButton.setAttr("type", "button");
		copyButton.addEventListener("click", () => void this.copySupportQq());
	}

	async copySupportQq() {
		if (!__recto_ui_brand.RECTO_SUPPORT_QQ) return;
		try {
			if (typeof navigator === "undefined" || !navigator.clipboard || !navigator.clipboard.writeText) {
				throw new Error("clipboard unavailable");
			}
			await navigator.clipboard.writeText(__recto_ui_brand.RECTO_SUPPORT_QQ);
			__recto_ui_i18n.showRectoNotice(__recto_ui_i18n.rectoUiText("feedback.qqCopied"), { tone: "success", brief: true });
		} catch {
			__recto_ui_i18n.showRectoNotice(__recto_ui_i18n.rectoUiText("feedback.qqCopyFailed", { qq: __recto_ui_brand.RECTO_SUPPORT_QQ }), { tone: "error" });
		}
	}

	renderForm(parent) {
		const form = parent.createDiv({ cls: "recto-help-form" });
		const types = form.createDiv({
			cls: "recto-help-types",
			attr: { role: "radiogroup", "aria-label": __recto_ui_i18n.rectoUiText("feedback.type") },
		});
		const typeButtons = [];
		for (const option of [
			{ value: "issue", label: __recto_ui_i18n.rectoUiText("feedback.issue") },
			{ value: "feature", label: __recto_ui_i18n.rectoUiText("feedback.feature") },
			{ value: "other", label: __recto_ui_i18n.rectoUiText("feedback.other") },
		]) {
			const active = option.value === this.category;
			const button = types.createEl("button", {
				cls: `recto-help-type${active ? " is-active" : ""}`,
				text: option.label,
			});
			button.setAttr("type", "button");
			button.setAttr("role", "radio");
			button.setAttr("aria-checked", active ? "true" : "false");
			button.addEventListener("click", () => {
				if (this.submitting || this.category === option.value) return;
				this.category = option.value;
				for (const item of typeButtons) {
					const on = item.dataset.helpType === this.category;
					item.toggleClass("is-active", on);
					item.setAttr("aria-checked", on ? "true" : "false");
				}
			});
			button.dataset.helpType = option.value;
			typeButtons.push(button);
		}

		const message = form.createEl("textarea");
		message.setAttr("rows", "9");
		message.setAttr("maxlength", "2000");
		message.setAttr("placeholder", __recto_ui_i18n.rectoUiText("feedback.placeholder"));

		const status = form.createDiv({ cls: "recto-help-form-status", attr: { "aria-live": "polite" } });
		const footer = form.createDiv({ cls: "recto-help-form-footer" });
		this.renderContact(footer);
		const submit = footer.createEl("button", { text: __recto_ui_i18n.rectoUiText("feedback.submit"), cls: "mod-cta" });
		submit.setAttr("type", "button");
		const version = this.viewVersion;
		submit.addEventListener("click", async () => {
			if (this.submitting) return;
			const text = String(message.value || "").trim();
			if (text.length < 5) {
				status.setText(__recto_ui_i18n.rectoUiText("feedback.formTooShort"));
				status.removeClass("is-success");
				status.addClass("is-error");
				return;
			}
			this.submitting = true;
			submit.disabled = true;
			submit.setText(__recto_ui_i18n.rectoUiText("feedback.submitting"));
			status.setText("");
			status.removeClass("is-error");
			status.removeClass("is-success");
			try {
				await this.plugin.submitFeedback({ category: this.category, message: text });
				if (this.closed || this.viewVersion !== version) return;
				message.value = "";
				status.setText(__recto_ui_i18n.rectoUiText("feedback.formSuccess"));
				status.addClass("is-success");
			} catch (error) {
				if (this.closed || this.viewVersion !== version) return;
				status.setText(__recto_diagnostics.getUserFacingErrorMessage(error, __recto_ui_i18n.rectoUiText("feedback.formFailed")));
				status.addClass("is-error");
			} finally {
				this.submitting = false;
				if (!this.closed && this.viewVersion === version) {
					submit.disabled = false;
					submit.setText(__recto_ui_i18n.rectoUiText("feedback.submit"));
				}
			}
		});
		if (!this.isUiRefreshing && typeof message.focus === "function") message.focus();
	}

	onClose() {
		this.plugin.untrackUiModal?.(this);
		this.closed = true;
		this.contentEl.empty();
	}
}

// T59：账号、额度、套餐与订单从设置页整体搬到这个弹窗。命令、Hub 额度徽章与设置页入口
// 唤起的都是同一个类。
// T71：未登录侧不再有任何认证输入框——登录、注册、找回密码全部搬到浏览器里的账号网页，
// 密码与一次性凭据自始至终不进插件。
class RectoAccountModal extends __recto_runtime.obsidian.Modal {
	constructor(plugin, options = {}) {
		super(plugin.app);
		this.plugin = plugin;
		this.onChange = typeof options.onChange === "function" ? options.onChange : null;
		// T85-R：引导把自己收起来之后靠这个回调回来（方案 A）。只响一次，之后置空。
		this.onCloseHook = typeof options.onClose === "function" ? options.onClose : null;
		this.loginTimer = null;
		this.loginAttempt = 0;
		this.loginBlocked = false;
		this.loginNote = "";
		this.unsubscribeBrowserLogin = null;
		this.loginPolling = false;
		this.busy = false;
		this.pendingLabel = "";
		this.closed = false;
		// 「从未取过套餐」与「真的取失败了」是两种处境，此前都画成「套餐读取失败」。
		// backendPlansCache 默认就是 []，空数组本身分不出这两者，只能另记一位。
		this.plansLoading = false;
		this.plansFailed = false;
		// 下过单就留一行常驻提示。Notice 5 秒就没了，而弹窗此刻还开着——原来那句
		//「付款完成后重新打开这个面板」说完就消失，之后界面上再无任何线索。
		this.checkoutStarted = false;
		this.checkoutPaid = false;
		this.checkoutSnapshot = null;
		this.checkoutTimer = null;
		this.checkoutAttempt = 0;
		this.checkoutPolling = false;
	}

	onOpen() {
		this.plugin.trackUiModal?.(this);
		if (this.modalEl && this.modalEl.addClass) {
			this.modalEl.addClass("recto-account-modal");
			// 品牌 token 挂到弹窗根上而不是 contentEl 上：标题栏是 contentEl 的兄弟，
			// 只挂 contentEl 的话标题里的图标解析不到 --rc-accent，会退化成标题文字色（T82-A-T）。
			this.modalEl.addClass("recto-ui");
		}
		// Obsidian 官方的标题栏惯例，取代自绘标题（T59 遗留、T71 收口）。
		if (typeof this.setTitle === "function") this.setTitle(__recto_ui_i18n.rectoUiText("account.modalTitle"));
		// setTitle 只吃字符串，品牌图标只能事后塞进 titleEl 行首（T82-A-A-R）。
		if (this.titleEl && this.titleEl.createSpan) {
			this.titleEl.addClass("recto-account-heading");
			const mark = this.titleEl.createSpan({ cls: "recto-account-heading-mark" });
			mark.innerHTML = __recto_ui_brand.RECTO_MARK_MARKUP;
			if (this.titleEl.prepend) this.titleEl.prepend(mark);
		}
		// 深链回跳可能发生在弹窗关着的时候，也可能在它开着的时候；两种都要能把界面刷到位。
		this.unsubscribeBrowserLogin = this.plugin.onBrowserLoginChanged(() => {
			if (this.closed) return;
			this.render();
			// T85-R：回跳时 Obsidian 的 protocolHandler.dispatch 会**无条件**执行
			// getFocusedContainer().focus()（返回 rootSplit），把焦点从这个弹窗交给编辑器；
			// 它发生在插件 handler 之前，所以这里抢得回来。notifyBrowserLoginChanged 的
			// 写者只有 handleBrowserLoginCallback 一处，这个回调等价于「深链刚回来」，
			// 不会在别的时机误抢用户正在别处的输入焦点。
			this.focusSelf();
		});
		this.render();
		if (this.plugin.hasBackendAccountSession()) void this.refreshAccountQuietly();
	}
	refreshUiLanguage() {
		refreshRectoModalPreservingInteraction(this, () => {
			if (typeof this.setTitle === "function") this.setTitle(__recto_ui_i18n.rectoUiText("account.modalTitle"));
			if (this.titleEl && this.titleEl.createSpan) {
				const mark = this.titleEl.createSpan({ cls: "recto-account-heading-mark" });
				mark.innerHTML = __recto_ui_brand.RECTO_MARK_MARKUP;
				if (this.titleEl.prepend) this.titleEl.prepend(mark);
			}
			this.render();
		});
	}

	onClose() {
		this.plugin.untrackUiModal?.(this);
		// 先置 closed 再停表：网络请求的续段可能晚于关闭才回来，不能让它把界面重画、把轮询重开。
		this.closed = true;
		this.stopBrowserLoginPolling();
		this.stopCheckoutBillingPolling();
		if (this.unsubscribeBrowserLogin) this.unsubscribeBrowserLogin();
		this.unsubscribeBrowserLogin = null;
		this.contentEl.empty();
		const hook = this.onCloseHook;
		this.onCloseHook = null;
		if (hook) {
			try {
				hook();
			} catch (error) {
				console.warn("Recto: account modal close hook failed", __recto_diagnostics.getSanitizedErrorMessage(error));
			}
		}
	}

	// 只在深链回跳后调用，见 onOpen 里那条订阅。
	focusSelf() {
		const host = this.modalEl || this.contentEl;
		if (!host || typeof host.querySelector !== "function") return;
		const target = host.querySelector("button.mod-cta") || host.querySelector("button");
		if (target && typeof target.focus === "function") target.focus();
	}

	notifyChanged() {
		if (this.onChange) this.onChange();
		if (this.plugin.refreshAccountDependentViews) this.plugin.refreshAccountDependentViews();
	}

	// 打开弹窗时静默对一次额度与套餐：不弹 Notice，失败只记错误行，不打断用户。
	// T82-A-A 去掉了「刷新」「刷新套餐」两个按钮——打开面板本身就是那个刷新动作，
	// 用户不该为了看到最新数字先去点一个按钮。
	async refreshAccountQuietly() {
		// 先重画一次进「正在读取」：这一趟最长 30 秒，中间画成「读取失败」是撒谎。
		this.plansLoading = true;
		this.plansFailed = false;
		if (!this.closed) this.render();
		try {
			await this.plugin.refreshBackendBilling({ timeout: 30000 });
		} catch (error) {
			this.plansFailed = true;
			this.plugin.settings.backendLastError = __recto_diagnostics.getUserFacingErrorMessage(error, __recto_ui_i18n.rectoUiText("account.refreshFailed"));
			await this.plugin.save();
		} finally {
			this.plansLoading = false;
		}
		if (this.closed) return;
		this.notifyChanged();
		this.render();
	}

	// action 返回 false 表示「没真正发生」（例如已有任务在跑导致下单被拒），此时不报成功。
	// 请求期间先重画一次：按钮进入「处理中…」并全部禁用，否则 30 秒超时里界面毫无反应，用户会反复点。
	async runAction(label, action, successMessage) {
		if (this.busy) return false;
		this.busy = true;
		this.pendingLabel = label;
		this.render();
		try {
			const done = await action() !== false;
			if (done && this.plugin.settings.backendLastError) {
				this.plugin.settings.backendLastError = "";
				await this.plugin.save();
			}
			if (successMessage && done && successMessage === __recto_ui_i18n.rectoUiText("account.verificationRequested")) __recto_ui_i18n.showRectoNotice(successMessage, { tone: "success" });
			this.notifyChanged();
			return done;
		} catch (error) {
			this.plugin.settings.backendLastError = __recto_diagnostics.getUserFacingErrorMessage(error, __recto_ui_i18n.rectoUiText("account.operationPending", { label }));
			await this.plugin.save();
			if (this.closed) __recto_ui_i18n.showRectoNotice(this.plugin.settings.backendLastError, { tone: "error" });
			return false;
		} finally {
			this.busy = false;
			this.pendingLabel = "";
			this.render();
		}
	}

	render() {
		if (this.closed) return;
		const { contentEl } = this;
		contentEl.empty();
		contentEl.addClass("recto-ui");
		const view = __recto_account.describeBackendAccountView(this.plugin.settings);
		// 弹窗标题栏已经写着「Recto 账号与额度」，这里不再重复一遍品牌字标；
		// 邮箱挪到底部与「退出登录」同排——它们本来就是一组。
		// 会话过期的账号画成登录侧：登录侧才有「在浏览器中登录」这个唯一的出路，
		// 画成已登录只会摆出一屏点了就 401 的按钮。凭据不在这里清（那归后端 401）。
		const signedIn = view.loggedIn && !view.sessionExpired;
		if (signedIn) this.renderSignedIn(contentEl, view);
		else this.renderSignedOut(contentEl, view);
		// T87-1-A：已登录侧「问题反馈」并进页脚左端；未登录侧没有页脚，保持底部原位。
		if (!signedIn) {
			const support = contentEl.createEl("button", {
				cls: "recto-account-support-link",
				text: __recto_ui_i18n.rectoUiText("settings.feedback"),
			});
			support.setAttr("type", "button");
			support.addEventListener("click", () => this.plugin.openHelpFeedbackModal());
		}
		this.syncBrowserLoginPolling(view);
		this.syncCheckoutBillingPolling();
	}

	createButton(container, label, handler, cls = "", options = {}) {
		const pending = this.pendingLabel === label;
		const button = container.createEl("button", { text: pending ? `${label}…` : label, cls });
		button.setAttr("type", "button");
		if (this.busy && !options.independent) button.disabled = true;
		if (pending) button.addClass("is-pending");
		button.addEventListener("click", handler);
		return button;
	}

	async copyAccountText(text, successMessage, failureMessage) {
		const locks = this.plugin.hubContextActionLocks ||= new Set();
		if (this.clipboardActionRunning || locks.has("clipboard")) return;
		locks.add("clipboard");
		this.clipboardActionRunning = true;
		try {
			if (typeof navigator === "undefined" || !navigator.clipboard?.writeText) throw new Error("clipboard-unavailable");
			await navigator.clipboard.writeText(text);
			__recto_ui_i18n.showRectoNotice(successMessage, { tone: "success" });
		} catch { __recto_ui_i18n.showRectoNotice(failureMessage, { tone: "attention" }); }
		finally { this.clipboardActionRunning = false; locks.delete("clipboard"); }
	}

	// 服务端返回的错误贴在操作区上方，不再丢到弹窗最底部。
	renderActionError(container, view) {
		if (!view.lastError) return;
		container.createDiv({ cls: "recto-account-error", text: view.lastError });
	}

	// T71：未登录侧只剩一个「在浏览器中登录」入口。这里没有任何输入框——
	// 登录、注册、找回密码全在浏览器的账号网页上完成，密码与一次性凭据从不进插件。
	renderSignedOut(container, view) {
		const waiting = this.describeBrowserLoginWaiting();
		const box = container.createDiv({ cls: `recto-account-browser${waiting.active ? " is-waiting" : ""}` });
		const intro = box.createDiv({ cls: "recto-account-browser-intro" });
		// 全中文界面里不留英文 kicker（品牌字 Recto 除外，它是名字不是文案）。
		intro.createDiv({ cls: "recto-account-kicker", text: __recto_ui_i18n.rectoUiText("account.browserAccountTitle") });
		intro.createEl("h3", {
			cls: "recto-account-browser-title",
			text: __recto_ui_i18n.rectoUiText(waiting.active ? "account.browserReturn" : "account.browserIntro"),
		});
		// 等待态只留一行状态（带脉冲点），不再重复「正在等待浏览器」的说明段与页脚（T110）。
		if (waiting.active) {
			const status = intro.createDiv({ cls: "recto-account-browser-status" });
			status.createSpan({ cls: "recto-account-browser-pulse" });
			status.createSpan({ text: __recto_ui_i18n.rectoUiText("account.browserWaiting") });
		} else {
			intro.createDiv({ cls: "recto-account-browser-copy", text: __recto_ui_i18n.rectoUiText("account.browserDesc") });
		}
		const folio = box.createDiv({ cls: "recto-account-folio", attr: { "aria-hidden": "true" } });
		const source = folio.createDiv({ cls: "recto-account-folio-page is-source" });
		source.createSpan({ text: "SOURCE" });
		source.createDiv({ cls: "recto-account-folio-line is-long" });
		source.createDiv({ cls: "recto-account-folio-line" });
		source.createDiv({ cls: "recto-account-folio-mark" });
		const sense = folio.createDiv({ cls: "recto-account-folio-page is-sense" });
		sense.createSpan({ text: "SENSE" });
		sense.createDiv({ cls: "recto-account-folio-line is-long" });
		sense.createDiv({ cls: "recto-account-folio-line" });
		sense.createDiv({ cls: "recto-account-folio-mark" });
		// 过期与从没登录过长得一样，不说一句用户会以为自己被莫名其妙登出了。
		if (view.sessionExpired) {
			box.createDiv({ cls: "recto-account-hint", text: __recto_ui_i18n.rectoUiText("account.sessionExpiredDesc") });
		}
		this.renderActionError(box, view);
		const actions = box.createDiv({ cls: "recto-account-actions" });
		this.createButton(actions, __recto_ui_i18n.rectoUiText(waiting.active ? "account.reopenLogin" : "account.loginInBrowser"), () => {
			void this.runAction(__recto_ui_i18n.rectoUiText(waiting.active ? "account.reopenLogin" : "account.loginInBrowser"), async () => {
				const handoff = await this.plugin.startBackendBrowserLogin({ timeout: 30000 });
				this.plugin.openExternalUrl(handoff.loginUrl);
				this.loginAttempt = 0;
				this.loginBlocked = false;
				this.loginNote = "";
			});
		}, "mod-cta");
		if (waiting.active) {
			// 等待态的兜底操作（手动接管、复制链接、取消）降为一组文字链接，只留一个主按钮（T110）。
			// DOM 上排在主按钮之后，打开面板时焦点落在主按钮；视觉上由 CSS order 摆到左侧。
			const fallbacks = actions.createDiv({ cls: "recto-account-quiet-actions" });
			// 深链没注册（Linux、便携安装、沙盒）时，用户手点这个也能把登录接管过来。
			this.createButton(fallbacks, __recto_ui_i18n.rectoUiText("account.browserLoggedIn"), () => {
				// 手动检查同时解封轮询：网络恢复后不该还要用户关掉弹窗重开。
				this.loginAttempt = 0;
				this.loginBlocked = false;
				void this.runAction(__recto_ui_i18n.rectoUiText("account.checkLogin"), async () => {
					const result = await this.plugin.pollBackendBrowserLogin({ timeout: 30000 });
					if (result.status === "approved") {
						this.loginNote = "";
						this.plugin.announceRectoLogin();
						// 与自动轮询 / 深链两条 approved 同一条规矩：登录成功后必须取一次套餐。
						// runAction 收尾只 render()，不走 refreshAccountQuietly；不在这里取，
						// 套餐仍是 []，界面会永远停在「正在读取套餐…」，若打开时已经因过期
						// 401 把 plansFailed 置过位，还会退回「套餐读取失败」。
						void this.refreshAccountQuietly();
						return true;
					}
					this.loginNote = __recto_ui_i18n.rectoUiText(__recto_ui_brand.BROWSER_LOGIN_STATUS_NOTES[result.status] || "account.loginNotFinished");
					if (result.status === "expired" || result.status === "consumed") this.plugin.clearPendingBrowserLogin();
					return false;
				});
			});
			if (waiting.loginUrl) {
				// 浏览器打不开时的最后一条路：把地址复制到别的设备上打开，轮询照样能接管。
				this.createButton(fallbacks, __recto_ui_i18n.rectoUiText("account.copyLoginLink"), () =>
					this.copyAccountText(waiting.loginUrl, __recto_ui_i18n.rectoUiText("account.loginLinkCopied"), __recto_ui_i18n.rectoUiText("account.loginLinkCopyFailed")), "", { independent: true });
			}
			this.createButton(fallbacks, __recto_ui_i18n.rectoUiText("account.cancel"), () => {
				this.plugin.clearPendingBrowserLogin();
				this.loginAttempt = 0;
				this.loginBlocked = false;
				this.loginNote = "";
				this.render();
			});
		}
		if (this.loginNote) box.createDiv({ cls: "recto-account-hint", text: this.loginNote });
	}

	describeBrowserLoginWaiting() {
		const handoff = this.plugin.pendingAuthHandoff;
		return {
			active: !!(handoff && handoff.handoffId),
			loginUrl: String((handoff && handoff.loginUrl) || ""),
		};
	}

	syncBrowserLoginPolling(view) {
		// 轮询一旦因失败停下，就不许被下一次 render 悄悄重启——否则「失败不重试」是假的。
		if (this.loginBlocked) {
			this.stopBrowserLoginPolling();
			return;
		}
		const handoff = this.plugin.pendingAuthHandoff;
		if (__recto_account.decideBrowserLoginPoll(view, handoff, this.loginAttempt).poll) this.startBrowserLoginPolling();
		else this.stopBrowserLoginPolling();
	}

	startBrowserLoginPolling() {
		if (this.loginTimer) return;
		this.loginTimer = setInterval(() => { void this.pollBrowserLoginOnce(); }, __recto_ui_brand.BROWSER_LOGIN_POLL_INTERVAL_MS);
	}

	stopBrowserLoginPolling() {
		if (this.loginTimer) clearInterval(this.loginTimer);
		this.loginTimer = null;
	}

	async pollBrowserLoginOnce() {
		if (this.busy) return;
		// `busy` 是弹窗动作的忙碌位，轮询自己从不设它——2 秒一跳、单次最长 30 秒，
		// 不另记一位就必然叠出十几个在途请求。
		if (this.loginPolling) return;
		if (this.closed || this.plugin.isUnloading) {
			this.stopBrowserLoginPolling();
			return;
		}
		const decision = __recto_account.decideBrowserLoginPoll(
			__recto_account.describeBackendAccountView(this.plugin.settings),
			this.plugin.pendingAuthHandoff,
			this.loginAttempt,
		);
		if (!decision.poll) {
			this.stopBrowserLoginPolling();
			if (decision.reason === "timeout" || decision.reason === "expired") {
				this.loginNote = __recto_ui_i18n.rectoUiText("account.loginTimeout");
				this.plugin.clearPendingBrowserLogin();
				this.render();
			}
			return;
		}
		this.loginAttempt += 1;
		this.loginPolling = true;
		try {
			const result = await this.plugin.pollBackendBrowserLogin({ timeout: 30000 });
			if (result.status === "approved") {
				this.stopBrowserLoginPolling();
				this.loginNote = "";
				this.plugin.announceRectoLogin();
				// 登录成功后必须取一次套餐与额度：整条取数链路只有 refreshBackendBilling 一个入口，
				// 而它原来只在「打开面板时已登录」那一种情形下跑过。先开面板再去浏览器登录的新用户
				// 走的正是这条路，回来时套餐一次都没取过，界面却说「套餐读取失败」。
				// refreshAccountQuietly 自带 notifyChanged + render，这里不必再画一次。
				void this.refreshAccountQuietly();
				return;
			}
			if (result.status === "expired" || result.status === "consumed") {
				this.stopBrowserLoginPolling();
				this.plugin.clearPendingBrowserLogin();
				this.loginNote = __recto_ui_i18n.rectoUiText(__recto_ui_brand.BROWSER_LOGIN_STATUS_NOTES[result.status]);
				this.render();
			}
		} catch (error) {
			// 与订单轮询同一条规矩：失败不重试，停表 + 留一行说明，交回手动按钮。
			this.stopBrowserLoginPolling();
			this.loginBlocked = true;
			this.plugin.settings.backendLastError = __recto_diagnostics.getUserFacingErrorMessage(error, __recto_ui_i18n.rectoUiText("account.loginFailed"));
			await this.plugin.save();
			this.loginNote = __recto_ui_i18n.rectoUiText("account.loginAutoCheckFailed");
			this.render();
		} finally {
			this.loginPolling = false;
		}
	}

	syncCheckoutBillingPolling() {
		if (this.checkoutPaid) {
			this.stopCheckoutBillingPolling();
			return;
		}
		if (__recto_account.decideCheckoutBillingPoll(this.checkoutStarted, this.checkoutAttempt).poll) {
			this.startCheckoutBillingPolling();
		} else {
			this.stopCheckoutBillingPolling();
		}
	}

	startCheckoutBillingPolling() {
		if (this.checkoutTimer) return;
		this.checkoutTimer = setInterval(() => { void this.pollCheckoutBillingOnce(); }, __recto_ui_brand.CHECKOUT_BILLING_POLL_INTERVAL_MS);
	}

	stopCheckoutBillingPolling() {
		if (this.checkoutTimer) clearInterval(this.checkoutTimer);
		this.checkoutTimer = null;
	}

	async pollCheckoutBillingOnce() {
		if (this.busy || this.checkoutPolling || this.closed || this.plugin.isUnloading || this.checkoutPaid) return;
		const decision = __recto_account.decideCheckoutBillingPoll(this.checkoutStarted, this.checkoutAttempt);
		if (!decision.poll) {
			this.stopCheckoutBillingPolling();
			if (decision.reason === "timeout") this.render();
			return;
		}
		this.checkoutAttempt += 1;
		this.checkoutPolling = true;
		try {
			// 不走 refreshAccountQuietly：它会把面板闪成「正在读取套餐」。
			await this.plugin.refreshBackendBilling({ timeout: 30000 });
			if (this.closed) return;
			if (__recto_account.checkoutBillingChanged(this.checkoutSnapshot, __recto_account.snapshotCheckoutBilling(this.plugin.settings))) {
				this.checkoutPaid = true;
				this.stopCheckoutBillingPolling();
				this.notifyChanged();
				this.render();
			}
		} catch {
			// 付款可能要好几分钟，一次网络抖动不该停表。打满次数再停。
		} finally {
			this.checkoutPolling = false;
		}
	}

	renderSignedIn(container, view) {
		// T87-1-A：额度制余额不包卡片盒（整页去盒中盒），返回的宿主承接其后的验证行与错误行。
		const creditHost = this.renderCreditPackBalance(container, view);
		if (!view.emailVerified) {
			const row = creditHost.createDiv({ cls: "recto-account-verify-row" });
			row.createSpan({ cls: "recto-account-hint", text: __recto_ui_i18n.rectoUiText("account.emailUnverified") });
			this.createButton(row, __recto_ui_i18n.rectoUiText("account.sendVerification"), () => {
				void this.runAction(__recto_ui_i18n.rectoUiText("account.sendVerification"), async () => {
					await this.plugin.requestBackendEmailVerification(view.email, { timeout: 30000 });
				}, __recto_ui_i18n.rectoUiText("account.verificationRequested"));
			});
		}
		this.renderActionError(creditHost, view);
		this.renderPlans(container, view);
		// T87-1-A：页脚一行——左「问题反馈」、中邀请码、右退出登录（原页脚与底部反馈行
		// 两行并一行；邮箱显示六轮拍板删掉——用户自己知道账号，右格不再挤）；权益仍只挂复制按钮 title。
		const footer = container.createDiv({ cls: "recto-account-footer" });
		const supportHost = footer.createDiv({ cls: "recto-account-footer-meta" });
		const support = supportHost.createEl("button", { cls: "recto-account-support-link", text: __recto_ui_i18n.rectoUiText("settings.feedback") });
		support.setAttr("type", "button");
		support.addEventListener("click", () => this.plugin.openHelpFeedbackModal());
		// T123：邀请码从页脚中格搬到余额条右上角的邀请角标里，页脚只剩左右两格。
		const logout = footer.createDiv({ cls: "recto-account-footer-end" });
		this.createButton(logout, __recto_ui_i18n.rectoUiText("account.signOut"), () => {
			void this.runAction(__recto_ui_i18n.rectoUiText("account.signOut"), async () => {
				await this.plugin.logoutBackendAccount({ timeout: 30000 });
				this.loginAttempt = 0;
				this.loginNote = "";
			}, __recto_ui_i18n.rectoUiText("account.signedOutNotice"));
		});
	}

	// T87-1-A：额度制余额直接排在页面上——「可用翻译页 ?」后面直接跟大数字
	// （一行，2026-09-03 拍板），不包卡片盒、不加内边框。
	// 冻结格已删除：预扣只体现在可用页数下降，失败退回时数字自然回升。
	// 说明（卖点 + 计价规则）全部收进标签旁「?」的悬浮（三轮拍板），页面不留说明行。
	// T109（2026-11-20 用户选定方案 A）：余额做成淡染信息条——左边标签 + 大数字。
	// 「长期有效，可叠加」用户看过后删掉（同日），卖点与计价规则只在「?」悬浮里。
	// T123 第二轮（2026-11-21 用户删）：右侧「约 N 篇普通论文」去掉，右上角只留邀请角标。
	renderCreditPackBalance(container, view) {
		const credits = container.createDiv({ cls: "recto-account-credits" });
		const pages = view.translationPages || { known: false, availableText: "—", tone: "unknown" };
		const banner = credits.createDiv({ cls: "recto-account-balance-banner" });
		const available = banner.createDiv({ cls: "recto-account-page-balance-item" });
		const label = available.createDiv({ cls: "recto-account-page-label" });
		label.createSpan({ cls: "recto-account-meter-label", text: __recto_ui_i18n.rectoUiText("account.availablePagesLabel") });
		const help = label.createSpan({ cls: "recto-account-pack-help rc-icon" });
		__recto_ui_brand.setChromeIcon(help, "circle-help");
		help.setAttr("title", __recto_ui_i18n.rectoUiText("account.packHelp"));
		available.createEl("strong", { cls: `recto-account-page-value is-${pages.tone}`, text: __recto_ui_i18n.rectoUiText("account.pagesCount", { count: pages.availableText }) });
		if (view.inviteCode) this.renderInviteBadge(banner, view.inviteCode);
		if (!pages.known) {
			credits.createDiv({ cls: "recto-account-hint", text: __recto_ui_i18n.rectoUiText("account.pagesReadFailed") });
		} else if (view.creditsEmpty) {
			credits.createDiv({ cls: "recto-account-hint", text: __recto_ui_i18n.rectoUiText("account.pagesDepleted") });
		}
		return credits;
	}

	// T123（2026-11-21 用户选定方案 A）：邀请入口做成余额条右上角的角标。静息写「免费领 60 页」，
	// 悬停或键盘聚焦时这行上滑离场、「邀请好友」从下方滑入（两面叠在同一格，CSS 过渡）。
	// 第二轮（同日用户改）：点击直接复制邀请码并弹提示，不再展开邀请卡、不提供邀请语。
	renderInviteBadge(host, code) {
		// 不走 createButton：它按文字认「进行中」，空文字会误配；复制本就独立于账号请求，忙时也可点。
		const badge = host.createEl("button", { cls: "recto-account-invite-badge", attr: { type: "button" } });
		badge.addEventListener("click", () =>
			this.copyAccountText(code, __recto_ui_i18n.rectoUiText("account.inviteCopied"), __recto_ui_i18n.rectoUiText("account.clipboardUnavailable")));
		badge.setAttr("aria-label", __recto_ui_i18n.rectoUiText("account.copyInvite"));
		badge.setAttr("title", __recto_ui_i18n.rectoUiText("account.invitePagesHint"));
		for (const [face, icon, key] of [["is-offer", "gift", "account.inviteOffer"], ["is-refer", "user-plus", "account.inviteRefer"]]) {
			const el = badge.createSpan({ cls: `recto-account-invite-face ${face}`, attr: { "aria-hidden": "true" } });
			__recto_ui_brand.setChromeIcon(el.createSpan({ cls: "recto-account-invite-icon rc-icon" }), icon);
			el.createSpan({ text: __recto_ui_i18n.rectoUiText(key) });
		}
	}

	// T87-1-A：三档额度包卡片。真正的下单在网页上完成——插件这边只负责把用户和正确的套餐一起送过去。
	renderPlans(container, view) {
		const box = container.createDiv({ cls: "recto-account-purchase" });
		if (!view.plans.length) {
			// 「从未取过」与「取失败了」必须分开说。取数链路只有一条（refreshBackendBilling），
			// 而它此前只在打开面板且已登录时才跑一次——先开面板再去浏览器登录的新用户，回来时
			// 套餐一次都没取过，却被告知「读取失败」，而根本没有失败发生。
			box.createDiv({
				cls: "recto-account-hint",
				text: __recto_ui_i18n.rectoUiText(this.plansFailed ? "account.plansReadFailed" : "account.plansLoading"),
			});
			return;
		}

		const cards = __recto_backend_tasks.buildBackendCreditPackCatalog(view.plans);
		if (!cards.length) {
			// 后端返回的套餐一个都认不出来（code 约定对不上）时，宁可说清楚，也不要画一片空白。
			box.createDiv({ cls: "recto-account-hint", text: __recto_ui_i18n.rectoUiText("account.plansUnavailable") });
			return;
		}

		// 下过单后在后台反复读 /api/v1/me，付到账余额自己会变。等待期间不再写「正在等待浏览器完成付款」
		// （T109，用户删掉）；只有刷新次数用完仍没到账时留一行超时说明。
		// 不轮询订单（认领密钥在网页 fragment 里，插件从不持有，T82-A 决策 2 仍成立）。
		if (this.checkoutStarted && !this.checkoutPaid && !__recto_account.decideCheckoutBillingPoll(true, this.checkoutAttempt).poll) {
			box.createDiv({ cls: "recto-account-hint", text: __recto_ui_i18n.rectoUiText("account.paymentTimeout") });
		}

		// 额度包的卖点与计价规则全部收进余额标签旁的「?」悬浮（T87-1-A），购买区直接是卡片：
		// 精简卡片（方案 B）等宽三列、窄屏纵排，卡内没有图标、kicker、特性列表与分割线。
		// T109：标题行 + 三张卡（推荐角标骑在卡片上沿）。原来每张卡各写一遍的「税费在结账时计算」
		// 先收成底部一行，用户看过后整行删掉（2026-11-20）——税费由付款页自己说明。
		box.addClass("is-pack");
		box.createDiv({ cls: "recto-account-pack-heading", text: __recto_ui_i18n.rectoUiText("account.topUp") });
		const grid = box.createDiv({ cls: "recto-account-plans is-pack" });
		// 列数跟着真实档数走。写死三列的话，后端只返回一档时那一档会缩在左边 1/3、右边空两格。
		grid.style.gridTemplateColumns = `repeat(${Math.min(cards.length, 3)}, minmax(0, 1fr))`;
		for (const card of cards) this.renderPackCard(grid, card);
	}

	// T82-A：支付页地址由后端现给（它自己知道账号网页域名），插件不再拼 URL、
	// 也不再缓存域名。地址的 fragment 里带一次性认领密钥，打开即用完，绝不落盘。
	// 不轮询订单（T82-A 决策 2）：认领密钥在网页 fragment 里，插件从不持有。
	// 付完款网页自己会显示「已到账」；插件这边反复读 /api/v1/me，
	// 额度一变就停表重画——不必再关开一次面板。
	startPlanCheckout(card, label) {
		return this.runAction(label, async () => {
			this.plugin.settings.backendSelectedPlanCode = card.code;
			const url = await this.plugin.startBackendCheckout(card.code, { timeout: 30000, paymentProvider: card.paymentProvider || "" });
			this.plugin.openExternalUrl(url);
			this.checkoutSnapshot = __recto_account.snapshotCheckoutBilling(this.plugin.settings);
			this.checkoutStarted = true;
			this.checkoutPaid = false;
			this.checkoutAttempt = 0;
		}, __recto_ui_i18n.rectoUiText("account.paymentOpened"));
	}

	// T87-1-A 方案 B：一张额度包卡片——页数、价格、「约 N 篇」、按钮，仅此四件；推荐档带
	// 角标与品牌色描边。请求中的那张卡按钮自己变「购买…」——runAction 的标签仍用
	// 每张卡唯一的文案（「购买 400 页」）区分是哪张卡在请求。
	renderPackCard(grid, card) {
		const label = __recto_ui_i18n.rectoUiText("plan.buy", { plan: card.label });
		const cell = grid.createDiv({ cls: `recto-account-pack-card${card.featured ? " is-featured" : ""}` });
		// T109：角标骑在卡片上沿正中，不占内容位，卡片再窄也压不到页数。
		if (card.badge) cell.createDiv({ cls: "recto-account-pack-ribbon", text: card.badge });
		cell.createDiv({ cls: "recto-account-pack-pages", text: card.label });
		cell.createSpan({ cls: "recto-account-pack-price", text: card.price });
		// 单价与「省 X%」各自不断行，卡片窄（英文、三卡并排）时「省 X%」整体折到下一行，不溢出卡片。
		if (card.unitPriceText) {
			const unit = cell.createDiv({ cls: "recto-account-pack-unit" });
			unit.createSpan({ text: card.unitPriceText });
			if (card.savingText) unit.createSpan({ cls: "recto-account-pack-save", text: card.savingText });
		}
		cell.createSpan({ cls: "recto-account-pack-papers", text: card.papersText });
		const pending = this.pendingLabel === label;
		// 只有推荐档是实心主按钮，另两档用普通按钮，三个一样的红按钮看不出主次。
		const cta = cell.createEl("button", {
			cls: `recto-account-pack-cta${card.featured ? " mod-cta" : ""}`,
			text: __recto_ui_i18n.rectoUiText(pending ? "account.buyPending" : "account.buy"),
		});
		cta.setAttr("type", "button");
		if (pending) cta.addClass("is-pending");
		if (this.busy) {
			cta.disabled = true;
		} else {
			cta.addEventListener("click", () => { void this.startPlanCheckout(card, label); });
		}
	}
}

// 同步预览的行文本。取不到文件名时**只显示 stem**——原来回退到 `attachmentKey`，
// 那是 Zotero 的内部主键（形如 `ABCD1234`），对用户没有任何意义，摆出来只像一串乱码。
function describeZoteroSyncPreviewRow(stem, fileName) {
	const name = String(fileName || "").trim();
	const title = String(stem || "").trim();
	return name ? `${title}（${name}）` : title;
}

class ZoteroSyncPreviewModal extends __recto_runtime.obsidian.Modal {
	constructor(plugin, plan, resolve) {
		super(plugin.app);
		this.plugin = plugin;
		this.plan = plan;
		this.resolve = resolve;
		this.selected = new Set();
		this.resolved = false;
	}

	onOpen() {
		this.plugin.trackUiModal?.(this);
		const { contentEl } = this;
		if (this.modalEl && this.modalEl.addClass) {
			this.modalEl.addClass("recto-sync-preview-modal");
			this.modalEl.addClass("recto-ui");
		}
		if (typeof this.setTitle === "function") this.setTitle(__recto_ui_i18n.rectoUiText("sync.title"));
		contentEl.empty();
		contentEl.addClass("recto-ui");
		contentEl.addClass("recto-sync-preview-content");
		for (const key of ["scan", "sync"]) __recto_ui_i18n.bindRectoInlineFeedback(this.plugin, key, contentEl);
		contentEl.createEl("p", {
			text: __recto_ui_i18n.rectoUiText("sync.summary", { matched: this.plan.matched.length, missing: this.plan.missingPdfs.length, orphaned: this.plan.orphaned.length }),
		});
		if (this.plan.missingPdfs.length) {
			contentEl.createEl("h3", { text: __recto_ui_i18n.rectoUiText("sync.missingTitle") });
			contentEl.createEl("p", {
				text: __recto_ui_i18n.rectoUiText("sync.missingDesc"),
				cls: "setting-item-description",
			});
			for (const item of this.plan.missingPdfs) {
				contentEl.createEl("div", {
					text: describeZoteroSyncPreviewRow(item.info.stem, item.info.sourceFileName),
					cls: "recto-sync-preview-row",
				});
			}
		}
		if (this.plan.orphaned.length) {
			contentEl.createEl("h3", { text: __recto_ui_i18n.rectoUiText("sync.orphanedTitle") });
			contentEl.createEl("p", {
				text: __recto_ui_i18n.rectoUiText("sync.orphanedDesc"),
				cls: "setting-item-description",
			});
			// 全选/全不选：orphaned 动辄十几条，逐个点太苦；两个按钮只改已有勾选框的状态，
			// 不重建列表（重建会把滚动位置甩回顶部，同 MultiPdfChoiceModal 的教训）。
			const bulk = contentEl.createDiv({ cls: "recto-sync-preview-bulk" });
			this.orphanCheckboxes = [];
			const selectAll = (checked) => {
				this.selected = checked ? new Set(this.plan.orphaned.map(item => item.recordId)) : new Set();
				for (const box of this.orphanCheckboxes) box.checked = checked;
				if (this.deleteButton && this.deleteButton.setDisabled) this.deleteButton.setDisabled(!this.selected.size);
			};
			const all = bulk.createEl("button", { text: __recto_ui_i18n.rectoUiText("sync.selectAll") });
			all.setAttr("type", "button");
			all.addEventListener("click", () => selectAll(true));
			const none = bulk.createEl("button", { text: __recto_ui_i18n.rectoUiText("sync.selectNone") });
			none.setAttr("type", "button");
			none.addEventListener("click", () => selectAll(false));
			for (const item of this.plan.orphaned) {
				// 行做成 label：原来行文本是个裸 span，点字不勾选——勾选框只有 14px，
				// 一整行可点的目标却只有那一小块。
				const row = contentEl.createEl("label", { cls: "recto-sync-preview-row" });
				const checkbox = row.createEl("input");
				checkbox.type = "checkbox";
				checkbox.setAttr("aria-label", __recto_ui_i18n.rectoUiText("sync.moveToTrash", { title: item.info.stem }));
				checkbox.checked = this.selected.has(item.recordId);
				checkbox.onchange = () => {
					if (checkbox.checked) this.selected.add(item.recordId);
					else this.selected.delete(item.recordId);
					if (this.deleteButton && this.deleteButton.setDisabled) this.deleteButton.setDisabled(!this.selected.size);
				};
				this.orphanCheckboxes.push(checkbox);
				row.createSpan({ text: describeZoteroSyncPreviewRow(item.info.stem, item.info.originalName) });
			}
		}
		new __recto_runtime.obsidian.Setting(contentEl)
			.addButton(button => button.setButtonText(__recto_ui_i18n.rectoUiText("sync.cancel")).onClick(() => this.finish(null)))
			.addButton(button => button.setButtonText(__recto_ui_i18n.rectoUiText("sync.indexOnly")).onClick(() => this.finish({ deleteRecordIds: [] })))
			.addButton(button => {
				this.deleteButton = button;
				// 主行动走品牌色（`mod-cta`，recto-ui 明写的品牌三处露出之一）而不是 `mod-warning`：
				// 这个动作是**移入系统回收站**、可撤销，弹窗文案也已说清「仅勾选的会移入回收站」，
				// 用 danger 红属于把可恢复操作说得比实际更重。
				button.setButtonText(__recto_ui_i18n.rectoUiText("sync.indexAndTrash")).setCta();
				if (button.setDisabled) button.setDisabled(!this.selected.size);
				return button.onClick(() => {
					if (!this.selected.size) return;
					this.finish({ deleteRecordIds: Array.from(this.selected) });
				});
			});
	}
	refreshUiLanguage() {
		refreshRectoModalPreservingInteraction(this, () => this.onOpen());
	}

	finish(value) {
		if (this.resolved) return;
		this.resolved = true;
		this.resolve(value);
		this.close();
	}

	onClose() {
		this.plugin.untrackUiModal?.(this);
		if (!this.resolved) {
			this.resolved = true;
			this.resolve(null);
		}
		this.contentEl.empty();
	}
}

class MultiPdfChoiceModal extends __recto_runtime.obsidian.Modal {
	constructor(plugin, groups, resolve) {
		super(plugin.app);
		this.plugin = plugin;
		this.groups = groups;
		this.resolve = resolve;
		this.choices = new Map(groups.map(group => {
			const existingFiles = group.files.filter(file => file.recordId && plugin.folderMap && plugin.folderMap[file.recordId]);
			const selected = existingFiles[0]
				|| group.files.find(file => __recto_zotero_database.getPdfChoiceKey(file) === group.recommendedChoiceKey)
				|| group.files[0];
			return [group.folder, {
				mode: existingFiles.length > 1 ? "all" : "one",
				choiceKey: selected ? __recto_zotero_database.getPdfChoiceKey(selected) : "",
			}];
		}));
		this.resolved = false;
	}

	onOpen() {
		this.plugin.trackUiModal?.(this);
		const { contentEl } = this;
		if (this.modalEl && this.modalEl.addClass) {
			this.modalEl.addClass("recto-multi-pdf-modal");
			this.modalEl.addClass("recto-ui");
		}
		if (typeof this.setTitle === "function") this.setTitle(__recto_ui_i18n.rectoUiText("pdfChoice.title"));
		contentEl.empty();
		contentEl.addClass("recto-ui");
		contentEl.addClass("recto-multi-pdf-content");
		__recto_ui_i18n.bindRectoInlineFeedback(this.plugin, "scan", contentEl);
		contentEl.createEl("p", {
			text: __recto_ui_i18n.rectoUiText("pdfChoice.intro"),
			cls: "setting-item-description",
		});
		for (const group of this.groups) {
			const section = contentEl.createDiv({ cls: "recto-multi-pdf-group" });
			section.createEl("h3", { text: group.title });
			section.createEl("p", { text: __recto_ui_i18n.rectoUiText("pdfChoice.versions", { count: group.files.length }), cls: "setting-item-description" });
			const choice = this.choices.get(group.folder);
			// 改「处理方式」原来直接重跑 onOpen()，而 onOpen 开头就 contentEl.empty()——
			// 整窗重建。歧义组多时，改完第 1 组要重新滚到第 3 组，焦点也一起丢。
			// 改成只重画这一组自己的明细区，其余各组、滚动位置与焦点全不动。
			let detail = null;
			new __recto_runtime.obsidian.Setting(section)
				.setName(__recto_ui_i18n.rectoUiText("pdfChoice.mode"))
				.addDropdown(dropdown => dropdown
					.addOption("one", __recto_ui_i18n.rectoUiText("pdfChoice.one"))
					.addOption("all", __recto_ui_i18n.rectoUiText("pdfChoice.all"))
					.addOption("skip", __recto_ui_i18n.rectoUiText("pdfChoice.skip"))
					.setValue(choice.mode)
					.onChange(value => {
						choice.mode = value;
						this.renderGroupDetail(detail, group, choice);
					}));
			detail = section.createDiv({ cls: "recto-multi-pdf-detail" });
			this.renderGroupDetail(detail, group, choice);
		}
		new __recto_runtime.obsidian.Setting(contentEl)
			.addButton(button => button.setButtonText(__recto_ui_i18n.rectoUiText("pdfChoice.cancel")).onClick(() => this.finish(null)))
			.addButton(button => button.setButtonText(__recto_ui_i18n.rectoUiText("dialog.continue")).setCta().onClick(() => {
				const tasks = [];
				for (const group of this.groups) {
					const choice = this.choices.get(group.folder);
					tasks.push(...__recto_zotero_database.buildChosenPdfTasks(group, choice, this.plugin.folderMap || {}));
				}
				this.finish(tasks);
			}));
	}
	refreshUiLanguage() {
		refreshRectoModalPreservingInteraction(this, () => this.onOpen());
	}

	// 一组的明细区：只有「选择一个 PDF」与「全部分别处理」有内容，「本次跳过」是空的。
	renderGroupDetail(container, group, choice) {
		if (!container) return;
		container.empty();
		if (choice.mode === "one") {
			new __recto_runtime.obsidian.Setting(container)
				.setName(__recto_ui_i18n.rectoUiText("pdfChoice.file"))
				.addDropdown(dropdown => {
					for (const file of group.files) {
						let detail = "";
						try {
							const stat = __recto_runtime.fs.statSync(file.path);
						detail = ` (${(stat.size / 1024 / 1024).toFixed(1)} MB, ${stat.mtime.toLocaleString(__recto_ui_i18n.activeRectoUiLocale)})`;
						} catch {}
						const choiceKey = __recto_zotero_database.getPdfChoiceKey(file);
						const recommended = choiceKey === group.recommendedChoiceKey ? __recto_ui_i18n.rectoUiText("pdfChoice.recommended") : "";
						const attachment = group.files.some(other => other !== file && other.name === file.name)
							? __recto_ui_i18n.rectoUiText("pdfChoice.version", { count: group.files.indexOf(file) + 1 })
							: "";
						dropdown.addOption(choiceKey, `${file.name}${attachment}${recommended}${detail}`);
					}
					return dropdown.setValue(choice.choiceKey).onChange(value => {
						choice.choiceKey = value;
					});
				});
			return;
		}
		if (choice.mode === "all") {
			for (const file of group.files) {
				container.createEl("div", { text: `• ${file.name}`, cls: "setting-item-description" });
			}
		}
	}

	finish(value) {
		if (this.resolved) return;
		this.resolved = true;
		this.resolve(value);
		this.close();
	}

	onClose() {
		this.plugin.untrackUiModal?.(this);
		if (!this.resolved) {
			this.resolved = true;
			this.resolve(null);
		}
		this.contentEl.empty();
	}
}


// T124：论文改名预览与执行。批量（设置「应用到已有论文」/ Hub 多选）只列名字会变的论文；
// 单篇（Hub 右键一篇）总列出这一篇，名字可手改。执行时弹窗不关，显示进度、可停止。
class RectoPaperRenameModal extends __recto_runtime.obsidian.Modal {
	constructor(plugin, recordIds, options = {}) {
		super(plugin.app);
		this.plugin = plugin;
		this.recordIds = recordIds;
		this.single = options.single === true && recordIds.length === 1;
		this.rows = [];
		this.edits = new Map();
		this.unchecked = new Set();
		this.running = false;
		this.finished = null;
	}

	onOpen() {
		this.plugin.trackUiModal?.(this);
		this.modalEl?.addClass?.("recto-ui");
		this.modalEl?.addClass?.("recto-rename-modal");
		if (typeof this.setTitle === "function") this.setTitle(__recto_ui_i18n.rectoUiText("rename.title"));
		this.plan();
		this.render();
	}

	onClose() {
		this.abort?.abort();
		this.contentEl.empty();
	}

	plan() {
		const overrides = Object.fromEntries(this.edits);
		this.rows = this.plugin.planPaperRenames(this.recordIds, overrides);
		if (this.single && !this.rows.length) {
			const info = this.plugin.folderMap?.[this.recordIds[0]];
			if (info?.stem) this.rows = [{ recordId: this.recordIds[0], oldStem: info.stem, newStem: info.stem, title: info.zoteroTitle || info.stem, blocker: "" }];
		}
	}

	selectedRows() {
		return this.rows.filter(row => !row.blocker && row.newStem && row.newStem !== row.oldStem && !this.unchecked.has(row.recordId));
	}

	render() {
		const { contentEl } = this;
		contentEl.empty();
		contentEl.addClass("recto-ui");
		contentEl.addClass("recto-rename-content");
		const ready = this.rows.filter(row => !row.blocker);
		const blocked = this.rows.filter(row => row.blocker);
		if (!this.rows.length) {
			contentEl.createEl("p", { cls: "recto-rename-intro", text: __recto_ui_i18n.rectoUiText("rename.none") });
			this.renderActions(contentEl, false);
			return;
		}
		contentEl.createEl("p", { cls: "recto-rename-intro",
			text: this.single ? __recto_ui_i18n.rectoUiText("rename.introSingle") : __recto_ui_i18n.rectoUiText("rename.intro", { count: ready.length }) });
		const list = contentEl.createDiv({ cls: "recto-rename-list" });
		for (const row of [...ready, ...blocked]) this.renderRow(list, row);
		this.statusEl = contentEl.createDiv({ cls: "recto-rename-status" });
		if (blocked.length && !this.single) this.statusEl.setText(__recto_ui_i18n.rectoUiText("rename.skipped", { count: blocked.length }));
		this.renderActions(contentEl, true);
	}

	renderRow(list, row) {
		const item = list.createDiv({ cls: "recto-rename-row" });
		if (row.blocker) item.addClass("is-blocked");
		if (!this.single) {
			const check = item.createEl("input", { type: "checkbox", cls: "recto-rename-check" });
			check.checked = !row.blocker && !this.unchecked.has(row.recordId);
			check.disabled = !!row.blocker || this.running;
			check.setAttr("aria-label", row.title);
			check.addEventListener("change", () => {
				if (check.checked) this.unchecked.delete(row.recordId); else this.unchecked.add(row.recordId);
				this.updateStartButton();
			});
		}
		const names = item.createDiv({ cls: "recto-rename-names" });
		names.createDiv({ cls: "recto-rename-old", text: row.oldStem });
		const target = names.createDiv({ cls: "recto-rename-target" });
		const arrow = target.createSpan({ cls: "rc-icon recto-rename-arrow" });
		__recto_ui_brand.setChromeIcon(arrow, "corner-down-right");
		if (row.blocker) {
			target.createSpan({ cls: "recto-rename-blocker", text: __recto_ui_i18n.rectoUiText(`rename.blocker.${row.blocker}`) });
			return;
		}
		const input = target.createEl("input", { type: "text", cls: "recto-rename-input" });
		input.value = row.newStem;
		input.maxLength = __recto_library_naming.PAPER_NAMING_MAX_LENGTH;
		input.disabled = this.running;
		input.setAttr("aria-label", __recto_ui_i18n.rectoUiText("rename.newName"));
		input.addEventListener("change", () => {
			const value = input.value.trim();
			if (!value) { input.value = row.newStem; return; }
			this.edits.set(row.recordId, value);
			this.plan();
			this.render();
		});
		row.inputEl = input;
	}

	renderActions(contentEl, canRun) {
		const actions = contentEl.createDiv({ cls: "recto-rename-actions" });
		const cancel = actions.createEl("button", { text: __recto_ui_i18n.rectoUiText(this.finished ? "rename.done" : "dialog.cancel") });
		cancel.setAttr("type", "button");
		cancel.addEventListener("click", () => {
			if (this.running) { this.abort?.abort(); cancel.disabled = true; return; }
			this.close();
		});
		this.cancelButton = cancel;
		if (!canRun || this.finished) return;
		const start = actions.createEl("button", { cls: "mod-cta" });
		start.setAttr("type", "button");
		start.addEventListener("click", () => void this.run());
		this.startButton = start;
		this.updateStartButton();
		if (!this.single) start.focus();
	}

	updateStartButton() {
		if (!this.startButton) return;
		const count = this.selectedRows().length;
		this.startButton.setText(this.single ? __recto_ui_i18n.rectoUiText("rename.start") : __recto_ui_i18n.rectoUiText("rename.startCount", { count }));
		this.startButton.disabled = this.running || count === 0;
	}

	async run() {
		const rows = this.selectedRows();
		if (!rows.length || this.running) return;
		this.running = true;
		this.abort = new AbortController();
		for (const el of this.contentEl.querySelectorAll("input")) el.disabled = true;
		this.updateStartButton();
		this.startButton?.addClass("is-loading");
		this.cancelButton?.setText(__recto_ui_i18n.rectoUiText("rename.stop"));
		this.statusEl?.setText(__recto_ui_i18n.rectoUiText("rename.progress", { done: 0, total: rows.length }));
		let results = [];
		try {
			results = await this.plugin.renamePapers(rows, {
				signal: this.abort.signal,
				onProgress: (done, total) => this.statusEl?.setText(__recto_ui_i18n.rectoUiText("rename.progress", { done, total })),
			});
		} catch (error) {
			results = rows.map(row => ({ ...row, status: "failed", error: __recto_diagnostics.getSanitizedErrorMessage(error) }));
		}
		this.running = false;
		this.finished = results;
		const renamed = results.filter(item => item.status === "renamed").length;
		const failed = results.filter(item => item.status === "failed");
		const message = __recto_ui_i18n.rectoUiText("rename.result", { renamed })
			+ (failed.length ? __recto_ui_i18n.rectoUiText("rename.resultFailed", { count: failed.length, error: failed[0].error || "" }) : "");
		__recto_ui_i18n.showRectoNotice(message, { tone: failed.length ? "attention" : "success" });
		if (!failed.length && this.single) { this.close(); return; }
		this.contentEl.empty();
		this.contentEl.createEl("p", { cls: "recto-rename-intro", text: message });
		if (failed.length) {
			const list = this.contentEl.createEl("ul", { cls: "recto-rename-failures" });
			for (const item of failed.slice(0, 20)) list.createEl("li", { text: `${item.oldStem}：${item.error || ""}` });
		}
		this.renderActions(this.contentEl, false);
	}

	refreshUiLanguage() {
		if (this.running) return;
		refreshRectoModalPreservingInteraction(this, () => this.render());
	}
}
// T164：一篇写作笔记的参考文献。上面一句说引用了几篇、忽略了几个链接；缺字段时一行「从 Crossref 补全」；
// 格式下拉（只在本弹窗里换，不改设置）；参考文献预览；底部四个动作，「生成成稿」是主按钮。
class RectoNoteReferencesModal extends __recto_runtime.obsidian.Modal {
	constructor(plugin, file) {
		super(plugin.app);
		this.plugin = plugin;
		this.file = file;
		this.analysis = null;
		this.style = plugin.getHubCitationStyle();
		this.busy = false;
		this.loadFailed = false;
	}

	onOpen() {
		this.plugin.trackUiModal?.(this);
		this.modalEl?.addClass?.("recto-ui");
		this.modalEl?.addClass?.("recto-note-refs-modal");
		if (typeof this.setTitle === "function") this.setTitle(__recto_ui_i18n.rectoUiText("noteRefs.title"));
		this.render();
		void this.load();
	}

	onClose() {
		this.contentEl.empty();
	}

	async load() {
		try {
			this.analysis = await this.plugin.analyzeNoteReferences(this.file);
			this.loadFailed = false;
		} catch (error) {
			console.warn("Recto: note references failed", __recto_diagnostics.getSanitizedErrorMessage(error));
			this.loadFailed = true;
		}
		this.render();
	}

	render() {
		const { contentEl } = this;
		contentEl.empty();
		contentEl.addClass("recto-ui");
		contentEl.addClass("recto-note-refs-content");
		const analysis = this.analysis;
		if (!analysis) {
			contentEl.createEl("p", { cls: "recto-note-refs-intro", text: __recto_ui_i18n.rectoUiText(this.loadFailed ? "noteRefs.loadFailed" : "noteRefs.loading") });
			this.renderActions(contentEl, false);
			return;
		}
		const count = analysis.recordIds.length;
		const intro = contentEl.createDiv({ cls: "recto-note-refs-intro" });
		if (!count) {
			intro.createEl("p", { text: __recto_ui_i18n.rectoUiText("noteRefs.empty") });
			intro.createEl("p", { cls: "recto-note-refs-hint", text: __recto_ui_i18n.rectoUiText("noteRefs.emptyHint") });
			this.renderActions(contentEl, false);
			return;
		}
		intro.createEl("p", { text: __recto_ui_i18n.rectoUiText("noteRefs.summary", { note: this.file.basename, count }) });
		const notes = [];
		if (analysis.result.ignored) notes.push(__recto_ui_i18n.rectoUiText("noteRefs.ignored", { count: analysis.result.ignored }));
		if (analysis.result.stale) notes.push(__recto_ui_i18n.rectoUiText("noteRefs.stale", { count: analysis.result.stale }));
		if (notes.length) intro.createEl("p", { cls: "recto-note-refs-hint", text: notes.join(" ") });
		if (analysis.fillable.length) this.renderMissing(contentEl, analysis.fillable);
		const styleRow = contentEl.createDiv({ cls: "recto-note-refs-style" });
		styleRow.createSpan({ cls: "recto-note-refs-style-label", text: __recto_ui_i18n.rectoUiText("noteRefs.style") });
		const select = styleRow.createEl("select", { cls: "dropdown" });
		select.setAttr("aria-label", __recto_ui_i18n.rectoUiText("noteRefs.style"));
		for (const id of __recto_library_citations.PAPER_CITATION_STYLES) {
			const option = select.createEl("option", { text: __recto_ui_i18n.rectoUiText(`hub.cite.${id}`) });
			option.value = id;
		}
		select.value = this.style;
		select.disabled = this.busy;
		select.addEventListener("change", () => { this.style = select.value; this.render(); });
		const { bibliography, formatMarker } = this.plugin.formatNoteReferences(analysis, this.style);
		const sample = formatMarker(analysis.recordIds.slice(0, 1));
		styleRow.createSpan({ cls: "recto-note-refs-style-sample", text: __recto_ui_i18n.rectoUiText("noteRefs.markerSample", { marker: sample }) });
		const list = contentEl.createDiv({ cls: "recto-note-refs-list" });
		for (const segments of bibliography.segments) {
			const row = list.createDiv({ cls: "recto-note-refs-entry" });
			for (const part of segments) {
				if (part.italic) row.createEl("i", { text: part.text });
				else row.appendText(part.text);
			}
		}
		this.renderActions(contentEl, true);
	}

	renderMissing(contentEl, fillable) {
		const row = contentEl.createDiv({ cls: "recto-note-refs-missing" });
		const icon = row.createSpan({ cls: "rc-icon recto-note-refs-missing-icon" });
		__recto_ui_brand.setChromeIcon(icon, "triangle-alert");
		row.createSpan({ cls: "recto-note-refs-missing-text", text: __recto_ui_i18n.rectoUiText("noteRefs.missing", { count: fillable.length }) });
		const button = row.createEl("button", { text: __recto_ui_i18n.rectoUiText(this.filling ? "noteRefs.filling" : "noteRefs.fill") });
		button.setAttr("type", "button");
		button.setAttr("title", __recto_ui_i18n.rectoUiText("hub.citeCheck.fillHint"));
		button.disabled = this.busy || this.filling;
		button.addEventListener("click", async () => {
			if (this.busy || this.filling) return;
			this.filling = true;
			this.render();
			await this.plugin.fillNoteReferenceMetadata(fillable);
			this.filling = false;
			await this.load();
		});
	}

	renderActions(contentEl, ready) {
		if (ready) contentEl.createEl("p", { cls: "recto-note-refs-hint", text: __recto_ui_i18n.rectoUiText("noteRefs.manuscriptHint") });
		const actions = contentEl.createDiv({ cls: "recto-note-refs-actions" });
		if (!ready) {
			const close = actions.createEl("button", { text: __recto_ui_i18n.rectoUiText("noteRefs.close") });
			close.setAttr("type", "button");
			close.addEventListener("click", () => this.close());
			return;
		}
		const button = (key, action, cta = false) => {
			const el = actions.createEl("button", { text: __recto_ui_i18n.rectoUiText(key), cls: cta ? "mod-cta" : "" });
			el.setAttr("type", "button");
			el.disabled = this.busy;
			el.addEventListener("click", () => void this.run(el, action));
			return el;
		};
		button("noteRefs.exportBib", () => this.plugin.exportNoteBib(this.analysis));
		button("noteRefs.copy", () => this.plugin.copyNoteReferences(this.analysis, this.style));
		button(this.analysis.hasBlock ? "noteRefs.update" : "noteRefs.insert", async () => {
			if (await this.plugin.insertNoteReferences(this.analysis, this.style)) await this.load();
		});
		button("noteRefs.manuscript", async () => {
			await this.plugin.createNoteManuscript(this.analysis, this.style);
			this.close();
		}, true);
	}

	async run(button, action) {
		if (this.busy) return;
		this.busy = true;
		for (const el of this.contentEl.querySelectorAll("button, select")) el.disabled = true;
		button.addClass("is-loading");
		try {
			await action();
		} catch (error) {
			__recto_ui_i18n.showRectoNotice(__recto_ui_i18n.rectoUiText("noteRefs.writeFailed", { error: __recto_diagnostics.getSanitizedErrorMessage(error) }), { tone: "error" });
		} finally {
			this.busy = false;
			button.removeClass("is-loading");
			if (this.contentEl.isConnected) this.render();
		}
	}

	refreshUiLanguage() {
		if (this.busy) return;
		refreshRectoModalPreservingInteraction(this, () => this.render());
	}
}

Object.defineProperty(module.exports, "refreshRectoModalPreservingInteraction", {
	enumerable: true,
	configurable: true,
	get() { return refreshRectoModalPreservingInteraction; },
});
Object.defineProperty(module.exports, "RectoPaperIntakeQuickAdd", {
	enumerable: true,
	configurable: true,
	get() { return RectoPaperIntakeQuickAdd; },
});
Object.defineProperty(module.exports, "RectoPaperIntakePendingPanel", {
	enumerable: true,
	configurable: true,
	get() { return RectoPaperIntakePendingPanel; },
});
Object.defineProperty(module.exports, "RectoDecisionModal", {
	enumerable: true,
	configurable: true,
	get() { return RectoDecisionModal; },
});
Object.defineProperty(module.exports, "RectoHelpFeedbackModal", {
	enumerable: true,
	configurable: true,
	get() { return RectoHelpFeedbackModal; },
});
Object.defineProperty(module.exports, "RectoAccountModal", {
	enumerable: true,
	configurable: true,
	get() { return RectoAccountModal; },
});
Object.defineProperty(module.exports, "describeZoteroSyncPreviewRow", {
	enumerable: true,
	configurable: true,
	get() { return describeZoteroSyncPreviewRow; },
});
Object.defineProperty(module.exports, "ZoteroSyncPreviewModal", {
	enumerable: true,
	configurable: true,
	get() { return ZoteroSyncPreviewModal; },
});
Object.defineProperty(module.exports, "MultiPdfChoiceModal", {
	enumerable: true,
	configurable: true,
	get() { return MultiPdfChoiceModal; },
});
Object.defineProperty(module.exports, "RectoPaperRenameModal", {
	enumerable: true,
	configurable: true,
	get() { return RectoPaperRenameModal; },
});
Object.defineProperty(module.exports, "RectoNoteReferencesModal", {
	enumerable: true,
	configurable: true,
	get() { return RectoNoteReferencesModal; },
});