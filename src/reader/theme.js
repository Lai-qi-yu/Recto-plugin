"use strict";

// Reader themes, width, line-height, and font presets

// Extracted from main.js lines 3520-3627.

const __recto_settings_defaults = require("../settings/defaults.js");
const __recto_ui_i18n = require("../ui/i18n.js");

const READER_THEME_CLASS = "recto-reader";

// 主题键会写进 data.json 并作为 [data-rc-theme] 落到 DOM 上；T82-D 把默认主题从 `claude`
// 改名为 `warm`（对外「Recto 暖纸」），旧值在 loadPluginData 里一次性迁移，见 normalizeReaderTheme。
const READER_THEMES = {
	off: { label: "关闭" },
	warm: { label: "Recto 暖纸" },
	latex: { label: "LaTeX 学术" },
	wenkai: { label: "文楷护眼" },
	night: { label: "暗色夜读" },
};

const LEGACY_READER_THEME_KEYS = { claude: "warm" };

function normalizeReaderTheme(value) {
	const key = String(value || "").trim();
	const migrated = LEGACY_READER_THEME_KEYS[key] || key;
	return READER_THEMES[migrated] ? migrated : __recto_settings_defaults.DEFAULT_SETTINGS.readerTheme;
}

// 「主题有没有在生效」在三处要用同一个判据：设置页要不要渲染排版项、预览框要不要挂阅读层、
// 预览下方那行说明写什么。分开写三份的下场就是 T82-D 那个「说明还在、预览没了」的空白区。
function isReaderThemeActive(settings) {
	const theme = settings && settings.readerTheme;
	return !!(theme && theme !== "off" && READER_THEMES[theme]);
}

const READER_WIDTH_PRESETS = [
	{ value: 640, label: "窄" },
	{ value: 700, label: "较窄" },
	{ value: 760, label: "标准" },
	{ value: 840, label: "较宽" },
	{ value: 920, label: "宽" },
];

const READER_LINE_HEIGHT_PRESETS = [
	{ value: 1.5, label: "紧凑" },
	{ value: 1.65, label: "较紧" },
	{ value: 1.75, label: "标准" },
	{ value: 1.9, label: "宽松" },
	{ value: 2.05, label: "疏朗" },
];

const READER_FONT_SCALE_PRESETS = [
	{ value: 0.9, label: "小" },
	{ value: 0.95, label: "较小" },
	{ value: 1, label: "标准" },
	{ value: 1.1, label: "较大" },
	{ value: 1.2, label: "大" },
];

function getReaderViewState(filePath, settings) {
	const inactive = { active: false, theme: null, lang: null };
	if (!settings) return inactive;
	const theme = settings.readerTheme;
	if (!theme || theme === "off" || !READER_THEMES[theme]) return inactive;
	const path = String(filePath || "");
	if (!path.toLowerCase().endsWith(".md")) return inactive;
	if (settings.readerScope !== "vault") {
		const base = String(settings.baseFolder || "").replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
		if (!base || !path.startsWith(`${base}/`)) return inactive;
	}
	const name = path.split("/").pop() || "";
	let lang = null;
	if (/^en-/i.test(name)) lang = "en";
	else if (/^(ch|br|note)-/i.test(name)) lang = "zh";
	return { active: true, theme, lang };
}

function getReaderWidthPx(settings) {
	const raw = Number(settings && settings.readerWidthPx);
	const value = Number.isFinite(raw) && raw > 0 ? Math.round(raw) : __recto_settings_defaults.DEFAULT_SETTINGS.readerWidthPx;
	return Math.min(1080, Math.max(600, value));
}

function getReaderLineHeight(settings) {
	const raw = Number(settings && settings.readerLineHeight);
	const value = Number.isFinite(raw) && raw > 0 ? raw : __recto_settings_defaults.DEFAULT_SETTINGS.readerLineHeight;
	return Math.min(2.2, Math.max(1.3, value));
}

function getReaderFontScale(settings) {
	const raw = Number(settings && settings.readerFontScale);
	const value = Number.isFinite(raw) && raw > 0 ? raw : __recto_settings_defaults.DEFAULT_SETTINGS.readerFontScale;
	return Math.min(1.3, Math.max(0.85, value));
}

// 设置页那个预览框只有真实正文的一半宽，直接把 640–920px 的栏宽塞进去会五档全部撑满、
// 看着一模一样（用户反馈：改栏宽预览没反应）。改成按比例缩放：最宽的一档铺满预览框，
// 其余按同一比例收窄，预览表达的是「相对宽窄」，绝对像素值由下面那行说明文字给出。
const READER_PREVIEW_REFERENCE_WIDTH_PX = 920;

function getReaderPreviewMeasure(settings) {
	const ratio = getReaderWidthPx(settings) / READER_PREVIEW_REFERENCE_WIDTH_PX;
	return `${Math.round(Math.min(1, Math.max(0.4, ratio)) * 100)}%`;
}

function describeReaderPreviewNote(settings) {
	if (!isReaderThemeActive(settings)) return __recto_ui_i18n.rectoUiText("settings.readerPreviewOff");
	const width = getReaderWidthPx(settings);
	const lineHeight = getReaderLineHeight(settings);
	const fontScale = getReaderFontScale(settings);
	return __recto_ui_i18n.rectoUiText("settings.readerPreviewCurrent", { width, lineHeight, fontScale: fontScale.toFixed(2).replace(/\.?0+$/, "") });
}

Object.defineProperty(module.exports, "READER_THEME_CLASS", {
	enumerable: true,
	configurable: true,
	get() { return READER_THEME_CLASS; },
});
Object.defineProperty(module.exports, "READER_THEMES", {
	enumerable: true,
	configurable: true,
	get() { return READER_THEMES; },
});
Object.defineProperty(module.exports, "LEGACY_READER_THEME_KEYS", {
	enumerable: true,
	configurable: true,
	get() { return LEGACY_READER_THEME_KEYS; },
});
Object.defineProperty(module.exports, "normalizeReaderTheme", {
	enumerable: true,
	configurable: true,
	get() { return normalizeReaderTheme; },
});
Object.defineProperty(module.exports, "isReaderThemeActive", {
	enumerable: true,
	configurable: true,
	get() { return isReaderThemeActive; },
});
Object.defineProperty(module.exports, "READER_WIDTH_PRESETS", {
	enumerable: true,
	configurable: true,
	get() { return READER_WIDTH_PRESETS; },
});
Object.defineProperty(module.exports, "READER_LINE_HEIGHT_PRESETS", {
	enumerable: true,
	configurable: true,
	get() { return READER_LINE_HEIGHT_PRESETS; },
});
Object.defineProperty(module.exports, "READER_FONT_SCALE_PRESETS", {
	enumerable: true,
	configurable: true,
	get() { return READER_FONT_SCALE_PRESETS; },
});
Object.defineProperty(module.exports, "getReaderViewState", {
	enumerable: true,
	configurable: true,
	get() { return getReaderViewState; },
});
Object.defineProperty(module.exports, "getReaderWidthPx", {
	enumerable: true,
	configurable: true,
	get() { return getReaderWidthPx; },
});
Object.defineProperty(module.exports, "getReaderLineHeight", {
	enumerable: true,
	configurable: true,
	get() { return getReaderLineHeight; },
});
Object.defineProperty(module.exports, "getReaderFontScale", {
	enumerable: true,
	configurable: true,
	get() { return getReaderFontScale; },
});
Object.defineProperty(module.exports, "READER_PREVIEW_REFERENCE_WIDTH_PX", {
	enumerable: true,
	configurable: true,
	get() { return READER_PREVIEW_REFERENCE_WIDTH_PX; },
});
Object.defineProperty(module.exports, "getReaderPreviewMeasure", {
	enumerable: true,
	configurable: true,
	get() { return getReaderPreviewMeasure; },
});
Object.defineProperty(module.exports, "describeReaderPreviewNote", {
	enumerable: true,
	configurable: true,
	get() { return describeReaderPreviewNote; },
});