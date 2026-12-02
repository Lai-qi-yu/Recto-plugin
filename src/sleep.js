"use strict";

// Abortable sleep helper

// Extracted from main.js lines 38311-38327.

function sleep(ms, signal) {
	return new Promise((resolve, reject) => {
		if (signal && signal.aborted) {
			reject(new Error("任务已取消"));
			return;
		}
		const timer = setTimeout(() => {
			if (signal) signal.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		const onAbort = () => {
			clearTimeout(timer);
			reject(new Error("任务已取消"));
		};
		if (signal) signal.addEventListener("abort", onAbort, { once: true });
	});
}

Object.defineProperty(module.exports, "sleep", {
	enumerable: true,
	configurable: true,
	get() { return sleep; },
});