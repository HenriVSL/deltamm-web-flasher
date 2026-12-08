#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Henri Lavikainen
//
// Adds a DeltaMM image to the site, or checks published ones:
//
//   node tools/import_firmware.mjs <image.bin> --version X.Y.Z [--notes TEXT] [--commit URL] [--date YYYY-MM-DD]
//   node tools/import_firmware.mjs --check [<image.bin> ...]
//
// The image must be built without DMM_STOCK_FIRMWARE: the boot slot present
// exactly once and empty (docs/boot-slot.md), and pass the image check (stack
// pointer in RAM, reset handler inside, below 0x080F5800). Importing copies it
// to firmware/d878uv2/DeltaMM_<version>.bin and lists it in data/releases.json.
//
// --check changes nothing: it runs the same checks on each file given and, for a
// file data/releases.json lists, compares its size and SHA-256 with the entry.
// Without files it checks every listed release (and that its file exists).
// Exit status 0 when everything passes, 1 otherwise (for CI).
//
// data/releases.json (format 1):
//   {
//     "format": 1, "model": "D878UV2",
//     "releases": [                       newest first
//       { "version": "0.26.0",            DeltaMM version, [0-9A-Za-z.+-]
//         "date": "2026-12-09",           release date
//         "file": "firmware/d878uv2/DeltaMM_0.26.0.bin",   path from the site root
//         "size": 612345,                 bytes, slot empty
//         "sha256": "…",                  of the file, slot empty
//         "notes": "…",                   one paragraph for the page (may be "")
//         "commit": "https://github.com/deltamm-org/firmware/commit/…" }   source (may be "")
//     ]
//   }
//
// --root DIR works on another copy of the site (tests).

import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { sha256 } from "../static/js/bytes.js";
import { checkImage, findSlot } from "../static/js/flasher/combiner.js";

const FILE_PATTERN = /^firmware\/d878uv2\/[A-Za-z0-9._+-]+\.bin$/;

function fail(message) {
	console.error(`Refused: ${message}`);
	process.exit(1);
}

function usage() {
	console.error(
		"Usage: node tools/import_firmware.mjs <image.bin> --version X.Y.Z [--notes TEXT] [--commit URL] [--date YYYY-MM-DD]\n" +
			"       node tools/import_firmware.mjs --check [<image.bin> ...]",
	);
	process.exit(2);
}

function parseArgs(argv) {
	const options = { root: resolve(dirname(fileURLToPath(import.meta.url)), ".."), notes: "", commit: "", date: new Date().toISOString().slice(0, 10), check: false, files: [] };
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		const name = { "--version": "version", "--notes": "notes", "--commit": "commit", "--date": "date", "--root": "root" }[arg];
		if (name) {
			if (i + 1 >= argv.length) fail(`${arg} needs a value`);
			options[name] = argv[++i];
		} else if (arg === "--check") options.check = true;
		else if (arg.startsWith("--")) fail(`unknown option ${arg}`);
		else options.files.push(arg);
	}
	if (!options.check && (options.files.length !== 1 || !options.version)) usage();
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
	return { problems, slot };
}

function readList(path) {
	const list = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : { format: 1, model: "D878UV2", releases: [] };
	if (list.format !== 1 || !Array.isArray(list.releases)) fail(`${path} is not a format-1 release list`);
	return list;
}

async function check(options, list) {
	const toSitePath = (file) => relative(options.root, resolve(file)).split(sep).join("/");
	const targets = options.files.length
		? options.files.map((file) => ({ path: file, entry: list.releases.find((r) => r.file === toSitePath(file)) ?? null }))
		: list.releases.map((entry) => ({ path: join(options.root, entry.file ?? ""), entry }));
	if (!targets.length) console.log("No releases listed; nothing to check.");
	let failed = 0;
	for (const { path, entry } of targets) {
		const problems = [];
		if (entry) {
			if (!/^[0-9A-Za-z][0-9A-Za-z.+-]*$/.test(entry.version ?? "")) problems.push(`bad version "${entry.version}"`);
			if (!FILE_PATTERN.test(entry.file ?? "")) problems.push(`bad file path "${entry.file}"`);
		}
		let image = null;
		if (!existsSync(path)) problems.push("the file does not exist");
		else image = new Uint8Array(readFileSync(path));
		let slot = null;
		if (image) {
			const result = imageProblems(image);
			problems.push(...result.problems);
			slot = result.slot;
			if (entry) {
				if (entry.size !== image.length) problems.push(`size ${image.length} differs from the listed ${entry.size}`);
				const sum = await sha256(image);
				if (entry.sha256 !== sum) problems.push(`SHA-256 ${sum} differs from the listed ${entry.sha256}`);
			}
		}
		const label = entry ? `${path} (DeltaMM ${entry.version})` : `${path} (not listed in data/releases.json)`;
		if (problems.length) {
			failed++;
			console.error(`FAIL ${label}: ${problems.join("; ")}`);
		} else {
			console.log(`ok   ${label}: ${image.length} bytes, slot empty at offset 0x${slot.offset.toString(16)}`);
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

	const file = `firmware/d878uv2/DeltaMM_${options.version}.bin`;
	const target = join(options.root, file);
	if (existsSync(target)) fail(`${file} already exists`);
	mkdirSync(dirname(target), { recursive: true });
	copyFileSync(source, target);

	const entry = { version: options.version, date: options.date, file, size: image.length, sha256: await sha256(image), notes: options.notes, commit: options.commit };
	list.releases.unshift(entry);
	writeFileSync(listPath, JSON.stringify(list, null, 2) + "\n");
	console.log(`Added DeltaMM ${entry.version}: ${file}, ${entry.size} bytes, SHA-256 ${entry.sha256}, slot at offset 0x${slot.offset.toString(16)}`);
}

const options = parseArgs(process.argv.slice(2));
const listPath = join(options.root, "data", "releases.json");
const list = readList(listPath);
if (options.check) await check(options, list);
else await importImage(options, list, listPath);
