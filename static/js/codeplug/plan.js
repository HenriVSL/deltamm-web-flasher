// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Henri Lavikainen
//
// What to read and what to write. A read takes the fixed blocks and every
// bitmap first, then only the entries the bitmaps mark in use, as QDMR does,
// so a sparse codeplug reads in seconds rather than reading the whole flash.
// A write starts from the 16-byte rows that differ from what the radio
// holds, but sends every row that holds data in each 128 KB flash block
// those rows fall in: the factory firmware starts a block it is written to
// afresh and keeps only the rows written to it in that session (seen on a
// real radio: one renamed channel erased every other channel of its block).
// DeltaMM copies the rest of a block itself, so it does not need this, but
// takes it the same. Rows go in rising address order (DeltaMM's writer
// requires it) and never outside the codeplug's ranges.

import { hexAddress } from "../bytes.js";
import { CodeplugImage } from "./image.js";
import * as L from "./layout.js";
import { usedSlots } from "./model.js";
import { ProtocolError } from "./protocol.js";

export class PlanError extends Error {}

/// Merges [address, length] ranges into sorted, non-overlapping row ranges.
export function mergeRanges(ranges) {
	const rows = ranges
		.map(([a, n]) => [a - (a % L.ROW), Math.ceil((a + n) / L.ROW) * L.ROW])
		.sort((x, y) => x[0] - y[0]);
	const out = [];
	for (const [a, end] of rows) {
		const last = out[out.length - 1];
		if (last && a <= last[1]) last[1] = Math.max(last[1], end);
		else out.push([a, end]);
	}
	return out.map(([a, end]) => [a, end - a]);
}

/// The second part of a read: the entries in use, by the bitmaps in @p image.
export function entryRanges(image) {
	const r = [];
	for (const i of usedSlots(image, "channels")) {
		r.push([L.channelAddress(i), L.CHANNEL_BYTES], [L.channelAddress(i) + L.CHANNEL_EXT_OFFSET, L.CHANNEL_BYTES]);
	}
	for (const i of usedSlots(image, "zones")) {
		r.push([L.ZONE_NAMES + i * L.ZONE_NAME_STRIDE, L.ZONE_NAME_STRIDE], [L.ZONE_CHANNELS + i * L.ZONE_CHANNELS_STRIDE, L.ZONE_CHANNELS_STRIDE]);
	}
	for (const i of usedSlots(image, "radioIds")) r.push([L.RADIO_IDS + i * L.RADIO_ID_BYTES, L.RADIO_ID_BYTES]);
	const contacts = usedSlots(image, "contacts");
	for (const i of contacts) r.push([L.contactGroupAddress(i), L.CONTACT_GROUP_BYTES]);
	if (contacts.length) {
		r.push([L.CONTACT_INDEX, contacts.length * 4]);
		r.push([L.CONTACT_IDS, (contacts.length + 1) * L.CONTACT_ID_BYTES]);
	}
	for (const i of usedSlots(image, "groupLists")) r.push([L.GROUP_LISTS + i * L.GROUP_LIST_STRIDE, L.GROUP_LIST_BYTES]);
	for (const i of usedSlots(image, "scanLists")) r.push([L.scanListAddress(i), L.SCAN_LIST_BYTES]);
	for (const i of usedSlots(image, "roamingChannels")) r.push([L.ROAMING_CHANNELS + i * L.ROAMING_CHANNEL_BYTES, L.ROAMING_CHANNEL_BYTES]);
	for (const i of usedSlots(image, "roamingZones")) r.push([L.ROAMING_ZONES + i * L.ROAMING_ZONE_BYTES, L.ROAMING_ZONE_BYTES]);
	return mergeRanges(r);
}

const rowCount = (ranges) => ranges.reduce((n, [, len]) => n + len / L.ROW, 0);

/// Reads the codeplug through an entered ProgrammingSession.
/// @p onProgress(done, total, phase) in rows.
export async function readCodeplug(session, { onProgress = () => {} } = {}) {
	const image = new CodeplugImage();
	const fixed = mergeRanges(L.FIXED_RANGES);
	const fixedRows = rowCount(fixed);
	let done = 0;
	for (const [a, n] of fixed) {
		await session.readInto(image, a, n, () => onProgress(++done, fixedRows, "tables"));
	}
	const entries = entryRanges(image).filter(([a, n]) => !image.has(a, n));
	const total = fixedRows + rowCount(entries);
	for (const [a, n] of entries) {
		for (let at = a; at < a + n; at += L.ROW) {
			if (!image.has(at, L.ROW)) image.putRow(at, await session.readRow(at));
			onProgress(++done, total, "entries");
		}
	}
	return image;
}

/// The rows that change so the radio holds @p image where it held @p base:
/// rising addresses, each checked against the codeplug's write ranges. The
/// write itself sends more: see writeCodeplug().
export function writePlan(image, base) {
	const rows = image.changedRows(base);
	for (const a of rows) {
		if (!L.rowWritable(a)) throw new PlanError(`refusing to write outside the codeplug: ${hexAddress(a)}`);
	}
	return rows;
}

/// The 128 KB flash blocks @p rows fall in, rising.
export function touchedBlocks(rows) {
	const blocks = new Set(rows.map((a) => a - (a % L.BLOCK_BYTES)));
	return [...blocks].sort((a, b) => a - b);
}

/// Every row of @p block that may be written: the whole block but its last
/// row, which holds DeltaMM's copy markers (layout.rowWritable).
export function blockRows(block) {
	const out = [];
	for (let a = block; a < block + L.BLOCK_BYTES; a += L.ROW) if (L.rowWritable(a)) out.push(a);
	return out;
}

/// Rows read per touched block before a write.
export const BLOCK_ROWS = (L.BLOCK_BYTES - L.ROW) / L.ROW;

const erased = (row) => row.every((x) => x === 0xff);
const sameRow = (a, b) => a.every((x, i) => x === b[i]);

/// What a write of @p rows (writePlan) involves, for the confirmation:
/// {changed, blocks, blockReads, known}. known is how many rows the write
/// re-sends of those the editor holds; rows of the same blocks that only
/// the radio holds come on top, and are known after the blocks are read.
export function writeSummary(image, base, rows) {
	const blocks = touchedBlocks(rows);
	const changed = new Set(rows);
	let known = 0;
	for (const a of image.addresses()) {
		if (!blocks.includes(a - (a % L.BLOCK_BYTES)) || !L.rowWritable(a)) continue;
		if (changed.has(a) || !erased(image.rows.get(a))) known++;
	}
	return { changed: rows.length, blocks, blockReads: blocks.length * BLOCK_ROWS, known };
}

/// The rows a session writes, given @p radio (Map address -> row) holding
/// every writable row of each block in @p blocks as just read: per block,
/// the row of @p image where it holds one, otherwise the radio's own row.
/// Rows erased (0xFF) in both are left out: an erased block reads 0xFF
/// anyway, and a row the edit erases is still written, since DeltaMM would
/// otherwise keep its old contents. Returns [[address, data]], rising.
export function blockWriteList(image, radio, blocks) {
	const out = [];
	for (const block of [...blocks].sort((a, b) => a - b)) {
		for (const a of blockRows(block)) {
			const now = radio.get(a);
			if (!now) throw new PlanError(`the radio's row at ${hexAddress(a)} was not read`);
			const want = image.rows.get(a) ?? now;
			if (erased(want) && erased(now)) continue;
			out.push([a, want]);
		}
	}
	return out;
}

/// Writes @p image through an entered session, where @p rows (writePlan)
/// are the rows that change. Before any write, every block those rows fall
/// in is read whole from the radio, and each row the editor read before
/// (@p base) is compared with it, so a radio changed since it was read (or
/// another radio) is not overwritten. Then every row holding data in those
/// blocks (blockWriteList), rising; then "END". No write is retried; a write
/// that fails leaves the session for abandon() (ProgrammingSession.end()).
/// @p onProgress(done, total, phase): phase "blocks" counts rows read,
/// "write" rows written. Resolves with {blocks, written}.
export async function writeCodeplug(session, image, base, rows, { onProgress = () => {} } = {}) {
	for (const a of rows) {
		if (!L.rowWritable(a)) throw new PlanError(`refusing to write outside the codeplug: ${hexAddress(a)}`);
	}
	const blocks = touchedBlocks(rows);
	const radio = new Map();
	const reads = blocks.length * BLOCK_ROWS;
	let done = 0;
	for (const block of blocks) {
		for (const a of blockRows(block)) {
			const now = await session.readRow(a);
			if (base.has(a, L.ROW) && !sameRow(now, base.get(a, L.ROW))) {
				throw new PlanError(
					`the radio's codeplug at ${hexAddress(a)} is not what was read before: read the radio again before writing`,
				);
			}
			radio.set(a, now);
			onProgress(++done, reads, "blocks");
		}
	}
	const list = blockWriteList(image, radio, blocks);
	let last = -1;
	done = 0;
	for (const [a, data] of list) {
		if (a <= last) throw new PlanError("rows must be written in rising order");
		if (!L.rowWritable(a)) throw new PlanError(`refusing to write outside the codeplug: ${hexAddress(a)}`);
		await session.writeRow(a, data);
		last = a;
		onProgress(++done, list.length, "write");
	}
	session.writesComplete = true;
	if (!(await session.leave({ strict: true }))) throw new ProtocolError("the radio did not confirm the write");
	return { blocks, written: list.map(([a]) => a) };
}

/// For an image that did not come from this radio (a file): @p radio is a
/// fresh read of the radio; the file's rows are laid over it. The caller
/// then encodes the model onto the result with the contact tables rebuilt.
/// DeltaMM's preferences record stays the radio's own: its frequency
/// offset corrects that one radio's reference, and a file may come from
/// another radio. Edits to it go on top (model.carryDmmPrefs).
export function overlay(radio, file) {
	const out = radio.clone();
	const own = (a) => a >= L.DMM_PREFS && a < L.DMM_PREFS + L.DMM_PREFS_BYTES && radio.has(a, L.ROW);
	for (const a of file.addresses()) if (!own(a)) out.rows.set(a, file.rows.get(a).slice());
	out.meta = { ...radio.meta };
	return out;
}

/// Short text of row ranges for the confirmation: "0x00800000-0x0080003f, ...".
export function describeRows(rows, most = 8) {
	const runs = [];
	for (const a of rows) {
		const last = runs[runs.length - 1];
		if (last && last[1] === a) last[1] = a + L.ROW;
		else runs.push([a, a + L.ROW]);
	}
	const text = runs.slice(0, most).map(([a, end]) => `${hexAddress(a)}-${hexAddress(end - 1)}`);
	if (runs.length > most) text.push(`and ${runs.length - most} more`);
	return text.join(", ");
}
