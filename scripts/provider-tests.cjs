"use strict";

// Provider unit tests: settings normalization/validation, provider planning,
// the ZIP reader used for MinerU result archives, the MinerU batch flow (with
// the HTTP layer stubbed) and the OpenAI-compatible translation provider.
//
// Run with: node scripts/provider-tests.cjs

const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { install } = require("./obsidian-stub.cjs");

process.env.NODE_ENV = "test";
const restore = install();

function crc32(buffer) {
	let crc = 0xffffffff;
	for (const byte of buffer) {
		crc ^= byte;
		for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
	}
	return (crc ^ 0xffffffff) >>> 0;
}

// Minimal ZIP writer (stored entries only) so the reader can be tested without
// an external dependency.
function buildZip(entries) {
	const locals = [];
	const centrals = [];
	let offset = 0;
	for (const entry of entries) {
		const name = Buffer.from(entry.name, "utf8");
		const data = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(String(entry.data), "utf8");
		const crc = crc32(data);
		const local = Buffer.alloc(30);
		local.writeUInt32LE(0x04034b50, 0);
		local.writeUInt16LE(20, 4);
		local.writeUInt16LE(0, 6);
		local.writeUInt16LE(0, 8);
		local.writeUInt32LE(crc, 14);
		local.writeUInt32LE(data.length, 18);
		local.writeUInt32LE(data.length, 22);
		local.writeUInt16LE(name.length, 26);
		local.writeUInt16LE(0, 28);
		locals.push(local, name, data);
		const central = Buffer.alloc(46);
		central.writeUInt32LE(0x02014b50, 0);
		central.writeUInt16LE(20, 4);
		central.writeUInt16LE(20, 6);
		central.writeUInt16LE(0, 8);
		central.writeUInt16LE(0, 10);
		central.writeUInt32LE(crc, 16);
		central.writeUInt32LE(data.length, 20);
		central.writeUInt32LE(data.length, 24);
		central.writeUInt16LE(name.length, 28);
		central.writeUInt32LE(offset, 42);
		centrals.push(central, name);
		offset += local.length + name.length + data.length;
	}
	const localBlock = Buffer.concat(locals);
	const centralBlock = Buffer.concat(centrals);
	const eocd = Buffer.alloc(22);
	eocd.writeUInt32LE(0x06054b50, 0);
	eocd.writeUInt16LE(entries.length, 8);
	eocd.writeUInt16LE(entries.length, 10);
	eocd.writeUInt32LE(centralBlock.length, 12);
	eocd.writeUInt32LE(localBlock.length, 16);
	return Buffer.concat([localBlock, centralBlock, eocd]);
}

const results = [];
const pending = [];
function test(name, fn) {
	try {
		fn();
		results.push(`ok   ${name}`);
	} catch (error) {
		results.push(`FAIL ${name}: ${error && error.message ? error.message : error}`);
		process.exitCode = 1;
	}
}

// ── HTTP stubs (installed before the provider modules are loaded) ─────
const http = require("../src/providers/http.js");
const calls = [];
let archiveBuffer = null;

http.requestJson = async (url, options) => {
	calls.push({ kind: "json", url, options });
	if (url.includes("/api/v4/file-urls/batch")) {
		return {
			data: { code: 0, msg: "ok", data: { batch_id: "batch-1", file_urls: ["https://upload.example/put/1"] } },
			text: "", status: 200, headers: {},
		};
	}
	if (url.includes("/api/v4/extract-results/batch/")) {
		return {
			data: {
				code: 0, msg: "ok",
				data: { batch_id: "batch-1", extract_result: { file_name: "paper.pdf", state: "done", full_zip_url: "https://cdn.example/result.zip", err_msg: "" } },
			},
			text: "", status: 200, headers: {},
		};
	}
	const sent = JSON.parse(options.body);
	const items = sent.messages[1].content ? JSON.parse(sent.messages[1].content).items : [];
	const translations = items.map(item => ({ id: item.id, text: `[${item.text}]` }));
	return {
		data: { choices: [{ message: { content: JSON.stringify({ translations }) } }] },
		text: "", status: 200, headers: {},
	};
};

http.requestBuffer = async (url, options) => {
	calls.push({ kind: "buffer", url, options });
	if (String(url).includes("result.zip")) {
		return { status: 200, headers: {}, body: archiveBuffer || buildZip([{ name: "full.md", data: "# Title\n" }]) };
	}
	return { status: 200, headers: {}, body: Buffer.alloc(0) };
};

try {
	const providers = require("../src/providers/index.js");
	const zip = require("../src/providers/zip.js");
	const mineru = require("../src/providers/mineru.js");
	const openai = require("../src/providers/openai.js");
	const markdownModule = require("../src/document/markdown.js");
	const validation = require("../src/translation/validation.js");

	test("default provider settings stay on Recto cloud", () => {
		const normalized = providers.normalizeProviderSettings({});
		assert.strictEqual(normalized.conversionProvider, "recto");
		assert.strictEqual(normalized.translationProvider, "recto");
		assert.strictEqual(normalized.mineruBaseUrl, "https://mineru.net");
		assert.strictEqual(normalized.mineruModelVersion, "vlm");
		assert.strictEqual(normalized.translationBaseUrl, "https://api.openai.com/v1");
		assert.strictEqual(normalized.translationModel, "gpt-4o-mini");
		assert.strictEqual(normalized.translationTargetMode, "document");
	});

	test("default provider settings validate", () => {
		const checked = providers.validateProviderSettings({});
		assert.strictEqual(checked.ok, true, checked.errors.join(" "));
		assert.strictEqual(checked.conversionProvider, "recto");
		assert.strictEqual(checked.translationProvider, "recto");
	});

	test("MinerU without a token is rejected instead of falling back", () => {
		const checked = providers.validateProviderSettings({ conversionProvider: "mineru" });
		assert.strictEqual(checked.ok, false);
		assert.ok(checked.errors.some(error => /MinerU API token/.test(error)), checked.errors.join(" "));
	});

	test("MinerU with a token validates", () => {
		const checked = providers.validateProviderSettings({ conversionProvider: "mineru", mineruApiKey: "token" });
		assert.strictEqual(checked.ok, true, checked.errors.join(" "));
		assert.strictEqual(checked.mineru.baseUrl, "https://mineru.net");
	});

	test("OpenAI-compatible provider needs an endpoint and a key", () => {
		const missing = providers.validateProviderSettings({ translationProvider: "openai" });
		assert.strictEqual(missing.ok, false);
		assert.ok(missing.errors.some(error => /Translation API key/.test(error)), missing.errors.join(" "));
		const local = providers.validateProviderSettings({
			translationProvider: "openai", translationBaseUrl: "http://localhost:11434/v1",
		});
		assert.strictEqual(local.ok, true, local.errors.join(" "));
		assert.strictEqual(local.openai.endpoint, "http://localhost:11434/v1/chat/completions");
	});

	test("custom translation target is required in custom mode", () => {
		const checked = providers.validateProviderSettings({
			translationProvider: "openai", translationBaseUrl: "http://localhost:11434/v1", translationTargetMode: "custom",
		});
		assert.strictEqual(checked.ok, false);
		assert.ok(checked.errors.some(error => /custom target language/i.test(error)), checked.errors.join(" "));
	});

	test("provider plan follows the selected providers", () => {
		const conversion = providers.resolveProviderPlan({ conversionProvider: "mineru" }, [{ recordId: "a" }]);
		assert.strictEqual(conversion.needsLocalConversion, true);
		assert.strictEqual(conversion.needsRectoCloud, false);
		const translation = providers.resolveProviderPlan({ translationProvider: "openai" }, [{ recordId: "a", translateOnly: true }]);
		assert.strictEqual(translation.needsLocalTranslation, true);
		assert.strictEqual(translation.needsRectoTranslation, false);
		const mixed = providers.resolveProviderPlan({}, [{ recordId: "a", requestTranslation: true }]);
		assert.strictEqual(mixed.needsRectoCloud, true);
		assert.strictEqual(mixed.needsRectoTranslation, true);
	});

	test("zip reader extracts stored entries", () => {
		const archive = buildZip([
			{ name: "full.md", data: "# Title\n\nBody\n" },
			{ name: "images/a.png", data: Buffer.from([1, 2, 3, 4]) },
		]);
		const entries = zip.readZipEntries(archive);
		assert.deepStrictEqual(entries.map(entry => entry.name), ["full.md", "images/a.png"]);
		assert.strictEqual(zip.readZipEntryData(archive, entries[0]).toString("utf8"), "# Title\n\nBody\n");
		assert.deepStrictEqual([...zip.readZipEntryData(archive, entries[1])], [1, 2, 3, 4]);
	});

	test("zip reader rejects unsafe paths", () => {
		assert.throws(() => zip.normalizeEntryName("a/../../etc/passwd"), /Unsafe path/);
	});

	test("MinerU archive extraction keeps the Markdown and the images", () => {
		const archive = buildZip([
			{ name: "paper/full.md", data: "# Title\n\nBody\n" },
			{ name: "paper/images/a.png", data: Buffer.from([9, 8, 7]) },
			{ name: "paper/paper_content_list.json", data: "{}" },
		]);
		const extracted = mineru.extractArchive(archive);
		assert.strictEqual(extracted.markdown, "# Title\n\nBody\n");
		assert.strictEqual(extracted.resources.length, 1);
		assert.strictEqual(extracted.resources[0].path, "images/a.png");
		assert.strictEqual(extracted.resources[0].sizeBytes, 3);
		assert.ok(/^[a-f0-9]{64}$/.test(extracted.resources[0].sha256));
	});

	test("MinerU archive extraction requires a Markdown file", () => {
		assert.throws(() => mineru.extractArchive(buildZip([{ name: "images/a.png", data: Buffer.from([1]) }])), /Markdown/);
	});

	test("MinerU suggested stem comes from the first heading", () => {
		assert.strictEqual(mineru.suggestedStemFromMarkdown("# Attention Is All You Need\n\nBody", "x.pdf"), "Attention Is All You Need");
		assert.strictEqual(mineru.suggestedStemFromMarkdown("no heading", "paper.pdf"), "paper");
	});

	test("MinerU conversion follows the documented batch contract", () => {
		pending.push((async () => {
			const pdfPath = path.join(os.tmpdir(), `recto-mineru-${process.pid}.pdf`);
			fs.writeFileSync(pdfPath, Buffer.from("%PDF-1.4\n"));
			archiveBuffer = buildZip([
				{ name: "full.md", data: "# Title\n\nBody\n" },
				{ name: "images/a.png", data: Buffer.from([1, 2, 3]) },
			]);
			calls.length = 0;
			try {
				const result = await mineru.convertPdfWithMineru({
					pdfPath,
					fileName: "paper.pdf",
					settings: { mineruBaseUrl: "https://mineru.net", mineruApiKey: "token", mineruModelVersion: "vlm", mineruOcr: true, mineruLanguage: "en" },
				});
				const submit = calls.find(call => call.url.includes("/api/v4/file-urls/batch"));
				assert.ok(submit, "batch submission missing");
				const body = JSON.parse(submit.options.body);
				assert.strictEqual(body.model_version, "vlm");
				assert.strictEqual(body.language, "en");
				assert.strictEqual(body.enable_formula, true);
				assert.strictEqual(body.enable_table, true);
				assert.strictEqual(body.files.length, 1);
				assert.strictEqual(body.files[0].name, "paper.pdf");
				assert.strictEqual(body.files[0].is_ocr, true);
				assert.ok(/^[A-Za-z0-9_.-]{1,128}$/.test(body.files[0].data_id), body.files[0].data_id);
				assert.strictEqual(submit.options.headers.Authorization, "Bearer token");
				assert.ok(calls.some(call => call.kind === "buffer" && call.url.includes("upload.example")), "PDF upload missing");
				assert.ok(calls.some(call => call.url.includes("/api/v4/extract-results/batch/")), "batch polling missing");
				assert.strictEqual(result.sourceMarkdown, "# Title\n\nBody\n");
				assert.strictEqual(result.resources.length, 1);
				assert.strictEqual(result.suggestedStem, "Title");
			} finally {
				fs.unlinkSync(pdfPath);
			}
		})());
	});

	test("OpenAI provider produces a valid block-level translation", () => {
		pending.push((async () => {
			const markdown = "# Title\n\nFirst paragraph.\n\nSecond paragraph.\n";
			const built = markdownModule.buildRectoSidecarFromMarkdown(markdown, {
				documentId: "11111111-1111-4111-8111-111111111111",
				sourceRevisionId: "22222222-2222-4222-8222-222222222222",
			});
			markdownModule.validateRectoSidecar(built.sidecar);
			const result = await openai.translateSidecarWithOpenAi({
				sidecar: built.sidecar,
				settings: { translationBaseUrl: "http://localhost:11434/v1", translationModel: "test-model" },
				language: "zh-Hans",
				languageName: "简体中文",
			});
			assert.strictEqual(result.translationAlignment.language, "zh-Hans");
			assert.strictEqual(result.translationAlignment.derivations.length, built.sidecar.blocks.length);
			assert.ok(result.translationMarkdown.includes("[First paragraph.]"), result.translationMarkdown);
			assert.ok(result.translationMarkdown.includes("recto-translation-language: zh-Hans"), result.translationMarkdown);
			// The alignment must satisfy the same contract the Recto backend results satisfy.
			validation.validateRectoTranslationAlignment(result.sidecar, result.translationAlignment, result.translationMarkdown);
			assert.strictEqual(result.sidecar.translationAlignment.derivationCount, result.translationAlignment.derivations.length);
			assert.strictEqual(result.sidecar.translationAlignment.language, "zh-Hans");
		})());
	});

	test("OpenAI provider splits long documents into several requests", () => {
		const chunks = openai.chunkSegments(
			[{ id: "a", text: "x".repeat(50) }, { id: "b", text: "y".repeat(50) }, { id: "c", text: "z".repeat(50) }],
			120,
		);
		assert.strictEqual(chunks.length, 3);
	});

	test("OpenAI provider reads JSON out of a fenced answer", () => {
		const parsed = openai.extractJson("```json\n{\"translations\":[{\"id\":\"a\",\"text\":\"b\"}]}\n```");
		assert.deepStrictEqual(parsed.translations, [{ id: "a", text: "b" }]);
	});

	// ── T155：旧设置清理不能吃掉现在的供应商设置 ────────────────────
	// 曾经的 bug：清理逻辑按 /apiKey$/i 之类的后缀通配删键，
	// 把 mineruApiKey / translationApiKey 当成旧 BYOK 残值删掉，
	// 用户重开设置页发现密钥没了，转换时提示「缺少密钥」。
	const utils = require("../src/utils.js");
	const settingsDefaults = require("../src/settings/defaults.js");
	const { RectoPlugin } = require("../src/plugin/index.js");

	const PROVIDER_SETTING_KEYS = [
		"conversionProvider", "mineruBaseUrl", "mineruApiKey", "mineruModelVersion",
		"mineruOcr", "mineruFormula", "mineruTable", "mineruLanguage",
		"mineruPollIntervalSeconds", "mineruTimeoutMinutes",
		"translationProvider", "translationBaseUrl", "translationEndpoint", "translationApiKey",
		"translationModel", "translationTargetMode", "translationTargetLanguage",
		"translationTemperature", "translationMaxCharsPerRequest",
	];

	test("the obsolete setting list never covers a live provider setting", () => {
		const obsolete = utils.OBSOLETE_LOCAL_SETTING_KEYS;
		const clash = PROVIDER_SETTING_KEYS.filter(key => obsolete.has(key));
		assert.deepStrictEqual(clash, [], `obsolete list must not contain: ${clash.join(", ")}`);
		for (const key of PROVIDER_SETTING_KEYS) {
			assert.ok(Object.prototype.hasOwnProperty.call(settingsDefaults.DEFAULT_SETTINGS, key), `${key} missing from DEFAULT_SETTINGS`);
		}
	});

	test("obsolete local settings are still stripped", () => {
		const settings = {
			processingMode: "local",
			aiApiKey: "old-ai-key",
			providerApiKeys: { openai: "old-key" },
			translationPrompt: "old-prompt",
			backendBillingMode: "membership",
			mineruApiKey: "mineru-secret",
			translationApiKey: "openai-secret",
		};
		const changed = utils.stripObsoleteLocalSettings(settings);
		assert.strictEqual(changed, true);
		for (const key of ["processingMode", "aiApiKey", "providerApiKeys", "translationPrompt", "backendBillingMode"]) {
			assert.ok(!(key in settings), `${key} should have been stripped`);
		}
		assert.strictEqual(settings.mineruApiKey, "mineru-secret");
		assert.strictEqual(settings.translationApiKey, "openai-secret");
	});


	test("provider normalization keeps the API keys it was given", () => {
		const normalized = providers.normalizeProviderSettings({
			conversionProvider: "mineru",
			mineruApiKey: "  mineru-secret  ",
			translationProvider: "openai",
			translationApiKey: "  openai-secret  ",
		});
		assert.strictEqual(normalized.mineruApiKey, "mineru-secret");
		assert.strictEqual(normalized.translationApiKey, "openai-secret");
	});

	test("load, normalize and save keep the provider keys and drop only obsolete ones", () => {
		// data.json 里存好的供应商设置，外加几条旧版本遗留的键。
		const persisted = {
			conversionProvider: "mineru",
			mineruBaseUrl: "https://mineru.example",
			mineruApiKey: "mineru-secret",
			translationProvider: "openai",
			translationBaseUrl: "https://api.example/v1",
			translationApiKey: "openai-secret",
			translationModel: "gpt-4o-mini",
			translationTargetLanguage: "Japanese",
			processingMode: "local",
			providerApiKeys: { openai: "old-key" },
			aiApiKey: "old-ai-key",
			translationPrompt: "old-prompt",
		};
		// load：合并默认值 + 归一化供应商设置 + 剥掉废弃键。
		const loaded = { ...settingsDefaults.DEFAULT_SETTINGS, ...persisted };
		Object.assign(loaded, providers.normalizeProviderSettings(loaded));
		assert.strictEqual(utils.stripObsoleteLocalSettings(loaded), true);
		assert.strictEqual(loaded.mineruApiKey, "mineru-secret");
		assert.strictEqual(loaded.translationApiKey, "openai-secret");
		// save：写盘前还会再剥一次，密钥不能被清掉。
		assert.strictEqual(utils.stripObsoleteLocalSettings(loaded), false);
		assert.strictEqual(loaded.mineruApiKey, "mineru-secret");
		assert.strictEqual(loaded.translationApiKey, "openai-secret");
		// 只有名单里的旧键被删掉，现役的供应商设置一个都不能少。
		for (const key of ["processingMode", "providerApiKeys", "aiApiKey", "translationPrompt"]) {
			assert.ok(!(key in loaded), `${key} should have been stripped`);
		}
		for (const key of PROVIDER_SETTING_KEYS) {
			assert.ok(key in loaded, `${key} must survive the obsolete setting cleanup`);
		}
	});
	pending.push((async () => {
		// 走真实的插件路径：loadPluginData → saveStateData → 重新 loadPluginData。
		// 只调纯函数不够——密钥就是在加载与保存这两步之间被删掉的。
		const plugin = Object.create(RectoPlugin.prototype);
		plugin.app = { vault: { adapter: {} }, workspace: {} };
		let persisted = null;
		plugin.loadData = async () => ({
			settings: {
				conversionProvider: "mineru",
				mineruBaseUrl: "https://mineru.example",
				mineruApiKey: "mineru-secret",
				mineruModelVersion: "vlm",
				translationProvider: "openai",
				translationBaseUrl: "https://api.example/v1",
				translationApiKey: "openai-secret",
				translationModel: "gpt-4o-mini",
				translationTargetLanguage: "Japanese",
			},
		});
		plugin.saveData = async (data) => { persisted = data; };

		await plugin.loadPluginData();
		assert.strictEqual(plugin.settings.mineruApiKey, "mineru-secret");
		assert.strictEqual(plugin.settings.translationApiKey, "openai-secret");
		assert.strictEqual(plugin.settings.conversionProvider, "mineru");
		assert.strictEqual(plugin.settings.translationProvider, "openai");

		await plugin.saveStateData();
		assert.strictEqual(persisted.settings.mineruApiKey, "mineru-secret");
		assert.strictEqual(persisted.settings.translationApiKey, "openai-secret");
		assert.strictEqual(persisted.settings.translationProvider, "openai");

		// 重开插件：从落盘的 data.json 再读一次，密钥与供应商选择都必须在。
		plugin.loadData = async () => persisted;
		await plugin.loadPluginData();
		assert.strictEqual(plugin.settings.mineruApiKey, "mineru-secret");
		assert.strictEqual(plugin.settings.translationApiKey, "openai-secret");
		assert.strictEqual(plugin.settings.conversionProvider, "mineru");
		assert.strictEqual(plugin.settings.translationProvider, "openai");
	})());} finally {
	restore();
}

Promise.all(pending).catch(error => {
	results.push(`FAIL async case: ${error && error.message ? error.message : error}`);
	process.exitCode = 1;
}).then(() => {
	for (const line of results) console.log(line);
	if (process.exitCode) {
		console.error("provider tests failed");
	} else {
		console.log(`provider tests ok: ${results.length} cases`);
	}
});