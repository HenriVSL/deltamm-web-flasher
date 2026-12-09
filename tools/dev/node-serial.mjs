// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Henri Lavikainen
//
// The Link interface (static/js/serial.js) over a serial device in Node, for
// running the pages' own modules against a real radio from a terminal. Linux
// and macOS: the device is put in raw mode with stty.

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import tty from "node:tty";

export class NodeSerialLink {
	#fd;
	#stream;
	#buffer = new Uint8Array(0);
	#waiter = null;
	closed = false;

	static open(path) {
		const flag = process.platform === "darwin" ? "-f" : "-F";
		execFileSync("stty", [flag, path, "raw", "-echo", "-hupcl", "115200"]);
		const fd = fs.openSync(path, fs.constants.O_RDWR | fs.constants.O_NOCTTY);
		return new NodeSerialLink(fd);
	}

	constructor(fd) {
		this.#fd = fd;
		this.#stream = new tty.ReadStream(fd);
		this.#stream.setRawMode(true);
		this.#stream.on("data", (chunk) => {
			const joined = new Uint8Array(this.#buffer.length + chunk.length);
			joined.set(this.#buffer);
			joined.set(chunk, this.#buffer.length);
			this.#buffer = joined;
			if (this.#waiter && this.#buffer.length >= this.#waiter.count) this.#waiter.done();
		});
		const end = () => {
			this.closed = true;
			this.#waiter?.done();
		};
		this.#stream.on("error", end);
		this.#stream.on("close", end);
	}

	async write(bytes) {
		if (this.closed) throw new Error("port closed");
		let at = 0;
		while (at < bytes.length) at += fs.writeSync(this.#fd, bytes, at, bytes.length - at);
	}

	read(count, timeoutMs) {
		if (this.#buffer.length >= count || this.closed) return Promise.resolve(this.#take(count));
		return new Promise((resolve) => {
			const timer = setTimeout(() => {
				this.#waiter = null;
				resolve(this.#take(count));
			}, timeoutMs);
			this.#waiter = {
				count,
				done: () => {
					clearTimeout(timer);
					this.#waiter = null;
					resolve(this.#take(count));
				},
			};
		});
	}

	discard() {
		this.#buffer = new Uint8Array(0);
	}

	async close() {
		if (this.closed) return;
		this.closed = true;
		this.#stream.destroy();
	}

	#take(count) {
		const n = Math.min(count, this.#buffer.length);
		const out = this.#buffer.slice(0, n);
		this.#buffer = this.#buffer.slice(n);
		return out;
	}
}
