"use strict";

// Markdown block projection, sidecars, PDF maps, and image geometry

// Extracted from main.js lines 5482-6107.

const __recto_backend_model = require("../backend/model.js");
const __recto_document_alignment = require("./alignment.js");
const __recto_document_metadata = require("./metadata.js");
const __recto_reader_compare = require("../reader/compare.js");
const __recto_runtime = require("../runtime.js");
const __recto_ui_i18n = require("../ui/i18n.js");

// 把一份普通 Markdown 合成为「无页 Sidecar」，好让它原样走现有翻译链路（分批、逐段完整性
// 校验、重试、对齐产物全部复用，后端除计价外零新代码）。
//
// **无页 Sidecar 是契约合法的**，所以不需要 Sidecar v2、不触碰 Ship order 那条「契约级变更必须
// 插件先发」的红线：`validateRectoSidecar` 对 `block.pageIndex` 与 `block.bbox` 都是「!== null
// 才校验」，`pages` 也只要求是数组。（`tools/sidecar-v1.js` 那句 no pages 是解析适配器的
// 约束，不是消费端契约。）
//
// **合成器刻意粗糙，那是优点不是妥协**：不做 reference_list 判别、不把表格对象化、不追求
// preserve 精度——那些论文规则对 web clip 无所谓。它只保证一件事：**渲染回来要和原文一样**。
// 因为译文写回用的是同一套渲染规则，而那些渲染器**自己会补** `#`、代码围栏和 `$$`，所以标题的
// text 必须不含 `#`、代码正文必须不含围栏——多补一次就写出 `## ## 标题`。
// `tests/markdown-sidecar-v1.test.js` 用 round-trip（真实写回渲染 + source-fallback）钉死这条。
//
// 只用四种块，全部对照渲染器选定；列表**整块当段落**而不是 list 类型——list 的渲染器给每一项
// 固定补 `- `，会把有序列表 `1. 2. 3.` 写成 `- - -`，整块当段落则原始前缀留在文本里，有序无序都保真。
const RECTO_MD_PROJECTION_ANCHORED = "anchored";
const RECTO_MD_PROJECTION_OMITTED = "omitted";
const RECTO_MD_ATX_PATTERN = /^(#{1,6})\s+(.*)$/;
const RECTO_MD_FENCE_PATTERN = /^(\s*)(`{3,}|~{3,})(.*)$/;
const RECTO_MD_MATH_FENCE_PATTERN = /^\s*\$\$\s*$/;
const RECTO_MD_INLINE_MATH_PATTERN = /^\s*\$\$([\s\S]+)\$\$\s*$/;

/** YAML frontmatter 整块跳过：它是用户自己的元数据，不该被送去翻译，也不该出现在译文里。 */
function stripRectoMarkdownFrontMatter(text) {
	if (!/^---\n/.test(text)) return { frontMatter: "", body: text };
	const lines = text.split("\n");
	for (let index = 1; index < lines.length; index++) {
		if (lines[index].trim() === "---") {
			return { frontMatter: lines.slice(0, index + 1).join("\n"), body: lines.slice(index + 1).join("\n") };
		}
	}
	return { frontMatter: "", body: text };
}

/**
 * 切块。空行分段，但**围栏内部的空行不分段**——否则一个带空行的代码块会被劈成两半，
 * 后半截还会被当成散文送去翻译（既花钱又出错，是这里最贵的一种 bug）。
 */
function splitRectoMarkdownBlocks(body) {
	const lines = String(body == null ? "" : body).replace(/\r\n?/g, "\n").split("\n");
	const blocks = [];
	let buffer = [];
	// `endLine` 是这一块在 body 里的最后一行下标。锚点写回靠它**按行号**插入而不是回头做文本
	// 匹配——块就是从这些行切出来的，行号天然对得上；文本匹配遇到重复段落会插错地方，而那是
	// 在改用户自己的文件。
	let bufferEnd = -1;
	const flush = () => {
		const text = buffer.join("\n").trim();
		const endLine = bufferEnd;
		buffer = [];
		bufferEnd = -1;
		if (!text) return;
		const inline = text.match(RECTO_MD_INLINE_MATH_PATTERN);
		blocks.push(inline && !inline[1].includes("$$")
			? { kind: "formula", text, endLine }
			: { kind: "paragraph", text, endLine });
	};
	for (let index = 0; index < lines.length; index++) {
		const line = lines[index];
		const fence = line.match(RECTO_MD_FENCE_PATTERN);
		if (fence) {
			flush();
			const marker = fence[2];
			const language = fence[3].trim();
			const closePattern = new RegExp(`^\\s*${marker[0] === "~" ? "~" : "\`"}{${marker.length},}\\s*$`);
			const collected = [];
			index++;
			while (index < lines.length && !closePattern.test(lines[index])) collected.push(lines[index++]);
			// 未闭合的围栏一直吃到文末——那是原文的问题，吃到文末仍比把代码劈成散文安全。
			blocks.push({ kind: "code", language, text: collected.join("\n"), endLine: index });
			continue;
		}
		if (RECTO_MD_MATH_FENCE_PATTERN.test(line)) {
			flush();
			const collected = [];
			index++;
			while (index < lines.length && !RECTO_MD_MATH_FENCE_PATTERN.test(lines[index])) collected.push(lines[index++]);
			blocks.push({ kind: "formula", text: `$$\n${collected.join("\n").trim()}\n$$`, endLine: index });
			continue;
		}
		const heading = line.match(RECTO_MD_ATX_PATTERN);
		if (heading) {
			flush();
			const title = heading[2].trim().replace(/\s+#+\s*$/, "");
			if (title) blocks.push({ kind: "title", level: heading[1].length, text: title, endLine: index });
			continue;
		}
		if (!line.trim()) { flush(); continue; }
		buffer.push(line);
		bufferEnd = index;
	}
	flush();
	return blocks;
}

/**
 * T84-S：把 `^rc-NNNNNN` 补进**用户自己的原文**。这是本条唯一会改用户文件的动作，只在锚点
 * 开关打开时发生，且只加在能承载锚点的块（title / paragraph）的最后一行末尾——代码围栏与
 * `$$` 块内加锚点会破坏渲染。
 *
 * 逐行改而不是整篇重渲染：重渲染虽然 round-trip 测试证明「≈ 原文」，但那是 ≈ 不是 =，
 * frontmatter、缩进、行尾空白都可能被抹平。**改用户的文件只接受精确操作。**
 * 已经带过锚点的行直接跳过，重复翻译不会叠出第二个锚点。
 */
function buildRectoAnchoredMarkdown(markdown, blocks) {
	const text = String(markdown == null ? "" : markdown).replace(/\r\n?/g, "\n");
	const { frontMatter, body } = stripRectoMarkdownFrontMatter(text);
	const lines = body.split("\n");
	let changed = false;
	for (const block of blocks || []) {
		if (!block || block.projection !== RECTO_MD_PROJECTION_ANCHORED) continue;
		const at = Number(block.endLine);
		if (!Number.isInteger(at) || at < 0 || at >= lines.length) continue;
		const line = lines[at];
		if (typeof line !== "string" || !line.trim()) continue;
		if (__recto_document_alignment.RECTO_ALIGNMENT_ANCHOR_PATTERN.test(line)) continue;
		lines[at] = `${line} ^rc-${String(block.ordinal).padStart(__recto_backend_model.RECTO_ANCHOR_WIDTH, "0")}`;
		changed = true;
	}
	return { markdown: `${frontMatter ? `${frontMatter}\n` : ""}${lines.join("\n")}`, changed };
}

/**
 * 能不能承载锚点是**块类型决定的，不是开关决定的**：`^rc-000001` 只能挂在一行文本末尾，代码
 * 围栏内部与 `$$…$$` 块里放不进去——渲染器因此不给这两类补锚点，若仍标成 anchored，
 * `validateRectoTranslationAlignment` 会以「锚点缺失」整篇拒绝。它们本来就是 preserve、两侧
 * 文本逐字相同，双栏对照不靠它们定位，所以一律 omitted 不是损失。
 */
function rectoMarkdownBlockCanCarryAnchor(kind) {
	return kind === "title" || kind === "paragraph";
}

function buildRectoMarkdownSidecarBlock(piece, ordinal, sourceRevisionId, writeAnchors) {
	const normalized = {
		version: 1,
		visible: true,
		projection: writeAnchors && rectoMarkdownBlockCanCarryAnchor(piece.kind)
			? RECTO_MD_PROJECTION_ANCHORED
			: RECTO_MD_PROJECTION_OMITTED,
		outputOrder: ordinal,
		text: "",
	};
	const block = {
		id: `${sourceRevisionId}:block:${String(ordinal).padStart(__recto_backend_model.RECTO_ANCHOR_WIDTH, "0")}`,
		ordinal,
		pageIndex: null,
		bbox: null,
		normalized,
		content: {},
		contentObject: null,
	};
	if (piece.kind === "title") {
		block.type = "title";
		// 渲染器按 level 自己补 `#`，所以这里只放标题文字。
		normalized.text = piece.text;
		normalized.heading = { level: Math.max(1, Math.min(6, Number(piece.level) || 2)) };
		block.content = { text: piece.text, headingLevel: normalized.heading.level };
		return block;
	}
	if (piece.kind === "code") {
		block.type = "code";
		// 渲染器自己补围栏；取正文时读的是 content.text。
		block.content = { text: piece.text, codeLanguage: piece.language || "" };
		normalized.text = piece.text;
		return block;
	}
	if (piece.kind === "formula") {
		block.type = "formula";
		// 取 LaTeX 时先看 content.math，没有就把 content.text 的 `$$` 剥掉。
		block.content = { text: piece.text };
		normalized.text = piece.text;
		return block;
	}
	block.type = "paragraph";
	normalized.text = piece.text;
	block.content = { text: piece.text };
	return block;
}

/**
 * 合成入口。UUID 由调用方传入而不是在这里生成——纯核不产生随机数，否则单测不可复现。
 */
function buildRectoSidecarFromMarkdown(markdown, options = {}) {
	const documentId = __recto_document_metadata.normalizeRectoUuid(options.documentId);
	const sourceRevisionId = __recto_document_metadata.normalizeRectoUuid(options.sourceRevisionId);
	if (!documentId || !sourceRevisionId) throw new Error("合成 Sidecar 需要合法的 documentId 与 sourceRevisionId");
	const { frontMatter, body } = stripRectoMarkdownFrontMatter(String(markdown == null ? "" : markdown).replace(/\r\n?/g, "\n"));
	const pieces = splitRectoMarkdownBlocks(body);
	const blocks = pieces.map((piece, index) => buildRectoMarkdownSidecarBlock(piece, index, sourceRevisionId, !!options.writeAnchors));
	// 「哪一行该补锚点」只有这里知道（endLine 来自切块、projection 来自块类型），所以一起交出去，
	// 免得写锚点那一步再切一次块、切出不一样的结果。
	const anchorPlan = pieces.map((piece, index) => ({
		ordinal: index,
		endLine: piece.endLine,
		projection: blocks[index].normalized.projection,
	}));
	return {
		anchorPlan,
		sidecar: {
			schema: "recto-sidecar",
			version: 1,
			document: { id: documentId },
			sourceRevision: { id: sourceRevisionId, documentId },
			// 无页：这正是本条要的形状，后端据此改走「按字符算等效页数」那条计价分支。
			pages: [],
			blocks,
			resources: [],
			relations: [],
			derivations: [],
			// 能力状态**如实全部 missing**：这份 sidecar 除了文本什么都没有。不是走过场——
			// validateRectoSidecar 会校验取值域，而下游（PDF 对照、跨页粘合）本来就该从这里
			// 看出「这条路不通」。
			capabilities: {
				pageAnchors: "missing",
				bboxAnchors: "missing",
				pageSizes: "missing",
				semanticEnrichment: "missing",
				layoutReadingOrder: "missing",
				layoutGroups: "missing",
				blockFragments: "missing",
				titleDetectionMetadata: "missing",
				resourceReferences: "missing",
				evidenceSnapshot: "missing",
			},
			degradedReasons: ["synthesized-from-markdown"],
		},
		frontMatter,
		blockCount: blocks.length,
	};
}

function normalizeRectoPdfBbox(value) {
	return Array.isArray(value) && value.length === 4 && value.every(item => Number.isFinite(Number(item)))
		? value.map(Number)
		: null;
}

// 块序号 → { pageIndex, bbox, fragments }。缺 pageIndex 记为 null（后续降级不跳），bbox 非法记为 null（只跳页不叠框）。
// 跨栏/跨页的段落在 PDF 上占多片：片列表只认后端 Sidecar 的 fragments（插件不自行推断），缺字段就退回单片。
function buildRectoPdfBlockMap(sidecar) {
	const map = new Map();
	const blocks = sidecar && Array.isArray(sidecar.blocks) ? sidecar.blocks : [];
	for (const block of blocks) {
		if (!block || !Number.isInteger(block.ordinal)) continue;
		const bbox = normalizeRectoPdfBbox(block.bbox);
		const pageIndex = Number.isInteger(block.pageIndex) ? block.pageIndex : null;
		const declared = (Array.isArray(block.fragments) ? block.fragments : [])
			.map(fragment => ({
				pageIndex: Number.isInteger(fragment && fragment.pageIndex) ? fragment.pageIndex : null,
				bbox: normalizeRectoPdfBbox(fragment && fragment.bbox),
			}))
			.filter(fragment => fragment.pageIndex !== null && fragment.bbox);
		const single = pageIndex !== null && bbox ? [{ pageIndex, bbox }] : [];
		map.set(block.ordinal, {
			pageIndex,
			bbox,
			fragments: declared.length > 1 ? declared : single,
		});
	}
	return map;
}

// 块序号 → 跳转目标。pageNumber 为 1 基（#page=N 用）；缺块/缺页各有明确状态，绝不猜页。
// fragments 为该块在 PDF 上的全部片，首片即 pageNumber/bbox 所指（跳转与居中始终以首片为准）。
function resolveRectoPdfTarget(blockMap, ordinal) {
	const info = blockMap && typeof blockMap.get === "function" ? blockMap.get(Number(ordinal)) : null;
	if (!info) return { status: "unknown-block" };
	if (info.pageIndex === null) return { status: "no-page" };
	return { status: "ok", pageNumber: info.pageIndex + 1, bbox: info.bbox || null, fragments: info.fragments || [] };
}

// 0-1000 归一化 bbox → 页元素像素矩形。y 轴向下（与 Sidecar 一致，spike 已实测确认）。
// 取不到几何（页宽高为 0）时返回 null，调用方据此退回「只跳页、不叠框」。
function computeRectoPdfBoxRect(bbox, pageWidth, pageHeight) {
	if (!Array.isArray(bbox) || bbox.length !== 4) return null;
	if (!(pageWidth > 0) || !(pageHeight > 0)) return null;
	const [x0, y0, x1, y1] = bbox.map(Number);
	if ([x0, y0, x1, y1].some(v => !Number.isFinite(v))) return null;
	return {
		left: Math.min(x0, x1) / 1000 * pageWidth,
		top: Math.min(y0, y1) / 1000 * pageHeight,
		width: Math.abs(x1 - x0) / 1000 * pageWidth,
		height: Math.abs(y1 - y0) / 1000 * pageHeight,
	};
}

// 同步滚动的 PDF 侧节点：把 md 里真有锚点的块按页归组，页内保持文档阅读序。
function buildRectoPdfPageOrder(blockMap, anchoredOrdinals) {
	const byPage = new Map();
	if (!blockMap || typeof blockMap.forEach !== "function") return byPage;
	const ordinals = [...blockMap.keys()]
		.filter(ordinal => !anchoredOrdinals || anchoredOrdinals.has(ordinal))
		.sort((left, right) => left - right);
	for (const ordinal of ordinals) {
		const info = blockMap.get(ordinal);
		if (!info || info.pageIndex === null) continue;
		if (!byPage.has(info.pageIndex)) byPage.set(info.pageIndex, []);
		byPage.get(info.pageIndex).push(ordinal);
	}
	return byPage;
}

// PDF 侧每个块的同步位置：页内按阅读序均匀推进，而不是块的真实 y。
// 双栏论文的阅读顺序在垂直方向不单调——左栏读到底要跳回右栏顶，实测该篇 333 个相邻块对中有 13 次回退、
// 最大 567px（几乎一整页）；直接用真实 y 会让 PDF 每页往回跳一次，正是 T63 要消除的那种跳。
// 按阅读序推进则严格单调、连续；实测 334 个锚定块用此位置居中后，块的真实区域 0 次落在 800px 视口外。
function computeRectoPdfBlockTops(pageOrder, pageGeometry) {
	const tops = new Map();
	if (!pageOrder || !pageGeometry) return tops;
	for (const [pageIndex, ordinals] of pageOrder) {
		const page = pageGeometry.get(pageIndex);
		if (!page || !(page.height > 0)) continue;
		const last = ordinals.length - 1;
		ordinals.forEach((ordinal, index) => {
			const ratio = last > 0 ? index / last : 0;
			tops.set(ordinal, page.top + ratio * page.height * __recto_reader_compare.RECTO_PDF_PAGE_FILL);
		});
	}
	return tops;
}

// —— T66 图片按 PDF 占页宽缩放：把「图在 PDF 里占页面多宽」映射成 md 里的显示宽度 ——
// 数据全来自 Sidecar：块 bbox 给「占页宽比例」，资源 media.pixelWidth 给「自然像素宽」（用于只缩不放）。
// 覆盖所有引用图片资源的截图块（图片/图表/表格/公式），键用资源 path 的 basename，与渲染出的 <img> src 对齐。
const RECTO_IMAGE_MIN_WIDTH_PX = 48;
const RECTO_IMAGE_BLOCK_TYPES = new Set(["image", "chart", "table", "formula"]);

function basenameRectoResourcePath(path) {
	const clean = String(path || "").replace(/\\/g, "/");
	const name = clean.slice(clean.lastIndexOf("/") + 1);
	return name || null;
}

// 从渲染出的 <img> src（可能是 app://host/xxx.jpg?1700000000 形式）取出文件名 basename，与资源键对齐。
function decodeRectoImageName(src) {
	if (!src) return null;
	let value = String(src);
	const query = value.indexOf("?");
	if (query >= 0) value = value.slice(0, query);
	value = value.slice(value.lastIndexOf("/") + 1);
	try { value = decodeURIComponent(value); } catch (error) { /* 解码失败保留原文 */ }
	return value || null;
}

// 正文栏宽检测（方案A）：md 把双栏正文拉直铺满整列，图却按整页宽缩，会让图内文字远小于正文。
// 故图片改按「它所在正文栏的宽度」归一——每页取正文类块 bbox 宽度的中位数为该页栏宽（双栏≈0.42、
// 单栏≈0.85），样本不足退回全文中位数，全无正文则退回整页宽（即旧行为）。
const RECTO_COLUMN_TEXT_TYPES = new Set(["text", "paragraph", "title", "list"]);
const RECTO_COLUMN_MIN_SAMPLES = 3;

function medianRectoFraction(values) {
	if (!Array.isArray(values) || !values.length) return null;
	const sorted = [...values].sort((a, b) => a - b);
	return sorted[Math.floor(sorted.length / 2)];
}

function computeRectoColumnFractions(blocks) {
	const list = Array.isArray(blocks) ? blocks : [];
	const byPage = new Map();
	const all = [];
	for (const block of list) {
		if (!block || !RECTO_COLUMN_TEXT_TYPES.has(block.type)) continue;
		const bbox = normalizeRectoPdfBbox(block.bbox);
		if (!bbox) continue;
		const frac = Math.abs(bbox[2] - bbox[0]) / 1000;
		if (!(frac > 0)) continue;
		all.push(frac);
		if (!Number.isInteger(block.pageIndex)) continue;
		if (!byPage.has(block.pageIndex)) byPage.set(block.pageIndex, []);
		byPage.get(block.pageIndex).push(frac);
	}
	const perPage = new Map();
	for (const [pageIndex, values] of byPage) {
		if (values.length >= RECTO_COLUMN_MIN_SAMPLES) perPage.set(pageIndex, medianRectoFraction(values));
	}
	return { perPage, docMedian: medianRectoFraction(all) };
}

// 资源文件名 basename → { widthRatio 显示宽相对列宽的比例, naturalWidth 自然像素宽 }。
// widthRatio = 图占页宽 / √栏宽：整页宽归一(÷1，偏小)与栏宽归一(÷栏宽，偏大)的几何中点——双栏一行字少、
// md 一行字多，栏宽归一会让图偏大，几何中点把满栏图收到约「√栏宽」列宽（双栏满栏图≈0.65 列，视觉更平衡）。
// 资源 → 引用它的块：先看关系（块→资源），再看内容对象表示（representation.resourceId）。
function buildRectoImageWidthMap(sidecar) {
	const map = new Map();
	const blocks = sidecar && Array.isArray(sidecar.blocks) ? sidecar.blocks : [];
	const resources = sidecar && Array.isArray(sidecar.resources) ? sidecar.resources : [];
	const relations = sidecar && Array.isArray(sidecar.relations) ? sidecar.relations : [];
	const columns = computeRectoColumnFractions(blocks);
	const blockById = new Map();
	for (const block of blocks) if (block && block.id) blockById.set(block.id, block);
	const blockIdByResourceId = new Map();
	for (const relation of relations) {
		if (relation && relation.to && relation.to.kind === "resource" && relation.to.id
			&& relation.fromBlockId && !blockIdByResourceId.has(relation.to.id)) {
			blockIdByResourceId.set(relation.to.id, relation.fromBlockId);
		}
	}
	for (const block of blocks) {
		const reps = block && block.contentObject && Array.isArray(block.contentObject.representations)
			? block.contentObject.representations : [];
		for (const rep of reps) {
			if (rep && rep.resourceId && block.id && !blockIdByResourceId.has(rep.resourceId)) blockIdByResourceId.set(rep.resourceId, block.id);
		}
	}
	for (const resource of resources) {
		if (!resource || !resource.id || !resource.media) continue;
		const naturalWidth = Number(resource.media.pixelWidth);
		if (!Number.isFinite(naturalWidth) || naturalWidth <= 0) continue;
		const block = blockById.get(blockIdByResourceId.get(resource.id));
		const codeSnapshot = block?.type === "code" && block.contentObject?.preferredRepresentation === "code-snapshot"
			&& block.contentObject.representations?.some(rep => rep.kind === "code-snapshot" && rep.status === "available" && rep.resourceId === resource.id);
		if (!block || (!RECTO_IMAGE_BLOCK_TYPES.has(block.type) && !codeSnapshot)) continue;
		const bbox = normalizeRectoPdfBbox(block.bbox);
		if (!bbox) continue;
		const figureFraction = Math.abs(bbox[2] - bbox[0]) / 1000;
		if (!(figureFraction > 0)) continue;
		const columnFraction = (Number.isInteger(block.pageIndex) && columns.perPage.get(block.pageIndex)) || columns.docMedian || 1;
		const widthRatio = columnFraction > 0 ? figureFraction / Math.sqrt(columnFraction) : figureFraction;
		if (!(widthRatio > 0)) continue;
		const name = basenameRectoResourcePath(resource.path);
		if (name) map.set(name, { widthRatio, naturalWidth });
	}
	return map;
}

// 显示宽 = clamp(相对栏宽比例×容器宽, 最小宽, min(容器宽, 自然宽))。只缩不放：绝不超过自然像素宽；
// 最小宽也不超过自然宽，避免把本就很小的图标硬撑大糊掉。比例可 >1（跨栏图）时被容器宽夹到满列。
// 参数非法时返回 null（调用方据此不动这张图）。
function computeRectoImageDisplayWidth(entry, containerWidth, minWidth) {
	if (!entry) return null;
	const ratio = Number(entry.widthRatio);
	const natural = Number(entry.naturalWidth);
	const container = Number(containerWidth);
	if (!(ratio > 0) || !(natural > 0) || !(container > 0)) return null;
	const upper = Math.min(container, natural);
	const floor = Number(minWidth);
	const lower = Math.min(Number.isFinite(floor) && floor > 0 ? floor : 0, upper);
	const width = Math.max(lower, Math.min(ratio * container, upper));
	return Math.round(width);
}

// 图片只依赖当前文档自己的原文关联，与全局翻译目标无关。普通笔记不因同目录有 Sidecar 而接管。
function resolveRectoImageSourcePath(sourcePath, artifacts = {}, metadata = {}, hasSource = () => false) {
	const clean = value => {
		const path = String(value || "").replace(/\\/g, "/");
		return path && !path.startsWith("/") && !path.includes(":") && !path.split("/").includes("..") && /\.md$/i.test(path)
			? __recto_runtime.obsidian.normalizePath(path) : null;
	};
	const current = clean(sourcePath);
	if (!current) return null;
	for (const [source, entry] of Object.entries(artifacts || {})) {
		if (source !== current && !Object.values(entry?.translations || {}).some(record => record?.path === current)) continue;
		const path = clean(source);
		return path && hasSource(path) ? path : null;
	}
	if (metadata?.[__recto_document_alignment.RECTO_TRANSLATION_SOURCE_PATH_KEY]) {
		const path = clean(metadata[__recto_document_alignment.RECTO_TRANSLATION_SOURCE_PATH_KEY]);
		return path && hasSource(path) ? path : null;
	}
	const slash = current.lastIndexOf("/"), name = current.slice(slash + 1);
	if (/^src-.+\.md$/i.test(name) || __recto_document_alignment.resolveRectoPaperStem(name)) return current;
	// 无登记的旧产物：只在确有同 stem 的 src 原文时兼容目标前缀，不将 ja-普通笔记误认作论文。
	const base = name.slice(0, -3);
	for (let i = base.indexOf("-"); i > 0; i = base.indexOf("-", i + 1)) {
		const prefix = base.slice(0, i);
		const language = __recto_document_metadata.normalizeDocumentLanguage(prefix === "zh" ? "zh-Hans" : prefix === "zht" ? "zh-Hant" : prefix);
		if (!language || language.prefix !== prefix || !base.slice(i + 1)) continue;
		const candidate = current.slice(0, slash + 1) + "src-" + base.slice(i + 1) + ".md";
		if (hasSource(candidate)) return candidate;
	}
	return null;
}

function hasRectoManualImageSize(el) {
	return !!el && ["width", "height"].some(key => !!el.getAttribute?.(key) || !!el.style?.getPropertyValue(key));
}

// 校验 Sidecar 与当前 md 的修订绑定是否一致；不一致必须拒绝，不能对着错的坐标跳页。
function checkRectoPdfSidecarBinding(sidecar, binding) {
	if (!sidecar || sidecar.schema !== "recto-sidecar" || sidecar.version !== 1) return "sidecar-invalid";
	if (!binding || !binding.documentId || !binding.sourceRevisionId) return "binding-missing";
	if ((sidecar.document && sidecar.document.id) !== binding.documentId) return "document-mismatch";
	if ((sidecar.sourceRevision && sidecar.sourceRevision.id) !== binding.sourceRevisionId) return "revision-mismatch";
	return "";
}

function describeRectoPdfBindingIssue(issue) {
	if (issue === "sidecar-invalid") return __recto_ui_i18n.rectoUiText("compare.pdfBindingInvalid");
	if (issue === "binding-missing") return __recto_ui_i18n.rectoUiText("compare.pdfBindingMissing");
	if (issue === "document-mismatch") return __recto_ui_i18n.rectoUiText("compare.pdfDocumentMismatch");
	if (issue === "revision-mismatch") return __recto_ui_i18n.rectoUiText("compare.pdfRevisionMismatch");
	return "";
}

// 源码/实时预览视图点击时按行定位块：复用 lookupRectoAlignmentPair 的二分查找。
function buildRectoPdfLineIndex(markdown) {
	const blocks = __recto_document_alignment.scanRectoAlignmentBlocks(markdown);
	const bySourceLine = blocks
		.map(block => ({ ordinal: block.ordinal, ordinalText: block.ordinalText, source: { startLine: block.startLine } }))
		.sort((left, right) => left.source.startLine - right.source.startLine);
	return { bySourceLine };
}

const RECTO_PRIVATE_ARTIFACT_KEYS = new Set([
	"provider", "provideraccount", "providercalls", "providermetadata", "providertype", "providerusagesummary",
	"vendor", "vendorname", "requested", "actual", "requestedmodel", "actualmodel", "model",
	"modelangle", "modelcategory", "modelconfidence", "modeltitlemetadata", "providerlevel",
]);

function assertRectoPublicArtifactContract(value) {
	const stack = [value];
	const seen = new Set();
	while (stack.length) {
		const current = stack.pop();
		if (!current || typeof current !== "object" || seen.has(current)) continue;
		seen.add(current);
		if (Array.isArray(current)) {
			for (const item of current) stack.push(item);
			continue;
		}
		for (const [key, nested] of Object.entries(current)) {
			if (RECTO_PRIVATE_ARTIFACT_KEYS.has(String(key).toLowerCase())) throw new Error(`Recto 公共产物包含后端字段: ${key}`);
			stack.push(nested);
		}
	}
	return value;
}

function validateRectoSidecar(sidecar) {
	if (!sidecar || typeof sidecar !== "object" || sidecar.schema !== "recto-sidecar" || sidecar.version !== 1) throw new Error("Sidecar schema/version 不受支持");
	const documentId = __recto_document_metadata.normalizeRectoUuid(sidecar.document && sidecar.document.id);
	const sourceRevisionId = __recto_document_metadata.normalizeRectoUuid(sidecar.sourceRevision && sidecar.sourceRevision.id);
	if (!documentId || !sourceRevisionId || sidecar.sourceRevision.documentId !== documentId) throw new Error("Sidecar 文档或来源修订身份无效");
	const sourceSha256 = sidecar.sourceRevision.source && sidecar.sourceRevision.source.sha256;
	if (sourceSha256 && !/^[a-f0-9]{64}$/.test(String(sourceSha256))) throw new Error("Sidecar 来源哈希无效");
	if (!Array.isArray(sidecar.pages) || !Array.isArray(sidecar.blocks) || !Array.isArray(sidecar.resources)
		|| !Array.isArray(sidecar.relations) || !Array.isArray(sidecar.derivations)) throw new Error("Sidecar 核心集合缺失");
	if (sidecar.blocks.length > __recto_backend_model.RECTO_MAX_BLOCKS || sidecar.resources.length > __recto_backend_model.RECTO_MAX_RESOURCES) throw new Error("Sidecar 对象数量超限");
	const pageIndexes = new Set();
	for (const page of sidecar.pages) {
		if (!Number.isInteger(page && page.index) || page.index < 0 || pageIndexes.has(page.index)) throw new Error("Sidecar 页面身份无效或重复");
		pageIndexes.add(page.index);
	}
	const blockIds = new Set();
	for (const block of sidecar.blocks) {
		if (!Number.isInteger(block && block.ordinal) || block.ordinal < 0) throw new Error("Sidecar 块序号无效");
		const suffix = String(block.ordinal).padStart(__recto_backend_model.RECTO_ANCHOR_WIDTH, "0");
		if (block.id !== `${sourceRevisionId}:block:${suffix}` || blockIds.has(block.id)) throw new Error("Sidecar 块身份无效或重复");
		if (block.pageIndex !== null && !pageIndexes.has(block.pageIndex)) throw new Error("Sidecar 块引用未知页面");
		if (block.bbox !== null && (!Array.isArray(block.bbox) || block.bbox.length !== 4
			|| block.bbox.some(value => !Number.isFinite(Number(value)) || Number(value) < 0 || Number(value) > 1000)
			|| Number(block.bbox[2]) <= Number(block.bbox[0]) || Number(block.bbox[3]) <= Number(block.bbox[1]))) throw new Error("Sidecar 块 bbox 无效");
		blockIds.add(block.id);
	}
	if (sidecar.structureRepair != null) {
		if (!sidecar.structureRepair || sidecar.structureRepair.version !== 1 || sidecar.structureRepair.ruleset !== "recto-text-structure-v1" || !sidecar.structureRepair.report) {
			throw new Error("Sidecar 文本结构修复契约无效");
		}
		const outputOrders = new Set();
		let anchoredBlocks = 0;
		let omittedBlocks = 0;
		for (const block of sidecar.blocks) {
			const normalized = block.normalized;
			if (!normalized || normalized.version !== 1 || typeof normalized.visible !== "boolean" || !["anchored", "omitted"].includes(normalized.projection)) {
				throw new Error("Sidecar 规范化块契约无效");
			}
			if (normalized.visible) {
				if (!Number.isInteger(normalized.outputOrder) || normalized.outputOrder < 0 || outputOrders.has(normalized.outputOrder)) throw new Error("Sidecar 规范化阅读序无效");
				outputOrders.add(normalized.outputOrder);
			} else if (normalized.outputOrder !== null) throw new Error("Sidecar 过滤块不应占用阅读序");
			if (normalized.projection === "anchored" && !normalized.visible) throw new Error("Sidecar 过滤块不应声明 Markdown 锚点");
			if (normalized.projection === "anchored") anchoredBlocks++;
			else omittedBlocks++;
		}
		const report = sidecar.structureRepair.report;
		for (let index = 0; index < outputOrders.size; index++) if (!outputOrders.has(index)) throw new Error("Sidecar 规范化阅读序不连续");
		if (Number(report.totalBlocks) !== sidecar.blocks.length
			|| Number(report.visibleBlocks) !== outputOrders.size
			|| Number(report.hiddenBlocks) !== sidecar.blocks.length - outputOrders.size
			|| Number(report.anchoredBlocks) !== anchoredBlocks
			|| Number(report.omittedBlocks) !== omittedBlocks) throw new Error("Sidecar 文本结构统计不一致");
		const expectedProjectionCapability = omittedBlocks ? "partial" : "complete";
		if (!sidecar.capabilities || sidecar.capabilities.markdownProjection !== expectedProjectionCapability) {
			throw new Error("Sidecar Markdown 投影能力与块级声明不一致");
		}
	}
	const resourcePaths = new Set();
	const resourceIds = new Set();
	for (const resource of sidecar.resources) {
		const clean = String((resource && resource.path) || "").replace(/\\/g, "/");
		if (!clean || clean.startsWith("/") || /^[A-Za-z]:/.test(clean) || clean.split("/").some(part => !part || part === "." || part === "..")) throw new Error("Sidecar 资源路径不安全");
		if (!resource.id || resourceIds.has(resource.id) || resourcePaths.has(clean)) throw new Error("Sidecar 资源身份或路径重复");
		if (resource.media != null) {
			const media = resource.media;
			if (!media || !String(media.mimeType || "").startsWith("image/") || !Number.isSafeInteger(Number(media.sizeBytes)) || Number(media.sizeBytes) < 0
				|| !/^[a-f0-9]{64}$/.test(String(media.sha256 || ""))) throw new Error("Sidecar 资源媒体元数据无效");
			const dimensions = [media.pixelWidth, media.pixelHeight, media.aspectRatio];
			if (dimensions.some(value => value != null) && (!Number.isInteger(Number(media.pixelWidth)) || Number(media.pixelWidth) <= 0
				|| !Number.isInteger(Number(media.pixelHeight)) || Number(media.pixelHeight) <= 0
				|| !Number.isFinite(Number(media.aspectRatio)) || Number(media.aspectRatio) <= 0)) throw new Error("Sidecar 资源图片尺寸无效");
		}
		resourceIds.add(resource.id);
		resourcePaths.add(clean);
	}
	const relationIds = new Set();
	for (const relation of sidecar.relations) {
		if (!relation || !blockIds.has(relation.fromBlockId) || !relation.to || !["resource", "evidence"].includes(relation.to.kind)) throw new Error("Sidecar 关系无效");
		if (!relation.id || relationIds.has(relation.id)) throw new Error("Sidecar 关系身份无效或重复");
		if (relation.to.kind === "resource" && !resourceIds.has(relation.to.id)) throw new Error("Sidecar 关系引用未知资源");
		if (relation.to.kind === "evidence" && !String(relation.to.ref || "").trim()) throw new Error("Sidecar 证据关系缺少引用");
		relationIds.add(relation.id);
	}
	if (sidecar.contentObjectification != null) {
		const contract = sidecar.contentObjectification;
		if (!contract || contract.version !== 1 || contract.ruleset !== "recto-content-objects-v1" || !contract.report || !Array.isArray(contract.groups)) throw new Error("Sidecar 内容对象契约无效");
		const objectBlocks = sidecar.blocks.filter(block => ["formula", "table", "image", "chart"].includes(block.type) || (block.type === "code" && block.contentObject));
		const partIds = new Set();
		for (const block of objectBlocks) {
			const object = block.contentObject;
			if (!object || object.version !== 1 || object.blockId !== block.id || object.kind !== block.type || !Array.isArray(object.parts) || !Array.isArray(object.representations)) throw new Error("Sidecar 块内容对象无效");
			for (const part of object.parts) {
				if (!part || !part.id || partIds.has(part.id) || part.parentBlockId !== block.id || !["caption", "footnote"].includes(part.kind) || !String(part.text || "").trim()) throw new Error("Sidecar 内容对象组成部分无效");
				partIds.add(part.id);
			}
			for (const representation of object.representations) {
				if (!representation || !representation.kind) throw new Error("Sidecar 内容对象表示无效");
				if (representation.resourceId && !resourceIds.has(representation.resourceId)) throw new Error("Sidecar 内容对象引用未知资源");
			}
			if (object.preferredRepresentation !== "pdf-source-region" && !object.representations.some(item => item.kind === object.preferredRepresentation)) throw new Error("Sidecar 内容对象默认表示缺失");
		}
		for (const group of contract.groups) {
			if (!group || group.kind !== "compound-figure-candidate" || group.status !== "candidate" || !Array.isArray(group.memberBlockIds) || group.memberBlockIds.length < 2
				|| group.memberBlockIds.some(id => !blockIds.has(id)) || !partIds.has(group.captionPartId) || !group.evidence
				|| !relationIds.has(group.evidence.captionEvidenceRelationId) || !Array.isArray(group.evidence.captionBbox) || group.evidence.captionBbox.length !== 4) throw new Error("Sidecar 复合图候选关系无效");
		}
		if (Number(contract.report.objects) !== objectBlocks.length || Number(contract.report.compoundFigureCandidates) !== contract.groups.length) throw new Error("Sidecar 内容对象统计不一致");
	}
	const capabilities = sidecar.capabilities;
	if (!capabilities || typeof capabilities !== "object" || Object.values(capabilities).some(value => !["complete", "partial", "missing"].includes(value))) throw new Error("Sidecar 能力状态无效");
	return { sidecar, documentId, sourceRevisionId, resourcePaths };
}

Object.defineProperty(module.exports, "RECTO_MD_PROJECTION_ANCHORED", {
	enumerable: true,
	configurable: true,
	get() { return RECTO_MD_PROJECTION_ANCHORED; },
});
Object.defineProperty(module.exports, "RECTO_MD_PROJECTION_OMITTED", {
	enumerable: true,
	configurable: true,
	get() { return RECTO_MD_PROJECTION_OMITTED; },
});
Object.defineProperty(module.exports, "RECTO_MD_ATX_PATTERN", {
	enumerable: true,
	configurable: true,
	get() { return RECTO_MD_ATX_PATTERN; },
});
Object.defineProperty(module.exports, "RECTO_MD_FENCE_PATTERN", {
	enumerable: true,
	configurable: true,
	get() { return RECTO_MD_FENCE_PATTERN; },
});
Object.defineProperty(module.exports, "RECTO_MD_MATH_FENCE_PATTERN", {
	enumerable: true,
	configurable: true,
	get() { return RECTO_MD_MATH_FENCE_PATTERN; },
});
Object.defineProperty(module.exports, "RECTO_MD_INLINE_MATH_PATTERN", {
	enumerable: true,
	configurable: true,
	get() { return RECTO_MD_INLINE_MATH_PATTERN; },
});
Object.defineProperty(module.exports, "stripRectoMarkdownFrontMatter", {
	enumerable: true,
	configurable: true,
	get() { return stripRectoMarkdownFrontMatter; },
});
Object.defineProperty(module.exports, "splitRectoMarkdownBlocks", {
	enumerable: true,
	configurable: true,
	get() { return splitRectoMarkdownBlocks; },
});
Object.defineProperty(module.exports, "buildRectoAnchoredMarkdown", {
	enumerable: true,
	configurable: true,
	get() { return buildRectoAnchoredMarkdown; },
});
Object.defineProperty(module.exports, "rectoMarkdownBlockCanCarryAnchor", {
	enumerable: true,
	configurable: true,
	get() { return rectoMarkdownBlockCanCarryAnchor; },
});
Object.defineProperty(module.exports, "buildRectoMarkdownSidecarBlock", {
	enumerable: true,
	configurable: true,
	get() { return buildRectoMarkdownSidecarBlock; },
});
Object.defineProperty(module.exports, "buildRectoSidecarFromMarkdown", {
	enumerable: true,
	configurable: true,
	get() { return buildRectoSidecarFromMarkdown; },
});
Object.defineProperty(module.exports, "normalizeRectoPdfBbox", {
	enumerable: true,
	configurable: true,
	get() { return normalizeRectoPdfBbox; },
});
Object.defineProperty(module.exports, "buildRectoPdfBlockMap", {
	enumerable: true,
	configurable: true,
	get() { return buildRectoPdfBlockMap; },
});
Object.defineProperty(module.exports, "resolveRectoPdfTarget", {
	enumerable: true,
	configurable: true,
	get() { return resolveRectoPdfTarget; },
});
Object.defineProperty(module.exports, "computeRectoPdfBoxRect", {
	enumerable: true,
	configurable: true,
	get() { return computeRectoPdfBoxRect; },
});
Object.defineProperty(module.exports, "buildRectoPdfPageOrder", {
	enumerable: true,
	configurable: true,
	get() { return buildRectoPdfPageOrder; },
});
Object.defineProperty(module.exports, "computeRectoPdfBlockTops", {
	enumerable: true,
	configurable: true,
	get() { return computeRectoPdfBlockTops; },
});
Object.defineProperty(module.exports, "RECTO_IMAGE_MIN_WIDTH_PX", {
	enumerable: true,
	configurable: true,
	get() { return RECTO_IMAGE_MIN_WIDTH_PX; },
});
Object.defineProperty(module.exports, "RECTO_IMAGE_BLOCK_TYPES", {
	enumerable: true,
	configurable: true,
	get() { return RECTO_IMAGE_BLOCK_TYPES; },
});
Object.defineProperty(module.exports, "basenameRectoResourcePath", {
	enumerable: true,
	configurable: true,
	get() { return basenameRectoResourcePath; },
});
Object.defineProperty(module.exports, "decodeRectoImageName", {
	enumerable: true,
	configurable: true,
	get() { return decodeRectoImageName; },
});
Object.defineProperty(module.exports, "RECTO_COLUMN_TEXT_TYPES", {
	enumerable: true,
	configurable: true,
	get() { return RECTO_COLUMN_TEXT_TYPES; },
});
Object.defineProperty(module.exports, "RECTO_COLUMN_MIN_SAMPLES", {
	enumerable: true,
	configurable: true,
	get() { return RECTO_COLUMN_MIN_SAMPLES; },
});
Object.defineProperty(module.exports, "medianRectoFraction", {
	enumerable: true,
	configurable: true,
	get() { return medianRectoFraction; },
});
Object.defineProperty(module.exports, "computeRectoColumnFractions", {
	enumerable: true,
	configurable: true,
	get() { return computeRectoColumnFractions; },
});
Object.defineProperty(module.exports, "buildRectoImageWidthMap", {
	enumerable: true,
	configurable: true,
	get() { return buildRectoImageWidthMap; },
});
Object.defineProperty(module.exports, "computeRectoImageDisplayWidth", {
	enumerable: true,
	configurable: true,
	get() { return computeRectoImageDisplayWidth; },
});
Object.defineProperty(module.exports, "resolveRectoImageSourcePath", {
	enumerable: true,
	configurable: true,
	get() { return resolveRectoImageSourcePath; },
});
Object.defineProperty(module.exports, "hasRectoManualImageSize", {
	enumerable: true,
	configurable: true,
	get() { return hasRectoManualImageSize; },
});
Object.defineProperty(module.exports, "checkRectoPdfSidecarBinding", {
	enumerable: true,
	configurable: true,
	get() { return checkRectoPdfSidecarBinding; },
});
Object.defineProperty(module.exports, "describeRectoPdfBindingIssue", {
	enumerable: true,
	configurable: true,
	get() { return describeRectoPdfBindingIssue; },
});
Object.defineProperty(module.exports, "buildRectoPdfLineIndex", {
	enumerable: true,
	configurable: true,
	get() { return buildRectoPdfLineIndex; },
});
Object.defineProperty(module.exports, "RECTO_PRIVATE_ARTIFACT_KEYS", {
	enumerable: true,
	configurable: true,
	get() { return RECTO_PRIVATE_ARTIFACT_KEYS; },
});
Object.defineProperty(module.exports, "assertRectoPublicArtifactContract", {
	enumerable: true,
	configurable: true,
	get() { return assertRectoPublicArtifactContract; },
});
Object.defineProperty(module.exports, "validateRectoSidecar", {
	enumerable: true,
	configurable: true,
	get() { return validateRectoSidecar; },
});