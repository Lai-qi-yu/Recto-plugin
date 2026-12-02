"use strict";

// Library folders, deletion, reimport, repair, rename, storage

// Extracted from RectoPlugin methods in main.js lines 27342-28500.

const __recto_backend_model = require("../backend/model.js");
const __recto_backend_tasks = require("../backend/tasks.js");
const __recto_diagnostics = require("../diagnostics.js");
const __recto_document_metadata = require("../document/metadata.js");
const __recto_hub_model = require("../hub/model.js");
const __recto_library_external = require("../library/external.js");
const __recto_library_intake = require("../library/intake.js");
const __recto_library_naming = require("../library/naming.js");
const __recto_library_paths = require("../library/paths.js");
const __recto_library_setup = require("../library/setup.js");
const __recto_net_http = require("../net/http.js");
const __recto_reader_compare = require("../reader/compare.js");
const __recto_runtime = require("../runtime.js");
const __recto_settings_defaults = require("../settings/defaults.js");
const __recto_sleep = require("../sleep.js");
const __recto_ui_i18n = require("../ui/i18n.js");
const __recto_utils = require("../utils.js");
const __recto_zotero_database = require("../zotero/database.js");
const __recto_zotero_metadata = require("../zotero/metadata.js");

const methods = {

	getTranslationPath(stem, subFolder) {
		return __recto_runtime.obsidian.normalizePath(`${subFolder}/${__recto_library_paths.getChineseMarkdownFileName(stem)}`);
	},

	getSourceMarkdownPath(stem, subFolder, language) {
		return __recto_runtime.obsidian.normalizePath(`${subFolder}/${__recto_library_paths.getSourceMarkdownFileName(stem, language)}`);
	},

	// T82-A-S-U：这篇论文的原文是不是外文——**判据是磁盘上有没有 `en-*.md`**。
	// 转换时按语种决定正文文件名（中文源写 `ch-`、外文源写 `en-`），所以这是一条已经持久化、
	// 重启也还在的事实，不需要新增字段。中文源论文不能翻译：译文目标路径也是 `ch-<stem>.md`，
	// 与正文同名，真跑起来会覆盖掉原文；后端也会在扣费前拒绝。
	hasForeignSourceMarkdown(recordId) {
		const info = this.folderMap && this.folderMap[recordId];
		if (!info || !info.stem) return false;
		const path = this.getSourceMarkdownPath(info.stem, this.getPaperSubFolder(info.stem), "en");
		return !!this.app.vault.getAbstractFileByPath(path);
	},

	getPaperSubFolder(stem) {
		const base = this.getValidatedBaseFolder();
		return __recto_library_paths.getPaperFolderVaultPath(base, stem);
	},

	// T84：这一篇的产物目录在哪。库内论文由 baseFolder + stem 算出；库外任务只能由随任务
	// 登记的 outputRoot 给出（重启恢复读的是同一条登记）。转换写回、翻译输入、译文写回
	// 三处共用这一个口径——分头各算一次就会出现「转换写到 A、翻译去 B 找」的漂移。
	resolveTaskPaperFolder(task, stem) {
		if (task?.namingVersion === 1 && task.sourcePath) return __recto_runtime.nodePath.posix.dirname(task.sourcePath);
		if (__recto_library_external.isRectoExternalTask(task)) return __recto_runtime.obsidian.normalizePath(`${task.outputRoot}/${stem}`);
		return this.getPaperSubFolder(stem);
	},

	getSummaryPath(stem) {
		const base = this.getValidatedBaseFolder();
		return __recto_library_paths.getSummaryVaultPath(base, stem);
	},

	// T84：库外产物的目录名。stem 取后端建议的标题（`result.suggestedStem`），所以库外 PDF
	// 反而能拿到一个按论文真实标题命名的目录，而不是 `2103.00020v1` 这种文件名——库内那条
	// 路的 stem 在导入时就由 Zotero 标题定死了，改不了（「转换完成后永不改名」是硬契约）。
	allocateExternalTaskStem(task, desiredStem, options = {}) {
		const operation = options.operation || this.operationScope?.getStore();
		if (!(this.externalStemReservations instanceof Set)) this.externalStemReservations = new Set();
		const stem = __recto_library_external.allocateExternalPaperStem(
			desiredStem,
			task.outputRoot,
			path => !!this.app.vault.getAbstractFileByPath(path) || this.isTaskResourceBusy({ outputRoot: task.outputRoot, sourcePath: path }, operation),
			this.externalStemReservations
		);
		const path = __recto_runtime.obsidian.normalizePath(`${task.outputRoot}/${stem}`);
		if (operation) {
			this.claimTaskResources({ ...task, stem }, operation);
			operation.externalStemClaims.add(path);
		}
		this.externalStemReservations.add(path);
		return stem;
	},

	/**
	 * T84：转换写回成功之后的建档动作。**前台批次与重启恢复必须共用这一段。**
	 *
	 * 库外任务不建论文对象（不变量 22）：只落一条去重记录。恢复路径漏掉这道分叉的后果是实打实的
	 * ——`folderMap` 里会冒出 `local::…` 条目 → 恢复收尾的 `writePaperJsonlIndex()` 把它写进
	 * `papers.jsonl` → Hub「全部」里出现一篇去 `论文库/<stem>` 找不到文件的幽灵论文 →
	 * 下一轮 `buildZoteroSyncPlan` 把它判成 `orphaned`，正是本任务要避开的那个陷阱。
	 * 而且不写去重记录，同一个 PDF 还能被再扣一次费且没有提示。
	 */
	async commitConvertedTaskRecord(task, stem, result, operation = this.operationScope?.getStore()) {
		this.throwIfUnloaded(operation);
		if (!__recto_library_external.isRectoExternalTask(task)) {
			this.recordSuccessfulConversion(task, stem, result);
			return false;
		}
		this.externalConversions = __recto_library_external.upsertExternalConversionRecord(this.externalConversions, {
			recordId: task.recordId,
			sourcePath: task.path,
			outputFolder: this.resolveTaskPaperFolder(task, stem),
			convertedAt: new Date().toISOString(),
		});
		return true;
	},

	// T84：批次循环里那道「原文是不是外文」的判定。库内按 recordId 查论文对象；库外没有论文
	// 对象，直接看刚写回的目录里有没有 `en-<stem>.md`。**判据与库内同源**（磁盘上有没有 en-），
	// 因为中文源论文的正文与译文目标路径同名，判错会用译文覆盖原文。
	hasForeignSourceMarkdownForTask(task, stem) {
		if (task.namingVersion === 1 && task.sourcePath) return !!this.app.vault.getAbstractFileByPath(task.sourcePath);
		if (!__recto_library_external.isRectoExternalTask(task)) return this.hasForeignSourceMarkdown(task && task.recordId);
		if (!stem) return false;
		const path = this.getSourceMarkdownPath(stem, this.resolveTaskPaperFolder(task, stem), "en");
		return !!this.app.vault.getAbstractFileByPath(path);
	},

	// T84：库外产物默认不留 `recto/`（sidecar + 证据快照）。但转换之后那一段翻译**必须**读得到
	// sidecar（`readLocalPaperSidecarText` 是翻译的唯一输入），所以它照常写盘，等这一篇彻底跑完
	// 再删——不是「写了又删」的浪费。`keepSourcePdf` 打开时整个目录原样保留。
	async cleanupExternalPaperMetadata(task, stem, operation = this.operationScope?.getStore()) {
		if (!__recto_library_external.isRectoExternalTask(task) || task.keepSourcePdf === true || !stem) return false;
		this.throwIfUnloaded(operation);
		const adapter = this.app.vault.adapter;
		if (!adapter || typeof adapter.exists !== "function" || typeof adapter.rmdir !== "function") return false;
		const dir = __recto_runtime.obsidian.normalizePath(`${this.resolveTaskPaperFolder(task, stem)}/${__recto_backend_model.RECTO_METADATA_DIRECTORY}`);
		try {
			if (!(await adapter.exists(dir))) return false;
			this.throwIfUnloaded(operation);
			await adapter.rmdir(dir, true);
			return true;
		} catch {
			// 删不掉不算失败：产物已经完整写好、用户已经付过费，不值得为一个残留目录把这一篇判失败。
			return false;
		}
	},

	allocateUniquePaperStem(desiredStem, recordId, folderMap = this.folderMap, options = {}) {
		const operation = options.operation || this.operationScope?.getStore();
		const existingRecord = folderMap && folderMap[recordId];
		if (existingRecord && existingRecord.stem) return existingRecord.stem;
		// T124：命名规则给出有序候选（基础名 → 展开作者 → 2022b…）；没有时与旧版完全一样。
		const named = Array.isArray(options.candidates) && options.candidates.length > 0;
		const base = named ? options.candidates[0] : __recto_utils.sanitizeStem(desiredStem);
		// 新命名按不分大小写判占用：Windows / macOS 的文件系统里 Chen 2022 与 chen 2022 是同一个目录。
		const sameStem = (a, b) => named ? String(a).toLowerCase() === String(b).toLowerCase() : a === b;
		const isAvailable = (candidate) => {
			for (const [otherId, info] of Object.entries(folderMap || {})) {
				if (otherId !== recordId && info && sameStem(info.stem, candidate)) return false;
			}
			const reservedBy = this.stemReservations && this.stemReservations.get(candidate);
			if (reservedBy && reservedBy !== recordId) return false;
			if (named && this.stemReservations) {
				for (const [reserved, owner] of this.stemReservations) if (owner !== recordId && sameStem(reserved, candidate)) return false;
			}
			const keys = [`path:${__recto_reader_compare.rectoResourcePath(this.getPaperSubFolder(candidate))}`];
			if (this.isLocalTaskResourceBusy({ sourcePath: this.getPaperSubFolder(candidate) }, operation)) return false;
			if (this.operationResources?.conflicts(operation, keys)) return false;
			const paper = this.app.vault.getAbstractFileByPath(this.getPaperSubFolder(candidate));
			const summary = this.app.vault.getAbstractFileByPath(this.getSummaryPath(candidate))
				|| this.app.vault.getAbstractFileByPath(__recto_library_paths.getLegacySummaryVaultPath(this.getValidatedBaseFolder(), candidate));
			const caseTwin = named && !paper && this.findPaperFolderCaseInsensitive(candidate);
			if (!paper && !summary && !caseTwin) return true;
			return typeof options.canReclaimFolder === "function" && options.canReclaimFolder(candidate);
		};
		let candidate = named ? options.candidates.find(isAvailable) : (isAvailable(base) ? base : null);
		if (!candidate) {
			const suffixOptions = named ? __recto_library_naming.PAPER_NAMING_STEM_OPTIONS : {};
			const marker = __recto_zotero_database.shortStableId(recordId || desiredStem, 6);
			candidate = __recto_zotero_database.appendStemSuffix(base, marker, suffixOptions);
			for (let i = 2; !isAvailable(candidate) && i < 1000; i++) {
				candidate = __recto_zotero_database.appendStemSuffix(base, `${marker}-${i}`, suffixOptions);
			}
			if (!isAvailable(candidate)) throw new Error(`无法为同名论文分配唯一目录: ${base}`);
		}
		if (!this.stemReservations) this.stemReservations = new Map();
		if (operation) {
			this.claimTaskResources({ recordId, stem: candidate }, operation);
			operation.stemClaims.set(candidate, recordId);
		}
		this.stemReservations.set(candidate, recordId);
		return candidate;
	},

	findPaperFolderCaseInsensitive(stem) {
		const root = this.app.vault.getAbstractFileByPath(this.getValidatedBaseFolder());
		const wanted = String(stem).toLowerCase();
		return (root?.children || []).find(child => String(child.name).toLowerCase() === wanted) || null;
	},

	// T124：库内论文建档定 stem 的唯一入口。「题名」预设（老用户默认）返回旧的 desiredStem、
	// 不带候选，allocateUniquePaperStem 走与之前逐字节相同的路径。
	getPaperStemRequest(source, fallbackTitle) {
		const name = String(source?.name || "未命名论文");
		const legacy = fallbackTitle !== undefined ? fallbackTitle
			: (__recto_hub_model.stripHubTitleMarkup(source?.zoteroTitle) || __recto_runtime.nodePath.basename(name, __recto_runtime.nodePath.extname(name)));
		const candidates = __recto_library_naming.buildPaperStemCandidates(source, this.settings?.paperNaming).map(item => item.stem);
		return candidates.length ? { desiredStem: candidates[0], candidates } : { desiredStem: legacy };
	},

	getTranslationLink(stem) {
		const base = this.getValidatedBaseFolder();
		return `[[${__recto_library_paths.getPaperFolderVaultPath(base, stem)}/${__recto_library_paths.getChineseMarkdownFileName(stem)}]]`;
	},

	findOriginalMarkdownInPaperFolder(folder) {
		if (!folder || !folder.children) return null;
		const files = folder.children.filter(f => f.path
			&& f.path.endsWith(".md")
			&& !f.name.startsWith(__recto_settings_defaults.SUMMARY_FILE_PREFIX)
			&& !f.name.startsWith(__recto_settings_defaults.NOTE_FILE_PREFIX));
		if (!files.length) return null;
		for (const fileName of __recto_library_paths.getSourceMarkdownFileNamesByPriority(folder.name)) {
			const found = files.find(f => f.name === fileName);
			if (found) return found;
		}
		return files[0];
	},

	// T88-G-T：保留 Hub 的统一桥名，动作改为清空旧产物后立即重新导入。T132 起它是删除确认框里的「只清空转换结果」。
	async deletePaperRecords(recordIds) {
		if (!this.getValidatedBaseFolderOrNotice()) return;
		const candidates = __recto_zotero_metadata.uniqueStrings(recordIds).map(recordId => {
			const info = (this.folderMap || {})[recordId];
			if (!info || !info.stem) return null;
			return {
				folder: recordId,
				stem: info.stem,
				paperPath: this.getPaperSubFolder(info.stem),
				summaryPath: this.getSummaryPathForStem(info.stem),
			};
		}).filter(Boolean);
		if (!candidates.length) {
			__recto_ui_i18n.showRectoNotice(__recto_ui_i18n.rectoUiText("delete.missing"), { tone: "attention" });
			return;
		}
		return this.deleteSelectedPapers(candidates);
	},

	async deleteSelectedPapers(candidates) {
		return await this.withOperationContext("deleteSelectedPapers", () => this.deleteSelectedPapersScoped(candidates));
	},

	async deleteSelectedPapersScoped(candidates) {
		if (!candidates || !candidates.length) return;
		if (this.activeOperation || this.paperReimportRecoveryPromise) {
			__recto_ui_i18n.showRectoNotice(__recto_ui_i18n.rectoUiText("reimport.taskRunning"), { tone: "attention" });
			return;
		}
		const recordIds = __recto_zotero_metadata.uniqueStrings(candidates.map(candidate => candidate.folder).filter(Boolean));
		await this.recoverPaperReimport();
		try {
			for (const recordId of recordIds) this.preflightTrashRecords([recordId]);
		} catch (e) {
			const reason = __recto_diagnostics.getUserFacingErrorMessage(e, __recto_ui_i18n.rectoUiText("reimport.checkFailed"));
			__recto_ui_i18n.showRectoNotice(__recto_ui_i18n.rectoUiText("delete.preflightFailed", { error: reason }), { tone: "error" });
			return { status: "error", reason };
		}
		const operation = this.beginOperation(__recto_ui_i18n.rectoUiText("hub.context.delete"));
		if (!operation) return;
		let imported = 0;
		let failed = 0;
		const errors = [];
		this.suspendPaperJsonlRefresh();
		try {
			// 等正在查询的恢复器退出，之后 operation 锁保证旧结果不会跨替换写入。
			if (this.pendingBackendRecoveryPromise) await this.pendingBackendRecoveryPromise;
			// T100：本地论文用论文库里的 PDF 副本重新导入；全是本地论文时不去扫 Zotero（用户可能根本没装）。
			const needsZotero = recordIds.some(recordId => !__recto_library_intake.isLocalPaperRecord(this.folderMap[recordId], recordId));
			const plan = needsZotero ? await this.getPdfScanPlan({ requireMetadata: true, quiet: true, signal: operation.controller.signal })
				: { tasks: [], ambiguousGroups: [] };
			const sources = [...plan.tasks, ...plan.ambiguousGroups.flatMap(group => group.files)];
			for (const recordId of recordIds) {
				if (this.shouldStopBeforeNextItem()) break;
				try {
					const info = this.folderMap[recordId];
					let source = __recto_library_intake.isLocalPaperRecord(info, recordId) ? this.buildLocalPaperReimportSource(recordId)
						: sources.find(task => task.recordId === recordId);
					if (!source) {
						const matches = sources.filter(task => task.zoteroAttachmentKey === (info.zoteroAttachmentKey || recordId.split("::")[0]));
						if (matches.length === 1) source = matches[0];
					}
					if (!source) throw new Error(__recto_ui_i18n.rectoUiText("reimport.sourceUnavailable"));
					// 多 PDF 的附件不得借用另一个已登记论文的身份。
					if (source.recordId !== recordId && this.folderMap[source.recordId]) throw new Error(__recto_ui_i18n.rectoUiText("reimport.sourceUnavailable"));
					await this.reimportPaperRecord(recordId, source);
					imported++;
				} catch (e) {
					failed++;
					errors.push(`${this.folderMap[recordId]?.zoteroTitle || this.folderMap[recordId]?.stem || ""}: ${__recto_diagnostics.getSanitizedErrorMessage(e)}`);
					if (this.settings.paperReimport) break; // 恢复失败时保留事务，禁止继续改库。
				}
			}
			await this.writePaperJsonlIndex();
			__recto_ui_i18n.setRectoInlineFeedback(this, "results", errors.join("\n"));
			__recto_ui_i18n.showRectoNotice(failed ? __recto_ui_i18n.rectoUiText("delete.done", { success: imported, failed }) : __recto_ui_i18n.rectoUiText("reset.done", { count: imported }), { tone: failed ? "attention" : "success" });
			this.safeRefreshHubViews();
			return { status: "completed", imported, failed };
		} catch (error) {
			const reason = __recto_diagnostics.getUserFacingErrorMessage(error, __recto_ui_i18n.rectoUiText("reimport.checkFailed"));
			__recto_ui_i18n.showRectoNotice(__recto_ui_i18n.rectoUiText("delete.preflightFailed", { error: reason }), { tone: "error" });
			return { status: "error", imported, failed, reason };
		} finally {
			await this.resumePaperJsonlRefresh({ flush: !this.settings.paperReimport });
			this.finishOperation(operation);
		}
	},

	// 替换前持久化恢复单：旧数据先移到事务目录，提交后整个目录进回收站。
	// 崩溃后以已保存的新 documentId 为提交依据；未提交则逐项搬回，绝不猜测同名文件。
	async moveReimportPath(from, to) {
		const vault = this.app.vault;
		if (!await vault.adapter.exists(from)) return;
		if (await vault.adapter.exists(to)) throw new Error(__recto_ui_i18n.rectoUiText("reimport.pathOccupied"));
		const file = vault.getAbstractFileByPath(from);
		if (file) await vault.rename(file, to);
		else await vault.adapter.rename(from, to);
	},

	async recoverPaperReimport() {
		if (this.paperReimportRecoveryPromise) return this.paperReimportRecoveryPromise;
		if (!this.settings?.paperReimport) return;
		this.paperReimportRecoveryPromise = this.recoverPaperReimportOnce();
		try { return await this.paperReimportRecoveryPromise; }
		finally { this.paperReimportRecoveryPromise = null; }
	},

	async recoverPaperReimportOnce() {
		const journal = this.settings?.paperReimport;
		if (!journal) return;
		return await this.withTaskResources({ recordId: journal.recordId, stem: journal.oldStem }, async () => {
			this.claimTaskResources({ recordId: journal.recordId, stem: journal.newStem });
			return await this.recoverPaperReimportUnlocked();
		});
	},

	async recoverPaperReimportUnlocked() {
		const journal = this.settings?.paperReimport;
		if (!journal) return;
		const vault = this.app.vault;
		if (!/^[a-f0-9]{24}$/.test(journal.id || "")) throw new Error(__recto_ui_i18n.rectoUiText("reimport.checkFailed"));
		const root = this.getPaperSubFolder(`recto-reimport-${journal.id}`);
		__recto_document_metadata.documentArtifactPath(root, journal.oldStem, "src");
		__recto_document_metadata.documentArtifactPath(root, journal.newStem, "src");
		const committed = this.folderMap[journal.recordId]?.documentId === journal.newDocumentId;
		if (!committed && await vault.adapter.exists(root)) {
			const newPath = this.getPaperSubFolder(journal.newStem);
			// staging 消失表示新目录已就位；恢复到 staging 后此步骤也可重复执行。
			if (!await vault.adapter.exists(`${root}/new`)) await this.moveReimportPath(newPath, `${root}/new`);
			if (journal.preserveNotes && await vault.adapter.exists(`${root}/old`)) {
				await this.moveReimportNotes(`${root}/new`, `${root}/old`, journal.newStem, journal.oldStem);
			}
			await this.moveReimportPath(`${root}/old`, this.getPaperSubFolder(journal.oldStem));
			const base = this.getValidatedBaseFolder();
			await this.moveReimportPath(`${root}/legacy`, __recto_library_paths.getLegacyPaperFolderVaultPath(base, journal.oldStem));
			await this.moveReimportPath(`${root}/summary`, __recto_library_paths.getLegacySummaryVaultPath(base, journal.oldStem));
		}
		if (committed && journal.preserveNotes && await vault.adapter.exists(`${root}/old`)) {
			await this.moveReimportNotes(`${root}/old`, this.getPaperSubFolder(journal.newStem), journal.oldStem, journal.newStem);
		}
		if (await vault.adapter.exists(root)) {
			const folder = vault.getAbstractFileByPath(root);
			if (folder) await vault.trash(folder, true);
			else if (!vault.adapter.trashSystem || !await vault.adapter.trashSystem(root)) {
				throw new Error(__recto_ui_i18n.rectoUiText("reimport.trashFailed"));
			}
		}
		delete this.settings.paperReimport;
		try { await this.save(); }
		catch (error) { this.settings.paperReimport = journal; throw error; }
		// A draft typed during the move stays in the store; retry only after its path is stable.
		if (journal.preserveNotes) this.hubNotesStore?.flush(journal.recordId);
	},

	async moveReimportNotes(fromFolder, toFolder, fromStem, toStem) {
		const pairs = [[__recto_library_paths.getNoteFileName(fromStem), __recto_library_paths.getNoteFileName(toStem)],
			[`recto/${__recto_hub_model.HUB_NOTES_FILE}`, `recto/${__recto_hub_model.HUB_NOTES_FILE}`]];
		for (const [from, to] of pairs) {
			if (!await this.app.vault.adapter.exists(`${fromFolder}/${from}`)) continue;
			const destination = `${toFolder}/${to}`;
			await this.ensureFolder(destination.slice(0, destination.lastIndexOf("/")));
			await this.moveReimportPath(`${fromFolder}/${from}`, destination);
		}
	},

	async reimportPaperRecord(recordId, source) {
		return await this.withTaskResources({ recordId }, () => this.reimportPaperRecordUnlocked(recordId, source));
	},

	// 这篇论文在后端还有没跑完的任务就抛错（重置与删除共用）；返回识别本篇任务的判定函数。
	async assertPaperBackendTasksSettled(recordId, old) {
		const pendingForPaper = entry => entry.recordId === recordId || entry.task?.recordId === recordId
			|| (old.documentId && entry.task?.documentId === old.documentId);
		for (const entry of (this.pendingBackendTasks || []).filter(pendingForPaper)) {
			if (entry.status === "translation_handoff") continue;
			// 本地状态可能滞后，向后端核对；处理中不丢任务、不改变已冻结额度。
			let remote;
			try { remote = await this.backendRequest(`/api/v1/tasks/${encodeURIComponent(entry.taskId)}`, { timeout: 30000 }); }
			catch (error) { if (__recto_backend_tasks.isBackendTaskNotFoundError(error)) continue; throw error; }
			if (!["ready", "terminal"].includes(__recto_backend_tasks.classifyRecoveredBackendTaskStatus(remote?.status))) throw new Error(__recto_ui_i18n.rectoUiText("reimport.taskRunning"));
		}
		return pendingForPaper;
	},

	async reimportPaperRecordUnlocked(recordId, source) {
		const old = this.folderMap[recordId];
		__recto_document_metadata.documentArtifactPath(this.getValidatedBaseFolder(), old.stem, "src");
		const pendingForPaper = await this.assertPaperBackendTasksSettled(recordId, old);
		if (this.hubNotesStore && !this.hubNotesStore.flush(recordId)) throw new Error(__recto_ui_i18n.rectoUiText("reimport.noteUnsaved"));
		const otherRecords = { ...this.folderMap };
		delete otherRecords[recordId];
		const naming = this.getPaperStemRequest(source, __recto_hub_model.stripHubTitleMarkup(source.zoteroTitle) || __recto_runtime.nodePath.basename(source.name, ".pdf"));
		const stem = this.allocateUniquePaperStem(naming.desiredStem, recordId, otherRecords,
			{ candidates: naming.candidates, canReclaimFolder: candidate => candidate === old.stem });
		const journal = { id: __recto_runtime.crypto.randomBytes(12).toString("hex"), recordId, oldStem: old.stem, newStem: stem, newDocumentId: __recto_document_metadata.createRectoDocumentId(), preserveNotes: true };
		const root = this.getPaperSubFolder(`recto-reimport-${journal.id}`);
		const vault = this.app.vault;
		const paperPath = this.getPaperSubFolder(old.stem);
		const newPath = this.getPaperSubFolder(stem);
		if (await vault.adapter.exists(root)) throw new Error(__recto_ui_i18n.rectoUiText("reimport.pathOccupied"));
		if (!await __recto_library_setup.getReadableFileSize(source.path)) throw new Error(__recto_ui_i18n.rectoUiText("reimport.sourceUnavailable"));
		try {
			await this.ensureFolder(`${root}/new`);
			await this.copyPdfToVault(source.path, `${root}/new/${stem}.pdf`);
			const staged = __recto_library_setup.resolveVaultRelativeAbsolutePath(vault.adapter.basePath, `${root}/new/${stem}.pdf`);
			const contentHash = await __recto_net_http.hashFileSha256(staged);
			if (contentHash !== await __recto_net_http.hashFileSha256(source.path)) throw new Error(__recto_ui_i18n.rectoUiText("reimport.sourceChanged"));
			this.settings.paperReimport = journal;
			try { await this.save(); } catch (error) { delete this.settings.paperReimport; throw error; }
			await this.moveReimportPath(paperPath, `${root}/old`);
			await this.moveReimportPath(__recto_library_paths.getLegacyPaperFolderVaultPath(this.getValidatedBaseFolder(), old.stem), `${root}/legacy`);
			await this.moveReimportPath(__recto_library_paths.getLegacySummaryVaultPath(this.getValidatedBaseFolder(), old.stem), `${root}/summary`);
			await this.moveReimportPath(`${root}/new`, newPath);
			await this.moveReimportNotes(`${root}/old`, newPath, old.stem, stem);
			let snapshot;
			await this.save(() => {
				snapshot = { folderMap: this.folderMap, convertedFolders: this.convertedFolders, pendingBackendTasks: this.pendingBackendTasks,
					readingStates: this.readingStates, readingTouchedAt: this.readingTouchedAt, paperFlags: this.paperFlags,
					compareSessions: this.compareSessions, artifacts: this.settings.documentArtifacts };
				const now = new Date().toISOString();
				this.folderMap = { ...this.folderMap, [recordId]: { ...this.getZoteroFieldsFromTask(source), stem,
					originalName: source.name, sourceFileName: source.name, documentId: journal.newDocumentId,
					conversionStatus: "unconverted", zoteroSyncState: "active", zoteroImportedAt: now, localPdfImportedAt: now,
					localPdfPath: this.getImportedPdfVaultPath(stem), zoteroPdfContentHash: contentHash, zoteroPdfImportPending: false,
					...(old.zoteroPdfChoice ? { zoteroPdfChoice: old.zoteroPdfChoice } : {}),
					...(__recto_zotero_metadata.hasRectoCollectionOverride(old) ? { rectoCollectionPathParts: old.rectoCollectionPathParts } : {}),
					...(__recto_library_intake.isLocalPaperRecord(old, recordId) ? { source: "local", ...(old.paperIntakeEdition ? { paperIntakeEdition: old.paperIntakeEdition } : {}),
						...(old.paperIntakeSourceUrl ? { paperIntakeSourceUrl: old.paperIntakeSourceUrl } : {}) } : {}) } };
				this.convertedFolders = (this.convertedFolders || []).filter(id => id !== recordId);
				this.pendingBackendTasks = (this.pendingBackendTasks || []).filter(entry => !pendingForPaper(entry));
				this.settings.documentArtifacts = Object.fromEntries(Object.entries(this.settings.documentArtifacts || {}).filter(([path, value]) =>
					!path.startsWith(`${paperPath}/`) && !path.startsWith(`${__recto_library_paths.getLegacyPaperFolderVaultPath(this.getValidatedBaseFolder(), old.stem)}/`)
					&& !(old.documentId && value.documentId === old.documentId)));
				this.readingStates = { ...this.readingStates }; this.readingTouchedAt = { ...this.readingTouchedAt }; this.paperFlags = { ...this.paperFlags };
				const readingKey = this.getReadingStateKey(old, recordId);
				// 同 Zotero 条目的另一份 PDF 共用阅读状态时保留它的记录。
				if (!Object.entries(otherRecords).some(([id, info]) => this.getReadingStateKey(info, id) === readingKey)) {
					delete this.readingStates[readingKey]; delete this.readingTouchedAt[readingKey];
				}
				delete this.paperFlags[recordId];
				this.compareSessions = { ...this.compareSessions };
				for (const [kind, pair] of Object.entries(this.compareSessions)) {
					if (pair && Object.values(pair).some(path => String(path).startsWith(`${paperPath}/`))) this.compareSessions[kind] = null;
				}
				const applied = { folderMap: { ...this.folderMap }, readingStates: { ...this.readingStates }, readingTouchedAt: { ...this.readingTouchedAt },
					paperFlags: { ...this.paperFlags }, compareSessions: { ...this.compareSessions }, artifacts: { ...this.settings.documentArtifacts },
					pendingBackendTasks: this.pendingBackendTasks };
				return () => {
					for (const field of ["folderMap", "readingStates", "readingTouchedAt", "paperFlags", "compareSessions"]) {
						this[field] = __recto_backend_tasks.rollbackObjectChanges(this[field], snapshot[field], applied[field]);
					}
					this.settings.documentArtifacts = __recto_backend_tasks.rollbackObjectChanges(this.settings.documentArtifacts, snapshot.artifacts, applied.artifacts);
					if ((snapshot.convertedFolders || []).includes(recordId) && !this.convertedFolders.includes(recordId)) {
						this.convertedFolders.splice(Math.min(snapshot.convertedFolders.indexOf(recordId), this.convertedFolders.length), 0, recordId);
					}
					const taskIds = (snapshot.pendingBackendTasks || []).filter(pendingForPaper).map(entry => entry.taskId);
					this.pendingBackendTasks = __recto_backend_tasks.rollbackPendingBackendTaskChanges(this.pendingBackendTasks, snapshot.pendingBackendTasks, applied.pendingBackendTasks, taskIds);
				};
			});
			if (snapshot.compareSessions?.dualPane && !this.compareSessions.dualPane) this.stopRectoDualPane(false);
			if (snapshot.compareSessions?.pdfCompare && !this.compareSessions.pdfCompare) this.stopRectoPdfCompare(false);
			this.alignmentSectionCache = null;
			this.imageWidthMapCache?.clear();
			this.notifyTaskQueueChanged();
			await this.recoverPaperReimport();
		} catch (error) {
			if (this.settings.paperReimport) await this.recoverPaperReimport();
			else if (vault.getAbstractFileByPath(root)) await vault.trash(vault.getAbstractFileByPath(root), true);
			throw error;
		}
	},

	// T132：删除论文（取代「重新导入」成为 Hub 的删除入口；原重新导入保留为确认框里的「只清空转换结果」）。
	// 整个论文文件夹（原文、译文、摘要、笔记与速记）移入回收站，记录及阅读状态、标记、对照登记一并移除；
	// Zotero 论文记进 settings.removedZoteroPapers（按附件键），之后同步不再导入，Zotero 里的条目不动，设置页可恢复。
	async removePaperRecords(recordIds) {
		if (!this.getValidatedBaseFolderOrNotice()) return;
		return await this.withOperationContext("removePaperRecords", () => this.removePaperRecordsScoped(__recto_zotero_metadata.uniqueStrings(recordIds)));
	},

	async removePaperRecordsScoped(recordIds) {
		const ids = recordIds.filter(id => this.folderMap?.[id]?.stem);
		if (!ids.length) {
			__recto_ui_i18n.showRectoNotice(__recto_ui_i18n.rectoUiText("delete.missing"), { tone: "attention" });
			return;
		}
		if (this.activeOperation || this.paperReimportRecoveryPromise) {
			__recto_ui_i18n.showRectoNotice(__recto_ui_i18n.rectoUiText("reimport.taskRunning"), { tone: "attention" });
			return;
		}
		await this.recoverPaperReimport();
		const operation = this.beginOperation(__recto_ui_i18n.rectoUiText("hub.context.delete"));
		if (!operation) return;
		let removed = 0;
		const errors = [];
		this.suspendPaperJsonlRefresh();
		try {
			if (this.pendingBackendRecoveryPromise) await this.pendingBackendRecoveryPromise;
			for (const recordId of ids) {
				if (this.shouldStopBeforeNextItem()) break;
				const title = this.folderMap[recordId]?.zoteroTitle || this.folderMap[recordId]?.stem || "";
				try {
					await this.withTaskResources({ recordId }, () => this.removePaperRecordUnlocked(recordId, ids));
					removed++;
				} catch (error) {
					errors.push(`${title}: ${__recto_diagnostics.getUserFacingErrorMessage(error, __recto_ui_i18n.rectoUiText("remove.failed"))}`);
				}
			}
			await this.writePaperJsonlIndex();
			__recto_ui_i18n.setRectoInlineFeedback(this, "results", errors.join("\n"));
			__recto_ui_i18n.showRectoNotice(errors.length ? __recto_ui_i18n.rectoUiText("remove.partial", { success: removed, failed: errors.length })
				: __recto_ui_i18n.rectoUiText("remove.done", { count: removed }), { tone: errors.length ? "attention" : "success" });
			this.safeRefreshHubViews();
			return { status: "completed", removed, failed: errors.length };
		} catch (error) {
			const reason = __recto_diagnostics.getUserFacingErrorMessage(error, __recto_ui_i18n.rectoUiText("remove.failed"));
			__recto_ui_i18n.showRectoNotice(__recto_ui_i18n.rectoUiText("remove.failedWithReason", { error: reason }), { tone: "error" });
			return { status: "error", removed, failed: errors.length, reason };
		} finally {
			await this.resumePaperJsonlRefresh({ flush: true });
			this.finishOperation(operation);
		}
	},

	async removePaperRecordUnlocked(recordId, batchIds = [recordId]) {
		const old = this.folderMap[recordId];
		const base = this.getValidatedBaseFolder();
		__recto_document_metadata.documentArtifactPath(base, old.stem, "src");
		// 共用同一文件夹的另一篇不在这次删除里：整夹进回收站会连带删掉它，拒绝。
		if (Object.entries(this.folderMap).some(([id, info]) => id !== recordId && info?.stem === old.stem && !batchIds.includes(id))) {
			throw new Error(__recto_ui_i18n.rectoUiText("remove.sharedFolder"));
		}
		const pendingForPaper = await this.assertPaperBackendTasksSettled(recordId, old);
		// 速记草稿先落进论文文件夹，再随文件夹一起进回收站（找回时连笔记一起回来）。
		if (this.hubNotesStore && !this.hubNotesStore.flush(recordId)) throw new Error(__recto_ui_i18n.rectoUiText("reimport.noteUnsaved"));
		const paperPath = this.getPaperSubFolder(old.stem);
		const legacyPath = __recto_library_paths.getLegacyPaperFolderVaultPath(base, old.stem);
		// 论文文件夹 + 旧版布局的目录与摘要（不存在就跳过；trashVaultPath 走系统回收站）。
		const trashPaths = __recto_zotero_metadata.uniqueStrings([paperPath, legacyPath, __recto_library_paths.getLegacySummaryVaultPath(base, old.stem), this.getSummaryPathForStem(old.stem)]);
		for (const path of trashPaths) {
			if (path === paperPath || !path.startsWith(`${paperPath}/`)) await this.trashVaultPath(path);
		}
		const otherRecords = { ...this.folderMap };
		delete otherRecords[recordId];
		const local = __recto_library_intake.isLocalPaperRecord(old, recordId);
		let snapshot;
		await this.save(() => {
			snapshot = { folderMap: this.folderMap, convertedFolders: this.convertedFolders, pendingBackendTasks: this.pendingBackendTasks,
				readingStates: this.readingStates, readingTouchedAt: this.readingTouchedAt, paperFlags: this.paperFlags,
				compareSessions: this.compareSessions, artifacts: this.settings.documentArtifacts, removedZoteroPapers: this.settings.removedZoteroPapers };
			this.folderMap = otherRecords;
			this.convertedFolders = (this.convertedFolders || []).filter(id => id !== recordId);
			this.pendingBackendTasks = (this.pendingBackendTasks || []).filter(entry => !pendingForPaper(entry));
			this.settings.documentArtifacts = Object.fromEntries(Object.entries(this.settings.documentArtifacts || {}).filter(([path, value]) =>
				!path.startsWith(`${paperPath}/`) && !path.startsWith(`${legacyPath}/`) && !(old.documentId && value.documentId === old.documentId)));
			this.readingStates = { ...this.readingStates }; this.readingTouchedAt = { ...this.readingTouchedAt }; this.paperFlags = { ...this.paperFlags };
			const readingKey = this.getReadingStateKey(old, recordId);
			// 同 Zotero 条目的另一份 PDF 共用阅读状态时保留它的记录。
			if (!Object.entries(otherRecords).some(([id, info]) => this.getReadingStateKey(info, id) === readingKey)) {
				delete this.readingStates[readingKey]; delete this.readingTouchedAt[readingKey];
			}
			delete this.paperFlags[recordId];
			this.compareSessions = { ...this.compareSessions };
			for (const [kind, pair] of Object.entries(this.compareSessions)) {
				if (pair && Object.values(pair).some(path => String(path).startsWith(`${paperPath}/`))) this.compareSessions[kind] = null;
			}
			if (!local) {
				const attachmentKey = String(old.zoteroAttachmentKey || recordId.split("::")[0]);
				this.settings.removedZoteroPapers = { ...__recto_zotero_metadata.normalizeRemovedZoteroPapers(this.settings.removedZoteroPapers),
					[attachmentKey]: { title: __recto_hub_model.stripHubTitleMarkup(old.zoteroTitle) || old.stem, removedAt: new Date().toISOString() } };
			}
			const applied = { folderMap: { ...this.folderMap }, readingStates: { ...this.readingStates }, readingTouchedAt: { ...this.readingTouchedAt },
				paperFlags: { ...this.paperFlags }, compareSessions: { ...this.compareSessions }, artifacts: { ...this.settings.documentArtifacts },
				pendingBackendTasks: this.pendingBackendTasks };
			return () => {
				for (const field of ["folderMap", "readingStates", "readingTouchedAt", "paperFlags", "compareSessions"]) {
					this[field] = __recto_backend_tasks.rollbackObjectChanges(this[field], snapshot[field], applied[field]);
				}
				this.settings.documentArtifacts = __recto_backend_tasks.rollbackObjectChanges(this.settings.documentArtifacts, snapshot.artifacts, applied.artifacts);
				this.settings.removedZoteroPapers = snapshot.removedZoteroPapers;
				if ((snapshot.convertedFolders || []).includes(recordId) && !this.convertedFolders.includes(recordId)) {
					this.convertedFolders.splice(Math.min(snapshot.convertedFolders.indexOf(recordId), this.convertedFolders.length), 0, recordId);
				}
				const taskIds = (snapshot.pendingBackendTasks || []).filter(pendingForPaper).map(entry => entry.taskId);
				this.pendingBackendTasks = __recto_backend_tasks.rollbackPendingBackendTaskChanges(this.pendingBackendTasks, snapshot.pendingBackendTasks, applied.pendingBackendTasks, taskIds);
			};
		});
		this.hubNotesStore?.forget?.(recordId);
		if (snapshot.compareSessions?.dualPane && !this.compareSessions.dualPane) this.stopRectoDualPane(false);
		if (snapshot.compareSessions?.pdfCompare && !this.compareSessions.pdfCompare) this.stopRectoPdfCompare(false);
		this.alignmentSectionCache = null;
		this.imageWidthMapCache?.clear();
		this.notifyTaskQueueChanged();
	},

	// 设置页「恢复同步」：清掉这些附件键（不给就全部），下次 Zotero 同步重新导入。
	async restoreRemovedZoteroPapers(attachmentKeys = null) {
		const previous = this.settings.removedZoteroPapers;
		const next = { ...__recto_zotero_metadata.normalizeRemovedZoteroPapers(previous) };
		for (const key of attachmentKeys || Object.keys(next)) delete next[key];
		this.settings.removedZoteroPapers = next;
		try { await this.save(); }
		catch (error) { this.settings.removedZoteroPapers = previous; throw error; }
	},

	async repairPdfs() {
		return await this.withOperationContext("repairPdfs", () => this.repairPdfsScoped());
	},

	async repairPdfsScoped() {
		const operation = this.beginOperation("修复 PDF");
		if (!operation) return;
		try {
			return await this.repairPdfsInternal();
		} finally {
			this.finishOperation(operation);
		}
	},

	async repairPdfsInternal() {
		let src;
		try { src = this.getZoteroStoragePath(); }
		catch (e) { __recto_ui_i18n.showRectoNotice(__recto_zotero_database.getZoteroUserFacingErrorMessage(e), { tone: "error" }); return; }
		if (!src || !__recto_runtime.fs.existsSync(src)) { __recto_ui_i18n.showRectoNotice(__recto_ui_i18n.rectoUiText("delete.sourceMissing"), { tone: "attention" }); return; }
		const base = this.getValidatedBaseFolderOrNotice();
		if (!base) return;
		let fixed = 0, total = 0;
		const failures = [];

		for (const [recordId, info] of Object.entries(this.folderMap)) {
			const zotFolder = info.zoteroAttachmentKey || String(recordId).split("::")[0];
			const zotDir = __recto_runtime.nodePath.join(src, zotFolder);
			if (!__recto_runtime.fs.existsSync(zotDir)) continue;
			const knownSource = info.sourceFileName || info.originalName;
			const srcPdf = knownSource && __recto_runtime.fs.existsSync(__recto_runtime.nodePath.join(zotDir, knownSource))
				? knownSource
				: __recto_runtime.fs.readdirSync(zotDir).find(f => f.toLowerCase().endsWith(".pdf"));
			if (!srcPdf) continue;
			total++;
			const stem = info.stem;
			const pdfDest = __recto_runtime.obsidian.normalizePath(`${this.getPaperSubFolder(stem)}/${stem}.pdf`);
			try {
				await this.copyPdfToVault(__recto_runtime.nodePath.join(zotDir, srcPdf), pdfDest, { overwrite: true });
				fixed++;
			} catch (e) {
				if (__recto_diagnostics.isCancellationError(e, this.getActiveSignal())) throw e;
				failures.push(`${stem}: ${__recto_diagnostics.getUserFacingErrorMessage(e)}`);
			}
		}
		__recto_ui_i18n.setRectoInlineFeedback(this, "results", failures.join("\n"));
		// 一篇都没扫到时报「0/0 个文件已重新复制」听着像修完了，其实是没东西可修——分开说。
		__recto_ui_i18n.showRectoNotice(total > 0
				? (total === fixed ? __recto_document_metadata.documentLanguageText(`已修复 ${fixed} 个 PDF`, `Repaired ${fixed} PDFs`) : __recto_ui_i18n.rectoUiText("pdfRepair.done", { fixed, failed: total - fixed }))
				: __recto_ui_i18n.rectoUiText("pdfRepair.none"), { tone: failures.length ? "attention" : "success" });
	},

	async copyPdfToVault(srcPath, vaultPath, options = {}) {
		return await this.withTaskResources({ sourcePath: vaultPath }, operation =>
			this.copyPdfToVaultUnlocked(srcPath, vaultPath, { ...options, operation }), { operation: options.operation });
	},

	async copyPdfToVaultUnlocked(srcPath, vaultPath, options = {}) {
		const operation = options.operation || this.operationScope?.getStore();
		this.throwIfUnloaded(operation);
		const targetPath = __recto_runtime.obsidian.normalizePath(vaultPath);
		if (!targetPath.toLowerCase().endsWith(".pdf")) throw new Error(`目标不是 PDF: ${targetPath}`);
		const parent = targetPath.includes("/") ? targetPath.substring(0, targetPath.lastIndexOf("/")) : "";
		if (parent) await this.ensureFolder(parent, { operation });
		this.throwIfUnloaded(operation);
		const sourceStat = await __recto_runtime.fs.promises.stat(srcPath);
		this.throwIfUnloaded(operation);
		const existing = this.app.vault.getAbstractFileByPath(targetPath);
		if (sourceStat.size > 20 * 1024 * 1024) {
			if (existing && !options.overwrite) throw new Error(`PDF 已存在: ${targetPath}`);
			const absoluteTarget = __recto_runtime.nodePath.join(this.app.vault.adapter.basePath, ...targetPath.split("/"));
			await __recto_runtime.fs.promises.mkdir(__recto_runtime.nodePath.dirname(absoluteTarget), { recursive: true });
			this.throwIfUnloaded(operation);
			await __recto_runtime.fs.promises.copyFile(srcPath, absoluteTarget);
			return;
		}
		const buf = await __recto_runtime.fs.promises.readFile(srcPath);
		this.throwIfUnloaded(operation);
		if (existing) {
			if (!options.overwrite) throw new Error(`PDF 已存在: ${targetPath}`);
			if (this.app.vault.modifyBinary) await this.app.vault.modifyBinary(existing, __recto_utils.bufferToArrayBuffer(buf));
			else {
				if (!this.app.vault.trash || !this.app.vault.readBinary) throw new Error("当前 Obsidian 运行时不支持安全替换 PDF");
				const original = await this.app.vault.readBinary(existing);
				this.throwIfUnloaded(operation);
				let replacementStarted = false;
				try {
					await this.app.vault.trash(existing, true);
					this.throwIfUnloaded(operation);
					replacementStarted = true;
					await this.app.vault.createBinary(targetPath, __recto_utils.bufferToArrayBuffer(buf));
				} catch (error) {
					// Restore this operation's original file even after its account or lifecycle expires.
					try {
						const partial = this.app.vault.getAbstractFileByPath(targetPath);
						if (replacementStarted && partial) await this.app.vault.trash(partial, true);
						if (!this.app.vault.getAbstractFileByPath(targetPath)) await this.app.vault.createBinary(targetPath, original);
					} catch (rollbackError) {
						throw new Error(`${__recto_diagnostics.getSanitizedErrorMessage(error)}；PDF 回滚失败: ${__recto_diagnostics.getSanitizedErrorMessage(rollbackError)}`);
					}
					throw error;
				}
			}
			return;
		}
		await this.app.vault.createBinary(targetPath, __recto_utils.bufferToArrayBuffer(buf));
	},

	// ═══════════════════════════════════════════════════════════════
	// T124 已有论文改名事务。规格：archive/specs/T124-PAPER-NAMING.md §5
	//
	// 为什么不用 fileManager.renameFile：它在 vault.rename 外包了一层全库链接重写
	// （Obsidian 1.15.1 app.js `renameFile(t,e){… runAsyncLinkUpdate(()=>this.vault.rename(t,e))}`），
	// 每篇论文 src/zh 各有约 20 处全路径图片嵌入，几百篇一起改就是卡顿的来源；而且它不知道
	// 译文 frontmatter 的 recto-source-path / recto-source-hash，改完对照阅读照样坏。
	// 所以：目录与文件用 vault.rename 搬，Recto 自己的文件由 Recto 精确改写，
	// 用户自己指向这篇的链接（笔记、Canvas）只改那几处。
	//
	// 一批一张恢复单（settings.paperRename：整批计划 + 游标），每篇的提交点 = 内存里 folderMap 的 stem 换成新名，
	// 攒批落盘。中断后 recoverPaperRename：游标之后磁盘上已经动过的那篇正向做完，没动过的跳过。
	// 所有改写都是幂等的（rewritePaperPathReferences 对已改过的文本是空操作），所以重跑安全。
	// ═══════════════════════════════════════════════════════════════

	describePaperRenameBlocker(recordId, info = this.folderMap?.[recordId]) {
		if (!info || !info.stem) return "missing";
		if (this.settings?.paperReimport?.recordId === recordId) return "busy";
		if (this.hasPendingBackendTaskForRecord?.(recordId) || this.isTaskResourceBusy({ recordId, stem: info.stem })) return "busy";
		const base = this.getValidatedBaseFolder();
		// 旧版目录布局（转换产物在「已转换」子目录、摘要在「摘要」目录）不在改名范围内。
		if (this.app.vault.getAbstractFileByPath(__recto_library_paths.getLegacyPaperFolderVaultPath(base, info.stem))
			|| this.app.vault.getAbstractFileByPath(__recto_library_paths.getLegacySummaryVaultPath(base, info.stem))) return "legacy";
		return "";
	},

	// 按当前命名规则（或单篇手填的名字）算出每篇的新名；只读，不碰磁盘。
	// 已经符合规则的（当前名就是候选之一）不列出，不为了「更好看的后缀」去动老论文。
	planPaperRenames(recordIds, overrides = {}) {
		const naming = __recto_library_naming.normalizePaperNamingSettings(this.settings?.paperNaming);
		// 同一个文件夹可能被几条记录共用（同一篇的两个附件、orphaned + 现行）：它们必须一起改名。
		const owners = new Map();
		for (const [id, info] of Object.entries(this.folderMap || {})) {
			if (!info?.stem) continue;
			const key = info.stem.toLowerCase();
			if (!owners.has(key)) owners.set(key, []);
			owners.get(key).push(id);
		}
		const taken = new Map([...owners].map(([key, ids]) => [key, ids[0]]));
		const rows = [], seenGroups = new Set();
		for (const recordId of __recto_zotero_metadata.uniqueStrings(recordIds)) {
			const info = this.folderMap?.[recordId];
			if (!info || !info.stem) continue;
			const group = owners.get(info.stem.toLowerCase()) || [recordId];
			if (seenGroups.has(info.stem.toLowerCase())) continue;
			seenGroups.add(info.stem.toLowerCase());
			const override = typeof overrides[recordId] === "string" ? overrides[recordId].trim() : "";
			let candidates;
			if (override) candidates = [__recto_utils.sanitizeStem(override, __recto_library_naming.PAPER_NAMING_STEM_OPTIONS)];
			else {
				candidates = __recto_library_naming.buildPaperStemCandidates(info, naming).map(item => item.stem);
				if (!candidates.length) {
					const name = String(info.originalName || info.sourceFileName || "未命名论文");
					candidates = [__recto_utils.sanitizeStem(__recto_hub_model.stripHubTitleMarkup(info.zoteroTitle) || __recto_runtime.nodePath.basename(name, __recto_runtime.nodePath.extname(name)))];
				}
			}
			const row = { recordId, recordIds: group, oldStem: info.stem, newStem: "", title: info.zoteroTitle || info.stem, blocker: "" };
			if (!override && candidates.includes(info.stem)) continue;
			const ownKey = info.stem.toLowerCase();
			const available = stem => {
				const key = stem.toLowerCase();
				const owner = taken.get(key);
				if (owner && !group.includes(owner)) return false;
				if (key === ownKey) return true;
				return !this.findPaperFolderCaseInsensitive(stem);
			};
			let next = candidates.find(available);
			if (!next) {
				const marker = __recto_zotero_database.shortStableId(recordId, 6);
				next = __recto_zotero_database.appendStemSuffix(candidates[0], marker, __recto_library_naming.PAPER_NAMING_STEM_OPTIONS);
				for (let i = 2; !available(next) && i < 1000; i++) next = __recto_zotero_database.appendStemSuffix(candidates[0], `${marker}-${i}`, __recto_library_naming.PAPER_NAMING_STEM_OPTIONS);
				if (!available(next)) row.blocker = "occupied";
			}
			if (next === info.stem) continue;
			row.newStem = next;
			row.blocker = row.blocker || group.map(id => this.describePaperRenameBlocker(id)).find(Boolean) || "";
			if (!row.blocker) {
				// 同一批里先到先得：后面的论文不能再拿这个名字。
				taken.set(next.toLowerCase(), recordId);
			}
			rows.push(row);
		}
		return rows;
	},


	// 批量执行（单篇也走这里）。
	// 1. 先把整批的计划算好（读原文算哈希、找反向链接），一次写进 settings.paperRename 恢复单；
	// 2. 逐篇串行改磁盘，成功后只在内存里提交 folderMap 等状态，并推进恢复单游标；
	// 3. 每隔约 1.5 秒才整份落盘一次——data.json 可能有好几 MB，逐篇保存本身就是卡顿来源。
	// 某篇失败就把这篇的磁盘改动退回去、跳过它；退不回去才停下，交给启动恢复。
	async renamePapers(rows, options = {}) {
		await this.recoverPaperRename();
		return await this.withOperationContext("renamePapers", async () => {
			const results = [];
			this.suspendPaperJsonlRefresh();
			try {
				const pending = (rows || []).filter(row => row && row.recordId && row.newStem && !row.blocker);
				const referrers = this.collectPaperRenameReferrers(pending.map(row => this.folderMap?.[row.recordId]?.stem).filter(Boolean));
				const entries = [];
				for (let index = 0; index < pending.length; index++) {
					const row = pending[index];
					try { entries.push(await this.preparePaperRenameEntry(row.recordId, row.newStem, referrers, row.recordIds)); }
					catch (error) { results.push({ ...row, status: "failed", error: __recto_diagnostics.getSanitizedErrorMessage(error) }); }
					if (index % 20 === 19) await __recto_sleep.sleep(0);
				}
				if (!entries.length) return results;
				const journal = { version: 2, id: __recto_runtime.crypto.randomBytes(12).toString("hex"), cursor: 0, entries };
				this.settings.paperRename = journal;
				try { await this.save(); } catch (error) { delete this.settings.paperRename; throw error; }
				let lastSave = Date.now(), stuck = false;
				for (let index = 0; index < entries.length; index++) {
					if (options.signal?.aborted) break;
					const entry = entries[index];
					const row = { recordId: entry.recordId, oldStem: entry.oldStem, newStem: entry.newStem };
					try {
						await this.withTaskResources({ recordId: entry.recordId, stem: entry.oldStem }, async operation => {
							for (const id of __recto_library_naming.paperRenameEntryIds(entry)) {
								this.claimTaskResources({ recordId: id, stem: entry.newStem }, operation);
								const blocker = this.describePaperRenameBlocker(id);
								if (blocker) throw new Error(__recto_ui_i18n.rectoUiText(`rename.blocker.${blocker}`));
								if (this.hubNotesStore && !this.hubNotesStore.flush(id)) throw new Error(__recto_ui_i18n.rectoUiText("reimport.noteUnsaved"));
							}
							let hashMap;
							try { hashMap = await this.runPaperRenameSteps(entry, 1); }
							catch (error) {
								try { await this.runPaperRenameSteps(entry, -1); }
								catch (rollbackError) { console.warn("Recto: paper rename rollback failed", rollbackError); stuck = true; }
								throw error;
							}
							this.applyPaperRenameState(entry, hashMap);
						});
						results.push({ ...row, status: "renamed" });
					} catch (error) {
						results.push({ ...row, status: "failed", error: __recto_diagnostics.getSanitizedErrorMessage(error) });
					}
					if (stuck) { journal.cursor = index; break; }
					journal.cursor = index + 1;
					options.onProgress?.(index + 1, entries.length);
					if (Date.now() - lastSave > 1500) { await this.save(); lastSave = Date.now(); }
					// 每篇搬目录时 Obsidian 自己要处理一次约 0.1 秒（逐个后代发 rename 事件、更新文件列表），
					// 篇与篇之间让出一帧，界面在两次短停顿之间照常响应。
					await __recto_sleep.sleep(16);
				}
				// 游标之后的论文一篇都没动过（取消时）；恢复单只在退不回去、卡住时留下。
				if (!stuck) delete this.settings.paperRename;
				await this.save();
			} finally {
				this.paperRenameCanvasCache?.clear();
				await this.resumePaperJsonlRefresh({ flush: true });
				this.alignmentSectionCache = null;
				this.imageWidthMapCache?.clear();
				this.refreshHubViews();
			}
			return results;
		});
	},

	// 一次性建「旧论文目录 → 指向它的外部文件」索引：md 走 metadataCache.resolvedLinks，
	// Canvas 读一遍文本（resolvedLinks 不保证收录 .canvas）。目录内部的引用不在这里。
	collectPaperRenameReferrers(stems) {
		const base = this.getValidatedBaseFolder();
		const folders = new Set(stems.map(stem => __recto_library_paths.getPaperFolderVaultPath(base, stem)));
		const byFolder = new Map();
		const prefix = __recto_zotero_metadata.toVaultFolderPrefix(base);
		const resolved = this.app.metadataCache?.resolvedLinks || {};
		for (const [source, targets] of Object.entries(resolved)) {
			for (const target of Object.keys(targets || {})) {
				if (!String(target).startsWith(prefix)) continue;
				const first = String(target).slice(prefix.length).split("/")[0];
				const folder = first ? __recto_runtime.obsidian.normalizePath(`${prefix}${first}`) : "";
				if (!folder || !folders.has(folder) || source.startsWith(`${folder}/`)) continue;
				if (!byFolder.has(folder)) byFolder.set(folder, new Set());
				byFolder.get(folder).add(source);
			}
		}
		this.paperRenameCanvasCache = new Map();
		return { byFolder };
	},

	async findPaperRenameCanvasReferrers(oldFolder, oldStem) {
		const out = [];
		const files = (this.app.vault.getFiles?.() || []).filter(file => file.extension === "canvas");
		if (!this.paperRenameCanvasCache) this.paperRenameCanvasCache = new Map();
		for (const file of files) {
			let text = this.paperRenameCanvasCache.get(file.path);
			if (text === undefined) {
				try { text = await this.app.vault.cachedRead(file); } catch { text = ""; }
				this.paperRenameCanvasCache.set(file.path, text);
			}
			if (text.includes(`${oldFolder}/`) || text.includes(oldStem)) out.push(file.path);
		}
		return out;
	},

	// 只读：校验新名、算目录内要改名的文件、原文改写前后的哈希、称呼与反向链接。
	async preparePaperRenameEntry(recordId, newStem, referrers, recordIds = [recordId]) {
		const info = this.folderMap?.[recordId];
		const oldStem = info?.stem;
		if (!oldStem) throw new Error(__recto_ui_i18n.rectoUiText("rename.missing"));
		const ids = __recto_zotero_metadata.uniqueStrings([recordId, ...recordIds]).filter(id => this.folderMap?.[id]?.stem?.toLowerCase() === oldStem.toLowerCase());
		const blocker = ids.map(id => this.describePaperRenameBlocker(id)).find(Boolean);
		if (blocker) throw new Error(__recto_ui_i18n.rectoUiText(`rename.blocker.${blocker}`));
		const base = this.getValidatedBaseFolder();
		__recto_document_metadata.documentArtifactPath(base, newStem, "src"); // 非法名在这里就抛
		const vault = this.app.vault;
		const oldFolder = __recto_library_paths.getPaperFolderVaultPath(base, oldStem);
		const newFolder = __recto_library_paths.getPaperFolderVaultPath(base, newStem);
		const caseOnly = oldFolder.toLowerCase() === newFolder.toLowerCase();
		if (!caseOnly && (await vault.adapter.exists(newFolder) || this.findPaperFolderCaseInsensitive(newStem))) {
			throw new Error(__recto_ui_i18n.rectoUiText("rename.blocker.occupied"));
		}
		const folder = vault.getAbstractFileByPath(oldFolder);
		const names = (folder?.children || []).filter(child => !child.children).map(child => child.name);
		const files = __recto_library_naming.planPaperRenameFileMoves(names, oldStem, newStem).map(([from, to]) => [`${oldFolder}/${from}`, `${newFolder}/${to}`]);
		const naming = this.settings?.paperNaming;
		const oldLabel = __recto_library_naming.getPaperCitationLabel(info, oldStem, naming);
		const newLabel = __recto_library_naming.getPaperCitationLabel(info, newStem, naming);
		const sourcePath = this.findPaperRenameSourcePath(info, oldFolder, folder);
		let hashes = [], hadOldLabel = false, hadAliases = false;
		if (sourcePath) {
			const text = await vault.read(vault.getAbstractFileByPath(sourcePath));
			const aliases = __recto_library_naming.readPaperRenameAliases(text);
			hadAliases = aliases !== null;
			hadOldLabel = !!oldLabel && (aliases || []).includes(oldLabel);
			const next = this.transformPaperRenameSource(text, { oldFolder, newFolder, files }, { remove: oldLabel, add: newLabel });
			hashes = [__recto_document_metadata.documentContentHash(text), __recto_document_metadata.documentContentHash(next)];
		}
		const refs = [...(referrers?.byFolder?.get(oldFolder) || [])];
		for (const path of await this.findPaperRenameCanvasReferrers(oldFolder, oldStem)) if (!refs.includes(path)) refs.push(path);
		return { recordId, recordIds: ids, oldStem, newStem, oldFolder, newFolder, files,
			sourcePath: sourcePath ? (files.find(([from]) => from === sourcePath)?.[1] || `${newFolder}/${sourcePath.slice(oldFolder.length + 1)}`) : "",
			oldSourcePath: sourcePath || "", hashes, labels: { old: oldLabel, new: newLabel, hadOld: hadOldLabel, hadAliases }, referrers: refs };
	},

	findPaperRenameSourcePath(info, folderPath, folder) {
		const vault = this.app.vault;
		if (info?.sourcePath && info.sourcePath.startsWith(`${folderPath}/`) && vault.getAbstractFileByPath(info.sourcePath)) return info.sourcePath;
		return this.findOriginalMarkdownInPaperFolder(folder)?.path || "";
	},

	// 原文 = 路径改写 + aliases 更新（只动 Recto 生成的原文：frontmatter 里 recto-artifact-role=source）。
	transformPaperRenameSource(text, mapping, labels) {
		let out = __recto_library_naming.rewritePaperPathReferences(text, mapping);
		if (__recto_zotero_metadata.parseSimpleFrontmatter(out)["recto-artifact-role"] === "source") out = __recto_library_naming.updatePaperRenameAliases(out, labels);
		return out;
	},

	async rewritePaperRenameFile(path, transform) {
		const file = this.app.vault.getAbstractFileByPath(path);
		if (!file || file.children) return false;
		const before = await this.app.vault.read(file);
		const after = transform(before);
		if (after === before) return false;
		await this.app.vault.modify(file, after);
		return true;
	},

	async movePaperRenamePath(from, to) {
		const vault = this.app.vault;
		if (from === to) return;
		// 只改大小写：Windows / macOS 上直接改会被当成「目标已存在」，绕一个固定的临时名；
		// 临时名固定，中断在两步之间时重跑能认出来接着搬。
		const temp = `${to}.recto-rename`;
		const parked = vault.getAbstractFileByPath(temp);
		if (parked && !vault.getAbstractFileByPath(to)) { await vault.rename(parked, to); return; }
		const source = vault.getAbstractFileByPath(from);
		if (!source) return; // 已经搬过（重跑）
		if (from.toLowerCase() === to.toLowerCase()) {
			await vault.rename(source, temp);
			await vault.rename(vault.getAbstractFileByPath(temp), to);
			return;
		}
		if (vault.getAbstractFileByPath(to) || await vault.adapter.exists(to)) throw new Error(__recto_ui_i18n.rectoUiText("rename.blocker.occupied"));
		await vault.rename(source, to);
	},

	// direction = 1 正向（旧 → 新），-1 反向（失败当场退回）。两个方向共用同一套幂等步骤，只动磁盘；
	// 插件状态由 applyPaperRenameState 在正向成功后改。返回「旧哈希 → 当前原文哈希」映射。
	async runPaperRenameSteps(entry, direction) {
		const forward = direction > 0;
		const fromFolder = forward ? entry.oldFolder : entry.newFolder;
		const toFolder = forward ? entry.newFolder : entry.oldFolder;
		const files = entry.files.map(([a, b]) => forward ? [a, b] : [b, a]);
		const mapping = { oldFolder: fromFolder, newFolder: toFolder, files };
		const labels = forward ? { remove: entry.labels.old, add: entry.labels.new }
			: { remove: entry.labels.new, add: entry.labels.hadOld ? entry.labels.old : "", dropIfEmpty: !entry.labels.hadAliases };
		const vault = this.app.vault;
		// 回滚先撤外部链接再搬回磁盘；正向先搬磁盘、最后改链接——外部链接始终指向真实存在的路径。
		if (!forward) for (const path of entry.referrers || []) await this.rewritePaperRenameFile(path, text => __recto_library_naming.rewritePaperPathReferences(text, mapping));
		// 1. 搬目录，再在新目录里给按 stem 命名的文件改名。
		const otherCase = fromFolder.toLowerCase() !== toFolder.toLowerCase();
		if (!(otherCase && vault.getAbstractFileByPath(toFolder))) await this.movePaperRenamePath(fromFolder, toFolder);
		for (const [from, to] of files) await this.movePaperRenamePath(`${toFolder}/${from.slice(fromFolder.length + 1)}`, to);
		// 2. 原文：路径 + aliases；然后以它的新内容为准，把记着旧哈希的地方对齐过去。
		const sourcePath = forward ? entry.sourcePath : entry.oldSourcePath;
		let hashMap = new Map();
		if (sourcePath && vault.getAbstractFileByPath(sourcePath)) {
			await this.rewritePaperRenameFile(sourcePath, text => this.transformPaperRenameSource(text, mapping, labels));
			const current = __recto_document_metadata.documentContentHash(await vault.read(vault.getAbstractFileByPath(sourcePath)));
			// 只替换「与原文同步」的那两个哈希；用户改过原文、本来就对不上的，保持对不上。
			hashMap = new Map((entry.hashes || []).filter(hash => hash && hash !== current).map(hash => [hash, current]));
		}
		const swap = text => __recto_library_naming.swapPaperRenameHashes(text, hashMap);
		// 3. 目录里其余文本（译文、摘要、笔记、sidecar）。递归：旧库有 archive/ 之类的子目录；images/ 只有图片。
		const targets = [];
		const collect = node => {
			for (const child of node?.children || []) {
				if (child.children) { if (child.name !== "images") collect(child); }
				else if (/\.(md|json|canvas)$/i.test(child.name) && child.path !== sourcePath) targets.push(child.path);
			}
		};
		collect(vault.getAbstractFileByPath(toFolder));
		for (const path of targets) await this.rewritePaperRenameFile(path, text => swap(__recto_library_naming.rewritePaperPathReferences(text, mapping)));
		// 4. 正向最后改外部链接（此时新路径已存在）。
		if (forward) for (const path of entry.referrers || []) await this.rewritePaperRenameFile(path, text => __recto_library_naming.rewritePaperPathReferences(text, mapping));
		return hashMap;
	},

	// 内存里提交：folderMap 的 stem 换成新名就是这一篇的提交点；落盘由调用方攒批。
	applyPaperRenameState(entry, hashMap) {
		const mapping = { oldFolder: entry.oldFolder, newFolder: entry.newFolder, files: entry.files };
		const mapValue = value => JSON.parse(__recto_library_naming.swapPaperRenameHashes(__recto_library_naming.rewritePaperPathReferences(JSON.stringify(value), mapping), hashMap));
		const nextMap = { ...this.folderMap };
		for (const id of __recto_library_naming.paperRenameEntryIds(entry)) if (nextMap[id]) nextMap[id] = { ...mapValue(nextMap[id]), stem: entry.newStem };
		this.folderMap = nextMap;
		const prefix = `${entry.oldFolder}/`;
		const artifacts = this.settings.documentArtifacts || {};
		if (Object.keys(artifacts).some(key => key.startsWith(prefix))) {
			const next = {};
			for (const [key, value] of Object.entries(artifacts)) {
				if (key.startsWith(prefix)) next[__recto_library_naming.rewritePaperPathReferences(key, mapping)] = mapValue(value);
				else next[key] = value;
			}
			this.settings.documentArtifacts = next;
		}
		// 内存里的对照会话还拿着旧路径：涉及这篇的关掉（登记的路径照样改成新的，下次能恢复）。
		const touches = pair => !!pair && Object.values(pair).some(path => String(path || "").startsWith(prefix));
		if (touches(this.compareSessions?.dualPane)) this.stopRectoDualPane?.(false);
		if (touches(this.compareSessions?.pdfCompare)) this.stopRectoPdfCompare?.(false);
		if (JSON.stringify(this.compareSessions || {}).includes(prefix)) this.compareSessions = mapValue(this.compareSessions);
		if (__recto_library_naming.paperRenameEntryIds(entry).includes(this.stemReservations?.get(entry.oldStem))) this.stemReservations.delete(entry.oldStem);
	},

	// 磁盘上已经开始搬了吗：folderMap 已是新名、新目录已在、或旧目录已不在（没有目录的论文只改状态，重做无害）。
	isPaperRenameEntryStarted(entry) {
		if (this.folderMap?.[entry.recordId]?.stem === entry.newStem) return true;
		const vault = this.app.vault;
		return !!vault.getAbstractFileByPath(entry.newFolder) || !vault.getAbstractFileByPath(entry.oldFolder);
	},

	// 启动恢复：游标之前的都已随状态落盘；从游标起，磁盘上已经动过的那篇做完，没动过的跳过。
	async recoverPaperRename() {
		const journal = this.settings?.paperRename;
		if (!journal) return;
		if (this.paperRenameRecoveryPromise) return this.paperRenameRecoveryPromise;
		this.paperRenameRecoveryPromise = this.withOperationContext("renamePapers", async () => {
			const entries = Array.isArray(journal.entries) ? journal.entries : [];
			for (let index = Math.max(0, Number(journal.cursor) || 0); index < entries.length; index++) {
				const entry = entries[index];
				if (!entry || !this.folderMap?.[entry.recordId] || !this.isPaperRenameEntryStarted(entry)) continue;
				await this.withTaskResources({ recordId: entry.recordId, stem: entry.oldStem }, async operation => {
					for (const id of __recto_library_naming.paperRenameEntryIds(entry)) this.claimTaskResources({ recordId: id, stem: entry.newStem }, operation);
					this.applyPaperRenameState(entry, await this.runPaperRenameSteps(entry, 1));
				});
			}
			delete this.settings.paperRename;
			try { await this.save(); }
			catch (error) { this.settings.paperRename = journal; throw error; }
			this.refreshHubViews?.();
		});
		try { return await this.paperRenameRecoveryPromise; }
		finally { this.paperRenameRecoveryPromise = null; }
	},

	getPluginDirectoryPath() {
		if (typeof __dirname === "string") {
			const manifestPath = __recto_runtime.nodePath.join(__dirname, "manifest.json");
			if (__recto_runtime.fs.existsSync(manifestPath)) return __dirname;
		}
		const vaultRoot = this.app && this.app.vault && this.app.vault.adapter && this.app.vault.adapter.basePath;
		const configDir = (this.app && this.app.vault && this.app.vault.configDir) || ".obsidian";
		const pluginId = (this.manifest && this.manifest.id) || "recto";
		if (!vaultRoot) throw new Error("无法定位 Vault 根目录");
		const dir = __recto_runtime.nodePath.join(vaultRoot, configDir, "plugins", pluginId);
		const manifestPath = __recto_runtime.nodePath.join(dir, "manifest.json");
		if (!__recto_runtime.fs.existsSync(manifestPath)) throw new Error(`无法定位插件目录: ${dir}`);
		return dir;
	},


	async ensureFolder(p, options = {}) {
		const operation = options.operation || this.operationScope?.getStore();
		this.throwIfUnloaded(operation);
		const clean = __recto_runtime.obsidian.normalizePath(String(p || "")).replace(/^\/+|\/+$/g, "");
		if (!clean) return;
		let cur = "";
		for (const part of clean.split("/").filter(Boolean)) {
			this.throwIfUnloaded(operation);
			cur = cur ? `${cur}/${part}` : part;
			const existing = this.app.vault.getAbstractFileByPath(cur);
			if (existing) {
				if (!existing.children) throw new Error(`路径已存在但不是文件夹: ${cur}`);
				continue;
			}
			if (!this.folderCreationPromises) this.folderCreationPromises = new Map();
			const key = __recto_reader_compare.rectoResourcePath(cur);
			let pending = this.folderCreationPromises.get(key);
			if (!pending) {
				const folder = cur;
				pending = Promise.resolve().then(async () => {
					if (this.app.vault.getAbstractFileByPath(folder)?.children) return;
					this.throwIfUnloaded(operation);
					try { await this.app.vault.createFolder(folder); }
					catch (error) { if (!this.app.vault.getAbstractFileByPath(folder)?.children) throw error; }
				});
				this.folderCreationPromises.set(key, pending);
			}
			try { await pending; }
			finally { if (this.folderCreationPromises.get(key) === pending) this.folderCreationPromises.delete(key); }
		}
		this.throwIfUnloaded(operation);
		let baseFolder;
		try {
			baseFolder = this.getValidatedBaseFolder();
		} catch (_) {
			return;
		}
		if (clean === baseFolder || clean.startsWith(`${baseFolder}/`)) {
			await this.ensurePaperLibraryAgentsGuide(baseFolder, { operation });
		}
	},

	async ensurePaperLibraryAgentsGuide(baseFolder, options = {}) {
		const operation = options.operation || this.operationScope?.getStore();
		const guidePath = __recto_runtime.obsidian.normalizePath(`${baseFolder}/${__recto_settings_defaults.PAPER_LIBRARY_AGENTS_FILE}`);
		const existing = this.app.vault.getAbstractFileByPath(guidePath);
		if (existing) {
			if (existing.children) throw new Error(`论文库 AGENTS.md 路径是文件夹: ${guidePath}`);
			return guidePath;
		}
		this.throwIfUnloaded(operation);
		try {
			await this.app.vault.create(guidePath, __recto_settings_defaults.DEFAULT_PAPER_LIBRARY_AGENTS);
		} catch (error) {
			if (!this.app.vault.getAbstractFileByPath(guidePath)) throw error;
		}
		return guidePath;
	},
};


module.exports = methods;