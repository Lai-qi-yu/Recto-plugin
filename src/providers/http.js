"use strict";

// Small HTTP client used by local providers. Obsidian ships Node's http/https
// modules on every supported platform, so the provider code does not depend on
// a browser fetch implementation being present in the renderer.

const { http, https } = require("../runtime.js");

function requestOnce(url, options) {
	return new Promise((resolve, reject) => {
		let target;
		try { target = new URL(url); }
		catch (error) { reject(new Error(`Invalid URL: ${url}`)); return; }
		const transport = target.protocol === "https:" ? https : target.protocol === "http:" ? http : null;
		if (!transport) { reject(new Error(`Unsupported protocol: ${target.protocol}`)); return; }
		const headers = { ...(options.headers || {}) };
		const body = options.body == null ? null : Buffer.isBuffer(options.body) ? options.body : Buffer.from(String(options.body));
		if (body) headers["Content-Length"] = String(body.length);
		const request = transport.request({
			protocol: target.protocol,
			hostname: target.hostname,
			port: target.port || undefined,
			path: `${target.pathname}${target.search}`,
			method: options.method || "GET",
			headers,
		}, response => {
			const chunks = [];
			response.on("data", chunk => chunks.push(Buffer.from(chunk)));
			response.on("end", () => resolve({
				status: Number(response.statusCode) || 0,
				headers: response.headers,
				body: Buffer.concat(chunks),
			}));
			response.on("error", reject);
		});
		request.on("error", reject);
		const timeoutMs = Number(options.timeoutMs) || 60000;
		request.setTimeout(timeoutMs, () => request.destroy(new Error(`Request timed out after ${timeoutMs} ms`)));
		if (options.signal) {
			if (options.signal.aborted) { request.destroy(new Error("Request cancelled")); return; }
			const onAbort = () => request.destroy(new Error("Request cancelled"));
			options.signal.addEventListener("abort", onAbort, { once: true });
			request.on("close", () => options.signal.removeEventListener("abort", onAbort));
		}
		if (body) request.write(body);
		request.end();
	});
}

async function requestBuffer(url, options = {}) {
	let current = url;
	let currentOptions = options;
	for (let redirect = 0; redirect <= 3; redirect++) {
		const response = await requestOnce(current, currentOptions);
		if ([301, 302, 303, 307, 308].includes(response.status) && response.headers.location) {
			current = new URL(response.headers.location, current).toString();
			if (response.status === 303) currentOptions = { ...currentOptions, method: "GET", body: null };
			continue;
		}
		return response;
	}
	throw new Error("Too many redirects");
}

async function requestJson(url, options = {}) {
	const response = await requestBuffer(url, options);
	const text = response.body.toString("utf8");
	let data = null;
	try { data = text ? JSON.parse(text) : null; }
	catch { }
	if (response.status < 200 || response.status >= 300) {
		const message = (data && (data.msg || data.message || (data.error && data.error.message))) || text.slice(0, 300) || `HTTP ${response.status}`;
		const error = new Error(`${options.label || "Request"} failed (${response.status}): ${message}`);
		error.status = response.status;
		error.data = data;
		throw error;
	}
	return { data, text, status: response.status, headers: response.headers };
}

module.exports = { requestBuffer, requestJson };
