// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Henri Lavikainen
// Clicks through the flasher page's practice mode (flash/#sim) on a tiny DOM
// stand-in: both backup kinds, release + simulated AnyTone zip, connect (refused while the
// radio is on normally, then in update mode), install, and checks what the
// simulated boot loader received.

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { loadBackupFile } from "../static/js/flasher/backup.js";

class El {
	constructor(tag) {
		Object.assign(this, { tagName: tag.toUpperCase(), children: [], attrs: {}, listeners: {}, className: "", disabled: false, checked: false, value: "", files: [], text: null });
	}
	setAttribute(k, v) {
		this.attrs[k] = String(v);
		if (k === "id") this.id = v;
	}
	addEventListener(type, f) {
		(this.listeners[type] ||= []).push(f);
	}
	removeEventListener() {}
	append(...nodes) {
		for (const n of nodes) this.children.push(typeof n === "string" ? new TextNode(n) : n);
	}
	replaceChildren(...nodes) {
		this.children = [];
		this.append(...nodes.filter((n) => n !== ""));
	}
	remove() {}
	click() {
		this.fire("click");
	}
	fire(type) {
		for (const f of this.listeners[type] || []) f({ target: this, preventDefault() {} });
	}
	scrollIntoView() {}
	get textContent() {
		return this.text ?? this.children.map((c) => c.textContent).join("");
	}
	set textContent(v) {
		this.children = [];
		this.text = String(v);
	}
	*walk() {
		yield this;
		for (const c of this.children) yield* c.walk();
	}
}
class TextNode extends El {
	constructor(t) {
		super("#text");
		this.text = t;
	}
}

const body = new El("body");
for (const id of ["flasher", "log"]) {
	const el = new El("div");
	el.setAttribute("id", id);
	body.append(el);
}
const downloads = [];
Object.assign(globalThis, {
	Node: El,
	window: globalThis,
	isSecureContext: true,
	confirm: () => true,
	location: { hash: "#sim", href: "http://localhost/flash/#sim", reload() {} },
	document: { body, createElement: (t) => new El(t), getElementById: (id) => [...body.walk()].find((e) => e.id === id) ?? null, querySelector: () => null },
	fetch: async (url) => {
		assert.match(String(url), /\/data\/releases\.json$/);
		return new Response(readFileSync(new URL("../data/releases.json", import.meta.url)));
	},
});
globalThis.addEventListener = () => {};
const store = new Map();
Object.defineProperty(globalThis, "localStorage", { configurable: true, value: { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v) } });
const createObjectURL = URL.createObjectURL;
URL.createObjectURL = (blob) => (downloads.push(blob), createObjectURL(blob));

const all = () => [...body.walk()];
const idle = async () => {
	for (let i = 0; i < 3000 && globalThis.flasherPractice?.busy !== false; i++) await new Promise((r) => setTimeout(r, 10));
	for (let i = 0; i < 3000 && globalThis.flasherPractice.busy; i++) await new Promise((r) => setTimeout(r, 10));
};
const text = () => document.getElementById("flasher").textContent;
function pick(name, value) {
	const input = all().find((e) => e.tagName === "INPUT" && e.attrs.name === name && e.value === value);
	assert.ok(input, `no ${name} choice ${value}`);
	input.checked = true;
	input.fire("change");
}
async function click(re) {
	const button = all().find((e) => e.tagName === "BUTTON" && re.test(e.textContent));
	assert.ok(button, `no button ${re} (step ${globalThis.flasherPractice.step}, error ${globalThis.flasherPractice.error})`);
	assert.ok(!button.disabled, `${re} is disabled`);
	button.click();
	await idle();
}

test("practice mode: backup, combine, install", async () => {
	await import("../static/js/flasher/app.js");
	await idle();
	const S = globalThis.flasherPractice;
	assert.equal(S.step, "check");
	await click(/^Continue$/);
	assert.match(text(), /boot loader \(the first 16 KB of its MCU flash, which provides update mode\) is never written/);
	pick("backup-kind", "quick");
	let saved = downloads.length;
	await click(/Connect and back up/);
	assert.ok(S.backup?.backup.verified, S.error);
	assert.equal(S.backup.backup.kind, "quick");
	assert.equal(S.backup.backup.complete, false);
	assert.match(S.backup.fileName, /^D878UVII-calibration-backup-/);
	assert.equal(downloads.length, saved + 1);
	assert.ok(store.get("deltamm-flasher.backups").includes(S.backup.backup.radioId));

	pick("backup-kind", "complete");
	saved = downloads.length;
	await click(/Back up again/);
	assert.ok(S.backup?.backup.verified, S.error);
	assert.equal(S.backup.backup.kind, "complete");
	assert.ok(S.backup.backup.codeplug?.rows > 0, "the codeplug is in the backup");
	assert.match(S.backup.fileName, /^D878UVII-complete-backup-/);
	assert.equal(downloads.length, saved + 1);
	assert.match(text(), /codeplug\.d878img/);
	await click(/Download the codeplug image/);
	assert.equal(downloads.length, saved + 2);
	const loaded = await loadBackupFile(downloads[saved]);
	assert.ok(loaded.verified && loaded.codeplug, loaded.problems.join("; "));
	await click(/^Continue$/);
	assert.equal(S.step, "choose");

	const release = all().find((e) => e.tagName === "INPUT" && e.value === "release");
	release.checked = true;
	release.fire("change");
	await click(/Get this release/);
	assert.equal(S.base.slot.state, "empty", S.error);
	assert.equal(S.plan, null, "waits for the AnyTone file");
	await click(/simulated AnyTone/);
	assert.equal(S.plan.boot, "filled", S.error);
	const before = downloads.length;
	await click(/combined image/);
	await click(/dmm-radio flash/);
	assert.equal(downloads.length, before + 2);
	await click(/^Continue$/);

	await click(/^Connect$/);
	assert.match(S.error, /did not answer in update mode/);
	assert.equal(S.sim.radio.frames, 0);
	await click(/switch on in update mode/);
	await click(/^Connect$/);
	assert.equal(S.step, "install", S.error);
	assert.match(text(), /update mode \(hold PTT \+ PF3 while switching the radio on\) always remains/);
	const plan = S.plan;
	const radio = S.sim.radio;
	await click(/^Install /);
	assert.equal(S.step, "done", S.installError ?? S.error);
	assert.ok(radio.finished);
	assert.deepEqual(radio.flash.subarray(0, plan.image.length), plan.image);
});
