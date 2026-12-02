"use strict";

// Paper intake, browser inbox, Zotero agent, auto-check

// Extracted from RectoPlugin methods in main.js lines 21925-24000.

const __recto_diagnostics = require("../diagnostics.js");
const __recto_document_metadata = require("../document/metadata.js");
const __recto_hub_model = require("../hub/model.js");
const __recto_hub_progress = require("../hub/progress.js");
const __recto_library_intake = require("../library/intake.js");
const __recto_library_paths = require("../library/paths.js");
const __recto_library_setup = require("../library/setup.js");
const __recto_modals = require("../modals.js");
const __recto_net_http = require("../net/http.js");
const __recto_runtime = require("../runtime.js");
const __recto_sleep = require("../sleep.js");
const __recto_ui_i18n = require("../ui/i18n.js");
const __recto_utils = require("../utils.js");
const __recto_zotero_database = require("../zotero/database.js");
const __recto_zotero_intake = require("../zotero/intake.js");
const __recto_zotero_metadata = require("../zotero/metadata.js");

const methods = {

	// ═══ T100：文献入库（仅加入 Recto）═══════════════════════════════════════════════
	// 本地论文与 Zotero 论文共用建档核 commitZoteroImportTasks；区别只在 source=local：
	// 同步不认领、不标 orphaned，重新导入用论文库里的 PDF 副本。
	getPaperIntakePending() {
		return __recto_zotero_intake.normalizePaperIntakePending(this.settings && this.settings.paperIntakePending);
	},

	// T185：同一网站的请求一个接一个，上一个结束后隔 gapMs 再发下一个（paperIntakeHostPolicy）。
	async paperIntakeFetch(url, options = {}) {
		const policy = __recto_library_intake.paperIntakeHostPolicy(url);
		if (!policy) return await this.paperIntakeFetchNow(url, options);
		if (!this.paperIntakeHostQueues) this.paperIntakeHostQueues = new Map();
		const previous = this.paperIntakeHostQueues.get(policy.host) || Promise.resolve(0);
		const result = previous.then(async lastEnd => {
			// paperIntakeHostGapScale 只给测试用（0＝只排队不等待），同 paperIntakeHttp 一样是测试注入点。
			const scale = typeof this.paperIntakeHostGapScale === "number" ? this.paperIntakeHostGapScale : 1;
			const wait = lastEnd + policy.gapMs * scale - Date.now();
			if (wait > 0) await __recto_sleep.sleep(wait);
			return await this.paperIntakeFetchNow(url, options);
		});
		const finished = result.then(() => Date.now(), () => Date.now());
		// 每个网站只留最近一次的完成时间，Map 不随请求数增长。
		this.paperIntakeHostQueues.set(policy.host, finished);
		return await result;
	},

	async paperIntakeFetchNow(url, options = {}) {
		if (typeof this.paperIntakeHttp === "function") return await this.paperIntakeHttp(url, options);
		const version = this.manifest && this.manifest.version ? this.manifest.version : "dev";
		const headers = { "User-Agent": `Recto/${version} (Obsidian plugin; paper intake)`, ...(options.headers || {}) };
		let timer = null;
		try {
			const response = await Promise.race([
				__recto_runtime.obsidian.requestUrl({ url, method: "GET", headers, throw: false }),
				new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("timeout")), options.timeoutMs || 45000); }),
			]);
			const bytes = response && response.arrayBuffer ? new Uint8Array(response.arrayBuffer) : new Uint8Array();
			const lower = {};
			for (const [name, value] of Object.entries((response && response.headers) || {})) lower[String(name).toLowerCase()] = String(value);
			return { status: Number(response && response.status) || 0, headers: lower, bytes, url };
		} catch (error) {
			return { status: 0, headers: {}, bytes: new Uint8Array(), url, error: __recto_diagnostics.getSanitizedErrorMessage(error) || "network" };
		} finally {
			if (timer) clearTimeout(timer);
		}
	},

	async paperIntakeJson(url, headers = {}, signal = null) {
		const get = () => this.paperIntakeFetch(url, { headers: { Accept: "application/json", ...headers }, timeoutMs: 30000 });
		let response = await get();
		if (response.error || response.status === 429 || response.status >= 500) {
			await __recto_sleep.sleep(1500, signal);
			response = await get();
		}
		let data = null;
		if (response.status === 200) {
			try { data = JSON.parse(new TextDecoder("utf-8").decode(response.bytes)); } catch { data = null; }
		}
		return { data, status: response.error ? "error" : response.status };
	},

	async extractPaperIntakePdfText(bytes) {
		if (typeof this.paperIntakePdfText === "function") return await this.paperIntakePdfText(bytes);
		const pdfjs = await __recto_runtime.obsidian.loadPdfJs();
		const doc = await pdfjs.getDocument({ data: bytes.slice() }).promise;
		try {
			const pages = doc.numPages;
			const parts = [];
			let firstPage = [];
			for (let index = 1; index <= Math.min(6, pages); index++) {
				const page = await doc.getPage(index);
				const content = await page.getTextContent();
				if (index === 1) firstPage = content.items;
				parts.push(content.items.map(item => item && item.str || "").join(" "));
			}
			// T107：拖入的 PDF 还要文件自带信息与第 1 页大字题名。取不到就留空，不影响正文核对。
			let info = {};
			try {
				const meta = await doc.getMetadata();
				const raw = meta && meta.info || {};
				let xmp = "";
				try { xmp = meta && meta.metadata && typeof meta.metadata.getAll === "function" ? JSON.stringify(meta.metadata.getAll()).slice(0, 20000) : ""; } catch { xmp = ""; }
				info = { title: String(raw.Title || ""), subject: String(raw.Subject || ""), keywords: String(raw.Keywords || ""), doi: String(raw.doi || raw.DOI || ""), xmp };
			} catch { info = {}; }
			const titleLine = __recto_library_intake.pickPaperIntakeTitleLine(firstPage.map(item => ({
				str: item && item.str, size: item && item.transform ? Math.hypot(item.transform[2], item.transform[3]) : 0,
				x: item && item.transform ? item.transform[4] : 0, y: item && item.transform ? item.transform[5] : 0, width: item && item.width,
			})));
			return { text: parts.join("\n"), head: parts.slice(0, 2).join("\n"), pages, info, titleLine };
		} finally {
			if (typeof doc.destroy === "function") await doc.destroy();
		}
	},

	async resolvePaperIntakeRow(row, options = {}) {
		const signal = options.signal || null;
		const check = () => { if (signal && signal.aborted) throw new Error("任务已取消"); };
		const sources = {};
		const candidates = [];
		const landings = [];
		let isOa = false;
		let landing = "";
		let doi = __recto_library_intake.normalizePaperIntakeDoi(row.doi);
		let arxivId = __recto_library_intake.normalizePaperIntakeArxivId(row.arxivId);
		// T105：不含 DOI 的论文页链接先读页面上的 DOI 与题名；读不到就带着链接进待补，由用户补填 DOI。
		if (row.url && !doi && !arxivId) {
			const page = await this.readPaperIntakeLandingPage(row.url);
			check();
			if (!page.doi && !page.arxivId && __recto_library_intake.paperIntakeWords(page.title).size < 2) {
				return { status: "waiting", reason: "link_unresolved", links: [row.url], metadata: null, fieldSources: null, title: "", doi: "", arxivId: "",
					nearMatch: null, incompleteSources: [], attempts: [], sources: {} };
			}
			doi = page.doi;
			arxivId = page.arxivId;
			row = { ...row, title: page.title };
		}
		let work = null;
		let crossref = null;
		let arxivEntry = null;
		let nearMatch = null;
		let s2Abstract = "";
		const merge = part => {
			for (const candidate of part.candidates || []) __recto_library_intake.addPaperIntakeCandidate(candidates, candidate.url, candidate.source, candidate.version, candidate.note);
			landings.push(...(part.landings || []));
			if (part.isOa) isOa = true;
		};
		if (doi) {
			const result = await this.paperIntakeJson(`https://api.openalex.org/works/doi:${encodeURIComponent(doi)}`, {}, signal);
			sources.openalex = result.status;
			work = result.data;
		} else if (!arxivId && row.title) {
			const result = await this.paperIntakeJson(`https://api.openalex.org/works?per-page=5&search=${encodeURIComponent(row.title)}`, {}, signal);
			sources.openalex = result.status;
			const results = Array.isArray(result.data && result.data.results) ? result.data.results : [];
			work = results.find(item => __recto_library_intake.paperIntakeSimilarity(item && (item.title || item.display_name), row.title) >= 0.9) || null;
			if (!work && results[0] && __recto_library_intake.paperIntakeSimilarity(results[0].title || results[0].display_name, row.title) >= 0.5) {
				nearMatch = { title: String(results[0].title || results[0].display_name || ""), doi: __recto_library_intake.normalizePaperIntakeDoi(results[0].doi) };
			}
		}
		check();
		if (work) {
			const part = __recto_library_intake.collectOpenAlexPaperIntake(work);
			merge(part);
			landing = part.landing;
			doi = doi || part.doi;
			arxivId = arxivId || part.arxivId;
		}
		if (doi.startsWith("10.48550/arxiv.")) {
			arxivId = arxivId || doi.slice("10.48550/arxiv.".length);
		}
		const email = __recto_zotero_intake.PAPER_INTAKE_UNPAYWALL_EMAIL;
		// T107：PDF 已在手（拖入的文件）时只查书目信息，不找全文。
		const metadataOnly = options.metadataOnly === true;
		if (!metadataOnly && doi && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
			const result = await this.paperIntakeJson(`https://api.unpaywall.org/v2/${encodeURIComponent(doi)}?email=${encodeURIComponent(email)}`, {}, signal);
			sources.unpaywall = result.status;
			merge(__recto_library_intake.collectUnpaywallPaperIntake(result.data));
		}
		check();
		if (!metadataOnly && (doi || arxivId)) {
			const id = doi ? `DOI:${doi}` : `ARXIV:${arxivId}`;
			const result = await this.paperIntakeJson(`https://api.semanticscholar.org/graph/v1/paper/${encodeURIComponent(id)}?fields=title,openAccessPdf,externalIds,abstract`, {}, signal);
			sources.semantic_scholar = result.status;
			const part = __recto_library_intake.collectSemanticScholarPaperIntake(result.data);
			merge(part);
			arxivId = arxivId || part.arxivId;
			s2Abstract = result.data && typeof result.data.abstract === "string" ? result.data.abstract : "";
		}
		check();
		if (doi && !doi.startsWith("10.48550/")) {
			const result = await this.paperIntakeJson(`https://api.crossref.org/works/${encodeURIComponent(doi)}`, {}, signal);
			sources.crossref = result.status;
			crossref = result.data && result.data.message || null;
			merge(__recto_library_intake.collectCrossrefPaperIntake(crossref));
		}
		for (const url of __recto_library_intake.paperIntakePublisherRuleUrls(doi, landing)) __recto_library_intake.addPaperIntakeCandidate(candidates, url, "publisher_rule");
		for (const item of landings) __recto_library_intake.addPaperIntakeCandidate(candidates, item.url, "landing_meta", item.version);
		check();
		const arxivTitle = !arxivId && !doi && row.title ? row.title : (!arxivId && work ? work.title : "");
		if (arxivId || arxivTitle) {
			const query = arxivId ? `id_list=${encodeURIComponent(arxivId)}`
				: `max_results=5&search_query=${encodeURIComponent(`ti:"${(String(arxivTitle).match(/[\p{L}\p{N}]+/gu) || []).slice(0, 18).join(" ")}"`)}`;
			let response = await this.paperIntakeFetch(`https://export.arxiv.org/api/query?${query}`, { timeoutMs: 60000 });
			if (response.error || response.status === 429 || response.status >= 500) {
				await __recto_sleep.sleep(3000, signal);
				response = await this.paperIntakeFetch(`https://export.arxiv.org/api/query?${query}`, { timeoutMs: 60000 });
			}
			sources.arxiv = response.error ? "error" : response.status;
			if (response.status === 200) {
				const entries = __recto_library_intake.parseArxivAtomPaperIntake(new TextDecoder("utf-8").decode(response.bytes));
				arxivEntry = arxivId ? entries.find(entry => entry.id === arxivId) || null
					: entries.find(entry => __recto_library_intake.paperIntakeSimilarity(entry.title, arxivTitle) >= 0.9) || null;
				if (arxivEntry) arxivId = arxivEntry.id;
			}
		}
		if (arxivId) __recto_library_intake.addPaperIntakeCandidate(candidates, `https://arxiv.org/pdf/${arxivId}`, "arxiv", "submittedVersion");
		const built = __recto_library_intake.buildPaperIntakeMetadata({ crossref, openalex: work, arxiv: arxivEntry, row: { ...row, arxivId }, doi, arxivId });
		const baseMetadata = row.metadata ? __recto_zotero_metadata.normalizeZoteroItemMetadata(row.metadata) : built && built.metadata;
		// T100-S：摘要尽量补全，取不到就留空；只补缺，不覆盖已核实的元数据。
		const enriched = __recto_library_intake.applyPaperIntakeFieldEnrichment(baseMetadata, { abstracts: [
			{ source: "crossref", text: crossref && crossref.abstract },
			{ source: "arxiv", text: arxivEntry && arxivEntry.summary },
			{ source: "semantic_scholar", text: s2Abstract },
			{ source: "openalex", text: __recto_library_intake.rebuildOpenAlexAbstract(work && work.abstract_inverted_index) },
		] }, row.fieldSources || (row.metadata ? {} : {}));
		const metadata = enriched.metadata;
		const fieldSources = enriched.sources;
		const title = __recto_zotero_metadata.getZoteroMetadataField(metadata, "title") || row.title || "";
		const identityMeta = row.identityMetadata ? __recto_zotero_metadata.normalizeZoteroItemMetadata(row.identityMetadata) : null;
		const creators = (metadata && metadata.creators && metadata.creators.length ? metadata.creators : identityMeta && identityMeta.creators) || [];
		// Semantic Scholar 免密钥时常年 429，而它给的开放全文 OpenAlex / Unpaywall 基本都有——
		// 把它的限流也算「不完整」会让几乎每篇待补都挂一句警告，等于没有警告（真机实测）。
		const incompleteSources = Object.entries(sources)
			.filter(([name, status]) => status === "error" || Number(status) >= 500 || (status === 429 && name !== "semantic_scholar"))
			.map(([name]) => name);
		if (metadataOnly) {
			const found = !!(work || crossref || arxivEntry);
			if (!found) return { status: "waiting", reason: incompleteSources.length ? "network" : "pdf_unidentified", metadata: null, fieldSources: null,
				title: "", doi, arxivId, nearMatch, incompleteSources, attempts: [], sources };
			// 用户亲手填的 DOI/题名不再核对（扫描件没有文字层，核对必然失败）；自动线索必须过正文核对。
			const identity = typeof options.pdfText === "string"
				? __recto_library_intake.checkPaperIntakePdfIdentity({ text: options.pdfText, title, creators }) : { ok: true, arxivStamp: false };
			if (!identity.ok) return { status: "waiting", reason: "pdf_unidentified", metadata: null, fieldSources: null,
				title: "", doi: "", arxivId: "", nearMatch: null, incompleteSources, attempts: [], sources };
			return { status: "ready", metadata, fieldSources, title, edition: identity.arxivStamp ? "author_preprint" : "user_file", sourceUrl: "", sources };
		}
		const queue = __recto_library_intake.rankPaperIntakeCandidates(candidates);
		const attempts = [];
		for (let index = 0; index < queue.length && attempts.length < __recto_library_intake.PAPER_INTAKE_MAX_ATTEMPTS; index++) {
			check();
			const candidate = queue[index];
			const response = await this.paperIntakeFetch(candidate.url, { headers: { Accept: "application/pdf,*/*;q=0.8" }, timeoutMs: 90000 });
			const attempt = { url: candidate.url, source: candidate.source, version: candidate.version, status: response.status };
			if (!response.error && __recto_library_intake.isPaperIntakePdfBytes(response.bytes) && response.bytes.length <= __recto_library_intake.PAPER_INTAKE_MAX_PDF_BYTES) {
				let extracted;
				try { extracted = await this.extractPaperIntakePdfText(response.bytes); }
				catch { attempts.push({ ...attempt, result: "unreadable" }); continue; }
				const identity = __recto_library_intake.checkPaperIntakePdfIdentity({ text: extracted.head || extracted.text, title, creators });
				if (!identity.ok) { attempts.push({ ...attempt, result: identity.reason }); continue; }
				attempts.push({ ...attempt, result: "ok" });
				const edition = candidate.source === "arxiv" || identity.arxivStamp ? "author_preprint"
					: __recto_library_intake.PAPER_INTAKE_EDITIONS[candidate.version] || "repository_or_author_version";
				return { status: "ready", bytes: response.bytes, pages: extracted.pages, metadata, fieldSources, title, edition,
					sourceUrl: candidate.url, pdfSource: candidate.source, authorsChecked: identity.authorsChecked, attempts, sources };
			}
			const text = new TextDecoder("utf-8").decode(response.bytes.subarray(0, 400000));
			const result = __recto_library_intake.classifyPaperIntakeResponse({ status: response.status, headers: response.headers, text, error: response.error, byteLength: response.bytes.length });
			attempts.push({ ...attempt, result });
			if (result === "not_pdf" && !candidate.fromMeta) {
				const found = __recto_library_intake.extractPaperIntakeCitationPdfUrl(text, candidate.url);
				if (found && !queue.some(item => item.url === found)) queue.splice(index + 1, 0, { ...candidate, url: found, fromMeta: true });
			}
		}
		const reason = __recto_library_intake.resolvePaperIntakeReason(attempts, { hasDoi: !!doi || !!arxivId, hadCandidates: queue.length > 0, isOa });
		const links = __recto_zotero_metadata.uniqueStrings([doi && !doi.startsWith("10.48550/") ? `https://doi.org/${doi}` : "", landing,
			...attempts.filter(item => ["bot_check", "access_required", "not_pdf"].includes(item.result)).map(item => item.url)].filter(Boolean)).slice(0, 4);
		return { status: "waiting", reason, links, metadata, fieldSources, title, doi, arxivId, nearMatch, incompleteSources, attempts, sources };
	},

	async readPaperIntakeLandingPage(url) {
		const empty = { doi: "", arxivId: "", title: "" };
		let response;
		try { response = await this.paperIntakeFetch(url, { headers: { Accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.8" }, timeoutMs: 30000 }); }
		catch { return empty; }
		if (!response || response.error || response.status !== 200 || !response.bytes || __recto_library_intake.isPaperIntakePdfBytes(response.bytes)) return empty;
		return __recto_library_intake.extractPaperIntakeLandingIdentity(new TextDecoder("utf-8").decode(response.bytes.subarray(0, 600000)));
	},

	buildPaperIntakePendingItem(row, resolved, now = new Date().toISOString()) {
		const metadata = resolved && resolved.metadata || null;
		const fileTitle = row.kind === "pdf" ? (resolved && resolved.title) || row.fileTitle || row.fileName || "" : "";
		return __recto_zotero_intake.normalizePaperIntakePending([{
			id: row.pendingId || __recto_library_intake.paperIntakeRowKey(row),
			title: __recto_zotero_metadata.getZoteroMetadataField(metadata, "title") || fileTitle || row.title || (resolved && resolved.nearMatch && resolved.nearMatch.title) || row.doi || row.arxivId || row.url,
			...(row.kind === "pdf" && row.localPath ? { localFile: row.localPath } : {}),
			doi: __recto_library_intake.normalizePaperIntakeDoi(row.doi || resolved && resolved.doi),
			arxivId: row.arxivId || resolved && resolved.arxivId || "",
			reason: resolved && resolved.reason || "no_candidates",
			links: resolved && resolved.links || [],
			collectionParts: row.collectionParts || [],
			quickNote: row.quickNote || "",
			metadata,
			incompleteSources: resolved && resolved.incompleteSources || [],
			createdAt: now,
			browserNonce: __recto_runtime.crypto.randomBytes(4).toString("hex"),
			...(row.destination === "zotero" ? { destination: "zotero" } : {}),
			...(resolved && resolved.fieldSources ? { fieldSources: resolved.fieldSources } : {}),
		}])[0];
	},

	async addPapersFromIntake(rows, options = {}) {
		return await this.withOperationContext("addPapersFromIntake", operation => this.addPapersFromIntakeScoped(rows, { ...options, operation }));
	},

	async addPapersFromIntakeScoped(rows, options = {}) {
		const list = (Array.isArray(rows) ? rows : []).filter(Boolean);
		if (!list.length) return null;
		if (!this.getValidatedBaseFolderOrNotice()) return null;
		// T101：要写 Zotero 的批次先确认 Zotero 在运行、数据目录已配置；不满足就整批不动，不写一半。
		const wantsZotero = list.some(row => row.destination === "zotero");
		if (wantsZotero && !String(this.settings.sourceFolder || "").trim()) throw __recto_ui_i18n.createRectoUiError("paperIntake.destinationZoteroHint");
		const zoteroContext = wantsZotero ? await this.getZoteroIntakeContext() : null;
		const operation = this.beginOperation(__recto_ui_i18n.rectoUiText("paperIntake.operation"), { operation: options.operation });
		if (!operation) return null;
		const signal = operation.controller.signal;
		const report = { added: [], duplicates: [], waiting: [], failed: [], cancelled: false };
		const notify = (index, row, state, detail = {}) => {
			if (typeof options.onProgress === "function") options.onProgress({ index, total: list.length, row, state, ...detail });
		};
		const staging = options.fromInbox ? "" : await __recto_runtime.fs.promises.mkdtemp(__recto_runtime.nodePath.join(require("os").tmpdir(), "recto-intake-"));
		const tasks = [];
		const quickNotes = {};
		const zoteroWrites = [];
		// T185：解析（查元数据、下载并核验 PDF）同时做 PAPER_INTAKE_RESOLVE_CONCURRENCY 篇，最多提前
		// PAPER_INTAKE_RESOLVE_AHEAD 篇；判重、写文件、写 Zotero 与建档仍按原顺序一篇一篇来，结果与串行时相同。
		// 循环期间 folderMap 不变（建档在循环之后），所以提前判重与提前解析都安全。
		const earlyDuplicateOf = row => row.kind === "pdf" ? __recto_library_intake.findPaperIntakeFileDuplicate(this.folderMap, row.contentHash)
			: row.doi ? __recto_library_intake.findPaperIntakeDuplicate(this.folderMap, row, null) : "";
		let inFlight = 0;
		const slotWaiters = [];
		const acquireSlot = () => {
			if (inFlight < __recto_library_intake.PAPER_INTAKE_RESOLVE_CONCURRENCY) { inFlight++; return Promise.resolve(); }
			return new Promise(resolve => slotWaiters.push(resolve));
		};
		const releaseSlot = () => { const next = slotWaiters.shift(); if (next) next(); else inFlight--; };
		// 从不 reject：错误带回给按顺序处理的那一步，提前开始的解析在循环提前结束时也不会留下未处理的 rejection。
		const resolveAt = async row => {
			if (earlyDuplicateOf(row)) return {};
			await acquireSlot();
			try {
				if (signal.aborted) return { cancelled: true };
				return { resolved: row.kind === "pdf" ? await this.identifyPaperIntakeFile(row, signal)
					: row.localPath ? { status: "ready", metadata: __recto_zotero_metadata.normalizeZoteroItemMetadata(row.metadata), fieldSources: row.fieldSources || null, edition: row.edition || "", sourceUrl: row.sourceUrl || "" }
					: await this.resolvePaperIntakeRow(row, { signal }) };
			} catch (error) {
				return { error };
			} finally {
				releaseSlot();
			}
		};
		const started = new Map();
		try {
			for (let index = 0; index < list.length; index++) {
				this.throwIfUnloaded(operation);
				if (signal.aborted) { report.cancelled = true; break; }
				let row = list[index];
				const early = earlyDuplicateOf(row);
				if (early) { report.duplicates.push({ row, recordId: early }); notify(index, row, "duplicate"); continue; }
				for (let ahead = index; ahead < Math.min(list.length, index + __recto_library_intake.PAPER_INTAKE_RESOLVE_AHEAD); ahead++) {
					if (!started.has(ahead)) started.set(ahead, resolveAt(list[ahead]));
				}
				notify(index, row, "resolving");
				const outcome = await started.get(index);
				started.delete(index);
				if (outcome.cancelled || (outcome.error && __recto_diagnostics.isCancellationError(outcome.error, signal))) { report.cancelled = true; break; }
				if (outcome.error) {
					report.failed.push({ row, error: __recto_diagnostics.getSanitizedErrorMessage(outcome.error) });
					notify(index, row, "failed");
					continue;
				}
				const resolved = outcome.resolved;
				// 认出来以后用查到的 DOI 与题名去重、起记录号，和粘贴 DOI 加入的同一篇得到同样的结果。
				if (row.kind === "pdf" && resolved.status === "ready") {
					row = { ...row, doi: __recto_zotero_metadata.getZoteroMetadataField(resolved.metadata, "DOI") || "", title: __recto_zotero_metadata.getZoteroMetadataField(resolved.metadata, "title") || row.title };
				}
				// 同一批里前面已经认出的同一篇：记下它的记录号（T184 要把这一条的分类也加给它）。
				const batchTwin = tasks.find(task => __recto_library_intake.findPaperIntakeDuplicate({ [task.recordId]: { stem: "x", zoteroTitle: task.zoteroTitle, zoteroMetadata: task.zoteroMetadata } }, row, resolved.metadata));
				const duplicate = __recto_library_intake.findPaperIntakeDuplicate(this.folderMap, row, resolved.metadata) || (batchTwin ? batchTwin.recordId : "");
				if (duplicate) { report.duplicates.push({ row, recordId: duplicate }); notify(index, row, "duplicate"); continue; }
				if (resolved.status !== "ready") {
					const item = this.buildPaperIntakePendingItem(row, resolved);
					report.waiting.push(item);
					notify(index, row, "waiting", { reason: item.reason });
					continue;
				}
				const recordId = __recto_library_intake.createPaperIntakeRecordId(row, __recto_runtime.crypto.randomBytes(4).toString("hex"));
				const title = __recto_zotero_metadata.getZoteroMetadataField(resolved.metadata, "title") || row.title || recordId;
				const fileName = `${__recto_utils.sanitizeStem(__recto_hub_model.stripHubTitleMarkup(title)) || recordId}.pdf`;
				let filePath = row.localPath;
				if (!filePath) {
					filePath = __recto_runtime.nodePath.join(staging, `${recordId}.pdf`);
					await __recto_runtime.fs.promises.writeFile(filePath, Buffer.from(resolved.bytes));
				}
				if (row.destination === "zotero") {
					try {
						const written = await this.addPaperToZotero(zoteroContext, { metadata: resolved.metadata, title, doi: row.doi, pdfPath: filePath, fileName,
							collectionParts: row.collectionParts || options.collectionParts || [], quickNote: row.quickNote, sourceUrl: resolved.sourceUrl || "" });
						zoteroWrites.push({ row, ...written, title, edition: resolved.edition || "", sourceUrl: resolved.sourceUrl || "", metadata: resolved.metadata, fieldSources: resolved.fieldSources });
						notify(index, row, "ready", { title });
					} catch (error) {
						if (error && error.rectoUiKey) throw error;
						report.failed.push({ row, error: __recto_diagnostics.getSanitizedErrorMessage(error) });
						const item = this.buildPaperIntakePendingItem(row, { ...resolved, reason: "zotero_write_failed" });
						report.waiting.push(item);
						notify(index, row, "waiting", { reason: item.reason });
					}
					continue;
				}
				const contentHash = await __recto_net_http.hashFileSha256(filePath);
				tasks.push({
					...__recto_library_intake.buildLocalPaperImportTask({ recordId, path: filePath, fileName, metadata: resolved.metadata, title,
						collectionParts: row.collectionParts || options.collectionParts || [], contentHash }),
					paperIntakeEdition: resolved.edition || "", paperIntakeSourceUrl: resolved.sourceUrl || "",
					...(resolved.fieldSources && Object.keys(resolved.fieldSources).length ? { paperIntakeFieldSources: resolved.fieldSources } : {}),
				});
				quickNotes[recordId] = { notes: typeof row.quickNote === "string" ? row.quickNote : "", noteKey: "recto-intake" };
				report.added.push({ row, recordId, title, edition: resolved.edition || "" });
				notify(index, row, "ready", { title });
			}
			if (tasks.length) {
				this.throwIfUnloaded(operation);
				await this.commitZoteroImportTasks(tasks, {
					operation, quickNotesByAttachment: quickNotes, skipConfirm: true, quiet: true, manageOperation: false,
				});
				// 本地论文没有 Zotero 原件可供自动修复：复制没成功的直接撤回建档，回到待补队列重试。
				const failedIds = tasks.map(task => task.recordId)
					.filter(id => !this.folderMap[id] || this.folderMap[id].zoteroPdfImportPending || !this.folderMap[id].localPdfPath);
				if (failedIds.length) {
					const nextMap = { ...this.folderMap };
					for (const id of failedIds) delete nextMap[id];
					this.folderMap = nextMap;
					this.convertedFolders = (this.convertedFolders || []).filter(id => !failedIds.includes(id));
					for (const entry of report.added.filter(item => failedIds.includes(item.recordId))) {
						report.failed.push({ row: entry.row, error: "write" });
						report.waiting.push(this.buildPaperIntakePendingItem(entry.row, { reason: "unreadable", metadata: null }));
					}
					report.added = report.added.filter(item => !failedIds.includes(item.recordId));
				}
			}
			if (zoteroWrites.length) {
				// 用 Recto 原有的 Zotero 导入建档：与「一键导入」得到的论文对象完全一样，速记从 Extra 块初始化。
				this.throwIfUnloaded(operation);
				const wanted = new Set(zoteroWrites.map(item => item.attachmentKey));
				// T132：用户亲手再加一次之前删掉的 Zotero 论文，就把它放回同步范围。
				const removed = __recto_zotero_metadata.normalizeRemovedZoteroPapers(this.settings.removedZoteroPapers);
				if ([...wanted].some(key => removed[key])) {
					for (const key of wanted) delete removed[key];
					this.settings.removedZoteroPapers = removed;
				}
				const plan = await this.getPdfScanPlan({ requireMetadata: true, quiet: true, signal, operation });
				const zoteroTasks = [...plan.tasks, ...plan.ambiguousGroups.flatMap(group => group.files)]
					.filter(task => wanted.has(task.recordId) && !this.folderMap[task.recordId]);
				if (zoteroTasks.length) {
					await this.commitZoteroImportTasks(zoteroTasks, {
						operation, quickNotesByAttachment: plan.quickNotesByAttachment, skipConfirm: true, quiet: true, manageOperation: false,
					});
				}
				for (const written of zoteroWrites) {
					const info = this.folderMap[written.attachmentKey];
					if (info && info.localPdfPath && !info.zoteroPdfImportPending) {
						this.folderMap[written.attachmentKey] = { ...info, ...(written.edition ? { paperIntakeEdition: written.edition } : {}),
							...(written.sourceUrl ? { paperIntakeSourceUrl: written.sourceUrl } : {}) };
						report.added.push({ row: written.row, recordId: written.attachmentKey, title: written.title, edition: written.edition, zotero: true, reused: written.reused });
					} else {
						// Zotero 里已经有了：留在待补，重试时会认出 Zotero 里的这一篇直接导入，不会重复写。
						report.failed.push({ row: written.row, error: "import" });
						report.waiting.push(this.buildPaperIntakePendingItem(written.row, { reason: "zotero_write_failed", metadata: written.metadata, fieldSources: written.fieldSources }));
					}
				}
			}
			await this.cleanupPaperIntakeStagedFiles(report);
			const keyOf = row => row.pendingId || __recto_library_intake.paperIntakeRowKey(row);
			const addedKeys = new Set(report.added.map(item => keyOf(item.row)));
			const duplicateKeys = new Set(report.duplicates.map(item => keyOf(item.row)));
			const waitingById = new Map(report.waiting.map(item => [item.id, item]));
			const kept = this.getPaperIntakePending().filter(item => !addedKeys.has(item.id) && !duplicateKeys.has(item.id) && !waitingById.has(item.id)
				&& !(options.removePendingIds || []).includes(item.id));
			this.settings.paperIntakePending = __recto_zotero_intake.normalizePaperIntakePending([...report.waiting, ...kept]);
			await this.save();
			try { await this.writePaperJsonlIndex({ operation }); } catch { /* 投影失败由下次刷新补齐 */ }
			return report;
		} finally {
			if (staging) await __recto_runtime.fs.promises.rm(staging, { recursive: true, force: true }).catch(() => {});
			this.finishOperation(operation);
			this.safeRefreshHubViews();
			this.notifyPaperIntakeChanged();
		}
	},

	async retryPaperIntakePending(ids = null, options = {}) {
		const wanted = ids ? new Set(ids) : null;
		const rows = this.getPaperIntakePending().filter(item => !wanted || wanted.has(item.id)).map(item => {
			if (item.localFile) return this.buildPaperIntakeFileRow(item);
			const url = !item.doi && !item.arxivId && /^https?:\/\//i.test(item.title) ? item.title : "";
			return {
				pendingId: item.id,
				fieldSources: item.fieldSources,
				destination: item.destination,
				kind: item.doi ? "doi" : item.arxivId ? "arxiv" : url ? "url" : "title",
				doi: item.doi, arxivId: item.arxivId, title: item.doi || item.arxivId || url ? "" : item.title, raw: item.title,
				...(url ? { url } : {}),
				collectionParts: item.collectionParts, quickNote: item.quickNote, metadata: item.metadata,
			};
		});
		return await this.addPapersFromIntake(rows, options);
	},

	// T105：待补条目原地改题名或填 DOI 后重查。沿用原条目的编号，找到就移出待补，找不到就原位更新。
	async editPaperIntakePending(id, text) {
		const item = this.getPaperIntakePending().find(entry => entry.id === id);
		const [row] = __recto_library_intake.parsePaperIntakeInput(text);
		if (!item || !row) return null;
		// T107：拖入的 PDF 填了 DOI/题名，就按用户给的线索查书目，PDF 仍用手上这一份。
		if (item.localFile) {
			return await this.addPapersFromIntake([{ ...this.buildPaperIntakeFileRow(item), userHint: true,
				doi: row.doi || "", arxivId: row.arxivId || "", title: row.doi || row.arxivId ? "" : row.title || "" }], { fromInbox: true });
		}
		return await this.addPapersFromIntake([{ ...row, pendingId: item.id, destination: item.destination,
			collectionParts: item.collectionParts, quickNote: item.quickNote }]);
	},

	// 待补论文的手动补件：用户在浏览器下载后直接选文件。核验不过时问一次——那是用户自己挑的文件，
	// 扫描件没有文字层也可能是对的，不能一律拒绝；但也不能不吭声就收下。
	async attachPaperIntakePdf(id) {
		const item = this.getPaperIntakePending().find(entry => entry.id === id);
		if (!item) return null;
		const [file] = await this.pickExternalPdfFiles();
		if (!file) return null;
		const bytes = new Uint8Array(await __recto_runtime.fs.promises.readFile(file.path));
		if (!__recto_library_intake.isPaperIntakePdfBytes(bytes)) {
			__recto_ui_i18n.showRectoNotice(__recto_ui_i18n.rectoUiText("paperIntake.notPdf"), { tone: "attention" });
			return null;
		}
		// T128：只有链接的待补没有题名可核对，选来的 PDF 按「拖入 PDF」那条路认（文件自带信息、前两页 DOI、首页题名）；
		// 认出就入库，认不出变成可「按文件加入」的待补。处理过后原来那条链接待补删掉，不留两条。
		if (item.reason === "link_unresolved" && !__recto_library_intake.normalizePaperIntakeDoi(item.doi) && !item.arxivId) {
			const report = await this.addPaperIntakeFiles([{ name: file.name, bytes }], { collectionParts: item.collectionParts, destination: item.destination });
			if (report && (report.added.length || report.duplicates.length || report.waiting.length)) await this.removePaperIntakePending([item.id]);
			return report;
		}
		const metadata = item.metadata || (__recto_library_intake.buildPaperIntakeMetadata({ row: item }) || {}).metadata || null;
		const title = __recto_zotero_metadata.getZoteroMetadataField(metadata, "title") || item.title;
		let identity = { ok: false };
		try {
			const extracted = await this.extractPaperIntakePdfText(bytes);
			identity = __recto_library_intake.checkPaperIntakePdfIdentity({ text: extracted.head || extracted.text, title, creators: metadata && metadata.creators || [] });
		} catch { identity = { ok: false }; }
		if (!identity.ok) {
			const choice = await this.openDecision({
				title: __recto_ui_i18n.rectoUiText("paperIntake.mismatchTitle"),
				intro: __recto_ui_i18n.rectoUiText("paperIntake.mismatchIntro", { title, file: file.name }),
				actions: [
					{ label: __recto_ui_i18n.rectoUiText("dialog.cancel"), value: "cancel", defaultFocus: true },
					{ label: __recto_ui_i18n.rectoUiText("paperIntake.useAnyway"), value: "use" },
				],
			});
			if (choice !== "use") return null;
		}
		return await this.addPapersFromIntake([{
			pendingId: item.id, destination: item.destination, kind: "file", doi: item.doi, arxivId: item.arxivId, title, raw: item.title, metadata,
			collectionParts: item.collectionParts, quickNote: item.quickNote, localPath: file.path, fieldSources: item.fieldSources,
			edition: identity.arxivStamp ? "author_preprint" : "manual_download", sourceUrl: "",
		}], { fromInbox: true });
	},

	async removePaperIntakePending(ids) {
		const drop = new Set(ids || []);
		const staged = this.getPaperIntakePending().filter(item => drop.has(item.id) && item.localFile).map(item => item.localFile);
		this.settings.paperIntakePending = this.getPaperIntakePending().filter(item => !drop.has(item.id));
		await this.save();
		for (const file of staged) await this.removePaperIntakeStagedFile(file);
		this.notifyPaperIntakeChanged();
	},

	// ── T107 拖入 PDF ─────────────────────────────────────────────
	// 文件先复制进插件目录 intake-files/（原文件不动），认出来并入库后删掉这份暂存；
	// 认不出就留着给待补条目用，重试与「按文件加入」都不需要再找原文件。
	getPaperIntakeFileStore() {
		return __recto_runtime.nodePath.join(this.getPluginDirectoryPath(), "intake-files");
	},

	isPaperIntakeStagedFile(filePath) {
		const store = __recto_runtime.nodePath.resolve(this.getPaperIntakeFileStore());
		return !!filePath && __recto_runtime.nodePath.resolve(__recto_runtime.nodePath.dirname(String(filePath))) === store;
	},

	async removePaperIntakeStagedFile(filePath) {
		if (!this.isPaperIntakeStagedFile(filePath)) return;
		if (this.getPaperIntakePending().some(item => item.localFile && __recto_runtime.nodePath.resolve(item.localFile) === __recto_runtime.nodePath.resolve(filePath))) return;
		try { await __recto_runtime.fs.promises.unlink(filePath); } catch { /* 已不在或被占用 */ }
	},

	async cleanupPaperIntakeStagedFiles(report) {
		const done = [...report.added.filter(item => {
			const info = this.folderMap[item.recordId];
			return info && info.localPdfPath && !info.zoteroPdfImportPending;
		}), ...report.duplicates].map(item => item.row).filter(row => row && row.kind === "pdf" && row.localPath);
		for (const row of done) {
			if (!this.isPaperIntakeStagedFile(row.localPath)) continue;
			try { await __recto_runtime.fs.promises.unlink(row.localPath); } catch { /* 已不在或被占用 */ }
		}
	},

	buildPaperIntakeFileRow(item) {
		return { kind: "pdf", pendingId: item.id, localPath: item.localFile, fileTitle: item.title, fileName: __recto_runtime.nodePath.basename(item.localFile),
			destination: item.destination, collectionParts: item.collectionParts, quickNote: item.quickNote, title: "", doi: "", arxivId: "" };
	},

	// files：[{ name, bytes }] 或 [{ name, path }]。返回 addPapersFromIntake 的报告，另带 notPdf（跳过的文件名）。
	async addPaperIntakeFiles(files, options = {}) {
		const store = this.getPaperIntakeFileStore();
		const rows = [];
		const notPdf = [];
		for (const file of files || []) {
			let bytes = file.bytes || null;
			try { if (!bytes && file.path) bytes = new Uint8Array(await __recto_runtime.fs.promises.readFile(file.path)); } catch { bytes = null; }
			if (!bytes || !__recto_library_intake.isPaperIntakePdfBytes(bytes) || bytes.length > __recto_library_intake.PAPER_INTAKE_MAX_PDF_BYTES) { notPdf.push(String(file.name || "")); continue; }
			const contentHash = __recto_runtime.crypto.createHash("sha256").update(bytes).digest("hex");
			if (rows.some(row => row.contentHash === contentHash)) continue;
			await __recto_runtime.fs.promises.mkdir(store, { recursive: true });
			const localPath = __recto_runtime.nodePath.join(store, `${contentHash.slice(0, 16)}.pdf`);
			if (!__recto_runtime.fs.existsSync(localPath)) await __recto_runtime.fs.promises.writeFile(localPath, Buffer.from(bytes));
			rows.push({ kind: "pdf", pendingId: `file:${contentHash.slice(0, 16)}`, localPath, contentHash, fileName: String(file.name || ""),
				title: "", doi: "", arxivId: "", collectionParts: options.collectionParts || [], destination: options.destination || "local" });
		}
		if (typeof options.onRows === "function") options.onRows(rows);
		if (!rows.length) return { added: [], duplicates: [], waiting: [], failed: [], notPdf, rows };
		const report = await this.addPapersFromIntake(rows, { fromInbox: true, onProgress: options.onProgress });
		return report ? { ...report, notPdf, rows } : null;
	},

	// 「按文件加入」：认不出也照样入库，题名用第 1 页大字或文件名，书目信息以后再补。
	async addPaperIntakeFileAsIs(id) {
		const item = this.getPaperIntakePending().find(entry => entry.id === id);
		if (!item || !item.localFile || !__recto_runtime.fs.existsSync(item.localFile)) return null;
		return await this.addPapersFromIntake([{ ...this.buildPaperIntakeFileRow(item), asFile: true }], { fromInbox: true });
	},

	// T128：扩展从论文页读到的身份 → 书目信息。先按 DOI（没有 DOI 才按题名）查数据库；查不到就用页面自己的题名与作者，
	// 之后照样过 PDF 正文核对（题名不足 4 个词又没有作者时核对不会通过）。网络不通返回 network，留待下一轮。
	async resolvePaperIntakePageIdentity(page) {
		const doi = __recto_library_intake.normalizePaperIntakeDoi(page && page.doi);
		const title = String(page && page.title || "").replace(/\s+/g, " ").trim();
		if (!doi && __recto_library_intake.paperIntakeWords(title).size < 2) return { status: "unknown" };
		const resolved = await this.resolvePaperIntakeRow({ doi, arxivId: "", title: doi ? "" : title }, { metadataOnly: true });
		if (resolved.status === "ready" && resolved.metadata) return { status: "ready", metadata: resolved.metadata, fieldSources: resolved.fieldSources || null };
		if (resolved.reason === "network") return { status: "network" };
		const built = title ? __recto_library_intake.buildPaperIntakeMetadata({ row: { title, doi } }) : null;
		if (!built) return { status: "unknown" };
		const creators = (page.authors || []).map(__recto_library_intake.splitPaperIntakePersonName).filter(Boolean);
		return { status: "ready", metadata: __recto_zotero_metadata.normalizeZoteroItemMetadata({ ...built.metadata, creators }), fieldSources: null };
	},

	async identifyPaperIntakeFile(row, signal = null) {
		let bytes;
		try { bytes = new Uint8Array(await __recto_runtime.fs.promises.readFile(row.localPath)); }
		catch { return { status: "waiting", reason: "unreadable", metadata: null, title: row.fileTitle || "" }; }
		if (row.asFile) {
			const built = __recto_library_intake.buildPaperIntakeMetadata({ row: { title: row.fileTitle || __recto_library_intake.guessPaperIntakeFileTitle({ fileName: row.fileName }) } });
			return { status: "ready", metadata: built && built.metadata || null, fieldSources: null, edition: "user_file", sourceUrl: "" };
		}
		let extracted = { text: "", head: "", info: {}, titleLine: "" };
		try { extracted = await this.extractPaperIntakePdfText(bytes); } catch { /* 无文字层或文件损坏：只能靠用户填的线索 */ }
		const head = extracted.head || extracted.text || "";
		const hint = row.userHint ? [{ kind: row.doi ? "doi" : row.arxivId ? "arxiv" : "title", doi: row.doi || "", arxivId: row.arxivId || "", title: row.title || "" }] : null;
		const hints = hint || __recto_library_intake.collectPaperIntakeFileHints({ info: extracted.info, head, titleLine: extracted.titleLine });
		let reason = "pdf_unidentified";
		for (const item of hints) {
			if (signal && signal.aborted) throw new Error("任务已取消");
			const resolved = await this.resolvePaperIntakeRow({ ...item, collectionParts: row.collectionParts }, { signal, metadataOnly: true, pdfText: hint ? null : head });
			if (resolved.status === "ready") return resolved;
			if (resolved.reason === "network") reason = "network";
		}
		return { status: "waiting", reason, metadata: null, title: row.fileTitle || __recto_library_intake.guessPaperIntakeFileTitle({ ...extracted, fileName: row.fileName }) };
	},

	onPaperIntakeChanged(listener) {
		if (!this.paperIntakeListeners) this.paperIntakeListeners = new Set();
		this.paperIntakeListeners.add(listener);
		return () => this.paperIntakeListeners.delete(listener);
	},

	notifyPaperIntakeChanged() {
		for (const listener of this.paperIntakeListeners || []) {
			try { listener(); } catch { /* 视图已关闭 */ }
		}
		if (this.isPaperIntakeAgentEnabled()) void this.writePaperIntakeAgentContext().catch(() => {});
	},

	getPaperIntakeInboxFolder() {
		const folder = String(this.settings && this.settings.paperIntakeInboxFolder || "").trim();
		return folder ? __recto_utils.normalizeZoteroLocalPath(folder) : "";
	},

	// T104：浏览器默认下载位置的常见两处。只用来找带本次任务号的文件，不读其他内容。
	// T125：再加上浏览器扩展本次会话报来的文件夹（acceptPaperIntakeInboxReport 记下的线索）。
	getPaperIntakeInboxCandidates() {
		const dirs = [];
		try {
			const remote = typeof window !== "undefined" && window.require ? window.require("electron").remote : null;
			for (const name of ["downloads", "desktop"]) {
				try { if (remote && remote.app) dirs.push(remote.app.getPath(name)); } catch { /* 该位置不可用 */ }
			}
		} catch { /* 非 Electron 环境 */ }
		const home = require("os").homedir();
		dirs.push(__recto_runtime.nodePath.join(home, "Downloads"), __recto_runtime.nodePath.join(home, "Desktop"));
		const seen = new Set();
		const hints = this.paperIntakeInboxHints || [];
		return [...hints, ...dirs.filter(Boolean).map(dir => __recto_runtime.nodePath.join(dir, "Recto"))].filter(dir => {
			const key = dir.toLowerCase();
			if (seen.has(key)) return false;
			seen.add(key);
			return true;
		});
	},

	// 只有出现待补论文任务号文件的位置才采用（不猜）。T125：已配置的文件夹里有本批文件就不动；
	// 没有、而别处有，说明浏览器换了下载位置，自动改过去并提示。
	// options.since：只认这个时刻之后出现的文件（取件中用本次开始时间：旧文件夹里以前留下的同号文件不算本批）；
	// options.trustCandidates：扩展刚亲眼看到文件存进去的文件夹，当前文件夹里有旧文件也照样切换。
	async detectPaperIntakeInbox(candidates = this.getPaperIntakeInboxCandidates(), options = {}) {
		const tokens = new Set(this.getPaperIntakePending().map(item => __recto_library_intake.paperIntakeBrowserToken(item.id, item.browserNonce)));
		if (!tokens.size) return "";
		const since = Number(options.since) || 0;
		const hasTaskFile = async dir => {
			let names;
			try { names = await __recto_runtime.fs.promises.readdir(dir); } catch { return false; }
			for (const name of names) {
				const file = __recto_library_intake.parsePaperIntakeBrowserFile(name);
				if (!file || !tokens.has(file.token)) continue;
				if (!since) return true;
				try { if ((await __recto_runtime.fs.promises.stat(__recto_runtime.nodePath.join(dir, name))).mtimeMs >= since) return true; } catch { /* 刚被移走 */ }
			}
			return false;
		};
		const current = this.getPaperIntakeInboxFolder();
		const currentKey = current ? __recto_runtime.nodePath.resolve(current).toLowerCase() : "";
		if (current && !options.trustCandidates && await hasTaskFile(current)) return "";
		for (const dir of candidates) {
			if (!dir || __recto_runtime.nodePath.resolve(dir).toLowerCase() === currentKey) continue;
			if (!await hasTaskFile(dir)) continue;
			this.settings.paperIntakeInboxFolder = dir;
			await this.save();
			__recto_ui_i18n.showRectoNotice(__recto_ui_i18n.rectoUiText(current ? "paperIntake.inboxSwitched" : "paperIntake.inboxAutoSet", { folder: dir }), { tone: "success" });
			return dir;
		}
		return "";
	},

	// T125：浏览器扩展经 obsidian://recto-intake?inbox=… 报来的文件夹。链接任何网页都能构造，所以只当线索：
	// 必须是本机绝对路径、名为 Recto（扩展固定存到 下载目录/Recto），且里面有待补论文的任务号文件才采用。
	// 拒绝网络路径（\\server\share），避免读目录时向外发起 SMB 认证。
	async acceptPaperIntakeInboxReport(raw) {
		const dir = String(raw || "").trim().replace(/[\\/]+$/, "");
		if (!dir || dir.length > 1024 || !__recto_runtime.nodePath.isAbsolute(dir) || /^[\\/]{2}/.test(dir)) return "";
		if (__recto_runtime.nodePath.basename(dir).toLowerCase() !== "recto") return "";
		if (!this.paperIntakeInboxHints) this.paperIntakeInboxHints = [];
		if (!this.paperIntakeInboxHints.some(hint => hint.toLowerCase() === dir.toLowerCase())) this.paperIntakeInboxHints = [...this.paperIntakeInboxHints, dir].slice(-5);
		const found = await this.detectPaperIntakeInbox([dir], { trustCandidates: true });
		if (found || this.getPaperIntakeInboxFolder()) await this.checkPaperIntakeInbox({ quiet: true });
		return found;
	},

	getPaperIntakeDefaultDownloads() {
		let downloads = "";
		try {
			const remote = typeof window !== "undefined" && window.require ? window.require("electron").remote : null;
			downloads = remote && remote.app ? remote.app.getPath("downloads") : "";
		} catch { downloads = ""; }
		if (!downloads) downloads = __recto_runtime.nodePath.join(require("os").homedir(), "Downloads");
		return downloads;
	},

	// T100-S：取件用的浏览器。「Microsoft Edge」在 Windows 上走 microsoft-edge: 协议，不受系统默认浏览器影响；
	// 「指定程序」直接把链接交给用户选的浏览器程序。
	openPaperIntakeBrowserUrl(url) {
		const target = String(url || "");
		if (!/^https?:\/\//i.test(target)) throw new Error(__recto_ui_i18n.rectoUiText("paperIntake.failed"));
		const mode = this.settings && this.settings.paperIntakeBrowser;
		const platform = this.paperIntakePlatform || process.platform;
		const spawn = typeof this.paperIntakeSpawn === "function" ? this.paperIntakeSpawn
			: (command, args) => require("child_process").spawn(command, args, { detached: true, stdio: "ignore" }).unref();
		if (mode === "edge" && platform === "win32") {
			const shell = typeof window !== "undefined" && window.require ? window.require("electron").shell : null;
			if (shell && typeof shell.openExternal === "function") { void shell.openExternal(`microsoft-edge:${target}`); return true; }
		}
		// macOS 没有 microsoft-edge: 协议；用系统的 open -a 指定应用打开。
		if (mode === "edge" && platform === "darwin") { spawn("open", ["-a", "Microsoft Edge", target]); return true; }
		if (mode === "custom") {
			const program = String(this.settings.paperIntakeBrowserPath || "").trim();
			const kind = __recto_library_intake.describePaperIntakeBrowserProgram(program, platform);
			if (!kind) throw new Error(__recto_ui_i18n.rectoUiText("settings.paperIntakeBrowserPathInvalid"));
			// macOS 的浏览器是 .app 文件夹，不是可执行文件，要交给 open -a。
			if (kind === "app") spawn("open", ["-a", program, target]);
			else spawn(program, [target]);
			return true;
		}
		return this.openExternalUrl(target);
	},

	// T100-R：在用户的默认浏览器里逐篇打开待补论文（带 #recto-intake 标记），由浏览器扩展用用户自己的
	// 登录把 PDF 存进 下载目录/Recto；收件箱随后按任务号把它加入。Recto 与扩展之间不开端口、不直接通信。
	async fetchPaperIntakeInBrowser(ids = null, options = {}) {
		const wanted = ids ? new Set(ids) : null;
		const candidates = () => this.getPaperIntakePending().filter(item => (!wanted || wanted.has(item.id)) && __recto_library_intake.buildPaperIntakeBrowserUrl(item));
		if (!candidates().length) {
			__recto_ui_i18n.showRectoNotice(__recto_ui_i18n.rectoUiText("paperIntake.browserNothing"), { tone: "attention" });
			return { opened: 0 };
		}
		// T104：中转文件夹没设置时不再先弹选择框。取件开始后由 detectPaperIntakeInbox 按任务号去「下载」「桌面」
		// 下的 Recto 文件夹里找，见到本次任务的文件才采用那个位置——仍然不猜（T100-S：Edge 曾存到桌面）。
		// 旧条目补随机数：之后这一篇的任务号不再与历史请求重合。
		const missingNonce = this.getPaperIntakePending().filter(item => !item.browserNonce);
		if (missingNonce.length) {
			this.settings.paperIntakePending = this.getPaperIntakePending().map(item => item.browserNonce ? item : { ...item, browserNonce: __recto_runtime.crypto.randomBytes(4).toString("hex") });
			await this.save();
		}
		// T125：用户从插件目录加载的扩展随插件升级刷新文件（浏览器下次启动时载入新版）。
		const extensionDir = this.getRectoCompanionPath("recto-browser-extension");
		if (extensionDir && __recto_runtime.fs.existsSync(extensionDir)) {
			this.getPaperIntakeExtensionFolder();
			if (!(await this.remindPaperIntakeExtensionReload(options))) return { opened: 0, remaining: candidates().length };
		}
		const items = candidates();
		const batch = items.slice(0, __recto_library_intake.PAPER_INTAKE_BROWSER_BATCH);
		this.paperIntakeBrowserWatch = { at: Date.now(), tokens: new Set(batch.map(item => __recto_library_intake.paperIntakeBrowserToken(item.id, item.browserNonce))), seen: false, warned: false };
		this.paperIntakeInboxFastUntil = Date.now() + 20 * 60 * 1000;
		__recto_ui_i18n.showRectoNotice(__recto_ui_i18n.rectoUiText("paperIntake.browserStarted", { count: batch.length, rest: items.length - batch.length }), { tone: "attention" });
		this.notifyPaperIntakeChanged();
		const open = typeof options.open === "function" ? options.open : url => this.openPaperIntakeBrowserUrl(url);
		const wait = typeof options.wait === "function" ? options.wait : ms => __recto_sleep.sleep(ms);
		let opened = 0;
		for (const item of batch) {
			if (this.isUnloading) break;
			if (opened) await wait(__recto_library_intake.PAPER_INTAKE_BROWSER_GAP_MS);
			try { open(__recto_library_intake.buildPaperIntakeBrowserUrl(item)); opened++; }
			catch (error) { __recto_ui_i18n.showRectoNotice(__recto_diagnostics.getUserFacingErrorMessage(error, __recto_ui_i18n.rectoUiText("paperIntake.failed")), { tone: "error" }); break; }
		}
		return { opened, remaining: items.length - opened };
	},

	// T183：浏览器缓存扩展后台脚本，扩展文件升级后要用户到扩展页手动「重新加载」一次。内置版本比上次提醒过的新时
	// 只提醒一次：用户点的取件先弹窗，等重新加载完再打开标签页；Agent 触发的取件（无人值守）只出通知、不拦。
	// 返回 false 表示用户选了取消，本次不打开。
	async remindPaperIntakeExtensionReload(options = {}) {
		const files = __recto_zotero_intake.RECTO_COMPANIONS["recto-browser-extension"] || {};
		const embedded = __recto_library_intake.readRectoCompanionManifestVersion(files["manifest.json"]);
		const noticed = String(this.settings.paperIntakeExtensionNoticedVersion || "");
		const previousDisk = (this.rectoCompanionPriorVersions || {})["recto-browser-extension"] || "";
		if (!embedded || noticed === embedded) return true;
		const due = __recto_library_intake.paperIntakeExtensionReloadDue({ embedded, previousDisk, noticed });
		this.settings.paperIntakeExtensionNoticedVersion = embedded;
		await this.save();
		if (!due) return true;
		if (options.unattended) {
			__recto_ui_i18n.showRectoNotice(__recto_ui_i18n.rectoUiText("paperIntake.extensionReloadNotice", { version: embedded }), { tone: "attention" });
			return true;
		}
		const ask = typeof options.decide === "function" ? options.decide : decision => this.openDecision(decision);
		return (await ask({
			title: __recto_ui_i18n.rectoUiText("paperIntake.extensionReloadTitle"),
			intro: __recto_ui_i18n.rectoUiText("paperIntake.extensionReloadIntro", { version: embedded }),
			details: [__recto_ui_i18n.rectoUiText("paperIntake.extensionReloadEdge"), __recto_ui_i18n.rectoUiText("paperIntake.extensionReloadChrome")],
			note: __recto_ui_i18n.rectoUiText("paperIntake.extensionReloadNote"),
			actions: [
				{ label: __recto_ui_i18n.rectoUiText("dialog.cancel"), value: false },
				{ label: __recto_ui_i18n.rectoUiText("paperIntake.extensionReloadContinue"), value: true, cta: true },
			],
		})) === true;
	},

	// 收件箱只在用户指定目录后启用；只读该目录第一层、只复制不移动，配不准的不猜。
	async checkPaperIntakeInbox(options = {}) {
		const folder = this.getPaperIntakeInboxFolder();
		const pending = this.getPaperIntakePending();
		if (!folder || !pending.length) return { skipped: true, reason: folder ? "no-pending" : "no-inbox" };
		if (this.activeOperation || this.paperIntakeInboxRunning) return { skipped: true, reason: "busy" };
		this.paperIntakeInboxRunning = true;
		try {
			let entries;
			try { entries = await __recto_runtime.fs.promises.readdir(folder, { withFileTypes: true }); }
			catch { return { skipped: true, reason: "unreadable" }; }
			const earliest = Math.min(...pending.map(item => Date.parse(item.createdAt) || Date.now())) - 10 * 60 * 1000;
			if (!this.paperIntakeInboxSeen) this.paperIntakeInboxSeen = new Map();
			const stats = [];
			const pageMeta = new Map();
			for (const entry of entries) {
				const browserFile = entry.isFile() ? __recto_library_intake.parsePaperIntakeBrowserFile(entry.name) : null;
				if (browserFile && browserFile.ext === "json") pageMeta.set(browserFile.token, __recto_runtime.nodePath.join(folder, entry.name));
				// T125：只有本次取件开始后出现的文件才算「收到本批」；文件夹里以前留下的同号文件不算，否则永远不去别处找。
				const watch = this.paperIntakeBrowserWatch;
				if (browserFile && watch && !watch.seen && watch.tokens.has(browserFile.token)) {
					try { if ((await __recto_runtime.fs.promises.stat(__recto_runtime.nodePath.join(folder, entry.name))).mtimeMs >= this.getPaperIntakeWatchSince()) watch.seen = true; } catch { /* 刚被移走 */ }
				}
				if (!entry.isFile() || !/\.pdf$/i.test(entry.name)) continue;
				const filePath = __recto_runtime.nodePath.join(folder, entry.name);
				try {
					const stat = await __recto_runtime.fs.promises.stat(filePath);
					if (stat.mtimeMs < earliest || stat.size > __recto_library_intake.PAPER_INTAKE_MAX_PDF_BYTES || stat.size < 5) continue;
					stats.push({ filePath, stat });
				} catch { /* 下载中或已移走 */ }
			}
			stats.sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs);
			const files = [];
			for (const { filePath, stat } of stats.slice(0, 40)) {
				const signature = `${stat.mtimeMs}:${stat.size}`;
				const cached = this.paperIntakeInboxSeen.get(filePath);
				if (cached && cached.signature === signature) { if (cached.fingerprint) files.push({ filePath, ...cached }); continue; }
				let fingerprint = null;
				let text = "";
				try {
					const bytes = new Uint8Array(await __recto_runtime.fs.promises.readFile(filePath));
					if (__recto_library_intake.isPaperIntakePdfBytes(bytes)) {
						const extracted = await this.extractPaperIntakePdfText(bytes);
						text = extracted.head || extracted.text;
						fingerprint = __recto_library_intake.fingerprintPaperIntakePdfText(text);
					}
				} catch { fingerprint = null; }
				const record = { signature, fingerprint, text };
				this.paperIntakeInboxSeen.set(filePath, record);
				if (fingerprint) files.push({ filePath, ...record });
			}
			const rows = [];
			const ambiguous = [];
			// T100-R：扩展存下的 recto-<任务号>.pdf 已经指明是哪一篇，不再参与按内容猜测；
			// 仍要过前两页核验（题名覆盖，已知作者时作者也要对上），不过就交给人工。
			const byToken = new Map(pending.map(item => [__recto_library_intake.paperIntakeBrowserToken(item.id, item.browserNonce), item]));
			const rejected = new Map();
			const tokenHandled = new Set();
			const looseFiles = [];
			for (const file of files) {
				const token = __recto_library_intake.paperIntakeTokenFromFileName(__recto_runtime.nodePath.basename(file.filePath));
				const item = token ? byToken.get(token) : null;
				if (!token) { looseFiles.push(file); continue; }
				if (!item || tokenHandled.has(item.id)) continue;
				tokenHandled.add(item.id);
				const metaPath = pageMeta.get(token) || "";
				let page = null;
				if (metaPath) {
					try {
						const stat = await __recto_runtime.fs.promises.stat(metaPath);
						if (stat.size <= __recto_library_intake.PAPER_INTAKE_PAGE_META_MAX_BYTES) page = __recto_library_intake.parsePaperIntakePageMetadata(await __recto_runtime.fs.promises.readFile(metaPath, "utf8"));
					} catch { page = null; }
				}
				let baseMetadata = item.metadata || (__recto_library_intake.buildPaperIntakeMetadata({ row: item }) || {}).metadata || null;
				let fieldSources = item.fieldSources || {};
				let doi = item.doi;
				let arxivId = item.arxivId;
				// T128：只有论文页链接的待补（item.title 只是链接本身），先用扩展从页面读到的题名 / DOI / 作者认出是哪篇。
				if (item.reason === "link_unresolved" && !__recto_library_intake.normalizePaperIntakeDoi(item.doi) && !item.arxivId) {
					const found = page ? await this.resolvePaperIntakePageIdentity(page) : { status: "unknown" };
					if (found.status === "network") continue; // 网络不通：文件留着，下一轮再认
					if (found.status !== "ready") { ambiguous.push(item.id); rejected.set(item.id, file.filePath); continue; }
					baseMetadata = found.metadata;
					fieldSources = found.fieldSources || {};
					doi = __recto_zotero_metadata.getZoteroMetadataField(baseMetadata, "DOI") || page.doi || "";
				}
				const title = __recto_zotero_metadata.getZoteroMetadataField(baseMetadata, "title") || item.title;
				const identity = __recto_library_intake.checkPaperIntakePdfIdentity({ text: file.text, title, creators: baseMetadata && baseMetadata.creators || [] });
				if (!identity.ok) { ambiguous.push(item.id); rejected.set(item.id, file.filePath); continue; }
				const enriched = page ? __recto_library_intake.applyPaperIntakeFieldEnrichment(baseMetadata, { abstracts: [{ source: "page", text: page.abstract }], keywords: page.keywords }, fieldSources)
					: { metadata: baseMetadata, sources: fieldSources };
				rows.push({ pendingId: item.id, destination: item.destination, kind: "browser", doi, arxivId, title, raw: item.title, metadata: enriched.metadata,
					fieldSources: enriched.sources, collectionParts: item.collectionParts, quickNote: item.quickNote, localPath: file.filePath,
					cleanupFiles: [file.filePath, metaPath].filter(Boolean),
					edition: identity.arxivStamp ? "author_preprint" : "browser_download", sourceUrl: "" });
			}
			// 核验没通过的文件留在收件箱，记到待补条目上，由用户选「仍然加入」或「丢弃」。
			const pendingNow = this.getPaperIntakePending();
			let rejectedChanged = false;
			const withRejected = pendingNow.map(item => {
				const filePath = rejected.get(item.id);
				if (!filePath || item.rejectedFile === filePath) return item;
				rejectedChanged = true;
				return { ...item, rejectedFile: filePath };
			});
			if (rejectedChanged) {
				this.settings.paperIntakePending = __recto_zotero_intake.normalizePaperIntakePending(withRejected);
				await this.save();
				this.notifyPaperIntakeChanged();
			}
			const loosePending = pending.filter(item => !tokenHandled.has(item.id));
			const { matches, review } = __recto_library_intake.matchPaperIntakeInbox(loosePending, looseFiles.map(file => file.fingerprint));
			ambiguous.push(...review.map(item => loosePending[item.pendingIndex].id));
			for (const match of matches) {
				const item = loosePending[match.pendingIndex];
				const file = looseFiles[match.fileIndex];
				const metadata = item.metadata || (__recto_library_intake.buildPaperIntakeMetadata({ row: item }) || {}).metadata || null;
				const title = __recto_zotero_metadata.getZoteroMetadataField(metadata, "title") || item.title;
				const identity = __recto_library_intake.checkPaperIntakePdfIdentity({ text: file.text, title, creators: metadata && metadata.creators || [] });
				// 收件箱会在后台自动加入，宁可漏配也不能错配（T100 真机：通用题名把另一篇的 PDF 当成了自己）。
				// 自动加入只认强证据：前两页有 DOI 或完整题名，且已知作者时作者也要对上；只凭词覆盖率的一律交给人工。
				const strong = identity.ok && (match.score >= 1.5 || identity.titlePhrase) && (identity.authorsChecked || !(metadata && metadata.creators && metadata.creators.length));
				if (!strong) { ambiguous.push(item.id); continue; }
				rows.push({ pendingId: item.id, destination: item.destination, kind: "inbox", doi: item.doi, arxivId: item.arxivId, title, raw: item.title, metadata,
					collectionParts: item.collectionParts, quickNote: item.quickNote, localPath: file.filePath,
					edition: identity.arxivStamp ? "author_preprint" : "manual_download", sourceUrl: "" });
			}
			if (!rows.length) return { matched: 0, review: ambiguous.length };
			this.paperIntakeInboxRunning = false;
			const report = await this.addPapersFromIntake(rows, { fromInbox: true });
			const added = report ? report.added.length : 0;
			if (report) await this.cleanupPaperIntakeAfterImport(report);
			// 后台轮询配上也要说一声：PDF 是用户自己刚下载的，论文悄悄出现在 Hub 里反而让人疑惑。
			if (added) __recto_ui_i18n.showRectoNotice(__recto_ui_i18n.rectoUiText("paperIntake.inboxAdded", { count: added }), { tone: "success" });
			return { matched: added, review: ambiguous.length };
		} finally {
			this.paperIntakeInboxRunning = false;
		}
	},

	// T102：Agent 入库协议。只在用户打开设置「允许 Agent 通过文件入库」后工作。
	getPaperIntakeAgentFolderPath() {
		const base = this.getValidatedBaseFolder();
		const vaultBasePath = this.app && this.app.vault && this.app.vault.adapter ? this.app.vault.adapter.basePath : "";
		return base && vaultBasePath ? __recto_runtime.nodePath.join(vaultBasePath, base, __recto_zotero_intake.PAPER_INTAKE_AGENT_FOLDER) : "";
	},

	isPaperIntakeAgentEnabled() {
		return !!(this.settings && this.settings.paperIntakeAgentEnabled);
	},

	async writePaperIntakeAgentJson(filePath, data) {
		const tmp = `${filePath}.${__recto_runtime.crypto.randomBytes(4).toString("hex")}.tmp`;
		await __recto_runtime.fs.promises.writeFile(tmp, JSON.stringify(data, null, 2), "utf8");
		await __recto_runtime.fs.promises.rename(tmp, filePath);
	},

	async writePaperIntakeAgentContext() {
		if (!this.isPaperIntakeAgentEnabled()) return false;
		const folder = this.getPaperIntakeAgentFolderPath();
		if (!folder) return false;
		await __recto_runtime.fs.promises.mkdir(folder, { recursive: true });
		await this.writePaperIntakeAgentJson(__recto_runtime.nodePath.join(folder, "context.json"), __recto_zotero_intake.buildPaperIntakeContext({
			folderMap: this.folderMap, pending: this.getPaperIntakePending(), collections: this.getPaperIntakeCollectionOptions(),
			zoteroConfigured: !!String(this.settings.sourceFolder || "").trim(),
			skillPath: this.getPaperIntakeSkillFolder(), extensionPath: this.getPaperIntakeExtensionFolder(),
		}));
		return true;
	},

	schedulePaperIntakeAgentRun(delay = 1200) {
		if (!this.isPaperIntakeAgentEnabled()) return;
		if (this.paperIntakeAgentTimer) clearTimeout(this.paperIntakeAgentTimer);
		this.paperIntakeAgentTimer = setTimeout(() => {
			this.paperIntakeAgentTimer = null;
			void this.processPaperIntakeRequests().catch(() => {});
		}, delay);
	},

	// 逐份处理还没有结果文件的请求；忙（别的操作在跑）就稍后再来。结果文件写完才算处理过。
	async processPaperIntakeRequests() {
		if (!this.isPaperIntakeAgentEnabled() || this.paperIntakeAgentRunning) return { processed: 0 };
		const folder = this.getPaperIntakeAgentFolderPath();
		if (!folder) return { processed: 0 };
		if (this.activeOperation) { this.schedulePaperIntakeAgentRun(5000); return { processed: 0, busy: true }; }
		this.paperIntakeAgentRunning = true;
		let processed = 0;
		try {
			await __recto_runtime.fs.promises.mkdir(folder, { recursive: true });
			const names = (await __recto_runtime.fs.promises.readdir(folder)).filter(name => __recto_zotero_intake.PAPER_INTAKE_REQUEST_FILE.test(name)).sort();
			for (const name of names) {
				const requestPath = __recto_runtime.nodePath.join(folder, name);
				const resultPath = requestPath.replace(/\.request\.json$/, ".result.json");
				if (__recto_runtime.fs.existsSync(resultPath)) continue;
				await this.processPaperIntakeRequestFile(requestPath, resultPath);
				processed++;
			}
			await this.writePaperIntakeAgentContext();
			return { processed };
		} finally {
			this.paperIntakeAgentRunning = false;
		}
	},

	// T184：Agent 请求里写了分类、但论文已经在库里（或同一批前面已有）——把它加入这些分类，只加入，不移出原有分类。
	// 与 Hub 里把论文拖进分类同一条路（changePaperCollections add），Zotero 来源的论文因此改为 Recto 自己的分类。
	// 按目标分类分组，每组存一次；某组失败只标记那几篇，不影响整份结果。
	async filePaperIntakeAgentDuplicates(duplicates) {
		const groups = new Map();
		for (const entry of duplicates || []) {
			const paths = __recto_zotero_metadata.normalizeRectoCollectionParts(entry.row && entry.row.collectionParts);
			if (!paths.length) continue;
			entry.filedInto = [];
			for (const parts of paths) {
				const key = JSON.stringify(parts);
				if (!groups.has(key)) groups.set(key, { parts, entries: [] });
				groups.get(key).entries.push(entry);
			}
		}
		for (const { parts, entries } of groups.values()) {
			const live = entries.filter(entry => {
				const info = this.folderMap && this.folderMap[entry.recordId];
				return info && info.stem && info.zoteroSyncState !== "orphaned";
			});
			for (const entry of entries) if (!live.includes(entry)) entry.filingFailed = true;
			if (!live.length) continue;
			try {
				await this.changePaperCollections(live.map(entry => entry.recordId), { mode: "add", target: parts });
				for (const entry of live) entry.filedInto.push(parts.join(" / "));
			} catch (error) {
				console.warn("Recto: filing intake duplicates failed", __recto_diagnostics.getSanitizedErrorMessage(error));
				for (const entry of live) entry.filingFailed = true;
			}
		}
	},

	// T185：处理一份请求时在旁边写 <id>.progress.json（开始时写一次，之后最多每 2 秒更新），出结果后删掉。
	// Agent 看它的 updated_at 判断 Recto 还在处理，不必按固定时间判超时。写失败不影响入库本身。
	startPaperIntakeAgentProgress(requestPath, request) {
		const progressPath = requestPath.replace(/\.request\.json$/, ".progress.json");
		const states = new Map((request.rejected || []).map(item => [item.index, "rejected"]));
		const total = (request.rows || []).length + (request.rejected || []).length;
		const startedAt = new Date().toISOString();
		let chain = Promise.resolve();
		let lastWrite = 0;
		let timer = null;
		let removed = false;
		const write = () => {
			if (removed) return chain;
			lastWrite = Date.now();
			const counts = { added: 0, duplicate: 0, waiting: 0, failed: 0, rejected: 0 };
			for (const state of states.values()) counts[state]++;
			const data = __recto_zotero_intake.buildPaperIntakeProgress({ requestId: request.id, total, counts, startedAt, now: new Date(lastWrite).toISOString() });
			chain = chain.then(() => removed ? null : this.writePaperIntakeAgentJson(progressPath, data)).catch(() => {});
			return chain;
		};
		const terminal = { ready: "added", duplicate: "duplicate", waiting: "waiting", failed: "failed" };
		void write();
		return {
			record: (index, state) => {
				if (!Number.isInteger(index) || !terminal[state]) return;
				states.set(index, terminal[state]);
				if (Date.now() - lastWrite >= 2000) void write();
				else if (!timer) timer = setTimeout(() => { timer = null; void write(); }, 2000);
			},
			remove: async () => {
				if (timer) clearTimeout(timer);
				timer = null;
				removed = true;
				await chain;
				await __recto_runtime.fs.promises.rm(progressPath, { force: true }).catch(() => {});
			},
		};
	},

	async processPaperIntakeRequestFile(requestPath, resultPath) {
		let text = "";
		try {
			const stat = await __recto_runtime.fs.promises.stat(requestPath);
			if (stat.size > __recto_zotero_intake.PAPER_INTAKE_REQUEST_MAX_BYTES) throw new Error("too_large");
			text = await __recto_runtime.fs.promises.readFile(requestPath, "utf8");
		} catch (error) {
			await this.writePaperIntakeAgentJson(resultPath, __recto_zotero_intake.buildPaperIntakeResult({ error: error && error.message === "too_large" ? "too_large" : "unreadable" }));
			return;
		}
		const parsed = __recto_zotero_intake.parsePaperIntakeRequest(text, { zoteroConfigured: !!String(this.settings.sourceFolder || "").trim() });
		if (!parsed.ok) {
			await this.writePaperIntakeAgentJson(resultPath, __recto_zotero_intake.buildPaperIntakeResult({ error: parsed.error }));
			return;
		}
		const request = parsed.request;
		const rows = [];
		const agentFailures = [];
		const progress = this.startPaperIntakeAgentProgress(requestPath, request);
		// Agent 自己下载的 PDF 也要过同一道前两页核验（T100-R 交接：不能为协议放宽）。
		for (const row of request.rows) {
			if (!row.agentPdfPath) { rows.push(row); continue; }
			try {
				const stat = await __recto_runtime.fs.promises.stat(row.agentPdfPath);
				if (!stat.isFile() || stat.size > __recto_library_intake.PAPER_INTAKE_MAX_PDF_BYTES) throw new Error("unreadable");
				const bytes = new Uint8Array(await __recto_runtime.fs.promises.readFile(row.agentPdfPath));
				if (!__recto_library_intake.isPaperIntakePdfBytes(bytes)) throw new Error("not_pdf");
				const extracted = await this.extractPaperIntakePdfText(bytes);
				const identity = __recto_library_intake.checkPaperIntakePdfIdentity({ text: extracted.head || extracted.text, title: __recto_zotero_metadata.getZoteroMetadataField(row.metadata, "title"), creators: row.metadata.creators });
				if (!identity.ok) throw new Error("identity_mismatch");
				rows.push({ ...row, localPath: row.agentPdfPath, edition: identity.arxivStamp ? "author_preprint" : "agent_download", sourceUrl: "" });
			} catch (error) {
				const reason = __recto_library_intake.PAPER_INTAKE_REASONS.includes(error && error.message) ? error.message : "unreadable";
				agentFailures.push({ index: row.agentIndex, reason });
				progress.record(row.agentIndex, "failed");
			}
		}
		let report = null;
		let error = "";
		try {
			report = rows.length ? await this.addPapersFromIntake(rows, { fromInbox: rows.every(row => row.localPath),
				onProgress: event => progress.record(rows[event.index] && rows[event.index].agentIndex, event.state) })
				: { added: [], duplicates: [], waiting: [], failed: [] };
		} catch (caught) {
			error = caught && caught.rectoUiKey === "paperIntake.zoteroNotRunning" ? "zotero_not_running" : "intake_failed";
		}
		if (!report && !error) { await progress.remove(); this.schedulePaperIntakeAgentRun(5000); return; }
		if (report) await this.filePaperIntakeAgentDuplicates(report.duplicates);
		let browserOpened = 0;
		if (report && request.fetchInBrowser && report.waiting.length) {
			try { browserOpened = (await this.fetchPaperIntakeInBrowser(report.waiting.map(item => item.id), { unattended: true })).opened || 0; } catch { browserOpened = 0; }
		}
		const keyOf = row => row.pendingId || __recto_library_intake.paperIntakeRowKey(row);
		const waitingRows = rows.map(row => ({ id: keyOf(row), row }));
		await this.writePaperIntakeAgentJson(resultPath, __recto_zotero_intake.buildPaperIntakeResult({
			requestId: request.id, report: report || undefined, error, rejected: parsed.request.rejected, agentFailures, waitingRows,
			pending: this.getPaperIntakePending(), browserOpened, indexes: error ? [] : request.rows.map(row => row.agentIndex),
		}));
		await progress.remove();
		if (report) __recto_ui_i18n.showRectoNotice(__recto_ui_i18n.rectoUiText("paperIntake.agentProcessed", { added: report.added.length, waiting: report.waiting.length }), { tone: "success" });
	},

	// T104：配套件（skill、浏览器扩展）内置在 main.js（RECTO_COMPANIONS），用到时才写到插件目录 companions/<名称>/。
	// 内容与内置版本不同就覆盖（插件升级后自动跟上）；同一会话只写一次。不弹窗、不打开任何东西。
	getRectoCompanionPath(name) {
		const base = this.app && this.app.vault && this.app.vault.adapter ? this.app.vault.adapter.basePath : "";
		const dir = this.manifest && this.manifest.dir ? this.manifest.dir : "";
		return base && dir && __recto_zotero_intake.RECTO_COMPANIONS[name] ? __recto_runtime.nodePath.join(base, dir, "companions", name) : "";
	},

	ensureRectoCompanion(name) {
		const folder = this.getRectoCompanionPath(name);
		if (!folder) return "";
		this.rectoCompanionsWritten = this.rectoCompanionsWritten || new Set();
		if (this.rectoCompanionsWritten.has(name)) return folder;
		try {
			for (const [rel, value] of Object.entries(__recto_zotero_intake.RECTO_COMPANIONS[name])) {
				const target = __recto_runtime.nodePath.join(folder, ...rel.split("/"));
				// 文本按 UTF-8 写；扩展图标等二进制文件内置为 { base64 }（T128）。
				const wanted = typeof value === "string" ? Buffer.from(value, "utf8") : Buffer.from(String(value && value.base64 || ""), "base64");
				let current = null;
				try { current = __recto_runtime.fs.readFileSync(target); } catch { current = null; }
				// T183：记下覆盖前磁盘上的扩展版本，取件时据此判断要不要提醒用户在浏览器里重新加载。
				if (rel === "manifest.json" && current) {
					this.rectoCompanionPriorVersions = this.rectoCompanionPriorVersions || {};
					this.rectoCompanionPriorVersions[name] = __recto_library_intake.readRectoCompanionManifestVersion(current.toString("utf8"));
				}
				if (current && current.equals(wanted)) continue;
				__recto_runtime.fs.mkdirSync(__recto_runtime.nodePath.dirname(target), { recursive: true });
				__recto_runtime.fs.writeFileSync(target, wanted);
			}
			this.rectoCompanionsWritten.add(name);
			return folder;
		} catch { return ""; }
	},

	getPaperIntakeSkillFolder() {
		return this.ensureRectoCompanion("recto-paper-intake");
	},

	getPaperIntakeExtensionFolder() {
		return this.ensureRectoCompanion("recto-browser-extension");
	},

	// 「复制设置引导」：一段填好路径的话，用户粘给任意 AI 助手即可装好 skill、听一遍用法、跑一次示例。
	buildPaperIntakeAgentGuideText() {
		const skill = this.getPaperIntakeSkillFolder();
		const extension = this.getPaperIntakeExtensionFolder();
		const intake = this.getPaperIntakeAgentFolderPath();
		if (!skill || !intake) return "";
		return __recto_zotero_intake.buildPaperIntakeAgentGuide({ skillPath: skill, extensionPath: extension, intakePath: intake });
	},

	// T101：Zotero 本地 API 写入。只连 127.0.0.1:23119，不经过代理；测试可注入 this.zoteroIntakeHttp。
	zoteroIntakeRequest(method, fullPath, options = {}) {
		if (typeof this.zoteroIntakeHttp === "function") return this.zoteroIntakeHttp(method, fullPath, options);
		return new Promise((resolve, reject) => {
			const body = options.body == null ? null : Buffer.isBuffer(options.body) ? options.body : Buffer.from(String(options.body));
			const request = require("node:http").request({
				hostname: "127.0.0.1", port: 23119, path: fullPath, method, agent: false,
				headers: { "Zotero-API-Version": "3", "Zotero-Allowed-Request": "1", ...(options.headers || {}), ...(body ? { "Content-Length": body.length } : {}) },
			}, response => {
				const chunks = [];
				let size = 0;
				response.on("data", chunk => {
					size += chunk.length;
					if (size > 32 * 1024 * 1024) { request.destroy(new Error("Zotero response too large")); return; }
					chunks.push(chunk);
				});
				response.on("end", () => { clearTimeout(timer); resolve({ status: response.statusCode, headers: response.headers, text: Buffer.concat(chunks).toString("utf8") }); });
				response.on("error", error => { clearTimeout(timer); reject(error); });
			});
			const timer = setTimeout(() => request.destroy(new Error("Zotero request timed out")), options.timeout || 30000);
			request.on("error", error => { clearTimeout(timer); reject(error); });
			if (body) request.write(body);
			request.end();
		});
	},

	async getZoteroIntakeContext() {
		let response;
		try { response = await this.zoteroIntakeRequest("GET", "/api/", { timeout: 5000 }); } catch { response = null; }
		const serverId = response && response.status === 200 ? String(response.headers["zotero-server-id"] || "") : "";
		if (!serverId) throw __recto_ui_i18n.createRectoUiError("paperIntake.zoteroNotRunning");
		return { serverId, fields: new Map() };
	},

	getZoteroIntakeSecretId(serverId) {
		return `recto-zotero-local-${__recto_document_metadata.documentContentHash(String(serverId)).slice(0, 12)}`;
	},

	// 授权：内存 → Obsidian 钥匙串（app.secretStorage，1.11.4+）→ 让 Zotero 弹授权框。用户选「始终允许」才记住。
	async ensureZoteroIntakeKey(context, force = false) {
		if (!this.zoteroIntakeKeys) this.zoteroIntakeKeys = new Map();
		const storage = this.app && this.app.secretStorage;
		const secretId = this.getZoteroIntakeSecretId(context.serverId);
		if (!force) {
			if (this.zoteroIntakeKeys.has(context.serverId)) return this.zoteroIntakeKeys.get(context.serverId);
			const stored = storage && typeof storage.getSecret === "function" ? storage.getSecret(secretId) : null;
			if (stored) { this.zoteroIntakeKeys.set(context.serverId, stored); return stored; }
		}
		__recto_ui_i18n.showRectoNotice(__recto_ui_i18n.rectoUiText("paperIntake.zoteroAuthorize"), { tone: "attention", timeout: 20000 });
		const response = await this.zoteroIntakeRequest("POST", "/api/local/authorize", {
			body: JSON.stringify({ appName: __recto_zotero_intake.ZOTERO_INTAKE_APP_NAME }), headers: { "Content-Type": "application/json", "Zotero-Server-ID": context.serverId }, timeout: 10 * 60 * 1000,
		});
		if (response.status === 404 || response.status === 501) throw __recto_ui_i18n.createRectoUiError("paperIntake.zoteroUnsupported");
		let data = null;
		try { data = JSON.parse(response.text); } catch { data = null; }
		if (response.status !== 200 || !data || !data.key) throw __recto_ui_i18n.createRectoUiError("paperIntake.zoteroDenied");
		this.zoteroIntakeKeys.set(context.serverId, data.key);
		if (data.remember && storage && typeof storage.setSecret === "function") {
			try { storage.setSecret(secretId, data.key); } catch { /* 只在本次会话有效 */ }
		}
		return data.key;
	},

	async zoteroIntakeApi(context, method, route, options = {}) {
		const headers = { "Zotero-Server-ID": context.serverId, ...(options.headers || {}) };
		if (!options.write) return await this.zoteroIntakeRequest(method, `/api${route}`, { ...options, headers });
		for (let attempt = 0; attempt < 2; attempt++) {
			const key = await this.ensureZoteroIntakeKey(context, attempt > 0);
			const response = await this.zoteroIntakeRequest(method, `/api${route}`, { ...options, headers: { ...headers, "Zotero-API-Key": key } });
			if (response.status !== 401) return response;
			// 被拒的密钥不可能写进去任何东西：只清掉本地记住的这一份，重新申请一次。
			this.zoteroIntakeKeys.delete(context.serverId);
			const storage = this.app && this.app.secretStorage;
			if (storage && typeof storage.setSecret === "function") { try { storage.setSecret(this.getZoteroIntakeSecretId(context.serverId), ""); } catch { /* ignore */ } }
		}
		throw __recto_ui_i18n.createRectoUiError("paperIntake.zoteroDenied");
	},

	async zoteroIntakeJson(context, method, route, options = {}) {
		const response = await this.zoteroIntakeApi(context, method, route, options);
		if (response.status < 200 || response.status >= 300) throw new Error(`Zotero HTTP ${response.status}`);
		return response.text ? JSON.parse(response.text) : null;
	},

	async getZoteroIntakeValidFields(context, itemType) {
		if (context.fields.has(itemType)) return context.fields.get(itemType);
		let fields = null;
		try {
			const list = await this.zoteroIntakeJson(context, "GET", `/itemTypeFields?itemType=${encodeURIComponent(itemType)}`);
			fields = Array.isArray(list) ? ["title", "extra", ...list.map(item => item && item.field).filter(Boolean)] : null;
		} catch { fields = null; }
		context.fields.set(itemType, fields);
		return fields;
	},

	async ensureZoteroIntakeCollection(context, parts) {
		if (!parts || !parts.length) return "";
		const collections = [];
		for (let start = 0; start < 20000; start += 100) {
			const page = await this.zoteroIntakeJson(context, "GET", `/users/0/collections?limit=100&start=${start}`);
			collections.push(...(page || []));
			if (!page || page.length < 100) break;
		}
		const { key, missing } = __recto_zotero_intake.resolveZoteroIntakeCollection(collections, parts);
		let parent = key;
		for (const name of missing) {
			const result = await this.zoteroIntakeJson(context, "POST", "/users/0/collections", {
				write: true, body: JSON.stringify([{ name, parentCollection: parent || false }]),
				headers: { "Content-Type": "application/json", "Zotero-Write-Token": __recto_runtime.crypto.randomBytes(16).toString("hex") },
			});
			const created = result && result.successful && result.successful["0"];
			if (!created || !created.key) throw new Error("Zotero collection create failed");
			parent = created.key;
		}
		return parent;
	},

	async findZoteroIntakeExisting(context, target) {
		const query = __recto_library_intake.normalizePaperIntakeDoi(target.doi) || String(target.title || "").slice(0, 120);
		if (!query) return null;
		const items = await this.zoteroIntakeJson(context, "GET", `/users/0/items/top?limit=25&qmode=everything&q=${encodeURIComponent(query)}`);
		const parent = __recto_zotero_intake.findZoteroIntakeDuplicate(items, target);
		if (!parent) return null;
		const children = await this.zoteroIntakeJson(context, "GET", `/users/0/items/${encodeURIComponent(parent.key)}/children`);
		const pdf = (children || []).find(child => child && child.data && child.data.contentType === "application/pdf"
			&& ["imported_file", "imported_url"].includes(child.data.linkMode));
		return { parentKey: parent.key, attachmentKey: pdf ? pdf.key : "" };
	},

	// 写一篇：已有带 PDF 的同一篇就直接用；已有父条目没 PDF 就补附件；都没有就新建父条目。
	// 附件按 Zotero 文件上传三步走，最后核对 storage 里那份的 sha256。
	async addPaperToZotero(context, input) {
		const metadata = __recto_zotero_metadata.normalizeZoteroItemMetadata(input.metadata);
		const title = __recto_zotero_metadata.getZoteroMetadataField(metadata, "title") || input.title || "";
		const existing = await this.findZoteroIntakeExisting(context, { doi: __recto_zotero_metadata.getZoteroMetadataField(metadata, "DOI") || input.doi, title });
		if (existing && existing.attachmentKey) return { parentKey: existing.parentKey, attachmentKey: existing.attachmentKey, reused: true };
		let parentKey = existing ? existing.parentKey : "";
		if (!parentKey) {
			// T184：一篇可以放进多个分类，逐个补建缺的层级。
			const collectionKeys = [];
			for (const parts of __recto_zotero_metadata.normalizeRectoCollectionParts(input.collectionParts)) {
				const key = await this.ensureZoteroIntakeCollection(context, parts);
				if (key && !collectionKeys.includes(key)) collectionKeys.push(key);
			}
			const validFields = await this.getZoteroIntakeValidFields(context, (metadata && metadata.itemType) || "journalArticle");
			const item = __recto_zotero_intake.buildZoteroIntakeItem(metadata, { collectionKeys, quickNote: input.quickNote, validFields });
			const result = await this.zoteroIntakeJson(context, "POST", "/users/0/items", {
				write: true, body: JSON.stringify([item]),
				headers: { "Content-Type": "application/json", "Zotero-Write-Token": __recto_runtime.crypto.randomBytes(16).toString("hex") },
			});
			const created = result && result.successful && result.successful["0"];
			if (!created || !created.key) throw new Error(`Zotero item create failed: ${JSON.stringify(result && result.failed || {}).slice(0, 200)}`);
			parentKey = created.key;
		}
		const bytes = await __recto_runtime.fs.promises.readFile(input.pdfPath);
		const sha256 = __recto_runtime.crypto.createHash("sha256").update(bytes).digest("hex");
		const attachmentResult = await this.zoteroIntakeJson(context, "POST", "/users/0/items", {
			write: true, body: JSON.stringify([{ itemType: "attachment", parentItem: parentKey, linkMode: "imported_file", title: "Full Text PDF",
				contentType: "application/pdf", filename: input.fileName, url: input.sourceUrl || "", tags: [], relations: {} }]),
			headers: { "Content-Type": "application/json", "Zotero-Write-Token": __recto_runtime.crypto.randomBytes(16).toString("hex") },
		});
		const attachment = attachmentResult && attachmentResult.successful && attachmentResult.successful["0"];
		if (!attachment || !attachment.key) throw new Error("Zotero attachment create failed");
		const attachmentKey = attachment.key;
		const form = new URLSearchParams({ md5: __recto_runtime.crypto.createHash("md5").update(bytes).digest("hex"), filename: input.fileName,
			filesize: String(bytes.length), mtime: String(Date.now()) }).toString();
		const fileRoute = `/users/0/items/${encodeURIComponent(attachmentKey)}/file`;
		const formHeaders = { "Content-Type": "application/x-www-form-urlencoded", "If-None-Match": "*" };
		const info = await this.zoteroIntakeJson(context, "POST", fileRoute, { write: true, body: form, headers: formHeaders });
		if (!info || !info.exists) {
			const uploadUrl = new URL(String(info && info.url || ""), "http://127.0.0.1:23119");
			if (!["127.0.0.1", "localhost"].includes(uploadUrl.hostname) || String(uploadUrl.port || "80") !== "23119") throw new Error("Upload URL is not local Zotero");
			const upload = await this.zoteroIntakeRequest("POST", uploadUrl.pathname + uploadUrl.search, { body: bytes, headers: { "Content-Type": info.contentType || "application/pdf" }, timeout: 120000 });
			if (upload.status < 200 || upload.status >= 300) throw new Error(`Zotero upload HTTP ${upload.status}`);
			const registered = await this.zoteroIntakeApi(context, "POST", fileRoute, { write: true, body: new URLSearchParams({ upload: info.uploadKey }).toString(), headers: formHeaders });
			if (registered.status < 200 || registered.status >= 300) throw new Error(`Zotero register HTTP ${registered.status}`);
		}
		const child = await this.zoteroIntakeJson(context, "GET", `/users/0/items/${encodeURIComponent(attachmentKey)}`);
		const stored = __recto_runtime.nodePath.join(this.getZoteroStoragePath(), attachmentKey, String(child && child.data && child.data.filename || input.fileName));
		if ((await __recto_net_http.hashFileSha256(stored)) !== sha256) throw new Error("Zotero stored file hash mismatch");
		return { parentKey, attachmentKey, reused: false };
	},

	// T100-S：入库后清理。只动收件箱里扩展写的 recto-<任务号>.pdf/.json；论文对象已保存、论文库副本与源文件
	// sha256 一致才清理，名为 Recto 的空文件夹随之删除。
	// 2026-11-16 用户决定：这一步**直接删除**。论文库里已有逐字节相同的一份，回收站里的只是重复件，用户会定期清空，
	// 起不到备份作用，反而让人困惑。没有副本的文件（「丢弃」核验未过的、「清理收件箱」的孤儿）仍然只移到回收站。
	async cleanupPaperIntakeAfterImport(report) {
		// T104：固定开启。只删已逐字节核验进论文库的扩展下载文件，论文库里留有同样一份。
		if (!report || !Array.isArray(report.added)) return { cleaned: 0 };
		let cleaned = 0;
		for (const item of report.added) {
			const row = item.row || {};
			if (!Array.isArray(row.cleanupFiles) || !row.cleanupFiles.length || !row.localPath) continue;
			const result = await this.cleanupPaperIntakeFiles(item.recordId, row.cleanupFiles, row.localPath);
			cleaned += result.cleaned;
		}
		await this.removePaperIntakeInboxIfEmpty();
		return { cleaned };
	},

	async cleanupPaperIntakeFiles(recordId, files, sourcePdf) {
		const info = this.folderMap && this.folderMap[recordId];
		if (!info || !info.localPdfPath || info.zoteroPdfImportPending) return { cleaned: 0, reason: "not-imported" };
		const vaultBasePath = this.app && this.app.vault && this.app.vault.adapter ? this.app.vault.adapter.basePath : "";
		const vaultPdf = vaultBasePath ? __recto_library_setup.resolveVaultRelativeAbsolutePath(vaultBasePath, info.localPdfPath) : "";
		if (!vaultPdf) return { cleaned: 0, reason: "not-imported" };
		try {
			const [kept, source] = await Promise.all([__recto_net_http.hashFileSha256(vaultPdf), __recto_net_http.hashFileSha256(sourcePdf)]);
			if (!kept || kept !== source) return { cleaned: 0, reason: "hash" };
		} catch { return { cleaned: 0, reason: "hash" }; }
		let cleaned = 0;
		for (const filePath of files) {
			if (!this.isPaperIntakeInboxBrowserFile(filePath) || !__recto_runtime.fs.existsSync(filePath)) continue;
			try { await __recto_runtime.fs.promises.unlink(filePath); cleaned++; } catch { /* 被占用就留着，下次「清理收件箱」再处理 */ }
		}
		return { cleaned };
	},

	isPaperIntakeInboxBrowserFile(filePath) {
		const folder = this.getPaperIntakeInboxFolder();
		return !!folder && !!__recto_library_intake.parsePaperIntakeBrowserFile(__recto_runtime.nodePath.basename(String(filePath || "")))
			&& __recto_runtime.nodePath.resolve(__recto_runtime.nodePath.dirname(String(filePath))) === __recto_runtime.nodePath.resolve(folder);
	},

	async trashPaperIntakeInboxFile(filePath) {
		if (!this.isPaperIntakeInboxBrowserFile(filePath)) return "skipped";
		if (!__recto_runtime.fs.existsSync(filePath)) return "skipped";
		if (typeof this.paperIntakeTrash === "function") return (await this.paperIntakeTrash(filePath)) ? "trashed" : "unavailable";
		// 真机实测：渲染进程里的 shell.trashItem 在 Windows 上报「Failed to create FileOperation instance」，
		// 主进程（remote）可用；所以先走 remote，再退回渲染进程。两条都不行就不清理，绝不退化为永久删除。
		const electron = typeof window !== "undefined" && window.require ? window.require("electron") : null;
		const shells = [electron && electron.remote && electron.remote.shell, electron && electron.shell].filter(shell => shell && typeof shell.trashItem === "function");
		for (const shell of shells) {
			try { await shell.trashItem(filePath); if (!__recto_runtime.fs.existsSync(filePath)) return "trashed"; } catch { /* 换下一条 */ }
		}
		return "unavailable";
	},

	async removePaperIntakeInboxIfEmpty() {
		const folder = this.getPaperIntakeInboxFolder();
		// 只删 Recto 自己的那层文件夹；用户若把收件箱设成别的目录（比如整个下载目录），绝不删。
		if (!folder || __recto_runtime.nodePath.basename(folder).toLowerCase() !== "recto") return false;
		try {
			const entries = await __recto_runtime.fs.promises.readdir(folder);
			// 系统自动生成的元数据文件（macOS .DS_Store、Windows Thumbs.db / desktop.ini）不算内容。
			if (entries.some(name => !__recto_library_intake.PAPER_INTAKE_SYSTEM_FILES.includes(name.toLowerCase()))) return false;
			for (const name of entries) await __recto_runtime.fs.promises.unlink(__recto_runtime.nodePath.join(folder, name));
			await __recto_runtime.fs.promises.rmdir(folder);
			return true;
		} catch { return false; }
	},

	async usePaperIntakeRejectedFile(id) {
		const item = this.getPaperIntakePending().find(entry => entry.id === id);
		if (!item || !item.rejectedFile || !__recto_runtime.fs.existsSync(item.rejectedFile)) return null;
		const metadata = item.metadata || (__recto_library_intake.buildPaperIntakeMetadata({ row: item }) || {}).metadata || null;
		const title = __recto_zotero_metadata.getZoteroMetadataField(metadata, "title") || item.title;
		const report = await this.addPapersFromIntake([{
			pendingId: item.id, destination: item.destination, kind: "file", doi: item.doi, arxivId: item.arxivId, title, raw: item.title, metadata, fieldSources: item.fieldSources,
			collectionParts: item.collectionParts, quickNote: item.quickNote, localPath: item.rejectedFile,
			cleanupFiles: [item.rejectedFile], edition: "manual_download", sourceUrl: "",
		}], { fromInbox: true });
		if (report) await this.cleanupPaperIntakeAfterImport(report);
		return report;
	},

	async discardPaperIntakeRejectedFile(id) {
		const item = this.getPaperIntakePending().find(entry => entry.id === id);
		if (!item || !item.rejectedFile) return false;
		const outcome = await this.trashPaperIntakeInboxFile(item.rejectedFile);
		if (outcome === "unavailable") {
			__recto_ui_i18n.showRectoNotice(__recto_ui_i18n.rectoUiText("paperIntake.trashUnavailable"), { tone: "attention" });
			return false;
		}
		this.settings.paperIntakePending = __recto_zotero_intake.normalizePaperIntakePending(this.getPaperIntakePending().map(entry => {
			if (entry.id !== id) return entry;
			const next = { ...entry };
			delete next.rejectedFile;
			return next;
		}));
		await this.save();
		this.notifyPaperIntakeChanged();
		await this.removePaperIntakeInboxIfEmpty();
		return true;
	},

	// 设置页「清理收件箱」：只清理对不上任何待补任务、也没被记为待人工确认的 recto-* 文件。
	async cleanPaperIntakeInbox() {
		const folder = this.getPaperIntakeInboxFolder();
		if (!folder) return { cleaned: 0 };
		const pending = this.getPaperIntakePending();
		const live = new Set(pending.map(item => __recto_library_intake.paperIntakeBrowserToken(item.id, item.browserNonce)));
		const keep = new Set(pending.map(item => item.rejectedFile).filter(Boolean).map(file => __recto_runtime.nodePath.resolve(file)));
		let entries = [];
		try { entries = await __recto_runtime.fs.promises.readdir(folder, { withFileTypes: true }); } catch { return { cleaned: 0 }; }
		let cleaned = 0;
		for (const entry of entries) {
			const parsed = entry.isFile() ? __recto_library_intake.parsePaperIntakeBrowserFile(entry.name) : null;
			const filePath = __recto_runtime.nodePath.join(folder, entry.name);
			if (!parsed || live.has(parsed.token) || keep.has(__recto_runtime.nodePath.resolve(filePath))) continue;
			const outcome = await this.trashPaperIntakeInboxFile(filePath);
			if (outcome === "unavailable") {
				__recto_ui_i18n.showRectoNotice(__recto_ui_i18n.rectoUiText("paperIntake.trashUnavailable"), { tone: "attention" });
				return { cleaned };
			}
			if (outcome === "trashed") cleaned++;
		}
		await this.removePaperIntakeInboxIfEmpty();
		return { cleaned };
	},

	maybeWarnPaperIntakeNoFile(now = Date.now()) {
		const watch = this.paperIntakeBrowserWatch;
		if (!watch || watch.warned || watch.seen || now - watch.at < __recto_library_intake.PAPER_INTAKE_NO_FILE_HINT_MS) return false;
		const stillPending = this.getPaperIntakePending().some(item => watch.tokens.has(__recto_library_intake.paperIntakeBrowserToken(item.id, item.browserNonce)));
		if (!stillPending) return false;
		watch.warned = true;
		const folder = this.getPaperIntakeInboxFolder();
		__recto_ui_i18n.showRectoNotice(folder ? __recto_ui_i18n.rectoUiText("paperIntake.noFileYet", { folder }) : __recto_ui_i18n.rectoUiText("paperIntake.noFileYetAuto"), { tone: "attention", timeout: 15000 });
		return true;
	},

	// 这一篇在本次「在浏览器中取件」里、取件还没结束：待补行显示「正在浏览器中取件」，而不是它当初进待补的原因。
	isPaperIntakeFetchingInBrowser(item, now = Date.now()) {
		const watch = this.paperIntakeBrowserWatch;
		if (!item || !watch || !(Number(this.paperIntakeInboxFastUntil) > now)) return false;
		return watch.tokens.has(__recto_library_intake.paperIntakeBrowserToken(item.id, item.browserNonce));
	},

	// 本次取件开始前 5 秒起出现的文件才算本批（留一点余量给时钟与文件系统时间戳）。
	getPaperIntakeWatchSince() {
		const watch = this.paperIntakeBrowserWatch;
		return watch ? watch.at - 5000 : 0;
	},

	// T125：只在取件进行中重新识别；已配置的文件夹若已收到本批文件（watch.seen）就不再找别处。
	shouldRedetectPaperIntakeInbox(now = Date.now()) {
		if (!(Number(this.paperIntakeInboxFastUntil) > now)) return false;
		if (!this.getPaperIntakeInboxFolder()) return true;
		const watch = this.paperIntakeBrowserWatch;
		return !!watch && !watch.seen && now - watch.at >= __recto_library_intake.PAPER_INTAKE_REDETECT_MS;
	},

	startPaperIntakeInboxWatcher() {
		if (this.paperIntakeInboxTimer || typeof window === "undefined") return;
		let tick = 0;
		// 平时每 60 秒看一次；刚点过「在浏览器中取件」的 20 分钟内每 10 秒看一次，下载完很快就能进库。
		this.paperIntakeInboxTimer = window.setInterval(() => {
			tick++;
			if (!(Number(this.paperIntakeInboxFastUntil) > Date.now()) && tick % 6 !== 0) return;
			if (!this.getPaperIntakePending().length) return;
			if (!this.shouldRedetectPaperIntakeInbox()) {
				if (!this.getPaperIntakeInboxFolder()) return;
				void this.checkPaperIntakeInbox({ quiet: true }).then(() => this.maybeWarnPaperIntakeNoFile()).catch(() => {});
				return;
			}
			// 取件进行中：没有中转文件夹，或已配置的文件夹 15 秒还没收到本批文件，就去候选位置认，认到了当场配对。
			void this.detectPaperIntakeInbox(undefined, { since: this.getPaperIntakeWatchSince() })
				.then(() => this.getPaperIntakeInboxFolder() ? this.checkPaperIntakeInbox({ quiet: true }) : null)
				.then(() => this.maybeWarnPaperIntakeNoFile()).catch(() => {});
		}, 10 * 1000);
		if (typeof this.registerInterval === "function") this.registerInterval(this.paperIntakeInboxTimer);
	},

	async openSystemPath(target) {
		try {
			const shell = typeof window !== "undefined" && window.require ? window.require("electron").shell : null;
			if (!shell || typeof shell.openPath !== "function") return false;
			return (await shell.openPath(target)) === "";
		} catch { return false; }
	},

	// T105：添加论文在 Hub 里完成：打开（或切到）论文库，再展开工具栏的快速添加。
	async openPaperIntakeQuickAdd() {
		await this.activateRectoHub();
		const leaf = this.app.workspace.getLeavesOfType(__recto_hub_model.RECTO_HUB_VIEW_TYPE)[0];
		if (leaf && leaf.view && typeof leaf.view.openQuickAdd === "function") leaf.view.openQuickAdd();
	},

	isPaperIntakeZoteroReady() {
		return !!String(this.settings && this.settings.sourceFolder || "").trim();
	},

	getPaperIntakeCollectionOptions() {
		const paths = new Set();
		for (const info of Object.values(this.folderMap || {})) {
			if (!info || info.zoteroSyncState === "orphaned") continue;
			for (const parts of __recto_zotero_metadata.resolveRectoCollectionParts(info, this.rectoCollections)) paths.add(parts.join(" / "));
		}
		for (const parts of this.rectoCollections?.paths || []) paths.add(parts.join(" / "));
		return [...paths].sort((a, b) => a.localeCompare(b, "zh-Hans-CN"));
	},

	buildLocalPaperReimportSource(recordId) {
		const info = this.folderMap && this.folderMap[recordId];
		if (!info || !info.stem) return null;
		const vaultBasePath = this.app.vault.adapter && this.app.vault.adapter.basePath;
		const pdfPath = vaultBasePath ? __recto_library_setup.findImportedPdfVaultPath(vaultBasePath, this.getValidatedBaseFolder(), info) : "";
		const absolute = pdfPath ? __recto_library_setup.resolveVaultRelativeAbsolutePath(vaultBasePath, pdfPath) : "";
		if (!absolute) return null;
		return {
			...this.getZoteroFieldsFromTask(info),
			recordId, folder: recordId, path: absolute, source: "local",
			name: info.sourceFileName || info.originalName || `${info.stem}.pdf`,
		};
	},

	// T82-D-S：启动延迟 / 打开 Hub / 设置页「立即同步」共用。自动路径静默降级，不弹错。
	// T83-A：未点过「一键导入」不开静默导入；路径探测与冷却判定仍可走，但这里直接跳过整轮。
	async maybeRunZoteroAutoCheck(options = {}) {
		return await this.withOperationContext("maybeRunZoteroAutoCheck", operation => this.maybeRunZoteroAutoCheckScoped({ ...options, operation }));
	},

	async maybeRunZoteroAutoCheckScoped(options = {}) {
		const force = !!options.force;
		if (!__recto_zotero_database.resolveZoteroLibraryImportOptIn({
			optedIn: this.zoteroLibraryImportOptedIn === true,
			folderMap: this.folderMap,
		})) {
			return { skipped: true, reason: "not-opted-in" };
		}
		const decision = __recto_zotero_database.shouldRunZoteroAutoCheck({
			lastCheckAt: this.zoteroLastAutoCheckAt,
			now: Date.now(),
			cooldownMs: __recto_zotero_database.ZOTERO_AUTO_CHECK_COOLDOWN_MS,
			force,
		});
		if (!decision.run) return { skipped: true, reason: decision.reason };
		// 这道门在 beginOperation 之前，走不到那边的忙碌提示；不补一句的话，用户在设置页点
		// 「立即同步」撞上别的任务时是彻底静默的。自动轮询（force = false）照旧沉默。
		if (this.activeOperation) {
			if (force) __recto_ui_i18n.showRectoNotice(__recto_ui_i18n.rectoUiText("recovery.active", { label: __recto_hub_progress.localizeBatchDisplayText(this.activeOperation.label, "progress.defaultLabel") }), { tone: "attention" });
			return { skipped: true, reason: "busy" };
		}
		if (!this.hasNodeSqlite || !this.settings.sourceFolder) {
			return { skipped: true, reason: "not-configured" };
		}
		if (!this.getValidatedBaseFolder()) return { skipped: true, reason: "no-base" };

		let mtimeMs = null;
		try {
			mtimeMs = __recto_runtime.fs.statSync(this.getZoteroDatabasePath()).mtimeMs;
		} catch (error) {
			this.persistZoteroAutoCheckState({ status: "degraded" });
			await this.save().catch(() => {});
			this.refreshSettingsStatusIfOpen();
			return { skipped: true, reason: "mtime-unreadable", degraded: true };
		}

		const vaultBasePath = this.app?.vault?.adapter?.basePath || "";
		// SQLite mtime 不能代表附件下载完成；每次到期检查都扫描 storage（仍受六小时冷却约束）。

		const operation = this.beginOperation("Zotero 自动同步", { silent: true, operation: options.operation });
		if (!operation) return { skipped: true, reason: "busy" };
		try {
			this.assertZoteroStorageRootAccessible();
			// 扫描、分类刷新、新建与补复制共用一次元数据快照。
			const metadata = await this.readZoteroMetadata({ operation });
			const plan = await this.getPdfScanPlan({
				signal: operation.controller.signal, operation,
				requireMetadata: true,
				quiet: true,
				metadata,
			});
			this.throwIfUnloaded(operation);
			const classification = __recto_zotero_intake.classifyZoteroAutoImportCandidates(plan, this.folderMap);
			const syncPlan = this.buildZoteroSyncPlan(metadata);
			this.applyZoteroSyncPlanSilently(syncPlan);
			for (const task of classification.refreshTasks) {
				const info = this.folderMap[task.recordId];
				if (info && task.verifiedSourceRename) {
					info.sourceFileName = task.sourceFileName;
					info.zoteroSyncState = "active";
					info.zoteroPdfContentHash = task.contentHash;
				}
			}

			let imported = 0;
			let importResult = null;
			const repairTasks = classification.refreshTasks.filter(task => {
				const info = this.folderMap[task.recordId || task.folder];
				return info && info.zoteroSyncState === "active" && (info.zoteroPdfImportPending
					|| !__recto_library_setup.findImportedPdfVaultPath(vaultBasePath, this.getValidatedBaseFolder(), info));
			});
			const importTasks = [...classification.silentNewTasks, ...repairTasks];
			if (importTasks.length) {
				importResult = await this.commitZoteroImportTasks(importTasks, {
					operation,
					quickNotesByAttachment: metadata.quickNotesByAttachment,
					progress: null,
					skipConfirm: true,
					quiet: true,
					manageOperation: false,
				});
				imported = importResult && importResult.imported ? importResult.imported : 0;
			}

			this.throwIfUnloaded(operation);
			const incomplete = importTasks.length > 0 && (!importResult || importResult.status !== "completed" || importResult.mismatchedPdfs > 0);
			await this.save(); // 先持久化论文对象，再生成可重建的索引投影。
			let projectionFailed = false;
			try { await this.writePaperJsonlIndex({ operation }); this.zoteroImportProjectionPending = false; }
			catch { projectionFailed = true; this.zoteroImportProjectionPending = true; }
			this.throwIfUnloaded(operation);
			const degraded = incomplete || projectionFailed
				|| Object.entries(this.folderMap || {}).some(([recordId, info]) => info && !__recto_library_intake.isLocalPaperRecord(info, recordId)
					&& info.zoteroSyncState !== "orphaned" && info.zoteroPdfImportPending);
			this.persistZoteroAutoCheckState({
				lastCheckAt: Date.now(),
				mtimeMs: degraded ? null : mtimeMs,
				status: degraded ? "degraded" : "ok",
				pendingAmbiguous: classification.pendingAmbiguous,
				pendingOrphaned: (syncPlan.orphaned || []).length,
			});
			await this.save();
			this.safeRefreshHubViews();
			this.refreshSettingsStatusIfOpen();

			const pending = classification.pendingAmbiguous + (syncPlan.orphaned || []).length;
			const parts = [];
			// Results use the toast; actionable changes already have their own settings row.
			__recto_ui_i18n.setRectoInlineFeedback(this, "sync", "");
			if (imported > 0) parts.push(__recto_ui_i18n.rectoUiText("import.autoAdded", { count: imported }));
			if (pending > 0) parts.push(__recto_ui_i18n.rectoUiText("import.pending", { count: pending }));
			if (force && degraded) {
				__recto_ui_i18n.showRectoNotice(__recto_ui_i18n.rectoUiText("import.checkFailed"), { tone: "error" });
			} else if (force && parts.length) {
				__recto_ui_i18n.showRectoNotice(__recto_ui_i18n.rectoUiText(pending ? "notice.syncAttention" : "notice.syncAdded", { count: pending || imported }), { tone: pending ? "attention" : "success" });
			} else if (force) {
				__recto_ui_i18n.showRectoNotice(__recto_ui_i18n.rectoUiText("import.noChanges"), { tone: "success" });
			}
			return {
				imported,
				degraded,
				pendingAmbiguous: classification.pendingAmbiguous,
				pendingOrphaned: (syncPlan.orphaned || []).length,
				importResult,
			};
		} catch (error) {
			// 自动路径一律不弹错：锁库、网盘暂不可读、运行时无 sqlite 都记状态等下一轮。
			this.persistZoteroAutoCheckState({ status: "degraded" });
			await this.save().catch(() => {});
			this.refreshSettingsStatusIfOpen();
			if (force) {
				// 自动轮询继续静默；用户主动点「立即同步」时，瞬时占用也要给出可执行的下一步。
				__recto_ui_i18n.showRectoNotice(__recto_zotero_database.getZoteroUserFacingErrorMessage(error, __recto_ui_i18n.rectoUiText("import.checkFailed")), { tone: "error" });
			}
			return {
				degraded: true,
				transient: __recto_zotero_database.isZoteroAutoCheckTransientError(error),
				error: __recto_diagnostics.getSanitizedErrorMessage(error),
			};
		} finally {
			this.finishOperation(operation);
		}
	},

	async resolveZoteroPendingConfirmations(hostEl = null) {
		return await this.withOperationContext("resolveZoteroPendingConfirmations", operation => this.resolveZoteroPendingConfirmationsScoped(hostEl, operation));
	},

	async resolveZoteroPendingConfirmationsScoped(hostEl = null, owner = this.operationScope?.getStore()) {
		if (!this.hasNodeSqlite) {
			__recto_ui_i18n.showRectoNotice(__recto_ui_i18n.rectoUiText("import.runtimeUnsupported"), { tone: "attention" });
			return null;
		}
		if (!this.getValidatedBaseFolderOrNotice()) return null;
		const operation = this.beginOperation("处理 Zotero 待确认项", { operation: owner });
		if (!operation) return null;
		try {
			this.assertZoteroStorageRootAccessible();
			const plan = await this.getPdfScanPlan({
				signal: operation.controller.signal, operation,
				requireMetadata: true,
			});
			this.throwIfUnloaded(operation);
			let imported = 0;
			let importIncomplete = false;
			if (plan.ambiguousGroups.length) {
				const chosen = await this.chooseZoteroPdfTasks({ tasks: [], ambiguousGroups: plan.ambiguousGroups });
				this.throwIfUnloaded(operation);
				if (chosen == null) {
				} else if (chosen.length) {
					const result = await this.commitZoteroImportTasks(chosen, {
						operation,
						quickNotesByAttachment: plan.quickNotesByAttachment,
						progress: null,
						hostEl,
						skipConfirm: false,
						quiet: true,
						manageOperation: false,
					});
					imported = result && result.imported ? result.imported : 0;
					importIncomplete = !result || result.status !== "completed" || result.mismatchedPdfs > 0;
				}
			}
			// 用户选择和复制可能已更新记录；同步计划必须基于导入后的对象与当前元数据。
			this.throwIfUnloaded(operation);
			const syncPlan = this.buildZoteroSyncPlan(await this.readZoteroMetadata({ operation }));
			if (syncPlan.orphaned.length || syncPlan.missingPdfs.length) {
				const action = await this.chooseZoteroSyncAction(syncPlan);
				this.throwIfUnloaded(operation);
				if (action) {
					const deleteRecordIds = __recto_zotero_metadata.uniqueStrings(action.deleteRecordIds)
						.filter(id => syncPlan.orphaned.some(item => item.recordId === id));
					this.preflightTrashRecords(deleteRecordIds);
					this.applyZoteroSyncPlanSilently(syncPlan);
					let removed = 0;
					const failedRemovals = [];
					for (const recordId of deleteRecordIds) {
						const info = this.folderMap[recordId];
						try {
							this.throwIfUnloaded(operation);
							await this.trashSyncedPaperArtifacts(info, { operation, recordId });
							this.throwIfUnloaded(operation);
							delete this.folderMap[recordId];
							this.convertedFolders = this.convertedFolders.filter(id => id !== recordId);
							removed++;
						} catch (error) {
							this.throwIfUnloaded(operation);
							failedRemovals.push((info?.stem || recordId) + ": " + __recto_ui_i18n.rectoUiText("import.trashFailed"));
						}
					}
					__recto_ui_i18n.setRectoInlineFeedback(this, "results", failedRemovals.join("\n"));
					__recto_ui_i18n.setRectoInlineFeedback(this, "sync", __recto_ui_i18n.rectoUiText("import.trashDone", { count: removed }));
				}
			}
			const freshPlan = await this.getPdfScanPlan({
				signal: operation.controller.signal, operation,
				requireMetadata: true,
				quiet: true,
			});
			this.throwIfUnloaded(operation);
			const freshSync = this.buildZoteroSyncPlan(await this.readZoteroMetadata({ operation }));
			const classification = __recto_zotero_intake.classifyZoteroAutoImportCandidates(freshPlan, this.folderMap);
			const degraded = importIncomplete || [...freshSync.matched, ...freshSync.missingPdfs]
				.some(item => this.folderMap[item.recordId]?.zoteroPdfImportPending);
			this.persistZoteroAutoCheckState({
				pendingAmbiguous: classification.pendingAmbiguous,
				pendingOrphaned: (freshSync.orphaned || []).length,
				status: degraded ? "degraded" : "ok",
				mtimeMs: null,
				lastCheckAt: Date.now(),
			});
			await this.save();
			await this.writePaperJsonlIndex({ operation });
			this.safeRefreshHubViews();
			this.refreshSettingsStatusIfOpen();
			__recto_ui_i18n.showRectoNotice(degraded ? __recto_ui_i18n.rectoUiText("import.checkFailed") : imported ? __recto_ui_i18n.rectoUiText("notice.syncAdded", { count: imported }) : __recto_ui_i18n.rectoUiText("import.noChanges"), { tone: degraded ? "attention" : "success" });
			return { imported, degraded };
		} catch (error) {
			this.persistZoteroAutoCheckState({ status: "degraded", mtimeMs: null });
			await this.save().catch(() => {});
			this.refreshSettingsStatusIfOpen();
			__recto_ui_i18n.setRectoInlineFeedback(this, "sync", __recto_zotero_database.getZoteroUserFacingErrorMessage(error, __recto_ui_i18n.rectoUiText("import.pendingFailed")));
			return null;
		} finally {
			this.finishOperation(operation);
		}
	},

	refreshSettingsStatusIfOpen() {
		const tabs = this.app && this.app.setting && this.app.setting.pluginTabs;
		const tab = Array.isArray(tabs)
			? tabs.find(item => item && item.plugin === this)
			: null;
		if (!tab) return;
		// 后台自动检查也会改变待确认数，所以这里连那一行一起定点刷新（同样不重绘整页）。
		if (typeof tab.refreshZoteroPendingRow === "function") tab.refreshZoteroPendingRow();
		// 论文库文件夹可能刚被 Obsidian 改名（trackBaseFolderRename），或刚被检测出指错了。
		if (typeof tab.refreshBaseFolderRow === "function") tab.refreshBaseFolderRow();
		if (typeof tab.refreshAllSetupStatus === "function") tab.refreshAllSetupStatus();
		if (typeof tab.refreshZoteroSourceDescription === "function") tab.refreshZoteroSourceDescription();
	},

	refreshSettingsTabIfOpen(options = {}) {
		const tabs = this.app && this.app.setting && this.app.setting.pluginTabs;
		const tab = Array.isArray(tabs)
			? tabs.find(item => item && item.plugin === this)
			: null;
		if (tab && typeof tab.display === "function") {
			const host = tab.containerEl;
			const scrollTop = options.preserveUiFocus && host ? host.scrollTop : null;
			const active = typeof document !== "undefined" ? document.activeElement : null;
			const keepLanguageFocus = !!(options.preserveUiFocus && active && host && host.contains
				&& host.contains(active) && active.closest && active.closest(".recto-settings-language"));
			tab.display();
			if (scrollTop != null && host) host.scrollTop = scrollTop;
			if (keepLanguageFocus && host && host.querySelector) {
				const select = host.querySelector(".recto-settings-language select");
				if (select && select.focus) select.focus();
			}
			return;
		}
		this.refreshSettingsStatusIfOpen();
	},

	async markZoteroLibraryImportOptedIn() {
		if (this.zoteroLibraryImportOptedIn) return false;
		this.zoteroLibraryImportOptedIn = true;
		await this.save().catch(() => {});
		this.refreshSettingsTabIfOpen();
		return true;
	},

	async handleReadingStatusClick(event) {
		const target = event && event.target;
		const control = target && typeof target.closest === "function"
			? target.closest(".recto-reading-status")
			: null;
		if (!control) return false;
		const readingKey = __recto_library_paths.decodeReadingKey(control.getAttribute("data-reading-key"));
		if (!readingKey) return false;
		event.preventDefault();
		event.stopPropagation();
		const scrollPosition = __recto_library_paths.captureReadingScrollPosition(control);
		const changed = await this.cycleReadingStatusByKey(readingKey);
		__recto_library_paths.restoreReadingScrollPosition(scrollPosition);
		return !!changed;
	},

	getZoteroIndexEntries(recordIds = null) {
		const base = this.getValidatedBaseFolder();
		const out = [];
		const records = recordIds === null ? Object.entries(this.folderMap || {})
			: [...new Set(recordIds)].map(id => [id, this.folderMap?.[id]]);
		for (const [folder, info] of records) {
			if (!info || !info.stem) continue;
			if (info.zoteroSyncState === "orphaned") continue;
			const converted = info.conversionStatus !== "unconverted"
				|| (this.convertedFolders || []).includes(folder);
			const summaryPath = converted ? this.getSummaryPathForStem(info.stem) : "";
			const vaultBasePath = this.app && this.app.vault && this.app.vault.adapter
				? this.app.vault.adapter.basePath
				: "";
			const pdfPath = vaultBasePath ? __recto_library_setup.findImportedPdfVaultPath(vaultBasePath, base, info) : "";
			const summary = summaryPath ? this.readSummaryMeta(summaryPath) : { meta: {}, brief: "" };
			const fm = summary.meta;
			// T106：分类以 Recto 自有字段为准，没有时用 Zotero 原型（套改名规则）。
			const collectionFields = __recto_zotero_metadata.describeRectoCollectionParts(__recto_zotero_metadata.resolveRectoCollectionParts(info, this.rectoCollections, folder));
			const collections = collectionFields.paths;
			const readingKey = this.getReadingStateKey(info, folder);
			const zoteroMetadata = __recto_zotero_metadata.normalizeZoteroItemMetadata(info.zoteroMetadata);
			const zoteroAuthors = __recto_zotero_metadata.getZoteroMetadataAuthors(zoteroMetadata);
			out.push({
				recordId: folder,
				folder,
				stem: info.stem,
				summaryPath,
				pdfPath,
				// 标题只取原文原型。摘要 frontmatter 的 filename 是旧版 AI 现编的「简短中文论文名」，
				// 它连中文原文的论文也会另造一个短名，导致 Hub 一点「译」标题就变（T81 第三轮修）。
				// 后端 prompt 已不再索取该字段，这里对存量摘要也一并停止读取。
				title: info.zoteroTitle || info.stem,
				year: __recto_zotero_metadata.getZoteroPublicationDate(zoteroMetadata, info.year).slice(0, 4),
				venue: __recto_zotero_metadata.getZoteroMetadataVenue(zoteroMetadata) || fm.venue || "",
				authors: zoteroAuthors.length ? zoteroAuthors : (fm.authors || []),
				zoteroMetadata,
				category: fm.category || "",
				keywords: fm.keywords || [],
				summaryBrief: summary.brief,
				zoteroTitle: info.zoteroTitle || "",
				frontmatterTitle: fm.title || "",
				collections,
				zoteroCollectionPathParts: collectionFields.parts,
				rectoCollectionOverride: __recto_zotero_metadata.hasRectoCollectionOverride(info) && !__recto_library_intake.isLocalPaperRecord(info, folder),
				readingKey,
				readingStatus: this.getReadingStatus(readingKey),
				paperFlags: __recto_hub_model.normalizeHubPaperFlags(this.paperFlags?.[folder]),
				conversionStatus: converted ? "converted" : "unconverted",
				translationQuality: info.translationQuality || null,
				unrecognizedSymbolCount: info.unrecognizedSymbolCount,
				// T86-C：Hub 的「最近」三个轴。前两个在论文对象里，第三个在平行表里；
				// 缺席一律留空，`resolveHubEntryActivity` 会让它沉底。
				importedAt: info.zoteroImportedAt || "",
				convertedAt: info.convertedAt || "",
				readingTouchedAt: (readingKey && this.readingTouchedAt ? this.readingTouchedAt[readingKey] : "") || "",
			});
		}
		return out;
	},

	async cycleReadingStatusByKey(readingKey) {
		const entries = this.getZoteroIndexEntries();
		if (!entries.some(entry => entry.readingKey === readingKey)) {
			__recto_ui_i18n.showRectoNotice(__recto_ui_i18n.rectoUiText("hub.recordMissing"), { tone: "attention" });
			return null;
		}
		const next = __recto_library_paths.getNextReadingStatus(this.getReadingStatus(readingKey));
		this.setReadingStatus(readingKey, next);
		await this.save();
		await this.writePaperJsonlIndex();
		return next;
	},

	buildZoteroSyncPlan(metadata) {
		const plan = { matched: [], missingPdfs: [], orphaned: [] };
		for (const [recordId, info] of Object.entries(this.folderMap || {})) {
			if (!info || !info.stem) continue;
			// T100：本地论文没有 Zotero 附件可对账，绝不能因为「Zotero 里找不到」被标成 orphaned。
			if (__recto_library_intake.isLocalPaperRecord(info, recordId)) continue;
			const attachmentKey = info.zoteroAttachmentKey || String(recordId).split("::")[0];
			const zotero = metadata.byAttachment[attachmentKey];
			if (!zotero) {
				const item = { recordId, info, attachmentKey };
				plan.orphaned.push(item);
				continue;
			}
			const normalized = __recto_zotero_metadata.normalizeZoteroCollectionFields(zotero);
			const item = { recordId, info, zotero: normalized, attachmentKey };
			if (!this.hasCurrentZoteroSourcePdf(recordId, info, normalized)) {
				plan.missingPdfs.push(item);
			} else {
				plan.matched.push(item);
			}
		}
		return plan;
	},

	async chooseZoteroSyncAction(plan) {
		if (!plan.missingPdfs.length && !plan.orphaned.length) {
			return { deleteRecordIds: [] };
		}
		return await new Promise(resolve => {
			new __recto_modals.ZoteroSyncPreviewModal(this, plan, resolve).open();
		});
	},
};


module.exports = methods;