// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Henri Lavikainen
//
// The D878UVII's PC programming protocol, spoken by the factory firmware and
// by DeltaMM (services/src/d878uv2_programming.cpp), with the radio switched
// on normally:
//   "PROGRAM"                         enter program mode; answer "QX" 06
//   02                                identify; answer 'I', model (7), band
//                                     code (1), version (6), 06
//   'R' address:u32be length:u8       read; answer 'W', address, length,
//                                     data, sum, 06
//   'W' address:u32be 16 data sum 06  write 16 bytes; answer 06 (15 refused)
//   "END"                             leave program mode; answer 06
// The sum is the low byte of the address, length and data bytes added up.
// DeltaMM sends no answer to a read it cannot serve; the client retries.

import { ascii, hexAddress, sleep } from "../bytes.js";
import { ROW } from "./layout.js";

const ACK = 0x06;
const REFUSED = 0x15;

export const TIMEOUT = {
	enter: 2500, // DeltaMM may wait up to 1.5 s for a write of its own before answering
	reply: 1000,
	write: 3000, // a write that starts a new flash block copies the last one first
	leave: 5000, // "END" completes the block in progress
};
const ROW_ATTEMPTS = 3;

export class ProtocolError extends Error {}
export class AbortedError extends Error {
	constructor() {
		super("stopped");
	}
}

/// Low byte of the sum of @p bytes[from, to).
export function checksum(bytes, from = 0, to = bytes.length) {
	let sum = 0;
	for (let i = from; i < to; i++) sum = (sum + bytes[i]) & 0xff;
	return sum;
}

export function readFrame(address, length = ROW) {
	return Uint8Array.of(0x52, address >>> 24, (address >>> 16) & 0xff, (address >>> 8) & 0xff, address & 0xff, length);
}

export function writeFrame(address, data) {
	if (data.length !== ROW) throw new ProtocolError("writes are 16 bytes");
	const f = new Uint8Array(6 + ROW + 2);
	f.set(readFrame(address, ROW));
	f[0] = 0x57;
	f.set(data, 6);
	f[6 + ROW] = checksum(f, 1, 6 + ROW);
	f[7 + ROW] = ACK;
	return f;
}

/// The data of a read answer for @p address, or an error text.
export function checkReadReply(reply, address, length = ROW) {
	if (reply.length !== length + 8) return "no answer";
	const head = readFrame(address, length);
	if (reply[0] !== 0x57) return "unexpected answer";
	for (let i = 1; i < 6; i++) if (reply[i] !== head[i]) return "answer for another address";
	if (reply[length + 7] !== ACK) return "answer without ACK";
	if (checksum(reply, 1, 6 + length) !== reply[6 + length]) return "bad checksum";
	return null;
}

/// Parses the identify answer: {model, band, version}.
export function parseIdentity(reply) {
	if (reply.length !== 16 || reply[0] !== 0x49 || reply[15] !== ACK) return null;
	const text = (b) => String.fromCharCode(...b).replace(/\0.*$/s, "").trim();
	return { model: text(reply.subarray(1, 8)), band: reply[8], version: text(reply.subarray(9, 15)) };
}

/// One program-mode session over a Link (serial.js).
export class ProgrammingSession {
	/// @p signal: an AbortSignal checked between rows; @p log: (text) => void.
	constructor(link, { signal = null, log = () => {} } = {}) {
		this.link = link;
		this.signal = signal;
		this.log = log;
		this.active = false;
		this.identity = null;
		this.rowsRead = 0;
		this.retries = 0;
	}

	checkAbort() {
		if (this.signal?.aborted) throw new AbortedError();
	}

	/// Enters program mode; tries a few times, as the radio may be busy.
	async enter() {
		let reply = new Uint8Array(0);
		for (let attempt = 0; attempt < 3; attempt++) {
			this.checkAbort();
			this.link.discard();
			await this.link.write(ascii("PROGRAM"));
			reply = await this.link.read(3, TIMEOUT.enter);
			if (reply.length === 3 && reply[0] === 0x51 && reply[1] === 0x58 && reply[2] === ACK) {
				this.active = true;
				return;
			}
			await sleep(200);
		}
		throw new ProtocolError(
			reply.length
				? `the radio did not enter programming mode (answer ${Array.from(reply, (x) => x.toString(16).padStart(2, "0")).join(" ")})`
				: "no answer from the radio: is it switched on normally (not in update mode), and is this its programming port?",
		);
	}

	async identify() {
		this.link.discard();
		await this.link.write(Uint8Array.of(0x02));
		const reply = await this.link.read(16, TIMEOUT.reply);
		const id = parseIdentity(reply);
		if (!id) throw new ProtocolError("unexpected answer to identify");
		this.identity = id;
		return id;
	}

	/// One verified 16-byte row.
	async readRow(address) {
		let problem = "";
		for (let attempt = 0; attempt < ROW_ATTEMPTS; attempt++) {
			this.checkAbort();
			if (attempt > 0) {
				this.retries++;
				this.link.discard();
			}
			await this.link.write(readFrame(address));
			const reply = await this.link.read(ROW + 8, TIMEOUT.reply);
			problem = checkReadReply(reply, address);
			if (!problem) {
				this.rowsRead++;
				return reply.slice(6, 6 + ROW);
			}
			// A late answer may still be on its way: let it arrive before asking again.
			if (reply.length) await sleep(50);
		}
		throw new ProtocolError(`read at ${hexAddress(address)} failed: ${problem}`);
	}

	/// Reads [address, address + length) row by row into @p image.
	async readInto(image, address, length, onRow = () => {}) {
		if (address % ROW || length % ROW) throw new ProtocolError("reads go by 16-byte rows");
		for (let a = address; a < address + length; a += ROW) {
			image.putRow(a, await this.readRow(a));
			onRow(a);
		}
	}

	/// Writes one row. Never retried: a late answer to a first try could be
	/// taken for the answer to the next frame. Any failure leaves the session
	/// for abandon(), not leave().
	async writeRow(address, data) {
		this.checkAbort();
		this.wrote = true;
		this.link.discard();
		await this.link.write(writeFrame(address, data));
		const reply = await this.link.read(1, TIMEOUT.write);
		if (reply.length === 1 && reply[0] === ACK) return;
		if (reply.length === 1 && reply[0] === REFUSED) {
			throw new ProtocolError(`the radio refused the write at ${hexAddress(address)}`);
		}
		throw new ProtocolError(
			reply.length ? `unexpected answer ${reply[0].toString(16)} to the write at ${hexAddress(address)}` : `no answer to the write at ${hexAddress(address)}`,
		);
	}

	/// Drops the session without "END" after a write that did not complete.
	/// DeltaMM then abandons the flash block in progress after its 10 s idle
	/// time and keeps that block's previous copy; "END" would store the
	/// half-written block instead.
	abandon() {
		this.active = false;
	}

	/// Ends the session however it went: "END" after reads or a complete
	/// write, abandon() after writes that did not all go through.
	async end() {
		if (!this.active) return;
		if (this.wrote && !this.writesComplete) this.abandon();
		else await this.leave();
	}

	/// Leaves program mode. After writes, the answer says whether the radio
	/// stored them; @p strict makes a missing answer an error.
	async leave({ strict = false } = {}) {
		if (!this.active) return true;
		this.active = false;
		this.link.discard();
		await this.link.write(ascii("END"));
		const reply = await this.link.read(1, TIMEOUT.leave);
		const ok = reply.length === 1 && reply[0] === ACK;
		if (!ok && strict) {
			throw new ProtocolError(reply.length ? "the radio reported a failure when storing the codeplug" : "no answer to END");
		}
		return ok;
	}
}
