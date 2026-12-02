"use strict";

// Provider selection and the local execution path for MinerU conversion and
// OpenAI-compatible translation.
//
// The Recto cloud path is the default and is not touched by this module. A
// local provider is only used when the user explicitly selects it in settings,
// and a missing or invalid configuration produces a clear notice instead of a
// silent fallback to Recto.

const __recto_document_markdown = require("../document/markdown.js");
const __recto_document_metadata = require("../document/metadata.js");
const __recto_library_external = require("../library/external.js");
const __recto_providers = require("../providers/index.js");
const __recto_providers_mineru = require("../providers/mineru.js");
const __recto_providers_openai = require("../providers/openai.js");
const __recto_reader_outline = require("../reader/outline.js");
const __recto_runtime = require("../runtime.js");
const __recto_ui_i18n = require("../ui/i18n.js");
const __recto_utils = require("../utils.js");

const methods = {
	usesLocalConversionProvider() {
		return __recto_providers.normalizeConversionProvider(this.settings && this.settings.conversionProvider) === __recto_providers.CONVERSION_PROVIDERS.mineru;
	},

	usesLocalTranslationProvider() {
		return __recto_providers.normalizeTranslationProvider(this.settings && this.settings.translationProvider) === __recto_providers.TRANSLATION_PROVIDERS.openai;
	},

	providerPlanForTasks(tasks) {
		return __recto_providers.resolveProviderPlan(this.settings || {}, tasks || []);
	},

	// Recto cloud conversion and Recto translation are billed separately. A
	// local provider never spends Recto credits, so the credit quote is only
	// shown for the Recto translation step.
	translationUsesRectoCredits(tasks) {
		return !this.usesLocalTranslationProvider();
	},

	// Validates the selected providers before any network call. Returns false
	// after showing a notice, so callers stop instead of falling back to Recto.
	ensureProviderConfiguration(options = {}) {
		const checked = __recto_providers.validateProviderSettings(this.settings || {});
		if (checked.ok) return true;
		__recto_ui_i18n.showRectoNotice(__recto_ui_i18n.rectoUiText("providers.invalidConfig", { errors: checked.errors.join(" ") }), { tone: "error" });
		return false;
	},

	// "document" follows the document language settings; "custom" pins one
	// language for every translation regardless of the document settings.
	resolveProviderTranslationTarget(fallback) {
		const mode = __recto_providers.normalizeTranslationTargetMode(this.settings && this.settings.translationTargetMode);
		if (mode !== "custom") return fallback;
		const custom = __recto_document_metadata.normalizeDocumentLanguage(this.settings && this.settings.translationTargetLanguage);
		return custom && custom.id !== "zh" ? custom : null;
	},

	applyProviderTranslationTarget(fallback) {
		if (!this.usesLocalTranslationProvider()) return fallback;
		const target = this.resolveProviderTranslationTarget(fallback);
		if (target) return target;
		__recto_ui_i18n.showRectoNotice(__recto_ui_i18n.rectoUiText("providers.invalidConfig", { errors: __recto_ui_i18n.rectoUiText("providers.customTargetRequired") }), { tone: "error" });
		return null;
	},

	async prepareMineruTaskStem(task, operation) {
		if (task.namingVersion !== 1) return;
		const external = __recto_library_external.isRectoExternalTask(task);
		const legacy = __recto_utils.sanitizeStem(task.zoteroTitle || String(task.name || "paper").replace(/\.pdf$/i, ""));
		const naming = task.stem || external ? null : this.getPaperStemRequest(task, legacy);
		const desired = task.stem || (naming ? naming.desiredStem : legacy);
		if (!task.stem) {
			task.stem = external
				? this.allocateExternalTaskStem(task, desired, { operation })
				: this.allocateUniquePaperStem(desired, task.recordId, undefined, { operation, candidates: naming && naming.candidates });
		}
		task.sourcePath = __recto_document_metadata.documentArtifactPath(this.resolveTaskPaperFolder(task, task.stem), task.stem, "src");
		if (this.app.vault.getAbstractFileByPath(task.sourcePath)) {
			throw new Error(__recto_document_metadata.documentLanguageText("原文路径已存在，未提交转换。", "The source path already exists. Conversion was not submitted."));
		}
	},

	/**
	 * MinerU conversion. The result is written through the same writeback code
	 * the Recto backend uses, so file naming, frontmatter, image handling and
	 * library bookkeeping stay identical.
	 */
	async runMineruConversionTask(task, modal, operation) {
		const log = message => { if (modal) modal.log(message); };
		await this.prepareMineruTaskStem(task, operation);
		const converted = await __recto_providers_mineru.convertPdfWithMineru({
			pdfPath: task.path,
			fileName: task.name || __recto_runtime.nodePath.basename(task.path || "paper.pdf"),
			settings: this.settings,
			signal: this.getActiveSignal(operation),
			onProgress: message => log(message),
		});
		if (!String(converted.sourceMarkdown || "").trim()) throw new Error("MinerU returned an empty Markdown document");
		const detected = __recto_reader_outline.detectMarkdownLanguage(converted.sourceMarkdown, this.settings.translationChineseThreshold);
		const resolved = __recto_document_metadata.resolveDocumentSourceLanguage(converted.sourceMarkdown, task.zoteroMetadata);
		const source = detected === "zh" ? __recto_document_metadata.normalizeDocumentLanguage("zh-Hans") : resolved.source;
		const evidence = detected === "zh" ? "detected" : resolved.evidence;
		const preferences = this.settings.documentLanguages || { translationTarget: __recto_document_metadata.normalizeDocumentLanguage("en") };
		task.documentId = this.getOrCreateRectoDocumentId(task);
		task.sourceRevisionId = task.sourceRevisionId || __recto_document_metadata.createRectoDocumentId();
		const target = (task.languageContract && task.languageContract.target) || preferences.translationTarget;
		task.languageContract = {
			...(task.languageContract || {}), version: 1, namingVersion: 1,
			source, sourceEvidence: evidence, target,
			sourceRevisionId: task.sourceRevisionId,
			ocrLanguage: (task.languageContract && task.languageContract.ocrLanguage) || "auto",
			...(task.languageContract && task.languageContract.unifiedOutput ? { unifiedOutput: true } : {}),
		};
		const result = {
			...converted,
			metadata: { ...(converted.metadata || {}), languageContract: task.languageContract },
		};
		const stem = await this.writeBackendTaskResult(task, result, modal, operation);
		await this.commitConvertedTaskRecord(task, stem, result, operation);
		await this.writeSynthesizedPaperSidecar(task, stem, operation);
		return stem;
	},

	// A MinerU result has no page geometry, so no bbox evidence snapshot can be
	// produced. The paper still needs a sidecar: translation, the library index
	// and the reading views all read it. It is synthesized from the written
	// Markdown, exactly like the "translate any Markdown" path does.
	async writeSynthesizedPaperSidecar(task, stem, operation) {
		const sourcePath = task.sourcePath || "";
		const sourceFile = sourcePath ? this.app.vault.getAbstractFileByPath(sourcePath) : null;
		if (!sourceFile) return false;
		const written = await this.app.vault.read(sourceFile);
		const built = __recto_document_markdown.buildRectoSidecarFromMarkdown(written, {
			documentId: task.documentId,
			sourceRevisionId: task.sourceRevisionId,
			writeAnchors: task.markdownWriteAnchors === true,
		});
		__recto_document_markdown.validateRectoSidecar(built.sidecar);
		await this.writeBackendSidecarText(this.resolveTaskPaperFolder(task, stem), `${JSON.stringify(built.sidecar, null, 2)}\n`, operation);
		return true;
	},

	/**
	 * OpenAI-compatible translation. The provider returns a translation that
	 * satisfies the same block-level alignment contract as Recto cloud, so the
	 * regular translation writeback path is reused unchanged.
	 */
	async runLocalTranslationTask(task, stem, modal, operation) {
		const log = message => { if (modal) modal.log(message); };
		const markdownTask = !!__recto_runtime.obsidian.normalizePath(String(task.markdownPath || ""));
		const sidecarText = markdownTask
			? await this.buildMarkdownTranslationSidecarText(task, undefined, operation)
			: await this.readLocalPaperSidecarText(stem, task, operation);
		if (!task.languageContract || !task.languageContract.target || !task.translationPath || !task.sourceRevisionId) {
			await this.prepareDocumentTranslation(task, stem, sidecarText, false, operation);
		}
		if (!task.languageContract || !task.languageContract.target) throw new Error("Translation target language is missing");
		if (task.requestSummary === true) {
			task.requestSummary = false;
			log(`${stem}：所选翻译服务不生成摘要，已跳过摘要`);
		}
		const target = task.languageContract.target;
		const result = await __recto_providers_openai.translateSidecarWithOpenAi({
			sidecar: JSON.parse(sidecarText),
			settings: this.settings,
			language: target.id,
			languageName: target.name || target.id,
			signal: this.getActiveSignal(operation),
			onProgress: message => log(message),
		});
		result.metadata = { ...(result.metadata || {}), languageContract: task.languageContract };
		await this.writeBackendTranslationArtifacts(task, stem, result, modal, operation);
		return { stem, partial: result.translationAlignment.status === "degraded" };
	},

	/**
	 * Runs the translation step of a batch with the configured provider. Used
	 * after a conversion, where the translation may be local (OpenAI-compatible)
	 * or cloud (Recto).
	 */
	async runProviderTranslationPhase(task, stem, modal, operation, onTaskCreated = null) {
		if (this.usesLocalTranslationProvider()) {
			return await this.runLocalTranslationTask({ ...task, stem }, stem, modal, operation);
		}
		return await this.runBackendTranslationPhase({ ...task, stem }, stem, modal, operation, onTaskCreated, {});
	},
};

module.exports = methods;
