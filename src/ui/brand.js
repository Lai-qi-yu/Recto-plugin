"use strict";

// Brand metadata, icons, and ribbon definitions

// Extracted from main.js lines 4242-4390.

const __recto_runtime = require("../runtime.js");

// Recto 标识（T69 方案 B「对页」）：左页实、右页虚＝原文与译文并置。
// Obsidian 的 addIcon 要求 100×100 视野的内联内容；同一份图形也用作 Hub 的 wordmark。
const RECTO_BRAND_NAME = "Recto";
// T85-E：公开联系方式。任务交付前由产品方给出真实 QQ，绝不从用户邮箱或后台列表猜测。
const RECTO_SUPPORT_QQ = "3127199431";
const RECTO_ICON_ID = "recto-mark";
const RECTO_ICON_SVG = [
	'<rect x="12.5" y="16.7" width="33.3" height="66.6" rx="5" fill="currentColor"/>',
	'<rect x="54.2" y="16.7" width="33.3" height="66.6" rx="5" fill="none" stroke="currentColor" stroke-width="7"/>',
].join("");
const RECTO_MARK_MARKUP = `<svg viewBox="0 0 100 100" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">${RECTO_ICON_SVG}</svg>`;

// Chrome 图标统一走 Obsidian 内置 Lucide（T82-C）：一处入口，将来换图标集只改这里。
// setIcon 会把宿主元素内容换成对应 SVG（stroke=currentColor，颜色随宿主样式）。
function setChromeIcon(el, name) {
	if (HUB_READING_ICON_PATHS[name] && el.ownerDocument) {
		el.replaceChildren();
		const svg = el.ownerDocument.createElementNS("http://www.w3.org/2000/svg", "svg");
		for (const [key, value] of Object.entries({ viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", "stroke-width": "1.7", "stroke-linecap": "round", "stroke-linejoin": "round", "aria-hidden": "true" })) svg.setAttribute(key, value);
		for (const d of HUB_READING_ICON_PATHS[name]) {
			const path = el.ownerDocument.createElementNS("http://www.w3.org/2000/svg", "path");
			path.setAttribute("d", d);
			svg.appendChild(path);
		}
		el.appendChild(svg);
		return;
	}
	if (typeof __recto_runtime.obsidian.setIcon === "function") __recto_runtime.obsidian.setIcon(el, name);
}

// T88-B: authored geometry, shared by the primary action, menu and icon row.
const HUB_READING_ICON_PATHS = {
	folder: ["M20 20H4a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h5l2 2h9a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2Z"],
	"folder-open": ["M2 13V6a2 2 0 0 1 2-2h5l2 2h7a2 2 0 0 1 2 2v3", "m6 14 1.5-3h11.8a2 2 0 0 1 1.7 2.9l-2.6 5.1a2 2 0 0 1-1.8 1H4a2 2 0 0 1-1.8-2.9L4 13.5"],
	"chevron-right": ["m9 6 6 6-6 6"],
	"recto-source": ["M6 5V3h12v2M12 3v14M9 17h6M7 21h10"],
	"recto-pdf": ["M5 2h9l5 5v15H5zM14 2v5h5", "M9.5 18v-8h3a2.25 2.25 0 0 1 0 4.5h-3"],
	"recto-pdf-compare": ["M2 4h8v16H2zM4.5 10h3M4.5 14h3", "M14 4h4l4 4v12h-8zM18 4v4h4"],
};
// T109：左栏分类的文件夹画成两块——后板与前盖，展开时前盖向前倒下（CSS 对 `d` 做过渡，
// styles.css 里同一组路径必须与这里逐字一致，tests/hub-view.test.js 守着）。有子分类的文件夹
// 收起时主体缩到右上、左下垫一层，表示「里面还有」；展开时垫层并入、主体回到全尺寸。
// 路径属性也按状态写一遍：不支持 CSS `d` 的内核（iOS WebKit）直接换形，只是没有过渡。
const HUB_NAV_FOLDER_ART = {
	closed: {
		back: "M2 10 L2 6 Q2 4 4 4 L9 4 L11 6 L20 6 Q22 6 22 8 L22 10",
		front: "M2 10 L22 10 L22 18 Q22 20 20 20 L4 20 Q2 20 2 18 Z",
	},
	open: {
		back: "M2 13.5 L2 6 Q2 4 4 4 L9 4 L11 6 L18 6 Q20 6 20 8 L20 11",
		front: "M6.4 11 L21.6 11 L18.9 18.8 Q18.5 20 17.2 20 L4 20 Q2.4 20 2.9 18.7 Z",
	},
	stack: "M2.5 8 L2.5 19 Q2.5 21 4.5 21 L17 21",
};

function buildHubNavFolderArt(host, { stacked = false, expanded = false } = {}) {
	const doc = host.ownerDocument;
	const ns = "http://www.w3.org/2000/svg";
	const svg = doc.createElementNS(ns, "svg");
	for (const [key, value] of Object.entries({ class: `recto-hub-folder-art${stacked ? " is-stacked" : ""}`, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", "stroke-width": "1.7", "stroke-linecap": "round", "stroke-linejoin": "round", "aria-hidden": "true" })) svg.setAttribute(key, value);
	if (stacked) {
		const stack = doc.createElementNS(ns, "path");
		stack.setAttribute("class", "recto-hub-folder-stack");
		stack.setAttribute("d", HUB_NAV_FOLDER_ART.stack);
		svg.appendChild(stack);
	}
	const body = doc.createElementNS(ns, "g");
	body.setAttribute("class", "recto-hub-folder-body");
	for (const part of ["back", "front"]) {
		const path = doc.createElementNS(ns, "path");
		path.setAttribute("class", `recto-hub-folder-${part}`);
		body.appendChild(path);
	}
	svg.appendChild(body);
	host.appendChild(svg);
	syncHubNavFolderArt(host, expanded);
	return svg;
}

function syncHubNavFolderArt(host, expanded) {
	if (!host || typeof host.querySelector !== "function") return;
	const shape = HUB_NAV_FOLDER_ART[expanded ? "open" : "closed"];
	for (const part of ["back", "front"]) {
		const path = host.querySelector(`.recto-hub-folder-${part}`);
		if (path) path.setAttribute("d", shape[part]);
	}
}

const HUB_READ_ACTIONS = ["source", "translation", "pdf"];
const HUB_READ_ICONS = { source: "recto-source", translation: "languages", pdf: "recto-pdf" };
function resolveHubReadActions(entry, preference) {
	const available = HUB_READ_ACTIONS.filter(action => !!entry[`${action}Path`]);
	const primary = available.includes(preference) ? preference
		: ["translation", "source", "pdf"].find(action => available.includes(action)) || null;
	return { primary, available, secondary: available.filter(action => action !== primary) };
}

// T126：Hub 论文拖进 Canvas / 笔记时每篇带哪个文件——跟「阅读 ▾」的偏好走，没有就同样按 译文→原文→PDF 降级；
// 三种都没有的（待补 PDF 的占位记录）计入 missing，不拖。
function resolveHubDragPaths(entries, preference) {
	const paths = [];
	let missing = 0;
	for (const entry of entries || []) {
		const action = entry ? resolveHubReadActions(entry, preference).primary : null;
		const path = action ? entry[`${action}Path`] : "";
		if (!path) missing++;
		else if (!paths.includes(path)) paths.push(path);
	}
	return { paths, missing };
}

// T126：详情栏按钮能拖出对应文件（由 hub-view 的 handleDetailDragStart 统一接）；没有路径就收回可拖。
function markHubDragFile(element, path) {
	element.draggable = !!path;
	if (path) element.dataset.hubDragPath = path;
	else delete element.dataset.hubDragPath;
}

// 浏览器登录回跳的深链动作：obsidian://recto-auth?handoff=<公开 id>。
// 转换失败日志：写在 vault 根上，所以必须能认出「这一份是我们自己写的」——
// 标记用 Obsidian 的注释语法，阅读视图里不显示，也不会被当成正文内容。
const RECTO_CONVERT_LOG_BASENAME = "recto-convert-log";
const RECTO_CONVERT_LOG_MARKER = "%% recto-convert-log %%";

const RECTO_AUTH_PROTOCOL_ACTION = "recto-auth";
const BROWSER_LOGIN_POLL_INTERVAL_MS = 2000;
// 与后端交接单的 10 分钟有效期对齐；到点停表，交回手动「已在浏览器登录」。
const BROWSER_LOGIN_POLL_MAX_ATTEMPTS = 300;
// 下单后刷额度：不轮询订单（认领密钥在网页 fragment 里，插件从不持有）。
// 只反复读 /api/v1/me——和「关掉面板再打开」是同一条取数链路，只是不用人去关。
const CHECKOUT_BILLING_POLL_INTERVAL_MS = 3000;
const CHECKOUT_BILLING_POLL_MAX_ATTEMPTS = 200;
const BROWSER_LOGIN_STATUS_NOTES = {
	pending: "account.loginNotFinished",
	expired: "account.loginTimeout",
	consumed: "account.loginConsumed",
	idle: "account.loginIdle",
};

const RIBBON_BUTTONS = [
	{ key: "hub", name: "Recto 论文库", icon: RECTO_ICON_ID, action: "activateRectoHub" },
	{ key: "addPapers", name: "添加论文", icon: "book-plus", action: "openPaperIntakeQuickAdd" },
	{ key: "dualPane", name: "对照阅读：原文/译文双栏", icon: "columns-2", action: "toggleRectoDualPane" },
	{ key: "pdfCompare", name: "PDF 对照阅读", icon: "recto-pdf-compare", action: "toggleRectoPdfCompare" },
	{ key: "externalPdf", name: "转换库外 PDF", icon: "file-plus", action: "convertExternalPdfsFromCommand" },
];

Object.defineProperty(module.exports, "RECTO_BRAND_NAME", {
	enumerable: true,
	configurable: true,
	get() { return RECTO_BRAND_NAME; },
});
Object.defineProperty(module.exports, "RECTO_SUPPORT_QQ", {
	enumerable: true,
	configurable: true,
	get() { return RECTO_SUPPORT_QQ; },
});
Object.defineProperty(module.exports, "RECTO_ICON_ID", {
	enumerable: true,
	configurable: true,
	get() { return RECTO_ICON_ID; },
});
Object.defineProperty(module.exports, "RECTO_ICON_SVG", {
	enumerable: true,
	configurable: true,
	get() { return RECTO_ICON_SVG; },
});
Object.defineProperty(module.exports, "RECTO_MARK_MARKUP", {
	enumerable: true,
	configurable: true,
	get() { return RECTO_MARK_MARKUP; },
});
Object.defineProperty(module.exports, "setChromeIcon", {
	enumerable: true,
	configurable: true,
	get() { return setChromeIcon; },
});
Object.defineProperty(module.exports, "HUB_READING_ICON_PATHS", {
	enumerable: true,
	configurable: true,
	get() { return HUB_READING_ICON_PATHS; },
});
Object.defineProperty(module.exports, "HUB_NAV_FOLDER_ART", {
	enumerable: true,
	configurable: true,
	get() { return HUB_NAV_FOLDER_ART; },
});
Object.defineProperty(module.exports, "buildHubNavFolderArt", {
	enumerable: true,
	configurable: true,
	get() { return buildHubNavFolderArt; },
});
Object.defineProperty(module.exports, "syncHubNavFolderArt", {
	enumerable: true,
	configurable: true,
	get() { return syncHubNavFolderArt; },
});
Object.defineProperty(module.exports, "HUB_READ_ACTIONS", {
	enumerable: true,
	configurable: true,
	get() { return HUB_READ_ACTIONS; },
});
Object.defineProperty(module.exports, "HUB_READ_ICONS", {
	enumerable: true,
	configurable: true,
	get() { return HUB_READ_ICONS; },
});
Object.defineProperty(module.exports, "resolveHubReadActions", {
	enumerable: true,
	configurable: true,
	get() { return resolveHubReadActions; },
});
Object.defineProperty(module.exports, "resolveHubDragPaths", {
	enumerable: true,
	configurable: true,
	get() { return resolveHubDragPaths; },
});
Object.defineProperty(module.exports, "markHubDragFile", {
	enumerable: true,
	configurable: true,
	get() { return markHubDragFile; },
});
Object.defineProperty(module.exports, "RECTO_CONVERT_LOG_BASENAME", {
	enumerable: true,
	configurable: true,
	get() { return RECTO_CONVERT_LOG_BASENAME; },
});
Object.defineProperty(module.exports, "RECTO_CONVERT_LOG_MARKER", {
	enumerable: true,
	configurable: true,
	get() { return RECTO_CONVERT_LOG_MARKER; },
});
Object.defineProperty(module.exports, "RECTO_AUTH_PROTOCOL_ACTION", {
	enumerable: true,
	configurable: true,
	get() { return RECTO_AUTH_PROTOCOL_ACTION; },
});
Object.defineProperty(module.exports, "BROWSER_LOGIN_POLL_INTERVAL_MS", {
	enumerable: true,
	configurable: true,
	get() { return BROWSER_LOGIN_POLL_INTERVAL_MS; },
});
Object.defineProperty(module.exports, "BROWSER_LOGIN_POLL_MAX_ATTEMPTS", {
	enumerable: true,
	configurable: true,
	get() { return BROWSER_LOGIN_POLL_MAX_ATTEMPTS; },
});
Object.defineProperty(module.exports, "CHECKOUT_BILLING_POLL_INTERVAL_MS", {
	enumerable: true,
	configurable: true,
	get() { return CHECKOUT_BILLING_POLL_INTERVAL_MS; },
});
Object.defineProperty(module.exports, "CHECKOUT_BILLING_POLL_MAX_ATTEMPTS", {
	enumerable: true,
	configurable: true,
	get() { return CHECKOUT_BILLING_POLL_MAX_ATTEMPTS; },
});
Object.defineProperty(module.exports, "BROWSER_LOGIN_STATUS_NOTES", {
	enumerable: true,
	configurable: true,
	get() { return BROWSER_LOGIN_STATUS_NOTES; },
});
Object.defineProperty(module.exports, "RIBBON_BUTTONS", {
	enumerable: true,
	configurable: true,
	get() { return RIBBON_BUTTONS; },
});