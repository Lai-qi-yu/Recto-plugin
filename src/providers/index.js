"use strict";

// Provider selection, normalization, and validation for PDF conversion and translation.
//
// Recto cloud remains the default. A non-default provider is never used as a silent
// fallback: every entry point validates the selected provider first and shows a
// clear Notice when configuration is missing or invalid.

const CONVERSION_PROVIDERS = Object.freeze({ recto: "recto", mineru: "mineru" });
const TRANSLATION_PROVIDERS = Object.freeze({ recto: "recto", openai: "openai" });
const MINERU_MODELS = Object.freeze(["pipeline", "vlm"]);
const TRANSLATION_TARGET_MODES = Object.freeze(["document", "custom"]);
const DEFAULT_MINERU_BASE_URL = "https://mineru.net";
const DEFAULT_MINERU_MODEL = "vlm";
const DEFAULT_MINERU_LANGUAGE = "ch";
const DEFAULT_OPENAI_BASE_URL = "https://api.openai.com/v1";
const DEFAULT_OPENAI_MODEL = "gpt-4o-mini";

function clean(value) {
	return String(value == null ? "" : value).trim();
}

function normalizeConversionProvider(value) {
	const id = clean(value).toLowerCase();
	return Object.prototype.hasOwnProperty.call(CONVERSION_PROVIDERS, id) ? id : CONVERSION_PROVIDERS.recto;
}

function normalizeTranslationProvider(value) {
	const id = clean(value).toLowerCase();
	return Object.prototype.hasOwnProperty.call(TRANSLATION_PROVIDERS, id) ? id : TRANSLATION_PROVIDERS.recto;
}

function normalizeTranslationTargetMode(value) {
	const id = clean(value).toLowerCase();
	return TRANSLATION_TARGET_MODES.includes(id) ? id : "document";
}

function normalizeInteger(value, fallback, min, max) {
	const number = Math.trunc(Number(value));
	if (!Number.isFinite(number)) return fallback;
	return Math.min(max, Math.max(min, number));
}

function normalizeNumber(value, fallback, min, max) {
	const number = Number(value);
	if (!Number.isFinite(number)) return fallback;
	return Math.min(max, Math.max(min, number));
}

function normalizeHttpUrl(value, label) {
	const text = clean(value);
	if (!text) return { ok: false, error: `${label} is required.` };
	let url;
	try { url = new URL(text); }
	catch { return { ok: false, error: `${label} is not a valid URL.` }; }
	if (!["http:", "https:"].includes(url.protocol)) return { ok: false, error: `${label} must use http:// or https://.` };
	if (url.username || url.password) return { ok: false, error: `${label} must not contain credentials.` };
	return { ok: true, url, value: text.replace(/\/+$/, "") };
}

function normalizeMineruConfig(settings = {}) {
	const base = normalizeHttpUrl(settings.mineruBaseUrl || DEFAULT_MINERU_BASE_URL, "MinerU base URL");
	const model = clean(settings.mineruModelVersion).toLowerCase();
	const language = clean(settings.mineruLanguage) || DEFAULT_MINERU_LANGUAGE;
	return {
		baseUrl: base.ok ? base.value : "",
		baseUrlError: base.ok ? "" : base.error,
		apiKey: clean(settings.mineruApiKey),
		modelVersion: MINERU_MODELS.includes(model) ? model : DEFAULT_MINERU_MODEL,
		ocr: settings.mineruOcr === true,
		formula: settings.mineruFormula !== false,
		table: settings.mineruTable !== false,
		language,
		pollIntervalSeconds: normalizeInteger(settings.mineruPollIntervalSeconds, 5, 2, 120),
		timeoutMinutes: normalizeInteger(settings.mineruTimeoutMinutes, 30, 1, 180),
	};
}

function normalizeOpenAiConfig(settings = {}) {
	const endpoint = clean(settings.translationEndpoint);
	const base = normalizeHttpUrl(settings.translationBaseUrl || DEFAULT_OPENAI_BASE_URL, "Translation base URL");
	let requestUrl = "";
	let endpointError = "";
	if (endpoint) {
		const resolved = normalizeHttpUrl(endpoint, "Translation endpoint");
		if (resolved.ok) requestUrl = resolved.value;
		else endpointError = resolved.error;
	} else if (base.ok) {
		const root = base.value.replace(/\/+$/, "");
		requestUrl = /\/chat\/completions$/i.test(root) ? root
			: /\/v1$/i.test(root) ? `${root}/chat/completions`
				: `${root}/v1/chat/completions`;
	}
	return {
		baseUrl: base.ok ? base.value : "",
		baseUrlError: base.ok ? "" : base.error,
		endpoint: requestUrl,
		endpointError,
		apiKey: clean(settings.translationApiKey),
		model: clean(settings.translationModel) || DEFAULT_OPENAI_MODEL,
		targetMode: normalizeTranslationTargetMode(settings.translationTargetMode),
		customTarget: clean(settings.translationTargetLanguage),
		temperature: normalizeNumber(settings.translationTemperature, 0.2, 0, 2),
		maxCharsPerRequest: normalizeInteger(settings.translationMaxCharsPerRequest, 6000, 1000, 50000),
	};
}

function isLocalHostname(hostname) {
	return ["localhost", "127.0.0.1", "::1", "[::1]"].includes(String(hostname || "").toLowerCase());
}

function validateMineruConfig(settings = {}) {
	const config = normalizeMineruConfig(settings);
	const errors = [];
	if (config.baseUrlError) errors.push(config.baseUrlError);
	if (!config.apiKey) errors.push("MinerU API token is required.");
	if (!config.language) errors.push("MinerU document language is required.");
	return { ok: errors.length === 0, errors, config };
}

function validateOpenAiConfig(settings = {}) {
	const config = normalizeOpenAiConfig(settings);
	const errors = [];
	if (config.baseUrlError) errors.push(config.baseUrlError);
	if (config.endpointError) errors.push(config.endpointError);
	if (!config.endpoint) errors.push("Translation endpoint is required.");
	if (!config.model) errors.push("Translation model is required.");
	if (!config.apiKey) {
		let local = false;
		try { local = isLocalHostname(new URL(config.endpoint).hostname); } catch { local = false; }
		if (!local) errors.push("Translation API key is required (a key is optional only for localhost endpoints).");
	}
	if (config.targetMode === "custom" && !config.customTarget) errors.push("A custom target language is required when target mode is custom.");
	return { ok: errors.length === 0, errors, config };
}

function validateProviderSettings(settings = {}) {
	const conversionProvider = normalizeConversionProvider(settings.conversionProvider);
	const translationProvider = normalizeTranslationProvider(settings.translationProvider);
	const errors = [];
	let mineru = null;
	let openai = null;
	if (conversionProvider === CONVERSION_PROVIDERS.mineru) {
		const checked = validateMineruConfig(settings);
		mineru = checked.config;
		if (!checked.ok) errors.push(...checked.errors.map(error => `PDF conversion: ${error}`));
	}
	if (translationProvider === TRANSLATION_PROVIDERS.openai) {
		const checked = validateOpenAiConfig(settings);
		openai = checked.config;
		if (!checked.ok) errors.push(...checked.errors.map(error => `Translation: ${error}`));
	}
	return { ok: errors.length === 0, errors, conversionProvider, translationProvider, mineru, openai };
}

// Flat normalization of the persisted provider settings. Every value the
// plugin stores is written back through this so a hand-edited data.json can
// never put the plugin into a state it cannot recover from.
function normalizeProviderSettings(settings = {}) {
	const mineru = normalizeMineruConfig(settings);
	const openai = normalizeOpenAiConfig(settings);
	const model = String(mineru.modelVersion || "").toLowerCase();
	return {
		conversionProvider: normalizeConversionProvider(settings.conversionProvider),
		mineruBaseUrl: mineru.baseUrl || DEFAULT_MINERU_BASE_URL,
		mineruApiKey: mineru.apiKey,
		mineruModelVersion: MINERU_MODELS.includes(model) ? model : DEFAULT_MINERU_MODEL,
		mineruOcr: mineru.ocr,
		mineruFormula: mineru.formula,
		mineruTable: mineru.table,
		mineruLanguage: mineru.language || DEFAULT_MINERU_LANGUAGE,
		mineruPollIntervalSeconds: mineru.pollIntervalSeconds,
		mineruTimeoutMinutes: mineru.timeoutMinutes,
		translationProvider: normalizeTranslationProvider(settings.translationProvider),
		translationBaseUrl: openai.baseUrl || DEFAULT_OPENAI_BASE_URL,
		translationEndpoint: String(settings.translationEndpoint == null ? "" : settings.translationEndpoint).trim(),
		translationApiKey: openai.apiKey,
		translationModel: openai.model || DEFAULT_OPENAI_MODEL,
		translationTargetMode: openai.targetMode,
		translationTargetLanguage: openai.customTarget,
		translationTemperature: openai.temperature,
		translationMaxCharsPerRequest: openai.maxCharsPerRequest,
	};
}

// Whether a batch must run through the local provider runner instead of the
// Recto backend queue. Mixed batches cannot happen in current entry points:
// a conversion batch is all conversion tasks, a translation batch is all
// translateOnly tasks.
function resolveProviderPlan(settings = {}, tasks = []) {
	const conversionProvider = normalizeConversionProvider(settings.conversionProvider);
	const translationProvider = normalizeTranslationProvider(settings.translationProvider);
	const list = Array.isArray(tasks) ? tasks : [];
	const conversionTasks = list.filter(task => task && task.translateOnly !== true);
	const translationTasks = list.filter(task => task && task.translateOnly === true);
	const needsLocalConversion = conversionProvider === CONVERSION_PROVIDERS.mineru && conversionTasks.length > 0;
	const wantsTranslation = list.some(task => task && task.requestTranslation === true);
	const needsLocalTranslation = translationProvider === TRANSLATION_PROVIDERS.openai
		&& (translationTasks.length > 0 || wantsTranslation);
	const needsRectoTranslation = translationProvider === TRANSLATION_PROVIDERS.recto
		&& (translationTasks.length > 0 || wantsTranslation);
	const needsRectoCloud = conversionProvider === CONVERSION_PROVIDERS.recto && conversionTasks.length > 0;
	return {
		conversionProvider,
		translationProvider,
		needsLocalConversion,
		needsLocalTranslation,
		needsRectoTranslation,
		needsRectoCloud,
		usesLocalProvider: needsLocalConversion || needsLocalTranslation,
	};
}

module.exports = {
	CONVERSION_PROVIDERS,
	TRANSLATION_PROVIDERS,
	MINERU_MODELS,
	TRANSLATION_TARGET_MODES,
	DEFAULT_MINERU_BASE_URL,
	DEFAULT_MINERU_MODEL,
	DEFAULT_MINERU_LANGUAGE,
	DEFAULT_OPENAI_BASE_URL,
	DEFAULT_OPENAI_MODEL,
	clean,
	normalizeConversionProvider,
	normalizeTranslationProvider,
	normalizeTranslationTargetMode,
	normalizeMineruConfig,
	normalizeOpenAiConfig,
	validateMineruConfig,
	validateOpenAiConfig,
	validateProviderSettings,
	normalizeProviderSettings,
	resolveProviderPlan,
};
