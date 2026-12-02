"use strict";
// RectoObsidian plugin entry point.
// Keep the export expression direct so esbuild does not rename the class
// (module.exports.name must remain "RectoPlugin").
require("./testing");
module.exports = require("./plugin").RectoPlugin;