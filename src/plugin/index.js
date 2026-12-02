"use strict";

// RectoPlugin base class. Methods are grouped by feature in src/plugin/*.js.

const obsidian = require("obsidian");

const lifecycle = require("./lifecycle.js");
const readers = require("./readers.js");
const sources = require("./sources.js");
const intake = require("./intake.js");
const hub = require("./hub.js");
const backend = require("./backend.js");
const library = require("./library.js");
const providers = require("./providers.js");

class RectoPlugin extends obsidian.Plugin {}

const mixins = [lifecycle, readers, sources, intake, hub, backend, library, providers];

for (const mixin of mixins) {

	for (const [name, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(mixin))) {

		if (name === "constructor") continue;

		Object.defineProperty(RectoPlugin.prototype, name, { ...descriptor, enumerable: false });

	}

}

module.exports = { RectoPlugin };
