"use strict";

// Hub navigation, tours, citations, collections, notes

// Extracted from RectoPlugin methods in main.js lines 24004-25277.

const __recto_backend_client = require("../backend/client.js");
const __recto_diagnostics = require("../diagnostics.js");
const __recto_document_metadata = require("../document/metadata.js");
const __recto_hub_model = require("../hub/model.js");
const __recto_library_citations = require("../library/citations.js");
const __recto_library_intake = require("../library/intake.js");
const __recto_library_naming = require("../library/naming.js");
const __recto_library_paths = require("../library/paths.js");
const __recto_modals = require("../modals.js");
const __recto_reader_compare = require("../reader/compare.js");
const __recto_reader_outline = require("../reader/outline.js");
const __recto_runtime = require("../runtime.js");
const __recto_settings_defaults = require("../settings/defaults.js");
const __recto_sleep = require("../sleep.js");
const __recto_tours = require("../tours.js");
const __recto_ui_brand = require("../ui/brand.js");
const __recto_ui_i18n = require("../ui/i18n.js");
const __recto_zotero_database = require("../zotero/database.js");
const __recto_zotero_metadata = require("../zotero/metadata.js");

const methods = {

	// ── Hub（T58） ────────────────────────────────────────────────
	// 三个入口（命令面板、侧边栏按钮、设置页「打开」）调它的写法全是 `void …()` 或裸调用，
	// 谁都不接 rejection——`setViewState` 失败时用户点了没反应、控制台也没有一行。
	// 兜底放在这里而不是逐个调用点：只此一处，将来加第四个入口也自动兜住。
	async activateRectoHub(options = {}) {
		try {
			const workspace = this.app.workspace;
			const existing = workspace.getLeavesOfType(__recto_hub_model.RECTO_HUB_VIEW_TYPE);
			if (existing.length) {
				workspace.revealLeaf(existing[0]);
				if (existing[0].view && typeof existing[0].view.reload === "function") existing[0].view.reload();
				void this.maybeRunZoteroAutoCheck().catch((error) => {
					console.warn("Recto: zotero auto-check failed", __recto_diagnostics.getSanitizedErrorMessage(error));
				});
				const onboarding = options.onboarding !== false && this.maybeOpenOnboarding();
				if (!onboarding && options.tourDebug !== false) void this.maybeStartRectoHubTourForDebug();
				return;
			}
			if (!this.getValidatedBaseFolderOrNotice()) return;
			const leaf = workspace.getLeaf("tab");
			await leaf.setViewState({ type: __recto_hub_model.RECTO_HUB_VIEW_TYPE, active: true });
			workspace.revealLeaf(leaf);
			void this.maybeRunZoteroAutoCheck().catch((error) => {
				console.warn("Recto: zotero auto-check failed", __recto_diagnostics.getSanitizedErrorMessage(error));
			});
			// 引导在 Hub 铺开之后才弹：先让用户看见自己打开的东西，再说下一步（T85-R）。
			const onboarding = options.onboarding !== false && this.maybeOpenOnboarding();
			if (!onboarding && options.tourDebug !== false) void this.maybeStartRectoHubTourForDebug();
		} catch (error) {
			console.error("Recto: failed to open hub", __recto_diagnostics.getSanitizedErrorMessage(error));
			__recto_ui_i18n.showRectoNotice(__recto_ui_i18n.rectoUiText("hub.openFailed"), { tone: "error" });
		}
	},

	// T149：论文库导览。命令随时可开；先确保论文库开着，库里有论文时等列表画出第一批再起。
	// T152：同一个舞台也演第 0 章「开始」——options.steps 带上那几步、options.replay 表示是回放（不写进度）。
	async startRectoHubTour(options = {}) {
		if (this.isUnloading) return false;
		await this.activateRectoHub({ tourDebug: false, onboarding: false });
		const leaf = this.app.workspace.getLeavesOfType(__recto_hub_model.RECTO_HUB_VIEW_TYPE)[0];
		const view = leaf && leaf.view;
		if (!view || !view.containerEl) return false;
		// 列表是异步 reload 画出来的：最多等 3 秒，等不到论文也照样开始（演示步骤会自己跳过找不到的目标）。
		// 库是空的（第 0 章）就不等：那时本来就不会有论文行。
		for (let i = 0; i < 30 && !this.isUnloading; i++) {
			if (!Object.keys(this.folderMap || {}).length && view.rootEl && view.rootEl.isConnected) break;
			if (view.listEl && view.listEl.querySelector(".recto-hub-row")) break;
			await new Promise(resolve => setTimeout(resolve, 100));
		}
		if (this.isUnloading || !view.containerEl.isConnected) return false;
		if (this.activeHubTour) this.activeHubTour.end();
		const tour = new __recto_tours.RectoHubTour(this, view, {
			steps: Array.isArray(options.steps) ? options.steps : __recto_tours.HUB_TOUR_STEPS,
			opening: { replay: options.replay === true },
			convert: options.convert || null,
			onEnd: () => { if (this.activeHubTour === tour) this.activeHubTour = null; },
		});
		this.activeHubTour = tour;
		tour.start();
		return true;
	},

	// T152：首次引导 = 导览的第 0 章「开始」（欢迎 → 论文从哪来 → 放进来），接着「论文库」一章。
	// 还欠哪几步由 describeOnboardingFlow 说了算；库里已有论文又看过欢迎屏，就直接从「论文库」一章开始并记完成。
	// 回放（设置页「再看一次引导」、调试开关）第 0 章整章都演，且不写任何进度。
	async startRectoOnboardingTour(options = {}) {
		if (this.isUnloading) return false;
		const replay = options.replay === true;
		// 与设置页共用同一份 T82-D-S 探测：命中就落盘，Zotero 卡与一键导入都读它。
		const detected = this.autoFillDetectedZoteroSourceIfNeeded(this.settings);
		if (detected && detected.savePromise && typeof detected.savePromise.then === "function") {
			try { await detected.savePromise; } catch (error) { console.warn("Recto: save detected zotero source failed", __recto_diagnostics.getSanitizedErrorMessage(error)); }
		}
		const state = this.getOnboardingState();
		const flow = __recto_settings_defaults.describeOnboardingFlow({
			zotero: this.getZoteroSetupStatusSnapshot(),
			hasNodeSqlite: this.hasNodeSqlite === true,
			welcomeSeen: state.welcomeSeen === true,
			skipped: state.skipped,
		});
		// 每一步都被跳过了（老状态）：没有可教的，收尾记完成，不开一个空导览。
		if (!replay && flow.done) {
			await this.updateOnboardingState({ completed: true });
			return false;
		}
		const steps = __recto_tours.planRectoTourSteps({ flow, replay });
		if (!replay && !steps.some(step => step.chapter === "start")) await this.updateOnboardingState({ completed: true });
		return await this.startRectoHubTour({ steps, replay });
	},

	// T151（用户拍板）：登录挪到第一次点「转换 / 翻译」时。这一刻直接把浏览器带到注册页（T85-R N 段：新用户
	// 第一次点它就是要开户；页面上能切到登录），账号面板同时开着接住回跳；登录完成、面板关掉后接着处理刚才那几篇。
	// 交接单拿不到（离线等）就只开账号面板，错误在面板里说。
	// T160（用户拍板）：跳浏览器之前先在论文库上亮一张卡——「注册 Recto 账号以继续」，转换再带一句「PDF 转换免费」，
	// 用户点「去注册」才开浏览器，不再一点转换就被甩到浏览器。论文库没开着（不该发生）就退回原来的直接跳。
	async promptRectoSignInForTask(resume, options = {}) {
		const action = options.action === "translate" ? "translate" : "convert";
		const steps = __recto_tours.planRectoConvertSteps({ signIn: true, firstTime: action === "convert" && this.isFirstRectoConversion() });
		if (await this.playRectoConvertChapter(steps, { action, resume })) return;
		await this.openRectoSignUpForTask(resume, { notice: true });
	},

	// 第一次转换：没看过转换那一章，库里也还没有转好的论文（老用户早就会了，不打扰）。
	isFirstRectoConversion() {
		if (typeof this.getOnboardingState !== "function" || this.getOnboardingState().convertTourSeen === true) return false;
		return !Object.values(this.folderMap || {}).some(info => info && info.conversionStatus === "converted");
	},

	// 转换那一章：导览正开着（论文库一章最后一步「试试转换」、或已在登录卡上）就接着演，否则在论文库上新开一场。
	async playRectoConvertChapter(steps, options = {}) {
		if (this.isUnloading || !steps.length || !this.app || !this.app.workspace) return false;
		const tour = this.activeHubTour;
		if (tour && tour.active && tour.home === "hub") { tour.continueWith(steps, options); return true; }
		const leaf = this.app.workspace.getLeavesOfType(__recto_hub_model.RECTO_HUB_VIEW_TYPE)[0];
		if (!leaf || !leaf.view || !leaf.view.containerEl || !leaf.view.containerEl.isConnected) return false;
		return await this.startRectoHubTour({ steps, convert: options });
	},

	// 论文库里点了转换、真的进了队列这一刻：第一次转换（或导览正等着这一下）就演「开始转换了 · 进度看右下角」。
	noteRectoConversionStarted(recordIds, intake) {
		const tour = this.activeHubTour;
		const waiting = !!(tour && tour.active && tour.isAwaitingConversion());
		if (!waiting && !this.isFirstRectoConversion()) return false;
		void this.playRectoConvertChapter(__recto_tours.planRectoConvertSteps({ signIn: false, firstTime: true }), { action: "convert", recordIds, intake });
		return true;
	},

	// 这几篇是不是真的开始转了（已交给后端、或已越过「准备 / 确认」）；取消在知情确认那一步就一直是 false。
	hasRectoConversionStarted(recordIds) {
		return (recordIds || []).some(id => {
			if (typeof this.hasPendingBackendTaskForRecord === "function" && this.hasPendingBackendTaskForRecord(id)) return true;
			if ((this.localTaskIntents || []).some(item => item && item.task && item.task.recordId === id)) return true;
			const request = this.hubTaskRequests && this.hubTaskRequests.get(id);
			return !!(request && request.accepted);
		});
	},

	// ── T177「阅读」一章 ──
	// 一篇转换（或翻译）成功：走过「开始转换了」的新用户，第一篇转好时在右下角发邀请；只发一次，点「稍后」或不理都算发过。
	noteRectoPaperReady(task) {
		if (this.isUnloading || !task || !task.recordId || typeof this.getOnboardingState !== "function") return;
		if (!__recto_tours.resolveRectoReadingTourTrigger(this.getOnboardingState(), "ready")) return;
		if (this.rectoReadingInvite && this.rectoReadingInvite.active) return;
		const recordId = task.recordId;
		void this.updateOnboardingState({ readingInvited: true }).catch(error => console.warn("Recto: failed to save onboarding progress", __recto_diagnostics.getSanitizedErrorMessage(error)));
		// 「开始转换了」那张卡还亮着（用户没点「知道了」）：邀请就是它说的「转好会提醒你」，先收掉它。
		const tour = this.activeHubTour;
		if (tour && tour.active && tour.isAwaitingConversion()) tour.end();
		const info = this.folderMap?.[recordId] || {};
		const invite = this.rectoReadingInvite = new __recto_tours.RectoReadingInvite(this, {
			title: __recto_hub_model.stripHubTitleMarkup(info.zoteroTitle) || info.stem || task.name || "",
			onGo: () => this.startRectoReadingTour({ recordId }),
			onClose: () => { if (this.rectoReadingInvite === invite) this.rectoReadingInvite = null; },
		});
		invite.show();
	},

	// 没走成邀请：第一次自己打开一篇转好的论文（原文或译文）时补走一次。
	maybeStartRectoReadingTourOnOpen(file) {
		if (this.isUnloading || this.rectoReadingTourPending || !(file instanceof __recto_runtime.obsidian.TFile) || typeof this.getOnboardingState !== "function") return;
		if (this.activeHubTour && this.activeHubTour.active) return;
		if (!__recto_tours.resolveRectoReadingTourTrigger(this.getOnboardingState(), "open")) return;
		let role = "";
		try {
			const recordId = this.findRecordIdForVaultPath(file.path);
			const paper = recordId ? this.getRectoReaderPaper(recordId) : null;
			role = paper ? __recto_reader_compare.classifyRectoPaperFileRole(file.path, paper) : "";
		} catch { return; }
		if (role !== "source" && role !== "translation") return;
		// file-open 发出时新标签页可能还没成为活动页：稍等再认是哪一页。
		setTimeout(() => {
			if (this.isUnloading || this.rectoReadingTourPending || (this.activeHubTour && this.activeHubTour.active)) return;
			const view = this.app.workspace.getActiveViewOfType ? this.app.workspace.getActiveViewOfType(__recto_runtime.obsidian.MarkdownView) : null;
			if (!view || !view.file || view.file.path !== file.path) return;
			if (this.rectoReadingInvite) this.rectoReadingInvite.close();
			void this.startRectoReadingTour({ view }).catch(error => console.warn("Recto: reading tour failed", __recto_diagnostics.getSanitizedErrorMessage(error)));
		}, 300);
	},

	// 打开这篇（有译文开译文，否则开原文，新标签页，论文库留着），等页头按钮挂上，再在这一页上开演。
	async startRectoReadingTour(options = {}) {
		if (this.isUnloading || this.rectoReadingTourPending) return false;
		this.rectoReadingTourPending = true;
		try {
			let view = options.view || null;
			if (!view) {
				const paper = this.getRectoReaderPaper(options.recordId);
				const vault = this.app.vault;
				const exists = path => !!path && vault.getAbstractFileByPath(path) instanceof __recto_runtime.obsidian.TFile;
				const path = paper ? paper.translationPaths.find(exists) || (exists(paper.sourcePath) ? paper.sourcePath : "") : "";
				if (!path) { __recto_ui_i18n.showRectoNotice(__recto_ui_i18n.rectoUiText("hub.fileMissing"), { tone: "attention" }); return false; }
				const leaf = await this.openRectoFile(vault.getAbstractFileByPath(path));
				view = leaf && leaf.view;
			}
			if (!view || !view.containerEl) return false;
			const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
			// 页头按钮（50ms 排程）与标题刻度都是异步挂上的：最多等 2 秒，再多给刻度一点时间。
			for (let i = 0; i < 20 && !this.isUnloading && !view.containerEl.querySelector(".recto-reader-action"); i++) await pause(100);
			await pause(400);
			if (this.isUnloading || !view.containerEl.isConnected) return false;
			if (this.activeHubTour) this.activeHubTour.end();
			const doc = view.containerEl.ownerDocument;
			const targets = {
				home: () => view.containerEl,
				"pdf-compare": () => view.containerEl.querySelector('[data-recto-reader-action="pdf-compare"]'),
				"reader-actions": () => [...view.containerEl.querySelectorAll(".recto-reader-action")],
				"reader-body": () => view.contentEl || view.containerEl,
				"selection-toolbar": () => doc.querySelector(".recto-selection-toolbar:not([hidden])"),
				"heading-nav": () => {
					const leafEl = view.containerEl.parentElement;
					return leafEl ? leafEl.querySelector(".recto-heading-nav:not([hidden]) .recto-heading-nav-card") : null;
				},
			};
			const steps = __recto_tours.planRectoReadingSteps({
				compare: !!targets["pdf-compare"](),
				actions: targets["reader-actions"]().length > 0,
				selection: this.settings?.readerSelectionToolbar !== false,
			});
			const tour = new __recto_tours.RectoHubTour(this, view, {
				steps, targets, home: "home",
				reading: { view, replay: options.replay === true },
				onEnd: () => { if (this.activeHubTour === tour) this.activeHubTour = null; },
			});
			this.activeHubTour = tour;
			tour.start();
			return true;
		} finally {
			this.rectoReadingTourPending = false;
		}
	},

	async openRectoSignUpForTask(resume, options = {}) {
		if (options.notice) __recto_ui_i18n.showRectoNotice(__recto_ui_i18n.rectoUiText("task.signInToContinue"), { tone: "attention" });
		try {
			const handoff = await this.startBackendBrowserLogin({ timeout: 30000 });
			const loginUrl = String((handoff && handoff.loginUrl) || "");
			if (loginUrl) this.openExternalUrl(__recto_settings_defaults.resolveRectoSignUpUrl(loginUrl));
		} catch (error) {
			console.warn("Recto: start browser sign-in failed", __recto_diagnostics.getSanitizedErrorMessage(error));
		}
		this.openAccountModal({
			onClose: () => {
				if (!this.isUnloading && this.hasBackendAccountSession() && typeof resume === "function") void resume();
			},
		});
	},

	// T150 导览「换个摆法」：论文库此刻开在主区还是侧边栏。
	getRectoHubPlacement() {
		const workspace = this.app.workspace;
		const leaf = workspace.getLeavesOfType(__recto_hub_model.RECTO_HUB_VIEW_TYPE)[0];
		const root = leaf && typeof leaf.getRoot === "function" ? leaf.getRoot() : null;
		return __recto_tours.resolveHubPlacement(root && root === workspace.leftSplit ? "left" : root && root === workspace.rightSplit ? "right" : "main");
	},

	// 把论文库挪进左侧边栏或挪回主区：先在目标位置开一个新视图，再关旧的（Obsidian 不能把视图跨分栏搬家）。
	// 侧边栏太窄时论文库会缩成单栏、看不出两栏效果，所以挪进去时把侧边栏拉到够两栏的宽度——
	// `setSize` 不在公开 API 里，没有就算了，用户自己拖宽即可。挪回主区时把侧边栏还原成挪进去之前的样子。
	async moveRectoHubLeaf(placement, options = {}) {
		const workspace = this.app.workspace;
		const old = workspace.getLeavesOfType(__recto_hub_model.RECTO_HUB_VIEW_TYPE)[0] || null;
		if (old && this.getRectoHubPlacement() === placement) return old.view;
		const split = workspace.leftSplit;
		// 原样要在开新视图之前记：一揭示侧边栏里的新视图，侧边栏就被撑开了，事后再读只会读到「展开」。
		const wasCollapsed = !!(split && split.collapsed);
		const sizeBefore = split ? Math.round(Number(split.size) || (split.containerEl ? split.containerEl.getBoundingClientRect().width : 0)) : 0;
		const leaf = placement === "sidebar" ? workspace.getLeftLeaf(false) : workspace.getLeaf("tab");
		await leaf.setViewState({ type: __recto_hub_model.RECTO_HUB_VIEW_TYPE, active: true });
		workspace.revealLeaf(leaf);
		if (placement === "sidebar" && split) {
			if (split.collapsed && typeof split.expand === "function") split.expand();
			// 真机实测：紧跟在开新视图后面设宽度，会被侧边栏随后的一次布局重置回原宽（300px）。等它展开、排完再设。
			await new Promise(resolve => setTimeout(resolve, 260));
			const width = split.containerEl ? split.containerEl.getBoundingClientRect().width : 0;
			const wanted = Math.min(720, Math.round((split.containerEl?.ownerDocument?.defaultView?.innerWidth || 1440) * 0.45));
			if (typeof split.setSize === "function" && width < wanted) {
				// 记下原样：用户在导览里又换回主区时，侧边栏的宽度与开合还给他，不留一条被拉宽的侧栏挤着主区。
				if (!this.rectoHubSidebarRestore) this.rectoHubSidebarRestore = { size: sizeBefore || Math.round(width), collapsed: wasCollapsed };
				split.setSize(wanted);
			}
		}
		if (typeof options.beforeDetach === "function") options.beforeDetach(leaf.view);
		if (old && old !== leaf) old.detach();
		// 还原放在关掉侧边栏里那个旧视图之后：先收起再关旧视图，侧边栏会被重新撑开（真机实测）。
		if (placement === "main" && split && this.rectoHubSidebarRestore) {
			const restore = this.rectoHubSidebarRestore;
			this.rectoHubSidebarRestore = null;
			await new Promise(resolve => setTimeout(resolve, 0));
			if (typeof split.setSize === "function" && restore.size > 0) split.setSize(restore.size);
			if (restore.collapsed && typeof split.collapse === "function") split.collapse();
		}
		return leaf.view;
	},

	// 调试开关（T149，用户要求「每次都能触发」）：插件目录里有 .recto-tour-debug 时，每次打开论文库都自动开导览
	// （T152 起从第 0 章「开始」演起，按回放处理、不写引导进度）。
	// 只认这个文件，不进 settings——分发包只有三件套，用户那里永远没有它；删掉文件即恢复正常。
	async maybeStartRectoHubTourForDebug() {
		const dir = this.manifest && this.manifest.dir;
		if (!dir || this.activeHubTour || this.isUnloading) return false;
		let enabled = false;
		try { enabled = await this.app.vault.adapter.exists(__recto_runtime.obsidian.normalizePath(`${dir}/${__recto_tours.RECTO_TOUR_DEBUG_MARKER}`)); } catch {}
		if (!enabled) return false;
		const started = await this.startRectoOnboardingTour({ replay: true });
		// 调试快照：开始 2 秒后把遮罩状态写到 .recto-tour-debug.json（同样已忽略、不进分发包），排查真机上看不见遮罩之类的问题。
		if (started) setTimeout(() => {
			const tour = this.activeHubTour;
			if (!tour || this.isUnloading) return;
			const snapshot = { at: new Date().toISOString(), ...tour.describeForDebug() };
			void this.app.vault.adapter.write(__recto_runtime.obsidian.normalizePath(`${dir}/.recto-tour-debug.json`), JSON.stringify(snapshot, null, 2)).catch(() => {});
		}, 2000);
		return started;
	},

	// T85-R P 段：这里原来压着一道云端知情确认的门，于是点「打开账号面板」会先被弹窗拦一下。
	// 摘掉它——账号面板里的每个动作（浏览器登录、看额度、买套餐跳网页、登出、反馈）**都不上传
	// 论文内容**，反馈那条的注释里本来就写着同一个判断。知情确认留在真正会上传的四个入口，
	// 也就是用户第一次转换或翻译的那一刻，那时候说才有信息价值。
	openAccountModal(options = {}) {
		new __recto_modals.RectoAccountModal(this, options).open();
	},

	openHelpFeedbackModal() {
		new __recto_modals.RectoHelpFeedbackModal(this).open();
	},

	async submitFeedback(input = {}, options = {}) {
		if (!this.hasBackendAccountSession()) throw __recto_ui_i18n.createRectoUiError("feedback.signInRequired");
		// 反馈不是论文云端处理，不要求用户先同意 PDF 上传；但沿用账号会话，邮箱由后端身份取得。
		return await __recto_backend_client.requestBackendJson(this.settings, "/api/v1/feedback", {
			method: "POST",
			body: {
				category: String(input.category || ""),
				message: String(input.message || ""),
			},
			timeout: options.timeout || 30000,
			signal: options.signal || this.getActiveSignal(),
		});
	},

	// 直接打开本插件的设置页。`app.setting` 不是公开 API，拿不到就退回提示，不让 Hub 报错。
	openRectoSettings() {
		const setting = this.app && this.app.setting;
		if (!setting || typeof setting.open !== "function") {
			__recto_ui_i18n.showRectoNotice(__recto_ui_i18n.rectoUiText("hub.settingsPath"), { tone: "attention" });
			return;
		}
		setting.open();
		if (typeof setting.openTabById === "function") setting.openTabById(this.manifest.id);
	},

	// 后端任务恢复会在插件加载与卸载路径上跑，那时 workspace 可能还没就绪；取不到就当没开着 Hub。
	getOpenHubViews() {
		const workspace = this.app && this.app.workspace;
		const leaves = (workspace && typeof workspace.getLeavesOfType === "function"
			&& workspace.getLeavesOfType(__recto_hub_model.RECTO_HUB_VIEW_TYPE)) || [];
		return leaves.map(leaf => leaf && leaf.view).filter(Boolean);
	},

	// 登录、退出、额度或订单变化后，让已经打开的 Hub 额度徽章跟上，不必用户手点刷新。
	refreshAccountDependentViews() {
		this.scheduleLocalTaskQueue();
		for (const view of this.getOpenHubViews()) {
			if (typeof view.refreshCreditsBadge === "function") view.refreshCreditsBadge();
		}
	},

	// 后端任务恢复会在加载/卸载路径上跑，用 try 包住：刷界面失败绝不能把恢复流程带崩。
	safeRefreshHubViews() {
		try {
			this.refreshHubViews();
		} catch (error) {
			console.warn("Recto: hub refresh failed", __recto_diagnostics.getSanitizedErrorMessage(error));
		}
	},

	// 转换/翻译/恢复写回之后论文库变了，必须让开着的 Hub 自己重读——
	// 否则用户在 Hub 里点了转换，界面上什么都不会变（T81 第二轮）。
	refreshHubViews(options = {}) {
		for (const view of this.getOpenHubViews()) {
			if (options.paperNotes && typeof view.refreshPaperNoteActions === "function") view.refreshPaperNoteActions();
			else if (options.paperFlags && typeof view.refreshPaperFlags === "function") view.refreshPaperFlags(options.paperFlags);
			else if (typeof view.reload === "function") view.reload();
		}
		// T161：阅读状态、标记、新写出的译文或笔记都会改变阅读页页头按钮。
		this.scheduleRectoReaderActions?.();
	},

	getHubNotesPath(recordId) {
		const info = this.folderMap && this.folderMap[recordId];
		if (!info || !info.stem) throw new Error("Missing Hub paper");
		const root = __recto_runtime.nodePath.resolve(this.app.vault.adapter.basePath, this.getPaperSubFolder(info.stem));
		return __recto_runtime.nodePath.join(root, "recto", __recto_hub_model.HUB_NOTES_FILE);
	},

	getHubNotesStore() {
		if (!this.hubNotesStore) {
			this.hubNotesStore = new __recto_hub_model.RectoHubNotesStore(recordId => {
				if (this.settings?.paperReimport?.recordId === recordId) throw new Error("Paper notes are being moved");
				const path = this.getHubNotesPath(recordId);
				let text;
				try { text = __recto_runtime.fs.readFileSync(path, "utf8"); }
				catch (error) { if (error.code === "ENOENT") text = null; else throw error; }
				return __recto_hub_model.parseHubNotesFile(text, recordId);
			}, (recordId, value) => {
				const path = this.getHubNotesPath(recordId);
				__recto_runtime.fs.mkdirSync(__recto_runtime.nodePath.dirname(path), { recursive: true });
				// Same-directory rename commits a complete document; an interrupted write leaves the old one intact.
				const temporary = `${path}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
				try {
					__recto_runtime.fs.writeFileSync(temporary, JSON.stringify({ schema: "recto-hub-notes", version: 1, recordId,
						...value, updatedAt: new Date().toISOString() }, null, 2) + "\n", { encoding: "utf8", flag: "wx" });
					__recto_runtime.fs.renameSync(temporary, path);
				} finally {
					try { __recto_runtime.fs.unlinkSync(temporary); } catch (error) { if (error.code !== "ENOENT") throw error; }
				}
			}, recordId => {
				for (const view of this.getOpenHubViews()) {
					if (typeof view.refreshHubNote === "function") view.refreshHubNote(recordId);
				}
			});
		}
		return this.hubNotesStore;
	},

	getHubEntries(recordIds = null) {
		const base = this.getValidatedBaseFolder();
		const vault = this.app.vault;
		if (recordIds === null || !this.hubTranslationQualityCache) this.hubTranslationQualityCache = new Map();
		const vaultBasePath = vault && vault.adapter && vault.adapter.basePath || "";
		return __recto_hub_model.buildHubEntries(this.getZoteroIndexEntries(recordIds).map(entry => {
			const folderPath = __recto_library_paths.getPaperFolderVaultPath(base, entry.stem);
			if (recordIds !== null) this.hubTranslationQualityCache.delete(folderPath);
			const folder = vault.getAbstractFileByPath(folderPath);
			let translationPath = __recto_runtime.obsidian.normalizePath(`${folderPath}/${__recto_library_paths.getChineseMarkdownFileName(entry.stem)}`);
			const sourceFile = folder ? this.findOriginalMarkdownInPaperFolder(folder) : null;
			const sourcePath = sourceFile ? sourceFile.path : "";
			const translations = Object.values(this.settings.documentArtifacts?.[sourcePath]?.translations || {})
				.filter(record => vault.getAbstractFileByPath(record.path)).sort((a, b) => a.targetLanguage.id.localeCompare(b.targetLanguage.id));
			if (sourceFile && /^en-/.test(sourceFile.name) && vault.getAbstractFileByPath(translationPath) && !translations.some(record => record.targetLanguage.id === "zh-Hans")) {
				translations.push({ path: translationPath, targetLanguage: __recto_document_metadata.normalizeDocumentLanguage("zh-Hans"), quality: this.readHubTranslationQuality(folderPath) });
				translations.sort((a, b) => a.targetLanguage.id.localeCompare(b.targetLanguage.id));
			}
			const selected = translations.find(record => record.targetLanguage.id === __recto_document_metadata.migrateDocumentLanguages(this.settings).translationTarget.id);
			translationPath = selected?.path || "";
			const chineseFile = vault.getAbstractFileByPath(translationPath);
			// 中文源正文也是 ch-*.md；有没有译文看的是 en 与 ch 是否是两份不同的文件。
			const hasTranslation = !!(chineseFile && sourceFile && sourcePath !== translationPath);
			const titleZh = hasTranslation
				? __recto_hub_model.resolveTranslatedTitleFromPaperFiles(vaultBasePath, translationPath, sourcePath, entry.title)
				: null;
			return {
				...entry,
				translations,
				notes: this.getHubNotesStore().get(entry.recordId, true).notes,
				// T155：称呼只给搜索用（与「复制引用」同源，但不退回题名——题名本来就在搜索范围里）。
				citeLabel: __recto_library_naming.getPaperCitationLabel(this.folderMap?.[entry.recordId] || {}, entry.stem, this.settings?.paperNaming),
				title: titleZh || entry.title,
				translationPath: hasTranslation ? translationPath : "",
				translationQuality: hasTranslation
					? (selected?.quality || entry.translationQuality || this.readHubTranslationQuality(folderPath))
					: null,
				sourcePath,
				summaryPath: entry.summaryPath && vault.getAbstractFileByPath(entry.summaryPath) ? entry.summaryPath : "",
			};
		}));
	},

	readHubTranslationQuality(folderPath) {
		const sidecarPath = __recto_runtime.obsidian.normalizePath(`${folderPath}/recto/sidecar-v1.json`);
		if (!this.hubTranslationQualityCache) this.hubTranslationQualityCache = new Map();
		if (this.hubTranslationQualityCache.has(sidecarPath)) return this.hubTranslationQualityCache.get(sidecarPath);
		let quality = null;
		try {
			const abs = __recto_runtime.nodePath.join(this.app.vault.adapter.basePath, sidecarPath);
			quality = __recto_hub_model.extractHubTranslationQuality(JSON.parse(__recto_runtime.fs.readFileSync(abs, "utf8")));
		} catch { quality = null; }
		this.hubTranslationQualityCache.set(sidecarPath, quality);
		return quality;
	},

	resolveHubTargetPath(entry, action) {
		if (action === "translation") return entry.translationPath;
		if (action === "source") return entry.sourcePath;
		if (action === "summary") return entry.summaryPath;
		if (action === "pdf") return entry.pdfPath;
		return entry.translationPath || entry.sourcePath || entry.summaryPath || entry.pdfPath;
	},

	getHubContextFiles(entries, role, verifyDisk = false) {
		return __recto_hub_model.collectHubContextFiles(entries, role, this.getValidatedBaseFolder(), this.app.vault, verifyDisk);
	},

	async copyHubContextFiles(entries, role) {
		const result = this.getHubContextFiles(entries, role, true);
		if (!result.paths.length) throw new Error("no-files");
		if (role === "folder") {
			const electron = require("electron");
			if (!electron.clipboard?.writeText) throw new Error("clipboard-unavailable");
			electron.clipboard.writeText(result.paths.join("\n"));
		} else await __recto_hub_model.writeHubFilesToClipboard(result.paths);
		const message = __recto_ui_i18n.rectoUiText(role === "folder" ? "hub.context.pathsCopied" : "hub.context.filesCopied", { count: result.paths.length });
		__recto_ui_i18n.showRectoNotice(message + (result.missing ? __recto_ui_i18n.rectoUiText("hub.context.skipped", { count: result.missing }) : ""), { tone: "success" });
	},

	// T124：复制链接 `[[论文库/…/src-…|称呼]]`（选中多篇时一行一条）与复制引用 `(Smith 2020; Jones 2021)`。
	// 称呼与原文 aliases、papers.jsonl 的 cite_label 同源；没有作者时退回题名。
	getHubPaperCitationLabel(entry) {
		const info = this.folderMap?.[entry.recordId] || {};
		return __recto_library_naming.getPaperCitationLabel(info, info.stem, this.settings?.paperNaming) || __recto_hub_model.stripHubTitleMarkup(info.zoteroTitle) || info.stem || "";
	},

	async copyHubPaperReferences(entries, kind) {
		const electron = require("electron");
		if (!electron.clipboard?.writeText) throw new Error("clipboard-unavailable");
		let text = "";
		if (kind === "citation") {
			const labels = entries.map(entry => this.getHubPaperCitationLabel(entry)).filter(Boolean);
			if (!labels.length) throw new Error("no-citation");
			text = `(${labels.join("; ")})`;
		} else {
			const lines = this.getHubPaperLinkLines(entries);
			if (!lines.length) throw new Error("no-files");
			text = lines.join("\n");
		}
		electron.clipboard.writeText(text);
		__recto_ui_i18n.showRectoNotice(__recto_ui_i18n.rectoUiText("hub.context.referenceCopied", { text: text.length > 80 ? `${text.slice(0, 77)}…` : text }), { tone: "success", brief: true });
	},

	// T129：参考文献（format = gb7714 / apa / ieee / mla / default）或导出（bibtex / ris / csl-json）。
	// 参考文献同时写纯文本与带斜体的 HTML，粘进 Word 保留期刊名斜体，粘进 Markdown 是纯文本。
	// T164：条目带上全库稳定引用键（id 与 citation-key），复制 / 导出的 BibTeX 与 papers.jsonl、笔记 .bib 用同一个键。
	getHubPaperCslItems(entries) {
		const keys = __recto_library_citations.assignPaperCitationKeys(this.folderMap);
		return entries.map(entry => {
			const item = __recto_library_citations.buildPaperCslItem({ ...(this.folderMap?.[entry.recordId] || {}) }, entry.recordId);
			const key = keys.get(entry.recordId);
			if (key) { item.id = key; item["citation-key"] = key; }
			return item;
		});
	},

	// 每次现算（几百篇是毫秒级）：folderMap 有原地改写的路径，按对象身份缓存会拿到旧键。
	getPaperCitationKeys() {
		return __recto_library_citations.assignPaperCitationKeys(this.folderMap);
	},

	getHubCitationStyle() {
		return __recto_library_citations.resolvePaperCitationStyle(this.settings?.citationStyle, __recto_ui_i18n.activeRectoUiLocale);
	},

	// T130：详情栏「引用信息」一行与右键「补全引用信息」。missing 为空就不显示；预印本不补（免得混进正式发表版的期刊信息）。
	// Zotero 论文同样可补（用户拍板 2026-11-22）：补来的字段只存 Recto 的 citationSupplement，不写回 Zotero。
	getHubCitationCheck(entry) {
		const info = this.folderMap?.[entry.recordId];
		if (!info) return { missing: [], canFill: false };
		const item = __recto_library_citations.buildPaperCslItem(info, entry.recordId);
		const missing = __recto_library_citations.checkPaperCitationMetadata(item);
		return { missing, canFill: item.type !== "article" && !!(item.DOI || item.title) };
	},

	// 有 DOI 按 DOI 查 Crossref，没有就按题名检索并核对年份。只查不写，返回 found / nothing / not_found / network。
	async lookupPaperCitationSupplement(recordId) {
		const info = this.folderMap?.[recordId];
		const item = __recto_library_citations.buildPaperCslItem(info, recordId);
		const missing = __recto_library_citations.checkPaperCitationMetadata(item);
		const doi = item.DOI && !/^10\.48550\//i.test(item.DOI) ? item.DOI : "";
		let result;
		let message = null;
		if (doi) {
			result = await this.paperIntakeJson(`https://api.crossref.org/works/${encodeURIComponent(doi)}`);
			message = result.data && result.data.message || null;
		} else {
			result = await this.paperIntakeJson(`https://api.crossref.org/works?rows=5&query.bibliographic=${encodeURIComponent(item.title)}`);
			message = __recto_library_citations.pickPaperCitationCrossrefMatch(result.data && result.data.message && result.data.message.items, item);
		}
		if (!message) {
			const offline = result.status === "error" || result.status === 429 || Number(result.status) >= 500;
			return { status: offline ? "network" : "not_found", missing };
		}
		const supplement = __recto_library_citations.buildPaperCitationSupplement(info, message);
		return supplement ? { status: "found", missing, supplement } : { status: "nothing", missing };
	},

	// 逐篇查询（篇间稍停，对 Crossref 客气些），最后一次落盘：写进 citationSupplement（不动原型字段），
	// 保存失败整批回滚。每篇结果 filled / partial / nothing / not_found / network，由调用方汇总提示。
	async fillPaperCitationMetadata(recordIds) {
		const ids = [...new Set(recordIds)].filter(id => {
			const check = this.getHubCitationCheck({ recordId: id });
			return check.canFill && check.missing.length;
		});
		const results = [];
		for (const [index, recordId] of ids.entries()) {
			if (index) await __recto_sleep.sleep(__recto_library_citations.PAPER_CITATION_FILL_GAP_MS);
			results.push({ recordId, ...await this.lookupPaperCitationSupplement(recordId) });
		}
		const found = results.filter(result => result.supplement);
		if (found.length) {
			const snapshot = this.folderMap;
			const checkedAt = new Date().toISOString();
			this.folderMap = { ...this.folderMap };
			for (const result of found) {
				this.folderMap[result.recordId] = { ...this.folderMap[result.recordId], citationSupplement: { ...result.supplement, checkedAt } };
			}
			try { await this.save(); } catch (error) {
				this.folderMap = snapshot;
				throw error;
			}
			try { await this.writePaperJsonlIndex(); } catch (error) {
				console.warn("Recto: papers.jsonl refresh failed", __recto_diagnostics.getSanitizedErrorMessage(error));
			}
			this.refreshHubViews();
		}
		return results.map(({ supplement, ...result }) => {
			if (!supplement) return result;
			const missing = __recto_library_citations.checkPaperCitationMetadata(__recto_library_citations.buildPaperCslItem(this.folderMap[result.recordId], result.recordId));
			return { ...result, status: missing.length ? "partial" : "filled", missing };
		});
	},

	async copyHubPaperCitations(entries, format) {
		const electron = require("electron");
		if (!electron.clipboard?.writeText) throw new Error("clipboard-unavailable");
		const items = this.getHubPaperCslItems(entries);
		if (!items.length) throw new Error("record-missing");
		let text;
		if (__recto_library_citations.PAPER_CITATION_EXPORTS.includes(format)) {
			text = __recto_library_citations.formatPaperCitationExport(items, format);
			electron.clipboard.writeText(text);
		} else {
			const result = __recto_library_citations.formatPaperBibliography(items, __recto_library_citations.PAPER_CITATION_STYLES.includes(format) ? format : this.getHubCitationStyle());
			text = result.text;
			if (typeof electron.clipboard.write === "function") electron.clipboard.write({ text, html: result.html });
			else electron.clipboard.writeText(text);
		}
		const preview = text.replace(/\s+/g, " ");
		__recto_ui_i18n.showRectoNotice(__recto_ui_i18n.rectoUiText("hub.context.referenceCopied", { text: preview.length > 80 ? `${preview.slice(0, 77)}…` : preview }), { tone: "success", brief: true });
	},

	getHubPaperLinkLines(entries) {
		return entries.map(entry => {
			const target = entry.sourcePath || entry.pdfPath;
			if (!target) return "";
			const label = this.getHubPaperCitationLabel(entry).replace(/[[\]|]/g, " ").trim();
			return `[[${target.replace(/\.md$/i, "")}${label ? `|${label}` : ""}]]`;
		}).filter(Boolean);
	},

	// T126：拖拽退回文本时用的内容——有文件就是 `[[…|称呼]]`，否则是称呼；永远不露 recordId。
	getHubPaperDragText(entries) {
		const links = this.getHubPaperLinkLines(entries);
		return (links.length ? links : entries.map(entry => this.getHubPaperCitationLabel(entry)).filter(Boolean)).join("\n");
	},

	// T126：Hub 里的论文拖出去就是库里的文件。交给 Obsidian 自己的拖拽管理器，Canvas 建文件卡、
	// 笔记里插链接、标签栏打开都由宿主完成（Obsidian 1.15.1 的 dragFile/dragFiles/onDragStart，Canvas 认 file/files）。
	// dragManager 不是公开 API：缺方法或这些路径都不是库内文件时返回 false，由调用方退回文本。
	startHubFileDrag(event, paths) {
		const manager = this.app?.dragManager;
		if (!event?.dataTransfer || !manager || !["dragFile", "dragFiles", "onDragStart"].every(name => typeof manager[name] === "function")) return false;
		const files = __recto_zotero_metadata.uniqueStrings(paths).map(path => this.app.vault.getAbstractFileByPath(path)).filter(file => file instanceof __recto_runtime.obsidian.TFile);
		if (!files.length) return false;
		const draggable = files.length === 1 ? manager.dragFile(event, files[0]) : manager.dragFiles(event, files);
		if (!draggable) return false;
		manager.onDragStart(event, draggable);
		return true;
	},

	openPaperRenameModal(recordIds, options = {}) {
		if (!this.getValidatedBaseFolderOrNotice()) return;
		new __recto_modals.RectoPaperRenameModal(this, __recto_zotero_metadata.uniqueStrings(recordIds), options).open();
	},

	async revealHubPaperFolder(entries, system = false) {
		if (entries.length !== 1) return;
		const result = this.getHubContextFiles(entries, "folder", true);
		if (result.files.length !== 1) throw new Error("folder-missing");
		if (system) {
			const shell = require("electron").shell;
			if (!await __recto_hub_model.openHubSystemFolder(result.paths[0], shell)) __recto_ui_i18n.showRectoNotice(__recto_ui_i18n.rectoUiText("hub.context.folderNotFocused"), { tone: "neutral" });
			return;
		}
		await this.revealVaultItemInExplorer(result.files[0]);
	},

	// 在 Obsidian 文件浏览器里展开并选中一个文件或文件夹（Hub 右键「在库中显示」、设置页论文库文件夹共用）。
	async revealVaultItemInExplorer(file) {
		const workspace = this.app.workspace;
		let leaf = workspace.getLeavesOfType("file-explorer")[0];
		if (!leaf) {
			leaf = workspace.getLeftLeaf(false);
			if (!leaf) throw new Error("explorer-unavailable");
			await leaf.setViewState({ type: "file-explorer", active: true });
		}
		// Host 1.13.7 app.js FileExplorerView.revealInFolder expands ancestors and selects the item.
		if (typeof leaf.view?.revealInFolder !== "function") throw new Error("explorer-unavailable");
		await workspace.revealLeaf(leaf);
		leaf.view.revealInFolder(file);
	},

	async setHubPaperFlags(entries, flag, enabled) {
		if (flag !== "clear" && !__recto_hub_model.HUB_PAPER_FLAGS.some(item => item.id === flag)) throw new Error("invalid-paper-flag");
		const ids = [...new Set(entries.map(entry => entry.recordId))];
		if (ids.some(id => !this.folderMap?.[id]?.stem || this.folderMap[id].zoteroSyncState === "orphaned")) throw new Error("record-missing");
		if (!this.paperFlags) this.paperFlags = {};
		const previous = new Map(ids.map(id => [id, this.paperFlags[id]]));
		const applied = new Map();
		for (const id of ids) {
			const flags = __recto_hub_model.normalizeHubPaperFlags(this.paperFlags[id]);
			const next = flag === "clear" ? [] : __recto_hub_model.normalizeHubPaperFlags(enabled ? [...flags, flag] : flags.filter(item => item !== flag));
			if (next.length) this.paperFlags[id] = next; else delete this.paperFlags[id];
			applied.set(id, this.paperFlags[id]);
		}
		try { await this.save(); } catch (error) {
			for (const [id, old] of previous) {
				if (this.paperFlags[id] !== applied.get(id)) continue;
				if (old === undefined) delete this.paperFlags[id]; else this.paperFlags[id] = old;
			}
			throw error;
		}
		this.refreshHubViews({ paperFlags: ids });
	},

	// ── T106 分类管理 ───────────────────────────────────────────────
	// 只写 Recto：论文写 rectoCollectionPathParts，分类写 rectoCollections；Zotero 不动。

	listRectoCollectionPaths() {
		const lists = [this.rectoCollections?.paths || []];
		for (const [recordId, info] of Object.entries(this.folderMap || {})) {
			if (!info || !info.stem || info.zoteroSyncState === "orphaned") continue;
			lists.push(__recto_zotero_metadata.resolveRectoCollectionParts(info, this.rectoCollections, recordId));
		}
		return __recto_zotero_metadata.collectRectoCollectionPaths(lists);
	},

	hasRectoCollection(parts) {
		const key = JSON.stringify(parts);
		return this.listRectoCollectionPaths().some(path => JSON.stringify(path) === key);
	},

	// 保存失败时把这次改动原样退回，与阅读状态、标记的写法一致。
	async commitRectoCollectionChange(mutate) {
		const snapshot = { folderMap: this.folderMap, store: this.rectoCollections };
		this.folderMap = { ...this.folderMap };
		this.rectoCollections = __recto_zotero_metadata.normalizeRectoCollectionStore(this.rectoCollections);
		const result = mutate();
		try { await this.save(); } catch (error) {
			this.folderMap = snapshot.folderMap;
			this.rectoCollections = snapshot.store;
			throw error;
		}
		try { await this.writePaperJsonlIndex(); } catch (error) {
			console.warn("Recto: papers.jsonl refresh failed", __recto_diagnostics.getSanitizedErrorMessage(error));
		}
		this.refreshHubViews();
		return result;
	},

	// change：{ mode: move|add|remove|set, target, source, includeSubcollections }。
	// 返回 { changed, undo }；undo 是各篇改动前的 rectoCollectionPathParts（undefined＝原先跟随 Zotero）。
	async changePaperCollections(recordIds, change) {
		const ids = [...new Set(recordIds)];
		if (ids.some(id => !this.folderMap?.[id]?.stem || this.folderMap[id].zoteroSyncState === "orphaned")) throw new Error("record-missing");
		return await this.commitRectoCollectionChange(() => {
			const undo = new Map();
			for (const id of ids) {
				const info = this.folderMap[id];
				const current = __recto_zotero_metadata.resolveRectoCollectionParts(info, this.rectoCollections, id);
				const next = __recto_zotero_metadata.applyRectoPaperCollectionChange(current, change);
				if (__recto_zotero_metadata.sameRectoCollectionParts(current, next)) continue;
				undo.set(id, __recto_zotero_metadata.hasRectoCollectionOverride(info) ? info.rectoCollectionPathParts : undefined);
				this.folderMap[id] = { ...info, rectoCollectionPathParts: next };
			}
			// 移出后来源分类仍留在左栏（与 Zotero 一致），空了可以再删。
			const source = __recto_zotero_metadata.normalizeRectoCollectionParts([change.source])[0];
			if (undo.size && source && ["move", "remove"].includes(change.mode)) {
				this.rectoCollections.paths = __recto_zotero_metadata.normalizeRectoCollectionParts([...this.rectoCollections.paths, source]);
			}
			return { changed: undo.size, undo };
		});
	},

	async restorePaperCollections(undo) {
		return await this.commitRectoCollectionChange(() => {
			let changed = 0;
			for (const [id, previous] of undo) {
				const info = this.folderMap[id];
				if (!info) continue;
				const next = { ...info };
				if (previous === undefined) delete next.rectoCollectionPathParts; else next.rectoCollectionPathParts = previous;
				this.folderMap[id] = next;
				changed++;
			}
			return { changed };
		});
	},

	async resetPaperCollectionsToZotero(recordIds) {
		const undo = new Map();
		for (const id of new Set(recordIds)) {
			const info = this.folderMap?.[id];
			if (info && __recto_zotero_metadata.hasRectoCollectionOverride(info) && !__recto_library_intake.isLocalPaperRecord(info, id)) undo.set(id, undefined);
		}
		return undo.size ? await this.restorePaperCollections(undo) : { changed: 0 };
	},

	async createRectoCollection(parentParts, name) {
		const checked = __recto_zotero_metadata.validateRectoCollectionName(name);
		if (checked.error) throw __recto_ui_i18n.createRectoUiError(checked.error);
		const parts = [...__recto_zotero_metadata.normalizeRectoCollectionParts([parentParts])[0] || [], checked.name];
		if (this.hasRectoCollection(parts)) throw __recto_ui_i18n.createRectoUiError("collections.exists");
		return await this.commitRectoCollectionChange(() => {
			this.rectoCollections.paths = __recto_zotero_metadata.normalizeRectoCollectionParts([...this.rectoCollections.paths, parts]);
			return parts;
		});
	},

	// 重命名与移动分类是同一件事：把路径前缀 from 换成 to。
	async relocateRectoCollection(from, to) {
		from = __recto_zotero_metadata.normalizeRectoCollectionParts([from])[0];
		to = __recto_zotero_metadata.normalizeRectoCollectionParts([to])[0];
		if (!from || !to || __recto_zotero_metadata.sameRectoCollectionParts([from], [to])) return null;
		if (__recto_zotero_metadata.isRectoCollectionWithin(to, from)) throw __recto_ui_i18n.createRectoUiError("collections.intoSelf");
		if (this.hasRectoCollection(to)) throw __recto_ui_i18n.createRectoUiError("collections.exists");
		return await this.commitRectoCollectionChange(() => {
			let needsRule = false;
			for (const [id, info] of Object.entries(this.folderMap)) {
				if (!info || !info.stem) continue;
				const current = __recto_zotero_metadata.resolveRectoCollectionParts(info, this.rectoCollections, id);
				if (!current.some(parts => __recto_zotero_metadata.isRectoCollectionWithin(parts, from))) continue;
				// Zotero 论文没改过分类的交给规则（之后同步进来的同分类新论文也跟着走）；
				// 其余（改过分类的、本地论文）直接改写自己的字段。
				if (!__recto_zotero_metadata.hasRectoCollectionOverride(info) && !__recto_library_intake.isLocalPaperRecord(info, id)) { needsRule = true; continue; }
				this.folderMap[id] = { ...info, rectoCollectionPathParts: current.map(parts => __recto_zotero_metadata.replaceRectoCollectionPrefix(parts, from, to)) };
			}
			this.rectoCollections.paths = __recto_zotero_metadata.normalizeRectoCollectionParts(this.rectoCollections.paths.map(parts => __recto_zotero_metadata.replaceRectoCollectionPrefix(parts, from, to)));
			if (!this.rectoCollections.paths.some(parts => __recto_zotero_metadata.isRectoCollectionWithin(parts, to))) this.rectoCollections.paths.push(to);
			if (needsRule) this.rectoCollections.renames.push({ from, to });
			return to;
		});
	},

	// 只删空分类（含子分类都没有论文）。
	async deleteRectoCollection(parts) {
		parts = __recto_zotero_metadata.normalizeRectoCollectionParts([parts])[0];
		if (!parts) return false;
		const occupied = Object.entries(this.folderMap || {}).some(([id, info]) => info && info.stem && info.zoteroSyncState !== "orphaned"
			&& __recto_zotero_metadata.resolveRectoCollectionParts(info, this.rectoCollections, id).some(path => __recto_zotero_metadata.isRectoCollectionWithin(path, parts)));
		if (occupied) throw __recto_ui_i18n.createRectoUiError("collections.notEmpty");
		return await this.commitRectoCollectionChange(() => {
			this.rectoCollections.paths = this.rectoCollections.paths.filter(path => !__recto_zotero_metadata.isRectoCollectionWithin(path, parts));
			return true;
		});
	},

	async setHubReadingStatus(entries, status) {
		if (!["unread", "reading", "read"].includes(status)) return;
		const valid = new Map(this.getZoteroIndexEntries().map(entry => [entry.recordId, entry]));
		const keys = new Set(entries.map(entry => valid.get(entry.recordId)?.readingKey).filter(Boolean));
		if (!keys.size) throw new Error("record-missing");
		const previous = new Map([...keys].map(key => [key, { state: this.readingStates?.[key], touched: this.readingTouchedAt?.[key] }]));
		for (const key of keys) this.setReadingStatus(key, status);
		const applied = new Map([...keys].map(key => [key, { state: this.readingStates[key], touched: this.readingTouchedAt[key] }]));
		try { await this.save(); } catch (error) {
			for (const [key, old] of previous) {
				const written = applied.get(key);
				// Do not undo a newer edit/open from another Hub while save was in flight.
				if (this.readingStates[key] !== written.state || this.readingTouchedAt[key] !== written.touched) continue;
				if (old.state === undefined) delete this.readingStates[key]; else this.readingStates[key] = old.state;
				if (old.touched === undefined) delete this.readingTouchedAt[key]; else this.readingTouchedAt[key] = old.touched;
			}
			throw error;
		}
		await this.writePaperJsonlIndex();
		this.refreshHubViews();
	},

	// Hub 的打开动作复用既有对照阅读入口：先把文件打到非 Hub 的分栏，再走原有 toggle。
	async openHubPaper(entry, action) {
		if (!entry) return false;
		if (action === "pdf-compare" || action === "dual-pane") {
			// Comparison owns its split layout. Reuse only this paper's translation, never another file.
			const translation = this.app.vault.getAbstractFileByPath(entry.translationPath);
			if (!(translation instanceof __recto_runtime.obsidian.TFile)) return false;
			if (!await this.openRectoFile(translation)) return false;
			if (action === "pdf-compare") await this.startRectoPdfCompare();
			else await this.startRectoDualPane();
			return true;
		}
		const path = this.resolveHubTargetPath(entry, action);
		const file = path ? this.app.vault.getAbstractFileByPath(path) : null;
		if (!(file instanceof __recto_runtime.obsidian.TFile)) {
			__recto_ui_i18n.showRectoNotice(__recto_ui_i18n.rectoUiText("hub.fileMissing"), { tone: "attention" });
			return false;
		}
		return !!await this.openRectoFile(file);
	},

	// options.split（T161 阅读页页头）：没开着时在当前页右侧分栏打开，而不是新标签。
	async openRectoFile(file, openState = {}, options = {}) {
		if (!file?.path) return null;
		// Merge repeated clicks before openFile has finished assigning the file to its new leaf.
		this.rectoFileOpenPromises ||= new Map();
		const path = file.path;
		if (this.rectoFileOpenPromises.has(path)) return this.rectoFileOpenPromises.get(path);
		const work = (async () => {
			const workspace = this.app.workspace;
			const existing = this.findRectoOpenLeaf(path);
			const leaf = existing || (options.split ? workspace.getLeaf("split", "vertical") : workspace.getLeaf("tab"));
			if (!leaf) return null;
			// Existing editors/PDFs keep their mode, cursor, scroll and page. revealLeaf also
			// loads deferred views; reopening the file here would reset that state.
			if (!existing) await leaf.openFile(file, { ...openState, active: true });
			if (typeof workspace.revealLeaf === "function") await workspace.revealLeaf(leaf);
			// revealLeaf selects the tab but does not set workspace.activeLeaf (Obsidian 1.14.4).
			workspace.setActiveLeaf?.(leaf, { focus: true });
			return leaf;
		})();
		this.rectoFileOpenPromises.set(path, work);
		try { return await work; }
		finally { this.rectoFileOpenPromises.delete(path); }
	},

	preflightTrashRecords(recordIds) {
		if (!recordIds.length) return;
		if (!this.app.vault || typeof this.app.vault.trash !== "function")
			throw new Error("当前 Obsidian 运行时不支持移入系统回收站，已取消删除");
		for (const recordId of recordIds) {
			const info = this.folderMap[recordId];
			if (!info || !info.stem) throw new Error(`删除预检失败，找不到记录: ${recordId}`);
			const sharedBy = Object.entries(this.folderMap || {})
				.find(([otherId, other]) => otherId !== recordId
					&& !recordIds.includes(otherId)
					&& other
					&& other.stem === info.stem);
			if (sharedBy) throw new Error(`删除预检失败：${info.stem} 仍被记录 ${sharedBy[0]} 使用`);
			this.getPaperSubFolder(info.stem);
			this.getSummaryPathForStem(info.stem);
		}
	},

	async trashVaultPath(vaultPath, options = {}) {
		const operation = options.operation || this.operationScope?.getStore();
		this.throwIfUnloaded(operation);
		const file = this.app.vault.getAbstractFileByPath(vaultPath);
		if (!file) return;
		await this.app.vault.trash(file, true);
		this.throwIfUnloaded(operation);
	},

	async trashSyncedPaperArtifacts(info, options = {}) {
		if (!info || !info.stem) return;
		return await this.withTaskResources({ recordId: options.recordId, stem: info.stem }, operation =>
			this.trashSyncedPaperArtifactsUnlocked(info, operation), { operation: options.operation });
	},

	async trashSyncedPaperArtifactsUnlocked(info, operation) {
		this.throwIfUnloaded(operation);
		// Resolve both paths before the first await, under the confirmed owner.
		const paperPath = this.getPaperSubFolder(info.stem);
		const summaryPath = this.getSummaryPathForStem(info.stem);
		for (const [id, paper] of Object.entries(this.folderMap || {})) {
			if (paper && paper.stem === info.stem && this.hubNotesStore) {
				if (!this.hubNotesStore.flush(id)) throw new Error("Note 尚未保存，请重试后再删除。");
				this.hubNotesStore.forget(id);
			}
		}
		await this.trashVaultPath(paperPath, { operation });
		await this.trashVaultPath(summaryPath, { operation });
	},

	async syncZoteroClassificationIndex() {
		return await this.withOperationContext("syncZoteroClassificationIndex", operation => this.syncZoteroClassificationIndexScoped(operation));
	},

	async syncZoteroClassificationIndexScoped(owner = this.operationScope?.getStore()) {
		try {
			if (!this.hasNodeSqlite) {
				__recto_ui_i18n.showRectoNotice(__recto_ui_i18n.rectoUiText("import.syncPaused"), { tone: "attention" });
				return null;
			}
			if (!this.getValidatedBaseFolderOrNotice()) return null;
			const operation = this.beginOperation("同步 Zotero 数据", { operation: owner });
			if (!operation) return null;
			try {
			this.assertZoteroStorageRootAccessible();
			const metadata = await this.readZoteroMetadata({ operation });
			const plan = this.buildZoteroSyncPlan(metadata);
			const action = await this.chooseZoteroSyncAction(plan);
			this.throwIfUnloaded(operation);
			if (!action) {
				return null;
			}
			const deleteRecordIds = __recto_zotero_metadata.uniqueStrings(action.deleteRecordIds).filter(id => plan.orphaned.some(item => item.recordId === id));
			this.preflightTrashRecords(deleteRecordIds);

			let unfiled = 0;
			for (const item of plan.matched) {
				const next = { ...item.info, ...item.zotero, zoteroSyncState: "active" };
				delete next.orphanDeletePrompted;
				delete next.orphanedAt;
				this.folderMap[item.recordId] = next;
				if (next.zoteroCollectionPaths.includes(__recto_settings_defaults.UNFILED_COLLECTION)) unfiled++;
			}
			for (const item of plan.missingPdfs) {
				const next = {
					...item.info,
					...item.zotero,
					zoteroSyncState: "missing-pdf",
				};
				delete next.orphanDeletePrompted;
				delete next.orphanedAt;
				this.folderMap[item.recordId] = next;
			}
			for (const item of plan.orphaned) {
				const next = {
					...item.info,
					zoteroSyncState: "orphaned",
					orphanedAt: item.info.orphanedAt || new Date().toISOString(),
				};
				delete next.orphanDeletePrompted;
				this.folderMap[item.recordId] = next;
			}

			let removed = 0;
			const removeFailures = [];
			for (const recordId of deleteRecordIds) {
				const info = this.folderMap[recordId];
				try {
					this.throwIfUnloaded(operation);
					await this.trashSyncedPaperArtifacts(info, { operation, recordId });
					this.throwIfUnloaded(operation);
					delete this.folderMap[recordId];
					this.convertedFolders = this.convertedFolders.filter(id => id !== recordId);
					removed++;
				} catch (e) {
					this.throwIfUnloaded(operation);
					removeFailures.push(info && info.stem ? info.stem : "未命名论文");
				}
			}

			this.throwIfUnloaded(operation);
			const validRecords = new Set(Object.keys(this.folderMap || {}));
			this.convertedFolders = __recto_zotero_metadata.uniqueStrings(this.convertedFolders).filter(id => validRecords.has(id));
			this.pruneReadingStates();
			await this.save();
			await this.writePaperJsonlIndex({ operation });
			const attention = plan.missingPdfs.length + plan.orphaned.length - removed;
			__recto_ui_i18n.setRectoInlineFeedback(this, "results", [
				...plan.missingPdfs.map(item => (item.stem || item.recordId) + ": " + __recto_ui_i18n.rectoUiText("hub.noConvertible")),
				...removeFailures.map(name => name + ": " + __recto_ui_i18n.rectoUiText("import.trashFailed")),
				removed ? __recto_ui_i18n.rectoUiText("import.trashDone", { count: removed }) : "",
			].filter(Boolean).join("\n"));
			__recto_ui_i18n.showRectoNotice(attention ? __recto_ui_i18n.rectoUiText("notice.syncAttention", { count: attention }) : removed ? __recto_ui_i18n.rectoUiText("import.trashDone", { count: removed }) : __recto_ui_i18n.rectoUiText("import.noChanges"), { tone: attention ? "attention" : "success" });
			this.safeRefreshHubViews();
			return {
				matched: plan.matched.length,
				missingPdfs: plan.missingPdfs.length,
				orphaned: plan.orphaned.length - removed,
				removed,
				unfiled,
			};
			} finally {
				this.finishOperation(operation);
			}
		} catch (e) {
			if (!__recto_diagnostics.isCancellationError(e)) __recto_ui_i18n.showRectoNotice(__recto_zotero_database.getZoteroUserFacingErrorMessage(e, __recto_ui_i18n.rectoUiText("import.syncFailed")), { tone: "error" });
			throw e;
		}
	},

	// ── T142 公开 API 1.1.0 的宿主方法（契约 docs/EXTENDING.md §5）────────────
	// 只做打开与定位：不创建、不改写任何文件，调用方给的 recordId / 路径一律先核对再用。

	// 论文文件夹里的任意文件 → recordId。同名目录有孤儿记录时，优先仍在 Zotero 里的那条（与 papers.jsonl 一致）。
	findRecordIdForVaultPath(vaultPath) {
		const text = __recto_runtime.obsidian.normalizePath(String(vaultPath || "").trim().replace(/\\/g, "/"));
		if (!text || text === "/") return null;
		let found = null;
		for (const [recordId, info] of Object.entries(this.folderMap || {})) {
			if (!info || !info.stem) continue;
			const folder = this.getPaperSubFolder(info.stem);
			if (text !== folder && !text.startsWith(`${folder}/`)) continue;
			if (info.zoteroSyncState !== "orphaned") return recordId;
			found ||= recordId;
		}
		return found;
	},

	async openPaperForPublicApi(recordId, target) {
		if (!recordId || !this.folderMap?.[recordId]?.stem) return false;
		let path = "";
		if (target === "note") path = this.getPaperNotePath(recordId);
		else {
			const entry = this.getHubEntries([recordId])[0];
			path = entry ? this.resolveHubTargetPath(entry, target) : "";
		}
		const file = path ? this.app.vault.getAbstractFileByPath(path) : null;
		if (!(file instanceof __recto_runtime.obsidian.TFile)) return false;
		return !!await this.openRectoFile(file);
	},

	async revealPaperInHub(recordId) {
		if (!recordId || !this.folderMap?.[recordId]) return false;
		await this.activateRectoHub();
		const view = this.getOpenHubViews()[0];
		return !!(view && typeof view.revealRecord === "function" && view.revealRecord(recordId));
	},

	getPublicHubSelection() {
		const view = this.getOpenHubViews()[0];
		return view && typeof view.getPublicSelection === "function" ? view.getPublicSelection() : [];
	},
	getVaultRelativePath(absPath) {
		const root = __recto_runtime.nodePath.resolve(this.app.vault.adapter.basePath);
		const target = __recto_runtime.nodePath.resolve(absPath);
		const rel = __recto_runtime.nodePath.relative(root, target);
		if (rel === "") return "";
		if (rel === ".." || rel.startsWith(".." + __recto_runtime.nodePath.sep) || __recto_runtime.nodePath.isAbsolute(rel)) return null;
		return __recto_runtime.obsidian.normalizePath(rel);
	},


	getPaperNotePath(recordId) {
		const info = this.folderMap?.[recordId];
		if (!info?.stem) throw new Error(__recto_ui_i18n.rectoUiText("hub.fileMissing"));
		return __recto_document_metadata.documentArtifactPath(this.getPaperSubFolder(info.stem), info.stem, "note");
	},

	getPaperNoteStyle() {
		return this.settings.paperNoteStyle === "outline" ? "outline" : "blank";
	},

	async setPaperNoteStyle(style) {
		const next = style === "outline" ? "outline" : "blank";
		this.paperNoteStyleSaving = (this.paperNoteStyleSaving || 0) + 1;
		const pending = this.save(() => {
			const previous = this.settings.paperNoteStyle;
			this.settings.paperNoteStyle = next;
			this.refreshHubViews({ paperNotes: true });
			return () => { this.settings.paperNoteStyle = previous; };
		});
		this.paperNoteStyleSavePromise = pending;
		try {
			await pending;
		} finally {
			this.paperNoteStyleSaving--;
			if (this.paperNoteStyleSavePromise === pending) this.paperNoteStyleSavePromise = null;
			this.refreshHubViews({ paperNotes: true });
		}
	},

	async readPaperNoteOutline(recordId) {
		const entry = this.getHubEntries([recordId])[0];
		const path = entry?.translationPath || entry?.sourcePath;
		const file = path && this.app.vault.getAbstractFileByPath(path);
		if (!(file instanceof __recto_runtime.obsidian.TFile)) return { content: "", description: __recto_ui_i18n.rectoUiText("hub.paperNote.convertFirst") };
		const markdown = await this.app.vault.read(file);
		const content = __recto_reader_outline.extractMarkdownHeadingOutline(markdown);
		if (!content) return { content: "", description: __recto_ui_i18n.rectoUiText("hub.paperNote.noHeadings") };
		const translated = !!entry.translationPath;
		const sourceRecord = this.settings.documentArtifacts?.[entry.sourcePath];
		const language = __recto_document_metadata.normalizeDocumentLanguage(translated
			? __recto_document_metadata.migrateDocumentLanguages(this.settings).translationTarget
			: sourceRecord?.sourceLanguage || this.folderMap[recordId]?.sourceLanguage
				|| __recto_zotero_metadata.parseSimpleFrontmatter(markdown)["recto-source-language"])
			|| (!translated ? __recto_document_metadata.detectDocumentSourceLanguage(markdown).language : null);
		let name = language?.name || "";
		if (language && !language.id.startsWith("custom-")) {
			name = new Intl.DisplayNames([__recto_ui_i18n.activeRectoUiLocale === "en" ? "en" : "zh-CN"], { type: "language" }).of(language.id);
		}
		return { content, description: __recto_ui_i18n.rectoUiText(translated ? "hub.paperNote.translation" : "hub.paperNote.source",
			{ language: name ? (__recto_ui_i18n.activeRectoUiLocale === "en" ? ` · ${name}` : name) : "" }) };
	},

	// T141：论文库根目录有用户的 paper-note-template.md 就照它生成；没有（或论文库设置无效）保持内置内容。
	// 模板只读不写；占位符取值来自 papers.jsonl 的同一份条目，链接按用户自己的 Obsidian 链接设置生成。
	async buildPaperNoteContent(recordId, notePath, outline, appendOutline) {
		let folder;
		try { folder = this.getValidatedBaseFolder(); } catch { return outline; }
		const vault = this.app.vault;
		const templateFile = vault.getAbstractFileByPath(__recto_runtime.obsidian.normalizePath(folder ? `${folder}/${__recto_reader_outline.PAPER_NOTE_TEMPLATE_FILE}` : __recto_reader_outline.PAPER_NOTE_TEMPLATE_FILE));
		if (!(templateFile instanceof __recto_runtime.obsidian.TFile)) return outline;
		const template = await vault.read(templateFile);
		const record = this.getPaperJsonlEntries().find(entry => entry.record_id === recordId) || null;
		const link = relative => {
			const file = relative && vault.getAbstractFileByPath(__recto_runtime.obsidian.normalizePath(folder ? `${folder}/${relative}` : relative));
			if (!(file instanceof __recto_runtime.obsidian.TFile)) return "";
			const manager = this.app.fileManager;
			return manager && typeof manager.generateMarkdownLink === "function" ? manager.generateMarkdownLink(file, notePath) : `[[${file.path}]]`;
		};
		const translations = Array.isArray(record?.translations) ? record.translations : [];
		const target = __recto_document_metadata.migrateDocumentLanguages(this.settings).translationTarget?.id;
		const translation = translations.find(item => item.language === target)?.path || record?.ch_path || translations[0]?.path;
		const values = __recto_reader_outline.buildPaperNoteTemplateValues(record, {
			outline,
			pdf_link: link(record?.pdf_path),
			source_link: link(record?.source_path),
			translation_link: link(translation),
			summary_link: link(record?.summary_path),
		});
		return __recto_reader_outline.renderPaperNoteTemplate(template, values, { appendOutline });
	},

	async openPaperNote(recordId, style = this.getPaperNoteStyle(), options = {}) {
		// One creation/open per in-flight click sequence, shared across Hub views.
		this.paperNotePromises ||= new Map();
		if (this.paperNotePromises.has(recordId)) return this.paperNotePromises.get(recordId);
		const work = (async () => {
			const vault = this.app.vault;
			let path = this.getPaperNotePath(recordId);
			let file = vault.getAbstractFileByPath(path);
			let created = false;
			if (!file) {
				await this.withTaskResources({ recordId }, async operation => {
					if (this.settings.paperReimport?.recordId === recordId) throw new Error(__recto_ui_i18n.rectoUiText("reimport.taskRunning"));
					path = this.getPaperNotePath(recordId);
					file = vault.getAbstractFileByPath(path);
					if (file) return;
					const outline = style === "outline" ? await this.readPaperNoteOutline(recordId) : null;
					if (outline && !outline.content) throw new Error(outline.description);
					const content = await this.buildPaperNoteContent(recordId, path, outline?.content || "", !!outline);
					this.throwIfUnloaded(operation);
					await this.ensureFolder(this.getPaperSubFolder(this.folderMap[recordId].stem));
					this.throwIfUnloaded(operation);
					// Recheck after I/O; create never modifies an existing note, including an empty one.
					file = vault.getAbstractFileByPath(path);
					if (!file) {
						try { file = await vault.create(path, content); created = true; }
						catch (error) { file = vault.getAbstractFileByPath(path); if (!(file instanceof __recto_runtime.obsidian.TFile)) throw error; }
					}
				}, { independent: true });
			}
			if (!(file instanceof __recto_runtime.obsidian.TFile)) throw new Error(__recto_ui_i18n.rectoUiText("hub.fileMissing"));
			const leaf = await this.openRectoFile(file, created ? { state: { mode: "source" } } : {}, { split: !!options.split });
			if (created) leaf.view?.editor?.focus();
			return { file, created, leaf };
		})();
		this.paperNotePromises.set(recordId, work);
		try { return await work; }
		finally { this.paperNotePromises.delete(recordId); this.refreshHubViews({ paperNotes: true }); }
	},

	hasConvertedOutput(recordId) {
		const info = this.folderMap && this.folderMap[recordId];
		if (!info || !info.stem) return false;
		const paperDir = this.app.vault.getAbstractFileByPath(this.getPaperSubFolder(info.stem));
		if (!paperDir || !paperDir.children) return false;
		return !!this.findOriginalMarkdownInPaperFolder(paperDir);
	},

	// 返回真正写到的路径——文件名可能被顺延过，界面上不能再照着写死的那个名字提示。
	async writeConvertLog(log) {
		this.throwIfUnloaded();
		const content = `${__recto_ui_brand.RECTO_CONVERT_LOG_MARKER}\n\n` + "```\n" + log.map(line => {
			const safe = __recto_diagnostics.sanitizeLogText(line).trim();
			if (!safe) return "";
			return __recto_diagnostics.getUserFacingErrorMessage(safe, "处理阶段未完成；详细诊断信息已隐藏。");
		}).join("\n") + "\n```";
		// 文件名是写死的，而用户完全可能已经有一篇同名笔记——原来直接 modify 就把它整篇冲掉了
		// （§5：绝不覆盖用户自己的文件）。**只覆盖开头带标记的那份**，也就是我们上一次写的；
		// 撞上别人的就往后顺延一个名字。顺延到头就抛，调用方两处都接着并如实报「日志未能保存」。
		for (let seq = 0; seq < 20; seq++) {
			const path = seq === 0 ? `${__recto_ui_brand.RECTO_CONVERT_LOG_BASENAME}.md` : `${__recto_ui_brand.RECTO_CONVERT_LOG_BASENAME}-${seq}.md`;
			const existing = this.app.vault.getAbstractFileByPath(path);
			if (!existing) {
				await this.app.vault.create(path, content);
				return path;
			}
			// 同名的是文件夹：绕开，不去读也不去写。
			if (existing.children) continue;
			const current = await this.app.vault.read(existing).catch(() => "");
			if (!String(current).startsWith(__recto_ui_brand.RECTO_CONVERT_LOG_MARKER)) continue;
			await this.app.vault.modify(existing, content);
			return path;
		}
		throw new Error("转换日志的文件名已被占用，请先删除或改名 vault 根目录下的 recto-convert-log*.md");
	},
};


module.exports = methods;