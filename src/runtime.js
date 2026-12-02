"use strict";

// Obsidian/Node runtime imports and async context

// Extracted from main.js lines 1-69.

"use strict";

const obsidian = require("obsidian");
const fs = require("fs");
const nodePath = require("path");
const https = require("https");
const http = require("http");
const crypto = require("crypto");
const zlib = require("zlib");
// Node async_hooks must stay off in Obsidian's renderer: enabling them after startup
// (plugin enable or self-update reload) crashes the whole renderer on the next print
// or pop-out window, e.g. Export to PDF. V8 promise hooks carry the same context across
// await/then without that side effect. The state lives on globalThis so plugin reloads
// share one hook instead of stacking another per load.
const rectoAsyncContext = (() => {
	const globalKey = Symbol.for("recto.asyncContext.v1");
	if (globalThis[globalKey]) return globalThis[globalKey];
	let promiseHooks = null;
	try { promiseHooks = require("v8").promiseHooks || null; } catch {}
	const frameKey = Symbol("rectoAsyncContextFrame");
	const originalOpen = Symbol("rectoAsyncContextOriginalOpen");
	const state = { current: undefined, stack: [], installed: false };
	state.install = () => {
		if (state.installed || !promiseHooks) return;
		state.installed = true;
		promiseHooks.createHook({
			init(promise) { if (state.current !== undefined) promise[frameKey] = state.current; },
			before(promise) { state.stack.push(state.current); state.current = promise[frameKey]; },
			// A hook installed mid-job sees this job's after without its before.
			after() { state.current = state.stack.length ? state.stack.pop() : undefined; },
		});
	};
	// Opening a same-renderer window (print, pop-out) silently drops this context's
	// promise hooks. Registering and removing a no-op hook makes Node reapply the set.
	state.refresh = () => { if (state.installed) promiseHooks.onInit(() => {})(); };
	state.ensureTracking = frame => { if (Promise.resolve()[frameKey] !== frame) state.refresh(); };
	state.watchWindow = win => {
		const open = win?.open;
		if (typeof open !== "function" || open[originalOpen]) return false;
		const watched = function(...args) { try { return open.apply(this, args); } finally { state.refresh(); } };
		watched[originalOpen] = open;
		win.open = watched;
		return true;
	};
	state.unwatchWindow = win => {
		// Leave wrappers installed by others in place; ours then stays harmless underneath.
		if (win?.open?.[originalOpen] && Object.prototype.hasOwnProperty.call(win, "open")) win.open = win.open[originalOpen];
	};
	globalThis[globalKey] = state;
	return state;
})();

function createRectoContextScope() {
	const key = Symbol("rectoContextScope");
	return {
		getStore() { return rectoAsyncContext.current?.get(key); },
		run(store, work, ...args) {
			rectoAsyncContext.install();
			const previous = rectoAsyncContext.current;
			const frame = new Map(previous);
			frame.set(key, store);
			rectoAsyncContext.current = frame;
			try {
				rectoAsyncContext.ensureTracking(frame);
				return work(...args);
			} finally { rectoAsyncContext.current = previous; }
		},
	};
}

Object.defineProperty(module.exports, "obsidian", {
	enumerable: true,
	configurable: true,
	get() { return obsidian; },
});
Object.defineProperty(module.exports, "fs", {
	enumerable: true,
	configurable: true,
	get() { return fs; },
});
Object.defineProperty(module.exports, "nodePath", {
	enumerable: true,
	configurable: true,
	get() { return nodePath; },
});
Object.defineProperty(module.exports, "https", {
	enumerable: true,
	configurable: true,
	get() { return https; },
});
Object.defineProperty(module.exports, "http", {
	enumerable: true,
	configurable: true,
	get() { return http; },
});
Object.defineProperty(module.exports, "crypto", {
	enumerable: true,
	configurable: true,
	get() { return crypto; },
});
Object.defineProperty(module.exports, "zlib", {
	enumerable: true,
	configurable: true,
	get() { return zlib; },
});
Object.defineProperty(module.exports, "rectoAsyncContext", {
	enumerable: true,
	configurable: true,
	get() { return rectoAsyncContext; },
});
Object.defineProperty(module.exports, "createRectoContextScope", {
	enumerable: true,
	configurable: true,
	get() { return createRectoContextScope; },
});