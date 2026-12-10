// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Henri Lavikainen
// The flasher page outside the practice mode, with GitHub's API mocked: the
// first answer is the hourly limit (only own builds are offered, "Ask GitHub
// again"), then the release list; the page shows the newest release, its
// notes as text, links to the files on GitHub, and verifies picked files by
// SHA-256 before the boot program step. No serial port is touched.

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { sha256 } from "../static/js/bytes.js";
import { makeSimImage, makeSimLoaderImage, makeSimSlotImage, makeSimStub } from "../static/js/flasher/sim.js";
import { setupPage } from "./flasher_page.mjs";

const REPO = "HenriVSL/firmware";
const V = "9.9.9-test.1";
const files = {
	[`DeltaMM_${V}.bin`]: makeSimImage({ seed: 41 }),
	[`DeltaMM_${V}_slot.bin`]: makeSimSlotImage({ version: V, seed: 42 }),
	[`DeltaMM_${V}_stub.bin`]: makeSimStub({ version: V }),
	[`DeltaMM_${V}_loader.bin`]: makeSimLoaderImage({ version: V }),
};
const asset = async (name, bytes) => ({
	name, size: bytes.length, digest: `sha256:${await sha256(bytes)}`, browser_download_url: `https://github.com/${REPO}/releases/download/v${V}/${name}`,
});
const releases = [
	{
		tag_name: `v${V}`, name: `DeltaMM ${V}`, prerelease: true, draft: false, published_at: "2026-12-10T08:00:00Z",
		html_url: `https://github.com/${REPO}/releases/tag/v${V}`,
		body: "## What's new\r\n\r\n* **APRS** decoding <img src=x onerror=alert(1)>\r\n* see [the docs](https://example.org/docs)\r\n\r\n<script>alert(2)</script>done",
		assets: [
			...(await Promise.all(Object.entries(files).map(([n, b]) => asset(n, b)))),
			{ name: "SHA256SUMS", size: 10, digest: "sha256:" + "0".repeat(64), browser_download_url: `https://github.com/${REPO}/releases/download/v${V}/SHA256SUMS` },
		],
	},
];

let apiCalls = 0;
const { all, idle, text, click, advanced, pick, choose, fetched } = setupPage("", {
	serial: true,
	fetch: async (url) => {
		if (url.endsWith("/data/sources.json")) return new Response(readFileSync(new URL("../data/sources.json", import.meta.url)));
		assert.equal(url, `https://api.github.com/repos/${REPO}/releases?per_page=30`);
		apiCalls++;
		if (apiCalls === 1) {
			return new Response('{"message":"API rate limit exceeded"}', { status: 403, headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1765400000" } });
		}
		return new Response(JSON.stringify(releases), { status: 200, headers: { "content-type": "application/json" } });
	},
});

test("releases from GitHub: rate limit, then verified picks", async () => {
	await import("../static/js/flasher/app.js");
	const S = globalThis.flasherState;
	for (let i = 0; i < 300 && S.releasesLoading; i++) await new Promise((r) => setTimeout(r, 10));
	await idle();
	assert.equal(S.sim, null);
	await click(/^Continue$/);
	const skip = all().find((e) => e.tagName === "INPUT" && e.attrs.type === "checkbox" && e.attrs.id !== "advanced-options");
	skip.checked = true;
	skip.fire("change");
	await click(/Skip the backup/);
	assert.equal(S.step, "choose");

	// The limit: said so, Install DeltaMM is not offered, own builds are.
	assert.match(text(), /The DeltaMM releases on GitHub could not be listed/);
	assert.match(text(), /limit of 60 requests an hour/);
	assert.match(text(), /You can still install a DeltaMM image you already have/);
	const install = all().find((e) => e.tagName === "INPUT" && e.attrs.name === "choice" && ["loader-release", "release"].includes(e.value));
	assert.ok(install && !install.disabled, "Install DeltaMM still takes a file the visitor has");
	advanced();
	assert.ok(all().some((e) => e.tagName === "INPUT" && e.value === "own" && !e.disabled));
	assert.equal(globalThis.sessionStorage.getItem(`deltamm-flasher.releases:${REPO}`), null, "a failure is not kept");

	await click(/Ask GitHub again/);
	assert.equal(S.releasesError, null);
	assert.equal(apiCalls, 2);
	assert.ok(globalThis.sessionStorage.getItem(`deltamm-flasher.releases:${REPO}`), "the list is kept in this tab");
	assert.match(text(), new RegExp(`Newest: DeltaMM ${V.replace(/\./g, "\\.")} from HenriVSL/firmware \\(pre-release\\)`));

	pick("choice", "loader-release");
	// Notes as text: no markup made from them.
	assert.match(text(), /What's new\n\n• APRS decoding\n• see the docs \(https:\/\/example\.org\/docs\)\n\ndone/);
	assert.ok(!all().some((e) => ["IMG", "SCRIPT"].includes(e.tagName)));
	const page = all().find((e) => e.tagName === "A" && /release page on GitHub/.test(e.textContent));
	assert.equal(page.attrs.href, `https://github.com/${REPO}/releases/tag/v${V}`);
	assert.equal(page.attrs.target, "_blank");
	assert.match(page.attrs.rel, /noopener/);
	const links = all().filter((e) => e.tagName === "A" && e.attrs.href?.includes("/releases/download/"));
	assert.deepEqual(links.map((a) => a.textContent), [`DeltaMM_${V}_slot.bin`, `DeltaMM_${V}_stub.bin`, `DeltaMM_${V}_loader.bin`]);
	assert.ok(links.every((a) => a.attrs.target === "_blank" && /noopener/.test(a.attrs.rel)));

	// A slot image that matches no release is taken as a DeltaMM file all the
	// same (its boot slot decides); the other two files are still needed.
	await choose([new File([makeSimSlotImage({ version: V, seed: 43 })], `DeltaMM_${V}_slot.bin`)]);
	assert.equal(S.error, null);
	assert.equal(S.base, null, "waits for the stub and the loader");
	// All three at once.
	await choose(Object.entries(files).filter(([n]) => /_(slot|stub|loader)\.bin$/.test(n)).map(([n, b]) => new File([b], n)));
	assert.equal(S.base?.verified, `DeltaMM ${V} from HenriVSL/firmware (pre-release), matches the release (all three files)`, S.error);
	assert.match(text(), /Add the baseband boot program/);
	assert.equal(S.plan, null, "waits for the AnyTone file");
	assert.equal(fetched.filter((u) => u.includes("api.github.com")).length, 2);
	assert.ok(fetched.every((u) => u.includes("api.github.com") || u.endsWith("/data/sources.json")), fetched.join(", "));
});
