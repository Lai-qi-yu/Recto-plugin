"use strict";

// Recto settings tab and all settings sections

// Extracted from main.js lines 36991-38309.

const __recto_account = require("../account.js");
const __recto_backend_model = require("../backend/model.js");
const __recto_backend_tasks = require("../backend/tasks.js");
const __recto_diagnostics = require("../diagnostics.js");
const __recto_document_metadata = require("../document/metadata.js");
const __recto_hub_model = require("../hub/model.js");
const __recto_library_citations = require("../library/citations.js");
const __recto_library_external = require("../library/external.js");
const __recto_library_intake = require("../library/intake.js");
const __recto_library_naming = require("../library/naming.js");
const __recto_library_setup = require("../library/setup.js");
const __recto_providers = require("../providers/index.js");
const __recto_reader_theme = require("../reader/theme.js");
const __recto_runtime = require("../runtime.js");
const __recto_settings_defaults = require("./defaults.js");
const __recto_ui_brand = require("../ui/brand.js");
const __recto_ui_i18n = require("../ui/i18n.js");
const __recto_update = require("../update.js");
const __recto_utils = require("../utils.js");
const __recto_zotero_database = require("../zotero/database.js");
const __recto_zotero_metadata = require("../zotero/metadata.js");

// ═══════════════════════════════════════════════════════════════════
// Settings Tab
// ═══════════════════════════════════════════════════════════════════


// 两种折叠皮不要混用。目录级分区折起来也还是大标题，只在字后加一个小箭头
// （createFoldableSettingsSection）；页底「高级设置」才用带夹心线和「展开/收起」
// 的抽屉（createCollapsibleSettingsSection）。说明写进 body，收起时只留标题。
function createFoldableSettingsSection(container, title, description) {
	const details = container.createEl("details", { cls: "recto-settings-section recto-settings-fold" });
	const summary = details.createEl("summary", { cls: "recto-settings-section-header" });
	summary.createEl("h3", { text: title });
	const body = details.createDiv({ cls: "recto-settings-section-body" });
	if (description) body.createEl("p", { text: description, cls: "setting-item-description" });
	return { details, summary, body };
}

function createCollapsibleSettingsSection(container, title, description) {
	const details = container.createEl("details", { cls: "recto-settings-advanced" });
	const summary = details.createEl("summary");
	summary.createSpan({ text: title, cls: "recto-settings-advanced-title" });
	if (description) summary.createSpan({ text: description, cls: "recto-settings-advanced-desc" });
	const body = details.createDiv({ cls: "recto-settings-advanced-body" });
	return { details, summary, body };
}

class RectoSettingTab extends __recto_runtime.obsidian.PluginSettingTab {
	constructor(app, plugin) {
		super(app, plugin);
		this.plugin = plugin;
		this.customModelEditors = new Set();
		this.setupStatusItems = {};
		this.busySettingButtons = new WeakSet();
	}

	/**
	 * 「论文库文件夹」那一行的定点刷新（不重绘整页，理由同「待确认」那一行）。
	 *
	 * **配好且指得对时收成文件夹按钮**（T131；原先是只读输入框）：改名一律去 Obsidian 文件浏览器做——它会连正文里的图片
	 * wikilink 一起更新（`![[<base>/<stem>/images/x.png]]` 带着基础目录名），插件这边由
	 * `trackBaseFolderRename` 跟着改设置，用户不用两头跑。
	 *
	 * **检测到错位时自动解锁**：外部改名（资源管理器 / git / 同步盘）与「改名时插件没加载」
	 * 收不到 rename 事件，设置会指向一个不存在或空的目录。**没有这条解锁，只读态就是个死角**
	 * ——应用内没有任何出路。锁在一致时生效，恰好在需要编辑时解开。
	 */
	refreshBaseFolderRow() {
		const setting = this.baseFolderSetting;
		const text = this.baseFolderText;
		if (!setting || !text || !text.inputEl) return;
		const mismatch = this.plugin.getBaseFolderMismatch();
		const configured = !!String(this.plugin.settings.baseFolder || "").trim();
		const locked = configured && !mismatch;
		text.setValue(this.plugin.settings.baseFolder || "");
		// 锁定时只显示文件夹按钮，输入框藏起来（不再是「看着能改、其实只读」的框）。
		text.inputEl.toggleClass("is-hidden", locked);
		if (this.baseFolderChip) {
			this.baseFolderChip.toggleClass("is-hidden", !locked);
			this.baseFolderChipLabel.setText(this.plugin.settings.baseFolder || "");
		}
		if (setting.settingEl && setting.settingEl.toggleClass) {
			setting.settingEl.toggleClass("is-error", !!mismatch);
		}
		setting.setDesc(mismatch
			? __recto_library_setup.describeBaseFolderMismatchText(mismatch)
			: (locked
				? __recto_ui_i18n.rectoUiText("settings.folderRenameHint")
				: __recto_ui_i18n.rectoUiText("settings.vaultRelativePath")));
	}

	// 按钮自己的忙碌态：跑起来就禁用并换成「…中」的文案，跑完复原。扫描全库要好几秒，
	// 在此之前设置页只有结束时那一条 Notice，中间零活动指示，用户会反复点。
	// 定点改这一个按钮、不调 display()——整页重绘会把滚动位置与焦点甩回页首（同「待确认」那一行的理由）。
	async runSettingButton(button, label, pendingLabel, action) {
		if (this.busySettingButtons.has(button)) return undefined;
		this.busySettingButtons.add(button);
		button.setButtonText(pendingLabel);
		if (button.setDisabled) button.setDisabled(true);
		try {
			return await action();
		} finally {
			this.busySettingButtons.delete(button);
			button.setButtonText(label);
			if (button.setDisabled) button.setDisabled(false);
			if (button === this.zoteroImportButton) this.refreshZoteroSourceDescription();
		}
	}

	// T82-D：token scope 必须挂在设置页根上。只挂 `.recto-settings` 的话，T82-C 定义在
	// `.recto-ui` 里的色值/间距 token、字体栈与焦点环全都到不了这一屏。
	display() {
		const { containerEl: c } = this;
		c.empty();
		c.addClass("recto-ui");
		c.addClass("recto-settings");
		this.plugin.applyInterfaceAccent?.(c.ownerDocument);
		const s = this.plugin.settings;
		const autoDetectedZoteroSource = this.autoFillDetectedZoteroSourceIfNeeded(s);

		const header = c.createDiv({ cls: "recto-settings-hero" });
		const brand = header.createDiv({ cls: "recto-brand" });
		brand.createSpan({ cls: "recto-brand-mark" }).innerHTML = __recto_ui_brand.RECTO_MARK_MARKUP;
		brand.createSpan({ text: __recto_ui_brand.RECTO_BRAND_NAME });
		// 状态点只留用户真正要盯的两件事：账号（含额度）与 Zotero。后端地址默认就是对的，
		// 把它做成一个「待配置」的点只会让新用户以为自己漏了一步。
		const status = header.createDiv({ cls: "recto-settings-status" });
		this.setupStatusItems = {};
		const lights = __recto_library_setup.describeSetupStatusLights({
			settings: s,
			zotero: this.plugin.getZoteroSetupStatusSnapshot(),
		});
		this.addSetupStatus(status, lights.account);
		this.addSetupStatus(status, lights.zotero);
		this.addSetupStatus(status, lights.credits);
		// 段落说明只写「名字说不出来的那半句」（T82-D-R）：开始使用的步骤号自己会数，
		// 原来那句「三步配好」在认不出 Zotero 时还是错的，删掉比修准更省事。
		this.renderQuickStart(
			this.openFoldableSection(c, __recto_ui_i18n.rectoUiText("settings.getStarted"), null, "quickStartOpen", true),
			s,
			autoDetectedZoteroSource
		);
		this.renderReaderTheme(this.openFoldableSection(c, __recto_ui_i18n.rectoUiText("settings.readingExperience"), null, "readerOpen", true), s);
		this.renderRibbonButtons(this.openFoldableSection(c, __recto_ui_i18n.rectoUiText("settings.sidebarButtons"), null, "ribbonOpen", true), s);
		// T104：「添加论文」排在「库外文件」前面：它是论文库的主入口之一，比库外转换常用。
		this.renderPaperIntakeSettings(this.openFoldableSection(c, __recto_ui_i18n.rectoUiText("settings.paperIntake"), null, "paperIntakeOpen", true), s);
		// T86-D-B：库外 PDF 与翻译 Markdown 合成一节。不塞进高级设置——
		// 那是 Hub 之外仅有的转换入口，和「侧边栏 / 后处理」不是一类东西。
		// 排在侧边栏后面：先看到自己常用的入口，再用得到时才打开这一节。
		// 默认同其它目录级大类一样展开，折不折由用户点标题决定。
		const externalBody = this.openFoldableSection(
			c,
			__recto_ui_i18n.rectoUiText("settings.externalFiles"),
			null,
			"externalFilesOpen",
			true
		);
		this.renderExternalPdf(externalBody, s);
		this.renderMarkdownTranslation(externalBody, s);
		this.renderProviderSettings(this.openFoldableSection(c, __recto_ui_i18n.rectoUiText("settings.providers"), null, "providersOpen", true), s);
		const advanced = createCollapsibleSettingsSection(
			c,
			__recto_ui_i18n.rectoUiText("settings.advanced"),
			null
		);
		this.bindCollapsibleState(advanced.details, "advancedOpen", false);
		this.renderAdvancedSettings(advanced.body, s, autoDetectedZoteroSource);
		this.renderSettingsFooter(c);
	}

	openFoldableSection(container, title, description, key, defaultOpen) {
		const section = createFoldableSettingsSection(container, title, description);
		this.bindCollapsibleState(section.details, key, defaultOpen);
		return section.body;
	}

	bindCollapsibleState(details, key, defaultOpen = false) {
		if (!details) return;
		if (this[key] === undefined) this[key] = !!defaultOpen;
		details.open = !!this[key];
		details.addEventListener("toggle", () => {
			this[key] = !!details.open;
		});
	}

	renderSettingsFooter(container) {
		const footer = container.createDiv({ cls: "recto-settings-footer" });
		const version = this.plugin.manifest && this.plugin.manifest.version
			? String(this.plugin.manifest.version)
			: "";
		footer.createSpan({
			text: version ? `Recto ${version}` : __recto_ui_brand.RECTO_BRAND_NAME,
			cls: "recto-settings-footer-version",
		});
		const feedback = footer.createEl("button", {
			text: __recto_ui_i18n.rectoUiText("settings.feedback"),
			cls: "recto-settings-quiet",
		});
		if (feedback.setAttr) feedback.setAttr("type", "button");
		feedback.addEventListener("click", () => this.plugin.openHelpFeedbackModal());
	}

	isSetupConfigured(key) {
		const lights = __recto_library_setup.describeSetupStatusLights({
			settings: this.plugin.settings,
			zotero: this.plugin.getZoteroSetupStatusSnapshot
				? this.plugin.getZoteroSetupStatusSnapshot()
				: {},
		});
		if (key === "credits") return lights.account.state === "ready" && lights.credits.state === "ready";
		if (key === "account") return lights.account.state === "ready";
		if (key === "zotero") {
			// 「开始使用」里是否隐藏 Zotero 路径步骤：数据库与 storage 都可读才算配好。
			const s = this.plugin.settings;
			if (!s.sourceFolder) return false;
			try { return __recto_utils.isReadableZoteroSource(this.plugin.getZoteroStoragePath()) && __recto_utils.isReadableDirectory(this.plugin.getZoteroStoragePath()); }
			catch { return false; }
		}
		return false;
	}

	setSetupStatusClass(item, state) {
		const states = ["is-ready", "is-warning", "is-unknown", "is-missing"];
		if (item.removeClass) {
			for (const cls of states) item.removeClass(cls);
		} else if (item.classList) {
			for (const cls of states) item.classList.remove(cls);
		} else if (item.classes) {
			for (const cls of states) item.classes.delete(cls);
		}
		const cls = state === "ready" ? "is-ready"
			: state === "warning" ? "is-warning"
			: "is-unknown";
		if (item.addClass) item.addClass(cls);
		else if (item.classList) item.classList.add(cls);
		else if (item.classes) item.classes.add(cls);
	}

	setElementText(el, text) {
		if (!el) return;
		if (el.setText) el.setText(text);
		else if ("textContent" in el) el.textContent = text;
		else el.text = text;
	}

	addSetupStatus(container, light) {
		const state = light && light.state ? light.state : "unknown";
		const cls = state === "ready" ? "is-ready"
			: state === "warning" ? "is-warning"
			: "is-unknown";
		const item = container.createSpan({ cls: `recto-setup-status ${cls}` });
		const iconEl = item.createSpan({ cls: "rc-icon" });
		__recto_ui_brand.setChromeIcon(iconEl, (light && light.icon) || "circle-dashed");
		const textEl = item.createSpan({ text: (light && light.text) || "" });
		const key = (light && light.key) || "unknown";
		this.setupStatusItems[key] = { item, iconEl, textEl, key };
	}

	refreshSetupStatus(key) {
		const status = this.setupStatusItems && this.setupStatusItems[key];
		if (!status) return;
		const lights = __recto_library_setup.describeSetupStatusLights({
			settings: this.plugin.settings,
			zotero: this.plugin.getZoteroSetupStatusSnapshot
				? this.plugin.getZoteroSetupStatusSnapshot()
				: {},
		});
		const light = lights[key] || (key === "credits" ? lights.credits : null);
		if (!light) return;
		this.setSetupStatusClass(status.item, light.state);
		__recto_ui_brand.setChromeIcon(status.iconEl, light.icon || "circle-dashed");
		this.setElementText(status.textEl, light.text || "");
	}

	refreshAllSetupStatus() {
		for (const key of Object.keys(this.setupStatusItems || {})) this.refreshSetupStatus(key);
	}

	/**
	 * 「待确认的 Zotero 变化」那一行的定点刷新。检查/处理完当场生效，不重绘整页。
	 * 首次渲染传 `animate: false`——打开设置页时它本来就该在那儿，不该淡入一下。
	 */
	refreshZoteroPendingRow(options = {}) {
		const setting = this.zoteroPendingSetting;
		const el = setting && setting.settingEl;
		// 设置页可能已经被关掉或重绘过，这时旧引用还在但节点已经不在文档里了。
		if (!el || !el.isConnected) return;
		const pending = (Number(this.plugin.zoteroPendingAmbiguous) || 0)
			+ (Number(this.plugin.zoteroPendingOrphaned) || 0);
		const wasVisible = !el.hasClass("rc-hidden");
		setting.setDesc(pending > 0
			? __recto_ui_i18n.rectoUiText("settings.pendingZotero", { count: pending })
			: "");
		el.toggleClass("rc-hidden", pending <= 0);
		// 只在「从无到有」时淡入：状态没变还播动画，看着才像闪。
		if (pending > 0 && !wasVisible && options.animate !== false) {
			el.removeClass("rc-settings-reveal");
			void el.offsetWidth; // 重启动画：不读一次布局，连着两次显示不会重播。
			el.addClass("rc-settings-reveal");
		}
	}


	// T59：账号、额度、套餐与订单整体搬进 RectoAccountModal，设置页只留一个入口与状态摘要。
	renderAccountEntry(container, s, name = __recto_ui_i18n.rectoUiText("settings.account")) {
		const view = __recto_account.describeBackendAccountView(s);
		// 说明只在登录后才有内容可写（邮箱与额度）；未登录时按钮上「登录 / 注册」四个字
		// 已经把这一步说完了，再写一句「尚未登录」只是复述。
		const setting = new __recto_runtime.obsidian.Setting(container).setName(name);
		if (view.loggedIn) {
			setting.setDesc(__recto_ui_i18n.rectoUiText("settings.loggedIn", { email: view.email, verification: view.emailVerified ? "" : __recto_ui_i18n.rectoUiText("settings.emailUnverified"), credits: view.creditsText }));
		}
		setting.addButton(b => b.setButtonText(__recto_ui_i18n.rectoUiText(view.loggedIn ? "settings.openAccount" : "settings.signInOrRegister")).setCta()
			.onClick(() => this.plugin.openAccountModal({ onChange: () => this.display() })));
	}

	async persistBackendPreferenceChange(mutator) {
		__recto_ui_i18n.setRectoInlineFeedback(this, "preferences", "");
		const previousSettings = { ...this.plugin.settings };
		const previousTarget = __recto_document_metadata.migrateDocumentLanguages(this.plugin.settings).translationTarget.id;
		if (typeof mutator === "function") mutator();
		const changedSettings = Object.entries(this.plugin.settings).filter(([key, value]) => value !== previousSettings[key]);
		if (previousTarget !== __recto_document_metadata.migrateDocumentLanguages(this.plugin.settings).translationTarget.id) {
			if (this.plugin.dualPaneSession) this.plugin.stopRectoDualPane();
			if (this.plugin.pdfCompareSession) this.plugin.stopRectoPdfCompare();
		}
		try { await this.plugin.save(); }
		catch {
			for (const [key, value] of changedSettings) if (this.plugin.settings[key] === value) this.plugin.settings[key] = previousSettings[key];
			__recto_ui_i18n.setRectoInlineFeedback(this, "preferences", __recto_ui_i18n.rectoUiText("notice.settingsSaveFailed"));
			return false;
		}
		this.plugin.safeRefreshHubViews?.();
		if (!this.plugin.hasBackendAccountSession || !this.plugin.hasBackendAccountSession()) return;
		try {
			await this.plugin.saveBackendPreferences({ timeout: 30000 });
		} catch (error) {
			this.plugin.settings.backendLastError = __recto_diagnostics.getUserFacingErrorMessage(error, __recto_ui_i18n.rectoUiText("settings.preferenceSyncFailed"));
			await this.plugin.save();
			__recto_ui_i18n.setRectoInlineFeedback(this, "preferences", __recto_ui_i18n.rectoUiText("notice.syncFailed"));
		}
	}

	// T84-S：只有一个开关，因为其余的都不该问用户——落点固定在原文同目录、计费由后端算。
	renderMarkdownTranslation(container, s) {
		new __recto_runtime.obsidian.Setting(container).setName(__recto_ui_i18n.rectoUiText("settings.writeAnchors"))
			.setDesc(__recto_ui_i18n.rectoUiText("settings.writeAnchorsDesc"))
			.addToggle(t => t.setValue(s.markdownTranslationWriteAnchors === true)
				.onChange(async value => { s.markdownTranslationWriteAnchors = value; await this.plugin.save(); }));
	}

	// T100：添加论文。隐私说明放在第一行——这一节的两个设置都关乎「把什么发给谁、读哪里的文件」。
	// T104：AI 助手入库、浏览器插件（安装说明按需展开）、取件浏览器、收件箱。入库后清理与 Unpaywall 联系邮箱固定，不给开关。
	// 查询去向的披露留在「添加论文」弹窗里（真正发出查询的地方），设置页不重复。
	renderPaperIntakeSettings(container, s) {
		const t = key => __recto_ui_i18n.rectoUiText(key);

		const agentSetting = new __recto_runtime.obsidian.Setting(container).setName(t("settings.paperIntakeAgent")).setDesc(t("settings.paperIntakeAgentDesc"));
		__recto_ui_i18n.bindRectoInlineFeedback(this, "paper-intake-agent", agentSetting.descEl);
		const setAgentEnabled = async value => {
			if (s.paperIntakeAgentEnabled === value) return;
			s.paperIntakeAgentEnabled = value;
			await this.plugin.save();
			if (value && typeof this.plugin.writePaperIntakeAgentContext === "function") {
				await this.plugin.writePaperIntakeAgentContext().catch(() => false);
				this.plugin.schedulePaperIntakeAgentRun?.(500);
			}
		};
		let agentToggle = null;
		agentSetting.addToggle(toggle => {
			agentToggle = toggle;
			return toggle.setValue(s.paperIntakeAgentEnabled === true).onChange(setAgentEnabled);
		});
		agentSetting.addButton(b => b.setButtonText(t("settings.paperIntakeAgentGuideCopy")).onClick(async () => {
			__recto_ui_i18n.setRectoInlineFeedback(this, "paper-intake-agent", "");
			if (!this.plugin.getPaperIntakeAgentFolderPath()) {
				__recto_ui_i18n.setRectoInlineFeedback(this, "paper-intake-agent", t("settings.paperIntakeAgentGuideUnavailable"));
				return;
			}
			// 复制引导即表示要用：顺手打开开关，交接文件夹和 context.json 随之就绪。
			if (!s.paperIntakeAgentEnabled) {
				await setAgentEnabled(true);
				if (agentToggle) agentToggle.setValue(true);
			}
			const text = this.plugin.buildPaperIntakeAgentGuideText();
			if (!text) {
				__recto_ui_i18n.setRectoInlineFeedback(this, "paper-intake-agent", __recto_ui_i18n.rectoUiText("settings.paperIntakeCompanionFailed", { path: this.plugin.getRectoCompanionPath("recto-paper-intake") }));
				return;
			}
			try {
				await navigator.clipboard.writeText(text);
				__recto_ui_i18n.showRectoNotice(t("settings.paperIntakeAgentGuideCopied"), { tone: "success" });
			} catch {
				__recto_ui_i18n.setRectoInlineFeedback(this, "paper-intake-agent", text);
			}
		}));

		const extensionSetting = new __recto_runtime.obsidian.Setting(container).setName(t("settings.paperIntakeExtension")).setDesc(t("settings.paperIntakeExtensionDesc"));
		__recto_ui_i18n.bindRectoInlineFeedback(this, "paper-intake-extension", extensionSetting.descEl);
		const guide = extensionSetting.descEl.createDiv({ cls: "recto-settings-intake-guide is-collapsed" });
		const steps = guide.createEl("ol");
		// 浏览器内部地址不能从外部打开：写成可点击复制的代码样式，点一下即复制。
		const copyable = (parent, link) => {
			const code = parent.createEl("code", { cls: "recto-settings-copyable", text: link });
			code.setAttr("role", "button");
			code.setAttr("tabindex", "0");
			code.setAttr("aria-label", __recto_ui_i18n.rectoUiText("settings.paperIntakeCopyLink", { link }));
			const copy = async () => {
				try {
					await navigator.clipboard.writeText(link);
					__recto_ui_i18n.showRectoNotice(__recto_ui_i18n.rectoUiText("settings.paperIntakeLinkCopied", { link }), { tone: "success" });
				} catch { /* 剪贴板不可用：地址仍可手动选中复制 */ }
			};
			code.addEventListener("click", copy);
			code.addEventListener("keydown", event => { if (event.key === "Enter" || event.key === " ") { event.preventDefault?.(); void copy(); } });
		};
		for (const key of ["settings.paperIntakeExtensionStep1", "settings.paperIntakeExtensionStep2", "settings.paperIntakeExtensionStep3"]) {
			const item = steps.createEl("li");
			const parts = __recto_ui_i18n.rectoUiText(key, { edge: "{edge}", chrome: "{chrome}" }).split(/(\{edge\}|\{chrome\})/);
			for (const part of parts) {
				if (part === "{edge}") copyable(item, "edge://extensions");
				else if (part === "{chrome}") copyable(item, "chrome://extensions");
				else if (part) item.createSpan({ text: part });
			}
		}
		// 打开扩展文件夹：与「导入 Zotero 论文库」那一行同款的文件夹图标按钮，常驻在右侧。
		extensionSetting.addButton(button => {
			const label = t("settings.paperIntakeExtensionOpen");
			button.buttonEl.addClass("recto-zotero-icon-button");
			button.buttonEl.addClass("clickable-icon");
			button.buttonEl.setAttr("aria-label", label);
			__recto_ui_brand.setChromeIcon(button.buttonEl.createSpan({ cls: "rc-icon" }), "folder-open");
			button.onClick(() => openExtensionFolder());
		});
		const openExtensionFolder = async () => {
			__recto_ui_i18n.setRectoInlineFeedback(this, "paper-intake-extension", "");
			const dir = this.plugin.getPaperIntakeExtensionFolder();
			if (!dir) {
				__recto_ui_i18n.setRectoInlineFeedback(this, "paper-intake-extension", __recto_ui_i18n.rectoUiText("settings.paperIntakeCompanionFailed", { path: this.plugin.getRectoCompanionPath("recto-browser-extension") }));
				return;
			}
			// 资源管理器窗口可能被系统挡在后面（Windows 的前台限制）；同时复制路径，在「加载解压缩的扩展」的
			// 选择框里直接粘贴即可，不依赖那个窗口是否弹到最前。
			let copied = false;
			try { await navigator.clipboard.writeText(dir); copied = true; } catch { copied = false; }
			const opened = await this.plugin.openSystemPath(dir);
			if (copied) __recto_ui_i18n.showRectoNotice(t("settings.paperIntakeExtensionPathCopied"), { tone: "success" });
			if (!opened && !copied) __recto_ui_i18n.setRectoInlineFeedback(this, "paper-intake-extension", dir);
		};
		extensionSetting.addButton(b => b.setButtonText(t("settings.paperIntakeExtensionGuide")).onClick(() => {
			guide.toggleClass("is-collapsed", !guide.hasClass("is-collapsed"));
		}));

		const browserSetting = new __recto_runtime.obsidian.Setting(container).setName(t("settings.paperIntakeBrowser")).setDesc(t("settings.paperIntakeBrowserDesc"));
		__recto_ui_i18n.bindRectoInlineFeedback(this, "paper-intake-browser", browserSetting.descEl);
		const browserModes = ["win32", "darwin"].includes(process.platform) ? ["default", "edge", "custom"] : ["default", "custom"];
		browserSetting.addDropdown(d => {
			for (const mode of browserModes) d.addOption(mode, t(`settings.paperIntakeBrowser.${mode}`));
			return d.setValue(browserModes.includes(s.paperIntakeBrowser) ? s.paperIntakeBrowser : "default").onChange(async value => {
				s.paperIntakeBrowser = value;
				await this.plugin.save();
				if (pathSetting && pathSetting.settingEl) pathSetting.settingEl.toggleClass("recto-settings-hidden", value !== "custom");
			});
		});
		const pathSetting = new __recto_runtime.obsidian.Setting(container).setName(t("settings.paperIntakeBrowserPath"));
		__recto_ui_i18n.bindRectoInlineFeedback(this, "paper-intake-browser-path", pathSetting.descEl);
		pathSetting.addText(text => {
			text.setPlaceholder("C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe").setValue(s.paperIntakeBrowserPath || "");
			text.inputEl.addEventListener("blur", async () => {
				const value = String(text.getValue() || "").trim().replace(/^"|"$/g, "");
				const ok = !value || !!__recto_library_intake.describePaperIntakeBrowserProgram(value);
				__recto_ui_i18n.setRectoInlineFeedback(this, "paper-intake-browser-path", ok ? "" : t("settings.paperIntakeBrowserPathInvalid"));
				if (!ok || value === (s.paperIntakeBrowserPath || "")) return;
				s.paperIntakeBrowserPath = value;
				await this.plugin.save();
			});
			return text;
		});
		if (pathSetting.settingEl && pathSetting.settingEl.toggleClass) pathSetting.settingEl.toggleClass("recto-settings-hidden", s.paperIntakeBrowser !== "custom");

		const inboxSetting = new __recto_runtime.obsidian.Setting(container).setName(t("settings.paperIntakeInbox")).setDesc(t("settings.paperIntakeInboxDesc"));
		__recto_ui_i18n.bindRectoInlineFeedback(this, "paper-intake-inbox", inboxSetting.descEl);
		const pathLine = inboxSetting.descEl.createDiv({ cls: "recto-settings-path-line" });
		const valueEl = pathLine.createEl("code", { cls: "recto-settings-path-value", text: s.paperIntakeInboxFolder || t("settings.paperIntakeInboxAuto") });
		let resetButton = null;
		const showInboxValue = value => {
			const text = value || t("settings.paperIntakeInboxAuto");
			if (valueEl.setText) valueEl.setText(text); else valueEl.text = text;
			if (resetButton && resetButton.buttonEl && resetButton.buttonEl.toggleClass) resetButton.buttonEl.toggleClass("recto-settings-hidden", !value);
		};
		// 已保存的位置不对（换了浏览器、改了下载位置）时清掉，下次取件重新自动识别。
		inboxSetting.addButton(b => {
			resetButton = b;
			b.setButtonText(t("settings.paperIntakeInboxReset")).onClick(async () => {
				__recto_ui_i18n.setRectoInlineFeedback(this, "paper-intake-inbox", "");
				s.paperIntakeInboxFolder = "";
				await this.plugin.save();
				showInboxValue("");
			});
		});
		showInboxValue(s.paperIntakeInboxFolder);
		inboxSetting.addButton(b => b.setButtonText(t("settings.chooseFolder")).onClick(async () => {
			__recto_ui_i18n.setRectoInlineFeedback(this, "paper-intake-inbox", "");
			// 选浏览器的下载位置即可；Recto 文件夹由扩展下载时自动建，这里补上路径。
			const chosen = await this.plugin.pickDirectory(t("settings.paperIntakeInboxTitle"), s.paperIntakeInboxFolder || this.plugin.getPaperIntakeDefaultDownloads(), this, "paper-intake-inbox");
			if (!chosen) return;
			const picked = __recto_runtime.nodePath.basename(chosen).toLowerCase() === "recto" ? chosen : __recto_runtime.nodePath.join(chosen, "Recto");
			s.paperIntakeInboxFolder = picked;
			await this.plugin.save();
			showInboxValue(picked);
			this.plugin.startPaperIntakeInboxWatcher();
		}));

	}

	renderExternalPdf(container, s) {
		const folderSetting = new __recto_runtime.obsidian.Setting(container).setName(__recto_ui_i18n.rectoUiText("settings.outputLocation"))
			.setDesc(__recto_ui_i18n.rectoUiText("settings.outputLocationDesc"));
		if (folderSetting.settingEl && folderSetting.settingEl.addClass) {
			folderSetting.settingEl.addClass("recto-settings-output");
		}
		__recto_ui_i18n.bindRectoInlineFeedback(this, "output", folderSetting.descEl);
		const pathLine = folderSetting.descEl.createDiv({ cls: "recto-settings-path-line" });
		pathLine.createSpan({ text: __recto_ui_i18n.rectoUiText("settings.currentFolder") });
		const folderValueEl = pathLine.createEl("code", {
			cls: "recto-settings-path-value",
			text: s.externalOutputFolder || __recto_settings_defaults.DEFAULT_EXTERNAL_OUTPUT_FOLDER,
		});
		const pick = pathLine.createEl("button", { text: __recto_ui_i18n.rectoUiText("settings.chooseFolder"), cls: "recto-settings-quiet" });
		if (pick.setAttr) pick.setAttr("type", "button");
		pick.addEventListener("click", async () => {
			__recto_ui_i18n.setRectoInlineFeedback(this, "output", "");
			const picked = await this.plugin.pickDirectory(__recto_ui_i18n.rectoUiText("settings.chooseOutputFolder"), this.plugin.app.vault.adapter.basePath, this, "output");
			if (!picked) return;
			const relative = this.plugin.getVaultRelativePath(picked);
			if (relative === null) {
				__recto_ui_i18n.setRectoInlineFeedback(this, "output", __recto_ui_i18n.rectoUiText("settings.outputOutsideVault"));
				return;
			}
			if (!relative) {
				__recto_ui_i18n.setRectoInlineFeedback(this, "output", __recto_ui_i18n.rectoUiText("settings.outputAtVaultRoot"));
				return;
			}
			s.externalOutputFolder = __recto_library_external.sanitizeExternalOutputFolder(relative);
			await this.plugin.save();
			if (folderValueEl.setText) folderValueEl.setText(s.externalOutputFolder);
			else folderValueEl.text = s.externalOutputFolder;
		});
		folderSetting.addDropdown(d => {
			for (const key of Object.keys(__recto_settings_defaults.EXTERNAL_OUTPUT_MODES)) d.addOption(key, __recto_ui_i18n.rectoUiText(`settings.externalMode.${key}`));
			return d.setValue(__recto_settings_defaults.EXTERNAL_OUTPUT_MODES[s.externalOutputMode] ? s.externalOutputMode : "fixed")
				.onChange(async value => { s.externalOutputMode = value; await this.plugin.save(); });
		});
		new __recto_runtime.obsidian.Setting(container).setName(__recto_ui_i18n.rectoUiText("settings.keepPdf"))
			.setDesc(__recto_ui_i18n.rectoUiText("settings.keepPdfDesc"))
			.addToggle(t => t.setValue(s.externalKeepSourcePdf === true)
				.onChange(async value => { s.externalKeepSourcePdf = value; await this.plugin.save(); }));
	}

	/**
	 * 转换与翻译服务的选择。
	 *
	 * Recto 云端是默认项，也是唯一会消耗 Recto 额度的路径。选了第三方服务后，
	 * 对应的那一步直接走用户自己的接口——**不会静默退回 Recto**：配置不全时设置页
	 * 直接把缺什么写出来，运行前也会再拦一次并给出提示。
	 */
	renderProviderSettings(container, s) {
		const t = key => __recto_ui_i18n.rectoUiText(key);
		const persist = async () => { await this.plugin.save(); };
		const addTextField = (parent, name, desc, value, placeholder, apply, options = {}) => {
			const setting = new __recto_runtime.obsidian.Setting(parent).setName(name).setDesc(desc);
			setting.addText(input => {
				input.setPlaceholder(placeholder || "").setValue(value == null ? "" : String(value));
				if (options.secret && input.inputEl) input.inputEl.type = "password";
				// 逐键校验既吵又危险（写到一半的地址也会被存进去）。失焦或回车时才落盘。
				const commit = async () => {
					const raw = input.inputEl.value;
					if (String(raw) === String(value == null ? "" : value)) return;
					await apply(raw);
					await persist();
					this.refreshProviderStatus();
				};
				input.inputEl.addEventListener("blur", commit);
				input.inputEl.addEventListener("keydown", event => { if (event.key === "Enter") input.inputEl.blur(); });
			});
			return setting;
		};
		const addNumberField = (parent, name, desc, value, apply) => addTextField(parent, name, desc, value, "", async raw => {
			const parsed = Number(String(raw).trim());
			await apply(Number.isFinite(parsed) ? parsed : Number(value));
		});

		const status = container.createDiv({ cls: "recto-settings-provider-status" });
		this.providerStatusEl = status;
		this.refreshProviderStatus = () => {
			const checked = __recto_providers.validateProviderSettings(this.plugin.settings || {});
			if (!status) return;
			status.empty();
			status.createEl("p", { cls: "setting-item-description", text: t("settings.providersDesc") });
			if (checked.ok) {
				status.createEl("p", { cls: "recto-settings-provider-ok", text: t("provider.ready") });
				return;
			}
			for (const error of checked.errors) status.createEl("p", { cls: "recto-settings-provider-error", text: error });
		};

		// ── PDF 转换服务 ──────────────────────────────────────────────
		const conversionProvider = __recto_providers.normalizeConversionProvider(s.conversionProvider);
		const mineruBox = container.createDiv();
		new __recto_runtime.obsidian.Setting(container)
			.setName(t("settings.conversionProvider"))
			.setDesc(t("settings.conversionProviderDesc"))
			.addDropdown(dropdown => {
				dropdown.addOption("recto", t("provider.recto"));
				dropdown.addOption("mineru", t("provider.mineru"));
				dropdown.setValue(conversionProvider).onChange(async value => {
					s.conversionProvider = value;
					await persist();
					mineruBox.toggleClass("is-hidden", value !== "mineru");
					this.refreshProviderStatus();
				});
			});
		mineruBox.toggleClass("is-hidden", conversionProvider !== "mineru");
		addTextField(mineruBox, t("settings.mineruBaseUrl"), t("settings.mineruBaseUrlDesc"), s.mineruBaseUrl, "https://mineru.net", async raw => { s.mineruBaseUrl = String(raw || "").trim(); });
		addTextField(mineruBox, t("settings.mineruApiKey"), t("settings.mineruApiKeyDesc"), s.mineruApiKey, "your-mineru-token", async raw => { s.mineruApiKey = String(raw || "").trim(); }, { secret: true });
		addTextField(mineruBox, t("settings.mineruModel"), t("settings.mineruModelDesc"), s.mineruModelVersion, "vlm", async raw => { s.mineruModelVersion = String(raw || "").trim().toLowerCase(); });
		addTextField(mineruBox, t("settings.mineruLanguage"), t("settings.mineruLanguageDesc"), s.mineruLanguage, "ch", async raw => { s.mineruLanguage = String(raw || "").trim(); });
		new __recto_runtime.obsidian.Setting(mineruBox)
			.setName(t("settings.mineruOcr"))
			.setDesc(t("settings.mineruOcrDesc"))
			.addToggle(toggle => toggle.setValue(s.mineruOcr === true).onChange(async value => { s.mineruOcr = value === true; await persist(); }));
		new __recto_runtime.obsidian.Setting(mineruBox)
			.setName(t("settings.mineruFormula"))
			.setDesc(t("settings.mineruFormulaDesc"))
			.addToggle(toggle => toggle.setValue(s.mineruFormula !== false).onChange(async value => { s.mineruFormula = value !== false; await persist(); }));
		new __recto_runtime.obsidian.Setting(mineruBox)
			.setName(t("settings.mineruTable"))
			.setDesc(t("settings.mineruTableDesc"))
			.addToggle(toggle => toggle.setValue(s.mineruTable !== false).onChange(async value => { s.mineruTable = value !== false; await persist(); }));
		addNumberField(mineruBox, t("settings.mineruPollInterval"), t("settings.mineruPollIntervalDesc"), s.mineruPollIntervalSeconds, async value => { s.mineruPollIntervalSeconds = value; });
		addNumberField(mineruBox, t("settings.mineruTimeout"), t("settings.mineruTimeoutDesc"), s.mineruTimeoutMinutes, async value => { s.mineruTimeoutMinutes = value; });

		// ── 翻译服务 ──────────────────────────────────────────────────
		const translationProvider = __recto_providers.normalizeTranslationProvider(s.translationProvider);
		const openaiBox = container.createDiv();
		new __recto_runtime.obsidian.Setting(container)
			.setName(t("settings.translationProvider"))
			.setDesc(t("settings.translationProviderDesc"))
			.addDropdown(dropdown => {
				dropdown.addOption("recto", t("provider.recto"));
				dropdown.addOption("openai", t("provider.openai"));
				dropdown.setValue(translationProvider).onChange(async value => {
					s.translationProvider = value;
					await persist();
					openaiBox.toggleClass("is-hidden", value !== "openai");
					this.refreshProviderStatus();
				});
			});
		openaiBox.toggleClass("is-hidden", translationProvider !== "openai");
		addTextField(openaiBox, t("settings.translationBaseUrl"), t("settings.translationBaseUrlDesc"), s.translationBaseUrl, "https://api.openai.com/v1", async raw => { s.translationBaseUrl = String(raw || "").trim(); });
		addTextField(openaiBox, t("settings.translationEndpoint"), t("settings.translationEndpointDesc"), s.translationEndpoint, "https://api.openai.com/v1/chat/completions", async raw => { s.translationEndpoint = String(raw || "").trim(); });
		addTextField(openaiBox, t("settings.translationApiKey"), t("settings.translationApiKeyDesc"), s.translationApiKey, "sk-...", async raw => { s.translationApiKey = String(raw || "").trim(); }, { secret: true });
		addTextField(openaiBox, t("settings.translationModel"), t("settings.translationModelDesc"), s.translationModel, "gpt-4o-mini", async raw => { s.translationModel = String(raw || "").trim(); });
		const targetBox = openaiBox.createDiv();
		const targetMode = __recto_providers.normalizeTranslationTargetMode(s.translationTargetMode);
		new __recto_runtime.obsidian.Setting(openaiBox)
			.setName(t("settings.translationTargetMode"))
			.setDesc(t("settings.translationTargetModeDesc"))
			.addDropdown(dropdown => {
				dropdown.addOption("document", t("settings.translationTargetDocument"));
				dropdown.addOption("custom", t("settings.translationTargetCustom"));
				dropdown.setValue(targetMode).onChange(async value => {
					s.translationTargetMode = value;
					await persist();
					targetBox.toggleClass("is-hidden", value !== "custom");
					this.refreshProviderStatus();
				});
			});
		targetBox.toggleClass("is-hidden", targetMode !== "custom");
		addTextField(targetBox, t("settings.translationCustomTarget"), t("settings.translationCustomTargetDesc"), s.translationTargetLanguage, "zh-Hans", async raw => { s.translationTargetLanguage = String(raw || "").trim(); });
		addNumberField(openaiBox, t("settings.translationTemperature"), t("settings.translationTemperatureDesc"), s.translationTemperature, async value => { s.translationTemperature = value; });
		addNumberField(openaiBox, t("settings.translationMaxChars"), t("settings.translationMaxCharsDesc"), s.translationMaxCharsPerRequest, async value => { s.translationMaxCharsPerRequest = value; });
		this.refreshProviderStatus();
	}

	// 下拉一改就落库（本地 + 已登录时同步到后端），所以这里没有「保存」按钮——
	// T82-D 删掉的那两个手动同步按钮是内部调试遗留，普通用户按不出任何额外结果。
	renderBackendPreferences(container, s, name = __recto_document_metadata.documentLanguageText("输出语言", "Output language")) {
		const current = __recto_document_metadata.migrateDocumentLanguages(s);
		const preferenceSetting = new __recto_runtime.obsidian.Setting(container).setName(name)
			.setDesc(__recto_document_metadata.documentLanguageText("新译文和摘要使用此语言，已有文件保持不变。", "New translations and summaries use this language. Existing files are preserved."))
			.addDropdown(d => {
				const common = [["zh-Hans", "简体中文"], ["zh-Hant", "繁體中文"], ["en", "English"], ["ja", "日本語"], ["ko", "한국어"], ["fr", "Français"], ["de", "Deutsch"], ["es", "Español"], ["ar", "العربية"], ["hi", "हिन्दी"], ["ru", "Русский"]];
				for (const [id, name] of common) d.addOption(id, name);
				if (!common.some(([id]) => id === current.translationTarget.id)) d.addOption(current.translationTarget.id, current.translationTarget.name);
				d.addOption("custom", __recto_document_metadata.documentLanguageText("自定义…", "Custom…"));
				d.setValue(current.translationTarget.id).onChange(async value => {
					try {
						await this.plugin.ensureDocumentLanguageCapabilities();
						let target = __recto_document_metadata.normalizeDocumentLanguage(value);
						if (value === "custom") {
							const choice = await this.plugin.openDecision(() => ({ title: __recto_document_metadata.documentLanguageText("自定义翻译目标", "Custom translation target"), languageChoice: {}, actions: [{ label: __recto_ui_i18n.rectoUiText("dialog.cancel"), value: false }, { label: __recto_ui_i18n.rectoUiText("dialog.continue"), value: true, cta: true }] }));
							target = choice && choice.language;
						}
						if (target) await this.persistBackendPreferenceChange(() => { s.documentLanguages = { ...s.documentLanguages, unifiedOutput: true, translationTarget: target, summaryLanguage: target.id, ocrLanguage: "auto" }; });
					} catch (error) { __recto_ui_i18n.setRectoInlineFeedback(this, "preferences", __recto_diagnostics.getUserFacingErrorMessage(error)); }
					this.display();
				});
			});
		__recto_ui_i18n.bindRectoInlineFeedback(this, "preferences", preferenceSetting.descEl);
	}

	renderQuickStart(container, s, autoDetectedZoteroSource = null) {
		let step = 0;
		const stepName = name => `${++step}. ${name}`;
		this.renderAccountEntry(container, s, stepName(__recto_ui_i18n.rectoUiText("settings.account")));

		// 只说「必须在 Vault 内」——这条不写清楚，用户会粘一个绝对路径进来然后被静默拒绝。
		this.baseFolderSetting = new __recto_runtime.obsidian.Setting(container).setName(stepName(__recto_ui_i18n.rectoUiText("settings.libraryFolder")))
			.addText(t => {
				this.baseFolderText = t;
				t.setPlaceholder(__recto_ui_i18n.rectoUiText("settings.libraryPlaceholder")).setValue(s.baseFolder);
				// **不挂 onChange**：逐键校验既吵又危险。删掉「论文库」三个字的过程中必然经过空串，
				// 右上角当场弹「不能为空」；而输入「zotero」的过程里 z / zo / zot 每一步都会被
				// **存成**一个合法的论文库文件夹，其间任何一次索引写入或转换都会照着半截名字建目录
				// （目录是 ensureFolder 懒建的，`${base}/${stem}` 是读的时候现拼的）。
				// 改成失焦（或回车）时才校验落盘；无效就退回上一个好值，不留一个存不进去的残值。
				t.inputEl.addEventListener("blur", async () => {
					const raw = t.inputEl.value;
					const previous = s.baseFolder;
					__recto_ui_i18n.setRectoInlineFeedback(this, "library", "");
					if (raw.trim() === previous) return;
					let next = "";
					try {
						next = __recto_utils.validateVaultRelativeFolder(raw);
					} catch (error) {
						__recto_ui_i18n.setRectoInlineFeedback(this, "library", __recto_diagnostics.getUserFacingErrorMessage(error, __recto_ui_i18n.rectoUiText("settings.chooseVaultFolder")));
						t.inputEl.toggleClass("is-rejected", true);
						return;
					}
					t.inputEl.toggleClass("is-rejected", false);
					// 归一化之后其实没变（如多打了个斜杠）：只把输入框写规整，不落盘、不提示。
					if (next === previous) { t.setValue(next); return; }
					// 换 base 不搬旧目录：路径是读的时候按 `${base}/${stem}` 现拼的，换掉就等于指向
					// 一个空目录——旧论文还在原处，但论文库看起来空了。自动搬是一次真正的数据迁移
					// （papers.jsonl 的路径、对照会话记的文件路径、wikilink 都要跟着改），不在这里做，
					// 但必须如实说一句，否则用户只会以为论文没了。
					const old = previous && this.plugin.app.vault.getAbstractFileByPath(previous);
					if (old && old.children && old.children.length) {
						__recto_ui_i18n.setRectoInlineFeedback(this, "library-location", __recto_ui_i18n.rectoUiText("settings.libraryMoved", { folder: next }));
					}
					s.baseFolder = next;
					t.setValue(next);
					await this.plugin.save();
					this.refreshBaseFolderRow();
					this.refreshAllSetupStatus();
				});
				// 回车即提交；不按回车直接切走时 blur 也会收，两条路同一个终点。
				t.inputEl.addEventListener("keydown", event => {
					if (event.key === "Enter") t.inputEl.blur();
				});
				return t;
			});
		// T131：配好且指得对时不再显示一个改不了的输入框，换成「文件夹图标 + 名称」按钮，
		// 点了在文件浏览器里定位到它（改名就在那里做）。指错了时 refreshBaseFolderRow 换回输入框。
		const chip = this.baseFolderSetting.controlEl.createEl("button", { cls: "recto-settings-folder-chip" });
		__recto_ui_brand.setChromeIcon(chip.createSpan({ cls: "rc-icon" }), "folder");
		this.baseFolderChipLabel = chip.createSpan();
		chip.setAttribute("title", __recto_ui_i18n.rectoUiText("settings.libraryFolderReveal"));
		chip.addEventListener("click", () => {
			const folder = this.plugin.app.vault.getAbstractFileByPath(this.plugin.settings.baseFolder);
			if (!folder) return;
			void this.plugin.revealVaultItemInExplorer(folder).catch(() => {
				__recto_ui_i18n.showRectoNotice(__recto_ui_i18n.rectoUiText("hub.context.failed"), { tone: "error" });
			});
		});
		this.baseFolderChip = chip;
		this.refreshBaseFolderRow();
		__recto_ui_i18n.bindRectoInlineFeedback(this, "library", this.baseFolderSetting.descEl);
		__recto_ui_i18n.bindRectoInlineFeedback(this, "library-location", this.baseFolderSetting.descEl);

		// 转换与翻译的入口只有一个：论文库（Hub）的详情栏。设置页只负责把论文导进来，
		// 再把人送到那里去——两处各有一套选择弹窗，是 T82-D 之前最大的重复。
		const optedIn = __recto_zotero_database.resolveZoteroLibraryImportOptIn({
			optedIn: this.plugin.zoteroLibraryImportOptedIn === true,
			folderMap: this.plugin.folderMap,
		});
		this.renderZoteroSourceSetting(container, s, autoDetectedZoteroSource, stepName(__recto_ui_i18n.rectoUiText("settings.importLibrary")))
			.addButton(b => {
				this.zoteroImportButton = b;
				if (optedIn) {
					b.setButtonText(__recto_ui_i18n.rectoUiText("settings.checkNow"));
					if (b.setDisabled) b.setDisabled(!this.plugin.hasNodeSqlite);
					return b.onClick(() => this.runSettingButton(b, __recto_ui_i18n.rectoUiText("settings.checkNow"), __recto_ui_i18n.rectoUiText("settings.checking"), async () => {
						if (this.plugin.getZoteroConnectionState?.() === "permission") return await this.recheckZoteroConnection();
						await this.plugin.maybeRunZoteroAutoCheck({ force: true });
						// 检查完当场把「待确认」那一行显/隐出来，不用等下次打开设置页。
						this.refreshZoteroPendingRow();
						this.refreshAllSetupStatus();
					}));
				}
				const importLabel = __recto_ui_i18n.rectoUiText(this.plugin.hasNodeSqlite ? "settings.importNow" : "settings.runtimeUnsupported");
				b.setButtonText(importLabel);
				if (b.setDisabled) b.setDisabled(!this.plugin.hasNodeSqlite);
				return b.onClick(() => this.runSettingButton(b, importLabel, __recto_ui_i18n.rectoUiText("settings.importing"), () =>
					this.plugin.getZoteroConnectionState?.() === "permission" ? this.recheckZoteroConnection()
						: this.plugin.importZoteroLibrary({ hostEl: this.containerEl })));
			});
		this.refreshZoteroSourceDescription();
		// 这一行**常显但按需隐藏**，不再条件渲染：点「立即同步」发现新的待确认项时它要能当场
		// 出现，而条件渲染的行只有整页重绘才长得出来。重绘（display()）会把滚动位置与焦点甩回
		// 页首（T84 真机实测过），所以这里与库外 PDF 输出目录那一行同一个口径——定点更新，
		// 一次 display() 都不调。出现时走一条极短的淡入，避免凭空跳一行出来。
		this.zoteroPendingSetting = new __recto_runtime.obsidian.Setting(container).setName(__recto_ui_i18n.rectoUiText("settings.pendingChanges"))
			.addButton(b => b.setButtonText(__recto_ui_i18n.rectoUiText("settings.resolvePending")).setCta()
				.onClick(() => this.runSettingButton(b, __recto_ui_i18n.rectoUiText("settings.resolvePending"), __recto_ui_i18n.rectoUiText("settings.processing"), async () => {
					await this.plugin.resolveZoteroPendingConfirmations(this.containerEl);
					this.refreshZoteroPendingRow();
					this.refreshAllSetupStatus();
				})));
		this.refreshZoteroPendingRow({ animate: false });
		this.renderRemovedZoteroPapers(container);

		// 这一句留着：转换入口只在 Hub，不说清楚用户会在设置页里找按钮。
		// 「打开论文库」也占步骤号（T86-D-B）；「待确认」不给号——它是异常态提示，不是步骤。
		new __recto_runtime.obsidian.Setting(container).setName(stepName(__recto_ui_i18n.rectoUiText("settings.openLibrary")))
			.setDesc(__recto_ui_i18n.rectoUiText("settings.libraryActionsDesc"))
			.addButton(b => b.setButtonText(__recto_ui_i18n.rectoUiText("settings.open")).setCta().onClick(() => { void this.plugin.activateRectoHub(); }))
			// T152：再看一次引导 = 从导览第 0 章「开始」演起（回放，不写进度）。同样先关设置窗口。
			.addButton(b => b.setButtonText(__recto_ui_i18n.rectoUiText("settings.replayOnboarding")).onClick(() => {
				if (this.app.setting && typeof this.app.setting.close === "function") this.app.setting.close();
				this.plugin.openOnboardingReplay();
			}))
			// T151：引导走完很久的人也能再看一遍论文库导览；关设置窗口交给导览自己（它会把论文库开到前台）。
			.addButton(b => b.setButtonText(__recto_ui_i18n.rectoUiText("settings.replayTour")).onClick(() => {
				// 先关设置窗口：导览画在论文库上，设置弹窗开着时它会自己收起、等弹窗关掉才出来。
				if (this.app.setting && typeof this.app.setting.close === "function") this.app.setting.close();
				void this.plugin.startRectoHubTour();
			}));
		this.renderBackendPreferences(container, s, stepName(__recto_document_metadata.documentLanguageText("输出语言", "Output language")));
	}

	// T132：在 Hub 里删除过的 Zotero 论文，同步不再导入。没有就不出现这一行；「恢复同步」清空名单，下次同步重新导入。
	renderRemovedZoteroPapers(container) {
		const removed = __recto_zotero_metadata.normalizeRemovedZoteroPapers(this.plugin.settings.removedZoteroPapers);
		const titles = Object.values(removed).map(item => item.title).filter(Boolean);
		const count = Object.keys(removed).length;
		if (!count) return;
		const shown = titles.slice(0, 3).map(title => `「${title}」`).join(/^zh/i.test(__recto_ui_i18n.activeRectoUiLocale) ? "、" : ", ");
		const row = new __recto_runtime.obsidian.Setting(container).setName(__recto_ui_i18n.rectoUiText("settings.removedZotero"))
			.setDesc(__recto_ui_i18n.rectoUiText("settings.removedZoteroDesc", { count, titles: `${shown}${titles.length > 3 ? " …" : ""}` }))
			.addButton(b => b.setButtonText(__recto_ui_i18n.rectoUiText("settings.removedZoteroRestore"))
				.onClick(() => this.runSettingButton(b, __recto_ui_i18n.rectoUiText("settings.removedZoteroRestore"), __recto_ui_i18n.rectoUiText("settings.processing"), async () => {
					try { await this.plugin.restoreRemovedZoteroPapers(); }
					catch { __recto_ui_i18n.showRectoNotice(__recto_ui_i18n.rectoUiText("queue.saveFailed"), { tone: "error" }); return; }
					__recto_ui_i18n.showRectoNotice(__recto_ui_i18n.rectoUiText("settings.removedZoteroRestored", { count }), { tone: "success" });
					row.settingEl?.toggleClass?.("is-hidden", true);
				})));
	}

	renderZoteroSourceSetting(container, s, autoDetectedZoteroSource, name) {
		const row = new __recto_runtime.obsidian.Setting(container).setName(name);
		row.settingEl.addClass("recto-zotero-setting");
		__recto_ui_i18n.bindRectoInlineFeedback(this, "zotero", row.descEl);
		__recto_ui_i18n.bindRectoInlineFeedback(this.plugin, "zotero", row.descEl);
		__recto_ui_i18n.bindRectoInlineFeedback(this.plugin, "results", row.descEl);
		__recto_ui_i18n.bindRectoInlineFeedback(this.plugin, "sync", row.descEl);
		this.zoteroSourceDescription = row.descEl.createDiv({ cls: "recto-zotero-source-description" });
		this.zoteroSourceWarning = row.descEl.createDiv({ cls: "recto-zotero-source-warning" });
		this.zoteroPermissionGuide = row.settingEl.createDiv({ cls: "recto-zotero-permission-guide" });
		this.zoteroPermissionGuide.hidden = true;
		this.zoteroPermissionGuide.createDiv({ text: __recto_ui_i18n.rectoUiText(process.platform === "darwin" ? "settings.zoteroPermissionMenuMac" : "settings.zoteroPermissionMenu") });
		this.zoteroPermissionGuide.createDiv({ text: __recto_ui_i18n.rectoUiText("settings.zoteroPermissionCheck") });
		const editor = row.descEl.createDiv({ cls: "recto-zotero-source-editor" });
		editor.hidden = true;
		const input = editor.createEl("input", { type: "text" });
		input.value = s.sourceFolder || "";
		input.placeholder = process.platform === "win32" ? "C:\\Users\\...\\Zotero\\storage" : "~/Zotero/storage";
		input.setAttr("aria-label", __recto_ui_i18n.rectoUiText("settings.zoteroSource"));
		const save = editor.createEl("button", { text: __recto_ui_i18n.rectoUiText("settings.zoteroSavePath") });
		const browse = editor.createEl("button", { text: __recto_ui_i18n.rectoUiText("settings.chooseFolder") });
		editor.createSpan({ cls: "recto-zotero-source-help", text: __recto_ui_i18n.rectoUiText("settings.zoteroFindHint") });
		let folderButton;
		const closeEditor = () => {
			editor.hidden = true;
			input.value = s.sourceFolder || "";
			folderButton.buttonEl.setAttr("aria-expanded", "false");
			folderButton.buttonEl.focus?.();
		};
		let saving = false;
		const commit = async value => {
			if (saving) return;
			saving = true;
			__recto_ui_i18n.setRectoInlineFeedback(this, "zotero", "");
			save.disabled = browse.disabled = input.disabled = true;
			try {
				const updated = await this.updateSourceFolder(value, s);
				input.toggleClass("is-rejected", updated === false);
				if (updated !== false) {
					this.refreshZoteroSourceDescription();
					this.refreshAllSetupStatus();
					closeEditor();
				} // Preserve invalid text so it can be corrected.
			} catch (error) {
				__recto_ui_i18n.setRectoInlineFeedback(this, "zotero", __recto_diagnostics.getUserFacingErrorMessage(error, __recto_ui_i18n.rectoUiText("settings.zoteroSaveFailed")));
			} finally {
				saving = false;
				save.disabled = browse.disabled = input.disabled = false;
			}
		};
		save.addEventListener("click", () => commit(input.value.trim()));
		input.addEventListener("keydown", event => {
			if (event.isComposing) return;
			if (event.key === "Enter") { event.preventDefault?.(); void commit(input.value.trim()); }
			if (event.key === "Escape" && !saving) { event.preventDefault?.(); event.stopPropagation?.(); closeEditor(); }
		});
		browse.addEventListener("click", async () => {
			if (browse.disabled) return;
			browse.disabled = true;
			try {
				const folder = await this.plugin.pickDirectory(__recto_ui_i18n.rectoUiText("settings.chooseZoteroFolder"), s.sourceFolder || this.plugin.app.vault.adapter.basePath, this, "zotero");
				if (folder) await commit(folder);
			} finally { browse.disabled = false; }
		});
		const addIcon = (icon, label, action) => row.addButton(button => {
			button.buttonEl.addClass("recto-zotero-icon-button");
			button.buttonEl.addClass("clickable-icon");
			button.buttonEl.setAttr("aria-label", label);
			if (icon === "folder-open") button.buttonEl.setAttr("aria-expanded", "false");
			__recto_ui_brand.setChromeIcon(button.buttonEl.createSpan({ cls: "rc-icon" }), icon);
			button.onClick(() => action(button));
		});
		addIcon("refresh-cw", __recto_ui_i18n.rectoUiText("settings.zoteroDetectAgain"), async button => {
			if (button.buttonEl.disabled) return;
			button.setDisabled(true);
			button.buttonEl.setAttr("aria-busy", "true");
			try {
				if (this.plugin.getZoteroConnectionState?.() === "permission") await this.recheckZoteroConnection();
				else await this.redetectZoteroSource(s);
			}
			finally { button.setDisabled(false); button.buttonEl.setAttr("aria-busy", "false"); }
		});
		addIcon("folder-open", __recto_ui_i18n.rectoUiText("settings.zoteroEditPath"), button => {
			folderButton = button;
			if (saving) return;
			if (!editor.hidden) { closeEditor(); return; }
			editor.hidden = false;
			input.value = s.sourceFolder || "";
			input.toggleClass("is-rejected", false);
			button.buttonEl.setAttr("aria-expanded", "true");
			input.focus?.();
			input.select?.();
		});
		this.refreshZoteroSourceDescription();
		return row;
	}

	async recheckZoteroConnection() {
		try {
			await this.plugin.readZoteroMetadata();
			__recto_ui_i18n.showRectoNotice(__recto_ui_i18n.rectoUiText(this.plugin.getZoteroConnectionState() === "connected" ? "import.localApiConnected" : "settings.zoteroCheckHint"), { tone: "success" });
		} catch (error) {
			__recto_ui_i18n.showRectoNotice(__recto_zotero_database.getZoteroUserFacingErrorMessage(error), { tone: "attention" });
		} finally {
			this.refreshZoteroSourceDescription();
			this.refreshAllSetupStatus();
		}
	}

	refreshZoteroSourceDescription() {
		if (!this.zoteroSourceDescription) return;
		const s = this.plugin.settings;
		const desc = this.zoteroSourceDescription;
		desc.empty();
		const permission = this.plugin.getZoteroConnectionState?.() === "permission";
		if (this.zoteroPermissionGuide) this.zoteroPermissionGuide.hidden = !permission;
		const optedIn = __recto_zotero_database.resolveZoteroLibraryImportOptIn({ optedIn: this.plugin.zoteroLibraryImportOptedIn === true, folderMap: this.plugin.folderMap });
		if (this.zoteroImportButton && !this.busySettingButtons?.has(this.zoteroImportButton)) {
			this.zoteroImportButton.setButtonText(__recto_ui_i18n.rectoUiText(permission ? "settings.zoteroDetectAgain" : optedIn ? "settings.checkNow" : this.plugin.hasNodeSqlite ? "settings.importNow" : "settings.runtimeUnsupported"));
		}
		if (permission) {
			desc.createSpan({ text: __recto_ui_i18n.rectoUiText("settings.zoteroPermission") });
			this.zoteroSourceWarning.hidden = true;
			return;
		}
		let storage = "";
		try { storage = this.plugin.getZoteroStoragePath(); } catch { /* Missing or stale source. */ }
		const path = storage || s.sourceFolder || __recto_ui_i18n.rectoUiText("settings.zoteroNoPath");
		const location = desc.createSpan({ cls: "recto-zotero-source-path", text: __recto_ui_i18n.rectoUiText("settings.zoteroLocation", { path }) });
		location.setAttr("title", path);
		desc.createSpan({ cls: "recto-zotero-source-purpose", text: __recto_ui_i18n.rectoUiText(optedIn ? "settings.zoteroCheckHint" : "settings.zoteroImportHint") });
		let warning = "";
		if (this.plugin.hasNodeSqlite === false) warning = __recto_ui_i18n.rectoUiText("import.runtimeUpgrade");
		else if (s.sourceFolder && !__recto_utils.isReadableZoteroSource(storage)) warning = __recto_ui_i18n.rectoUiText("settings.zoteroInvalidSource");
		else if (s.sourceFolder && !__recto_utils.isReadableDirectory(storage)) warning = __recto_ui_i18n.rectoUiText("settings.zoteroStorageMissing");
		this.zoteroSourceWarning.empty();
		this.zoteroSourceWarning.hidden = !warning;
		if (warning) this.zoteroSourceWarning.createSpan({ text: warning });
	}

	getDetectedZoteroSourceCandidate() {
		if (!this.plugin.getZoteroDefaultPathCandidates) return null;
		try {
			const candidates = this.plugin.getZoteroDefaultPathCandidates();
			return __recto_utils.selectZoteroSourceCandidate(candidates);
		} catch (error) {
			console.warn("Recto: Zotero default path detection failed", __recto_diagnostics.getSanitizedErrorMessage(error));
			return null;
		}
	}

	getReadableZoteroStoragePath(source) {
		const text = String(source || "").trim();
		if (!text) return "";
		const dataDir = __recto_utils.normalizeZoteroDataDirCandidate(text);
		return dataDir && __recto_utils.isReadableZoteroSource(dataDir) ? __recto_runtime.nodePath.join(dataDir, "storage") : "";
	}

	autoFillDetectedZoteroSourceIfNeeded(settings) {
		if (this.plugin && typeof this.plugin.autoFillDetectedZoteroSourceIfNeeded === "function") {
			return this.plugin.autoFillDetectedZoteroSourceIfNeeded(settings);
		}
		if (!settings || settings.sourceFolder) return null;
		const candidate = this.getDetectedZoteroSourceCandidate();
		if (!candidate || !candidate.storageDir) return null;
		const storage = this.getReadableZoteroStoragePath(candidate.storageDir);
		if (!storage) return null;
		settings.sourceFolder = this.plugin.normalizeZoteroSourceFolder
			? this.plugin.normalizeZoteroSourceFolder(storage)
			: storage;
		const savePromise = (async () => this.plugin.save())().catch(() => {
			if (settings.sourceFolder === storage) settings.sourceFolder = "";
			__recto_ui_i18n.setRectoInlineFeedback(this, "zotero", __recto_ui_i18n.rectoUiText("settings.zoteroSaveFailed"));
			return false;
		});
		return { ...candidate, storageDir: storage, savePromise };
	}

	async redetectZoteroSource(settings) {
		try {
			const candidates = this.plugin.getZoteroDefaultPathCandidates();
			let candidate = __recto_utils.selectZoteroSourceCandidate(candidates);
			if (!candidates.length) {
				__recto_ui_i18n.setRectoInlineFeedback(this, "zotero", __recto_ui_i18n.rectoUiText("settings.zoteroMissingDesc"));
				return false;
			}
			if (!candidate) {
				const choice = await this.plugin.openDecision(() => ({
					title: __recto_ui_i18n.rectoUiText("settings.zoteroChooseDetected"),
					intro: __recto_ui_i18n.rectoUiText("settings.zoteroChooseDetectedDesc"),
					actions: [
						{ label: __recto_ui_i18n.rectoUiText("settings.cancelChange"), value: "cancel", defaultFocus: true },
						...candidates.map((item, index) => ({ label: item.dataDir, value: String(index) })),
					],
				}));
				candidate = candidates.find((_, index) => String(index) === choice);
				if (!candidate) return false;
			}
			const saved = await this.updateSourceFolder(candidate.storageDir, settings);
			if (saved) {
				if (this.zoteroSourceDescription) { this.refreshZoteroSourceDescription(); this.refreshAllSetupStatus(); }
				else this.display();
			}
			return saved;
		} catch {
			__recto_ui_i18n.setRectoInlineFeedback(this, "zotero", __recto_ui_i18n.rectoUiText("settings.zoteroSaveFailed"));
			return false;
		}
	}

	async updateSourceFolder(next, settings) {
		const prev = settings.sourceFolder || "";
		const normalized = this.plugin.normalizeZoteroSourceFolder(next);
		const storage = this.getReadableZoteroStoragePath(normalized);
		if (String(next || "").trim() && (!normalized || !storage)) {
			__recto_ui_i18n.setRectoInlineFeedback(this, "zotero", __recto_ui_i18n.rectoUiText("settings.zoteroInvalidSource"));
			return false;
		}
		if (normalized === prev || (normalized && normalized === this.plugin.normalizeZoteroSourceFolder(prev))) return true;
		let recordsCleared = false;
		if (normalized && prev && ((this.plugin.convertedFolders || []).length || Object.keys(this.plugin.folderMap || {}).length)) {
			const choice = await this.plugin.openDecision(() => ({
				title: __recto_ui_i18n.rectoUiText("settings.changeZoteroLibrary"),
				intro: __recto_ui_i18n.rectoUiText("settings.zoteroSourceChanged"),
				details: [__recto_ui_i18n.rectoUiText("settings.zoteroChangeWarning")],
				actions: [
					{ label: __recto_ui_i18n.rectoUiText("settings.cancelChange"), value: "cancel" },
					// 默认焦点落在这一项而不是第一项「取消更换」：三项里它才是「换库又不丢东西」的
					// 正解；而「清空记录并更换」会连不可重建的阅读状态一起清掉，绝不能落在回车底下。
					{ label: __recto_ui_i18n.rectoUiText("settings.keepRecords"), value: "keep", defaultFocus: true },
					{ label: __recto_ui_i18n.rectoUiText("settings.clearRecords"), value: "clear", warning: true },
				],
			}));
			if (!choice || choice === "cancel") {
				return false;
			}
			if (choice === "clear") {
				recordsCleared = true;
			}
		}
		try { await this.plugin.save(() => {
			if (settings.sourceFolder !== prev) throw new Error("Zotero source changed while choosing a folder");
			const previousRecords = recordsCleared ? {
				convertedFolders: this.plugin.convertedFolders, folderMap: this.plugin.folderMap,
				readingStates: this.plugin.readingStates, paperFlags: this.plugin.paperFlags,
			} : null;
			const cleared = { convertedFolders: [], folderMap: {}, readingStates: {}, paperFlags: {} };
			settings.sourceFolder = normalized;
			if (recordsCleared) Object.assign(this.plugin, cleared);
			return () => {
				if (settings.sourceFolder === normalized) settings.sourceFolder = prev;
				if (previousRecords) {
					this.plugin.convertedFolders = [...new Set([...(previousRecords.convertedFolders || []), ...(this.plugin.convertedFolders || [])])];
					// Restore removed entries without overwriting registrations made while save was pending.
					// The applied state was empty; cleared itself may already contain concurrent writes.
					for (const key of ["folderMap", "readingStates", "paperFlags"]) {
						this.plugin[key] = __recto_backend_tasks.rollbackObjectChanges(this.plugin[key], previousRecords[key], {});
					}
				}
			};
		}); }
		catch {
			__recto_ui_i18n.setRectoInlineFeedback(this, "zotero", __recto_ui_i18n.rectoUiText("settings.zoteroSaveFailed"));
			return false;
		}
		if (recordsCleared) await this.plugin.writePaperJsonlIndex();
		return true;
	}

	renderReaderTheme(container, s) {
		// 只挂 recto-reader-preview；阅读层 recto-reader 由 refreshReaderPreview 按主题开关增删。
		const preview = container.createDiv({ cls: "recto-reader-preview" });
		const previewView = preview.createDiv({ cls: "markdown-preview-view" });
		const previewSizer = previewView.createDiv({ cls: "markdown-preview-sizer" });
		// 样例文字够看清中英混排、链接色、段首缩进与两端对齐即可——预览框本来就窄，
		// 写长了会占掉半屏设置页。两段是下限：只有一段看不出缩进，也看不出段间距。
		previewSizer.createEl("h2", { text: __recto_ui_i18n.rectoUiText("settings.readerExampleTitle") });
		const previewParagraph = previewSizer.createEl("p", {
			text: __recto_ui_i18n.rectoUiText("settings.readerExampleFirst"),
		});
		previewParagraph.createEl("a", { text: __recto_ui_i18n.rectoUiText("settings.readerExampleLink") });
		previewParagraph.createSpan({ text: "。" });
		previewSizer.createEl("p", {
			text: __recto_ui_i18n.rectoUiText("settings.readerExampleSecond"),
		});
		this.readerPreviewEl = preview;
		this.readerPreviewNoteEl = container.createEl("p", { cls: "recto-reader-preview-note" });
		this.refreshReaderPreview();

		new __recto_runtime.obsidian.Setting(container).setName(__recto_ui_i18n.rectoUiText("settings.theme"))
			.setDesc(__recto_ui_i18n.rectoUiText("settings.themeDesc"))
			.addDropdown(dropdown => {
				for (const key of Object.keys(__recto_reader_theme.READER_THEMES)) dropdown.addOption(key, __recto_ui_i18n.rectoUiText(`settings.readerTheme.${key}`));
				dropdown.setValue(__recto_reader_theme.READER_THEMES[s.readerTheme] ? s.readerTheme : "off");
				dropdown.onChange(async value => {
					s.readerTheme = value;
					await this.plugin.save();
					this.plugin.applyReaderTheme();
					// 关掉主题后下面的排版项整体消失，只重画预览是不够的。
					this.display();
				});
			});
		// 主题关掉时下面这些都是空谈——排版层根本没挂上去。沿用处理偏好那一段的渐进披露写法。
		if (!__recto_reader_theme.isReaderThemeActive(s)) return;
		this.renderReaderPresetSetting(container, __recto_ui_i18n.rectoUiText("settings.textWidth"), "", __recto_reader_theme.READER_WIDTH_PRESETS, () => __recto_reader_theme.getReaderWidthPx(s), value => { s.readerWidthPx = value; });
		this.renderReaderPresetSetting(container, __recto_ui_i18n.rectoUiText("settings.lineHeight"), "", __recto_reader_theme.READER_LINE_HEIGHT_PRESETS, () => __recto_reader_theme.getReaderLineHeight(s), value => { s.readerLineHeight = value; });
		this.renderReaderPresetSetting(container, __recto_ui_i18n.rectoUiText("settings.fontScale"), "", __recto_reader_theme.READER_FONT_SCALE_PRESETS, () => __recto_reader_theme.getReaderFontScale(s), value => { s.readerFontScale = value; });
		// 作用范围排在三档排版之后：它决定「哪些文档吃这套排版」，是调完观感才要想的事。
		new __recto_runtime.obsidian.Setting(container).setName(__recto_ui_i18n.rectoUiText("settings.scope"))
			.addDropdown(dropdown => {
				dropdown.addOption("library", __recto_ui_i18n.rectoUiText("settings.libraryOnly"));
				dropdown.addOption("vault", __recto_ui_i18n.rectoUiText("settings.wholeVault"));
				dropdown.setValue(s.readerScope === "vault" ? "vault" : "library");
				dropdown.onChange(async value => {
					s.readerScope = value;
					await this.plugin.save();
					this.plugin.applyReaderTheme();
				});
			});
	}

	renderReaderPresetSetting(container, name, desc, presets, getValue, applyValue) {
		const setting = new __recto_runtime.obsidian.Setting(container).setName(name);
		if (desc) setting.setDesc(desc);
		if (setting.settingEl && setting.settingEl.addClass) setting.settingEl.addClass("recto-reader-presets");
		const current = getValue();
		const buttons = [];
		for (const preset of presets) {
			setting.addButton(button => {
				buttons.push({ button, preset });
				button.setButtonText(__recto_ui_i18n.rectoUiText(`settings.readerPreset.${preset.label}`));
				if (typeof button.setTooltip === "function") button.setTooltip(String(preset.value));
				if (Math.abs(preset.value - current) < 0.001) button.setCta();
				button.onClick(async () => {
					applyValue(preset.value);
					await this.plugin.save();
					this.plugin.applyReaderTheme();
					this.refreshReaderPreview();
					for (const item of buttons) {
						const el = item.button.buttonEl;
						if (el && el.classList) el.classList.toggle("mod-cta", item.preset.value === preset.value);
					}
				});
			});
		}
	}

	// 主题关掉时预览框不藏起来，只脱掉阅读层——留在屏幕上的就是 Obsidian 原生排版，
	// 「开 / 关」当场可对比。原先加 .is-hidden 把整块藏了，下面那行说明却照旧显示，
	// 看到的是一段说明配一块空白，用户当成了 bug（T82-D-R）。
	refreshReaderPreview() {
		const el = this.readerPreviewEl;
		if (!el) return;
		const s = this.plugin.settings;
		const active = __recto_reader_theme.isReaderThemeActive(s);
		if (typeof el.toggleClass === "function") el.toggleClass(__recto_reader_theme.READER_THEME_CLASS, active);
		else if (el.classList) el.classList.toggle(__recto_reader_theme.READER_THEME_CLASS, active);
		if (typeof el.setAttr === "function") el.setAttr("data-rc-theme", active ? s.readerTheme : "");
		if (el.style && typeof el.style.setProperty === "function" && typeof el.style.removeProperty === "function") {
			if (active) {
				// 预览框里栏宽用百分比而不是 px：这个盒子比正文窄得多，五档 px 值进来会全部撑满。
				el.style.setProperty("--rc-measure", __recto_reader_theme.getReaderPreviewMeasure(s));
				el.style.setProperty("--rc-line-height", String(__recto_reader_theme.getReaderLineHeight(s)));
				el.style.setProperty("--rc-font-scale", String(__recto_reader_theme.getReaderFontScale(s)));
			} else {
				// 原生排版不该被上一个主题的栏宽夹住，三个变量一起摘掉，CSS 侧回落到 100%。
				el.style.removeProperty("--rc-measure");
				el.style.removeProperty("--rc-line-height");
				el.style.removeProperty("--rc-font-scale");
			}
		}
		this.setElementText(this.readerPreviewNoteEl, __recto_reader_theme.describeReaderPreviewNote(s));
	}

	renderRibbonButtons(container, s) {
		s.ribbonButtons = { ...__recto_settings_defaults.DEFAULT_SETTINGS.ribbonButtons, ...(s.ribbonButtons || {}) };
		const setting = new __recto_runtime.obsidian.Setting(container).setName(__recto_ui_i18n.rectoUiText("settings.showSidebarButtons"));
		if (setting.settingEl && setting.settingEl.addClass) setting.settingEl.addClass("recto-reader-presets");
		const chips = {
			hub: __recto_ui_i18n.rectoUiText("settings.ribbonHub"),
			addPapers: __recto_ui_i18n.rectoUiText("settings.ribbonAddPapers"),
			dualPane: __recto_ui_i18n.rectoUiText("settings.ribbonDualPane"),
			pdfCompare: __recto_ui_i18n.rectoUiText("settings.ribbonPdfCompare"),
			externalPdf: __recto_ui_i18n.rectoUiText("settings.ribbonExternalPdf"),
		};
		const buttons = [];
		for (const btn of __recto_ui_brand.RIBBON_BUTTONS) {
			setting.addButton(button => {
				buttons.push({ button, key: btn.key });
				button.setButtonText(chips[btn.key] || btn.name);
				if (typeof button.setTooltip === "function") button.setTooltip(__recto_ui_i18n.rectoUiText({ hub: "hub.viewTitle", addPapers: "paperIntake.open", dualPane: "command.toggleDualPane", pdfCompare: "command.togglePdfCompare", externalPdf: "command.convertExternalPdf" }[btn.key]));
				if (s.ribbonButtons[btn.key]) button.setCta();
				button.onClick(async () => {
					s.ribbonButtons[btn.key] = !s.ribbonButtons[btn.key];
					await this.plugin.save();
					this.plugin.registerRibbonButtons();
					for (const item of buttons) {
						const el = item.button.buttonEl;
						const on = !!s.ribbonButtons[item.key];
						if (el && el.classList) el.classList.toggle("mod-cta", on);
						else if (el && typeof el.toggleClass === "function") el.toggleClass("mod-cta", on);
					}
				});
			});
		}
	}

	// T124：论文命名。改命名方式只影响之后入库的论文；已有论文走「预览改名…」弹窗。
	// 定点更新示例与模板行，不调 display()（会把高级设置重新折叠、滚动甩回页首）。
	renderPaperNamingSettings(container, s) {
		container.createEl("h4", { text: __recto_ui_i18n.rectoUiText("settings.paperNaming") });
		const naming = () => __recto_library_naming.normalizePaperNamingSettings(s.paperNaming);
		const sample = Object.values(this.plugin.folderMap || {}).find(info => info?.zoteroMetadata?.creators?.length && info.zoteroTitle)
			|| { zoteroTitle: "Attention Is All You Need", zoteroMetadata: { fields: { date: "2017" },
				creators: ["Vaswani", "Shazeer", "Parmar"].map(lastName => ({ creatorType: "author", lastName, name: lastName })) } };
		const describe = () => {
			const current = naming();
			const first = __recto_library_naming.buildPaperStemCandidates(sample, current)[0];
			const example = first ? first.stem : __recto_utils.sanitizeStem(__recto_hub_model.stripHubTitleMarkup(sample.zoteroTitle));
			return __recto_ui_i18n.rectoUiText("settings.paperNamingPresetDesc", { example });
		};
		let templateRow;
		const presetRow = new __recto_runtime.obsidian.Setting(container)
			.setName(__recto_ui_i18n.rectoUiText("settings.paperNamingPreset"))
			.setDesc(describe())
			.addDropdown(dropdown => {
				for (const preset of __recto_library_naming.PAPER_NAMING_PRESETS) dropdown.addOption(preset, __recto_ui_i18n.rectoUiText(`settings.paperNaming.${preset}`));
				dropdown.setValue(naming().preset);
				dropdown.onChange(async value => {
					const previous = s.paperNaming;
					s.paperNaming = { ...naming(), preset: value };
					try { await this.plugin.save(); }
					catch {
						s.paperNaming = previous;
						dropdown.setValue(naming().preset);
						__recto_ui_i18n.showRectoNotice(__recto_ui_i18n.rectoUiText("queue.saveFailed"), { tone: "error" });
						return;
					}
					presetRow.setDesc(describe());
					templateRow?.settingEl?.toggleClass?.("is-hidden", value !== "custom");
				});
			});
		templateRow = new __recto_runtime.obsidian.Setting(container)
			.setName(__recto_ui_i18n.rectoUiText("settings.paperNamingTemplate"))
			.setDesc(__recto_ui_i18n.rectoUiText("settings.paperNamingTemplateDesc", { author: "{author}", year: "{year}", title: "{title}", shortTitle: "{shortTitle}", citekey: "{citekey}" }))
			.addText(text => {
				text.setPlaceholder(__recto_library_naming.PAPER_NAMING_TEMPLATES["author-year-title"]);
				text.setValue(naming().template);
				// 失焦才落盘：逐键保存会在敲到一半时用半截模板给新论文命名。
				text.inputEl.addEventListener("blur", async () => {
					const value = text.getValue();
					if (value === naming().template) return;
					s.paperNaming = { ...naming(), template: value };
					await this.plugin.save();
					presetRow.setDesc(describe());
				});
			});
		templateRow.settingEl?.toggleClass?.("is-hidden", naming().preset !== "custom");
		new __recto_runtime.obsidian.Setting(container)
			.setName(__recto_ui_i18n.rectoUiText("settings.paperNamingApply"))
			.setDesc(__recto_ui_i18n.rectoUiText("settings.paperNamingApplyDesc"))
			.addButton(button => button.setButtonText(__recto_ui_i18n.rectoUiText("settings.paperNamingApplyButton"))
				.onClick(() => this.plugin.openPaperRenameModal(Object.keys(this.plugin.folderMap || {}))));
		// T129：参考文献默认格式，示例用同一篇样例论文现排。
		const describeCitation = () => __recto_ui_i18n.rectoUiText("settings.citationStyleDesc", {
			example: __recto_library_citations.formatPaperBibliography([__recto_library_citations.buildPaperCslItem(sample)], __recto_library_citations.resolvePaperCitationStyle(s.citationStyle, __recto_ui_i18n.activeRectoUiLocale)).text });
		const citationRow = new __recto_runtime.obsidian.Setting(container)
			.setName(__recto_ui_i18n.rectoUiText("settings.citationStyle"))
			.setDesc(describeCitation())
			.addDropdown(dropdown => {
				dropdown.addOption("auto", __recto_ui_i18n.rectoUiText("settings.citationStyle.auto"));
				for (const style of __recto_library_citations.PAPER_CITATION_STYLES) dropdown.addOption(style, __recto_ui_i18n.rectoUiText(`hub.cite.${style}`));
				dropdown.setValue(__recto_library_citations.normalizePaperCitationStyle(s.citationStyle));
				dropdown.onChange(async value => {
					const previous = s.citationStyle;
					s.citationStyle = value;
					try { await this.plugin.save(); }
					catch {
						s.citationStyle = previous;
						dropdown.setValue(__recto_library_citations.normalizePaperCitationStyle(previous));
						__recto_ui_i18n.showRectoNotice(__recto_ui_i18n.rectoUiText("queue.saveFailed"), { tone: "error" });
						return;
					}
					citationRow.setDesc(describeCitation());
					this.plugin.refreshHubViews?.();
				});
			});
	}

	renderAdvancedSettings(container, s, autoDetectedZoteroSource = null) {
		container.createEl("h4", { text: __recto_ui_i18n.rectoUiText("settings.interface") });
		const languageRow = new __recto_runtime.obsidian.Setting(container)
			.setName(__recto_ui_i18n.rectoUiText("settings.uiLanguage"))
			.setDesc(__recto_ui_i18n.rectoUiText("settings.uiLanguageDesc"))
			.addDropdown(dropdown => {
				dropdown.addOption("follow", __recto_ui_i18n.rectoUiText("settings.followObsidian"));
				for (const locale of __recto_ui_i18n.RECTO_UI_LANGUAGES) dropdown.addOption(locale, __recto_ui_i18n.RECTO_UI_LANGUAGE_NAMES[locale]);
				dropdown.setValue(__recto_ui_i18n.normalizeRectoUiPreference(s.uiLanguage));
				dropdown.onChange(value => { void this.plugin.setUiLanguagePreference(value); });
			});
		if (languageRow.settingEl && languageRow.settingEl.addClass) languageRow.settingEl.addClass("recto-settings-language");
		// 界面外观（T146）：强调色与论文库底色是两个独立维度，保存失败都回滚并提示。
		const addAppearanceDropdown = (key, fallback, values) => new __recto_runtime.obsidian.Setting(container)
			.setName(__recto_ui_i18n.rectoUiText(`settings.${key}`))
			.setDesc(__recto_ui_i18n.rectoUiText(`settings.${key}Desc`))
			.addDropdown(dropdown => {
				for (const value of values) dropdown.addOption(value, __recto_ui_i18n.rectoUiText(`settings.${key}.${value}`));
				dropdown.setValue(s[key] || fallback);
				dropdown.onChange(async value => {
					const previous = s[key];
					dropdown.setDisabled(true);
					s[key] = value;
					try { await this.plugin.save(); }
					catch (error) {
						s[key] = previous;
						dropdown.setValue(previous || fallback);
						__recto_ui_i18n.showRectoNotice(__recto_ui_i18n.rectoUiText("queue.saveFailed"), { tone: "error" });
						return;
					}
					finally { dropdown.setDisabled(false); }
					this.plugin.applyInterfaceAccent(container.ownerDocument);
				});
			});
		addAppearanceDropdown("interfaceAccent", "red", __recto_settings_defaults.RECTO_INTERFACE_ACCENTS);
		addAppearanceDropdown("interfaceSurface", "theme", __recto_settings_defaults.RECTO_INTERFACE_SURFACES);

		this.renderPaperNamingSettings(container, s);

		// T83-N-R：后处理只有这一个入口。它默认开着，绝大多数人不必看见；关掉是排错与效果对比用的，
		// 所以放高级设置而不是「处理偏好」——但改了之后必须在上传确认弹窗里如实告知当前档位。
		container.createEl("h4", { text: __recto_ui_i18n.rectoUiText("settings.conversion") });
		new __recto_runtime.obsidian.Setting(container).setName(__recto_ui_i18n.rectoUiText("settings.pdfCleanup"))
			.setDesc(__recto_ui_i18n.rectoUiText("settings.pdfCleanupDesc"))
			.addToggle(t => t.setValue(s.enhancedPostprocess !== false)
				.onChange(async value => { s.enhancedPostprocess = value; await this.plugin.save(); }));

		container.createEl("h4", { text: __recto_ui_i18n.rectoUiText("progress.translate") });
		// 定点显示详略，避免重画设置页使开关失焦或高级设置重新折叠。
		let summaryDepthRow;
		new __recto_runtime.obsidian.Setting(container).setName(__recto_ui_i18n.rectoUiText("settings.autoSummary"))
			.setDesc(__recto_ui_i18n.rectoUiText("settings.autoSummaryDesc"))
			.addToggle(t => t.setValue(s.generateSummaryOnTranslate === true).onChange(async value => {
				s.generateSummaryOnTranslate = value;
				summaryDepthRow.settingEl.hidden = !value;
				await this.plugin.save();
			}));
		summaryDepthRow = new __recto_runtime.obsidian.Setting(container).setName(__recto_ui_i18n.rectoUiText("settings.summaryDetail"))
			.addDropdown(dropdown => {
				for (const value of __recto_backend_model.BACKEND_SUMMARY_DEPTHS) dropdown.addOption(value, __recto_ui_i18n.rectoUiText(`settings.${value}`));
				dropdown.setValue(__recto_backend_model.normalizeBackendChoice(s.summaryDepth, __recto_backend_model.BACKEND_SUMMARY_DEPTHS, __recto_settings_defaults.DEFAULT_SETTINGS.summaryDepth));
				dropdown.onChange(async value => { s.summaryDepth = value; await this.plugin.save(); });
			});
		summaryDepthRow.settingEl.hidden = s.generateSummaryOnTranslate !== true;

		container.createEl("h4", { text: __recto_ui_i18n.rectoUiText("settings.reading") });
		new __recto_runtime.obsidian.Setting(container).setName(__recto_ui_i18n.rectoUiText("settings.readerHeaderActions"))
			.setDesc(__recto_ui_i18n.rectoUiText("settings.readerHeaderActionsDesc"))
			.addToggle(t => t.setValue(s.readerHeaderActions !== false).onChange(async value => {
				s.readerHeaderActions = value;
				await this.plugin.save();
				this.plugin.scheduleRectoReaderActions();
			}));
		new __recto_runtime.obsidian.Setting(container).setName(__recto_ui_i18n.rectoUiText("settings.readerSelectionToolbar"))
			.setDesc(__recto_ui_i18n.rectoUiText("settings.readerSelectionToolbarDesc"))
			.addToggle(t => t.setValue(s.readerSelectionToolbar !== false).onChange(async value => {
				s.readerSelectionToolbar = value;
				await this.plugin.save();
				if (!value) this.plugin.hideRectoSelectionToolbar?.();
			}));
		new __recto_runtime.obsidian.Setting(container).setName(__recto_ui_i18n.rectoUiText("settings.readerHeadingNav"))
			.setDesc(__recto_ui_i18n.rectoUiText("settings.readerHeadingNavDesc"))
			.addToggle(t => t.setValue(s.readerHeadingNav !== false).onChange(async value => {
				s.readerHeadingNav = value;
				await this.plugin.save();
				this.plugin.scheduleRectoHeadingNav?.();
			}));
		new __recto_runtime.obsidian.Setting(container).setName(__recto_ui_i18n.rectoUiText("settings.dualPaneHighlight"))
			.setDesc(__recto_ui_i18n.rectoUiText("settings.dualPaneHighlightDesc"))
			.addToggle(t => t.setValue(s.dualPaneHighlight !== false).onChange(async value => {
				s.dualPaneHighlight = value;
				if (!value && this.plugin.dualPaneSession) this.plugin.dualPaneSession.clearHighlight();
				await this.plugin.save();
			}));
		// 名字原来写的是「跳页时在 PDF 上叠高亮框」，与实际不符：这个开关管的是**每次点击**都画的
		// 那个框，而点击默认只高亮、不跳页（轮显的 phase 0），所以「跳页时」三个字是错的。
		new __recto_runtime.obsidian.Setting(container).setName(__recto_ui_i18n.rectoUiText("settings.pdfHighlight"))
			.setDesc(__recto_ui_i18n.rectoUiText("settings.pdfHighlightDesc"))
			.addToggle(t => t.setValue(s.pdfCompareHighlight !== false).onChange(async value => {
				s.pdfCompareHighlight = value;
				await this.plugin.save();
			}));

		// T84-E-A：自动更新的开关**只此一处**。通知栏上那颗「自动更新」按钮开的就是它，
		// 关只能来这里——只有开、没有关是缺陷，不是精简。检查更新挂在同一行，
		// 通知栏同一版本只提示一次，随手关掉的人得有条回头路。
		container.createEl("h4", { text: __recto_ui_i18n.rectoUiText("settings.updates") });
		__recto_ui_i18n.bindRectoInlineFeedback(this.plugin, "update", container);
		new __recto_runtime.obsidian.Setting(container).setName(__recto_ui_i18n.rectoUiText("settings.autoUpdate"))
			.setDesc(__recto_ui_i18n.rectoUiText("settings.autoUpdateDesc"))
			.addToggle(t => t.setValue(__recto_update.normalizeRectoPluginUpdateState(s.pluginUpdate).autoUpdate)
				.onChange(async value => {
					// 顺手清掉「忽略过的版本」：用户既然改了主意，就别让一条旧的静音继续生效。
					s.pluginUpdate = __recto_update.normalizeRectoPluginUpdateState({
						...__recto_update.normalizeRectoPluginUpdateState(s.pluginUpdate),
						autoUpdate: value,
						ignoredVersion: "",
					});
					await this.plugin.save();
				}))
			.addButton(b => b.setButtonText(__recto_ui_i18n.rectoUiText("settings.checkUpdates")).onClick(async () => {
				await this.plugin.checkRectoPluginUpdateFromSettings();
			}));
	}

}

Object.defineProperty(module.exports, "createFoldableSettingsSection", {
	enumerable: true,
	configurable: true,
	get() { return createFoldableSettingsSection; },
});
Object.defineProperty(module.exports, "createCollapsibleSettingsSection", {
	enumerable: true,
	configurable: true,
	get() { return createCollapsibleSettingsSection; },
});
Object.defineProperty(module.exports, "RectoSettingTab", {
	enumerable: true,
	configurable: true,
	get() { return RectoSettingTab; },
});
