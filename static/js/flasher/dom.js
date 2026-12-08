// SPDX-License-Identifier: MIT
// Copyright (c) 2026 The RadioFoundry Authors
// Copyright (c) 2026 Henri Lavikainen
//
// DOM helpers for the flasher page. h() is adapted from the DM32 Web CPS &
// Flasher's static/js/flasher/dom.js.

/// Makes an element: h("p", { class: "note" }, "text", child, ...). Attributes
/// starting with "on" become event listeners; false/null/undefined are skipped.
export function h(tag, attrs = {}, ...children) {
	const el = document.createElement(tag);
	for (const [k, v] of Object.entries(attrs || {})) {
		if (v === false || v === null || v === undefined) continue;
		if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
		else if (k === "class") el.className = v;
		else if (k === "checked" || k === "disabled" || k === "value") el[k] = v;
		else el.setAttribute(k, v === true ? "" : v);
	}
	for (const c of children.flat(Infinity)) if (c !== null && c !== undefined && c !== false) el.append(c instanceof Node ? c : String(c));
	return el;
}

/// "1.2 MB", "640 KB", "512 bytes".
export function size(bytes) {
	if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(2)} MB`;
	if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
	return `${bytes} bytes`;
}

/// "1 min 05 s", "12 s".
export function duration(seconds) {
	if (!isFinite(seconds) || seconds < 0) return "…";
	const s = Math.round(seconds);
	return s >= 60 ? `${Math.floor(s / 60)} min ${String(s % 60).padStart(2, "0")} s` : `${s} s`;
}

/// A progress bar with a line of text under it: done/total, speed, time left.
/// update(done, total) redraws at most every 100 ms (and always at the end).
export function progressView(label) {
	const bar = h("progress", { max: 1, value: 0 });
	const text = h("div", { class: "muted small" }, "Starting…");
	const title = h("div", { class: "progress-label" }, label);
	const el = h("div", { class: "progress-view" }, title, bar, text);
	const started = performance.now();
	let shown = 0;
	return {
		el,
		setLabel: (t) => (title.textContent = t),
		update(done, total) {
			const now = performance.now();
			if (done < total && now - shown < 100) return;
			shown = now;
			const elapsed = (now - started) / 1000;
			const rate = done / Math.max(elapsed, 0.001);
			bar.value = total ? done / total : 0;
			text.textContent = `${size(done)} of ${size(total)} · ${size(rate)}/s · ${done >= total ? `done in ${duration(elapsed)}` : `about ${duration((total - done) / Math.max(rate, 1))} left`}`;
		},
	};
}
