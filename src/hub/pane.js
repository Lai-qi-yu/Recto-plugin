"use strict";

// Hub pane sizing and resizers

// Extracted from main.js lines 28504-28624.

const __recto_hub_model = require("./model.js");
const __recto_ui_i18n = require("../ui/i18n.js");

// Hub 视图（T58）。用工厂延迟到 onload 才读 obsidian.ItemView：测试里的 obsidian mock 没有 ItemView，
// 顶层 `extends obsidian.ItemView` 会在 require 阶段就抛错。
const HUB_LIST_CHUNK = 60;
let rectoHubViewClass = null;

// T176：论文库左栏与详情栏可拖动的栏宽。
// 默认仍是 styles.css 里的 clamp() 自适应（0 = 自动）；拖过才按用户的像素宽，双击手柄回到自动。
// **形态判断仍只有 @container 一处**：手柄在哪一档出现、用户宽度在哪一档生效、窗口变窄时怎么让出中间栏，
// 全写在 CSS 里。这里唯一量宽度的地方是「拖动起点」与「松手后实际落到多宽」——那是在读用户手势的结果，
// 不是替 CSS 决定布局，所以 Hub 视图里「不许测宽」那条护栏不受影响（tests/hub-view.test.js）。
const HUB_PANE_WIDTH_LIMITS = { nav: { min: 160, max: 400 }, detail: { min: 240, max: 640 } };
const HUB_PANE_WIDTH_STEP = 16;
const HUB_PANE_WIDTH_DEFAULT = { nav: 0, detail: 0 };

function clampHubPaneWidth(pane, width) {
	const limits = HUB_PANE_WIDTH_LIMITS[pane];
	const number = Number(width);
	if (!limits || !Number.isFinite(number) || number <= 0) return 0;
	return Math.round(Math.min(limits.max, Math.max(limits.min, number)));
}

function normalizeHubPaneWidths(raw) {
	const value = raw && typeof raw === "object" ? raw : {};
	const out = {};
	for (const pane of Object.keys(HUB_PANE_WIDTH_LIMITS)) out[pane] = clampHubPaneWidth(pane, value[pane]);
	return out;
}

// 0 = 自动：去掉变量与开关类，CSS 回到 clamp()。有值时只挂变量，真正的上限（让出中间栏）由 CSS 的 min() 管。
function applyRectoHubPaneWidths(rootEl, widths) {
	if (!rootEl) return;
	const normalized = normalizeHubPaneWidths(widths);
	for (const pane of Object.keys(HUB_PANE_WIDTH_LIMITS)) {
		const width = normalized[pane];
		if (width) rootEl.style.setProperty(`--rc-hub-${pane}-w`, `${width}px`);
		else rootEl.style.removeProperty(`--rc-hub-${pane}-w`);
		rootEl.toggleClass(`has-${pane}-width`, !!width);
	}
}

// 左栏手柄贴在左栏右缘：往右拖变宽（+1）；详情栏手柄贴在详情栏左缘：往左拖变宽（-1）。
function bindRectoHubPaneResizer(view, pane, handleEl, paneEl) {
	const direction = pane === "nav" ? 1 : -1;
	const limits = HUB_PANE_WIDTH_LIMITS[pane];
	const label = __recto_ui_i18n.rectoUiText(pane === "nav" ? "hub.resizeNav" : "hub.resizeDetail");
	handleEl.setAttribute("role", "separator");
	handleEl.setAttribute("aria-orientation", "vertical");
	handleEl.setAttribute("aria-label", label);
	handleEl.setAttribute("aria-valuemin", String(limits.min));
	handleEl.setAttribute("aria-valuemax", String(limits.max));
	handleEl.setAttribute("title", label);
	handleEl.tabIndex = 0;
	const renderedWidth = () => Math.round(paneEl.getBoundingClientRect().width);
	const syncValue = () => handleEl.setAttribute("aria-valuenow", String(view.paneWidths[pane] || renderedWidth()));
	const setWidth = width => {
		view.paneWidths = { ...view.paneWidths, [pane]: clampHubPaneWidth(pane, width) };
		applyRectoHubPaneWidths(view.rootEl, view.paneWidths);
	};
	// 松手后存「实际落到多宽」：窗口不够宽时 CSS 的 min() 会把它截短，存截短后的值，看到的与记住的一致。
	const commit = () => {
		if (view.paneWidths[pane]) setWidth(renderedWidth());
		syncValue();
		saveRectoHubPaneWidths(view);
	};
	let drag = null;
	handleEl.addEventListener("pointerdown", event => {
		if (event.button !== 0) return;
		event.preventDefault();
		drag = { x: event.clientX, start: renderedWidth(), moved: false, pointerId: event.pointerId };
		// 捕获失败（指针已离开、合成事件）不影响拖动本身，只是移出手柄后收不到 move。
		try { handleEl.setPointerCapture?.(event.pointerId); } catch { /* 见上 */ }
		handleEl.addClass("is-dragging");
		view.rootEl.addClass("is-resizing");
	});
	handleEl.addEventListener("pointermove", event => {
		if (!drag || event.pointerId !== drag.pointerId) return;
		const delta = event.clientX - drag.x;
		if (!drag.moved && Math.abs(delta) < 2) return;
		drag.moved = true;
		setWidth(drag.start + direction * delta);
	});
	const finish = event => {
		if (!drag || (event && event.pointerId !== drag.pointerId)) return;
		const moved = drag.moved;
		drag = null;
		handleEl.removeClass("is-dragging");
		view.rootEl.removeClass("is-resizing");
		if (moved) commit();
	};
	handleEl.addEventListener("pointerup", finish);
	handleEl.addEventListener("pointercancel", finish);
	handleEl.addEventListener("lostpointercapture", finish);
	handleEl.addEventListener("dblclick", event => {
		event.preventDefault();
		setWidth(0);
		syncValue();
		saveRectoHubPaneWidths(view);
	});
	handleEl.addEventListener("keydown", event => {
		if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
		event.preventDefault();
		const step = (event.key === "ArrowRight" ? 1 : -1) * direction * HUB_PANE_WIDTH_STEP;
		setWidth((view.paneWidths[pane] || renderedWidth()) + step);
		commit();
	});
	handleEl.addEventListener("focus", syncValue);
}

// 栏宽是跨论文库视图的偏好：存进设置，并同步到其他已开着的论文库标签页。值没变就不落盘。
function saveRectoHubPaneWidths(view) {
	const plugin = view.plugin;
	const next = normalizeHubPaneWidths(view.paneWidths);
	const previous = normalizeHubPaneWidths(plugin.settings?.hubPaneWidths);
	if (next.nav === previous.nav && next.detail === previous.detail) return;
	plugin.settings.hubPaneWidths = next;
	for (const leaf of view.app?.workspace?.getLeavesOfType?.(__recto_hub_model.RECTO_HUB_VIEW_TYPE) || []) {
		const other = leaf.view;
		if (!other || other === view || !other.rootEl) continue;
		other.paneWidths = { ...next };
		applyRectoHubPaneWidths(other.rootEl, next);
	}
	void plugin.save();
}

Object.defineProperty(module.exports, "HUB_LIST_CHUNK", {
	enumerable: true,
	configurable: true,
	get() { return HUB_LIST_CHUNK; },
});
Object.defineProperty(module.exports, "rectoHubViewClass", {
	enumerable: true,
	configurable: true,
	get() { return rectoHubViewClass; },
	set(value) { rectoHubViewClass = value; },
});
Object.defineProperty(module.exports, "HUB_PANE_WIDTH_LIMITS", {
	enumerable: true,
	configurable: true,
	get() { return HUB_PANE_WIDTH_LIMITS; },
});
Object.defineProperty(module.exports, "HUB_PANE_WIDTH_STEP", {
	enumerable: true,
	configurable: true,
	get() { return HUB_PANE_WIDTH_STEP; },
});
Object.defineProperty(module.exports, "HUB_PANE_WIDTH_DEFAULT", {
	enumerable: true,
	configurable: true,
	get() { return HUB_PANE_WIDTH_DEFAULT; },
});
Object.defineProperty(module.exports, "clampHubPaneWidth", {
	enumerable: true,
	configurable: true,
	get() { return clampHubPaneWidth; },
});
Object.defineProperty(module.exports, "normalizeHubPaneWidths", {
	enumerable: true,
	configurable: true,
	get() { return normalizeHubPaneWidths; },
});
Object.defineProperty(module.exports, "applyRectoHubPaneWidths", {
	enumerable: true,
	configurable: true,
	get() { return applyRectoHubPaneWidths; },
});
Object.defineProperty(module.exports, "bindRectoHubPaneResizer", {
	enumerable: true,
	configurable: true,
	get() { return bindRectoHubPaneResizer; },
});
Object.defineProperty(module.exports, "saveRectoHubPaneWidths", {
	enumerable: true,
	configurable: true,
	get() { return saveRectoHubPaneWidths; },
});