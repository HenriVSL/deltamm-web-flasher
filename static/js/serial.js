// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Henri Lavikainen
//
// One Web Serial port as a byte link: write bytes, read an exact count with a
// timeout, drop what is waiting. The flasher and the codeplug editor both speak
// through this interface; tests pass a fake with the same methods.
//
//   interface Link {
//     write(bytes: Uint8Array): Promise<void>
//     read(count: number, timeoutMs: number): Promise<Uint8Array>  // shorter on timeout
//     discard(): void
//     close(): Promise<void>
//   }

/// USB IDs the D878UVII shows in normal use, in update mode and under DeltaMM.
export const RADIO_FILTERS = [{ usbVendorId: 0x28e9, usbProductId: 0x018a }];

export function serialSupported() {
	return typeof navigator !== "undefined" && "serial" in navigator;
}

/// Asks the visitor to pick the radio's port. Throws if they cancel.
export async function requestPort() {
	return navigator.serial.requestPort({ filters: RADIO_FILTERS });
}

/// Ports this site was allowed to open before, still plugged in.
export async function knownPorts() {
	if (!serialSupported()) return [];
	return navigator.serial.getPorts();
}

export class SerialLink {
	/// Opens @p port. The radio is a USB CDC device, so the rate is ignored by it.
	static async open(port, { baudRate = 921600 } = {}) {
		await port.open({ baudRate, bufferSize: 65536 });
		const link = new SerialLink(port);
		link.#pump();
		return link;
	}

	#port;
	#reader = null;
	#buffer = new Uint8Array(0);
	#waiter = null;
	#closed = false;
	#error = null;

	constructor(port) {
		this.#port = port;
	}

	get port() {
		return this.#port;
	}

	get closed() {
		return this.#closed;
	}

	async write(bytes) {
		if (this.#closed) throw new Error(this.#error ? `port closed: ${this.#error.message}` : "port closed");
		const writer = this.#port.writable.getWriter();
		try {
			await writer.write(bytes);
		} finally {
			writer.releaseLock();
		}
	}

	/// Resolves with @p count bytes, or with what arrived when @p timeoutMs ran out.
	read(count, timeoutMs) {
		if (this.#buffer.length >= count || this.#closed) return Promise.resolve(this.#take(count));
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
		this.#closed = true;
		try {
			await this.#reader?.cancel();
		} catch {
			// The port may already be gone.
		}
		try {
			await this.#port.close();
		} catch {
			// Same.
		}
	}

	#take(count) {
		const n = Math.min(count, this.#buffer.length);
		const out = this.#buffer.slice(0, n);
		this.#buffer = this.#buffer.slice(n);
		return out;
	}

	async #pump() {
		while (!this.#closed && this.#port.readable) {
			this.#reader = this.#port.readable.getReader();
			try {
				for (;;) {
					const { value, done } = await this.#reader.read();
					if (done) break;
					if (value?.length) {
						const joined = new Uint8Array(this.#buffer.length + value.length);
						joined.set(this.#buffer);
						joined.set(value, this.#buffer.length);
						this.#buffer = joined;
						if (this.#waiter && this.#buffer.length >= this.#waiter.count) this.#waiter.done();
					}
				}
			} catch (error) {
				// A lost device ends the loop below; a framing error just restarts the reader.
				this.#error = error;
			} finally {
				this.#reader.releaseLock();
				this.#reader = null;
			}
			if (this.#error && /lost|disconnect|NetworkError/i.test(String(this.#error.name) + this.#error.message)) break;
		}
		this.#closed = true;
		this.#waiter?.done();
	}
}

/// A link in memory for tests and the practice mode: @p respond(bytes, link)
/// is called with every write and may call link.feed() with the reply.
export class FakeLink {
	#buffer = new Uint8Array(0);
	#waiter = null;
	written = [];
	closed = false;

	constructor(respond) {
		this.respond = respond;
	}

	feed(bytes) {
		const joined = new Uint8Array(this.#buffer.length + bytes.length);
		joined.set(this.#buffer);
		joined.set(bytes, this.#buffer.length);
		this.#buffer = joined;
		if (this.#waiter && this.#buffer.length >= this.#waiter.count) this.#waiter.done();
	}

	async write(bytes) {
		if (this.closed) throw new Error("port closed");
		this.written.push(Uint8Array.from(bytes));
		await this.respond?.(Uint8Array.from(bytes), this);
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
		this.lose();
	}

	/// The far end went away (a radio that restarts, a cable pulled): reads end at once.
	lose() {
		this.closed = true;
		this.#waiter?.done();
	}

	#take(count) {
		const n = Math.min(count, this.#buffer.length);
		const out = this.#buffer.slice(0, n);
		this.#buffer = this.#buffer.slice(n);
		return out;
	}
}
