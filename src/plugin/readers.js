"use strict";

// Dual-pane/PDF compare, reader actions, selection, navigation, notes

// Extracted from RectoPlugin methods in main.js lines 18273-20453.

const __recto_backend_model = require("../backend/model.js");
const __recto_diagnostics = require("../diagnostics.js");
const __recto_document_alignment = require("../document/alignment.js");
const __recto_document_markdown = require("../document/markdown.js");
const __recto_document_metadata = require("../document/metadata.js");
const __recto_library_citations = require("../library/citations.js");
const __recto_library_notes = require("../library/notes.js");
const __recto_library_paths = require("../library/paths.js");
const __recto_modals = require("../modals.js");
const __recto_reader_compare = require("../reader/compare.js");
const __recto_reader_editor_extensions = require("../reader/editor-extensions.js");
const __recto_reader_theme = require("../reader/theme.js");
const __recto_runtime = require("../runtime.js");
const __recto_ui_brand = require("../ui/brand.js");
const __recto_ui_i18n = require("../ui/i18n.js");
const __recto_utils = require("../utils.js");
const __recto_zotero_metadata = require("../zotero/metadata.js");

const methods = {

	getValidatedBaseFolder() {
		const clean = __recto_utils.validateVaultRelativeFolder(this.settings.baseFolder);
		this.settings.baseFolder = clean;
		return clean;
	},

	getValidatedBaseFolderOrNotice() {
		try { return this.getValidatedBaseFolder(); }
		catch (e) {
			__recto_ui_i18n.showRectoNotice(__recto_ui_i18n.rectoUiText("settings.libraryInvalid", { error: __recto_diagnostics.getUserFacingErrorMessage(e, __recto_ui_i18n.rectoUiText("settings.chooseVaultFolder")) }), { tone: "error" });
			return "";
		}
	},

	async toggleRectoDualPane() {
		if (this.dualPaneSession) {
			this.stopRectoDualPane();
			return;
		}
		await this.startRectoDualPane();
	},

	// 缺原文/译文时的中文提示；区分「缺译文」「缺原文」「中文原生论文（本就没有译文）」。
	describeRectoDualPaneMissing(sourceFile, translationFile) {
		const hasSource = sourceFile instanceof __recto_runtime.obsidian.TFile;
		const hasTranslation = translationFile instanceof __recto_runtime.obsidian.TFile;
		if (hasSource && hasTranslation) return "";
		if (hasSource) return __recto_reader_compare.describeRectoMissingPartner("source", false);
		if (hasTranslation) {
			const cache = this.app.metadataCache.getFileCache(translationFile);
			const frontmatter = cache && cache.frontmatter;
			return __recto_reader_compare.describeRectoMissingPartner("translation", Boolean(frontmatter && frontmatter["recto-translation-language"]));
		}
		return __recto_ui_i18n.rectoUiText("compare.sourceMissing");
	},

	/**
	 * T84-S：靠译文 frontmatter 里的 `recto-source-path` 把「用户自己的文档」和它的译文配起来。
	 * 两个方向都要认——当前打开的是译文（它自己记着原文在哪），或者是原文（同目录的
	 * `ch-<name>.md` 回指它）。**回指必须校验**，否则同名的无关译文会被错配成一对。
	 * 配不上就返回 null，调用方退回既有的 `en-`/`ch-` 命名约定。
	 */
	resolveRectoLinkedDualPanePair(file) {
		if (!(file instanceof __recto_runtime.obsidian.TFile)) return null;
		const artifacts = this.settings.documentArtifacts || {};
		for (const [sourcePath, entry] of Object.entries(artifacts)) {
			const records = Object.values(entry.translations || {});
			const ownRecord = records.find(record => record.path === file.path);
			if (file.path !== sourcePath && !ownRecord) continue;
			const preferred = __recto_document_metadata.migrateDocumentLanguages(this.settings).translationTarget.id;
			if (preferred === "zh-Hans" && /\/en-[^/]+\.md$/.test(sourcePath)) {
				const legacy = this.app.vault.getAbstractFileByPath(sourcePath.replace(/\/en-([^/]+)\.md$/, "/ch-$1.md"));
				const original = this.app.vault.getAbstractFileByPath(sourcePath);
				if (legacy instanceof __recto_runtime.obsidian.TFile && original instanceof __recto_runtime.obsidian.TFile) return { sourceFile: original, translationFile: legacy };
			}
			const record = records.find(record => record.targetLanguage.id === preferred && this.app.vault.getAbstractFileByPath(record.path));
			const sourceFile = this.app.vault.getAbstractFileByPath(sourcePath);
			const translationFile = record && this.app.vault.getAbstractFileByPath(record.path);
			if (sourceFile instanceof __recto_runtime.obsidian.TFile && translationFile instanceof __recto_runtime.obsidian.TFile) return { sourceFile, translationFile, artifact: record };
			return null;
		}
		const sourcePathOf = target => {
			const cache = target instanceof __recto_runtime.obsidian.TFile ? this.app.metadataCache.getFileCache(target) : null;
			const frontmatter = cache && cache.frontmatter;
			return frontmatter ? String(frontmatter[__recto_document_alignment.RECTO_TRANSLATION_SOURCE_PATH_KEY] || "").trim() : "";
		};

		// ① 当前文件就是译文。
		const own = sourcePathOf(file);
		if (own) {
			const language = __recto_document_metadata.normalizeDocumentLanguage(this.app.metadataCache.getFileCache(file)?.frontmatter?.["recto-translation-language"] || "zh-CN");
			if (language?.id !== __recto_document_metadata.migrateDocumentLanguages(this.settings).translationTarget.id) return null;
			const sourceFile = this.app.vault.getAbstractFileByPath(__recto_runtime.obsidian.normalizePath(own));
			if (sourceFile instanceof __recto_runtime.obsidian.TFile) return { sourceFile, translationFile: file };
			return null;
		}

		// ② 当前文件是原文，去找回指它的那份译文。
		const target = __recto_document_alignment.resolveRectoMarkdownTranslationTarget(file.path, this.settings.documentLanguages?.translationTarget);
		if (!target) return null;
		const translationFile = this.app.vault.getAbstractFileByPath(__recto_runtime.obsidian.normalizePath(target.targetPath));
		if (!(translationFile instanceof __recto_runtime.obsidian.TFile)) return null;
		const back = sourcePathOf(translationFile);
		if (!back || __recto_runtime.obsidian.normalizePath(back) !== __recto_runtime.obsidian.normalizePath(file.path)) return null;
		return { sourceFile: file, translationFile };
	},

	async startRectoDualPane() {
		const file = this.app.workspace.getActiveFile();
		if (!file) {
			__recto_ui_i18n.showRectoNotice(__recto_ui_i18n.rectoUiText("compare.openPaper"), { tone: "attention" });
			return;
		}
		// 优先认已登记的产物或译文回指，旧 en-/ch- 配对沿用文件名。
		const linked = this.resolveRectoLinkedDualPanePair(file);
		const stem = linked ? "" : __recto_document_alignment.resolveRectoPaperStem(file.name);
		if (!linked && !stem) {
			__recto_ui_i18n.showRectoNotice(__recto_ui_i18n.rectoUiText("compare.wrongFile"), { tone: "attention" });
			return;
		}
		const folder = file.parent && file.parent.path && file.parent.path !== "/" ? `${file.parent.path}/` : "";
		const sourceFile = linked
			? linked.sourceFile
			: this.app.vault.getAbstractFileByPath(__recto_runtime.obsidian.normalizePath(`${folder}${__recto_library_paths.getEnglishMarkdownFileName(stem)}`));
		const translationFile = linked
			? linked.translationFile
			: (__recto_document_metadata.migrateDocumentLanguages(this.settings).translationTarget.id === "zh-Hans" ? this.app.vault.getAbstractFileByPath(__recto_runtime.obsidian.normalizePath(`${folder}${__recto_library_paths.getChineseMarkdownFileName(stem)}`)) : null);
		const missing = this.describeRectoDualPaneMissing(sourceFile, translationFile);
		if (missing) {
			__recto_ui_i18n.showRectoNotice(missing, { tone: "attention" });
			return;
		}
		const map = await this.readRectoAlignmentMap(sourceFile, translationFile);
		const blocker = __recto_reader_compare.describeRectoAlignmentBlocker(map);
		if (blocker) {
			__recto_ui_i18n.showRectoNotice(__recto_ui_i18n.rectoUiText("compare.unavailable", { error: blocker }), { tone: "attention" });
			return;
		}
		// 两个对照会话不能同时活着：它们会在同一个 `ch-` 窗格上各挂一套 click/scroll 监听，
		// 点一下同时触发两种跳转。放在这里而不是方法开头——上面每一道校验都可能中途 return，
		// 那时把用户正在用的另一种对照关掉是白关。切换即接管，不弹确认。
		if (this.pdfCompareSession) {
			this.stopRectoPdfCompare();

		}
		// T161：另一篇的双栏还开着时先停掉，否则新会话直接顶替、旧会话的监听没人解绑（论文库与页头都会走到这里）。
		if (this.dualPaneSession) this.stopRectoDualPane();
		// 固定布局：左原文 + 右译文。已开着的原文/译文直接复用，不重复开新界面。
		const activeLeaf = this.findRectoOpenLeaf(file.path) || this.app.workspace.getMostRecentLeaf();
		const { leftLeaf, rightLeaf } = await this.openRectoComparePanes(sourceFile, translationFile, activeLeaf);
		if (!this.activateRectoDualPane(leftLeaf, rightLeaf, sourceFile, translationFile, map)) {
			__recto_ui_i18n.showRectoNotice(__recto_ui_i18n.rectoUiText("compare.dualBindFailed"), { tone: "error" });
			return;
		}
	},

	updateRectoDualPaneFeedback(session) {
		const { map } = session;
		const messages = [];
		if (!map.stats.pairs && map.sourceEdited) messages.push(__recto_ui_i18n.rectoUiText("compare.independentReading"));
		else if (__recto_reader_compare.describeRectoAlignmentDegradation(map)) messages.push(__recto_ui_i18n.rectoUiText("compare.unmapped"));
		if (messages.length && !this.compareFeedbackEl) {
			const view = session.getView("translation");
			this.compareFeedbackEl = __recto_ui_i18n.bindRectoInlineFeedback(this, "compare", view?.containerEl);
			const node = this.compareFeedbackEl;
			if (node && view.contentEl?.parentElement === view.containerEl) {
				view.containerEl.insertBefore(node, view.contentEl);
			}
		}
		__recto_ui_i18n.setRectoInlineFeedback(this, "compare", messages.join("\n"));
	},

	// clearPersisted=false 只用于插件卸载/重启：保留记忆，下次启动才好恢复关联。
	stopRectoDualPane(clearPersisted = true) {
		this.compareFeedbackEl?.remove(); this.compareFeedbackEl = null;
		__recto_ui_i18n.setRectoInlineFeedback(this, "compare", "");
		if (this.dualPaneRebuildTimer) clearTimeout(this.dualPaneRebuildTimer);
		this.dualPaneRebuildTimer = null;
		for (const item of this.dualPaneEventRefs || []) item.target.offref(item.ref);
		this.dualPaneEventRefs = [];
		if (this.dualPaneSession) this.dualPaneSession.detach();
		this.dualPaneSession = null;
		if (clearPersisted) this.clearRectoCompareState("dualPane");
		this.scheduleRectoReaderActions?.();
	},

	// 自动退出必须留下提示：静默停掉会让「栏还在但不同步」无从排查。
	verifyRectoDualPane() {
		if (!this.dualPaneSession || this.dualPaneSession.isIntact()) return;
		this.stopRectoDualPane();

	},

	scheduleRectoAlignmentRebuild(file) {
		const session = this.dualPaneSession;
		if (!session || !file || !file.path) return;
		if (file.path !== session.panes.source.path && file.path !== session.panes.translation.path) return;
		session.rebuildRevision = (session.rebuildRevision || 0) + 1;
		if (this.dualPaneRebuildTimer) clearTimeout(this.dualPaneRebuildTimer);
		this.dualPaneRebuildTimer = setTimeout(() => {
			this.dualPaneRebuildTimer = null;
			void this.rebuildRectoAlignmentMap().catch((error) => {
				console.warn("Recto: rebuild alignment map failed", __recto_diagnostics.getSanitizedErrorMessage(error));
			});
		}, __recto_reader_compare.RECTO_ALIGNMENT_REBUILD_DELAY_MS);
	},

	async rebuildRectoAlignmentMap() {
		const session = this.dualPaneSession;
		if (!session) return;
		const revision = session.rebuildRevision;
		const sourceFile = this.app.vault.getAbstractFileByPath(session.panes.source.path);
		const translationFile = this.app.vault.getAbstractFileByPath(session.panes.translation.path);
		if (!(sourceFile instanceof __recto_runtime.obsidian.TFile) || !(translationFile instanceof __recto_runtime.obsidian.TFile)) {
			this.stopRectoDualPane();
			return;
		}
		const map = await this.readRectoAlignmentMap(sourceFile, translationFile);
		if (this.dualPaneSession !== session || session.rebuildRevision !== revision) return;
		if (__recto_reader_compare.describeRectoAlignmentBlocker(map)) {
			__recto_ui_i18n.showRectoNotice(__recto_ui_i18n.rectoUiText("compare.alignmentLost"), { tone: "attention" });
			this.stopRectoDualPane();
			return;
		}
		session.map = map;
		this.updateRectoDualPaneFeedback(session);
	},

	async readRectoAlignmentMap(sourceFile, translationFile) {
		const [sourceMarkdown, translationMarkdown] = await Promise.all([
			this.app.vault.cachedRead(sourceFile),
			this.app.vault.cachedRead(translationFile),
		]);
		const metadata = __recto_zotero_metadata.parseSimpleFrontmatter(translationMarkdown);
		const versioned = Number(metadata["recto-naming-version"]) === 1;
		const artifact = !versioned && Object.values(this.settings?.documentArtifacts?.[sourceFile.path]?.translations || {})
			.find(record => record.path === translationFile.path);
		const expectedHash = versioned ? metadata["recto-source-hash"] : artifact?.sourceContentHash;
		const wrongPath = versioned && metadata["recto-source-path"] !== sourceFile.path;
		const hashMismatch = (versioned || artifact) && !this.rectoSourceMatchesHash(sourceFile.path, sourceMarkdown, expectedHash);
		const sourceEdited = Boolean(versioned && !wrongPath && hashMismatch && /^[a-f0-9]{64}$/.test(expectedHash)
			&& __recto_document_metadata.isRectoGeneratedSource(sourceFile, sourceMarkdown));
		const map = __recto_document_alignment.createRectoAlignmentMap(sourceMarkdown, translationMarkdown, sourceEdited);
		if (wrongPath || (hashMismatch && !sourceEdited)) {
			map.issues.push("revision-mismatch");
			map.status = "unavailable";
		}
		return map;
	},

	// 普通阅读与对照共用；后台延迟加载的标签通过公开 view state 识别文件。
	findRectoOpenLeaf(path) {
		if (!path) return null;
		const workspace = this.app.workspace;
		const matches = leaf => !!leaf && (leaf.view?.file?.path
			|| (leaf.isDeferred ? leaf.getViewState?.()?.state?.file : "")) === path;
		let found = matches(workspace.activeLeaf) ? workspace.activeLeaf : null;
		workspace.iterateAllLeaves?.(leaf => {
			if (!found && matches(leaf)) found = leaf;
		});
		return found;
	},

	splitRectoLeaf(leaf, before) {
		try { return this.app.workspace.createLeafBySplit(leaf, "vertical", before); }
		catch (error) { return this.app.workspace.getLeaf("split", "vertical"); }
	},

	async ensureRectoLeafFile(leaf, file) {
		const current = leaf.view && leaf.view.file;
		if (!current || current.path !== file.path) await leaf.openFile(file, { active: false });
	},

	// 进入对照阅读时把 Markdown 窗口调成阅读模式：双阅读体验最好，也是滚动对齐最稳的组合。
	// PDF 视图不是 MarkdownView，自动跳过；用户之后仍可手动切编辑，切了也有 coordsAtPos 像素同步兜住。
	async forceRectoReadingMode(leaf) {
		const view = leaf && leaf.view;
		if (!(view instanceof __recto_runtime.obsidian.MarkdownView) || typeof view.getMode !== "function" || view.getMode() === "preview") return;
		try {
			await leaf.setViewState({ type: "markdown", active: false, state: { ...view.getState(), file: view.file.path, mode: "preview" } });
		} catch (error) {
			console.warn("Recto: force reading mode failed", __recto_diagnostics.getSanitizedErrorMessage(error));
		}
	},

	// 已开着的 leftFile/rightFile 直接复用、不新开；缺哪侧就在已开那侧旁边补，固定 left 在左、right 在右。
	async openRectoComparePanes(leftFile, rightFile, activeLeaf) {
		let leftLeaf = this.findRectoOpenLeaf(leftFile.path);
		let rightLeaf = this.findRectoOpenLeaf(rightFile.path);
		if (leftLeaf && rightLeaf) {
			// 两侧都已打开，直接复用
		} else if (leftLeaf) {
			rightLeaf = this.splitRectoLeaf(leftLeaf, false);
		} else if (rightLeaf) {
			leftLeaf = this.splitRectoLeaf(rightLeaf, true);
		} else {
			// A comparison may start while an unrelated note is active. Never replace it.
			const activePath = activeLeaf?.view?.file?.path;
			leftLeaf = activePath === leftFile.path || activePath === rightFile.path
				? activeLeaf : this.app.workspace.getLeaf("tab");
			rightLeaf = this.splitRectoLeaf(leftLeaf, false);
		}
		await this.ensureRectoLeafFile(leftLeaf, leftFile);
		await this.ensureRectoLeafFile(rightLeaf, rightFile);
		// 两个窗口都调成阅读模式（PDF 窗口自动跳过）。
		await this.forceRectoReadingMode(leftLeaf);
		await this.forceRectoReadingMode(rightLeaf);
		return { leftLeaf, rightLeaf };
	},

	// ── 对照阅读的重启记忆 ────────────────────────────────────────────
	persistRectoCompareState(kind, descriptor) {
		if (!this.compareSessions) this.compareSessions = __recto_document_alignment.normalizeRectoCompareSessions(null);
		this.compareSessions[kind] = descriptor;
		void this.save().catch(error => console.warn("Recto: persist compare state failed", __recto_diagnostics.getSanitizedErrorMessage(error)));
	},

	clearRectoCompareState(kind) {
		if (!this.compareSessions || !this.compareSessions[kind]) return;
		this.compareSessions[kind] = null;
		void this.save().catch(error => console.warn("Recto: clear compare state failed", __recto_diagnostics.getSanitizedErrorMessage(error)));
	},

	// 挂上双栏会话（首次开启与重启恢复共用）。
	activateRectoDualPane(sourceLeaf, translationLeaf, sourceFile, translationFile, map) {
		const session = new __recto_reader_compare.RectoDualPaneSession(
			this,
			{ source: { leaf: sourceLeaf, path: sourceFile.path }, translation: { leaf: translationLeaf, path: translationFile.path } },
			map,
		);
		if (!session.attach()) {
			session.detach();
			return false;
		}
		this.dualPaneSession = session;
		this.updateRectoDualPaneFeedback(session);
		this.dualPaneEventRefs = [
			{ target: this.app.workspace, ref: this.app.workspace.on("layout-change", () => this.verifyRectoDualPane()) },
			{ target: this.app.workspace, ref: this.app.workspace.on("file-open", () => this.verifyRectoDualPane()) },
			{ target: this.app.vault, ref: this.app.vault.on("modify", changed => this.scheduleRectoAlignmentRebuild(changed)) },
		];
		this.persistRectoCompareState("dualPane", { sourcePath: sourceFile.path, translationPath: translationFile.path });
		this.scheduleRectoReaderActions?.();
		return true;
	},

	// 挂上 PDF 对照会话（首次开启与重启恢复共用）。
	activateRectoPdfCompare(pdfLeaf, mdLeaf, pdfFile, mdFile, prepared) {
		const session = new __recto_reader_compare.RectoPdfCompareSession(
			this,
			{ pdf: { leaf: pdfLeaf, path: pdfFile.path }, md: { leaf: mdLeaf, path: mdFile.path } },
			prepared.blockMap,
			prepared.lineIndex,
		);
		if (!session.attach()) {
			session.detach();
			return false;
		}
		this.pdfCompareSession = session;
		this.pdfCompareEventRefs = [
			{ target: this.app.workspace, ref: this.app.workspace.on("layout-change", () => this.verifyRectoPdfCompare()) },
			{ target: this.app.workspace, ref: this.app.workspace.on("file-open", () => this.verifyRectoPdfCompare()) },
			{ target: this.app.vault, ref: this.app.vault.on("modify", changed => this.scheduleRectoPdfCompareRebuild(changed)) },
		];
		this.persistRectoCompareState("pdfCompare", { pdfPath: pdfFile.path, mdPath: mdFile.path });
		this.scheduleRectoReaderActions?.();
		return true;
	},

	// 重启后 Obsidian 已自行恢复标签/分栏；按记录找回那两个叶子重新挂会话。
	// 任一文件没被恢复打开（或已删除、锚点失效）就清除记录，不硬开新窗、不打扰用户。
	async restoreRectoCompareSessions() {
		const state = this.compareSessions || {};
		if (state.dualPane) await this.restoreRectoDualPane(state.dualPane);
		if (state.pdfCompare) await this.restoreRectoPdfCompare(state.pdfCompare);
	},

	async restoreRectoDualPane(record) {
		const sourceLeaf = this.findRectoOpenLeaf(record.sourcePath);
		const translationLeaf = this.findRectoOpenLeaf(record.translationPath);
		const sourceFile = this.app.vault.getAbstractFileByPath(record.sourcePath);
		const translationFile = this.app.vault.getAbstractFileByPath(record.translationPath);
		if (this.settings?.documentLanguages) {
			const current = this.resolveRectoLinkedDualPanePair(sourceFile);
			if ((current && current.translationFile.path !== record.translationPath)
				|| (!current && (__recto_document_metadata.migrateDocumentLanguages(this.settings).translationTarget.id !== "zh-Hans" || !/^ch-/.test(translationFile?.name || "")))) {
				this.clearRectoCompareState("dualPane"); return;
			}
		}
		if (!sourceLeaf || !translationLeaf || !(sourceFile instanceof __recto_runtime.obsidian.TFile) || !(translationFile instanceof __recto_runtime.obsidian.TFile)) {
			this.clearRectoCompareState("dualPane");
			return;
		}
		const map = await this.readRectoAlignmentMap(sourceFile, translationFile);
		if (__recto_reader_compare.describeRectoAlignmentBlocker(map)
			|| !this.activateRectoDualPane(sourceLeaf, translationLeaf, sourceFile, translationFile, map)) {
			this.clearRectoCompareState("dualPane");
		}
	},

	async restoreRectoPdfCompare(record) {
		const pdfLeaf = this.findRectoOpenLeaf(record.pdfPath);
		const mdLeaf = this.findRectoOpenLeaf(record.mdPath);
		const pdfFile = this.app.vault.getAbstractFileByPath(record.pdfPath);
		const mdFile = this.app.vault.getAbstractFileByPath(record.mdPath);
		if (this.settings?.documentLanguages) {
			const current = this.resolveRectoLinkedDualPanePair(mdFile);
			if ((current && current.translationFile.path !== record.mdPath)
				|| (!current && (__recto_document_metadata.migrateDocumentLanguages(this.settings).translationTarget.id !== "zh-Hans" || !/^ch-/.test(mdFile?.name || "")))) {
				this.clearRectoCompareState("pdfCompare"); return;
			}
		}
		if (!pdfLeaf || !mdLeaf || !(pdfFile instanceof __recto_runtime.obsidian.TFile) || !(mdFile instanceof __recto_runtime.obsidian.TFile)) {
			this.clearRectoCompareState("pdfCompare");
			return;
		}
		const folder = mdFile.parent && mdFile.parent.path && mdFile.parent.path !== "/" ? `${mdFile.parent.path}/` : "";
		const prepared = await this.readRectoPdfCompareData(mdFile, folder);
		if (prepared.error || !this.activateRectoPdfCompare(pdfLeaf, mdLeaf, pdfFile, mdFile, prepared)) {
			this.clearRectoCompareState("pdfCompare");
		}
	},

	// ── T56 PDF 对照阅读 ──────────────────────────────────────────────
	async toggleRectoPdfCompare() {
		if (this.pdfCompareSession) {
			this.stopRectoPdfCompare();
			return;
		}
		await this.startRectoPdfCompare();
	},

	async startRectoPdfCompare() {
		const file = this.app.workspace.getActiveFile();
		if (!file) {
			__recto_ui_i18n.showRectoNotice(__recto_ui_i18n.rectoUiText("compare.openPaper"), { tone: "attention" });
			return;
		}
		const folder = file.parent && file.parent.path && file.parent.path !== "/" ? `${file.parent.path}/` : "";
		const isPdf = String(file.extension).toLowerCase() === "pdf";
		let linked = this.resolveRectoLinkedDualPanePair(file);
		if (isPdf) {
			// A PDF has no translation frontmatter. Locate its own source first, then use
			// the same persisted target selection as Hub and Markdown compare.
			const info = Object.values(this.folderMap || {}).find(info => info.sourcePath && info.stem
				&& __recto_runtime.obsidian.normalizePath(`${__recto_runtime.nodePath.posix.dirname(info.sourcePath)}/${info.stem}.pdf`) === file.path);
			const source = this.app.vault.getAbstractFileByPath(info?.sourcePath || __recto_runtime.obsidian.normalizePath(`${folder}src-${file.basename}.md`))
				|| this.app.vault.getAbstractFileByPath(__recto_runtime.obsidian.normalizePath(`${folder}en-${file.basename}.md`));
			linked = source instanceof __recto_runtime.obsidian.TFile ? this.resolveRectoLinkedDualPanePair(source) : null;
		}
		const sourceInfo = linked ? Object.values(this.folderMap || {}).find(info => info.sourcePath && info.sourcePath === linked.sourceFile.path) : null;
		const stem = isPdf ? file.basename : sourceInfo?.stem || (linked?.sourceFile.name.startsWith("src-") ? linked.sourceFile.name.slice(4, -3) : null) || __recto_document_alignment.resolveRectoPaperStem(file.name);
		if (!stem) {
			__recto_ui_i18n.showRectoNotice(__recto_ui_i18n.rectoUiText("compare.wrongFile"), { tone: "attention" });
			return;
		}
		const mdFile = linked?.translationFile || (__recto_document_metadata.migrateDocumentLanguages(this.settings).translationTarget.id === "zh-Hans" ? this.app.vault.getAbstractFileByPath(__recto_runtime.obsidian.normalizePath(`${folder}${__recto_library_paths.getChineseMarkdownFileName(stem)}`)) : null);
		if (!(mdFile instanceof __recto_runtime.obsidian.TFile)) {
			__recto_ui_i18n.showRectoNotice(__recto_ui_i18n.rectoUiText("compare.markdownMissing"), { tone: "attention" });
			return;
		}
		const pdfFile = isPdf ? file : this.app.vault.getAbstractFileByPath(__recto_runtime.obsidian.normalizePath(`${folder}${stem}.pdf`));
		if (!(pdfFile instanceof __recto_runtime.obsidian.TFile)) {
			__recto_ui_i18n.showRectoNotice(__recto_ui_i18n.rectoUiText("compare.pdfMissing"), { tone: "attention" });
			return;
		}
		const prepared = await this.readRectoPdfCompareData(mdFile, folder);
		if (prepared.error) {
			__recto_ui_i18n.showRectoNotice(__recto_ui_i18n.rectoUiText("compare.pdfUnavailable", { error: prepared.error }), { tone: "attention" });
			return;
		}
		// 与 startRectoDualPane 同一条规矩：两个对照会话不能同时活着（同一个 `ch-` 窗格上
		// 叠两套 click/scroll 监听）。同样放在所有校验之后，切换即接管。
		if (this.dualPaneSession) {
			this.stopRectoDualPane();

		}
		// T161：同上，另一篇的 PDF 对照先停掉再接管。
		if (this.pdfCompareSession) this.stopRectoPdfCompare();
		// 固定布局：左 PDF + 右中文 md。已开着的 PDF/译文直接复用，不重复开新界面。
		const activeLeaf = this.findRectoOpenLeaf(file.path) || this.app.workspace.getMostRecentLeaf();
		const { leftLeaf, rightLeaf } = await this.openRectoComparePanes(pdfFile, mdFile, activeLeaf);
		if (!this.activateRectoPdfCompare(leftLeaf, rightLeaf, pdfFile, mdFile, prepared)) {
			__recto_ui_i18n.showRectoNotice(__recto_ui_i18n.rectoUiText("compare.pdfBindFailed"), { tone: "error" });
			return;
		}
	},

	// clearPersisted=false 只用于插件卸载/重启：保留记忆，下次启动才好恢复关联。
	stopRectoPdfCompare(clearPersisted = true) {
		if (this.pdfCompareRebuildTimer) clearTimeout(this.pdfCompareRebuildTimer);
		this.pdfCompareRebuildTimer = null;
		for (const item of this.pdfCompareEventRefs || []) item.target.offref(item.ref);
		this.pdfCompareEventRefs = [];
		if (this.pdfCompareSession) this.pdfCompareSession.detach();
		this.pdfCompareSession = null;
		if (clearPersisted) this.clearRectoCompareState("pdfCompare");
		this.scheduleRectoReaderActions?.();
	},

	verifyRectoPdfCompare() {
		if (!this.pdfCompareSession || this.pdfCompareSession.isIntact()) return;
		this.stopRectoPdfCompare();

	},

	scheduleRectoPdfCompareRebuild(file) {
		const session = this.pdfCompareSession;
		if (!session || !file || !file.path || file.path !== session.panes.md.path) return;
		if (this.pdfCompareRebuildTimer) clearTimeout(this.pdfCompareRebuildTimer);
		this.pdfCompareRebuildTimer = setTimeout(() => {
			this.pdfCompareRebuildTimer = null;
			void this.rebuildRectoPdfCompareLineIndex().catch(error => {
				console.warn("Recto: rebuild pdf-compare line index failed", __recto_diagnostics.getSanitizedErrorMessage(error));
			});
		}, __recto_reader_compare.RECTO_ALIGNMENT_REBUILD_DELAY_MS);
	},

	async rebuildRectoPdfCompareLineIndex() {
		const session = this.pdfCompareSession;
		if (!session) return;
		const mdFile = this.app.vault.getAbstractFileByPath(session.panes.md.path);
		if (!(mdFile instanceof __recto_runtime.obsidian.TFile)) return;
		const markdown = await this.app.vault.cachedRead(mdFile);
		if (this.pdfCompareSession !== session) return;
		session.lineIndex = __recto_document_markdown.buildRectoPdfLineIndex(markdown);
	},

	// blockMap（块→页/框）来自 Sidecar；lineIndex（行→块，仅源码视图点击用）来自 md 本身。
	async readRectoPdfCompareData(mdFile, folder) {
		const markdown = await this.app.vault.cachedRead(mdFile);
		const binding = __recto_document_metadata.parseRectoFrontmatter(markdown);
		const metadata = __recto_zotero_metadata.parseSimpleFrontmatter(markdown);
		if (Number(metadata["recto-naming-version"]) === 1) {
			const sourcePath = metadata["recto-source-path"];
			const source = typeof sourcePath === "string" && this.app.vault.getAbstractFileByPath(sourcePath);
			const sourceMarkdown = source instanceof __recto_runtime.obsidian.TFile ? await this.app.vault.read(source) : null;
			const expectedHash = metadata["recto-source-hash"];
			const sourceBinding = __recto_document_metadata.parseRectoFrontmatter(sourceMarkdown);
			// PDF 坐标来自当前译文的生成修订。SRC 编辑不会移动 PDF 上的块。
			const boundSource = sourceMarkdown !== null && __recto_document_metadata.isRectoGeneratedSource(source, sourceMarkdown)
				&& sourceBinding?.documentId && sourceBinding?.sourceRevisionId
				&& sourceBinding.documentId === binding?.documentId && sourceBinding.sourceRevisionId === binding?.sourceRevisionId;
			if (sourceMarkdown === null || (__recto_document_metadata.documentContentHash(sourceMarkdown) !== expectedHash
				&& (!boundSource || !/^[a-f0-9]{64}$/.test(expectedHash)))) {
				return { error: __recto_document_markdown.describeRectoPdfBindingIssue("revision-mismatch") };
			}
		}
		let sidecar;
		try {
			const sidecarPath = __recto_runtime.obsidian.normalizePath(`${folder}${__recto_backend_model.RECTO_METADATA_DIRECTORY}/${__recto_backend_model.RECTO_SIDECAR_FILE}`);
			sidecar = JSON.parse(await this.app.vault.adapter.read(sidecarPath));
		} catch (error) {
			return { error: __recto_document_markdown.describeRectoPdfBindingIssue("sidecar-invalid") };
		}
		const issue = __recto_document_markdown.checkRectoPdfSidecarBinding(sidecar, binding);
		if (issue) return { error: __recto_document_markdown.describeRectoPdfBindingIssue(issue) };
		const blockMap = __recto_document_markdown.buildRectoPdfBlockMap(sidecar);
		let mappedBlocks = 0;
		for (const info of blockMap.values()) if (info.pageIndex !== null) mappedBlocks++;
		if (!mappedBlocks) return { error: __recto_ui_i18n.rectoUiText("compare.pdfNoPageInfo") };
		return { blockMap, lineIndex: __recto_document_markdown.buildRectoPdfLineIndex(markdown), mappedBlocks };
	},

	// 阅读视图没有公开的「DOM 元素 → 源码行」接口，用公开的 getSectionInfo 给块盖上序号属性。
	stampRectoAlignmentBlocks(el, ctx) {
		if (!el || !ctx || typeof ctx.getSectionInfo !== "function") return;
		const info = ctx.getSectionInfo(el);
		if (!info || typeof info.text !== "string") return;
		if (!this.alignmentSectionCache || this.alignmentSectionCache.text !== info.text) {
			this.alignmentSectionCache = {
				text: info.text,
				lines: info.text.split(/\r?\n/),
				hasAnchors: info.text.includes("^rc-"),
			};
		}
		const cache = this.alignmentSectionCache;
		const section = cache.hasAnchors ? cache.lines.slice(info.lineStart, info.lineEnd + 1).join("\n") : "";
		const ranges = section ? __recto_reader_editor_extensions.findRectoAnchorRanges(section) : [];
		if (ranges.length) __recto_reader_editor_extensions.hideRectoAnchorsInElement(el, new Set(ranges.map(range => range.marker)));
		const terminal = ranges.reverse().find(range => !section.slice(range.to, range.lineEnd).trim());
		if (terminal) el.setAttribute(__recto_reader_compare.RECTO_ALIGNED_BLOCK_ATTRIBUTE, terminal.ordinalText);
		else el.removeAttribute?.(__recto_reader_compare.RECTO_ALIGNED_BLOCK_ATTRIBUTE);
	},

	// T66：把来自 PDF 的截图按它在原文里占页面多宽定 md 显示宽度（只缩不放、设最小宽），
	// 数据来自该论文 Sidecar；非论文文件或无 Sidecar 时不处理，纯显示层、不改文件。阅读视图与实时预览都生效。
	// 论文图片是 Obsidian 内嵌（![[...]]，internal-embed），<img> 异步插入——后处理时容器在、图未必在，
	// 故按 .internal-embed[src] 占位容器定位；标准 ![](...) 直出的 <img> 也一并覆盖。
	async resizeRectoImages(el, ctx) {
		if (!el || !ctx || typeof ctx.sourcePath !== "string" || typeof el.querySelectorAll !== "function") return;
		if (this.isUnloading) return;
		const embeds = Array.from(el.querySelectorAll(".internal-embed[src]"));
		const looseImgs = Array.from(el.querySelectorAll("img")).filter(img => !(img.closest && img.closest(".internal-embed[src]")));
		const nodes = [...embeds, ...looseImgs];
		const previous = this.imageResizeSections?.get(el);
		if (previous) {
			// Reading rerenders can reuse the section while replacing its image nodes.
			// Reuse only an unchanged binding; dispose our sizes before checking manual ones.
			if (previous.sourcePath === ctx.sourcePath && previous.targets?.length === nodes.length
				&& previous.targets.every((target, index) => target.node === nodes[index] && target.src === nodes[index].getAttribute("src"))) return;
			previous();
		}
		if (!embeds.length && !looseImgs.length) return;
		// 在第一次自动设宽之前记录手工尺寸；不得把本插件后来写入的 width 误判成用户尺寸。
		const targets = [...embeds, ...looseImgs].filter(target => !__recto_document_markdown.hasRectoManualImageSize(target)
			&& !__recto_document_markdown.hasRectoManualImageSize(target.querySelector?.("img")));
		if (!targets.length) return;
		const win = el.ownerDocument?.defaultView;
		let disposed = false, resizeObserver, imageObserver;
		const owned = new Map();
		const capture = (target, embed) => {
			if (owned.has(target)) return owned.get(target);
			const state = { styles: new Map(), width: embed ? target.getAttribute("width") : undefined };
			for (const key of embed ? ["max-width"] : ["width", "max-width", "height"]) state.styles.set(key, {
				value: target.style.getPropertyValue(key), priority: target.style.getPropertyPriority?.(key) || "",
			});
			owned.set(target, state);
			return state;
		};
		const dispose = () => {
			if (disposed) return;
			disposed = true;
			resizeObserver?.disconnect();
			imageObserver?.disconnect();
			// Editor widgets may reuse DOM for a different image or source mode. Restore only our own writes.
			for (const [target, state] of owned) {
				if (state.width !== undefined && target.getAttribute("width") === state.appliedWidth) {
					if (state.width === null) target.removeAttribute("width"); else target.setAttribute("width", state.width);
				}
				for (const [key, previous] of state.styles) {
					if (target.style.getPropertyValue(key) !== previous.applied || (target.style.getPropertyPriority?.(key) || "") !== previous.appliedPriority) continue;
					if (previous.value) target.style.setProperty(key, previous.value, previous.priority); else target.style.removeProperty(key);
				}
			}
			owned.clear();
			this.imageResizeSections?.delete(el);
			this.imageResizeCleanups?.delete(dispose);
		};
		this.imageResizeSections ||= new WeakMap();
		this.imageResizeCleanups ||= new Set();
		dispose.sourcePath = ctx.sourcePath;
		dispose.targets = nodes.map(node => ({ node, src: node.getAttribute("src") }));
		this.imageResizeSections.set(el, dispose);
		this.imageResizeCleanups.add(dispose);
		const child = typeof ctx.addChild === "function" && typeof __recto_runtime.obsidian.MarkdownRenderChild === "function"
			? new __recto_runtime.obsidian.MarkdownRenderChild(el) : null;
		if (child) { child.onunload = dispose; ctx.addChild(child); }
		let map;
		try { map = await this.getRectoImageWidthMap(ctx.sourcePath); }
		catch (error) { dispose(); return; }
		if (disposed || this.isUnloading || !map?.size) { dispose(); return; }
		const entries = targets.map(target => ({ target, embed: embeds.includes(target),
			entry: map.get(embeds.includes(target) ? __recto_document_markdown.basenameRectoResourcePath(target.getAttribute("src")) : __recto_document_markdown.decodeRectoImageName(target.getAttribute("src"))) })).filter(item => item.entry);
		if (!entries.length) { dispose(); return; }
		const update = () => {
			if (disposed || this.isUnloading) return;
			const containerWidth = this.measureRectoContentWidth(el);
			for (const { target, embed, entry } of entries) {
				const width = __recto_document_markdown.computeRectoImageDisplayWidth(entry, containerWidth, __recto_document_markdown.RECTO_IMAGE_MIN_WIDTH_PX);
				if (width !== null) {
					capture(target, embed);
					const img = embed && target.querySelector("img");
					if (img) capture(img, false);
					if (embed) this.applyRectoEmbedWidth(target, width);
					else this.applyRectoImageWidth(target, width);
					for (const node of img ? [target, img] : [target]) {
						const state = owned.get(node);
						state.appliedWidth = node.getAttribute("width");
						for (const [key, previous] of state.styles) {
							previous.applied = node.style.getPropertyValue(key);
							previous.appliedPriority = node.style.getPropertyPriority?.(key) || "";
						}
					}
				}
			}
			ctx.onImageResize?.();
		};
		update();
		// 绑定渲染块生命周期，使用所属窗口的观察器，兼容弹出窗口；不写滚动位置。
		if (child && win?.ResizeObserver) {
			let previousWidth = this.measureRectoContentWidth(el);
			resizeObserver = new win.ResizeObserver(() => {
				const width = this.measureRectoContentWidth(el);
				if (width === previousWidth) return;
				previousWidth = width;
				update();
			});
			resizeObserver.observe(el.closest?.(".markdown-preview-sizer, .cm-sizer, .cm-content, .markdown-preview-view") || el);
		}
		if (child && win?.MutationObserver && entries.some(item => item.embed)) {
			imageObserver = new win.MutationObserver(update);
			imageObserver.observe(el, { childList: true, subtree: true });
		}
		if (!child) { owned.clear(); dispose(); }
	},

	// 内嵌图异步加载：先按原生 width 属性机制设宽（Obsidian 加载图时套到 <img>）；<img> 已在直接设样式；
	// 未加载的图片由渲染块的 MutationObserver 处理；随块卸载断开，不遗留计时器。
	applyRectoEmbedWidth(embed, width) {
		embed.setAttribute("width", String(width));
		embed.style.setProperty("max-width", "100%", "important");
		const existing = typeof embed.querySelector === "function" ? embed.querySelector("img") : null;
		if (existing) this.applyRectoImageWidth(existing, width);
	},

	// 用 !important 顶住个别主题的 img{width:…!important}；max-width: 100% 确保窄栏时图片不超出列宽。
	applyRectoImageWidth(img, width) {
		img.style.setProperty("width", `${width}px`, "important");
		img.style.setProperty("max-width", "100%", "important");
		img.style.setProperty("height", "auto", "important");
	},

	// 内容列真实宽度：量渲染容器并扣掉左右内边距——sizer 的 clientWidth 含阅读边距，直接用会偏大几十 px，
	// 满栏图会先算大再被列宽夹回。扣掉 padding 得到真实文字列宽；量不到退回块自身宽，再退回阅读宽度设置。
	measureRectoContentWidth(el) {
		if (el && typeof el.closest === "function") {
			const box = el.closest(".markdown-preview-sizer, .cm-sizer, .cm-content, .markdown-preview-view");
			if (box && box.clientWidth > 0) {
				const style = box.ownerDocument.defaultView.getComputedStyle(box);
				const inner = box.clientWidth - (parseFloat(style.paddingLeft) || 0) - (parseFloat(style.paddingRight) || 0);
				if (inner > 0) return inner;
			}
		}
		if (el && el.clientWidth > 0) return el.clientWidth;
		return __recto_reader_theme.getReaderWidthPx(this.settings);
	},

	// 按论文文件夹的 Sidecar 建「资源名 → 占页宽/自然宽」表，按 sidecar 路径 + mtime 缓存；
	// 原文、任意目标译文共用原文 Sidecar；无关联的普通笔记不读取 Sidecar。
	async getRectoImageWidthMap(sourcePath) {
		const file = this.app.vault.getAbstractFileByPath?.(sourcePath);
		const metadata = file && this.app.metadataCache?.getFileCache(file)?.frontmatter;
		const original = __recto_document_markdown.resolveRectoImageSourcePath(sourcePath, this.settings?.documentArtifacts, metadata,
			path => !!this.app.vault.getAbstractFileByPath?.(path));
		if (!original) return null;
		const slash = original.lastIndexOf("/");
		const folder = slash >= 0 ? original.slice(0, slash) : "";
		const sidecarPath = __recto_runtime.obsidian.normalizePath(`${folder}/${__recto_backend_model.RECTO_METADATA_DIRECTORY}/${__recto_backend_model.RECTO_SIDECAR_FILE}`);
		if (!this.imageWidthMapCache) this.imageWidthMapCache = new Map();
		let stat;
		try { stat = await this.app.vault.adapter.stat(sidecarPath); }
		catch (error) { stat = null; }
		if (!stat) return null;
		const cached = this.imageWidthMapCache.get(sidecarPath);
		if (cached && cached.mtime === stat.mtime) return cached.map;
		let map = null;
		try { map = __recto_document_markdown.buildRectoImageWidthMap(JSON.parse(await this.app.vault.adapter.read(sidecarPath))); }
		catch (error) { map = null; }
		this.imageWidthMapCache.set(sidecarPath, { mtime: stat.mtime, map });
		return map;
	},

	// ── T161 论文阅读页页头动作 ──────────────────────────────────────
	// 用 Obsidian 原生 view.addAction 把按钮放进页面已有的标题栏（不新占一行）。判定见 reader/reader-actions.js。
	// 同一个标签页换文件时视图对象会复用，按钮不会自己消失，所以每次布局或文件变化都按标签页重新对一遍。
	registerRectoReaderActions() {
		this.rectoReaderActionViews = new Map();
		const schedule = () => this.scheduleRectoReaderActions();
		this.registerEvent(this.app.workspace.on("layout-change", schedule));
		this.registerEvent(this.app.workspace.on("file-open", schedule));
		// T177：没走成「第一篇转好了」邀请的新用户，第一次自己打开转好的论文时补走「阅读」一章。
		this.registerEvent(this.app.workspace.on("file-open", file => this.maybeStartRectoReadingTourOnOpen(file)));
		this.app.workspace.onLayoutReady(schedule);
	},

	scheduleRectoReaderActions() {
		if (this.rectoReaderActionTimer || this.isUnloading || !this.rectoReaderActionViews) return;
		this.rectoReaderActionTimer = setTimeout(() => {
			this.rectoReaderActionTimer = null;
			try { this.syncRectoReaderActions(); }
			catch (error) { console.warn("Recto: reader actions failed", __recto_diagnostics.getSanitizedErrorMessage(error)); }
		}, 50);
	},

	syncRectoReaderActions() {
		const views = this.rectoReaderActionViews;
		if (!views || this.isUnloading) return;
		const enabled = this.settings?.readerHeaderActions !== false;
		const seen = new Set();
		this.app.workspace.iterateAllLeaves(leaf => {
			const view = leaf.view;
			const type = view && typeof view.getViewType === "function" ? view.getViewType() : "";
			if ((type !== "markdown" && type !== "pdf") || typeof view.addAction !== "function") return;
			seen.add(view);
			const actions = enabled ? this.describeRectoReaderActionsForFile(view.file) : [];
			const key = __recto_reader_compare.rectoReaderActionsKey(actions, label => __recto_ui_i18n.rectoUiText(label));
			const current = views.get(view);
			if (current && current.key === key && current.els.every(el => el.isConnected)) return;
			for (const el of current?.els || []) el.remove();
			if (!actions.length) { views.delete(view); return; }
			const els = [];
			// addAction 把新按钮插在已有按钮的左边，倒着加，页头才按 actions 的顺序从左到右排。
			for (const action of [...actions].reverse()) {
				const custom = !!__recto_ui_brand.HUB_READING_ICON_PATHS[action.icon];
				const el = view.addAction(custom ? "columns-2" : action.icon, __recto_ui_i18n.rectoUiText(action.label), event => {
					void this.runRectoReaderAction(view, action.id, event, el);
				});
				if (custom) {
					__recto_ui_brand.setChromeIcon(el, action.icon);
					el.querySelector("svg")?.classList.add("svg-icon");
				}
				el.classList.add(__recto_reader_compare.RECTO_READER_ACTION_CLASS);
				el.setAttribute("data-recto-reader-action", action.id);
				if (action.active) el.classList.add("is-active");
				if (action.status) el.classList.add(`recto-reader-status-${action.status}`);
				els.push(el);
			}
			// 第一颗挂上的是最右边那颗，紧挨着 Obsidian 自带按钮：在它右侧画一道轻分割线（用户 2026-11-26）。
			els[0]?.classList.add("recto-reader-action-edge");
			views.set(view, { key, els });
		});
		for (const [view, entry] of views) {
			if (seen.has(view)) continue;
			for (const el of entry.els) el.remove();
			views.delete(view);
		}
	},

	disposeRectoReaderActions() {
		if (this.rectoReaderActionTimer) clearTimeout(this.rectoReaderActionTimer);
		this.rectoReaderActionTimer = null;
		for (const entry of this.rectoReaderActionViews?.values() || []) for (const el of entry.els) el.remove();
		this.rectoReaderActionViews?.clear();
	},

	// 页头只读轻量信息（文件在不在、会话、状态），不走 getHubEntries——它会读摘要和 Sidecar，
	// 而这里每次切标签都要跑。完整条目只在真点了按钮时才取。
	getRectoReaderPaper(recordId) {
		const info = this.folderMap?.[recordId];
		if (!info?.stem) return null;
		const vault = this.app.vault;
		const folder = this.getPaperSubFolder(info.stem);
		const folderFile = vault.getAbstractFileByPath(folder);
		const sourceFile = folderFile ? this.findOriginalMarkdownInPaperFolder(folderFile) : null;
		const sourcePath = sourceFile ? sourceFile.path : "";
		const translationPaths = Object.values(this.settings.documentArtifacts?.[sourcePath]?.translations || {}).map(record => record.path);
		translationPaths.push(__recto_runtime.obsidian.normalizePath(`${folder}/${__recto_library_paths.getChineseMarkdownFileName(info.stem)}`));
		return {
			folder,
			stem: info.stem,
			sourcePath,
			// 中文原文本身就是 ch-*.md，不能把它当成自己的译文。
			translationPaths: [...new Set(translationPaths)].filter(path => path !== sourcePath),
			notePath: this.getPaperNotePath(recordId),
			pdfPath: __recto_runtime.obsidian.normalizePath(`${folder}/${info.stem}.pdf`),
		};
	},

	describeRectoReaderActionsForFile(file) {
		if (!(file instanceof __recto_runtime.obsidian.TFile)) return [];
		try {
			const recordId = this.findRecordIdForVaultPath(file.path);
			const paper = recordId ? this.getRectoReaderPaper(recordId) : null;
			const role = paper ? __recto_reader_compare.classifyRectoPaperFileRole(file.path, paper) : "";
			if (!role) return [];
			const exists = path => !!path && this.app.vault.getAbstractFileByPath(path) instanceof __recto_runtime.obsidian.TFile;
			const hasSource = exists(paper.sourcePath);
			const hasTranslation = paper.translationPaths.some(exists);
			return __recto_reader_compare.describeRectoReaderActions({
				role,
				canDualPane: hasSource && hasTranslation,
				canPdfCompare: hasTranslation && exists(paper.pdfPath),
				dualActive: this.isRectoCompareSessionForRecord(this.dualPaneSession, recordId),
				pdfActive: this.isRectoCompareSessionForRecord(this.pdfCompareSession, recordId),
				hasSource,
				hasTranslation,
				hasPdf: exists(paper.pdfPath),
				hasNote: exists(paper.notePath),
				readingStatus: this.getReadingStatus(this.getReadingStateKey(this.folderMap[recordId], recordId)),
			});
		} catch {
			// 论文库路径没配好时 getValidatedBaseFolder 会抛；页头不挂按钮即可，不打扰用户。
			return [];
		}
	},

	isRectoCompareSessionForRecord(session, recordId) {
		if (!session || !recordId) return false;
		return Object.values(session.panes || {}).some(pane => pane?.path && this.findRecordIdForVaultPath(pane.path) === recordId);
	},

	async runRectoReaderAction(view, id, event, anchor) {
		const recordId = view.file ? this.findRecordIdForVaultPath(view.file.path) : null;
		if (!recordId) return;
		try {
			// 右侧分栏从被点的这一页分出去，不是从别处正激活的那页。
			if (id === "open-note" && view.leaf) this.app.workspace.setActiveLeaf?.(view.leaf, { focus: true });
			if (id === "dual-pane" || id === "pdf-compare") await this.toggleRectoReaderCompare(view, id, recordId);
			else if (id === "open-note") await this.openPaperNote(recordId, this.getPaperNoteStyle(), { split: true });
			else if (id === "open-pdf" || id === "open-translation" || id === "open-source") await this.openRectoReaderFileOnLeft(view, this.getRectoReaderPaperPath(recordId, id.slice(5)));
			else if (id === "mark") this.showRectoReaderMarkMenu(recordId, event, anchor);
			else if (id === "cite") this.showRectoReaderCiteMenu(recordId, event, anchor);
		} catch (error) {
			const fallback = id === "open-note" ? "hub.paperNote.failed" : "hub.context.failed";
			__recto_ui_i18n.showRectoNotice(__recto_diagnostics.getUserFacingErrorMessage(error, __recto_ui_i18n.rectoUiText(fallback)), { tone: "error" });
		} finally {
			this.scheduleRectoReaderActions();
		}
	},

	// 点的是哪个标签页就对哪篇论文：对照入口按「当前激活的文件」找论文，所以先把这个标签页设为当前。
	async toggleRectoReaderCompare(view, id, recordId) {
		const dual = id === "dual-pane";
		const session = dual ? this.dualPaneSession : this.pdfCompareSession;
		if (this.isRectoCompareSessionForRecord(session, recordId)) {
			if (dual) this.stopRectoDualPane(); else this.stopRectoPdfCompare();
			return;
		}
		if (view.leaf) this.app.workspace.setActiveLeaf?.(view.leaf, { focus: true });
		if (dual) await this.startRectoDualPane(); else await this.startRectoPdfCompare();
	},

	// 笔记页上的「打开原文」：打开论文库「阅读」默认打开的那份（通常是译文），放在右侧。
	getRectoReaderPaperPath(recordId, kind) {
		const paper = this.getRectoReaderPaper(recordId);
		if (!paper) return "";
		const exists = path => !!path && this.app.vault.getAbstractFileByPath(path) instanceof __recto_runtime.obsidian.TFile;
		if (kind === "pdf") return paper.pdfPath;
		if (kind === "source") return paper.sourcePath;
		return paper.translationPaths.find(exists) || "";
	},

	// 在当前页左边打开论文文件：已经开着就切过去；左边有一栏就在那里打开（那一栏本来就是这篇论文的页面时
	// 直接换过去，否则在那一栏新开标签，不顶掉别的内容）；左边没有就往左分出一栏。
	async openRectoReaderFileOnLeft(view, path) {
		const file = path ? this.app.vault.getAbstractFileByPath(path) : null;
		if (!(file instanceof __recto_runtime.obsidian.TFile)) {
			__recto_ui_i18n.showRectoNotice(__recto_ui_i18n.rectoUiText("hub.fileMissing"), { tone: "attention" });
			return;
		}
		const workspace = this.app.workspace;
		const existing = this.findRectoReadingLeaf(file.path);
		if (existing && existing !== view.leaf) {
			await workspace.revealLeaf?.(existing);
			workspace.setActiveLeaf?.(existing, { focus: true });
			return;
		}
		const leaf = this.pickRectoLeafOnLeft(view.leaf, view.file?.path || "");
		await leaf.openFile(file, { active: true });
		workspace.setActiveLeaf?.(leaf, { focus: true });
	},

	// 在 fromLeaf（通常是笔记，显示 fromPath）左边找一栏放论文：左边已是同一篇论文的页就复用它；左边是别的文件就在
	// 那一栏新开标签；左边没有栏就把 fromLeaf 往左分出一栏。页头「在左侧打开」与笔记里点 ↩ 回跳（T181）共用。
	pickRectoLeafOnLeft(fromLeaf, fromPath) {
		const workspace = this.app.workspace;
		const left = fromLeaf ? this.findRectoLeafOnLeft(fromLeaf) : null;
		let leaf = null;
		if (left) {
			const recordId = fromPath ? this.findRecordIdForVaultPath(fromPath) : null;
			const leftPath = left.view?.file?.path || "";
			if (leftPath && recordId && this.findRecordIdForVaultPath(leftPath) === recordId) leaf = left;
			else if (left.parent && typeof workspace.createLeafInParent === "function") {
				const index = Array.isArray(left.parent.children) ? left.parent.children.indexOf(left) + 1 : 0;
				try { leaf = workspace.createLeafInParent(left.parent, index); } catch { leaf = null; }
			}
		}
		return leaf || (fromLeaf ? this.splitRectoLeaf(fromLeaf, true) : workspace.getLeaf("split", "vertical"));
	},

	// 正在中间区域显示这个文件的 Markdown / PDF 页。不用 findRectoOpenLeaf：侧边栏的大纲、反链等视图也带着
	// 「当前文件」，会被当成开着它，revealLeaf 一调就把侧边栏展开了（T163 真机发现）。
	findRectoReadingLeaf(path) {
		const workspace = this.app.workspace;
		let found = null;
		workspace.iterateAllLeaves(leaf => {
			if (found || leaf.view?.file?.path !== path) return;
			const type = leaf.view.getViewType?.();
			if (type !== "markdown" && type !== "pdf") return;
			const root = leaf.getRoot?.();
			if (root && (root === workspace.leftSplit || root === workspace.rightSplit)) return;
			found = leaf;
		});
		return found;
	},

	// 当前页左边最近的一栏（只看各栏正显示的那个标签：按屏幕位置判断，不读工作区内部结构）。
	findRectoLeafOnLeft(leaf) {
		const rectOf = item => item?.view?.containerEl?.getBoundingClientRect?.();
		const own = rectOf(leaf);
		if (!own || !own.width) return null;
		let best = null, bestRight = -Infinity;
		const visit = item => {
			if (item === leaf) return;
			const rect = rectOf(item);
			if (!rect || !rect.width || !rect.height) return;
			if (rect.right > own.left + 1 || rect.bottom <= own.top || rect.top >= own.bottom) return;
			if (rect.right > bestRight) { best = item; bestRight = rect.right; }
		};
		if (typeof this.app.workspace.iterateRootLeaves === "function") this.app.workspace.iterateRootLeaves(visit);
		else this.app.workspace.iterateAllLeaves(visit);
		return best;
	},

	// 和原生 ⋮ 一样从按钮正下方展开；键盘触发（没有鼠标坐标）也落在同一处。
	showRectoReaderMenu(menu, event, anchor) {
		if (anchor) {
			const rect = anchor.getBoundingClientRect();
			menu.showAtPosition({ x: rect.left, y: rect.bottom }, anchor.ownerDocument);
		} else if (event) menu.showAtMouseEvent(event);
	},

	showRectoReaderMarkMenu(recordId, event, anchor) {
		const info = this.folderMap?.[recordId];
		if (!info) return;
		const items = __recto_reader_compare.describeRectoReaderMarkMenu(this.getReadingStatus(this.getReadingStateKey(info, recordId)), this.paperFlags?.[recordId]);
		const menu = new __recto_runtime.obsidian.Menu();
		for (const item of items) {
			if (item.kind === "separator") { menu.addSeparator(); continue; }
			menu.addItem(menuItem => {
				menuItem.setTitle(__recto_ui_i18n.rectoUiText(item.label)).setIcon(item.icon).onClick(() => { void this.applyRectoReaderMark(recordId, item); });
				if (item.checked && typeof menuItem.setChecked === "function") menuItem.setChecked(true);
			});
		}
		this.showRectoReaderMenu(menu, event, anchor);
	},

	async applyRectoReaderMark(recordId, item) {
		try {
			if (item.kind === "status") await this.setHubReadingStatus([{ recordId }], item.id);
			else await this.setHubPaperFlags([{ recordId }], item.id, !item.checked);
		} catch {
			__recto_ui_i18n.showRectoNotice(__recto_ui_i18n.rectoUiText(item.kind === "status" ? "hub.context.statusFailed" : "hub.flags.failed"), { tone: "error" });
		} finally {
			this.scheduleRectoReaderActions();
		}
	},

	showRectoReaderCiteMenu(recordId, event, anchor) {
		const menu = new __recto_runtime.obsidian.Menu();
		const label = item => __recto_ui_i18n.rectoUiText(item.label, item.params ? Object.fromEntries(Object.entries(item.params).map(([key, value]) => [key, __recto_ui_i18n.rectoUiText(value)])) : undefined);
		const build = (parent, items) => {
			for (const item of items) {
				if (item.kind === "separator") { parent.addSeparator(); continue; }
				if (item.kind === "submenu") {
					// 老版本宿主没有子菜单：就地展开在一条分隔线后面。
					let submenu = null;
					parent.addItem(menuItem => {
						menuItem.setTitle(label(item)).setIcon(item.icon);
						if (typeof menuItem.setSubmenu === "function") submenu = menuItem.setSubmenu();
					});
					if (submenu) build(submenu, item.items);
					else { parent.addSeparator(); build(parent, item.items); }
					continue;
				}
				parent.addItem(menuItem => {
					menuItem.setTitle(label(item)).setIcon(item.icon).onClick(() => { void this.copyRectoReaderCitation(recordId, item.action); });
					if (item.checked && typeof menuItem.setChecked === "function") menuItem.setChecked(true);
				});
			}
		};
		build(menu, __recto_reader_compare.describeRectoReaderCiteMenu(this.getHubCitationStyle()));
		this.showRectoReaderMenu(menu, event, anchor);
	},

	async copyRectoReaderCitation(recordId, action) {
		try {
			if (action === "link" || action === "citation") {
				const entry = this.getHubEntries([recordId])[0];
				if (!entry) throw new Error("record-missing");
				await this.copyHubPaperReferences([entry], action);
			} else await this.copyHubPaperCitations([{ recordId }], action.split(":")[1]);
		} catch {
			__recto_ui_i18n.showRectoNotice(__recto_ui_i18n.rectoUiText("hub.context.failed"), { tone: "error" });
		}
	},

	// 三条命令：对当前打开的论文文件生效，可以绑快捷键。
	getActiveRectoPaperRecordId() {
		const file = this.app.workspace.getActiveFile();
		const recordId = file ? this.findRecordIdForVaultPath(file.path) : null;
		if (!recordId || !this.folderMap?.[recordId]?.stem) {
			__recto_ui_i18n.showRectoNotice(__recto_ui_i18n.rectoUiText("reader.notPaper"), { tone: "attention" });
			return null;
		}
		return recordId;
	},

	async openActiveRectoPaperNote() {
		const recordId = this.getActiveRectoPaperRecordId();
		if (!recordId) return;
		try { await this.openPaperNote(recordId, this.getPaperNoteStyle(), { split: true }); }
		catch (error) { __recto_ui_i18n.showRectoNotice(__recto_diagnostics.getUserFacingErrorMessage(error, __recto_ui_i18n.rectoUiText("hub.paperNote.failed")), { tone: "error" }); }
		finally { this.scheduleRectoReaderActions(); }
	},

	async copyActiveRectoPaperReference() {
		const recordId = this.getActiveRectoPaperRecordId();
		if (recordId) await this.copyRectoReaderCitation(recordId, `bib:${this.getHubCitationStyle()}`);
	},

	async cycleActiveRectoPaperReadingStatus() {
		const recordId = this.getActiveRectoPaperRecordId();
		if (!recordId) return;
		const next = __recto_library_paths.getNextReadingStatus(this.getReadingStatus(this.getReadingStateKey(this.folderMap[recordId], recordId)));
		try {
			await this.setHubReadingStatus([{ recordId }], next);
			__recto_ui_i18n.showRectoNotice(__recto_ui_i18n.rectoUiText("reader.statusChanged", { status: __recto_ui_i18n.rectoUiText(`hub.status.${next}`) }), { tone: "success", brief: true });
		} catch {
			__recto_ui_i18n.showRectoNotice(__recto_ui_i18n.rectoUiText("hub.context.statusFailed"), { tone: "error" });
		} finally {
			this.scheduleRectoReaderActions();
		}
	},

	// ── T162 选区浮动条 ──────────────────────────────────────────────
	// 只在论文的原文 / 译文 / 笔记里选中文字时出现；按钮组合与文本变换见 reader/selection-format.js。
	// 拖选过程中不出现（按下鼠标时收起，松开再判断），键盘选中走 selectionchange。只管主窗口。
	registerRectoSelectionToolbar() {
		if (__recto_runtime.obsidian.Platform?.isMobile) return; // 手机上长按会弹系统菜单，两条叠在一起
		const doc = globalThis.document;
		if (!doc) return;
		const state = this.rectoSelectionToolbar = { el: null, key: "", context: null, timer: null, pointerDown: false, doc };
		const schedule = () => this.scheduleRectoSelectionToolbar();
		this.registerDomEvent(doc, "selectionchange", () => { if (!state.pointerDown) schedule(); });
		this.registerDomEvent(doc, "pointerdown", event => {
			if (state.el && state.el.contains(event.target)) return;
			state.pointerDown = true;
			this.hideRectoSelectionToolbar();
		}, true);
		this.registerDomEvent(doc, "pointerup", () => { state.pointerDown = false; schedule(); }, true);
		this.registerDomEvent(doc, "keydown", event => {
			state.pinned = false; // 键盘改选区（Shift+方向键）要重新摆位
			if (event.key === "Escape") this.hideRectoSelectionToolbar();
		});
		this.registerDomEvent(doc, "scroll", () => { if (state.el && !state.el.hidden) { state.pinned = false; schedule(); } }, { capture: true, passive: true });
		this.registerEvent(this.app.workspace.on("active-leaf-change", () => this.hideRectoSelectionToolbar()));
	},

	scheduleRectoSelectionToolbar() {
		const state = this.rectoSelectionToolbar;
		if (!state || this.isUnloading) return;
		if (state.timer) clearTimeout(state.timer);
		state.timer = setTimeout(() => {
			state.timer = null;
			try { this.updateRectoSelectionToolbar(); }
			catch (error) { this.hideRectoSelectionToolbar(); console.warn("Recto: selection toolbar failed", __recto_diagnostics.getSanitizedErrorMessage(error)); }
		}, 80);
	},

	updateRectoSelectionToolbar() {
		const state = this.rectoSelectionToolbar;
		if (!state || this.isUnloading || state.holding) return;
		if (state.quietUntil && Date.now() < state.quietUntil) { this.hideRectoSelectionToolbar(); return; }
		const context = this.settings?.readerSelectionToolbar === false ? null : this.readRectoSelectionContext();
		if (!context) { this.hideRectoSelectionToolbar(); return; }
		// 刚在编辑模式点过格式：浮动条原地不动，不因改动后的选区重算位置而跳一下。
		if (state.pinned && state.el && !state.el.hidden && state.context?.view === context.view) { state.context = context; return; }
		state.pinned = false;
		const bounds = context.scroller.getBoundingClientRect();
		if (context.rect.bottom < bounds.top || context.rect.top > bounds.bottom) { this.hideRectoSelectionToolbar(); return; }
		const el = this.ensureRectoSelectionToolbar(context.items);
		state.context = context;
		el.hidden = false;
		const win = state.doc.defaultView || window;
		const position = __recto_reader_compare.placeRectoSelectionToolbar(context.rect, { width: el.offsetWidth || 32 * context.items.length, height: el.offsetHeight || 34 },
			{ top: 0, left: 0, right: win.innerWidth, bottom: win.innerHeight }, bounds);
		el.style.top = `${position.top}px`;
		el.style.left = `${position.left}px`;
	},

	// 程序自己选中文字（点 ↩ 跳过去后选中引用的字）时，短时间内不弹浮动条。
	quietRectoSelectionToolbar(ms) {
		if (this.rectoSelectionToolbar) this.rectoSelectionToolbar.quietUntil = Date.now() + ms;
	},

	hideRectoSelectionToolbar() {
		const state = this.rectoSelectionToolbar;
		if (!state) return;
		if (state.timer) { clearTimeout(state.timer); state.timer = null; }
		state.context = null;
		state.pinned = false;
		if (state.el) state.el.hidden = true;
	},

	disposeRectoSelectionToolbar() {
		this.hideRectoSelectionToolbar();
		this.rectoSelectionToolbar?.el?.remove();
		this.rectoSelectionToolbar = null;
	},

	ensureRectoSelectionToolbar(items) {
		const state = this.rectoSelectionToolbar;
		const key = JSON.stringify(items.map(item => [item.id, __recto_ui_i18n.rectoUiText(item.label)]));
		if (state.el && state.key === key && state.el.isConnected) return state.el;
		state.el?.remove();
		const doc = state.doc;
		const el = doc.createElement("div");
		el.classList.add("recto-ui", __recto_reader_compare.RECTO_SELECTION_TOOLBAR_CLASS);
		el.setAttribute("role", "toolbar");
		el.hidden = true;
		for (const item of items) {
			const button = doc.createElement("div");
			button.classList.add("clickable-icon");
			button.setAttribute("role", "button");
			button.setAttribute("data-recto-selection-action", item.id);
			__recto_ui_brand.setChromeIcon(button, item.icon);
			// 不用 aria-label：Obsidian 会给带 aria-label 的元素弹悬停提示（用户 2026-11-26：提示不要）。
			// 名字放进隐藏文字，读屏照样念得出。
			const label = doc.createElement("span");
			label.id = `recto-selection-${item.id}-label`;
			label.hidden = true;
			label.textContent = __recto_ui_i18n.rectoUiText(item.label);
			button.appendChild(label);
			button.setAttribute("aria-labelledby", label.id);
			// 按下时不让焦点和选区离开正文，点完还能接着点另一个。
			button.addEventListener("mousedown", event => event.preventDefault());
			button.addEventListener("click", event => {
				event.preventDefault();
				void this.runRectoSelectionAction(item.id);
			});
			el.appendChild(button);
		}
		doc.body.appendChild(el);
		state.el = el;
		state.key = key;
		return el;
	},

	// 当前选区落在哪个论文页、哪种模式；不是论文页或选在嵌入 / 属性 / 标题里就不出现。
	readRectoSelectionContext() {
		const doc = this.rectoSelectionToolbar?.doc;
		const selection = doc?.getSelection?.();
		if (!selection || selection.isCollapsed || !selection.rangeCount) return null;
		const text = selection.toString();
		if (!text.trim()) return null;
		const range = selection.getRangeAt(0);
		const node = range.commonAncestorContainer;
		const el = node && (node.nodeType === 1 ? node : node.parentElement);
		if (!el || typeof el.closest !== "function") return null;
		if (el.closest(`.markdown-embed, .metadata-container, .frontmatter-container, .inline-title, .view-header, .cm-embed-block, .cm-table-widget, input, textarea, .${__recto_reader_compare.RECTO_SELECTION_TOOLBAR_CLASS}`)) return null;
		let view = null;
		this.app.workspace.iterateAllLeaves(leaf => {
			if (!view && leaf.view?.getViewType?.() === "markdown" && leaf.view.containerEl?.contains(el)) view = leaf.view;
		});
		if (!view?.file) return null;
		const mode = view.getMode?.() === "preview" ? "preview" : "source";
		const root = el.closest(mode === "preview" ? ".markdown-preview-view" : ".cm-content");
		if (!root) return null;
		const target = this.getRectoSelectionTarget(view.file);
		const items = target ? __recto_reader_compare.describeRectoSelectionToolbar(target.role) : [];
		if (!items.length) return null;
		let rect = range.getBoundingClientRect();
		if (!rect.width && !rect.height) rect = range.getClientRects?.()[0] || rect;
		const scroller = el.closest(".markdown-preview-view, .cm-scroller") || view.containerEl;
		return { view, mode, items, rect, scroller, text, range, recordId: target.recordId, role: target.role };
	},

	getRectoSelectionTarget(file) {
		if (!(file instanceof __recto_runtime.obsidian.TFile)) return null;
		try {
			const recordId = this.findRecordIdForVaultPath(file.path);
			const paper = recordId ? this.getRectoReaderPaper(recordId) : null;
			const role = paper ? __recto_reader_compare.classifyRectoPaperFileRole(file.path, paper) : "";
			return role ? { recordId, role } : null;
		} catch {
			return null;
		}
	},

	async runRectoSelectionAction(id) {
		const context = this.readRectoSelectionContext();
		if (!context || !context.items.some(item => item.id === id)) { this.hideRectoSelectionToolbar(); return; }
		// 点格式后浮动条原地留着，可以接着点下一个、或再点一次撤销（用户 2026-11-26）。
		// 编辑模式选区本来就在；阅读模式写回后这段会重新渲染、选区丢失，等它渲染完把同样的字重新选上，
		// 期间不让 selectionchange 把浮动条收起。
		const state = this.rectoSelectionToolbar;
		let kept = false;
		if (id !== "excerpt" && id !== "copy" && context.mode === "preview" && state) state.holding = true;
		try {
			if (id === "excerpt") await this.excerptRectoSelection(context);
			else if (id === "copy") kept = this.copyRectoSelectionQuote(context); // 不改文件，选区还在，浮动条原地留着
			else if (context.mode === "source") { this.formatRectoEditorSelection(context, id); kept = true; }
			else {
				const done = await this.formatRectoPreviewSelection(context, id);
				kept = !!done && await this.reselectRectoPreviewText(context.view, done);
			}
		} catch (error) {
			__recto_ui_i18n.showRectoNotice(__recto_diagnostics.getUserFacingErrorMessage(error, __recto_ui_i18n.rectoUiText("reader.selection.failed")), { tone: "error" });
		} finally {
			if (state) state.holding = false;
			if (kept && state?.el && !state.el.hidden && this.rectoSelectionToolbar === state) state.pinned = true;
			else this.hideRectoSelectionToolbar();
		}
	},

	// 阅读模式写回后：等选区原来的文字节点被换掉（最多约 1.5 秒），在新段落里按同一序号、同一「第几次出现」重新选中。
	async reselectRectoPreviewText(view, done) {
		for (let i = 0; i < 30 && done.old?.isConnected; i++) await new Promise(resolve => setTimeout(resolve, 50));
		const container = view.containerEl;
		const root = done.ordinal
			? container?.querySelector?.(`[${__recto_reader_compare.RECTO_ALIGNED_BLOCK_ATTRIBUTE}="${done.ordinal}"]`)
			: container?.querySelector?.(".markdown-preview-view");
		const doc = root?.ownerDocument;
		if (!doc?.createTreeWalker) return false;
		const nodes = [];
		let raw = "";
		const walker = doc.createTreeWalker(root, 4 /* NodeFilter.SHOW_TEXT */);
		for (let node = walker.nextNode(); node; node = walker.nextNode()) { nodes.push([node, raw.length]); raw += node.nodeValue; }
		const hit = __recto_reader_compare.locateRectoRenderedOccurrence(raw, done.text, done.index);
		if (!hit) return false;
		const at = offset => {
			for (let k = nodes.length - 1; k >= 0; k--) if (nodes[k][1] <= offset) return [nodes[k][0], offset - nodes[k][1]];
			return null;
		};
		const start = at(hit.from), end = at(hit.to);
		if (!start || !end) return false;
		const range = doc.createRange();
		range.setStart(...start);
		range.setEnd(...end);
		const selection = doc.getSelection();
		selection.removeAllRanges();
		selection.addRange(range);
		return true;
	},

	noticeRectoSelectionIssue(code) {
		const key = {
			protected: "reader.selection.protected",
			"multi-block": "reader.selection.multiBlock",
			"cross-block": "reader.selection.multiBlock",
			stale: "reader.selection.stale",
			nothing: "reader.selection.nothing",
		}[code] || "reader.selection.locate";
		if (code !== "empty") __recto_ui_i18n.showRectoNotice(__recto_ui_i18n.rectoUiText(key), { tone: "attention" });
	},

	// 编辑模式：编辑器里直接替换，原生撤销一步回去。
	formatRectoEditorSelection(context, action) {
		const editor = context.view.editor;
		if (!editor) return;
		const markdown = editor.getValue();
		const from = editor.posToOffset(editor.getCursor("from"));
		const to = editor.posToOffset(editor.getCursor("to"));
		if (from === to) return;
		const paragraph = __recto_reader_compare.findRectoParagraphRange(markdown, from, to);
		if (paragraph.error) { this.noticeRectoSelectionIssue(paragraph.error); return; }
		const before = markdown.slice(paragraph.from, paragraph.to);
		const result = __recto_reader_compare.applyRectoInlineFormat(before, from - paragraph.from, to - paragraph.from, action);
		if (result.error) { this.noticeRectoSelectionIssue(result.error); return; }
		if (!result.changed) { this.noticeRectoSelectionIssue("nothing"); return; }
		const change = __recto_reader_compare.diffRectoTextChange(before, result.text);
		const changeFrom = paragraph.from + change.from, changeTo = paragraph.from + change.to;
		const next = markdown.slice(0, changeFrom) + change.text + markdown.slice(changeTo);
		// T166：往原文写格式前先记基线，之后翻译与双栏的源哈希校验认得这一版。
		if (context.role === "source") this.recordRectoSourceFormatChange(context.view.file.path, markdown, next);
		if (typeof editor.transaction === "function") {
			// 改动与新选区同一笔提交：分两步的话实时预览重绘时会把选区撑到记号外面。新选区按改后的文本算行列。
			editor.transaction({
				changes: [{ from: editor.offsetToPos(changeFrom), to: editor.offsetToPos(changeTo), text: change.text }],
				selection: { from: __recto_reader_compare.rectoOffsetToPos(next, paragraph.from + result.from), to: __recto_reader_compare.rectoOffsetToPos(next, paragraph.from + result.to) },
			});
			return;
		}
		editor.replaceRange(change.text, editor.offsetToPos(changeFrom), editor.offsetToPos(changeTo));
		editor.setSelection(editor.offsetToPos(paragraph.from + result.from), editor.offsetToPos(paragraph.from + result.to));
	},

	// 阅读模式：用段落上的 data-recto-block 找回源码段，在段内按第几次出现定位；
	// 没有锚点（如笔记）时只认全文唯一的一处。定位不了就提示切到编辑模式，不硬改。
	async formatRectoPreviewSelection(context, action) {
		const { range, view } = context;
		const blockOf = node => (node && (node.nodeType === 1 ? node : node.parentElement))?.closest?.(`[${__recto_reader_compare.RECTO_ALIGNED_BLOCK_ATTRIBUTE}]`) || null;
		const block = blockOf(range.startContainer);
		if (block !== blockOf(range.endContainer)) { this.noticeRectoSelectionIssue("cross-block"); return; }
		const file = view.file;
		const markdown = await this.app.vault.read(file);
		let target, renderedIndex = 0;
		if (block) {
			const doc = block.ownerDocument;
			const whole = doc.createRange();
			whole.selectNodeContents(block);
			const head = doc.createRange();
			head.setStart(block, 0);
			head.setEnd(range.startContainer, range.startOffset);
			const rendered = __recto_reader_compare.rectoRenderedOccurrence(whole.toString(), head.toString(), context.text);
			renderedIndex = rendered.index;
			target = __recto_reader_compare.locateRectoAnchoredSelection(markdown, block.getAttribute(__recto_reader_compare.RECTO_ALIGNED_BLOCK_ATTRIBUTE), context.text, rendered);
		} else target = __recto_reader_compare.locateRectoUniqueSelection(markdown, context.text);
		if (target.error) { this.noticeRectoSelectionIssue(target.error); return; }
		const before = markdown.slice(target.block.from, target.block.to);
		const result = __recto_reader_compare.applyRectoInlineFormat(before, target.from, target.to, action);
		if (result.error) { this.noticeRectoSelectionIssue(result.error); return; }
		if (!result.changed) { this.noticeRectoSelectionIssue("nothing"); return; }
		let stale = false;
		await this.app.vault.process(file, current => {
			if (current.slice(target.block.from, target.block.to) !== before) { stale = true; return current; }
			const next = current.slice(0, target.block.from) + result.text + current.slice(target.block.to);
			if (context.role === "source") this.recordRectoSourceFormatChange(file.path, current, next);
			return next;
		});
		if (stale) { this.noticeRectoSelectionIssue("stale"); return; }
		// 交回去重新选中用：段落序号、选中的字、它在本段渲染文字里是第几次出现（格式记号不显示，改完次数不变）。
		const start = range.startContainer;
		return { ordinal: block ? block.getAttribute(__recto_reader_compare.RECTO_ALIGNED_BLOCK_ATTRIBUTE) : "", index: renderedIndex, text: context.text,
			old: start || null }; // 等选区起点所在的文字节点被换掉（Obsidian 可能复用段落元素、只换里面的内容）
	},

	// 摘到笔记：引用块 + 指回原段的块链接，追加到本篇笔记末尾，笔记在右侧打开、光标停在下一行。
	// 摘录与复制共用：编辑模式取源码选区（带着里面的格式），阅读模式取渲染文字；锚点序号取所在段落的。
	readRectoQuoteSource(context) {
		const { view } = context;
		let text = context.text, ordinal = "";
		if (context.mode === "source" && view.editor) {
			const editor = view.editor;
			text = editor.getSelection() || text;
			const markdown = editor.getValue();
			const paragraph = __recto_reader_compare.findRectoParagraphRange(markdown, editor.posToOffset(editor.getCursor("from")), editor.posToOffset(editor.getCursor("to")));
			if (!paragraph.error) ordinal = __recto_reader_compare.findRectoParagraphAnchor(markdown.slice(paragraph.from, paragraph.to));
		} else {
			const node = context.range?.startContainer;
			ordinal = (node && (node.nodeType === 1 ? node : node.parentElement))?.closest?.(`[${__recto_reader_compare.RECTO_ALIGNED_BLOCK_ATTRIBUTE}]`)?.getAttribute(__recto_reader_compare.RECTO_ALIGNED_BLOCK_ATTRIBUTE) || "";
		}
		return { text, ordinal };
	},

	// T165：复制引用——内容同摘录（引用块 + 指回原段的链接），链接显示论文称呼，贴到用户自己的任何笔记里。
	// 链接用全库最短可辨的写法（不知道会贴到哪）。返回是否复制成功。
	copyRectoSelectionQuote(context) {
		const { view, recordId } = context;
		const { text, ordinal } = this.readRectoQuoteSource(context);
		const linktext = this.app.metadataCache?.fileToLinktext?.(view.file, "", true) || view.file.basename;
		const alias = (recordId && this.getHubPaperCitationLabel?.({ recordId })) || "";
		const quote = __recto_reader_compare.buildRectoExcerptMarkdown(text, linktext, ordinal, alias);
		if (!quote) return false;
		const clipboard = require("electron").clipboard;
		if (!clipboard?.writeText) throw new Error("clipboard-unavailable");
		clipboard.writeText(quote);
		__recto_ui_i18n.showRectoNotice(__recto_ui_i18n.rectoUiText("reader.selection.copied"), { tone: "success", brief: true });
		return true;
	},

	async excerptRectoSelection(context) {
		const { view, recordId } = context;
		const { text, ordinal } = this.readRectoQuoteSource(context);
		const notePath = this.getPaperNotePath(recordId);
		const linktext = this.app.metadataCache?.fileToLinktext?.(view.file, notePath, true) || view.file.basename;
		const excerpt = __recto_reader_compare.buildRectoExcerptMarkdown(text, linktext, ordinal);
		if (!excerpt) return;
		// 右侧分栏从选文字的这一页分出去。
		if (view.leaf) this.app.workspace.setActiveLeaf?.(view.leaf, { focus: false });
		const opened = await this.openPaperNote(recordId, this.getPaperNoteStyle(), { split: true });
		const leaf = opened?.leaf;
		if (leaf && leaf.view?.getMode?.() === "preview" && typeof leaf.setViewState === "function") {
			const viewState = leaf.getViewState();
			await leaf.setViewState({ ...viewState, state: { ...viewState.state, mode: "source" } });
		}
		const noteView = leaf?.view;
		const editor = noteView?.file?.path === opened?.file?.path ? noteView.editor : null;
		if (editor) {
			const plan = __recto_reader_compare.planRectoExcerptAppend(editor.getValue(), excerpt);
			editor.replaceRange(plan.insert, editor.offsetToPos(plan.at));
			const cursor = editor.offsetToPos(plan.cursor);
			editor.setCursor(cursor);
			editor.scrollIntoView?.({ from: cursor, to: cursor }, true);
			editor.focus();
		} else if (opened?.file) {
			await this.app.vault.process(opened.file, current => current + __recto_reader_compare.planRectoExcerptAppend(current, excerpt).insert);
		}
	},
	// ── T170 论文页标题导览 / T173 PDF 书签导览 ───────────────────────
	// 判定见 reader/heading-nav.js。每个打开着论文原文 / 译文 / PDF 的标签页各挂一条；双栏时两栏各一条，语言随本栏。
	// 第二版（用户 2026-11-26）：刻度与标题是同一行——收起时卡片只有刻度那一列宽，展开时卡片向左长出、标题淡入，
	// 刻度原地不动；悬停的那一行标题与刻度加深加粗（第三版去掉了滑动底色）。
	// 挂在 .workspace-leaf 上而不是视图容器里：双栏与 PDF 对照在视图容器上以捕获阶段收点击，编辑模式下会按光标
	// 所在段落去对齐对侧；导览的点击不该被它们当成「点了某段」。跳转前另行告诉双栏 / PDF 对照这是用户主动滚动。
	// T173：界面部件与视图无关，视图相关的四件事（框在哪、谁在滚、当前节、怎么跳）由适配器给：
	// Markdown 按源码行（getScroll / applyScroll），PDF 按页几何算像素（书签自带页码与页内坐标）。
	registerRectoHeadingNav() {
		this.rectoHeadingNavViews = new Map();
		this.rectoPdfOutlineCache = new Map();
		const schedule = () => this.scheduleRectoHeadingNav();
		this.registerEvent(this.app.workspace.on("layout-change", schedule));
		this.registerEvent(this.app.workspace.on("file-open", schedule));
		// 栏宽变化主要靠每条导览自己的 ResizeObserver；拖分栏、缩放窗口时宿主的 resize 事件再兜一次。
		this.registerEvent(this.app.workspace.on("resize", schedule));
		this.registerEvent(this.app.metadataCache.on("changed", file => {
			for (const entry of this.rectoHeadingNavViews?.values() || []) if (entry.view.file === file) { schedule(); return; }
			if (this.app.workspace.getActiveFile?.() === file) schedule();
		}));
		this.app.workspace.onLayoutReady(schedule);
	},

	scheduleRectoHeadingNav() {
		if (this.rectoHeadingNavTimer || this.isUnloading || !this.rectoHeadingNavViews) return;
		this.rectoHeadingNavTimer = setTimeout(() => {
			this.rectoHeadingNavTimer = null;
			try { this.syncRectoHeadingNav(); }
			catch (error) { console.warn("Recto: heading nav failed", __recto_diagnostics.getSanitizedErrorMessage(error)); }
		}, 80);
	},

	syncRectoHeadingNav() {
		const views = this.rectoHeadingNavViews;
		if (!views || this.isUnloading) return;
		const enabled = this.settings?.readerHeadingNav !== false && !__recto_runtime.obsidian.Platform?.isMobile;
		const seen = new Set();
		this.app.workspace.iterateAllLeaves(leaf => {
			const view = leaf.view;
			const type = view?.getViewType?.();
			if (!enabled || (type !== "markdown" && type !== "pdf") || !view.file || !view.containerEl?.parentElement || !view.contentEl) return;
			const { role, items } = type === "pdf" ? this.readRectoPdfNavItems(view) : this.readRectoHeadingNavItems(view);
			if (items.length < 2) return;
			seen.add(view);
			const key = `${type}\n${view.file.path}\n${__recto_reader_compare.rectoHeadingNavKey(items)}`;
			let entry = views.get(view);
			if (entry && (entry.key !== key || !entry.el.isConnected || entry.host !== view.containerEl.parentElement)) {
				this.disposeRectoHeadingNavEntry(entry);
				entry = null;
			}
			if (!entry) {
				const adapter = type === "pdf" ? this.createRectoPdfNavAdapter(view) : this.createRectoMdNavAdapter(view);
				entry = this.mountRectoHeadingNav(view, items, key, adapter);
				views.set(view, entry);
			}
			entry.role = role;
			this.layoutRectoHeadingNav(entry);
		});
		for (const [view, entry] of views) {
			if (seen.has(view)) continue;
			this.disposeRectoHeadingNavEntry(entry);
			views.delete(view);
		}
	},

	readRectoHeadingNavItems(view) {
		const role = this.getRectoSelectionTarget(view.file)?.role || "";
		if (role !== "source" && role !== "translation") return { role, items: [] };
		return { role, items: __recto_reader_compare.buildRectoHeadingNavItems(this.app.metadataCache.getFileCache(view.file)?.headings) };
	},

	// ── Markdown 适配器：按源码行 ───────────────────────────────────────
	createRectoMdNavAdapter(view) {
		return {
			kind: "markdown",
			frame: () => view.contentEl,
			scroller: () => __recto_reader_compare.getRectoMdScroller(view),
			active: items => {
				const mode = view.currentMode;
				return __recto_reader_compare.findRectoActiveHeading(items, mode && typeof mode.getScroll === "function" ? mode.getScroll() : NaN);
			},
			// 阅读视图是按需渲染的，远处的标题此刻可能还没有 DOM，所以按行号跳，不找元素。
			jump: item => {
				const mode = view.currentMode;
				if (!mode || typeof mode.applyScroll !== "function") return false;
				this.noteRectoHeadingNavIntent(view);
				mode.applyScroll(item.line);
				return true;
			},
			intent: () => this.noteRectoHeadingNavIntent(view),
		};
	},

	noteRectoHeadingNavIntent(view) {
		const session = this.dualPaneSession;
		if (!session?.panes || typeof session.resumeFromReadingIntent !== "function") return;
		for (const side of ["source", "translation"]) {
			if (session.panes[side]?.leaf?.view === view) session.resumeFromReadingIntent(side);
		}
	},

	// ── PDF 适配器：书签位置按页几何换成像素 ─────────────────────────────
	// 只认论文 PDF（论文文件夹里与 stem 同名的那份）；书签异步读，读完再排一次同步。
	readRectoPdfNavItems(view) {
		const role = this.getRectoSelectionTarget(view.file)?.role || "";
		if (role !== "pdf") return { role, items: [] };
		return { role, items: this.peekRectoPdfOutline(view.file) };
	},

	// 同一份 PDF（路径 + 修改时间 + 大小）只读一次书签；读失败也记成空，文件没变就不再重试。
	peekRectoPdfOutline(file) {
		const cache = this.rectoPdfOutlineCache || (this.rectoPdfOutlineCache = new Map());
		const stamp = `${file.stat?.mtime || 0}:${file.stat?.size || 0}`;
		const cached = cache.get(file.path);
		if (cached && cached.stamp === stamp) return cached.items || [];
		const record = { stamp, items: null };
		cache.delete(file.path);
		cache.set(file.path, record);
		while (cache.size > 32) cache.delete(cache.keys().next().value);
		Promise.resolve()
			.then(() => this.readRectoPdfOutline(file))
			.then(tree => __recto_reader_compare.buildRectoPdfOutlineNavItems(tree))
			.catch(error => { console.warn("Recto: read pdf outline failed", __recto_diagnostics.getSanitizedErrorMessage(error)); return []; })
			.then(items => {
				if (cache.get(file.path) !== record) return;
				record.items = items;
				if (items.length >= 2) this.scheduleRectoHeadingNav();
			});
		return [];
	},

	// 用 Obsidian 公开的 loadPdfJs 另开一份文档只读书签，不碰 PDF 视图内部对象。
	// 返回解析过目标的书签树 [{ title, pageIndex, fraction, items }]；目标解析不了的条目 pageIndex 为 null。
	async readRectoPdfOutline(file) {
		if (typeof this.rectoPdfOutlineReader === "function") return await this.rectoPdfOutlineReader(file);
		const pdfjs = await __recto_runtime.obsidian.loadPdfJs();
		const bytes = await this.app.vault.readBinary(file);
		const doc = await pdfjs.getDocument({ data: new Uint8Array(bytes) }).promise;
		try {
			const outline = await doc.getOutline();
			if (!Array.isArray(outline) || !outline.length) return [];
			const pages = new Map();
			const pageInfo = index => {
				if (!pages.has(index)) pages.set(index, doc.getPage(index + 1).then(page => ({ view: page.view, rotate: page.rotate })).catch(() => null));
				return pages.get(index);
			};
			let count = 0;
			const resolve = async nodes => {
				const out = [];
				for (const node of nodes) {
					if (++count > __recto_reader_compare.RECTO_PDF_OUTLINE_MAX_ITEMS) break;
					let pageIndex = null;
					let fraction = 0;
					try {
						const dest = typeof node.dest === "string" ? await doc.getDestination(node.dest) : node.dest;
						if (Array.isArray(dest)) {
							const ref = dest[0];
							pageIndex = ref && typeof ref === "object" ? await doc.getPageIndex(ref) : Number.isInteger(ref) ? ref : null;
							const info = Number.isInteger(pageIndex) ? await pageInfo(pageIndex) : null;
							if (info) fraction = __recto_reader_compare.computeRectoPdfDestFraction(dest, info.view, info.rotate);
						}
					} catch { pageIndex = null; }
					const children = Array.isArray(node.items) && node.items.length ? await resolve(node.items) : [];
					out.push({ title: node.title, pageIndex, fraction, items: children });
				}
				return out;
			};
			return await resolve(outline);
		} finally {
			Promise.resolve(doc.destroy?.()).catch(() => {});
		}
	},

	createRectoPdfNavAdapter(view) {
		const scroller = () => __recto_reader_compare.getRectoPdfViewScroller(view);
		const tops = (items, el) => __recto_reader_compare.computeRectoPdfOutlineTops(items, __recto_reader_compare.measureRectoPdfPageGeometry(view, el));
		return {
			kind: "pdf",
			// pdf.js 的滚动容器就是导览的框：顶部工具栏不算，右边贴着它的滚动条。
			frame: scroller,
			scroller,
			active: items => {
				const el = scroller();
				return el ? __recto_reader_compare.findRectoActiveByPosition(tops(items, el), el.scrollTop + __recto_reader_compare.RECTO_PDF_NAV_TOP_MARGIN + 2) : -1;
			},
			jump: item => {
				const el = scroller();
				const top = el ? tops([item], el)[0] : NaN;
				if (!Number.isFinite(top)) return false;
				this.noteRectoPdfNavIntent(view);
				el.scrollTop = Math.max(0, top - __recto_reader_compare.RECTO_PDF_NAV_TOP_MARGIN);
				return true;
			},
			intent: () => this.noteRectoPdfNavIntent(view),
		};
	},

	// PDF 对照开着时，导览引起的滚动由 PDF 驱动，md 侧照常跟过来。
	noteRectoPdfNavIntent(view) {
		const session = this.pdfCompareSession;
		if (session && typeof session.getPdfView === "function" && session.getPdfView() === view && typeof session.claimDriver === "function") session.claimDriver("pdf");
	},

	// ── 界面部件（与视图无关）─────────────────────────────────────────
	mountRectoHeadingNav(view, items, key, adapter) {
		const host = view.containerEl.parentElement;
		const doc = host.ownerDocument;
		const make = (tag, cls) => { const el = doc.createElement(tag); if (cls) el.className = cls; return el; };
		const el = make("nav", `recto-ui ${__recto_reader_compare.RECTO_HEADING_NAV_CLASS}${adapter.kind === "pdf" ? " is-pdf" : ""}`);
		el.setAttribute("aria-label", __recto_ui_i18n.rectoUiText("reader.headingNav.label"));
		el.hidden = true;
		const card = make("div", "recto-heading-nav-card");
		card.tabIndex = 0;
		card.setAttribute("role", "button");
		card.setAttribute("aria-expanded", "false");
		card.setAttribute("aria-label", __recto_ui_i18n.rectoUiText("reader.headingNav.label"));
		const list = make("div", "recto-heading-nav-list");
		const rows = [];
		// 一行 = 标题 + 刻度；只列刻度那两级（相对深度 0、1），更深的标题跳转时归到所属的这一行。
		for (const item of items) {
			if (!item.tick) continue;
			const row = make("div", "recto-heading-nav-row");
			row.setAttribute("role", "button");
			row.tabIndex = -1;
			row.dataset.depth = String(item.depth);
			row.dataset.index = String(item.index);
			const label = make("span", "recto-heading-nav-label");
			this.fillRectoHeadingNavRow(label, item.text);
			row.append(label, make("span", "recto-heading-nav-tick"));
			list.appendChild(row);
			rows.push(row);
		}
		card.appendChild(list);
		el.appendChild(card);
		host.appendChild(el);

		const entry = { view, adapter, host, el, card, list, rows, hoverRow: null, items, key, role: "", active: -2, pinnedUntil: 0, frame: null, openTimer: null, closeTimer: null, retryTimer: null, retries: 0, cleanups: [] };
		const listen = (target, type, handler, options) => {
			target.addEventListener(type, handler, options);
			entry.cleanups.push(() => target.removeEventListener(type, handler, options));
		};
		const rowOf = event => event.target?.closest?.(".recto-heading-nav-row") || null;
		listen(card, "mouseenter", () => this.openRectoHeadingNavSoon(entry, 80));
		listen(card, "mouseleave", () => { if (!el.contains(doc.activeElement)) this.closeRectoHeadingNavSoon(entry, 200); });
		listen(list, "mousemove", event => { const row = rowOf(event); if (row && row !== entry.hoverRow) this.moveRectoHeadingNavHover(entry, row); });
		listen(list, "mouseleave", () => { if (!el.contains(doc.activeElement)) this.moveRectoHeadingNavHover(entry, null); });
		listen(card, "focus", () => this.openRectoHeadingNav(entry));
		listen(el, "focusout", event => { if (!el.contains(event.relatedTarget)) this.closeRectoHeadingNavSoon(entry, 0); });
		listen(card, "click", event => {
			const index = Number(rowOf(event)?.dataset.index);
			if (Number.isInteger(index)) this.jumpRectoHeadingNav(entry, index);
			else this.openRectoHeadingNav(entry);
		});
		// 按下时不抢焦点：鼠标点完焦点留在正文，接着用键盘翻页不受影响。
		listen(card, "mousedown", event => event.preventDefault());
		listen(el, "keydown", event => this.handleRectoHeadingNavKey(entry, event));
		// 卡片在滚动容器外面：收起时、或展开了但列表不用滚时，滚轮转给正文，像没有这条东西一样。
		listen(card, "wheel", event => {
			const open = card.classList.contains("is-open");
			if (open && list.scrollHeight > list.clientHeight + 1) return;
			const scroller = adapter.scroller();
			if (!scroller || !event.deltaY) return;
			event.preventDefault();
			adapter.intent();
			scroller.scrollBy({ top: event.deltaY });
		}, { passive: false });
		listen(view.containerEl, "scroll", () => this.queueRectoHeadingNavActive(entry), { capture: true, passive: true });
		const win = doc.defaultView;
		if (win && typeof win.ResizeObserver === "function") {
			const observer = new win.ResizeObserver(() => this.layoutRectoHeadingNav(entry));
			observer.observe(view.contentEl);
			entry.cleanups.push(() => observer.disconnect());
		}
		return entry;
	},

	// 公式段用 Obsidian 公开的 renderMath 排版（与正文同一套 MathJax）；没有这个接口或渲染失败时退回 TeX 原文。
	fillRectoHeadingNavRow(target, text) {
		let math = false;
		for (const part of __recto_reader_compare.splitRectoHeadingMath(text)) {
			if (part.tex !== undefined && typeof __recto_runtime.obsidian.renderMath === "function") {
				try { target.appendChild(__recto_runtime.obsidian.renderMath(part.tex, false)); math = true; continue; }
				catch { /* 退回原文 */ }
			}
			target.appendChild(target.ownerDocument.createTextNode(part.tex !== undefined ? part.tex : part.text));
		}
		if (math && typeof __recto_runtime.obsidian.finishRenderMath === "function") Promise.resolve(__recto_runtime.obsidian.finishRenderMath()).catch(() => {});
	},

	// 位置、显隐、行距跟着框的尺寸走；滚动条宽度现量，刻度贴在滚动条左边。
	// PDF 刚打开时 pdf.js 还没建出页元素，框（滚动容器）找不到：视图可见时隔一会儿再量，有上限，不长期轮询。
	layoutRectoHeadingNav(entry) {
		const { view, host, el, adapter } = entry;
		if (!el.isConnected || this.isUnloading) return;
		const frame = adapter.frame();
		clearTimeout(entry.retryTimer);
		entry.retryTimer = null;
		if (!frame) {
			el.hidden = true;
			this.closeRectoHeadingNav(entry);
			if (view.contentEl?.offsetWidth > 0 && entry.retries < 20) {
				entry.retries++;
				entry.retryTimer = setTimeout(() => { entry.retryTimer = null; this.layoutRectoHeadingNav(entry); }, 300);
			}
			return;
		}
		entry.retries = 0;
		const width = frame.offsetWidth;
		const height = frame.offsetHeight;
		const show = __recto_reader_compare.shouldShowRectoHeadingNav({ enabled: this.settings?.readerHeadingNav !== false, role: entry.role, width, count: entry.items.length });
		el.hidden = !show;
		if (!show) { this.closeRectoHeadingNav(entry); return; }
		const hostRect = host.getBoundingClientRect();
		const rect = frame.getBoundingClientRect();
		const scroller = adapter.scroller();
		const gutter = scroller ? Math.max(0, scroller.offsetWidth - scroller.clientWidth) : 0;
		el.style.top = `${Math.round(rect.top - hostRect.top)}px`;
		el.style.height = `${height}px`;
		el.style.right = `${Math.round(hostRect.right - rect.right) + gutter}px`;
		// 收起与展开用同一个行距，刻度在两种状态下位置完全一致；放不下时列表自己滚。
		el.style.setProperty("--rc-heading-nav-pitch", `${__recto_reader_compare.computeRectoHeadingTickPitch(entry.rows.length, height)}px`);
		el.style.setProperty("--rc-heading-nav-room", `${Math.max(120, height - 24)}px`);
		this.updateRectoHeadingNavActive(entry);
	},

	queueRectoHeadingNavActive(entry) {
		if (entry.frame !== null) return;
		const win = entry.el.ownerDocument.defaultView || window;
		entry.frame = win.requestAnimationFrame(() => {
			entry.frame = null;
			this.updateRectoHeadingNavActive(entry);
		});
	},

	updateRectoHeadingNavActive(entry, forced) {
		if (forced === undefined && Date.now() < entry.pinnedUntil) return;
		const active = forced === undefined ? entry.adapter.active(entry.items) : forced;
		if (active === entry.active) return;
		entry.active = active;
		const tick = __recto_reader_compare.findRectoActiveTick(entry.items, active);
		for (const row of entry.rows) {
			const on = Number(row.dataset.index) === tick;
			row.classList.toggle("is-active", on);
			if (on) {
				row.setAttribute("aria-current", "location");
				this.revealRectoHeadingNavRow(entry, row);
			} else row.removeAttribute("aria-current");
		}
	},

	// 列表放不下而自己滚时，让当前行留在可见范围里。只滚列表本身，不用 scrollIntoView（它会连带滚动外层）。
	revealRectoHeadingNavRow(entry, row) {
		const list = entry.list;
		if (!row || list.scrollHeight <= list.clientHeight + 1) return;
		const top = row.offsetTop;
		const bottom = top + row.offsetHeight;
		if (top < list.scrollTop) list.scrollTop = top;
		else if (bottom > list.scrollTop + list.clientHeight) list.scrollTop = bottom - list.clientHeight;
	},

	// 悬停（或键盘移到）的那一行：标题与刻度加深加粗，不铺底色（用户 2026-11-26 第三版）。
	moveRectoHeadingNavHover(entry, row) {
		entry.hoverRow?.classList.remove("is-hover");
		entry.hoverRow = row;
		row?.classList.add("is-hover");
	},

	openRectoHeadingNavSoon(entry, ms) {
		clearTimeout(entry.closeTimer);
		entry.closeTimer = null;
		if (entry.card.classList.contains("is-open") || entry.openTimer) return;
		entry.openTimer = setTimeout(() => { entry.openTimer = null; this.openRectoHeadingNav(entry); }, ms);
	},

	closeRectoHeadingNavSoon(entry, ms) {
		clearTimeout(entry.openTimer);
		entry.openTimer = null;
		clearTimeout(entry.closeTimer);
		entry.closeTimer = setTimeout(() => { entry.closeTimer = null; this.closeRectoHeadingNav(entry); }, ms);
	},

	openRectoHeadingNav(entry) {
		clearTimeout(entry.openTimer);
		clearTimeout(entry.closeTimer);
		entry.openTimer = entry.closeTimer = null;
		if (entry.el.hidden || entry.card.classList.contains("is-open")) return;
		entry.card.classList.add("is-open");
		entry.card.setAttribute("aria-expanded", "true");
	},

	closeRectoHeadingNav(entry) {
		clearTimeout(entry.openTimer);
		clearTimeout(entry.closeTimer);
		entry.openTimer = entry.closeTimer = null;
		if (!entry.card.classList.contains("is-open")) return;
		entry.card.classList.remove("is-open");
		entry.card.setAttribute("aria-expanded", "false");
		this.moveRectoHeadingNavHover(entry, null);
	},

	handleRectoHeadingNavKey(entry, event) {
		const doc = entry.el.ownerDocument;
		const at = entry.rows.indexOf(doc.activeElement);
		const activeRow = Math.max(0, entry.rows.findIndex(row => row.classList.contains("is-active")));
		const focusRow = index => {
			this.openRectoHeadingNav(entry);
			const row = entry.rows[Math.max(0, Math.min(entry.rows.length - 1, index))];
			if (!row) return;
			row.focus({ preventScroll: true });
			this.revealRectoHeadingNavRow(entry, row);
			this.moveRectoHeadingNavHover(entry, row);
		};
		if (event.key === "Escape") {
			this.closeRectoHeadingNav(entry);
			if (entry.el.contains(doc.activeElement)) entry.card.focus({ preventScroll: true });
		} else if (event.key === "ArrowDown") focusRow(at < 0 ? activeRow : at + 1);
		else if (event.key === "ArrowUp") focusRow(at < 0 ? activeRow : at - 1);
		else if (event.key === "Home" && at >= 0) focusRow(0);
		else if (event.key === "End" && at >= 0) focusRow(entry.rows.length - 1);
		else if ((event.key === "Enter" || event.key === " ") && at >= 0) this.jumpRectoHeadingNav(entry, Number(entry.rows[at].dataset.index));
		else if ((event.key === "Enter" || event.key === " ") && doc.activeElement === entry.card) focusRow(activeRow);
		else return;
		event.preventDefault();
		event.stopPropagation();
	},

	// 跳转交给适配器（Markdown 按源码行，PDF 按像素）；双栏 / PDF 对照时先把本栏认作驱动方，对侧照常跟过来。
	jumpRectoHeadingNav(entry, index) {
		const item = entry.items[index];
		if (!item || !entry.adapter.jump(item)) return;
		// 滚动落定前当前位置可能还是旧的，短时间内高亮停在点的那一节。
		this.updateRectoHeadingNavActive(entry, index);
		entry.pinnedUntil = Date.now() + 400;
	},

	disposeRectoHeadingNavEntry(entry) {
		clearTimeout(entry.openTimer);
		clearTimeout(entry.closeTimer);
		clearTimeout(entry.retryTimer);
		if (entry.frame !== null) (entry.el.ownerDocument.defaultView || window).cancelAnimationFrame(entry.frame);
		for (const cleanup of entry.cleanups) {
			try { cleanup(); } catch { /* 视图已拆掉 */ }
		}
		entry.el.remove();
	},

	disposeRectoHeadingNav() {
		if (this.rectoHeadingNavTimer) clearTimeout(this.rectoHeadingNavTimer);
		this.rectoHeadingNavTimer = null;
		for (const entry of this.rectoHeadingNavViews?.values() || []) this.disposeRectoHeadingNavEntry(entry);
		this.rectoHeadingNavViews?.clear();
		this.rectoPdfOutlineCache?.clear();
	},
	// ── T163 论文段落链接的打开位置 ──────────────────────────────────
	// Obsidian 默认普通点击在当前标签页打开链接：在笔记里点摘录的 ↩，正在写的笔记就被换走了。
	// 这里只改「指向论文原文 / 译文段落（^rc-）」的普通点击：目标已经开着就在那一栏定位，没开就在笔记左侧打开（T181，原为右侧分栏）。
	// 带修饰键（Ctrl / 中键等，newLeaf 有值）与其他所有链接原样交回 Obsidian。
	// 包的是公开的 workspace.openLinkText（阅读与编辑模式点链接都走它），卸载时只还原自己装的那一层。
	registerRectoParagraphLinkRouting() {
		const workspace = this.app.workspace;
		const original = workspace.openLinkText;
		if (typeof original !== "function") return;
		const plugin = this;
		const owned = Object.prototype.hasOwnProperty.call(workspace, "openLinkText");
		const wrapped = function (linktext, sourcePath, newLeaf, openViewState) {
			if (!newLeaf && !plugin.isUnloading && plugin.rectoParagraphLinkRouting === wrapped) {
				const routed = plugin.routeRectoParagraphLink(linktext, sourcePath, openViewState);
				if (routed) return routed;
			}
			return original.apply(this, arguments);
		};
		workspace.openLinkText = wrapped;
		this.rectoParagraphLinkRouting = wrapped;
		this.register(() => {
			this.rectoParagraphLinkRouting = null;
			// 别的插件在我们之后又包了一层时不去动它；我们这层已经因为上面置空而直接放行。
			if (workspace.openLinkText !== wrapped) return;
			if (owned) workspace.openLinkText = original; else delete workspace.openLinkText;
		});
	},

	// 返回 Promise 表示接手了；返回 null 交回 Obsidian。
	routeRectoParagraphLink(linktext, sourcePath, openViewState) {
		const link = __recto_reader_compare.parseRectoParagraphLink(linktext);
		if (!link) return null;
		const file = this.app.metadataCache?.getFirstLinkpathDest?.(link.path, sourcePath || "");
		if (!(file instanceof __recto_runtime.obsidian.TFile) || file.path === sourcePath) return null;
		const target = this.getRectoSelectionTarget(file);
		if (!target || (target.role !== "source" && target.role !== "translation")) return null;
		const workspace = this.app.workspace;
		return (async () => {
			const existing = this.findRectoReadingLeaf(file.path);
			// T181：没开就放在发起点击的笔记左边（笔记惯常开在论文右侧），与页头「在左侧打开」同一套放法。
			const leaf = existing || this.pickRectoLeafOnLeft(sourcePath ? this.findRectoReadingLeaf(sourcePath) : null, sourcePath || "");
			await leaf.openFile(file, { ...(openViewState || {}), active: true, eState: { ...(openViewState?.eState || {}), subpath: link.subpath } });
			if (existing) await workspace.revealLeaf?.(existing);
			try { await this.selectRectoLinkedQuote(leaf, link, linktext, sourcePath); }
			catch (error) { console.warn("Recto: quote selection failed", __recto_diagnostics.getSanitizedErrorMessage(error)); }
			return leaf;
		})();
	},

	// T165：块链接最细只到段落。跳过去之后，再在这一段里把引用块里的那几个字选中：
	// 引用文字从发起点击的笔记里读（findRectoQuoteForLink），找不到或分不清就停在段落级，不报错。
	async selectRectoLinkedQuote(leaf, link, linktext, sourcePath) {
		const quote = __recto_reader_compare.findRectoQuoteForLink(await this.readRectoNoteText(sourcePath), linktext);
		if (!quote) return false;
		const view = leaf?.view;
		if (!view) return false;
		this.quietRectoSelectionToolbar?.(800); // 程序选中的字不弹浮动条
		if (view.getMode?.() === "source" && view.editor) {
			const editor = view.editor;
			const markdown = editor.getValue();
			for (const block of __recto_reader_compare.findRectoAnchoredBlocks(markdown, link.ordinal)) {
				const hit = __recto_reader_compare.locateRectoQuoteInBlock(markdown.slice(block.from, block.to), quote);
				if (!hit) continue;
				const from = editor.offsetToPos(block.from + hit.from), to = editor.offsetToPos(block.from + hit.to);
				editor.setSelection(from, to);
				editor.scrollIntoView?.({ from, to }, true);
				return true;
			}
			return false;
		}
		const needle = __recto_reader_compare.locateRectoQuoteInBlock(quote, quote)?.text;
		if (!needle) return false;
		// 阅读模式：等这一段渲染出来（最多约 2 秒），在段内渲染文字里找第一处。
		let block = null;
		for (let i = 0; i < 40; i++) {
			block = view.containerEl?.querySelector?.(`[${__recto_reader_compare.RECTO_ALIGNED_BLOCK_ATTRIBUTE}="${link.ordinal}"]`);
			if (block && __recto_reader_compare.normalizeRectoSelectionText(block.textContent).includes(needle)) break;
			block = null;
			await new Promise(resolve => setTimeout(resolve, 50));
		}
		const doc = block?.ownerDocument;
		if (!doc?.createTreeWalker) return false;
		const nodes = [];
		let raw = "";
		const walker = doc.createTreeWalker(block, 4 /* NodeFilter.SHOW_TEXT */);
		for (let node = walker.nextNode(); node; node = walker.nextNode()) { nodes.push([node, raw.length]); raw += node.nodeValue; }
		const hit = __recto_reader_compare.locateRectoRenderedOccurrence(raw, needle, 0);
		if (!hit) return false;
		const at = offset => {
			for (let k = nodes.length - 1; k >= 0; k--) if (nodes[k][1] <= offset) return [nodes[k][0], offset - nodes[k][1]];
			return null;
		};
		const start = at(hit.from), end = at(hit.to);
		if (!start || !end) return false;
		const range = doc.createRange();
		range.setStart(...start);
		range.setEnd(...end);
		this.quietRectoSelectionToolbar?.(800);
		const selection = doc.getSelection();
		selection.removeAllRanges();
		selection.addRange(range);
		return true;
	},

	// 笔记正开在编辑器里时读编辑器（可能还没存盘），否则读文件缓存。
	async readRectoNoteText(path) {
		if (!path) return "";
		let text = null;
		this.app.workspace.iterateAllLeaves(leaf => {
			if (text === null && leaf.view?.file?.path === path && typeof leaf.view.editor?.getValue === "function") text = leaf.view.editor.getValue();
		});
		if (text !== null) return text;
		const file = this.app.vault.getAbstractFileByPath(path);
		return file instanceof __recto_runtime.obsidian.TFile ? await this.app.vault.cachedRead(file) : "";
	},
	// ── T166 原文「只差格式记号」算同一版本：校验门与基线记录 ─────────────────
	// 判定见 document/source-format-baseline.js。基线存在 settings.sourceFormatBaselines[原文路径]，
	// 每次整体替换这个对象（DEFAULT_SETTINGS 是浅拷贝，原地改会改到默认值上）。
	getRectoSourceFormatBaseline(path) {
		return this.settings?.sourceFormatBaselines?.[path] || null;
	},

	setRectoSourceFormatBaseline(path, baseline) {
		if (!path || !this.settings) return;
		const current = this.getRectoSourceFormatBaseline(path);
		if (JSON.stringify(current) === JSON.stringify(baseline || null)) return;
		const next = { ...(this.settings.sourceFormatBaselines || {}) };
		if (baseline) next[path] = baseline; else delete next[path];
		this.settings.sourceFormatBaselines = next;
		void Promise.resolve(this.save?.()).catch(error => console.warn("Recto: format baseline save failed", __recto_diagnostics.getSanitizedErrorMessage(error)));
	},

	rectoSourceMatchesHash(path, markdown, expectedHash) {
		return __recto_document_metadata.rectoSourceMatchesRecordedHash(markdown, expectedHash, this.getRectoSourceFormatBaseline(path));
	},

	async rectoSourceFileMatchesHash(path, expectedHash) {
		const file = path ? this.app.vault.getAbstractFileByPath(path) : null;
		if (!(file instanceof __recto_runtime.obsidian.TFile)) return false;
		return this.rectoSourceMatchesHash(path, await this.app.vault.read(file), expectedHash);
	},

	// 翻译提交时：这一刻的哈希会冻进任务与译文记录。
	recordRectoSourceHash(path, markdown) {
		const baseline = this.getRectoSourceFormatBaseline(path);
		if (baseline) this.setRectoSourceFormatBaseline(path, __recto_document_metadata.addRectoSourceFormatBaselineHash(baseline, markdown));
	},

	// Recto 往原文写格式之前调用（先记再写：写到一半出错，基线也已覆盖写后的版本）。
	recordRectoSourceFormatChange(path, beforeMarkdown, afterMarkdown) {
		this.setRectoSourceFormatBaseline(path, __recto_document_metadata.updateRectoSourceFormatBaseline(this.getRectoSourceFormatBaseline(path), beforeMarkdown, afterMarkdown));
	},
	// ── T164 笔记参考文献与成稿副本 ──────────────────────────────────
	// 判定与文本变换在 library/note-references.js；这里取值（metadataCache、folderMap）、写文件、开弹窗。
	registerRectoNoteReferences() {
		this.addLocalizedCommand("note-references", "command.noteReferences", () => {
			const file = this.app.workspace.getActiveFile?.();
			if (!(file instanceof __recto_runtime.obsidian.TFile) || file.extension !== "md") {
				__recto_ui_i18n.showRectoNotice(__recto_ui_i18n.rectoUiText("noteRefs.notMarkdown"), { tone: "neutral", brief: true });
				return;
			}
			this.openNoteReferences(file);
		});
		this.registerEvent(this.app.workspace.on("file-menu", (menu, file) => {
			if (!(file instanceof __recto_runtime.obsidian.TFile) || file.extension !== "md") return;
			menu.addItem(item => item.setTitle(__recto_ui_i18n.rectoUiText("noteRefs.menu")).setIcon("list-ordered").onClick(() => this.openNoteReferences(file)));
		}));
	},

	openNoteReferences(file) {
		new __recto_modals.RectoNoteReferencesModal(this, file).open();
	},

	// 一次扫描：读笔记原文与 metadataCache 的链接位置，解析成论文。笔记刚改过、索引没跟上（stale）时等一次 changed 再扫。
	async analyzeNoteReferences(file, { retry = true } = {}) {
		const text = await this.app.vault.read(file);
		const cache = this.app.metadataCache.getFileCache(file) || {};
		const links = [
			...(cache.links || []).map(link => ({ ...link, embed: false })),
			...(cache.embeds || []).map(link => ({ ...link, embed: true })),
		].map(link => ({ start: link.position?.start?.offset, end: link.position?.end?.offset, original: link.original, link: link.link, embed: link.embed }));
		const keys = this.getPaperCitationKeys();
		const citekeys = new Map();
		for (const [recordId, key] of keys) citekeys.set(key, recordId);
		const resolveLink = link => {
			const path = String(link || "").split("#")[0].split("|")[0];
			const target = path ? this.app.metadataCache.getFirstLinkpathDest(path, file.path) : null;
			if (!target || target.path === file.path) return "";
			const recordId = this.findRecordIdForVaultPath(target.path);
			return recordId && this.folderMap?.[recordId]?.stem ? recordId : "";
		};
		const result = __recto_library_notes.collectNoteReferences({ text, links, resolveLink, citekeys });
		if (result.stale && retry) {
			await this.watchRectoMetadataChange(file);
			return this.analyzeNoteReferences(file, { retry: false });
		}
		const recordIds = result.order;
		const items = this.getHubPaperCslItems(recordIds.map(recordId => ({ recordId })));
		const fillable = recordIds.filter(recordId => {
			const check = this.getHubCitationCheck({ recordId });
			return check.canFill && check.missing.length;
		});
		const block = __recto_library_notes.findNoteReferencesBlock(text);
		return { file, text, result, recordIds, items, fillable, hasBlock: !!block && !block.malformed, malformedBlock: !!block?.malformed };
	},

	// 按格式排：参考文献表（纯文本 / HTML / Markdown）与正文标记函数。顺序编码制的编号 = 正文首次出现顺序。
	formatNoteReferences(analysis, style) {
		const bibliography = __recto_library_citations.formatPaperBibliography(analysis.items, style, { alwaysNumber: true });
		const byId = new Map(analysis.recordIds.map((recordId, index) => [recordId, analysis.items[index]]));
		const numbers = new Map(analysis.recordIds.map((recordId, index) => [recordId, index + 1]));
		const formatMarker = recordIds => __recto_library_citations.formatPaperInTextCitation(recordIds.map(id => byId.get(id)), style, recordIds.map(id => numbers.get(id)));
		return { bibliography, formatMarker };
	},

	async copyNoteReferences(analysis, style) {
		await this.copyHubPaperCitations(analysis.recordIds.map(recordId => ({ recordId })), style);
	},

	// 等这篇笔记的 metadataCache 重建完（最多 timeout 毫秒）。写完笔记马上重扫时，索引可能一时为空——
	// 真机实测：插入参考文献后立刻重扫拿到 0 个链接，弹窗误显示「没有引用」。
	watchRectoMetadataChange(file, timeout = 1500) {
		return new Promise(resolve => {
			let ref = null;
			const finish = () => {
				clearTimeout(timer);
				if (ref) this.app.metadataCache.offref(ref);
				resolve();
			};
			const timer = setTimeout(finish, timeout);
			ref = this.app.metadataCache.on("changed", changed => { if (changed?.path === file.path) finish(); });
		});
	},

	async insertNoteReferences(analysis, style) {
		const { bibliography } = this.formatNoteReferences(analysis, style);
		let outcome = null;
		const reindexed = this.watchRectoMetadataChange(analysis.file);
		await this.app.vault.process(analysis.file, text => {
			outcome = __recto_library_notes.planNoteReferencesBlock(text, { heading: __recto_ui_i18n.rectoUiText("noteRefs.heading"), bibliography: bibliography.markdown });
			return outcome.error ? text : outcome.text;
		});
		if (outcome?.error) {
			__recto_ui_i18n.showRectoNotice(__recto_ui_i18n.rectoUiText("noteRefs.malformed"), { tone: "attention" });
			return false;
		}
		__recto_ui_i18n.showRectoNotice(__recto_ui_i18n.rectoUiText(outcome?.updated ? "noteRefs.updated" : "noteRefs.inserted", { count: analysis.recordIds.length }), { tone: "success", brief: true });
		await reindexed;
		return true;
	},

	// 输出文件：同名文件是 Recto 生成的（带标记）就覆盖，别人的文件绝不覆盖，改用「… 2」。
	async writeNoteOutputFile(notePath, suffix, extension, marker, content) {
		for (const path of __recto_library_notes.noteOutputCandidates(notePath, suffix, extension)) {
			const existing = this.app.vault.getAbstractFileByPath(path);
			if (!existing) {
				await this.app.vault.create(path, content);
				return path;
			}
			if (!(existing instanceof __recto_runtime.obsidian.TFile)) continue;
			const current = await this.app.vault.read(existing);
			if (!current.slice(0, 4096).includes(marker)) continue;
			await this.app.vault.modify(existing, content);
			return path;
		}
		throw new Error("no-free-name");
	},

	async exportNoteBib(analysis) {
		const bibtex = __recto_library_citations.formatPaperCitationExport(analysis.items, "bibtex");
		const path = await this.writeNoteOutputFile(analysis.file.path, "", "bib", __recto_library_notes.NOTE_BIB_MARKER, __recto_library_notes.buildNoteBibFile(bibtex, analysis.file.path));
		__recto_ui_i18n.showRectoNotice(__recto_ui_i18n.rectoUiText("noteRefs.bibSaved", { path }), { tone: "success" });
		return path;
	},

	async createNoteManuscript(analysis, style) {
		const { bibliography, formatMarker } = this.formatNoteReferences(analysis, style);
		const content = __recto_library_notes.buildNoteManuscript({
			text: analysis.text, occurrences: analysis.result.occurrences, formatMarker,
			bibliography: bibliography.markdown, heading: __recto_ui_i18n.rectoUiText("noteRefs.heading"), sourcePath: analysis.file.path,
		});
		const path = await this.writeNoteOutputFile(analysis.file.path, __recto_ui_i18n.rectoUiText("noteRefs.manuscriptSuffix"), "md", __recto_library_notes.NOTE_MANUSCRIPT_MARKER, content);
		const file = this.app.vault.getAbstractFileByPath(path);
		if (file instanceof __recto_runtime.obsidian.TFile) await this.app.workspace.getLeaf("tab").openFile(file);
		__recto_ui_i18n.showRectoNotice(__recto_ui_i18n.rectoUiText("noteRefs.manuscriptSaved", { path }), { tone: "success" });
		return path;
	},
};


module.exports = methods;