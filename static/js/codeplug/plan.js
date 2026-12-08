// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Henri Lavikainen
//
// What to read and what to write. A read takes the fixed blocks and every
// bitmap first, then only the entries the bitmaps mark in use, as QDMR does,
// so a sparse codeplug reads in seconds rather than reading the whole flash.
// A write sends only the 16-byte rows that differ from what the radio holds,
// in rising address order (DeltaMM's writer requires it), and never outside
// the codeplug's ranges.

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

/// The rows to write so the radio holds @p image where it held @p base:
/// rising addresses, each checked against the codeplug's write ranges.
export function writePlan(image, base) {
	const rows = image.changedRows(base);
	for (const a of rows) {
		if (!L.rowWritable(a)) throw new PlanError(`refusing to write outside the codeplug: ${hexAddress(a)}`);
	}
	return rows;
}

/// Writes @p rows of @p image through an entered session. Before writing,
/// rows the radio should still hold as in @p base are read back and compared,
/// so a radio changed since it was read (or another radio) is not
/// overwritten. Then the rows, rising; then "END".
export async function writeCodeplug(session, image, base, rows, { onProgress = () => {} } = {}) {
	const check = rows.filter((a) => base.has(a, L.ROW));
	const total = check.length + rows.length;
	let done = 0;
	for (const a of check) {
		const now = await session.readRow(a);
		const was = base.get(a, L.ROW);
		if (now.some((x, i) => x !== was[i])) {
			throw new PlanError(
				`the radio's codeplug at ${hexAddress(a)} is not what was read before: read the radio again before writing`,
			);
		}
		onProgress(++done, total, "check");
	}
	let last = -1;
	for (const a of rows) {
		if (a <= last) throw new PlanError("rows must be written in rising order");
		if (!L.rowWritable(a)) throw new PlanError(`refusing to write outside the codeplug: ${hexAddress(a)}`);
		await session.writeRow(a, image.get(a, L.ROW));
		last = a;
		onProgress(++done, total, "write");
	}
	session.writesComplete = true;
	if (!(await session.leave({ strict: true }))) throw new ProtocolError("the radio did not confirm the write");
}

/// For an image that did not come from this radio (a file): @p radio is a
/// fresh read of the radio; the file's rows are laid over it. The caller
/// then encodes the model onto the result with the contact tables rebuilt.
export function overlay(radio, file) {
	const out = radio.clone();
	for (const a of file.addresses()) out.rows.set(a, file.rows.get(a).slice());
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
