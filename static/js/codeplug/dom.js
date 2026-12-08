// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Henri Lavikainen
//
// h("button", {class: "primary", onclick}, "Read") builds an element:
// on* attributes become listeners, null and false attributes are left out,
// children may be strings, nodes, arrays or null.

export function h(tag, attrs = {}, ...children) {
	const el = document.createElement(tag);
	for (const [k, v] of Object.entries(attrs ?? {})) {
		if (v == null || v === false) continue;
		if (k.startsWith("on") && typeof v === "function") el.addEventListener(k.slice(2), v);
		else if (k === "value" && "value" in el) el.value = v;
		else if (k === "checked" || k === "selected" || k === "disabled") el[k] = !!v;
		else el.setAttribute(k, v === true ? "" : String(v));
	}
	append(el, children);
	return el;
}

function append(el, children) {
	for (const c of children) {
		if (c == null || c === false) continue;
		if (Array.isArray(c)) append(el, c);
		else el.append(c instanceof Node ? c : document.createTextNode(String(c)));
	}
}

export const $ = (sel, root = document) => root.querySelector(sel);
