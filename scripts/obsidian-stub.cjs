"use strict";

// Minimal Obsidian API stub for Node smoke tests. Only load-time surface is needed:
// classes that plugin modules extend and a few helpers used by pure functions.

const Module = require("module");

const named = {
	Platform: { isDesktopApp: true, isMobileApp: false, isMacOS: false, isWin: process.platform === "win32" },
	normalizePath(value) {
		return String(value == null ? "" : value).replace(/\\/g, "/").replace(/\/+/g, "/").replace(/^\/|\/$/g, "");
	},
	requestUrl: async () => ({ status: 200, text: "", json: {}, arrayBuffer: new ArrayBuffer(0) }),
	parseYaml: () => ({}),
	stringifyYaml: () => "",
	addIcon: () => undefined,
	getIcon: () => null,
	getIconIds: () => [],
	setIcon: () => undefined,
	debounce: (fn) => fn,
};

function makeStub() {
	const cache = new Map();
	return new Proxy(named, {
		get(target, key) {
			if (key === "__esModule") return true;
			if (key in target) return target[key];
			if (typeof key === "symbol") return undefined;
			if (!cache.has(key)) {
				const Base = class {};
				Base.prototype.onload = function onload() {};
				Base.prototype.onunload = function onunload() {};
				Base.prototype.display = function display() {};
				cache.set(key, Base);
			}
			return cache.get(key);
		},
		has() { return true; },
	});
}

function install() {
	const stub = makeStub();
	const originalLoad = Module._load;
	Module._load = function patchedLoad(request, parent, isMain) {
		if (request === "obsidian") return stub;
		return originalLoad.apply(this, arguments);
	};
	return () => { Module._load = originalLoad; };
}

module.exports = { install, createStub: makeStub };