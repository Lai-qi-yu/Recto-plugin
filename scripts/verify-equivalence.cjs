"use strict";

// Structural equivalence check between the bundled build and the original
// published main.js.
//
// The plugin gained new provider features after the source split, so the built
// bundle is allowed to contain a known, explicit set of additions (provider
// settings and provider methods). Everything the original bundle had must still
// be there, unchanged.
//
// Baseline resolution order:
//   1. RECTO_BASELINE_MAIN environment variable
//   2. %TEMP%/recto-main-original.js
//   3. git show HEAD:main.js (written to a temp file)
//
// Usage: node scripts/verify-equivalence.cjs [built-main.js] [--strict]
//
// --strict forbids any addition; use it against a Phase-1 build to prove the
// split itself changed nothing.

const fs = require("fs");
const os = require("os");
const path = require("path");
const assert = require("assert");
const { execFileSync } = require("child_process");
const { install } = require("./obsidian-stub.cjs");

const root = path.resolve(__dirname, "..");
const args = process.argv.slice(2).filter(arg => arg !== "--strict");
const STRICT = process.argv.includes("--strict");
const builtPath = path.resolve(args[0] || path.join(root, "main.js"));

// Additions made by the provider work. Anything else is a regression.
const ALLOWED_SETTING_KEYS = new Set([
	"conversionProvider", "mineruBaseUrl", "mineruApiKey", "mineruModelVersion", "mineruOcr",
	"mineruFormula", "mineruTable", "mineruLanguage", "mineruPollIntervalSeconds", "mineruTimeoutMinutes",
	"translationProvider", "translationBaseUrl", "translationEndpoint", "translationApiKey", "translationModel",
	"translationTargetMode", "translationTargetLanguage", "translationTemperature", "translationMaxCharsPerRequest",
]);
const ALLOWED_METHOD_NAMES = new Set([
	"usesLocalConversionProvider", "usesLocalTranslationProvider", "providerPlanForTasks",
	"translationUsesRectoCredits", "ensureProviderConfiguration", "resolveProviderTranslationTarget",
	"applyProviderTranslationTarget", "prepareMineruTaskStem", "runMineruConversionTask",
	"writeSynthesizedPaperSidecar", "runLocalTranslationTask", "runProviderTranslationPhase",
]);
const ALLOWED_MESSAGE_KEY = /^(?:settings\.(?:providers|providersDesc|conversionProvider|conversionProviderDesc|mineru[A-Za-z]*|translation[A-Za-z]*)|provider\.[a-z]+|providers\.[A-Za-z]+|batch\.localProvider)$/;

function resolveBaseline() {
	if (process.env.RECTO_BASELINE_MAIN) return path.resolve(process.env.RECTO_BASELINE_MAIN);
	const cached = path.join(os.tmpdir(), "recto-main-original.js");
	if (fs.existsSync(cached)) return cached;
	const target = path.join(os.tmpdir(), `recto-baseline-${process.pid}.js`);
	const text = execFileSync("git", ["show", "HEAD:main.js"], { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
	fs.writeFileSync(target, text);
	return target;
}

function load(file) {
	process.env.NODE_ENV = "test";
	const restore = install();
	try {
		delete require.cache[require.resolve(file)];
		const exported = require(file);
		return { exported, test: exported.__test, source: fs.readFileSync(file, "utf8") };
	} finally {
		restore();
	}
}

function isPlainObject(value) {
	return !!value && typeof value === "object" && !Array.isArray(value);
}

// The baseline value must be present and equal in the build. The build may
// contain extra keys only when allowExtra approves of them.
function compare(label, baselineValue, builtValue, seen = new Set(), allowExtra = () => false) {
	if (Object.is(baselineValue, builtValue)) return;
	if (typeof baselineValue !== typeof builtValue) {
		throw new assert.AssertionError({ message: `${label}: type ${typeof baselineValue} != ${typeof builtValue}` });
	}
	if (typeof baselineValue === "function") {
		if (baselineValue.name !== builtValue.name || baselineValue.length !== builtValue.length) {
			throw new assert.AssertionError({ message: `${label}: function ${baselineValue.name}/${baselineValue.length} != ${builtValue.name}/${builtValue.length}` });
		}
		return;
	}
	if (!baselineValue || !builtValue || typeof baselineValue !== "object") {
		throw new assert.AssertionError({ message: `${label}: ${String(baselineValue)} != ${String(builtValue)}` });
	}
	if (Array.isArray(baselineValue) !== Array.isArray(builtValue)) throw new assert.AssertionError({ message: `${label}: array mismatch` });
	if (seen.has(baselineValue)) return;
	seen.add(baselineValue);
	if (Array.isArray(baselineValue)) {
		if (baselineValue.length !== builtValue.length) throw new assert.AssertionError({ message: `${label}: length ${baselineValue.length} != ${builtValue.length}` });
		for (let i = 0; i < baselineValue.length; i++) compare(`${label}[${i}]`, baselineValue[i], builtValue[i], seen, allowExtra);
		return;
	}
	for (const key of Object.keys(baselineValue)) {
		if (!(key in builtValue)) throw new assert.AssertionError({ message: `${label}: missing key ${key}` });
		compare(`${label}.${key}`, baselineValue[key], builtValue[key], seen, allowExtra);
	}
	for (const key of Object.keys(builtValue)) {
		if (key in baselineValue) continue;
		if (allowExtra(key, label)) continue;
		throw new assert.AssertionError({ message: `${label}: unexpected key ${key}` });
	}
}

const baseline = load(resolveBaseline());
const built = load(builtPath);
const report = [];

assert.strictEqual(typeof built.exported, "function", "built export must be a class/function");
assert.strictEqual(built.exported.name, baseline.exported.name, "plugin class name changed");
assert.strictEqual(built.exported.name, "RectoPlugin", "plugin class must be named RectoPlugin");
report.push(`class export: ${built.exported.name}`);

const baselineProto = Object.getOwnPropertyDescriptors(baseline.exported.prototype);
const builtProto = Object.getOwnPropertyDescriptors(built.exported.prototype);
compare("prototype", baselineProto, builtProto, new Set(), key => !STRICT && ALLOWED_METHOD_NAMES.has(key));
const addedMethods = Object.keys(builtProto).filter(key => !(key in baselineProto));
report.push(`prototype members: ${Object.keys(builtProto).length} (baseline ${Object.keys(baselineProto).length}, added ${addedMethods.length})`);

assert.ok(baseline.test && built.test, "both builds must expose __test under NODE_ENV=test");
const baselineTest = baseline.test;
const builtTest = built.test;
const missingTests = Object.keys(baselineTest).filter(key => !(key in builtTest));
assert.deepStrictEqual(missingTests, [], "__test key set shrank");
for (const key of Object.keys(baselineTest)) {
	const value = baselineTest[key];
	if (typeof value === "function" || (value && typeof value === "object")) {
		compare(`__test.${key}`, value, builtTest[key], new Set(), (extraKey, label) =>
			!STRICT && (
				(label === "__test.DEFAULT_SETTINGS" || label.startsWith("__test.DEFAULT_SETTINGS."))
					? ALLOWED_SETTING_KEYS.has(extraKey)
					: label.startsWith("__test.RECTO_UI_MESSAGES.") && ALLOWED_MESSAGE_KEY.test(extraKey)
			));
	}
	else assert.strictEqual(builtTest[key], value, `__test.${key} changed`);
}
const addedTests = Object.keys(builtTest).filter(key => !(key in baselineTest));
assert.deepStrictEqual(addedTests, [], "__test gained unexpected keys");
report.push(`__test keys: ${Object.keys(builtTest).length}`);

compare("DEFAULT_SETTINGS", baselineTest.DEFAULT_SETTINGS, builtTest.DEFAULT_SETTINGS, new Set(),
	key => !STRICT && ALLOWED_SETTING_KEYS.has(key));
const addedSettings = Object.keys(builtTest.DEFAULT_SETTINGS).filter(key => !(key in baselineTest.DEFAULT_SETTINGS));
report.push(`DEFAULT_SETTINGS: baseline preserved, added ${addedSettings.length} provider keys`);

const sanitize = __ => __.sanitizeStem("A/B: C? D*E|F<G>H");
const doi = __ => __.normalizePaperIntakeDoi("https://doi.org/10.1000/XYZ.123.)");
const intake = __ => JSON.stringify(__.parsePaperIntakeInput("10.1000/xyz.123"));
const naming = __ => JSON.stringify(__.normalizePaperNamingSettings({ preset: "author-year-title", template: "{author} {year}" }));
const stems = __ => JSON.stringify(__.buildPaperStemCandidates({ zoteroTitle: "On Widgets", zoteroCreators: [{ firstName: "Ada", lastName: "Lovelace" }], zoteroDate: "1843" }, { preset: "author-year-title", template: "" }));
const hash = __ => __.documentContentHash("---\r\ntitle: x\r\n---\r\n\r\nBody\r\n");
const language = __ => JSON.stringify(__.normalizeDocumentLanguage("zh-Hans"));
const roles = __ => JSON.stringify([__.classifyRectoPaperFileRole("src-A.md"), __.classifyRectoPaperFileRole("ch-A.md"), __.classifyRectoPaperFileRole("A.pdf")]);
const parityCases = [["sanitizeStem", sanitize], ["normalizePaperIntakeDoi", doi], ["parsePaperIntakeInput", intake], ["normalizePaperNamingSettings", naming], ["buildPaperStemCandidates", stems], ["documentContentHash", hash], ["normalizeDocumentLanguage", language], ["classifyRectoPaperFileRole", roles]];
for (const [name, fn] of parityCases) {
	assert.strictEqual(builtTest[name] ? fn(builtTest) : fn(built), fn(baselineTest), `${name} output changed`);
}
report.push(`pure-function parity: ${parityCases.length} probes`);

const commandIds = source => [...source.matchAll(/addLocalizedCommand\("([^"]+)"/g)].map(match => match[1]).sort();
assert.deepStrictEqual(commandIds(built.source), commandIds(baseline.source), "localized command ids changed");
report.push(`command ids: ${commandIds(built.source).length}`);

for (const method of ["onload", "onunload", "registerRibbonButtons", "convertExternalPdfsFromCommand", "translateActiveMarkdownFromCommand"]) {
	assert.strictEqual(typeof built.exported.prototype[method], "function", `missing ${method}`);
}

console.log("equivalence ok");
for (const line of report) console.log(`  - ${line}`);
