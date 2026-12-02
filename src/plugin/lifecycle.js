"use strict";

// Lifecycle, persistence, account, updates, operations

// Extracted from RectoPlugin methods in main.js lines 15753-18271.

const __recto_account = require("../account.js");
const __recto_backend_client = require("../backend/client.js");
const __recto_backend_model = require("../backend/model.js");
const __recto_backend_tasks = require("../backend/tasks.js");
const __recto_diagnostics = require("../diagnostics.js");
const __recto_document_alignment = require("../document/alignment.js");
const __recto_document_metadata = require("../document/metadata.js");
const __recto_hub_model = require("../hub/model.js");
const __recto_hub_progress = require("../hub/progress.js");
const __recto_library_external = require("../library/external.js");
const __recto_library_naming = require("../library/naming.js");
const __recto_library_paths = require("../library/paths.js");
const __recto_library_public_api = require("../library/public-api.js");
const __recto_modals = require("../modals.js");
const __recto_providers = require("../providers/index.js");
const __recto_reader_compare = require("../reader/compare.js");
const __recto_reader_editor_extensions = require("../reader/editor-extensions.js");
const __recto_reader_theme = require("../reader/theme.js");
const __recto_runtime = require("../runtime.js");
const __recto_settings_defaults = require("../settings/defaults.js");
const __recto_settings_tab = require("../settings/tab.js");
const __recto_sleep = require("../sleep.js");
const __recto_tasks_ui = require("../tasks/ui.js");
const __recto_ui_brand = require("../ui/brand.js");
const __recto_ui_confetti = require("../ui/confetti.js");
const __recto_ui_i18n = require("../ui/i18n.js");
const __recto_update = require("../update.js");
const __recto_utils = require("../utils.js");
const __recto_zotero_database = require("../zotero/database.js");
const __recto_zotero_intake = require("../zotero/intake.js");
const __recto_zotero_metadata = require("../zotero/metadata.js");

const methods = {
	async onload() {
		this.isUnloading = false;
		this.activeOperation = null;
		__recto_backend_client.setRectoClientPluginVersion(this.manifest?.version);
		this.initializeOperationCoordination();
		this.asyncContextWindows = new Set();
		this.watchAsyncContextWindow(typeof window === "undefined" ? null : window);
		for (const item of this.app?.workspace?.floatingSplit?.children || []) this.watchAsyncContextWindow(item?.win);
		this.stemReservations = new Map();
		this.hasNodeSqlite = this.canUseNodeSqlite();
		this.settings = { ...__recto_settings_defaults.DEFAULT_SETTINGS };
		this.convertedFolders = [];
		this.folderMap = {};
		this.readingStates = {};
		this.paperFlags = {};
		this.rectoCollections = __recto_zotero_metadata.normalizeRectoCollectionStore(null);
		this.readingTouchedAt = {};
		this.paperOpenTrackingFrom = 0;
		this.paperActivitySaveTimer = null;
		this.zoteroImportProjectionPending = false;
		this.zoteroLibraryImportOptedIn = false;
		this.zoteroLastAutoCheckAt = 0;
		this.zoteroLastSqliteMtimeMs = null;
		this.zoteroAutoCheckStatus = "never";
		this.zoteroPendingAmbiguous = 0;
		this.zoteroPendingOrphaned = 0;
		this.zoteroAutoCheckTimer = null;
		this.pendingBackendTasks = [];
		this.localTaskIntents = [];
		// T84：库外转换的去重记录。不是论文对象，不参与任何投影层——只为了在花钱之前
		// 认出「这个 PDF 你已经转过了」。
		this.externalConversions = [];
		this.rectoUpdateCheckTimer = null;
		this.rectoPluginUpdateRunning = false;
		this.pendingBackendRecoveryTimer = null;
		this.pendingBackendRecoveryPromise = null;
		this.pendingBackendRecoveryController = null;
		this.pendingBackendLastRecoveryError = "";
		this.cloudProcessingConsentAccepted = false;
		this.cloudProcessingConsentPresented = false;
		this.cloudProcessingConsentPromise = null;
		this.shouldOpenOnboarding = false;
		this.paperJsonlRefreshSuspended = 0;
		this.paperJsonlRefreshPending = false;
		this.dualPaneSession = null;
		this.dualPaneEventRefs = [];
		this.dualPaneRebuildTimer = null;
		this.pdfCompareSession = null;
		this.pdfCompareEventRefs = [];
		this.pdfCompareRebuildTimer = null;
		this.compareSessions = __recto_document_alignment.normalizeRectoCompareSessions(null);
		this.alignmentSectionCache = null;
		this.imageWidthMapCache = new Map();
		// 浏览器登录的交接单只活在内存里（含 pollSecret），关插件即作废。
		this.pendingAuthHandoff = null;
		this.browserLoginListeners = new Set();
		await this.loadPluginData();
		this.initializeOperationDiagnostics();
		this.refreshUiLanguage({ initial: true });
		this.applyInterfaceAccent();
		this.registerEvent(this.app.workspace.on("layout-change", () => this.applyInterfaceAccent()));
		this.registerEvent(this.app.workspace.on("window-open", (...windows) => {
			for (const item of windows) {
				this.applyInterfaceAccent(item?.document || item?.win?.document);
				this.watchAsyncContextWindow(item?.win || item);
			}
		}));
		this.checkHostNetworkCapability();
		this.addSettingTab(new __recto_settings_tab.RectoSettingTab(this.app, this));
		if (typeof __recto_runtime.obsidian.addIcon === "function") __recto_runtime.obsidian.addIcon(__recto_ui_brand.RECTO_ICON_ID, __recto_ui_brand.RECTO_ICON_SVG);
		this.registerView(__recto_hub_model.RECTO_HUB_VIEW_TYPE, (leaf) => new (__recto_ui_confetti.getRectoHubViewClass())(leaf, this));
		this.addLocalizedCommand("open-hub", "command.openHub", () => { void this.activateRectoHub(); });
		this.addLocalizedCommand("start-hub-tour", "command.startHubTour", () => { void this.startRectoHubTour(); });
		this.addLocalizedCommand("open-account", "command.openAccount", () => this.openAccountModal());
		this.addLocalizedCommand("repair-pdfs", "command.repairPdfs", () => this.repairPdfs());
		this.addLocalizedCommand("import-zotero-library", "command.importZotero", () => this.importZoteroLibrary());
		this.addLocalizedCommand("add-papers", "command.addPapers", () => { void this.openPaperIntakeQuickAdd(); });
		this.addLocalizedCommand("process-intake-requests", "command.processIntakeRequests", () => { void this.processPaperIntakeRequests(); });
		if (typeof this.registerObsidianProtocolHandler === "function") {
			// T125：浏览器扩展用 obsidian://recto-intake?inbox=<文件夹> 告诉 Recto PDF 实际存在哪里（只作线索，要核对任务号）。
			this.registerObsidianProtocolHandler("recto-intake", params => {
				if (params && params.inbox) void this.acceptPaperIntakeInboxReport(params.inbox).catch(() => {});
				void this.processPaperIntakeRequests();
			});
		}
		if (this.app && this.app.vault && typeof this.app.vault.on === "function" && typeof this.registerEvent === "function") {
			const onAgentFile = file => {
				const filePath = String(file && file.path || "");
				if (filePath.includes(`/${__recto_zotero_intake.PAPER_INTAKE_AGENT_FOLDER}/`) && /\.request\.json$/.test(filePath)) this.schedulePaperIntakeAgentRun();
			};
			this.registerEvent(this.app.vault.on("create", onAgentFile));
			this.registerEvent(this.app.vault.on("rename", onAgentFile));
		}
		if (this.app && this.app.workspace && typeof this.app.workspace.onLayoutReady === "function") {
			this.app.workspace.onLayoutReady(() => { this.schedulePaperIntakeAgentRun(3000); });
		}
		this.startPaperIntakeInboxWatcher();
		// T84：库外 PDF 的入口。命令 id 一经发布永不改动（不变量 4），改的只能是显示名。
		// 拆成两条命令而不是一条加确认弹窗：转换与翻译是两段独立计费，「要不要译文」是用户的
		// 动作选择而不是一道确认，混成一条会让人点一次被扣两段费。
		this.addLocalizedCommand("convert-external-pdf", "command.convertExternalPdf", () => { void this.convertExternalPdfsFromCommand(); });
		this.addLocalizedCommand("translate-markdown-file", "command.translateMarkdown", () => { void this.translateActiveMarkdownFromCommand(); });
		this.addLocalizedCommand("convert-translate-external-pdf", "command.convertAndTranslateExternalPdf", () => { void this.convertExternalPdfsFromCommand({ requestTranslation: true }); });
		// T81 删掉了「Zotero 库索引」md 文件，这条命令留下的是纯数据同步；名字随之改掉，
		// 命令 id 不动——改 id 会让用户已有的快捷键绑定失效。
		this.addLocalizedCommand("sync-zotero-classification-index", "command.syncZotero", () => this.syncZoteroClassificationIndex());
		this.addLocalizedCommand("recover-pending-backend-tasks", "command.recoverPending", () => { void this.recoverPendingBackendTasksFromCommand(); });
		// T85-C：软取消原本只有状态栏浮层里那一个按钮，而浮层只有 hover / focus-within 打得开，
		// 键盘与读屏用户够不到，卡住时只能等自动放弃。命令与那个按钮走同一条软取消。
		this.addLocalizedCommand("cancel-queued-tasks", "command.cancelQueued", () => {
			void this.cancelQueuedTasksFromCommand().catch(() => { __recto_ui_i18n.showRectoNotice(__recto_ui_i18n.rectoUiText("queue.saveFailed"), { tone: "error" }); });
		});
		this.addLocalizedCommand("cycle-reader-theme", "command.cycleReaderTheme", () => { void this.cycleReaderTheme(); });
		this.addLocalizedCommand("toggle-dual-pane", "command.toggleDualPane", () => { void this.toggleRectoDualPane(); });
		this.addLocalizedCommand("toggle-pdf-compare", "command.togglePdfCompare", () => { void this.toggleRectoPdfCompare(); });
		// T161：阅读页页头按钮的三个动作也给命令，可以绑快捷键；只对当前打开的论文文件生效。
		this.addLocalizedCommand("open-current-paper-note", "command.openPaperNote", () => { void this.openActiveRectoPaperNote(); });
		this.addLocalizedCommand("copy-current-paper-reference", "command.copyPaperReference", () => { void this.copyActiveRectoPaperReference(); });
		this.addLocalizedCommand("cycle-current-paper-reading-status", "command.cyclePaperReadingStatus", () => { void this.cycleActiveRectoPaperReadingStatus(); });
		// 浏览器登录的回跳。深链只带公开的交接单 id，不带任何凭据——URL 会被系统与
		// Obsidian 记录，会话 token 绝不能走这条路；它的作用只是「立刻去轮询一次」。
		if (typeof this.registerObsidianProtocolHandler === "function") {
			this.registerObsidianProtocolHandler(__recto_ui_brand.RECTO_AUTH_PROTOCOL_ACTION, params => {
				void this.handleBrowserLoginCallback(params);
			});
		}
		this.registerMarkdownPostProcessor((el, ctx) => this.stampRectoAlignmentBlocks(el, ctx));
		this.registerMarkdownPostProcessor((el, ctx) => this.resizeRectoImages(el, ctx));
		// T83-L：不按路径限定在论文库里——U+FFFD 本身就是「这个字没解出来」的标准记号，
		// 在哪份笔记里都是同一个意思；判据是文本里有没有它，一次 includes 就短路了。
		this.registerMarkdownPostProcessor(el => __recto_reader_editor_extensions.markRectoUnknownGlyphsInElement(el));
		this.registerEvent(this.app.workspace.on("file-open", () => this.applyReaderTheme()));
		this.registerEvent(this.app.workspace.on("layout-change", () => this.applyReaderTheme()));
		this.registerEditorExtension(__recto_reader_editor_extensions.createReaderCaretLayerExtension());
		this.registerEditorExtension(__recto_reader_editor_extensions.createReaderYoloSelectionExtension());
		this.registerEditorExtension(__recto_reader_editor_extensions.createRectoImageSizeExtension(this));
		this.registerEditorExtension(__recto_reader_editor_extensions.createRectoAnchorExtension());
		this.registerEditorExtension(__recto_reader_editor_extensions.createRectoUnknownGlyphExtension());
		this.registerReadingStatusClickHandler();
		this.registerRectoReaderActions();
		this.registerRectoSelectionToolbar();
		this.registerRectoHeadingNav();
		this.registerRectoParagraphLinkRouting();
		this.registerRectoNoteReferences();
		this.registerPaperJsonlWatchers();
		this.app.workspace.onLayoutReady(async () => {
			this.suspendPaperJsonlRefresh();
			try {
				try { await this.recoverPaperReimport(); }
				catch (error) {
					__recto_ui_i18n.showRectoNotice(__recto_ui_i18n.rectoUiText("reimport.recoveryFailed", { error: __recto_diagnostics.getSanitizedErrorMessage(error) }), { tone: "error" });
					return;
				}
				// T124：上次改名中断——已提交的做完，未提交的整篇改回旧名。失败不挡其余启动步骤，恢复单保留。
				try { await this.recoverPaperRename(); }
				catch (error) {
					__recto_ui_i18n.showRectoNotice(__recto_ui_i18n.rectoUiText("rename.recoveryFailed", { error: __recto_diagnostics.getSanitizedErrorMessage(error) }), { tone: "error" });
				}
			}
			finally { await this.resumePaperJsonlRefresh({ flush: false }); }
			this.applyReaderTheme();
			// T86-C：「打开过」的信号。**挂在 onLayoutReady 里面**，再加一段静默期——启动恢复
			// 的标签也会发 file-open，不挡的话每次重启就把所有开着的论文盖成「刚刚读过」。
			this.paperOpenTrackingFrom = Date.now() + __recto_hub_model.HUB_ACTIVITY_STARTUP_QUIET_MS;
			this.registerEvent(this.app.workspace.on("file-open", file => {
				if (file && file.path) this.touchPaperReadAt(file.path);
			}));
			void this.restoreRectoCompareSessions().catch((error) => {
				console.warn("Recto: restore compare sessions failed", __recto_diagnostics.getSanitizedErrorMessage(error));
			});
			const initializePaperIndexes = this.zoteroImportProjectionPending
				? this.recoverZoteroImportProjections()
				: this.writePaperJsonlIndex();
			void initializePaperIndexes.catch((error) => {
				console.warn("Recto: initialize paper indexes failed", __recto_diagnostics.getSanitizedErrorMessage(error));
			});
			// T85-R：启动不再无条件弹知情确认。那段话只有在真要上传时才有信息价值——启动就弹
			// 会被当成 EULA 无脑点掉，反而削弱知情本身；而四个上传入口本来就各自惰性问过。
			// **只有还压着断点任务时才问**，因为恢复会立刻上传或领取结果。新装用户没有断点
			// 任务，所以装完打开 Obsidian 一个弹窗都不出现（引导也改到打开论文库时才来）。
			if (this.pendingBackendTasks?.length || this.localTaskIntents?.length) {
				void this.ensureCloudProcessingConsent({ interactive: true, startup: true }).then(accepted => {
					if (!accepted) return;
					this.scheduleLocalTaskQueue();
					return this.recoverPendingBackendTasks();
				}).catch((error) => {
					console.warn("Recto: recover pending backend tasks failed", __recto_diagnostics.getSanitizedErrorMessage(error));
				});
			}
			// 与 recoverPendingBackendTasks 错开：启动后再等约 10 秒做一次 Zotero 自动检查。
			this.zoteroAutoCheckTimer = setTimeout(() => {
				this.zoteroAutoCheckTimer = null;
				void this.maybeRunZoteroAutoCheck().catch((error) => {
					console.warn("Recto: zotero auto-check failed", __recto_diagnostics.getSanitizedErrorMessage(error));
				});
			}, __recto_zotero_database.ZOTERO_AUTO_CHECK_STARTUP_DELAY_MS);
			// T84-E-A：先揭掉自重载时盖上的过渡幕布（无条件，没盖过就是一次空查询），
			// 再说那句「已更新到 x.y.z」；最后等一会儿查一次有没有新版本，查完就完，不轮询。
			this.clearRectoUpdateVeil();
			void this.announceRectoPluginUpdateInstalled().catch(error => {
				console.warn("Recto: announce plugin update failed", __recto_diagnostics.getSanitizedErrorMessage(error));
			});
			this.rectoUpdateCheckTimer = setTimeout(() => {
				this.rectoUpdateCheckTimer = null;
				void this.checkRectoPluginUpdateOnStartup().catch(error => {
					console.warn("Recto: plugin update check failed", __recto_diagnostics.getSanitizedErrorMessage(error));
				});
			}, __recto_update.RECTO_PLUGIN_UPDATE_STARTUP_DELAY_MS);
		});
		this.registerRibbonButtons();
		this.watchObsidianUiLanguage();
		// T139：公开只读 API（docs/EXTENDING.md）。最后挂：其他插件收到 api-ready 时，设置与论文对象都已就绪。
		const publicApi = __recto_library_public_api.createRectoPublicApi(this);
		this.api = publicApi.api;
		this.disposePublicApi = publicApi.dispose;
		this.app.workspace.trigger(__recto_library_public_api.RECTO_API_READY_EVENT, this.api);
	},
	addLocalizedCommand(id, key, callback) {
		const command = { id, name: __recto_ui_i18n.rectoUiText(key), callback };
		this.addCommand(command);
		if (!this.rectoUiCommands) this.rectoUiCommands = [];
		this.rectoUiCommands.push({ command, key });
	},
	applyInterfaceAccent(extraDocument) {
		// Obsidian startup snapshots preserve the document root's class list.
		const documents = new Set(this.interfaceAccentDocuments || []);
		if (typeof document !== "undefined") documents.add(document);
		if (extraDocument) documents.add(extraDocument);
		this.app.workspace.iterateAllLeaves?.(leaf => {
			const doc = leaf.view?.containerEl?.ownerDocument;
			if (doc) documents.add(doc);
		});
		const accent = __recto_settings_defaults.RECTO_INTERFACE_ACCENTS.includes(this.settings.interfaceAccent) ? this.settings.interfaceAccent : "red";
		const activeClass = `recto-accent-${accent}`;
		// T146：底色与强调色走同一条路，同一批窗口一起切换。
		const surfaceClass = this.settings.interfaceSurface === "neutral" ? "recto-surface-neutral" : "";
		this.interfaceAccentDocuments = new Set();
		for (const doc of documents) {
			if (!doc.documentElement || doc.defaultView?.closed) continue;
			for (const className of __recto_settings_defaults.RECTO_INTERFACE_ACCENT_CLASSES) doc.documentElement.classList.toggle(className, className === activeClass);
			for (const className of __recto_settings_defaults.RECTO_INTERFACE_SURFACE_CLASSES) doc.documentElement.classList.toggle(className, className === surfaceClass);
			this.interfaceAccentDocuments.add(doc);
		}
	},

	refreshUiLanguage(options = {}) {
		const hostLanguage = typeof __recto_runtime.obsidian.getLanguage === "function" ? __recto_runtime.obsidian.getLanguage() : "zh-CN";
		const next = __recto_ui_i18n.resolveRectoUiLocale(this.settings && this.settings.uiLanguage, hostLanguage);
		if (!options.initial && next === this.uiLocale) return;
		this.uiLocale = next;
		__recto_ui_i18n.activeRectoUiLocale = next;
		for (const item of this.rectoUiCommands || []) {
			const name = __recto_ui_i18n.rectoUiText(item.key);
			item.command.name = name;
			const fullId = this.manifest && this.manifest.id ? `${this.manifest.id}:${item.command.id}` : "";
			const registered = fullId && this.app && this.app.commands && this.app.commands.commands
				? this.app.commands.commands[fullId] : null;
			if (registered) registered.name = name;
		}
		if (options.initial) return;
		this.registerRibbonButtons();
		this.scheduleRectoReaderActions();
		this.refreshSettingsTabIfOpen({ preserveUiFocus: true });
		for (const view of this.getOpenHubViews()) {
			if (typeof view.refreshUiLanguage === "function") view.refreshUiLanguage();
		}
		if (this.activeStatusProgress) this.activeStatusProgress.renderStatusBar();
		for (const modal of this.openUiModals || []) {
			if (typeof modal.refreshUiLanguage === "function") modal.refreshUiLanguage();
		}
	},
	trackUiModal(modal) {
		if (!this.openUiModals) this.openUiModals = new Set();
		this.openUiModals.add(modal);
	},
	untrackUiModal(modal) {
		if (this.openUiModals) this.openUiModals.delete(modal);
	},
	async setUiLanguagePreference(value) {
		this.settings.uiLanguage = __recto_ui_i18n.normalizeRectoUiPreference(value);
		await this.save();
		this.refreshUiLanguage();
	},
	watchObsidianUiLanguage() {
		if (typeof window !== "undefined" && typeof this.registerDomEvent === "function") {
			this.registerDomEvent(window, "languagechange", () => this.refreshUiLanguage());
		}
		if (typeof document !== "undefined" && document.documentElement && typeof MutationObserver !== "undefined") {
			const observer = new MutationObserver(() => this.refreshUiLanguage());
			observer.observe(document.documentElement, { attributes: true, attributeFilter: ["lang"] });
			this.register(() => observer.disconnect());
		}
	},
	onunload() {
		// T139：先让旧 api 失效并通知依赖方；它们拿到 api-ready 后再取新的引用。
		if (this.disposePublicApi) {
			this.disposePublicApi();
			this.disposePublicApi = null;
			try { this.app.workspace.trigger(__recto_library_public_api.RECTO_API_UNLOAD_EVENT); } catch {}
		}
		for (const doc of this.interfaceAccentDocuments || []) doc.documentElement?.classList.remove(...__recto_settings_defaults.RECTO_INTERFACE_ACCENT_CLASSES, ...__recto_settings_defaults.RECTO_INTERFACE_SURFACE_CLASSES);
		this.interfaceAccentDocuments?.clear();
		for (const stop of __recto_ui_confetti.rectoBrandConfettiRuns.values()) stop();
		for (const session of __recto_ui_confetti.rectoBrandConfettiSessions.values()) session.dispose();
		if (this.hubNotesStore) this.hubNotesStore.flushAll();
		if (this.activeHubTour) this.activeHubTour.end();
		if (this.rectoReadingInvite) this.rectoReadingInvite.close();
		this.isUnloading = true;
		for (const dispose of this.imageResizeCleanups || []) dispose();
		this.taskFeedback?.destroy();
		this.taskReceiptNotice?.hide?.();
		this.activeStatusProgress?.stopSpinner();
		if (this.diagnosticUploadTimer) clearInterval(this.diagnosticUploadTimer);
		this.diagnosticQueue?.stop();
		// 保留对照关联记忆，供下次启动恢复。
		this.stopRectoDualPane(false);
		this.stopRectoPdfCompare(false);
		this.disposeRectoReaderActions();
		this.disposeRectoSelectionToolbar();
		this.disposeRectoHeadingNav();
		this.clearReaderTheme();
		if (this.paperJsonlRefreshTimer) clearTimeout(this.paperJsonlRefreshTimer);
		if (this.pendingBackendRecoveryTimer) clearTimeout(this.pendingBackendRecoveryTimer);
		if (this.localTaskQueueTimer) clearTimeout(this.localTaskQueueTimer);
		if (this.zoteroAutoCheckTimer) clearTimeout(this.zoteroAutoCheckTimer);
		this.zoteroAutoCheckTimer = null;
		if (this.rectoUpdateCheckTimer) clearTimeout(this.rectoUpdateCheckTimer);
		this.rectoUpdateCheckTimer = null;
		if (this.pendingBackendRecoveryController) this.pendingBackendRecoveryController.abort();
		for (const operation of this.operations?.values() || []) operation.controller.abort();
		if (this.activeOperation) this.activeOperation.controller.abort();
		for (const win of this.asyncContextWindows || []) __recto_runtime.rectoAsyncContext.unwatchWindow(win);
		this.asyncContextWindows?.clear();
	},
	watchAsyncContextWindow(win) {
		if (!win?.document || this.asyncContextWindows?.has(win)) return;
		__recto_runtime.rectoAsyncContext.watchWindow(win);
		this.asyncContextWindows?.add(win);
	},
	async loadPluginData() {
		const d = await this.loadData();
		let migrated = false;
		if (d) {
			this.settings = { ...__recto_settings_defaults.DEFAULT_SETTINGS, ...d.settings };
			this.settings.paperNoteStyle = this.getPaperNoteStyle();
			this.settings.paperNaming = __recto_library_naming.normalizePaperNamingSettings(this.settings.paperNaming);
			if (Object.prototype.hasOwnProperty.call(this.settings, "autoCreateNoteOutline")) {
				delete this.settings.autoCreateNoteOutline;
				migrated = true;
			}
			if (!this.settings.documentLanguages && !this.settings.documentLanguageLegacy) this.settings.documentLanguageLegacy = {
				backendOutputLanguage: d.settings && d.settings.backendOutputLanguage,
				backendTranslationTargetLanguage: d.settings && d.settings.backendTranslationTargetLanguage,
			};
			this.settings.uiLanguage = __recto_ui_i18n.normalizeRectoUiPreference(this.settings.uiLanguage);
			// 转换与翻译服务：手改过的 data.json 也必须落回可用的取值范围，
			// 否则插件会因为一个拼错的地址就再也打不开设置页。
			Object.assign(this.settings, __recto_providers.normalizeProviderSettings(this.settings));
			if (!__recto_settings_defaults.RECTO_INTERFACE_ACCENTS.includes(this.settings.interfaceAccent)) this.settings.interfaceAccent = "red";
			if (!__recto_settings_defaults.RECTO_INTERFACE_SURFACES.includes(this.settings.interfaceSurface)) this.settings.interfaceSurface = "theme";
			this.settings.backendBaseUrl = String(this.settings.backendBaseUrl || __recto_settings_defaults.DEFAULT_BACKEND_BASE_URL).trim() || __recto_settings_defaults.DEFAULT_BACKEND_BASE_URL;
			// T82-B-R：全量切 API 域名，不留过渡；已保存的旧默认地址一次性改写。
			const legacyApiBase = "https://api.paper-brain.uk";
			if (this.settings.backendBaseUrl.replace(/\/+$/, "") === legacyApiBase) {
				this.settings.backendBaseUrl = __recto_settings_defaults.DEFAULT_BACKEND_BASE_URL;
				migrated = true;
			}
			this.settings.backendUserId = String(this.settings.backendUserId || "").trim();
			this.settings.backendSessionToken = String(this.settings.backendSessionToken || "").trim();
			this.settings.backendSessionExpiresAt = String(this.settings.backendSessionExpiresAt || "").trim();
			this.settings.backendAccountEmail = String(this.settings.backendAccountEmail || "").trim();
			this.settings.backendAccountDisplayName = String(this.settings.backendAccountDisplayName || "").trim();
			this.settings.backendAccountStatus = String(this.settings.backendAccountStatus || "").trim();
			this.settings.backendAccountRole = String(this.settings.backendAccountRole || "").trim().toLowerCase();
			this.settings.backendPlansCache = __recto_backend_tasks.normalizeBackendPlansCache(this.settings.backendPlansCache);
			this.settings.backendSelectedPlanCode = String(this.settings.backendSelectedPlanCode || "").trim();
			this.settings.backendOutputLanguage = __recto_backend_model.normalizeBackendChoice(this.settings.backendOutputLanguage, __recto_backend_model.BACKEND_OUTPUT_LANGUAGES, __recto_settings_defaults.DEFAULT_SETTINGS.backendOutputLanguage);
			this.settings.summaryDepth = __recto_backend_model.normalizeBackendChoice(this.settings.summaryDepth, __recto_backend_model.BACKEND_SUMMARY_DEPTHS, __recto_settings_defaults.DEFAULT_SETTINGS.summaryDepth);
			this.settings.generateSummaryOnTranslate = this.settings.generateSummaryOnTranslate === true;
			this.settings.backendTranslationTargetLanguage = __recto_backend_model.normalizeBackendChoice(this.settings.backendTranslationTargetLanguage, __recto_backend_model.BACKEND_TRANSLATION_TARGET_LANGUAGES, __recto_settings_defaults.DEFAULT_SETTINGS.backendTranslationTargetLanguage);
			this.settings.ribbonButtons = { ...__recto_settings_defaults.DEFAULT_SETTINGS.ribbonButtons, ...(d.settings && d.settings.ribbonButtons ? d.settings.ribbonButtons : {}) };
			for (const legacyKey of ["convertAll", "translateOne", "translateAll", "diagnoseOne", "translateSelected", "singleFile", "convertSelected", "repairPdfs"]) {
				if (Object.prototype.hasOwnProperty.call(this.settings.ribbonButtons, legacyKey)) {
					delete this.settings.ribbonButtons[legacyKey];
					migrated = true;
				}
			}
			// 主题键改名（claude → warm）：老用户的选择要跟过来，不能悄悄退回默认。
			const normalizedTheme = __recto_reader_theme.normalizeReaderTheme(this.settings.readerTheme);
			if (normalizedTheme !== this.settings.readerTheme) {
				this.settings.readerTheme = normalizedTheme;
				migrated = true;
			}
			migrated = __recto_utils.stripObsoleteLocalSettings(this.settings) || migrated;
			this.convertedFolders = d.convertedFolders || [];
			this.folderMap = d.folderMap || {}; // zoteroFolder → { stem, originalName }
			this.readingStates = d.readingStates || {}; // zoteroItemKey → reading | read
			this.paperFlags = __recto_hub_model.normalizeHubPaperFlagStore(d.paperFlags); // recordId → independent additional marks
			this.rectoCollections = __recto_zotero_metadata.normalizeRectoCollectionStore(d.rectoCollections); // T106：Recto 记住的分类与改名规则
			this.readingTouchedAt = d.readingTouchedAt || {}; // readingKey → 上次打开或改阅读状态的 ISO 时间（T86-C）
			this.zoteroImportProjectionPending = d.zoteroImportProjectionPending === true;
			const resolvedOptIn = __recto_zotero_database.resolveZoteroLibraryImportOptIn({
				optedIn: d.zoteroLibraryImportOptedIn === true,
				folderMap: this.folderMap,
			});
			this.zoteroLibraryImportOptedIn = resolvedOptIn;
			// 老用户已有论文对象但尚无显式标记：迁移为已开通，避免丢自动同步。
			if (resolvedOptIn && d.zoteroLibraryImportOptedIn !== true) migrated = true;
			this.zoteroLastAutoCheckAt = Number(d.zoteroLastAutoCheckAt) || 0;
			const savedMtime = d.zoteroLastSqliteMtimeMs;
			this.zoteroLastSqliteMtimeMs = savedMtime === null || savedMtime === undefined || savedMtime === ""
				? null
				: (Number.isFinite(Number(savedMtime)) ? Number(savedMtime) : null);
			const checkStatus = String(d.zoteroAutoCheckStatus || "").trim();
			this.zoteroAutoCheckStatus = ["never", "ok", "degraded"].includes(checkStatus) ? checkStatus : "never";
			this.zoteroPendingAmbiguous = Math.max(0, Number(d.zoteroPendingAmbiguous) || 0);
			this.zoteroPendingOrphaned = Math.max(0, Number(d.zoteroPendingOrphaned) || 0);
			this.pendingBackendTasks = __recto_backend_tasks.normalizePendingBackendTasks(d.pendingBackendTasks); // 在途后端任务，用于重启恢复
			this.localTaskIntents = __recto_backend_tasks.normalizeLocalTaskIntents(d.localTaskIntents);
			this.notificationBatches = new __recto_ui_i18n.RectoNotificationBatches(this);
			this.notificationBatches.restore(d.notificationBatches);
			this.externalConversions = __recto_library_external.normalizeExternalConversions(d.externalConversions); // T84 库外转换去重记录
			this.compareSessions = __recto_document_alignment.normalizeRectoCompareSessions(d.compareSessions); // 对照阅读关联，用于重启恢复
		}
		if (!d || Object.keys(d).length === 0) {
			const hostLanguage = typeof __recto_runtime.obsidian.getLanguage === "function" ? __recto_runtime.obsidian.getLanguage() : "en";
			// Obsidian 的历史代码与文档 BCP 47 标识不同；未知值回退英语。
			const aliases = { zh: "zh-Hans", "zh-tw": "zh-Hant", pt: "pt-BR", no: "nb" };
			const target = __recto_document_metadata.normalizeDocumentLanguage(aliases[String(hostLanguage).toLowerCase()] || hostLanguage) || __recto_document_metadata.normalizeDocumentLanguage("en");
			this.settings.documentLanguages = { version: 1, translationTarget: target, summaryLanguage: target.id, ocrLanguage: "auto" };
			delete this.settings.documentLanguageLegacy;
			// T124：只有新安装默认「作者 年份 - 题名」；老用户沿用题名，库里不会突然混两种命名。
			this.settings.paperNaming = { preset: __recto_library_naming.PAPER_NAMING_NEW_INSTALL_PRESET, template: "" };
			// T154：论文库文件夹按界面语言起名（中文「Recto 论文库」、其余「Recto Library」），只在新安装时定一次。
			this.settings.baseFolder = __recto_settings_defaults.resolveNewInstallLibraryFolder(__recto_ui_i18n.resolveRectoUiLocale(this.settings.uiLanguage, hostLanguage));
			migrated = true;
		}
		this.cloudProcessingConsentAccepted = !!(d && d.cloudProcessingConsentAccepted === true);
		this.cloudProcessingConsentPresented = !!(d && d.cloudProcessingConsentPresented === true);
		const onboardingLoad = __recto_settings_defaults.resolveOnboardingLoadState(d, this.settings.onboarding);
		this.settings.onboarding = onboardingLoad.state;
		this.shouldOpenOnboarding = onboardingLoad.shouldOpen;
		migrated = onboardingLoad.migrated || migrated;
		this.settings.pluginUpdate = __recto_update.normalizeRectoPluginUpdateState(this.settings.pluginUpdate);
		if (migrated) await this.save();
	},
	// State changes that need rollback run inside the same queue as every data save.
	// A later save must never persist a tentative task removal or reimport commit.
	save(change) {
		const pending = (this.stateSavePromise || Promise.resolve()).then(async () => {
			let rollback;
			try {
				if (change) rollback = change();
				await this.saveStateData();
			} catch (error) {
				if (rollback) rollback();
				throw error;
			}
		});
		this.stateSavePromise = pending.catch(() => {});
		return pending;
	},

	async saveStateData() {
		__recto_utils.stripObsoleteLocalSettings(this.settings);
		await this.saveData({
			settings: this.settings,
			cloudProcessingConsentAccepted: this.cloudProcessingConsentAccepted === true,
			cloudProcessingConsentPresented: this.cloudProcessingConsentPresented === true,
			convertedFolders: this.convertedFolders,
			folderMap: this.folderMap,
			readingStates: this.readingStates,
			readingTouchedAt: this.readingTouchedAt,
			paperFlags: this.paperFlags || {},
			rectoCollections: this.rectoCollections || __recto_zotero_metadata.normalizeRectoCollectionStore(null),
			zoteroImportProjectionPending: this.zoteroImportProjectionPending === true,
			zoteroLibraryImportOptedIn: this.zoteroLibraryImportOptedIn === true,
			zoteroLastAutoCheckAt: Number(this.zoteroLastAutoCheckAt) || 0,
			zoteroLastSqliteMtimeMs: this.zoteroLastSqliteMtimeMs == null
				? null
				: (Number.isFinite(Number(this.zoteroLastSqliteMtimeMs)) ? Number(this.zoteroLastSqliteMtimeMs) : null),
			zoteroAutoCheckStatus: String(this.zoteroAutoCheckStatus || "never"),
			zoteroPendingAmbiguous: Math.max(0, Number(this.zoteroPendingAmbiguous) || 0),
			zoteroPendingOrphaned: Math.max(0, Number(this.zoteroPendingOrphaned) || 0),
			pendingBackendTasks: this.pendingBackendTasks,
			localTaskIntents: { version: 1, items: this.localTaskIntents || [] },
			notificationBatches: this.notificationBatches?.snapshot() || [],
			externalConversions: __recto_library_external.normalizeExternalConversions(this.externalConversions),
			compareSessions: this.compareSessions,
		});
	},

	// options.ownerRunId：登记这条待写回属于哪一次前台运行。它只用于显示过滤——
	// 队列条不该把「正在被前台循环轮询的那一篇」显示成需要恢复的滞留任务（T81-T）。
	// 翻译在上传前登记；转换到翻译的交接必须与子任务登记在同一次保存中替换。
	async persistPendingBackendTask(taskId, task, status, options = {}, operation = this.operationScope?.getStore()) {
		if (!taskId) return;
		const ownerAccountId = __recto_document_metadata.normalizeRectoUuid(operation?.account.backendUserId);
		if (ownerAccountId) task = { ...task, ownerAccountId: task.ownerAccountId || ownerAccountId };
		await this.save(() => {
			if (!Array.isArray(this.pendingBackendTasks)) this.pendingBackendTasks = [];
			const previous = this.pendingBackendTasks;
			this.pendingBackendTasks = previous.filter(item => item.taskId !== options.replacesTaskId);
			const id = String(taskId);
			const recordId = (task && (task.recordId || task.folder || task.name)) || "";
			const entry = {
				taskId: id,
				recordId: String(recordId || ""),
				status: String(status || ""),
				task: __recto_backend_tasks.sanitizePersistedPendingTask(task),
				createdAt: new Date().toISOString(),
				ownerRunId: String(options.ownerRunId || ""),
			};
			const index = this.pendingBackendTasks.findIndex(item => item && item.taskId === id);
			// createdAt 只在首次登记时写：它是「已提交多久」的依据，重登记不能把它刷新。
			if (index >= 0) {
				const existing = this.pendingBackendTasks[index];
				this.pendingBackendTasks[index] = { ...existing, ...entry, createdAt: existing.createdAt || entry.createdAt };
			} else this.pendingBackendTasks.push(entry);
			const applied = this.pendingBackendTasks;
			const previousIntents = this.localTaskIntents || [];
			const localIds = operation?.localIntentIds;
			this.localTaskIntents = previousIntents.filter(item => !(localIds?.has(item.id) && item.task.recordId === recordId));
			return () => {
				this.pendingBackendTasks = __recto_backend_tasks.rollbackPendingBackendTaskChanges(this.pendingBackendTasks, previous, applied, [id, options.replacesTaskId]);
				this.localTaskIntents = previousIntents;
			};
		});
		this.notifyTaskQueueChanged();
	},

	async prepareBackendTranslationHandoff(taskId, task, stem, operation) {
		if (!this.wantsTranslationForTask(task) || !this.hasForeignSourceMarkdownForTask(task, stem)) return false;
		await this.persistPendingBackendTask(taskId, { ...task, stem }, "translation_handoff", {
			ownerRunId: operation ? operation.runId : "",
		}, operation);
		return true;
	},

	async resumeBackendTranslationHandoff(taskId, task, modal, operation, onTaskCreated) {
		// 产物与建档已保存。ack 即使响应丢失也可重试；远端已清理不应抹掉本地翻译意图。
		try { await this.acknowledgeBackendTaskResult(taskId, undefined, operation); }
		catch (error) { if (!__recto_backend_tasks.isBackendTaskNotFoundError(error)) throw error; }
		return await this.runBackendTranslationPhase(task, task.stem, modal, operation, onTaskCreated, { replacesTaskId: taskId });
	},

	// 记录某个待写回任务的写回失败。写回失败分两类：
	// 瞬时的（网络、没登录）下一轮就会好；确定性的（后端结果本身过不了本地校验）永远不会好，
	// 而恢复每 15 秒重试一次、`hasPendingBackendTaskForRecord` 又拦住重转，
	// 结果是该论文被锁死到 24 小时后端 TTL 到期为止（T81-R 的真实故障）。
	// 因此同一个错误连续出现到阈值就标记 blocked，停止空转并在 Hub 里给出人工出口。
	async recordPendingBackendTaskFailure(taskId, reason, operation = this.operationScope?.getStore()) {
		this.setPendingBackendRecoveryFeedback(taskId, reason, operation);
		await this.captureOperationDiagnostic({ stage: "recovery_failure", outcome: "failed", code: "RECOVERY_FAILED", taskId, error: reason instanceof Error ? reason : null });
		if (!Array.isArray(this.pendingBackendTasks) || !taskId) return null;
		const id = String(taskId);
		const entry = this.pendingBackendTasks.find(item => item && item.taskId === id);
		if (!entry) return null;
		// A durable pre-create barrier must survive every later failure until a child receipt replaces it.
		if (entry.blocked) return entry;
		if (this.pendingBackendRecoveryFeedback?.get(id)?.signIn) return entry;
		// A failed ACK or continuation request is not a deterministic content error.
		if (__recto_diagnostics.isRetryableBackendRequestError(reason) || __recto_diagnostics.isCancellationError(reason, this.getActiveSignal(operation))) return entry;
		const account = operation?.account;
		if (account && ["backendUserId", "backendSessionToken", "backendBaseUrl"].some(key => account[key] !== this.settings?.[key])) return entry;
		const clean = __recto_diagnostics.getUserFacingErrorMessage(reason, "结果写回未完成，请稍后重试。");
		const repeated = entry.lastFailure === clean;
		entry.lastFailure = clean;
		entry.failureCount = repeated ? (Number(entry.failureCount) || 0) + 1 : 1;
		entry.blocked = reason?.rectoUiKey === "error.resultTooLarge"
			|| entry.failureCount >= __recto_backend_model.PENDING_BACKEND_DETERMINISTIC_FAILURES;
		await this.save();
		this.notifyTaskQueueChanged();
		return entry;
	},

	// 用户主动放弃一个卡死的任务。队列按钮本身已经表达动作，单项操作不再二次确认。
	async abandonPendingBackendTask(taskId) {
		const id = String(taskId || "").trim();
		if (!id) return false;
		if (this.isPendingBackendTaskRecovering(id)) return false;
		const entry = (this.pendingBackendTasks || []).find(item => item && item.taskId === id);
		if (!entry) return false;
		// 队列条上那一行会直接消失，此外毫无反馈。task id 绝不进正常用户表面（T84-F），
		// 所以拿不到论文名时只说通用的一句，不拿 id 顶替。
		const name = (entry.task && entry.task.name) || "";
		await this.clearPendingBackendTask(id);
		this.safeRefreshHubViews();
		// 「额度不退」这句不能省（见 codemap/task-queue.md）：原先只挂在按钮的 title 上，
		// 点完就没了。措辞与那条 title 保持一致。
		__recto_ui_i18n.showRectoNotice(__recto_ui_i18n.rectoUiText("recovery.abandoned", { paper: name ? __recto_ui_i18n.rectoUiText("recovery.paperName", { name }) : __recto_ui_i18n.rectoUiText("recovery.task") }), { tone: "attention" });
		return true;
	},

	isPendingBackendTaskRecovering(taskId) {
		return !!(this.pendingBackendRecoveryTaskIds?.has(taskId) || this.pendingBackendRetryTaskIds?.has(taskId) || this.pendingBackendCloudRecovery?.taskIds.has(taskId));
	},

	isPendingBackendTaskActionBusy(taskId) {
		const entry = this.pendingBackendTasks?.find(item => item.taskId === taskId);
		return !!(this.isUnloading || this.rectoPluginUpdateInstalling || this.hubQueueAbandonIds?.has(taskId)
			|| this.isPendingBackendTaskRecovering(taskId)
			|| (entry?.ownerRunId && (this.operations?.has(entry.ownerRunId) || this.activeOperation?.runId === entry.ownerRunId))
			|| (entry && this.operationResources?.conflicts(null, this.getTaskResourceKeys({ ...entry.task, recordId: entry.recordId || entry.task?.recordId }))));
	},

	// Local artifacts are durable before this checkpoint. After a restart, only the
	// idempotent ACK remains; never fetch or overwrite these files again.
	async completePendingBackendTask(taskId, task, stem, partialKind = "", operation = this.operationScope?.getStore()) {
		this.publishTaskWorkflow(task, { phase: "ack" });
		const savedTask = { ...task, stem, localResultStatus: partialKind ? "partial" : "success", localPartialKind: partialKind };
		await this.persistPendingBackendTask(taskId, savedTask, "ack_pending", { ownerRunId: operation?.runId || "" }, operation);
		await this.acknowledgeBackendTaskResult(taskId, { signal: this.getActiveSignal(operation) }, operation);
		this.notificationBatches?.record({ task: savedTask, stem, status: savedTask.localResultStatus, partialKind });
		this.notificationBatches?.flush();
		this.taskFeedback?.remember({ task: savedTask, stem, status: savedTask.localResultStatus, partialKind });
		await this.clearPendingBackendTask(taskId, operation);
	},

	async clearPendingBackendTask(taskId, operation = this.operationScope?.getStore()) {
		if (!Array.isArray(this.pendingBackendTasks) || !taskId) return;
		const id = String(taskId);
		if (!this.pendingBackendTasks.some(item => item && item.taskId === id)) return;
		await this.save(() => {
			const previous = this.pendingBackendTasks;
			this.pendingBackendTasks = this.pendingBackendTasks.filter(item => !(item && item.taskId === id));
			const applied = this.pendingBackendTasks;
			return () => {
				this.pendingBackendTasks = __recto_backend_tasks.rollbackPendingBackendTaskChanges(this.pendingBackendTasks, previous, applied, [id]);
			};
		});
		this.pendingBackendRecoveryFeedback?.delete(id);
		this.pendingBackendLifecycleCheckAt?.delete(id);
		this.notifyTaskQueueChanged();
	},

	hasPendingBackendTaskForRecord(recordId) {
		const id = String(recordId || "").trim();
		if (!id || !Array.isArray(this.pendingBackendTasks)) return false;
		return this.pendingBackendTasks.some(entry => {
			if (__recto_backend_tasks.classifyRecoveredBackendTaskStatus(entry && entry.status) === "abandoned" && !(entry.task && (entry.task.resumeTranslationSubmit || entry.task.resumeConversionSubmit))) return false;
			const pendingRecordId = entry && (entry.recordId || (entry.task && entry.task.recordId));
			return String(pendingRecordId || "").trim() === id;
		});
	},

	// Only actionable errors reach the task row; transient network failures stay quiet.
	setPendingBackendRecoveryFeedback(taskId, error, operation = this.operationScope?.getStore()) {
		const task = this.pendingBackendTasks?.find(item => item.taskId === taskId)?.task;
		if (task) this.publishTaskWorkflow(task, { retrying: !!error && __recto_diagnostics.isRetryableBackendRequestError(error) });
		if (!taskId || !this.pendingBackendTasks?.some(entry => entry.taskId === taskId)) return;
		if (!error) {
			if (this.pendingBackendRecoveryFeedback?.delete(taskId)) this.notifyTaskQueueChanged();
			return;
		}
		if (__recto_diagnostics.isRetryableBackendRequestError(error) || __recto_diagnostics.isCancellationError(error, this.getActiveSignal(operation))) return;
		const status = Number(error.httpStatus || String(error.message || error).match(/\bBackend HTTP (\d{3})\b/i)?.[1]);
		const signIn = status === 401 || error.backendErrorCode === "SESSION_EXPIRED" || error.rectoUiKey === "account.signInRequired";
		(this.pendingBackendRecoveryFeedback ||= new Map()).set(taskId, { signIn, reason: __recto_diagnostics.getUserFacingErrorMessage(error) });
		this.notifyTaskQueueChanged();
	},

	// Stopped writeback must not restart automatically. Its remote lifecycle can
	// still be checked hourly; a local translation handoff is not a remote result.
	hasPendingBackendLifecycleChecks() {
		return (this.pendingBackendTasks || []).some(entry => entry?.blocked && entry.status !== "translation_handoff");
	},

	hasRetryablePendingBackendTasks() {
		return (this.pendingBackendTasks || []).some(entry => entry && !entry.blocked);
	},

	schedulePendingBackendTaskRecovery(delayMs = 15000) {
		if (this.isUnloading || !this.hasCloudProcessingConsent() || this.pendingBackendRecoveryTimer
			|| !(this.hasRetryablePendingBackendTasks() || this.hasPendingBackendLifecycleChecks())) return false;
		const delay = Math.max(1000, Number(delayMs) || 15000);
		this.pendingBackendRecoveryTimer = setTimeout(() => {
			this.pendingBackendRecoveryTimer = null;
			void this.recoverPendingBackendTasks().catch(error => {
				console.warn("Recto: scheduled backend task recovery failed", __recto_diagnostics.getSanitizedErrorMessage(error));
			});
		}, delay);
		if (this.pendingBackendRecoveryTimer && typeof this.pendingBackendRecoveryTimer.unref === "function") this.pendingBackendRecoveryTimer.unref();
		return true;
	},

	async recoverPendingBackendTasks(options = {}) {
		if (!this.hasCloudProcessingConsent()) return { recovered: 0, dropped: 0, kept: (this.pendingBackendTasks || []).length };
		if (this.pendingBackendRecoveryPromise) {
			const selection = this.pendingBackendRecoverySelection;
			const summary = await this.pendingBackendRecoveryPromise;
			const covered = options.taskId ? selection?.get(options.taskId) === this.pendingBackendTasks?.find(entry => entry.taskId === options.taskId)
				: (this.pendingBackendTasks || []).every(entry => selection?.get(entry.taskId) === entry);
			return covered ? summary : await this.recoverPendingBackendTasks(options);
		}
		if (this.pendingBackendRecoveryTimer) {
			clearTimeout(this.pendingBackendRecoveryTimer);
			this.pendingBackendRecoveryTimer = null;
		}
		const controller = new AbortController();
		this.pendingBackendRecoveryController = controller;
		const selected = (this.pendingBackendTasks || []).filter(entry => !options.taskId || entry.taskId === options.taskId);
		this.pendingBackendRecoverySelection = new Map(selected.map(entry => [entry.taskId, entry]));
		this.pendingBackendRecoveryTaskIds = new Set(selected
			.filter(entry => entry && !entry.blocked && !this.hubQueueAbandonIds?.has(entry.taskId)).map(entry => entry.taskId));
		const recovery = this.recoverPendingBackendTasksOnce(controller.signal, options);
		this.pendingBackendRecoveryPromise = recovery;
		this.notifyTaskQueueChanged();
		try {
			const summary = await recovery;
			// 恢复写回过的论文库要立刻反映到 Hub；没写回任何东西就不必打扰列表。
			if (summary && summary.recovered > 0) this.safeRefreshHubViews();
			return summary;
		} finally {
			if (this.pendingBackendRecoveryPromise === recovery) this.pendingBackendRecoveryPromise = null;
			if (this.pendingBackendRecoveryController === controller) this.pendingBackendRecoveryController = null;
			this.pendingBackendRecoveryTaskIds = null;
			this.pendingBackendRecoverySelection = null;
			this.notifyTaskQueueChanged();
			// Retry work normally; stopped tasks only need a low-frequency lifecycle check.
			if (!this.isUnloading && this.hasRetryablePendingBackendTasks()) {
				this.schedulePendingBackendTaskRecovery(this.hasBackendAccountSession() ? 15000 : 60000);
			} else if (!this.isUnloading && this.hasPendingBackendLifecycleChecks()) {
				this.schedulePendingBackendTaskRecovery(__recto_backend_model.PENDING_BACKEND_LIFECYCLE_CHECK_MS);
			}
		}
	},

	// A row retries only its task; the queue header retries a snapshot of idle blocked tasks.
	// In-flight creation barriers belong to their active operation, never to a retry click.
	async retryBlockedPendingBackendTasks(taskId) {
		if (this.pendingBackendRetryTaskIds || this.isUnloading || this.rectoPluginUpdateInstalling) return;
		const id = taskId == null ? null : String(taskId).trim();
		const available = entry => entry?.blocked && !this.hubQueueAbandonIds?.has(entry.taskId)
			&& !this.pendingBackendRecoveryTaskIds?.has(entry.taskId) && !this.pendingBackendCloudRecovery?.taskIds.has(entry.taskId)
			&& !(entry.ownerRunId && (this.operations?.has(entry.ownerRunId) || this.activeOperation?.runId === entry.ownerRunId))
			&& !this.operationResources?.conflicts(null, this.getTaskResourceKeys({ ...entry.task, recordId: entry.recordId || entry.task?.recordId }));
		const selected = new Map((this.pendingBackendTasks || [])
			.filter(entry => (id === null || entry?.taskId === id) && available(entry)).map(entry => [entry.taskId, entry]));
		if (!selected.size) return;
		this.pendingBackendRetryTaskIds = new Set(selected.keys());
		try {
			let changed = false;
			await this.save(() => {
				if (this.isUnloading || this.rectoPluginUpdateInstalling) return;
				const previous = this.pendingBackendTasks;
				this.pendingBackendTasks = previous.map(entry => {
					// Recheck after waiting for earlier saves; do not clear a replacement entry's barrier.
					if (selected.get(entry?.taskId) !== entry || !available(entry)) return entry;
					changed = true;
					return { ...entry, blocked: false, failureCount: 0 };
				});
				const applied = this.pendingBackendTasks;
				return () => { this.pendingBackendTasks = __recto_backend_tasks.rollbackPendingBackendTaskChanges(this.pendingBackendTasks, previous, applied, [...selected.keys()]); };
			});
			if (changed) {
				this.notifyTaskQueueChanged();
				return await this.recoverPendingBackendTasksFromCommand(id);
			}
		} finally { this.pendingBackendRetryTaskIds = null; }
	},

	async recoverPendingBackendTasksFromCommand(taskId) {
		const id = taskId == null ? null : String(taskId).trim();
		if (id && this.isPendingBackendTaskActionBusy(id) && !this.pendingBackendRetryTaskIds?.has(id)) return;
		this.ensureTaskFeedback()?.setOpen(true);
		const count = (this.pendingBackendTasks || []).filter(entry => id === null || entry.taskId === id).length;
		if (!count) {
			return { recovered: 0, dropped: 0, kept: 0 };
		}
		// 主动恢复未获云端许可时要有反馈；已完成结果不因无关前台任务而退出。
		if (!(await this.ensureCloudProcessingConsent({ interactive: true }))) {

			return { recovered: 0, dropped: 0, kept: count };
		}
		if (!this.hasBackendAccountSession()) {
			for (const entry of this.pendingBackendTasks || []) if (id === null || entry.taskId === id) this.setPendingBackendRecoveryFeedback(entry.taskId, __recto_ui_i18n.createRectoUiError("account.signInRequired"));
			if (!this.taskFeedback?.open) __recto_ui_i18n.showRectoNotice(__recto_ui_i18n.rectoUiText("recovery.signIn"), { tone: "attention" });
			return { recovered: 0, dropped: 0, kept: count };
		}
		try {
			this.scheduleLocalTaskQueue();
			return await this.recoverPendingBackendTasks(id === null ? {} : { taskId: id });
		} catch (error) {
			if (this.isUnloading || __recto_diagnostics.isCancellationError(error, this.getActiveSignal())) return { recovered: 0, dropped: 0, kept: count };
			const reason = __recto_diagnostics.getUserFacingErrorMessage(error, "结果恢复未完成，请稍后重试。");
			this.pendingBackendLastRecoveryError = reason;
			if (!__recto_diagnostics.isRetryableBackendRequestError(error)) __recto_ui_i18n.setRectoInlineFeedback(this, "recovery", __recto_ui_i18n.rectoUiText("recovery.failed", { error: reason }));
			return { recovered: 0, dropped: 0, kept: count };
		}
	},

	startPendingBackendCloudRecovery(candidate) {
		// READY 扫描与长时间云端续译各自单实例；续译全程仍占唯一云端槽。
		if (this.pendingBackendCloudRecovery || this.activeOperation || this.isUnloading) return false;
		const entry = this.pendingBackendTasks?.find(item => item.taskId === candidate.taskId);
		if (!entry || entry.blocked || this.hubQueueAbandonIds?.has(entry.taskId)) return false;
		if (entry.status !== "translation_handoff" && !(candidate.existing && (entry.task?.resumeConversionSubmit || (entry.task?.translateOnly && entry.task?.resumeTranslationSubmit)))) return false;
		const task = { ...entry.task, recordId: entry.recordId || entry.task?.recordId };
		if (this.operationResources?.conflicts(null, this.getTaskResourceKeys(task))) return false;
		const recovery = { taskIds: new Set([entry.taskId]), promise: null };
		this.pendingBackendCloudRecovery = recovery;
		// 不继承扫描的取消信号或诊断结果；卸载/账号变更由独立 operation 守护。
		const diagnostic = this.diagnosticScope?.getStore();
		const work = () => this.withOperationContext("backend-cloud-recovery", async operation => {
			this.throwIfUnloaded(operation);
			const accountId = task.ownerAccountId || task.diagnosticUserId;
			if (accountId && accountId !== operation.account.backendUserId) return;
			if (!this.beginOperation(__recto_ui_i18n.rectoUiText(task.translateOnly || entry.status === "translation_handoff" ? "progress.translate" : "progress.convert"), { silent: true, operation })) return;
			this.claimTaskResources(task, operation);
			return this.withDiagnosticItem(task, async () => {
				let failureTaskId = entry.taskId;
				try {
					const onCreated = id => { failureTaskId = id; recovery.taskIds.add(id); };
					let phase;
					if (entry.status === "translation_handoff") {
						phase = await this.resumeBackendTranslationHandoff(entry.taskId, task, null, operation, onCreated);
					} else if (task.resumeConversionSubmit && !task.translateOnly) {
						phase = await this.resumeBackendConversionTask(entry.taskId, task, candidate.existing, operation, onCreated);
					} else {
						phase = await this.runBackendTranslationPhase(task, task.stem, null, operation, onCreated, { existing: candidate.existing });
					}
					if (phase && !phase.pending) this.taskFeedback?.remember({ task, stem: phase.stem, status: phase.partial ? "partial" : "success", partialKind: phase.partial });
					await this.writePaperJsonlIndex({ operation });
					this.safeRefreshHubViews();
				} catch (error) {
					await this.diagnosticExit("RECOVERY_FAILED", "failed");
					this.pendingBackendLastRecoveryError = __recto_diagnostics.getUserFacingErrorMessage(error, "翻译未完成，请稍后重试。");
					// 子任务登记失败仍保留父交接；登记成功后的上传/轮询失败归到子任务。
					const id = this.pendingBackendTasks?.some(item => item.taskId === failureTaskId) ? failureTaskId : entry.taskId;
					await this.recordPendingBackendTaskFailure(id, error, operation);
				}
			}, { taskId: entry.taskId });
		}, { independent: true });
		recovery.promise = (diagnostic
			? this.diagnosticScope.run({ ...diagnostic, outcome: null, code: null }, work) : work())
			.catch(error => { this.pendingBackendLastRecoveryError = __recto_diagnostics.getUserFacingErrorMessage(error, "翻译未完成，请稍后重试。"); })
			.finally(() => {
				if (this.pendingBackendCloudRecovery === recovery) this.pendingBackendCloudRecovery = null;
				this.notifyTaskQueueChanged();
				this.schedulePendingBackendTaskRecovery(1000);
			});
		return true;
	},

	async recoverPendingBackendTasksOnce(signal, options = {}) {
		return await this.withOperationContext("backend-recovery", operation => this.recoverPendingBackendTasksUnlocked(signal, options, operation), { signal, independent: true });
	},

	async recoverPendingBackendTasksUnlocked(signal, options = {}, operation = this.operationScope?.getStore()) {
		const pending = Array.isArray(this.pendingBackendTasks)
			? this.pendingBackendTasks.filter(entry => (!options.taskId || entry.taskId === options.taskId) && !this.hubQueueAbandonIds?.has(entry?.taskId)) : [];
		const summary = { recovered: 0, dropped: 0, kept: 0 };
		const cloudCandidates = [];
		let diagnosticRecoveryFailed = false;
		let diagnosticRecoveryCancelled = false;
		this.pendingBackendLastRecoveryError = "";
		if (!pending.length) { await this.diagnosticExit("NO_PENDING_TASKS", "skipped"); return summary; }
		if (!this.checkHostNetworkCapability()) {
			this.pendingBackendLastRecoveryError = __recto_ui_i18n.rectoUiText("error.hostNetwork");
			return { ...summary, kept: pending.length };
		}
		// 没有有效会话时无法向后端核对，全部保留待下次恢复。
		if (!this.hasBackendAccountSession()) {
			this.pendingBackendLastRecoveryError = __recto_ui_i18n.rectoUiText("recovery.signIn");
			for (const entry of pending) this.setPendingBackendRecoveryFeedback(entry.taskId, __recto_ui_i18n.createRectoUiError("account.signInRequired"), operation);
			summary.kept = pending.length;
			await this.diagnosticExit("SESSION_REQUIRED", "blocked", { items: pending.length });
			return summary;
		}
		for (let index = 0; index < pending.length; index++) {
			const entry = pending[index];
			if (this.isUnloading || (signal && signal.aborted)) {
				diagnosticRecoveryCancelled = true;
				summary.kept += pending.length - index;
				break;
			}
			// 每项单独持有资源；本项结束即释放，不继承前台 owner 或进度。
			this.throwIfUnloaded(operation);
			await this.withOperationContext("backend-recovery-item", operation => this.withDiagnosticItem(entry?.task || {}, async () => {
				const signal = this.getActiveSignal(operation);
				const taskId = entry && entry.taskId;
				if (!taskId) { summary.dropped++; return; }
				if (!this.pendingBackendTasks?.includes(entry) || this.hubQueueAbandonIds?.has(taskId)) return;
				const ownerAccountId = entry.task?.ownerAccountId || entry.task?.diagnosticUserId;
				if (ownerAccountId && ownerAccountId !== operation?.account.backendUserId) {
					this.pendingBackendLastRecoveryError = __recto_ui_i18n.rectoUiText("recovery.signIn");
					this.setPendingBackendRecoveryFeedback(taskId, __recto_ui_i18n.createRectoUiError("account.signInRequired"), operation);
					summary.kept++;
					return;
				}
				try { this.claimTaskResources({ ...entry.task, recordId: entry.recordId || entry.task?.recordId }, operation); }
				catch (error) {
					if (error.code !== "RECTO_RESOURCE_BUSY") throw error;
					summary.kept++;
					return;
				}
				// 已判定为确定性失败的条目不再空转重试：它只会以同一个错误再失败一次。
				// 由用户在 Hub 队列条里「重试一次」或「放弃这个任务」来决定。
				if (entry.blocked) {
					if (entry.status !== "translation_handoff" && Date.now() >= (this.pendingBackendLifecycleCheckAt?.get(taskId) || 0)) {
						(this.pendingBackendLifecycleCheckAt ||= new Map()).set(taskId, Date.now() + __recto_backend_model.PENDING_BACKEND_LIFECYCLE_CHECK_MS);
						this.pendingBackendRecoveryTaskIds?.add(taskId);
						this.notifyTaskQueueChanged();
						try {
							const remote = await this.backendRequest(`/api/v1/tasks/${encodeURIComponent(taskId)}`, { timeout: 30000, signal }, operation);
							this.throwIfUnloaded(operation);
							this.setPendingBackendRecoveryFeedback(taskId, null, operation);
							const kind = __recto_backend_tasks.classifyRecoveredBackendTaskStatus(remote?.status);
							if (kind === "terminal" || (kind === "ready" && remote.filesAccessible === false)) {
								if (String(remote.status).toLowerCase() === "failed") {
									const reason = __recto_diagnostics.backendPublicErrorText(remote.safeErrorCode, remote.safeErrorParams) || __recto_ui_i18n.rectoUiText("error.remoteTask");
									this.taskFeedback?.remember({ task: entry.task, status: "failed", reason });
								}
								await this.clearPendingBackendTask(taskId, operation); summary.dropped++; return;
							}
						} catch (error) {
							this.throwIfUnloaded(operation);
							if (__recto_diagnostics.isCancellationError(error, signal)) throw error;
							if (__recto_backend_tasks.isBackendTaskNotFoundError(error)) { this.notificationBatches?.endUnavailable(entry.task); await this.clearPendingBackendTask(taskId, operation); summary.dropped++; return; }
							diagnosticRecoveryFailed = true;
							this.setPendingBackendRecoveryFeedback(taskId, error, operation);
							await this.captureOperationDiagnostic({ code: "RECOVERY_FAILED", outcome: "failed", error, taskId });
						}
					}
					await this.captureOperationDiagnostic({ code: "RECOVERY_RETRY_BLOCKED", outcome: "blocked", taskId });
					this.pendingBackendLastRecoveryError = entry.lastFailure
						? __recto_diagnostics.getUserFacingErrorMessage(entry.lastFailure, "结果写回未完成，请稍后重试。")
						: this.pendingBackendLastRecoveryError;
					summary.blocked = (summary.blocked || 0) + 1;
					summary.kept++;
					return;
				}
				if (entry.status === "ack_pending") {
					try {
						await this.acknowledgeBackendTaskResult(taskId, { signal }, operation);
						this.setPendingBackendRecoveryFeedback(taskId, null, operation);
						this.taskFeedback?.remember({ task: entry.task, stem: entry.task.stem, status: entry.task.localResultStatus || "success", partialKind: entry.task.localPartialKind });
						await this.clearPendingBackendTask(taskId, operation);
						summary.recovered++;
					} catch (error) {
						if (__recto_backend_tasks.isBackendTaskNotFoundError(error)) { await this.clearPendingBackendTask(taskId, operation); summary.recovered++; }
						else {
							diagnosticRecoveryFailed = true;
							this.pendingBackendLastRecoveryError = __recto_diagnostics.getUserFacingErrorMessage(error, "结果恢复未完成，请稍后重试。");
							await this.recordPendingBackendTaskFailure(taskId, error, operation);
							summary.kept++;
						}
					}
					return;
				}
				if (entry.status === "translation_handoff") {
					cloudCandidates.push({ taskId });
					summary.kept++;
					return;
				}
				let remote;
				try {
					remote = await this.backendRequest(`/api/v1/tasks/${encodeURIComponent(taskId)}`, { timeout: 30000, signal }, operation);
					this.setPendingBackendRecoveryFeedback(taskId, null, operation);
				} catch (error) {
					diagnosticRecoveryFailed = true;
					await this.captureOperationDiagnostic({ code: "RECOVERY_FAILED", outcome: "failed", error, taskId });
					// 404 说明后端已无此任务，可安全丢弃；其余（网络/鉴权）保留待下次。
					if (__recto_backend_tasks.isBackendTaskNotFoundError(error)) { this.notificationBatches?.endUnavailable(entry.task); await this.clearPendingBackendTask(taskId, operation); summary.dropped++; }
					else {
						this.setPendingBackendRecoveryFeedback(taskId, error, operation);
						this.pendingBackendLastRecoveryError = __recto_diagnostics.getUserFacingErrorMessage(error, "结果恢复未完成，请稍后重试。");
						summary.kept++;
					}
					return;
				}
				const kind = __recto_backend_tasks.classifyRecoveredBackendTaskStatus(remote && remote.status);
				// 把真实远端状态写回本地登记：否则队列条会一直显示提交时那个 "submitted"
				// （「后端处理中」），而后端其实早就 READY、真正的问题在写回（T81-R）。
				await this.rememberBackendTaskStatus(taskId, remote);
				if (kind === "abandoned") {
					if (entry.task && (entry.task.resumeConversionSubmit || (entry.task.translateOnly && entry.task.resumeTranslationSubmit))) {
						cloudCandidates.push({ taskId, existing: remote });
						summary.kept++;
						return;
					}
					try {
						await this.backendRequest(`/api/v1/tasks/${encodeURIComponent(taskId)}/cancel`, { method: "POST", timeout: 30000, signal }, operation);
						await this.clearPendingBackendTask(taskId, operation);
						summary.dropped++;
					} catch (error) {
						diagnosticRecoveryFailed = true;
						await this.captureOperationDiagnostic({ code: "RECOVERY_FAILED", outcome: "failed", error, taskId });
						if (__recto_backend_tasks.isBackendTaskNotFoundError(error)) { this.notificationBatches?.endUnavailable(entry.task); await this.clearPendingBackendTask(taskId, operation); summary.dropped++; }
						else {
							this.setPendingBackendRecoveryFeedback(taskId, error, operation);
							this.pendingBackendLastRecoveryError = __recto_diagnostics.getUserFacingErrorMessage(error, "结果恢复未完成，请稍后重试。");
							summary.kept++;
						}
					}
				} else if (kind === "ready") {
					let result;
					try {
						result = await this.fetchBackendTaskResult(taskId, null, { signal }, operation);
					} catch (error) {
						diagnosticRecoveryFailed = true;
						await this.captureOperationDiagnostic({ code: "RECOVERY_FAILED", outcome: "failed", error, taskId });
						// The file window may close between the status query and download.
						if (__recto_backend_tasks.isBackendTaskNotFoundError(error)) { this.notificationBatches?.endUnavailable(entry.task); await this.clearPendingBackendTask(taskId, operation); summary.dropped++; }
						else {
							this.setPendingBackendRecoveryFeedback(taskId, error, operation);
							this.pendingBackendLastRecoveryError = __recto_diagnostics.getUserFacingErrorMessage(error, "结果恢复未完成，请稍后重试。");
							summary.kept++;
						}
						return;
					}
					// mock 占位结果绝不 ack/删除，保住已付费的真实结果（与 T39 一致）。
					if (__recto_backend_model.shouldRejectBackendMockResult(result, true)) {
						await this.captureOperationDiagnostic({ code: "MOCK_RESULT_REJECTED", outcome: "blocked", taskId });
						this.pendingBackendLastRecoveryError = __recto_ui_i18n.rectoUiText("recovery.writeUnavailable");
						summary.kept++;
						return;
					}
					const started = this.beginOperation("写回已完成的论文结果", { silent: true, exclusive: false, operation });
					if (!started) { summary.kept++; return; }
					try {
						const task = { ...(entry.task || {}), recordId: entry.recordId || (entry.task && entry.task.recordId) };
						// T81-S：译文任务的结果里没有正文，必须走译文/可选摘要的写回路，
						// 否则会卡在「后端结果缺少源 Markdown」上反复重试到 blocked。
						if (task.translateOnly) {
							const feedback = { log() {}, itemPartial: "" };
							await this.writeBackendTranslationArtifacts(task, task.stem, result, feedback, operation);
							await this.completePendingBackendTask(taskId, task, task.stem, feedback.itemPartial, operation);
							summary.recovered++;
						} else {
							const stem = await this.writeBackendTaskResult(task, result, null, operation);
							// T84：必须走与前台批次同一段建档分叉，否则库外产物会被写进 folderMap
							// → papers.jsonl → 被 Zotero 同步判成 orphaned。转换耗时长、中途重启
							// 是真实场景，这条路径不是边角。
							await this.commitConvertedTaskRecord(task, stem, result, operation);
							// 库外任务不接着译；库内任务若有冻结的翻译意图，仍需保留 Sidecar。
							await this.cleanupExternalPaperMetadata(task, stem, operation);
							if (await this.prepareBackendTranslationHandoff(taskId, task, stem, operation)) {
								// 先完成本轮 READY 写回；云端交接使用独立操作，不占扫描 promise。
								await this.acknowledgeBackendTaskResult(taskId, { signal: operation.controller.signal }, operation);
								cloudCandidates.push({ taskId });
								summary.kept++;
							} else {
								await this.completePendingBackendTask(taskId, task, stem, undefined, operation);
							}
							summary.recovered++;
						}
					} catch (error) {
						diagnosticRecoveryFailed = true;
						await this.captureOperationDiagnostic({ code: "RECOVERY_FAILED", outcome: "failed", error, taskId });
						// 写回/ack 失败则保留条目，下轮再试；真实结果未 ack 不会被删。
						// 但同一个错误反复出现说明它是确定性的（后端结果本身过不了本地校验），
						// 记次数、到阈值就标 blocked，停止空转并把出路交给用户。
						const reason = __recto_diagnostics.getUserFacingErrorMessage(error, "结果写回未完成，请稍后重试。");
						this.pendingBackendLastRecoveryError = reason;
						const marked = await this.recordPendingBackendTaskFailure(taskId, error, operation);
						if (marked && marked.blocked) summary.blocked = (summary.blocked || 0) + 1;
						summary.kept++;
					} finally {
						this.finishOperation(operation);
					}
				} else if (kind === "terminal") {
					this.notificationBatches?.endUnavailable(entry.task, String(remote.status).toLowerCase() === "failed"
						? __recto_diagnostics.backendPublicErrorText(remote.safeErrorCode, remote.safeErrorParams)
						: __recto_ui_i18n.rectoUiText(String(remote.status).toLowerCase() === "canceled" ? "error.cancelled" : "error.taskExpired"));
					// Expiry is a quiet cleanup. A real failure remains on its paper's row.
					if (String(remote.status).toLowerCase() === "failed") {
						const reason = __recto_diagnostics.backendPublicErrorText(remote.safeErrorCode, remote.safeErrorParams) || __recto_ui_i18n.rectoUiText("error.remoteTask");
						this.taskFeedback?.remember({ task: entry.task, status: "failed", reason });
					}
					await this.clearPendingBackendTask(taskId, operation);
					summary.dropped++;
				} else {
					// 单次快照仍在处理：释放前台，稍后由调度器再次核对。
					const stage = __recto_backend_tasks.resolveBackendProcessingStage(remote.status, remote.processingStage);
					const key = stage === "queued" ? "queued" : "processing";
					summary[key] = (summary[key] || 0) + 1;
					summary.kept++;
				}
			}, { taskId: entry?.taskId }), { signal: this.getActiveSignal(operation), independent: true });
		}
		if (summary.recovered) {
			await this.save();
			await this.writePaperJsonlIndex({ operation }).catch(() => {});
		}
		this.throwIfUnloaded(operation);
		for (const candidate of cloudCandidates) {
			if (this.startPendingBackendCloudRecovery(candidate)) break;
		}
		if (this.diagnosticScope?.getStore()?.outcome === "failed") return summary;
		if (diagnosticRecoveryFailed) await this.diagnosticExit("RECOVERY_HAS_FAILURES", "failed", { items: summary.kept });
		else if (diagnosticRecoveryCancelled) await this.diagnosticExit("RECOVERY_INTERRUPTED", "cancelled", { items: summary.kept });
		else if (summary.kept) await this.diagnosticExit("RECOVERY_PENDING", summary.blocked || this.pendingBackendLastRecoveryError ? "blocked" : "stage", { items: summary.kept });
		return summary;
	},

	applyReaderTheme() {
		const workspace = this.app && this.app.workspace;
		if (!workspace || typeof workspace.getLeavesOfType !== "function") return;
		const leaves = workspace.getLeavesOfType("markdown") || [];
		for (const leaf of leaves) {
			const view = leaf && leaf.view;
			if (!view || !view.containerEl) continue;
			const state = __recto_reader_theme.getReaderViewState(view.file ? view.file.path : null, this.settings);
			this.applyReaderStateToView(view.containerEl, state);
		}
	},

	clearReaderTheme() {
		const workspace = this.app && this.app.workspace;
		if (!workspace || typeof workspace.getLeavesOfType !== "function") return;
		const leaves = workspace.getLeavesOfType("markdown") || [];
		for (const leaf of leaves) {
			const view = leaf && leaf.view;
			if (!view || !view.containerEl) continue;
			this.applyReaderStateToView(view.containerEl, { active: false, theme: null, lang: null });
		}
	},

	applyReaderStateToView(el, state) {
		if (!el || !el.classList || !el.style) return;
		el.classList.toggle(__recto_reader_theme.READER_THEME_CLASS, !!state.active);
		if (state.active) {
			el.setAttribute("data-rc-theme", state.theme);
			if (state.lang) el.setAttribute("lang", state.lang);
			else el.removeAttribute("lang");
			el.style.setProperty("--rc-measure", `${__recto_reader_theme.getReaderWidthPx(this.settings)}px`);
			el.style.setProperty("--rc-line-height", String(__recto_reader_theme.getReaderLineHeight(this.settings)));
			el.style.setProperty("--rc-font-scale", String(__recto_reader_theme.getReaderFontScale(this.settings)));
		} else {
			el.removeAttribute("data-rc-theme");
			el.removeAttribute("lang");
			el.style.removeProperty("--rc-measure");
			el.style.removeProperty("--rc-line-height");
			el.style.removeProperty("--rc-font-scale");
		}
	},

	async cycleReaderTheme() {
		const keys = Object.keys(__recto_reader_theme.READER_THEMES);
		const index = keys.indexOf(this.settings.readerTheme);
		const next = keys[(index + 1) % keys.length];
		this.settings.readerTheme = next;
		await this.save();
		this.applyReaderTheme();
	},
	getOnboardingState() {
		this.settings.onboarding = __recto_settings_defaults.normalizeOnboardingState(this.settings.onboarding);
		return this.settings.onboarding;
	},
	async updateOnboardingState(next) {
		this.settings.onboarding = __recto_settings_defaults.normalizeOnboardingState({
			...this.getOnboardingState(),
			...(next && typeof next === "object" ? next : {}),
		});
		await this.save();
		return this.settings.onboarding;
	},
	// T85-R：引导只在用户**主动打开论文库**时出现——点侧边栏那个图标就是「我要用 Recto」的
	// 明确表达，而 Hub 首屏本来就是空的，引导正是那个空态该说的话。启动时弹等于对着刚打开
	// 笔记的人糊一层教学。`shouldOpenOnboarding` 是一次性的：本会话关掉就不再纠缠，下次启动
	// `resolveOnboardingLoadState` 仍会把它置真（关掉导览不写 completed，见 tour-opening.js 文件头）。
	// T152：引导不再是弹窗，而是论文库导览的第 0 章「开始」，直接演在刚打开的论文库上。
	maybeOpenOnboarding() {
		if (!this.shouldOpenOnboarding || this.isUnloading || this.getOnboardingState().completed) return false;
		this.shouldOpenOnboarding = false;
		void this.startRectoOnboardingTour().catch(error => console.warn("Recto: onboarding tour failed", __recto_diagnostics.getSanitizedErrorMessage(error)));
		return true;
	},

	// T86-D-B：引导关掉之后 `shouldOpenOnboarding` 不再为真，设置页要有一条回得去的路。
	// 不改 `completed`：已经走完或跳过的人只是再看一遍，不是把配置状态清掉。
	openOnboardingReplay() {
		if (this.isUnloading) return;
		void this.startRectoOnboardingTour({ replay: true }).catch(error => console.warn("Recto: onboarding tour failed", __recto_diagnostics.getSanitizedErrorMessage(error)));
	},

	hasCloudProcessingConsent() {
		return this.cloudProcessingConsentAccepted === true;
	},

	assertCloudProcessingConsent(path) {
		if (!__recto_diagnostics.requiresCloudProcessingConsent(path)) return;
		if (!this.hasCloudProcessingConsent()) throw __recto_diagnostics.createCloudConsentRequiredError();
	},

	openDecision(options) {
		const requests = this.operationScope?.getStore()?.intakeRequests;
		const waiting = [...(requests || [])].filter(([, item]) => !item.awaitingConfirmation && !item.cancelled && !item.accepted);
		for (const [recordId] of waiting) this.publishTaskWorkflow({ recordId }, { phase: "confirm" });
		return new Promise(resolve => new __recto_modals.RectoDecisionModal(this, options, resolve).open()).finally(() => {
			for (const [recordId, item] of waiting) if (!item.cancelled && !item.accepted) this.publishTaskWorkflow({ recordId }, { phase: "prepare" });
		});
	},

	async ensureCloudProcessingConsent(options = {}) {
		if (this.hasCloudProcessingConsent()) return true;
		if (options.interactive === false) return false;
		if (options.startup === true && this.cloudProcessingConsentPresented === true) return false;
		if (this.cloudProcessingConsentPromise) return await this.cloudProcessingConsentPromise;
		const pending = this.openDecision(() => ({
				title: __recto_ui_i18n.rectoUiText("consent.title"),
				intro: __recto_ui_i18n.rectoUiText("consent.intro"),
				details: [
					__recto_ui_i18n.rectoUiText("consent.upload"),
					__recto_ui_i18n.rectoUiText("consent.process"),
					__recto_ui_i18n.rectoUiText("consent.retention", { hours: __recto_hub_progress.HUB_QUEUE_RESULT_TTL_HOURS }),
				],
				actions: [
					{ label: __recto_ui_i18n.rectoUiText("consent.later"), value: false },
					{ label: __recto_ui_i18n.rectoUiText("consent.agree"), value: true, cta: true },
				],
			})).then(async accepted => {
			this.cloudProcessingConsentPresented = true;
			if (accepted === true) this.cloudProcessingConsentAccepted = true;
			await this.save();
			return accepted === true;
		});
		this.cloudProcessingConsentPromise = pending;
		try {
			return await pending;
		} finally {
			if (this.cloudProcessingConsentPromise === pending) this.cloudProcessingConsentPromise = null;
		}
	},

	initializeOperationDiagnostics(options = {}) {
		if (this.diagnosticScope) return;
		this.diagnosticScope = __recto_runtime.createRectoContextScope();
		const base = this.app?.vault?.adapter?.getBasePath?.();
		const dir = this.manifest?.dir || `${this.app?.vault?.configDir || ".obsidian"}/plugins/${this.manifest?.id || "recto"}`;
		const sourceFile = base ? __recto_runtime.nodePath.join(base, dir, "main.js") : (typeof __filename === "string" ? __filename : null);
		try { this.diagnosticBuildId = __recto_runtime.crypto.createHash("sha256").update(__recto_runtime.fs.readFileSync(sourceFile)).digest("hex"); } catch { this.diagnosticBuildId = null; }
		const filePath = options.filePath || (base ? __recto_runtime.nodePath.join(base, dir, ".recto-diagnostics.json") : "");
		this.hostProbeFile = options.hostProbeFile || (filePath ? __recto_runtime.nodePath.join(__recto_runtime.nodePath.dirname(filePath), ".recto-host-probe.json") : "");
		if (filePath) this.diagnosticQueue = new __recto_diagnostics.RectoDiagnosticQueue(filePath,
			(events, account, signal) => __recto_backend_client.requestBackendJson({ backendBaseUrl: account.baseUrl, backendSessionToken: account.token }, "/api/v1/diagnostics", {
				method: "POST", body: { events }, signal, timeout: 10000, deadlineMs: 15000,
			}),
			() => ({ userId: __recto_document_metadata.normalizeRectoUuid(this.settings.backendUserId), token: this.settings.backendSessionToken,
				baseUrl: this.settings.backendBaseUrl, allowed: this.hasCloudProcessingConsent() && !this.isUnloading }),
		);
		const entries = {
			runHubTranslateForRecords: "hub_translation", runHubBatchForRecords: "hub_conversion",
			convertExternalPdfsFromCommand: "external_conversion", translateActiveMarkdownFromCommand: "markdown_translation",
			runBackendBatchWithTasks: "batch", recoverPendingBackendTasksOnce: "recovery",
		};
		const stages = {
			prepareDocumentTranslation: "language_preflight", readLocalPaperSidecarText: "read_sidecar",
			buildMarkdownTranslationSidecarText: "read_markdown", createBackendHostedTask: "create_conversion",
			createBackendTranslationTask: "create_translation", uploadBackendTaskPdf: "upload_pdf", uploadBackendTaskSidecar: "upload_sidecar",
			runBackendRealTask: "submit", pollBackendTaskStatus: "poll", fetchBackendTaskResult: "fetch_result",
			writeBackendTaskResult: "write_conversion", writeBackendTranslationArtifacts: "write_translation",
			acknowledgeBackendTaskResult: "ack", persistPendingBackendTask: "persist_task", clearPendingBackendTask: "clear_task",
			commitConvertedTaskRecord: "index", runBackendTranslationPhase: "translation_phase",
		};
		for (const [name, stage] of Object.entries({ ...entries, ...stages })) {
			const original = this[name];
			if (typeof original !== "function") continue;
			this[name] = async (...args) => {
				const parent = name === "recoverPendingBackendTasksOnce" ? null : this.diagnosticScope.getStore();
				const task = ["persistPendingBackendTask", "readLocalPaperSidecarText", "uploadBackendTaskPdf"].includes(name) ? args[1] : args[0];
				const recovered = this.resolveDiagnosticTask(task);
				if (task && typeof task === "object" && !Array.isArray(task) && (task.recordId || task.markdownPath) && !task.diagnosticItemId) {
					task.diagnosticItemId = __recto_document_metadata.normalizeRectoUuid(recovered?.task?.diagnosticItemId) || parent?.itemId || __recto_runtime.crypto.randomUUID();
				}
				const savedId = __recto_document_metadata.normalizeRectoUuid(recovered?.task?.diagnosticOperationId || task?.diagnosticOperationId);
				const context = { operationId: savedId || parent?.operationId || __recto_runtime.crypto.randomUUID(),
					operation: parent?.operation || stage, stage, taskId: parent?.taskId || null,
					itemId: __recto_document_metadata.normalizeRectoUuid(recovered?.task?.diagnosticItemId || task?.diagnosticItemId) || parent?.itemId || null,
					scope: entries[name] ? "operation" : "phase",
					userId: __recto_document_metadata.normalizeRectoUuid(recovered?.task?.diagnosticUserId || task?.diagnosticUserId) || parent?.userId || __recto_document_metadata.normalizeRectoUuid(this.settings.backendUserId) || null,
					pluginVersion: this.manifest?.version || "0.0.0", buildId: this.diagnosticBuildId };
				if (recovered) context.taskId = recovered.taskId;
				if (name.startsWith("createBackend")) context.taskId = null;
				if (typeof args[0] === "string" && __recto_document_metadata.normalizeRectoUuid(args[0])) context.taskId = args[0];
				if (name === "persistPendingBackendTask" && args[1]) args[1] = { ...args[1], diagnosticOperationId: context.operationId, diagnosticUserId: context.userId, diagnosticItemId: context.itemId };
				const started = Date.now();
				return this.diagnosticScope.run(context, async () => {
					await this.captureOperationDiagnostic({ outcome: entries[name] ? "started" : "stage", code: "ENTER", metrics: {
						items: Array.isArray(args[0]) ? args[0].length : 1, bytes: name === "uploadBackendTaskSidecar" ? Buffer.byteLength(args[1] || "", "utf8") : (task?.fileSize || args[1]?.fileSize), pages: task?.translationQuotePages,
					} });
					try {
						const result = await original.apply(this, args);
						if (name.startsWith("createBackend") && result?.taskId) {
							context.taskId = result.taskId;
							if (parent?.itemId) parent.taskId = result.taskId;
							if (task && typeof task === "object") { task.diagnosticOperationId = context.operationId; task.diagnosticUserId = context.userId; }
						}
						await this.captureOperationDiagnostic({ outcome: context.outcome || "succeeded", code: context.code || "COMPLETE",
							metrics: { durationMs: Date.now() - started } });
						if (context.outcome && parent && (entries[name] || ["PARTIAL_RESULT", "TRANSLATION_DEGRADED"].includes(context.code))) {
							if (parent.outcome !== "failed") { parent.outcome = context.outcome; parent.code = context.code; }
						}
						return result;
					} catch (error) {
						await this.captureOperationDiagnostic({ outcome: __recto_diagnostics.isCancellationError(error) ? "cancelled" : (["SAME_TARGET_LANGUAGE", "TARGET_ALREADY_EXISTS", "INSUFFICIENT_CREDITS", "SOURCE_REVISION_MISMATCH"].includes(__recto_diagnostics.classifyRectoDiagnosticError(error)) ? "blocked" : "failed"),
							code: "PHASE_FAILED", error, metrics: { durationMs: Date.now() - started } });
						throw error;
					}
				});
			};
		}
		if (this.diagnosticQueue && options.timer !== false) {
			const flush = () => { void this.diagnosticScope.run(null, () => this.diagnosticQueue.flush()).catch(() => {}); };
			this.diagnosticUploadTimer = setInterval(flush, 15000);
			this.diagnosticUploadTimer.unref?.();
			flush();
			// T157：布局就绪后体检一次宿主能力；双栏两项在真正打开双栏时由 noteRectoHostCapability 补报。
			const probe = () => { void this.probeRectoHostCapabilities().then(states => this.reportRectoHostCapabilities(states)).catch(() => {}); };
			const workspace = this.app && this.app.workspace;
			if (workspace && typeof workspace.onLayoutReady === "function") workspace.onLayoutReady(probe); else probe();
		}
	},
	// T157：返回各项宿主能力的体检结果，不上报；隔离真机门直接调它。传入视图时顺带体检双栏两项。
	async probeRectoHostCapabilities(options = {}) {
		const states = { async_context: await __recto_diagnostics.probeRectoAsyncContext(), ...__recto_diagnostics.probeRectoHostApis(this.app) };
		const preview = options.previewView ? __recto_diagnostics.probeRectoPreviewRenderer(options.previewView) : null;
		const editor = options.editorView ? __recto_diagnostics.probeRectoEditorCoords(options.editorView) : null;
		if (preview) states.preview_renderer = preview;
		if (editor) states.editor_cm = editor;
		return states;
	},
	noteRectoHostCapability(name, status) {
		void this.reportRectoHostCapabilities({ [name]: status }).catch(() => {});
	},
	// 每项只在（插件版本、Obsidian 版本、状态）变化时记一条诊断：ok → succeeded（给诊断台分母），
	// 降级 → failed（进「异常与拦截」）。直接写队列、不经 diagnosticScope——上下文传递本身就是被检项。
	// 复用现有事件字段（operation=host_probe、stage=能力名、code=结论），后端契约不变。
	async reportRectoHostCapabilities(states) {
		if (!this.diagnosticQueue || !this.hostProbeFile) return 0;
		const work = (this.hostProbeSerial || Promise.resolve()).then(async () => {
			if (!this.hostProbeReported) {
				try {
					const parsed = JSON.parse(await __recto_runtime.fs.promises.readFile(this.hostProbeFile, "utf8"));
					this.hostProbeReported = parsed && parsed.version === 1 && parsed.reported && typeof parsed.reported === "object" ? parsed.reported : {};
				} catch { this.hostProbeReported = {}; }
			}
			const pluginVersion = this.manifest?.version || "0.0.0";
			const appVersion = /^\d+(?:\.\d+){1,3}$/.test(__recto_runtime.obsidian.apiVersion || "") ? __recto_runtime.obsidian.apiVersion : "unknown";
			const changed = Object.entries(states || {}).filter(([name, status]) => __recto_diagnostics.RECTO_HOST_CAPABILITIES.includes(name)
				&& __recto_diagnostics.RECTO_HOST_CAPABILITY_STATES.includes(status) && this.hostProbeReported[name] !== `${pluginVersion}|${appVersion}|${status}`);
			if (!changed.length) return 0;
			const context = { operationId: __recto_runtime.crypto.randomUUID(), operation: "host_probe", pluginVersion, buildId: this.diagnosticBuildId };
			const userId = __recto_document_metadata.normalizeRectoUuid(this.settings?.backendUserId) || null;
			for (const [name, status] of changed) {
				await this.diagnosticQueue.append(userId, __recto_diagnostics.buildRectoDiagnosticEvent(context, { stage: name, scope: "operation",
					outcome: status === "ok" ? "succeeded" : "failed", code: `HOST_CAPABILITY_${status.toUpperCase()}` }));
				this.hostProbeReported[name] = `${pluginVersion}|${appVersion}|${status}`;
			}
			// 记账失败只会让下次启动重报一遍，不影响业务。
			try { await __recto_runtime.fs.promises.writeFile(this.hostProbeFile, JSON.stringify({ version: 1, reported: this.hostProbeReported }), "utf8"); } catch {}
			return changed.length;
		});
		this.hostProbeSerial = work.catch(() => 0);
		return work;
	},
	async withDiagnosticItem(task, work, options = {}) {
		const parent = this.diagnosticScope?.getStore();
		if (!parent) return work();
		const context = { ...parent, taskId: options.taskId || null, scope: "item", stage: "item", outcome: null, code: null,
			operationId: __recto_document_metadata.normalizeRectoUuid(task.diagnosticOperationId) || parent.operationId,
			userId: __recto_document_metadata.normalizeRectoUuid(task.diagnosticUserId) || parent.userId,
			itemId: __recto_document_metadata.normalizeRectoUuid(task.diagnosticItemId) || __recto_runtime.crypto.randomUUID() };
		task.diagnosticItemId = context.itemId;
		return this.diagnosticScope.run(context, async () => {
			await this.captureOperationDiagnostic({ code: "ITEM_ENTER", outcome: "started" });
			try {
				const result = await work();
				await this.captureOperationDiagnostic({ code: context.code || "ITEM_COMPLETE", outcome: context.outcome || "succeeded" });
				return result;
			} catch (error) {
				context.code = "ITEM_FAILED"; context.outcome = __recto_diagnostics.isCancellationError(error) ? "cancelled" : "failed";
				throw error;
			}
			finally {
				if (context.outcome && parent.outcome !== "failed") { parent.outcome = context.outcome; parent.code = context.code; }
			}
		});
	},
	async captureOperationDiagnostic(input = {}) {
		const context = this.diagnosticScope?.getStore();
		if (!context || !this.diagnosticQueue) return false;
		const recovered = input.taskId && this.resolveDiagnosticTask(input.taskId);
		const resolved = recovered ? { ...context,
			operationId: __recto_document_metadata.normalizeRectoUuid(recovered.task?.diagnosticOperationId) || context.operationId,
			userId: __recto_document_metadata.normalizeRectoUuid(recovered.task?.diagnosticUserId) || context.userId,
			itemId: __recto_document_metadata.normalizeRectoUuid(recovered.task?.diagnosticItemId) || context.itemId,
		} : context;
		try {
			await this.diagnosticQueue.append(resolved.userId, __recto_diagnostics.buildRectoDiagnosticEvent(resolved, input));
			return true;
		} catch { return false; } // queue tracks persistence gaps; never interrupt business work
	},
	resolveDiagnosticTask(value) {
		return (this.pendingBackendTasks || []).find(e => typeof value === "string" ? e.taskId === value
			: value && (e.task === value || (value.recordId && e.recordId === value.recordId && !!e.task?.translateOnly === !!value.translateOnly)));
	},
	async diagnosticExit(code, outcome = "blocked", metrics = {}) {
		const context = this.diagnosticScope?.getStore();
		if (context) { context.code = code; context.outcome = outcome; }
		await this.captureOperationDiagnostic({ code, outcome, metrics });
	},
	async withDiagnosticRequest(path, options, callback) {
		const context = this.diagnosticScope?.getStore();
		if (!context || !/^\/api\/v1\/tasks(?:\/|$)/.test(path)) return callback(options);
		const taskId = __recto_document_metadata.normalizeRectoUuid(String(path).split("/")[4]);
		const saved = taskId && this.pendingBackendTasks?.find(e => e.taskId === taskId)?.task;
		const requestContext = { ...context, operationId: __recto_document_metadata.normalizeRectoUuid(saved?.diagnosticOperationId) || context.operationId, taskId: taskId || context.taskId };
		const requestId = __recto_runtime.crypto.randomUUID();
		const route = taskId ? path.replace(taskId, ":taskId") : path;
		const input = { taskId, requestId, route, method: options.method || "GET", scope: "request" };
		const started = Date.now();
		return this.diagnosticScope.run(requestContext, async () => {
			// Successful status polling is represented by its phase, not 120 identical events.
			const polling = taskId && path === `/api/v1/tasks/${taskId}`;
			if (!polling) await this.captureOperationDiagnostic({ ...input, code: "REQUEST_START", requestState: "sending" });
			try {
				const result = await callback({ ...options, headers: { ...options.headers, "X-Recto-Operation-Id": requestContext.operationId, "X-Recto-Request-Id": requestId } });
				if (!polling) await this.captureOperationDiagnostic({ ...input, outcome: "stage", code: "REQUEST_COMPLETE", requestState: "responded", metrics: { durationMs: Date.now() - started } });
				return result;
			} catch (error) {
				await this.captureOperationDiagnostic({ ...input, outcome: __recto_diagnostics.isCancellationError(error) ? "cancelled" : "failed", code: "REQUEST_FAILED", error,
					requestState: error.responseReceived || error.httpStatus ? "responded" : "transport_failed", metrics: { httpStatus: error.httpStatus, durationMs: Date.now() - started } });
				throw error;
			}
		});
	},
	async backendRequest(path, options = {}, operation = this.operationScope?.getStore()) {
		this.assertCloudProcessingConsent(path);
		const settings = this.getOperationRequestSettings(operation);
		const result = await this.withDiagnosticRequest(path, options, traced => __recto_backend_client.requestBackendJson(settings, path, {
			...traced,
			signal: options.signal === undefined ? this.getActiveSignal(operation) : options.signal,
		}));
		this.throwIfUnloaded(operation);
		return result;
	},

	async backendMultipartRequest(path, parts, options = {}, operation = this.operationScope?.getStore()) {
		this.assertCloudProcessingConsent(path);
		const settings = this.getOperationRequestSettings(operation);
		const result = await this.withDiagnosticRequest(path, options, traced => __recto_backend_client.requestBackendMultipartJson(settings, path, parts, {
			...traced,
			signal: options.signal === undefined ? this.getActiveSignal(operation) : options.signal,
		}));
		this.throwIfUnloaded(operation);
		return result;
	},

	applyBackendAccountStatus(payload) {
		const credits = payload && (payload.credits || payload);
		if (payload && payload.user) {
			if (payload.user.userId) this.settings.backendUserId = payload.user.userId;
			if (payload.user.email) this.settings.backendAccountEmail = payload.user.email;
			this.settings.backendAccountDisplayName = String(payload.user.displayName || "");
			this.settings.backendAccountStatus = String(payload.user.status || "");
			this.settings.backendAccountRole = String(payload.user.role || "").trim().toLowerCase();
			this.settings.backendAccountEmailVerified = !!payload.user.emailVerified;
			if ("inviteCode" in payload.user) {
				this.settings.backendInviteCode = String(payload.user.inviteCode || "").trim();
			}
		}
		if (payload && payload.session) {
			if (payload.session.token) this.settings.backendSessionToken = payload.session.token;
			if (payload.session.expiresAt) this.settings.backendSessionExpiresAt = String(payload.session.expiresAt);
		}
		if (credits && Number.isFinite(Number(credits.availableCredits))) {
			this.settings.backendLastAvailableCredits = Number(credits.availableCredits);
		}
		if (credits && Number.isFinite(Number(credits.heldCredits))) {
			this.settings.backendLastHeldCredits = Number(credits.heldCredits);
		}
		// 发放额度只用来判断付款是否到账（snapshotCheckoutBilling）；老后端不返回时保持 null。
		if (credits && Number.isFinite(Number(credits.grantedCredits))) {
			this.settings.backendLastGrantedCredits = Number(credits.grantedCredits);
		}
		if (credits && typeof credits === "object") {
			if (Number(credits.creditsPerTranslationPage) > 0) {
				this.settings.backendCreditsPerTranslationPage = Number(credits.creditsPerTranslationPage);
			}
			this.settings.backendAvailableTranslationPages = __recto_account.toBackendCreditNumber(credits.availableTranslationPages);
			this.settings.backendHeldTranslationPages = __recto_account.toBackendCreditNumber(credits.heldTranslationPages);
		}
		// T84-E-A：插件版本按「键在不在」判断——老后端不带 `client`，那时保持上一次读到
		// 的值，不要清空；带了就以它为准（含「清成空」这个有意义的答案）。
		if (payload && typeof payload === "object" && "client" in payload) {
			const release = __recto_update.normalizeRectoClientRelease(payload.client);
			this.settings.backendClientLatestVersion = release.latest;
			this.settings.backendClientMinSupportedVersion = release.minSupported;
		}
		this.settings.backendLastCheckedAt = new Date().toISOString();
		this.settings.backendLastError = "";
	},

	clearBackendAccountSession() {
		this.settings.backendSessionToken = "";
		this.settings.backendSessionExpiresAt = "";
		this.settings.backendUserId = "";
		this.settings.backendAccountDisplayName = "";
		this.settings.backendAccountStatus = "";
		this.settings.backendAccountRole = "";
		this.settings.backendAccountEmailVerified = false;
		this.settings.backendInviteCode = "";
		this.settings.backendLastAvailableCredits = null;
		this.settings.backendLastHeldCredits = null;
		this.settings.backendLastGrantedCredits = null;
		this.settings.backendAvailableTranslationPages = null;
		this.settings.backendHeldTranslationPages = null;
		this.settings.backendLastCheckedAt = "";
	},

	hasBackendAccountSession() {
		return !!String(this.settings.backendSessionToken || "").trim();
	},

	// T71 浏览器登录第 1 步：申请一张交接单。pollSecret 是凭据，只留在内存里，
	// 绝不写进 settings——data.json 会被同步、备份、贴进 issue。
	async startBackendBrowserLogin(options = {}) {
		const payload = await this.backendRequest("/api/v1/auth/handoff/start", {
			method: "POST",
			body: { clientLabel: "Obsidian", uiLocale: this.uiLocale },
			timeout: options.timeout || 30000,
			noAuth: true,
		});
		this.pendingAuthHandoff = {
			handoffId: String((payload && payload.handoffId) || ""),
			pollSecret: String((payload && payload.pollSecret) || ""),
			loginUrl: String((payload && payload.loginUrl) || ""),
			expiresAt: String((payload && payload.expiresAt) || ""),
			startedAt: Date.now(),
		};
		if (!this.pendingAuthHandoff.handoffId || !this.pendingAuthHandoff.loginUrl) {
			this.pendingAuthHandoff = null;
			throw __recto_ui_i18n.createRectoUiError("account.noLoginUrl");
		}
		this.settings.backendLastError = "";
		await this.save();
		return this.pendingAuthHandoff;
	},

	clearPendingBrowserLogin() {
		this.pendingAuthHandoff = null;
	},

	// 弹窗订阅这里，好让深链回跳（可能发生在弹窗关着的时候）也能把界面刷新到位。
	onBrowserLoginChanged(listener) {
		if (!this.browserLoginListeners) this.browserLoginListeners = new Set();
		this.browserLoginListeners.add(listener);
		return () => this.browserLoginListeners.delete(listener);
	},

	notifyBrowserLoginChanged() {
		for (const listener of this.browserLoginListeners || []) {
			try {
				listener();
			} catch (error) {
				console.warn("Recto: browser login listener failed", __recto_diagnostics.getSanitizedErrorMessage(error));
			}
		}
	},

	// Hub 的队列条订阅这里。写者只有两处：StatusBarProgress（进行中快照）与
	// persist/clearPendingBackendTask（已提交未写回）。状态栏与队列条读同一份，不会不一致。
	onTaskQueueChanged(listener) {
		if (!this.taskQueueListeners) this.taskQueueListeners = new Set();
		this.taskQueueListeners.add(listener);
		return () => this.taskQueueListeners.delete(listener);
	},

	notifyTaskQueueChanged() {
		this.ensureTaskFeedback()?.render();
		for (const listener of this.taskQueueListeners || []) {
			try {
				listener();
			} catch (error) {
				console.warn("Recto: task queue listener failed", __recto_diagnostics.getSanitizedErrorMessage(error));
			}
		}
	},

	getHubQueueView() {
		const view = __recto_hub_progress.buildHubQueueView(
			this.pendingBackendTasks,
			Date.now(),
			(this.activeOperation && this.activeOperation.runId) || ""
		);
		const rows = (this.localTaskIntents || []).map(item => ({ taskId: item.id, local: true,
			recordId: item.task.recordId, name: item.task.name || item.task.recordId, kind: "local",
			status: item.state, blocked: item.state === "blocked", ageText: "", failure: "" }));
		view.counts.local = rows.length;
		view.counts.localBlocked = rows.filter(row => row.blocked).length;
		view.rows.push(...rows);
		view.empty = !view.rows.length;
		return view;
	},

	ensureTaskFeedback() {
		if (this.isUnloading) return null;
		if (!this.taskFeedback && typeof document !== "undefined" && document.body && typeof this.addStatusBarItem === "function") {
			this.taskFeedback = new __recto_tasks_ui.RectoTaskFeedback(this);
		}
		return this.taskFeedback;
	},

	showTaskReceipt(action, repeated = false, suffix = "") {
		this.taskReceiptNotice?.hide?.();
		this.taskReceiptNotice = __recto_ui_i18n.showRectoNotice(__recto_ui_i18n.rectoUiText(repeated ? "feedback.alreadyReceived" : `feedback.received.${action}`) + suffix, { tone: repeated ? "attention" : "neutral", brief: !suffix });
	},

	publishTaskWorkflow(task, patch) {
		if (this.isUnloading || !task) return;
		const tracker = this.taskWorkflowProgress ||= new __recto_tasks_ui.RectoTaskProgress();
		const state = tracker.update(task, patch);
		this.notifyTaskQueueChanged();
		return state;
	},

	observeBackendWorkflow(taskId, remote) {
		const entry = this.pendingBackendTasks?.find(item => item.taskId === taskId);
		if (!entry) return;
		const phase = __recto_backend_tasks.normalizeTaskWorkflowStage(remote.workflowStage)
			|| __recto_backend_tasks.resolveBackendProcessingStage(remote.status, remote.processingStage)
			|| __recto_hub_progress.BACKEND_STATUS_PHASES[remote.status];
		if (phase) this.publishTaskWorkflow(entry.task, {
			leg: entry.task.translateOnly ? "translation" : "conversion",
			phase: remote.status === "ready" ? "download" : phase,
			sub: remote.progress?.phase === phase ? remote.progress : null, retrying: false,
		});
	},

	confirmHubTaskBatch(action, count, needsConversion = false) {
		return this.openDecision(() => ({
			variant: "batch-confirm",
			title: __recto_ui_i18n.rectoUiText(action === "translate" ? "batch.confirmTranslate" : "batch.confirmConvert", { count }),
			intro: __recto_ui_i18n.rectoUiText(action !== "translate" ? "batch.convertDescription" : needsConversion ? "batch.convertTranslateDescription" : "batch.translateDescription"),
			actions: [
				{ label: __recto_ui_i18n.rectoUiText("dialog.cancel"), value: false },
				{ label: __recto_ui_i18n.rectoUiText(action === "translate" ? "batch.startTranslate" : "batch.startConvert"), value: true, cta: true },
			],
		}));
	},

	async runHubTaskIntake(action, entries, run) {
		if (!entries.length) return;
		const requests = this.hubTaskRequests ||= new Map();
		const available = entries.filter(entry => !requests.has(entry.recordId)
			&& !this.hasPendingBackendTaskForRecord?.(entry.recordId)
			&& !(this.localTaskIntents || []).some(item => item.task.recordId === entry.recordId)
			&& !this.hubReimportRecordIds?.has(entry.recordId)
			&& this.settings?.paperReimport?.recordId !== entry.recordId);
		if (!available.length) {
			if (entries.some(entry => requests.get(entry.recordId)?.awaitingConfirmation)) return;
			if (entries.some(entry => requests.has(entry.recordId) || this.hasPendingBackendTaskForRecord?.(entry.recordId) || (this.localTaskIntents || []).some(item => item.task.recordId === entry.recordId))) this.showTaskReceipt(action, true);
			else __recto_ui_i18n.showRectoNotice(__recto_ui_i18n.rectoUiText("feedback.unavailable"), { tone: "attention" });
			return;
		}
		const selected = new Map();
		for (const entry of available) {
			const request = { name: entry.titleOriginal || entry.recordId, action, cancelled: false, accepted: false, awaitingConfirmation: available.length > 1 };
			requests.set(entry.recordId, request); selected.set(entry.recordId, request);
		}
		try {
			await this.withOperationContext("hub-task-intake", async operation => {
				operation.intakeOnly = true;
				operation.intakeRequests = selected;
				for (const request of selected.values()) request.operation = operation;
				// Reserve the selection immediately, but keep unconfirmed requests out of task feedback.
				if (available.length > 1 && !(await this.confirmHubTaskBatch(action, available.length,
					available.some(entry => entry.conversionStatus !== "converted")))) return;
				this.throwIfUnloaded(operation);
				for (const entry of available) {
					const request = selected.get(entry.recordId);
					if (request.cancelled) continue;
					request.awaitingConfirmation = false;
					this.taskFeedback?.recent.delete(entry.recordId);
					this.publishTaskWorkflow({ recordId: entry.recordId, name: request.name, requestTranslation: action === "translate",
						translateOnly: action === "translate" && entry.conversionStatus === "converted", requestSummary: action === "translate" && operation.processingChoices.requestSummary }, { phase: "prepare", reset: true });
				}
				this.notifyTaskQueueChanged();
				// Let the preparing row paint before PDF inspection / hashing starts.
				await new Promise(resolve => setTimeout(resolve, 30));
				this.throwIfUnloaded(operation);
				const ids = [...selected].filter(([, item]) => !item.cancelled).map(([id]) => id);
				if (ids.length) await run(ids, operation, { batchConfirmed: true });
			}, { independent: true });
		} catch (error) {
			if (!this.isUnloading && ![...selected.values()].every(item => item.cancelled) && !__recto_diagnostics.isCancellationError(error)) __recto_ui_i18n.showRectoNotice(__recto_diagnostics.getUserFacingErrorMessage(error), { tone: "error" });
		} finally {
			for (const [id, request] of selected) if (requests.get(id) === request) requests.delete(id);
			this.notifyTaskQueueChanged();
		}
	},

	cancelPreparingTask(recordId) {
		const request = this.hubTaskRequests?.get(recordId);
		if (!request || request.accepted || request.cancelled || this.isUnloading || this.rectoPluginUpdateInstalling) return false;
		request.cancelled = true;
		this.taskReceiptNotice?.hide?.();
		const operation = request.operation;
		if (operation && [...operation.intakeRequests.values()].every(item => item.cancelled || item.accepted)) operation.controller.abort();
		this.notifyTaskQueueChanged();
		return true;
	},

	isCancelledTaskIntake(recordId, operation = this.operationScope?.getStore()) {
		return operation?.intakeRequests?.get(recordId)?.cancelled === true;
	},

	openExternalUrl(url) {
		const target = String(url || "").trim();
		if (!/^https?:\/\//i.test(target)) throw __recto_ui_i18n.createRectoUiError("account.invalidLoginUrl");
		if (typeof window !== "undefined" && typeof window.open === "function") {
			window.open(target, "_blank");
			return true;
		}
		throw __recto_ui_i18n.createRectoUiError("account.browserUnavailable");
	},

	// 深链回跳：不带凭据，只是催一次轮询。id 对不上就什么都不做。
	announceRectoLogin() {
		const identity = this.settings.backendUserId || "signed-in";
		if (this.lastAnnouncedLogin === identity) return;
		this.lastAnnouncedLogin = identity;
		__recto_ui_i18n.showRectoNotice(__recto_ui_i18n.rectoUiText("account.loginSuccess"), { tone: "success", brief: true });
	},

	async handleBrowserLoginCallback(params) {
		if (!__recto_account.matchesPendingHandoff(this.pendingAuthHandoff, params)) return { status: "ignored" };
		try {
			const result = await this.pollBackendBrowserLogin({ timeout: 30000 });
			if (result.status === "approved") {
				this.announceRectoLogin();
				// 与弹窗轮询那条 approved 分支同一个理由：整条取数链路只有 refreshBackendBilling
				// 一个入口，不在这里取一次，刚登录的用户打开账号面板看到的就是「套餐读取失败」。
				// 这一趟失败不算登录失败——登录已经成功了，套餐面板自己还会再试并如实报状态。
				await this.refreshBackendBilling({ timeout: 30000 }).catch(() => {});
				if (this.refreshAccountDependentViews) this.refreshAccountDependentViews();
			}
			this.notifyBrowserLoginChanged();
			return result;
		} catch (error) {
			this.settings.backendLastError = __recto_diagnostics.getUserFacingErrorMessage(error, "登录未完成，请稍后重试。");
			await this.save();
			this.notifyBrowserLoginChanged();
			return { status: "error" };
		}
	},

	// T71 浏览器登录第 3 步：轮询交接单。返回 pending / approved / expired / consumed。
	// approved 时后端才现场签发会话，同一张单子只兑换得出一个会话。
	async pollBackendBrowserLogin(options = {}) {
		const pending = this.pendingAuthHandoff;
		if (!pending) return { status: "idle" };
		const payload = await this.backendRequest("/api/v1/auth/handoff/poll", {
			method: "POST",
			body: { handoffId: pending.handoffId, pollSecret: pending.pollSecret },
			timeout: options.timeout || 30000,
			noAuth: true,
		});
		const status = String((payload && payload.status) || "").toLowerCase();
		if (status !== "approved") return { status: status || "pending" };
		this.applyBackendAccountStatus(payload);
		this.pendingAuthHandoff = null;
		await this.save();
		return { status: "approved", payload };
	},

	async requestBackendEmailVerification(email, options = {}) {
		const payload = await this.backendRequest("/api/v1/auth/email-verification", {
			method: "POST",
			body: { email: String(email || "").trim(), uiLocale: this.uiLocale },
			timeout: options.timeout || 30000,
			noAuth: true,
		});
		this.settings.backendLastError = "";
		await this.save();
		return payload;
	},

	async logoutBackendAccount(options = {}) {
		this.lastAnnouncedLogin = "";
		if (this.hasBackendAccountSession()) {
			await this.backendRequest("/api/v1/auth/logout", {
				method: "POST",
				timeout: options.timeout || 30000,
			}).catch(error => {
				this.settings.backendLastError = __recto_diagnostics.getUserFacingErrorMessage(error, "登录状态检查未完成，请稍后重试。");
			});
		}
		this.clearBackendAccountSession();
		this.clearPendingBrowserLogin();
		await this.save();
	},

	async ensureBackendAccountSession(options = {}, operation = this.operationScope?.getStore()) {
		if (!this.hasBackendAccountSession()) {
			throw __recto_ui_i18n.createRectoUiError("account.signInRequired");
		}
		const payload = await this.backendRequest("/api/v1/me", {
			timeout: options.timeout || 30000,
			signal: options.signal,
		}, operation);
		this.getOperationRequestSettings(operation);
		this.applyBackendAccountStatus(payload);

		if (operation && !operation.account.backendUserId) operation.account.backendUserId = this.settings.backendUserId;
		await this.save();
		return payload;
	},

	async refreshBackendCredits(options = {}) {
		return await this.ensureBackendAccountSession(options);
	},

	async refreshBackendPlans(options = {}) {
		const plans = await this.backendRequest("/api/v1/plans", {
			timeout: options.timeout || 30000,
			noAuth: true,
		});
		__recto_backend_tasks.applyBackendPlansToSettings(this.settings, plans);
		await this.save();
		return plans;
	},

	async refreshBackendBilling(options = {}) {
		const plans = await this.refreshBackendPlans(options);
		if (this.hasBackendAccountSession()) {
			await this.refreshBackendCredits(options);
		}
		return {
			plans,
			credits: {
				availableCredits: this.settings.backendLastAvailableCredits,
				heldCredits: this.settings.backendLastHeldCredits,
			},
		};
	},

	// T82-A 下单第 1 步，也是插件在整条支付链路里唯一做的一件事：为选中的套餐申请一张
	// 支付交接单，拿到要在浏览器里打开的地址。下单、二维码、订单状态全在网页上。
	//
	// 返回的地址 fragment 里带着一次性认领密钥，所以它**绝不能进 settings**——打开即用完，
	// 用完就忘（跨区不变量 6：会话凭据绝不进 data.json）。
	async startBackendCheckout(planCode, options = {}) {
		await this.ensureBackendAccountSession(options);
		const cleanPlanCode = String(planCode || (__recto_backend_tasks.getBackendSelectedPlan(this.settings) || {}).code || "").trim();
		if (!cleanPlanCode) throw __recto_ui_i18n.createRectoUiError("account.choosePlan");
		const payload = await this.backendRequest("/api/v1/checkout/handoff/start", {
			method: "POST",
			body: {
				planCode: cleanPlanCode,
				uiLocale: this.uiLocale,
				...(options.paymentProvider ? { paymentProvider: options.paymentProvider } : {}),
			},
			timeout: options.timeout || 30000,
			signal: options.signal,
		});
		const url = String((payload && payload.checkoutUrl) || "").trim();
		if (!/^https?:\/\//i.test(url)) throw __recto_ui_i18n.createRectoUiError("account.noCheckoutUrl");
		return url;
	},

	applyBackendPreferences(payload) {
		__recto_backend_tasks.applyBackendPreferencesToSettings(this.settings, payload);
	},

	// 偏好是单向的：本地改一次就 PATCH 上去，每次建任务前也会再 PATCH 一次，后端拿到的永远是本地这份。
	// 反向拉取（GET /me/preferences）随 T82-D 的手动同步按钮一起删了——它唯一的调用方就是那个按钮，
	// 留着只会让人以为存在双向同步。真要做多端同步，得先想清楚哪一边算准。
	async saveBackendPreferences(options = {}, operation = this.operationScope?.getStore()) {
		const payload = await this.backendRequest("/api/v1/me/preferences", {
			method: "PATCH",
			body: __recto_backend_tasks.getBackendPreferencesPayload(this.settings),
			timeout: options.timeout || 30000,
		}, operation);
		this.applyBackendPreferences(payload);
		await this.save();
		return payload;
	},

	async ensureDocumentLanguageCapabilities(operation = this.operationScope?.getStore()) {

		if (operation?.documentLanguageCapabilities) { this.throwIfUnloaded(operation); return operation.documentLanguageCapabilities; }
		// Request failures retain their code for diagnostics and safe, actionable UI messages.
		let capabilities;
		try { capabilities = await this.backendRequest("/api/v1/tasks/capabilities", { timeout: 30000 }, operation); }
		catch (error) {
			if (!__recto_backend_tasks.isBackendTaskNotFoundError(error)) throw error;
			// A missing capability endpoint is an older service, not an expired paper task.
			const unsupported = __recto_ui_i18n.createRectoUiError("error.documentLanguageUnsupported");
			unsupported.cause = error;
			throw unsupported;
		}
		if (!capabilities || capabilities.version !== 1 || capabilities.namingVersion !== 1 || capabilities.unifiedOutput !== true || !Array.isArray(capabilities.ocrLanguages)) {
			throw __recto_ui_i18n.createRectoUiError("error.documentLanguageUnsupported");
		}
		if (!this.settings.documentLanguages || this.settings.documentLanguages.unifiedOutput !== true) {
			const remote = await this.backendRequest("/api/v1/me/preferences", { timeout: 30000 }, operation);
			const migrated = __recto_document_metadata.migrateDocumentLanguages({ ...this.settings, ...(this.settings.documentLanguageLegacy || {}) }, remote);
			this.settings.documentLanguages = { ...migrated, unifiedOutput: true, summaryLanguage: migrated.translationTarget.id, ocrLanguage: "auto" };
			delete this.settings.documentLanguageLegacy;
			await this.save();
		}
		this.documentLanguageCapabilities = capabilities;
		if (operation) operation.documentLanguageCapabilities = capabilities;
		return capabilities;
	},

	async prepareDocumentTranslation(task, stem, sidecarText, recovering = false, operation = this.operationScope?.getStore()) {
		const sidecar = JSON.parse(sidecarText);
		const info = this.folderMap && this.folderMap[task.recordId] || {};
		const folder = __recto_document_alignment.isRectoMarkdownTranslationTask(task) ? __recto_runtime.nodePath.posix.dirname(task.markdownPath) : this.resolveTaskPaperFolder(task, stem);
		const sourcePath = task.markdownPath || task.sourcePath || info.sourcePath
			|| this.findOriginalMarkdownInPaperFolder(this.app.vault.getAbstractFileByPath(folder))?.path;
		const sourceFile = this.app.vault.getAbstractFileByPath(sourcePath);
		if (!sourceFile) throw new Error(__recto_document_metadata.documentLanguageText("找不到原文，未提交翻译。", "Source file is missing. Translation was not submitted."));
		const sourceMarkdown = await this.app.vault.read(sourceFile);
		const sourceHash = __recto_document_metadata.documentContentHash(sourceMarkdown);
		if (recovering) {
			if (!this.rectoSourceMatchesHash(sourcePath, sourceMarkdown, task.sourceContentHash) || task.languageContract.sourceRevisionId !== sidecar.sourceRevision.id) throw new Error(__recto_document_metadata.documentLanguageText("原文已改变，无法恢复这次翻译。", "The source changed; this translation cannot be resumed."));
			return;
		}
		const preferences = this.settings.documentLanguages;
		const target = __recto_document_metadata.normalizeDocumentLanguage(task.languageContract && task.languageContract.target || preferences.translationTarget);
		let source = __recto_document_metadata.normalizeDocumentLanguage(task.languageContract && task.languageContract.source);
		let evidence = source ? task.languageContract.sourceEvidence : "unknown";
		const registeredSource = this.settings.documentArtifacts?.[sourcePath];
		// 路径可被重新导入复用；只有当前文档、当前版本的登记才能参与原文校验。
		const recordedSource = registeredSource?.documentId === sidecar.document.id
			&& registeredSource?.sourceRevisionId === sidecar.sourceRevision.id ? registeredSource : null;
		if (!__recto_document_alignment.isRectoMarkdownTranslationTask(task) && (recordedSource?.sourceContentHash || info.sourceContentHash)
			&& !this.rectoSourceMatchesHash(sourcePath, sourceMarkdown, recordedSource?.sourceContentHash || info.sourceContentHash)) throw new Error(__recto_document_metadata.documentLanguageText("原文已改变，请重新转换以更新定位信息后再翻译。", "The source changed. Convert it again to refresh its structure before translating."));
		if (!source && this.rectoSourceMatchesHash(sourcePath, sourceMarkdown, recordedSource?.sourceContentHash) && recordedSource.sourceRevisionId === sidecar.sourceRevision.id) {
			source = __recto_document_metadata.normalizeDocumentLanguage(recordedSource.sourceLanguage); evidence = source ? recordedSource.sourceLanguageEvidence || "recorded" : "unknown";
		}
		if (!source && info.sourceRevisionId === sidecar.sourceRevision.id && this.rectoSourceMatchesHash(sourcePath, sourceMarkdown, info.sourceContentHash)) {
			source = __recto_document_metadata.normalizeDocumentLanguage(info.sourceLanguage);
			evidence = source ? info.sourceLanguageEvidence || "recorded" : "unknown";
		}
		if (!source && !info.namingVersion && !__recto_document_alignment.isRectoMarkdownTranslationTask(task) && /^en-/.test(sourceFile.name)) { source = __recto_document_metadata.normalizeDocumentLanguage("en"); evidence = "recorded"; }
		if (!source || source.id === "zh") {
			const resolved = __recto_document_metadata.resolveDocumentSourceLanguage(sourceMarkdown, info.zoteroMetadata || task.zoteroMetadata);
			source = resolved.source; evidence = resolved.evidence;
		}
		if (!target || target.id === "zh" || (source.id === target.id && evidence !== "fallback")) throw new Error(__recto_document_metadata.documentLanguageText("原文与目标语言相同，请选择其他目标语言。", "Source and target languages are the same. Choose another target."));
		if (["zotero", "fallback"].includes(evidence)) {
			const capabilities = this.documentLanguageCapabilities || await this.ensureDocumentLanguageCapabilities(operation);
			if (capabilities.automaticSourceLanguage !== 1) throw __recto_ui_i18n.createRectoUiError("error.documentLanguageUnsupported");
		}
		const translationPath = __recto_document_metadata.documentArtifactPath(folder, stem, target.prefix);
		if (!info.namingVersion && !__recto_document_alignment.isRectoMarkdownTranslationTask(task) && /^en-/.test(sourceFile.name) && target.id === "zh-Hans"
			&& this.app.vault.getAbstractFileByPath(__recto_runtime.obsidian.normalizePath(`${folder}/${__recto_library_paths.getChineseMarkdownFileName(stem)}`))) throw Object.assign(new Error(__recto_document_metadata.documentLanguageText("已有中文译文，已保留，未重复提交翻译。", "A Chinese translation already exists. It was preserved; no duplicate translation was submitted.")), { rectoBatchSkipReason: "completed" });
		if (translationPath.toLowerCase() === sourcePath.toLowerCase() || this.app.vault.getAbstractFileByPath(translationPath)
			|| (this.app.vault.getFiles && this.app.vault.getFiles().some(file => file.path.toLowerCase() === translationPath.toLowerCase()))) throw Object.assign(new Error(__recto_document_metadata.documentLanguageText("目标译文文件已存在，已保留原文件，未提交翻译。", "The target file already exists. It was preserved; translation was not submitted.")), { rectoBatchSkipReason: "completed" });
		const unifiedOutput = task.languageContract ? task.languageContract.unifiedOutput === true : preferences.unifiedOutput === true;
		// T166：这一刻的哈希会冻进任务与译文记录；原文与格式基线指纹一致时记进基线，之后再高亮也认得它。
		this.recordRectoSourceHash(sourcePath, sourceMarkdown);
		Object.assign(task, { namingVersion: 1, sourcePath, translationPath, sourceContentHash: sourceHash, sourceRevisionId: sidecar.sourceRevision.id, protectExistingTranslation: true,
			languageContract: { version: 1, namingVersion: 1, source, sourceEvidence: evidence, target, sourceRevisionId: sidecar.sourceRevision.id,
				ocrLanguage: unifiedOutput ? "auto" : task.languageContract?.ocrLanguage || preferences.ocrLanguage, ...(unifiedOutput ? { unifiedOutput: true } : {}) } });
	},

	// ── T84-E-A 插件自更新（壳）────────────────────────────────────
	// 纯判定全在 decideRectoPluginUpdate 里，这里只负责取值、下载、落盘、重载与说话。

	getRectoPluginUpdateState() {
		return __recto_update.normalizeRectoPluginUpdateState(this.settings && this.settings.pluginUpdate);
	},

	async saveRectoPluginUpdateState(patch) {
		this.settings.pluginUpdate = __recto_update.normalizeRectoPluginUpdateState({
			...this.getRectoPluginUpdateState(),
			...(patch || {}),
		});
		await this.save();
	},

	// 自重载会走 onunload，那里会 abort 掉活动操作。让路的判据只看「此刻有没有人在跑」。
	isRectoPluginUpdateBusy() {
		return !!(this.activeOperation || this.operations?.size || this.pendingBackendRecoveryPromise);
	},

	describeRectoPluginUpdate() {
		return __recto_update.decideRectoPluginUpdate({
			current: this.manifest ? this.manifest.version : "",
			client: {
				latest: this.settings.backendClientLatestVersion,
				minSupported: this.settings.backendClientMinSupportedVersion,
			},
			update: this.settings.pluginUpdate,
			busy: this.isRectoPluginUpdateBusy(),
			appVersion: __recto_runtime.obsidian.apiVersion,
		});
	},

	/**
	 * 自重载会把 Hub 叶子、状态栏、ribbon 整个拆掉重建，中间那一下会闪。盖一层与主题同色的
	 * 幕布把这一秒糊过去：幕布是**裸 DOM**、没有走 `register*`，所以插件卸载时不会被带走，
	 * 正好活过重载，由新实例上线时揭掉。
	 *
	 * **一律 `pointer-events: none`，且自带兜底定时器**：万一新实例没起来、定时器又没跑到，
	 * 它至多是一层挡不住任何操作的半透明色，绝不会把用户锁在界面外——一个纯装饰的东西，
	 * 只允许有这一种失败姿态。
	 */
	showRectoUpdateVeil() {
		this.clearRectoUpdateVeil(true);
		const veil = document.body.createDiv({ cls: "recto-ui recto-update-veil" });
		veil.createDiv({ cls: "recto-update-veil-label", text: __recto_ui_i18n.rectoUiText("update.applying", { brand: __recto_ui_brand.RECTO_BRAND_NAME }) });
		window.setTimeout(() => veil.remove(), __recto_update.RECTO_PLUGIN_UPDATE_VEIL_MAX_MS);
		return veil;
	},

	clearRectoUpdateVeil(immediate = false) {
		for (const el of Array.from(document.querySelectorAll(".recto-update-veil"))) {
			if (immediate) {
				el.remove();
				continue;
			}
			el.classList.add("is-leaving");
			window.setTimeout(() => el.remove(), 240);
		}
	},

	// 上一次自更新留给「下一个实例」的一句话。热重载与重启走同一条路，都在这里兑现。
	async announceRectoPluginUpdateInstalled() {
		const version = this.getRectoPluginUpdateState().installedNotice;
		if (!version) return;
		await this.saveRectoPluginUpdateState({ installedNotice: "" });
		__recto_ui_i18n.showRectoNotice(__recto_ui_i18n.rectoUiText("update.installedNotice", { brand: __recto_ui_brand.RECTO_BRAND_NAME, version }), { tone: "success" });
	},

	// 启动后查一次，不轮询。凭据在就顺手刷一次 /api/v1/me（同时把额度与档位也刷新了）。
	// 刷不到就用上次读到的值往下走：没登录、未同意云端处理、网络不通都不该让更新提醒消失，
	// 而「一次都没读到过」本来就是空值 → 什么都不做，不会凭空提示。
	async checkRectoPluginUpdateOnStartup() {
		if (this.isUnloading) return;
		if (this.hasBackendAccountSession()) {
			try {
				await this.ensureBackendAccountSession({ timeout: 30000 });
			} catch (error) {
				console.warn("Recto: account refresh before update check failed", __recto_diagnostics.getSanitizedErrorMessage(error));
			}
		}
		if (this.isUnloading) return;
		const decision = this.describeRectoPluginUpdate();
		if (decision.action === "auto") {
			if (await this.runRectoPluginUpdate(decision.target, { silent: true })) return;
			// **自动更新失败必须降级成提醒。** 静默失败最坏的形态不是「这次没更新成」，而是
			// 「用户从此不知道有新版」——连不上 GitHub 时每次启动都悄悄失败，一声不吭。
			// 同一版本仍然只提醒一次（靠 ignoredVersion 兜住），不会每次启动都弹。
			if (this.isRectoPluginUpdateBusy()) return;
			const state = this.getRectoPluginUpdateState();
			if (state.ignoredVersion && __recto_update.compareRectoPluginVersions(state.ignoredVersion, decision.target) >= 0) return;
		} else if (decision.action !== "notify") {
			return;
		}
		// 云端处理确认也是弹窗，两个叠在一起会让人分不清在答哪一个。等它先落定。
		if (this.cloudProcessingConsentPromise) await this.cloudProcessingConsentPromise.catch(() => null);
		if (this.isUnloading) return;
		await this.promptRectoPluginUpdate(decision.target);
	},

	/**
	 * 更新提示走 `RectoDecisionModal`（与多篇处理确认同一个弹窗），不是右上角的 Notice——
	 * 角落通知太容易被错过，而这条一个版本只出现一次，错过就等于没提示（2026-08-14 用户拍板）。
	 *
	 * 同一个版本只提示一次：**摆出来的那一刻就记下**，不等用户点「跳过」。关掉弹窗与点
	 * 「跳过此版本」因此是同一个结果；补偿是设置页那颗「检查更新」，它会先把记录清掉。
	 */
	async promptRectoPluginUpdate(version) {
		const current = this.manifest ? String(this.manifest.version || "") : "";
		await this.saveRectoPluginUpdateState({ ignoredVersion: version });
		const choice = await this.openDecision(() => ({
			title: __recto_ui_i18n.rectoUiText("update.newVersion", { brand: __recto_ui_brand.RECTO_BRAND_NAME, version }),
			intro: __recto_ui_i18n.rectoUiText("update.intro", { current, version }),
			details: [
				__recto_ui_i18n.rectoUiText("update.autoDesc"),
				__recto_ui_i18n.rectoUiText("update.onceDesc"),
				__recto_ui_i18n.rectoUiText("update.sourceDesc"),
			],
			actions: [
				{ label: __recto_ui_i18n.rectoUiText("update.skip"), value: "skip" },
				{ label: __recto_ui_i18n.rectoUiText("update.once"), value: "once" },
				{ label: __recto_ui_i18n.rectoUiText("update.auto"), value: "auto", cta: true },
			],
		}));
		if (choice === "auto") await this.saveRectoPluginUpdateState({ autoUpdate: true });
		if (choice === "auto" || choice === "once") await this.runRectoPluginUpdate(version, { silent: false });
	},

	// 设置页那颗手动入口。「只提示一次」把随手关掉的人挡在了门外，这里是他们唯一的回头路，
	// 所以先把「跳过」清掉再查。
	async checkRectoPluginUpdateFromSettings() {
		// 这里同时是**被拉黑版本的人工重试入口**：先解封再查。
		await this.saveRectoPluginUpdateState({ ignoredVersion: "", blockedVersion: "", blockedAppVersion: "" });
		if (this.hasBackendAccountSession()) {
			try {
				await this.ensureBackendAccountSession({ timeout: 30000 });
			} catch (error) {
				console.warn("Recto: account refresh before update check failed", __recto_diagnostics.getSanitizedErrorMessage(error));
			}
		}
		const decision = this.describeRectoPluginUpdate();
		if (decision.action === "notify") {
			await this.promptRectoPluginUpdate(decision.target);
			return;
		}
		if (decision.action === "auto") {
			await this.runRectoPluginUpdate(decision.target, { silent: false });
			return;
		}
		if (decision.reason === "busy") {
			__recto_ui_i18n.showRectoNotice(__recto_ui_i18n.rectoUiText("update.waitForBatch"), { tone: "attention" });
			return;
		}
		if (decision.reason === "up-to-date") {
			__recto_ui_i18n.showRectoNotice(__recto_ui_i18n.rectoUiText("update.latest", { brand: __recto_ui_brand.RECTO_BRAND_NAME }), { tone: "neutral" });
			return;
		}
		__recto_ui_i18n.showRectoNotice(__recto_ui_i18n.rectoUiText("update.checkFailed"), { tone: "error" });
	},

	/**
	 * 下载三件套 → 校验 → 落盘 → 自重载。任何一步失败都不动磁盘上的旧版本。
	 *
	 * 只在版本严格升高时下载，同一版本绝不重复拉：社区商店的下载量按 Release 里
	 * `manifest.json` 的下载次数算，重复拉同一版就是在刷数据。
	 */
	async runRectoPluginUpdate(version, options = {}) {
		const target = String(version || "").trim();
		const current = this.manifest ? String(this.manifest.version || "") : "";
		if (!__recto_update.isRectoPluginVersion(target) || !__recto_update.isRectoPluginVersion(current)) return false;
		if (__recto_update.compareRectoPluginVersions(target, current) <= 0) return false;
		// 有批次在跑就让路。这道门必须装在**执行者**这里，不能只写在 `decideRectoPluginUpdate`
		// 的自动更新分支里：默认用户没开自动更新，走的恰恰是「弹窗里点按钮」这条路，
		// 而自重载会 abort 掉活动操作、把已冻结的额度甩在半路（不变量 21 ③）。
		if (this.isRectoPluginUpdateBusy()) {
			if (options.silent !== true) __recto_ui_i18n.showRectoNotice(__recto_ui_i18n.rectoUiText("update.waitForBatch"), { tone: "attention" });
			return false;
		}
		if (this.rectoPluginUpdateRunning) return false;
		this.rectoPluginUpdateRunning = true;
		const silent = options.silent === true;
		// 用户点了按钮就得立刻有反馈：下载三件套要几秒，没有这条常驻提示会像「没点上」。
		// 自动更新那条路全程不出声，那才是「无感」。
		__recto_ui_i18n.setRectoInlineFeedback(this, "update", __recto_ui_i18n.rectoUiText("notice.updating"));
		const clearProgress = () => __recto_ui_i18n.setRectoInlineFeedback(this, "update", "");
		try {
			const files = await this.downloadRectoPluginRelease(target);
			// Downloading yields to the UI. Recheck before replacing any file, then
			// keep new operation entries out until installation/reload has finished.
			if (this.isRectoPluginUpdateBusy()) {
				if (!silent) __recto_ui_i18n.showRectoNotice(__recto_ui_i18n.rectoUiText("update.waitForBatch"), { tone: "attention" });
				return false;
			}
			this.rectoPluginUpdateInstalling = true;
			await this.installRectoPluginRelease(files);
			// 装好了先记提示、再重载：这一步之后本实例随时可能被卸掉，
			// 「已更新到 x.y.z」只能由新实例说。重启生效那条路读的是同一个字段。
			await this.saveRectoPluginUpdateState({
				installedNotice: target,
				ignoredVersion: "",
				lastFailure: "",
				blockedVersion: "",
				blockedAppVersion: "",
			});
			clearProgress();
			this.showRectoUpdateVeil();
			const reloaded = await this.reloadRectoPluginSelf();
			// 幕布由**旧闭包**在这里揭掉，不指望新实例——新代码不一定有揭幕逻辑（回装旧版本
			// 就没有），那时它得一直挂到兜底定时器。实测新实例的 onload 在 `enablePlugin`
			// resolve **之前**就跑完了，所以这一刻揭正合适。新实例那次揭幕是冗余保险。
			this.clearRectoUpdateVeil();
			if (!reloaded) {
				__recto_ui_i18n.showRectoNotice(__recto_ui_i18n.rectoUiText("update.restartNeeded", { brand: __recto_ui_brand.RECTO_BRAND_NAME, version: target }), { tone: "attention" });
			}
			return true;
		} catch (error) {
			// 失败原因只进控制台。给用户看的那句话全部由插件自己写死，绝不转发任何
			// 服务端／供应商／URL 文本（T84-F，不变量 20）。
			clearProgress();
			const raw = String((error && error.message) || error || "unknown");
			const reason = __recto_diagnostics.sanitizeLogText(raw);
			console.warn("Recto: plugin update failed", reason);
			// 用户看着的那条路失败了，就把「这一版已提示过」撤销，让他下次启动还能再碰一次
			// ——提示过一次、更新又没成、从此再也收不到提醒，是最糟的收尾。
			// **静默那条路不撤销**：它由 checkRectoPluginUpdateOnStartup 当场降级成弹窗提醒
			// 一次，撤销了会变成每次启动都弹。失败原因只落 data.json 供排障，不进界面。
			const patch = silent ? { lastFailure: reason } : { ignoredVersion: "", lastFailure: reason };
			// 终局性失败（这一版永远装不上）就拉黑该版本，别再自动重下——白费流量之外，
			// 每重试一轮都会把这一版的 `manifest.json` 下载数顶高一次，等于被动刷数据。
			if (__recto_update.isRectoPluginUpdateTerminalFailure(raw)) {
				patch.blockedVersion = target;
				patch.blockedAppVersion = String(__recto_runtime.obsidian.apiVersion || "").trim();
			}
			await this.saveRectoPluginUpdateState(patch);
			if (!silent) __recto_ui_i18n.showRectoNotice(__recto_ui_i18n.rectoUiText("update.installFailed", { brand: __recto_ui_brand.RECTO_BRAND_NAME }), { tone: "error" });
			return false;
		} finally {
			clearProgress();
			this.rectoPluginUpdateInstalling = false;
			this.rectoPluginUpdateRunning = false;
		}
	},

	async downloadRectoPluginRelease(version) {
		const files = {};
		for (const name of __recto_update.RECTO_PLUGIN_RELEASE_FILES) {
			const url = __recto_update.buildRectoReleaseAssetUrl(version, name);
			// 每个文件给一次重试。GitHub 的资产地址会跳到 objects.githubusercontent.com，
			// 国内网络下偶发失败是常态；一次抖动不该让整轮更新报错收场。
			try {
				files[name] = await __recto_update.requestRectoReleaseAsset(url);
			} catch (error) {
				console.warn("Recto: release asset retry", name, __recto_diagnostics.sanitizeLogText(String((error && error.message) || error)));
				await __recto_sleep.sleep(1500);
				files[name] = await __recto_update.requestRectoReleaseAsset(url);
			}
		}
		const verdict = __recto_update.validateRectoUpdateManifest(files["manifest.json"].toString("utf-8"), {
			expectedId: this.manifest ? this.manifest.id : "",
			expectedVersion: version,
			currentVersion: this.manifest ? this.manifest.version : "",
			appVersion: __recto_runtime.obsidian.apiVersion,
		});
		if (!verdict.ok) throw new Error(`update-manifest-${verdict.reason}`);
		// 截断检测见 `looksLikeCompleteRectoPluginBundle`：把半截 main.js 写进去 = 插件当场死。
		if (!__recto_update.looksLikeCompleteRectoPluginBundle(files["main.js"].toString("utf-8"))) {
			throw new Error("update-main-incomplete");
		}
		return files;
	},

	// 三个文件全部下完、校验完才开始写，且 manifest 最后写（提交标记）。
	async installRectoPluginRelease(files) {
		const adapter = this.app.vault.adapter;
		// 装在哪个文件夹要**问**不要猜：文件夹名不一定等于插件 id（手动装、BRAT 装、改过名）。
		// 猜错的后果不是报错，而是在旁边凭空造出第二份同 id 的插件，正在跑的那份纹丝不动
		// ——「显示更新成功、版本号却没变」。`manifest.dir` 是 Obsidian 自己填的真实目录。
		const dir = String((this.manifest && this.manifest.dir) || "").trim()
			|| `${this.app.vault.configDir}/plugins/${this.manifest.id}`;
		for (const name of __recto_update.RECTO_PLUGIN_RELEASE_FILES) {
			const buffer = files[name];
			const bytes = buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength);
			await adapter.writeBinary(__recto_runtime.obsidian.normalizePath(`${dir}/${name}`), bytes);
		}
	},

	/**
	 * A 重载 A。2026-08-14 在测试库实测通过（1.0.5 → 1.0.6 当场生效，Hub 叶子、状态栏、
	 * CM6 扩展与双栏对照全都自己回来了）；社区商店里的 Plugin Update Tracker 在生产环境
	 * 也是这么给自己更新的。`app.plugins` 是未公开 API，所以全程 typeof 守卫。
	 *
	 * 用 disablePlugin/enablePlugin 而**不是** enablePluginAndSave：前者不动用户的已启用
	 * 列表，万一中途出事，重启 Obsidian 插件照样回来。
	 */
	async reloadRectoPluginSelf() {
		const plugins = this.app.plugins;
		const id = this.manifest ? this.manifest.id : "";
		if (!id || !plugins) return false;
		if (typeof plugins.disablePlugin !== "function" || typeof plugins.enablePlugin !== "function") return false;
		try {
			// 先让 Obsidian 重读 manifest，否则设置页里显示的还是旧版本号。
			if (typeof plugins.loadManifests === "function") await plugins.loadManifests();
			await plugins.disablePlugin(id);
			await plugins.enablePlugin(id);
			return true;
		} catch (error) {
			console.warn("Recto: self reload failed", __recto_diagnostics.getSanitizedErrorMessage(error));
			// 可能停在「已 disable、没 enable 成」的中间态，再抢救一次。
			try {
				await plugins.enablePlugin(id);
			} catch (retryError) {
				console.warn("Recto: self reload recovery failed", __recto_diagnostics.getSanitizedErrorMessage(retryError));
			}
			return false;
		}
	},

	/**
	 * 版本过旧的硬门。本次 `minSupported` 不设值 → 永不触发；留着是为了下一次**契约级变更**
	 * （Sidecar schema、任务提交/轮询字段）能在扣费之前先把老插件拦住，而不是让用户付完钱
	 * 才发现写回走错分支。两个版本号有一个读不懂就不拦——宁可漏拦，不可误伤。
	 */
	async blockedByUnsupportedRectoVersion() {
		const decision = this.describeRectoPluginUpdate();
		if (!decision.belowMinSupported) return false;
		const choice = await this.openDecision(() => ({
			title: __recto_ui_i18n.rectoUiText("update.required", { brand: __recto_ui_brand.RECTO_BRAND_NAME }),
			intro: __recto_ui_i18n.rectoUiText("update.requiredDesc"),
			actions: [
				{ label: __recto_ui_i18n.rectoUiText("dialog.cancel"), value: false },
				{ label: __recto_ui_i18n.rectoUiText("update.now"), value: true, cta: true },
			],
		}));
		if (choice === true && decision.target) await this.runRectoPluginUpdate(decision.target, { silent: false });
		return true;
	},

	initializeOperationCoordination() {
		if (this.operationScope) return;
		this.operationScope = __recto_runtime.createRectoContextScope();
		if (!this.operations) this.operations = new Map();
		if (!this.operationResources) this.operationResources = new __recto_reader_compare.RectoOperationResources();
		// Only invocation descendants inherit this context. UI/account requests made
		// outside it cannot accidentally inherit a foreground batch's cancellation.
	},

	createOperationContext(label) {
		const operation = { label, controller: new AbortController(), stopAfterCurrent: false,
			libraryBase: this.settings?.baseFolder,
			runId: __recto_runtime.crypto.randomBytes(8).toString("hex"),
			translationTarget: this.settings?.documentLanguages?.translationTarget ? { ...this.settings.documentLanguages.translationTarget } : null,
			processingChoices: { requestSummary: this.settings?.generateSummaryOnTranslate === true, summaryDepth: this.settings?.summaryDepth,
				postprocessProfile: this.settings?.enhancedPostprocess === false ? __recto_backend_model.RECTO_POSTPROCESS_PROFILE_BASIC : __recto_backend_model.RECTO_POSTPROCESS_PROFILE_STANDARD,
				markdownWriteAnchors: this.settings?.markdownTranslationWriteAnchors === true,
				keepSourcePdf: this.settings?.externalKeepSourcePdf === true },
			account: { backendBaseUrl: this.settings?.backendBaseUrl, backendSessionToken: this.settings?.backendSessionToken,
				backendUserId: this.settings?.backendUserId }, stemClaims: new Map(), externalStemClaims: new Set() };
		if (!this.operations) this.operations = new Map();
		if (!this.operationResources) this.operationResources = new __recto_reader_compare.RectoOperationResources();
		this.operations.set(operation.runId, operation);
		return operation;
	},

	async withOperationContext(label, work, options = {}) {
		if (!this.operationScope) this.initializeOperationCoordination();
		// File import carries its owner explicitly across host Promise boundaries.
		// Never recover a missing owner from the unrelated global activeOperation.
		if (options.operation) {
			this.throwIfUnloaded(options.operation);
			return await this.operationScope.run(options.operation, () => work(options.operation));
		}
		const current = this.operationScope.getStore();
		if (current && !current.finished && !options.independent) return await work(current);
		if (this.isUnloading) throw new Error("Recto 已卸载，任务已取消");
		if (this.rectoPluginUpdateInstalling) throw __recto_ui_i18n.createRectoUiError("update.installing", { brand: __recto_ui_brand.RECTO_BRAND_NAME });
		const operation = this.createOperationContext(label);
		operation.managed = true;
		const abort = () => operation.controller.abort();
		if (options.signal?.aborted) abort();
		else options.signal?.addEventListener("abort", abort, { once: true });
		return await this.operationScope.run(operation, async () => {
			try { return await work(operation); }
			finally { options.signal?.removeEventListener("abort", abort); this.finishOperation(operation, { complete: true }); }
		});
	},

	getOperationRequestSettings(operation = this.operationScope?.getStore()) {
		const settings = this.settings || {};
		if (!operation) return settings;
		this.throwIfUnloaded(operation);
		const account = operation.account;
		return { ...settings, ...account };
	},

	getTaskResourceKeys(task = {}) {
		const keys = [];
		const id = String(task.recordId || task.folder || task.name || "");
		if (id) keys.push(`record:${id}`);
		const paths = [task.markdownPath, task.sourcePath, task.translationPath];
		if (task.path) {
			const root = this.app?.vault?.adapter?.getBasePath?.() || this.app?.vault?.adapter?.basePath;
			const relative = root && __recto_runtime.nodePath.relative(__recto_runtime.nodePath.resolve(root), __recto_runtime.nodePath.resolve(task.path));
			paths.push(relative && !relative.startsWith("..") && !__recto_runtime.nodePath.isAbsolute(relative) ? relative : task.path);
		}
		if (!__recto_document_alignment.isRectoMarkdownTranslationTask(task)) {
			const stem = task.stem || this.folderMap?.[id]?.stem;
			if (stem && (task.outputRoot || this.settings?.baseFolder)) {
				paths.push(this.resolveTaskPaperFolder(task, stem));
				if (!__recto_library_external.isRectoExternalTask(task)) {
					paths.push(__recto_library_paths.getLegacyPaperFolderVaultPath(this.getValidatedBaseFolder(), stem), __recto_library_paths.getLegacySummaryVaultPath(this.getValidatedBaseFolder(), stem));
				}
			}
		}
		for (const path of paths.filter(Boolean)) keys.push(`path:${__recto_reader_compare.rectoResourcePath(path)}`);
		return [...new Set(keys)];
	},

	claimTaskResources(task, operation = this.operationScope?.getStore()) {
		this.throwIfUnloaded(operation);
		if (!operation) throw Object.assign(__recto_ui_i18n.createRectoUiError("operation.contextLost"), { code: "RECTO_OPERATION_CONTEXT_LOST" });
		if (this.isLocalTaskResourceBusy(task, operation) || !this.operationResources.acquire(operation, this.getTaskResourceKeys(task))) {
			throw Object.assign(__recto_ui_i18n.createRectoUiError("operation.resourceBusy"), { code: "RECTO_RESOURCE_BUSY", rectoBatchSkipReason: "pending" });
		}
	},

	async withTaskResources(task, work, options = {}) {
		return await this.withOperationContext("paper-files", async operation => {
			this.getOperationRequestSettings(operation);
			if (task.ownerAccountId && task.ownerAccountId !== operation.account.backendUserId) throw __recto_ui_i18n.createRectoUiError("account.signInRequired");
			this.claimTaskResources(task, operation);
			return await work(operation);
		}, options);
	},

	isTaskResourceBusy(task, operation = this.operationScope?.getStore()) {
		const keys = this.getTaskResourceKeys(task);
		if (this.isLocalTaskResourceBusy(task, operation)) return true;
		if (this.operationResources?.conflicts(operation, keys)) return true;
		return (this.pendingBackendTasks || []).some(entry => {
			if (__recto_backend_tasks.classifyRecoveredBackendTaskStatus(entry.status) === "abandoned" && !entry.task?.resumeTranslationSubmit && !entry.task?.resumeConversionSubmit) return false;
			return this.getTaskResourceKeys({ ...entry.task, recordId: entry.recordId || entry.task?.recordId })
				.some(value => keys.some(key => __recto_reader_compare.rectoResourcesOverlap(key, value)));
		});
	},

	isLocalTaskResourceBusy(task, operation = this.operationScope?.getStore()) {
		const keys = this.getTaskResourceKeys(task), own = operation?.localIntentIds;
		return (this.localTaskIntents || []).some(item => !own?.has(item.id)
			&& this.getTaskResourceKeys(item.task).some(value => keys.some(key => __recto_reader_compare.rectoResourcesOverlap(key, value))));
	},

	throwIfUnloaded(operation = this.operationScope?.getStore()) {
		if (this.isUnloading) throw new Error("Recto 已卸载，任务已取消");
		if (operation && (operation.finished || operation.controller.signal.aborted)) throw new Error("任务已取消");
		if (operation && __recto_reader_compare.rectoResourcePath(operation.libraryBase) !== __recto_reader_compare.rectoResourcePath(this.settings?.baseFolder)) {
			throw Object.assign(new Error(__recto_document_metadata.documentLanguageText("论文库路径已改变，请稍后重试。", "The paper library path changed. Please retry.")), { code: "RECTO_LIBRARY_PATH_CHANGED" });
		}
		const account = operation?.account, settings = this.settings || {};
		if (account && (account.backendSessionToken !== settings.backendSessionToken
			|| account.backendUserId !== settings.backendUserId || account.backendBaseUrl !== settings.backendBaseUrl)) {
			throw __recto_ui_i18n.createRectoUiError("account.signInRequired");
		}
	},

	beginOperation(label, options = {}) {
		if (this.isUnloading) return null;
		if (this.rectoPluginUpdateInstalling) {
			if (!options.silent) __recto_ui_i18n.showRectoNotice(__recto_ui_i18n.rectoUiText("update.installing", { brand: __recto_ui_brand.RECTO_BRAND_NAME }), { tone: "attention" });
			return null;
		}
		if (this.settings?.paperReimport) {
			if (!options.silent) __recto_ui_i18n.showRectoNotice(__recto_ui_i18n.rectoUiText("reimport.recoveryPending"), { tone: "attention" });
			return null;
		}
		if (options.exclusive !== false && this.activeOperation
			&& !(options.reuseCurrent && this.activeOperation === (options.operation || this.operationScope?.getStore()))) {
			if (!options.silent) __recto_ui_i18n.showRectoNotice(__recto_ui_i18n.rectoUiText("recovery.active", { label: __recto_hub_progress.localizeBatchDisplayText(this.activeOperation.label, "progress.defaultLabel") }), { tone: "attention" });
			return null;
		}
		const current = options.operation || this.operationScope?.getStore();
		this.throwIfUnloaded(current);
		const operation = current && !current.finished ? current : this.createOperationContext(label);
		operation.label = label;
		if (options.exclusive !== false) this.activeOperation = operation;
		return operation;
	},

	finishOperation(operation, options = {}) {
		if (!operation || operation.finished) return;
		// Wrapped entries own the context until their outermost finally. Legacy
		// callers may finish a cloud slot before the entry's index/cleanup tail.
		if (this.activeOperation === operation) this.activeOperation = null;
		if (operation.managed && !options.complete) { this.notifyTaskQueueChanged(); this.scheduleLocalTaskQueue(); return; }
		operation.finished = true;
		this.operationResources?.release(operation);
		this.operations?.delete(operation.runId);
		for (const [stem, recordId] of operation.stemClaims || []) {
			if (this.stemReservations?.get(stem) === recordId) this.stemReservations.delete(stem);
		}
		for (const path of operation.externalStemClaims || []) this.externalStemReservations?.delete(path);
		// activeOperation 现在是队列条的一个输入（用于过滤本次运行自己的条目），
		// 所以它一变就得让队列条重算：批次结束后仍在的条目此刻才该现身。
		this.notifyTaskQueueChanged();
		this.scheduleLocalTaskQueue();
	},

	// 软取消：不打断在跑的那篇，只让批次循环在下一篇之前停下。返回被放弃的篇数供提示用。
	requestStopAfterCurrent(operation = this.activeOperation) {
		if (!operation || operation.finished || operation.controller.signal.aborted) return 0;
		operation.stopAfterCurrent = true;
		return Math.max(0, Number(operation.queuedRemaining) || 0);
	},

	shouldStopBeforeNextItem(operation = this.operationScope?.getStore() || this.activeOperation) {
		return !!operation?.stopAfterCurrent;
	},

	// 命令面板版的软取消，判定与状态栏浮层按钮（StatusBarProgress.requestCancel）逐条一致：
	// 没有活动操作、已经请求过、或只剩正在跑的这一篇，都不该把 stopAfterCurrent 置上去。
	// 状态栏那一行不用在这里手动刷——spinner 每 120ms 重画一次，读的就是同一个 operation。
	async cancelQueuedTasksFromCommand() {
		if (this.isUnloading || this.rectoPluginUpdateInstalling) return false;
		const operation = this.activeOperation;
		let preparingCount = 0;
		for (const [id] of this.hubTaskRequests || []) if (this.cancelPreparingTask(id)) preparingCount++;
		return await this.withOperationContext("cancel-waiting-tasks", async () => {
			const removed = [];
			await this.updateLocalTaskIntents(previous => {
				this.throwIfUnloaded();
				return previous.filter(item => { if (item.state === "executing") return true; removed.push(item.task); return false; });
			});
			this.notificationBatches?.cancel(removed);
			const running = operation && !operation.finished && !operation.controller.signal.aborted;
			const currentRunning = running && (!operation.localIntentIds
				|| this.localTaskIntents.some(item => operation.localIntentIds.has(item.id) && item.state === "executing")
				|| this.batchProgress?.recordId && !this.batchProgress.finished && !this.batchProgress.taskDone);
			// Local queue items and queuedRemaining describe the same waiting tasks.
			const dropped = running && !operation.stopAfterCurrent && Number(operation.queuedRemaining) > 0
				? this.requestStopAfterCurrent(operation) : 0;
			const count = preparingCount + removed.length + (operation?.localIntentIds ? 0 : dropped);
			if (count) {
				__recto_ui_i18n.showRectoNotice(__recto_ui_i18n.rectoUiText("batch.cancelledQueued", { count }) + (currentRunning ? "\n" + __recto_ui_i18n.rectoUiText("notice.currentContinues") : ""), { tone: "neutral" });
				return true;
			}
			if (!operation?.stopAfterCurrent) __recto_ui_i18n.showRectoNotice(__recto_ui_i18n.rectoUiText(running ? "batch.onlyCurrent" : "batch.noActiveTask"), { tone: "neutral" });
			return false;
		}, { independent: true });
	},

	getActiveSignal(operation = this.operationScope?.getStore()) {

		return operation && !operation.finished ? operation.controller.signal : null;
	},

	canUseNodeSqlite() {
		try { require("node:sqlite"); return true; }
		catch { return false; }
	},
};


module.exports = methods;
