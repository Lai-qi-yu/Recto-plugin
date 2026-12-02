"use strict";

// CodeMirror decorations, anchors, image sizing, and unknown glyphs

// Extracted from main.js lines 3628-4241.

const __recto_reader_theme = require("./theme.js");
const __recto_runtime = require("../runtime.js");

// 编辑态光标：Obsidian 空选区时用浏览器原生 caret（宽高不可定制），选中时才画 .cm-cursor，两种状态几何不一致。
// 主题视图内两者都由 styles.css 隐藏，统一改由本层自绘：VS Code 风的行高锚定长度（默认 16px×1.75 下为 22px），
// 以测量框中心（即行盒中心）为锚；标题等大字号处不短于测量框本身。
const READER_CARET_LINE_INSET_PX = 6;

function createReaderCaretLayerExtension() {
	const { layer, RectangleMarker } = require("@codemirror/view");
	const { EditorSelection } = require("@codemirror/state");
	return layer({
		above: true,
		class: "recto-caret-layer",
		update(update, dom) {
			if (update.transactions.some((tr) => tr.selection)) {
				dom.style.animationName = dom.style.animationName === "cm-blink" ? "cm-blink2" : "cm-blink";
			}
			return update.docChanged || update.selectionSet || update.geometryChanged || update.viewportChanged;
		},
		markers(view) {
			if (!view.dom.closest(`.${__recto_reader_theme.READER_THEME_CLASS}`)) return [];
			// 表格单元格是嵌套 CM；空单元格上 RectangleMarker 常量不到几何，改走原生 caret。
			if (view.dom.closest(".cm-table-widget")) return [];
			const markers = [];
			for (const range of view.state.selection.ranges) {
				const head = range.empty ? range : EditorSelection.cursor(range.head, range.head > range.anchor ? -1 : 1);
				for (const rect of RectangleMarker.forRange(view, "recto-caret", head)) {
					const height = Math.max(rect.height, view.defaultLineHeight - READER_CARET_LINE_INSET_PX);
					markers.push(new RectangleMarker(
						"recto-caret",
						rect.left,
						rect.top + (rect.height - height) / 2,
						rect.width,
						height
					));
				}
			}
			return markers;
		},
	});
}

function matchesReaderSelectionRect(rect, style) {
	return ["left", "top", "width", "height"].every(key => Math.abs(parseFloat(style[key]) - rect[key]) < 0.5);
}

function isReaderSelectionColorVisible(color) {
	const value = String(color || "").trim().toLowerCase();
	if (!value || value === "transparent") return false;
	const alpha = value.match(/\/\s*([\d.]+)(%)?\s*\)$/) || value.match(/^rgba\([^)]*,\s*([\d.]+)(%)?\s*\)$/);
	return !alpha || Number(alpha[1]) > 0;
}

// T87-1-E: keep the browser's active selection when YOLO switches to its persisted
// rectangles on pointerup. Only matching plain rectangles are hidden; pinned
// ranges elsewhere and pending/updated/rewrite feedback remain owned by YOLO.
function createReaderYoloSelectionExtension() {
	const { ViewPlugin, RectangleMarker } = require("@codemirror/view");
	const { EditorSelection } = require("@codemirror/state");
	return ViewPlugin.fromClass(class {
		constructor(view) {
			this.view = view;
			this.hidden = new Set();
			this.queued = false;
			this.destroyed = false;
			this.schedule = () => {
				if (this.queued || this.destroyed) return;
				this.queued = true;
				queueMicrotask(() => {
					this.queued = false;
					if (!this.destroyed) this.sync();
				});
			};
			const doc = view.dom.ownerDocument;
			this.observer = new doc.defaultView.MutationObserver(this.schedule);
			this.layerObserver = new doc.defaultView.MutationObserver(this.schedule);
			// The marker attributes written below are deliberately not observed.
			this.observer.observe(view.dom, { attributes: true, attributeFilter: ["class"] });
			this.observer.observe(view.scrollDOM, { childList: true });
			this.themeHost = view.dom.closest(".workspace-leaf-content");
			if (this.themeHost) this.observer.observe(this.themeHost, { attributes: true, attributeFilter: ["class", "style", "data-rc-theme"] });
			doc.addEventListener("selectionchange", this.schedule);
			this.schedule();
		}
		update(update) {
			if (update.selectionSet || update.docChanged || update.geometryChanged || update.viewportChanged || update.focusChanged) this.schedule();
		}
		sync() {
			const view = this.view, doc = view.dom.ownerDocument;
			const layer = view.scrollDOM.querySelector(":scope > .yolo-selection-highlight-layer");
			const rewriteLayer = view.scrollDOM.querySelector(":scope > .yolo-selection-rewrite-layer");
			if (layer !== this.layer || rewriteLayer !== this.rewriteLayer) {
				this.layerObserver.disconnect();
				if (layer) this.layerObserver.observe(layer, { childList: true, subtree: true, attributes: true, attributeFilter: ["style", "class"] });
				if (rewriteLayer) this.layerObserver.observe(rewriteLayer, { childList: true, subtree: true, attributes: true, attributeFilter: ["class"] });
				this.layer = layer;
				this.rewriteLayer = rewriteLayer;
			}
			const range = view.state.selection.main;
			const native = doc.getSelection();
			const nativeRange = native && native.rangeCount === 1 && !native.isCollapsed ? native.getRangeAt(0) : null;
			const nativeNode = nativeRange && nativeRange.commonAncestorContainer;
			const nativeElement = nativeNode && (nativeNode.nodeType === 1 ? nativeNode : nativeNode.parentElement);
			let active = Boolean(layer && view.hasFocus && !range.empty && view.state.selection.ranges.length === 1 &&
				view.dom.closest(`.${__recto_reader_theme.READER_THEME_CLASS}`) && !doc.body.classList.contains("is-mobile") &&
				!view.dom.closest(".cm-table-widget") && nativeElement && nativeElement.closest(".cm-editor") === view.dom &&
				view.contentDOM.contains(nativeNode));
			const hide = new Set();
			if (active) {
				try {
					// A nested table/input or a DOM-only selection must keep its own renderer.
					active = view.posAtDOM(nativeRange.startContainer, nativeRange.startOffset) === range.from &&
						view.posAtDOM(nativeRange.endContainer, nativeRange.endOffset) === range.to;
					const markers = Array.from(layer.children);
					if (markers.some(el => el.matches(".yolo-selection-persisted-layer-pending, .yolo-selection-persisted-layer-updated")) ||
						view.dom.querySelector(".yolo-selection-rewrite-outline, .yolo-selection-rewrite-candidate-overlay")) active = false;
					if (active) {
						const rects = [];
						const from = Math.max(range.from, view.viewport.from), to = Math.min(range.to, view.viewport.to);
						if (from < to) for (let number = view.state.doc.lineAt(from).number; number <= view.state.doc.lineAt(to).number; number++) {
							const line = view.state.doc.line(number), start = Math.max(from, line.from), end = Math.min(to, line.to);
							if (start < end) rects.push(...RectangleMarker.forRange(view, "", EditorSelection.range(start, end)));
						}
						for (const marker of markers) {
							if (!marker.classList.contains("yolo-selection-persisted-layer")) continue;
							if (rects.some(rect => matchesReaderSelectionRect(rect, marker.style))) hide.add(marker);
						}
					}
				} catch (_) {
					// A stale/detached DOM range must never interfere with native/plugin UI.
					active = false;
					hide.clear();
				}
			}
			// Restore native paint first, then verify the effective pseudo style on
			// selected text before hiding anything. Obsidian wraps contentDOM in
			// cm-sizer/cm-contentContainer; stale CSS or a stronger plugin rule must
			// fall back to YOLO rather than leave BOTH renderers invisible.
			view.dom.toggleAttribute("data-rc-native-yolo-selection", active);
			if (active) {
				try {
					const selectedElement = nativeRange.startContainer.nodeType === 1 ? nativeRange.startContainer : nativeRange.startContainer.parentElement;
					active = isReaderSelectionColorVisible(doc.defaultView.getComputedStyle(selectedElement, "::selection").backgroundColor);
				} catch (_) { active = false; }
				if (!active) hide.clear();
			}
			// These paint-only changes settle before the browser's next frame.
			for (const marker of this.hidden) if (!hide.has(marker)) marker.removeAttribute("data-rc-selection-duplicate");
			for (const marker of hide) marker.setAttribute("data-rc-selection-duplicate", "");
			this.hidden = hide;
			view.dom.toggleAttribute("data-rc-native-yolo-selection", active);
		}
		destroy() {
			this.destroyed = true;
			this.observer.disconnect();
			this.layerObserver.disconnect();
			this.view.dom.ownerDocument.removeEventListener("selectionchange", this.schedule);
			this.view.dom.removeAttribute("data-rc-native-yolo-selection");
			for (const marker of this.hidden) marker.removeAttribute("data-rc-selection-duplicate");
			this.hidden.clear();
		}
	});
}

// Live Preview images are editor widgets, not Markdown postprocessor sections (Obsidian 1.13.7 native probe).
// Reuse the display-only image binding; never dispatch document/selection changes.
function createRectoImageSizeExtension(plugin) {
	const { ViewPlugin } = require("@codemirror/view");
	return ViewPlugin.fromClass(class {
		constructor(view) {
			this.view = view;
			this.bindings = new Map();
			this.win = view.dom.ownerDocument.defaultView;
			this.schedule = () => {
				if (this.destroyed || this.frame != null) return;
				this.frame = this.win.requestAnimationFrame(() => { this.frame = null; this.refresh(); });
			};
			if (this.win.MutationObserver) {
				this.observer = new this.win.MutationObserver(this.schedule);
				this.observer.observe(view.contentDOM, { childList: true, subtree: true, attributes: true, attributeFilter: ["src", "width", "height"] });
			}
			this.schedule();
		}
		refresh() {
			if (this.destroyed || plugin.isUnloading) return;
			const view = this.view;
			const live = view.dom.closest(".markdown-source-view.is-live-preview");
			const path = live && __recto_runtime.obsidian.editorInfoField ? view.state.field(__recto_runtime.obsidian.editorInfoField, false)?.file?.path : null;
			const roots = new Map();
			if (path) for (const img of view.contentDOM.querySelectorAll(".image-embed img[src]")) {
				const embed = img.closest(".internal-embed[src]");
				const root = embed ? embed.parentElement : img.parentElement;
				if (root) {
					if (!roots.has(root)) roots.set(root, []);
					roots.get(root).push({ img, embed, key: JSON.stringify([path, img.getAttribute("src"), img.getAttribute("width"), img.getAttribute("height")]) });
				}
			}
			for (const [root, binding] of this.bindings) {
				const images = roots.get(root);
				if (images?.length === binding.images.length && images.every((image, index) => {
					const previous = binding.images[index];
					return image.img === previous.img && image.embed === previous.embed && image.key === previous.key;
				})) continue;
				binding.child?.onunload();
				this.bindings.delete(root);
			}
			for (const [root, images] of roots) {
				if (this.bindings.has(root)) continue;
				const binding = { images, child: null };
				this.bindings.set(root, binding);
				void plugin.resizeRectoImages(root, { sourcePath: path,
					addChild: child => { binding.child = child; },
					onImageResize: () => { if (!this.destroyed) view.requestMeasure(); },
				}).catch(() => { binding.child?.onunload(); });
			}
		}
		update() { this.schedule(); }
		destroy() {
			this.destroyed = true;
			if (this.frame != null) this.win.cancelAnimationFrame(this.frame);
			this.observer?.disconnect();
			for (const binding of this.bindings.values()) binding.child?.onunload();
			this.bindings.clear();
		}
	});
}

function findRectoAnchorRanges(markdown, syntaxSkips = []) {
	const text = String(markdown || "");
	const ranges = [];
	// Fallback for multiline spans split by the host stream parser. Block boundaries
	// take precedence over inline pairing (CommonMark 0.31.2 sections 3.1 and 6.1).
	const inlineCode = [];
	let blockStart = null, blockEnd = 0, quoteDepth = 0;
	const flushInlineCode = () => {
		if (blockStart === null) return;
		const ticks = Array.from(text.slice(blockStart, blockEnd).matchAll(/`+/g));
		for (let i = 0; i < ticks.length; i++) {
			let slashes = 0;
			for (let at = blockStart + ticks[i].index - 1; at >= blockStart && text[at] === "\\"; at--) slashes++;
			// Outside code a backslash escapes the first backtick, not the rest of a run.
			const skipped = slashes % 2;
			const length = ticks[i][0].length - skipped;
			if (!length) continue;
			const close = ticks.findIndex((tick, index) => index > i && tick[0].length === length);
			if (close < 0) continue;
			inlineCode.push({ from: blockStart + ticks[i].index + skipped,
				to: blockStart + ticks[close].index + ticks[close][0].length });
			i = close;
		}
		blockStart = null;
	};
	let lineStart = 0;
	let fence = null, frontmatter = false, listContentIndent = 0;
	for (const line of text.split("\n")) {
		const cleanLine = line.endsWith("\r") ? line.slice(0, -1) : line;
		const contentLine = cleanLine.replace(/^(?: {0,3}>[\t ]?)+/, "");
		const depth = (cleanLine.match(/^(?: {0,3}>[\t ]?)+/)?.[0].match(/>/g) || []).length;
		if (depth !== quoteDepth) listContentIndent = 0;
		const indent = (contentLine.match(/^[\t ]*/)?.[0] || "").replace(/\t/g, "    ").length;
		const listMarker = (indent < 4 || (listContentIndent > 0 && indent < listContentIndent + 4))
			? /^(\s*)(?:[-+*]|\d+[.)])[\t ]+/.exec(contentLine) : null;
		if (!fence && !frontmatter && contentLine.trim()) {
			if (listMarker) listContentIndent = listMarker[0].replace(/\t/g, "    ").length;
			else if (indent < listContentIndent) listContentIndent = 0;
		}
		let literal = false;
		if (lineStart === 0 && cleanLine === "---") { frontmatter = true; literal = true; }
		else if (frontmatter) { literal = true; if (/^(?:---|\.\.\.)\s*$/.test(cleanLine)) frontmatter = false; }
		else if (fence) {
			literal = true;
			const close = contentLine.match(/^\s*(`{3,}|~{3,})\s*$/);
			if (close && close[1][0] === fence[0] && close[1].length >= fence.length) fence = null;
		} else {
			const open = contentLine.match(/^\s*(?:(?:[-+*]|\d+[.)])\s+)?(`{3,}|~{3,})/);
			if (open) { fence = open[1]; literal = true; }
			else if (!listMarker && indent >= listContentIndent + 4) literal = true;
		}
		const heading = /^ {0,3}#{1,6}(?:\s|$)/.test(contentLine);
		const separator = /^ {0,3}(?:=+|-+|(?:\*[\t ]*){3,}|(?:_[\t ]*){3,})\s*$/.test(contentLine);
		const item = /^\s*(?:[-+*]|\d+[.)])\s+/.test(contentLine);
		if (literal || !contentLine.trim() || heading || separator || item || depth !== quoteDepth) flushInlineCode();
		if (!literal && contentLine.trim() && !separator) {
			if (blockStart === null) blockStart = lineStart;
			blockEnd = lineStart + cleanLine.length;
			if (heading) flushInlineCode();
		}
		quoteDepth = depth;
		// Joining lines may move an existing marker into the middle of a line. Keep its bytes hidden too.
		for (const match of literal ? [] : cleanLine.matchAll(/(?:^|[\t ])(\^rc-(\d{6})(?:-d\d{2})?)(?=$|[\t ])/g)) {
			const markerOffset = match.index;
			const from = lineStart + markerOffset;
			const to = from + match[0].length;
			ranges.push({
				from,
				to,
				lineStart,
				lineEnd: lineStart + cleanLine.length,
				marker: match[1],
				ordinalText: match[2],
				standalone: cleanLine.trim() === match[1],
				visible: false,
			});
		}
		lineStart += line.length + 1;
	}
	flushInlineCode();
	return ranges.filter(range => ![...inlineCode, ...syntaxSkips].some(code => range.from < code.to && range.to > code.from));
}

// Reading mode only consumes the final block ID in a paragraph. After a line join,
// earlier private markers can become ordinary text; hide those without rewriting Markdown.
function hideRectoAnchorsInElement(el, markers) {
	if (!el?.textContent?.includes("^rc-") || !el.ownerDocument?.createTreeWalker) return;
	const walker = el.ownerDocument.createTreeWalker(el, 4 /* NodeFilter.SHOW_TEXT */);
	const targets = [];
	for (let node = walker.nextNode(); node; node = walker.nextNode()) {
		if (!node.nodeValue?.includes("^rc-")) continue;
		if (node.parentElement?.closest("pre, code, .math, mjx-container, a, textarea, script, style, svg, .metadata-container")) continue;
		targets.push(node);
	}
	for (const node of targets) {
		const ranges = findRectoAnchorRanges(node.nodeValue).filter(range => markers.has(range.marker));
		for (const range of ranges.reverse()) {
			const from = range.to - range.marker.length;
			node.nodeValue = node.nodeValue.slice(0, from) + node.nodeValue.slice(range.to);
		}
		// A standalone marker before the following paragraph must not leave a blank line.
		if (ranges.length && !node.nodeValue.trim() && node.nextSibling?.nodeName === "BR") node.nextSibling.remove();
	}
}

function buildRectoAnchorRepairs(previousMarkdown, nextMarkdown, changedRanges, anchors = findRectoAnchorRanges(previousMarkdown)) {
	const previous = String(previousMarkdown || "");
	const next = String(nextMarkdown || "");
	const changes = Array.isArray(changedRanges) ? changedRanges : [];
	const repairs = [];
	for (const change of changes) {
		if (!change) continue;
		const ending = anchors.find(item => change.fromA === item.from && change.toA <= item.to - item.marker.length);
		if (ending && next.slice(change.fromB, change.toB).startsWith("\n")) {
			// Native Enter may consume the space before the hidden ID. Keep the ID on the original paragraph.
			repairs.push({ from: change.fromB, to: change.toB + ending.to - change.toA,
				insert: previous.slice(ending.from, ending.to) + next.slice(change.fromB, change.toB) });
			continue;
		}
		if (anchors.some(item => item.to === change.fromA) && change.toA > change.fromA &&
			/^\s+$/.test(previous.slice(change.fromA, change.toA)) && change.fromB === change.toB && /\S/.test(next[change.fromB] || "")) {
			// Joining lines must not turn a private ID into a different, longer block ID.
			repairs.push({ from: change.fromB, insert: " " });
			continue;
		}
		if (!change || !(change.toA > change.fromA) || change.toB !== change.fromB) continue;
		// Only restore deletions confined to a hidden marker. Body edits, whole blocks and moves remain native.
		const anchor = anchors.find(item => change.fromA >= item.from && change.toA <= item.to);
		if (!anchor) continue;
		const insert = previous.slice(change.fromA, change.toA);
		const existing = repairs.find(item => item.from === change.fromB);
		if (existing) existing.insert += insert;
		else repairs.push({ from: change.fromB, insert });
	}
	return repairs;
}

function createRectoAnchorExtension() {
	const { Decoration, EditorView, ViewPlugin, keymap } = require("@codemirror/view");
	const { EditorState, EditorSelection, ChangeSet, Prec } = require("@codemirror/state");
	const { ensureSyntaxTree, syntaxTree } = require("@codemirror/language");
	const livePreview = state => !!__recto_runtime.obsidian.editorLivePreviewField && state.field?.(__recto_runtime.obsidian.editorLivePreviewField, false) === true;
	const rangeCache = new WeakMap();
	const rangesFor = (state, repairs = null) => {
		const tree = ensureSyntaxTree(state, state.doc.length, 20) || syntaxTree(state);
		let cached = rangeCache.get(state.doc);
		if (!cached || cached.tree !== tree) {
			const skips = [];
			tree.iterate({ enter: node => {
				if (/(?:^|_)(?:inline-code|hmd-codeblock|hmd-indented-code)(?:_|$)/.test(node.name)) skips.push({ from: node.from, to: node.to });
			} });
			// Leave unparsed text alone until the host finishes parsing it.
			if (tree.length < state.doc.length) skips.push({ from: tree.length, to: state.doc.length });
			cached = { tree, skips, ranges: findRectoAnchorRanges(state.doc.toString(), skips) };
			rangeCache.set(state.doc, cached);
		}
		return repairs ? findRectoAnchorRanges(repairs.apply(state.doc).toString(), cached.skips.map(skip => ({
			from: repairs.mapPos(skip.from, 1), to: repairs.mapPos(skip.to, -1),
		}))) : cached.ranges;
	};
	const hiddenMarker = Decoration.replace({});
	const atomicMarker = Decoration.mark({});
	const anchorViewPlugin = ViewPlugin.fromClass(class {
		constructor(view) {
			this.refresh(view);
		}
		refresh(view) {
			if (!view.dom || typeof view.dom.closest !== "function" || !view.dom.closest(".markdown-source-view.is-live-preview")) {
				this.decorations = Decoration.none;
				this.atomicRanges = Decoration.none;
				return;
			}
			const ranges = rangesFor(view.state);
			this.decorations = Decoration.set(ranges.map(range => hiddenMarker.range(range.from, range.to)), true);
			this.atomicRanges = Decoration.set(ranges.map(range => atomicMarker.range(range.from, range.to)), true);
		}
		update(update) {
			this.refresh(update.view);
		}
	}, {
		decorations: value => value.decorations,
		provide: plugin => EditorView.atomicRanges.of(view => {
			const value = view.plugin(plugin);
			return value ? value.atomicRanges : Decoration.none;
		}),
	});
	const repairFilter = EditorState.transactionFilter.of(transaction => {
		if (!transaction.startState || !livePreview(transaction.startState)) return transaction;
		const changes = [];
		if (transaction.docChanged && !transaction.isUserEvent?.("undo") && !transaction.isUserEvent?.("redo")) {
			transaction.changes.iterChangedRanges((fromA, toA, fromB, toB) => changes.push({ fromA, toA, fromB, toB }));
		}
		const repairs = changes.length ? buildRectoAnchorRepairs(transaction.startState.doc.toString(), transaction.newDoc.toString(), changes, rangesFor(transaction.startState)) : [];
		// Repairs are in new-document coordinates, so build their ChangeSet against that length.
		const mappedRepairs = repairs.length ? ChangeSet.of(repairs, transaction.newDoc.length) : null;
		let selection = mappedRepairs ? transaction.newSelection.map(mappedRepairs) : transaction.newSelection;
		if (mappedRepairs) selection = EditorSelection.create(selection.ranges.map((range, index) => {
			const original = transaction.newSelection.ranges[index];
			const newline = repairs.find(repair => repair.to != null && original.empty && original.head >= repair.from && original.head < repair.to);
			return newline ? EditorSelection.cursor(mappedRepairs.mapPos(newline.from, -1) + newline.insert.indexOf("\n") + original.head - newline.from) : range;
		}), selection.mainIndex);
		const anchors = rangesFor(transaction.state, mappedRepairs);
		let moved = false;
		const ranges = selection.ranges.map(range => {
			if (!range.empty) return range;
			const anchor = anchors.find(item => range.head > item.from && range.head <= item.to);
			if (!anchor) return range;
			moved = true;
			return EditorSelection.cursor(anchor.from);
		});
		if (!repairs.length && !moved) return transaction;
		return [transaction, { changes: repairs, selection: EditorSelection.create(ranges, selection.mainIndex), sequential: true }];
	});
	const boundaryKeys = ["ArrowRight", "Backspace", "Delete"].map(key => ({ key, run: view => {
		if (!livePreview(view.state) || view.state.selection.ranges.length !== 1 || !view.state.selection.main.empty) return false;
		const head = view.state.selection.main.head;
		const anchors = rangesFor(view.state);
		// Do not merge a standalone formula/image anchor into the preceding fence or embed.
		const following = key === "Delete" && anchors.find(item => item.standalone && item.lineStart === head + 1);
		if (following) {
			view.dispatch({ selection: EditorSelection.cursor(Math.min(following.lineEnd + 1, view.state.doc.length)), scrollIntoView: true, userEvent: "select" });
			return true;
		}
		const anchor = anchors.find(item => head >= item.from && head <= item.to);
		if (!anchor) return false;
		if (key === "Backspace") {
			if (!anchor.standalone || !anchor.lineStart) return false;
			view.dispatch({ selection: EditorSelection.cursor(anchor.lineStart - 1), scrollIntoView: true, userEvent: "select" });
			return true;
		}
		const next = view.moveByChar(EditorSelection.cursor(anchor.to), true);
		if (next.head <= anchor.to) return true;
		if (key === "ArrowRight") view.dispatch({ selection: next, scrollIntoView: true, userEvent: "select" });
		else view.dispatch({ changes: { from: anchor.to, to: next.head }, scrollIntoView: true, userEvent: "delete.forward" });
		return true;
	} }));
	return [repairFilter, anchorViewPlugin, Prec.highest(keymap.of(boundaryKeys))];
}

// 未识别符号（T83-L）。解析器解不出字形时留下 U+FFFD；同一篇里它分别代表过 ξ、x、y、μ、ε，
// 而 PDF 文本层在这些位置是空的——没有任何本地证据能定出是哪个字，所以后端**原样保留**这个字符、
// 只报数量（`metadata.unrecognizedSymbolCount`），翻译 prompt 也明令模型不得据上下文补字。
// 保留原字符是有代价考量的：文本一个字节都没变，Sidecar 契约、`^rc-` 锚点与双栏对齐全不受影响；
// 要看得见这件事，只能由显示层来做。下面两处（阅读视图后处理 + 实时预览装饰）就是那个显示层。
const RECTO_UNKNOWN_GLYPH_CHAR = "\uFFFD";
const RECTO_UNKNOWN_GLYPH_CLASS = "recto-unknown-glyph";
const RECTO_UNKNOWN_GLYPH_LABEL = "未识别符号：原文此处的字符没有识别出来，已按原文保留，未做任何推测";
// 公式与代码块跳过：MathJax 输出的内部结构不该被塞进新元素，代码块里的原字符也该照原样看。
const RECTO_UNKNOWN_GLYPH_SKIP_SELECTOR = `.${RECTO_UNKNOWN_GLYPH_CLASS}, code, pre, .math, mjx-container`;

// \u7EAF\u6838\uFF1A\u8FD9\u6BB5\u6587\u672C\u91CC U+FFFD \u51FA\u73B0\u5728\u54EA\u4E9B\u4E0B\u6807\u3002\u5B9E\u65F6\u9884\u89C8\u7684\u88C5\u9970\u533A\u95F4\u4E0E\u8BA1\u6570\u90FD\u4ECE\u8FD9\u91CC\u51FA\u3002
function findRectoUnknownGlyphOffsets(text) {
	const value = String(text || "");
	const offsets = [];
	for (let index = value.indexOf(RECTO_UNKNOWN_GLYPH_CHAR); index >= 0; index = value.indexOf(RECTO_UNKNOWN_GLYPH_CHAR, index + 1)) {
		offsets.push(index);
	}
	return offsets;
}

// 行内代码与行内公式的区间（只在一行内成对，与 Markdown 一致）。反引号按「同长度的成对
// 反引号串」配，`$…$` 不许跨 `$`。宁可多圈一点也不能漏——漏了就是在代码里打标。
function findRectoInlineCodeAndMathRanges(line) {
	const ranges = [];
	const pattern = /(`+).*?\1|\$[^$]+\$/g;
	for (let match = pattern.exec(line); match; match = pattern.exec(line)) {
		ranges.push({ from: match.index, to: match.index + match[0].length });
	}
	return ranges;
}

/**
 * 实时预览里「不该打标」的区间。CM6 拿到的是纯文本，没有 DOM 可以 `closest()`，
 * 所以 `RECTO_UNKNOWN_GLYPH_SKIP_SELECTOR` 那条路在这里用不上，只能按文本认。
 * 覆盖面与那个选择器一一对应：围栏代码块 / 行内代码 / `$$` 块公式 / 行内公式。
 * **没闭合的围栏与块公式一律保护到文末**——正在敲的半截代码块同样不该被打标。
 */
function buildRectoUnknownGlyphSkipRanges(text) {
	const value = String(text || "");
	const ranges = [];
	let fenceFrom = -1;
	let fenceMark = "";
	let mathFrom = -1;
	let offset = 0;
	for (const line of value.split("\n")) {
		const end = offset + line.length;
		const trimmed = line.trim();
		const fence = /^(`{3,}|~{3,})/.exec(trimmed);
		if (fenceFrom >= 0) {
			// 闭合要求同种标记且不短于开栏，这是 CommonMark 的规矩。
			if (fence && fence[1][0] === fenceMark[0] && fence[1].length >= fenceMark.length) {
				ranges.push({ from: fenceFrom, to: end });
				fenceFrom = -1;
			}
		} else if (fence) {
			fenceFrom = offset;
			fenceMark = fence[1];
		} else if (mathFrom >= 0) {
			if (trimmed.includes("$$")) {
				ranges.push({ from: mathFrom, to: end });
				mathFrom = -1;
			}
		} else if (trimmed.startsWith("$$") && !trimmed.slice(2).includes("$$")) {
			mathFrom = offset;
		} else {
			for (const range of findRectoInlineCodeAndMathRanges(line)) {
				ranges.push({ from: offset + range.from, to: offset + range.to });
			}
		}
		offset = end + 1;
	}
	if (fenceFrom >= 0) ranges.push({ from: fenceFrom, to: value.length });
	if (mathFrom >= 0) ranges.push({ from: mathFrom, to: value.length });
	return ranges;
}

function isRectoUnknownGlyphSkipped(ranges, offset) {
	return (ranges || []).some(range => offset >= range.from && offset < range.to);
}

// 阅读视图后处理：只改 DOM，不动文件。标记里保留原字符，复制粘贴出去的仍是原文。
function markRectoUnknownGlyphsInElement(el) {
	if (!el || typeof el.textContent !== "string" || !el.textContent.includes(RECTO_UNKNOWN_GLYPH_CHAR)) return 0;
	const doc = el.ownerDocument;
	if (!doc || typeof doc.createTreeWalker !== "function") return 0;
	const walker = doc.createTreeWalker(el, 4 /* NodeFilter.SHOW_TEXT */);
	const targets = [];
	for (let node = walker.nextNode(); node; node = walker.nextNode()) {
		if (!node.nodeValue || !node.nodeValue.includes(RECTO_UNKNOWN_GLYPH_CHAR)) continue;
		const parent = node.parentElement;
		if (parent && typeof parent.closest === "function" && parent.closest(RECTO_UNKNOWN_GLYPH_SKIP_SELECTOR)) continue;
		targets.push(node);
	}
	let marked = 0;
	for (const node of targets) {
		if (!node.parentNode) continue;
		const fragment = doc.createDocumentFragment();
		const parts = node.nodeValue.split(RECTO_UNKNOWN_GLYPH_CHAR);
		parts.forEach((part, index) => {
			if (index > 0) {
				const span = doc.createElement("span");
				span.className = RECTO_UNKNOWN_GLYPH_CLASS;
				span.textContent = RECTO_UNKNOWN_GLYPH_CHAR;
				span.setAttribute("role", "img");
				span.setAttribute("title", RECTO_UNKNOWN_GLYPH_LABEL);
				span.setAttribute("aria-label", RECTO_UNKNOWN_GLYPH_LABEL);
				fragment.appendChild(span);
				marked++;
			}
			if (part) fragment.appendChild(doc.createTextNode(part));
		});
		node.parentNode.replaceChild(fragment, node);
	}
	return marked;
}

// 实时预览/源码视图：只加 mark 装饰、不替换文本，光标、选区与 coordsAtPos 都不受影响
// （对照阅读的位置量测就吃 coordsAtPos，替换装饰会把双栏对齐带偏）。只扫可视区。
function createRectoUnknownGlyphExtension() {
	const { Decoration, ViewPlugin } = require("@codemirror/view");
	const glyphMark = Decoration.mark({
		class: RECTO_UNKNOWN_GLYPH_CLASS,
		attributes: { title: RECTO_UNKNOWN_GLYPH_LABEL, "aria-label": RECTO_UNKNOWN_GLYPH_LABEL },
	});
	return ViewPlugin.fromClass(class {
		constructor(view) {
			this.skips = buildRectoUnknownGlyphSkipRanges(view.state.doc.toString());
			this.decorations = this.build(view);
		}
		build(view) {
			const ranges = [];
			for (const range of view.visibleRanges) {
				for (const offset of findRectoUnknownGlyphOffsets(view.state.doc.sliceString(range.from, range.to))) {
					const at = range.from + offset;
					// 代码块与公式里原样看：阅读视图靠 RECTO_UNKNOWN_GLYPH_SKIP_SELECTOR 跳过，
					// 这一侧此前一处不跳，同一篇文章两个视图给出两种结果。
					if (isRectoUnknownGlyphSkipped(this.skips, at)) continue;
					ranges.push(glyphMark.range(at, at + 1));
				}
			}
			return Decoration.set(ranges, true);
		}
		update(update) {
			// 跳过区间只随文档内容变，滚动不必重算（整篇 toString 与 anchor 扩展同一个量级）。
			if (update.docChanged) this.skips = buildRectoUnknownGlyphSkipRanges(update.state.doc.toString());
			if (update.docChanged || update.viewportChanged) this.decorations = this.build(update.view);
		}
	}, { decorations: value => value.decorations });
}

Object.defineProperty(module.exports, "READER_CARET_LINE_INSET_PX", {
	enumerable: true,
	configurable: true,
	get() { return READER_CARET_LINE_INSET_PX; },
});
Object.defineProperty(module.exports, "createReaderCaretLayerExtension", {
	enumerable: true,
	configurable: true,
	get() { return createReaderCaretLayerExtension; },
});
Object.defineProperty(module.exports, "matchesReaderSelectionRect", {
	enumerable: true,
	configurable: true,
	get() { return matchesReaderSelectionRect; },
});
Object.defineProperty(module.exports, "isReaderSelectionColorVisible", {
	enumerable: true,
	configurable: true,
	get() { return isReaderSelectionColorVisible; },
});
Object.defineProperty(module.exports, "createReaderYoloSelectionExtension", {
	enumerable: true,
	configurable: true,
	get() { return createReaderYoloSelectionExtension; },
});
Object.defineProperty(module.exports, "createRectoImageSizeExtension", {
	enumerable: true,
	configurable: true,
	get() { return createRectoImageSizeExtension; },
});
Object.defineProperty(module.exports, "findRectoAnchorRanges", {
	enumerable: true,
	configurable: true,
	get() { return findRectoAnchorRanges; },
});
Object.defineProperty(module.exports, "hideRectoAnchorsInElement", {
	enumerable: true,
	configurable: true,
	get() { return hideRectoAnchorsInElement; },
});
Object.defineProperty(module.exports, "buildRectoAnchorRepairs", {
	enumerable: true,
	configurable: true,
	get() { return buildRectoAnchorRepairs; },
});
Object.defineProperty(module.exports, "createRectoAnchorExtension", {
	enumerable: true,
	configurable: true,
	get() { return createRectoAnchorExtension; },
});
Object.defineProperty(module.exports, "RECTO_UNKNOWN_GLYPH_CHAR", {
	enumerable: true,
	configurable: true,
	get() { return RECTO_UNKNOWN_GLYPH_CHAR; },
});
Object.defineProperty(module.exports, "RECTO_UNKNOWN_GLYPH_CLASS", {
	enumerable: true,
	configurable: true,
	get() { return RECTO_UNKNOWN_GLYPH_CLASS; },
});
Object.defineProperty(module.exports, "RECTO_UNKNOWN_GLYPH_LABEL", {
	enumerable: true,
	configurable: true,
	get() { return RECTO_UNKNOWN_GLYPH_LABEL; },
});
Object.defineProperty(module.exports, "RECTO_UNKNOWN_GLYPH_SKIP_SELECTOR", {
	enumerable: true,
	configurable: true,
	get() { return RECTO_UNKNOWN_GLYPH_SKIP_SELECTOR; },
});
Object.defineProperty(module.exports, "findRectoUnknownGlyphOffsets", {
	enumerable: true,
	configurable: true,
	get() { return findRectoUnknownGlyphOffsets; },
});
Object.defineProperty(module.exports, "findRectoInlineCodeAndMathRanges", {
	enumerable: true,
	configurable: true,
	get() { return findRectoInlineCodeAndMathRanges; },
});
Object.defineProperty(module.exports, "buildRectoUnknownGlyphSkipRanges", {
	enumerable: true,
	configurable: true,
	get() { return buildRectoUnknownGlyphSkipRanges; },
});
Object.defineProperty(module.exports, "isRectoUnknownGlyphSkipped", {
	enumerable: true,
	configurable: true,
	get() { return isRectoUnknownGlyphSkipped; },
});
Object.defineProperty(module.exports, "markRectoUnknownGlyphsInElement", {
	enumerable: true,
	configurable: true,
	get() { return markRectoUnknownGlyphsInElement; },
});
Object.defineProperty(module.exports, "createRectoUnknownGlyphExtension", {
	enumerable: true,
	configurable: true,
	get() { return createRectoUnknownGlyphExtension; },
});