#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Henri Lavikainen
//
// Prints the path of the D878UVII firmware image in a DeltaMM build folder:
//
//   node tools/find_image.mjs <build dir>
//
// It is <build dir>/boards/anytone_d878uv2/deltamm.bin. Exits 1 (with a message
// on stderr) when that file is absent, 2 on wrong usage.

import { existsSync, statSync } from "node:fs";
import { join, resolve } from "node:path";

const IMAGE = join("boards", "anytone_d878uv2", "deltamm.bin");

const args = process.argv.slice(2);
if (args.length !== 1 || args[0].startsWith("--")) {
	console.error("Usage: node tools/find_image.mjs <build dir>");
	process.exit(2);
}
const dir = resolve(args[0]);
if (!existsSync(dir) || !statSync(dir).isDirectory()) {
	console.error(`No build folder ${dir}`);
	process.exit(1);
}
const path = join(dir, IMAGE);
if (!existsSync(path) || !statSync(path).isFile()) {
	console.error(`No ${IMAGE} in ${dir} (build the anytone_d878uv2 board there first)`);
	process.exit(1);
}
console.log(path);
