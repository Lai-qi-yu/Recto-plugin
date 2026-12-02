"use strict";

// Paper paths, file naming, records, and reading positions

// Extracted from main.js lines 9909-10300.

const __recto_document_metadata = require("../document/metadata.js");
const __recto_hub_model = require("../hub/model.js");
const __recto_library_citations = require("./citations.js");
const __recto_library_intake = require("./intake.js");
const __recto_library_naming = require("./naming.js");
const __recto_library_setup = require("./setup.js");
const __recto_runtime = require("../runtime.js");
const __recto_settings_defaults = require("../settings/defaults.js");
const __recto_zotero_metadata = require("../zotero/metadata.js");

function extractWikiLinkPath(value) {
	const text = __recto_zotero_metadata.cleanYamlScalar(value);
	const match = text.match(/^\[\[([^\]|#]+)(?:#[^\]|]+)?(?:\|[^\]]*)?\]\]$/);
	return match ? match[1].trim() : "";
}

function makePathRelativeToBase(filePath, baseFolder) {
	const normalized = String(filePath || "").replace(/\\/g, "/").replace(/^\/+/, "");
	const base = String(baseFolder || "").replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
	if (!normalized) return null;
	return normalized.startsWith(`${base}/`) ? normalized.substring(base.length + 1) : normalized;
}

function getSummaryFileName(stem) {
	return `${__recto_settings_defaults.SUMMARY_FILE_PREFIX}${stem}.md`;
}

function getEnglishMarkdownFileName(stem) {
	return `${__recto_settings_defaults.EN_MARKDOWN_PREFIX}${stem}.md`;
}

function getChineseMarkdownFileName(stem) {
	return `${__recto_settings_defaults.CH_MARKDOWN_PREFIX}${stem}.md`;
}

function getNoteFileName(stem) {
	return `${__recto_settings_defaults.NOTE_FILE_PREFIX}${stem}.md`;
}

function getSourceMarkdownFileName(stem, language) {
	return language === "zh" ? getChineseMarkdownFileName(stem) : getEnglishMarkdownFileName(stem);
}

function getSourceMarkdownFileNamesByPriority(stem) {
	return [
		`src-${stem}.md`,
		getEnglishMarkdownFileName(stem),
		`${stem}.md`,
		getChineseMarkdownFileName(stem),
	];
}

function getSummaryStemFromFileName(fileName) {
	const base = String(fileName || "").replace(/\.md$/i, "");
	return base.startsWith(__recto_settings_defaults.SUMMARY_FILE_PREFIX) ? base.substring(__recto_settings_defaults.SUMMARY_FILE_PREFIX.length) : base;
}

function getPaperFolderVaultPath(baseFolder, stem) {
	return __recto_runtime.obsidian.normalizePath(`${baseFolder}/${stem}`);
}

function getLegacyPaperFolderVaultPath(baseFolder, stem) {
	return __recto_runtime.obsidian.normalizePath(`${baseFolder}/${__recto_settings_defaults.LEGACY_CONVERTED_DIR}/${stem}`);
}

function getSummaryVaultPath(baseFolder, stem) {
	return __recto_runtime.obsidian.normalizePath(`${getPaperFolderVaultPath(baseFolder, stem)}/${getSummaryFileName(stem)}`);
}

function getLegacySummaryVaultPath(baseFolder, stem) {
	return __recto_runtime.obsidian.normalizePath(`${baseFolder}/摘要/${stem}.md`);
}

function findExistingPaperSourcePath(vaultBasePath, baseFolder, stem) {
	for (const folderPath of [getPaperFolderVaultPath(baseFolder, stem), getLegacyPaperFolderVaultPath(baseFolder, stem)]) {
		for (const fileName of getSourceMarkdownFileNamesByPriority(stem)) {
			const vaultPath = __recto_runtime.obsidian.normalizePath(`${folderPath}/${fileName}`);
			if (__recto_runtime.fs.existsSync(__recto_runtime.nodePath.join(vaultBasePath, vaultPath))) return vaultPath;
		}
	}
	return "";
}

// T83-I：摘要变成可选产出后，「这篇转换过」的判据不能再只看 br-*.md——
// 关掉摘要转出来的论文会整篇从 papers.jsonl 里消失。正文（en-/ch-/<stem>.md）与摘要
// 任一存在即算转换过；`summaryPath` 为空字符串表示这篇没有摘要，使用方据此把
// `summary_path` 落成 null。只要摘要的使用方自己过滤 `summaryPath`。
function collectConvertedPaperRecords(vaultBasePath, baseFolder) {
	const recordsByStem = new Map();
	const collectPaperRoot = (paperRoot, legacy = false) => {
		if (!__recto_runtime.fs.existsSync(paperRoot)) return;
		for (const entry of __recto_runtime.fs.readdirSync(paperRoot, { withFileTypes: true })) {
			if (!entry.isDirectory()) continue;
			if (!legacy && [__recto_settings_defaults.LEGACY_CONVERTED_DIR, "摘要"].includes(entry.name)) continue;
			const stem = entry.name;
			if (legacy && recordsByStem.has(stem)) continue;
			const summaryPath = legacy
				? __recto_runtime.obsidian.normalizePath(`${baseFolder}/${__recto_settings_defaults.LEGACY_CONVERTED_DIR}/${stem}/${getSummaryFileName(stem)}`)
				: getSummaryVaultPath(baseFolder, stem);
			const absPath = __recto_runtime.nodePath.join(vaultBasePath, summaryPath);
			const hasSummary = __recto_runtime.fs.existsSync(absPath);
			if (hasSummary || findExistingPaperSourcePath(vaultBasePath, baseFolder, stem)) {
				recordsByStem.set(stem, {
					stem,
					summaryPath: hasSummary ? summaryPath : "",
					absPath: hasSummary ? absPath : "",
				});
			}
		}
	};

	collectPaperRoot(__recto_runtime.nodePath.join(vaultBasePath, baseFolder), false);
	collectPaperRoot(__recto_runtime.nodePath.join(vaultBasePath, baseFolder, __recto_settings_defaults.LEGACY_CONVERTED_DIR), true);

	const legacySummaryDir = __recto_runtime.nodePath.join(vaultBasePath, baseFolder, "摘要");
	if (__recto_runtime.fs.existsSync(legacySummaryDir)) {
		for (const entry of __recto_runtime.fs.readdirSync(legacySummaryDir, { withFileTypes: true })) {
			if (!entry.isFile() || !entry.name.toLowerCase().endsWith(".md")) continue;
			const stem = getSummaryStemFromFileName(entry.name);
			if (recordsByStem.has(stem)) continue;
			const summaryPath = __recto_runtime.obsidian.normalizePath(`${baseFolder}/摘要/${entry.name}`);
			recordsByStem.set(stem, {
				stem,
				summaryPath,
				absPath: __recto_runtime.nodePath.join(legacySummaryDir, entry.name),
			});
		}
	}

	// 按 stem 排：没有摘要的条目 summaryPath 是空串，拿它排序会把它们全排到最前面。
	// 非 legacy 论文的摘要路径是 `<base>/<stem>/br-<stem>.md`，前缀恒定，按 stem 排与原来同序。
	return Array.from(recordsByStem.values())
		.sort((a, b) => a.stem.localeCompare(b.stem, "zh-Hans-CN"));
}

function normalizeJsonlYear(value) {
	const text = String(value || "").trim();
	return /^\d{4}$/.test(text) ? Number(text) : null;
}

function extractSummaryBrief(text) {
	const source = String(text || "").replace(/\r\n/g, "\n");
	const marked = /<!-- recto-summary:brief -->([\s\S]*?)<!-- \/recto-summary:brief -->/.exec(source);
	if (marked) return marked[1].replace(/[*_`#>]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 600);
	const headings = ["一句话总结", "One-sentence summary", "摘要", "Abstract", "整体概览", "Overview"];
	for (const heading of headings) {
		const re = new RegExp(`^#{1,6}\\s+${heading}\\s*$`, "m");
		const match = re.exec(source);
		if (!match) continue;
		const rest = source.substring(match.index + match[0].length).trim();
		const section = rest.split(/\n#{1,6}\s+/)[0].trim();
		const paragraph = section.split(/\n\s*\n/)[0]
			.replace(/!\[\[.*?\]\]/g, "")
			.replace(/!\[[^\]]*\]\([^)]+\)/g, "")
			.replace(/\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/g, (_, path, label) => label || path)
			.replace(/[*_`#>]+/g, " ")
			.replace(/^\s*[-+]\s+/gm, "")
			.replace(/\s+/g, " ")
			.trim();
		if (paragraph) return paragraph.substring(0, 600);
	}
	return "";
}

// papers.jsonl 的 Zotero 分栏：item_type/venue 是按 Zotero baseFieldMappings 归一后的投影，
// fields 按 Zotero 原字段名保留该条目实际非空的书目字段；tags 只来自 Zotero，与 AI keywords 不混合。
function buildPaperJsonlZoteroObject(value) {
	const metadata = __recto_zotero_metadata.normalizeZoteroItemMetadata(value);
	if (!metadata) return null;
	return {
		item_type: metadata.itemType || null,
		venue: __recto_zotero_metadata.getZoteroMetadataVenue(metadata) || null,
		creators: metadata.creators.map(creator => ({ creator_type: creator.creatorType || null, name: creator.name })),
		tags: metadata.tags.map(tag => ({ name: tag.name, type: tag.type })),
		fields: metadata.fields,
	};
}

// T124：cite_label 是 Harvard 称呼（与原文 aliases 同源），citekey 取 Zotero / Better BibTeX 引用键；没有就 null。
// T129：csl 是标准 CSL-JSON 条目（id 即引用键，没有时按「姓年份题名首词」生成），Agent 据此排任意引用格式。
// T164：id 取全库唯一的稳定键（assignPaperCitationKeys），撞键的论文不再共用同一个 id。
function paperJsonlCitationFields(info, stem, paperNaming, citationKey) {
	if (!info || typeof info !== "object") return { cite_label: null, citekey: null, csl: null };
	const csl = __recto_library_citations.buildPaperCslItem({ stem, ...info });
	csl.id = citationKey || __recto_library_citations.buildPaperCitationKey(csl);
	return { cite_label: __recto_library_naming.getPaperCitationLabel(info, stem, paperNaming) || null, citekey: __recto_library_naming.getPaperNamingCitekey(info) || null, csl };
}

function buildPaperJsonlEntries(options) {
	const vaultBasePath = String(options && options.vaultBasePath || "");
	const baseFolder = String(options && options.baseFolder || "");
	const folderMap = options && options.folderMap || {};
	const readingStates = options && options.readingStates || {};
	const rectoCollections = options && options.rectoCollections || null;
	const convertedFolders = new Set(options && options.convertedFolders || []);
	const citationKeys = __recto_library_citations.assignPaperCitationKeys(folderMap);

	const recordsByStem = new Map();
	for (const [recordId, info] of Object.entries(folderMap)) {
		if (!info || !info.stem) continue;
		const current = recordsByStem.get(info.stem);
		if (!current || (current.info.zoteroSyncState === "orphaned" && info.zoteroSyncState !== "orphaned")) {
			recordsByStem.set(info.stem, { recordId, info });
		}
	}

	const summaryRecords = collectConvertedPaperRecords(vaultBasePath, baseFolder);
	const seenRecordIds = new Set();
	const entries = summaryRecords.map(summaryRecord => {
		const stem = summaryRecord.stem;
		// 没有摘要的论文（T83-I 关掉摘要转出来的）没有可读的 frontmatter，
		// 标题、作者、年份一律回落到论文对象里的 Zotero 原型。
		const text = summaryRecord.absPath ? __recto_runtime.fs.readFileSync(summaryRecord.absPath, "utf8") : "";
		const fm = __recto_zotero_metadata.parseSimpleFrontmatter(text);
		const record = recordsByStem.get(stem);
		if (record) seenRecordIds.add(record.recordId);
		const info = record ? record.info : {};
		const zoteroKey = String(info.zoteroItemKey || info.zoteroAttachmentKey || (record && record.recordId) || "").trim();
		// 原文标题是不可变原型（Zotero 为准）。
		// title_zh 只放**真正的标题译文**：从 ch-*.md 文档标题块提取。曾经这里取摘要
		// frontmatter 的 filename，但那是旧版 AI 现编的「简短中文论文名」而非译文，对中文原文的
		// 论文也会另造一个名字。T81 第三轮起后端不再索取该字段，这里对存量摘要也停止读取。
		// 没有 en- 对照（中文源）或标题与原文相同（source-fallback）时仍为 null。
		const originalTitle = __recto_zotero_metadata.cleanDisplayText(info.zoteroTitle || fm.title || stem);
		const sourcePath = extractWikiLinkPath(fm.source) || findExistingPaperSourcePath(vaultBasePath, baseFolder, stem);
		const pdfPath = extractWikiLinkPath(fm.pdf)
			|| __recto_library_setup.findImportedPdfVaultPath(vaultBasePath, baseFolder, info);
		let chPath = extractWikiLinkPath(fm.ch);
		if (!chPath) {
			const expected = __recto_runtime.obsidian.normalizePath(`${getPaperFolderVaultPath(baseFolder, stem)}/${getChineseMarkdownFileName(stem)}`);
			if (__recto_runtime.fs.existsSync(__recto_runtime.nodePath.join(vaultBasePath, expected))) chPath = expected;
		}
		const titleZh = __recto_hub_model.resolveTranslatedTitleFromPaperFiles(vaultBasePath, chPath, sourcePath, originalTitle);
		const collections = info && info.stem
			? __recto_zotero_metadata.describeRectoCollectionParts(__recto_zotero_metadata.resolveRectoCollectionParts(info, rectoCollections, record && record.recordId)).paths
			: [];
		// T83-I：作者/年份/期刊原本只从摘要 frontmatter 取。没有摘要的论文（关掉摘要转出来的）
		// 那份 frontmatter 根本不存在，必须回落到论文对象里的 Zotero 原型，否则同一篇论文
		// 会因为「有没有摘要」而丢掉书目信息。日期始终取 Zotero，不从摘要猜测。
		const zoteroMetadata = __recto_zotero_metadata.normalizeZoteroItemMetadata(info.zoteroMetadata);
		const fmAuthors = __recto_zotero_metadata.uniqueStrings(Array.isArray(fm.authors) ? fm.authors : [fm.authors]);
		const authors = fmAuthors.length
			? fmAuthors
			: (__recto_zotero_metadata.getZoteroMetadataAuthors(zoteroMetadata).length
				? __recto_zotero_metadata.getZoteroMetadataAuthors(zoteroMetadata)
				: __recto_zotero_metadata.uniqueStrings(info.authors));
		const year = normalizeJsonlYear(__recto_zotero_metadata.getZoteroPublicationDate(zoteroMetadata, info.year).slice(0, 4));
		const venue = __recto_zotero_metadata.cleanDisplayText(fm.venue)
			|| __recto_zotero_metadata.getZoteroMetadataVenue(zoteroMetadata)
			|| __recto_zotero_metadata.cleanDisplayText(info.venue)
			|| null;
		// T100：本地论文（source=local）不冒充 Zotero 键；阅读状态仍按 zoteroKey（= recordId）查。
		const localRecord = !!record && __recto_library_intake.isLocalPaperRecord(info, record.recordId);
		return {
			record_id: record ? record.recordId : `summary:${stem}`,
			...(localRecord ? { source: "local" } : {}),
			zotero_key: localRecord ? null : zoteroKey || null,
			zotero_attachment_key: localRecord ? null : __recto_zotero_metadata.cleanDisplayText(info.zoteroAttachmentKey) || null,
			title_zh: titleZh,
			title_original: originalTitle || null,
			...paperJsonlCitationFields(info, stem, options && options.paperNaming, record && citationKeys.get(record.recordId)),
			authors,
			year,
			venue,
			category: __recto_zotero_metadata.cleanDisplayText(fm.category) || null,
			collections,
			keywords: __recto_zotero_metadata.uniqueStrings(Array.isArray(fm.keywords) ? fm.keywords : [fm.keywords]),
			zotero: buildPaperJsonlZoteroObject(info.zoteroMetadata),
			summary_brief: extractSummaryBrief(text) || null,
			summary_path: makePathRelativeToBase(summaryRecord.summaryPath, baseFolder),
			ch_path: makePathRelativeToBase(chPath, baseFolder),
			source_path: makePathRelativeToBase(sourcePath, baseFolder),
			pdf_path: makePathRelativeToBase(pdfPath, baseFolder),
			zotero_pdf_path: info.zoteroAttachmentKey && (info.sourceFileName || info.originalName)
				? `${info.zoteroAttachmentKey}/${info.sourceFileName || info.originalName}`
				: null,
			conversion_status: "converted",
			reading_status: __recto_hub_model.normalizeReadingStatus(zoteroKey && readingStates[zoteroKey]),
		};
	});

	for (const [recordId, info] of Object.entries(folderMap)) {
		if (!info || !info.stem || seenRecordIds.has(recordId)) continue;
		if (info.zoteroSyncState === "orphaned") continue;
		const isConverted = convertedFolders.has(recordId) || info.conversionStatus === "converted";
		const zoteroKey = String(info.zoteroItemKey || info.zoteroAttachmentKey || recordId).trim();
		const originalTitle = __recto_zotero_metadata.cleanDisplayText(info.zoteroTitle || info.stem);
		const metadata = __recto_zotero_metadata.normalizeZoteroItemMetadata(info.zoteroMetadata);
		const authors = __recto_zotero_metadata.getZoteroMetadataAuthors(metadata);
		const sourceFileName = __recto_zotero_metadata.cleanDisplayText(info.sourceFileName || info.originalName);
		const attachmentKey = __recto_zotero_metadata.cleanDisplayText(info.zoteroAttachmentKey || String(recordId).split("::")[0]);
		const paperFolder = getPaperFolderVaultPath(baseFolder, info.stem);
		const sourcePath = isConverted ? findExistingPaperSourcePath(vaultBasePath, baseFolder, info.stem) : "";
		const expectedChPath = __recto_runtime.obsidian.normalizePath(`${paperFolder}/${getChineseMarkdownFileName(info.stem)}`);
		const chPath = isConverted && __recto_runtime.fs.existsSync(__recto_runtime.nodePath.join(vaultBasePath, expectedChPath)) ? expectedChPath : "";
		const pdfPath = __recto_library_setup.findImportedPdfVaultPath(vaultBasePath, baseFolder, info);
		const titleZh = __recto_hub_model.resolveTranslatedTitleFromPaperFiles(vaultBasePath, chPath, sourcePath, originalTitle);
		const localRecord = __recto_library_intake.isLocalPaperRecord(info, recordId);
		entries.push({
			record_id: recordId,
			...(localRecord ? { source: "local" } : {}),
			zotero_key: localRecord ? null : zoteroKey || null,
			zotero_attachment_key: localRecord ? null : attachmentKey || null,
			title_zh: titleZh,
			title_original: originalTitle || null,
			...paperJsonlCitationFields(info, info.stem, options && options.paperNaming, citationKeys.get(recordId)),
			authors: authors.length ? authors : __recto_zotero_metadata.uniqueStrings(info.authors),
			year: normalizeJsonlYear(__recto_zotero_metadata.getZoteroPublicationDate(metadata, info.year).slice(0, 4)),
			venue: __recto_zotero_metadata.getZoteroMetadataVenue(metadata) || __recto_zotero_metadata.cleanDisplayText(info.venue) || null,
			category: null,
			collections: __recto_zotero_metadata.describeRectoCollectionParts(__recto_zotero_metadata.resolveRectoCollectionParts(info, rectoCollections, recordId)).paths,
			keywords: [],
			zotero: buildPaperJsonlZoteroObject(metadata),
			summary_brief: null,
			summary_path: null,
			ch_path: makePathRelativeToBase(chPath, baseFolder),
			source_path: makePathRelativeToBase(sourcePath, baseFolder),
			pdf_path: makePathRelativeToBase(pdfPath, baseFolder),
			zotero_pdf_path: attachmentKey && sourceFileName ? `${attachmentKey}/${sourceFileName}` : null,
			conversion_status: isConverted ? "converted" : "unconverted",
			reading_status: __recto_hub_model.normalizeReadingStatus(zoteroKey && readingStates[zoteroKey]),
		});
	}

	for (const entry of entries) {
		const info = folderMap[entry.record_id];
		const sourcePath = info?.sourcePath || (entry.source_path ? __recto_runtime.obsidian.normalizePath(`${baseFolder}/${entry.source_path}`) : "");
		const artifact = options.documentArtifacts?.[sourcePath];
		if (!artifact) continue;
		let currentMarkdown = null;
		try { currentMarkdown = __recto_runtime.fs.readFileSync(__recto_runtime.nodePath.join(vaultBasePath, sourcePath), "utf8"); } catch {}
		const formatBaseline = options.sourceFormatBaselines?.[sourcePath];
		const records = Object.values(artifact.translations || {}).filter(record => __recto_runtime.fs.existsSync(__recto_runtime.nodePath.join(vaultBasePath, record.path)))
			.sort((a, b) => a.targetLanguage.id.localeCompare(b.targetLanguage.id));
		entry.source_path = makePathRelativeToBase(sourcePath, baseFolder);
		entry.translations = records.map(record => ({ language: record.targetLanguage.id, language_name: record.targetLanguage.name,
			path: makePathRelativeToBase(record.path, baseFolder), document_id: record.documentId, source_revision_id: record.sourceRevisionId,
			quality: record.quality, source_version_matches: currentMarkdown !== null && __recto_document_metadata.rectoSourceMatchesRecordedHash(currentMarkdown, record.sourceContentHash, formatBaseline) && (!info?.sourceRevisionId || info.sourceRevisionId === record.sourceRevisionId) }));
		const chinese = records.find(record => record.targetLanguage.id === "zh-Hans") || records.find(record => record.targetLanguage.id === "zh-Hant");
		if (chinese) {
			entry.ch_path = makePathRelativeToBase(chinese.path, baseFolder);
			entry.title_zh = __recto_hub_model.resolveTranslatedTitleFromPaperFiles(vaultBasePath, chinese.path, sourcePath, entry.title_original);
		} else if (info?.namingVersion === 1) { entry.ch_path = null; entry.title_zh = null; }
	}
	const sortKey = entry => String(entry.title_original || "");
	return entries.sort((a, b) => (
		sortKey(a).localeCompare(sortKey(b), "zh-Hans-CN")
		|| String(a.record_id || "").localeCompare(String(b.record_id || ""))
	));
}

function serializePaperJsonl(entries) {
	return entries.length ? `${entries.map(entry => JSON.stringify(entry)).join("\n")}\n` : "";
}

function getNextReadingStatus(value) {
	const current = __recto_hub_model.normalizeReadingStatus(value);
	return __recto_settings_defaults.READING_STATUS_SEQUENCE[(__recto_settings_defaults.READING_STATUS_SEQUENCE.indexOf(current) + 1) % __recto_settings_defaults.READING_STATUS_SEQUENCE.length];
}

function decodeReadingKey(value) {
	try {
		return decodeURIComponent(String(value || ""));
	} catch {
		return "";
	}
}

function captureReadingScrollPosition(control) {
	if (!control || typeof control.closest !== "function") return null;
	const selector = ".markdown-preview-view, .cm-scroller, .view-content";
	const leaf = control.closest(".workspace-leaf-content, .workspace-leaf");
	const scroller = control.closest(selector) || (leaf && typeof leaf.querySelector === "function" ? leaf.querySelector(selector) : null);
	if (!scroller) return null;
	return {
		leaf,
		scroller,
		selector,
		top: scroller.scrollTop,
		left: scroller.scrollLeft,
	};
}

function restoreReadingScrollPosition(snapshot) {
	if (!snapshot) return;
	const restore = () => {
		let scroller = snapshot.scroller;
		if (scroller && scroller.isConnected === false && snapshot.leaf && typeof snapshot.leaf.querySelector === "function") {
			scroller = snapshot.leaf.querySelector(snapshot.selector);
		}
		if (!scroller) return;
		scroller.scrollTop = snapshot.top;
		scroller.scrollLeft = snapshot.left;
	};
	restore();
	const win = snapshot.scroller && snapshot.scroller.ownerDocument
		? snapshot.scroller.ownerDocument.defaultView
		: null;
	if (win && typeof win.requestAnimationFrame === "function") {
		win.requestAnimationFrame(() => win.requestAnimationFrame(restore));
	}
}

Object.defineProperty(module.exports, "extractWikiLinkPath", {
	enumerable: true,
	configurable: true,
	get() { return extractWikiLinkPath; },
});
Object.defineProperty(module.exports, "makePathRelativeToBase", {
	enumerable: true,
	configurable: true,
	get() { return makePathRelativeToBase; },
});
Object.defineProperty(module.exports, "getSummaryFileName", {
	enumerable: true,
	configurable: true,
	get() { return getSummaryFileName; },
});
Object.defineProperty(module.exports, "getEnglishMarkdownFileName", {
	enumerable: true,
	configurable: true,
	get() { return getEnglishMarkdownFileName; },
});
Object.defineProperty(module.exports, "getChineseMarkdownFileName", {
	enumerable: true,
	configurable: true,
	get() { return getChineseMarkdownFileName; },
});
Object.defineProperty(module.exports, "getNoteFileName", {
	enumerable: true,
	configurable: true,
	get() { return getNoteFileName; },
});
Object.defineProperty(module.exports, "getSourceMarkdownFileName", {
	enumerable: true,
	configurable: true,
	get() { return getSourceMarkdownFileName; },
});
Object.defineProperty(module.exports, "getSourceMarkdownFileNamesByPriority", {
	enumerable: true,
	configurable: true,
	get() { return getSourceMarkdownFileNamesByPriority; },
});
Object.defineProperty(module.exports, "getSummaryStemFromFileName", {
	enumerable: true,
	configurable: true,
	get() { return getSummaryStemFromFileName; },
});
Object.defineProperty(module.exports, "getPaperFolderVaultPath", {
	enumerable: true,
	configurable: true,
	get() { return getPaperFolderVaultPath; },
});
Object.defineProperty(module.exports, "getLegacyPaperFolderVaultPath", {
	enumerable: true,
	configurable: true,
	get() { return getLegacyPaperFolderVaultPath; },
});
Object.defineProperty(module.exports, "getSummaryVaultPath", {
	enumerable: true,
	configurable: true,
	get() { return getSummaryVaultPath; },
});
Object.defineProperty(module.exports, "getLegacySummaryVaultPath", {
	enumerable: true,
	configurable: true,
	get() { return getLegacySummaryVaultPath; },
});
Object.defineProperty(module.exports, "findExistingPaperSourcePath", {
	enumerable: true,
	configurable: true,
	get() { return findExistingPaperSourcePath; },
});
Object.defineProperty(module.exports, "collectConvertedPaperRecords", {
	enumerable: true,
	configurable: true,
	get() { return collectConvertedPaperRecords; },
});
Object.defineProperty(module.exports, "normalizeJsonlYear", {
	enumerable: true,
	configurable: true,
	get() { return normalizeJsonlYear; },
});
Object.defineProperty(module.exports, "extractSummaryBrief", {
	enumerable: true,
	configurable: true,
	get() { return extractSummaryBrief; },
});
Object.defineProperty(module.exports, "buildPaperJsonlZoteroObject", {
	enumerable: true,
	configurable: true,
	get() { return buildPaperJsonlZoteroObject; },
});
Object.defineProperty(module.exports, "paperJsonlCitationFields", {
	enumerable: true,
	configurable: true,
	get() { return paperJsonlCitationFields; },
});
Object.defineProperty(module.exports, "buildPaperJsonlEntries", {
	enumerable: true,
	configurable: true,
	get() { return buildPaperJsonlEntries; },
});
Object.defineProperty(module.exports, "serializePaperJsonl", {
	enumerable: true,
	configurable: true,
	get() { return serializePaperJsonl; },
});
Object.defineProperty(module.exports, "getNextReadingStatus", {
	enumerable: true,
	configurable: true,
	get() { return getNextReadingStatus; },
});
Object.defineProperty(module.exports, "decodeReadingKey", {
	enumerable: true,
	configurable: true,
	get() { return decodeReadingKey; },
});
Object.defineProperty(module.exports, "captureReadingScrollPosition", {
	enumerable: true,
	configurable: true,
	get() { return captureReadingScrollPosition; },
});
Object.defineProperty(module.exports, "restoreReadingScrollPosition", {
	enumerable: true,
	configurable: true,
	get() { return restoreReadingScrollPosition; },
});