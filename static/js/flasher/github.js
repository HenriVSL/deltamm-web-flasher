// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Henri Lavikainen
//
// DeltaMM images come from GitHub Releases of the firmware repositories in
// data/sources.json; this site hosts none. GitHub's REST API answers browsers
// (Access-Control-Allow-Origin: *) with each release's assets, their sizes and
// SHA-256 digests, but the asset files themselves are served without CORS, so
// the page cannot download them: the visitor downloads a file with a normal
// link and picks it, and the page matches its SHA-256 against every listed
// asset. Unauthenticated, the API allows 60 requests an hour per address, so
// each repository's list is kept in sessionStorage for 10 minutes.
//
// Assets the flasher recognises, by name (others are ignored):
//   DeltaMM_<version>.bin          plain image for update mode (boot slot empty)
//   DeltaMM_<version>_slot.bin     the app for DeltaMM's loader slot (update over USB)
//   DeltaMM_<version>_stub.bin     the loader's stub        } with _slot.bin: the first
//   DeltaMM_<version>_loader.bin   the loader               } install with the loader
// <version>: letters, digits, ".", "+" and "-". An asset without GitHub's
// "sha256:" digest cannot be verified and is skipped.
//
// Runs in browsers and in Node (tests, tools/check_image.mjs, tools/dev).

export const API = "https://api.github.com";
export const CACHE_PREFIX = "deltamm-flasher.releases:";
export const CACHE_MS = 10 * 60 * 1000;
const CACHE_FORMAT = 1;

export const KINDS = ["plain", "slot", "stub", "loader"];
/// The files each install needs: update mode with a plain image, update over USB, first install with the loader.
export const MODE_KINDS = { plain: ["plain"], usb: ["slot"], "loader-install": ["slot", "stub", "loader"] };
export const KIND_TEXT = {
	plain: "plain image for update mode (without the loader)",
	slot: "image for the loader's slot",
	stub: "loader's stub",
	loader: "loader",
};

const REPO = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/;
const ASSET = /^DeltaMM_([0-9A-Za-z][0-9A-Za-z.+-]*?)(?:_(slot|stub|loader))?\.bin$/;
const DIGEST = /^sha256:([0-9a-f]{64})$/i;

export const fileName = (version, kind) => `DeltaMM_${version}${kind === "plain" ? "" : `_${kind}`}.bin`;
export const validRepo = (repo) => typeof repo === "string" && REPO.test(repo) && !repo.includes("..");

/// What an asset name says: { version, kind } or null.
export function parseAssetName(name) {
	const m = ASSET.exec(String(name ?? ""));
	return m ? { version: m[1], kind: m[2] ?? "plain" } : null;
}

/// A GitHub release's markdown body as plain text: no HTML, links as
/// "text (url)", list items as "• ", at most @p max characters. The page puts
/// the result in a text node, so nothing in it can become markup.
export function notesText(markdown, max = 3000) {
	let t = String(markdown ?? "").replace(/\r\n?/g, "\n");
	t = t.replace(/<!--[\s\S]*?-->/g, "");
	t = t.replace(/<(script|style|iframe|object|template)\b[\s\S]*?<\/\1\s*>/gi, "");
	t = t.replace(/<\/?(?:p|div|br|li|ul|ol|h[1-6]|tr|table|pre|blockquote)\b[^>]*>/gi, "\n");
	t = t.replace(/<[^>]*>/g, "");
	t = t.replace(/^[ \t]*(```|~~~).*$/gm, "");
	t = t.replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1");
	t = t.replace(/\[([^\]]+)\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g, (_, text, url) => (text === url ? url : `${text} (${url})`));
	t = t.replace(/^[ \t]*#{1,6}[ \t]+(.*?)[ \t]*#*[ \t]*$/gm, "$1");
	t = t.replace(/^([ \t]*)[-*+][ \t]+(?:\[[ xX]\][ \t]+)?/gm, "$1• ");
	t = t.replace(/^[ \t]*>[ \t]?/gm, "");
	t = t.replace(/^[ \t]*([-*_])([ \t]*\1){2,}[ \t]*$/gm, "");
	t = t.replace(/(\*\*|__)(?=\S)([\s\S]*?\S)\1/g, "$2");
	t = t.replace(/(^|[\s(])\*(?=\S)([^*\n]*?\S)\*/g, "$1$2");
	t = t.replace(/~~(?=\S)([^~\n]*?\S)~~/g, "$1");
	t = t.replace(/`([^`\n]+)`/g, "$1");
	t = t.replace(/&(lt|gt|quot|#39|apos|nbsp|amp);/g, (_, e) => ({ lt: "<", gt: ">", quot: '"', "#39": "'", apos: "'", nbsp: " ", amp: "&" })[e]);
	t = t.replace(/[ \t]+$/gm, "").replace(/\n{3,}/g, "\n\n").trim();
	return t.length > max ? `${t.slice(0, max).trimEnd()}…` : t;
}

/// The DeltaMM files of one release from GitHub's API (@p json), as entries,
/// one per version among its assets (normally one): { repo, tag, name,
/// version, notes, prerelease, date, url, files: { plain, slot, stub, loader },
/// skipped }. Each file: { name, size, sha256, url }. Entries without any
/// recognised, verifiable file are left out.
export function parseRelease(json, repo) {
	if (!json || typeof json !== "object" || json.draft) return [];
	const htmlUrl = typeof json.html_url === "string" && json.html_url.startsWith("https://github.com/") ? json.html_url : `https://github.com/${repo}/releases`;
	const byVersion = new Map();
	const skipped = [];
	for (const asset of Array.isArray(json.assets) ? json.assets : []) {
		const what = parseAssetName(asset?.name);
		if (!what) continue;
		const digest = DIGEST.exec(String(asset.digest ?? ""));
		const url = String(asset.browser_download_url ?? "");
		if (!digest || !Number.isSafeInteger(asset.size) || asset.size <= 0 || !url.startsWith(`https://github.com/${repo}/releases/download/`)) {
			skipped.push(asset.name);
			continue;
		}
		const files = byVersion.get(what.version) ?? {};
		if (files[what.kind]) {
			skipped.push(asset.name);
			continue;
		}
		files[what.kind] = { name: asset.name, size: asset.size, sha256: digest[1].toLowerCase(), url };
		byVersion.set(what.version, files);
	}
	const date = typeof json.published_at === "string" ? json.published_at : typeof json.created_at === "string" ? json.created_at : "";
	return [...byVersion].map(([version, files]) => ({
		repo,
		tag: String(json.tag_name ?? ""),
		name: String(json.name || json.tag_name || ""),
		version,
		notes: notesText(json.body),
		prerelease: !!json.prerelease,
		date,
		url: htmlUrl,
		files,
		skipped,
	}));
}

/// Every DeltaMM entry of a releases list from GitHub's API, newest first.
export function parseReleases(list, repo) {
	if (!Array.isArray(list)) throw new Error("GitHub answered with something that is not a list of releases");
	return list.flatMap((r) => parseRelease(r, repo)).sort(byDate);
}

const byDate = (a, b) => (b.date > a.date ? 1 : b.date < a.date ? -1 : 0);

/// Whether @p release has every file @p mode ("plain", "usb", "loader-install") needs.
export const suits = (release, mode) => MODE_KINDS[mode].every((k) => release.files[k]);

/// Why a request to GitHub's API failed, for people.
async function failure(response) {
	const remaining = response.headers.get("x-ratelimit-remaining");
	if ((response.status === 403 || response.status === 429) && (remaining === "0" || response.headers.get("retry-after"))) {
		const reset = Number(response.headers.get("x-ratelimit-reset"));
		const when = reset ? ` after ${new Date(reset * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}` : " in a while";
		const error = new Error(`GitHub's limit of 60 requests an hour for this internet address is used up; try again${when}`);
		error.rateLimited = true;
		return error;
	}
	if (response.status === 403 || response.status === 429) {
		const error = new Error(`GitHub refused the request (HTTP ${response.status}), most often because its limit of 60 requests an hour for this internet address is used up; try again later`);
		error.rateLimited = true;
		return error;
	}
	if (response.status === 404) return new Error("GitHub does not know this repository (HTTP 404)");
	return new Error(`GitHub answered HTTP ${response.status}`);
}

function readCache(storage, repo) {
	try {
		const cached = JSON.parse(storage?.getItem(CACHE_PREFIX + repo) ?? "null");
		return cached?.format === CACHE_FORMAT && Array.isArray(cached.releases) && typeof cached.time === "number" ? cached : null;
	} catch {
		return null;
	}
}

/// The DeltaMM releases of @p repo, from sessionStorage when fetched less than
/// CACHE_MS ago, else from GitHub's API. When GitHub cannot be reached and an
/// older list is kept, that one is used (stale: true). Resolves with
/// { repo, releases, time, cached, stale }; throws with a reason for people.
export async function fetchRepoReleases(repo, { fetch = globalThis.fetch, storage = globalThis.sessionStorage, now = Date.now(), force = false } = {}) {
	if (!validRepo(repo)) throw new Error(`"${repo}" is not a GitHub repository name (owner/name)`);
	const cached = readCache(storage, repo);
	if (cached && !force && now - cached.time >= 0 && now - cached.time < CACHE_MS) return { repo, releases: cached.releases, time: cached.time, cached: true, stale: false };
	let releases;
	try {
		let response;
		try {
			response = await fetch(`${API}/repos/${repo}/releases?per_page=30`, { headers: { Accept: "application/vnd.github+json" }, cache: "no-store" });
		} catch (e) {
			throw new Error(`GitHub could not be reached (${e?.message || "offline?"})`);
		}
		if (!response.ok) throw await failure(response);
		let list;
		try {
			list = await response.json();
		} catch {
			throw new Error("GitHub's answer was not JSON");
		}
		releases = parseReleases(list, repo);
	} catch (e) {
		if (cached) return { repo, releases: cached.releases, time: cached.time, cached: true, stale: true, error: e.message };
		throw e;
	}
	try {
		storage?.setItem(CACHE_PREFIX + repo, JSON.stringify({ format: CACHE_FORMAT, time: now, releases }));
	} catch {
		// Storage full or not allowed: fetch again next time.
	}
	return { repo, releases, time: now, cached: false, stale: false };
}

/// The sources from data/sources.json: [{ repo, prereleases }]. Throws on a malformed list.
export function parseSources(json) {
	if (!json || !Array.isArray(json.sources)) throw new Error("data/sources.json has no \"sources\" list");
	return json.sources.map((s) => {
		if (!validRepo(s?.repo)) throw new Error(`data/sources.json: "${s?.repo}" is not owner/name`);
		return { repo: s.repo, prereleases: s.prereleases === true };
	});
}

/// The releases of every source, newest first; a source's pre-releases only
/// when it allows them. Never throws for one source: { releases, errors:
/// [{ repo, message }], notes: [{ repo, message }] (a kept list used because
/// GitHub could not be reached) }.
export async function loadReleases(sources, options = {}) {
	const results = await Promise.allSettled(sources.map((s) => fetchRepoReleases(s.repo, options)));
	const releases = [];
	const errors = [];
	const notes = [];
	results.forEach((result, i) => {
		const source = sources[i];
		if (result.status === "rejected") {
			errors.push({ repo: source.repo, message: result.reason?.message ?? String(result.reason), rateLimited: !!result.reason?.rateLimited });
			return;
		}
		if (result.value.stale) notes.push({ repo: source.repo, message: `${result.value.error}; using the list from ${new Date(result.value.time).toLocaleTimeString()}` });
		releases.push(...result.value.releases.filter((r) => source.prereleases || !r.prerelease));
	});
	return { releases: releases.sort(byDate), errors, notes };
}

/// Every listed file whose SHA-256 is @p sha256: [{ release, kind, file }].
export function matchSha256(releases, sha256) {
	const want = String(sha256).toLowerCase();
	const hits = [];
	for (const release of releases) {
		for (const kind of KINDS) {
			const file = release.files[kind];
			if (file?.sha256 === want) hits.push({ release, kind, file });
		}
	}
	return hits;
}
