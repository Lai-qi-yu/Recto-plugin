"use strict";

// Build smoke test: load the generated bundle with a stubbed Obsidian API and
// assert the public plugin surface survived bundling.

const fs = require("fs");
const path = require("path");
const assert = require("assert");
const { install } = require("./obsidian-stub.cjs");

const root = path.resolve(__dirname, "..");
const mainPath = path.join(root, "main.js");
const manifestPath = path.join(root, "manifest.json");

assert.ok(fs.existsSync(mainPath), "main.js is missing; run npm run build first");

const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
assert.strictEqual(manifest.id, "recto", "manifest id must stay recto");
assert.ok(/^\d+\.\d+\.\d+/.test(manifest.version || ""), "manifest version must be semver-like");
assert.strictEqual(manifest.isDesktopOnly, true, "manifest isDesktopOnly must stay true");

process.env.NODE_ENV = "test";
const restore = install();
let Bundle;
try {
	delete require.cache[require.resolve(mainPath)];
	Bundle = require(mainPath);
} finally {
	restore();
}

assert.strictEqual(typeof Bundle, "function", "module.exports must be the plugin class");
assert.strictEqual(Bundle.name, "RectoPlugin", "exported class name must remain RectoPlugin");

for (const method of [
	"onload",
	"onunload",
	"registerRibbonButtons",
	"convertExternalPdfsFromCommand",
	"translateActiveMarkdownFromCommand",
	"runBackendBatchWithTasks",
	"runHubBatchForRecords",
]) {
	assert.strictEqual(typeof Bundle.prototype[method], "function", `missing plugin method ${method}`);
}

assert.ok(Bundle.__test && typeof Bundle.__test === "object", "NODE_ENV=test must expose RectoPlugin.__test");
assert.ok(Object.keys(Bundle.__test).length >= 500, "test hook surface unexpectedly small");
assert.ok(Bundle.__test.DEFAULT_SETTINGS && typeof Bundle.__test.DEFAULT_SETTINGS === "object", "DEFAULT_SETTINGS missing from test hook");
assert.strictEqual(Bundle.__test.DEFAULT_SETTINGS.backendBaseUrl, "https://api.rectoai.uk");

const source = fs.readFileSync(mainPath, "utf8");
assert.ok(source.includes('require("obsidian")'), "bundle must keep obsidian as an external require");
assert.ok(!source.includes("module.exports = __toCommonJS"), "bundle must export the plugin class directly");

console.log(`smoke-build ok: ${path.relative(root, mainPath)}, ${Buffer.byteLength(source)} bytes, ${Object.keys(Bundle.__test).length} test hooks`);