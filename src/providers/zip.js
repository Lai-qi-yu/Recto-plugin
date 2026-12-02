"use strict";

// Minimal ZIP reader for MinerU result archives.
// Supports stored (0) and deflate (8) entries, UTF-8 names, and rejects
// unsafe paths. ZIP64 and encrypted entries are rejected explicitly.

const { zlib, crypto } = require("../runtime.js");

const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const LOCAL_SIGNATURE = 0x04034b50;

function findEndOfCentralDirectory(buffer) {
	const min = Math.max(0, buffer.length - 65557);
	for (let offset = buffer.length - 22; offset >= min; offset--) {
		if (buffer.readUInt32LE(offset) === EOCD_SIGNATURE) return offset;
	}
	return -1;
}

function normalizeEntryName(name) {
	const value = String(name || "").replace(/\\/g, "/").replace(/^\/+/, "");
	const parts = [];
	for (const part of value.split("/")) {
		if (!part || part === ".") continue;
		if (part === "..") throw new Error("Unsafe path in ZIP archive");
		parts.push(part);
	}
	return parts.join("/");
}

function readZipEntries(buffer) {
	if (!Buffer.isBuffer(buffer) || buffer.length < 22) throw new Error("ZIP archive is empty or truncated");
	const eocd = findEndOfCentralDirectory(buffer);
	if (eocd < 0) throw new Error("ZIP end-of-central-directory record not found");
	const count = buffer.readUInt16LE(eocd + 10);
	const directoryOffset = buffer.readUInt32LE(eocd + 16);
	if (count === 0xffff || directoryOffset === 0xffffffff) throw new Error("ZIP64 archives are not supported");
	const entries = [];
	let offset = directoryOffset;
	for (let index = 0; index < count; index++) {
		if (offset + 46 > buffer.length || buffer.readUInt32LE(offset) !== CENTRAL_SIGNATURE) throw new Error("Invalid ZIP central directory");
		const flags = buffer.readUInt16LE(offset + 8);
		if (flags & 0x0001) throw new Error("Encrypted ZIP entries are not supported");
		const method = buffer.readUInt16LE(offset + 10);
		const compressedSize = buffer.readUInt32LE(offset + 20);
		const uncompressedSize = buffer.readUInt32LE(offset + 24);
		const nameLength = buffer.readUInt16LE(offset + 28);
		const extraLength = buffer.readUInt16LE(offset + 30);
		const commentLength = buffer.readUInt16LE(offset + 32);
		const localOffset = buffer.readUInt32LE(offset + 42);
		if (compressedSize === 0xffffffff || uncompressedSize === 0xffffffff || localOffset === 0xffffffff) throw new Error("ZIP64 archives are not supported");
		const nameEnd = offset + 46 + nameLength;
		if (nameEnd > buffer.length) throw new Error("Invalid ZIP entry name");
		const name = normalizeEntryName(buffer.toString("utf8", offset + 46, nameEnd));
		if (name && !name.endsWith("/")) entries.push({ name, method, compressedSize, uncompressedSize, localOffset });
		offset = nameEnd + extraLength + commentLength;
	}
	return entries;
}

function readZipEntryData(buffer, entry) {
	const offset = entry.localOffset;
	if (offset + 30 > buffer.length || buffer.readUInt32LE(offset) !== LOCAL_SIGNATURE) throw new Error(`Invalid ZIP local header for ${entry.name}`);
	const nameLength = buffer.readUInt16LE(offset + 26);
	const extraLength = buffer.readUInt16LE(offset + 28);
	const dataOffset = offset + 30 + nameLength + extraLength;
	const compressedEnd = dataOffset + entry.compressedSize;
	if (compressedEnd > buffer.length) throw new Error(`ZIP entry is truncated: ${entry.name}`);
	const compressed = buffer.subarray(dataOffset, compressedEnd);
	if (entry.method === 0) return Buffer.from(compressed);
	if (entry.method === 8) {
		try { return zlib.inflateRawSync(compressed); }
		catch (error) { throw new Error(`Cannot inflate ZIP entry ${entry.name}: ${error.message}`); }
	}
	throw new Error(`Unsupported ZIP compression method ${entry.method} for ${entry.name}`);
}

function sha256(buffer) {
	return crypto.createHash("sha256").update(buffer).digest("hex");
}

module.exports = { readZipEntries, readZipEntryData, normalizeEntryName, sha256 };