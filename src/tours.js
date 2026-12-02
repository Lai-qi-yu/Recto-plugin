"use strict";

// Onboarding, Hub, conversion, and reading tours

// Extracted from main.js lines 32301-34394.

const __recto_diagnostics = require("./diagnostics.js");
const __recto_hub_model = require("./hub/model.js");
const __recto_library_intake = require("./library/intake.js");
const __recto_runtime = require("./runtime.js");
const __recto_ui_brand = require("./ui/brand.js");
const __recto_ui_i18n = require("./ui/i18n.js");
const __recto_utils = require("./utils.js");

// ── T149 论文库导览（第一批演示）────────────────────────────────────────
// 压暗遮罩 + 亮区平滑移动 + 说明卡 + 假光标 + 朱批画圈。思路借鉴两个 MIT 库，代码自写、不打包依赖：
//   driver.js —— 全屏 SVG 一条 evenodd 路径挖洞：洞外的填充吃掉点击，洞里没有填充、点击落到下面的界面；
//                 换目标时逐帧补间洞的位置与大小。
//   Rough Notation —— 画圈是一条带抖动的椭圆路径，靠 stroke-dashoffset 动画「一笔画上去」。
// 纯函数（补间、遮罩路径、卡片落点、画圈路径）挂 __test；DOM、计时与事件留在 RectoHubTour 里。
// 演示只动导览自己的图层：假光标的「点击」不派发任何真实事件，右键菜单是仿制的，不会改用户数据。

// 插件目录里有这个文件时，每次打开论文库都自动开一遍导览（调试用）。分发包只有三件套，用户那里不会有它。
const RECTO_TOUR_DEBUG_MARKER = ".recto-tour-debug";
const RECTO_TOUR_HOLE_PADDING = 6;
const RECTO_TOUR_HOLE_RADIUS = 10;
const RECTO_TOUR_CARD_GAP = 14;
const RECTO_TOUR_EDGE = 12;
const RECTO_TOUR_HOLE_MS = 460;
// T151 示例论文：Attention Is All You Need。插件替用户从 arXiv 下载（走快速添加，和用户自己粘贴 arXiv 号同一条路），
// 不随插件分发全文——arXiv 上这篇不是 CC-BY，打包进分发包既有版权风险也撑大 main.js。
const RECTO_SAMPLE_PAPER_INPUT = "arXiv:1706.03762";
// 换步或关闭时，还在 await 的旧脚本拿到它就整段退出；playStep 的 catch 认得它，不当错误打日志。
const RECTO_TOUR_CANCELLED = Object.freeze({ rectoTourCancelled: true });

// T152 起步骤按章节组织（chapter）：第 0 章「开始」在 tour-opening.js，这里是「论文库」一章。
const HUB_TOUR_STEPS = Object.freeze([
	Object.freeze({ id: "layout", chapter: "hub", target: "hub", padding: 0 }),
	Object.freeze({ id: "nav", chapter: "hub", target: "nav" }),
	Object.freeze({ id: "list", chapter: "hub", target: "list" }),
	Object.freeze({ id: "context", chapter: "hub", target: "list", waitFor: "contextmenu" }),
	// T150：右栏一步 + 「换个摆法」——卡片里两张示意图，点一下真把论文库挪进左侧边栏或挪回主区。
	Object.freeze({ id: "detail", chapter: "hub", target: "detail" }),
	Object.freeze({ id: "placement", chapter: "hub", target: "hub", padding: 0, choices: Object.freeze(["main", "sidebar"]), nextKey: "tour.placement.keep", finishKey: "tour.placement.keep" }),
	// T160：最后一步请用户真点一下「转换本篇」，接上「转换」一章（登录卡 → 开始转换了）。选中的这篇已经转好（没有这个按钮）就跳过。
	Object.freeze({ id: "convert", chapter: "hub", target: "convert", waitFor: "convert", tryFirst: true, requires: "convert" }),
]);

// 不在论文库视图里、挂在整个窗口上的定位点（状态栏里的任务进度）。
const RECTO_TOUR_GLOBAL_TARGETS = Object.freeze(["task-status"]);

// 卡片头上的「章节名 · 第几步 / 共几步」与进度点只数本章：换章时章节名一换、点从头走（纯函数，挂 __test）。
function resolveRectoTourChapterProgress(steps, index) {
	const step = steps[index];
	if (!step) return { chapter: "", position: 0, total: 0 };
	const chapter = step.chapter || "hub";
	const indexes = steps.map((item, i) => ((item.chapter || "hub") === chapter ? i : -1)).filter(i => i >= 0);
	return { chapter, position: indexes.indexOf(index) + 1, total: indexes.length };
}

// 卡片底部放哪几个按钮（纯函数，挂 __test）。试手阶段没有主按钮，只留「跳过这步」——只跳过动手这一下、
// 接着走后面的步骤（真机反馈：原来的「跳过」直接结束整个导览，后面几步就没了）；最后一步才是结束。
// 试完或演示完都给主按钮，最后一步的主按钮是「完成」（或该步自己的 finishKey），其余是「下一步」。
// nextKey（T160）：不是最后一步也想用自己的主按钮文案（「论文库放在哪儿」后面接了「试试转换」，按钮仍叫「就用这个」）。
function resolveHubTourActions({ index, total, phase, waitFor = "", finishKey = "", nextKey = "" }) {
	const last = index >= total - 1;
	if (phase === "try") return { back: false, skip: last ? "tour.skip" : "tour.skipStep", skipAction: last ? "end" : "next", primary: null, primaryAction: null };
	if (phase === "done") return { back: false, skip: false, primary: last ? (finishKey || "tour.done") : (nextKey || "tour.next"), primaryAction: last ? "end" : "next" };
	const finishing = last && !waitFor;
	return { back: index > 0, skip: false, primary: finishing ? (finishKey || "tour.done") : (nextKey || "tour.next"), primaryAction: finishing ? "end" : "next" };
}

// 论文库此刻在哪：左右侧边栏都算「侧边栏」，其余（主区、独立窗口）算「主区」。
function resolveHubPlacement(rootKind) {
	return rootKind === "left" || rootKind === "right" ? "sidebar" : "main";
}

function easeRectoTour(t) {
	const x = Math.min(1, Math.max(0, Number(t) || 0));
	return x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2;
}

function interpolateRectoTourRect(from, to, t) {
	const k = easeRectoTour(t);
	const mix = key => from[key] + (to[key] - from[key]) * k;
	return { left: mix("left"), top: mix("top"), width: mix("width"), height: mix("height") };
}

// 亮区 = 目标外扩一圈留白，再夹回视口：目标贴着窗口边时，洞不能伸出屏幕。看不见的目标返回 null。
function padRectoTourRect(rect, viewport, padding = RECTO_TOUR_HOLE_PADDING) {
	if (!rect || !(rect.width > 0) || !(rect.height > 0)) return null;
	const left = Math.max(0, rect.left - padding);
	const top = Math.max(0, rect.top - padding);
	const right = Math.min(viewport.width, rect.left + rect.width + padding);
	const bottom = Math.min(viewport.height, rect.top + rect.height + padding);
	if (right - left < 1 || bottom - top < 1) return null;
	return { left, top, width: right - left, height: bottom - top };
}

// 外框一圈 + 圆角矩形洞，配 fill-rule="evenodd"：两圈重叠处（洞）不填充。没有洞就整屏压暗。
function buildRectoTourMaskPath(hole, viewport, radius = RECTO_TOUR_HOLE_RADIUS) {
	const n = value => Math.round(value * 10) / 10;
	const w = n(Math.max(0, viewport.width)), h = n(Math.max(0, viewport.height));
	const outer = `M0 0H${w}V${h}H0Z`;
	if (!hole) return outer;
	const r = n(Math.max(0, Math.min(radius, hole.width / 2, hole.height / 2)));
	const x = n(hole.left), y = n(hole.top), x2 = n(hole.left + hole.width), y2 = n(hole.top + hole.height);
	return `${outer}M${n(x + r)} ${y}H${n(x2 - r)}A${r} ${r} 0 0 1 ${x2} ${n(y + r)}V${n(y2 - r)}`
		+ `A${r} ${r} 0 0 1 ${n(x2 - r)} ${y2}H${n(x + r)}A${r} ${r} 0 0 1 ${x} ${n(y2 - r)}V${n(y + r)}A${r} ${r} 0 0 1 ${n(x + r)} ${y}Z`;
}

// 卡片放在亮区旁边空间够的一侧（右 → 左 → 下 → 上）；四边都放不下（亮区几乎占满窗口）就压在亮区底部居中。
// T152：prefer 指定先试哪一边（进度胶囊先试亮区正下方，像挂在它下面的一行状态）。
function placeRectoTourCard(hole, card, viewport, gap = RECTO_TOUR_CARD_GAP, edge = RECTO_TOUR_EDGE, prefer = "") {
	const clamp = (value, lo, hi) => Math.min(Math.max(value, lo), Math.max(lo, hi));
	const maxLeft = viewport.width - card.width - edge;
	const maxTop = viewport.height - card.height - edge;
	const settle = (side, left, top) => ({ side, left: Math.round(clamp(left, edge, maxLeft)), top: Math.round(clamp(top, edge, maxTop)) });
	if (!hole) return settle("center", (viewport.width - card.width) / 2, (viewport.height - card.height) / 2);
	const midX = hole.left + hole.width / 2 - card.width / 2;
	const midY = hole.top + hole.height / 2 - card.height / 2;
	const right = hole.left + hole.width, bottom = hole.top + hole.height;
	const options = [
		{ side: "right", room: viewport.width - right - gap - edge, need: card.width, left: right + gap, top: midY },
		{ side: "left", room: hole.left - gap - edge, need: card.width, left: hole.left - gap - card.width, top: midY },
		{ side: "bottom", room: viewport.height - bottom - gap - edge, need: card.height, left: midX, top: bottom + gap },
		{ side: "top", room: hole.top - gap - edge, need: card.height, left: midX, top: hole.top - gap - card.height },
	];
	// 指定了边：那边放得下就放那边，放不下就压进亮区底部正中——不跳到别的边去（真机：整个论文库亮着时，
	// 进度胶囊被甩到论文库外头的文件栏上）。
	const preferred = options.find(option => option.side === prefer);
	if (preferred) {
		if (preferred.room >= preferred.need) return settle(preferred.side, preferred.left, preferred.top);
		return settle("inside", midX, bottom - card.height - gap * 2);
	}
	const fit = options.find(option => option.room >= option.need);
	if (fit) return settle(fit.side, fit.left, fit.top);
	return settle("inside", midX, bottom - card.height - gap * 2);
}

// 卡片左边压到了要让位的栏（右边界 avoidRight）：右边那块放得下，就居中到那块里；放不下保持原位（纯函数，挂 __test）。
function shiftRectoTourCardPast(left, avoidRight, cardWidth, viewportWidth, gap = RECTO_TOUR_CARD_GAP * 2, edge = RECTO_TOUR_EDGE) {
	if (!(avoidRight > 0) || left >= avoidRight + gap) return left;
	const room = viewportWidth - avoidRight - gap - edge;
	if (room < cardWidth) return left;
	return Math.round(avoidRight + gap + (room - cardWidth) / 2);
}

// 可复现的伪随机（mulberry32）：同一个种子画出同一个圈，测试与重排都稳定。
function createRectoTourRandom(seed) {
	let state = (Number(seed) >>> 0) || 1;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let t = state;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

// 手画的圈：从左上起笔，顺时针绕一圈多一点，半径随进度漂移、逐点轻微抖动——首尾错开、闭不严，
// 才像人画的。采样点用 Catmull-Rom 转成三次贝塞尔，线条是圆润的而不是折线。
function buildRectoTourScribblePath(rect, seed = 1) {
	const random = createRectoTourRandom(seed);
	const cx = rect.left + rect.width / 2, cy = rect.top + rect.height / 2;
	const rx = rect.width / 2 * 1.03 + 9, ry = rect.height / 2 * 1.12 + 7;
	const start = -Math.PI * (0.66 + random() * 0.1);
	const sweep = Math.PI * 2 * (1.07 + random() * 0.05);
	const steps = 30;
	const points = [];
	for (let i = 0; i <= steps; i++) {
		const t = i / steps;
		const angle = start + sweep * t;
		const drift = 1 + (t - 0.5) * 0.05 + (random() - 0.5) * 0.03;
		points.push([cx + Math.cos(angle) * rx * drift, cy + Math.sin(angle) * ry * drift]);
	}
	const n = value => Math.round(value * 10) / 10;
	let d = `M${n(points[0][0])} ${n(points[0][1])}`;
	for (let i = 0; i < points.length - 1; i++) {
		const p0 = points[i - 1] || points[i], p1 = points[i], p2 = points[i + 1], p3 = points[i + 2] || p2;
		const c1x = p1[0] + (p2[0] - p0[0]) / 6, c1y = p1[1] + (p2[1] - p0[1]) / 6;
		const c2x = p2[0] - (p3[0] - p1[0]) / 6, c2y = p2[1] - (p3[1] - p1[1]) / 6;
		d += `C${n(c1x)} ${n(c1y)} ${n(c2x)} ${n(c2y)} ${n(p2[0])} ${n(p2[1])}`;
	}
	return d;
}

// 演示用的仿制右键菜单：文案与图标取真菜单的同一批键，真菜单改了文案这里跟着变。
// 只列最常用的前几组，`mark` 一项带标记子菜单（星标就在里面）。
const HUB_TOUR_MENU_ITEMS = Object.freeze([
	{ id: "copyPaths", key: "hub.context.copyPaths", icon: "clipboard" },
	{ id: "copyFiles", key: "hub.context.copyFiles", icon: "copy", submenu: true },
	{ id: "copyLink", key: "hub.context.copyLink", icon: "link" },
	{ id: "copyCitation", key: "hub.context.copyCitation", icon: "quote" },
	{ id: "copyBibliography", key: "hub.context.copyBibliography", icon: "book-open-text", submenu: true },
	{ separator: true },
	{ id: "mark", key: "hub.context.mark", icon: "circle-check", submenu: true },
	{ separator: true },
	{ id: "convert", key: "hub.context.convert", icon: "file-cog" },
	{ id: "translate", key: "hub.context.translate", icon: "languages" },
	{ separator: true },
	{ id: "rename", key: "hub.context.rename", icon: "pencil" },
]);

class RectoHubTour {
	constructor(plugin, view, options = {}) {
		this.plugin = plugin;
		this.view = view;
		this.steps = options.steps || HUB_TOUR_STEPS;
		this.onEnd = typeof options.onEnd === "function" ? options.onEnd : null;
		this.doc = view.containerEl.ownerDocument;
		this.win = this.doc.defaultView || window;
		this.reducedMotion = !!(this.win.matchMedia && this.win.matchMedia("(prefers-reduced-motion: reduce)").matches);
		this.index = -1;
		this.phase = "intro";
		// 每换一步 +1：还在跑的旧脚本发现号变了就自己收手，不会在新的一步里继续画。
		this.run = 0;
		this.hole = null;
		this.holeTarget = null;
		this.holeFrame = 0;
		this.refreshFrame = 0;
		this.timers = new Set();
		this.animations = new Set();
		this.cleanups = [];
		this.stepCleanups = [];
		this.scribbles = [];
		this.zones = [];
		this.cursorPos = null;
		// 镜头：某一步里临时把亮区挪到别的目标（第 0 章悬停预演、添加论文时跟着工具栏走），换步即还原。
		this.focus = null;
		// 第 0 章「开始」（T152）：欢迎、论文从哪来、放进来；只在首次引导或「再看一次引导」时带上。
		this.opening = this.steps.some(step => step.chapter === "start") ? new RectoTourOpening(this, options.opening || {}) : null;
		// 「转换」一章（T160）：登录卡、开始转换了。可以开场就带上，也可以由论文库一章最后一步接上（continueWith）。
		this.convertScene = options.convert ? new RectoTourConvertScene(this, options.convert) : null;
		// 「阅读」一章（T177）：舞台挂在论文页上而不是论文库上。targets 按名字给出论文页里的目标（页头按钮、正文、
		// 浮动条、标题刻度），home 是「这一页还在眼前」的判据：看不见就收起，回来重播当前步。
		this.targets = options.targets || null;
		this.home = options.home || "hub";
		this.readingScene = options.reading ? new RectoTourReadingScene(this, options.reading) : null;
	}

	get active() { return !!this.hostEl; }

	start() {
		if (this.hostEl) return;
		const doc = this.doc;
		this.returnFocus = doc.activeElement;
		// 名字走 aria-labelledby 指向卡片标题，不写 aria-label：Obsidian 会给带 aria-label 的元素弹悬停提示，
		// 宿主铺满全屏，提示就一直挂在屏幕底部正中（真机反馈）。
		const host = this.hostEl = doc.body.createDiv({ cls: "recto-ui recto-tour", attr: { role: "dialog", "aria-labelledby": "recto-tour-title" } });
		if (this.reducedMotion) host.addClass("is-reduced-motion");
		const mask = this.svg("svg", { class: "recto-tour-mask", "aria-hidden": "true" });
		this.maskPath = this.svg("path", { "fill-rule": "evenodd" });
		mask.appendChild(this.maskPath);
		// 亮区描一圈细亮边：深色主题下压暗与原底色很接近，只靠明暗看不出哪里是亮区。
		this.ringPath = this.svg("path", { class: "recto-tour-ring" });
		mask.appendChild(this.ringPath);
		host.appendChild(mask);
		this.zonesEl = host.createDiv({ cls: "recto-tour-zones", attr: { "aria-hidden": "true" } });
		this.menuLayerEl = host.createDiv({ cls: "recto-tour-menu-layer", attr: { "aria-hidden": "true" } });
		this.inkEl = this.svg("svg", { class: "recto-tour-ink", "aria-hidden": "true" });
		host.appendChild(this.inkEl);
		this.cursorEl = host.createDiv({ cls: "recto-tour-cursor", attr: { "aria-hidden": "true" } });
		__recto_ui_brand.setChromeIcon(this.cursorEl, "mouse-pointer-2");
		this.cardEl = host.createDiv({ cls: "recto-tour-card" });
		// 点到压暗处：不放行，卡片轻轻晃一下，告诉用户「操作在这里」。演示阶段整个遮罩（连亮区）都接住点击，
		// 只有「轮到你试试」时亮区才放行——否则演示中途双击论文会把人带出论文库（真机反馈）。
		for (const type of ["pointerdown", "contextmenu", "dblclick"]) {
			this.listen(mask, type, event => { event.preventDefault(); event.stopPropagation(); this.nudgeCard(); });
		}
		// click 也拦下：论文库在 document 上听点击来收起快速添加框，第 0 章正替用户开着它。
		this.listen(mask, "click", event => { event.preventDefault(); event.stopPropagation(); });
		// 拖文件进来落在遮罩上：不能让它掉进 Obsidian 的默认处理（会把 PDF 当附件塞进库根）。
		// 第 0 章「论文从哪来」那一步，拖到哪儿都算「拖 PDF 进来」。
		this.listen(mask, "dragover", event => {
			if (!__recto_library_intake.isRectoFileDrag(event)) return;
			event.preventDefault();
			const step = this.steps[this.index];
			if (event.dataTransfer) event.dataTransfer.dropEffect = step && step.id === "source" ? "copy" : "none";
		});
		this.listen(mask, "drop", event => {
			event.preventDefault();
			event.stopPropagation();
			const step = this.steps[this.index];
			if (this.opening && step && step.id === "source") void this.opening.dropFiles(event.dataTransfer && event.dataTransfer.files);
		});
		// 论文库被切到后台（打开了论文、换了标签页）：导览先收起，回到论文库时从当前这一步重播。
		const leafChange = this.plugin.app.workspace.on("active-leaf-change", () => this.scheduleRefresh());
		this.cleanups.push(() => this.plugin.app.workspace.offref(leafChange));
		const layoutChange = this.plugin.app.workspace.on("layout-change", () => this.scheduleRefresh());
		this.cleanups.push(() => this.plugin.app.workspace.offref(layoutChange));
		// 弹窗（设置、命令面板、账号面板……）挂在 body 上，图层比导览低：开着时导览的分区框会画到弹窗上面。
		// 盯着 body 的直接子节点，弹窗一出现就收起，关掉再回来（真机实测：设置窗口压在导览中间）。
		if (typeof this.win.MutationObserver === "function") {
			const modals = new this.win.MutationObserver(() => this.scheduleRefresh());
			modals.observe(doc.body, { childList: true });
			this.cleanups.push(() => modals.disconnect());
		}
		this.listen(this.win, "resize", () => this.scheduleRefresh());
		this.listen(doc, "scroll", () => this.scheduleRefresh(), true);
		this.listen(doc, "keydown", event => this.handleKeydown(event), true);
		if (typeof this.win.ResizeObserver === "function") {
			const observer = this.resizeObserver = new this.win.ResizeObserver(() => this.scheduleRefresh());
			observer.observe(this.view.containerEl);
			this.cleanups.push(() => observer.disconnect());
		}
		this.goTo(0);
	}

	end() {
		if (!this.hostEl) return;
		this.run++;
		this.clearStage();
		this.markOpening(false);
		for (const cleanup of this.cleanups.splice(0)) cleanup();
		if (this.holeFrame) this.win.cancelAnimationFrame(this.holeFrame);
		if (this.refreshFrame) this.win.cancelAnimationFrame(this.refreshFrame);
		this.hostEl.remove();
		this.hostEl = null;
		const focusTarget = this.returnFocus;
		if (focusTarget && focusTarget.isConnected && typeof focusTarget.focus === "function") focusTarget.focus({ preventScroll: true });
		if (this.onEnd) this.onEnd();
	}

	goTo(index) {
		if (!this.hostEl) return;
		let step = this.steps[index];
		// requires：这一步要演的东西此刻不在（选中的论文已转好，没有「转换本篇」），跳过它往后走。
		while (step && step.requires && !this.findTarget(step.requires)) step = this.steps[++index];
		if (!step) { this.end(); return; }
		this.index = index;
		this.setPhase(step.tryFirst ? "try" : "intro");
		const run = ++this.run;
		this.clearStage();
		this.focus = null;
		this.markOpening(step.chapter === "start");
		this.moveHole(this.resolveStepHole(step));
		this.renderCard();
		void this.playStep(step, run).catch(error => {
			if (error === RECTO_TOUR_CANCELLED) return;
			console.warn("Recto: hub tour step failed", __recto_diagnostics.getSanitizedErrorMessage(error));
		});
	}

	// 只有「轮到你试试」时亮区放行点击（CSS 看 is-interactive）；其余阶段遮罩整块接住。
	setPhase(phase) {
		this.phase = phase;
		if (this.hostEl) this.hostEl.toggleClass("is-interactive", phase === "try");
	}

	next() {
		const step = this.steps[this.index];
		const scene = this.sceneFor(step);
		if (scene) { void scene.next(step); return; }
		// 等用户动手的那一步：「下一步」先跳过演示、直接让用户试；试完才算走完。
		if (step && step.waitFor && this.phase === "intro") { this.enterTryPhase(this.run); return; }
		if (this.index >= this.steps.length - 1) this.end();
		else this.goTo(this.index + 1);
	}

	prev() {
		// 「放进来」是一次真添加，不能倒回去重放；论文库一章的第一步也不往回走进第 0 章。
		const before = this.steps[this.index - 1];
		const here = this.steps[this.index];
		if (!before || before.id === "adding" || (before.chapter || "hub") !== (here.chapter || "hub")) return;
		this.goTo(this.index - 1);
	}

	// 第 0 章演着时论文库的空态（「一键导入 Zotero」「添加论文」）先藏起来：同一件事说两遍、屏上两个主按钮（T152 真机截图）。
	markOpening(on) {
		if (this.view && this.view.containerEl) this.view.containerEl.toggleClass("is-tour-opening", !!on);
	}

	indexOfStep(id) {
		return this.steps.findIndex(step => step.id === id);
	}

	// ── 目标与几何 ──
	viewport() {
		return { width: this.win.innerWidth, height: this.win.innerHeight };
	}

	// 第 0 章与「转换」一章的卡片、脚本由各自的场景对象负责；论文库一章走这里的通用卡片。
	sceneFor(step) {
		if (!step) return null;
		if (step.chapter === "start") return this.opening;
		if (step.chapter === "convert") return this.convertScene;
		if (step.chapter === "reading") return this.readingScene;
		return null;
	}

	// 论文库一章最后一步「试试转换」或「转换」一章正等着用户真的点下转换。
	isAwaitingConversion() {
		const step = this.steps[this.index];
		return !!(step && (step.id === "convert" || step.chapter === "convert"));
	}

	// 接着演另一章（T160）：用户在论文库一章最后一步真点了转换、或在登录卡上登录完回来，把后面的步骤换成这一章。
	continueWith(steps, options = {}) {
		if (!this.hostEl || !steps.length) return;
		const keep = this.index + 1;
		const scene = this.convertScene;
		this.convertScene = new RectoTourConvertScene(this, { ...(scene ? scene.options : {}), ...options });
		this.steps = [...this.steps.slice(0, keep), ...steps];
		this.goTo(keep);
	}

	findTarget(name) {
		if (this.targets && typeof this.targets[name] === "function") {
			const found = this.targets[name]();
			const list = (Array.isArray(found) ? found : [found]).filter(item => this.isShown(item));
			return list[0] || null;
		}
		const el = this.view.containerEl.querySelector(`[data-rc-tour="${name}"]`)
			|| (RECTO_TOUR_GLOBAL_TARGETS.includes(name) ? this.doc.querySelector(`[data-rc-tour="${name}"]`) : null);
		return this.isShown(el) ? el : null;
	}

	isShown(el) {
		if (!el || !el.isConnected) return false;
		const rect = el.getBoundingClientRect();
		if (!(rect.width > 0) || !(rect.height > 0)) return false;
		const style = this.win.getComputedStyle(el);
		return style.visibility !== "hidden" && style.display !== "none";
	}

	resolveStepHole(step) {
		const aim = this.focus || step;
		// 没有目标（第 0 章欢迎屏）就整屏压暗；镜头对准的目标此刻不在（窄栏收起了左栏）就退回这一步本来的目标。
		if (!aim.target) return null;
		// fallback（T160）：这一步本来的目标此刻看不见（状态栏被主题或片段藏了），退到一个一定在的位置。
		const el = this.findTarget(aim.target) || (this.focus && step.target ? this.findTarget(step.target) : null)
			|| (step.fallback ? this.findTarget(step.fallback) : null);
		if (!el) return null;
		return padRectoTourRect(this.targetBox(aim.target, el), this.viewport(), aim.padding ?? RECTO_TOUR_HOLE_PADDING);
	}

	// 一个名字对应一组元素（论文页页头的一排按钮）时，亮区圈住整组。
	targetBox(name, el) {
		const found = this.targets && typeof this.targets[name] === "function" ? this.targets[name]() : null;
		const list = Array.isArray(found) ? found.filter(item => this.isShown(item)) : [];
		if (list.length < 2) return el.getBoundingClientRect();
		const rects = list.map(item => item.getBoundingClientRect());
		const left = Math.min(...rects.map(rect => rect.left)), top = Math.min(...rects.map(rect => rect.top));
		const right = Math.max(...rects.map(rect => rect.right)), bottom = Math.max(...rects.map(rect => rect.bottom));
		return { left, top, width: right - left, height: bottom - top, right, bottom };
	}

	// 镜头移到另一个目标（null = 回到这一步本来的目标）；卡片钉在原处不动，只有亮区在走。
	aim(target, padding) {
		this.focus = target ? { target, padding } : null;
		// 镜头对准的东西自己会长高（快速添加框提交后多出进度行）：盯住它的尺寸，亮区跟着撑开。
		const el = target ? this.findTarget(target) : null;
		if (el && this.resizeObserver) this.resizeObserver.observe(el);
		this.moveHole(this.resolveStepHole(this.steps[this.index]));
	}

	moveHole(target) {
		if (this.holeFrame) this.win.cancelAnimationFrame(this.holeFrame);
		this.holeFrame = 0;
		this.holeTarget = target;
		const viewport = this.viewport();
		// 第一次出现时从整屏收拢到目标：像光圈收进来，而不是遮罩「啪」一下盖上。
		const from = this.hole || { left: 0, top: 0, width: viewport.width, height: viewport.height };
		if (!target || this.reducedMotion) {
			this.hole = target;
			this.drawHole(target);
			return;
		}
		const started = this.win.performance.now();
		const tick = now => {
			const t = Math.min(1, (now - started) / RECTO_TOUR_HOLE_MS);
			this.hole = interpolateRectoTourRect(from, target, t);
			this.drawHole(this.hole);
			this.holeFrame = t < 1 ? this.win.requestAnimationFrame(tick) : 0;
			if (t >= 1) this.hole = target;
		};
		this.holeFrame = this.win.requestAnimationFrame(tick);
	}

	drawHole(hole) {
		const viewport = this.viewport();
		const d = buildRectoTourMaskPath(hole, viewport);
		this.maskPath.setAttribute("d", d);
		// 洞那条子路径单独拿出来描边：外框永远是第一个 Z 之前那段。
		this.ringPath.setAttribute("d", hole ? d.slice(d.indexOf("Z") + 1) : "");
	}

	scheduleRefresh() {
		if (!this.hostEl || this.refreshFrame) return;
		this.refreshFrame = this.win.requestAnimationFrame(() => {
			this.refreshFrame = 0;
			this.refresh();
		});
	}

	// 窗口缩放、侧栏拖宽、列表滚动：亮区、卡片与留在屏幕上的装饰跟着目标走，不重放动画。
	refresh() {
		if (!this.hostEl) return;
		if (!this.view.containerEl.isConnected) { this.end(); return; }
		const step = this.steps[this.index];
		if (!step) return;
		// 论文库不在眼前：收起整层（不留一层看不见却吃点击的遮罩），停掉演示；回来时重播这一步。
		if (!this.findTarget(this.home) || this.doc.querySelector(".modal-container")) {
			if (!this.suspended) {
				this.suspended = true;
				this.run++;
				this.clearStage();
				this.hostEl.addClass("is-suspended");
			}
			return;
		}
		if (this.suspended) {
			this.suspended = false;
			this.hostEl.removeClass("is-suspended");
			this.hole = null;
			this.goTo(this.index);
			return;
		}
		const target = this.resolveStepHole(step);
		if (this.holeFrame) this.win.cancelAnimationFrame(this.holeFrame);
		this.holeFrame = 0;
		this.hole = this.holeTarget = target;
		this.drawHole(target);
		this.placeCard();
		for (const zone of this.zones) zone.layout();
		if (this.opening) this.opening.layout();
		for (const scribble of this.scribbles) {
			const rect = scribble.resolve();
			if (!rect) { scribble.path.setAttribute("d", ""); continue; }
			scribble.path.setAttribute("d", buildRectoTourScribblePath(rect, scribble.seed));
			scribble.path.style.strokeDasharray = "none";
			scribble.path.style.strokeDashoffset = "0";
		}
	}

	// ── 说明卡 ──
	renderCard() {
		const step = this.steps[this.index];
		const card = this.cardEl;
		// 卡片变形（T152）：换步时先量旧尺寸，画完新内容再从旧尺寸补间过去——大卡收成双选卡、再缩成进度胶囊，
		// 而不是整张换掉。第一次出现不补间。
		const before = card.hasClass("is-placed") && !this.reducedMotion ? { width: card.offsetWidth, height: card.offsetHeight } : null;
		card.empty();
		card.dataset.kind = step.card || "note";
		const scene = this.sceneFor(step);
		if (step.card && scene) scene.renderCard(card, step);
		else this.renderNoteCard(card, step);
		this.placeCard();
		if (before && (before.width !== card.offsetWidth || before.height !== card.offsetHeight)) {
			// 补间途中 offsetWidth/offsetHeight 读到的是动画里的尺寸：这段时间里落位一律按终态尺寸算（T160 真机：
			// 胶囊变卡片时又落了一次位，按胶囊高度算，卡片掉到了屏幕外）。
			const size = { width: card.offsetWidth, height: card.offsetHeight };
			this.cardMorph = size;
			void this.animate(card, [
				{ width: `${before.width}px`, height: `${before.height}px` },
				{ width: `${size.width}px`, height: `${size.height}px` },
			], { duration: 320, easing: "cubic-bezier(.2,.7,.2,1)" }).then(() => { if (this.cardMorph === size) this.cardMorph = null; });
		} else this.cardMorph = null;
		if (!this.reducedMotion) void this.animate(card.querySelector(".recto-tour-body, .recto-tour-capsule-text"), [{ opacity: 0.2 }, { opacity: 1 }], { duration: 220, easing: "ease-out" });
	}

	// 卡片头：章节名 · 本章第几步，右边关闭。
	renderCardHead(card) {
		const progress = resolveRectoTourChapterProgress(this.steps, this.index);
		const head = card.createDiv({ cls: "recto-tour-card-head" });
		head.createSpan({ cls: "recto-tour-count", text: __recto_ui_i18n.rectoUiText("tour.count", {
			chapter: __recto_ui_i18n.rectoUiText(`tour.chapter.${progress.chapter}`), current: progress.position, total: progress.total }) });
		const close = head.createEl("button", { cls: "clickable-icon recto-tour-close", attr: { type: "button", "aria-label": __recto_ui_i18n.rectoUiText("tour.close") } });
		__recto_ui_brand.setChromeIcon(close, "x");
		close.addEventListener("click", () => this.end());
		return head;
	}

	renderDots(foot) {
		const progress = resolveRectoTourChapterProgress(this.steps, this.index);
		const dots = foot.createDiv({ cls: "recto-tour-dots", attr: { "aria-hidden": "true" } });
		for (let i = 1; i <= progress.total; i++) {
			dots.createSpan({ cls: `recto-tour-dot${i === progress.position ? " is-active" : i < progress.position ? " is-done" : ""}` });
		}
		return dots;
	}

	renderNoteCard(card, step) {
		const textKey = this.phase === "intro" ? step.id : `${step.id}.${this.phase}`;
		this.renderCardHead(card);
		card.createDiv({ cls: "recto-tour-title", text: __recto_ui_i18n.rectoUiText(`tour.${textKey}.title`), attr: { id: "recto-tour-title" } });
		card.createDiv({ cls: "recto-tour-body", text: __recto_ui_i18n.rectoUiText(`tour.${textKey}.body`) });
		if (step.choices && this.phase === "intro") this.renderPlacementChoices(card, step.choices);
		const foot = card.createDiv({ cls: "recto-tour-foot" });
		this.renderDots(foot);
		const actions = resolveHubTourActions({ index: this.index, total: this.steps.length, phase: this.phase, waitFor: step.waitFor, finishKey: step.finishKey, nextKey: step.nextKey });
		if (actions.skip) {
			// 等用户动手：没有主按钮（主动作就是去右键），只留「跳过这步」，接着走下一步。
			const skip = foot.createEl("button", { text: __recto_ui_i18n.rectoUiText(actions.skip), attr: { type: "button" } });
			skip.addEventListener("click", () => actions.skipAction === "end" ? this.end() : this.next());
		}
		// 「上一步」只在本章里退：论文库一章的第一步不往回走进第 0 章（那边是一次真添加）。
		if (actions.back && resolveRectoTourChapterProgress(this.steps, this.index).position > 1) {
			const back = foot.createEl("button", { text: __recto_ui_i18n.rectoUiText("tour.prev"), attr: { type: "button" } });
			back.addEventListener("click", () => this.prev());
		}
		if (actions.primary) {
			const primary = foot.createEl("button", { cls: "mod-cta", text: __recto_ui_i18n.rectoUiText(actions.primary), attr: { type: "button" } });
			primary.addEventListener("click", () => actions.primaryAction === "end" ? this.end() : this.next());
		}
	}

	placeCard() {
		const card = this.cardEl;
		const size = this.cardMorph || { width: card.offsetWidth, height: card.offsetHeight };
		const step = this.steps[this.index];
		// 第 0 章的大卡与双选卡钉在窗口正中：镜头在后面走（悬停预演），卡片不跟着跑。
		// 场景可以按此刻的几何现挑一边（T177 标题刻度：下面放得下放下面，否则放上面——悬停展开的目录往左长）。
		const scene = this.sceneFor(step);
		const side = scene && typeof scene.cardSide === "function" ? scene.cardSide(step, size) : step && step.cardSide;
		const placed = placeRectoTourCard(step && step.cardAt === "center" ? null : this.holeTarget, size, this.viewport(),
			RECTO_TOUR_CARD_GAP, RECTO_TOUR_EDGE, side || "");
		// 双选卡要给左栏的预演让位（真机：正中的卡把分类树虚影盖掉大半）：放得下就居中在左栏右边那块，从头到尾不动。
		const avoid = step && step.cardAvoid ? this.findTarget(step.cardAvoid) : null;
		if (avoid) {
			const right = avoid.getBoundingClientRect().right;
			const shifted = shiftRectoTourCardPast(placed.left, right, size.width, this.viewport().width);
			if (shifted !== placed.left) placed.left = shifted;
		}
		card.style.transform = `translate(${placed.left}px, ${placed.top}px)`;
		card.dataset.side = placed.side;
		// 第一次落位不走过渡（否则卡片会从左上角飞过来）；之后换步才平滑移动。
		if (!card.hasClass("is-placed")) { void card.offsetWidth; card.addClass("is-placed"); }
	}

	nudgeCard() {
		if (this.reducedMotion) return;
		void this.animate(this.cardEl, [
			{ translate: "0 0" }, { translate: "-5px 0" }, { translate: "5px 0" }, { translate: "-3px 0" }, { translate: "0 0" },
		], { duration: 320, easing: "ease-in-out" });
	}

	// 不抢焦点（自动聚焦会在主按钮上画一圈焦点环，演示画面里很扎眼），键盘走这里：
	// Esc 关闭，← / → 上一步 / 下一步。真右键菜单开着时一律让给菜单。
	handleKeydown(event) {
		if (!["Escape", "ArrowLeft", "ArrowRight"].includes(event.key)) return;
		if (this.doc.querySelector(".menu:not(.recto-tour-menu)")) return;
		const target = event.target;
		if (target && target.closest && target.closest("input, textarea, [contenteditable='true']")) return;
		// 第 0 章的前进与后退都是卡片上的真动作（记进度、开始添加），方向键不代劳，只认 Esc。
		const step = this.steps[this.index];
		if (step && ["start", "convert", "reading"].includes(step.chapter) && event.key !== "Escape") return;
		event.preventDefault();
		event.stopPropagation();
		if (event.key === "Escape") this.end();
		else if (event.key === "ArrowLeft") { if (this.phase !== "done") this.prev(); }
		else if (this.phase !== "try") this.next();
	}

	// ── 每一步的演示脚本 ──
	async playStep(step, run) {
		const scene = this.sceneFor(step);
		if (scene) { await scene.play(step, run); return; }
		if (step.tryFirst) { this.armTry(run); return; }
		if (this.reducedMotion) {
			// 减少动态效果：不演光标，直接把要看的东西静态标出来。
			if (step.id === "layout") this.showZones(run, 0);
			if (step.id === "context") this.enterTryPhase(run);
			return;
		}
		await this.wait(RECTO_TOUR_HOLE_MS, run);
		if (step.id === "layout") await this.playLayout(run);
		else if (step.id === "nav") await this.playNav(run);
		else if (step.id === "list") await this.playList(run);
		else if (step.id === "context") await this.playContext(run);
		else if (step.id === "detail") await this.playDetail(run);
	}

	// 右栏：光标先停在标题上，再落到主动作（转换或翻译；都没有就落到阅读按钮），圈住整组按钮。
	async playDetail(run) {
		const find = () => {
			const detail = this.findTarget("detail");
			if (!detail) return null;
			return [detail.querySelector(".recto-hub-process"), detail.querySelector(".recto-hub-read-split"), detail.querySelector(".recto-hub-detail-actions")]
				.find(el => this.isShown(el)) || null;
		};
		const detail = this.findTarget("detail");
		const heading = detail && detail.querySelector("h3");
		if (this.isShown(heading)) {
			const rect = this.textRect(heading) || heading.getBoundingClientRect();
			await this.moveCursor(rect.left + Math.min(80, rect.width / 3), rect.top + Math.min(rect.height / 2, 14), run);
			await this.wait(500, run);
		}
		const actions = find();
		if (!actions) return;
		const button = actions.querySelector("button.mod-cta") || actions.querySelector("button");
		const rect = (button || actions).getBoundingClientRect();
		await this.moveCursor(rect.left + Math.min(rect.width / 2, 90), rect.top + rect.height / 2, run);
		this.chip(__recto_ui_i18n.rectoUiText("tour.chip.click"), run);
		await this.wait(300, run);
		await this.scribble(() => this.liveRect(find()), run, 43);
	}

	// 「换个摆法」：两张示意图，当前所在那张选中；点另一张就真把论文库挪过去，导览跟到新位置继续亮着。
	renderPlacementChoices(card, choices) {
		const current = this.plugin.getRectoHubPlacement ? this.plugin.getRectoHubPlacement() : "main";
		const row = card.createDiv({ cls: "recto-tour-choices", attr: { role: "radiogroup", "aria-labelledby": "recto-tour-title" } });
		for (const choice of choices) {
			const tile = row.createEl("button", { cls: "recto-tour-choice", attr: { type: "button", role: "radio", "aria-checked": String(choice === current) } });
			tile.toggleClass("is-selected", choice === current);
			tile.appendChild(this.placementSketch(choice));
			tile.createSpan({ cls: "recto-tour-choice-label", text: __recto_ui_i18n.rectoUiText(`tour.placement.${choice}`) });
			tile.disabled = !!this.moving;
			tile.addEventListener("click", () => { if (choice !== current) void this.movePlacement(choice); });
		}
	}

	// 示意图：外框是 Obsidian 窗口。主区三栏是窄、宽、中三列；侧边栏两栏是左边一条里两列，右边是正在读的文章。
	placementSketch(choice) {
		const svg = this.svg("svg", { class: "recto-tour-sketch", viewBox: "0 0 96 60", "aria-hidden": "true" });
		const rect = (x, y, width, height, cls) => svg.appendChild(this.svg("rect", { x, y, width, height, rx: 2, class: cls }));
		rect(1, 1, 94, 58, "is-frame");
		if (choice === "sidebar") {
			rect(5, 6, 15, 48, "is-pane");
			rect(22, 6, 14, 48, "is-pane");
			for (let i = 0; i < 6; i++) rect(42, 9 + i * 7.5, i % 3 === 2 ? 30 : 46, 3, "is-line");
		} else {
			rect(5, 6, 14, 48, "is-pane");
			rect(21, 6, 44, 48, "is-pane");
			rect(67, 6, 24, 48, "is-pane");
			for (let i = 0; i < 5; i++) rect(24, 10 + i * 6, 34, 3, "is-line");
		}
		return svg;
	}

	async movePlacement(choice) {
		if (this.moving || typeof this.plugin.moveRectoHubLeaf !== "function") return;
		this.moving = true;
		const run = ++this.run;
		this.clearStage();
		this.renderCard();
		try {
			// 先接上新视图再关旧视图：旧视图一断开，refresh 就会以为论文库关了而结束导览。
			const view = await this.plugin.moveRectoHubLeaf(choice, { beforeDetach: next => this.rebindView(next) });
			this.rebindView(view);
		} catch (error) {
			console.warn("Recto: move hub failed", __recto_diagnostics.getSanitizedErrorMessage(error));
		} finally {
			this.moving = false;
		}
		if (run !== this.run || !this.hostEl) return;
		this.suspended = false;
		this.hostEl.removeClass("is-suspended");
		this.hole = null;
		this.goTo(this.index);
	}

	// 论文库换了位置就是换了一个视图实例：观察对象、定位点都要跟过去。
	rebindView(view) {
		if (!view || !view.containerEl || view === this.view) return;
		this.markOpening(false);
		this.view = view;
		if (this.resizeObserver) {
			this.resizeObserver.disconnect();
			this.resizeObserver.observe(view.containerEl);
		}
	}

	async playLayout(run) {
		this.showZones(run, 180);
	}

	// 目标每次现查：Hub 打开后会重画左栏与列表，开场时拿到的节点可能已经被换掉。
	async playNav(run) {
		const find = () => {
			const nav = this.findTarget("nav");
			return nav && (nav.querySelector("[data-hub-library]") || nav.querySelector(".recto-hub-nav-row"));
		};
		const target = find();
		if (!this.isShown(target)) return;
		const rect = target.getBoundingClientRect();
		await this.moveCursor(rect.left + Math.min(48, rect.width / 3), rect.top + rect.height / 2, run);
		this.ripple(run);
		await this.wait(220, run);
		await this.scribble(() => this.liveRect(find()), run, 7);
	}

	rowTitle(recordId) {
		const list = this.findTarget("list");
		const row = list && [...list.querySelectorAll(".recto-hub-row")].find(item => item.dataset.hubRecord === recordId);
		return row ? row.querySelector(".recto-hub-col-title") || row : null;
	}

	async playList(run) {
		const row = this.firstRow();
		if (!row) return;
		const recordId = row.dataset.hubRecord;
		const point = () => {
			const title = this.rowTitle(recordId) || row;
			const rect = this.textRect(title) || title.getBoundingClientRect();
			return { x: rect.left + Math.min(rect.width * 0.4, 120), y: rect.top + rect.height / 2 };
		};
		let at = point();
		await this.moveCursor(at.x, at.y, run);
		this.ripple(run);
		this.chip(__recto_ui_i18n.rectoUiText("tour.chip.click"), run);
		await this.wait(900, run);
		at = point();
		await this.moveCursor(at.x + 16, at.y, run, 380);
		this.ripple(run);
		await this.wait(110, run);
		this.ripple(run);
		this.chip(__recto_ui_i18n.rectoUiText("tour.chip.doubleClick"), run);
		await this.wait(260, run);
		await this.scribble(() => { const title = this.rowTitle(recordId); return this.textRect(title) || this.liveRect(title); }, run, 11);
	}

	async playContext(run) {
		const row = this.firstRow();
		if (!row) { this.enterTryPhase(run); return; }
		const title = row.querySelector(".recto-hub-col-title") || row;
		const rowRect = row.getBoundingClientRect();
		const textRect = this.textRect(title) || title.getBoundingClientRect();
		const x = textRect.left + Math.min(textRect.width * 0.55, 160), y = rowRect.top + rowRect.height / 2;
		await this.moveCursor(x, y, run);
		this.ripple(run, true);
		this.chip(__recto_ui_i18n.rectoUiText("tour.chip.rightClick"), run);
		await this.wait(260, run);
		const menu = this.openFakeMenu(HUB_TOUR_MENU_ITEMS, x + 2, y + 2, run);
		if (!menu) return;
		await this.wait(650, run);
		await this.pointAtMenuItem(menu, "copyBibliography", run);
		await this.scribble(() => this.liveRect(menu.items.get("copyBibliography")), run, 23);
		await this.wait(700, run);
		await this.pointAtMenuItem(menu, "mark", run);
		const submenu = this.openFakeSubmenu(menu, "mark", this.markSubmenuItems(), run);
		if (!submenu) return;
		await this.wait(380, run);
		await this.pointAtMenuItem(submenu, "important", run);
		await this.scribble(() => this.liveRect(submenu.items.get("important")), run, 31);
		await this.wait(1400, run);
		this.closeFakeMenus();
		this.hideCursor();
		this.enterTryPhase(run);
	}

	markSubmenuItems() {
		const items = __recto_hub_model.HUB_PAPER_FLAGS.map(flag => ({ id: flag.id, key: `hub.flag.${flag.id}`, icon: flag.icon }));
		items.push({ separator: true });
		for (const status of ["unread", "reading", "read"]) items.push({ id: status, key: `hub.${status}`, icon: "" });
		return items;
	}

	enterTryPhase(run) {
		if (run !== this.run || !this.hostEl) return;
		// 换一个号：还在播的演示（用户点「下一步」跳过时）见号就停，不会在试手阶段继续弹仿制菜单。
		run = ++this.run;
		this.clearStage();
		this.setPhase("try");
		this.renderCard();
		this.armTry(run);
	}

	// 等用户真动手：右键一篇论文（contextmenu），或者点「转换本篇」（convert，T160——真按钮自己会去登录或排队，
	// 接下来由插件调 continueWith 接上「转换」一章，这里不拦这一下点击）。
	armTry(run) {
		const step = this.steps[this.index];
		if (step && step.waitFor === "convert") {
			const detail = this.findTarget("detail") || this.view.containerEl;
			const onClick = event => {
				if (run !== this.run || this.phase !== "try") return;
				if (!event.target || !event.target.closest || !event.target.closest('[data-hub-process="convert"]')) return;
				this.setPhase("done");
				// 兜底：一秒半后插件还没接上（这篇其实转不了之类），就收掉导览，不留一层空遮罩。
				this.later(() => { if (this.steps[this.index] === step) this.end(); }, 1500, run);
			};
			detail.addEventListener("click", onClick, true);
			this.stepCleanups.push(() => detail.removeEventListener("click", onClick, true));
			return;
		}
		const list = this.findTarget("list") || this.view.containerEl;
		// 真右键：菜单由 Hub 自己弹（图层比导览高一层，盖在遮罩上），这里只认「用户确实右键了一篇论文」。
		const onContextMenu = event => {
			if (run !== this.run || this.phase !== "try") return;
			if (!event.target || !event.target.closest || !event.target.closest(".recto-hub-row")) return;
			this.setPhase("done");
			this.renderCard();
		};
		list.addEventListener("contextmenu", onContextMenu);
		this.stepCleanups.push(() => list.removeEventListener("contextmenu", onContextMenu));
	}


	// ── 演示零件 ──
	firstRow() {
		const list = this.findTarget("list");
		if (!list) return null;
		const listRect = list.getBoundingClientRect();
		for (const row of list.querySelectorAll(".recto-hub-row")) {
			const rect = row.getBoundingClientRect();
			// 只要整行露在列表可视区里的那一篇；被表头压住或滚出去的不算。
			if (rect.height > 0 && rect.top >= listRect.top + 24 && rect.bottom <= listRect.bottom) return row;
		}
		return null;
	}

	liveRect(el) {
		return el && el.isConnected ? el.getBoundingClientRect() : null;
	}

	// 标题格占满一整列，圈要套住的是文字本身：用 Range 量文字的实际宽度，再夹回格子里（超长标题被省略号截断）。
	textRect(el) {
		if (!el || !el.isConnected) return null;
		const range = this.doc.createRange();
		range.selectNodeContents(el);
		const text = range.getBoundingClientRect();
		const box = el.getBoundingClientRect();
		if (!(text.width > 0) || !(box.width > 0)) return null;
		const left = Math.max(text.left, box.left), right = Math.min(text.right, box.right);
		if (right - left < 4) return null;
		return { left, top: box.top, width: right - left, height: box.height };
	}

	showZones(run, stagger) {
		if (run !== this.run) return;
		const names = ["nav", "list", "detail"];
		names.forEach((name, i) => {
			const el = this.findTarget(name);
			if (!el) return;
			const zoneEl = this.zonesEl.createDiv({ cls: "recto-tour-zone" });
			zoneEl.createSpan({ cls: "recto-tour-zone-label", text: __recto_ui_i18n.rectoUiText(`tour.zone.${name}`) });
			const zone = {
				el: zoneEl,
				layout: () => {
					const rect = this.liveRect(el);
					if (!rect || !this.isShown(el)) { zoneEl.style.display = "none"; return; }
					zoneEl.style.display = "";
					const inset = 5;
					zoneEl.style.left = `${rect.left + inset}px`;
					zoneEl.style.top = `${rect.top + inset}px`;
					zoneEl.style.width = `${Math.max(0, rect.width - inset * 2)}px`;
					zoneEl.style.height = `${Math.max(0, rect.height - inset * 2)}px`;
				},
			};
			zone.layout();
			this.zones.push(zone);
			this.later(() => zoneEl.addClass("is-shown"), stagger * i + 16, run);
		});
	}

	async moveCursor(x, y, run, duration = 620) {
		if (run !== this.run) return;
		const cursor = this.cursorEl;
		if (!this.cursorPos) {
			// 第一次出场：从说明卡那边滑进来，视线顺着它走。
			const card = this.cardEl.getBoundingClientRect();
			this.cursorPos = { x: card.left + card.width / 2, y: card.top + 12 };
			cursor.style.transform = `translate(${this.cursorPos.x}px, ${this.cursorPos.y}px)`;
		}
		cursor.addClass("is-shown");
		const from = this.cursorPos;
		const dx = x - from.x, dy = y - from.y;
		const distance = Math.hypot(dx, dy);
		// 走一条微弯的弧线：中点沿垂直方向偏出一点，比直线更像人手在移鼠标。
		const bend = Math.min(60, distance * 0.12);
		const midX = from.x + dx / 2 - (distance ? dy / distance * bend : 0);
		const midY = from.y + dy / 2 + (distance ? dx / distance * bend : 0);
		this.cursorPos = { x, y };
		cursor.style.transform = `translate(${x}px, ${y}px)`;
		await this.animate(cursor, [
			{ transform: `translate(${from.x}px, ${from.y}px)` },
			{ transform: `translate(${midX}px, ${midY}px)`, offset: 0.5 },
			{ transform: `translate(${x}px, ${y}px)` },
		], { duration: Math.round(duration * Math.min(1.2, Math.max(0.55, distance / 520))), easing: "cubic-bezier(.45,.05,.25,1)" });
	}

	hideCursor() {
		this.cursorEl.removeClass("is-shown");
	}

	ripple(run, secondary = false) {
		if (run !== this.run || !this.cursorPos) return;
		const { x, y } = this.cursorPos;
		const ring = this.hostEl.createDiv({ cls: `recto-tour-ripple${secondary ? " is-secondary" : ""}` });
		ring.style.left = `${x}px`;
		ring.style.top = `${y}px`;
		void this.animate(ring, [{ transform: "scale(0.35)", opacity: 0.85 }, { transform: "scale(1.7)", opacity: 0 }], { duration: 520, easing: "ease-out" })
			.then(() => ring.remove());
		void this.animate(this.cursorEl.firstElementChild, [{ scale: "1" }, { scale: "0.86" }, { scale: "1" }], { duration: 200, easing: "ease-out" });
	}

	chip(text, run) {
		if (run !== this.run || !this.cursorPos) return;
		const chip = this.hostEl.createDiv({ cls: "recto-tour-chip", text });
		chip.style.left = `${this.cursorPos.x + 18}px`;
		chip.style.top = `${this.cursorPos.y + 20}px`;
		void this.animate(chip, [
			{ opacity: 0, translate: "0 4px" }, { opacity: 1, translate: "0 0", offset: 0.15 },
			{ opacity: 1, translate: "0 0", offset: 0.8 }, { opacity: 0, translate: "0 -2px" },
		], { duration: 1300, easing: "ease-out" }).then(() => chip.remove());
	}

	async scribble(resolve, run, seed) {
		if (run !== this.run) return;
		const rect = resolve();
		if (!rect) return;
		const path = this.svg("path", { d: buildRectoTourScribblePath(rect, seed) });
		this.inkEl.appendChild(path);
		this.scribbles.push({ path, resolve, seed });
		if (this.reducedMotion || typeof path.getTotalLength !== "function") return;
		const length = Math.ceil(path.getTotalLength());
		path.style.strokeDasharray = `${length}`;
		path.style.strokeDashoffset = `${length}`;
		await this.animate(path, [{ strokeDashoffset: `${length}` }, { strokeDashoffset: "0" }], { duration: 640, easing: "cubic-bezier(.55,.1,.35,1)" });
		if (path.isConnected) path.style.strokeDashoffset = "0";
	}

	openFakeMenu(items, x, y, run) {
		if (run !== this.run) return null;
		const menu = this.buildFakeMenu(items);
		const rect = menu.el.getBoundingClientRect();
		const viewport = this.viewport();
		menu.el.style.left = `${Math.max(RECTO_TOUR_EDGE, Math.min(x, viewport.width - rect.width - RECTO_TOUR_EDGE))}px`;
		menu.el.style.top = `${Math.max(RECTO_TOUR_EDGE, Math.min(y, viewport.height - rect.height - RECTO_TOUR_EDGE))}px`;
		void this.animate(menu.el, [{ opacity: 0, transform: "scale(0.97)" }, { opacity: 1, transform: "none" }], { duration: 140, easing: "ease-out" });
		return menu;
	}

	openFakeSubmenu(parent, itemId, items, run) {
		const anchor = parent.items.get(itemId);
		if (run !== this.run || !anchor) return null;
		const menu = this.buildFakeMenu(items);
		const anchorRect = anchor.getBoundingClientRect();
		const parentRect = parent.el.getBoundingClientRect();
		const rect = menu.el.getBoundingClientRect();
		const viewport = this.viewport();
		let left = parentRect.right - 4;
		if (left + rect.width > viewport.width - RECTO_TOUR_EDGE) left = parentRect.left - rect.width + 4;
		menu.el.style.left = `${Math.max(RECTO_TOUR_EDGE, left)}px`;
		menu.el.style.top = `${Math.max(RECTO_TOUR_EDGE, Math.min(anchorRect.top - 4, viewport.height - rect.height - RECTO_TOUR_EDGE))}px`;
		void this.animate(menu.el, [{ opacity: 0 }, { opacity: 1 }], { duration: 120, easing: "ease-out" });
		return menu;
	}

	// 用 Obsidian 自己的 .menu / .menu-item 结构搭，主题怎么画真菜单，就怎么画这一份。
	buildFakeMenu(items) {
		const el = this.menuLayerEl.createDiv({ cls: "menu recto-tour-menu" });
		const map = new Map();
		for (const item of items) {
			if (item.separator) { el.createDiv({ cls: "menu-separator" }); continue; }
			const row = el.createDiv({ cls: "menu-item" });
			const icon = row.createDiv({ cls: "menu-item-icon" });
			// 图标直接走 obsidian.setIcon：真菜单就是这么画的（setChromeIcon 的自绘 chevron 不带尺寸，放进 .menu 里会塌成 0）。
			if (item.icon) __recto_runtime.obsidian.setIcon(icon, item.icon);
			row.createDiv({ cls: "menu-item-title", text: __recto_ui_i18n.rectoUiText(item.key) });
			if (item.submenu) __recto_runtime.obsidian.setIcon(row.createDiv({ cls: "menu-item-icon mod-submenu" }), "chevron-right");
			map.set(item.id, row);
		}
		return { el, items: map };
	}

	async pointAtMenuItem(menu, itemId, run) {
		const row = menu.items.get(itemId);
		if (run !== this.run || !row) return;
		const rect = row.getBoundingClientRect();
		await this.moveCursor(rect.left + Math.min(56, rect.width / 3), rect.top + rect.height / 2, run, 420);
		if (run !== this.run) return;
		for (const other of menu.el.querySelectorAll(".menu-item.selected")) other.removeClass("selected");
		row.addClass("selected");
	}

	closeFakeMenus() {
		for (const scribble of this.scribbles.splice(0)) scribble.path.remove();
		this.menuLayerEl.empty();
	}

	// 调试快照（只在调试开关打开时由插件写到 .recto-tour-debug.json）：遮罩画没画出来、谁盖在最上面。
	describeForDebug() {
		const path = this.maskPath, host = this.hostEl;
		if (!path || !host) return { active: false };
		const style = this.win.getComputedStyle(path), viewport = this.viewport();
		const probe = (x, y) => this.doc.elementsFromPoint(x, y).slice(0, 4)
			.map(el => `${el.tagName.toLowerCase()}.${String(el.className && el.className.baseVal !== undefined ? el.className.baseVal : el.className).trim().split(/s+/).slice(0, 2).join(".")}`);
		return {
			active: true, index: this.index, phase: this.phase, suspended: !!this.suspended, reducedMotion: this.reducedMotion,
			viewport, dpr: this.win.devicePixelRatio, hole: this.holeTarget,
			maskD: (path.getAttribute("d") || "").slice(0, 80), maskFill: style.fill, maskOpacity: style.opacity, maskDisplay: style.display,
			maskAnimation: style.animationName, svgOpacity: this.win.getComputedStyle(path.ownerSVGElement).opacity,
			hostZ: this.win.getComputedStyle(host).zIndex, hostOpacity: this.win.getComputedStyle(host).opacity,
			bodyClasses: String(this.doc.body.className).split(/s+/).filter(name => /theme|recto|mod-/.test(name)),
			topAtCorners: { topRight: probe(viewport.width - 40, 80), bottomRight: probe(viewport.width - 40, viewport.height - 80) },
		};
	}

	// ── 生命周期小工具 ──
	clearStage() {
		for (const id of this.timers) this.win.clearTimeout(id);
		this.timers.clear();
		for (const animation of this.animations) { try { animation.cancel(); } catch {} }
		this.animations.clear();
		for (const cleanup of this.stepCleanups.splice(0)) cleanup();
		this.scribbles = [];
		this.zones = [];
		if (this.opening) this.opening.clearGhosts(true);
		if (this.inkEl) this.inkEl.replaceChildren();
		if (this.zonesEl) this.zonesEl.empty();
		if (this.menuLayerEl) this.menuLayerEl.empty();
		if (this.hostEl) for (const el of this.hostEl.querySelectorAll(".recto-tour-ripple, .recto-tour-chip")) el.remove();
		if (this.cursorEl) this.hideCursor();
	}

	wait(ms, run) {
		return new Promise(resolve => {
			if (run !== this.run) { resolve(); return; }
			const id = this.win.setTimeout(() => { this.timers.delete(id); resolve(); }, ms);
			this.timers.add(id);
		}).then(() => { if (run !== this.run) throw RECTO_TOUR_CANCELLED; });
	}

	later(fn, ms, run) {
		const id = this.win.setTimeout(() => { this.timers.delete(id); if (run === this.run) fn(); }, ms);
		this.timers.add(id);
	}

	// Web Animations 包一层：返回的 promise 在播完或被取消时都会落地，取消不当错误。
	animate(el, keyframes, options) {
		if (!el || typeof el.animate !== "function") return Promise.resolve();
		const animation = el.animate(keyframes, options);
		this.animations.add(animation);
		return animation.finished.catch(() => {}).finally(() => this.animations.delete(animation));
	}

	listen(target, type, handler, capture = false) {
		target.addEventListener(type, handler, capture);
		this.cleanups.push(() => target.removeEventListener(type, handler, capture));
	}

	svg(tag, attrs) {
		const el = this.doc.createElementNS("http://www.w3.org/2000/svg", tag);
		for (const [key, value] of Object.entries(attrs || {})) el.setAttribute(key, value);
		return el;
	}
}

// ── T152 导览第 0 章「开始」：欢迎 → 你的论文从哪来 → 放进来 → 交棒给「论文库」一章 ──────────────
// 取代 T85-R 起的引导弹窗（RectoOnboardingModal 已退役）：同一个导览舞台（遮罩、亮区、说明卡、假光标、朱批），
// 换场景靠亮区移动、卡片变形、元素依次进场，不整屏换页。动效 180–460ms、ease-out、不回弹，依次进场间隔约 100ms；
// 减少动态效果时一律直接给终态。线稿全走 token，不引图片素材。
// 进度语义沿用 T85-R：关掉（× / Esc /「稍后再说」）只是「这次先不弄」，什么都不写；点「开始」记 welcomeSeen；
// 第一篇进库、走进「论文库」一章时记 completed；「跳过引导」直接记 completed。回放（设置页「再看一次引导」）一律不写。

const RECTO_TOUR_START_STEPS = Object.freeze({
	welcome: Object.freeze({ id: "welcome", chapter: "start", target: "", card: "hero", cardAt: "center" }),
	source: Object.freeze({ id: "source", chapter: "start", target: "hub", padding: 0, card: "source", cardAt: "center", cardAvoid: "nav" }),
	adding: Object.freeze({ id: "adding", chapter: "start", target: "hub", padding: 0, card: "capsule", cardSide: "bottom" }),
});
const RECTO_TOUR_STAGGER_MS = 100;
const RECTO_TOUR_TYPE_MS = 55;
// T160：Zotero 导入超过这么久，胶囊上给「后台继续」。
const RECTO_TOUR_SLOW_IMPORT_MS = 20000;
// 欢迎屏四条卖点：文案沿用原引导弹窗的同一批键，每条配一张会动一下的小线稿（「免费开始」不动）。
const RECTO_TOUR_FEATURES = Object.freeze([
	Object.freeze({ sketch: "convert", key: "onboarding.zoteroFeature" }),
	Object.freeze({ sketch: "translate", key: "onboarding.translationFeature" }),
	Object.freeze({ sketch: "ai", key: "onboarding.aiFeature" }),
	Object.freeze({ sketch: "free", key: "onboarding.freeFeature" }),
]);

// 这一趟导览带哪几步（纯函数，挂 __test）。flow 是 describeOnboardingFlow 的结果：还欠欢迎屏就带上欢迎屏，
// 库里还没论文就带上「论文从哪来」与「放进来」；回放两样都带。「论文库」一章永远接在后面。
function planRectoTourSteps({ flow = null, replay = false } = {}) {
	const pending = flow && Array.isArray(flow.steps) ? flow.steps : [];
	const start = [];
	if (replay || pending.includes("welcome")) start.push(RECTO_TOUR_START_STEPS.welcome);
	if (replay || pending.includes("zotero") || pending.includes("papers")) start.push(RECTO_TOUR_START_STEPS.source, RECTO_TOUR_START_STEPS.adding);
	return [...start, ...HUB_TOUR_STEPS];
}

// Zotero 卡上的「N 篇 · M 个分类」：和一键导入读同一份元数据，篇数按父条目去重，分类把每一级前缀都算上。
function summarizeZoteroLibraryCounts(metadata) {
	const items = Object.values((metadata && metadata.byAttachment) || {});
	const papers = new Set(items.map(item => item.zoteroItemKey || item.zoteroAttachmentKey)).size;
	const collections = new Set();
	for (const item of items) {
		for (const parts of item.zoteroCollectionPathParts || []) {
			for (let i = 1; i <= parts.length; i++) collections.add(parts.slice(0, i).join("\u0000"));
		}
	}
	return { papers, collections: collections.size };
}

// 进度胶囊上那一行字（纯函数）。
function describeRectoTourAdding(adding) {
	if (!adding) return { key: "tour.adding.pdf", params: {} };
	if (adding.state === "failed") return { key: "tour.adding.failed", params: {} };
	if (adding.state === "waiting") return { key: "tour.adding.waiting", params: { count: adding.waiting || 0 } };
	if (adding.state === "done") return { key: "tour.adding.done", params: {} };
	if (adding.kind === "sample") return { key: adding.submitted ? "tour.adding.sample" : "tour.adding.sampleTyping", params: {} };
	if (adding.kind === "zotero") return adding.count > 0 ? { key: "tour.adding.zoteroCount", params: { count: adding.count } } : { key: "tour.adding.zotero", params: {} };
	return adding.total > 0 ? { key: "tour.adding.pdfCount", params: { done: adding.done, total: adding.total } } : { key: "tour.adding.pdf", params: {} };
}

// 放完之后算哪种结局（纯函数）：库里篇数多了 = 放进来了；认不出题名的进了「待补 PDF」= waiting（不在论文库里，
// 不能说「放进来了」，真机实测拖进两篇认不出的 PDF 时就是这样）；回放时这篇早在库里、也没报错 = 放进来了；其余 = 失败。
function resolveRectoTourAddingOutcome({ count = 0, baseline = 0, waiting = 0, error = "" } = {}) {
	if (count > baseline) return "done";
	if (waiting > 0) return "waiting";
	if (count > 0 && !error) return "done";
	return "failed";
}

// 标题下那一笔朱批：一条略带起伏、收笔上挑的手写线（同 buildRectoTourScribblePath，可复现的抖动）。
function buildRectoTourUnderlinePath(width, seed = 1) {
	const random = createRectoTourRandom(seed);
	const n = value => Math.round(value * 10) / 10;
	const w = Math.max(8, Number(width) || 0);
	const y0 = 5 + random() * 1.2, y1 = 3 + random() * 1.4;
	return `M2 ${n(y0)}C${n(w * 0.3)} ${n(y0 + 1.8)} ${n(w * 0.64)} ${n(y1 - 1.4)} ${n(w - 2)} ${n(y1)}`;
}

class RectoTourOpening {
	constructor(tour, options = {}) {
		this.tour = tour;
		this.plugin = tour.plugin;
		this.replay = options.replay === true;
		// 只有能读 Zotero 数据库、且找到了数据目录，左卡才是「我的 Zotero 文库」；否则左卡是「拖几篇 PDF 进来」。
		const zotero = typeof this.plugin.getZoteroSetupStatusSnapshot === "function" ? this.plugin.getZoteroSetupStatusSnapshot() : {};
		this.zoteroReady = this.plugin.hasNodeSqlite === true && !!(zotero && zotero.pathConfigured);
		// undefined = 还没读；null = 读不到（只说「已检测到」）；{ papers, collections } = 真实条数。
		this.counts = undefined;
		this.adding = null;
		this.preview = null;
		this.ghosts = [];
		this.editingFolder = false;
	}

	// ── 卡片 ──
	renderCard(card, step) {
		this.capsuleTextEl = null;
		this.zoteroMetaEl = null;
		if (step.card === "hero") this.renderHero(card);
		else if (step.card === "source") this.renderSource(card);
		else this.renderCapsule(card);
	}

	renderHero(card) {
		const tour = this.tour;
		tour.renderCardHead(card);
		const title = card.createDiv({ cls: "recto-tour-title recto-tour-hero-title", attr: { id: "recto-tour-title" } });
		const words = title.createSpan({ cls: "recto-tour-hero-words", text: __recto_ui_i18n.rectoUiText("onboarding.title") });
		const ink = tour.svg("svg", { class: "recto-tour-underline", viewBox: "0 0 120 8", preserveAspectRatio: "none", "aria-hidden": "true" });
		ink.appendChild(tour.svg("path", { d: buildRectoTourUnderlinePath(120, 5), pathLength: "1" }));
		words.appendChild(ink);
		card.createDiv({ cls: "recto-tour-body", text: __recto_ui_i18n.rectoUiText("tour.welcome.body") });
		const list = card.createDiv({ cls: "recto-tour-features" });
		for (const feature of RECTO_TOUR_FEATURES) {
			const row = list.createDiv({ cls: "recto-tour-feature" });
			row.appendChild(this.featureSketch(feature.sketch));
			const copy = row.createDiv({ cls: "recto-tour-feature-copy" });
			copy.createEl("strong", { text: __recto_ui_i18n.rectoUiText(feature.key) });
			copy.createSpan({ text: __recto_ui_i18n.rectoUiText(`${feature.key}Desc`) });
		}
		const foot = card.createDiv({ cls: "recto-tour-foot" });
		tour.renderDots(foot);
		const later = foot.createEl("button", { text: __recto_ui_i18n.rectoUiText("onboarding.later"), attr: { type: "button" } });
		later.addEventListener("click", () => tour.end());
		const start = foot.createEl("button", { cls: "mod-cta", text: __recto_ui_i18n.rectoUiText("tour.welcome.start"), attr: { type: "button" } });
		start.addEventListener("click", () => void this.next(RECTO_TOUR_START_STEPS.welcome));
	}

	// 小线稿 44×32：转换（PDF 变成带标题的 Markdown）、翻译（两栏同一行闪一下）、AI（几块笔记连起来）、免费（不动）。
	featureSketch(kind) {
		const tour = this.tour;
		const svg = tour.svg("svg", { class: "recto-tour-sketch recto-tour-feature-sketch", viewBox: "0 0 44 32", "aria-hidden": "true" });
		const add = (tag, attrs) => svg.appendChild(tour.svg(tag, attrs));
		const ink = d => add("path", { d, class: "is-ink", pathLength: "1" });
		if (kind === "convert") {
			add("rect", { x: 2, y: 4, width: 14, height: 24, rx: 2, class: "is-frame" });
			for (const y of [10, 14, 18, 22]) add("rect", { x: 5, y, width: y === 22 ? 5 : 8, height: 1.6, rx: 0.8, class: "is-line" });
			ink("M19.5 16H25M22.8 13.6 25.2 16l-2.4 2.4");
			add("rect", { x: 28, y: 4, width: 14, height: 24, rx: 2, class: "is-frame" });
			add("rect", { x: 31, y: 8.5, width: 6, height: 2.2, rx: 1, class: "is-mark" });
			ink("M31 15h8M31 19h6M31 23h8");
		} else if (kind === "translate") {
			add("rect", { x: 2, y: 4, width: 19, height: 24, rx: 2, class: "is-frame" });
			add("rect", { x: 23, y: 4, width: 19, height: 24, rx: 2, class: "is-frame" });
			add("rect", { x: 4, y: 14, width: 15, height: 5, rx: 1, class: "is-flash" });
			add("rect", { x: 25, y: 14, width: 15, height: 5, rx: 1, class: "is-flash" });
			for (const x of [5, 26]) for (const y of [9, 15.7, 22]) add("rect", { x, y, width: y === 22 ? 7 : 12, height: 1.6, rx: 0.8, class: "is-line" });
		} else if (kind === "ai") {
			ink("M11.5 9.6 31 10.4M10.6 12 19.6 21.6M32.2 13 24 21.6");
			for (const [cx, cy] of [[8.5, 9], [34, 10.5], [21.5, 24]]) add("circle", { cx, cy, r: 3.6, class: "is-node" });
		} else {
			add("rect", { x: 8, y: 13, width: 28, height: 15, rx: 2, class: "is-frame" });
			add("rect", { x: 6, y: 8, width: 32, height: 5, rx: 1.5, class: "is-frame" });
			add("path", { d: "M22 8v20M22 8c-3-5-9-4-7 0M22 8c3-5 9-4 7 0", class: "is-stroke" });
		}
		return svg;
	}

	renderSource(card) {
		const tour = this.tour;
		tour.renderCardHead(card);
		card.createDiv({ cls: "recto-tour-title", text: __recto_ui_i18n.rectoUiText("tour.source.title"), attr: { id: "recto-tour-title" } });
		card.createDiv({ cls: "recto-tour-body", text: __recto_ui_i18n.rectoUiText("tour.source.body") });
		const row = card.createDiv({ cls: "recto-tour-sources" });
		for (const kind of [this.zoteroReady ? "zotero" : "pdf", "sample"]) this.renderSourceTile(row, kind);
		this.folderEl = card.createDiv({ cls: "recto-tour-folder" });
		this.renderFolder();
		const foot = card.createDiv({ cls: "recto-tour-foot" });
		tour.renderDots(foot);
		const before = tour.steps[tour.index - 1];
		if (before && before.chapter === "start") {
			const back = foot.createEl("button", { text: __recto_ui_i18n.rectoUiText("tour.prev"), attr: { type: "button" } });
			back.addEventListener("click", () => tour.prev());
		}
		// 不想现在放论文：永久结束引导（同原弹窗的「跳过引导」）。回放时只是关掉。
		const skip = foot.createEl("button", { text: __recto_ui_i18n.rectoUiText("onboarding.skipAll"), attr: { type: "button" } });
		skip.addEventListener("click", () => void this.skipAll());
	}

	renderSourceTile(row, kind) {
		const tile = row.createEl("button", { cls: `recto-tour-source is-${kind}`, attr: { type: "button" } });
		tile.appendChild(this.sourceSketch(kind));
		tile.createEl("strong", { cls: "recto-tour-source-label", text: __recto_ui_i18n.rectoUiText(`tour.source.${kind}`) });
		const meta = tile.createSpan({ cls: "recto-tour-source-meta" });
		if (kind === "zotero") { this.zoteroMetaEl = meta; this.updateZoteroMeta(false); }
		else meta.setText(__recto_ui_i18n.rectoUiText(`tour.source.${kind}Meta`));
		tile.addEventListener("click", () => {
			if (kind === "pdf") void this.pickFiles();
			else void this.begin(kind);
		});
		// 悬停预演：停在哪张卡上，亮区就移到论文会出现的地方，并浮出它的虚影。
		for (const type of ["pointerenter", "focus"]) tile.addEventListener(type, () => this.showPreview(kind));
		for (const type of ["pointerleave", "blur"]) tile.addEventListener(type, () => { if (this.preview === kind) this.showPreview(null); });
		if (kind === "pdf") {
			for (const type of ["dragenter", "dragover"]) {
				tile.addEventListener(type, event => {
					if (!__recto_library_intake.isRectoFileDrag(event)) return;
					event.preventDefault();
					if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
					tile.addClass("is-dragover");
					this.showPreview("pdf");
				});
			}
			tile.addEventListener("dragleave", event => {
				if (event.relatedTarget && tile.contains(event.relatedTarget)) return;
				tile.removeClass("is-dragover");
			});
			tile.addEventListener("drop", event => {
				event.preventDefault();
				tile.removeClass("is-dragover");
				void this.dropFiles(event.dataTransfer && event.dataTransfer.files);
			});
		}
		return tile;
	}

	// 双选卡的线稿 120×64：Zotero = 分类树 + 一摞论文；PDF = 一页 PDF 带下落箭头；示例论文 = 论文首页（标题 + 一摞层）。
	sourceSketch(kind) {
		const tour = this.tour;
		const svg = tour.svg("svg", { class: "recto-tour-sketch recto-tour-source-sketch", viewBox: "0 0 120 64", "aria-hidden": "true" });
		const add = (tag, attrs) => svg.appendChild(tour.svg(tag, attrs));
		if (kind === "zotero") {
			[[10, 10, 30], [18, 20, 24], [18, 30, 20], [10, 40, 28], [18, 50, 22]].forEach(([x, y, w], i) => {
				add("rect", { x, y: y - 2.5, width: 5, height: 5, rx: 1, class: i === 1 ? "is-mark" : "is-pane" });
				add("rect", { x: x + 8, y: y - 1, width: w, height: 2, rx: 1, class: "is-line" });
			});
			for (const [dx, dy] of [[8, 8], [4, 4], [0, 0]]) add("rect", { x: 70 + dx, y: 12 - dy + 6, width: 34, height: 40, rx: 2, class: "is-frame" });
			for (const y of [24, 30, 36, 42]) add("rect", { x: 75, y, width: y === 42 ? 14 : 24, height: 2, rx: 1, class: "is-line" });
		} else if (kind === "pdf") {
			add("path", { d: "M44 10h22l10 10v38H44z", class: "is-dash" });
			add("path", { d: "M66 10v10h10", class: "is-dash" });
			add("path", { d: "M60 2v24M53 19l7 7 7-7", class: "is-arrow" });
			for (const y of [36, 42, 48]) add("rect", { x: 50, y, width: y === 48 ? 12 : 20, height: 2, rx: 1, class: "is-line" });
		} else {
			add("rect", { x: 36, y: 4, width: 48, height: 58, rx: 2, class: "is-frame" });
			add("rect", { x: 44, y: 11, width: 32, height: 3, rx: 1.5, class: "is-mark" });
			add("rect", { x: 48, y: 18, width: 24, height: 1.6, rx: 0.8, class: "is-line" });
			for (const [i, w] of [[0, 20], [1, 20], [2, 20]]) add("rect", { x: 50, y: 27 + i * 9, width: w, height: 6, rx: 1.5, class: "is-pane" });
			for (const y of [27, 36, 45]) add("path", { d: `M60 ${y + 6}v3`, class: "is-stroke" });
		}
		return svg;
	}

	updateZoteroMeta(animateCount = true) {
		const el = this.zoteroMetaEl;
		if (!el || !el.isConnected) return;
		if (this.counts === undefined) { el.setText(__recto_ui_i18n.rectoUiText("tour.source.zoteroReading")); return; }
		if (!this.counts) { el.setText(__recto_ui_i18n.rectoUiText("tour.source.zoteroFound")); return; }
		const { papers, collections } = this.counts;
		const write = k => el.setText(__recto_ui_i18n.rectoUiText("tour.source.zoteroCount", { papers: Math.round(papers * k), collections: Math.round(collections * k) }));
		if (!animateCount || this.tour.reducedMotion) { write(1); return; }
		// 数字从 0 走到真实条数（约 0.5 秒），让「这是你自己的文库」这件事被看见。
		const win = this.tour.win, started = win.performance.now();
		const tick = now => {
			if (!el.isConnected) return;
			const t = Math.min(1, (now - started) / 520);
			write(1 - Math.pow(1 - t, 3));
			if (t < 1) win.requestAnimationFrame(tick);
		};
		win.requestAnimationFrame(tick);
	}

	async loadCounts() {
		if (!this.zoteroReady || this.counts !== undefined || this.countsLoading || typeof this.plugin.readZoteroLibraryCounts !== "function") return;
		this.countsLoading = true;
		let counts = null;
		try {
			// 大文库经本地 API 分页读可能要几秒：最多等 6 秒，等不到就只说「已检测到」，不挡着用户选。
			counts = await Promise.race([
				this.plugin.readZoteroLibraryCounts(),
				new Promise(resolve => this.tour.win.setTimeout(() => resolve(null), 6000)),
			]);
		} catch {
			counts = null;
		}
		this.countsLoading = false;
		this.counts = counts && counts.papers > 0 ? counts : null;
		this.updateZoteroMeta(true);
	}

	// 论文库文件夹降为卡底一行「存到「论文库」 修改」；改名口径照设置页：失焦或回车落盘，无效退回上一个好值并标红。
	renderFolder() {
		const el = this.folderEl;
		if (!el) return;
		el.empty();
		const current = String(this.plugin.settings.baseFolder || "");
		if (!this.editingFolder) {
			el.createSpan({ text: __recto_ui_i18n.rectoUiText("tour.source.folder", { folder: current }) });
			const edit = el.createEl("button", { cls: "recto-tour-link", text: __recto_ui_i18n.rectoUiText("tour.source.folderEdit"), attr: { type: "button" } });
			edit.addEventListener("click", () => {
				this.editingFolder = true;
				this.renderFolder();
				const input = el.querySelector("input");
				if (input) { input.focus(); input.select(); }
			});
			if (this.folderError) el.createSpan({ cls: "recto-tour-folder-error", text: this.folderError });
			return;
		}
		el.createSpan({ text: __recto_ui_i18n.rectoUiText("tour.source.folderLabel") });
		const input = el.createEl("input", { attr: { type: "text", placeholder: __recto_ui_i18n.rectoUiText("settings.libraryPlaceholder") } });
		input.value = current;
		input.addEventListener("blur", () => void this.commitFolder(input));
		input.addEventListener("keydown", event => {
			if (event.key === "Enter") input.blur();
			else if (event.key === "Escape") { event.stopPropagation(); input.value = current; input.blur(); }
		});
	}

	async commitFolder(input) {
		const previous = String(this.plugin.settings.baseFolder || "");
		let next = previous;
		this.folderError = "";
		try {
			next = __recto_utils.validateVaultRelativeFolder(String(input.value || ""));
		} catch (error) {
			this.folderError = __recto_ui_i18n.rectoUiText("settings.libraryInvalid", { error: __recto_diagnostics.getUserFacingErrorMessage(error, __recto_ui_i18n.rectoUiText("settings.chooseVaultFolder")) });
			next = previous;
		}
		if (next !== previous) {
			this.plugin.settings.baseFolder = next;
			await this.plugin.save();
		}
		this.editingFolder = false;
		this.renderFolder();
	}

	renderCapsule(card) {
		const adding = this.adding;
		const state = adding ? adding.state : "running";
		card.dataset.state = state;
		const row = card.createDiv({ cls: "recto-tour-capsule" });
		const icon = row.createSpan({ cls: `recto-tour-capsule-icon is-${state}`, attr: { "aria-hidden": "true" } });
		if (state === "done") __recto_ui_brand.setChromeIcon(icon, "check");
		else if (state === "failed") __recto_ui_brand.setChromeIcon(icon, "circle-alert");
		else if (state === "waiting") __recto_ui_brand.setChromeIcon(icon, "inbox");
		const text = describeRectoTourAdding(adding);
		this.capsuleTextEl = row.createSpan({ cls: "recto-tour-capsule-text", text: __recto_ui_i18n.rectoUiText(text.key, text.params),
			attr: { id: "recto-tour-title", role: "status", "aria-live": "polite" } });
		if (state === "running" && adding && adding.slow) {
			const foot = card.createDiv({ cls: "recto-tour-capsule-foot" });
			const later = foot.createEl("button", { text: __recto_ui_i18n.rectoUiText("tour.adding.background"), attr: { type: "button" } });
			later.addEventListener("click", () => void this.enterHubChapter());
			return;
		}
		if (state !== "failed" && state !== "waiting") return;
		const body = state === "waiting" ? __recto_ui_i18n.rectoUiText("tour.adding.waitingBody") : (adding && adding.error) || __recto_ui_i18n.rectoUiText("tour.adding.failedBody");
		card.createDiv({ cls: "recto-tour-body", text: body });
		const foot = card.createDiv({ cls: "recto-tour-foot" });
		const retry = () => {
			this.adding = null;
			this.tour.goTo(this.tour.indexOfStep("source"));
		};
		if (state === "waiting") {
			// 认不出题名的 PDF 进了「待补 PDF」，不在论文库里：带用户去那儿补，不假装「放进来了」。
			const another = foot.createEl("button", { text: __recto_ui_i18n.rectoUiText("tour.adding.retry"), attr: { type: "button" } });
			another.addEventListener("click", retry);
			const look = foot.createEl("button", { cls: "mod-cta", text: __recto_ui_i18n.rectoUiText("tour.adding.openPending"), attr: { type: "button" } });
			look.addEventListener("click", () => {
				const view = this.tour.view;
				this.tour.end();
				if (view && typeof view.setPendingMode === "function") view.setPendingMode(true);
			});
			return;
		}
		const later = foot.createEl("button", { text: __recto_ui_i18n.rectoUiText("onboarding.later"), attr: { type: "button" } });
		later.addEventListener("click", () => this.tour.end());
		const again = foot.createEl("button", { cls: "mod-cta", text: __recto_ui_i18n.rectoUiText("tour.adding.retry"), attr: { type: "button" } });
		again.addEventListener("click", retry);
	}

	updateCapsule() {
		const el = this.capsuleTextEl;
		if (!el || !el.isConnected) return;
		const text = describeRectoTourAdding(this.adding);
		el.setText(__recto_ui_i18n.rectoUiText(text.key, text.params));
		this.tour.placeCard();
	}

	// ── 每一幕 ──
	async play(step, run) {
		const tour = this.tour;
		if (step.id === "welcome") {
			const rows = [...tour.cardEl.querySelectorAll(".recto-tour-feature")];
			const title = tour.cardEl.querySelector(".recto-tour-hero-title");
			if (tour.reducedMotion) { title && title.addClass("is-shown"); rows.forEach(row => row.addClass("is-shown")); return; }
			tour.later(() => title && title.addClass("is-shown"), 120, run);
			rows.forEach((row, i) => tour.later(() => row.addClass("is-shown"), 260 + i * RECTO_TOUR_STAGGER_MS, run));
			return;
		}
		if (step.id === "source") {
			const tiles = [...tour.cardEl.querySelectorAll(".recto-tour-source")];
			if (tour.reducedMotion) tiles.forEach(tile => tile.addClass("is-shown"));
			else tiles.forEach((tile, i) => tour.later(() => tile.addClass("is-shown"), 120 + i * RECTO_TOUR_STAGGER_MS, run));
			await this.loadCounts();
			return;
		}
		if (step.id === "adding") await this.playAdding(run);
	}

	async next(step) {
		const tour = this.tour;
		if (step.id !== "welcome") return;
		if (!this.replay) {
			try { await this.plugin.updateOnboardingState({ welcomeSeen: true }); }
			catch (error) { console.warn("Recto: failed to save onboarding progress", __recto_diagnostics.getSanitizedErrorMessage(error)); }
		}
		if (!tour.active) return;
		const after = tour.steps[tour.indexOfStep("welcome") + 1];
		if (!after || after.chapter !== "start") await this.enterHubChapter();
		else tour.goTo(tour.indexOfStep("welcome") + 1);
	}

	async skipAll() {
		if (!this.replay) {
			try { await this.plugin.updateOnboardingState({ completed: true }); }
			catch (error) { console.warn("Recto: failed to finish onboarding", __recto_diagnostics.getSanitizedErrorMessage(error)); }
		}
		this.tour.end();
	}

	async enterHubChapter() {
		const tour = this.tour;
		if (!this.replay) {
			try { await this.plugin.updateOnboardingState({ completed: true }); }
			catch (error) { console.warn("Recto: failed to finish onboarding", __recto_diagnostics.getSanitizedErrorMessage(error)); }
		}
		if (!tour.active) return;
		const first = tour.steps.findIndex(step => (step.chapter || "hub") === "hub");
		if (first < 0) tour.end();
		else tour.goTo(first);
	}

	// ── 悬停预演 ──
	showPreview(kind) {
		if (this.preview === kind) return;
		this.preview = kind;
		this.clearGhosts(false);
		const tour = this.tour;
		const step = tour.steps[tour.index];
		if (!step || step.id !== "source") return;
		if (!kind) { tour.aim(null); return; }
		if (kind === "zotero") { tour.aim("nav", 4); this.ghostTree(); }
		else { tour.aim("list", 4); this.ghostRows(kind); }
	}

	// 左栏里浮出一棵分类树的虚影（Zotero 的分类会原样进来）。
	ghostTree() {
		const tour = this.tour;
		const nav = tour.findTarget("nav");
		if (!nav) return;
		const lines = [[0, 0.62], [1, 0.5], [1, 0.42], [0, 0.56], [1, 0.46]];
		lines.forEach(([depth, width], i) => {
			this.addGhost("recto-tour-ghost-branch", i, el => {
				const rect = nav.getBoundingClientRect();
				const rows = [...nav.querySelectorAll(".recto-hub-nav-row")].filter(row => tour.isShown(row));
				const last = rows.length ? rows[rows.length - 1].getBoundingClientRect() : null;
				const top = (last ? last.bottom + 10 : rect.top + 64) + i * 26;
				const left = rect.left + 34 + depth * 16;
				Object.assign(el.style, { left: `${left}px`, top: `${top}px`, width: `${Math.max(40, (rect.width - 60 - depth * 16) * width)}px` });
			});
		});
	}

	// 中栏顶上浮出论文行的虚影：示例论文给真题名，拖 PDF 给两行占位。
	ghostRows(kind) {
		const tour = this.tour;
		const list = tour.findTarget("list");
		if (!list) return;
		const count = kind === "sample" ? 1 : 2;
		for (let i = 0; i < count; i++) {
			this.addGhost("recto-tour-ghost-row", i, el => {
				const rect = list.getBoundingClientRect();
				// 让开表头与「待补 PDF」横条；回放时库里已有论文就压在最上面几行上，读作「新的一行插到最前面」。
				const taken = [...list.querySelectorAll(".recto-hub-head, .recto-hub-pending-row")]
					.filter(node => tour.isShown(node)).map(node => node.getBoundingClientRect().bottom);
				const top = Math.max(rect.top + 12, taken.length ? Math.max(...taken) + 8 : 0);
				Object.assign(el.style, { left: `${rect.left + 10}px`, top: `${top + i * 40}px`, width: `${Math.max(80, rect.width - 20)}px` });
			}, el => {
				if (kind === "sample") {
					el.createSpan({ cls: "recto-tour-ghost-title", text: "Attention Is All You Need" });
					el.createSpan({ cls: "recto-tour-ghost-meta", text: "Vaswani et al. · 2017" });
				} else {
					el.createSpan({ cls: "recto-tour-ghost-bar" });
					el.createSpan({ cls: "recto-tour-ghost-bar is-short" });
				}
			});
		}
	}

	addGhost(cls, i, place, fill = null) {
		const tour = this.tour;
		const el = tour.zonesEl.createDiv({ cls: `recto-tour-ghost ${cls}` });
		if (fill) fill(el);
		const ghost = { el, layout: () => place(el) };
		ghost.layout();
		this.ghosts.push(ghost);
		if (tour.reducedMotion) el.addClass("is-shown");
		else tour.later(() => el.addClass("is-shown"), 140 + i * 90, tour.run);
	}

	clearGhosts(immediate) {
		for (const ghost of this.ghosts.splice(0)) {
			if (immediate || this.tour.reducedMotion) { ghost.el.remove(); continue; }
			ghost.el.removeClass("is-shown");
			this.tour.win.setTimeout(() => ghost.el.remove(), 180);
		}
		if (immediate) this.preview = null;
	}

	layout() {
		for (const ghost of this.ghosts) ghost.layout();
	}

	// ── 放进来 ──
	async pickFiles() {
		if (typeof this.plugin.pickExternalPdfFiles !== "function") return;
		const picked = await this.plugin.pickExternalPdfFiles();
		if (picked && picked.length) await this.begin("pdf", picked);
	}

	async dropFiles(fileList) {
		const files = [];
		for (const file of [...(fileList || [])]) {
			try { files.push({ name: file.name, bytes: new Uint8Array(await file.arrayBuffer()) }); }
			catch { files.push({ name: file.name, bytes: null }); }
		}
		if (files.length) await this.begin("pdf", files);
	}

	async begin(kind, files = null) {
		if (this.adding && this.adding.state === "running") return;
		const adding = this.adding = {
			kind, files, state: "running", submitted: kind !== "sample", done: 0, total: 0, count: 0, error: "",
			baseline: Object.keys(this.plugin.folderMap || {}).length, promise: null,
		};
		// 示例论文要先演一遍「点添加、打字、点加入」，提交由那一幕发起；其余两条立刻开工。
		if (kind !== "sample") adding.promise = this.runAdding(adding);
		this.tour.goTo(this.tour.indexOfStep("adding"));
	}

	async runAdding(adding) {
		const plugin = this.plugin;
		try {
			if (adding.kind === "zotero") {
				const result = await plugin.importZoteroLibrary({ hostEl: this.tour.cardEl });
				if (result == null) { adding.state = "cancelled"; return; }
			} else if (adding.kind === "pdf") {
				const destination = plugin.isPaperIntakeZoteroReady() && plugin.settings.paperIntakeDestination === "zotero" ? "zotero" : "local";
				const report = await plugin.addPaperIntakeFiles(adding.files, {
					collectionParts: [], destination,
					onRows: rows => { adding.total = rows.length; this.updateCapsule(); },
					onProgress: event => { adding.done = Math.min(event.index + 1, adding.total || event.index + 1); this.updateCapsule(); },
				});
				if (report && (report.notPdf || []).length) adding.error = __recto_ui_i18n.rectoUiText("paperIntake.dropNotPdf", { count: report.notPdf.length });
				adding.waiting = report ? (report.waiting || []).length : 0;
			} else {
				const quick = this.tour.view.quickAdd;
				if (!quick) throw __recto_ui_i18n.createRectoUiError("paperIntake.failed");
				await quick.submit();
				const rows = quick.progressRows || [];
				const failed = rows.find(row => row.state === "failed");
				adding.waiting = rows.filter(row => row.state === "waiting").length;
				adding.error = quick.error || (failed && failed.reason) || "";
			}
		} catch (error) {
			adding.error = __recto_diagnostics.getUserFacingErrorMessage(error, __recto_ui_i18n.rectoUiText("paperIntake.failed"));
		}
		adding.state = resolveRectoTourAddingOutcome({
			count: Object.keys(plugin.folderMap || {}).length, baseline: adding.baseline, waiting: adding.waiting, error: adding.error,
		});
	}

	async playAdding(run) {
		const tour = this.tour;
		const adding = this.adding;
		if (!adding) { tour.goTo(tour.indexOfStep("source")); return; }
		const workspace = this.plugin.app.workspace;
		const ref = workspace.on("recto:library-changed", () => {
			adding.count = Math.max(0, Object.keys(this.plugin.folderMap || {}).length - adding.baseline);
			this.updateCapsule();
		});
		tour.stepCleanups.push(() => workspace.offref(ref));
		if (adding.kind === "sample" && !adding.promise) await this.playSampleTyping(adding, run);
		else tour.aim(adding.kind === "pdf" ? "list" : "hub", adding.kind === "pdf" ? 4 : 0);
		// T160 小保险：Zotero 导入通常十几秒；超过 20 秒（上千篇的大文库）胶囊上给「后台继续」，导入照跑，先往下看论文库。
		if (adding.kind === "zotero" && adding.state === "running") {
			tour.later(() => { if (adding.state === "running") { adding.slow = true; tour.renderCard(); } }, RECTO_TOUR_SLOW_IMPORT_MS, run);
		}
		if (adding.state === "running" && adding.promise) await adding.promise;
		if (run !== tour.run || !tour.active) return;
		if (adding.state === "cancelled") { this.adding = null; tour.goTo(tour.indexOfStep("source")); return; }
		tour.renderCard();
		if (adding.state === "failed" || adding.state === "waiting") return;
		await this.celebrate(run);
	}

	// 示例论文：亮区先到工具栏「添加」，假光标点开快速添加框，往真实输入框逐字打 arXiv 号，再点「加入」——
	// 顺带教会以后怎么加论文。打字是往真输入框写值，提交走快速添加原有的 submit，和用户自己操作同一条路。
	async playSampleTyping(adding, run) {
		const tour = this.tour, view = tour.view;
		const point = async (el, dx = null) => {
			if (tour.reducedMotion || !tour.isShown(el)) return;
			const rect = el.getBoundingClientRect();
			await tour.moveCursor(rect.left + (dx == null ? rect.width / 2 : dx), rect.top + rect.height / 2, run);
			tour.ripple(run);
		};
		tour.aim("add", 6);
		await tour.wait(RECTO_TOUR_HOLE_MS, run);
		await point(view.addButtonEl);
		tour.chip(__recto_ui_i18n.rectoUiText("tour.chip.click"), run);
		await tour.wait(220, run);
		if (!view.quickAddOpen && typeof view.openQuickAdd === "function") view.openQuickAdd();
		const quick = view.quickAdd;
		if (!quick || !quick.inputEl) {
			adding.error = __recto_ui_i18n.rectoUiText("paperIntake.failed");
			adding.state = "failed";
			return;
		}
		tour.aim("quickadd", 6);
		await tour.wait(360, run);
		const input = quick.inputEl;
		await point(input, 28);
		input.value = "";
		quick.inputText = "";
		if (tour.reducedMotion) {
			input.value = quick.inputText = RECTO_SAMPLE_PAPER_INPUT;
		} else {
			for (const ch of RECTO_SAMPLE_PAPER_INPUT) {
				input.value += ch;
				quick.inputText = input.value;
				await tour.wait(RECTO_TOUR_TYPE_MS + (ch === ":" ? 140 : 0), run);
			}
		}
		await tour.wait(280, run);
		await point(quick.submitEl);
		tour.chip(__recto_ui_i18n.rectoUiText("tour.chip.click"), run);
		adding.submitted = true;
		this.updateCapsule();
		adding.promise = this.runAdding(adding);
		tour.later(() => tour.hideCursor(), 700, run);
	}

	// 进库了：收起快速添加框，亮区移到列表、圈住新进来的那一篇，然后交棒给「论文库」一章。
	async celebrate(run) {
		const tour = this.tour, view = tour.view;
		if (typeof view.closeQuickAdd === "function") view.closeQuickAdd();
		tour.hideCursor();
		tour.aim("list", 4);
		for (let i = 0; i < 20 && !tour.firstRow(); i++) await tour.wait(100, run);
		const row = tour.firstRow();
		if (row && !tour.reducedMotion) {
			const recordId = row.dataset.hubRecord;
			await tour.wait(RECTO_TOUR_HOLE_MS, run);
			await tour.scribble(() => { const title = tour.rowTitle(recordId); return tour.textRect(title) || tour.liveRect(title); }, run, 17);
		}
		await tour.wait(1100, run);
		await this.enterHubChapter();
	}
}
// ── T160 导览「转换」一章：登录卡 → 开始转换了 ────────────────────────────────
// 用户拍板（2026-11-26）：没登录点转换时，先在论文库上亮一张卡（只说「注册 Recto 账号以继续」，转换再带一句
// 「PDF 转换免费」），点「去注册」才开浏览器；第一次转换真进了队列，亮区移到状态栏的任务进度上说一句
// 「进度看右下角，转好会提醒你」，用户点「知道了」就收掉，不用盯着等。
// 两条路进来：论文库一章最后一步「试试转换」里用户真点了按钮（continueWith 接上），或者以后第一次自己点转换。

const RECTO_TOUR_CONVERT_STEPS = Object.freeze({
	signin: Object.freeze({ id: "signin", chapter: "convert", target: "convert", card: "signin" }),
	progress: Object.freeze({ id: "progress", chapter: "convert", target: "task-status", fallback: "detail", padding: 4, card: "progress", cardSide: "top" }),
});

// 这一场带哪几步（纯函数，挂 __test）：没登录先亮登录卡；第一次转换再讲进度在哪。
function planRectoConvertSteps({ signIn = false, firstTime = false } = {}) {
	const steps = [];
	if (signIn) steps.push(RECTO_TOUR_CONVERT_STEPS.signin);
	if (firstTime) steps.push(RECTO_TOUR_CONVERT_STEPS.progress);
	return steps;
}

// 进度卡此刻该说哪句（纯函数）：任务真进了队列 → 开始转换了；准备、知情确认还没走完 → 正在准备；
// 走完了却什么都没进队列（在知情确认那一步取消了）→ 收掉导览，不说「开始了」。
function resolveRectoConvertProgress({ started = false, settled = false } = {}) {
	if (started) return "started";
	return settled ? "abandoned" : "preparing";
}

class RectoTourConvertScene {
	constructor(tour, options = {}) {
		this.tour = tour;
		this.plugin = tour.plugin;
		this.options = options;
		this.state = "preparing";
	}

	renderCard(card, step) {
		if (step.card === "signin") this.renderSignIn(card);
		else this.renderProgress(card);
	}

	// 登录卡：标题一句、转换再带一句「PDF 转换免费」，不多解释（用户：「减少不必要的说明」）。
	renderSignIn(card) {
		const tour = this.tour;
		tour.renderCardHead(card);
		card.createDiv({ cls: "recto-tour-title", text: __recto_ui_i18n.rectoUiText("tour.signin.title"), attr: { id: "recto-tour-title" } });
		if (this.options.action !== "translate") card.createDiv({ cls: "recto-tour-body", text: __recto_ui_i18n.rectoUiText("tour.signin.body") });
		const foot = card.createDiv({ cls: "recto-tour-foot" });
		tour.renderDots(foot);
		const cancel = foot.createEl("button", { text: __recto_ui_i18n.rectoUiText("dialog.cancel"), attr: { type: "button" } });
		cancel.addEventListener("click", () => tour.end());
		const go = foot.createEl("button", { cls: "mod-cta", text: __recto_ui_i18n.rectoUiText("tour.signin.go"), attr: { type: "button" } });
		go.addEventListener("click", () => void this.goSignUp());
	}

	renderProgress(card) {
		const tour = this.tour;
		if (this.state !== "started") {
			const row = card.createDiv({ cls: "recto-tour-capsule" });
			row.createSpan({ cls: "recto-tour-capsule-icon is-running", attr: { "aria-hidden": "true" } });
			row.createSpan({ cls: "recto-tour-capsule-text", text: __recto_ui_i18n.rectoUiText("tour.progress.preparing"), attr: { id: "recto-tour-title", role: "status", "aria-live": "polite" } });
			card.dataset.kind = "capsule";
			return;
		}
		tour.renderCardHead(card);
		card.createDiv({ cls: "recto-tour-title", text: __recto_ui_i18n.rectoUiText("tour.progress.title"), attr: { id: "recto-tour-title" } });
		// 状态栏里的任务进度看不见（被主题或片段藏了）就不说「看右下角」，只说转好会提醒。
		card.createDiv({ cls: "recto-tour-body", text: __recto_ui_i18n.rectoUiText(tour.findTarget("task-status") ? "tour.progress.body" : "tour.progress.bodyQuiet") });
		const foot = card.createDiv({ cls: "recto-tour-foot" });
		tour.renderDots(foot);
		const ok = foot.createEl("button", { cls: "mod-cta", text: __recto_ui_i18n.rectoUiText("tour.progress.ok"), attr: { type: "button" } });
		ok.addEventListener("click", () => tour.end());
	}

	// 去注册：沿用 T151 那条路（浏览器直接落注册页、账号面板接住回跳）；面板开着时导览自己收起，
	// 登录完、面板关掉后 resume 接着处理刚才那几篇——那一下又会经 noteRectoConversionStarted 接上进度卡。
	async goSignUp() {
		const resume = this.options.resume;
		await this.plugin.openRectoSignUpForTask(() => { if (typeof resume === "function") return resume(); });
	}

	async play(step, run) {
		const tour = this.tour;
		if (step.card === "signin") {
			// 登录完回来，插件会经 noteRectoConversionStarted 接上进度卡（换步即换号，这里的等待随之作废）；
			// 登录了却没接上（那几篇其实不用转了）就收掉，不让「注册以继续」挂在已登录的人眼前。
			for (;;) {
				await tour.wait(500, run);
				if (typeof this.plugin.hasBackendAccountSession === "function" && this.plugin.hasBackendAccountSession()) {
					await tour.wait(2000, run);
					tour.end();
					return;
				}
			}
		}
		// 讲过一次就算看过：以后再转换不再演这一场。
		try { await this.plugin.updateOnboardingState({ convertTourSeen: true }); }
		catch (error) { console.warn("Recto: failed to save onboarding progress", __recto_diagnostics.getSanitizedErrorMessage(error)); }
		const ids = this.options.recordIds || [];
		let settled = false;
		if (this.options.intake && typeof this.options.intake.then === "function") {
			this.options.intake.then(() => { settled = true; }, () => { settled = true; });
		} else settled = true;
		// 准备、知情确认、上传都在前面：最多等两分钟，每 300ms 看一眼真进队列没有。
		let next = "preparing";
		for (let i = 0; i < 400 && next === "preparing"; i++) {
			next = resolveRectoConvertProgress({ started: this.plugin.hasRectoConversionStarted(ids), settled: settled && i > 0 });
			if (next === "preparing") await tour.wait(300, run);
		}
		// 取消了、或两分钟都没进队列（上传卡住之类，错误由原有提示说）：收掉，不说「开始了」。
		if (next !== "started") { tour.end(); return; }
		this.state = "started";
		tour.renderCard();
	}

	async next(step) {
		if (step.card === "signin") await this.goSignUp();
		else this.tour.end();
	}
}
// ── T177 导览「阅读」一章：第一篇转好时右下角发邀请，进论文页走三步 ─────────────────────
// 用户拍板（2026-11-27）：
// - 邀请：第一次转换真开始过（T160 的「开始转换了」演过，convertTourSeen）的人，第一篇转好时在右下角任务进度上方
//   弹一张小卡「第一篇转好了：《标题》」——不压暗、不挡操作，弹窗开着就等它关了再出来；「稍后」或不理，以后不再提醒。
// - 没走成邀请（点了稍后、错过了）：第一次自己打开一篇转好的论文时补走一次。整章只演一次（readingTourSeen）。
// - 三步：① 有译文时亮「PDF 对照」让用户亲手点一下；只有原文（多数第一篇）时亮页头那一排按钮看一眼就过；
//   ② 用户亲手选一段字，浮动条出来后圈住它；③ 右缘标题刻度，鼠标移上去会展开。结尾只有「知道了」，不提翻译。

const RECTO_TOUR_READING_STEPS = Object.freeze({
	compare: Object.freeze({ id: "compare", chapter: "reading", target: "pdf-compare", tryFirst: true, padding: 4, card: "compare", cardSide: "bottom" }),
	header: Object.freeze({ id: "header", chapter: "reading", target: "reader-actions", padding: 4, card: "header", cardSide: "bottom" }),
	select: Object.freeze({ id: "select", chapter: "reading", target: "reader-body", tryFirst: true, padding: 0, card: "select" }),
	nav: Object.freeze({ id: "nav", chapter: "reading", target: "heading-nav", requires: "heading-nav", tryFirst: true, padding: 4, card: "nav" }),
});

// 这一章带哪几步（纯函数，挂 __test）：页头有「PDF 对照」就让用户点它，否则亮整排页头按钮；
// 浮动条在设置里关掉了就不教选字；标题刻度此刻不在（栏太窄、没有标题、开关关了）由 requires 在播到时跳过。
function planRectoReadingSteps({ compare = false, actions = true, selection = true } = {}) {
	const steps = [];
	if (compare) steps.push(RECTO_TOUR_READING_STEPS.compare);
	else if (actions) steps.push(RECTO_TOUR_READING_STEPS.header);
	if (selection) steps.push(RECTO_TOUR_READING_STEPS.select);
	steps.push(RECTO_TOUR_READING_STEPS.nav);
	return steps;
}

// 这一刻该不该发邀请 / 该不该在打开论文时补走（纯函数，挂 __test）。只给走过「开始转换了」的新用户：
// 老用户升级上来早就会读论文了，不打扰。
function resolveRectoReadingTourTrigger(state = {}, moment = "ready") {
	if (!state || state.convertTourSeen !== true || state.readingTourSeen === true) return false;
	if (moment === "ready") return state.readingInvited !== true;
	return moment === "open";
}

// 标题刻度那一步卡片放哪边（纯函数，挂 __test）。
function resolveRectoReadingNavCardSide(hole, card, viewport, gap = RECTO_TOUR_CARD_GAP, edge = RECTO_TOUR_EDGE) {
	if (!hole || !card) return "";
	if (viewport.height - (hole.top + hole.height) - gap - edge >= card.height) return "bottom";
	if (hole.top - gap - edge >= card.height) return "top";
	return "";
}

class RectoTourReadingScene {
	constructor(tour, options = {}) {
		this.tour = tour;
		this.plugin = tour.plugin;
		this.options = options;
		this.picked = false;
	}

	renderCard(card, step) {
		const tour = this.tour;
		tour.renderCardHead(card);
		const key = step.id === "select" && this.picked ? "selected" : step.id;
		card.createDiv({ cls: "recto-tour-title", text: __recto_ui_i18n.rectoUiText(`tour.reading.${key}.title`), attr: { id: "recto-tour-title" } });
		card.createDiv({ cls: "recto-tour-body", text: __recto_ui_i18n.rectoUiText(`tour.reading.${key}.body`) });
		const foot = card.createDiv({ cls: "recto-tour-foot" });
		tour.renderDots(foot);
		const last = tour.index >= tour.steps.length - 1 || !tour.steps.slice(tour.index + 1).some(next => !next.requires || tour.findTarget(next.requires));
		// 等用户动手的两步（点 PDF 对照、选一段字）在动手之前只留「跳过这步」；动过手、或只用看的步骤给主按钮。
		const waiting = (step.id === "compare") || (step.id === "select" && !this.picked);
		if (waiting) {
			const skip = foot.createEl("button", { text: __recto_ui_i18n.rectoUiText("tour.skipStep"), attr: { type: "button" } });
			skip.addEventListener("click", () => this.advance());
			return;
		}
		const primary = foot.createEl("button", { cls: "mod-cta", text: __recto_ui_i18n.rectoUiText(last ? "tour.progress.ok" : "tour.next"), attr: { type: "button" } });
		primary.addEventListener("click", () => this.advance());
	}

	// 标题刻度那一步：卡片不放左边——悬停时目录从 30px 往左展开到 268px，会钻到卡片底下（T177 真机截图）。
	// 下面放得下放下面，否则放上面；两边都不够才交回默认挑法。
	cardSide(step, size) {
		if (step.id !== "nav") return step.cardSide || "";
		return resolveRectoReadingNavCardSide(this.tour.holeTarget, size, this.tour.viewport());
	}

	advance() {
		const tour = this.tour;
		if (tour.index >= tour.steps.length - 1) tour.end();
		else tour.goTo(tour.index + 1);
	}

	async play(step, run) {
		const tour = this.tour;
		// 开演即算看过：中途关掉也不再演第二遍。
		if (!this.saved && !this.options.replay) {
			this.saved = true;
			try { await this.plugin.updateOnboardingState({ readingTourSeen: true }); }
			catch (error) { console.warn("Recto: failed to save onboarding progress", __recto_diagnostics.getSanitizedErrorMessage(error)); }
		}
		if (step.id === "compare") { this.armCompare(step, run); return; }
		if (step.id === "select") { this.picked = false; await this.watchSelection(step, run); return; }
		if (step.id === "nav") {
			// 刻度卡悬停时从 30px 展开到 268px：盯住它的尺寸，亮区跟着撑开，展开的目录不落在压暗里。
			const card = tour.findTarget("heading-nav");
			if (card && tour.resizeObserver) tour.resizeObserver.observe(card);
		}
	}

	// 真点了「PDF 对照」：对照会话自己开 PDF 分栏，这里等布局稳一下再走下一步。
	armCompare(step, run) {
		const tour = this.tour;
		const header = this.options.view && this.options.view.containerEl;
		if (!header) return;
		const onClick = event => {
			if (run !== tour.run) return;
			if (!event.target || !event.target.closest || !event.target.closest('[data-recto-reader-action="pdf-compare"]')) return;
			tour.setPhase("done");
			tour.later(() => this.advance(), 900, run);
		};
		header.addEventListener("click", onClick, true);
		tour.stepCleanups.push(() => header.removeEventListener("click", onClick, true));
	}

	// 选一段字：浮动条一出来就圈住它、换成第二张卡；用户点掉选区（浮动条收了）卡片保持，圈随之消失。
	async watchSelection(step, run) {
		const tour = this.tour;
		for (;;) {
			await tour.wait(200, run);
			const bar = tour.findTarget("selection-toolbar");
			if (bar && !this.picked) {
				this.picked = true;
				tour.renderCard();
			}
			// 浮动条每次选字都换位置（也可能被点掉）：圈每一拍跟着现量，不在原处留一个空圈。
			const mark = tour.scribbles[0];
			if (!mark) { if (bar) await tour.scribble(() => tour.liveRect(tour.findTarget("selection-toolbar")), run, 53); continue; }
			const rect = mark.resolve();
			mark.path.setAttribute("d", rect ? buildRectoTourScribblePath(rect, mark.seed) : "");
		}
	}

	async next() {
		this.advance();
	}
}

// 右下角的邀请卡：不压暗、不拦点击，只是一张浮在任务进度上方的小卡。弹窗开着时收起，关掉再出来。
class RectoReadingInvite {
	constructor(plugin, options = {}) {
		this.plugin = plugin;
		this.options = options;
		this.doc = options.doc || globalThis.document;
		this.win = this.doc.defaultView || window;
		this.cleanups = [];
	}

	get active() { return !!this.hostEl; }

	show() {
		if (this.hostEl || !this.doc || !this.doc.body) return;
		const host = this.hostEl = this.doc.body.createDiv({ cls: "recto-ui recto-tour recto-tour-invite", attr: { role: "dialog", "aria-modal": "false", "aria-labelledby": "recto-tour-invite-title" } });
		const card = this.cardEl = host.createDiv({ cls: "recto-tour-card", attr: { "data-kind": "invite" } });
		const head = card.createDiv({ cls: "recto-tour-card-head" });
		head.createSpan({ cls: "recto-tour-count", text: __recto_ui_i18n.rectoUiText("tour.chapter.reading") });
		const close = head.createEl("button", { cls: "clickable-icon recto-tour-close", attr: { type: "button", "aria-label": __recto_ui_i18n.rectoUiText("tour.close") } });
		__recto_ui_brand.setChromeIcon(close, "x");
		close.addEventListener("click", () => this.close());
		card.createDiv({ cls: "recto-tour-title", text: __recto_ui_i18n.rectoUiText("tour.invite.title"), attr: { id: "recto-tour-invite-title" } });
		if (this.options.title) card.createDiv({ cls: "recto-tour-body recto-tour-invite-paper", text: __recto_ui_i18n.rectoUiText("tour.invite.paper", { title: this.options.title }) });
		const foot = card.createDiv({ cls: "recto-tour-foot" });
		const later = foot.createEl("button", { text: __recto_ui_i18n.rectoUiText("tour.invite.later"), attr: { type: "button" } });
		later.addEventListener("click", () => this.close());
		const go = foot.createEl("button", { cls: "mod-cta", text: __recto_ui_i18n.rectoUiText("tour.invite.go"), attr: { type: "button" } });
		go.addEventListener("click", () => { this.close(); if (typeof this.options.onGo === "function") void this.options.onGo(); });
		this.place();
		const resize = () => this.place();
		this.win.addEventListener("resize", resize);
		this.cleanups.push(() => this.win.removeEventListener("resize", resize));
		// 弹窗（设置、账号面板……）开着时整张收起，关掉再出来；状态栏挪动（侧栏开合）跟着重新落位。
		if (typeof this.win.MutationObserver === "function") {
			const modals = new this.win.MutationObserver(() => this.place());
			modals.observe(this.doc.body, { childList: true });
			this.cleanups.push(() => modals.disconnect());
		}
	}

	// 贴着状态栏里的任务进度（看不见就贴窗口右下角），右边对齐、往上留一道缝。
	place() {
		if (!this.hostEl) return;
		this.hostEl.toggleClass("is-suspended", !!this.doc.querySelector(".modal-container"));
		const card = this.cardEl;
		const width = this.win.innerWidth, height = this.win.innerHeight;
		const status = this.doc.querySelector('[data-rc-tour="task-status"]');
		const anchor = status && status.isConnected && status.getBoundingClientRect().width > 0 ? status.getBoundingClientRect() : null;
		const bar = this.doc.querySelector(".status-bar");
		const floor = anchor ? anchor.top : bar && bar.getBoundingClientRect().height > 0 ? bar.getBoundingClientRect().top : height;
		const right = anchor ? anchor.right : width - RECTO_TOUR_EDGE;
		const left = Math.max(RECTO_TOUR_EDGE, Math.min(right - card.offsetWidth, width - card.offsetWidth - RECTO_TOUR_EDGE));
		const top = Math.max(RECTO_TOUR_EDGE, floor - card.offsetHeight - RECTO_TOUR_CARD_GAP);
		card.style.transform = `translate(${Math.round(left)}px, ${Math.round(top)}px)`;
	}

	close() {
		if (!this.hostEl) return;
		for (const cleanup of this.cleanups.splice(0)) cleanup();
		this.hostEl.remove();
		this.hostEl = null;
		if (typeof this.options.onClose === "function") this.options.onClose();
	}
}

Object.defineProperty(module.exports, "RECTO_TOUR_DEBUG_MARKER", {
	enumerable: true,
	configurable: true,
	get() { return RECTO_TOUR_DEBUG_MARKER; },
});
Object.defineProperty(module.exports, "RECTO_TOUR_HOLE_PADDING", {
	enumerable: true,
	configurable: true,
	get() { return RECTO_TOUR_HOLE_PADDING; },
});
Object.defineProperty(module.exports, "RECTO_TOUR_HOLE_RADIUS", {
	enumerable: true,
	configurable: true,
	get() { return RECTO_TOUR_HOLE_RADIUS; },
});
Object.defineProperty(module.exports, "RECTO_TOUR_CARD_GAP", {
	enumerable: true,
	configurable: true,
	get() { return RECTO_TOUR_CARD_GAP; },
});
Object.defineProperty(module.exports, "RECTO_TOUR_EDGE", {
	enumerable: true,
	configurable: true,
	get() { return RECTO_TOUR_EDGE; },
});
Object.defineProperty(module.exports, "RECTO_TOUR_HOLE_MS", {
	enumerable: true,
	configurable: true,
	get() { return RECTO_TOUR_HOLE_MS; },
});
Object.defineProperty(module.exports, "RECTO_SAMPLE_PAPER_INPUT", {
	enumerable: true,
	configurable: true,
	get() { return RECTO_SAMPLE_PAPER_INPUT; },
});
Object.defineProperty(module.exports, "RECTO_TOUR_CANCELLED", {
	enumerable: true,
	configurable: true,
	get() { return RECTO_TOUR_CANCELLED; },
});
Object.defineProperty(module.exports, "HUB_TOUR_STEPS", {
	enumerable: true,
	configurable: true,
	get() { return HUB_TOUR_STEPS; },
});
Object.defineProperty(module.exports, "RECTO_TOUR_GLOBAL_TARGETS", {
	enumerable: true,
	configurable: true,
	get() { return RECTO_TOUR_GLOBAL_TARGETS; },
});
Object.defineProperty(module.exports, "resolveRectoTourChapterProgress", {
	enumerable: true,
	configurable: true,
	get() { return resolveRectoTourChapterProgress; },
});
Object.defineProperty(module.exports, "resolveHubTourActions", {
	enumerable: true,
	configurable: true,
	get() { return resolveHubTourActions; },
});
Object.defineProperty(module.exports, "resolveHubPlacement", {
	enumerable: true,
	configurable: true,
	get() { return resolveHubPlacement; },
});
Object.defineProperty(module.exports, "easeRectoTour", {
	enumerable: true,
	configurable: true,
	get() { return easeRectoTour; },
});
Object.defineProperty(module.exports, "interpolateRectoTourRect", {
	enumerable: true,
	configurable: true,
	get() { return interpolateRectoTourRect; },
});
Object.defineProperty(module.exports, "padRectoTourRect", {
	enumerable: true,
	configurable: true,
	get() { return padRectoTourRect; },
});
Object.defineProperty(module.exports, "buildRectoTourMaskPath", {
	enumerable: true,
	configurable: true,
	get() { return buildRectoTourMaskPath; },
});
Object.defineProperty(module.exports, "placeRectoTourCard", {
	enumerable: true,
	configurable: true,
	get() { return placeRectoTourCard; },
});
Object.defineProperty(module.exports, "shiftRectoTourCardPast", {
	enumerable: true,
	configurable: true,
	get() { return shiftRectoTourCardPast; },
});
Object.defineProperty(module.exports, "createRectoTourRandom", {
	enumerable: true,
	configurable: true,
	get() { return createRectoTourRandom; },
});
Object.defineProperty(module.exports, "buildRectoTourScribblePath", {
	enumerable: true,
	configurable: true,
	get() { return buildRectoTourScribblePath; },
});
Object.defineProperty(module.exports, "HUB_TOUR_MENU_ITEMS", {
	enumerable: true,
	configurable: true,
	get() { return HUB_TOUR_MENU_ITEMS; },
});
Object.defineProperty(module.exports, "RectoHubTour", {
	enumerable: true,
	configurable: true,
	get() { return RectoHubTour; },
});
Object.defineProperty(module.exports, "RECTO_TOUR_START_STEPS", {
	enumerable: true,
	configurable: true,
	get() { return RECTO_TOUR_START_STEPS; },
});
Object.defineProperty(module.exports, "RECTO_TOUR_STAGGER_MS", {
	enumerable: true,
	configurable: true,
	get() { return RECTO_TOUR_STAGGER_MS; },
});
Object.defineProperty(module.exports, "RECTO_TOUR_TYPE_MS", {
	enumerable: true,
	configurable: true,
	get() { return RECTO_TOUR_TYPE_MS; },
});
Object.defineProperty(module.exports, "RECTO_TOUR_SLOW_IMPORT_MS", {
	enumerable: true,
	configurable: true,
	get() { return RECTO_TOUR_SLOW_IMPORT_MS; },
});
Object.defineProperty(module.exports, "RECTO_TOUR_FEATURES", {
	enumerable: true,
	configurable: true,
	get() { return RECTO_TOUR_FEATURES; },
});
Object.defineProperty(module.exports, "planRectoTourSteps", {
	enumerable: true,
	configurable: true,
	get() { return planRectoTourSteps; },
});
Object.defineProperty(module.exports, "summarizeZoteroLibraryCounts", {
	enumerable: true,
	configurable: true,
	get() { return summarizeZoteroLibraryCounts; },
});
Object.defineProperty(module.exports, "describeRectoTourAdding", {
	enumerable: true,
	configurable: true,
	get() { return describeRectoTourAdding; },
});
Object.defineProperty(module.exports, "resolveRectoTourAddingOutcome", {
	enumerable: true,
	configurable: true,
	get() { return resolveRectoTourAddingOutcome; },
});
Object.defineProperty(module.exports, "buildRectoTourUnderlinePath", {
	enumerable: true,
	configurable: true,
	get() { return buildRectoTourUnderlinePath; },
});
Object.defineProperty(module.exports, "RectoTourOpening", {
	enumerable: true,
	configurable: true,
	get() { return RectoTourOpening; },
});
Object.defineProperty(module.exports, "RECTO_TOUR_CONVERT_STEPS", {
	enumerable: true,
	configurable: true,
	get() { return RECTO_TOUR_CONVERT_STEPS; },
});
Object.defineProperty(module.exports, "planRectoConvertSteps", {
	enumerable: true,
	configurable: true,
	get() { return planRectoConvertSteps; },
});
Object.defineProperty(module.exports, "resolveRectoConvertProgress", {
	enumerable: true,
	configurable: true,
	get() { return resolveRectoConvertProgress; },
});
Object.defineProperty(module.exports, "RectoTourConvertScene", {
	enumerable: true,
	configurable: true,
	get() { return RectoTourConvertScene; },
});
Object.defineProperty(module.exports, "RECTO_TOUR_READING_STEPS", {
	enumerable: true,
	configurable: true,
	get() { return RECTO_TOUR_READING_STEPS; },
});
Object.defineProperty(module.exports, "planRectoReadingSteps", {
	enumerable: true,
	configurable: true,
	get() { return planRectoReadingSteps; },
});
Object.defineProperty(module.exports, "resolveRectoReadingTourTrigger", {
	enumerable: true,
	configurable: true,
	get() { return resolveRectoReadingTourTrigger; },
});
Object.defineProperty(module.exports, "resolveRectoReadingNavCardSide", {
	enumerable: true,
	configurable: true,
	get() { return resolveRectoReadingNavCardSide; },
});
Object.defineProperty(module.exports, "RectoTourReadingScene", {
	enumerable: true,
	configurable: true,
	get() { return RectoTourReadingScene; },
});
Object.defineProperty(module.exports, "RectoReadingInvite", {
	enumerable: true,
	configurable: true,
	get() { return RectoReadingInvite; },
});