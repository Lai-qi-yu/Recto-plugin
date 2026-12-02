"use strict";

// Ribbon, external PDFs, Zotero import, JSONL, reading state

// Extracted from RectoPlugin methods in main.js lines 20456-21920.

const __recto_backend_model = require("../backend/model.js");
const __recto_diagnostics = require("../diagnostics.js");
const __recto_document_metadata = require("../document/metadata.js");
const __recto_hub_model = require("../hub/model.js");
const __recto_library_external = require("../library/external.js");
const __recto_library_intake = require("../library/intake.js");
const __recto_library_notes = require("../library/notes.js");
const __recto_library_paths = require("../library/paths.js");
const __recto_library_public_api = require("../library/public-api.js");
const __recto_library_setup = require("../library/setup.js");
const __recto_modals = require("../modals.js");
const __recto_net_http = require("../net/http.js");
const __recto_runtime = require("../runtime.js");
const __recto_settings_defaults = require("../settings/defaults.js");
const __recto_sleep = require("../sleep.js");
const __recto_tasks_ui = require("../tasks/ui.js");
const __recto_tours = require("../tours.js");
const __recto_ui_brand = require("../ui/brand.js");
const __recto_ui_i18n = require("../ui/i18n.js");
const __recto_utils = require("../utils.js");
const __recto_zotero_database = require("../zotero/database.js");
const __recto_zotero_metadata = require("../zotero/metadata.js");

const methods = {

	// 缺字段的论文从 Crossref 补（T130 同一条路，只填空缺、不写回 Zotero），给一条汇总提示。
	async fillNoteReferenceMetadata(recordIds) {
		__recto_ui_i18n.showRectoNotice(__recto_ui_i18n.rectoUiText("hub.citeCheck.batchStart", { count: recordIds.length }), { tone: "neutral", brief: true });
		try {
			const results = await this.fillPaperCitationMetadata(recordIds);
			const counts = {};
			for (const result of results) counts[result.status] = (counts[result.status] || 0) + 1;
			const summary = ["filled", "partial", "nothing", "not_found", "network"].filter(status => counts[status])
				.map(status => __recto_ui_i18n.rectoUiText(`hub.citeCheck.batch.${status}`, { count: counts[status] }))
				.join(/^zh/i.test(__recto_ui_i18n.activeRectoUiLocale) ? "，" : ", ");
			__recto_ui_i18n.showRectoNotice(__recto_ui_i18n.rectoUiText("hub.citeCheck.batchDone", { summary }), { tone: counts.filled || counts.partial ? "success" : "attention" });
		} catch {
			__recto_ui_i18n.showRectoNotice(__recto_ui_i18n.rectoUiText("hub.citeCheck.failed"), { tone: "error" });
		}
	},
	registerRibbonButtons() {
		if (this.ribbonIconEls) {
			for (const el of this.ribbonIconEls) el.remove();
		}
		this.ribbonIconEls = [];
		const cfg = { ...__recto_settings_defaults.DEFAULT_SETTINGS.ribbonButtons, ...(this.settings.ribbonButtons || {}) };
		for (const btn of __recto_ui_brand.RIBBON_BUTTONS) {
			if (!cfg[btn.key]) continue;
			const customIcon = !!__recto_ui_brand.HUB_READING_ICON_PATHS[btn.icon];
			const el = this.addRibbonIcon(customIcon ? "columns-2" : btn.icon, __recto_ui_i18n.rectoUiText({ hub: "hub.viewTitle", addPapers: "paperIntake.open", dualPane: "command.toggleDualPane", pdfCompare: "command.togglePdfCompare", externalPdf: "command.convertExternalPdf" }[btn.key]), () => this[btn.action]());
			if (customIcon) {
				__recto_ui_brand.setChromeIcon(el, btn.icon);
				el.querySelector("svg")?.classList.add("svg-icon");
			}
			this.ribbonIconEls.push(el);
		}
	},

	// 选文件夹只能走 Electron 的原生对话框；`webkitdirectory` 那条路会枚举整个 storage
	// （Zotero 库动辄上万个文件），不能用。拿不到对话框时不是静默失败，而是告诉用户改用粘贴路径——
	// T82-D 之前这个方法根本不存在，点「选择文件夹」只会抛一个没人接的 TypeError。
	async pickDirectory(title, defaultPath = "", feedbackOwner = this, feedbackKey = "folder") {
		let dialog = null;
		try {
			const electron = typeof window !== "undefined" && window.require ? window.require("electron") : null;
			dialog = electron && ((electron.remote && electron.remote.dialog) || electron.dialog);
		} catch (error) {
			dialog = null;
		}
		if (!dialog || typeof dialog.showOpenDialog !== "function") {
			__recto_ui_i18n.setRectoInlineFeedback(feedbackOwner, feedbackKey, __recto_ui_i18n.rectoUiText("filePicker.folderUnavailable"));
			return "";
		}
		try {
			const result = await dialog.showOpenDialog({
				title: title || __recto_ui_i18n.rectoUiText("filePicker.folderTitle"),
				defaultPath: defaultPath || undefined,
				properties: ["openDirectory", "dontAddToRecent"],
			});
			if (!result || result.canceled) return "";
			return (Array.isArray(result.filePaths) && result.filePaths[0]) || "";
		} catch (error) {
			__recto_ui_i18n.setRectoInlineFeedback(feedbackOwner, feedbackKey, __recto_ui_i18n.rectoUiText("filePicker.folderFailed"));
			return "";
		}
	},

	// ═══════════════════════════════════════════════════════════════
	// T84 库外 PDF：入口壳（判定与计算都在上面的纯核里）
	// ═══════════════════════════════════════════════════════════════

	// 与 pickDirectory 同一套 Electron 对话框。允许多选：一次选 N 篇之后直接进现有批次运行器，
	// 篇数确认、进度、可取消、失败日志、重启恢复全都是现成的，不需要平行实现。
	async pickExternalPdfFiles() {
		let dialog = null;
		try {
			const electron = typeof window !== "undefined" && window.require ? window.require("electron") : null;
			dialog = electron && ((electron.remote && electron.remote.dialog) || electron.dialog);
		} catch (error) {
			dialog = null;
		}
		if (!dialog || typeof dialog.showOpenDialog !== "function") {
			__recto_ui_i18n.showRectoNotice(__recto_ui_i18n.rectoUiText("filePicker.pdfUnavailable"), { tone: "attention" });
			return [];
		}
		try {
			const result = await dialog.showOpenDialog({
				title: __recto_ui_i18n.rectoUiText("filePicker.pdfTitle"),
				properties: ["openFile", "multiSelections", "dontAddToRecent"],
				filters: [{ name: "PDF", extensions: ["pdf"] }],
			});
			if (!result || result.canceled) return [];
			const paths = Array.isArray(result.filePaths) ? result.filePaths : [];
			return paths
				.map(item => String(item || "").trim())
				.filter(Boolean)
				.filter(item => __recto_runtime.nodePath.extname(item).toLowerCase() === ".pdf")
				.map(item => {
					let size = 0;
					try { size = __recto_runtime.fs.statSync(item).size; } catch { size = 0; }
					return { path: item, name: __recto_runtime.nodePath.basename(item), size };
				});
		} catch (error) {
			__recto_ui_i18n.showRectoNotice(__recto_diagnostics.getUserFacingErrorMessage(error, __recto_ui_i18n.rectoUiText("filePicker.pdfFailed")), { tone: "error" });
			return [];
		}
	},

	/**
	 * 定这一次往哪写，返回 vault 相对路径；拿不到就返回空串（调用方中止）。
	 *
	 * **输出根必须落在 vault 内**，这不是偏好：写回把正文图片改写成 `![[<folder>/images/x.png]]`，
	 * 而 wikilink 只在 vault 内解析——写到 vault 外，正文里每一张图都是死链。所以选到 vault 外
	 * 时如实拒绝，不静默改到别处。
	 */
	async resolveExternalOutputRootForRun(firstSourcePath) {
		const sourceDir = firstSourcePath ? __recto_runtime.nodePath.dirname(String(firstSourcePath)) : "";
		const sourceVaultFolder = sourceDir ? this.getVaultRelativePath(sourceDir) : null;
		const resolved = __recto_library_external.resolveExternalOutputRoot(this.settings.externalOutputMode, {
			fixedFolder: this.settings.externalOutputFolder,
			// getVaultRelativePath 对 vault 外返回 null，对 vault 根返回空串——两种都当「没有可用的
			// 所在目录」，回退到固定目录。
			sourceVaultFolder: sourceVaultFolder || "",
		});
		if (resolved.fellBackFrom === "source") {
			(this.operationScope.getStore().notificationOutput = __recto_ui_i18n.rectoUiText("external.outputFallback", { folder: resolved.root }));
		}
		if (resolved.mode !== "ask") return resolved.root;
		__recto_ui_i18n.setRectoInlineFeedback(this, "folder", "");
		const picked = await this.pickDirectory(__recto_ui_i18n.rectoUiText("external.chooseOutput"), this.app.vault.adapter.basePath);
		if (!picked && this.rectoInlineFeedback?.get("folder")) __recto_ui_i18n.showRectoNotice(this.rectoInlineFeedback.get("folder"), { tone: "error" });
		if (!picked) return "";
		const relative = this.getVaultRelativePath(picked);
		if (relative === null) {
			__recto_ui_i18n.showRectoNotice(__recto_ui_i18n.rectoUiText("external.outputOutside"), { tone: "attention" });
			return "";
		}
		// 库根目录经 getVaultRelativePath 返回空串，而空串会让任务被当成库内任务
		// （见 buildExternalPdfTasks 里那道失败关闭）。所以这里明确要求选一个子文件夹。
		if (!relative) {
			__recto_ui_i18n.showRectoNotice(__recto_ui_i18n.rectoUiText("external.outputAtRoot"), { tone: "attention" });
			return "";
		}
		return relative;
	},

	// 花钱之前问一次。这是**例外路径**，不违反 T84-F 的「单篇零确认」——那条说的是云端知情确认，
	// 这里问的是「同一篇你已经付过一次了，还要再付一次吗」。
	async confirmExternalDuplicateRun(duplicates) {
		const first = duplicates[0];
		return await this.openDecision(() => ({
			title: __recto_ui_i18n.rectoUiText("external.duplicateTitle"),
			intro: __recto_ui_i18n.rectoUiText("external.duplicateIntro", {
				name: first.task.name || __recto_ui_i18n.rectoUiText("external.selectedPdf"),
				more: duplicates.length > 1 ? __recto_ui_i18n.rectoUiText("external.moreDuplicates", { count: duplicates.length - 1 }) : "",
			}),
			details: [
				first.existing.outputFolder ? __recto_ui_i18n.rectoUiText("external.previousOutput", { path: first.existing.outputFolder }) : __recto_ui_i18n.rectoUiText("external.previousOutputUnknown"),
				__recto_ui_i18n.rectoUiText("external.translateInstead"),
			],
			actions: [
				{ label: __recto_ui_i18n.rectoUiText("dialog.cancel"), value: false },
				{ label: __recto_ui_i18n.rectoUiText("external.convertAgain", { count: duplicates.length }), value: true, cta: true },
			],
		}));
	},

	/**
	 * 库外 PDF 转换的唯一入口实现（命令面板 / 可选侧边栏按钮都调它）。
	 *
	 * **不变量 15 为此改写过**：转换原本只有 Hub 详情栏一条入口，但库外 PDF 不在 Hub 里、
	 * Hub 无从选中它，那条不变量在这里无法成立。改写后两条入口仍然共用同一份计费与重复提交
	 * 防护（都走 runBackendBatchWithTasks），不变量真正要守的东西没丢。
	 */
	async convertExternalPdfsFromCommand(options = {}) {
		return await this.withOperationContext("convertExternalPdfsFromCommand", op => { op.intakeOnly = true; return this.convertExternalPdfsFromCommandScoped(options); });
	},

	async convertExternalPdfsFromCommandScoped(options = {}) {
		if (!(await this.ensureCloudProcessingConsent({ interactive: true }))) {
			await this.diagnosticExit("CLOUD_CONSENT_DECLINED", "cancelled");

			return;
		}
		if (!this.hasBackendAccountSession()) { await this.diagnosticExit("SESSION_REQUIRED"); __recto_ui_i18n.showRectoNotice(__recto_ui_i18n.rectoUiText("external.signIn"), { tone: "attention" }); return; }
		const files = await this.pickExternalPdfFiles();
		if (!files.length) { await this.diagnosticExit("FILE_PICKER_CANCELLED", "cancelled"); return; }
		// 多选一定在同一个目录里（一次 showOpenDialog 选不到跨目录的文件），所以「PDF 所在目录」
		// 用第一个文件的目录代表整批是准确的，不是近似。
		const outputRoot = await this.resolveExternalOutputRootForRun(files[0].path);
		if (!outputRoot) { await this.diagnosticExit("OUTPUT_DIRECTORY_CANCELLED", "cancelled"); return; }
		const tasks = __recto_library_external.buildExternalPdfTasks(files, {
			outputRoot,
			keepSourcePdf: this.operationScope?.getStore()?.processingChoices.keepSourcePdf ?? (this.settings.externalKeepSourcePdf === true),
			// **默认不带翻译**：转换与翻译是两段独立计费，默认带上会让用户点一次被扣两段费。
			// 与旧本地处理路径（转换 / 转换并翻译两个动作）和 Hub（两个显式按钮）保持同一个口径：
			// 要译文必须由用户明确选那条命令。
			requestTranslation: options.requestTranslation === true,
		});
		if (!tasks.length) { await this.diagnosticExit("NO_PDF_SELECTED", "skipped"); __recto_ui_i18n.showRectoNotice(__recto_ui_i18n.rectoUiText("external.noPdf"), { tone: "attention" }); return; }
		const { fresh, duplicates } = __recto_library_external.splitExternalDuplicateTasks(tasks, this.externalConversions);
		let selected = fresh;
		if (duplicates.length) {
			if (await this.confirmExternalDuplicateRun(duplicates)) selected = tasks;
			else if (!fresh.length) { await this.diagnosticExit("DUPLICATE_DECLINED", "cancelled");  return; }
		}
		if (!selected.length) { await this.diagnosticExit("NO_TASK_SELECTED", "cancelled");  return; }
		await this.runBatchWithTasks(selected);
	},

	getZoteroDatabasePath() {
		const storage = this.getZoteroStoragePath();
		const dbPath = __recto_runtime.nodePath.join(__recto_runtime.nodePath.dirname(storage), "zotero.sqlite");
		if (!__recto_runtime.fs.existsSync(dbPath)) throw new Error(`找不到 Zotero 数据库: ${__recto_diagnostics.sanitizeLogText(dbPath)}`);
		return dbPath;
	},

	getZoteroStoragePath() {
		const src = String(this.settings.sourceFolder || "").trim();
		if (!src) throw new Error("请先在 Recto 设置中选择 Zotero 数据目录");
		const dataDir = __recto_utils.normalizeZoteroDataDirCandidate(src);
		if (!dataDir) throw new Error("Zotero 数据目录不可访问");
		return __recto_runtime.nodePath.join(dataDir, "storage");
	},

	getZoteroDefaultPathCandidates(options = {}) {
		return __recto_utils.buildZoteroDefaultPathCandidates(options);
	},

	autoFillDetectedZoteroSourceIfNeeded(settings = this.settings) {
		if (!settings || settings.sourceFolder) return null;
		let candidates = [];
		try {
			candidates = this.getZoteroDefaultPathCandidates();
		} catch (error) {
			console.warn("Recto: Zotero default path detection failed", __recto_diagnostics.getSanitizedErrorMessage(error));
			return null;
		}
		const candidate = __recto_utils.selectZoteroSourceCandidate(candidates);
		if (!candidate || !candidate.storageDir) return null;
		const storage = this.normalizeZoteroSourceFolder(candidate.storageDir);
		if (!__recto_utils.isReadableZoteroSource(storage)) return null;
		settings.sourceFolder = this.normalizeZoteroSourceFolder(storage);
		const savePromise = (async () => this.save())().catch(() => {
			if (settings.sourceFolder === storage) settings.sourceFolder = "";
			__recto_ui_i18n.setRectoInlineFeedback(this, "zotero", __recto_ui_i18n.rectoUiText("settings.zoteroSaveFailed"));
			return false;
		});
		return { ...candidate, storageDir: storage, savePromise };
	},

	normalizeZoteroSourceFolder(raw) {
		const dataDir = __recto_utils.normalizeZoteroDataDirCandidate(raw);
		return dataDir ? __recto_runtime.nodePath.join(dataDir, "storage") : "";
	},

	assertZoteroStorageRootAccessible() {
		const storage = this.getZoteroStoragePath();
		try {
			if (!__recto_runtime.fs.statSync(storage).isDirectory()) throw new Error("不是文件夹");
			__recto_runtime.fs.accessSync(storage, __recto_runtime.fs.constants.R_OK);
		} catch (e) {
			throw new Error(`Zotero storage 不可访问，已取消同步以避免误删: ${__recto_diagnostics.sanitizeLogText(storage)} (${__recto_diagnostics.getSanitizedErrorMessage(e)})`);
		}
		return storage;
	},

	hasCurrentZoteroStoragePdf(folder) {
		const dir = __recto_runtime.nodePath.join(this.getZoteroStoragePath(), folder);
		let stat;
		try {
			stat = __recto_runtime.fs.statSync(dir);
		} catch (e) {
			if (e && (e.code === "ENOENT" || e.code === "ENOTDIR")) return false;
			throw new Error(`Zotero storage 子目录不可访问，已取消同步: ${__recto_diagnostics.sanitizeLogText(dir)} (${__recto_diagnostics.getSanitizedErrorMessage(e)})`);
		}
		if (!stat.isDirectory()) return false;
		let names;
		try {
			names = __recto_runtime.fs.readdirSync(dir);
		} catch (e) {
			throw new Error(`Zotero storage 子目录不可读取，已取消同步: ${__recto_diagnostics.sanitizeLogText(dir)} (${__recto_diagnostics.getSanitizedErrorMessage(e)})`);
		}
		return names.some(name => {
			try {
				if (!String(name || "").toLowerCase().endsWith(".pdf")) return false;
				return __recto_runtime.fs.statSync(__recto_runtime.nodePath.join(dir, name)).isFile();
			} catch (e) {
				if (e && (e.code === "ENOENT" || e.code === "ENOTDIR")) return false;
				throw new Error(`Zotero PDF 文件不可访问，已取消同步: ${__recto_diagnostics.sanitizeLogText(__recto_runtime.nodePath.join(dir, name))} (${__recto_diagnostics.getSanitizedErrorMessage(e)})`);
			}
		});
	},

	openZoteroDatabase() {
		if (!this.hasNodeSqlite)
			throw new Error("当前 Obsidian/Node 运行时不支持 node:sqlite，Zotero 同步不可用");
		let sqlite;
		try { sqlite = require("node:sqlite"); }
		catch {
			throw new Error("当前 Obsidian/Node 运行时不支持 node:sqlite，无法直接读取 Zotero 数据库");
		}
		return new sqlite.DatabaseSync(__recto_library_notes.sqliteFileUri(this.getZoteroDatabasePath()), { readOnly: true });
	},

	getZoteroConnectionState() {
		return this.zoteroLocalConnection?.source === this.settings.sourceFolder ? this.zoteroLocalConnection.state : "";
	},

	// T152：引导「你的论文从哪来」里 Zotero 卡上的「N 篇 · M 个分类」。读的就是一键导入那一份元数据
	// （本地 API 优先，Zotero 没开再只读数据库），只数不写；读不到返回 null，卡上改说「已检测到」。
	async readZoteroLibraryCounts() {
		if (!this.hasNodeSqlite || !this.getZoteroSetupStatusSnapshot().pathConfigured) return null;
		try {
			return __recto_tours.summarizeZoteroLibraryCounts(await this.readZoteroMetadata());
		} catch (error) {
			console.warn("Recto: count zotero library failed", __recto_diagnostics.getSanitizedErrorMessage(error));
			return null;
		}
	},

	async readZoteroMetadata(options = {}) {
		const source = this.settings.sourceFolder;
		const operation = options.operation;
		const validate = () => {
			this.throwIfUnloaded(operation);
			if (source !== this.settings.sourceFolder) throw __recto_zotero_database.zoteroLocalError("ZOTERO_API_CHANGED");
		};
		try {
			validate();
			const metadata = await __recto_zotero_database.readZoteroLocalApiMetadata(this.getZoteroStoragePath(), {
				signal: options.signal || operation?.controller?.signal,
			});
			validate();
			this.zoteroLocalConnection = { source, state: metadata ? "connected" : "closed" };
			if (metadata) return metadata;
			const db = this.openZoteroDatabase();
			try { return __recto_zotero_database.readZoteroMetadataFromDatabase(db); }
			finally { db.close(); }
		} catch (error) {
			if (source === this.settings.sourceFolder && !__recto_diagnostics.isCancellationError(error, options.signal || operation?.controller?.signal)) {
				this.zoteroLocalConnection = { source, state: error.code === "ZOTERO_API_FORBIDDEN" ? "permission" : "error" };
			}
			throw error;
		} finally {
			this.refreshSettingsStatusIfOpen();
		}
	},

	getZoteroFieldsFromTask(task) {
		const out = {};
		for (const key of __recto_backend_model.ZOTERO_TASK_FIELDS) {
			if (task && task[key] != null) out[key] = task[key];
		}
		return out;
	},

	recordSuccessfulConversion(task, stem, result) {
		const recordId = task.recordId || task.folder;
		const documentId = __recto_document_metadata.normalizeRectoUuid(task && task.documentId);
		const sourceRevisionId = __recto_document_metadata.normalizeRectoUuid(task && task.sourceRevisionId);
		// T83-L：后端报的「这一篇还剩几个未识别符号」。旧结果没有这个字段，此时**什么都不写**——
		// 写成 0 就是把「没测过」说成「一个都没有」，而这个数正是要给用户看的诚实度指标。
		const unrecognized = Number(result && result.metadata && result.metadata.unrecognizedSymbolCount);
		if (!this.convertedFolders.includes(recordId)) this.convertedFolders.push(recordId);
		this.folderMap[recordId] = {
			...(this.folderMap[recordId] || {}),
			...(task.namingVersion === 1 ? { namingVersion: 1, sourcePath: task.sourcePath, sourceContentHash: task.sourceContentHash,
				sourceLanguage: task.languageContract.source, sourceLanguageEvidence: task.languageContract.sourceEvidence } : {}),
			...this.getZoteroFieldsFromTask(task),
			stem,
			originalName: task.name,
			sourceFileName: task.sourceFileName || task.name,
			conversionStatus: "converted",
			// T86-C：库内论文此前只记「转没转」，不记「什么时候转的」，Hub 的「最近」因此少一个轴。
			// **每次转换都覆盖**——要的是最近一次，不是第一次（与 `zoteroImportedAt` 的 first-write-wins
			// 相反，那个记的是「什么时候进的库」，重导入不该把它刷新）。
			convertedAt: new Date().toISOString(),
			...(documentId ? { documentId } : {}),
			...(sourceRevisionId ? { sourceRevisionId } : {}),
			...(Number.isInteger(unrecognized) && unrecognized >= 0 ? { unrecognizedSymbolCount: unrecognized } : {}),
		};
	},

	// T155：一次读文件同时拿 frontmatter 与一句话简述（Hub 搜索与详情栏都用），不为简述再读一遍。
	readSummaryMeta(summaryPath) {
		try {
			const abs = __recto_runtime.nodePath.join(this.app.vault.adapter.basePath, summaryPath);
			const text = __recto_runtime.fs.readFileSync(abs, "utf-8");
			return { meta: __recto_zotero_metadata.parseSimpleFrontmatter(text), brief: __recto_library_paths.extractSummaryBrief(text) || "" };
		} catch {
			return { meta: {}, brief: "" };
		}
	},

	getSummaryPathForStem(stem) {
		const base = this.getValidatedBaseFolder();
		const current = __recto_library_paths.getSummaryVaultPath(base, stem);
		if (this.app && this.app.vault && this.app.vault.getAbstractFileByPath(current)) return current;
		const legacy = __recto_library_paths.getLegacySummaryVaultPath(base, stem);
		if (this.app && this.app.vault && this.app.vault.getAbstractFileByPath(legacy)) return legacy;
		return current;
	},

	getPaperJsonlPath() {
		return __recto_runtime.obsidian.normalizePath(`${this.getValidatedBaseFolder()}/${__recto_settings_defaults.PAPER_JSONL_FILE}`);
	},

	getPaperJsonlEntries() {
		return __recto_library_paths.buildPaperJsonlEntries({
			documentArtifacts: this.settings?.documentArtifacts,
			sourceFormatBaselines: this.settings?.sourceFormatBaselines,
			vaultBasePath: this.app.vault.adapter.basePath,
			baseFolder: this.getValidatedBaseFolder(),
			folderMap: this.folderMap,
			readingStates: this.readingStates,
			rectoCollections: this.rectoCollections,
			convertedFolders: this.convertedFolders,
			paperNaming: this.settings?.paperNaming,
		});
	},

	async writePaperJsonlIndex(options = {}) {
		return await this.withOperationContext("writePaperJsonlIndex", operation => this.writePaperJsonlIndexScoped(operation), options);
	},

	async writePaperJsonlIndexScoped(operation = this.operationScope?.getStore()) {
		const pending = (this.paperJsonlWritePromise || Promise.resolve()).then(() =>
			this.operationScope.run(operation, () => this.writePaperJsonlIndexOnce(operation)));
		this.paperJsonlWritePromise = pending.catch(() => {});
		return await pending;
	},

	async writePaperJsonlIndexOnce(operation = this.operationScope?.getStore()) {
		this.throwIfUnloaded(operation);
		const base = this.getValidatedBaseFolder();
		await this.ensureFolder(base, { operation });
		this.throwIfUnloaded(operation);
		const path = this.getPaperJsonlPath();
		const file = this.app.vault.getAbstractFileByPath(path);
		let previous = "";
		if (file) {
			previous = await this.app.vault.read(file);
			this.throwIfUnloaded(operation);
		}
		// 读完旧文件再取条目：await 期间论文对象可能已变，取晚一点才是最新的。
		const entries = this.getPaperJsonlEntries();
		const content = __recto_library_paths.serializePaperJsonl(entries);
		if (file) {
			if (previous !== content) await this.app.vault.modify(file, content);
		} else {
			await this.app.vault.create(path, content);
		}
		// T139：公开事件 library-changed，带新增 / 移除 / 改动字段；只在内容真的变了时发。
		if (previous !== content) __recto_library_public_api.emitRectoLibraryChanged(this.app.workspace, previous, entries, path);
		return path;
	},

	async recoverZoteroImportProjections() {
		if (!this.zoteroImportProjectionPending) return false;
		await this.writePaperJsonlIndex();
		this.zoteroImportProjectionPending = false;
		try {
			await this.save();
		} catch (error) {
			this.zoteroImportProjectionPending = true;
			throw error;
		}
		return true;
	},

	suspendPaperJsonlRefresh() {
		this.paperJsonlRefreshSuspended = Math.max(0, Number(this.paperJsonlRefreshSuspended) || 0) + 1;
	},

	clearPendingPaperJsonlRefresh() {
		this.paperJsonlRefreshPending = false;
		if (this.paperJsonlRefreshTimer) {
			clearTimeout(this.paperJsonlRefreshTimer);
			this.paperJsonlRefreshTimer = null;
		}
	},

	async resumePaperJsonlRefresh(options = {}) {
		this.paperJsonlRefreshSuspended = Math.max(0, (Number(this.paperJsonlRefreshSuspended) || 0) - 1);
		if (this.paperJsonlRefreshSuspended || !options.flush || !this.paperJsonlRefreshPending) return;
		this.clearPendingPaperJsonlRefresh();
		try {
			await this.writePaperJsonlIndex();
		} catch (error) {
			console.warn("Recto: flush papers.jsonl refresh failed", __recto_diagnostics.getSanitizedErrorMessage(error));
		}
	},

	// T83-I：摘要可选之后，索引的判据不再只有 br-*.md——只出正文的论文靠 en-/ch- 现身，
	// 所以刷新时必须一起认这两个前缀，否则关掉摘要转出来的论文在手动增删时索引不会随之更新。
	isPaperIndexMarkdownPath(filePath) {
		const base = this.getValidatedBaseFolder();
		const normalized = __recto_runtime.obsidian.normalizePath(String(filePath || ""));
		const basePrefix = __recto_zotero_metadata.toVaultFolderPrefix(base);
		const legacyNestedPrefix = __recto_zotero_metadata.toVaultFolderPrefix(`${base}/${__recto_settings_defaults.LEGACY_CONVERTED_DIR}`);
		const legacyPrefix = __recto_zotero_metadata.toVaultFolderPrefix(`${base}/摘要`);
		if (normalized.startsWith(legacyPrefix) && normalized.toLowerCase().endsWith(".md")) return true;
		if (!normalized.startsWith(basePrefix) || !normalized.toLowerCase().endsWith(".md")) return false;
		const fileName = __recto_runtime.nodePath.basename(normalized);
		const watched = [__recto_settings_defaults.SUMMARY_FILE_PREFIX, __recto_settings_defaults.EN_MARKDOWN_PREFIX, __recto_settings_defaults.CH_MARKDOWN_PREFIX];
		const registered = Object.entries(this.settings?.documentArtifacts || {}).some(([source, entry]) => source === normalized || Object.values(entry.translations || {}).some(record => record.path === normalized));
		if (!registered && !fileName.startsWith("src-") && !watched.some(prefix => fileName.startsWith(prefix))) return false;
		if (normalized.startsWith(legacyNestedPrefix)) return true;
		const rel = normalized.substring(basePrefix.length);
		return rel.split("/").length === 2;
	},

	schedulePaperJsonlRefresh(filePath) {
		if (!this.isPaperIndexMarkdownPath(filePath)) return;
		if (this.paperJsonlRefreshSuspended) {
			this.paperJsonlRefreshPending = true;
			return;
		}
		if (this.paperJsonlRefreshTimer) clearTimeout(this.paperJsonlRefreshTimer);
		this.paperJsonlRefreshTimer = setTimeout(() => {
			this.paperJsonlRefreshTimer = null;
			void this.writePaperJsonlIndex().catch((error) => {
				console.warn("Recto: refresh papers.jsonl failed", __recto_diagnostics.getSanitizedErrorMessage(error));
			});
		}, 300);
	},

	registerPaperJsonlWatchers() {
		const vault = this.app.vault;
		const refreshNotes = file => {
			if (String(file?.name || "").startsWith(__recto_settings_defaults.NOTE_FILE_PREFIX)) this.refreshHubViews({ paperNotes: true });
		};
		this.registerEvent(vault.on("create", refreshNotes));
		this.registerEvent(vault.on("delete", refreshNotes));
		this.registerEvent(vault.on("rename", (file, oldPath) => {
			if (String(oldPath || "").split("/").pop().startsWith(__recto_settings_defaults.NOTE_FILE_PREFIX)) this.refreshHubViews({ paperNotes: true });
			else refreshNotes(file);
		}));
		const refreshOutline = (file, oldPath) => {
			if (this.getPaperNoteStyle() !== "outline") return;
			for (const view of this.getOpenHubViews()) {
				const entry = view.getSelectedEntry?.();
				const paths = [entry?.sourcePath, entry?.translationPath].filter(Boolean);
				if (paths.includes(file?.path) || (oldPath && paths.includes(oldPath))) view.refreshPaperNoteActions({ invalidateOutline: true });
			}
		};
		for (const event of ["create", "modify", "delete", "rename"]) this.registerEvent(vault.on(event, refreshOutline));
		this.registerEvent(vault.on("create", file => this.schedulePaperJsonlRefresh(file && file.path)));
		this.registerEvent(vault.on("modify", file => this.schedulePaperJsonlRefresh(file && file.path)));
		this.registerEvent(vault.on("delete", file => this.schedulePaperJsonlRefresh(file && file.path)));
		this.registerEvent(vault.on("rename", (file, oldPath) => {
			this.trackBaseFolderRename(file, oldPath);
			if (this.isPaperIndexMarkdownPath(oldPath) || this.isPaperIndexMarkdownPath(file && file.path)) {
				this.schedulePaperJsonlRefresh(this.isPaperIndexMarkdownPath(file && file.path) ? file.path : oldPath);
			}
		}));
	},

	/**
	 * 用户在 Obsidian 文件浏览器里给论文库目录改名或拖动时，设置跟着走。
	 *
	 * **只覆盖「经 Obsidian 发起」的改名**，这是查过 Obsidian 自己的实现定下的（1.13.7 的 app.js）：
	 * `trigger("renamed", …)` 全文件只有两处，都在 adapter 的 `rename()` 里——它先给被改名的那个发
	 * 一次，再遍历所有 `startsWith(旧路径 + "/")` 的后代各发一次。而**外部改名**（资源管理器 / git /
	 * 同步盘）走的是另一条路：`reconcileFolderCreation` 与 `removeFile` 只发 `folder-created` /
	 * `folder-removed`，永远不发 `renamed`；插件没加载时更收不到任何事件。那两种处境由
	 * `describeBaseFolderMismatch` 的错位检测兜底，两者是一套设计的两半，别只做一半。
	 *
	 * **必须 O(1)**：一次文件夹改名会逐个后代各发一次事件（200 篇论文上千次），这里只做一次
	 * 字符串比较，不扫盘、不写索引。文件夹自己那一发排在所有后代之前，所以拿第一发就够。
	 *
	 * 改名连带的 wikilink 更新是 Obsidian 自己做的（正文里的图片嵌入写的是
	 * `![[<base>/<stem>/images/x.png]]`，带着基础目录名），插件不重复实现，也不搬文件。
	 */
	// 壳：取值 + 数一层子目录，判定全在 describeBaseFolderMismatch 里。只数直接子目录，
	// 不递归——论文一律是 `<base>/<stem>/`，深扫没有意义还慢。
	getBaseFolderMismatch() {
		const baseFolder = String(this.settings.baseFolder || "").trim();
		const recordCount = Object.keys(this.folderMap || {}).length;
		if (!baseFolder || !recordCount) return null;
		const node = this.app.vault.getAbstractFileByPath(baseFolder);
		if (!node || !node.children) {
			return __recto_library_setup.describeBaseFolderMismatch({ baseFolder, recordCount, baseFolderExists: false });
		}
		const paperFolderCount = node.children.filter(child => child && child.children).length;
		return __recto_library_setup.describeBaseFolderMismatch({ baseFolder, recordCount, baseFolderExists: true, paperFolderCount });
	},

	trackBaseFolderRename(file, oldPath) {
		const previous = String(this.settings.baseFolder || "").trim();
		if (!previous || String(oldPath || "").trim() !== previous) return;
		const next = String((file && file.path) || "").trim();
		if (!next || next === previous) return;
		this.settings.baseFolder = next;
		void this.save();
		this.refreshSettingsStatusIfOpen();

	},

	getReadingStateKey(info, folder) {
		return String(
			(info && (info.zoteroItemKey || info.zoteroAttachmentKey))
			|| folder
			|| ""
		).trim();
	},

	getReadingStatus(key) {
		return __recto_hub_model.normalizeReadingStatus(key && this.readingStates ? this.readingStates[key] : "");
	},

	// T86-C：时间戳走**平行表**而不是把 readingStates 的值改成对象——那份值被 `papers.jsonl`
	// 的两处写入当裸字符串读（`normalizeReadingStatus(readingStates[key])`），改形状会一起坏。
	// 两张表同生共死：切回「未读」时 readingStates 是 delete，时间戳也必须删，否则会留下
	// 「最近读过一篇已经被标回未读的论文」这种自相矛盾的排序结果。
	//
	// **反过来不成立**：`touchPaperReadAt` 只写时间戳、不碰阅读状态。打开过 ≠ 我在读，
	// 圆点是用户自己下的判断，自动翻它之后它就不可信了，而且没法表达「打开过但还没开始读」。
	setReadingStatus(key, status) {
		if (!key) return;
		if (!this.readingStates) this.readingStates = {};
		if (!this.readingTouchedAt) this.readingTouchedAt = {};
		const normalized = __recto_hub_model.normalizeReadingStatus(status);
		if (normalized === "unread") {
			delete this.readingStates[key];
			delete this.readingTouchedAt[key];
		} else {
			this.readingStates[key] = normalized;
			this.readingTouchedAt[key] = new Date().toISOString();
		}
	},

	pruneReadingStates() {
		for (const id of Object.keys(this.paperFlags || {})) {
			if (!Object.prototype.hasOwnProperty.call(this.folderMap || {}, id)) delete this.paperFlags[id];
		}
		if (!this.readingStates) this.readingStates = {};
		if (!this.readingTouchedAt) this.readingTouchedAt = {};
		const validKeys = new Set(
			Object.entries(this.folderMap || {})
				.map(([folder, info]) => this.getReadingStateKey(info, folder))
				.filter(Boolean)
		);
		for (const key of Object.keys(this.readingStates)) {
			if (!validKeys.has(key)) delete this.readingStates[key];
		}
		for (const key of Object.keys(this.readingTouchedAt)) {
			if (!validKeys.has(key)) delete this.readingTouchedAt[key];
		}
	},

	// ── 「打开过」这个信号（T86-C 第二轮） ───────────────────────────────
	//
	// 在此之前插件**根本不知道用户读了哪篇**：`openHubPaper` 只负责把文件开出来，
	// 阅读状态圆点是唯一的写入口。于是「打开一篇 PDF 翻到最后」什么都不会记下。
	// 这一段补的就是那个信号：打开这篇论文的任一文件（PDF / 正文 / 译文 / 摘要 / 笔记）
	// 都算「碰过它」，与从哪儿打开的无关——Hub、文件树、快速切换、正文里的链接都算。

	// `论文库/<stem>/...` → recordId。stem 就是目录名（数据契约：转换后永不改名），
	// 所以取 baseFolder 之后的第一段去 folderMap 里反查即可。orphaned 的让位给正常的。
	resolveRecordIdForVaultPath(filePath) {
		const normalized = __recto_runtime.obsidian.normalizePath(String(filePath || ""));
		if (!normalized) return "";
		// `getValidatedBaseFolder` 在论文库路径没配好时是**抛异常**的。这里挂在 `file-open` 上，
		// 抛出去就是 vault 里每打开一个文件报一次错，而这个信号本身完全不重要——配好之前
		// 安静地什么都不记就是对的。
		let basePrefix = "";
		try {
			basePrefix = __recto_zotero_metadata.toVaultFolderPrefix(this.getValidatedBaseFolder());
		} catch (error) {
			return "";
		}
		if (!normalized.startsWith(basePrefix)) return "";
		const stem = normalized.substring(basePrefix.length).split("/")[0];
		if (!stem) return "";
		let found = "";
		for (const [recordId, info] of Object.entries(this.folderMap || {})) {
			if (!info || info.stem !== stem) continue;
			if (info.zoteroSyncState !== "orphaned") return recordId;
			if (!found) found = recordId;
		}
		return found;
	},

	// 打开一篇论文就盖一个时间戳。**不改阅读状态**（见 setReadingStatus 上面那段）。
	touchPaperReadAt(filePath) {
		// 启动恢复会把上次开着的标签重新打开，Obsidian 大概率也会为它们发 file-open。
		// 不挡的话每次重启 Obsidian ＝ 把所有开着的论文全部盖成「刚刚读过」，
		// 「最近」这一栏当场失去意义。所以监听在 onLayoutReady 之后才挂，再压一段静默期。
		if (!this.paperOpenTrackingFrom || Date.now() < this.paperOpenTrackingFrom) return;
		const recordId = this.resolveRecordIdForVaultPath(filePath);
		if (!recordId) return;
		const key = this.getReadingStateKey(this.folderMap[recordId], recordId);
		if (!key) return;
		if (!this.readingTouchedAt) this.readingTouchedAt = {};
		// 同一篇短时间内反复打开（来回切标签、对照阅读）不必每次都写盘。
		const previous = Date.parse(this.readingTouchedAt[key] || "");
		const now = Date.now();
		if (Number.isFinite(previous) && now - previous < __recto_hub_model.HUB_ACTIVITY_RESTAMP_MIN_MS) return;
		this.readingTouchedAt[key] = new Date(now).toISOString();
		this.schedulePaperActivitySave();
	},

	// 打开文件是高频动作，每次都 `save()` 等于把整份 data.json（含 folderMap）反复写盘。
	// 攒一下再写；丢掉最后一次时间戳的代价只是一篇论文晚一点进「最近」。
	schedulePaperActivitySave() {
		if (this.paperActivitySaveTimer) clearTimeout(this.paperActivitySaveTimer);
		this.paperActivitySaveTimer = setTimeout(() => {
			this.paperActivitySaveTimer = null;
			void this.save()
				.then(() => this.refreshHubViewsForActivity())
				.catch(error => console.warn("Recto: save reading activity failed", __recto_diagnostics.getSanitizedErrorMessage(error)));
		}, __recto_hub_model.HUB_ACTIVITY_SAVE_DEBOUNCE_MS);
	},

	// **只刷新真的按「最近」在排或在筛的 Hub**。其余情况下这个时间戳不影响任何可见结果，
	// 而 `reload()` 会把列表滚动位置与分块渲染进度一起清掉——从 Hub 点开一篇论文是最常见的
	// 操作，不该顺带把用户滚到一半的列表弹回顶部。
	refreshHubViewsForActivity() {
		for (const view of this.getOpenHubViews()) {
			if (typeof view.dependsOnReadingActivity !== "function" || !view.dependsOnReadingActivity()) continue;
			if (typeof view.reload === "function") view.reload();
		}
	},

	registerReadingStatusClickHandler() {
		const container = this.app.workspace && this.app.workspace.containerEl;
		if (!container) return;
		this.registerDomEvent(container, "click", (event) => {
			void this.handleReadingStatusClick(event).catch((error) => {
				__recto_ui_i18n.showRectoNotice(__recto_diagnostics.getUserFacingErrorMessage(error, __recto_ui_i18n.rectoUiText("settings.readingStatusFailed")), { tone: "error" });
			});
		});
		this.registerDomEvent(container, "keydown", (event) => {
			if (event.key !== "Enter" && event.key !== " ") return;
			void this.handleReadingStatusClick(event).catch((error) => {
				__recto_ui_i18n.showRectoNotice(__recto_diagnostics.getUserFacingErrorMessage(error, __recto_ui_i18n.rectoUiText("settings.readingStatusFailed")), { tone: "error" });
			});
		});
	},

	hasCurrentZoteroSourcePdf(recordId, info, zotero) {
		const folder = (info && info.zoteroAttachmentKey) || String(recordId || "").split("::")[0];
		const dir = __recto_runtime.nodePath.join(this.getZoteroStoragePath(), folder);
		const isAdditionalVersion = String(recordId || "").includes("::");
		const sourceFileName = !isAdditionalVersion && zotero && zotero.zoteroAttachmentFileName
			? zotero.zoteroAttachmentFileName
			: info && (info.sourceFileName || info.originalName);
		if (sourceFileName) {
			const target = __recto_runtime.nodePath.join(dir, sourceFileName);
			try { return __recto_runtime.fs.statSync(target).isFile(); }
			catch (e) {
				if (e && (e.code === "ENOENT" || e.code === "ENOTDIR")) {
					return !isAdditionalVersion && this.hasCurrentZoteroStoragePdf(folder);
				}
				throw new Error(`Zotero PDF 文件不可访问，已取消同步: ${__recto_diagnostics.sanitizeLogText(target)} (${__recto_diagnostics.getSanitizedErrorMessage(e)})`);
			}
		}
		return this.hasCurrentZoteroStoragePdf(folder);
	},

	async getPdfScanPlan(options = {}) {
		const storage = this.getZoteroStoragePath();
		const quiet = !!options.quiet;
		if (!__recto_runtime.fs.existsSync(storage)) {
			if (!quiet) __recto_ui_i18n.showRectoNotice(__recto_zotero_database.getZoteroUserFacingErrorMessage(Object.assign(new Error("Zotero storage 不存在"), { code: "ENOENT" })), { tone: "error" });
			return { tasks: [], ambiguousGroups: [] };
		}
		let metadata = { byAttachment: {} };
		try { metadata = options.metadata || await this.readZoteroMetadata(options); }
		catch (e) {
			if (options.requireMetadata) {
				const wrapped = new Error("Zotero 论文信息读取失败，已取消导入", { cause: e });
				if (e && e.code) wrapped.code = e.code;
				throw wrapped;
			}
			if (!quiet) __recto_ui_i18n.setRectoInlineFeedback(this, "scan", __recto_zotero_database.getZoteroUserFacingErrorMessage(e, __recto_ui_i18n.rectoUiText("import.metadataReadFailed")));
		}
		const candidates = [];
		const entries = __recto_runtime.fs.readdirSync(storage, { withFileTypes: true }).filter(entry => entry.isDirectory());
		for (let index = 0; index < entries.length; index++) {
			this.throwIfUnloaded(options.operation);
			if (index > 0 && index % 50 === 0) await __recto_sleep.sleep(0, options.signal || this.getActiveSignal());
			if (typeof options.onProgress === "function") options.onProgress(index + 1, entries.length);
			const entry = entries[index];
			if (!entry.isDirectory()) continue;
			let names;
			const safePaths = new Map();
			try {
				names = __recto_runtime.fs.readdirSync(__recto_runtime.nodePath.join(storage, entry.name))
					.filter(name => {
						if (!String(name || "").toLowerCase().endsWith(".pdf")) return false;
						const safePath = __recto_library_setup.resolveImportedZoteroPdfPath(storage, entry.name, name);
						if (!safePath) return false;
						try {
							if (!__recto_runtime.fs.statSync(safePath).isFile()) return false;
							safePaths.set(name, safePath);
							return true;
						}
						catch { return false; }
					})
					.sort((a, b) => a.localeCompare(b));
			} catch {
				continue;
			}
			if (!names.length) continue;
			const knownZoteroAttachment = metadata.byAttachment[entry.name];
			if (options.requireMetadata && !knownZoteroAttachment) continue;
			const zotero = knownZoteroAttachment || {
				zoteroAttachmentKey: entry.name,
				zoteroCollections: [],
				zoteroCollectionPaths: [],
			};
			const makeTask = (name) => ({
				folder: entry.name,
				path: safePaths.get(name),
				name,
				sourceFileName: name,
				...zotero,
			});
			if (names.length === 1) {
				const recordId = __recto_zotero_database.resolveZoteroPdfRecordId(this.folderMap, entry.name, names[0], true);
				candidates.push({
					...makeTask(names[0]),
					recordId,
					choiceKey: recordId,
					isRecommended: true,
					duplicateFileNames: [],
				});
				continue;
			}
			const officialName = String(zotero.zoteroAttachmentFileName || "");
			const byHash = new Map();
			for (const name of names) {
				const filePath = safePaths.get(name);
				const hash = await __recto_net_http.hashFileSha256(filePath, options.signal || this.getActiveSignal());
				if (!byHash.has(hash)) byHash.set(hash, []);
				byHash.get(hash).push(name);
			}
			const chooseRepresentative = duplicates => duplicates.find(name => __recto_zotero_database.findExistingZoteroPdfRecordId(this.folderMap, entry.name, name))
				|| duplicates.find(name => name.toLowerCase() === officialName.toLowerCase()) || duplicates[0];
			const chooseRepresentatives = duplicates => {
				const existing = duplicates.filter(name => __recto_zotero_database.findExistingZoteroPdfRecordId(this.folderMap, entry.name, name));
				return existing.length ? existing : [chooseRepresentative(duplicates)];
			};
			const uniqueNames = Array.from(byHash.values()).flatMap(chooseRepresentatives);
			const duplicateNamesBySelected = new Map(
				Array.from(byHash.values()).flatMap(duplicates => chooseRepresentatives(duplicates)
					.map(selected => [selected, duplicates.filter(name => name !== selected)]))
			);
			if (uniqueNames.length === 1) {
				const recordId = __recto_zotero_database.resolveZoteroPdfRecordId(this.folderMap, entry.name, uniqueNames[0], true);
				candidates.push({
					...makeTask(uniqueNames[0]),
					recordId,
					choiceKey: recordId,
					isRecommended: true,
					duplicateFileNames: duplicateNamesBySelected.get(uniqueNames[0]),
					contentHash: Array.from(byHash.keys())[0],
				});
				continue;
			}
			const official = uniqueNames.find(name => name.toLowerCase() === officialName.toLowerCase());
			const orderedNames = official
				? [official, ...uniqueNames.filter(name => name !== official)]
				: uniqueNames;
			const primaryName = official || orderedNames[0];
			for (const name of orderedNames) {
				const recordId = __recto_zotero_database.resolveZoteroPdfRecordId(this.folderMap, entry.name, name, name === primaryName);
				const contentHash = Array.from(byHash.entries()).find(([, duplicates]) => duplicates.includes(name))[0];
				candidates.push({
					...makeTask(name),
					recordId,
					choiceKey: recordId,
					isRecommended: name === primaryName,
					duplicateFileNames: duplicateNamesBySelected.get(name),
					contentHash,
				});
			}
		}
		// 文件改名仅在同一附件下有内容证据时沿用身份；不确定的候选交用户确认。
		for (const candidate of candidates) {
			if (this.folderMap?.[candidate.recordId]) continue;
			const previous = Object.entries(this.folderMap || {}).filter(([id, info]) =>
				(info.zoteroAttachmentKey || id.split("::")[0]) === candidate.folder
				&& !candidates.some(file => file.recordId === id));
			if (!previous.length) continue;
			candidate.contentHash ||= await __recto_net_http.hashFileSha256(candidate.path, options.signal || this.getActiveSignal());
			const matches = [];
			for (const [id, info] of previous) {
				let hash = info.zoteroPdfContentHash || "";
				const local = __recto_library_setup.findImportedPdfVaultPath(this.app?.vault?.adapter?.basePath, this.getValidatedBaseFolder(), info);
				if (!hash && local) hash = await __recto_net_http.hashFileSha256(__recto_library_setup.resolveImportedVaultPdfPath(this.app.vault.adapter.basePath, local), options.signal || this.getActiveSignal());
				if (hash === candidate.contentHash) matches.push(id);
			}
			if (matches.length === 1) {
				candidate.recordId = candidate.choiceKey = matches[0];
				candidate.verifiedSourceRename = true;
			} else candidate.requiresIdentityConfirmation = true;
		}
		// T132：在 Recto 里删除过的 Zotero 论文不再导入（一键导入与自动同步都走这里）。
		const keptCandidates = __recto_zotero_metadata.filterRemovedZoteroCandidates(candidates, this.folderMap, this.settings?.removedZoteroPapers);
		const dedupedCandidates = await __recto_library_setup.dedupeZoteroPdfCandidates(keptCandidates, options.signal || this.getActiveSignal(), this.folderMap || {});
		return { ...__recto_zotero_database.buildZoteroPdfSelectionPlan(dedupedCandidates), quickNotesByAttachment: metadata.quickNotesByAttachment || {} };
	},

	async chooseZoteroPdfTasks(plan) {
		let chosen = [];
		const groups = plan.ambiguousGroups.filter(group => !__recto_zotero_database.isZoteroPdfGroupConfirmed(group, this.folderMap));
		if (groups.length) {
			chosen = await new Promise(resolve => {
				new __recto_modals.MultiPdfChoiceModal(this, groups, resolve).open();
			});
			if (chosen == null) return null;
			chosen = chosen.map(task => {
				const group = groups.find(group => group.files.some(file => file.recordId === task.recordId));
				return group ? { ...task, zoteroPdfChoice: { group: group.folder, signature: __recto_zotero_database.zoteroPdfGroupSignature(group),
					selectedIds: chosen.filter(item => group.files.some(file => file.recordId === item.recordId)).map(item => item.recordId) } } : task;
			});
		}
		return [...plan.tasks, ...chosen];
	},

	getImportedPdfVaultPath(stem) {
		return __recto_runtime.obsidian.normalizePath(`${this.getPaperSubFolder(stem)}/${stem}.pdf`);
	},

	hasExistingSummaryForStem(stem) {
		const base = this.getValidatedBaseFolder();
		return !!(this.app.vault.getAbstractFileByPath(this.getSummaryPath(stem))
			|| this.app.vault.getAbstractFileByPath(__recto_library_paths.getLegacySummaryVaultPath(base, stem)));
	},

	// 清除记录或上次导入中断会留下没有论文对象认领的旧目录；同名 PDF 与 Zotero 源大小一致时
	// 说明就是同一篇，直接回收该目录，避免重新分配后缀 stem 并复制第二份 PDF。
	canReclaimImportedPaperFolder(stem, sourceSize) {
		const vaultBasePath = this.app.vault.adapter && this.app.vault.adapter.basePath;
		const folderAbsolutePath = __recto_library_setup.resolveVaultRelativeAbsolutePath(vaultBasePath, this.getPaperSubFolder(stem));
		const pdfAbsolutePath = __recto_library_setup.resolveVaultRelativeAbsolutePath(vaultBasePath, this.getImportedPdfVaultPath(stem));
		if (!folderAbsolutePath || !pdfAbsolutePath) return false;
		try {
			if (!__recto_runtime.fs.statSync(folderAbsolutePath).isDirectory()) return false;
			if (!__recto_runtime.fs.readdirSync(folderAbsolutePath).length) return true;
			const stat = __recto_runtime.fs.statSync(pdfAbsolutePath);
			return stat.isFile() && Number(sourceSize) > 0 && stat.size === Number(sourceSize);
		} catch {
			return false;
		}
	},

	async rollbackImportedPdfAssets(assets) {
		const vaultBasePath = this.app.vault.adapter.basePath;
		const failures = [];
		for (const asset of (assets || []).slice().reverse()) {
			if (!asset || !asset.createdFile) continue;
			try {
				const pdfAbsolutePath = __recto_library_setup.resolveVaultRelativeAbsolutePath(vaultBasePath, asset.localPdfPath);
				const folderAbsolutePath = __recto_library_setup.resolveVaultRelativeAbsolutePath(vaultBasePath, asset.subFolder);
				if (!pdfAbsolutePath || !folderAbsolutePath) throw new Error("导入回滚路径不安全");
				if (asset.createdFolder && __recto_runtime.fs.existsSync(folderAbsolutePath)) {
					const entries = await __recto_runtime.fs.promises.readdir(folderAbsolutePath);
					const pdfName = __recto_runtime.nodePath.basename(pdfAbsolutePath);
					if (entries.every(name => name === pdfName)) {
						await __recto_runtime.fs.promises.rm(folderAbsolutePath, { recursive: true, force: true });
						continue;
					}
				}
				await __recto_runtime.fs.promises.rm(pdfAbsolutePath, { force: true });
			} catch (error) {
				failures.push(__recto_diagnostics.getSanitizedErrorMessage(error));
			}
		}
		if (failures.length) throw new Error(`导入文件回滚失败: ${failures.join("；")}`);
	},

	async prepareImportedPdfAsset(task, stem, options = {}) {
		const operation = options.operation || this.operationScope?.getStore();
		this.throwIfUnloaded(operation);
		const subFolder = this.getPaperSubFolder(stem);
		const localPdfPath = this.getImportedPdfVaultPath(stem);
		const vaultBasePath = this.app.vault.adapter.basePath;
		const folderAbsolutePath = __recto_library_setup.resolveVaultRelativeAbsolutePath(vaultBasePath, subFolder);
		const pdfAbsolutePath = __recto_library_setup.resolveVaultRelativeAbsolutePath(vaultBasePath, localPdfPath);
		if (!folderAbsolutePath || !pdfAbsolutePath) throw new Error("论文导入目标路径不安全");
		const folderBefore = this.app.vault.getAbstractFileByPath(subFolder);
		if (folderBefore && !folderBefore.children) throw new Error(`论文目录路径已被文件占用: ${subFolder}`);
		const targetBefore = this.app.vault.getAbstractFileByPath(localPdfPath);
		if (targetBefore && targetBefore.children) throw new Error(`PDF 目标路径已被文件夹占用: ${localPdfPath}`);
		if (targetBefore || __recto_runtime.fs.existsSync(pdfAbsolutePath)) {
			const stat = await __recto_runtime.fs.promises.stat(pdfAbsolutePath);
			if (!stat.isFile()) throw new Error(`PDF 目标不是普通文件: ${localPdfPath}`);
			// 只判存在会把上次中断留下的半截 PDF 当作已导入，重跑也修不好，所以比对源文件大小
			const sourceSize = Number(task.sourceSize) || await __recto_library_setup.getReadableFileSize(task.path);
			const incomplete = sourceSize > 0 && stat.size !== sourceSize;
			const base = { recordId: task.recordId, subFolder, localPdfPath, createdFolder: false, createdFile: false };
			if (incomplete && options.repairIncomplete) {
				await this.copyPdfToVault(task.path, localPdfPath, { overwrite: true, operation });
				return { ...base, repaired: true };
			}
			return incomplete ? { ...base, incomplete: true } : base;
		}
		const createdFolder = !folderBefore && !__recto_runtime.fs.existsSync(folderAbsolutePath);
		const asset = { recordId: task.recordId, subFolder, localPdfPath, createdFolder, createdFile: true };
		try {
			await this.ensureFolder(subFolder, { operation });
			await this.copyPdfToVault(task.path, localPdfPath, { operation });
			return asset;
		} catch (error) {
			try {
				await this.rollbackImportedPdfAssets([asset]);
			} catch (rollbackError) {
				throw new Error(`${__recto_diagnostics.getSanitizedErrorMessage(error)}；${__recto_diagnostics.getSanitizedErrorMessage(rollbackError)}`);
			}
			throw error;
		}
	},

	async preparePdfTasks(recordIds = null) {
		const wanted = recordIds === null ? null : new Set(recordIds);
		const result = __recto_library_setup.buildImportedPdfTasks(
			wanted ? Object.fromEntries(Object.entries(this.folderMap).filter(([id]) => wanted.has(id))) : this.folderMap,
			this.convertedFolders,
			this.app.vault.adapter.basePath
		);
		if (result.missing && !wanted) {
			__recto_ui_i18n.setRectoInlineFeedback(this, "scan", __recto_ui_i18n.rectoUiText("import.unreadablePdfs", { count: result.missing }));
		}
		return result.tasks.filter(task => !this.hasConvertedOutput(task.recordId));
	},

	buildZoteroImportPreflight(plannedTasks) {
		const vaultBasePath = this.app.vault.adapter && this.app.vault.adapter.basePath;
		const summary = { pendingPdfs: 0, pendingBytes: 0, unreadable: 0 };
		for (const task of plannedTasks) {
			const target = __recto_library_setup.resolveVaultRelativeAbsolutePath(vaultBasePath, this.getImportedPdfVaultPath(task.stem));
			if (target && __recto_runtime.fs.existsSync(target)) continue;
			if (!task.sourceSize) {
				summary.unreadable++;
				continue;
			}
			summary.pendingPdfs++;
			summary.pendingBytes += task.sourceSize;
		}
		return summary;
	},

	async confirmZoteroImportPlan(summary) {
		return await this.openDecision(() => ({
			title: __recto_ui_i18n.rectoUiText("import.confirmTitle"),
			intro: __recto_ui_i18n.rectoUiText("import.confirmIntro", { count: summary.total }),
			details: [
				__recto_ui_i18n.rectoUiText("import.objectCounts", { created: summary.newObjects, updated: summary.existingObjects }),
				__recto_ui_i18n.rectoUiText("import.pdfCounts", { count: summary.pendingPdfs, size: (summary.pendingBytes / 1024 / 1024).toFixed(1) }),
				summary.unreadable ? __recto_ui_i18n.rectoUiText("import.unreadable", { count: summary.unreadable }) : "",
				__recto_ui_i18n.rectoUiText("import.localOnly"),
			],
			actions: [
				{ label: __recto_ui_i18n.rectoUiText("dialog.cancel"), value: false },
				{ label: __recto_ui_i18n.rectoUiText("import.confirmAction", { count: summary.total }), value: true, cta: true },
			],
		}));
	},

	async importZoteroLibrary(options = {}) {
		return await this.withOperationContext("importZoteroLibrary", operation => this.importZoteroLibraryScoped({ ...options, operation }));
	},

	async importZoteroLibraryScoped(options = {}) {
		if (!this.hasNodeSqlite) {
			__recto_ui_i18n.showRectoNotice(__recto_ui_i18n.rectoUiText("import.runtimeUnsupported"), { tone: "attention" });
			return null;
		}
		if (!this.settings.sourceFolder) {
			__recto_ui_i18n.showRectoNotice(__recto_ui_i18n.rectoUiText("import.chooseSource"), { tone: "attention" });
			return null;
		}
		if (!this.getValidatedBaseFolderOrNotice()) return null;
		const operation = this.beginOperation("一键导入 Zotero 论文库", { operation: options.operation });
		if (!operation) return null;
		const progress = new __recto_tasks_ui.StatusBarProgress(this, 1, "一键导入 Zotero 论文库");
		progress.enableCancel(operation);
		let handedOff = false;
		try {
			this.assertZoteroStorageRootAccessible();
			progress.setStage("扫描 Zotero", "");
			const plan = await this.getPdfScanPlan({
				signal: operation.controller.signal, operation,
				requireMetadata: true,
				onProgress: (current, total) => progress.setProgress(current, Math.max(1, total), "扫描"),
			});
			this.throwIfUnloaded(operation);
			if (plan.ambiguousGroups.length) progress.setStage("等待选择", `${plan.ambiguousGroups.length} 组多 PDF`);
			const tasks = await this.chooseZoteroPdfTasks(plan);
			this.throwIfUnloaded(operation);
			// 多 PDF 弹窗取消会连无歧义的那些条目一起放弃（取消就是取消，不半做），但必须说出来：
			// 用户看到的只是弹窗关掉、库里一篇没多。
			if (tasks == null) {

				return null;
			}
			if (!tasks.length) {
				__recto_ui_i18n.showRectoNotice(__recto_ui_i18n.rectoUiText("import.noPdf"), { tone: "attention" });
				await this.markZoteroLibraryImportOptedIn();
				return { imported: 0, existing: 0, total: 0, copyFailures: [] };
			}
			handedOff = true;
			const result = await this.commitZoteroImportTasks(tasks, {
				operation,
				quickNotesByAttachment: plan.quickNotesByAttachment,
				progress,
				hostEl: options.hostEl || null,
				skipConfirm: false,
				manageOperation: true,
			});
			if (result != null) {
				// 状态灯只认 zoteroAutoCheckStatus，而它此前只由自动检查那条路写；手动「一键导入」
				// 跑完不写，用户刚导完就看到灰色的「Zotero 待检查」，会怀疑导入没成。手动导入同样是
				// 一次「刚跟 Zotero 对过账」，如实记上——但**只在真的跑完时**：`incomplete`（投影写
				// 失败）与 `cancelled` 都不该点亮「已同步」。
				// **开通判定不跟着收紧**：它决定静默自动同步开不开（不变量 17），原来只要 result 非空
				// 就开通，这里一个字不动。
				const completed = result.status === "completed" && !result.mismatchedPdfs;
				this.persistZoteroAutoCheckState({ status: completed ? "ok" : "degraded", mtimeMs: null, lastCheckAt: Date.now() });
				// 首次开通那一次 markZoteroLibraryImportOptedIn 自己会落盘，顺带把上面这行状态带走；
				// 已开通时它直接返回，才轮到这里写——别为同一批状态连写两次 data.json。
				const justOptedIn = await this.markZoteroLibraryImportOptedIn();
				if (!justOptedIn) await this.save();
				this.refreshSettingsStatusIfOpen();
			}
			return result;
		} catch (error) {
			if (handedOff) throw error;
			if (__recto_diagnostics.isCancellationError(error, operation.controller.signal)) {
				return null;
			}
			__recto_ui_i18n.showRectoNotice(__recto_zotero_database.getZoteroUserFacingErrorMessage(error, __recto_ui_i18n.rectoUiText("import.failed")), { tone: "error" });
			throw error;
		} finally {
			if (!handedOff) {
				progress.remove();
				this.finishOperation(operation);
				this.safeRefreshHubViews();
			}
		}
	},
	async commitZoteroImportTasks(tasks, options = {}) {
		return await this.withOperationContext("zotero-import-commit", operation =>
			this.commitZoteroImportTasksScoped(tasks, { ...options, operation }), { operation: options.operation });
	},

	async commitZoteroImportTasksScoped(tasks, options = {}) {
		const operation = options.operation || this.operationScope.getStore();
		const progress = options.progress || null;
		const skipConfirm = !!options.skipConfirm;
		const quiet = !!options.quiet;
		const hostEl = options.hostEl || null;
		let finalStatus = "";
		let objectCommitted = false;
		const setStage = (label, detail) => {
			if (progress && typeof progress.setStage === "function") progress.setStage(label, detail);
		};
		const setProgress = (current, total, label) => {
			if (progress && typeof progress.setProgress === "function") progress.setProgress(current, total, label);
		};
		try {
			const previousFolderMap = this.folderMap;
			const previousConvertedFolders = this.convertedFolders;
			const previousProjectionPending = this.zoteroImportProjectionPending;
			const nextFolderMap = { ...(this.folderMap || {}) };
			const nextConvertedFolders = [...(this.convertedFolders || [])];
			const importedAt = new Date().toISOString();
			let imported = 0;
			let existing = 0;
			const plannedTasks = [];
			if (!this.stemReservations) this.stemReservations = new Map();
			setStage("建立论文对象", `${tasks.length} 篇`);
			for (let index = 0; index < tasks.length; index++) {
				this.throwIfUnloaded(operation);
				if (index > 0 && index % 50 === 0) await __recto_sleep.sleep(0, operation && operation.controller.signal);
				const task = tasks[index];
				const recordId = String(task.recordId || task.folder || "").trim();
				if (!recordId) continue;
				const current = nextFolderMap[recordId];
				// Zotero 题名允许 HTML（<i>、<sub>、<sup>）。sanitizeStem 只把 <> 换成空格，
				// 于是 `<i>Colloquium</i>: Topological insulators` 会变成目录名
				// `i Colloquium i Topological insulators`（T81 的真实转换日志里就有这个）。
				// 先去标签再定 stem；已有目录按数据契约不改名，只影响新导入的论文。
				// T124：stem 由命名规则定（getPaperStemRequest）；「题名」预设仍是上面说的去标签题名。
				const naming = this.getPaperStemRequest(task);
				const sourceSize = await __recto_library_setup.getReadableFileSize(task.path);
				const stem = current && current.stem
					? current.stem
					: this.allocateUniquePaperStem(naming.desiredStem, recordId, nextFolderMap, {
						operation, candidates: naming.candidates,
						canReclaimFolder: candidate => this.canReclaimImportedPaperFolder(candidate, sourceSize),
					});
				this.claimTaskResources({ ...task, recordId, stem }, operation);
				const converted = this.convertedFolders.includes(recordId)
					|| current && current.conversionStatus === "converted"
					|| this.hasExistingSummaryForStem(stem);
				if (converted && !nextConvertedFolders.includes(recordId)) nextConvertedFolders.push(recordId);
				const documentId = current && current.documentId
					? current.documentId
					: __recto_document_metadata.createRectoDocumentId();
				const next = {
					...(current || {}),
					...this.getZoteroFieldsFromTask(task),
					stem,
					originalName: current && current.originalName || task.name,
					sourceFileName: task.verifiedSourceRename ? task.sourceFileName : current && current.sourceFileName || task.sourceFileName || task.name,
					...(task.zoteroPdfChoice ? { zoteroPdfChoice: task.zoteroPdfChoice } : {}),
					zoteroPdfContentHash: task.contentHash || current?.zoteroPdfContentHash || "",
					documentId,
					conversionStatus: converted ? "converted" : "unconverted",
					zoteroSyncState: "active",
					zoteroImportedAt: current && current.zoteroImportedAt || importedAt,
					zoteroPdfImportPending: true,
					...(!current ? { zoteroQuickNoteImportPending: true } : {}),
					...(task.source === "local" || __recto_library_intake.isLocalPaperRecord(current, recordId) ? { source: "local" } : {}),
					...(task.paperIntakeEdition ? { paperIntakeEdition: task.paperIntakeEdition } : {}),
					...(task.paperIntakeSourceUrl ? { paperIntakeSourceUrl: task.paperIntakeSourceUrl } : {}),
					...(task.paperIntakeFieldSources ? { paperIntakeFieldSources: task.paperIntakeFieldSources } : {}),
				};
				delete next.orphanedAt;
				delete next.orphanDeletePrompted;
				nextFolderMap[recordId] = next;
				plannedTasks.push({ ...task, recordId, stem, sourceSize, converted });
				if (current) existing++;
				else imported++;
				setProgress(index + 1, tasks.length, "建档");
			}

			const preflight = this.buildZoteroImportPreflight(plannedTasks);
			setStage("等待确认", `${preflight.pendingPdfs} 篇待复制`);
			if (!skipConfirm && !(await this.confirmZoteroImportPlan({
				...preflight,
				total: tasks.length,
				newObjects: imported,
				existingObjects: existing,
			}))) {
				return null;
			}

			// 先落盘论文对象再复制 PDF：中途取消或崩溃时，重跑能凭已保存的 stem 续跑，
			// 不会因为目录已存在而重新分配后缀 stem、复制出第二份 PDF。
			this.throwIfUnloaded(operation);
			setStage("保存论文对象", `${tasks.length} 篇`);
			this.folderMap = nextFolderMap;
			this.convertedFolders = nextConvertedFolders;
			this.zoteroImportProjectionPending = true;
			try {
				await this.save();
				objectCommitted = true;
			} catch (error) {
				this.folderMap = previousFolderMap;
				this.convertedFolders = previousConvertedFolders;
				this.zoteroImportProjectionPending = previousProjectionPending;
				throw error;
			}

			setStage("导入本地 PDF", `${plannedTasks.length} 篇`);
			const copyFailures = [];
			let copiedPdfs = 0;
			let repairedPdfs = 0;
			let mismatchedPdfs = 0;
			let cancelled = false;
			const signal = operation && operation.controller ? operation.controller.signal : null;
			for (let index = 0; index < plannedTasks.length; index++) {
				if (signal && signal.aborted) {
					cancelled = true;
					break;
				}
				const task = plannedTasks[index];
				try {
					this.throwIfUnloaded(operation);
					if (index > 0 && index % 20 === 0) await __recto_sleep.sleep(0, signal);
					const asset = await this.prepareImportedPdfAsset(task, task.stem, { repairIncomplete: !task.converted, operation });
					this.throwIfUnloaded(operation);
					if (asset.createdFile) copiedPdfs++;
					if (asset.repaired) repairedPdfs++;
					if (asset.incomplete) mismatchedPdfs++;
					const current = this.folderMap[task.recordId];
					this.folderMap[task.recordId] = {
						...current,
						localPdfPath: asset.localPdfPath,
						localPdfImportedAt: current.localPdfImportedAt || importedAt,
						zoteroPdfImportPending: !!asset.incomplete,
					};
					this.initializeZoteroQuickNotes({ quickNotesByAttachment: options.quickNotesByAttachment }, [task.recordId]);
				} catch (error) {
					if (__recto_diagnostics.isCancellationError(error, signal)) {
						if (this.isUnloading) throw error;  // 卸载中不再写盘，交给重启后的恢复
						cancelled = true;
						break;
					}
					// 单篇失败不作废整轮：已复制的保留，失败的重跑时补齐
					copyFailures.push(`${task.stem}: ${__recto_diagnostics.getSanitizedErrorMessage(error)}`);
				}
				setProgress(index + 1, plannedTasks.length, "复制 PDF");
			}

			// 取消后仍然投影已保存的论文对象；投影自身失败会记入 projectionFailures 并留待恢复
			if (!cancelled) this.throwIfUnloaded(operation);
			if (progress && typeof progress.disableCancel === "function") progress.disableCancel();
			setStage("写入索引", `${tasks.length} 篇`);
			const projectionFailures = [];
			try { await this.save(); }
			catch (error) { projectionFailures.push(`论文对象保存: ${__recto_diagnostics.getSanitizedErrorMessage(error)}`); }
			try { await this.writePaperJsonlIndex({ operation }); }
			catch (error) { projectionFailures.push(`papers.jsonl: ${__recto_diagnostics.getSanitizedErrorMessage(error)}`); }
			if (!projectionFailures.length) {
				this.zoteroImportProjectionPending = false;
				try {
					await this.save();
				} catch (error) {
					this.zoteroImportProjectionPending = true;
					projectionFailures.push(`完成标记: ${__recto_diagnostics.getSanitizedErrorMessage(error)}`);
				}
			}
			const result = {
				status: "completed",
				imported,
				existing,
				total: tasks.length,
				copiedPdfs,
				repairedPdfs,
				mismatchedPdfs,
				copyFailures,
				projectionFailures,
			};
			__recto_ui_i18n.setRectoInlineFeedback(this, "results", [
				...copyFailures.map(item => item.split(":")[0] + ": " + __recto_document_metadata.documentLanguageText("PDF 未能复制，请重试", "PDF could not be copied. Try again.")),
				projectionFailures.length ? __recto_document_metadata.documentLanguageText("论文列表暂未更新，请再次导入", "The paper list was not updated. Import again.") : "",
				mismatchedPdfs ? __recto_document_metadata.documentLanguageText(`${mismatchedPdfs} 个 PDF 与原文件不一致，已有文件已保留`, `${mismatchedPdfs} PDFs differ from their sources. Existing files were preserved.`) : "",
			].filter(Boolean).join("\n"));
			const copyNote = [
				__recto_ui_i18n.rectoUiText("import.copiedCount", { count: copiedPdfs }),
				repairedPdfs ? __recto_ui_i18n.rectoUiText("import.repairedCount", { count: repairedPdfs }) : "",
				copyFailures.length ? __recto_ui_i18n.rectoUiText("import.copyFailedCount", { count: copyFailures.length }) : "",
				mismatchedPdfs ? __recto_ui_i18n.rectoUiText("import.mismatchCount", { count: mismatchedPdfs }) : "",
			].filter(Boolean).join(__recto_ui_i18n.activeRectoUiLocale === "en" ? ", " : "，");
			if (cancelled) {
				finalStatus = "cancelled";
				result.status = "cancelled";
				if (!quiet) __recto_ui_i18n.showRectoNotice(__recto_ui_i18n.rectoUiText("import.interruptedSummary", { count: imported + existing, copyNote }), { tone: "attention" });
				return result;
			}
			if (projectionFailures.length || copyFailures.length || mismatchedPdfs) {
				finalStatus = "incomplete";
				result.status = "incomplete";
				if (!quiet) __recto_ui_i18n.showRectoNotice(__recto_ui_i18n.rectoUiText("import.incompleteSummary", { count: projectionFailures.length + copyFailures.length + mismatchedPdfs, copyNote }), { tone: "attention" });
				return result;
			}
			finalStatus = "completed";
			if (!quiet) __recto_ui_i18n.showRectoNotice(__recto_ui_i18n.rectoUiText("import.completedSummary", { imported, existing, total: tasks.length, copyNote }), { tone: "success" });
			return result;
		} catch (error) {
			if (__recto_diagnostics.isCancellationError(error, operation && operation.controller && operation.controller.signal)) {
				return null;
			}
			if (!quiet) __recto_ui_i18n.showRectoNotice(__recto_diagnostics.getUserFacingErrorMessage(error, __recto_ui_i18n.rectoUiText("import.failed")), { tone: "error" });
			throw error;
		} finally {
			if (progress) {
				if (finalStatus === "completed") progress.setFinished("Zotero 导入完成");
				else if (finalStatus === "incomplete") progress.setFinished("Zotero 导入待修复");
				else if (finalStatus === "cancelled") progress.setFinished("Zotero 导入已中断");
				else progress.remove();
			}
			if (options.manageOperation !== false && operation && this.activeOperation === operation) {
				this.finishOperation(operation);
				this.safeRefreshHubViews();
			}
		}
	},

	getZoteroSetupStatusSnapshot() {
		let pathConfigured = false;
		try {
			pathConfigured = !!(this.settings.sourceFolder && __recto_utils.isReadableZoteroSource(this.settings.sourceFolder) && __recto_utils.isReadableDirectory(this.getZoteroStoragePath()));
		} catch {
			pathConfigured = false;
		}
		return {
			pathConfigured,
			connectionState: this.getZoteroConnectionState(),
			importedCount: Object.keys(this.folderMap || {}).length,
			pendingAmbiguous: Math.max(0, Number(this.zoteroPendingAmbiguous) || 0),
			pendingOrphaned: Math.max(0, Number(this.zoteroPendingOrphaned) || 0),
			checkStatus: String(this.zoteroAutoCheckStatus || "never"),
			lastCheckAt: Number(this.zoteroLastAutoCheckAt) || 0,
		};
	},

	persistZoteroAutoCheckState(patch = {}) {
		if (Object.prototype.hasOwnProperty.call(patch, "lastCheckAt")) {
			this.zoteroLastAutoCheckAt = Number(patch.lastCheckAt) || 0;
		}
		if (Object.prototype.hasOwnProperty.call(patch, "mtimeMs")) {
			this.zoteroLastSqliteMtimeMs = patch.mtimeMs == null
				? null
				: (Number.isFinite(Number(patch.mtimeMs)) ? Number(patch.mtimeMs) : null);
		}
		if (Object.prototype.hasOwnProperty.call(patch, "status")) {
			this.zoteroAutoCheckStatus = String(patch.status || "never");
		}
		if (Object.prototype.hasOwnProperty.call(patch, "pendingAmbiguous")) {
			this.zoteroPendingAmbiguous = Math.max(0, Number(patch.pendingAmbiguous) || 0);
		}
		if (Object.prototype.hasOwnProperty.call(patch, "pendingOrphaned")) {
			this.zoteroPendingOrphaned = Math.max(0, Number(patch.pendingOrphaned) || 0);
		}
	},

	applyZoteroSyncPlanSilently(syncPlan) {
		for (const item of syncPlan.matched || []) {
			const current = this.folderMap[item.recordId];
			if (!current) continue;
			const next = { ...current, ...item.zotero, zoteroSyncState: "active" };
			delete next.orphanDeletePrompted;
			delete next.orphanedAt;
			this.folderMap[item.recordId] = next;
		}
		for (const item of syncPlan.missingPdfs || []) {
			const current = this.folderMap[item.recordId];
			if (!current) continue;
			const next = {
				...current,
				...item.zotero,
				zoteroSyncState: "missing-pdf",
			};
			delete next.orphanDeletePrompted;
			delete next.orphanedAt;
			this.folderMap[item.recordId] = next;
		}
		// 自动路径只标记 orphaned，绝不删文件、绝不移入回收站。
		for (const item of syncPlan.orphaned || []) {
			const current = this.folderMap[item.recordId];
			if (!current) continue;
			const next = {
				...current,
				zoteroSyncState: "orphaned",
				orphanedAt: current.orphanedAt || new Date().toISOString(),
			};
			delete next.orphanDeletePrompted;
			this.folderMap[item.recordId] = next;
		}
	},

	initializeZoteroQuickNotes(metadata, recordIds = []) {
		const sources = metadata?.quickNotesByAttachment || {};
		const counts = { imported: 0, unchanged: 0, preserved: 0 };
		for (const recordId of recordIds) {
			const info = this.folderMap?.[recordId];
			if (!info?.stem || info.zoteroQuickNoteImportPending !== true || info.zoteroPdfImportPending || !info.localPdfPath
				|| info.zoteroSyncState === "orphaned" || this.settings?.paperReimport?.recordId === recordId) continue;
			const source = sources[info.zoteroAttachmentKey || String(recordId).split("::")[0]];
			const result = this.getHubNotesStore().initializeFromZotero(recordId, source);
			if (result === "error") {
				// Keep the existing import recovery queue responsible for this unfinished initialization.
				info.zoteroPdfImportPending = true;
				throw new Error("Could not save Zotero quick note");
			}
			delete info.zoteroQuickNoteImportPending;
			if (result === "imported") counts.imported++;
			else if (result === "unchanged") counts.unchanged++;
			else counts.preserved++;
		}
		return counts;
	},
};


module.exports = methods;