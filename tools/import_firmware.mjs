#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Henri Lavikainen
//
// Adds a DeltaMM image to the site, or checks published ones:
//
//   node tools/import_firmware.mjs <image.bin> --version X.Y.Z [--notes TEXT] [--commit URL] [--date YYYY-MM-DD]
//                                  [--slot <deltamm_loader_slot.bin> --stub <dmm_stub.bin> --loader <dmm_loader.bin>]
//   node tools/import_firmware.mjs --check [<file.bin> ...]
//
// The image must be built without DMM_STOCK_FIRMWARE: the boot slot present
// exactly once and empty (docs/boot-slot.md), and pass the image check (stack
// pointer in RAM, reset handler inside, below 0x080F5800, not linked for the
// loader's slot). Importing copies it to firmware/d878uv2/DeltaMM_<version>.bin
// and lists it in data/releases.json.
//
// --slot, --stub and --loader (all three, from a DMM_LOADER build without
// DMM_STOCK_FIRMWARE) add the release's loader files: the app for the loader's
// slot (an info block naming slot A, the boot slot present once and empty), and
// the stub and the loader (their info blocks, and the boot slot marker must not
// occur in them). They are copied as DeltaMM_<version>_slot.bin, _stub.bin and
// _loader.bin. The flasher updates over USB with the slot image, and composes
// stub + slot image + loader for the first install, as `dmm-radio prepare --loader`.
//
// --check changes nothing: it runs the same checks on each file given (by what
// its info block says it is) and, for a file data/releases.json lists, compares
// its size and SHA-256 with the entry. Without files it checks every listed
// release and its loader files (and that they exist).
// Exit status 0 when everything passes, 1 otherwise (for CI).
//
// data/releases.json (format 2; format 1 is the same without "loader", and is
// still read; the tool writes format 2):
//   {
//     "format": 2, "model": "D878UV2",
//     "releases": [                       newest first
//       { "version": "0.26.0",            DeltaMM version, [0-9A-Za-z.+-]
//         "date": "2026-12-09",           release date
//         "file": "firmware/d878uv2/DeltaMM_0.26.0.bin",   path from the site root
//         "size": 612345,                 bytes, slot empty
//         "sha256": "…",                  of the file, slot empty
//         "notes": "…",                   one paragraph for the page (may be "")
//         "commit": "https://github.com/deltamm-org/firmware/commit/…",   source (may be "")
//         "loader": {                     optional: DeltaMM's loader for this release
//           "slot":   { "file": "firmware/d878uv2/DeltaMM_0.26.0_slot.bin", "size": …, "sha256": "…" },
//           "stub":   { "file": "…_stub.bin", "size": …, "sha256": "…" },
//           "loader": { "file": "…_loader.bin", "size": …, "sha256": "…" } } }
//     ]
//   }
//
// --root DIR works on another copy of the site (tests).

import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { sha256 } from "../static/js/bytes.js";
import { checkImage, findSlot, SLOT_MAGIC } from "../static/js/flasher/combiner.js";
import { checkLoaderImage, checkSlotImage, checkStubImage, imageKind, makeLoaderInstallImage, readImageInfo } from "../static/js/flasher/loader_images.js";
import { findAll } from "../static/js/bytes.js";

const FILE_PATTERN = /^firmware\/d878uv2\/[A-Za-z0-9._+-]+\.bin$/;
const LOADER_PARTS = ["slot", "stub", "loader"];

function fail(message) {
	console.error(`Refused: ${message}`);
	process.exit(1);
}

function usage() {
	console.error(
		"Usage: node tools/import_firmware.mjs <image.bin> --version X.Y.Z [--notes TEXT] [--commit URL] [--date YYYY-MM-DD]\n" +
			"                                      [--slot <slot.bin> --stub <stub.bin> --loader <loader.bin>]\n" +
			"       node tools/import_firmware.mjs --check [<file.bin> ...]",
	);
	process.exit(2);
}

function parseArgs(argv) {
	const options = { root: resolve(dirname(fileURLToPath(import.meta.url)), ".."), notes: "", commit: "", date: new Date().toISOString().slice(0, 10), check: false, files: [] };
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		const name = { "--version": "version", "--notes": "notes", "--commit": "commit", "--date": "date", "--root": "root", "--slot": "slot", "--stub": "stub", "--loader": "loader" }[arg];
		if (name) {
			if (i + 1 >= argv.length) fail(`${arg} needs a value`);
			options[name] = argv[++i];
		} else if (arg === "--check") options.check = true;
		else if (arg.startsWith("--")) fail(`unknown option ${arg}`);
		else options.files.push(arg);
	}
	if (!options.check && (options.files.length !== 1 || !options.version)) usage();
	const given = LOADER_PARTS.filter((p) => options[p]);
	if (given.length && given.length !== LOADER_PARTS.length) fail("--slot, --stub and --loader go together");
	return options;
}

/// The reasons @p image cannot be published (empty when it can), and its slot.
function imageProblems(image) {
	const problems = [];
	const slot = findSlot(image);
	if (slot.state !== "empty") {
		const hint = slot.state === "filled" ? " (build without DMM_STOCK_FIRMWARE: published images must not contain AnyTone's boot program)" : "";
		problems.push(`${slot.message}${hint}`);
	}
	const problem = checkImage(image);
	if (problem) problems.push(problem);
	if (["stub", "loader", "install"].includes(imageKind(image))) problems.push(`this is DeltaMM's ${imageKind(image) === "install" ? "first-install image" : imageKind(image)}, not a plain image`);
	return { problems, slot };
}

/// The reasons a loader part (@p part: "slot", "stub" or "loader") cannot be published.
function partProblems(part, image) {
	const problems = [];
	const check = { slot: checkSlotImage, stub: checkStubImage, loader: checkLoaderImage }[part](image);
	if (check) problems.push(check);
	if (part === "slot") {
		const slot = findSlot(image);
		if (slot.state !== "empty") {
			const hint = slot.state === "filled" ? " (build without DMM_STOCK_FIRMWARE: published images must not contain AnyTone's boot program)" : "";
			problems.push(`${slot.message}${hint}`);
		}
	} else {
		const hits = findAll(image, SLOT_MAGIC).length;
		if (hits) problems.push(`the boot slot marker occurs in the ${part} (${hits} times); only the app may carry the boot slot`);
	}
	return problems;
}

const describePart = (part, image) => {
	const info = readImageInfo(image);
	return `${image.length} bytes${info?.version ? `, version ${info.version}` : ""}${part === "slot" ? `, slot empty at offset 0x${findSlot(image).offset.toString(16)}` : ""}`;
};

function readList(path) {
	const list = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : { format: 2, model: "D878UV2", releases: [] };
	if (![1, 2].includes(list.format) || !Array.isArray(list.releases)) fail(`${path} is not a format-1 or format-2 release list`);
	return list;
}

/// Every file a release lists: { path, part (null for the plain image), entry (file, size, sha256), release }.
function listedFiles(list) {
	const out = [];
	for (const release of list.releases) {
		out.push({ part: null, entry: release, release });
		if (release.loader) for (const part of LOADER_PARTS) out.push({ part, entry: release.loader[part] ?? { file: undefined }, release });
	}
	return out;
}

const PART_FOR_KIND = { slot: "slot", stub: "stub", loader: "loader" };

async function check(options, list) {
	const toSitePath = (file) => relative(options.root, resolve(file)).split(sep).join("/");
	const listed = listedFiles(list);
	const targets = options.files.length
		? options.files.map((file) => {
			const hit = listed.find((l) => l.entry.file === toSitePath(file));
			return { path: file, entry: hit?.entry ?? null, release: hit?.release ?? null, part: hit ? hit.part : undefined };
		})
		: listed.map((l) => ({ path: join(options.root, l.entry.file ?? ""), ...l }));
	if (!targets.length) console.log("No releases listed; nothing to check.");
	let failed = 0;
	for (const target of targets) {
		const { path, entry, release } = target;
		const problems = [];
		if (release) {
			if (!/^[0-9A-Za-z][0-9A-Za-z.+-]*$/.test(release.version ?? "")) problems.push(`bad version "${release.version}"`);
			if (!FILE_PATTERN.test(entry.file ?? "")) problems.push(`bad file path "${entry.file}"`);
		}
		let image = null;
		if (!existsSync(path)) problems.push("the file does not exist");
		else image = new Uint8Array(readFileSync(path));
		// A listed file is checked as what the list says it is, a loose one as what its info block says.
		let part = target.part;
		if (part === undefined && image) part = PART_FOR_KIND[imageKind(image)] ?? null;
		let description = "";
		if (image) {
			if (part) {
				problems.push(...partProblems(part, image));
				if (!problems.length) description = describePart(part, image);
			} else {
				const result = imageProblems(image);
				problems.push(...result.problems);
				if (!problems.length) description = `${image.length} bytes, slot empty at offset 0x${result.slot.offset.toString(16)}`;
			}
			if (entry && release) {
				if (entry.size !== image.length) problems.push(`size ${image.length} differs from the listed ${entry.size}`);
				const sum = await sha256(image);
				if (entry.sha256 !== sum) problems.push(`SHA-256 ${sum} differs from the listed ${entry.sha256}`);
			}
		}
		const what = part ? `${part} file of ` : "";
		const label = release ? `${path} (${what}DeltaMM ${release.version})` : `${path} (${part ? `a ${part} image, ` : ""}not listed in data/releases.json)`;
		if (problems.length) {
			failed++;
			console.error(`FAIL ${label}: ${problems.join("; ")}`);
		} else {
			console.log(`ok   ${label}: ${description}`);
		}
	}
	process.exit(failed ? 1 : 0);
}

async function importImage(options, list, listPath) {
	if (!/^[0-9A-Za-z][0-9A-Za-z.+-]*$/.test(options.version)) fail(`version "${options.version}" may only contain letters, digits, ".", "+" and "-"`);
	if (!/^\d{4}-\d{2}-\d{2}$/.test(options.date)) fail(`date "${options.date}" is not YYYY-MM-DD`);
	if (options.commit && !/^https:\/\/\S+$/.test(options.commit)) fail("--commit must be an https:// URL");
	const source = options.files[0];
	if (!existsSync(source)) fail(`no file ${source}`);

	const image = new Uint8Array(readFileSync(source));
	const { problems, slot } = imageProblems(image);
	if (problems.length) fail(problems.join("; "));
	if (list.releases.some((r) => r.version === options.version)) fail(`version ${options.version} is already listed`);

	// The loader files, all checked before anything is copied.
	const parts = {};
	if (options.slot) {
		for (const part of LOADER_PARTS) {
			if (!existsSync(options[part])) fail(`no file ${options[part]}`);
			const bytes = new Uint8Array(readFileSync(options[part]));
			const partIssues = partProblems(part, bytes);
			if (partIssues.length) fail(`--${part} ${options[part]}: ${partIssues.join("; ")}`);
			parts[part] = bytes;
		}
		const set = makeLoaderInstallImage(parts.stub, parts.slot, parts.loader);
		const problem = checkImage(set);
		if (problem) fail(`the first-install image made from --stub, --slot and --loader fails the image check: ${problem}`);
		const versions = new Set(LOADER_PARTS.map((part) => readImageInfo(parts[part]).version));
		if (versions.size > 1 || !versions.has(options.version)) {
			console.warn(`Note: the loader files carry the versions ${[...versions].join(", ")}; the release is ${options.version}.`);
		}
	}

	const names = { image: `firmware/d878uv2/DeltaMM_${options.version}.bin` };
	for (const part of Object.keys(parts)) names[part] = `firmware/d878uv2/DeltaMM_${options.version}_${part}.bin`;
	for (const file of Object.values(names)) if (existsSync(join(options.root, file))) fail(`${file} already exists`);
	mkdirSync(join(options.root, "firmware/d878uv2"), { recursive: true });
	copyFileSync(source, join(options.root, names.image));
	for (const part of Object.keys(parts)) copyFileSync(options[part], join(options.root, names[part]));

	const file = names.image;
	const entry = { version: options.version, date: options.date, file, size: image.length, sha256: await sha256(image), notes: options.notes, commit: options.commit };
	if (options.slot) {
		entry.loader = {};
		for (const part of LOADER_PARTS) entry.loader[part] = { file: names[part], size: parts[part].length, sha256: await sha256(parts[part]) };
	}
	list.format = 2;
	list.releases.unshift(entry);
	writeFileSync(listPath, JSON.stringify(list, null, 2) + "\n");
	console.log(`Added DeltaMM ${entry.version}: ${file}, ${entry.size} bytes, SHA-256 ${entry.sha256}, slot at offset 0x${slot.offset.toString(16)}`);
	for (const part of LOADER_PARTS.filter((p) => parts[p])) {
		console.log(`  ${part}: ${names[part]}, ${describePart(part, parts[part])}, SHA-256 ${entry.loader[part].sha256}`);
	}
}

const options = parseArgs(process.argv.slice(2));
const listPath = join(options.root, "data", "releases.json");
const list = readList(listPath);
if (options.check) await check(options, list);
else await importImage(options, list, listPath);
