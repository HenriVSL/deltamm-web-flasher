// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Henri Lavikainen
//
// Client for the D878UVII boot loader's update mode (power on holding PTT and
// PF3, red LED blinking), over a Link (../serial.js). A port of DeltaMM's
// tools/dmm_radio/update_client.cpp (docs/update-mode.md):
//
//   "UPDATE"                         start; answer 06
//   02                               identify; answer 'I', model (8, NUL-padded),
//                                    version (6, NUL-padded), 06
//   01 addr:LE32 data[32] sum:LE16 06
//                                    write 32 bytes; sum = 16-bit sum of the
//                                    address and data bytes; answer 06. The boot
//                                    loader erases a flash page when the first
//                                    frame for it arrives, so allow 2 s.
//   18                               finish; answer 06, then the radio starts the new image
//
// Safety: write() refuses unless identify() reported the model D878UV2 on this
// client, refuses any range outside 0x08004000..0x080F5800, and stops at the
// first frame not answered with 06.

import { ascii, cString, hex, hexAddress, putLe16, putLe32, sleep } from "../bytes.js";
import { IMAGE_LIMIT_ADDRESS, IMAGE_LOAD_ADDRESS } from "./combiner.js";

export const ACK = 0x06;
export const FRAME_START = 0x01;
export const IDENTIFY = 0x02;
export const FINISH = 0x18;
export const FRAME_DATA_BYTES = 32;
export const FRAME_BYTES = 1 + 4 + FRAME_DATA_BYTES + 2 + 1;
export const EXPECTED_MODEL = "D878UV2";

const REPLY_TIMEOUT_MS = 1000;
const FRAME_TIMEOUT_MS = 2000;

/// One write frame for @p address and exactly FRAME_DATA_BYTES of @p data.
export function frame(address, data) {
	if (data.length !== FRAME_DATA_BYTES) throw new Error(`a frame carries ${FRAME_DATA_BYTES} bytes`);
	const out = new Uint8Array(FRAME_BYTES);
	out[0] = FRAME_START;
	putLe32(out, 1, address);
	out.set(data, 5);
	let sum = 0;
	for (let i = 1; i < 5 + FRAME_DATA_BYTES; i++) sum = (sum + out[i]) & 0xffff;
	putLe16(out, 5 + FRAME_DATA_BYTES, sum);
	out[FRAME_BYTES - 1] = ACK;
	return out;
}

/// An error that says where the transfer stopped (address is null before the first frame).
export class UpdateError extends Error {
	constructor(message, address = null) {
		super(message);
		this.name = "UpdateError";
		this.address = address;
	}
}

export class UpdateClient {
	/// @p link: a Link (write/read/discard/close).
	constructor(link) {
		this.link = link;
		this.identity = null;
	}

	async #expectAck(timeoutMs, what, address = null) {
		const reply = await this.link.read(1, timeoutMs);
		if (reply.length === 1 && reply[0] === ACK) return;
		throw new UpdateError(reply.length === 0 ? `no reply to ${what}` : `the radio refused ${what} (reply ${hex(reply)})`, address);
	}

	/// Starts an update session. Throws when the radio does not acknowledge.
	async start() {
		this.link.discard();
		await this.link.write(ascii("UPDATE"));
		await this.#expectAck(REPLY_TIMEOUT_MS, "the start of the update");
	}

	/// Asks the boot loader what it is. Resolves with { model, version }.
	async identify() {
		this.identity = null;
		await this.link.write(Uint8Array.of(IDENTIFY));
		const reply = await this.link.read(16, REPLY_TIMEOUT_MS);
		if (reply.length !== 16 || reply[0] !== 0x49 /* 'I' */ || reply[15] !== ACK) {
			throw new UpdateError(`unexpected identify reply ${hex(reply) || "(none)"}`);
		}
		this.identity = { model: cString(reply.subarray(1, 9)).trim(), version: cString(reply.subarray(9, 15)).trim() };
		return this.identity;
	}

	/// Writes @p image to flash from @p address on, the last frame padded with
	/// zeros. onProgress(done, total) after each acknowledged frame; an aborted
	/// @p signal stops before the next frame (the finish is then not sent).
	async write(address, image, { onProgress, signal } = {}) {
		if (this.identity?.model !== EXPECTED_MODEL) {
			throw new UpdateError(`refusing to write: the radio has not identified as ${EXPECTED_MODEL}`);
		}
		const padded = Math.ceil(image.length / FRAME_DATA_BYTES) * FRAME_DATA_BYTES;
		if (image.length === 0 || address < IMAGE_LOAD_ADDRESS || address + padded > IMAGE_LIMIT_ADDRESS) {
			throw new UpdateError(
				`refusing to write ${image.length} bytes at ${hexAddress(address)}: outside ${hexAddress(IMAGE_LOAD_ADDRESS)}..${hexAddress(IMAGE_LIMIT_ADDRESS)}`,
			);
		}
		const data = new Uint8Array(FRAME_DATA_BYTES);
		for (let offset = 0; offset < image.length; offset += FRAME_DATA_BYTES) {
			const at = address + offset;
			if (signal?.aborted) throw new UpdateError(`stopped by you before ${hexAddress(at)}`, at);
			data.fill(0);
			data.set(image.subarray(offset, offset + FRAME_DATA_BYTES));
			await this.link.write(frame(at, data));
			await this.#expectAck(FRAME_TIMEOUT_MS, `the write at ${hexAddress(at)}`, at);
			onProgress?.(Math.min(offset + FRAME_DATA_BYTES, image.length), image.length);
		}
	}

	/// Ends the session; the radio acknowledges and starts the new image.
	async finish() {
		await this.link.write(Uint8Array.of(FINISH));
		await this.#expectAck(FRAME_TIMEOUT_MS, "the end of the update");
	}
}

/// Asks the radio on @p link whether it is in update mode by starting an
/// update session, retrying for @p attempts tries (a radio that just appeared
/// may need a moment). Resolves true with the session started, false when it
/// does not answer: a radio running its factory firmware has the same USB IDs
/// and simply stays silent.
export async function probeUpdateMode(link, { attempts = 3, pauseMs = 500 } = {}) {
	const client = new UpdateClient(link);
	for (let i = 0; i < attempts; i++) {
		if (i > 0) await sleep(pauseMs);
		try {
			await client.start();
			return true;
		} catch {
			// Not in update mode (yet).
		}
	}
	return false;
}
