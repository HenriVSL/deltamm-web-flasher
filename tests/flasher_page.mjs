// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Henri Lavikainen
// A tiny DOM stand-in for clicking through the flasher page (flash/) in Node:
// call setupPage(hash) before importing static/js/flasher/app.js.

import assert from "node:assert/strict";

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

/// Sets up the globals the page needs, with location.hash @p hash. @p fetch
/// answers the page's requests (default: none allowed, as in practice mode);
/// every URL asked for is in fetched. Returns helpers: downloads (Blobs
/// offered), store (localStorage), session (sessionStorage), fetched, all(),
/// idle(), text(), pick(name, value), click(re), until(condition), choose(files).
export function setupPage(hash, { fetch = null, serial = false } = {}) {
	const body = new El("body");
	for (const id of ["flasher", "log"]) {
		const el = new El("div");
		el.setAttribute("id", id);
		body.append(el);
	}
	const downloads = [];
	const fetched = [];
	Object.assign(globalThis, {
		Node: El,
		window: globalThis,
		isSecureContext: true,
		confirm: () => true,
		location: { hash, href: `http://localhost/flash/${hash}`, reload() {} },
		document: { body, createElement: (t) => new El(t), getElementById: (id) => [...body.walk()].find((e) => e.id === id) ?? null, querySelector: () => null },
		fetch: async (url, init) => {
			fetched.push(String(url));
			if (!fetch) throw new Error(`the page asked the network for ${url}`);
			return fetch(String(url), init);
		},
	});
	if (serial) Object.defineProperty(globalThis, "navigator", { configurable: true, value: { serial: { addEventListener() {}, removeEventListener() {} } } });
	globalThis.addEventListener = () => {};
	const store = new Map();
	Object.defineProperty(globalThis, "localStorage", { configurable: true, value: { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v) } });
	const session = new Map();
	Object.defineProperty(globalThis, "sessionStorage", { configurable: true, value: { getItem: (k) => session.get(k) ?? null, setItem: (k, v) => session.set(k, String(v)), removeItem: (k) => session.delete(k) } });
	const createObjectURL = URL.createObjectURL;
	URL.createObjectURL = (blob) => (downloads.push(blob), createObjectURL(blob));

	const all = () => [...body.walk()];
	const idle = async () => {
		for (let i = 0; i < 3000 && globalThis.flasherState?.busy !== false; i++) await new Promise((r) => setTimeout(r, 10));
		for (let i = 0; i < 3000 && globalThis.flasherState.busy; i++) await new Promise((r) => setTimeout(r, 10));
	};
	const text = () => document.getElementById("flasher").textContent;
	function pick(name, value) {
		const input = all().find((e) => e.tagName === "INPUT" && e.attrs.name === name && (value === undefined || e.value === value));
		assert.ok(input, `no ${name} choice ${value}`);
		input.checked = true;
		input.fire("change");
	}
	/// Ticks "Show advanced options" on the choose step.
	function advanced() {
		const box = all().find((e) => e.tagName === "INPUT" && e.attrs.id === "advanced-options");
		assert.ok(box, "no advanced options checkbox");
		if (!box.checked) {
			box.checked = true;
			box.fire("change");
		}
	}
	async function click(re) {
		const button = all().find((e) => e.tagName === "BUTTON" && re.test(e.textContent));
		assert.ok(button, `no button ${re} (step ${globalThis.flasherState.step}, error ${globalThis.flasherState.error})`);
		assert.ok(!button.disabled, `${re} is disabled`);
		button.click();
		await idle();
	}
	/// Waits up to @p ms for @p condition() to hold.
	async function until(condition, what, ms = 10000) {
		for (let waited = 0; waited < ms; waited += 20) {
			if (condition()) return;
			await new Promise((r) => setTimeout(r, 20));
		}
		assert.fail(`timed out waiting for ${what} (step ${globalThis.flasherState.step}, error ${globalThis.flasherState.error})`);
	}
	/// Picks @p files (File objects) in the first enabled file input; @p which selects among several.
	async function choose(files, which = 0) {
		const inputs = all().filter((e) => e.tagName === "INPUT" && e.attrs.type === "file" && !e.disabled);
		assert.ok(inputs[which], "no file input");
		inputs[which].files = files;
		inputs[which].fire("change");
		await new Promise((r) => setTimeout(r, 0));
		await idle();
	}
	return { body, downloads, store, session, fetched, all, idle, text, pick, click, until, advanced, choose };
}
