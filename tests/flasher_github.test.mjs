// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Henri Lavikainen
// static/js/flasher/github.js with a mocked fetch: asset names, digests,
// notes as text, the sessionStorage cache, rate limit and offline, the
// pre-release option per source, and matching a file's SHA-256.

import test from "node:test";
import assert from "node:assert/strict";
import {
	CACHE_MS, CACHE_PREFIX, fetchRepoReleases, loadReleases, matchSha256, notesText, parseAssetName, parseRelease, parseReleases, parseSources, suits,
} from "../static/js/flasher/github.js";

const REPO = "HenriVSL/firmware";
const hex = (c) => c.repeat(64);
const asset = (name, c = "a", extra = {}) => ({
	name, size: 1000, digest: `sha256:${hex(c)}`, browser_download_url: `https://github.com/${REPO}/releases/download/t/${name}`, ...extra,
});
/// The real release this was written against (HenriVSL/firmware v0.26.0-aprs.1), and one with the loader.
const RELEASES = [
	{
		tag_name: "v0.26.0-aprs.1", name: "DeltaMM 0.26.0-aprs.1", prerelease: true, draft: false, published_at: "2026-12-10T09:00:00Z",
		html_url: `https://github.com/${REPO}/releases/tag/v0.26.0-aprs.1`, body: "APRS",
		assets: [
			asset("DeltaMM_0.26.0-aprs.1.bin", "8", { size: 240020, digest: "sha256:81eb4d6f4b263becd0448abeca3f7e9b3a6fefc9db3c85a1567e87351fdd0da4" }),
			asset("SHA256SUMS", "9"),
		],
	},
	{
		tag_name: "v0.26.0", name: "", prerelease: false, published_at: "2026-12-01T09:00:00Z", html_url: `https://github.com/${REPO}/releases/tag/v0.26.0`, body: null,
		assets: [
			asset("DeltaMM_0.26.0.bin", "1"),
			asset("DeltaMM_0.26.0_slot.bin", "2"),
			asset("DeltaMM_0.26.0_stub.bin", "3"),
			asset("DeltaMM_0.26.0_loader.bin", "4"),
			asset("deltamm.elf", "5"),
			asset("DeltaMM_0.26.0_other.bin", "6"),
			asset("DeltaMM_0.26.0.bin.sig", "7"),
		],
	},
];

test("asset names", () => {
	assert.deepEqual(parseAssetName("DeltaMM_0.26.0-aprs.1.bin"), { version: "0.26.0-aprs.1", kind: "plain" });
	assert.deepEqual(parseAssetName("DeltaMM_0.26.0-aprs.1_slot.bin"), { version: "0.26.0-aprs.1", kind: "slot" });
	assert.deepEqual(parseAssetName("DeltaMM_1.0+git.abc_stub.bin"), { version: "1.0+git.abc", kind: "stub" });
	assert.deepEqual(parseAssetName("DeltaMM_1.0_loader.bin"), { version: "1.0", kind: "loader" });
	for (const name of ["deltamm.bin", "DeltaMM_.bin", "DeltaMM_1.0_other.bin", "DeltaMM_1.0.bin.sig", "DeltaMM_1.0.BIN", "DeltaMM_../x.bin", "SHA256SUMS", "DeltaMM_-1.bin"]) {
		assert.equal(parseAssetName(name), null, name);
	}
});

test("parses releases: the real one and one with the loader", () => {
	const list = parseReleases(RELEASES, REPO);
	assert.equal(list.length, 2);
	const [aprs, full] = list;
	assert.deepEqual(aprs, {
		repo: REPO, tag: "v0.26.0-aprs.1", name: "DeltaMM 0.26.0-aprs.1", version: "0.26.0-aprs.1", notes: "APRS", prerelease: true,
		date: "2026-12-10T09:00:00Z", url: `https://github.com/${REPO}/releases/tag/v0.26.0-aprs.1`, skipped: [],
		files: {
			plain: {
				name: "DeltaMM_0.26.0-aprs.1.bin", size: 240020, sha256: "81eb4d6f4b263becd0448abeca3f7e9b3a6fefc9db3c85a1567e87351fdd0da4",
				url: `https://github.com/${REPO}/releases/download/t/DeltaMM_0.26.0-aprs.1.bin`,
			},
		},
	});
	assert.ok(suits(aprs, "plain") && !suits(aprs, "usb") && !suits(aprs, "loader-install"));
	assert.deepEqual(Object.keys(full.files).sort(), ["loader", "plain", "slot", "stub"]);
	assert.equal(full.name, "v0.26.0", "the tag stands in for an empty name");
	assert.equal(full.notes, "");
	assert.ok(suits(full, "plain") && suits(full, "usb") && suits(full, "loader-install"));
});

test("skips what cannot be verified or does not belong", () => {
	const r = {
		tag_name: "x", published_at: "2026-01-01T00:00:00Z", html_url: "javascript:alert(1)",
		assets: [
			asset("DeltaMM_1.bin", "a", { digest: null }), // uploaded before GitHub kept digests
			asset("DeltaMM_1_slot.bin", "b", { digest: "md5:abc" }),
			asset("DeltaMM_1_stub.bin", "c", { browser_download_url: "https://evil.example/DeltaMM_1_stub.bin" }),
			asset("DeltaMM_1_loader.bin", "d", { browser_download_url: `https://github.com/other/repo/releases/download/t/x.bin` }),
			asset("DeltaMM_2.bin", "e", { size: 0 }),
			asset("DeltaMM_3.bin", "F"),
		],
	};
	const [entry, ...rest] = parseRelease(r, REPO);
	assert.equal(rest.length, 0);
	assert.equal(entry.version, "3");
	assert.equal(entry.files.plain.sha256, hex("f"), "digests are compared in lower case");
	assert.deepEqual(entry.skipped, ["DeltaMM_1.bin", "DeltaMM_1_slot.bin", "DeltaMM_1_stub.bin", "DeltaMM_1_loader.bin", "DeltaMM_2.bin"]);
	assert.equal(entry.url, `https://github.com/${REPO}/releases`, "only github.com links");
	assert.deepEqual(parseRelease({ ...RELEASES[0], draft: true }, REPO), []);
	assert.deepEqual(parseRelease({ tag_name: "y", assets: [asset("readme.txt")] }, REPO), []);
	// Two versions in one release: two entries.
	assert.deepEqual(parseRelease({ tag_name: "z", assets: [asset("DeltaMM_1.bin", "1"), asset("DeltaMM_2.bin", "2")] }, REPO).map((e) => e.version), ["1", "2"]);
	assert.throws(() => parseReleases({ message: "Not Found" }, REPO), /not a list/);
});

test("notes: markdown as plain text, never markup", () => {
	const md = "# Title #\r\n\r\nSome **bold**, *em*, `code`, ~~old~~ and [a link](https://example.org \"t\").\n\n" +
		"- one\n* [x] two\n  + three\n\n> quoted\n\n---\n\n```sh\nmake\n```\n![logo](x.png)\n" +
		"<script>alert(1)</script><img src=x onerror=alert(2)><b>tag</b> &lt;b&gt; &amp; DeltaMM_0.26.0_slot.bin\n\n\n\nend";
	assert.equal(notesText(md),
		"Title\n\nSome bold, em, code, old and a link (https://example.org).\n\n• one\n• two\n  • three\n\nquoted\n\nmake\n\nlogo\ntag <b> & DeltaMM_0.26.0_slot.bin\n\nend");
	assert.equal(notesText(null), "");
	assert.equal(notesText("x".repeat(5000)).length, 3001);
	assert.equal(notesText("<a href='javascript:x'>click</a> [y](https://y.example)"), "click y (https://y.example)");
});

/// A fetch that answers from @p replies in turn, recording the calls.
function mockFetch(...replies) {
	const calls = [];
	const f = async (url, init) => {
		calls.push({ url, init });
		const reply = replies[Math.min(calls.length - 1, replies.length - 1)];
		if (reply instanceof Error) throw reply;
		return typeof reply === "function" ? reply() : new Response(JSON.stringify(reply), { status: 200 });
	};
	f.calls = calls;
	return f;
}

function memoryStorage() {
	const m = new Map();
	return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => m.set(k, String(v)), map: m };
}

test("cache: 10 minutes in sessionStorage, then GitHub again", async () => {
	const storage = memoryStorage();
	const fetch = mockFetch(RELEASES, [RELEASES[1]]);
	const t0 = 1_800_000_000_000;
	let r = await fetchRepoReleases(REPO, { fetch, storage, now: t0 });
	assert.equal(fetch.calls.length, 1);
	assert.equal(fetch.calls[0].url, `https://api.github.com/repos/${REPO}/releases?per_page=30`);
	assert.equal(fetch.calls[0].init.headers.Accept, "application/vnd.github+json");
	assert.equal(r.cached, false);
	assert.equal(r.releases.length, 2);
	assert.ok(storage.map.has(CACHE_PREFIX + REPO));
	r = await fetchRepoReleases(REPO, { fetch, storage, now: t0 + CACHE_MS - 1 });
	assert.equal(fetch.calls.length, 1, "from the cache");
	assert.equal(r.cached, true);
	assert.equal(r.releases.length, 2);
	r = await fetchRepoReleases(REPO, { fetch, storage, now: t0 + CACHE_MS });
	assert.equal(fetch.calls.length, 2, "expired");
	assert.equal(r.releases.length, 1);
	r = await fetchRepoReleases(REPO, { fetch, storage, now: t0 + CACHE_MS + 1, force: true });
	assert.equal(fetch.calls.length, 3, "forced");
	// A broken cache entry is ignored.
	storage.setItem(CACHE_PREFIX + REPO, "{not json");
	await fetchRepoReleases(REPO, { fetch, storage, now: t0 });
	assert.equal(fetch.calls.length, 4);
	// No storage at all works too.
	await fetchRepoReleases(REPO, { fetch, storage: null, now: t0 });
	assert.equal(fetch.calls.length, 5);
});

test("rate limit, offline, errors; a kept list when GitHub is away", async () => {
	const limited = () => new Response('{"message":"API rate limit exceeded"}', { status: 403, headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1800000000" } });
	await assert.rejects(fetchRepoReleases(REPO, { fetch: mockFetch(limited), storage: null }), (e) => e.rateLimited && /limit of 60 requests an hour .*used up; try again after/.test(e.message));
	await assert.rejects(fetchRepoReleases(REPO, { fetch: mockFetch(() => new Response("", { status: 403 })), storage: null }), /HTTP 403.*60 requests/);
	await assert.rejects(fetchRepoReleases(REPO, { fetch: mockFetch(new TypeError("Failed to fetch")), storage: null }), /GitHub could not be reached \(Failed to fetch\)/);
	await assert.rejects(fetchRepoReleases(REPO, { fetch: mockFetch(() => new Response("", { status: 404 })), storage: null }), /does not know this repository/);
	await assert.rejects(fetchRepoReleases(REPO, { fetch: mockFetch(() => new Response("<html>", { status: 200 })), storage: null }), /not JSON/);
	await assert.rejects(fetchRepoReleases("../etc", { fetch: mockFetch(RELEASES) }), /not a GitHub repository/);

	const storage = memoryStorage();
	const t0 = 1_800_000_000_000;
	await fetchRepoReleases(REPO, { fetch: mockFetch(RELEASES), storage, now: t0 });
	const r = await fetchRepoReleases(REPO, { fetch: mockFetch(limited), storage, now: t0 + 2 * CACHE_MS });
	assert.equal(r.stale, true);
	assert.equal(r.releases.length, 2);
	assert.match(r.error, /limit/);
	assert.equal(JSON.parse(storage.getItem(CACHE_PREFIX + REPO)).time, t0, "a failure does not refresh the kept list");
});

test("sources: several, pre-releases per source, one failing", async () => {
	assert.deepEqual(parseSources({ sources: [{ repo: REPO, prereleases: true }, { repo: "deltamm-org/firmware" }] }),
		[{ repo: REPO, prereleases: true }, { repo: "deltamm-org/firmware", prereleases: false }]);
	assert.throws(() => parseSources({ sources: [{ repo: "nope" }] }), /owner\/name/);
	assert.throws(() => parseSources({}), /no "sources"/);

	const other = [{ tag_name: "v1", published_at: "2026-12-05T00:00:00Z", assets: [{ ...asset("DeltaMM_1.0.bin", "c"), browser_download_url: "https://github.com/deltamm-org/firmware/releases/download/v1/DeltaMM_1.0.bin" }] },
		{ tag_name: "v2-rc", prerelease: true, published_at: "2026-12-11T00:00:00Z", assets: [{ ...asset("DeltaMM_2.0-rc.bin", "d"), browser_download_url: "https://github.com/deltamm-org/firmware/releases/download/v2-rc/DeltaMM_2.0-rc.bin" }] }];
	const fetch = async (url) => new Response(JSON.stringify(url.includes("deltamm-org") ? other : RELEASES));
	const sources = [{ repo: REPO, prereleases: true }, { repo: "deltamm-org/firmware", prereleases: false }];
	const { releases, errors } = await loadReleases(sources, { fetch, storage: null });
	assert.deepEqual(errors, []);
	assert.deepEqual(releases.map((r) => `${r.repo} ${r.version}`), [`${REPO} 0.26.0-aprs.1`, "deltamm-org/firmware 1.0", `${REPO} 0.26.0`], "newest first, no pre-release where not allowed");

	const half = async (url) => (url.includes("deltamm-org") ? Promise.reject(new TypeError("offline")) : new Response(JSON.stringify(RELEASES)));
	const partial = await loadReleases(sources, { fetch: half, storage: null });
	assert.equal(partial.releases.length, 2);
	assert.deepEqual(partial.errors.map((e) => e.repo), ["deltamm-org/firmware"]);
	assert.match(partial.errors[0].message, /could not be reached/);
});

test("matches a SHA-256 against every listed file", () => {
	const list = parseReleases(RELEASES, REPO);
	const hits = matchSha256(list, "81EB4D6F4B263BECD0448ABECA3F7E9B3A6FEFC9DB3C85A1567E87351FDD0DA4");
	assert.equal(hits.length, 1);
	assert.equal(hits[0].kind, "plain");
	assert.equal(hits[0].release.version, "0.26.0-aprs.1");
	assert.deepEqual(matchSha256(list, hex("3")).map((h) => [h.release.version, h.kind]), [["0.26.0", "stub"]]);
	assert.deepEqual(matchSha256(list, hex("9")), [], "SHA256SUMS is not a DeltaMM file");
	assert.deepEqual(matchSha256(list, hex("0")), []);
});
