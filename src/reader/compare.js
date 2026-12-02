"use strict";

// Dual-pane/PDF compare sessions, reader actions, selection, and heading navigation

// Extracted from main.js lines 13949-15750.

const __recto_diagnostics = require("../diagnostics.js");
const __recto_document_alignment = require("../document/alignment.js");
const __recto_document_markdown = require("../document/markdown.js");
const __recto_hub_model = require("../hub/model.js");
const __recto_library_citations = require("../library/citations.js");
const __recto_runtime = require("../runtime.js");
const __recto_settings_defaults = require("../settings/defaults.js");
const __recto_ui_brand = require("../ui/brand.js");
const __recto_ui_i18n = require("../ui/i18n.js");

// ═══════════════════════════════════════════════════════════════════
// Plugin
// ═══════════════════════════════════════════════════════════════════

const RECTO_ALIGNED_BLOCK_ATTRIBUTE = "data-recto-block";
const RECTO_ALIGNED_HIGHLIGHT_CLASS = "recto-aligned-block";
const RECTO_ALIGNMENT_REBUILD_DELAY_MS = 150;
const RECTO_DUAL_PANE_DRIVER_IDLE_MS = 200;
// 对齐参考点在视口内的位置：0=顶端，0.5=正中。取 0.4（中偏上），中部文段对照更顺眼。
const RECTO_ALIGN_FOCUS_RATIO = 0.4;
const RECTO_PDF_FLASH_CLASS = "recto-pdf-flash";
const RECTO_PDF_FLASH_REMOVE_MS = 1500;
// 同步滚动时页内阅读序占页高的比例：留一点余量，末块不至于压在页缝上。
const RECTO_PDF_PAGE_FILL = 0.95;
// 点击后暂停连续同步的窗口：避免点击引起的 md 光标滚动驱动 PDF，从而保证「只高亮不动」与居中落点不被拉走。
const RECTO_PDF_CLICK_SUPPRESS_MS = 600;
// T67 开关边栏/拖窗口中线时栏宽在动画期持续变化。用 ResizeObserver 认 offsetWidth 变化判「缩放中」，
// 缩放期间解绑联动避免两栏互相重排抖动；停止 250ms（>实测动画帧内最大间隔 ~182ms）后判定缩放结束、恢复联动。
const RECTO_RESIZE_SETTLE_MS = 250;

// —— md 侧位置量测：双栏（T53/T63）与 PDF 对照（T65）共用同一套，避免两处实现漂移 ——

// 用什么坐标系：阅读视图=渲染像素；编辑视图有 editor.cm 时=coordsAtPos 像素；否则=源码行。
function resolveRectoMdCoord(view) {
	if (!view || typeof view.getMode !== "function") return null;
	if (view.getMode() === "preview") return "reading-pixel";
	const cm = view.editor && view.editor.cm;
	return cm && typeof cm.coordsAtPos === "function" ? "editor-pixel" : "editor-line";
}

function getRectoMdScroller(view) {
	if (!view || !view.containerEl) return null;
	return view.containerEl.querySelector(view.getMode() === "preview" ? ".markdown-preview-view" : ".cm-scroller");
}

// 量出当前渲染出来的对齐块在滚动内容里的像素 top。阅读视图懒渲染，只有视口附近约十几个块在 DOM，
// 但对齐只需在视口附近成立，这已足够。
function measureRectoReadingBlockTops(view, scroller) {
	const tops = new Map();
	if (!view || !scroller || view.getMode() !== "preview") return tops;
	const originTop = scroller.getBoundingClientRect().top - scroller.scrollTop;
	for (const el of view.containerEl.querySelectorAll(`[${RECTO_ALIGNED_BLOCK_ATTRIBUTE}]`)) {
		const ordinal = Number(el.getAttribute(RECTO_ALIGNED_BLOCK_ATTRIBUTE));
		if (!Number.isInteger(ordinal) || tops.has(ordinal)) continue; // 一对多派生取首个
		tops.set(ordinal, el.getBoundingClientRect().top - originTop);
	}
	return tops;
}

// 编辑视图（实时预览/源码）用 editor.cm.coordsAtPos 量视口内块的真实渲染像素 top——公式/图片的
// 实际高度就来自这里，行坐标拿不到。这是唯一的 CM6 未公开内部依赖（只读 coordsAtPos + viewport），
// 取不到时上层自动回退源码行、不崩。
function measureRectoEditorBlockTops(view, scroller, pairs, side) {
	const positions = new Map();
	const editor = view && view.editor;
	const cm = editor && editor.cm;
	if (!cm || !scroller || !Array.isArray(pairs)) return positions;
	const originTop = scroller.getBoundingClientRect().top - scroller.scrollTop;
	const viewport = cm.viewport; // CM6 已渲染的 offset 范围，把 coordsAtPos 限制在视口附近（约十几块）
	for (const pair of pairs) {
		let offset;
		try { offset = editor.posToOffset({ line: pair[side].startLine, ch: 0 }); }
		catch (error) { continue; }
		if (viewport && (offset < viewport.from || offset > viewport.to)) continue;
		const coords = cm.coordsAtPos(offset);
		if (coords && !positions.has(pair.ordinal)) positions.set(pair.ordinal, coords.top - originTop);
	}
	return positions;
}

function isRectoDualPaneIntact(states) {
	if (!Array.isArray(states) || states.length !== 2) return false;
	return states.every(state => Boolean(state)
		&& state.connected === true
		&& Boolean(state.expectedPath)
		&& state.filePath === state.expectedPath);
}

function describeRectoAlignmentBlocker(map) {
	const issues = map && Array.isArray(map.issues) ? map.issues : [];
	if (issues.includes("source-binding-missing") || issues.includes("translation-binding-missing")) return __recto_ui_i18n.rectoUiText("compare.alignmentBindingMissing");
	if (issues.includes("document-mismatch")) return __recto_ui_i18n.rectoUiText("compare.alignmentDocumentMismatch");
	if (issues.includes("revision-mismatch")) return __recto_ui_i18n.rectoUiText("compare.alignmentRevisionMismatch");
	if (!map || !map.stats || (!map.stats.pairs && !map.sourceEdited)) return __recto_ui_i18n.rectoUiText("compare.alignmentNoAnchors");
	return "";
}

// 中文论文的正文本身就写成 ch-，缺少 en- 不代表原文丢失；只有派生译文才带翻译标记。
function describeRectoMissingPartner(side, isTranslation) {
	if (side === "source") return __recto_ui_i18n.rectoUiText("compare.translationMissing");
	return __recto_ui_i18n.rectoUiText(isTranslation ? "compare.sourcePartnerMissing" : "compare.chineseNoTranslation");
}

function describeRectoAlignmentDegradation(map) {
	const stats = map && map.stats;
	if (!stats) return "";
	const parts = [];
	if (stats.unmatchedSource) parts.push(__recto_ui_i18n.rectoUiText("compare.unmatchedSource", { count: stats.unmatchedSource }));
	if (stats.unmatchedTranslation) parts.push(__recto_ui_i18n.rectoUiText("compare.unmatchedTranslation", { count: stats.unmatchedTranslation }));
	return parts.join(__recto_ui_i18n.activeRectoUiLocale === "en" ? ", " : "、");
}

// 只把会移动阅读位置的输入用于解除缩放保护；复制、输入文字和横向滚轮都不算。
function isRectoReadingScrollIntent(event, editable = false) {
	if (!event) return false;
	if (event.type === "wheel") return Number.isFinite(event.deltaY) && event.deltaY !== 0 && !event.ctrlKey;
	if (event.type === "touchmove") return !event.touches || event.touches.length === 1;
	if (event.type !== "keydown" || event.altKey || event.isComposing) return false;
	if ((event.ctrlKey || event.metaKey) && !["Home", "End"].includes(event.key)) return false;
	if (event.key === " " || event.key === "Spacebar") return !editable;
	return ["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End"].includes(event.key);
}

function isRectoVerticalScrollbarHit(event, rect, gutter) {
	if (!event || event.button !== 0 || event.pointerType === "touch" || !rect) return false;
	// overlay scrollbar 的布局宽度为 0，保留 12px 命中区；调用者还会检查 target 必须就是滚动容器。
	const edge = Math.max(12, Number(gutter) || 0);
	return event.clientY >= rect.top && event.clientY < rect.bottom
		&& event.clientX >= rect.left && event.clientX < rect.right
		&& (event.clientX < rect.left + edge || event.clientX >= rect.right - edge);
}

// Obsidian 1.13.7 preview: onRender 分批量段落，updateVirtualDisplay 先保旧像素，
// applyScrollDelayed 最后才保源码行。真机采样确认两次跳动发生在这两个原生阶段。
// 只在同一文档的宽度重排中提前量当前屏附近；未知前文沿用宿主高度估计，
// 随每批量测更新滚动像素，使同一源码行在每次绘制前都已回到视口。
class RectoPreviewResizeGuard {
	constructor(view) {
		this.view = view;
		const mode = view.previewMode || view.currentMode;
		this.renderer = mode && mode.renderer;
		this.pending = null;
		this.restores = [];
		this.enabled = false;
	}

	attach() {
		const r = this.renderer;
		if (!r || !r.previewEl || !r.sizerEl || !Array.isArray(r.sections)
			|| !["onResize", "updateVirtualDisplay", "applyScrollDelayed", "applyScroll", "onRendered", "measureSection"].every(key => typeof r[key] === "function")) return false;
		const wrap = (key, callback) => {
			const descriptor = Object.getOwnPropertyDescriptor(r, key), original = r[key];
			const guard = this;
			const wrapped = function (...args) {
				if (!guard.enabled || this !== r) return original.apply(this, args);
				return callback(original, args);
			};
			Object.defineProperty(r, key, { configurable: true, writable: true, value: wrapped });
			this.restores.push(() => {
				if (r[key] !== wrapped) return;
				if (descriptor) Object.defineProperty(r, key, descriptor); else delete r[key];
			});
		};
		try {
			wrap("onResize", (original, args) => {
				if (this.view.getMode() === "preview" && r.previewEl.offsetWidth > 0 && r.previewEl.offsetWidth !== r.renderedWidth) {
					this.pending = Number.isFinite(this.view.scroll) && r.text === r.lastText
						? { line: this.view.scroll, text: r.text, cancelled: false } : null;
				}
				return original.apply(r, args);
			});
			wrap("updateVirtualDisplay", (original, args) => {
				const pending = this.pending;
				if (!pending || pending.cancelled || r.text !== pending.text || r.lastText !== r.text
					|| !r.rendered || this.view.getMode() !== "preview") return original.apply(r, args);
				const anchor = this.findAnchor(pending.line);
				if (!anchor || !this.measureViewport(anchor.index)) return original.apply(r, args);
				let top = this.getTop(anchor);
				if (!Number.isFinite(top)) return original.apply(r, args);
				r.scrolling = true;
				const result = original.call(r, top);
				// 虚拟窗口本身也会量段落；同帧吸收这次量测，避免再留一帧旧位置。
				const measuredTop = this.getTop(anchor);
				if (Number.isFinite(measuredTop) && Math.abs(measuredTop - top) > 0.5) original.call(r, measuredTop);
				return result;
			});
			wrap("applyScrollDelayed", (original, args) => {
				const pending = this.pending;
				if (!pending || !r.rendered || args[0] !== pending.line || args[1] || r.text !== pending.text) return original.apply(r, args);
				// 缩放的延迟保位不能覆盖随后发生的真实阅读操作；其他跳转仍走宿主。
				const apply = () => {
					if (pending.cancelled || this.pending !== pending || r.text !== pending.text) return;
					r.applyScroll(pending.line);
					if (args[2]) args[2]();
					this.pending = null;
				};
				if (!pending.cancelled && r.applyScroll(pending.line)) {
					if (args[2]) args[2]();
					r.onRendered(() => { if (this.pending === pending) this.pending = null; });
				}
				else r.onRendered(apply);
			});
			this.enabled = true;
			return true;
		} catch (error) {
			this.detach(); // 宿主方法不可包装时保持原生行为。
			return false;
		}
	}

	findAnchor(line) {
		let start = 0;
		const sections = this.renderer.sections;
		for (let index = 0; index < sections.length; index++) {
			const section = sections[index];
			if (!Number.isFinite(section.lines) || !Number.isFinite(section.height) || section.height < 0) return null;
			if (start + section.lines > line) return section.rendered && section.shown ? { index, line: line - start, first: start === 0 } : null;
			start += section.lines;
		}
		return null;
	}

	measureViewport(index) {
		const r = this.renderer, sections = r.sections;
		// 前一屏、后两屏，额外最多 40 段；避免为了后段保位同步重排整篇长文。
		let first = index, last = index, before = 0, after = 0;
		while (first > 0 && index - first < 20 && before < r.previewEl.clientHeight) before += sections[--first].height;
		while (last < sections.length - 1 && last - index < 20 && after < r.previewEl.clientHeight * 2) after += sections[++last].height;
		const range = sections.slice(first, last + 1);
		if (!range.every(section => section.rendered && section.el)) return false;
		if (range.some(section => !section.computed)) {
			for (const section of range) r.sizerEl.appendChild(section.el);
			for (const section of range) r.measureSection(section);
		}
		return true;
	}

	getTop(anchor) {
		const r = this.renderer, section = r.sections[anchor.index];
		let top = r.topSpace, estimated = 0;
		for (let i = 0; i < anchor.index; i++) {
			const item = r.sections[i];
			if (!item.shown) continue;
			top += item.height;
			if (!item.computed && item.height === 0) estimated++;
		}
		if (estimated) {
			let sum = 0, count = 0;
			for (const item of r.sections) if (item.height > 0) { sum += item.height; count++; }
			if (count) top += estimated * sum / count;
		}
		let height = section.height;
		if (anchor.first) { height += top; top = 0; }
		let pixel = top + height * anchor.line / section.lines;
		// 与宿主 applyScroll 一样，列表按 data-line 细分，不能把整段列表均分。
		let previous = null, previousLine = 0, perLine = 0;
		for (const item of section.el.querySelectorAll("li[data-line]")) {
			const line = Number.parseInt(item.getAttribute("data-line"), 10);
			if (!Number.isFinite(line) || line < 0 || !item.getClientRects().length
				|| (typeof r.belongsToMe === "function" && !r.belongsToMe(item))) continue;
			if (line > Math.floor(anchor.line)) {
				if (previous && line > previousLine) perLine = (item.getBoundingClientRect().top - previous.getBoundingClientRect().top) / (line - previousLine);
				break;
			}
			previous = item;
			previousLine = line;
		}
		if (previous) {
			const offset = previous.getBoundingClientRect().top - section.el.getBoundingClientRect().top;
			if (!perLine) perLine = (section.height - offset) / (section.lines - previousLine);
			pixel = top + offset + perLine * (anchor.line - previousLine);
		}
		return Math.max(0, pixel);
	}

	cancel() { if (this.pending) this.pending.cancelled = true; }

	detach() {
		this.cancel();
		this.enabled = false;
		for (const restore of this.restores.reverse()) restore();
		this.restores = [];
	}
}

class RectoDualPaneSession {
	constructor(plugin, panes, map) {
		this.plugin = plugin;
		this.panes = panes;
		this.map = map;
		this.driver = null;
		this.driverTimer = null;
		this.pendingSyncSide = null;
		this.pendingFrame = null;
		this.listeners = [];
		this.resizeObserver = null;
		this.resizeTimer = null;
		this.resizing = false;
		this.awaitingScrollIntent = false;
		this.paneWidths = {};
		this.previewResizeGuards = new Map();
	}

	getView(side) {
		const pane = this.panes[side];
		const view = pane && pane.leaf && pane.leaf.view;
		return view && typeof view.getMode === "function" ? view : null;
	}

	attach() {
		for (const side of ["source", "translation"]) {
			const view = this.getView(side);
			if (!view || !view.containerEl) return false;
			const onScroll = event => {
				if (event.target === this.getScroller(side)) this.handleScroll(side);
			};
			const onClick = event => this.handleClick(side, event);
			const onIntent = event => this.handleScrollIntent(side, event);
			view.containerEl.addEventListener("scroll", onScroll, { capture: true, passive: true });
			view.containerEl.addEventListener("click", onClick, { capture: true });
			for (const type of ["wheel", "touchmove", "keydown", "pointerdown"]) {
				view.containerEl.addEventListener(type, onIntent, { capture: true, passive: true });
			}
			this.listeners.push(() => {
				view.containerEl.removeEventListener("scroll", onScroll, { capture: true });
				view.containerEl.removeEventListener("click", onClick, { capture: true });
				for (const type of ["wheel", "touchmove", "keydown", "pointerdown"]) {
					view.containerEl.removeEventListener(type, onIntent, { capture: true });
				}
			});
		}
		this.setupResizeObserver();
		return true;
	}

	detach() {
		for (const remove of this.listeners) {
			try {
				remove();
			} catch (error) {
				console.warn("Recto: detach dual pane listener failed", __recto_diagnostics.getSanitizedErrorMessage(error));
			}
		}
		this.listeners = [];
		if (this.driverTimer) clearTimeout(this.driverTimer);
		this.driverTimer = null;
		this.driver = null;
		if (this.pendingFrame !== null) window.cancelAnimationFrame(this.pendingFrame);
		this.pendingFrame = null;
		this.pendingSyncSide = null;
		if (this.resizeObserver) this.resizeObserver.disconnect();
		this.resizeObserver = null;
		if (this.resizeTimer) clearTimeout(this.resizeTimer);
		this.resizeTimer = null;
		this.resizing = false;
		this.awaitingScrollIntent = false;
		this.paneWidths = {};
		for (const guard of this.previewResizeGuards.values()) guard.detach();
		this.previewResizeGuards.clear();
		this.clearHighlight();
	}

	clearHighlight() {
		for (const el of document.querySelectorAll(`.${RECTO_ALIGNED_HIGHLIGHT_CLASS}`)) {
			el.classList.remove(RECTO_ALIGNED_HIGHLIGHT_CLASS);
		}
	}

	handleScroll(side) {
		if (this.isLayoutSyncPaused()) return;
		const decision = __recto_document_alignment.decideRectoScrollDriver(this.driver, side);
		if (!decision.accept) return;
		this.claimDriver(side);
		this.queueSync(side);
	}

	// T87-1-F：原文/译文也要保护缩放。只恢复接收用户操作，不在 settle 时补滚，
	// 否则 Obsidian 渲染后的延迟 applyScroll 仍可能在 200ms 驱动锁释放后反向拉另一栏。
	setupResizeObserver() {
		this.refreshPreviewResizeGuards();
		const els = [];
		for (const side of ["source", "translation"]) {
			const view = this.getView(side);
			if (!view || !view.containerEl) continue;
			this.paneWidths[side] = view.containerEl.offsetWidth;
			els.push(view.containerEl);
		}
		if (typeof ResizeObserver !== "function" || !els.length) return;
		this.resizeObserver = new ResizeObserver(() => this.observePaneWidths());
		for (const el of els) this.resizeObserver.observe(el);
	}

	observePaneWidths() {
		this.refreshPreviewResizeGuards();
		let changed = false;
		for (const side of ["source", "translation"]) {
			const view = this.getView(side);
			if (!view || !view.containerEl) continue;
			const width = view.containerEl.offsetWidth;
			if (this.paneWidths[side] !== undefined && width !== this.paneWidths[side]) changed = true;
			this.paneWidths[side] = width;
		}
		if (!changed) return false;
		this.resizing = true;
		this.awaitingScrollIntent = true;
		if (this.pendingFrame !== null) window.cancelAnimationFrame(this.pendingFrame);
		this.pendingFrame = null;
		this.pendingSyncSide = null;
		if (this.driverTimer) clearTimeout(this.driverTimer);
		this.driverTimer = null;
		this.driver = null;
		if (this.resizeTimer) clearTimeout(this.resizeTimer);
		this.resizeTimer = setTimeout(() => {
			this.resizeTimer = null;
			if (!this.observePaneWidths()) this.resizing = false;
		}, RECTO_RESIZE_SETTLE_MS);
		return true;
	}

	refreshPreviewResizeGuards() {
		for (const side of ["source", "translation"]) {
			const view = this.getView(side);
			const mode = view && (view.previewMode || (view.getMode() === "preview" && view.currentMode));
			const renderer = mode && mode.renderer;
			const guard = this.previewResizeGuards.get(side);
			// T157：编辑视图有没有 CM6 像素坐标，报给宿主能力探针（去重在插件侧）。
			const editorCoords = view && view.getMode() !== "preview" ? __recto_diagnostics.probeRectoEditorCoords(view) : null;
			if (editorCoords) this.plugin?.noteRectoHostCapability?.("editor_cm", editorCoords);
			if (guard && guard.renderer === renderer) continue;
			if (guard) { guard.detach(); this.previewResizeGuards.delete(side); }
			if (renderer) {
				const next = new RectoPreviewResizeGuard(view);
				const attached = next.attach();
				if (attached) this.previewResizeGuards.set(side, next);
				this.plugin?.noteRectoHostCapability?.("preview_renderer", attached ? "ok" : "missing");
			}
		}
	}

	isLayoutSyncPaused() {
		// scroll / rAF 可能先于 ResizeObserver 到达；在量段落和落滚动前再核一次栏宽。
		this.observePaneWidths();
		return this.resizing || this.awaitingScrollIntent;
	}

	resumeFromReadingIntent(side) {
		this.observePaneWidths();
		for (const guard of this.previewResizeGuards.values()) guard.cancel();
		if (this.resizing) return false;
		this.awaitingScrollIntent = false;
		this.claimDriver(side);
		return true;
	}

	handleScrollIntent(side, event) {
		const scroller = this.getScroller(side);
		const target = event && event.target;
		if (!scroller || !target || (target !== scroller && !scroller.contains(target))) return;
		if (event.type === "pointerdown") {
			if (target !== scroller || scroller.scrollHeight <= scroller.clientHeight
				|| !isRectoVerticalScrollbarHit(event, scroller.getBoundingClientRect(), scroller.offsetWidth - scroller.clientWidth)) return;
		} else {
			if (event.type === "keydown" && target.closest("input, textarea, select, button, a[href]")) return;
			if (!isRectoReadingScrollIntent(event, target.isContentEditable)) return;
		}
		// 输入本身不排同步；等原生滚动真正改变位置再同步，避免吞掉第一个滚轮步进。
		this.resumeFromReadingIntent(side);
	}

	// 被动侧的滚动是我们自己造成的，必须在驱动方停下来之后才交还控制权。
	claimDriver(side) {
		this.driver = side;
		if (this.driverTimer) clearTimeout(this.driverTimer);
		this.driverTimer = setTimeout(() => {
			this.driverTimer = null;
			this.driver = null;
		}, RECTO_DUAL_PANE_DRIVER_IDLE_MS);
	}

	getScroller(side) {
		return getRectoMdScroller(this.getView(side));
	}

	// 每侧用什么坐标系：阅读视图=渲染像素；编辑视图有 editor.cm 时=coordsAtPos 像素；否则=源码行。
	sideCoord(side) {
		return resolveRectoMdCoord(this.getView(side));
	}

	// 每侧的当前滚动位置。像素坐标（阅读/编辑-像素）用滚动容器 scrollTop；无 cm 的编辑视图用 getScroll 行。
	measureSidePosition(side) {
		const coord = this.sideCoord(side);
		if (coord === null) return null;
		if (coord === "editor-line") {
			const mode = this.getView(side).currentMode;
			return mode && typeof mode.getScroll === "function" ? mode.getScroll() : null;
		}
		const scroller = this.getScroller(side);
		return scroller ? scroller.scrollTop : null;
	}

	// 每侧每个对齐块的位置：阅读视图量渲染块像素 top；编辑视图有 cm 时用 coordsAtPos 量真实像素 top；
	// 否则退回对齐表里的源码行。三者与 measureSidePosition/applySidePosition 的坐标系一一对应。
	blockPositions(side) {
		const coord = this.sideCoord(side);
		const list = side === "source" ? (this.map && this.map.bySourceLine) : (this.map && this.map.byTranslationLine);
		if (coord === "reading-pixel") return measureRectoReadingBlockTops(this.getView(side), this.getScroller(side));
		if (coord === "editor-pixel") return measureRectoEditorBlockTops(this.getView(side), this.getScroller(side), list, side);
		const positions = new Map();
		if (Array.isArray(list)) for (const pair of list) positions.set(pair.ordinal, pair[side].startLine);
		return positions;
	}

	// 取两侧都有位置的公共对齐块作节点，按驱动侧坐标升序。两侧坐标系可不同（一侧像素、一侧行）——
	// 折线映射只是两套坐标间的单调函数，混合模式照样连续。
	buildKnots(driverSide, followSide) {
		const driverPos = this.blockPositions(driverSide);
		const followPos = this.blockPositions(followSide);
		const knots = [];
		for (const [ordinal, driver] of driverPos) {
			if (this.map?.syncOrdinals && !this.map.syncOrdinals.has(ordinal)) continue;
			const follow = followPos.get(ordinal);
			if (follow !== undefined) knots.push({ driver, follow });
		}
		knots.sort((left, right) => left.driver - right.driver);
		return knots;
	}

	// 把对侧滚到映射位置：像素坐标设 scrollTop；无 cm 的编辑视图用公开 applyScroll 落行。
	applySidePosition(side, value) {
		const coord = this.sideCoord(side);
		if (coord === null) return;
		if (coord === "editor-line") {
			const mode = this.getView(side).currentMode;
			if (mode && typeof mode.applyScroll === "function") mode.applyScroll(value);
			return;
		}
		const scroller = this.getScroller(side);
		if (scroller) scroller.scrollTop = value;
	}

	// 合帧：一帧内只量一次、只落一次滚动，避免连续滚动事件反复触发对侧重排。
	queueSync(side) {
		if (this.resizing || this.awaitingScrollIntent) return;
		this.pendingSyncSide = side;
		if (this.pendingFrame !== null) return;
		this.pendingFrame = window.requestAnimationFrame(() => {
			this.pendingFrame = null;
			const pending = this.pendingSyncSide;
			this.pendingSyncSide = null;
			if (pending) this.applySync(pending);
		});
	}

	// 对齐参考点：两侧都是像素坐标时从视野顶端过渡到中偏上；任一侧是行坐标（cm 缺失兜底）退回顶端对齐。
	alignAnchor(side, other, driverScroll) {
		if (this.sideCoord(side) === "editor-line" || this.sideCoord(other) === "editor-line") return { driverPx: 0, followPx: 0 };
		const driverScroller = this.getScroller(side);
		const followScroller = this.getScroller(other);
		if (!driverScroller || !followScroller) return { driverPx: 0, followPx: 0 };
		return __recto_document_alignment.computeRectoAlignAnchor(driverScroll, driverScroller.clientHeight, followScroller.clientHeight, RECTO_ALIGN_FOCUS_RATIO);
	}

	applySync(side) {
		if (this.isLayoutSyncPaused()) return;
		const other = side === "source" ? "translation" : "source";
		const driverScroll = this.measureSidePosition(side);
		if (driverScroll === null) return;
		const knots = this.buildKnots(side, other);
		if (!knots.length) { this.applySyncLineFallback(side, other); return; }
		// 把驱动侧「参考线所在的内容位置」喂进映射，对侧按同屏幕比例落位，让参考处文段对齐。
		const anchor = this.alignAnchor(side, other, driverScroll);
		const followContent = __recto_document_alignment.mapRectoKnotScroll(knots, driverScroll + anchor.driverPx);
		if (followContent !== null) this.applySidePosition(other, followContent - anchor.followPx);
	}

	applySyncLineFallback(side, other) {
		const view = this.getView(side);
		const mode = view && view.currentMode;
		if (!mode || typeof mode.getScroll !== "function") return;
		const target = __recto_document_alignment.resolveRectoAlignmentScroll(this.map, side, mode.getScroll());
		if (target) this.scrollTo(other, target.line);
	}

	// 点击不把对侧块顶到顶部：走和滚动同一条路径，对应块自然落在与本侧相近的高度。
	// 先高亮再同步——编辑侧的光标定位可能带动滚动，随后的对齐正好把它抵消掉。
	handleClick(side, event) {
		const ordinal = this.resolveClickOrdinal(side, event);
		if (!Number.isFinite(ordinal)) return;
		const pair = __recto_document_alignment.lookupRectoAlignmentByOrdinal(this.map, ordinal);
		if (!pair) return;
		const canSync = this.resumeFromReadingIntent(side);
		if (this.plugin.settings.dualPaneHighlight !== false) {
			this.applyHighlight(side === "source" ? "translation" : "source", pair);
		}
		if (canSync) this.queueSync(side);
	}

	resolveClickOrdinal(side, event) {
		const view = this.getView(side);
		if (!view) return null;
		if (view.getMode() === "preview") {
			const target = event && event.target;
			const el = target && typeof target.closest === "function" ? target.closest(`[${RECTO_ALIGNED_BLOCK_ATTRIBUTE}]`) : null;
			return el ? Number(el.getAttribute(RECTO_ALIGNED_BLOCK_ATTRIBUTE)) : null;
		}
		const cursor = view.editor && typeof view.editor.getCursor === "function" ? view.editor.getCursor() : null;
		if (!cursor) return null;
		const pair = __recto_document_alignment.lookupRectoAlignmentPair(this.map, side, cursor.line);
		if (pair && this.map.sourceEdited
			&& (cursor.line < pair[side].startLine || cursor.line > pair[side].anchorLine)) return null;
		return pair ? pair.ordinal : null;
	}

	// 只在对侧是阅读视图时联动高亮：块元素由后处理器盖的属性定位，编辑视图不做（避免移动光标）。
	// 高亮是一次性的淡出闪烁，不长期驻留。
	applyHighlight(side, pair) {
		this.clearHighlight();
		const view = this.getView(side);
		if (!view || view.getMode() !== "preview") return;
		const el = view.containerEl.querySelector(`[${RECTO_ALIGNED_BLOCK_ATTRIBUTE}="${pair.ordinalText}"]`);
		if (!el) return;
		void el.offsetWidth; // 强制重排，连续点击同一块时动画才会重新播放
		el.classList.add(RECTO_ALIGNED_HIGHLIGHT_CLASS);
	}

	scrollTo(side, line) {
		const view = this.getView(side);
		const mode = view && view.currentMode;
		if (!mode || typeof mode.applyScroll !== "function") return;
		mode.applyScroll(line);
	}

	// 分栏后 view.leaf 未必是 iterateAllLeaves 枚举到的那个对象，比对叶子身份会误判成「栏没了」。
	// 关闭一栏时 Obsidian 会把视图容器从 DOM 摘下来，用连接状态判断更可靠。
	describeIntegrity() {
		return ["source", "translation"].map(side => {
			const view = this.getView(side);
			const pane = this.panes[side];
			return {
				connected: Boolean(view && view.containerEl && view.containerEl.isConnected),
				filePath: view && view.file ? view.file.path : null,
				expectedPath: pane ? pane.path : null,
			};
		});
	}

	isIntact() {
		return isRectoDualPaneIntact(this.describeIntegrity());
	}
}

// PDF 视图的滚动容器与页几何（T173 起 PDF 书签导览也用，所以不挂在会话上）。
// 滚动容器由 pdf.js 建：从任一页元素向上找真正能滚动的祖先（overflow auto/scroll 且内容溢出），不按类名决死，
// 以 PDF 视图容器为边界，避免误滚到工作区外层。
function findRectoPdfScroller(view, page) {
	const boundary = view && view.containerEl ? view.containerEl.parentElement : null;
	let el = page ? page.parentElement : null;
	while (el && el !== boundary) {
		const win = el.ownerDocument && el.ownerDocument.defaultView;
		const overflowY = win ? win.getComputedStyle(el).overflowY : "";
		if ((overflowY === "auto" || overflowY === "scroll") && el.scrollHeight > el.clientHeight) return el;
		el = el.parentElement;
	}
	return null;
}

function getRectoPdfViewScroller(view) {
	const page = view && view.containerEl ? view.containerEl.querySelector(".page[data-page-number]") : null;
	return page ? findRectoPdfScroller(view, page) : null;
}

// 页元素几何（滚动内容坐标，按 0 起的页下标）。spike 实测未渲染页的高度与已渲染页一致，因此全篇每页都能量到，
// PDF 侧不受 pdf.js 懒渲染限制（这点比 md 阅读视图还宽松）。
function measureRectoPdfPageGeometry(view, scroller) {
	const geometry = new Map();
	if (!view || !view.containerEl || !scroller) return geometry;
	const originTop = scroller.getBoundingClientRect().top - scroller.scrollTop;
	for (const el of view.containerEl.querySelectorAll(".page[data-page-number]")) {
		const number = Number(el.getAttribute("data-page-number"));
		const rect = el.getBoundingClientRect();
		if (!Number.isInteger(number) || !(rect.height > 0)) continue;
		geometry.set(number - 1, { top: rect.top - originTop, height: rect.height });
	}
	return geometry;
}

// T56：左 PDF + 右中文 md。点右侧块 → PDF 跳到来源页并叠一层 1.4s 淡出框。
// T65 第二步：两侧连续双向同步滚动，复用 T63 的折线映射、驱动方锁与中偏上参考点。
class RectoPdfCompareSession {
	constructor(plugin, panes, blockMap, lineIndex) {
		this.plugin = plugin;
		this.panes = panes; // { pdf: {leaf, path}, md: {leaf, path} }
		this.blockMap = blockMap;
		this.lineIndex = lineIndex;
		this.listeners = [];
		this.flashEls = [];
		this.flashTimer = null;
		this.driver = null;
		this.driverTimer = null;
		this.pendingSyncSide = null;
		this.pendingFrame = null;
		this.clickSuppressUntil = 0;
		this.suppressedSyncSide = null;   // 抑制窗口内被丢掉的滚动，窗口结束时补上
		this.suppressReleaseTimer = null;
		this.clickCycleOrdinal = null; // T68 轮显：当前正在轮的段落；点别的段即重置
		this.clickCycleCount = 0;      // T68 轮显：同一段被连续点击的次数（0 起）
		this.pageOrderCache = null;
		this.pageOrderCacheKey = null;
		this.resizeObserver = null;
		this.resizeTimer = null;
		this.resizing = false;
		this.paneWidths = {};
	}

	getPdfView() {
		const pane = this.panes.pdf;
		const view = pane && pane.leaf && pane.leaf.view;
		return view && typeof view.getViewType === "function" && view.getViewType() === "pdf" ? view : null;
	}

	getMdView() {
		const pane = this.panes.md;
		const view = pane && pane.leaf && pane.leaf.view;
		return view && typeof view.getMode === "function" ? view : null;
	}

	attach() {
		const view = this.getMdView();
		if (!view || !view.containerEl) return false;
		const onClick = event => this.handleClick(event);
		const onMdScroll = () => this.handleScroll("md");
		// 点击后的抑制窗口只该吞掉「点击自身引起的光标滚动」；用户真的动手滚了就必须立刻放开，
		// 否则窗口内的滚动全被丢掉、PDF 停在原处，等下一次滚动才一步跳过去（T81 第三轮报告的问题）。
		const onUserScrollIntent = () => this.releaseClickSuppress();
		view.containerEl.addEventListener("click", onClick, { capture: true });
		view.containerEl.addEventListener("scroll", onMdScroll, { capture: true, passive: true });
		for (const type of ["wheel", "touchmove", "keydown"]) {
			view.containerEl.addEventListener(type, onUserScrollIntent, { capture: true, passive: true });
		}
		this.listeners.push(() => {
			view.containerEl.removeEventListener("click", onClick, { capture: true });
			view.containerEl.removeEventListener("scroll", onMdScroll, { capture: true });
			for (const type of ["wheel", "touchmove", "keydown"]) {
				view.containerEl.removeEventListener(type, onUserScrollIntent, { capture: true });
			}
		});
		// PDF 侧滚动容器是 pdf.js 建的，视图刚打开时可能还没就绪；挂在视图容器上用捕获阶段收事件，
		// 不依赖容器何时出现，也不必轮询。
		const pdfView = this.getPdfView();
		if (pdfView && pdfView.containerEl) {
			const onPdfScroll = () => this.handleScroll("pdf");
			pdfView.containerEl.addEventListener("scroll", onPdfScroll, { capture: true, passive: true });
			this.listeners.push(() => pdfView.containerEl.removeEventListener("scroll", onPdfScroll, { capture: true }));
		}
		this.setupResizeObserver(["md", "pdf"], side => side === "pdf" ? this.getPdfView() : this.getMdView());
		return true;
	}

	detach() {
		for (const remove of this.listeners) {
			try { remove(); }
			catch (error) { console.warn("Recto: detach pdf-compare listener failed", __recto_diagnostics.getSanitizedErrorMessage(error)); }
		}
		this.listeners = [];
		if (this.driverTimer) clearTimeout(this.driverTimer);
		this.driverTimer = null;
		this.driver = null;
		if (this.pendingFrame !== null) window.cancelAnimationFrame(this.pendingFrame);
		this.pendingFrame = null;
		this.pendingSyncSide = null;
		if (this.suppressReleaseTimer) clearTimeout(this.suppressReleaseTimer);
		this.suppressReleaseTimer = null;
		this.suppressedSyncSide = null;
		this.clickSuppressUntil = 0;
		this.teardownResizeObserver();
		this.clearFlash();
	}

	clearFlash() {
		if (this.flashTimer) clearTimeout(this.flashTimer);
		this.flashTimer = null;
		for (const box of this.flashEls) box.remove();
		this.flashEls = [];
	}

	// 点击默认只高亮、不滚动 PDF（块在屏外就看不到高亮，但绝不移动）——避免点完再滚被同步拉回造成的跳。
	// 占住驱动权 + 短窗口内不同步，免得点击引起的 md 光标滚动反过来驱动 PDF。
	// 同一段连续点则轮显（见 revealClickedBlock）；点到别的段计数从头开始。
	handleClick(event) {
		const ordinal = this.resolveClickOrdinal(event);
		if (!Number.isFinite(ordinal)) return;
		this.claimDriver("md");
		this.clickSuppressUntil = Date.now() + RECTO_PDF_CLICK_SUPPRESS_MS;
		if (ordinal === this.clickCycleOrdinal) this.clickCycleCount++;
		else { this.clickCycleOrdinal = ordinal; this.clickCycleCount = 0; }
		this.revealClickedBlock(ordinal, this.clickCycleCount);
	}

	// —— 双向同步滚动（T65 第二步）：复用 T63 的折线映射、驱动方锁与中偏上参考点 ——

	handleScroll(side) {
		if (this.resizing) return; // 缩放期间栏宽逐帧变、正文重排，滚动事件全是重排噪声，解绑联动交给原生
		if (!__recto_document_alignment.decideRectoScrollDriver(this.driver, side).accept) return;
		this.claimDriver(side);
		this.queueSync(side);
	}

	// 被动侧的滚动是我们自己造成的，必须在驱动方停下来之后才交还控制权。
	claimDriver(side) {
		this.driver = side;
		if (this.driverTimer) clearTimeout(this.driverTimer);
		this.driverTimer = setTimeout(() => {
			this.driverTimer = null;
			this.driver = null;
		}, RECTO_DUAL_PANE_DRIVER_IDLE_MS);
	}

	// ── T67 缩放（开关边栏/拖窗口中线）防闪烁：缩放期解绑联动、各自原生重排；不做任何复位/回滚，
	// 停下后仅恢复联动（自然飘动很小、不影响阅读，下次滚动自动对齐）。
	setupResizeObserver(sides, viewGetter) {
		this._resizeSides = sides;
		this._resizeViewGetter = viewGetter;
		if (typeof ResizeObserver !== "function") return;
		const els = [];
		for (const side of sides) {
			const view = viewGetter(side);
			const el = view && view.containerEl;
			if (!el) continue;
			els.push(el);
			this.paneWidths[side] = el.offsetWidth;
		}
		if (!els.length) return;
		this.resizeObserver = new ResizeObserver(() => this.handleResizeObserved());
		for (const el of els) this.resizeObserver.observe(el);
	}

	teardownResizeObserver() {
		if (this.resizeObserver) {
			try { this.resizeObserver.disconnect(); } catch (error) { /* 卸载期忽略 */ }
			this.resizeObserver = null;
		}
		if (this.resizeTimer) clearTimeout(this.resizeTimer);
		this.resizeTimer = null;
		this.resizing = false;
	}

	// 只认 offsetWidth（边框盒宽度）变化：滚动条出没/正文重排引起的 RO 空触发一律忽略，只有真正改栏宽才当缩放。
	handleResizeObserved() {
		let changed = false;
		for (const side of this._resizeSides) {
			const view = this._resizeViewGetter(side);
			const el = view && view.containerEl;
			if (!el) continue;
			const width = el.offsetWidth;
			if (width !== this.paneWidths[side]) { changed = true; this.paneWidths[side] = width; }
		}
		if (!changed) return;
		if (!this.resizing) this.beginResize();
		if (this.resizeTimer) clearTimeout(this.resizeTimer);
		// 宽度停变 250ms 判定缩放结束：只恢复联动，不复位、不回滚。
		this.resizeTimer = setTimeout(() => { this.resizeTimer = null; this.resizing = false; }, RECTO_RESIZE_SETTLE_MS);
	}

	// 缩放开始：丢弃在途同步与驱动权、解绑联动，缩放期间两栏各自原生重排。
	beginResize() {
		this.resizing = true;
		if (this.pendingFrame !== null) { window.cancelAnimationFrame(this.pendingFrame); this.pendingFrame = null; }
		this.pendingSyncSide = null;
		if (this.driverTimer) { clearTimeout(this.driverTimer); this.driverTimer = null; }
		this.driver = null;
	}

	// 从任一页元素向上找真正能滚动的祖先，与点击居中走同一条路径（不按类名决死）。
	getScrollerFor(side) {
		return side === "pdf" ? getRectoPdfViewScroller(this.getPdfView()) : getRectoMdScroller(this.getMdView());
	}

	pdfPageGeometry(scroller) {
		return measureRectoPdfPageGeometry(this.getPdfView(), scroller);
	}

	// 页内阅读序只随 md 锚点集合变化，按 lineIndex 身份缓存，滚动时不必每帧重排。
	pdfPageOrder() {
		if (this.pageOrderCache && this.pageOrderCacheKey === this.lineIndex) return this.pageOrderCache;
		const pairs = this.lineIndex && this.lineIndex.bySourceLine;
		const anchored = new Set(Array.isArray(pairs) ? pairs.map(pair => pair.ordinal) : []);
		this.pageOrderCache = __recto_document_markdown.buildRectoPdfPageOrder(this.blockMap, anchored);
		this.pageOrderCacheKey = this.lineIndex;
		return this.pageOrderCache;
	}

	// 每侧用什么坐标系：PDF 永远是像素；md 沿用双栏那套（阅读像素 / cm 像素 / 源码行）。
	sideCoord(side) {
		return side === "pdf" ? "pdf-pixel" : resolveRectoMdCoord(this.getMdView());
	}

	measureSidePosition(side) {
		if (side !== "pdf" && this.sideCoord(side) === "editor-line") {
			const mode = this.getMdView().currentMode;
			return mode && typeof mode.getScroll === "function" ? mode.getScroll() : null;
		}
		const scroller = this.getScrollerFor(side);
		return scroller ? scroller.scrollTop : null;
	}

	applySidePosition(side, value) {
		if (side !== "pdf" && this.sideCoord(side) === "editor-line") {
			const mode = this.getMdView().currentMode;
			if (mode && typeof mode.applyScroll === "function") mode.applyScroll(value);
			return;
		}
		const scroller = this.getScrollerFor(side);
		if (scroller) scroller.scrollTop = value;
	}

	blockPositions(side) {
		if (side === "pdf") return __recto_document_markdown.computeRectoPdfBlockTops(this.pdfPageOrder(), this.pdfPageGeometry(this.getScrollerFor("pdf")));
		const view = this.getMdView();
		const pairs = this.lineIndex && this.lineIndex.bySourceLine;
		const coord = this.sideCoord(side);
		if (coord === "reading-pixel") return measureRectoReadingBlockTops(view, getRectoMdScroller(view));
		if (coord === "editor-pixel") return measureRectoEditorBlockTops(view, getRectoMdScroller(view), pairs, "source");
		const positions = new Map();
		if (Array.isArray(pairs)) for (const pair of pairs) positions.set(pair.ordinal, pair.source.startLine);
		return positions;
	}

	// 两侧都有位置的公共块作节点，按驱动侧升序。两侧坐标系可不同——折线映射只是两套坐标间的单调函数。
	buildKnots(driverSide, followSide) {
		const driverPos = this.blockPositions(driverSide);
		const followPos = this.blockPositions(followSide);
		const knots = [];
		for (const [ordinal, driver] of driverPos) {
			const follow = followPos.get(ordinal);
			if (follow !== undefined) knots.push({ driver, follow });
		}
		knots.sort((left, right) => left.driver - right.driver);
		return knots;
	}

	// 用户一旦有真实滚动意图，抑制窗口立即作废：抑制只为吞掉点击自身带来的光标滚动。
	releaseClickSuppress() {
		if (!this.clickSuppressUntil) return;
		this.clickSuppressUntil = 0;
		// 窗口里丢过滚动的话，立刻补一次同步，不让 PDF 停在旧位置等下一次滚动。
		if (this.suppressedSyncSide) {
			const side = this.suppressedSyncSide;
			this.suppressedSyncSide = null;
			this.queueSync(side);
		}
	}

	// 合帧：一帧内只量一次、只落一次滚动。点击后的短窗口内不同步，让精确跳转的落点留得住。
	queueSync(side) {
		if (this.resizing) return; // 缩放期不排同步，解绑联动交给原生重排，停下后自动恢复
		if (Date.now() < this.clickSuppressUntil) {
			// 记下被丢掉的那一侧：窗口结束时补一次，避免「高亮结束后 PDF 才跳一下」。
			this.suppressedSyncSide = side;
			if (!this.suppressReleaseTimer) {
				this.suppressReleaseTimer = setTimeout(() => {
					this.suppressReleaseTimer = null;
					this.releaseClickSuppress();
				}, Math.max(0, this.clickSuppressUntil - Date.now()) + 16);
			}
			return;
		}
		this.pendingSyncSide = side;
		if (this.pendingFrame !== null) return;
		this.pendingFrame = window.requestAnimationFrame(() => {
			this.pendingFrame = null;
			const pending = this.pendingSyncSide;
			this.pendingSyncSide = null;
			if (pending) this.applySync(pending);
		});
	}

	// 对齐参考点：两侧都是像素坐标时从视野顶端过渡到中偏上；md 退化成行坐标时回到顶端对齐。
	alignAnchor(side, other, driverScroll) {
		if (this.sideCoord(side) === "editor-line" || this.sideCoord(other) === "editor-line") return { driverPx: 0, followPx: 0 };
		const driverScroller = this.getScrollerFor(side);
		const followScroller = this.getScrollerFor(other);
		if (!driverScroller || !followScroller) return { driverPx: 0, followPx: 0 };
		return __recto_document_alignment.computeRectoAlignAnchor(driverScroll, driverScroller.clientHeight, followScroller.clientHeight, RECTO_ALIGN_FOCUS_RATIO);
	}

	applySync(side) {
		const other = side === "pdf" ? "md" : "pdf";
		const driverScroll = this.measureSidePosition(side);
		if (driverScroll === null) return;
		const knots = this.buildKnots(side, other);
		if (!knots.length) return; // 没有公共块就什么都不做，绝不猜位置
		const anchor = this.alignAnchor(side, other, driverScroll);
		const followContent = __recto_document_alignment.mapRectoKnotScroll(knots, driverScroll + anchor.driverPx);
		if (followContent !== null) this.applySidePosition(other, followContent - anchor.followPx);
	}

	resolveClickOrdinal(event) {
		const view = this.getMdView();
		if (!view) return null;
		if (view.getMode() === "preview") {
			const target = event && event.target;
			const el = target && typeof target.closest === "function" ? target.closest(`[${RECTO_ALIGNED_BLOCK_ATTRIBUTE}]`) : null;
			return el ? Number(el.getAttribute(RECTO_ALIGNED_BLOCK_ATTRIBUTE)) : null;
		}
		const cursor = view.editor && typeof view.editor.getCursor === "function" ? view.editor.getCursor() : null;
		if (!cursor) return null;
		const pair = __recto_document_alignment.lookupRectoAlignmentPair(this.lineIndex, "source", cursor.line);
		return pair ? pair.ordinal : null;
	}

	// 点击一段：默认只把它对应的全部片画一层淡出高亮、绝不滚动 PDF（块在屏外则看不到，但不移动）。
	// 同一段连续点则轮显（仅多片段落有意义）：循环长度 L=片数 n，第 clickCount 次取 p=clickCount%n——
	// p=0 只高亮不动；p≥1 把「第 p 个片」滚到视口垂直居中，到末尾回到只高亮。单片段落 n=1 → p 恒为 0，永远只高亮不动。
	// 页元素通常已在 DOM（论文页数不多，pdf.js 全量建 .page），几何取不到的片静默跳过。
	revealClickedBlock(ordinal, clickCount) {
		const target = __recto_document_markdown.resolveRectoPdfTarget(this.blockMap, ordinal);
		if (target.status === "no-page") {
			__recto_ui_i18n.showRectoNotice(__recto_ui_i18n.rectoUiText("compare.noPage"), { tone: "attention" });
			return;
		}
		// 紧邻的 no-page 给提示、这一条却静默，是同类问题的两种待遇；补齐即可。
		if (target.status === "unknown-block") {
			__recto_ui_i18n.showRectoNotice(__recto_ui_i18n.rectoUiText("compare.notInStructure"), { tone: "attention" });
			return;
		}
		if (target.status !== "ok") return;
		const pdfView = this.getPdfView();
		if (!pdfView) return;
		this.clearFlash();
		const fragments = target.fragments.length ? target.fragments : (target.bbox ? [{ pageIndex: target.pageNumber - 1, bbox: target.bbox }] : []);
		if (!fragments.length) return; // 无 bbox：既画不了高亮也无片可居中，什么都不做（不移动）
		// 轮显：p=0 只高亮；p≥1 把第 p 个片居中。单片段落 n=1 → p 恒 0，只高亮、从不移动。
		const phase = ((clickCount % fragments.length) + fragments.length) % fragments.length;
		if (phase >= 1) {
			const fragment = fragments[phase];
			if (!this.centerFragmentInPdf(fragment) && typeof pdfView.setEphemeralState === "function") {
				pdfView.setEphemeralState({ subpath: `#page=${fragment.pageIndex + 1}` }); // 页元素未就绪的兜底
			}
		}
		const boxes = [];
		for (const fragment of fragments) {
			const fragmentPage = this.findPageEl(pdfView, fragment.pageIndex + 1);
			const box = fragmentPage ? this.drawBox(fragmentPage, fragment.bbox) : null;
			if (box) boxes.push(box);
		}
		if (!boxes.length) return;
		if (this.plugin.settings.pdfCompareHighlight) {
			this.flashEls = boxes;
			this.flashTimer = setTimeout(() => {
				for (const box of boxes) box.remove();
				if (this.flashEls === boxes) this.flashEls = [];
			}, RECTO_PDF_FLASH_REMOVE_MS);
		} else {
			for (const box of boxes) box.remove(); // 关闭高亮时框无用，随即移除
		}
	}

	// 把某一片的真实 bbox 滚到 PDF 视口垂直居中（0.5）。几何全用稳定 DOM，绝不猜页；
	// 直接改 scrollTop（越界自动夹到 0），比 scrollIntoView 可靠。页元素未就绪取不到几何时返回 false，由调用方兜底。
	centerFragmentInPdf(fragment) {
		const scroller = this.getScrollerFor("pdf");
		if (!scroller || !fragment || !fragment.bbox) return false;
		const geometry = this.pdfPageGeometry(scroller).get(fragment.pageIndex);
		if (!geometry || !(geometry.height > 0)) return false;
		const y0 = Math.min(fragment.bbox[1], fragment.bbox[3]) / 1000;
		const y1 = Math.max(fragment.bbox[1], fragment.bbox[3]) / 1000;
		const center = geometry.top + (y0 + y1) / 2 * geometry.height;
		scroller.scrollTop = center - scroller.clientHeight / 2;
		return true;
	}

	findPageEl(pdfView, pageNumber) {
		return pdfView.containerEl ? pdfView.containerEl.querySelector(`.page[data-page-number="${pageNumber}"]`) : null;
	}

	// md 侧高亮色由阅读主题的 --rc-accent 决定，而高亮框长在 pdf.js 的 .page 里、继承不到阅读主题子树，
	// 只能在创建时把 md 侧「已经算好的」颜色抄过来（T82-A-T：用户拍板 PDF 跟着 md 走）。
	// 读的是最终的 --text-selection 而不是 --rc-accent：阅读主题设为 off 时 md 侧走 Obsidian 自己的选区色，
	// 抄最终值才连这种情况一起对上；自定义属性的计算值已完成 var() 代入，抄过去是一个自洽的颜色。
	resolveMdFlashColor() {
		const view = this.getMdView();
		const host = view && view.containerEl;
		if (!host || typeof host.querySelector !== "function") return "";
		const el = host.querySelector(".markdown-preview-view, .markdown-source-view") || host;
		const win = el.ownerDocument && el.ownerDocument.defaultView;
		if (!win || typeof win.getComputedStyle !== "function") return "";
		return String(win.getComputedStyle(el).getPropertyValue("--text-selection") || "").trim();
	}

	drawBox(page, bbox) {
		const rect = __recto_document_markdown.computeRectoPdfBoxRect(bbox, page.clientWidth, page.clientHeight);
		if (!rect) return null;
		const box = page.ownerDocument.createElement("div");
		// 同时挂 recto-ui：品牌 token 定义在这个类上（它本身不画任何东西），
		// 高亮框拿不到它就连 --text-selection 的兜底都没有。抄不到 md 侧颜色时（视图已关等）留它兜底。
		box.className = `recto-ui ${RECTO_PDF_FLASH_CLASS}`;
		const flashColor = this.resolveMdFlashColor();
		if (flashColor) box.style.setProperty("--text-selection", flashColor);
		box.style.left = `${rect.left}px`;
		box.style.top = `${rect.top}px`;
		box.style.width = `${rect.width}px`;
		box.style.height = `${rect.height}px`;
		page.appendChild(box);
		return box;
	}

	describeIntegrity() {
		return ["pdf", "md"].map(side => {
			const pane = this.panes[side];
			const view = pane && pane.leaf && pane.leaf.view;
			return {
				connected: Boolean(view && view.containerEl && view.containerEl.isConnected),
				filePath: view && view.file ? view.file.path : null,
				expectedPath: pane ? pane.path : null,
			};
		});
	}

	isIntact() {
		return isRectoDualPaneIntact(this.describeIntegrity());
	}
}

// ── T161 论文阅读页页头动作 ─────────────────────────────────────────
// 判定写在这里（纯函数，挂进 __test）；取值、view.addAction 落 DOM 与执行在 plugin/reader-actions.js。
// 只给论文对象的文件挂：原文 / 译文 / PDF / 笔记 / 摘要。论文目录里的其他文件（图片、recto/ 结构信息）不挂。
const RECTO_READER_ACTION_CLASS = "recto-reader-action";

// paper: { folder, stem, sourcePath, translationPaths, notePath }，路径都是 vault 相对路径。
function classifyRectoPaperFileRole(filePath, paper) {
	const path = String(filePath || "");
	if (!paper || !paper.folder || !paper.stem || !path.startsWith(`${paper.folder}/`)) return "";
	const name = path.slice(paper.folder.length + 1);
	if (!name || name.includes("/")) return "";
	if (/\.pdf$/i.test(name)) return name === `${paper.stem}.pdf` ? "pdf" : "";
	if (!/\.md$/i.test(name)) return "";
	if (path === paper.notePath) return "note";
	if (path === paper.sourcePath) return "source";
	if ((paper.translationPaths || []).includes(path)) return "translation";
	const base = name.slice(0, -3);
	if (base === `${__recto_settings_defaults.SUMMARY_FILE_PREFIX}${paper.stem}`) return "summary";
	if (base === `src-${paper.stem}` || base === `${__recto_settings_defaults.EN_MARKDOWN_PREFIX}${paper.stem}`) return "source";
	if (base === `${__recto_settings_defaults.CH_MARKDOWN_PREFIX}${paper.stem}`) return "translation";
	return "";
}

// 页头从左到右的顺序。对照只在原文/译文（PDF 对照还有 PDF）上出现，缺译文或缺 PDF 时不出现——
// 一颗点了只会提示「缺译文」的按钮是噪音，补译文的入口在论文库。
function describeRectoReaderActions(state = {}) {
	const role = state.role || "";
	if (!role) return [];
	const reading = role === "source" || role === "translation";
	const actions = [];
	if (reading && state.canDualPane) actions.push({ id: "dual-pane", icon: "columns-2", label: "reader.action.dualPane", active: !!state.dualActive });
	if ((reading || role === "pdf") && state.canPdfCompare) actions.push({ id: "pdf-compare", icon: "recto-pdf-compare", label: "reader.action.pdfCompare", active: !!state.pdfActive });
	if (role === "note") {
		// 笔记一般开在右侧；论文正文开到它左边，PDF / 译文 / 原文各一颗，有哪个给哪个，图标同论文库（用户 2026-11-26）。
		if (state.hasPdf) actions.push({ id: "open-pdf", icon: __recto_ui_brand.HUB_READ_ICONS.pdf, label: "reader.action.openPdfLeft" });
		if (state.hasTranslation) actions.push({ id: "open-translation", icon: __recto_ui_brand.HUB_READ_ICONS.translation, label: "reader.action.openTranslationLeft" });
		if (state.hasSource) actions.push({ id: "open-source", icon: __recto_ui_brand.HUB_READ_ICONS.source, label: "reader.action.openSourceLeft" });
	} else actions.push({ id: "open-note", icon: "notebook-pen", label: state.hasNote ? "reader.action.openNote" : "reader.action.createNote" });
	const status = __recto_hub_model.normalizeReadingStatus(state.readingStatus);
	actions.push({ id: "mark", icon: __recto_settings_defaults.READING_STATUS_ICONS[status], label: "reader.action.mark", status });
	actions.push({ id: "cite", icon: "quote", label: "reader.action.cite" });
	return actions;
}

// 「标记为」菜单：阅读状态三选一，附加标记可多选。
function describeRectoReaderMarkMenu(readingStatus, flags = []) {
	const status = __recto_hub_model.normalizeReadingStatus(readingStatus);
	const owned = new Set(__recto_hub_model.normalizeHubPaperFlags(flags));
	return [
		...__recto_settings_defaults.READING_STATUS_SEQUENCE.map(id => ({ kind: "status", id, icon: __recto_settings_defaults.READING_STATUS_ICONS[id], label: `hub.status.${id}`, checked: id === status })),
		{ kind: "separator" },
		...__recto_hub_model.HUB_PAPER_FLAGS.map(flag => ({ kind: "flag", id: flag.id, icon: flag.icon, label: `hub.flag.${flag.id}`, checked: owned.has(flag.id) })),
	];
}

// 「引用」菜单：默认格式的参考文献放第一项（最常用），其他格式与导出收进子菜单，再是链接与正文引用。
function describeRectoReaderCiteMenu(currentStyle) {
	const style = __recto_library_citations.PAPER_CITATION_STYLES.includes(currentStyle) ? currentStyle : __recto_library_citations.PAPER_CITATION_STYLES[0];
	return [
		{ kind: "item", action: `bib:${style}`, icon: "quote", label: "reader.cite.bibliography", params: { style: `hub.cite.${style}` } },
		{ kind: "submenu", icon: "ellipsis", label: "reader.cite.otherFormats", items: [
			...__recto_library_citations.PAPER_CITATION_STYLES.map(id => ({ kind: "item", action: `bib:${id}`, icon: "quote", label: `hub.cite.${id}`, checked: id === style })),
			{ kind: "separator" },
			...__recto_library_citations.PAPER_CITATION_EXPORTS.map(id => ({ kind: "item", action: `export:${id}`, icon: "braces", label: `hub.cite.${id}` })),
		] },
		{ kind: "separator" },
		{ kind: "item", action: "link", icon: "link", label: "hub.context.copyLink" },
		{ kind: "item", action: "citation", icon: "text-quote", label: "hub.context.copyCitation" },
	];
}

// 页头按钮的身份：图标、文案、高亮任何一项变了才重挂，避免每次 layout-change 都拆了重建。
function rectoReaderActionsKey(actions, translate) {
	return JSON.stringify((actions || []).map(action => [action.id, action.icon, translate(action.label), !!action.active, action.status || ""]));
}

// T163：指向论文段落的链接（`src-…#^rc-000011`、`zh-…#^rc-000011`，摘录的 ↩ 就是这种）。
// 只认块锚点是 `^rc-` 的；同文件内跳转（路径为空）不归这里管。
function parseRectoParagraphLink(linktext) {
	const text = String(linktext || "");
	const hash = text.indexOf("#");
	if (hash <= 0) return null;
	const match = text.slice(hash).match(/^#\^rc-(\d{6})(?:-d\d{2})?$/);
	return match ? { path: text.slice(0, hash), subpath: text.slice(hash), ordinal: match[1] } : null;
}
// ── T162 选区浮动条：纯核 ──────────────────────────────────────────
// 判定与文本变换写在这里（纯函数，挂进 __test）；监听选区、摆位置、读写文件在 plugin/selection-toolbar.js。
// 编辑模式直接拿编辑器选区（源码偏移）；阅读模式拿到的是渲染后的文字，先用 `data-recto-block`
// 找回源码段落，再在段落的「去格式投影」里按第几次出现定位，数不对就拒绝，不猜。
const RECTO_SELECTION_TOOLBAR_CLASS = "recto-selection-toolbar";
const RECTO_FORMAT_MARKERS = { highlight: ["=="], bold: ["**", "__"] };
const RECTO_OBJECT_CHAR = "\uFFFC";

// 原文 / 译文：格式 + 摘到笔记 + 复制引用；笔记只有格式（摘自己、复制自己没意义）。
function describeRectoSelectionToolbar(role) {
	const format = [
		{ id: "highlight", icon: "highlighter", label: "reader.selection.highlight" },
		{ id: "bold", icon: "bold", label: "reader.selection.bold" },
		{ id: "clear", icon: "remove-formatting", label: "reader.selection.clear" },
	];
	const excerpt = { id: "excerpt", icon: "message-square-quote", label: "reader.selection.excerpt" };
	// T165：自己有笔记的人要的是复制下来自己贴；内容同摘录，链接显示论文称呼。
	const copy = { id: "copy", icon: "copy", label: "reader.selection.copy" };
	// T166 起原文也能写格式：只差格式记号的原文在翻译 / 写回 / 双栏的源哈希校验上算同一版本（document/source-format-baseline.js）。
	if (role === "translation" || role === "source") return [...format, excerpt, copy];
	if (role === "note") return format;
	return [];
}

// 行内不能拆开、也不能往里塞标记的片段：代码、公式、链接、嵌入、HTML、脚注引用、网址、转义符、`^rc-` 锚点。
function findRectoInlineProtectedSpans(text) {
	const source = String(text || "");
	const pattern = /(`+)[\s\S]*?\1|\$\$[\s\S]*?\$\$|\$(?!\s)[^$\n]*?[^\s$\\]\$|!?\[\[[^\]\n]*\]\]|!?\[[^\]\n]*\]\([^)\n]*\)|<\/?[A-Za-z][^>\n]*>|\[\^[^\]\n]+\]|https?:\/\/[^\s)>\]]+|\\[^\n]|(?:^|[\t ])\^rc-[\w-]+(?=[\t ]*$)/gm;
	const spans = [];
	for (const match of source.matchAll(pattern)) {
		const raw = match[0];
		if (/^[\t ]?\^rc-/.test(raw)) {
			spans.push({ from: match.index, to: match.index + raw.length, kind: "anchor" });
		} else if (raw.length === 2 && raw[0] === "\\") {
			spans.push({ from: match.index, to: match.index + 2, kind: "escape" });
		} else spans.push({ from: match.index, to: match.index + raw.length, kind: "opaque" });
	}
	return spans;
}

function isRectoWordChar(char) {
	return !!char && /[\p{L}\p{N}]/u.test(char);
}

// 段落里成对的行内格式：== ** __ ~~ 以及单个 * _（_ 只在词边界算，snake_case 里的不算）。
function findRectoFormatSpans(text, protectedSpans = findRectoInlineProtectedSpans(text)) {
	const source = String(text || "");
	const open = new Map();
	const spans = [];
	let p = 0;
	for (let i = 0; i < source.length;) {
		while (p < protectedSpans.length && protectedSpans[p].to <= i) p++;
		const guard = protectedSpans[p];
		if (guard && guard.from <= i) { i = guard.to; continue; }
		if (source[i] === "\n" && /^\n[\t ]*(?:\n|$)/.test(source.slice(i))) open.clear();
		const pair = source.slice(i, i + 2);
		let marker = "";
		if (pair === "==" || pair === "**" || pair === "__" || pair === "~~") marker = pair;
		else if (source[i] === "*") marker = "*";
		else if (source[i] === "_" && !(isRectoWordChar(source[i - 1]) && isRectoWordChar(source[i + 1]))) marker = "_";
		if (!marker) { i++; continue; }
		const started = open.get(marker);
		const after = source[i + marker.length];
		const before = source[i - 1];
		if (started !== undefined && before && !/\s/.test(before)) {
			spans.push({ marker, open: started, close: i });
			open.delete(marker);
		} else if (after && !/\s/.test(after)) open.set(marker, i);
		i += marker.length;
	}
	return spans.sort((a, b) => a.open - b.open);
}

function rectoFormatKind(marker) {
	if (marker === "==") return "highlight";
	if (marker === "**" || marker === "__") return "bold";
	return "other";
}

function removeRectoTokens(text, tokens, keep) {
	const sorted = [...tokens].sort((a, b) => b.at - a.at);
	let next = text;
	for (const token of sorted) next = next.slice(0, token.at) + next.slice(token.at + token.len);
	const shift = offset => offset - tokens.reduce((sum, token) => sum + (token.at < offset ? Math.min(token.len, offset - token.at) : 0), 0);
	return { text: next, from: shift(keep.from), to: shift(keep.to) };
}

function spanTokens(span) {
	return [{ at: span.open, len: span.marker.length }, { at: span.close, len: span.marker.length }];
}

// 段落内对 [from, to) 做一次格式操作。action：highlight / bold（已有就取消）、clear（去掉碰到的格式）。
// 返回 { text, from, to, changed }，或 { error }：empty / protected / multi-block。
function applyRectoInlineFormat(text, from, to, action) {
	const source = String(text || "");
	let start = Math.max(0, Math.min(from, to)), end = Math.min(source.length, Math.max(from, to));
	const protectedSpans = findRectoInlineProtectedSpans(source);
	const anchor = protectedSpans.find(span => span.kind === "anchor" && span.from < end && span.to > start);
	if (anchor) end = Math.min(end, anchor.from);
	while (start < end && /\s/.test(source[start])) start++;
	while (end > start && /\s/.test(source[end - 1])) end--;
	if (start >= end) return { error: "empty" };
	if (/\n[\t ]*\n/.test(source.slice(start, end))) return { error: "multi-block" };
	if (protectedSpans.some(span => span.kind !== "escape" && span.from < end && span.to > start && !(start <= span.from && span.to <= end))) return { error: "protected" };
	const spans = findRectoFormatSpans(source, protectedSpans);
	const touches = span => span.open < end && span.close + span.marker.length > start;
	if (action === "clear") {
		const hit = spans.filter(touches);
		if (!hit.length) return { text: source, from: start, to: end, changed: false };
		const keep = { from: Math.min(start, ...hit.map(span => span.open)), to: Math.max(end, ...hit.map(span => span.close + span.marker.length)) };
		return { ...removeRectoTokens(source, hit.flatMap(spanTokens), keep), changed: true };
	}
	const markers = RECTO_FORMAT_MARKERS[action];
	if (!markers) return { error: "unknown" };
	// 别种格式只被选中了一半（一个记号在里、一个在外）时把它整个纳进来，免得交叉嵌套。
	for (let grown = true; grown;) {
		grown = false;
		for (const span of spans) {
			if (rectoFormatKind(span.marker) === action) continue;
			const closeEnd = span.close + span.marker.length;
			const half = (span.open >= start && span.open < end && closeEnd > end) || (span.close >= start && span.close < end && span.open < start)
				|| (span.open < start && span.open + span.marker.length > start) || (span.close < end && closeEnd > end && span.close >= start);
			if (half) { start = Math.min(start, span.open); end = Math.max(end, closeEnd); grown = true; }
		}
	}
	const own = spans.filter(span => rectoFormatKind(span.marker) === action);
	const enclosing = own.find(span => span.open <= start && end <= span.close + span.marker.length
		&& start <= span.close && end >= span.open + span.marker.length);
	if (enclosing) {
		return { ...removeRectoTokens(source, spanTokens(enclosing), { from: enclosing.open, to: enclosing.close + enclosing.marker.length }), changed: true };
	}
	const overlapping = own.filter(touches);
	const keep = {
		from: Math.min(start, ...overlapping.map(span => span.open)),
		to: Math.max(end, ...overlapping.map(span => span.close + span.marker.length)),
	};
	const stripped = removeRectoTokens(source, overlapping.flatMap(spanTokens), keep);
	const marker = markers[0];
	const wrapped = stripped.text.slice(0, stripped.from) + marker + stripped.text.slice(stripped.from, stripped.to) + marker + stripped.text.slice(stripped.to);
	return { text: wrapped, from: stripped.from + marker.length, to: stripped.to + marker.length, changed: true };
}

// 段落的「去格式投影」：去掉块前缀（标题 #、引用 >、列表记号）、行内格式记号和锚点，空白折成一个空格，
// 不可拆片段折成一个占位符。map[k] 是投影第 k 个字在源码里的偏移。
function projectRectoInlineText(text) {
	const source = String(text || "");
	const protectedSpans = findRectoInlineProtectedSpans(source);
	const formatTokens = new Set();
	for (const span of findRectoFormatSpans(source, protectedSpans)) {
		for (const token of spanTokens(span)) for (let k = 0; k < token.len; k++) formatTokens.add(token.at + k);
	}
	let plain = "";
	const map = [];
	const emit = (char, at) => {
		if (/\s/.test(char)) {
			if (!plain || plain.endsWith(" ")) return;
			char = " ";
		}
		plain += char;
		map.push(at);
	};
	let p = 0;
	for (let i = 0; i < source.length;) {
		if (i === 0 || source[i - 1] === "\n") {
			const prefix = source.slice(i).match(/^(?:[\t ]{0,3}>[\t ]?)*(?:[\t ]*(?:#{1,6}[\t ]+|[-+*][\t ]+(?:\[[ xX]\][\t ]+)?|\d+[.)][\t ]+))?/);
			if (prefix && prefix[0]) { i += prefix[0].length; continue; }
		}
		while (p < protectedSpans.length && protectedSpans[p].to <= i) p++;
		const guard = protectedSpans[p];
		if (guard && guard.from <= i) {
			if (guard.kind === "escape") emit(source[i + 1], i + 1);
			else if (guard.kind === "opaque") emit(RECTO_OBJECT_CHAR, guard.from);
			i = guard.to;
			continue;
		}
		if (!formatTokens.has(i)) emit(source[i], i);
		i++;
	}
	while (plain.endsWith(" ")) { plain = plain.slice(0, -1); map.pop(); }
	return { plain, map };
}

function normalizeRectoSelectionText(text) {
	return String(text || "").replace(/\s+/g, " ").trim();
}

function rectoOccurrences(haystack, needle) {
	const found = [];
	if (!needle) return found;
	for (let at = haystack.indexOf(needle); at >= 0; at = haystack.indexOf(needle, at + 1)) found.push(at);
	return found;
}

// 渲染侧：选中的字在本段渲染文字里一共出现几次、这是第几次（从 0 起）。
function rectoRenderedOccurrence(blockText, prefixText, selectedText) {
	const needle = normalizeRectoSelectionText(selectedText);
	const block = normalizeRectoSelectionText(blockText);
	const prefix = String(prefixText || "").replace(/\s+/g, " ").replace(/^ /, "");
	const found = rectoOccurrences(block, needle);
	return { total: found.length, index: found.filter(at => at < prefix.length).length };
}

// 把渲染侧的第 index 次出现落回段落源码。两侧次数不一样（中间夹着公式、链接、脚注之类）就拒绝。
function locateRectoRenderedSelection(blockSource, selectedText, rendered) {
	const needle = normalizeRectoSelectionText(selectedText);
	if (!needle) return { error: "empty" };
	const { plain, map } = projectRectoInlineText(blockSource);
	const found = rectoOccurrences(plain, needle);
	if (!found.length) return { error: "not-found" };
	if (!rendered || found.length !== rendered.total || rendered.index >= found.length) return { error: "ambiguous" };
	const at = found[rendered.index];
	return { from: map[at], to: map[at + needle.length - 1] + 1 };
}

// 阅读模式：`data-recto-block` 给的是段末锚点序号（派生块 -dNN 归到同一序号）；段落 = 锚点行往上到空行。
// 同一序号可能有好几处（一对多派生），全部列出，由调用方逐个试、只认唯一能定位的那一处。
function findRectoAnchoredBlocks(markdown, ordinalText) {
	const source = String(markdown || "");
	if (!/^\d{6}$/.test(String(ordinalText || ""))) return [];
	const frontmatter = source.match(/^---\r?\n[\s\S]*?\r?\n---[\t ]*(?:\r?\n|$)/);
	const floor = frontmatter ? frontmatter[0].length : 0;
	const pattern = new RegExp(`(?:^|[\\t ])\\^rc-${ordinalText}(?:-d\\d{2})?[\\t ]*$`, "gm");
	const blocks = [];
	for (const hit of source.matchAll(pattern)) {
		if (hit.index < floor) continue;
		let from = floor;
		for (const match of source.slice(0, hit.index).matchAll(/\n[\t ]*\n/g)) from = Math.max(floor, match.index + match[0].length);
		const lineEnd = source.indexOf("\n", hit.index + 1);
		blocks.push({ from, to: lineEnd < 0 ? source.length : lineEnd });
	}
	return blocks;
}

// 编辑模式：选区所在的段落（上下各到空行为止）。碰到 frontmatter、代码块或公式块就拒绝。
function findRectoParagraphRange(markdown, from, to = from) {
	const source = String(markdown || "");
	const lo = Math.min(from, to), hi = Math.max(from, to);
	const frontmatter = source.match(/^---\r?\n[\s\S]*?\r?\n---[\t ]*(?:\r?\n|$)/);
	const floor = frontmatter ? frontmatter[0].length : 0;
	if (lo < floor) return { error: "protected" };
	let fence = "", lineStart = 0;
	for (const line of source.split("\n")) {
		if (lineStart > hi) break;
		const lineEnd = lineStart + line.length;
		const marker = line.match(/^[\t ]*(`{3,}|~{3,}|\$\$)/);
		const touched = lineEnd >= lo;
		if (fence) {
			if (touched) return { error: "protected" };
			if (fence === "$$" ? /\$\$[\t ]*$/.test(line) : marker && marker[1][0] === fence[0] && marker[1].length >= fence.length) fence = "";
		} else if (marker) {
			if (touched) return { error: "protected" };
			if (!(marker[1] === "$$" && /^[\t ]*\$\$.+\$\$[\t ]*$/.test(line))) fence = marker[1];
		}
		lineStart = lineEnd + 1;
	}
	let start = floor;
	for (const match of source.slice(0, lo).matchAll(/\n[\t ]*\n/g)) start = Math.max(floor, match.index + match[0].length);
	const tail = source.slice(hi).search(/\n[\t ]*(?:\n|$)/);
	return { from: start, to: tail < 0 ? source.length : hi + tail };
}

// 阅读模式定位：同一序号的每个候选段都试一遍，只有恰好一处能定位才算数。
// 返回 { block: { from, to }, from, to }（from/to 相对段落），或 { error }。
function locateRectoAnchoredSelection(markdown, ordinalText, selectedText, rendered) {
	const source = String(markdown || "");
	const hits = [];
	for (const block of findRectoAnchoredBlocks(source, ordinalText)) {
		const found = locateRectoRenderedSelection(source.slice(block.from, block.to), selectedText, rendered);
		if (!found.error) hits.push({ block, from: found.from, to: found.to });
	}
	return hits.length === 1 ? hits[0] : { error: hits.length ? "ambiguous" : "not-found" };
}

// 没有锚点的页面（笔记）：选中的字在全文去格式投影里只出现一次才写。
function locateRectoUniqueSelection(markdown, selectedText) {
	const source = String(markdown || "");
	const needle = normalizeRectoSelectionText(selectedText);
	if (!needle) return { error: "empty" };
	const frontmatter = source.match(/^---\r?\n[\s\S]*?\r?\n---[\t ]*(?:\r?\n|$)/);
	const floor = frontmatter ? frontmatter[0].length : 0;
	const { plain, map } = projectRectoInlineText(source.slice(floor));
	const found = rectoOccurrences(plain, needle);
	if (found.length !== 1) return { error: found.length ? "ambiguous" : "not-found" };
	const from = floor + map[found[0]], to = floor + map[found[0] + needle.length - 1] + 1;
	const block = findRectoParagraphRange(source, from, to);
	if (block.error) return block;
	return { block, from: from - block.from, to: to - block.from };
}

// 段落最后一个行尾锚点序号，摘录用它链回原段。
function findRectoParagraphAnchor(paragraph) {
	let ordinal = "";
	for (const match of String(paragraph || "").matchAll(/(?:^|[\t ])\^rc-(\d{6})(?:-d\d{2})?[\t ]*$/gm)) ordinal = match[1];
	return ordinal;
}

// 摘录：引用块 + 指回原段的块链接（没锚点就链到文件）。显示文字默认 ↩（每篇自己的笔记里够用），
// 复制到别的笔记时用论文称呼（混着多篇时看得出出处）；称呼里的 | [ ] 会打断链接语法，去掉。
function buildRectoExcerptMarkdown(text, linktext, ordinalText, alias = "↩") {
	const body = String(text || "")
		.replace(/(?:^|[\t ])\^rc-[\w-]+[\t ]*$/gm, "")
		.replace(/\r\n/g, "\n")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
	if (!body) return "";
	const label = String(alias || "").replace(/[|[\]\r\n]+/g, " ").replace(/\s+/g, " ").trim() || "↩";
	const target = linktext ? `[[${linktext}${ordinalText ? `#^rc-${ordinalText}` : ""}|${label}]]` : "";
	const lines = body.split("\n").map(line => line.trim() ? `> ${line}` : ">");
	if (target) lines[lines.length - 1] += ` ${target}`;
	return lines.join("\n");
}

// 追加到笔记末尾：前面补够一个空行，后面留一个空行给光标。只插入、不删改已有内容。
function planRectoExcerptAppend(noteText, excerpt) {
	const text = String(noteText || "");
	const lead = !text.trim() ? "" : text.endsWith("\n\n") ? "" : text.endsWith("\n") ? "\n" : "\n\n";
	const insert = `${lead}${excerpt}\n\n`;
	return { at: text.length, insert, cursor: text.length + insert.length };
}

// 新旧段落只换中间不同的那一截，编辑器里撤销与光标都更稳。
function diffRectoTextChange(before, after) {
	const a = String(before || ""), b = String(after || "");
	let head = 0;
	while (head < a.length && head < b.length && a[head] === b[head]) head++;
	let tail = 0;
	while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
	return { from: head, to: a.length - tail, text: b.slice(head, b.length - tail) };
}

// 浮动条放在选区上方居中；上方放不下就放下方；左右不出窗口。
function placeRectoSelectionToolbar(rect, size, viewport, bounds = viewport) {
	const gap = 8;
	const width = size.width, height = size.height;
	let top = rect.top - height - gap;
	if (top < Math.max(bounds.top, viewport.top) + 4) top = rect.bottom + gap;
	top = Math.min(top, viewport.bottom - height - 4);
	let left = rect.left + rect.width / 2 - width / 2;
	left = Math.max(viewport.left + 4, Math.min(left, viewport.right - width - 4));
	return { top: Math.round(top), left: Math.round(left) };
}

// 文本偏移 → 编辑器行列（{ line, ch }，都从 0 起）。改动后的新选区要按新文本算，旧编辑器的 offsetToPos 算不了。
function rectoOffsetToPos(text, offset) {
	const before = String(text || "").slice(0, Math.max(0, offset));
	const line = before.split("\n").length - 1;
	return { line, ch: before.length - (before.lastIndexOf("\n") + 1) };
}

// 在渲染文字（原样，含换行与多余空白）里找选中文字的第 index 次出现，返回原样文字里的起止偏移；
// 空白折叠与 rectoRenderedOccurrence 一致，阅读模式写回后用它把同样的字重新选上。
function locateRectoRenderedOccurrence(rawText, selectedText, index) {
	const raw = String(rawText || "");
	const needle = normalizeRectoSelectionText(selectedText);
	if (!needle) return null;
	let plain = "";
	const map = [];
	for (let i = 0; i < raw.length; i++) {
		if (/\s/.test(raw[i])) {
			if (!plain || plain.endsWith(" ")) continue;
			plain += " ";
		} else plain += raw[i];
		map.push(i);
	}
	const at = rectoOccurrences(plain, needle)[index];
	return at === undefined ? null : { from: map[at], to: map[at + needle.length - 1] + 1 };
}

// T165：点论文段落链接时，从发起点击的笔记里找出这条链接所在引用块的文字（摘录 / 复制引用的格式：
// 引用块最后一行行尾是链接）。同一条链接在笔记里出现多次且引的字不一样，就分不清点的是哪条，返回空。
function findRectoQuoteForLink(noteText, linktext) {
	const lines = String(noteText || "").replace(/\r\n/g, "\n").split("\n");
	const quotes = new Set();
	const opener = `[[${linktext}`;
	for (let i = 0; i < lines.length; i++) {
		let at = lines[i].indexOf(opener);
		let found = false;
		while (at >= 0) {
			const next = lines[i][at + opener.length];
			if (next === "|" || next === "]") { found = true; break; }
			at = lines[i].indexOf(opener, at + 1);
		}
		if (!found) continue;
		if (!/^\s*>/.test(lines[i])) { quotes.add(""); continue; }
		const parts = [lines[i].slice(0, at)];
		for (let k = i - 1; k >= 0 && /^\s*>/.test(lines[k]); k--) parts.unshift(lines[k]);
		quotes.add(parts.map(line => line.replace(/^\s*(?:>\s?)+/, "")).join("\n").trim());
	}
	return quotes.size === 1 ? [...quotes][0] : "";
}

// 在一段源码里找引用文字（去格式后比对），返回第一处的源码偏移；摘录里带的 == ** 等记号不影响。
function locateRectoQuoteInBlock(blockSource, quote) {
	const needle = normalizeRectoSelectionText(projectRectoInlineText(quote).plain);
	if (!needle || needle.includes(RECTO_OBJECT_CHAR)) return null;
	const { plain, map } = projectRectoInlineText(blockSource);
	const at = plain.indexOf(needle);
	return at < 0 ? null : { from: map[at], to: map[at + needle.length - 1] + 1, text: needle };
}
// ── T170 论文页标题导览 ─────────────────────────────────────────────
// 判定写在这里（纯函数，挂进 __test）；取标题、落 DOM、跳转在 plugin/heading-nav.js。
// 形式（用户 2026-11-26 拍板）：阅读区右缘一列细刻度，每个一、二级标题一条，按顺序等距，长短表层级，
// 当前所在的节高亮；悬停或聚焦时刻度原地展开成目录（标题与刻度同一行），点击跳转。只在论文的原文 / 译文页出现。
const RECTO_HEADING_NAV_CLASS = "recto-heading-nav";
// 栏宽不够时整条隐藏，宁可没有也不压正文。
const RECTO_HEADING_NAV_MIN_WIDTH = 560;
// 浮层里最多缩进几级；更深的标题与最后一级对齐，不再往右缩。
const RECTO_HEADING_NAV_MAX_DEPTH = 3;

// 标题文字去掉块锚点（`^rc-000008`）和常见行内记号，留给浮层显示。行内公式 `$…$` 原样保留，显示时再渲染。
function cleanRectoHeadingText(text) {
	return String(text || "")
		.replace(/(?:^|\s+)\^[A-Za-z0-9-]+\s*$/, "")
		.replace(/!?\[\[([^\]|]*)\|([^\]]*)\]\]/g, "$2")
		.replace(/!?\[\[([^\]]*)\]\]/g, "$1")
		.replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
		.replace(/(\*\*|__|==|~~)(.+?)\1/g, "$2")
		.replace(/(^|[^\w*])[*_]([^*_\s][^*_]*?)[*_](?=[^\w*]|$)/g, "$1$2")
		.replace(/`([^`]*)`/g, "$1")
		.replace(/<[^>]+>/g, "")
		.replace(/\s+/g, " ")
		.trim();
}

// 浮层一行拆成文字段与公式段：`$…$` / `$$…$$` 里的交给 Obsidian 排版，其余是纯文字。
// 行内公式的 `$` 内侧不能是空白（与 Obsidian 规则一致），所以「$5 and $6」这类价钱不算公式。
function splitRectoHeadingMath(text) {
	const parts = [];
	const source = String(text || "");
	const pattern = /\$\$([^$]+)\$\$|\$([^$\s](?:[^$]*[^$\s])?)\$/g;
	let last = 0;
	for (let match = pattern.exec(source); match; match = pattern.exec(source)) {
		if (match.index > last) parts.push({ text: source.slice(last, match.index) });
		parts.push({ tex: (match[1] ?? match[2]).trim() });
		last = match.index + match[0].length;
	}
	if (last < source.length) parts.push({ text: source.slice(last) });
	return parts;
}

// headings：metadataCache 的 `{ heading, level, position: { start: { line } } }`，或测试里的 `{ text, level, line }`。
// 返回导览条目；不足两个标题时返回空（只有一个标题的导览没有用处）。
// 论文的一级标题是题名（全库实测：每篇恰好一个 `#`，章节从 `##` 起），所以全篇唯一的、打头的一级标题不进导览，
// 层级从剩下的最浅一级算起：深度 0、1 画刻度，浮层里全部列出。
function buildRectoHeadingNavItems(headings) {
	let list = [];
	for (const heading of Array.isArray(headings) ? headings : []) {
		const level = Number(heading?.level);
		const line = Number(heading?.line ?? heading?.position?.start?.line);
		const text = cleanRectoHeadingText(heading?.text ?? heading?.heading);
		if (!text || !Number.isInteger(level) || level < 1 || level > 6 || !Number.isFinite(line) || line < 0) continue;
		list.push({ text, level, line });
	}
	list.sort((a, b) => a.line - b.line);
	if (list.length > 1 && list[0].level === 1 && !list.slice(1).some(item => item.level === 1)) list = list.slice(1);
	if (list.length < 2) return [];
	const base = Math.min(...list.map(item => item.level));
	return list.map((item, index) => {
		const depth = item.level - base;
		return { index, text: item.text, level: item.level, line: item.line, depth: Math.min(depth, RECTO_HEADING_NAV_MAX_DEPTH), tick: depth <= 1 };
	});
}

// 当前所在的节：顶端那一行之前（含）的最后一个标题；还没读到第一个标题时为 -1。
// topLine 来自阅读 / 编辑视图的 getScroll()，是视口顶端对应的源码行（可带小数）。
function findRectoActiveHeading(items, topLine) {
	if (!Array.isArray(items)) return -1;
	return findRectoActiveByPosition(items.map(item => item.line), Number(topLine) + 0.5);
}

// 位置按顺序排好的一列里，「已经读到」的最后一条（位置 ≤ position）；一条都没到为 -1。
// 位置不是有限数的条目（PDF 那页还没量到）跳过，不打断后面的判断。Markdown 用源码行，PDF 用像素。
function findRectoActiveByPosition(tops, position) {
	const at = Number(position);
	if (!Array.isArray(tops) || !Number.isFinite(at)) return -1;
	let active = -1;
	for (let i = 0; i < tops.length; i++) {
		const top = Number(tops[i]);
		if (!Number.isFinite(top)) continue;
		if (top <= at) active = i;
		else break;
	}
	return active;
}

// 刻度只画深度 0、1；当前节在更深的标题里时，亮它所属的那条刻度。
function findRectoActiveTick(items, activeIndex) {
	for (let i = Math.min(Number(activeIndex), (items?.length || 0) - 1); i >= 0; i--) if (items[i].tick) return i;
	return -1;
}

// 行距（第二版）：刻度与标题同一行，收起与展开共用这一个行距，刻度在两种状态下不挪位。
// 整列最多占栏高八成，最疏 28px；再密标题就挤不下一行字了，所以最密 22px，放不下时列表自己滚。
function computeRectoHeadingTickPitch(tickCount, height) {
	const count = Math.max(1, Number(tickCount) || 1);
	const room = Math.max(0, Number(height) || 0) * 0.8;
	return Math.max(22, Math.min(28, Math.floor(room / count)));
}

// 这一栏要不要挂导览：开关开着、是论文原文 / 译文 / PDF、栏够宽、至少两个标题、不是手机。
function shouldShowRectoHeadingNav(state = {}) {
	if (state.enabled === false || state.mobile) return false;
	if (state.role !== "source" && state.role !== "translation" && state.role !== "pdf") return false;
	if (!(Number(state.width) >= RECTO_HEADING_NAV_MIN_WIDTH)) return false;
	return Number(state.count) >= 2;
}

// 导览身份：标题文字、层级、位置任一变了才重建 DOM，只是滚动时只改高亮。
function rectoHeadingNavKey(items) {
	return JSON.stringify((items || []).map(item => [item.text, item.depth, item.tick, item.line, item.pageIndex, item.fraction]));
}

// ── T173 PDF 阅读页书签导览 ─────────────────────────────────────────
// 同一套刻度条，条目来自 PDF 自带书签（/Outlines）。没有书签就不挂，不拿转换标题兜底（用户 2026-11-26）。
// 书签自带页码与页内坐标，不需要和转换结果对齐。读书签、量页几何、跳转在 plugin/heading-nav.js。
const RECTO_PDF_OUTLINE_MAX_ITEMS = 800;
// 一、二级刻度超过这个数（多半带了图表目录之类的长清单），刻度只画一级。
const RECTO_PDF_OUTLINE_MAX_TICKS = 48;
// 跳过去时书签位置留在视口顶端往下这么多像素；判定当前节时也按这条线。
const RECTO_PDF_NAV_TOP_MARGIN = 16;

// pdf.js 显式目标 `[页引用, { name }, …参数]` 里的页内 top 换成「从页顶往下的比例」（0 = 页顶）。
// pageView = page.view（[x0, y0, x1, y1]，PDF 坐标原点在左下）。拿不到 top（Fit、XYZ 的 top 为 null）、
// 或页面旋转 90 / 270 度时回到页顶——最多停在页顶附近，不会跳错页。
function computeRectoPdfDestFraction(dest, pageView, rotate) {
	if (!Array.isArray(dest) || !Array.isArray(pageView) || pageView.length < 4) return 0;
	const mode = dest[1] && dest[1].name;
	const top = mode === "XYZ" ? dest[3] : (mode === "FitH" || mode === "FitBH") ? dest[2] : mode === "FitR" ? dest[5] : null;
	const y0 = Math.min(Number(pageView[1]), Number(pageView[3]));
	const y1 = Math.max(Number(pageView[1]), Number(pageView[3]));
	const height = y1 - y0;
	if (typeof top !== "number" || !Number.isFinite(top) || !(height > 0)) return 0;
	const turn = (((Number(rotate) || 0) % 360) + 360) % 360;
	const fraction = turn === 0 ? (y1 - top) / height : turn === 180 ? (top - y0) / height : 0;
	return Math.max(0, Math.min(1, fraction));
}

// tree：解析过目标的书签树 `[{ title, pageIndex, fraction, items }]`，pageIndex 解析不了为 null。
// 返回与 Markdown 侧同形的条目（多了 pageIndex / fraction，没有 line）；不足两条时返回空。
// - 单根（题名，或 T169 见过的文章类型包装「Comment」）往下剥，和 Markdown 侧不收题名同理；
// - 目标解析不了的条目丢掉，它的子项照常保留；
// - 按页内位置排序（书签顺序不保证与正文一致，而当前节按位置判）。
function buildRectoPdfOutlineNavItems(tree) {
	let roots = Array.isArray(tree) ? tree : [];
	for (let guard = 0; guard < 3 && roots.length === 1 && Array.isArray(roots[0] && roots[0].items) && roots[0].items.length; guard++) roots = roots[0].items;
	const flat = [];
	const walk = (nodes, depth) => {
		for (const node of nodes) {
			if (flat.length >= RECTO_PDF_OUTLINE_MAX_ITEMS) return;
			const text = String((node && node.title) || "").replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
			const pageIndex = node ? node.pageIndex : null;
			const fraction = Number(node && node.fraction);
			if (text && Number.isInteger(pageIndex) && pageIndex >= 0) {
				flat.push({ text, depth, pageIndex, fraction: Number.isFinite(fraction) ? Math.max(0, Math.min(1, fraction)) : 0, order: flat.length });
			}
			if (node && Array.isArray(node.items) && node.items.length) walk(node.items, depth + 1);
		}
	};
	walk(roots, 0);
	if (flat.length < 2) return [];
	flat.sort((a, b) => a.pageIndex - b.pageIndex || a.fraction - b.fraction || a.order - b.order);
	const base = Math.min(...flat.map(item => item.depth));
	const tickDepth = flat.filter(item => item.depth - base <= 1).length > RECTO_PDF_OUTLINE_MAX_TICKS ? 0 : 1;
	return flat.map((item, index) => {
		const depth = item.depth - base;
		return { index, text: item.text, depth: Math.min(depth, RECTO_HEADING_NAV_MAX_DEPTH), tick: depth <= tickDepth, pageIndex: item.pageIndex, fraction: item.fraction };
	});
}

// 每条书签在 PDF 滚动内容里的像素 top = 页顶 + 比例 × 页高。缩放会改页高，所以每次现算，不缓存像素。
// geometry 来自 measureRectoPdfPageGeometry；那页没量到时为 NaN。
function computeRectoPdfOutlineTops(items, geometry) {
	return (Array.isArray(items) ? items : []).map(item => {
		const page = geometry && typeof geometry.get === "function" ? geometry.get(item.pageIndex) : null;
		return page && page.height > 0 ? page.top + item.fraction * page.height : NaN;
	});
}
function rectoResourcePath(path) {
	const clean = __recto_runtime.obsidian.normalizePath(String(path || "")).normalize("NFC");
	return process.platform === "win32" ? clean.toLowerCase() : clean;
}

function rectoResourcesOverlap(left, right) {
	if (left === right) return true;
	if (!left.startsWith("path:") || !right.startsWith("path:")) return false;
	return left.startsWith(`${right}/`) || right.startsWith(`${left}/`);
}

// Claims are acquired atomically and held until their operation finishes. A directory
// also protects its children; unrelated papers never share a library-wide claim.
class RectoOperationResources {
	constructor() { this.claims = new Map(); }
	conflicts(owner, keys) {
		for (const [other, claimed] of this.claims) {
			if (other === owner) continue;
			if (keys.some(key => [...claimed].some(value => rectoResourcesOverlap(key, value)))) return true;
		}
		return false;
	}
	acquire(owner, keys) {
		if (this.conflicts(owner, keys)) return false;
		const claimed = this.claims.get(owner) || new Set();
		for (const key of keys) claimed.add(key);
		this.claims.set(owner, claimed);
		return true;
	}
	release(owner) { this.claims.delete(owner); }
}

Object.defineProperty(module.exports, "RECTO_ALIGNED_BLOCK_ATTRIBUTE", {
	enumerable: true,
	configurable: true,
	get() { return RECTO_ALIGNED_BLOCK_ATTRIBUTE; },
});
Object.defineProperty(module.exports, "RECTO_ALIGNED_HIGHLIGHT_CLASS", {
	enumerable: true,
	configurable: true,
	get() { return RECTO_ALIGNED_HIGHLIGHT_CLASS; },
});
Object.defineProperty(module.exports, "RECTO_ALIGNMENT_REBUILD_DELAY_MS", {
	enumerable: true,
	configurable: true,
	get() { return RECTO_ALIGNMENT_REBUILD_DELAY_MS; },
});
Object.defineProperty(module.exports, "RECTO_DUAL_PANE_DRIVER_IDLE_MS", {
	enumerable: true,
	configurable: true,
	get() { return RECTO_DUAL_PANE_DRIVER_IDLE_MS; },
});
Object.defineProperty(module.exports, "RECTO_ALIGN_FOCUS_RATIO", {
	enumerable: true,
	configurable: true,
	get() { return RECTO_ALIGN_FOCUS_RATIO; },
});
Object.defineProperty(module.exports, "RECTO_PDF_FLASH_CLASS", {
	enumerable: true,
	configurable: true,
	get() { return RECTO_PDF_FLASH_CLASS; },
});
Object.defineProperty(module.exports, "RECTO_PDF_FLASH_REMOVE_MS", {
	enumerable: true,
	configurable: true,
	get() { return RECTO_PDF_FLASH_REMOVE_MS; },
});
Object.defineProperty(module.exports, "RECTO_PDF_PAGE_FILL", {
	enumerable: true,
	configurable: true,
	get() { return RECTO_PDF_PAGE_FILL; },
});
Object.defineProperty(module.exports, "RECTO_PDF_CLICK_SUPPRESS_MS", {
	enumerable: true,
	configurable: true,
	get() { return RECTO_PDF_CLICK_SUPPRESS_MS; },
});
Object.defineProperty(module.exports, "RECTO_RESIZE_SETTLE_MS", {
	enumerable: true,
	configurable: true,
	get() { return RECTO_RESIZE_SETTLE_MS; },
});
Object.defineProperty(module.exports, "resolveRectoMdCoord", {
	enumerable: true,
	configurable: true,
	get() { return resolveRectoMdCoord; },
});
Object.defineProperty(module.exports, "getRectoMdScroller", {
	enumerable: true,
	configurable: true,
	get() { return getRectoMdScroller; },
});
Object.defineProperty(module.exports, "measureRectoReadingBlockTops", {
	enumerable: true,
	configurable: true,
	get() { return measureRectoReadingBlockTops; },
});
Object.defineProperty(module.exports, "measureRectoEditorBlockTops", {
	enumerable: true,
	configurable: true,
	get() { return measureRectoEditorBlockTops; },
});
Object.defineProperty(module.exports, "isRectoDualPaneIntact", {
	enumerable: true,
	configurable: true,
	get() { return isRectoDualPaneIntact; },
});
Object.defineProperty(module.exports, "describeRectoAlignmentBlocker", {
	enumerable: true,
	configurable: true,
	get() { return describeRectoAlignmentBlocker; },
});
Object.defineProperty(module.exports, "describeRectoMissingPartner", {
	enumerable: true,
	configurable: true,
	get() { return describeRectoMissingPartner; },
});
Object.defineProperty(module.exports, "describeRectoAlignmentDegradation", {
	enumerable: true,
	configurable: true,
	get() { return describeRectoAlignmentDegradation; },
});
Object.defineProperty(module.exports, "isRectoReadingScrollIntent", {
	enumerable: true,
	configurable: true,
	get() { return isRectoReadingScrollIntent; },
});
Object.defineProperty(module.exports, "isRectoVerticalScrollbarHit", {
	enumerable: true,
	configurable: true,
	get() { return isRectoVerticalScrollbarHit; },
});
Object.defineProperty(module.exports, "RectoPreviewResizeGuard", {
	enumerable: true,
	configurable: true,
	get() { return RectoPreviewResizeGuard; },
});
Object.defineProperty(module.exports, "RectoDualPaneSession", {
	enumerable: true,
	configurable: true,
	get() { return RectoDualPaneSession; },
});
Object.defineProperty(module.exports, "findRectoPdfScroller", {
	enumerable: true,
	configurable: true,
	get() { return findRectoPdfScroller; },
});
Object.defineProperty(module.exports, "getRectoPdfViewScroller", {
	enumerable: true,
	configurable: true,
	get() { return getRectoPdfViewScroller; },
});
Object.defineProperty(module.exports, "measureRectoPdfPageGeometry", {
	enumerable: true,
	configurable: true,
	get() { return measureRectoPdfPageGeometry; },
});
Object.defineProperty(module.exports, "RectoPdfCompareSession", {
	enumerable: true,
	configurable: true,
	get() { return RectoPdfCompareSession; },
});
Object.defineProperty(module.exports, "RECTO_READER_ACTION_CLASS", {
	enumerable: true,
	configurable: true,
	get() { return RECTO_READER_ACTION_CLASS; },
});
Object.defineProperty(module.exports, "classifyRectoPaperFileRole", {
	enumerable: true,
	configurable: true,
	get() { return classifyRectoPaperFileRole; },
});
Object.defineProperty(module.exports, "describeRectoReaderActions", {
	enumerable: true,
	configurable: true,
	get() { return describeRectoReaderActions; },
});
Object.defineProperty(module.exports, "describeRectoReaderMarkMenu", {
	enumerable: true,
	configurable: true,
	get() { return describeRectoReaderMarkMenu; },
});
Object.defineProperty(module.exports, "describeRectoReaderCiteMenu", {
	enumerable: true,
	configurable: true,
	get() { return describeRectoReaderCiteMenu; },
});
Object.defineProperty(module.exports, "rectoReaderActionsKey", {
	enumerable: true,
	configurable: true,
	get() { return rectoReaderActionsKey; },
});
Object.defineProperty(module.exports, "parseRectoParagraphLink", {
	enumerable: true,
	configurable: true,
	get() { return parseRectoParagraphLink; },
});
Object.defineProperty(module.exports, "RECTO_SELECTION_TOOLBAR_CLASS", {
	enumerable: true,
	configurable: true,
	get() { return RECTO_SELECTION_TOOLBAR_CLASS; },
});
Object.defineProperty(module.exports, "RECTO_FORMAT_MARKERS", {
	enumerable: true,
	configurable: true,
	get() { return RECTO_FORMAT_MARKERS; },
});
Object.defineProperty(module.exports, "RECTO_OBJECT_CHAR", {
	enumerable: true,
	configurable: true,
	get() { return RECTO_OBJECT_CHAR; },
});
Object.defineProperty(module.exports, "describeRectoSelectionToolbar", {
	enumerable: true,
	configurable: true,
	get() { return describeRectoSelectionToolbar; },
});
Object.defineProperty(module.exports, "findRectoInlineProtectedSpans", {
	enumerable: true,
	configurable: true,
	get() { return findRectoInlineProtectedSpans; },
});
Object.defineProperty(module.exports, "isRectoWordChar", {
	enumerable: true,
	configurable: true,
	get() { return isRectoWordChar; },
});
Object.defineProperty(module.exports, "findRectoFormatSpans", {
	enumerable: true,
	configurable: true,
	get() { return findRectoFormatSpans; },
});
Object.defineProperty(module.exports, "rectoFormatKind", {
	enumerable: true,
	configurable: true,
	get() { return rectoFormatKind; },
});
Object.defineProperty(module.exports, "removeRectoTokens", {
	enumerable: true,
	configurable: true,
	get() { return removeRectoTokens; },
});
Object.defineProperty(module.exports, "spanTokens", {
	enumerable: true,
	configurable: true,
	get() { return spanTokens; },
});
Object.defineProperty(module.exports, "applyRectoInlineFormat", {
	enumerable: true,
	configurable: true,
	get() { return applyRectoInlineFormat; },
});
Object.defineProperty(module.exports, "projectRectoInlineText", {
	enumerable: true,
	configurable: true,
	get() { return projectRectoInlineText; },
});
Object.defineProperty(module.exports, "normalizeRectoSelectionText", {
	enumerable: true,
	configurable: true,
	get() { return normalizeRectoSelectionText; },
});
Object.defineProperty(module.exports, "rectoOccurrences", {
	enumerable: true,
	configurable: true,
	get() { return rectoOccurrences; },
});
Object.defineProperty(module.exports, "rectoRenderedOccurrence", {
	enumerable: true,
	configurable: true,
	get() { return rectoRenderedOccurrence; },
});
Object.defineProperty(module.exports, "locateRectoRenderedSelection", {
	enumerable: true,
	configurable: true,
	get() { return locateRectoRenderedSelection; },
});
Object.defineProperty(module.exports, "findRectoAnchoredBlocks", {
	enumerable: true,
	configurable: true,
	get() { return findRectoAnchoredBlocks; },
});
Object.defineProperty(module.exports, "findRectoParagraphRange", {
	enumerable: true,
	configurable: true,
	get() { return findRectoParagraphRange; },
});
Object.defineProperty(module.exports, "locateRectoAnchoredSelection", {
	enumerable: true,
	configurable: true,
	get() { return locateRectoAnchoredSelection; },
});
Object.defineProperty(module.exports, "locateRectoUniqueSelection", {
	enumerable: true,
	configurable: true,
	get() { return locateRectoUniqueSelection; },
});
Object.defineProperty(module.exports, "findRectoParagraphAnchor", {
	enumerable: true,
	configurable: true,
	get() { return findRectoParagraphAnchor; },
});
Object.defineProperty(module.exports, "buildRectoExcerptMarkdown", {
	enumerable: true,
	configurable: true,
	get() { return buildRectoExcerptMarkdown; },
});
Object.defineProperty(module.exports, "planRectoExcerptAppend", {
	enumerable: true,
	configurable: true,
	get() { return planRectoExcerptAppend; },
});
Object.defineProperty(module.exports, "diffRectoTextChange", {
	enumerable: true,
	configurable: true,
	get() { return diffRectoTextChange; },
});
Object.defineProperty(module.exports, "placeRectoSelectionToolbar", {
	enumerable: true,
	configurable: true,
	get() { return placeRectoSelectionToolbar; },
});
Object.defineProperty(module.exports, "rectoOffsetToPos", {
	enumerable: true,
	configurable: true,
	get() { return rectoOffsetToPos; },
});
Object.defineProperty(module.exports, "locateRectoRenderedOccurrence", {
	enumerable: true,
	configurable: true,
	get() { return locateRectoRenderedOccurrence; },
});
Object.defineProperty(module.exports, "findRectoQuoteForLink", {
	enumerable: true,
	configurable: true,
	get() { return findRectoQuoteForLink; },
});
Object.defineProperty(module.exports, "locateRectoQuoteInBlock", {
	enumerable: true,
	configurable: true,
	get() { return locateRectoQuoteInBlock; },
});
Object.defineProperty(module.exports, "RECTO_HEADING_NAV_CLASS", {
	enumerable: true,
	configurable: true,
	get() { return RECTO_HEADING_NAV_CLASS; },
});
Object.defineProperty(module.exports, "RECTO_HEADING_NAV_MIN_WIDTH", {
	enumerable: true,
	configurable: true,
	get() { return RECTO_HEADING_NAV_MIN_WIDTH; },
});
Object.defineProperty(module.exports, "RECTO_HEADING_NAV_MAX_DEPTH", {
	enumerable: true,
	configurable: true,
	get() { return RECTO_HEADING_NAV_MAX_DEPTH; },
});
Object.defineProperty(module.exports, "cleanRectoHeadingText", {
	enumerable: true,
	configurable: true,
	get() { return cleanRectoHeadingText; },
});
Object.defineProperty(module.exports, "splitRectoHeadingMath", {
	enumerable: true,
	configurable: true,
	get() { return splitRectoHeadingMath; },
});
Object.defineProperty(module.exports, "buildRectoHeadingNavItems", {
	enumerable: true,
	configurable: true,
	get() { return buildRectoHeadingNavItems; },
});
Object.defineProperty(module.exports, "findRectoActiveHeading", {
	enumerable: true,
	configurable: true,
	get() { return findRectoActiveHeading; },
});
Object.defineProperty(module.exports, "findRectoActiveByPosition", {
	enumerable: true,
	configurable: true,
	get() { return findRectoActiveByPosition; },
});
Object.defineProperty(module.exports, "findRectoActiveTick", {
	enumerable: true,
	configurable: true,
	get() { return findRectoActiveTick; },
});
Object.defineProperty(module.exports, "computeRectoHeadingTickPitch", {
	enumerable: true,
	configurable: true,
	get() { return computeRectoHeadingTickPitch; },
});
Object.defineProperty(module.exports, "shouldShowRectoHeadingNav", {
	enumerable: true,
	configurable: true,
	get() { return shouldShowRectoHeadingNav; },
});
Object.defineProperty(module.exports, "rectoHeadingNavKey", {
	enumerable: true,
	configurable: true,
	get() { return rectoHeadingNavKey; },
});
Object.defineProperty(module.exports, "RECTO_PDF_OUTLINE_MAX_ITEMS", {
	enumerable: true,
	configurable: true,
	get() { return RECTO_PDF_OUTLINE_MAX_ITEMS; },
});
Object.defineProperty(module.exports, "RECTO_PDF_OUTLINE_MAX_TICKS", {
	enumerable: true,
	configurable: true,
	get() { return RECTO_PDF_OUTLINE_MAX_TICKS; },
});
Object.defineProperty(module.exports, "RECTO_PDF_NAV_TOP_MARGIN", {
	enumerable: true,
	configurable: true,
	get() { return RECTO_PDF_NAV_TOP_MARGIN; },
});
Object.defineProperty(module.exports, "computeRectoPdfDestFraction", {
	enumerable: true,
	configurable: true,
	get() { return computeRectoPdfDestFraction; },
});
Object.defineProperty(module.exports, "buildRectoPdfOutlineNavItems", {
	enumerable: true,
	configurable: true,
	get() { return buildRectoPdfOutlineNavItems; },
});
Object.defineProperty(module.exports, "computeRectoPdfOutlineTops", {
	enumerable: true,
	configurable: true,
	get() { return computeRectoPdfOutlineTops; },
});
Object.defineProperty(module.exports, "rectoResourcePath", {
	enumerable: true,
	configurable: true,
	get() { return rectoResourcePath; },
});
Object.defineProperty(module.exports, "rectoResourcesOverlap", {
	enumerable: true,
	configurable: true,
	get() { return rectoResourcesOverlap; },
});
Object.defineProperty(module.exports, "RectoOperationResources", {
	enumerable: true,
	configurable: true,
	get() { return RectoOperationResources; },
});