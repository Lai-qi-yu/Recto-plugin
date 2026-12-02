"use strict";

// Zotero local API, SQLite metadata, and PDF selection

// Extracted from main.js lines 11752-12305.

const __recto_diagnostics = require("../diagnostics.js");
const __recto_hub_model = require("../hub/model.js");
const __recto_library_intake = require("../library/intake.js");
const __recto_runtime = require("../runtime.js");
const __recto_ui_i18n = require("../ui/i18n.js");
const __recto_utils = require("../utils.js");
const __recto_zotero_metadata = require("./metadata.js");

const ZOTERO_STORAGE_PARENTS_SQL = `
SELECT DISTINCT ia.parentItemID AS itemID
FROM itemAttachments ia
WHERE LOWER(ia.path) LIKE 'storage:%.pdf' AND ia.parentItemID IS NOT NULL`;

// 只读读取 Zotero 数据库。所有查询都限定在“有 storage 附件的父条目”上，
// 仅名为“Recto 速记”的子笔记进入独立的本地速记通道；普通笔记、批注与全文索引不进入结果。
// Local API reads stay on loopback and never follow file/http redirects or send account tokens.
// Contract: https://www.zotero.org/support/dev/web_api/v3/local_api
function zoteroLocalError(code) {
	return Object.assign(new Error(code), { code });
}

function requestZoteroLocalApi(endpoint, options = {}) {
	if (!/^\/(?:[A-Za-z0-9/?=&_.%-]*)$/.test(endpoint)) return Promise.reject(zoteroLocalError("ZOTERO_API_INVALID"));
	return new Promise((resolve, reject) => {
		const signal = options.signal;
		if (signal?.aborted) { reject(Object.assign(new Error("Cancelled"), { name: "AbortError" })); return; }
		let settled = false;
		const finish = (error, value) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			signal?.removeEventListener("abort", abort);
			if (error) reject(error); else resolve(value);
		};
		const request = require("node:http").get({
			hostname: "127.0.0.1", port: 23119, path: `/api${endpoint}`, agent: false,
			headers: { "Zotero-API-Version": "3", ...(options.serverId ? { "Zotero-Server-ID": options.serverId } : {}) },
		}, response => {
			let size = 0;
			const chunks = [];
			response.on("data", chunk => {
				size += chunk.length;
				if (size > 16 * 1024 * 1024) { request.destroy(zoteroLocalError("ZOTERO_API_INVALID")); return; }
				chunks.push(chunk);
			});
			response.on("error", error => finish(error));
			response.on("end", () => finish(null, { status: response.statusCode, headers: response.headers, text: Buffer.concat(chunks).toString("utf8") }));
		});
		const abort = () => request.destroy(Object.assign(new Error("Cancelled"), { name: "AbortError" }));
		const timer = setTimeout(() => request.destroy(zoteroLocalError("ZOTERO_API_TIMEOUT")), 8000);
		signal?.addEventListener("abort", abort, { once: true });
		request.on("error", error => finish(error));
	});
}

function buildZoteroLocalApiMetadata(libraries) {
	const byAttachment = Object.create(null);
	const quickNotesByAttachment = Object.create(null);
	for (const library of libraries) {
		const items = new Map(library.items.map(item => [item.key, item.data]));
		const quickNotesByParent = new Map();
		for (const note of library.quickNotes || library.items.filter(item => item.data?.itemType === "note")) {
			if (!note.data?.parentItem || note.data.deleted) continue;
			const notes = quickNotesByParent.get(note.data.parentItem) || [];
			notes.push(note); quickNotesByParent.set(note.data.parentItem, notes);
		}
		const collections = new Map(library.collections.map(item => [item.key, item.data]));
		const collectionPath = (key, seen = new Set()) => {
			const data = collections.get(key);
			if (!data || data.deleted || seen.has(key)) return null;
			seen.add(key);
			const parent = data.parentCollection ? collectionPath(data.parentCollection, seen) : [];
			return parent ? [...parent, String(data.name || "")] : null;
		};
		for (const [key, attachment] of items) {
			if (attachment.deleted || attachment.itemType !== "attachment"
				|| !["imported_file", "imported_url"].includes(attachment.linkMode)
				|| !/\.pdf$/i.test(attachment.filename || "")) continue;
			if (!/^[A-Z0-9]{8}$/.test(key) || /[\\/]/.test(attachment.filename)) throw zoteroLocalError("ZOTERO_API_INVALID");
			const parent = attachment.parentItem ? items.get(attachment.parentItem) : attachment;
			if (!parent || parent.deleted) continue;
			if (byAttachment[key]) throw zoteroLocalError("ZOTERO_API_INVALID");
			const fields = Object.fromEntries(Object.entries(parent).filter(([name, value]) => typeof value === "string"
				&& !["key", "itemType", "parentItem", "dateAdded", "dateModified", "note"].includes(name)));
			if ("extra" in fields) fields.extra = __recto_hub_model.parseZoteroQuickNoteExtra(fields.extra).extra;
			const metadata = attachment.parentItem ? __recto_zotero_metadata.normalizeZoteroItemMetadata({
				itemType: parent.itemType, fields, creators: (parent.creators || []).map(c => ({
					creatorType: c.creatorType, firstName: c.firstName || "", lastName: c.lastName || c.name || "",
				})), tags: (parent.tags || []).map(t => ({ name: t.tag, type: t.type === 1 ? "automatic" : "manual" })),
			}) : null;
			const parts = (parent.collections || []).map(key => collectionPath(key)).filter(Boolean);
			const item = {
				zoteroAttachmentKey: key, zoteroItemKey: attachment.parentItem || key,
				zoteroTitle: String(parent.title || ""), zoteroAttachmentPath: `storage:${attachment.filename}`,
				zoteroAttachmentFileName: attachment.filename, year: __recto_zotero_metadata.extractYearFromDateText(parent.date),
				authors: __recto_zotero_metadata.getZoteroMetadataAuthors(metadata), venue: __recto_zotero_metadata.getZoteroMetadataVenue(metadata), zoteroMetadata: metadata,
				zoteroCollections: parts.map(p => p[p.length - 1]), zoteroCollectionPaths: parts.map(p => p.join(" / ")),
				zoteroCollectionPathParts: parts,
			};
			Object.assign(item, __recto_zotero_metadata.normalizeZoteroCollectionFields(item));
			byAttachment[key] = item;
			const quickNote = __recto_hub_model.getZoteroQuickNoteSource(parent.extra, attachment.parentItem, quickNotesByParent.get(attachment.parentItem));
			if (quickNote) quickNotesByAttachment[key] = quickNote;
		}
	}
	return { byAttachment, quickNotesByAttachment };
}

async function readZoteroLocalApiMetadata(storage, options = {}) {
	const request = options.request || requestZoteroLocalApi;
	let probe;
	try { probe = await request("/", options); }
	catch (error) { if (error.code === "ECONNREFUSED") return null; throw error; }
	const serverId = probe.headers["zotero-server-id"] || "";
	const checkResponse = response => {
		if (response.status === 403) throw zoteroLocalError("ZOTERO_API_FORBIDDEN");
		if (response.status === 412 || (serverId && response.headers["zotero-server-id"] !== serverId)) throw zoteroLocalError("ZOTERO_API_CHANGED");
		if (response.status !== 200) throw zoteroLocalError("ZOTERO_API_UNAVAILABLE");
		return response;
	};
	checkResponse(probe);
	if (String(probe.headers["zotero-api-version"]) !== "3") throw zoteroLocalError("ZOTERO_API_UNAVAILABLE");
	const get = async endpoint => checkResponse(await request(endpoint, { ...options, serverId }));
	const versions = new Map();
	const readList = async (endpoint, library = "", extraQuery = "") => {
		const result = [], seen = new Set();
		let total = null;
		for (let start = 0; start < 100000; start += 100) {
			const filter = extraQuery || (endpoint.endsWith("/items") ? "&itemType=-note&itemType=-annotation" : "");
			const response = await get(`${endpoint}?format=json&limit=100&start=${start}${filter}`);
			if (library) {
				const version = response.headers["last-modified-version"];
				if (version == null) throw zoteroLocalError("ZOTERO_API_INVALID");
				if (versions.has(library) && versions.get(library) !== version) throw zoteroLocalError("ZOTERO_API_CHANGED");
				versions.set(library, version);
			}
			const headerTotal = response.headers["total-results"];
			if (headerTotal != null) {
				const count = Number(headerTotal);
				if (!Number.isSafeInteger(count) || count < 0 || (total != null && total !== count)) throw zoteroLocalError("ZOTERO_API_CHANGED");
				total = count;
			}
			let data;
			try { data = JSON.parse(response.text); } catch { throw zoteroLocalError("ZOTERO_API_INVALID"); }
			if (!Array.isArray(data) || data.length > 100) throw zoteroLocalError("ZOTERO_API_INVALID");
			for (const item of data) {
				const key = library ? item?.key : item?.id;
				if (!key || !item.data || seen.has(key)) throw zoteroLocalError("ZOTERO_API_INVALID");
				seen.add(key); result.push(item);
			}
			if (data.length < 100 || (total != null && result.length === total)) {
				if (total != null && result.length !== total) throw zoteroLocalError("ZOTERO_API_CHANGED");
				return result;
			}
		}
		throw zoteroLocalError("ZOTERO_API_INVALID");
	};
	const groups = await readList("/users/0/groups");
	const prefixes = ["/users/0", ...groups.map(g => {
		if (!/^\d+$/.test(String(g.id))) throw zoteroLocalError("ZOTERO_API_INVALID");
		return `/groups/${g.id}`;
	})];
	const libraries = [];
	let verifiedSource = false;
	const expectedStorage = __recto_runtime.fs.realpathSync(storage);
	for (const prefix of prefixes) {
		const collections = await readList(`${prefix}/collections`, prefix);
		// Ordinary notes and annotations remain excluded. The named opt-in channel is read separately.
		const items = await readList(`${prefix}/items`, prefix);
		// Zotero note headings are note text, not bibliographic title fields.
		const quickNotes = (await readList(`${prefix}/items`, prefix, "&itemType=note&q=Recto&qmode=everything"))
			.filter(item => item.data.itemType === "note" && __recto_hub_model.parseZoteroQuickNote(item));
		libraries.push({ items, collections, quickNotes });
		if (!verifiedSource) {
			const proof = items.find(item => item.data.itemType === "attachment" && !item.data.deleted
				&& ["imported_file", "imported_url"].includes(item.data.linkMode));
			if (proof) {
				if (!/^[A-Z0-9]{8}$/.test(proof.key)) throw zoteroLocalError("ZOTERO_API_INVALID");
				const response = await get(`${prefix}/items/${proof.key}/file/view/url`);
				let file;
				try { file = require("node:url").fileURLToPath(response.text.trim()); } catch { throw zoteroLocalError("ZOTERO_API_SOURCE_MISMATCH"); }
				const actualStorage = __recto_runtime.nodePath.dirname(__recto_runtime.nodePath.dirname(file));
				let same = false;
				try { same = __recto_runtime.fs.realpathSync(actualStorage) === expectedStorage; } catch { /* Different/unavailable source. */ }
				if (!same || __recto_runtime.nodePath.basename(__recto_runtime.nodePath.dirname(file)) !== proof.key) throw zoteroLocalError("ZOTERO_API_SOURCE_MISMATCH");
				verifiedSource = true;
			}
		}
	}
	if (!verifiedSource) throw zoteroLocalError("ZOTERO_API_SOURCE_UNVERIFIED");
	// Do not apply a partial or mixed snapshot while Zotero sync edits the library.
	for (const prefix of prefixes) {
		const response = await get(`${prefix}/items?format=versions&limit=1`);
		if (response.headers["last-modified-version"] !== versions.get(prefix)) throw zoteroLocalError("ZOTERO_API_CHANGED");
	}
	const finalGroups = await readList("/users/0/groups");
	if (JSON.stringify(finalGroups.map(g => g.id).sort()) !== JSON.stringify(groups.map(g => g.id).sort())) throw zoteroLocalError("ZOTERO_API_CHANGED");
	return buildZoteroLocalApiMetadata(libraries);
}

function readZoteroMetadataFromDatabase(db) {
	const hasDeletedCollections = !!db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'deletedCollections'").get();
	const deletedCollections = new Set(hasDeletedCollections
		? db.prepare("SELECT collectionID FROM deletedCollections").all().map(row => Number(row.collectionID))
		: []);
	const collectionRows = db.prepare("SELECT collectionID, collectionName, parentCollectionID FROM collections").all();
	const collections = new Map(collectionRows.map(r => [Number(r.collectionID), {
		id: Number(r.collectionID),
		name: String(r.collectionName || "").trim(),
		parent: r.parentCollectionID == null ? null : Number(r.parentCollectionID),
	}]));
	const pathCache = new Map();
	const collectionPath = (id, seen = new Set()) => {
		if (id == null || deletedCollections.has(Number(id)) || !collections.has(Number(id))) return null;
		id = Number(id);
		if (pathCache.has(id)) return pathCache.get(id);
		if (seen.has(id)) return null;
		seen.add(id);
		const c = collections.get(id);
		const parent = collectionPath(c.parent, seen);
		// 删除分类只移除分类关系，不能丢掉仍有效的附件或提升失效子分类为根。
		if (c.parent != null && !parent) return null;
		const path = parent ? [...parent, c.name] : [c.name];
		pathCache.set(id, path);
		return path;
	};
	let hasDeletedItems = false;
	try {
		hasDeletedItems = !!db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'deletedItems'").get();
	} catch {
		hasDeletedItems = false;
	}
	const deletedJoin = hasDeletedItems ? `
LEFT JOIN deletedItems deletedAttachment ON deletedAttachment.itemID = attachment.itemID
LEFT JOIN deletedItems deletedParent ON deletedParent.itemID = parent.itemID` : "";
	const deletedWhere = hasDeletedItems ? `
AND deletedAttachment.itemID IS NULL
AND deletedParent.itemID IS NULL` : "";

	const rows = db.prepare(`
SELECT
	attachment.key AS attachmentKey,
	parent.itemID AS parentItemID,
	parent.key AS itemKey,
	ia.parentItemID AS linkedParentItemID,
	itemType.typeName AS itemType,
	ia.path AS attachmentPath,
	titleValue.value AS zoteroTitle,
	dateValue.value AS zoteroDate,
	c.collectionID AS collectionID,
	c.collectionName AS collectionName
FROM itemAttachments ia
JOIN items attachment ON attachment.itemID = ia.itemID
LEFT JOIN items parent ON parent.itemID = COALESCE(ia.parentItemID, ia.itemID)
LEFT JOIN itemTypes itemType ON itemType.itemTypeID = parent.itemTypeID
LEFT JOIN itemData titleData
	ON titleData.itemID = parent.itemID
	AND titleData.fieldID = (SELECT fieldID FROM fields WHERE fieldName = 'title' LIMIT 1)
LEFT JOIN itemDataValues titleValue ON titleValue.valueID = titleData.valueID
LEFT JOIN itemData dateData
	ON dateData.itemID = parent.itemID
	AND dateData.fieldID = (SELECT fieldID FROM fields WHERE fieldName = 'date' LIMIT 1)
LEFT JOIN itemDataValues dateValue ON dateValue.valueID = dateData.valueID
LEFT JOIN collectionItems ci ON ci.itemID = parent.itemID
LEFT JOIN collections c ON c.collectionID = ci.collectionID
${deletedJoin}
WHERE LOWER(ia.path) LIKE 'storage:%.pdf'
${deletedWhere}
ORDER BY attachment.key, c.collectionName
`).all();

	const readRows = (sql) => {
		try { return db.prepare(sql).all(); }
		catch { return []; }
	};
	const fieldsByItem = new Map();
	for (const row of readRows(`
SELECT d.itemID AS itemID, f.fieldName AS fieldName, v.value AS value
FROM itemData d
JOIN fields f ON f.fieldID = d.fieldID
JOIN itemDataValues v ON v.valueID = d.valueID
WHERE d.itemID IN (${ZOTERO_STORAGE_PARENTS_SQL})`)) {
		const itemID = Number(row.itemID);
		const fieldName = String(row.fieldName || "").trim();
		const value = String(row.value == null ? "" : row.value).trim();
		if (!fieldName || !value) continue;
		if (!fieldsByItem.has(itemID)) fieldsByItem.set(itemID, {});
		fieldsByItem.get(itemID)[fieldName] = value;
	}
	const creatorsByItem = new Map();
	for (const row of readRows(`
SELECT ic.itemID AS itemID, ct.creatorType AS creatorType, cr.firstName AS firstName, cr.lastName AS lastName
FROM itemCreators ic
JOIN creators cr ON cr.creatorID = ic.creatorID
LEFT JOIN creatorTypes ct ON ct.creatorTypeID = ic.creatorTypeID
WHERE ic.itemID IN (${ZOTERO_STORAGE_PARENTS_SQL})
ORDER BY ic.itemID, ic.orderIndex`)) {
		const itemID = Number(row.itemID);
		if (!creatorsByItem.has(itemID)) creatorsByItem.set(itemID, []);
		creatorsByItem.get(itemID).push({
			creatorType: String(row.creatorType || "").trim(),
			firstName: String(row.firstName || "").trim(),
			lastName: String(row.lastName || "").trim(),
		});
	}
	const tagsByItem = new Map();
	for (const row of readRows(`
SELECT it.itemID AS itemID, t.name AS name, it.type AS type
FROM itemTags it
JOIN tags t ON t.tagID = it.tagID
WHERE it.itemID IN (${ZOTERO_STORAGE_PARENTS_SQL})`)) {
		const itemID = Number(row.itemID);
		if (!tagsByItem.has(itemID)) tagsByItem.set(itemID, []);
		tagsByItem.get(itemID).push({
			name: String(row.name || "").trim(),
			type: Number(row.type) === __recto_zotero_metadata.ZOTERO_TAG_TYPE_AUTOMATIC ? "automatic" : "manual",
		});
	}

	const quickNotesByParent = new Map();
	for (const row of readRows(`
SELECT n.parentItemID AS parentItemID, n.note AS note, noteItem.key AS noteKey
FROM itemNotes n
JOIN items noteItem ON noteItem.itemID = n.itemID
${hasDeletedItems ? "LEFT JOIN deletedItems deletedNote ON deletedNote.itemID = n.itemID" : ""}
WHERE n.parentItemID IN (${ZOTERO_STORAGE_PARENTS_SQL})
AND LOWER(n.title) IN ('recto 速记', 'recto quick note')
${hasDeletedItems ? "AND deletedNote.itemID IS NULL" : ""}`)) {
		const parent = Number(row.parentItemID), notes = quickNotesByParent.get(parent) || [];
		notes.push({ key: row.noteKey, data: { itemType: "note", note: row.note } });
		quickNotesByParent.set(parent, notes);
	}
	const quickNotesByAttachment = Object.create(null);
	const byAttachment = {};
	for (const row of rows) {
		const key = String(row.attachmentKey || "").trim();
		if (!key) continue;
		if (!byAttachment[key]) {
			// 独立附件（没有父条目）没有书目元数据，只保留既有的文件级字段，不伪造条目类型。
			const parentItemID = row.linkedParentItemID == null ? null : Number(row.parentItemID);
			const originalFields = fieldsByItem.get(parentItemID) || {};
			const metadata = parentItemID == null ? null : __recto_zotero_metadata.normalizeZoteroItemMetadata({
				itemType: String(row.itemType || "").trim(),
				fields: { ...originalFields, ...(originalFields.extra ? { extra: __recto_hub_model.parseZoteroQuickNoteExtra(originalFields.extra).extra } : {}) },
				creators: creatorsByItem.get(parentItemID) || [],
				tags: tagsByItem.get(parentItemID) || [],
			});
			byAttachment[key] = {
				zoteroAttachmentKey: key,
				zoteroItemKey: String(row.itemKey || "").trim(),
				zoteroTitle: String(row.zoteroTitle || "").trim(),
				zoteroAttachmentPath: String(row.attachmentPath || "").trim(),
				zoteroAttachmentFileName: String(row.attachmentPath || "").replace(/^storage:/i, "").trim(),
				year: __recto_zotero_metadata.extractYearFromDateText(row.zoteroDate),
				authors: __recto_zotero_metadata.getZoteroMetadataAuthors(metadata),
				venue: __recto_zotero_metadata.getZoteroMetadataVenue(metadata),
				zoteroCollections: [],
				zoteroCollectionPaths: [],
				zoteroCollectionPathParts: [],
				zoteroMetadata: metadata,
			};
			const quickNote = parentItemID == null ? null : __recto_hub_model.getZoteroQuickNoteSource(originalFields.extra, row.itemKey, quickNotesByParent.get(parentItemID));
			if (quickNote) quickNotesByAttachment[key] = quickNote;
		}
		if (row.collectionID != null) {
			const parts = collectionPath(row.collectionID);
			if (parts) {
				const path = parts.join(" / ");
				byAttachment[key].zoteroCollectionPaths.push(path);
				byAttachment[key].zoteroCollectionPathParts.push(parts);
				byAttachment[key].zoteroCollections.push(String(row.collectionName || path).trim());
			}
		}
	}
	for (const item of Object.values(byAttachment)) {
		Object.assign(item, __recto_zotero_metadata.normalizeZoteroCollectionFields(item));
	}
	return { byAttachment, quickNotesByAttachment };
}

function shortStableId(value, length = 8) {
	return __recto_runtime.crypto.createHash("sha256").update(String(value || "")).digest("hex").substring(0, length);
}

function appendStemSuffix(stem, suffix, options = {}) {
	const cleanSuffix = String(suffix || "").replace(/[^A-Za-z0-9-]/g, "");
	const maxLength = Number.isInteger(options.maxLength) && options.maxLength > 0 ? options.maxLength : 40;
	const maxBaseLength = Math.max(1, maxLength - cleanSuffix.length - 1);
	const base = __recto_utils.sanitizeStem(stem, options).substring(0, maxBaseLength).replace(/[. ]+$/g, "") || "未命名论文";
	return __recto_utils.sanitizeStem(`${base}-${cleanSuffix}`, options);
}

function getTaskRecordId(folder, fileName, useFolderIdentity = true) {
	if (useFolderIdentity) return String(folder || "");
	return `${folder}::${shortStableId(String(fileName || "").toLowerCase())}`;
}

function findExistingZoteroPdfRecordId(folderMap, folder, fileName) {
	const name = String(fileName || "").toLowerCase();
	return Object.keys(folderMap || {}).sort().find(id => {
		const info = folderMap[id];
		return info && (info.zoteroAttachmentKey || id.split("::")[0]) === folder
			&& String(info.sourceFileName || info.originalName || info.zoteroAttachmentFileName || "").toLowerCase() === name;
	}) || "";
}

function resolveZoteroPdfRecordId(folderMap, folder, fileName, primary) {
	const existing = findExistingZoteroPdfRecordId(folderMap, folder, fileName);
	if (existing) return existing;
	// 附件根身份若已属于另一份文件，不因推荐文件/文件数量变化而挪给新候选。
	const root = folderMap?.[folder];
	const knownFile = root && (root.sourceFileName || root.originalName || root.zoteroAttachmentFileName);
	return getTaskRecordId(folder, fileName, primary && !knownFile);
}

function getPdfChoiceKey(file) {
	return String(file && (file.choiceKey || file.recordId || file.name) || "");
}

function buildChosenPdfTasks(group, choice, folderMap = {}) {
	if (!choice || choice.mode === "skip") return [];
	if (choice.mode === "one") {
		const selectedKey = String(choice.choiceKey || choice.fileName || "");
		const selected = group.files.find(file => getPdfChoiceKey(file) === selectedKey || file.name === selectedKey);
		if (!selected) return [];
		if (selected.recordId) return [{ ...selected }];
		const existing = folderMap[group.folder];
		const existingSource = existing && (existing.sourceFileName || existing.originalName);
		const useFolderIdentity = !existing || existingSource === selected.name;
		return [{ ...selected, recordId: getTaskRecordId(group.folder, selected.name, useFolderIdentity) }];
	}
	if (group.files.every(file => file.recordId)) return group.files.map(file => ({ ...file }));
	const existing = folderMap[group.folder];
	const existingSource = existing && (existing.sourceFileName || existing.originalName);
	const primaryName = existingSource && group.files.some(file => file.name === existingSource)
		? existingSource
		: group.files[0].name;
	return group.files.map(file => ({
		...file,
		recordId: getTaskRecordId(group.folder, file.name, file.name === primaryName),
	}));
}

function buildZoteroPdfSelectionPlan(candidates) {
	const groups = new Map();
	for (const candidate of candidates || []) {
		if (!candidate || !candidate.recordId) continue;
		const parentKey = __recto_zotero_metadata.cleanDisplayText(candidate.zoteroItemKey);
		const groupKey = parentKey ? `item:${parentKey}` : `attachment:${candidate.folder}`;
		if (!groups.has(groupKey)) groups.set(groupKey, []);
		groups.get(groupKey).push(candidate);
	}
	const tasks = [];
	const ambiguousGroups = [];
	for (const [groupKey, files] of groups) {
		files.sort((a, b) => (
			Number(!!b.isRecommended) - Number(!!a.isRecommended)
			|| String(a.folder || "").localeCompare(String(b.folder || ""))
			|| String(a.name || "").localeCompare(String(b.name || ""))
		));
		if (files.length === 1 && !files[0].requiresIdentityConfirmation) {
			tasks.push({ ...files[0] });
			continue;
		}
		const recommended = files.find(file => file.isRecommended) || files[0];
		ambiguousGroups.push({
			folder: groupKey,
			title: recommended.zoteroTitle || recommended.name || groupKey,
			recommendedChoiceKey: getPdfChoiceKey(recommended),
			files: files.map(file => ({ ...file })),
		});
	}
	return { tasks, ambiguousGroups };
}

// ── T82-D-S Zotero 自动同步判定核 ──────────────────────────────────
// 触发：启动延迟约 10 秒 + 每次打开 Hub；共用冷却窗口，到期扫描数据库与附件。
// 自动路径绝不弹窗、绝不删文件；歧义与 orphaned 只记待确认。
// T83-A：静默自动导入另需「点过一键导入」门闩；路径探测不受影响。
const ZOTERO_AUTO_CHECK_COOLDOWN_MS = 6 * 60 * 60 * 1000;
const ZOTERO_AUTO_CHECK_STARTUP_DELAY_MS = 10 * 1000;

function resolveZoteroLibraryImportOptIn(input = {}) {
	if (input.optedIn === true) return true;
	const map = input.folderMap;
	// T100：只用「添加论文」建的本地论文不代表用户开通过 Zotero 静默导入。
	if (map && typeof map === "object" && Object.entries(map).some(([recordId, info]) => !__recto_library_intake.isLocalPaperRecord(info, recordId))) return true;
	return false;
}

function shouldRunZoteroAutoCheck(input = {}) {
	if (input.force) return { run: true, reason: "force" };
	const last = Number(input.lastCheckAt) || 0;
	const now = Number(input.now) || Date.now();
	const cooldownMs = Number(input.cooldownMs);
	const windowMs = Number.isFinite(cooldownMs) && cooldownMs >= 0
		? cooldownMs
		: ZOTERO_AUTO_CHECK_COOLDOWN_MS;
	if (last > 0 && (now - last) < windowMs) return { run: false, reason: "cooldown" };
	return { run: true, reason: "due" };
}

function isZoteroAutoCheckTransientError(error) {
	if (!error) return false;
	if (error.cause && error.cause !== error && isZoteroAutoCheckTransientError(error.cause)) return true;
	const code = String(error.code || error.name || "").trim();
	if (/^(SQLITE_BUSY|SQLITE_LOCKED|EBUSY|EACCES|EPERM|ENOENT|ENOTDIR|EIO)$/i.test(code)) return true;
	const message = String(error.message || error || "");
	return /SQLITE_BUSY|SQLITE_LOCKED|database is locked|EBUSY|EACCES|EPERM|ENOENT|ENOTDIR|不可访问|不支持 node:sqlite|元数据读取失败|storage 不存在/i.test(message);
}

function getZoteroUserFacingErrorMessage(error, fallback = __recto_ui_i18n.rectoUiText("import.failed")) {
	const chain = [];
	for (let current = error, depth = 0; current && depth < 4; current = current.cause, depth++) {
		chain.push(current);
		if (!current.cause || current.cause === current) break;
	}
	const codes = chain.map(item => String((item && (item.code || item.name)) || "")).join(" ");
	const messages = chain.map(item => String((item && item.message) || item || "")).join(" ");
	if (codes.includes("ZOTERO_API_FORBIDDEN")) return __recto_ui_i18n.rectoUiText("settings.zoteroPermission");
	if (codes.includes("ZOTERO_API_SOURCE_MISMATCH")) return __recto_ui_i18n.rectoUiText("import.localApiSource");
	if (codes.includes("ZOTERO_API_SOURCE_UNVERIFIED")) return __recto_ui_i18n.rectoUiText("import.localApiUnverified");
	if (codes.includes("ZOTERO_API_CHANGED")) return __recto_ui_i18n.rectoUiText("import.localApiChanged");
	if (codes.includes("ZOTERO_API_")) return __recto_ui_i18n.rectoUiText("import.localApiUnavailable");
	if (/SQLITE_BUSY|SQLITE_LOCKED|EBUSY/i.test(`${codes} ${messages}`) || /database is locked|数据库.*(?:占用|锁定)/i.test(messages)) {
		return __recto_ui_i18n.rectoUiText("import.dbBusy");
	}
	if (/不支持 node:sqlite|无法直接读取 Zotero 数据库|当前环境无法读取 Zotero 论文库/i.test(messages)) {
		return __recto_ui_i18n.rectoUiText("import.runtimeUnsupported");
	}
	if (/ENOENT|ENOTDIR|EACCES|EPERM|EIO/i.test(codes)
		|| /Zotero (?:storage|PDF)|Zotero (?:源文件夹|数据目录|论文库文件夹)|找不到 Zotero 数据库/i.test(messages)) {
		return __recto_ui_i18n.rectoUiText("import.folderMissing");
	}
	return __recto_diagnostics.getUserFacingErrorMessage(error, fallback);
}

function zoteroPdfGroupSignature(group) {
	return JSON.stringify((group.files || []).map(file => [file.recordId, file.contentHash || ""]).sort((a, b) => String(a[0]).localeCompare(String(b[0]))));
}

function isZoteroPdfGroupConfirmed(group, folderMap = {}) {
	const signature = zoteroPdfGroupSignature(group);
	return (group.files || []).some(file => {
		const decision = folderMap[file.recordId]?.zoteroPdfChoice;
		return decision && decision.group === group.folder && decision.signature === signature
			&& Array.isArray(decision.selectedIds) && decision.selectedIds.length > 0
			&& decision.selectedIds.every(id => folderMap[id] && !folderMap[id].zoteroPdfImportPending);
	});
}

function countPendingAmbiguousGroups(ambiguousGroups, folderMap) {
	const map = folderMap && typeof folderMap === "object" ? folderMap : {};
	return (ambiguousGroups || []).filter(group => {
		if (isZoteroPdfGroupConfirmed(group, map)) return false;
		const files = (group && group.files) || [];
		return files.some(file => {
			const id = String(file && (file.recordId || file.folder) || "").trim();
			return id && !map[id];
		});
	}).length;
}

Object.defineProperty(module.exports, "ZOTERO_STORAGE_PARENTS_SQL", {
	enumerable: true,
	configurable: true,
	get() { return ZOTERO_STORAGE_PARENTS_SQL; },
});
Object.defineProperty(module.exports, "zoteroLocalError", {
	enumerable: true,
	configurable: true,
	get() { return zoteroLocalError; },
});
Object.defineProperty(module.exports, "requestZoteroLocalApi", {
	enumerable: true,
	configurable: true,
	get() { return requestZoteroLocalApi; },
});
Object.defineProperty(module.exports, "buildZoteroLocalApiMetadata", {
	enumerable: true,
	configurable: true,
	get() { return buildZoteroLocalApiMetadata; },
});
Object.defineProperty(module.exports, "readZoteroLocalApiMetadata", {
	enumerable: true,
	configurable: true,
	get() { return readZoteroLocalApiMetadata; },
});
Object.defineProperty(module.exports, "readZoteroMetadataFromDatabase", {
	enumerable: true,
	configurable: true,
	get() { return readZoteroMetadataFromDatabase; },
});
Object.defineProperty(module.exports, "shortStableId", {
	enumerable: true,
	configurable: true,
	get() { return shortStableId; },
});
Object.defineProperty(module.exports, "appendStemSuffix", {
	enumerable: true,
	configurable: true,
	get() { return appendStemSuffix; },
});
Object.defineProperty(module.exports, "getTaskRecordId", {
	enumerable: true,
	configurable: true,
	get() { return getTaskRecordId; },
});
Object.defineProperty(module.exports, "findExistingZoteroPdfRecordId", {
	enumerable: true,
	configurable: true,
	get() { return findExistingZoteroPdfRecordId; },
});
Object.defineProperty(module.exports, "resolveZoteroPdfRecordId", {
	enumerable: true,
	configurable: true,
	get() { return resolveZoteroPdfRecordId; },
});
Object.defineProperty(module.exports, "getPdfChoiceKey", {
	enumerable: true,
	configurable: true,
	get() { return getPdfChoiceKey; },
});
Object.defineProperty(module.exports, "buildChosenPdfTasks", {
	enumerable: true,
	configurable: true,
	get() { return buildChosenPdfTasks; },
});
Object.defineProperty(module.exports, "buildZoteroPdfSelectionPlan", {
	enumerable: true,
	configurable: true,
	get() { return buildZoteroPdfSelectionPlan; },
});
Object.defineProperty(module.exports, "ZOTERO_AUTO_CHECK_COOLDOWN_MS", {
	enumerable: true,
	configurable: true,
	get() { return ZOTERO_AUTO_CHECK_COOLDOWN_MS; },
});
Object.defineProperty(module.exports, "ZOTERO_AUTO_CHECK_STARTUP_DELAY_MS", {
	enumerable: true,
	configurable: true,
	get() { return ZOTERO_AUTO_CHECK_STARTUP_DELAY_MS; },
});
Object.defineProperty(module.exports, "resolveZoteroLibraryImportOptIn", {
	enumerable: true,
	configurable: true,
	get() { return resolveZoteroLibraryImportOptIn; },
});
Object.defineProperty(module.exports, "shouldRunZoteroAutoCheck", {
	enumerable: true,
	configurable: true,
	get() { return shouldRunZoteroAutoCheck; },
});
Object.defineProperty(module.exports, "isZoteroAutoCheckTransientError", {
	enumerable: true,
	configurable: true,
	get() { return isZoteroAutoCheckTransientError; },
});
Object.defineProperty(module.exports, "getZoteroUserFacingErrorMessage", {
	enumerable: true,
	configurable: true,
	get() { return getZoteroUserFacingErrorMessage; },
});
Object.defineProperty(module.exports, "zoteroPdfGroupSignature", {
	enumerable: true,
	configurable: true,
	get() { return zoteroPdfGroupSignature; },
});
Object.defineProperty(module.exports, "isZoteroPdfGroupConfirmed", {
	enumerable: true,
	configurable: true,
	get() { return isZoteroPdfGroupConfirmed; },
});
Object.defineProperty(module.exports, "countPendingAmbiguousGroups", {
	enumerable: true,
	configurable: true,
	get() { return countPendingAmbiguousGroups; },
});