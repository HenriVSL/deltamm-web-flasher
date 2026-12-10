#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Henri Lavikainen
//
// Checks DeltaMM images before they are attached to a GitHub release, for
// the flasher (static/js/flasher/github.js), and prints their SHA-256s:
//
//   node tools/check_image.mjs <file.bin> [<file.bin> ...]
//
// Each file is checked as what its DeltaMM info block says it is:
//   - a plain image (DeltaMM_<version>.bin, for update mode): the baseband
//     boot slot present exactly once and EMPTY (built without
//     DMM_STOCK_FIRMWARE, so it holds no AnyTone code; docs/boot-slot.md), and
//     the image check (stack pointer in RAM, reset handler inside, below the
//     radio data at 0x080F5800, not linked for the loader's slot);
//   - DeltaMM's loader set from a DMM_LOADER build (also without
//     DMM_STOCK_FIRMWARE): the app for the loader's slot (DeltaMM_<version>_slot.bin,
//     from deltamm_loader_slot.bin) with the boot slot present once and empty,
//     the stub (_stub.bin, from dmm_stub.bin) and the loader (_loader.bin, from
//     dmm_loader.bin), whose info blocks must say so and which must not
//     contain the boot slot marker. When any of the three is given, all three
//     must be, once each, and the first-install image the flasher composes
//     from them must pass the image check.
// A file named DeltaMM_<version>[_slot|_stub|_loader].bin must be the kind
// its name says; the page recognises release assets by these names only.
//
// Prints "ok"/"FAIL" per file, then the SHA-256s in the format of
// sha256sum (for a SHA256SUMS asset). GitHub shows the same digest for each
// asset, and the page matches the file a visitor picks against it.
// Exit status 0 when everything passes, 1 otherwise, 2 on wrong usage.

import { existsSync, readFileSync, statSync } from "node:fs";
import { basename } from "node:path";
import { findAll, sha256 } from "../static/js/bytes.js";
import { checkImage, findSlot, SLOT_MAGIC } from "../static/js/flasher/combiner.js";
import { parseAssetName } from "../static/js/flasher/github.js";
import { checkLoaderImage, checkSlotImage, checkStubImage, imageKind, makeLoaderInstallImage, readImageInfo } from "../static/js/flasher/loader_images.js";

const LOADER_PARTS = ["slot", "stub", "loader"];
const FILLED_HINT = " (build without DMM_STOCK_FIRMWARE: published images must not contain AnyTone's boot program)";

function slotProblems(image) {
	const slot = findSlot(image);
	return slot.state === "empty" ? [] : [`${slot.message}${slot.state === "filled" ? FILLED_HINT : ""}`];
}

/// The reasons @p image cannot be published as @p kind ("plain", "slot", "stub", "loader").
function problemsOf(kind, image) {
	if (kind === "plain") {
		const problems = slotProblems(image);
		const problem = checkImage(image);
		if (problem) problems.push(problem);
		return problems;
	}
	const problems = [];
	const check = { slot: checkSlotImage, stub: checkStubImage, loader: checkLoaderImage }[kind](image);
	if (check) problems.push(check);
	if (kind === "slot") problems.push(...slotProblems(image));
	else {
		const hits = findAll(image, SLOT_MAGIC).length;
		if (hits) problems.push(`the boot slot marker occurs in the ${kind} (${hits} times); only the app may carry the boot slot`);
	}
	return problems;
}

const args = process.argv.slice(2);
if (!args.length || args.some((a) => a.startsWith("-"))) {
	console.error("Usage: node tools/check_image.mjs <file.bin> [<file.bin> ...]\n" +
		"Checks a plain DeltaMM image, or the loader set (_slot.bin, _stub.bin, _loader.bin), before it is attached to a GitHub release.");
	process.exit(2);
}

let failed = 0;
const sums = [];
const parts = {};
for (const path of args) {
	const name = basename(path);
	if (!existsSync(path) || !statSync(path).isFile()) {
		console.error(`FAIL ${path}: no such file`);
		failed++;
		continue;
	}
	const image = new Uint8Array(readFileSync(path));
	const found = imageKind(image);
	// No info block: an older plain build; the image check still applies.
	const kind = found === "none" ? "plain" : found;
	const problems = [];
	if (kind === "install") problems.push("this is a first-install image (stub + app + loader); attach the three parts instead, the page composes them");
	else if (kind === "unknown") problems.push("its DeltaMM info block names a kind or address the flasher does not know");
	else problems.push(...problemsOf(kind, image));
	const named = parseAssetName(name);
	const info = readImageInfo(image);
	if (!named) {
		console.warn(`note ${name}: the flasher recognises release assets named DeltaMM_<version>.bin, _slot.bin, _stub.bin, _loader.bin; rename it before attaching it`);
	} else if (named.kind !== kind && LOADER_PARTS.concat("plain").includes(kind)) {
		problems.push(`the name says ${named.kind === "plain" ? "a plain image" : `the ${named.kind}`}, the file is ${kind === "plain" ? "a plain image" : `the ${kind}`}`);
	} else if (info?.version && info.version !== named.version) {
		console.warn(`note ${name}: its info block says version ${info.version}, the name ${named.version}`);
	}
	if (LOADER_PARTS.includes(kind)) {
		if (parts[kind]) problems.push(`a second ${kind} (the first was ${parts[kind].name})`);
		else parts[kind] = { name, image };
	}
	const sum = await sha256(image);
	sums.push(`${sum}  ${name}`);
	if (problems.length) {
		failed++;
		console.error(`FAIL ${name}: ${problems.join("; ")}`);
	} else {
		const slot = kind === "plain" || kind === "slot" ? `, boot slot empty at offset 0x${findSlot(image).offset.toString(16)}` : "";
		console.log(`ok   ${name}: ${kind === "plain" ? "plain image" : kind}, ${image.length} bytes${info?.version ? `, version ${info.version}` : ""}${slot}`);
	}
}

const given = LOADER_PARTS.filter((k) => parts[k]);
if (given.length) {
	const missing = LOADER_PARTS.filter((k) => !parts[k]);
	if (missing.length) {
		failed++;
		console.error(`FAIL loader set: missing the ${missing.join(", ")} (a release offers the loader only with all three)`);
	} else {
		try {
			const set = makeLoaderInstallImage(parts.stub.image, parts.slot.image, parts.loader.image);
			const problem = checkImage(set);
			if (problem) throw new Error(problem);
			const versions = new Set(LOADER_PARTS.map((k) => readImageInfo(parts[k].image)?.version));
			if (versions.size > 1) console.warn(`note loader set: the parts carry the versions ${[...versions].join(", ")}`);
			console.log(`ok   loader set: first-install image ${set.length} bytes`);
		} catch (e) {
			failed++;
			console.error(`FAIL loader set: the first-install image fails: ${e.message}`);
		}
	}
}

console.log("\nSHA-256 (sha256sum format):");
for (const line of sums) console.log(line);
process.exit(failed ? 1 : 0);
