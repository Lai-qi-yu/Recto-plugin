"use strict";

// Backend task creation, result writeback, batch queue, translation

// Extracted from RectoPlugin methods in main.js lines 25287-27340.

const __recto_backend_model = require("../backend/model.js");
const __recto_backend_tasks = require("../backend/tasks.js");
const __recto_diagnostics = require("../diagnostics.js");
const __recto_document_alignment = require("../document/alignment.js");
const __recto_document_markdown = require("../document/markdown.js");
const __recto_document_metadata = require("../document/metadata.js");
const __recto_hub_model = require("../hub/model.js");
const __recto_hub_progress = require("../hub/progress.js");
const __recto_library_external = require("../library/external.js");
const __recto_library_naming = require("../library/naming.js");
const __recto_library_paths = require("../library/paths.js");
const __recto_net_http = require("../net/http.js");
const __recto_reader_compare = require("../reader/compare.js");
const __recto_reader_outline = require("../reader/outline.js");
const __recto_runtime = require("../runtime.js");
const __recto_settings_defaults = require("../settings/defaults.js");
const __recto_sleep = require("../sleep.js");
const __recto_tasks_ui = require("../tasks/ui.js");
const __recto_translation_validation = require("../translation/validation.js");
const __recto_ui_i18n = require("../ui/i18n.js");
const __recto_utils = require("../utils.js");
const __recto_zotero_metadata = require("../zotero/metadata.js");

const methods = {

	// ═══════════════════════════════════════════════════════════════
	// Batch conversion
	// ═══════════════════════════════════════════════════════════════

	// 要不要译文只由任务自带的意图决定：Hub 的「转换」传 false、「翻译」传 true，两个入口都写死。
	// T82-D-R 删掉了设置页那个「转换后自动翻译」开关——它的兜底分支从来就走不到，
	// 开着不会自动翻译、关着也照样能翻译，摆在页面上只是骗人。
	// T81-S 之后这个判定不决定 requestedOutputs，只决定转换完成后要不要再跑一次译文任务。
	wantsTranslationForTask(task) {
		return !!(task && task.requestTranslation === true);
	},

	// T81-S：转换端点不再接受 translation，发过去会被后端明确拒绝。译文是独立任务。
	// T87-4-A：新转换只请求原文；旧客户端、旧在途转换摘要由后端按旧快照兼容。
	getBackendRequestedOutputs(task = null) {
		return ["markdown"];
	},

	// T83-N：总开关只映射到一个受限的 profile id，插件永远不提交规则列表或 AI 参数——
	// 规则白名单与版本全在后端，客户端只能点名一个已注册的 profile。
	shouldUseEnhancedPostprocess() {
		return this.settings.enhancedPostprocess !== false;
	},

	getBackendPostprocessProfile() {
		return this.shouldUseEnhancedPostprocess() ? __recto_backend_model.RECTO_POSTPROCESS_PROFILE_STANDARD : __recto_backend_model.RECTO_POSTPROCESS_PROFILE_BASIC;
	},

	// 任务自带的选择优先于当前设置：重启恢复出来的任务必须按**当初提交时**的 profile 写回，
	// 否则用户中途改了开关，恢复的那一篇就会跟后端固化的 profile 对不上。
	getTaskPostprocessProfile(task) {
		const declared = task && task.postprocessProfile;
		return declared === __recto_backend_model.RECTO_POSTPROCESS_PROFILE_BASIC || declared === __recto_backend_model.RECTO_POSTPROCESS_PROFILE_STANDARD
			? declared
			: this.getBackendPostprocessProfile();
	},

	// 只用来给后端一个「大概多大」的提示；真实页数由后端自己数，客户端估的页数不参与计费。
	estimateBackendTaskPages(task) {
		const size = Number(task && task.fileSize) || 0;
		if (size <= 0) return 1;
		return Math.max(1, Math.min(50, Math.ceil(size / (5 * 1024 * 1024))));
	},

	getOrCreateRectoDocumentId(task) {
		const recordId = task && (task.recordId || task.folder || task.name);
		const existing = recordId && this.folderMap && this.folderMap[recordId];
		const documentId = __recto_document_metadata.normalizeRectoUuid((task && task.documentId) || (existing && existing.documentId)) || __recto_document_metadata.createRectoDocumentId();
		if (task && typeof task === "object") task.documentId = documentId;
		return documentId;
	},

	async createBackendHostedTask(task, operation = this.operationScope?.getStore()) {
		return await this.withTaskResources(task, operation => this.createBackendHostedTaskUnlocked(task, operation), { operation });
	},

	async createBackendHostedTaskUnlocked(task, operation = this.operationScope?.getStore()) {
		if (task.namingVersion === 1) {
			const external = __recto_library_external.isRectoExternalTask(task);
			const legacy = __recto_utils.sanitizeStem(task.zoteroTitle || String(task.name || "paper").replace(/\.pdf$/i, ""));
			// T124：库内论文没有 stem 时按命名规则定；有 stem（建档时已定）一律沿用。
			const naming = task.stem || external ? null : this.getPaperStemRequest(task, legacy);
			const desired = task.stem || (naming ? naming.desiredStem : legacy);
			if (!task.localIntentId) task.stem = external ? this.allocateExternalTaskStem(task, desired, { operation }) : this.allocateUniquePaperStem(desired, task.recordId, undefined, { operation, candidates: naming?.candidates });
			task.sourcePath = __recto_document_metadata.documentArtifactPath(this.resolveTaskPaperFolder(task, task.stem), task.stem, "src");
			if (this.app.vault.getAbstractFileByPath(task.sourcePath)) throw new Error(__recto_document_metadata.documentLanguageText("原文路径已存在，未提交转换。", "The source path already exists. Conversion was not submitted."));
		}
		await this.saveBackendTaskPreferences(operation);
		const documentId = this.getOrCreateRectoDocumentId(task);
		return await this.sendBackendTaskCreation(task, "/api/v1/tasks", {
			method: "POST",
			body: {
				...(task.languageContract ? { languageContract: task.languageContract } : {}),
				estimatedPages: this.estimateBackendTaskPages(task),
				codeSnapshots: 1,
				sourceMarkdownLists: 1,
				requestedOutputs: this.getBackendRequestedOutputs(task),
				postprocessProfile: this.getTaskPostprocessProfile(task),
				sourceName: task.name || task.recordId || "paper.pdf",
				documentId,
			},
			timeout: 30000,
		}, undefined, operation);
	},

	async uploadBackendTaskPdf(taskId, task, operation = this.operationScope?.getStore()) {
		this.publishTaskWorkflow(task, { phase: "upload", leg: "conversion" });
		if (!task || !task.path) throw new Error("Backend hosted task requires a local PDF path for upload");
		const sourcePath = String(task.path);
		const stat = await __recto_runtime.fs.promises.stat(sourcePath).catch(() => null);
		if (!stat || !stat.isFile()) throw Object.assign(new Error("Selected PDF is not readable"), { code: "PDF_INPUT_UNAVAILABLE" });
		if (__recto_runtime.nodePath.extname(sourcePath).toLowerCase() !== ".pdf") throw new Error("Only PDF files can be uploaded to Recto backend");
		if (stat.size > __recto_net_http.PDF_MAX_BYTES) throw new Error("PDF exceeds the 50 MB upload limit");
		const fileData = await __recto_runtime.fs.promises.readFile(sourcePath);
		this.throwIfUnloaded(operation);
		if (task.localInputHash && __recto_runtime.crypto.createHash("sha256").update(fileData).digest("hex") !== task.localInputHash) throw new Error(__recto_ui_i18n.rectoUiText("queue.sourceChanged", { name: task.name || task.recordId }));
		return await this.backendMultipartRequest(`/api/v1/tasks/${encodeURIComponent(taskId)}/upload`, [{
			name: "pdf",
			filename: task.name || __recto_runtime.nodePath.basename(sourcePath) || "paper.pdf",
			contentType: "application/pdf",
			data: fileData,
		}], {
			timeout: 120000,
			maxBytes: 1024 * 1024,
		}, operation);
	},

	// T81-S：译文任务只上传 Sidecar；T87-4-A 起库内翻译可同时请求摘要。
	// 建任务时后端还不知道待译字符数，所以额度是在 sidecar 上传解析完之后才冻结的。
	async createBackendTranslationTask(task, replacesTaskId, operation = this.operationScope?.getStore()) {
		await this.saveBackendTaskPreferences(operation);
		// T84-S：翻译任意 Markdown 的文档身份是提交时现生成的，不走论文对象那套
		// （`getOrCreateRectoDocumentId` 认的是 folderMap 里的论文，用户的剪藏不在里面）。
		const documentId = __recto_document_alignment.isRectoMarkdownTranslationTask(task)
			? task.markdownDocumentId
			: this.getOrCreateRectoDocumentId(task);
		return await this.sendBackendTaskCreation(task, "/api/v1/tasks/translation", {
			method: "POST",
			body: {
				sourceMarkdownLists: 1,
				...(task.languageContract ? { languageContract: task.languageContract } : {}),
				sourceName: task.name || task.recordId || "paper.pdf",
				documentId,
				...(task.requestSummary === true ? {
					requestedOutputs: ["translation", "summary"],
					summaryLanguage: task.summaryLanguage,
					summaryDepth: task.summaryDepth,
				} : {}),
			},
			timeout: 30000,
		}, replacesTaskId, operation);
	},

	async saveBackendTaskPreferences(operation = this.operationScope?.getStore()) {
		try { await this.saveBackendPreferences({ timeout: 30000 }, operation); }
		catch (error) { error.taskCreationState = "not-sent"; throw error; }
	},

	async sendBackendTaskCreation(task, route, options, replacesTaskId, operation = this.operationScope?.getStore()) {
		let sent = false, barrierSaved = false, restore;
		try {
			__recto_net_http.resolveRectoHostNetwork();
			this.throwIfUnloaded(operation);
			// Persist BEFORE the POST: a crash or lost response must never replay creation.
			if (task.localIntentId || replacesTaskId) await this.save(() => {
				this.throwIfUnloaded(operation);
				const previous = this.pendingBackendTasks || [], intents = this.localTaskIntents || [];
				this.pendingBackendTasks = previous.map(entry => entry.taskId === replacesTaskId
					? { ...entry, blocked: true, lastFailure: __recto_ui_i18n.rectoUiText("error.creationUnknown") } : entry);
				const applied = this.pendingBackendTasks;
				this.localTaskIntents = intents.map(item => item.id === task.localIntentId ? { ...item, failure: "creation" } : item);
				const appliedIntent = this.localTaskIntents.find(item => item.id === task.localIntentId);
				restore = () => {
					this.pendingBackendTasks = __recto_backend_tasks.rollbackPendingBackendTaskChanges(this.pendingBackendTasks, previous, applied, [replacesTaskId]);
					this.localTaskIntents = this.localTaskIntents.map(item => item === appliedIntent ? intents.find(before => before.id === item.id) : item);
				};
				return restore;
			});
			barrierSaved = !!restore;
			this.throwIfUnloaded(operation);
			sent = true;
			return await this.backendRequest(route, options, operation);
		} catch (error) {
			// Explicit client rejection is safe to retry; a timeout/5xx can hide a created task.
			const rejected = [400, 401, 403, 404, 409, 413, 422, 429].includes(error.httpStatus);
			error.taskCreationState = sent && !rejected ? "uncertain" : "not-sent";
			if (error.taskCreationState === "uncertain") error.rectoUiKey = "error.creationUnknown";
			else if (barrierSaved) await this.save(() => {
				const pending = this.pendingBackendTasks, intents = this.localTaskIntents;
				restore();
				return () => { this.pendingBackendTasks = pending; this.localTaskIntents = intents; };
			});
			throw error;
		}
	},

	checkHostNetworkCapability() {
		try { __recto_net_http.resolveRectoHostNetwork(); return true; }
		catch (error) {
			if (!this.hostNetworkWarningShown) {
				this.hostNetworkWarningShown = true;
				__recto_ui_i18n.showRectoNotice(__recto_diagnostics.getUserFacingErrorMessage(error), { tone: "error" });
			}
			return false;
		}
	},

	// 走 multipart 而不是 JSON body：真实 sidecar 有几 MB，后端的 JSON 体上限只有 100 KB。
	async uploadBackendTaskSidecar(taskId, sidecarText, operation = this.operationScope?.getStore()) {
		const entry = this.pendingBackendTasks?.find(item => item.taskId === taskId);
		if (entry) this.publishTaskWorkflow(entry.task, { phase: "upload", leg: "translation" });
		const data = Buffer.from(String(sidecarText), "utf8");
		if (!data.length) throw new Error("本地 Sidecar 为空，无法提交译文任务");
		if (data.length > __recto_backend_model.RECTO_SIDECAR_MAX_BYTES) throw new Error("本地 Sidecar 超过 24 MB 上限，无法提交译文任务");
		return await this.backendMultipartRequest(`/api/v1/tasks/${encodeURIComponent(taskId)}/sidecar`, [{
			name: "sidecar",
			filename: __recto_backend_model.RECTO_SIDECAR_FILE,
			contentType: "application/json",
			data,
		}], {
			timeout: 120000,
			maxBytes: 1024 * 1024,
		}, operation);
	},

	/**
	 * T84-S 入口：翻译当前打开的 Markdown。三个调用场景走的是同一段代码——用户自己的剪藏、
	 * T84 库外转换产出的 `en-*.md` 事后补译、Sidecar 降级的老论文补译。
	 */
	async translateActiveMarkdownFromCommand() {
		return await this.withOperationContext("translateActiveMarkdownFromCommand", op => { op.intakeOnly = true; return this.translateActiveMarkdownFromCommandScoped(); });
	},

	async translateActiveMarkdownFromCommandScoped() {
		if (!(await this.ensureCloudProcessingConsent({ interactive: true }))) {
			await this.diagnosticExit("CLOUD_CONSENT_DECLINED", "cancelled");

			return;
		}
		await this.ensureDocumentLanguageCapabilities();
		const file = this.app.workspace.getActiveFile();
		if (!file || !/\.md$/i.test(String(file.path || ""))) { await this.diagnosticExit("MARKDOWN_NOT_SELECTED", "skipped");
			__recto_ui_i18n.showRectoNotice(__recto_ui_i18n.rectoUiText("markdown.openFirst"), { tone: "attention" });
			return;
		}
		const translationTarget = this.applyProviderTranslationTarget(this.operationScope?.getStore()?.translationTarget || this.settings.documentLanguages.translationTarget);
		if (!translationTarget) { await this.diagnosticExit("PROVIDER_CONFIG_INVALID", "blocked"); return; }
		const target = __recto_document_alignment.resolveRectoMarkdownTranslationTarget(file.path, translationTarget);
		if (!target) { await this.diagnosticExit("INVALID_TRANSLATION_SOURCE", "blocked");
			__recto_ui_i18n.showRectoNotice(__recto_ui_i18n.rectoUiText("markdown.invalidSource"), { tone: "attention" });
			return;
		}
		let markdown = "";
		try {
			markdown = await this.app.vault.read(file);
		} catch (error) {
			await this.captureOperationDiagnostic({ code: "MARKDOWN_READ_FAILED", outcome: "failed", error });
			await this.diagnosticExit("MARKDOWN_READ_FAILED", "failed");
			__recto_ui_i18n.showRectoNotice(__recto_ui_i18n.rectoUiText("markdown.readFailed", { error: __recto_diagnostics.getUserFacingErrorMessage(error) }), { tone: "error" });
			return;
		}
		// 中文源不提供翻译，判据与后端在冻结之前那道复判同源（不变量 11）。这里先拦一次，
		// 免得用户等到扣费那一步才被拒。
		if (!this.settings.documentLanguages && __recto_reader_outline.detectMarkdownLanguage(markdown, this.settings.translationChineseThreshold) === "zh") {
			await this.diagnosticExit("SAME_TARGET_LANGUAGE", "blocked");
			__recto_ui_i18n.showRectoNotice(__recto_ui_i18n.rectoUiText("markdown.alreadyChinese"), { tone: "attention" });
			return;
		}
		const estimate = __recto_document_alignment.estimateRectoMarkdownTranslationPages(markdown);
		if (!estimate.pages) { await this.diagnosticExit("NO_TRANSLATABLE_CONTENT", "skipped");
			__recto_ui_i18n.showRectoNotice(__recto_ui_i18n.rectoUiText("markdown.empty"), { tone: "attention" });
			return;
		}
		await this.captureOperationDiagnostic({ code: "DOCUMENT_MEASURED", metrics: { pages: estimate.pages, characters: markdown.length } });
		const quote = __recto_document_alignment.describeTranslationQuote(this.settings, estimate.pages);
		if (this.translationUsesRectoCredits() && quote.active && quote.shortfall > 0) {
			await this.diagnosticExit("INSUFFICIENT_CREDITS", "blocked", { neededPages: estimate.pages, availablePages: quote.available, shortfallPages: quote.shortfall });
			__recto_ui_i18n.showRectoNotice(__recto_ui_i18n.rectoUiText("notice.credits", { needed: __recto_backend_tasks.formatTranslationPages(estimate.pages), available: __recto_backend_tasks.formatTranslationPages(quote.available) }), { tone: "attention" });
			this.openAccountModal();
			return;
		}
		if (this.app.vault.getAbstractFileByPath(target.targetPath)) {
			if (this.settings.documentLanguages) { await this.diagnosticExit("TARGET_ALREADY_EXISTS", "skipped"); __recto_ui_i18n.showRectoNotice(__recto_document_metadata.documentLanguageText("目标译文已存在，已保留原文件。", "The target translation already exists and was preserved."), { tone: "attention" }); return; }
			const replace = await this.openDecision(() => ({
				title: __recto_ui_i18n.rectoUiText("markdown.replaceTitle"),
				intro: __recto_ui_i18n.rectoUiText("markdown.replaceIntro", { path: target.targetPath }),
				details: [__recto_ui_i18n.rectoUiText("markdown.pageEstimate", { count: estimate.pages }), __recto_ui_i18n.rectoUiText("markdown.sourceSafe")],
				actions: [
					{ label: __recto_ui_i18n.rectoUiText("dialog.cancel"), value: false },
					{ label: __recto_ui_i18n.rectoUiText("markdown.retranslate"), value: true, cta: true },
				],
			}));
			if (!replace) { await this.diagnosticExit("USER_CANCELLED", "cancelled"); return; }
		}
		const writeAnchors = this.operationScope?.getStore()?.processingChoices.markdownWriteAnchors ?? (this.settings.markdownTranslationWriteAnchors === true);
		// 单篇零确认是 T84-F 的既有决定，所以量级用 Notice 说而不是再弹一次窗——但**必须说**：
		// 额度是按字符扣的，用户事先看不见量级就等于蒙着眼花钱。
		this.operationScope.getStore().notificationQuote = estimate.pages;
		await this.runBackendBatchWithTasks([{
			namingVersion: 1,
			name: file.name,
			// 没有它就没有重复提交防护（守卫的键就是 recordId），连点两次命令会扣两次费。
			recordId: __recto_document_alignment.buildRectoMarkdownRecordId(file.path),
			stem: target.stem,
			translateOnly: true,
			languageContract: { version: 1, namingVersion: 1, target: translationTarget, unifiedOutput: true },
			markdownPath: file.path,
			markdownDocumentId: __recto_document_metadata.createRectoDocumentId(),
			translationQuotePages: estimate.pages,
			// 提交那一刻的选择随任务走，与 postprocessProfile 同理：用户中途改设置，
			// 重启恢复的那一篇也不会突然往原文里补写一批当时没答应的锚点。
			markdownWriteAnchors: writeAnchors,
		}]);
		// 对照定位与原文标记的说明保留在设置项。
	},

	/**
	 * T84-S：把用户的 Markdown 现场合成一份无页 Sidecar 交给翻译链路。
	 *
	 * **不落盘**——用户自己的文件夹里不该凭空多出一个 `recto/` 目录（本条的产品前提是「默认
	 * 不改用户原文」）。每次提交现生成 sourceRevisionId：一次翻译就是一个新修订，语义正确，
	 * 也省掉一个要持久化的字段。写回时不重新合成，靠 `markdownDocumentId` 做身份校验。
	 */
	async buildMarkdownTranslationSidecarText(task, options = {}, operation = this.operationScope?.getStore()) {
		const adapter = this.app.vault.adapter;
		const path = __recto_runtime.obsidian.normalizePath(String(task.markdownPath || ""));
		if (!adapter || typeof adapter.read !== "function" || typeof adapter.exists !== "function") {
			throw new Error("当前 Obsidian 文件适配器不支持读取文档");
		}
		if (!path || !(await adapter.exists(path))) throw new Error("要翻译的文档已不在原来的位置");
		const markdown = await adapter.read(path);
		this.throwIfUnloaded(operation);
		if (task.localInputHash && __recto_document_metadata.documentContentHash(markdown) !== task.localInputHash) throw new Error(__recto_ui_i18n.rectoUiText("queue.sourceChanged", { name: task.name || task.recordId }));
		if (task.namingVersion === 1) {
			const prior = this.settings.documentArtifacts?.[path];
			if (prior && prior.sourceContentHash === __recto_document_metadata.documentContentHash(markdown)) {
				task.markdownDocumentId = prior.documentId;
				task.sourceRevisionId = prior.sourceRevisionId;
			}
		}
		const built = __recto_document_markdown.buildRectoSidecarFromMarkdown(markdown, {
			documentId: task.markdownDocumentId,
			sourceRevisionId: task.sourceRevisionId || (task.sourceRevisionId = __recto_document_metadata.createRectoDocumentId()),
			writeAnchors: task.markdownWriteAnchors === true,
		});
		// 空文档在本地就拦住，不要送到后端才吃一个「没有可翻译内容」的 400。
		if (!built.blockCount) throw new Error("这份文档没有可翻译的内容");
		__recto_document_markdown.validateRectoSidecar(built.sidecar);

		// 开了锚点就**在提交前**把 `^rc-` 写进原文——那一刻行号计划还在手上，不必事后重新切块。
		// 翻译失败也不回滚：锚点在阅读视图与实时预览里都隐藏，留着无害，重试时也不会叠第二个。
		if (task.markdownWriteAnchors === true && options.readOnly !== true) {
			const anchored = __recto_document_markdown.buildRectoAnchoredMarkdown(markdown, built.anchorPlan);
			const file = anchored.changed ? this.app.vault.getAbstractFileByPath(path) : null;
			if (file) await this.app.vault.modify(file, anchored.markdown);
		}
		return JSON.stringify(built.sidecar);
	},

	// 已转换论文的 sidecar 就在它自己的论文文件夹里；读不到就说明这篇没法只翻译。
	// T84：库外任务的目录不在 baseFolder 下，所以要把 task 一起传进来走同一个落点口径。
	async readLocalPaperSidecarText(stem, task = null, operation = this.operationScope?.getStore()) {
		const adapter = this.app.vault.adapter;
		if (!adapter || typeof adapter.read !== "function" || typeof adapter.exists !== "function") {
			throw new Error("当前 Obsidian 文件适配器不支持读取 Sidecar");
		}
		const subFolder = this.resolveTaskPaperFolder(task, stem);
		const sidecarPath = __recto_runtime.obsidian.normalizePath(`${subFolder}/${__recto_backend_model.RECTO_METADATA_DIRECTORY}/${__recto_backend_model.RECTO_SIDECAR_FILE}`);
		if (!(await adapter.exists(sidecarPath))) {
			throw Object.assign(new Error("这篇论文没有本地 Sidecar（当初转换时 Sidecar 降级了），无法单独翻译"), { code: "SIDECAR_MISSING" });
		}
		return await adapter.read(sidecarPath);
	},

	async runBackendRealTask(taskId, operation = this.operationScope?.getStore()) {
		return await this.backendRequest(`/api/v1/tasks/${encodeURIComponent(taskId)}/submit`, {
			method: "POST",
			timeout: 30000,
		}, operation);
	},

	async retryBackendTask(taskId, options = {}) {
		const cleanTaskId = String(taskId || "").trim();
		if (!cleanTaskId) throw new Error("没有可重试的论文结果");
		return await this.backendRequest(`/api/v1/tasks/${encodeURIComponent(cleanTaskId)}/retry`, {
			method: "POST",
			timeout: options.timeout || 30000,
			signal: options.signal,
		});
	},

	// Hub 队列条每行的「重试」直接调这里；内部 id 永不要求用户输入。
	async retryPendingBackendTaskById(taskId) {
		return await this.withOperationContext("retryPendingBackendTaskById", () => this.retryPendingBackendTaskByIdScoped(taskId));
	},

	async retryPendingBackendTaskByIdScoped(taskId) {
		const pending = Array.isArray(this.pendingBackendTasks) ? this.pendingBackendTasks : [];
		const existing = pending.find(entry => entry && entry.taskId === String(taskId || "").trim());
		if (!existing) {
			__recto_ui_i18n.showRectoNotice(__recto_ui_i18n.rectoUiText("task.retryMissing"), { tone: "attention" });
			return null;
		}
		const operation = this.beginOperation("重试论文结果");
		if (!operation) return null;
		try {
			const result = await this.retryBackendTask(existing.taskId, { signal: operation.controller.signal });
			await this.persistPendingBackendTask(existing.taskId, existing.task, (result && result.status) || "retrying");

			return result;
		} catch (error) {
			__recto_ui_i18n.setRectoInlineFeedback(this, "recovery", __recto_diagnostics.getUserFacingErrorMessage(error, __recto_ui_i18n.rectoUiText("task.retryFailed")));
			return null;
		} finally {
			this.finishOperation(operation);
		}
	},

	async rememberBackendTaskStatus(taskId, remote) {
		this.observeBackendWorkflow(taskId, remote || {});
		const stage = __recto_backend_tasks.normalizeBackendProcessingStage(remote?.processingStage);
		const workflowStage = __recto_backend_tasks.normalizeTaskWorkflowStage(remote?.workflowStage);
		const current = this.pendingBackendTasks?.find(item => item.taskId === taskId);
		if (!current || !remote?.status || (current.status === remote.status && (current.processingStage || "") === stage && (current.workflowStage || "") === workflowStage)) return;
		await this.save(() => {
			const entry = this.pendingBackendTasks?.find(item => item.taskId === taskId);
			if (!entry) return;
			const previous = { status: entry.status, processingStage: entry.processingStage, workflowStage: entry.workflowStage };
			entry.status = String(remote.status);
			entry.processingStage = stage;
			entry.workflowStage = workflowStage;
			return () => Object.assign(entry, previous);
		});
		this.notifyTaskQueueChanged();
	},

	async pollBackendTaskStatus(taskId, modal, options = {}, operation = this.operationScope?.getStore()) {
		const finalStatuses = new Set(["ready", "failed", "canceled", "expired"]);
		const waitMs = Math.min(__recto_diagnostics.getPollIntervalMs(this.settings), 5000);
		const maxTransientErrors = 8;
		let transientErrors = 0;
		let lastTask = { taskId, status: "submitted" };
		const defer = async (queryUnavailable = false) => {
			if (queryUnavailable) this.deferLocalTaskQueueForNetwork(operation);
			await this.diagnosticExit("CLOUD_TASK_PENDING", "stage");
			return { ...lastTask, taskId, pending: true, queryUnavailable };
		};
		for (let attempt = 1; attempt <= 120; attempt++) {
			this.throwIfUnloaded(operation);
			let task;
			try {
				task = await this.backendRequest(`/api/v1/tasks/${encodeURIComponent(taskId)}`, {
					timeout: 30000,
				}, operation);
			} catch (error) {
				// 用户取消立即上抛；网络/超时/5xx 等瞬时错误不放弃在途（且可能已扣费）的任务——
				// 退避重试若干次，避免一次轮询卡顿就丢弃后端仍在处理、即将 READY 的任务。
				if (__recto_diagnostics.isCancellationError(error, this.getActiveSignal(operation))) throw error;
				if (!__recto_diagnostics.isRetryableBackendRequestError(error)) throw error;
				transientErrors += 1;
				const entry = this.pendingBackendTasks?.find(item => item.taskId === taskId);
				if (entry) this.publishTaskWorkflow(entry.task, { retrying: true });
				modal?.setRetrying?.(true);
				if (modal) modal.log(`状态检查暂时未完成（${transientErrors}/${maxTransientErrors}）：${__recto_diagnostics.getUserFacingErrorMessage(error, "网络连接不稳定，请稍后重试。")}`);
				if (transientErrors >= maxTransientErrors) return await defer(true);
				await __recto_sleep.sleep(waitMs, this.getActiveSignal(operation));
				continue;
			}
			transientErrors = 0;
			modal?.setRetrying?.(false);
			lastTask = task;
			await this.rememberBackendTaskStatus(taskId, task);
			if (modal) modal.log(`处理状态：${__recto_hub_progress.BATCH_PHASE_LABELS[__recto_backend_tasks.resolveBackendProcessingStage(task.status, task.processingStage) || __recto_hub_progress.BACKEND_STATUS_PHASES[String(task.status || "").toLowerCase()]] || "进行中"}`);
			// 后端阶段与可选子进度（解析页数 / 翻译批次）驱动进度条。progress 字段只放在后端内存里，
			// 重启或多实例时会缺——解析缺页数时仅报阶段，不画估算百分比。
			// modal 是可选协作者（恢复写回时传 null），方法也按可选处理。
			if (modal && typeof modal.setBackendPhase === "function") modal.setBackendPhase(task.status, task.progress, task.processingStage, task.workflowStage);
			if (task.status === "ready") return task;
			if (finalStatuses.has(task.status)) {
				if (options.returnTerminalStatus) return task;
				const error = new Error(`Backend task ended as ${task.status}`);
				error.code = "RECTO_REMOTE_TASK_FAILED";
				const publicError = __recto_diagnostics.normalizeBackendPublicError(task.safeErrorCode || "TASK_PROCESSING_FAILED", task.safeErrorParams);
				error.backendErrorCode = publicError ? publicError.code : "UNKNOWN";
				error.backendErrorParams = publicError ? publicError.params : {};
				throw error;
			}
			await __recto_sleep.sleep(waitMs, this.getActiveSignal(operation));
		}
		return await defer();
	},

	async requestBackendTaskResult(taskId, options = {}, operation = this.operationScope?.getStore()) {
		try {
			return await this.backendRequest(`/api/v1/tasks/${encodeURIComponent(taskId)}/result`, {
				timeout: options.timeout || 30000,
				maxBytes: 128 * 1024 * 1024,
				headers: { "Accept-Encoding": "gzip" },
				decompressResponse: true,
				signal: options.signal,
			}, operation);
		} catch (error) {
			if (error?.code === "RESPONSE_TOO_LARGE") {
				error.rectoUiKey = "error.resultTooLarge";
				// The same payload cannot shrink on retry. Stop every automatic path,
				// including after restart, while keeping the original receipt for recovery.
				await this.recordPendingBackendTaskFailure(taskId, error, operation);
			}
			throw error;
		}
	},

	async fetchBackendTaskResult(taskId, modal, options = {}, operation = this.operationScope?.getStore()) {
		const entry = this.pendingBackendTasks?.find(item => item.taskId === taskId);
		if (entry) this.publishTaskWorkflow(entry.task, { phase: "download", leg: entry.task.translateOnly ? "translation" : "conversion" });
		const maxAttempts = 3;
		const waitMs = Math.min(__recto_diagnostics.getPollIntervalMs(this.settings), 5000);
		const signal = options.signal || this.getActiveSignal(operation);
		for (let attempt = 1; attempt <= maxAttempts; attempt++) {
			if (this.isUnloading || (signal && signal.aborted)) throw new Error("任务已取消");
			try {
				return await this.requestBackendTaskResult(taskId, { timeout: 120000, signal }, operation);
			} catch (error) {
				if (__recto_diagnostics.isCancellationError(error, signal)) throw error;
				if (!__recto_diagnostics.isRetryableBackendRequestError(error) || attempt >= maxAttempts) throw error;
				if (modal) modal.log(`结果领取暂时未完成，准备重试（${attempt}/${maxAttempts}）：${__recto_diagnostics.getUserFacingErrorMessage(error, "网络连接不稳定，请稍后重试。")}`);
				await __recto_sleep.sleep(waitMs, signal);
			}
		}
	},

	async acknowledgeBackendTaskResult(taskId, options = {}, operation = this.operationScope?.getStore()) {
		return await this.backendRequest(`/api/v1/tasks/${encodeURIComponent(taskId)}/result/ack`, {
			method: "POST",
			timeout: 30000,
			signal: options.signal,
		}, operation);
	},

	getBackendResourceSafeRelativePath(resource) {
		const raw = String((resource && resource.path) || "").replace(/\\/g, "/");
		if (!raw || raw.startsWith("/") || /^[A-Za-z]:/.test(raw)) return "";
		const segments = raw.split("/");
		if (segments.some(part => !part || part === "." || part === "..")) return "";
		return segments.join("/");
	},

	decodeBackendResultResources(result, log) {
		const writable = [];
		const seenPaths = new Set();
		const resources = result && Array.isArray(result.resources) ? result.resources : [];
		for (const resource of resources) {
			const relativePath = this.getBackendResourceSafeRelativePath(resource);
			if (!relativePath) {
				if (log) log("  ⚠ 已跳过一个无法安全保存的图片附件");
				continue;
			}
			if (seenPaths.has(relativePath)) {
				if (log) log("  ⚠ 已跳过一个重复的图片附件");
				continue;
			}
			seenPaths.add(relativePath);
			if (!resource.contentBase64) {
				if (log) log("  ⚠ 已跳过一个内容缺失的图片附件");
				continue;
			}
			const data = Buffer.from(String(resource.contentBase64), "base64");
			const expectedSize = Number(resource.sizeBytes);
			const expectedSha256 = String(resource.sha256 || "").trim().toLowerCase();
			if (!Number.isSafeInteger(expectedSize) || expectedSize < 0 || expectedSize !== data.length
				|| !/^[a-f0-9]{64}$/.test(expectedSha256)
				|| __recto_runtime.crypto.createHash("sha256").update(data).digest("hex") !== expectedSha256) {
				if (log) log("  ⚠ 已跳过一个未通过检查的图片附件");
				continue;
			}
			writable.push({ relativePath, data });
		}
		return writable;
	},

	async writeBackendSidecarBundle(subFolder, bundle, operation = this.operationScope?.getStore()) {
		const adapter = this.app.vault.adapter;
		if (!adapter || typeof adapter.mkdir !== "function" || typeof adapter.write !== "function" || typeof adapter.writeBinary !== "function"
			|| typeof adapter.exists !== "function" || typeof adapter.rename !== "function" || typeof adapter.remove !== "function") {
			throw new Error("当前 Obsidian 文件适配器不支持 Sidecar 原子写入");
		}
		const metadataDirectory = __recto_runtime.obsidian.normalizePath(`${subFolder}/${__recto_backend_model.RECTO_METADATA_DIRECTORY}`);
		const nonce = __recto_runtime.crypto.randomBytes(6).toString("hex");
		const sidecarPath = __recto_runtime.obsidian.normalizePath(`${metadataDirectory}/${__recto_backend_model.RECTO_SIDECAR_FILE}`);
		const evidencePath = __recto_runtime.obsidian.normalizePath(`${metadataDirectory}/${__recto_backend_model.RECTO_EVIDENCE_FILE}`);
		const sidecarTemp = `${sidecarPath}.tmp-${nonce}`;
		const evidenceTemp = `${evidencePath}.tmp-${nonce}`;
		const sidecarBackup = `${sidecarPath}.bak-${nonce}`;
		const evidenceBackup = `${evidencePath}.bak-${nonce}`;
		const state = {
			sidecarBackedUp: false,
			evidenceBackedUp: false,
			sidecarInstalled: false,
			evidenceInstalled: false,
		};
		const removeIfExists = async path => {
			if (await adapter.exists(path)) await adapter.remove(path);
		};
		const restoreBackup = async (backupPath, finalPath, backedUp) => {
			if (!backedUp || !(await adapter.exists(backupPath))) return;
			await removeIfExists(finalPath);
			await adapter.rename(backupPath, finalPath);
		};
		this.throwIfUnloaded(operation);
		await adapter.mkdir(metadataDirectory);
		try {
			this.throwIfUnloaded(operation);
			await adapter.write(sidecarTemp, bundle.sidecarText);
			this.throwIfUnloaded(operation);
			await adapter.writeBinary(evidenceTemp, __recto_utils.bufferToArrayBuffer(bundle.evidenceBuffer));
			if (await adapter.exists(sidecarPath)) {
				this.throwIfUnloaded(operation);
				await adapter.rename(sidecarPath, sidecarBackup);
				state.sidecarBackedUp = true;
			}
			if (await adapter.exists(evidencePath)) {
				this.throwIfUnloaded(operation);
				await adapter.rename(evidencePath, evidenceBackup);
				state.evidenceBackedUp = true;
			}
			this.throwIfUnloaded(operation);
			await adapter.rename(sidecarTemp, sidecarPath);
			state.sidecarInstalled = true;
			this.throwIfUnloaded(operation);
			await adapter.rename(evidenceTemp, evidencePath);
			state.evidenceInstalled = true;
		} catch (error) {
			const rollbackErrors = [];
			for (const rollback of [
				() => state.evidenceInstalled ? removeIfExists(evidencePath) : Promise.resolve(),
				() => state.sidecarInstalled ? removeIfExists(sidecarPath) : Promise.resolve(),
				() => restoreBackup(evidenceBackup, evidencePath, state.evidenceBackedUp),
				() => restoreBackup(sidecarBackup, sidecarPath, state.sidecarBackedUp),
				() => removeIfExists(evidenceTemp),
				() => removeIfExists(sidecarTemp),
			]) {
				try { await rollback(); }
				catch (rollbackError) { rollbackErrors.push(__recto_diagnostics.getSanitizedErrorMessage(rollbackError)); }
			}
			if (rollbackErrors.length) {
				throw new Error(`${__recto_diagnostics.getSanitizedErrorMessage(error)}；Sidecar 成对回滚失败: ${rollbackErrors.join("；")}`);
			}
			throw error;
		}
		await removeIfExists(sidecarBackup).catch(() => {});
		await removeIfExists(evidenceBackup).catch(() => {});
	},

	// T81-S：只翻译时证据快照不变，只有 sidecar 需要换一份，所以单写 sidecar，
	// 仍然走 temp → backup → rename，失败原样回滚，不留半份。
	async writeBackendSidecarText(subFolder, sidecarText, operation = this.operationScope?.getStore()) {
		const adapter = this.app.vault.adapter;
		if (!adapter || typeof adapter.mkdir !== "function" || typeof adapter.write !== "function"
			|| typeof adapter.exists !== "function" || typeof adapter.rename !== "function" || typeof adapter.remove !== "function") {
			throw new Error("当前 Obsidian 文件适配器不支持 Sidecar 原子写入");
		}
		const metadataDirectory = __recto_runtime.obsidian.normalizePath(`${subFolder}/${__recto_backend_model.RECTO_METADATA_DIRECTORY}`);
		const nonce = __recto_runtime.crypto.randomBytes(6).toString("hex");
		const sidecarPath = __recto_runtime.obsidian.normalizePath(`${metadataDirectory}/${__recto_backend_model.RECTO_SIDECAR_FILE}`);
		const sidecarTemp = `${sidecarPath}.tmp-${nonce}`;
		const sidecarBackup = `${sidecarPath}.bak-${nonce}`;
		const removeIfExists = async path => {
			if (await adapter.exists(path)) await adapter.remove(path);
		};
		let backedUp = false;
		let installed = false;
		this.throwIfUnloaded(operation);
		await adapter.mkdir(metadataDirectory);
		try {
			this.throwIfUnloaded(operation);
			await adapter.write(sidecarTemp, sidecarText);
			if (await adapter.exists(sidecarPath)) {
				this.throwIfUnloaded(operation);
				await adapter.rename(sidecarPath, sidecarBackup);
				backedUp = true;
			}
			this.throwIfUnloaded(operation);
			await adapter.rename(sidecarTemp, sidecarPath);
			installed = true;
		} catch (error) {
			const rollbackErrors = [];
			for (const rollback of [
				() => installed ? removeIfExists(sidecarPath) : Promise.resolve(),
				async () => {
					if (!backedUp || !(await adapter.exists(sidecarBackup))) return;
					await removeIfExists(sidecarPath);
					await adapter.rename(sidecarBackup, sidecarPath);
				},
				() => removeIfExists(sidecarTemp),
			]) {
				try { await rollback(); }
				catch (rollbackError) { rollbackErrors.push(__recto_diagnostics.getSanitizedErrorMessage(rollbackError)); }
			}
			if (rollbackErrors.length) {
				throw new Error(`${__recto_diagnostics.getSanitizedErrorMessage(error)}；Sidecar 回滚失败: ${rollbackErrors.join("；")}`);
			}
			throw error;
		}
		await removeIfExists(sidecarBackup).catch(() => {});
	},

	/**
	 * T81-S：只翻译任务的写回。它只碰 ch-*.md 与 sidecar——正文、摘要、图片、证据快照
	 * 都是当初转换写好的，一律不动。T81-R 的底线照旧：译文必须逐块校验得过才写，
	 * 验不了就整段不写，绝不留一份验不了的译文。
	 */
	async writeBackendTranslationResult(task, stem, result, modal, operation = this.operationScope?.getStore()) {
		const log = message => { if (modal) modal.log(message); };
		const translationRaw = String((result && result.translationMarkdown) || "").trim();
		if (!translationRaw) throw new Error("译文任务没有返回译文，未写入本地论文库");
		const alignment = result && result.translationAlignment;
		if (!alignment) {
			const error = new Error("后端译文缺少块级对齐契约，未写入本地论文库");
			error.code = "RECTO_TRANSLATION_ALIGNMENT_INVALID";
			throw error;
		}
		if (!result.sidecar) throw new Error("译文任务没有返回更新后的 Sidecar，未写入本地论文库");
		if (task.namingVersion === 1) {
			const contract = result.metadata && result.metadata.languageContract;
			if (!contract || contract.version !== 1 || contract.namingVersion !== 1
				|| contract.source?.id !== task.languageContract.source?.id || contract.target?.id !== task.languageContract.target?.id
				|| contract.sourceEvidence !== task.languageContract.sourceEvidence
				|| contract.sourceRevisionId !== task.sourceRevisionId || contract.ocrLanguage !== task.languageContract.ocrLanguage
				|| alignment.language !== task.languageContract.target.id
				|| result.sidecar.sourceRevision?.id !== task.sourceRevisionId) throw new Error("Document language result contract mismatch");
			const source = this.app.vault.getAbstractFileByPath(task.sourcePath);
			if (!source || !this.rectoSourceMatchesHash(source.path, await this.app.vault.read(source), task.sourceContentHash)) throw new Error(__recto_document_metadata.documentLanguageText("原文已改变，译文未写入。", "The source changed; translation was not written."));
		}

		// T84-S：任意 Markdown 的任务本地没有 sidecar 文件可比对（合成的那份没落盘），改用提交
		// 时记下的 documentId 校验——**同样挡得住「把 A 篇的译文写进 B 篇」**，那才是这道门要守的。
		const markdownTask = __recto_document_alignment.isRectoMarkdownTranslationTask(task);
		const localSidecar = markdownTask ? null : JSON.parse(await this.readLocalPaperSidecarText(stem, task, operation));
		if (markdownTask) {
			const sameDocument = result.sidecar.document
				&& __recto_document_metadata.normalizeRectoUuid(result.sidecar.document.id)
				&& __recto_document_metadata.normalizeRectoUuid(result.sidecar.document.id) === __recto_document_metadata.normalizeRectoUuid(task.markdownDocumentId);
			if (!sameDocument) throw new Error("译文任务返回的文档身份与提交时不一致，未写入");
		} else {
			// 身份校验：绝不能把 A 篇的译文写进 B 篇。
			const sameDocument = result.sidecar.document && localSidecar.document
				&& result.sidecar.document.id === localSidecar.document.id;
			const sameRevision = result.sidecar.sourceRevision && localSidecar.sourceRevision
				&& result.sidecar.sourceRevision.id === localSidecar.sourceRevision.id;
			if (!sameDocument || !sameRevision) {
				throw new Error("译文任务返回的 Sidecar 与本地论文身份不一致，未写入本地论文库");
			}
		}

		__recto_document_markdown.validateRectoSidecar(result.sidecar);
		__recto_document_markdown.assertRectoPublicArtifactContract(alignment);
		__recto_document_markdown.assertRectoPublicArtifactContract(result.sidecar.translationAlignment);
		__recto_document_markdown.assertRectoPublicArtifactContract((result.sidecar.derivations || []).filter(item => item && item.kind === "translation" && item.language === alignment.language));
		const prepared = __recto_translation_validation.applyObsidianTranslationFormulaFallbacks(
			result.sidecar,
			alignment,
			translationRaw,
			// 合成 sidecar 没有 contentObject，也就没有公式快照可回退；给它一个空壳而不是 null。
			__recto_translation_validation.collectRectoFormulaSnapshotBlockIds(localSidecar || { blocks: [] })
		);
		__recto_translation_validation.validateRectoTranslationAlignment(prepared.sidecar, prepared.alignment, prepared.markdown);
		if (prepared.alignment.status === "degraded") log("  ⚠ 个别文段翻译失败或未通过完整性校验，已明确保留对应原文");

		// T84-S：任意 Markdown 的落点是**原文同目录**的 `ch-<stem>.md`，不进论文库。
		const markdownTarget = markdownTask ? __recto_document_alignment.resolveRectoMarkdownTranslationTarget(task.markdownPath, task.languageContract?.target) : null;
		if (markdownTask && !markdownTarget) throw new Error("这份文档的文件名推不出译文落点，未写入");
		const subFolder = markdownTask ? markdownTarget.folder : this.resolveTaskPaperFolder(task, stem);
		const translationPath = task.namingVersion === 1 ? task.translationPath : markdownTask ? markdownTarget.targetPath : this.getTranslationPath(stem, subFolder);
		if (markdownTask) {
			// 唯一要挡的是「译文盖住原文」。`resolveRectoMarkdownTranslationTarget` 已经拒了 `ch-`
			// 开头的原文，这里再兜一次底——落点和原文同名就绝不能写。
			if (__recto_runtime.obsidian.normalizePath(translationPath) === __recto_runtime.obsidian.normalizePath(task.markdownPath)) {
				throw new Error("译文落点与原文同名，未写入");
			}
		} else if (task.namingVersion !== 1) {
			// 中文源论文的正文本来就存成 ch-<stem>.md，写译文会把源文覆盖掉。判据是「有没有
			// en-<stem>.md」而不是「ch- 在不在」——ch- 在的时候也可能只是上一次的译文。
			const foreignSourcePath = this.getSourceMarkdownPath(stem, subFolder, "en");
			if (__recto_runtime.obsidian.normalizePath(translationPath) === __recto_runtime.obsidian.normalizePath(foreignSourcePath)
				|| !this.app.vault.getAbstractFileByPath(foreignSourcePath)) {
				throw new Error("这篇论文的源文就是中文（正文保存为 ch-*.md），不需要也不能再写译文");
			}
		}

		this.throwIfUnloaded(operation);
		// 库内论文的图片是我们自己落盘到 `images/` 的，要改写成 vault 内的 wikilink；用户自己
		// 文档里的图片链接**一个字都不该动**（可能是网图，也可能指向别处的附件）。
		let translationText = markdownTask
			? __recto_document_alignment.withRectoTranslationSourcePath(prepared.markdown, task.markdownPath)
			: prepared.markdown.replace(/!\[([^\]]*)\]\(images\/([^)]+)\)/g,
				(_, alt, f) => `![[${subFolder}/images/${f}]]`);
		if (task.namingVersion === 1) translationText = __recto_document_metadata.withDocumentArtifactMetadata(translationText, {
			"recto-source-path": task.sourcePath, "recto-source-hash": task.sourceContentHash,
			"recto-artifact-role": "translation", "recto-naming-version": 1,
		});
		const existing = this.app.vault.getAbstractFileByPath(translationPath) || (task.namingVersion === 1 && this.app.vault.getFiles?.().find(file => file.path.toLowerCase() === translationPath.toLowerCase()));
		if (existing && task.protectExistingTranslation === true) {
			const existingText = await this.app.vault.read(existing);
			this.throwIfUnloaded(operation);
			if (existingText !== translationText) throw new Error("译文文件已存在且内容不同，已保留原文件");
		} else if (existing) await this.app.vault.modify(existing, translationText);
		else await this.app.vault.create(translationPath, translationText);
		log(`  保存译文: ${translationPath}`);

		// T84-S：任意 Markdown 的任务**不落 sidecar、不碰摘要**。落 sidecar 会在用户自己的目录里
		// 凭空造出一个 `recto/`（本条的产品前提正是「不改用户的文件」），而摘要那一步会按 stem 去
		// 论文库找同名文件——万一撞上就改了别人的东西。folderMap 那段本来就因为库外任务没有
		// recordId 而跳过，这里不必再判一次。
		this.throwIfUnloaded(operation);
		if (task.namingVersion === 1) {
			const record = { documentId: result.sidecar.document.id, sourceRevisionId: task.sourceRevisionId, sourcePath: task.sourcePath,
				sourceContentHash: task.sourceContentHash, sourceLanguage: task.languageContract.source, sourceLanguageEvidence: task.languageContract.sourceEvidence,
				targetLanguage: task.languageContract.target, path: translationPath, alignment: prepared.alignment,
				quality: __recto_hub_model.extractHubTranslationQuality(prepared.sidecar), namingVersion: 1 };
			if (!markdownTask) {
				const merged = { ...localSidecar, translations: { ...(localSidecar.translations || {}), [`${task.sourceRevisionId}:${task.languageContract.target.id}`]: record } };
				await this.writeBackendSidecarText(subFolder, `${JSON.stringify(merged, null, 2)}\n`, operation);
			}
			this.throwIfUnloaded(operation);
			const previous = this.settings.documentArtifacts || {};
			const priorSource = previous[task.sourcePath];
			const sourceRecord = priorSource?.documentId === record.documentId && priorSource?.sourceRevisionId === task.sourceRevisionId ? priorSource : {};
			this.settings.documentArtifacts = { ...previous, [task.sourcePath]: { ...sourceRecord, documentId: record.documentId,
				sourceRevisionId: task.sourceRevisionId, sourceContentHash: task.sourceContentHash, sourceLanguage: task.languageContract.source, sourceLanguageEvidence: task.languageContract.sourceEvidence,
				translations: { ...(sourceRecord.translations || {}), [`${task.sourceRevisionId}:${task.languageContract.target.id}`]: record } } };
			try { await this.save(); } catch (error) { this.settings.documentArtifacts = previous; throw error; }
		} else if (!markdownTask) {
			if (!task.protectExistingTranslation || JSON.stringify(localSidecar) !== JSON.stringify(prepared.sidecar)) {
				await this.writeBackendSidecarText(subFolder, `${JSON.stringify(prepared.sidecar, null, 2)}\n`, operation);
			}
			log("  论文结构信息已更新");
		}
		this.throwIfUnloaded(operation);
		const projectedQuality = markdownTask || task.namingVersion === 1 ? null : __recto_hub_model.extractHubTranslationQuality(prepared.sidecar);
		if (projectedQuality && task && task.recordId && this.folderMap && this.folderMap[task.recordId]) {
			this.folderMap[task.recordId] = { ...this.folderMap[task.recordId], translationQuality: projectedQuality };
			await this.save().catch(error => {
				log(`  ⚠ 翻译质量信息暂未保存：${__recto_diagnostics.getUserFacingErrorMessage(error)}`);
			});
		}

		log(`✓ ${stem}（译文写回完成）`);
		return stem;
	},

	async writeBackendTranslationArtifacts(task, stem, result, modal, operation = this.operationScope?.getStore()) {
		this.publishTaskWorkflow(task, { phase: "write", leg: "translation", retrying: false });
		return await this.withTaskResources({ ...task, stem }, operation => this.writeBackendTranslationArtifactsUnlocked(task, stem, result, modal, operation), { operation });
	},

	async writeBackendTranslationArtifactsUnlocked(task, stem, result, modal, operation = this.operationScope?.getStore()) {
		if (task.requestSummary !== true) {
			const written = await this.writeBackendTranslationResult(task, stem, result, modal, operation);
			if (result.translationAlignment?.status === "degraded") {
				if (modal) modal.itemPartial = "translation";
				await this.captureOperationDiagnostic({ code: "ARTIFACT_RESULTS", outcome: "failed", artifacts: { translation: "degraded" } });
				await this.diagnosticExit("TRANSLATION_DEGRADED", "failed");
			}
			return written;
		}
		if (__recto_document_alignment.isRectoMarkdownTranslationTask(task) || __recto_library_external.isRectoExternalTask(task)) throw new Error("此任务不支持摘要写回");
		const status = result && result.artifactStatus;
		if (!status || !["succeeded", "failed"].includes(status.translation)
			|| !["succeeded", "failed"].includes(status.summary)
			|| !Array.isArray(result.metadata && result.metadata.requestedOutputs)
			|| !result.metadata.requestedOutputs.includes("summary")
			|| result.metadata.summaryLanguage !== task.summaryLanguage) {
			throw new Error("摘要与译文结果契约不完整，已保留任务等待恢复");
		}
		const localSidecar = JSON.parse(await this.readLocalPaperSidecarText(stem, task, operation));
		const returned = result.sidecar;
		if (!returned || !returned.document || !localSidecar.document
			|| returned.document.id !== localSidecar.document.id
			|| !returned.sourceRevision || !localSidecar.sourceRevision
			|| returned.sourceRevision.id !== localSidecar.sourceRevision.id) {
			throw new Error("摘要与译文的文档身份或源版本不匹配，未写入");
		}
		let translationWritten = false;
		let summaryWritten = false;
		let translationError = null;
		let summaryError = null;
		if (status.translation === "succeeded") {
			try {
				await this.writeBackendTranslationResult(task, stem, result, modal, operation);
				translationWritten = true;
			} catch (error) { translationError = error; }
		}
		if (status.summary === "succeeded") {
			try {
				this.throwIfUnloaded(operation);
				const path = task.namingVersion === 1 ? __recto_runtime.obsidian.normalizePath(`${__recto_runtime.nodePath.posix.dirname(task.sourcePath)}/${__recto_library_paths.getSummaryFileName(stem)}`) : this.getSummaryPath(stem);
				if (this.app.vault.getAbstractFileByPath(path)) {
					if (modal) modal.log(`${stem}：已有摘要，保留并跳过写回`);
					summaryWritten = true;
				} else {
					const raw = String(result.summaryMarkdown || "").trim();
					if (!raw) {
						const error = new Error("摘要结果为空，未写入");
						error.code = "RECTO_SUMMARY_RESULT_INVALID";
						throw error;
					}
					const folder = this.resolveTaskPaperFolder(task, stem);
					const sourcePath = task.sourcePath || this.getSourceMarkdownPath(stem, folder, "en");
					if (!this.app.vault.getAbstractFileByPath(sourcePath)) throw new Error("原文不存在，摘要未写入");
					const pdfPath = __recto_runtime.obsidian.normalizePath(`${folder}/${stem}.pdf`);
					const translationPath = task.translationPath || this.getTranslationPath(stem, folder);
					const text = __recto_utils.fillLinks(raw, `[[${sourcePath}]]`,
						this.app.vault.getAbstractFileByPath(pdfPath) ? `[[${pdfPath}]]` : "",
						translationWritten && this.app.vault.getAbstractFileByPath(translationPath) && (!task.languageContract || /^zh-/.test(task.languageContract.target.id)) ? `[[${translationPath}]]` : "");
					this.throwIfUnloaded(operation);
					await this.app.vault.create(path, text);
					summaryWritten = true;
				}
			} catch (error) { summaryError = error; }
		}
		if (translationError && translationError.code !== "RECTO_TRANSLATION_ALIGNMENT_INVALID") throw translationError;
		if (translationError && !summaryWritten) throw translationError;
		if (summaryError && summaryError.code !== "RECTO_SUMMARY_RESULT_INVALID") throw summaryError;
		if (summaryError && !translationWritten) throw summaryError;
		const artifacts = {
			translation: translationError || status.translation === "failed" ? "failed" : result.translationAlignment?.status === "degraded" ? "degraded" : "succeeded",
			summary: summaryError || status.summary === "failed" ? "failed" : "succeeded",
		};
		const partial = Object.values(artifacts).some(value => value === "failed" || value === "degraded");
		if (partial && modal) modal.itemPartial = artifacts.translation === "succeeded" ? "summary" : summaryWritten && !translationWritten ? "summary-only" : "translation";
		await this.captureOperationDiagnostic({ code: "ARTIFACT_RESULTS", outcome: partial ? "failed" : "stage", artifacts, error: translationError || summaryError });
		if (partial) await this.diagnosticExit("PARTIAL_RESULT", "failed");
		return stem;
	},

	async writeBackendTaskResult(task, result, modal, operation = this.operationScope?.getStore()) {
		this.publishTaskWorkflow(task, { phase: "write", leg: "conversion", retrying: false });
		return await this.withTaskResources(task, operation => this.writeBackendTaskResultUnlocked(task, result, modal, operation), { operation });
	},

	async writeBackendTaskResultUnlocked(task, result, modal, operation = this.operationScope?.getStore()) {
		const log = message => { if (modal) modal.log(message); };
		const recordId = task.recordId || task.folder || task.name;
		let sourceMarkdownRaw = String((result && (result.sourceMarkdown || result.markdown)) || "").trim();
		if (!sourceMarkdownRaw) throw new Error("后端结果缺少源 Markdown，未写入本地论文库");
		const summaryRaw = String((result && result.summaryMarkdown) || "").trim();
		let translationRaw = String((result && result.translationMarkdown) || "").trim();
		if (task.namingVersion === 1) {
			const contract = result?.metadata?.languageContract;
			if (!contract || contract.version !== 1 || contract.namingVersion !== 1 || contract.ocrLanguage !== task.languageContract.ocrLanguage || (contract.source?.id || null) !== (task.languageContract.source?.id || null)) throw new Error("Source language contract mismatch");
		}
		const sourceLanguage = task.namingVersion === 1 ? (task.languageContract.source?.id || "unknown") : __recto_reader_outline.detectMarkdownLanguage(sourceMarkdownRaw, this.settings.translationChineseThreshold);
		// 这里曾经有一条「请求了译文却没拿到译文就整篇拒收」的守卫（T81-V 删除）。
		// T81-S 之后转换任务永远不返回译文——译文是转换成功之后跑的第二段独立任务，
		// 所以那条守卫对每一篇请求了译文的非中文论文都必然触发：后端已完成并已扣费，
		// 本地却一个字不写。缺译文不是转换的失败，第二段失败时由调用方如实说明即可。
		let resources = this.decodeBackendResultResources(result, log);
		let sidecarBundle = null;
		try {
			sidecarBundle = await __recto_translation_validation.normalizeBackendSidecarBundle(result, resources, sourceMarkdownRaw);
			if (sidecarBundle) {
				sourceMarkdownRaw = sidecarBundle.markdown;
				resources = resources.filter(resource => sidecarBundle.resourcePaths.has(resource.relativePath));
				task.documentId = sidecarBundle.documentId;
				task.sourceRevisionId = sidecarBundle.sourceRevisionId;
			}
		} catch (error) {
			if (error && error.code === "RECTO_PROJECTION_INVALID") throw error;
			log(`  ⚠ 论文定位信息不可用，正文仍会保存：${__recto_diagnostics.getUserFacingErrorMessage(error)}`);
		}
		let translationAlignment = result && result.translationAlignment;
		let translationSkippedReason = "";
		if (translationRaw && sidecarBundle) {
			if (!translationAlignment) {
				const error = new Error("后端译文缺少块级对齐契约，未写入本地论文库");
				error.code = "RECTO_TRANSLATION_ALIGNMENT_INVALID";
				throw error;
			}
			const translationPrepared = __recto_translation_validation.applyObsidianTranslationFormulaFallbacks(
				sidecarBundle.sidecar,
				translationAlignment,
				translationRaw,
				sidecarBundle.formulaRenderFailures
			);
			sidecarBundle.sidecar = translationPrepared.sidecar;
			sidecarBundle.sidecarText = `${JSON.stringify(translationPrepared.sidecar, null, 2)}\n`;
			translationAlignment = translationPrepared.alignment;
			translationRaw = translationPrepared.markdown;
			__recto_translation_validation.validateRectoTranslationAlignment(sidecarBundle.sidecar, translationAlignment, translationRaw);
			if (translationAlignment.status === "degraded") log("  ⚠ 个别文段翻译失败或未通过完整性校验，已明确保留对应原文");
		} else if (translationAlignment) {
			// Sidecar 降级了（比如后端产出的内容对象自相矛盾），译文就无法逐块校验。
			// 底线不动：绝不写一份验不了的译文。但也绝不因此丢掉整篇——
			// 正文、摘要、图片都是好的，而且用户已经为这次任务付过费了（T81-R 的真实故障：
			// 后端产出 markdown + 摘要 + 52 张图 + 译文，插件一个字都没写，还把该论文锁死 24 小时）。
			translationSkippedReason = "译文完整性校验未通过";
			translationRaw = "";
			translationAlignment = null;
			log(`  ⚠ 已跳过译文（${translationSkippedReason}），正文与摘要照常写入`);
		}

		const stemHint = String(
			(result && result.suggestedStem)
			|| (result && result.suggestedFileName)
			|| task.name
			|| "recto-paper"
		)
			.replace(/-backend-real\.md$/i, "")
			.replace(/\.md$/i, "")
			.replace(/\.pdf$/i, "");
		// T84：库外任务只在「stem 从哪来、往哪写」这一点上分叉，下面的写回步骤两条路完全共用
		// ——库内是已付费的主路径，不为库外功能承担回归风险（TASKS.md T84 的停止条件）。
		const external = __recto_library_external.isRectoExternalTask(task);
		const desiredStem = stemHint || __recto_utils.fallbackStem(task.name || "recto-paper.pdf");
		const stem = task.namingVersion === 1 && task.stem ? task.stem : external
			? this.allocateExternalTaskStem(task, desiredStem, { operation })
			: this.allocateUniquePaperStem(desiredStem, recordId, undefined, { operation });
		const subFolder = this.resolveTaskPaperFolder(task, stem);
		const subFolderExisted = !!this.app.vault.getAbstractFileByPath(subFolder);
		const rewriteImageLinks = text => text.replace(/!\[([^\]]*)\]\(images\/([^)]+)\)/g,
			(_, alt, f) => `![[${subFolder}/images/${f}]]`);
		// T124：称呼（Harvard Author Year）写进原文 aliases，`[[` 搜作者年份即可链到，选别名时
		// Obsidian 插入 `[[src-…|称呼]]`。写在算 sourceContentHash 之前，哈希照常覆盖它。
		const citationLabel = external ? "" : __recto_library_naming.getPaperCitationLabel({ ...(this.folderMap?.[recordId] || {}), ...task }, stem, this.settings?.paperNaming);
		const mdText = task.namingVersion === 1 ? __recto_document_metadata.withDocumentArtifactMetadata(rewriteImageLinks(sourceMarkdownRaw), {
			"recto-artifact-role": "source", "recto-source-language": sourceLanguage, "recto-source-language-evidence": task.languageContract.sourceEvidence,
			"recto-naming-version": 1, ...(citationLabel ? { aliases: [citationLabel] } : {}),
		}) : rewriteImageLinks(sourceMarkdownRaw);
		const mdPath = task.namingVersion === 1 ? __recto_document_metadata.documentArtifactPath(subFolder, stem, "src") : this.getSourceMarkdownPath(stem, subFolder, sourceLanguage);
		if (task.namingVersion === 1) {
			task.sourcePath = mdPath;
			task.sourceContentHash = __recto_document_metadata.documentContentHash(mdText);
		}
		this.throwIfUnloaded(operation);
		const exMd = this.app.vault.getAbstractFileByPath(mdPath) || (task.namingVersion === 1 && this.app.vault.getFiles?.().find(file => file.path.toLowerCase() === mdPath.toLowerCase()));
		if (task.namingVersion === 1 && exMd && await this.app.vault.read(exMd) !== mdText) throw new Error(__recto_document_metadata.documentLanguageText("原文文件已存在，已保留，未覆盖。", "The source file already exists and was preserved."));
		try {
		await this.ensureFolder(subFolder, { operation });

		for (const resource of resources) {
			this.throwIfUnloaded(operation);
			const resourcePath = __recto_runtime.obsidian.normalizePath(`${subFolder}/${resource.relativePath}`);
			const resourceParent = resourcePath.substring(0, resourcePath.lastIndexOf("/"));
			if (resourceParent) await this.ensureFolder(resourceParent, { operation });
			this.throwIfUnloaded(operation);
			if (!this.app.vault.getAbstractFileByPath(resourcePath)) {
				await this.app.vault.createBinary(resourcePath, __recto_utils.bufferToArrayBuffer(resource.data));
			}
		}
		if (resources.length) log(`  保存图片资源: ${resources.length} 个`);
		if (sidecarBundle) {
			await this.writeBackendSidecarBundle(subFolder, sidecarBundle, operation);
			log("  论文结构信息已保存");
		}

		this.throwIfUnloaded(operation);
		if (exMd) await this.app.vault.modify(exMd, mdText);
		else await this.app.vault.create(mdPath, mdText);
		log(`  保存MD: ${mdPath}`);

		let translationText = null;
		let translationWritten = false;
		if (translationRaw) {
			const translationPath = this.getTranslationPath(stem, subFolder);
			if (__recto_runtime.obsidian.normalizePath(translationPath) === __recto_runtime.obsidian.normalizePath(mdPath)) {
				log(`  ↷ 源文已按中文保存为 ${__recto_library_paths.getChineseMarkdownFileName(stem)}，跳过译文写回以避免覆盖`);
			} else {
				translationText = rewriteImageLinks(translationRaw);
				const exTr = this.app.vault.getAbstractFileByPath(translationPath);
				this.throwIfUnloaded(operation);
				if (exTr) await this.app.vault.modify(exTr, translationText);
				else await this.app.vault.create(translationPath, translationText);
				translationWritten = true;
				log(`  保存译文: ${translationPath}`);
			}
		}

		let pdfDest = "";
		// T84：库外产物默认**不留 PDF 副本**。那个选项的语义是「我要 PDF 对照」——对照要 bbox，
		// bbox 只在 sidecar 里，而 sidecar 又必须与 PDF 副本同在一个目录，所以两者同开同关。
		if (task.path && (!external || task.keepSourcePdf === true)) {
			pdfDest = __recto_runtime.obsidian.normalizePath(`${subFolder}/${stem}.pdf`);
			if (!this.app.vault.getAbstractFileByPath(pdfDest)) await this.copyPdfToVault(task.path, pdfDest, { operation });
			log(`  保存PDF: ${pdfDest}`);
		}

		// 库外任务不请求摘要，所以这里一般拿不到 summaryRaw；这道 `!external` 不是多余的——
		// `getSummaryPath` 解析到的是 **baseFolder 下**的路径，万一后端仍返回摘要，
		// 不挡就会往论文库里丢一个不属于任何论文的 br-*.md。
		if (summaryRaw && !external) {
			const srcLink = `[[${mdPath}]]`;
			const pdfLink = pdfDest
				? `[[${pdfDest}]]`
				: "本地论文文件夹未保存 PDF 副本";
			const chLink = translationWritten ? this.getTranslationLink(stem) : "";
			const summaryText = __recto_utils.fillLinks(summaryRaw, srcLink, pdfLink, chLink);
			const sumPath = this.getSummaryPath(stem);
			const exSum = this.app.vault.getAbstractFileByPath(sumPath);
			if (exSum) log(`  已有摘要，保留原文件: ${sumPath}`);
			else {
				this.throwIfUnloaded(operation);
				await this.app.vault.create(sumPath, summaryText);
				log(`  保存摘要: ${sumPath}`);
			}
		}

		log(`✓ ${stem}（图片 ${resources.length} 个${translationWritten ? "，含译文" : ""}${translationSkippedReason ? `，译文已跳过：${translationSkippedReason}` : ""}）`);
		// 跳过译文是用户必须知道的事：他为译文付过费，本地却只有正文与摘要。
		if (translationSkippedReason && modal) modal.itemPartial = "translation";
		return stem;
		} catch (error) {
			let rollbackError = null;
			if (!subFolderExisted) {
				try {
					const partialFolder = this.app.vault.getAbstractFileByPath(subFolder);
					if (partialFolder) {
						if (typeof this.app.vault.trash !== "function") throw new Error("当前 Obsidian 运行时不支持回滚半成品目录");
						await this.app.vault.trash(partialFolder, true);
					}
				} catch (cleanupError) {
					rollbackError = cleanupError;
				}
			}
			if (this.stemReservations && this.stemReservations.get(stem) === recordId) this.stemReservations.delete(stem);
			if (external && this.externalStemReservations instanceof Set) {
				this.externalStemReservations.delete(__recto_runtime.obsidian.normalizePath(`${task.outputRoot}/${stem}`));
			}
			if (rollbackError) throw new Error(`${__recto_diagnostics.getSanitizedErrorMessage(error)}；半成品目录回滚失败: ${__recto_diagnostics.getSanitizedErrorMessage(rollbackError)}`);
			throw error;
		}
	},

	// 多篇操作保留一次篇数确认；单篇由明确按钮直接开始。
	async confirmBackendTranslationRun(tasks) {
		const count = (tasks || []).length;
		const quotedPages = (tasks || []).reduce(
			(total, task) => total + (Number(task && task.translationQuotePages) || 0),
			0,
		);
		const quote = __recto_document_alignment.describeTranslationQuote(this.settings, quotedPages);
		return await this.openDecision(() => ({
			title: __recto_ui_i18n.rectoUiText("batch.translateTitle"),
			intro: __recto_ui_i18n.rectoUiText("batch.translateIntro", { count }),
			details: [
				...(this.translationUsesRectoCredits() && quote.active && quotedPages > 0 ? [__recto_ui_i18n.rectoUiText("batch.quote", { needed: __recto_backend_tasks.formatTranslationPages(quotedPages), available: __recto_backend_tasks.formatTranslationPages(quote.available) })] : []),
			],
			actions: [
				{ label: __recto_ui_i18n.rectoUiText("dialog.cancel"), value: false },
				{ label: __recto_ui_i18n.rectoUiText("batch.translateAction", { count }), value: true, cta: true },
			],
		}));
	},

	async confirmBackendRealProviderRun(tasks) {
		const count = (tasks || []).length;
		const wantsTranslation = (tasks || []).some(task => this.wantsTranslationForTask(task));
		// T84：库外任务不请求摘要，文案不能一律说「与已启用的摘要」——那会让用户以为付了摘要。
		// 判定与状态栏进度的 setWantsSummary 同源，两处不会漂。库内批次的文案逐字不变。
		const wantsSummary = (tasks || []).some(task => task.requestSummary === true);
		// 选了本地服务时，那一步不消耗 Recto 额度：确认框必须说清楚，否则用户会以为
		// 自己的 API 调用也在扣页数。
		const localProvider = this.usesLocalConversionProvider() || this.usesLocalTranslationProvider();
		return await this.openDecision(() => {
			const parts = [__recto_ui_i18n.rectoUiText("progress.convert")];
			if (wantsTranslation) parts.push(__recto_ui_i18n.rectoUiText("progress.translate"));
			if (wantsSummary) parts.push(__recto_ui_i18n.rectoUiText("batch.summaryPart"));
			const content = parts.length === 1 ? parts[0] : __recto_ui_i18n.rectoUiText("batch.partsFinal", {
				first: parts.length === 3 ? __recto_ui_i18n.rectoUiText("batch.partsJoin", { first: parts[0], second: parts[1] }) : parts[0],
				last: parts[parts.length - 1],
			});
			return {
			title: __recto_ui_i18n.rectoUiText(wantsTranslation ? "batch.convertTranslateTitle" : "batch.convertTitle"),
			intro: __recto_ui_i18n.rectoUiText("batch.convertIntro", { count }),
			details: [
				__recto_ui_i18n.rectoUiText("batch.content", { content }),
				...(localProvider ? [__recto_ui_i18n.rectoUiText("batch.localProvider")] : []),
				...(this.usesLocalTranslationProvider() ? [] : [__recto_ui_i18n.rectoUiText(wantsTranslation ? "batch.freeTranslate" : "batch.freeConvert")]),
				__recto_ui_i18n.rectoUiText("batch.rights"),
			],
			actions: [
				{ label: __recto_ui_i18n.rectoUiText("dialog.cancel"), value: false },
				{ label: __recto_ui_i18n.rectoUiText("batch.convertAction", { action: __recto_ui_i18n.rectoUiText(wantsTranslation ? "progress.convertTranslate" : "progress.convert"), count }), value: true, cta: true },
			],
		};
		});
	},

	// Resume only a registered conversion; input validation protects an unfinished upload.
	async resumeBackendConversionTask(taskId, task, remote, operation, onTaskCreated) {
		if (String(remote.status).toLowerCase() === "awaiting_upload") {
			if (!/^[a-f0-9]{64}$/.test(task.localInputHash || "") || await this.localTaskInputHash(task, { operation }) !== task.localInputHash) {
				throw __recto_ui_i18n.createRectoUiError("queue.sourceChanged", { name: task.name || task.recordId });
			}
			await this.uploadBackendTaskPdf(taskId, task, operation);
		}
		this.throwIfUnloaded(operation);
		await this.runBackendRealTask(taskId, operation);
		await this.persistPendingBackendTask(taskId, task, "submitted", { ownerRunId: operation.runId }, operation);
		const ready = await this.pollBackendTaskStatus(taskId, null, undefined, operation);
		if (ready.pending) return { stem: task.stem, pending: true };
		const result = await this.fetchBackendTaskResult(taskId, null, undefined, operation);
		if (__recto_backend_model.shouldRejectBackendMockResult(result, true)) throw __recto_ui_i18n.createRectoUiError("recovery.writeUnavailable");
		const stem = await this.writeBackendTaskResult(task, result, null, operation);
		await this.commitConvertedTaskRecord(task, stem, result, operation);
		await this.cleanupExternalPaperMetadata(task, stem, operation);
		if (await this.prepareBackendTranslationHandoff(taskId, task, stem, operation)) {
			return await this.resumeBackendTranslationHandoff(taskId, { ...task, stem }, null, operation, onTaskCreated);
		}
		await this.completePendingBackendTask(taskId, task, stem, undefined, operation);
		return { stem };
	},

	/**
	 * T81-S：跑一次「只翻译」。转换完成后接着译（stem 由刚写回的转换给出），或者对一篇
	 * 早就转换好的论文单独译（stem 从本地论文库拿）。两种情形走的是同一段代码，所以
	 * 「新转换的」和「已转换的」不可能翻出两种结果。
	 */
	async runBackendTranslationPhase(task, stem, modal, operation, onTaskCreated, options = {}) {
		return await this.withTaskResources({ ...task, stem }, operation => this.runBackendTranslationPhaseUnlocked(task, stem, modal, operation, onTaskCreated, options), { operation });
	},

	async runBackendTranslationPhaseUnlocked(task, stem, modal, operation, onTaskCreated, options = {}) {
		if (modal) modal.workflowLeg = "translation";
		const setStage = (stage) => {
			if (modal) modal.setStage(stage, task.name || stem);
			this.publishTaskWorkflow(task, { phase: stage === "取译文" ? "download" : stage === "读取文档" || stage === "读取论文内容" ? "prepare" : __recto_hub_progress.resolveBatchProgressStage(stage).phase, leg: "translation" });
		};
		const log = message => { if (modal) modal.log(message); };
		if (!options.existing && task.requestSummary === true && !__recto_document_alignment.isRectoMarkdownTranslationTask(task)
			&& this.app.vault.getAbstractFileByPath(task.namingVersion === 1 && task.sourcePath ? __recto_runtime.obsidian.normalizePath(`${__recto_runtime.nodePath.posix.dirname(task.sourcePath)}/${__recto_library_paths.getSummaryFileName(stem)}`) : this.getSummaryPath(stem))) {
			task.requestSummary = false;
			if (modal) modal.summarySkipped = (modal.summarySkipped || 0) + 1;
			log(`${stem}：已有摘要，保留并跳过生成`);
		}
		// T84-S：库内论文读磁盘上现成的 sidecar；任意 Markdown 现场合成一份无页的。
		// 这是本条**唯一**的提交侧分叉，往下（建任务、上传、轮询、取结果）逐字共用。
		const markdownTask = __recto_document_alignment.isRectoMarkdownTranslationTask(task);
		setStage(markdownTask ? "读取文档" : "读取论文内容");
		if (options.existing && task.namingVersion === 1 && task.sourceContentHash) {
			const source = this.app.vault.getAbstractFileByPath(task.sourcePath || task.markdownPath);
			if (!source || !this.rectoSourceMatchesHash(source.path, await this.app.vault.read(source), task.sourceContentHash)) throw new Error(__recto_document_metadata.documentLanguageText("原文已改变，请重新确认后发起翻译。", "The source changed; confirm it before starting a new translation."));
		}
		const sidecarText = markdownTask
			? await this.buildMarkdownTranslationSidecarText(task, undefined, operation)
			: await this.readLocalPaperSidecarText(stem, task, operation);
		if (task.namingVersion === 1) await this.prepareDocumentTranslation(task, stem, sidecarText, !!options.existing, operation);
		const quotePages = Number(task && task.translationQuotePages) > 0
			? Number(task.translationQuotePages)
			: __recto_document_alignment.estimateRectoSidecarTranslationPages(sidecarText);
		const quote = __recto_document_alignment.describeTranslationQuote(this.settings, quotePages);
		if (!options.existing && quote.active) {
			log(quote.text);
			if (quote.shortfall > 0) {
				throw new Error(`${quote.text}。请先购买翻译页。`);
			}
		}
		setStage("提交译文");
		const created = options.existing || await this.createBackendTranslationTask(task, options.replacesTaskId, operation);
		if (!options.existing && task.namingVersion === 1 && (created.languageContract?.version !== 1
			|| created.languageContract.target?.id !== task.languageContract.target.id || created.languageContract.sourceRevisionId !== task.sourceRevisionId
			|| created.languageContract.source?.id !== task.languageContract.source.id || created.languageContract.sourceEvidence !== task.languageContract.sourceEvidence)) {
			await this.backendRequest(`/api/v1/tasks/${encodeURIComponent(created.taskId)}/cancel`, { method: "POST" }, operation).catch(() => {});
			throw new Error(__recto_document_metadata.documentLanguageText("服务未确认翻译语言，任务未上传或扣费。", "The service did not confirm the language contract. Nothing was uploaded or charged."));
		}
		const translationTaskId = created.taskId;
		if (!options.existing && task.requestSummary === true && (!Array.isArray(created.requestedOutputs)
			|| !created.requestedOutputs.includes("summary"))) {
			await this.backendRequest(`/api/v1/tasks/${encodeURIComponent(translationTaskId)}/cancel`, { method: "POST", timeout: 30000 }, operation).catch(() => {});
			const error = new Error("Summary capability unavailable");
			error.rectoUiKey = "task.summaryUnsupported";
			throw error;
		}
		// 交给调用方：中途取消时要能把这个后端任务也取消掉，否则它会一直跑到超时才退额度。
		if (typeof onTaskCreated === "function") onTaskCreated(translationTaskId);
		// 创建尚未扣费；登记成功后才上传/冻结额度。一次保存将父阶段替换成可恢复的子任务。
		if (!options.existing) await this.persistPendingBackendTask(translationTaskId,
			{ ...task, stem, translateOnly: true, resumeTranslationSubmit: true }, "awaiting_upload", {
				ownerRunId: operation ? operation.runId : "", replacesTaskId: options.replacesTaskId,
			}, operation);
		log(`已提交翻译：${task.name || stem}`);
		setStage("上传论文内容");
		const uploaded = String(created.status || "").toLowerCase() === "uploaded"
			? created : await this.uploadBackendTaskSidecar(translationTaskId, sidecarText, operation);
		log("论文内容已上传");
		setStage("排队");
		// uploaded 只保证 Sidecar 已存储；冻结失败时由 submit 按原任务幂等补冻，不重复上传。
		await this.runBackendRealTask(translationTaskId, operation);
		await this.persistPendingBackendTask(translationTaskId, { ...task, stem, translateOnly: true, resumeTranslationSubmit: true }, "submitted", {
			ownerRunId: operation ? operation.runId : "",
		}, operation);
		const ready = await this.pollBackendTaskStatus(translationTaskId, modal, undefined, operation);
		if (ready.pending) return { stem, pending: true, queryUnavailable: ready.queryUnavailable };
		setStage("取译文");
		const result = await this.fetchBackendTaskResult(ready.taskId, modal, undefined, operation);
		if (__recto_backend_model.shouldRejectBackendMockResult(result, true)) throw new Error("后端返回测试占位结果，任务已保留且未写入");
		setStage("写回译文");
		const resultFeedback = modal || { log() {}, itemPartial: "" };
		await this.writeBackendTranslationArtifacts(task, stem, result, resultFeedback, operation);
		await this.completePendingBackendTask(ready.taskId, task, stem, resultFeedback.itemPartial || (result.translationAlignment?.status === "degraded" ? "translation" : ""), operation);
		// 豁免发生在冻结那一刻（上传 Sidecar），READY 只是把它带回来；两个都看是为了让
		// 重启恢复后拿到的状态也算数。
		return { stem, partial: resultFeedback.itemPartial || (result.translationAlignment?.status === "degraded" ? "translation" : ""), tailExemption: __recto_backend_tasks.backendTaskUsedTailExemption(uploaded) || __recto_backend_tasks.backendTaskUsedTailExemption(ready) };
	},

	selectRunnableBackendTasks(tasks, options = {}) {
		const completed = (tasks || []).filter(task => {
			if (task.translateOnly) {
				const path = task.translationPath;
				return path && (this.app?.vault?.getAbstractFileByPath(path)
					|| this.app?.vault?.getFiles?.().some(file => file.path.toLowerCase() === path.toLowerCase()));
			}
			return (this.convertedFolders || []).includes(task.recordId) && this.folderMap?.[task.recordId] && this.hasConvertedOutput(task.recordId);
		}).map(task => task.recordId);
		return __recto_document_alignment.partitionRectoBatchTasks(tasks, {
			pendingRecordIds: (tasks || []).filter(task => this.hasPendingBackendTaskForRecord(task.recordId) || this.isTaskResourceBusy(task, options.operation)).map(task => task.recordId),
			completedRecordIds: completed, checkPdf: options.checkPdf,
		});
	},

	async prepareRunnableBackendTasks(tasks, options = {}) {
		const operation = options.operation || this.operationScope?.getStore();
		const selection = this.selectRunnableBackendTasks(tasks.filter(task => !this.isCancelledTaskIntake(task.recordId, operation)), { operation });
		const runnable = [], skipped = [...selection.skipped];
		for (const task of selection.runnable) {
			try {
				this.throwIfUnloaded(operation);
				if (task.translateOnly) {
					const sidecarText = __recto_document_alignment.isRectoMarkdownTranslationTask(task)
						? await this.buildMarkdownTranslationSidecarText(task, { readOnly: true }, operation) : await this.readLocalPaperSidecarText(task.stem, task, operation);
					if (!sidecarText || Buffer.byteLength(sidecarText, "utf8") > __recto_backend_model.RECTO_SIDECAR_MAX_BYTES) throw Object.assign(new Error("Selected Sidecar is not uploadable"), { code: "SIDECAR_INPUT_INVALID" });
					__recto_document_markdown.validateRectoSidecar(JSON.parse(sidecarText));
					const sidecarHash = __recto_document_metadata.documentContentHash(sidecarText), sourceHash = task.sourceContentHash;
					if (task.translationSidecarHash && task.translationSidecarHash !== sidecarHash) throw Object.assign(new Error("Translation input changed during selection"), { code: "SOURCE_REVISION_MISMATCH" });
					if (task.namingVersion === 1) await this.prepareDocumentTranslation(task, task.stem, sidecarText, undefined, operation);
					if (task.translationSidecarHash && !__recto_document_metadata.rectoSourceHashesEquivalent(sourceHash, task.sourceContentHash, this.settings?.sourceFormatBaselines?.[task.sourcePath])) throw Object.assign(new Error("Translation source changed during selection"), { code: "SOURCE_REVISION_MISMATCH" });
					task.translationSidecarHash = sidecarHash;
					task.translationQuotePages = __recto_document_alignment.estimateRectoSidecarTranslationPages(sidecarText);
				} else {
					const stat = await __recto_runtime.fs.promises.stat(task.path);
					if (!stat.isFile() || __recto_runtime.nodePath.extname(task.path).toLowerCase() !== ".pdf" || stat.size > __recto_net_http.PDF_MAX_BYTES) throw Object.assign(new Error("Selected PDF is not readable"), { code: "PDF_INPUT_UNAVAILABLE" });
					await __recto_runtime.fs.promises.access(task.path, __recto_runtime.fs.constants.R_OK);
				}
				this.throwIfUnloaded(operation);
				runnable.push(task);
			} catch (error) {
				this.throwIfUnloaded(operation);
				if (__recto_diagnostics.isCancellationError(error, operation?.controller.signal) || this.isUnloading) throw error;
				await this.captureOperationDiagnostic({ code: "BATCH_INPUT_UNAVAILABLE", outcome: "skipped", error });
				skipped.push({ task, reason: ["completed", "pending"].includes(error.rectoBatchSkipReason) ? error.rectoBatchSkipReason : "unavailable" });
			}
		}
		// Local reads yield; recovery or another window may have changed record state meanwhile.
		const current = this.selectRunnableBackendTasks(runnable, { operation });
		return { runnable: current.runnable, skipped: [...skipped, ...current.skipped] };
	},

	reportSkippedBackendTasks(skipped, ready, operation = this.operationScope?.getStore()) {
		if (!skipped.length) return;
		this.notificationBatches?.skip(skipped.map(item => item.task));
		if (operation) {
			operation.notificationSkipped ||= new Map();
			for (const item of skipped) operation.notificationSkipped.set(item.task.recordId || item.task.name, item);
		}
		const counts = { pending: 0, completed: 0, unavailable: 0 };
		for (const item of skipped) {
			counts[item.reason]++;
			this.taskFeedback?.remember({ task: item.task, status: "skipped", reason: __recto_ui_i18n.rectoUiText(item.reason === "pending" ? "feedback.alreadyReceived" : item.reason === "completed" ? item.task.translateOnly ? "hub.allTranslated" : "hub.allConverted" : "hub.noConvertible") });
		}
		if (!ready) __recto_ui_i18n.showRectoNotice(__recto_ui_i18n.rectoUiText(counts.pending ? "notice.pending" : counts.completed ? skipped.every(item => item.task.translateOnly) ? "hub.allTranslated" : "hub.allConverted" : "hub.noConvertible"), { tone: "attention" });
		if (counts.pending) this.schedulePendingBackendTaskRecovery(1000);
	},

	async runBackendBatchWithTasks(tasks, options = {}) {
		// 选中的服务没有配好就**停下并说明**，绝不悄悄退回 Recto 云端。
		if (!this.ensureProviderConfiguration()) {
			await this.diagnosticExit("PROVIDER_CONFIG_INVALID", "blocked");
			return;
		}
		return await this.withOperationContext("backend-batch", operation =>
			this.runBackendBatchWithTasksUnlocked(tasks, { ...options, operation }), { operation: options.operation });
	},

	async localTaskInputHash(task, options = {}) {
		const operation = options.operation || this.operationScope?.getStore();
		this.throwIfUnloaded(operation);
		if (!task.translateOnly) {
			const stat = await __recto_runtime.fs.promises.stat(task.path);
			if (!stat.isFile() || stat.size > __recto_net_http.PDF_MAX_BYTES) throw new Error("PDF input unavailable");
			const hash = __recto_runtime.crypto.createHash("sha256");
			for await (const bytes of __recto_runtime.fs.createReadStream(task.path)) { this.throwIfUnloaded(operation); hash.update(bytes); }
			return hash.digest("hex");
		}
		const file = this.app.vault.getAbstractFileByPath(task.sourcePath || task.markdownPath);
		if (!file) throw new Error("Translation input unavailable");
		return __recto_document_metadata.documentContentHash(await this.app.vault.read(file));
	},

	async updateLocalTaskIntents(change) {
		await this.save(() => {
			const previous = this.localTaskIntents || [];
			const previousNotifications = this.notificationBatches ? new Map([...this.notificationBatches.groups].map(([id, group]) => [id, { ...group, items: new Map(group.items) }])) : null;
			this.localTaskIntents = change(previous);
			return () => {
				this.localTaskIntents = previous;
				if (this.notificationBatches && previousNotifications) {
					this.notificationBatches.groups = previousNotifications;
				}
			};
		});
		this.notifyTaskQueueChanged();
	},

	async enqueueLocalTaskIntents(tasks, options = {}) {
		const operation = options.operation || this.operationScope?.getStore();
		if (!operation) throw Object.assign(__recto_ui_i18n.createRectoUiError("operation.contextLost"), { code: "RECTO_OPERATION_CONTEXT_LOST" });
		this.throwIfUnloaded(operation);
		const accountId = __recto_document_metadata.normalizeRectoUuid(operation.account.backendUserId);
		if (!accountId) throw __recto_ui_i18n.createRectoUiError("account.signInRequired");
		const batchId = __recto_runtime.crypto.randomUUID(), items = [], skipped = [];
		const diagnostic = this.diagnosticScope?.getStore();
		for (const original of tasks) {
			if (this.isCancelledTaskIntake(original.recordId, operation)) continue;
			const task = JSON.parse(JSON.stringify(__recto_backend_tasks.sanitizePersistedPendingTask(original)));
			task.progressMode = __recto_tasks_ui.taskWorkflowMode({ ...task, requestTranslation: this.wantsTranslationForTask(task) });
			this.publishTaskWorkflow(task, { phase: "prepare" });
			if (this.isTaskResourceBusy(task, operation) || this.hasPendingBackendTaskForRecord(task.recordId)) { skipped.push({ task, reason: "pending" }); continue; }
			try {
				// Freeze both the directory choice and final document paths. Allocation
				// only reserves names; it creates no vault files and no backend task.
				if (!task.translateOnly && task.namingVersion === 1) {
					const known = task.stem || this.folderMap?.[task.recordId]?.stem;
					const legacy = __recto_utils.sanitizeStem(task.zoteroTitle || String(task.name || "paper").replace(/\.pdf$/i, ""));
					const naming = known || __recto_library_external.isRectoExternalTask(task) ? null : this.getPaperStemRequest(task, legacy);
					const desired = known || (naming ? naming.desiredStem : legacy);
					task.stem = __recto_library_external.isRectoExternalTask(task) ? this.allocateExternalTaskStem(task, desired, { operation }) : this.allocateUniquePaperStem(desired, task.recordId, this.folderMap, { operation, candidates: naming?.candidates });
					task.sourcePath = __recto_document_metadata.documentArtifactPath(this.resolveTaskPaperFolder(task, task.stem), task.stem, "src");
				}
				this.claimTaskResources(task, operation);
				const inputHash = await this.localTaskInputHash(task, { operation });
				this.throwIfUnloaded(operation);
				if (task.sourceContentHash && task.sourceContentHash !== inputHash
					&& !(task.translateOnly && await this.rectoSourceFileMatchesHash(task.sourcePath || task.markdownPath, task.sourceContentHash))) throw new Error("Translation input changed");
				task.ownerAccountId = accountId;
				task.diagnosticOperationId = __recto_document_metadata.normalizeRectoUuid(diagnostic?.operationId) || __recto_runtime.crypto.randomUUID();
				task.diagnosticUserId = accountId;
				task.diagnosticItemId = __recto_runtime.crypto.randomUUID();
				if (!task.translateOnly) task.postprocessProfile = this.getTaskPostprocessProfile(task);
				items.push({ id: __recto_runtime.crypto.randomUUID(), batchId, accountId, backendBaseUrl: operation.account.backendBaseUrl,
					libraryBase: operation.libraryBase || "", createdAt: new Date().toISOString(), state: "waiting", failure: "",
					inputHash, sidecarHash: original.translationSidecarHash || "", task });
			} catch (error) {
				this.throwIfUnloaded(operation);
				if (__recto_diagnostics.isCancellationError(error, operation.controller.signal) || this.isUnloading) throw error;
				skipped.push({ task, reason: error.code === "RECTO_RESOURCE_BUSY" ? "pending" : "unavailable" });
			}
		}
		this.reportSkippedBackendTasks(skipped, items.length, operation);
		if (!items.length) return { queued: 0 };
		let accepted = [];
		const notifications = this.notificationBatches ||= new __recto_ui_i18n.RectoNotificationBatches(this);
		await this.updateLocalTaskIntents(previous => {
			this.throwIfUnloaded(operation);
			accepted = items.filter(item => !this.isCancelledTaskIntake(item.task.recordId, operation));
			for (const item of accepted) {
				const request = operation.intakeRequests?.get(item.task.recordId);
				if (request) request.accepted = true;
			}
			if (accepted.length) notifications.register(batchId, accepted.map(item => item.task), operation.notificationSkipped?.size || 0);
			return [...previous, ...accepted];
		});
		if (!accepted.length) return { queued: 0 };
		for (const item of accepted) this.publishTaskWorkflow(item.task, { phase: "local_waiting", mapped: true });
		const action = accepted.some(item => item.task.translateOnly || this.wantsTranslationForTask(item.task)) ? "translate" : "convert";
		const quote = operation.notificationQuote;
		const location = operation.notificationOutput;
		const suffix = (operation.notificationSkipped?.size ? "\n" + __recto_ui_i18n.rectoUiText("notice.skipped", { count: operation.notificationSkipped.size }) : "") + (location ? "\n" + location : "");
		if (quote != null) __recto_ui_i18n.showRectoNotice(__recto_ui_i18n.rectoUiText("notice.translationQuote", { pages: quote }) + suffix, { tone: "neutral" });
		else this.showTaskReceipt(action, false, suffix);
		// Durable intents now reserve these resources; the intake context must
		// relinquish its temporary claims before the independent executor starts.
		this.operationResources.release(operation);
		if (operation.intakeOnly || this.activeOperation || this.localTaskQueuePromise) {
			this.scheduleLocalTaskQueue();
			return { queued: accepted.length };
		}
		await this.drainLocalTaskQueue();
		return { queued: accepted.length };
	},

	scheduleLocalTaskQueue() {
		if (this.isUnloading || this.rectoPluginUpdateInstalling || this.localTaskQueueTimer || this.localTaskQueuePromise
			|| !(this.localTaskIntents || []).some(item => item.state === "waiting")) return;
		this.localTaskQueueTimer = setTimeout(() => {
			this.localTaskQueueTimer = null;
			void this.drainLocalTaskQueue().catch(() => { __recto_ui_i18n.showRectoNotice(__recto_ui_i18n.rectoUiText("notice.taskFailed"), { tone: "error" }); });
		}, Math.max(0, (this.localTaskNetworkRetryAt || 0) - Date.now()));
		this.localTaskQueueTimer?.unref?.();
	},

	drainLocalTaskQueue() {
		if (this.localTaskQueuePromise) return this.localTaskQueuePromise;
		if (!this.checkHostNetworkCapability()) return Promise.resolve();
		if (Date.now() < (this.localTaskNetworkRetryAt || 0)) { this.scheduleLocalTaskQueue(); return Promise.resolve(); }
		if (this.isUnloading || this.rectoPluginUpdateInstalling || this.activeOperation || this.settings?.paperReimport
			|| !this.hasBackendAccountSession() || !this.hasCloudProcessingConsent()) return Promise.resolve();
		const work = async () => {
			while (!this.isUnloading && !this.rectoPluginUpdateInstalling && !this.activeOperation && !this.settings?.paperReimport
				&& Date.now() >= (this.localTaskNetworkRetryAt || 0)) {
				const first = (this.localTaskIntents || []).find(item => item.state === "waiting"
					&& item.accountId === this.settings.backendUserId && item.backendBaseUrl === this.settings.backendBaseUrl);
				if (!first) break;
				const items = this.localTaskIntents.filter(item => item.batchId === first.batchId && item.state === "waiting");
				await this.withOperationContext("local-task-queue", async operation => {
					operation.localIntentIds = new Set(items.map(item => item.id));
					try {
						if (!this.beginOperation(__recto_ui_i18n.rectoUiText("task.cloudProcessing"), { silent: true, operation })) return;
						operation.queuedRemaining = items.length;
						const valid = [], changed = [];
						for (const item of items) {
							// Cancellation may have won the serialized save before this executor.
							if (!this.localTaskIntents.some(entry => entry.id === item.id)) continue;
							try {
								if (__recto_reader_compare.rectoResourcePath(item.libraryBase) !== __recto_reader_compare.rectoResourcePath(this.settings.baseFolder || "")) throw new Error("Library changed");
								this.claimTaskResources(item.task, operation);
								if (await this.localTaskInputHash(item.task, { operation }) !== item.inputHash) throw new Error("Source changed");
								if (item.sidecarHash && !__recto_document_alignment.isRectoMarkdownTranslationTask(item.task)
									&& __recto_document_metadata.documentContentHash(await this.readLocalPaperSidecarText(item.task.stem, item.task, operation)) !== item.sidecarHash) throw new Error("Sidecar changed");
								this.throwIfUnloaded(operation);
								if (this.localTaskIntents.some(entry => entry.id === item.id && entry.state === "waiting")) valid.push(item);
							} catch (error) {
								this.throwIfUnloaded(operation);
								if (__recto_diagnostics.isCancellationError(error, this.getActiveSignal(operation)) || this.isUnloading) throw error;
								if (!this.localTaskIntents.some(entry => entry.id === item.id)) continue;
								await this.updateLocalTaskIntents(previous => previous.map(entry => entry.id === item.id ? { ...entry, state: "blocked", failure: "source" } : entry));
								changed.push(item.task);
								this.taskFeedback?.remember({ task: item.task, status: "blocked", reason: __recto_ui_i18n.rectoUiText("queue.sourceChanged") });
							}
						}
						if (changed.length) {
							this.notificationBatches?.cancel(changed);
							__recto_ui_i18n.showRectoNotice(__recto_ui_i18n.rectoUiText("notice.sourceChanged", { count: changed.length }), { tone: "attention" });
						}
						if (!valid.length) return;
						const ids = new Set(valid.map(item => item.id));
						const tasks = valid.map(item => ({ ...item.task, localInputHash: item.inputHash, localIntentId: item.id,
							...(item.sidecarHash ? { translationSidecarHash: item.sidecarHash } : {}) }));
						try {
							const execute = () => this.runBackendBatchWithTasks(tasks, { batchConfirmed: true, localQueueExecution: true, operation });
							await (this.diagnosticScope ? this.diagnosticScope.run({ operationId: tasks[0].diagnosticOperationId,
								userId: tasks[0].diagnosticUserId, operation: "batch", taskId: null, itemId: null }, execute) : execute());
						} finally {
							// Entries whose receipt was saved are already gone. Keep unsubmitted
							// failures visible, rather than automatically creating another task.
							await this.updateLocalTaskIntents(previous => previous.flatMap(item => {
								if (!ids.has(item.id)) return [item];
								if (item.failure === "creation") return [{ ...item, state: "blocked" }];
								if (operation.stopAfterCurrent) return [];
								if (this.isUnloading || operation.account.backendUserId !== this.settings.backendUserId) return [{ ...item, state: "waiting" }];
								if (operation.networkDeferred && item.state === "waiting") return [item];
								return [{ ...item, state: "blocked", failure: "execution" }];
							}));
						}
					} finally {
						if ((this.localTaskIntents || []).some(item => operation.localIntentIds.has(item.id) && item.state === "executing")) {
							await this.updateLocalTaskIntents(previous => previous.map(item => operation.localIntentIds.has(item.id) && item.state === "executing"
								? { ...item, state: item.failure === "creation" ? "blocked" : "waiting" } : item));
						}
					}
				}, { independent: true });
			}
		};
		// A microtask installs the single-instance marker before the first await.
		const run = Promise.resolve().then(() => this.diagnosticScope ? this.diagnosticScope.run(null, work) : work());
		this.localTaskQueuePromise = run.finally(() => {
			this.localTaskQueuePromise = null; this.notifyTaskQueueChanged();
			if (this.localTaskNetworkRetryAt > Date.now()) this.scheduleLocalTaskQueue();
		});
		return this.localTaskQueuePromise;
	},

	deferLocalTaskQueueForNetwork(operation = this.operationScope?.getStore()) {

		if (!operation?.localIntentIds) return;
		operation.networkDeferred = true;
		this.localTaskNetworkBackoff = Math.min(60000, (this.localTaskNetworkBackoff || 7500) * 2);
		this.localTaskNetworkRetryAt = Date.now() + this.localTaskNetworkBackoff;
	},

	async cancelLocalTaskIntent(id) {
		if (this.isUnloading || this.rectoPluginUpdateInstalling) return false;
		return await this.withOperationContext("cancel-local-intent", async () => {
			let cancelled = false, removed;
			await this.updateLocalTaskIntents(previous => {
				this.throwIfUnloaded();
				return previous.filter(item => {
					if (item.id !== id || item.state === "executing") return true;
					cancelled = true; removed = item.task; return false;
				});
			});
			if (removed) this.notificationBatches?.cancel([removed]);
			this.syncLocalQueuedRemaining();
			if (cancelled) __recto_ui_i18n.showRectoNotice(__recto_ui_i18n.rectoUiText("queue.cancelled"), { tone: "neutral" });
			return cancelled;
		}, { independent: true });
	},

	syncLocalQueuedRemaining() {
		const operation = this.activeOperation;
		if (!operation?.localIntentIds) return;
		const count = (this.localTaskIntents || []).filter(item => operation.localIntentIds.has(item.id) && item.state === "waiting").length;
		operation.queuedRemaining = count;
		if (this.activeStatusProgress?.operation === operation) this.activeStatusProgress.setQueuedRemaining(count);
	},

	async claimLocalTaskIntentForExecution(task, operation = this.operationScope?.getStore()) {
		if (!task.localIntentId) return true;

		let claimed = false;
		await this.updateLocalTaskIntents(previous => {
			this.throwIfUnloaded(operation);
			if (!operation?.localIntentIds?.has(task.localIntentId) || operation.stopAfterCurrent) return previous;
			return previous.map(item => {
				if (item.id !== task.localIntentId || item.state !== "waiting") return item;
				claimed = true;
				return { ...item, state: "executing" };
			});
		});
		this.syncLocalQueuedRemaining();
		return claimed;
	},

	async runBackendBatchWithTasksUnlocked(tasks, options = {}) {
		const operation = options.operation || this.operationScope?.getStore();
		const s = this.settings;
		// 拒绝云端确认（或按 Esc 关掉）不能一声不吭地返回：用户刚点过转换/翻译，界面毫无反应
		// 与「点坏了」分不开。措辞与库外 PDF 那条入口一致。
		if (!(await this.ensureCloudProcessingConsent({ interactive: true }))) {
			await this.diagnosticExit("CLOUD_CONSENT_DECLINED", "cancelled");

			return;
		}
		this.throwIfUnloaded(operation);
		if (!tasks || !tasks.length) { await this.diagnosticExit("NO_TASKS", "skipped"); __recto_ui_i18n.showRectoNotice(__recto_ui_i18n.rectoUiText("task.noTasks"), { tone: "attention" }); return; }
		// 整批都跑在用户自己的服务上（MinerU + OpenAI 兼容接口）时，一次 Recto 账号
		// 都不需要：既不登录、也不扣额度。只有真正要走 Recto 后端的那一步才要求登录。
		const providerPlan = this.providerPlanForTasks(tasks);
		const fullyLocalBatch = !providerPlan.needsRectoCloud && !providerPlan.needsRectoTranslation;
		if (!fullyLocalBatch && !this.hasBackendAccountSession()) { await this.diagnosticExit("SESSION_REQUIRED"); __recto_ui_i18n.showRectoNotice(__recto_ui_i18n.rectoUiText("external.signIn"), { tone: "attention" }); return; }
		tasks = tasks.map(task => ({ ...task, recordId: task.recordId || task.folder || task.name,
			...(!task.translateOnly && !task.postprocessProfile ? { postprocessProfile: operation?.processingChoices.postprocessProfile || this.getBackendPostprocessProfile() } : {}) }));
		const selection = await this.prepareRunnableBackendTasks(tasks, { operation });
		this.reportSkippedBackendTasks(selection.skipped, selection.runnable.length, operation);
		tasks = selection.runnable;
		if (!tasks.length) { await this.diagnosticExit("NO_RUNNABLE_TASKS", "skipped"); return; }
		// 只翻译的批次没有 PDF，走的是 Sidecar 上传；其余每一篇都必须有本地 PDF 可上传。
		let translateOnly = tasks.every(task => task.translateOnly === true);
		if (!options.batchConfirmed && tasks.length > 1 && translateOnly) {
			if (!(await this.confirmBackendTranslationRun(tasks))) { await this.diagnosticExit("USER_CANCELLED", "cancelled");
				return;
			}
		} else if (!options.batchConfirmed && tasks.length > 1 && !(await this.confirmBackendRealProviderRun(tasks))) { await this.diagnosticExit("USER_CANCELLED", "cancelled");
			return;
		}
		// T84-S：翻译任意 Markdown 与论文库无关——产物落在**原文同目录**。没配过论文库的用户
		// 只想翻一篇剪藏，不该被论文库校验拦下，更不该因此凭空多出一个「论文库」空目录
		// （与写回那里跳过 `recto/` 是同一条产品前提：默认不碰用户的文件）。
		const markdownOnly = tasks.every(task => __recto_document_alignment.isRectoMarkdownTranslationTask(task));
		const base = markdownOnly ? "" : this.getValidatedBaseFolderOrNotice();
		if (!markdownOnly && !base) { await this.diagnosticExit("LIBRARY_PATH_INVALID"); return; }
		this.throwIfUnloaded(operation);
		// 纯本地批次不进入账号绑定的在途队列：队列是为「已付费、可恢复」的云端任务准备的，
		// 本地任务没有回执可登记，直接在当前批次里跑完。
		const directLocalRun = fullyLocalBatch && !options.localQueueExecution;
		if (!options.localQueueExecution && !fullyLocalBatch) return await this.enqueueLocalTaskIntents(tasks, { operation: operation });
		const started = this.beginOperation(__recto_ui_i18n.rectoUiText("task.cloudProcessing"), { reuseCurrent: options.localQueueExecution === true || directLocalRun, operation });
		if (!started) { await this.diagnosticExit("OPERATION_BUSY"); return; }
		let modal = null;
		let suspended = false;
		let exemptedCount = 0;
		const results = [];
		const notificationTasks = tasks;
		this.notificationBatches?.start(tasks);
		try {
			const reserved = [], conflicts = [];
			for (const task of tasks) {
				try { this.claimTaskResources(task, operation); reserved.push(task); }
				catch (error) {
					if (error.code !== "RECTO_RESOURCE_BUSY") throw error;
					conflicts.push({ task, reason: "pending" });
				}
			}
			this.reportSkippedBackendTasks(conflicts, reserved.length, operation);
			tasks = reserved;
			if (!tasks.length) { await this.diagnosticExit("NO_RUNNABLE_TASKS", "skipped"); return; }
			if (!fullyLocalBatch) await this.ensureBackendAccountSession({ timeout: 30000 }, operation);
			// Confirmation can outlive a recovery or another local change. Recheck under the existing lock.
			const rechecked = await this.prepareRunnableBackendTasks(tasks, { operation });
			this.reportSkippedBackendTasks(rechecked.skipped, rechecked.runnable.length, operation);
			tasks = rechecked.runnable;
			if (!tasks.length) { await this.diagnosticExit("NO_RUNNABLE_TASKS", "skipped"); return; }
			translateOnly = tasks.every(task => task.translateOnly === true);
			if (!this.stemReservations) this.stemReservations = new Map();
			if (!this.externalStemReservations) this.externalStemReservations = new Set();
			this.suspendPaperJsonlRefresh();
			suspended = true;
			const wantsTranslation = translateOnly || tasks.some(task => this.wantsTranslationForTask(task));
			modal = new __recto_tasks_ui.StatusBarProgress(
				this,
				tasks.length,
				translateOnly ? "翻译" : (wantsTranslation ? "转换并翻译" : "转换"),
				// 篇间按文件字节数加权：等分会让 40 页和 4 页推动同样多的进度。
				tasks.map(task => Number(task && task.fileSize) || 0)
			);
			modal.setWantsTranslation(wantsTranslation);
			modal.translateOnly = translateOnly;
			// T84：库外任务不请求摘要，进度条里也不该显示摘要那一段。
			modal.setWantsSummary(tasks.some(task => task.requestSummary === true));
			modal.enableCancel(operation);
			modal.log(`开始处理 ${tasks.length} 篇论文`);
			if (base) await this.ensureFolder(base, { operation });

			let stoppedEarly = 0;
			for (let index = 0; index < tasks.length; index++) {
				this.throwIfUnloaded(operation);
				// 软取消只在「下一篇之前」生效：在跑的那篇已经提交、可能已扣费，必须让它跑完写回。
				modal.setQueuedRemaining(tasks.length - index - 1);
				if (this.shouldStopBeforeNextItem(operation)) {
					stoppedEarly = tasks.length - index;
					await this.diagnosticExit("QUEUED_ITEMS_CANCELLED", "cancelled", { items: stoppedEarly });
					modal.log(`已按用户请求取消尚未开始的 ${stoppedEarly} 篇`);
					break;
				}
				const task = tasks[index];
				await this.withDiagnosticItem(task, async () => {
				let backendTaskId = "";
				try {
					if (!await this.claimLocalTaskIntentForExecution(task, operation)) return;
					modal.setTask(task);
					if (task.localInputHash && (await this.localTaskInputHash(task, { operation }) !== task.localInputHash
						|| (task.translationSidecarHash && !__recto_document_alignment.isRectoMarkdownTranslationTask(task)
							&& __recto_document_metadata.documentContentHash(await this.readLocalPaperSidecarText(task.stem, task, operation)) !== task.translationSidecarHash))) {
						throw Object.assign(__recto_ui_i18n.createRectoUiError("queue.sourceChanged", { name: task.name || task.recordId }), { code: "SOURCE_REVISION_MISMATCH" });
					}
					if (task.translateOnly) {
						const phase = this.usesLocalTranslationProvider()
							? await this.runLocalTranslationTask(task, task.stem, modal, operation)
							: await this.runBackendTranslationPhase(task, task.stem, modal, operation, id => { backendTaskId = id; });
						if (phase.tailExemption) exemptedCount += 1;
						if (phase.pending) { results.push({ task, status: "pending" }); modal.setProgress(results.length, tasks.length, "云端继续处理"); return; }
						results.push({ task, status: phase.partial ? "partial" : "success", partialKind: phase.partial, stem: phase.stem });
						modal.setProgress(results.length, tasks.length, "done");
						return;
					}
					if (this.usesLocalConversionProvider()) {
						// 本地 PDF→Markdown 服务（MinerU）。写回、命名、前言与图片处理都走
						// 与云端同一段代码，用户看到的产物形状不变。
						modal.setStage("提交", task.name);
						modal.log(`[${index + 1}/${tasks.length}] 提交到 MinerU：${task.name || "未命名论文"}`);
						const stem = await this.runMineruConversionTask(task, modal, operation);
						modal.log(`[${index + 1}/${tasks.length}] 结果已保存到本地`);
						let translationIncomplete = false;
						if (this.wantsTranslationForTask(task) && !this.hasForeignSourceMarkdownForTask(task, stem)) {
							await this.captureOperationDiagnostic({ stage: "translation_phase", outcome: "skipped", code: "SAME_TARGET_LANGUAGE" });
							modal.log(`${stem}：原文是中文，跳过翻译`);
						} else if (this.wantsTranslationForTask(task)) {
							try {
								const phase = await this.runProviderTranslationPhase(task, stem, modal, operation, id => { backendTaskId = id; });
								if (phase.partial) translationIncomplete = true;
							} catch (translationError) {
								translationIncomplete = true;
								await this.diagnosticExit("TRANSLATION_FAILED_AFTER_CONVERSION", __recto_diagnostics.isCancellationError(translationError) ? "cancelled" : "failed");
								await this.captureOperationDiagnostic({ stage: "translation_phase", outcome: __recto_diagnostics.isCancellationError(translationError) ? "cancelled" : "failed", code: "TRANSLATION_FAILED_AFTER_CONVERSION", error: translationError });
								if (__recto_diagnostics.isCancellationError(translationError, this.getActiveSignal(operation))) throw translationError;
								const reason = __recto_diagnostics.getUserFacingErrorMessage(translationError, "翻译未完成，请稍后重试。");
								modal.log(`${task.name || task.recordId}：${reason}`);
							}
						}
						if (await this.cleanupExternalPaperMetadata(task, stem, operation)) modal.log(`${stem}：已清理临时结构信息`);
						results.push({ task, status: translationIncomplete || modal.itemPartial ? "partial" : "success", partialKind: modal.itemPartial || "translation", retryTranslation: translationIncomplete && !modal.itemPartial, stem });
						modal.setProgress(results.length, tasks.length, "done");
						return;
					}
					modal.setStage("提交", task.name);
					// Only new receipts with an input fingerprint may resume their upload.
					task.resumeConversionSubmit = /^[a-f0-9]{64}$/.test(task.localInputHash || "");
					const created = await this.createBackendHostedTask(task, operation);
					if (task.namingVersion === 1 && created.languageContract?.version !== 1) throw new Error(__recto_document_metadata.documentLanguageText("服务未确认文档语言功能，文件未上传。", "The service did not confirm document language support. The file was not uploaded."));
					backendTaskId = created.taskId;
					// Receipt ownership moves from the local intent to recovery before
					// uploading anything. A failed save cannot expose a paid duplicate.
					await this.persistPendingBackendTask(backendTaskId, task, "submitted", { ownerRunId: operation.runId }, operation);
					modal.log(`[${index + 1}/${tasks.length}] 已提交：${task.name || "未命名论文"}`);
					modal.setStage("上传", task.name);
					const uploaded = await this.uploadBackendTaskPdf(backendTaskId, task, operation);
					modal.log(`[${index + 1}/${tasks.length}] 文件已上传`);
					modal.setStage("排队", task.name);
					await this.runBackendRealTask(backendTaskId, operation);
					// 上传前已有登记；这里更新提交后的状态，继续按原 ID 恢复。
					// 打上本次运行的 runId：这一篇正被前台循环盯着，队列条不该把它显示成待恢复的滞留任务。
					await this.persistPendingBackendTask(backendTaskId, task, "submitted", { ownerRunId: operation.runId }, operation);
					const ready = await this.pollBackendTaskStatus(backendTaskId, modal, undefined, operation);
					if (ready.pending) { results.push({ task, status: "pending" }); modal.setProgress(results.length, tasks.length, "云端继续处理"); return; }
					if (__recto_backend_tasks.backendTaskUsedTailExemption(ready)) exemptedCount += 1;
					modal.setStage("取结果", task.name);
					const result = await this.fetchBackendTaskResult(ready.taskId, modal, undefined, operation);
					if (__recto_backend_model.shouldRejectBackendMockResult(result, true)) {
						throw new Error("后端返回 mock 占位结果，已保留任务且未写入本地论文库");
					}
					modal.setStage("写回", task.name);
					const stem = await this.writeBackendTaskResult(task, result, modal, operation);
					// 库外任务不建论文对象，只落去重记录——与重启恢复共用同一段（不变量 22）。
					await this.commitConvertedTaskRecord(task, stem, result, operation);
					const handoff = this.usesLocalTranslationProvider()
						? false
						: await this.prepareBackendTranslationHandoff(ready.taskId, task, stem, operation);
					if (!handoff) {
						await this.completePendingBackendTask(ready.taskId, task, stem, undefined, operation);
					}
					modal.log(`[${index + 1}/${tasks.length}] 结果已保存到本地`);
					// T81-S：转换与翻译是两段独立计费。第二段失败（最常见的是翻译额度不够）
					// 绝不能把已经写好、也已经扣过费的转换成果一起判为失败——如实说明即可。
					// T82-A-S-U：刚写完的正文若是 `ch-*.md`，说明原文就是中文——不跑第二段。
					// 判据与右栏按钮完全一致（磁盘上有没有 `en-*.md`），两处不会漂移。
					let translationIncomplete = false;
					if (this.wantsTranslationForTask(task) && !this.hasForeignSourceMarkdownForTask(task, stem)) {
						await this.captureOperationDiagnostic({ stage: "translation_phase", outcome: "skipped", code: "SAME_TARGET_LANGUAGE", taskId: backendTaskId });
						modal.log(`${stem}：原文是中文，跳过翻译`);
					} else if (this.wantsTranslationForTask(task)) {
						try {
							const phase = this.usesLocalTranslationProvider()
								? await this.runLocalTranslationTask({ ...task, stem }, stem, modal, operation)
								: await this.resumeBackendTranslationHandoff(ready.taskId, { ...task, stem }, modal, operation, id => { backendTaskId = id; });
							if (phase.tailExemption) exemptedCount += 1;
							if (phase.partial) translationIncomplete = true;
							if (phase.pending) { results.push({ task, status: "pending", stem }); modal.setProgress(results.length, tasks.length, "云端继续处理"); return; }
						} catch (translationError) {
							translationIncomplete = true;
							await this.diagnosticExit("TRANSLATION_FAILED_AFTER_CONVERSION", __recto_diagnostics.isCancellationError(translationError) ? "cancelled" : "failed");
							await this.captureOperationDiagnostic({ stage: "translation_phase", outcome: __recto_diagnostics.isCancellationError(translationError) ? "cancelled" : "failed", code: "TRANSLATION_FAILED_AFTER_CONVERSION", error: translationError, taskId: backendTaskId });
							if (__recto_diagnostics.isCancellationError(translationError, this.getActiveSignal(operation))) throw translationError;
							if (__recto_diagnostics.isRetryableBackendRequestError(translationError)) this.deferLocalTaskQueueForNetwork(operation);
							if (__recto_diagnostics.isRetryableBackendRequestError(translationError) && this.pendingBackendTasks?.some(entry =>
								entry.taskId === backendTaskId || task.diagnosticItemId && entry.task?.diagnosticItemId === task.diagnosticItemId)) {
								results.push({ task, status: "pending", stem });
								modal.setProgress(results.length, tasks.length, "云端继续处理");
								return;
							}
							const reason = __recto_diagnostics.getUserFacingErrorMessage(translationError, "翻译未完成，请稍后重试。");
							modal.log(`${task.name || task.recordId}：${reason}`);
							// T84：库外产物不进 Hub，所以不能叫用户去 Hub 重试——那里没有这一篇。
							// 事后补译要等 T84-S，现在只说实话。

						}
					}
					// T84：翻译那一段读完 sidecar 之后才能删它，所以清理排在这里而不是写回里。
					if (await this.cleanupExternalPaperMetadata(task, stem, operation)) modal.log(`${stem}：已清理临时结构信息`);
					results.push({ task, status: translationIncomplete || modal.itemPartial ? "partial" : "success", partialKind: modal.itemPartial || "translation", retryTranslation: translationIncomplete && !modal.itemPartial, stem });
					modal.setProgress(results.length, tasks.length, "done");
				} catch (error) {
					await this.captureOperationDiagnostic({ outcome: __recto_diagnostics.isCancellationError(error) ? "cancelled" : "failed", code: "ITEM_FAILED", error, taskId: backendTaskId });
					await this.diagnosticExit("ITEM_FAILED", __recto_diagnostics.isCancellationError(error) ? "cancelled" : "failed");
					if (__recto_diagnostics.isCancellationError(error, this.getActiveSignal(operation))) {
						if (backendTaskId) {
							await this.backendRequest(`/api/v1/tasks/${encodeURIComponent(backendTaskId)}/cancel`, {
								method: "POST",
								timeout: 10000,
							}, operation).catch(cancelError => {
								if (modal) modal.log(`远程取消未完成：${__recto_diagnostics.getUserFacingErrorMessage(cancelError)}`);
							});
						}
						throw error;
					}
					const reason = __recto_diagnostics.getUserFacingErrorMessage(error, "处理未完成，请稍后重试。");
					const networkFailure = __recto_diagnostics.isRetryableBackendRequestError(error);
					if (networkFailure) this.deferLocalTaskQueueForNetwork(operation);
					const notCreated = networkFailure && error.taskCreationState === "not-sent";
					if (task.localIntentId) await this.updateLocalTaskIntents(previous => previous.map(item =>
						item.id === task.localIntentId && item.state === "executing" ? { ...item, state: notCreated ? "waiting" : "blocked", failure: notCreated ? "" : item.failure || "execution" } : item));
					const recoverable = networkFailure && backendTaskId && this.pendingBackendTasks?.some(entry => entry.taskId === backendTaskId);
					results.push({ task, status: notCreated ? "waiting" : recoverable ? "pending" : "failed", reason });
					modal.log(`${task.name || task.recordId}：${reason}`);
					modal.setProgress(results.length, tasks.length, notCreated ? __recto_ui_i18n.rectoUiText("queue.waiting") : recoverable ? "云端继续处理" : "failed");
				}
				});
				const result = results[results.length - 1];
				if (result?.task === task) this.notificationBatches?.record(result);
				if (result?.status === "success") this.localTaskNetworkBackoff = 0;
				if (result?.task === task) this.taskFeedback?.remember(result);
				this.notifyTaskQueueChanged();
				if (operation.networkDeferred) break;
			}

			await this.save();
			await this.writePaperJsonlIndex({ operation });
			this.clearPendingPaperJsonlRefresh();
			const successCount = results.filter(item => item.status === "success").length;
			const failedCount = results.filter(item => item.status === "failed").length;
			const pendingCount = results.filter(item => item.status === "pending").length;
			const waitingCount = results.filter(item => item.status === "waiting").length;
			const partialCount = results.filter(item => item.status === "partial").length;
			if (pendingCount && !failedCount) await this.diagnosticExit("CLOUD_TASK_PENDING", "stage", { items: pendingCount });
			if (failedCount) await this.diagnosticExit("BATCH_HAS_FAILURES", "failed", { items: failedCount });
			// 日志文件名可能被顺延过（撞上用户的同名笔记），所以提示里报的是真正写到的那个。
			let failureLogPath = "";
			if (failedCount) {
				const failedResults = results.filter(item => item.status === "failed");
				modal.log(`\n转换结果：成功 ${successCount} / 失败 ${failedCount} / 总计 ${tasks.length}`);
				for (const item of failedResults) {
					const record = item.task.recordId || item.task.folder || "未知记录";
					modal.log(`失败：${item.task.name || record} - ${item.reason || "未知错误"}`);
				}
				try {
					failureLogPath = await this.writeConvertLog(modal.logs);
					modal.log(`失败日志已保存: ${failureLogPath}`);
				} catch (logError) {
					modal.log(`⚠ 失败日志未能保存：${__recto_diagnostics.getUserFacingErrorMessage(logError)}`);
				}
			}
			for (const result of results) this.taskFeedback?.remember(result);
			modal.setFinished(failedCount ? `完成，${failedCount} 篇失败` : partialCount ? __recto_ui_i18n.rectoUiText("feedback.partial") : pendingCount ? "云端继续处理" : waitingCount ? __recto_ui_i18n.rectoUiText("queue.waiting") : "已完成", failedCount ? "failed" : partialCount ? "partial" : pendingCount || waitingCount ? "pending" : "success");
			// Credit refresh owns a separate context; it must not hold the next paper's
			// cloud execution slot after all artifacts and queue receipts are saved.
			if (this.hasBackendAccountSession()) {
				void this.withOperationContext("credits-refresh", () => this.refreshBackendCredits({ timeout: 30000 }), { independent: true }).catch(error => {
					if (modal) modal.log(`额度状态暂未刷新：${__recto_diagnostics.getUserFacingErrorMessage(error)}`);
				});
			}
			// T82-A-S：如实告知豁免。不说补了多少点（不变量 13），只说做完了、额度已用完。
			if (exemptedCount) {
				__recto_ui_i18n.setRectoInlineFeedback(this, "settlement", __recto_ui_i18n.rectoUiText("task.exemption", { count: exemptedCount }));
			}
		} catch (error) {
			await this.captureOperationDiagnostic({ outcome: __recto_diagnostics.isCancellationError(error) ? "cancelled" : "failed", code: "BATCH_FAILED", error });
			if (__recto_diagnostics.isRetryableBackendRequestError(error)) this.deferLocalTaskQueueForNetwork(operation);
			await this.diagnosticExit(__recto_diagnostics.isCancellationError(error) ? "USER_CANCELLED" : "BATCH_FAILED", __recto_diagnostics.isCancellationError(error) ? "cancelled" : "failed");
			const cancelled = __recto_diagnostics.isCancellationError(error, operation.controller.signal);
			const reason = __recto_diagnostics.getUserFacingErrorMessage(error, __recto_ui_i18n.rectoUiText("error.remoteTask"));
			let failureLogPath = "";
			if (modal) {
				if (!cancelled) modal.log(`处理已停止：${reason}`);
				if (!cancelled) {
					try {
						failureLogPath = await this.writeConvertLog(modal.logs);
						modal.log(`失败日志已保存: ${failureLogPath}`);
					} catch (logError) {
						modal.log(`⚠ 失败日志未能保存：${__recto_diagnostics.getUserFacingErrorMessage(logError)}`);
					}
				}
				modal.setFinished(cancelled ? "已中止" : "已失败", "failed");
			}
			if (!cancelled && !operation.networkDeferred) {
				for (const task of notificationTasks) if (!results.some(result => result.task === task)) {
					const result = { task, status: "failed", reason };
					results.push(result); this.taskFeedback?.remember(result);
				}
				if (!this.notificationBatches) __recto_ui_i18n.showRectoNotice(reason, { tone: "error" });
			}
		} finally {
			this.notificationBatches?.finish(notificationTasks, results);
			if (suspended) await this.resumePaperJsonlRefresh({ flush: true });
			this.finishOperation(operation);
			// 成功、失败、取消三条路都要刷 Hub：哪怕只成功了一半，那一半也该立刻可见。
			this.refreshHubViews();
			if (Array.isArray(this.pendingBackendTasks) && this.pendingBackendTasks.length) {
				this.schedulePendingBackendTaskRecovery(1000);
			}
		}
	},

	async runBatchWithTasks(tasks, options = {}) {
		return await this.withOperationContext("runBatchWithTasks", operation =>
			this.runBatchWithTasksScoped(tasks, { ...options, operation }), { operation: options.operation });
	},

	async runBatchWithTasksScoped(tasks, options = {}) {
		// Capabilities are also guarded by cloud consent; the downstream batch gate is too late.
		if (!(await this.ensureCloudProcessingConsent({ interactive: true }))) {
			await this.diagnosticExit("CLOUD_CONSENT_DECLINED", "cancelled");

			return;
		}
		await this.ensureDocumentLanguageCapabilities();
		this.throwIfUnloaded(options.operation);
		const preferences = this.settings.documentLanguages;
		const translationTarget = this.applyProviderTranslationTarget(options.translationTarget || options.operation?.translationTarget || preferences.translationTarget);
		if (!translationTarget) { await this.diagnosticExit("PROVIDER_CONFIG_INVALID", "blocked"); return; }
		for (const task of tasks) {
			task.namingVersion = 1;
			task.languageContract = { version: 1, namingVersion: 1, source: null, sourceEvidence: "unknown", target: translationTarget, sourceRevisionId: null, ocrLanguage: "auto", unifiedOutput: true };
		}
		for (const task of tasks) if (task.requestSummary) task.summaryLanguage = task.languageContract.target.id;
		return await this.runBackendBatchWithTasks(tasks, options);
	},

	// Hub 的转换/翻译入口。刻意复用 preparePdfTasks + runBatchWithTasks 这条既有管线，
	// 上传确认、状态栏进度、可取消、额度扣减、失败日志与重启恢复全部沿用，不写平行实现。
	// requestTranslation 只挂在任务对象上（并随任务持久化），不改设置页的全局偏好。
	async runHubBatchForRecords(recordIds, options = {}) {
		return await this.withOperationContext("runHubBatchForRecords", op => { op.intakeOnly = true;
			return this.runHubBatchForRecordsScoped(recordIds, { ...options, operation: op }); }, { operation: options.operation });
	},

	async runHubBatchForRecordsScoped(recordIds, options = {}) {
		const operation = options.operation || this.operationScope?.getStore();
		const wanted = new Set((recordIds || []).map(id => String(id || "")).filter(Boolean));
		if (!wanted.size) { await this.diagnosticExit("NO_SELECTION", "skipped");
			__recto_ui_i18n.showRectoNotice(__recto_ui_i18n.rectoUiText("hub.noSelection"), { tone: "attention" });
			return null;
		}
		if (!this.hasBackendAccountSession()) { await this.diagnosticExit("SESSION_REQUIRED"); __recto_ui_i18n.showRectoNotice(__recto_ui_i18n.rectoUiText("external.signIn"), { tone: "attention" }); return null; }
		if (!this.getValidatedBaseFolderOrNotice()) { await this.diagnosticExit("LIBRARY_PATH_INVALID"); return null; }
		if (await this.blockedByUnsupportedRectoVersion()) { await this.diagnosticExit("PLUGIN_VERSION_UNSUPPORTED"); return null; }
		this.throwIfUnloaded(operation);
		const selection = this.selectRunnableBackendTasks([...wanted].map(recordId => ({ recordId })), { checkPdf: false, operation });
		const available = selection.runnable.length ? await this.preparePdfTasks(selection.runnable.map(task => task.recordId)) : [];
		if (available == null) { await this.diagnosticExit("PDF_PREPARATION_STOPPED", "skipped"); return null; }
		this.throwIfUnloaded(operation);
		const runnableIds = new Set(selection.runnable.map(task => task.recordId));
		const picked = available.filter(task => runnableIds.has(String(task.recordId || task.folder || "")));
		const pickedIds = new Set(picked.map(task => String(task.recordId || task.folder || "")));
		this.reportSkippedBackendTasks([...selection.skipped, ...selection.runnable.filter(task => !pickedIds.has(task.recordId))
			.map(task => ({ task, reason: "unavailable" }))], picked.length);
		if (!picked.length) { await this.diagnosticExit("NO_CONVERTIBLE_PDF", "skipped");
			if (!selection.skipped.length && !selection.runnable.length) __recto_ui_i18n.showRectoNotice(__recto_ui_i18n.rectoUiText("hub.noConvertible"), { tone: "attention" });
			return null;
		}
		const requestTranslation = options.requestTranslation === true;
		// T83-N：profile 在这里定死一次，整批共用同一个值——批次跑到一半用户改了开关，
		// 后半批不该悄悄换一套规则。
		const postprocessProfile = operation?.processingChoices.postprocessProfile || this.getBackendPostprocessProfile();
		return await this.runBatchWithTasks(picked.map(task => ({
			...task, requestTranslation, postprocessProfile,
			requestSummary: requestTranslation && options.requestSummary === true,
			protectExistingTranslation: requestTranslation,
				summaryLanguage: options.summaryLanguage || this.settings.documentLanguages?.summaryLanguage || "zh-CN",
			summaryDepth: options.summaryDepth || "standard",
		})), { operation, batchConfirmed: options.batchConfirmed === true, translationTarget: options.translationTarget });
	},

	/**
	 * T81-S：Hub 的「翻译」入口。同一次点击里可能混着两种论文——未转换的要先转换再译，
	 * 已转换无译文的只译。两组共用本次设置快照；单篇直接执行，多篇统一确认一次。
	 */
	async runHubTranslateForRecords(recordIds, options = {}) {
		return await this.withOperationContext("runHubTranslateForRecords", op => { op.intakeOnly = true;
			return this.runHubTranslateForRecordsScoped(recordIds, op, options); }, { operation: options.operation });
	},

	async runHubTranslateForRecordsScoped(recordIds, operation = this.operationScope?.getStore(), options = {}) {
		if (!(await this.ensureCloudProcessingConsent({ interactive: true }))) {
			await this.diagnosticExit("CLOUD_CONSENT_DECLINED", "cancelled");

			return null;
		}
		await this.ensureDocumentLanguageCapabilities(operation);
		this.throwIfUnloaded(operation);
		const wanted = __recto_zotero_metadata.uniqueStrings((recordIds || []).map(id => String(id || "")));
		if (!wanted.length) { await this.diagnosticExit("NO_SELECTION", "skipped");
			__recto_ui_i18n.showRectoNotice(__recto_ui_i18n.rectoUiText("hub.noSelection"), { tone: "attention" });
			return null;
		}
		if (!this.hasBackendAccountSession()) { await this.diagnosticExit("SESSION_REQUIRED"); __recto_ui_i18n.showRectoNotice(__recto_ui_i18n.rectoUiText("external.signIn"), { tone: "attention" }); return null; }
		if (!this.getValidatedBaseFolderOrNotice()) { await this.diagnosticExit("LIBRARY_PATH_INVALID"); return null; }
		if (await this.blockedByUnsupportedRectoVersion()) { await this.diagnosticExit("PLUGIN_VERSION_UNSUPPORTED"); return null; }

		const translateOnly = [];
		const needConversion = [];
		const skipped = [];
		// 两组之间可能经过很久；设置改动只影响下一次操作，不改变本次摘要或输出目标。
		const batchOptions = { operation, batchConfirmed: true, translationTarget: { ...(operation?.translationTarget || this.settings.documentLanguages.translationTarget) } };
		const choices = operation?.processingChoices;
		const summaryOptions = {
			requestSummary: choices ? choices.requestSummary : this.settings.generateSummaryOnTranslate === true,
			summaryLanguage: batchOptions.translationTarget.id,
			summaryDepth: __recto_backend_model.normalizeBackendChoice(choices ? choices.summaryDepth : this.settings.summaryDepth, __recto_backend_model.BACKEND_SUMMARY_DEPTHS, __recto_settings_defaults.DEFAULT_SETTINGS.summaryDepth),
		};
		for (const recordId of wanted) {
			if (this.hasPendingBackendTaskForRecord(recordId)) { skipped.push({ task: { recordId }, reason: "pending" }); continue; }
			const info = this.folderMap && this.folderMap[recordId];
			const converted = this.convertedFolders.includes(recordId) && info && this.hasConvertedOutput(recordId);
			if (converted && info && info.stem) {
				// 已转换但原文就是中文：既不该翻译，**也绝不能丢进 needConversion 重转一遍**。
				if (this.hasForeignSourceMarkdown(recordId) || info.namingVersion === 1 || this.settings.documentLanguages) translateOnly.push({ recordId, stem: info.stem, info });
				else skipped.push({ task: { recordId }, reason: "unavailable" });
			} else needConversion.push(recordId);
		}
		let tasks = translateOnly.map(item => ({
			...item.info,
			recordId: item.recordId,
			stem: item.stem,
			name: item.info.originalName || item.info.sourceFileName || `${item.stem}.pdf`,
			translateOnly: true,
			requestTranslation: true,
			protectExistingTranslation: true,
			namingVersion: 1,
			languageContract: { version: 1, namingVersion: 1, target: batchOptions.translationTarget, unifiedOutput: true },
		}));
		// Validate local translation inputs before they contribute to the quote or confirmation.
		const prepared = await this.prepareRunnableBackendTasks(tasks, { operation });
		skipped.push(...prepared.skipped);
		tasks = prepared.runnable;
		if (needConversion.length) {
			const available = await this.preparePdfTasks(needConversion);
			if (available == null) { await this.diagnosticExit("PDF_PREPARATION_STOPPED", "skipped"); return null; }
			const checked = await this.prepareRunnableBackendTasks(available, { operation });
			skipped.push(...checked.skipped);
			const scannedIds = new Set(available.map(task => String(task.recordId || task.folder || "")));
			const availableIds = new Set(checked.runnable.map(task => task.recordId));
			for (const recordId of needConversion.filter(id => !scannedIds.has(id))) skipped.push({ task: { recordId }, reason: "unavailable" });
			needConversion.splice(0, needConversion.length, ...needConversion.filter(id => availableIds.has(id)));
		}
		const current = this.selectRunnableBackendTasks([...tasks, ...needConversion.map(recordId => ({ recordId }))], { checkPdf: false, operation });
		skipped.push(...current.skipped);
		const currentIds = new Set(current.runnable.map(task => task.recordId));
		tasks = tasks.filter(task => currentIds.has(task.recordId));
		needConversion.splice(0, needConversion.length, ...needConversion.filter(recordId => currentIds.has(recordId)));
		this.reportSkippedBackendTasks(skipped, tasks.length + needConversion.length, operation);
		if (!tasks.length && !needConversion.length) { await this.diagnosticExit("NO_TRANSLATABLE_SELECTION", "skipped"); return null; }
		const quotedPages = tasks.reduce((total, task) => total + (Number(task.translationQuotePages) || 0), 0);
		const quote = __recto_document_alignment.describeTranslationQuote(this.settings, quotedPages);
		if (this.translationUsesRectoCredits() && quote.active && quote.shortfall > 0) {
			await this.diagnosticExit("INSUFFICIENT_CREDITS", "blocked", { neededPages: quotedPages, availablePages: quote.available, shortfallPages: quote.shortfall });
			__recto_ui_i18n.showRectoNotice(__recto_ui_i18n.rectoUiText("notice.credits", { needed: __recto_backend_tasks.formatTranslationPages(quotedPages), available: __recto_backend_tasks.formatTranslationPages(quote.available) }), { tone: "attention" });
			this.openAccountModal();
			return null;
		}
		const count = tasks.length + needConversion.length;
		if (!options.batchConfirmed && count > 1 && !(await this.confirmHubTaskBatch("translate", count, needConversion.length > 0))) {
			await this.diagnosticExit("USER_CANCELLED", "cancelled"); return null;
		}
		this.throwIfUnloaded(operation);
		if (needConversion.length) await this.runHubBatchForRecords(needConversion, {
			requestTranslation: true, ...summaryOptions, ...batchOptions,
		});
		if (!tasks.length) return null;
		for (const task of tasks) Object.assign(task, summaryOptions);
		return await this.runBatchWithTasks(tasks, batchOptions);
	},
};


module.exports = methods;
