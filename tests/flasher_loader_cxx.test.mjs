// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Henri Lavikainen
// The loader client against DeltaMM's own loader code: tools/loader_sim (C++)
// on a pseudo-terminal, a file as the radio's flash. Local only: skipped when
// no loader_sim is built (set LOADER_SIM to its path). Covers a power cut in
// the middle of an upload (the simulator killed) and the resumed upload.

import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sleep } from "../static/js/bytes.js";
import { DeltaMmClient, LoaderClient, SLOT, probeDmm } from "../static/js/flasher/loader.js";
import { makeSimSlotImage } from "../static/js/flasher/sim.js";

const SIM = process.env.LOADER_SIM ?? "/home/hene/Documents/AnytoneSoftware/wt/integration/build/host/tools/loader_sim/loader_sim";
const usable = existsSync(SIM) && process.platform === "linux";

test("upload, power cut, resume, trial, confirm and roll back against loader_sim", { skip: !usable && "no loader_sim built" }, async (t) => {
	const { NodeSerialLink } = await import("../tools/dev/node-serial.mjs");
	const dir = mkdtempSync(join(tmpdir(), "dmm-loader-sim-"));
	const port = join(dir, "radio");
	let sim = null;
	const links = [];
	t.after(async () => {
		for (const l of links) await l.close().catch(() => {});
		sim?.kill("SIGKILL");
		rmSync(dir, { recursive: true, force: true });
	});
	const old = makeSimSlotImage({ version: "0.1.0-old", seed: 5, size: 120 * 1024 });
	const next = makeSimSlotImage({ version: "0.2.0-new", seed: 6, size: 160 * 1024 + 8 });
	writeFileSync(join(dir, "old.bin"), old);

	async function power() {
		sim?.kill("SIGKILL");
		sim = spawn(SIM, ["--flash", join(dir, "flash.bin"), "--link", port, "--install", join(dir, "old.bin"), "--op-delay", "1"], { stdio: "ignore" });
		await sleep(400);
	}
	async function connect(kind) {
		for (let i = 0; i < 30; i++) {
			try {
				const link = NodeSerialLink.open(port);
				links.push(link);
				const p = await probeDmm(link);
				if (p?.kind === kind) return { link, info: p.info };
				await link.close();
			} catch {
				// not there yet
			}
			await sleep(200);
		}
		throw new Error(`no ${kind} on ${port}`);
	}

	await power();
	let { link, info } = await connect("app");
	assert.equal(info.version, "0.1.0-old");
	assert.equal(info.loader.present, true);
	await new DeltaMmClient(link).enterLoader();
	await link.close();
	({ link } = await connect("loader"));
	const client = new LoaderClient(link);
	// The power goes off after 12 chunks.
	await assert.rejects(client.upload(next, { onProgress: (done) => done >= 12 * 4096 && sim.kill("SIGKILL") }));
	await power();
	({ link, info } = await connect("app"));
	assert.equal(info.version, "0.1.0-old", "nothing was committed: the old image starts");
	await new DeltaMmClient(link).enterLoader();
	await link.close();
	({ link } = await connect("loader"));
	const resumed = new LoaderClient(link);
	const report = await resumed.upload(next, { manual: true });
	assert.equal(report.erased, false);
	assert.ok(report.skippedChunks >= 12, `kept ${report.skippedChunks} chunks`);
	assert.equal(report.skippedChunks + report.writtenChunks, 41);
	assert.equal((await resumed.info()).b.state, SLOT.COMMITTED);
	await resumed.restart();
	await link.close();
	({ link, info } = await connect("app"));
	assert.equal(info.version, "0.2.0-new");
	assert.deepEqual([info.loader.trial, info.loader.manual, info.loader.attempts], [true, true, 1]);
	await new DeltaMmClient(link).confirm();
	assert.equal((await new DeltaMmClient(link).info()).loader.trial, false);
	await new DeltaMmClient(link).enterLoader(true);
	await link.close();
	({ info } = await connect("app"));
	assert.equal(info.version, "0.1.0-old");
	assert.equal(info.loader.fallback, 3);
});
