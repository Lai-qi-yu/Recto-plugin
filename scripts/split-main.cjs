"use strict";

const fs = require("fs");
const path = require("path");
const parser = require("@babel/parser");
const traverse = require("@babel/traverse").default;
const t = require("@babel/types");

const ROOT = path.resolve(__dirname, "..");
const SOURCE = path.join(ROOT, "main.js");
const PLUGIN_START = 15752;
const PLUGIN_END = 28500;

const modules = [
	["src/runtime.js", 1, 69, "Obsidian/Node runtime imports and async context"],
	["src/ui/i18n.js", 71, 2977, "UI language catalogue, notices, and notification batching"],
	["src/net/http.js", 2979, 3213, "Native HTTP, host network bridge, and hashing"],
	["src/settings/defaults.js", 3215, 3518, "Shared constants, defaults, and onboarding state"],
	["src/reader/theme.js", 3520, 3627, "Reader themes, width, line-height, and font presets"],
	["src/reader/editor-extensions.js", 3628, 4241, "CodeMirror decorations, anchors, image sizing, and unknown glyphs"],
	["src/ui/brand.js", 4242, 4390, "Brand metadata, icons, and ribbon definitions"],
	["src/utils.js", 4391, 4705, "Frontmatter, filename, Zotero path, and settings utilities"],
	["src/backend/model.js", 4709, 4783, "Backend task fields, document language, and processing stages"],
	["src/document/metadata.js", 4785, 5090, "Document identity, language, frontmatter, and format baselines"],
	["src/document/alignment.js", 5094, 5480, "Paragraph alignment, compare sessions, and translation targets"],
	["src/document/markdown.js", 5482, 6107, "Markdown block projection, sidecars, PDF maps, and image geometry"],
	["src/translation/validation.js", 6113, 6816, "Translation rendering, validation, formula fallback, and sidecar bundles"],
	["src/backend/tasks.js", 6818, 7160, "Pending tasks, preferences, plans, and credit-pack presentation"],
	["src/update.js", 7171, 7462, "Self-update decisions, manifests, and release asset downloads"],
	["src/account.js", 7471, 7628, "Account, credits, checkout, and sign-in state helpers"],
	["src/backend/client.js", 7632, 7776, "Backend JSON and multipart requests"],
	["src/diagnostics.js", 7778, 8258, "Diagnostics, host probes, public errors, and retry helpers"],
	["src/zotero/metadata.js", 8264, 8730, "Zotero metadata, collection trees, and collection overrides"],
	["src/hub/model.js", 8736, 9577, "Hub filters, entries, notes store, flags, and sorting"],
	["src/hub/progress.js", 9583, 9907, "Batch progress, Hub selection, and queue display"],
	["src/library/paths.js", 9909, 10300, "Paper paths, file naming, records, and reading positions"],
	["src/library/public-api.js", 10309, 10526, "Public extension API and library-change events"],
	["src/library/naming.js", 10532, 10832, "Paper naming templates, stems, and rename planning"],
	["src/library/citations.js", 10839, 11562, "Citation styles, bibliography, BibTeX/RIS, and metadata checks"],
	["src/library/notes.js", 11567, 11750, "Note references, manuscripts, and bibliography output"],
	["src/zotero/database.js", 11752, 12305, "Zotero local API, SQLite metadata, and PDF selection"],
	["src/library/intake.js", 12311, 13064, "Paper intake, DOI/arXiv resolution, metadata, and browser handoff"],
	["src/zotero/intake.js", 13069, 13370, "Zotero intake, agent requests, and pending progress"],
	["src/library/setup.js", 13383, 13621, "Setup status, Zotero candidates, and imported PDF tasks"],
	["src/library/external.js", 13638, 13792, "External PDF output roots, stems, records, and duplicates"],
	["src/reader/outline.js", 13798, 13944, "Markdown outlines, paper-note templates, and language detection"],
	["src/reader/compare.js", 13949, 15750, "Dual-pane/PDF compare sessions, reader actions, selection, and heading navigation"],
	["src/plugin/index.js", PLUGIN_START, PLUGIN_END, "RectoPlugin base class and feature mixins", true],
	["src/hub/pane.js", 28504, 28624, "Hub pane sizing and resizers"],
	["src/ui/confetti.js", 28628, 29161, "Brand confetti runtime and Hub view factory hook"],
	["src/views/hub.js", 29165, 32290, "Recto Hub view, collection picker, and list/detail UI"],
	["src/tours.js", 32301, 34394, "Onboarding, Hub, conversion, and reading tours"],
	["src/modals.js", 34395, 36236, "Decision, account, feedback, Zotero, PDF-choice, rename, and note-reference modals"],
	["src/tasks/ui.js", 36251, 36981, "Task progress, feedback panel, and status-bar progress"],
	["src/settings/tab.js", 36991, 38309, "Recto settings tab and all settings sections"],
	["src/sleep.js", 38311, 38327, "Abortable sleep helper"],
	["src/testing.js", 38328, 38710, "Node test hook (RectoPlugin.__test)"],
].map(([id, start, end, title, plugin]) => ({ id, start, end, title, plugin: !!plugin }));

const pluginMixins = [
	{ id: "src/plugin/lifecycle.js", start: 15753, end: 18271, title: "Lifecycle, persistence, account, updates, operations" },
	{ id: "src/plugin/readers.js", start: 18273, end: 20453, title: "Dual-pane/PDF compare, reader actions, selection, navigation, notes" },
	{ id: "src/plugin/sources.js", start: 20456, end: 21920, title: "Ribbon, external PDFs, Zotero import, JSONL, reading state" },
	{ id: "src/plugin/intake.js", start: 21925, end: 24000, title: "Paper intake, browser inbox, Zotero agent, auto-check" },
	{ id: "src/plugin/hub.js", start: 24004, end: 25277, title: "Hub navigation, tours, citations, collections, notes" },
	{ id: "src/plugin/backend.js", start: 25287, end: 27340, title: "Backend task creation, result writeback, batch queue, translation" },
	{ id: "src/plugin/library.js", start: 27342, end: 28500, title: "Library folders, deletion, reimport, repair, rename, storage" },
];

const PARSER_OPTIONS = {
	sourceType: "script",
	attachComment: true,
	plugins: ["classProperties", "classPrivateProperties", "classPrivateMethods", "objectRestSpread", "optionalChaining", "nullishCoalescingOperator"],
};

function lineOffsets(text) {
	const offsets = [0];
	for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) offsets.push(i + 1);
	return offsets;
}

function lineStart(offsets, line) {
	return offsets[Math.max(0, Math.min(offsets.length - 1, line - 1))];
}

function lineEnd(offsets, line, text) {
	const next = lineStart(offsets, line + 1);
	return next > 0 ? next : text.length;
}

function collectDeclarationNames(node) {
	const names = [];
	if ((node.type === "FunctionDeclaration" || node.type === "ClassDeclaration") && node.id) {
		names.push({ name: node.id.name, writable: false });
	} else if (node.type === "VariableDeclaration") {
		const writable = node.kind !== "const";
		for (const declarator of node.declarations) {
			for (const [name] of Object.entries(t.getBindingIdentifiers(declarator.id))) names.push({ name, writable });
		}
	}
	return names;
}

function isCrossModuleReference(identifierPath, currentModuleId, nameToModule) {
	const name = identifierPath.node.name;
	const owner = nameToModule.get(name);
	if (!owner || owner === currentModuleId) return null;
	if (identifierPath.scope.getBinding(name)) return null;
	const isRead = identifierPath.isReferencedIdentifier();
	let targetPath = identifierPath;
	let parent = identifierPath.parentPath;
	while (parent && (parent.isArrayPattern() || parent.isObjectPattern() || parent.isAssignmentPattern() || parent.isRestElement() || (parent.isObjectProperty() && parent.node.value === targetPath.node))) {
		targetPath = parent;
		parent = parent.parentPath;
	}
	const isWrite = (parent && parent.isAssignmentExpression() && parent.node.left === targetPath.node)
		|| (parent && parent.isUpdateExpression() && parent.node.argument === targetPath.node)
		|| (parent && (parent.isForInStatement() || parent.isForOfStatement()) && parent.node.left === targetPath.node);
	return isRead || isWrite ? owner : null;
}

function rewriteCrossModuleReferences(code, currentModuleId, nameToModule, aliases) {
	let ast;
	try {
		ast = parser.parse(code, PARSER_OPTIONS);
	} catch (error) {
		throw new Error(`Cannot parse ${currentModuleId}: ${error.message} at ${error.loc && error.loc.line}:${error.loc && error.loc.column}`);
	}
	const edits = [];
	traverse(ast, {
		Identifier(identifierPath) {
			const owner = isCrossModuleReference(identifierPath, currentModuleId, nameToModule);
			if (!owner) return;
			const name = identifierPath.node.name;
			const alias = aliases.get(owner);
			if (!alias) throw new Error(`Missing import alias for ${owner}`);
			const parent = identifierPath.parentPath;
			const replacement = parent.isObjectProperty() && parent.node.shorthand && parent.node.value === identifierPath.node
				? `${name}: ${alias}.${name}`
				: `${alias}.${name}`;
			edits.push({ start: identifierPath.node.start, end: identifierPath.node.end, replacement });
		},
	});
	if (!edits.length) return code;
	edits.sort((a, b) => b.start - a.start);
	let lastStart = code.length + 1;
	let output = code;
	for (const edit of edits) {
		if (edit.end > lastStart) throw new Error(`Overlapping rewrite in ${currentModuleId}`);
		output = output.slice(0, edit.start) + edit.replacement + output.slice(edit.end);
		lastStart = edit.start;
	}
	return output;
}

function moduleAlias(moduleId) {
	return `__recto_${moduleId.replace(/^src\//, "").replace(/\.js$/, "").replace(/[^A-Za-z0-9_$]/g, "_")}`;
}

function requirePath(fromId, toId) {
	const relative = path.posix.relative(path.posix.dirname(fromId), toId);
	return relative.startsWith(".") ? relative : `./${relative}`;
}

function referencedModules(currentModuleId, code, nameToModule) {
	const referenced = new Set();
	const ast = parser.parse(code, PARSER_OPTIONS);
	traverse(ast, {
		Identifier(identifierPath) {
			const owner = isCrossModuleReference(identifierPath, currentModuleId, nameToModule);
			if (owner) referenced.add(owner);
		},
	});
	return Array.from(referenced).sort();
}

function buildImports(currentModuleId, code, nameToModule, aliases) {
	return referencedModules(currentModuleId, code, nameToModule)
		.map(owner => `const ${aliases.get(owner)} = require(${JSON.stringify(requirePath(currentModuleId, owner))});`)
		.join("\n");
}

function wrapTopLevelModule(module, body, declarations, importLines) {
	const exportLines = declarations.map(({ name, writable }) => {
		const lines = [
			`Object.defineProperty(module.exports, ${JSON.stringify(name)}, {`,
			`\tenumerable: true,`,
			`\tconfigurable: true,`,
			`\tget() { return ${name}; },`,
		];
		if (writable) lines.push(`\tset(value) { ${name} = value; },`);
		lines.push("});");
		return lines.join("\n");
	}).join("\n");
	return [
		"\"use strict\";",
		`// ${module.title}`,
		`// Extracted from main.js lines ${module.start}-${module.end}.`,
		importLines,
		body.trim(),
		exportLines,
		"",
	].filter(Boolean).join("\n\n");
}

function methodText(source, offsets, method, previousEndLine) {
	const from = lineStart(offsets, previousEndLine + 1);
	const to = lineEnd(offsets, method.loc.end.line, source);
	return source.slice(from, to).replace(/\s+$/, "");
}

function buildMixinModule(mixin, source, offsets) {
	const parts = [];
	const firstIndex = methods.indexOf(mixin.methods[0]);
	let previousEndLine = firstIndex > 0 ? methods[firstIndex - 1].loc.end.line : PLUGIN_START;
	for (const method of mixin.methods) {
		parts.push(`${methodText(source, offsets, method, previousEndLine)},`);
		previousEndLine = method.loc.end.line;
	}
	const body = `const methods = {\n${parts.join("\n")}\n};`;
	const importLines = buildImports(mixin.id, body, nameToModule, aliases);
	const rewritten = rewriteCrossModuleReferences(body, mixin.id, nameToModule, aliases);
	return [
		"\"use strict\";",
		`// ${mixin.title}`,
		`// Extracted from RectoPlugin methods in main.js lines ${mixin.start}-${mixin.end}.`,
		importLines,
		rewritten,
		"\nmodule.exports = methods;",
		"",
	].filter(Boolean).join("\n\n");
}

function buildPluginIndex() {
	const imports = pluginMixins
		.map(mixin => `const ${path.basename(mixin.id, ".js")} = require(${JSON.stringify(requirePath("src/plugin/index.js", mixin.id))});`)
		.join("\n");
	const names = pluginMixins.map(mixin => path.basename(mixin.id, ".js"));
	return [
		"\"use strict\";",
		"// RectoPlugin base class. Methods are grouped by feature in src/plugin/*.js.",
		"const obsidian = require(\"obsidian\");",
		imports,
		"class RectoPlugin extends obsidian.Plugin {}",
		`const mixins = [${names.join(", ")}];`,
		"for (const mixin of mixins) {",
		"\tfor (const [name, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(mixin))) {",
		"\t\tif (name === \"constructor\") continue;",
		"\t\tObject.defineProperty(RectoPlugin.prototype, name, { ...descriptor, enumerable: false });",
		"\t}",
		"}",
		"module.exports = { RectoPlugin };",
		"",
	].filter(Boolean).join("\n\n");
}

function writeFile(relativePath, content) {
	const target = path.join(ROOT, relativePath);
	fs.mkdirSync(path.dirname(target), { recursive: true });
	fs.writeFileSync(target, content, "utf8");
}

const source = fs.readFileSync(SOURCE, "utf8");
const sourceAst = parser.parse(source, PARSER_OPTIONS);
const statementNodes = sourceAst.program.body;
const finalExport = statementNodes[statementNodes.length - 1];
if (finalExport.type !== "ExpressionStatement" || finalExport.expression.type !== "AssignmentExpression") throw new Error("main.js does not end in a module.exports assignment");
const pluginExportName = finalExport.expression.right.name;
if (!pluginExportName) throw new Error("main.js export is not a simple identifier");

const offsets = lineOffsets(source);
const pluginClass = statementNodes.find(node => node.type === "ClassDeclaration" && node.id && node.id.name === pluginExportName);
if (!pluginClass) throw new Error(`Plugin class ${pluginExportName} not found`);
const methods = pluginClass.body.body;
for (const method of methods) {
	if (method.type !== "ClassMethod" || method.static || method.kind !== "method" || method.computed) {
		throw new Error(`Unsupported class member at line ${method.loc.start.line}: ${method.type}/${method.kind || ""}`);
	}
}

const claimedMethods = new Set();
for (const mixin of pluginMixins) {
	mixin.methods = methods.filter(method => method.loc.start.line >= mixin.start && method.loc.start.line <= mixin.end);
	if (!mixin.methods.length) throw new Error(`No methods in ${mixin.id}`);
	for (const method of mixin.methods) {
		if (claimedMethods.has(method)) throw new Error(`Method claimed twice: ${method.key.name || method.key.value}`);
		claimedMethods.add(method);
	}
}
const unclaimedMethods = methods.filter(method => !claimedMethods.has(method));
if (unclaimedMethods.length) throw new Error(`Unclaimed methods: ${unclaimedMethods.map(method => `${method.loc.start.line}:${method.key.name || method.key.value}`).join(", ")}`);

const declarationByModule = new Map();
const nameToModule = new Map();
const moduleChunks = new Map();
const normalModules = modules.filter(module => !module.plugin);
const pluginModule = modules.find(module => module.plugin);
const claimedStatements = new Set();
let previousEndLine = 0;
for (const module of normalModules) {
	const selected = statementNodes.filter(node => node !== finalExport && node.loc.start.line >= module.start && node.loc.start.line <= module.end);
	if (!selected.length) throw new Error(`No top-level statements in ${module.id}`);
	for (const node of selected) {
		if (claimedStatements.has(node)) throw new Error(`Statement claimed twice at line ${node.loc.start.line}`);
		claimedStatements.add(node);
	}
	let chunkStartLine = previousEndLine + 1;
	if (pluginModule.start >= chunkStartLine && pluginModule.start <= module.start) chunkStartLine = PLUGIN_END + 1;
	const chunk = source.slice(lineStart(offsets, chunkStartLine), lineEnd(offsets, selected[selected.length - 1].loc.end.line, source));
	moduleChunks.set(module.id, chunk);
	const declarations = [];
	for (const node of selected) declarations.push(...collectDeclarationNames(node));
	declarationByModule.set(module.id, declarations);
	for (const declaration of declarations) {
		if (nameToModule.has(declaration.name)) throw new Error(`Duplicate top-level declaration ${declaration.name}: ${nameToModule.get(declaration.name)} and ${module.id}`);
		nameToModule.set(declaration.name, module.id);
	}
	previousEndLine = selected[selected.length - 1].loc.end.line;
}
const unclaimedStatements = statementNodes.filter(node => node !== finalExport && node !== pluginClass && !claimedStatements.has(node));
if (unclaimedStatements.length) throw new Error(`Unclaimed statements: ${unclaimedStatements.map(node => `${node.loc.start.line}:${node.type}`).join(", ")}`);

nameToModule.set(pluginExportName, pluginModule.id);
const aliases = new Map();
for (const module of modules) aliases.set(module.id, moduleAlias(module.id));

for (const module of normalModules) {
	const declarations = declarationByModule.get(module.id);
	const body = moduleChunks.get(module.id);
	const importLines = buildImports(module.id, body, nameToModule, aliases);
	const rewritten = rewriteCrossModuleReferences(body, module.id, nameToModule, aliases);
	writeFile(module.id, wrapTopLevelModule(module, rewritten, declarations, importLines));
}
for (const mixin of pluginMixins) writeFile(mixin.id, buildMixinModule(mixin, source, offsets));
writeFile("src/plugin/index.js", buildPluginIndex());
writeFile("src/main.js", [
	"\"use strict\";",
	"// RectoObsidian plugin entry point.",
	`const { ${pluginExportName} } = require("./plugin");`,
	"require(\"./testing\");",
	`module.exports = ${pluginExportName};`,
	"",
].join("\n"));

console.log(`Wrote ${modules.length + pluginMixins.length + 1} modules from ${statementNodes.length - 1} top-level statements and ${methods.length} plugin methods.`);
