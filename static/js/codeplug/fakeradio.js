// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Henri Lavikainen
//
// A radio in memory for the practice mode (codeplug/#sim) and the tests: it
// answers the programming protocol over a FakeLink (serial.js) the way
// DeltaMM does, holds a small invented codeplug and takes writes under the
// same rules as DeltaMM's codeplug writer (inside the codeplug ranges, in
// rising order). What a write does to the rest of its 128 KB block follows
// blockRewrite: "deltamm" keeps the rows not written (DeltaMM copies them
// from the block's valid copy); "factory" erases them at "END", as the
// factory firmware does: a block written to keeps only the rows written to
// it in that session.

import { FakeLink } from "../serial.js";
import { CodeplugImage } from "./image.js";
import * as L from "./layout.js";
import { addEntry, decode, encode } from "./model.js";
import { makeRecord } from "./dmm_prefs.js";
import { checksum } from "./protocol.js";

const ACK = 0x06;
const PAGE = 2048;

/// An empty codeplug: the fixed blocks with no entry in use. Only good for
/// the practice radio; a real codeplug starts from a read of the radio.
export function emptyImage() {
	const img = new CodeplugImage();
	for (const [a, n] of L.FIXED_RANGES) img.create(a, n, 0);
	img.set(L.CONTACT_BITMAP, new Uint8Array(L.CONTACT_BITMAP_BYTES).fill(0xff)); // inverted: none in use
	img.set(L.ZONE_SELECTIONS, new Uint8Array(0x400).fill(0xff));
	const s = img.get(L.SETTINGS, 0x100);
	s[0x6f] = 0xff; // no priority zones
	s[0x70] = 0xff;
	img.set(L.SETTINGS, s);
	const aprs = new Uint8Array(16);
	for (let i = 0; i < 8; i++) {
		aprs[i * 2] = L.APRS_CURRENT_CHANNEL & 0xff;
		aprs[i * 2 + 1] = L.APRS_CURRENT_CHANNEL >> 8;
	}
	img.set(L.APRS_SETTINGS + 0x40, aprs);
	img.set(L.DMM_PREFS, new Uint8Array(L.DMM_PREFS_BYTES).fill(0xff)); // no DeltaMM record, as on a radio DeltaMM never wrote it on
	return img;
}

/// The 128 bytes of a DeltaMM preferences record for the practice radio:
/// null or "absent" none (all 0xFF), "invalid" one with a wrong checksum,
/// an object of field values (dmm_prefs.FIELDS keys, as parseRecord gives
/// them) a valid record holding them, or the bytes themselves.
export function practiceRecord(dmmPrefs) {
	if (dmmPrefs == null || dmmPrefs === "absent") return new Uint8Array(L.DMM_PREFS_BYTES).fill(0xff);
	if (dmmPrefs instanceof Uint8Array) return Uint8Array.from(dmmPrefs);
	if (dmmPrefs === "invalid") {
		const r = makeRecord({ frequencyOffset: 1000 });
		r[L.DMM_PREFS_BYTES - 1] ^= 0xff;
		return r;
	}
	return makeRecord(dmmPrefs);
}

/// The practice codeplug: invented channels, zones and contacts.
export function sampleImage() {
	const base = emptyImage();
	const m = decode(base);
	m.settings.intro1 = "PRACTICE";
	m.settings.intro2 = "RADIO";
	m.settings.primaryNumber = 1234567;
	m.settings.primaryName = "Practice";
	addEntry(m, "radioIds", { name: "Practice", number: 1234567 });
	const tg = (name, number) => addEntry(m, "contacts", { name, number, type: 1 }).slot;
	const local = tg("Local", 9);
	const world = tg("Worldwide", 91);
	const regional = tg("Regional", 8);
	addEntry(m, "contacts", { name: "Friend", number: 7654321, type: 0 });
	const gl = addEntry(m, "groupLists", { name: "Local TGs", members: [local, regional] }).slot;
	const fm = (name, rx, tx = rx, extra = {}) => addEntry(m, "channels", { name, rxHz: rx, txHz: tx, mode: 0, ...extra }).slot;
	const dmr = (name, rx, tx, contact, extra = {}) =>
		addEntry(m, "channels", { name, rxHz: rx, txHz: tx, mode: 1, wide: false, contact, groupList: gl, ...extra }).slot;
	const s1 = fm("Simplex 1", 145500000);
	const s2 = fm("Simplex 2", 145525000);
	const rptA = fm("Repeater A", 145625000, 145025000, { txTone: { ctcss: 885 } });
	const pmr = fm("UHF Simplex", 433500000, 433500000, { wide: false });
	const d1 = dmr("DMR Local", 439100000, 431500000, local, { timeSlot: 2 });
	const d2 = dmr("DMR World", 439100000, 431500000, world, { timeSlot: 1 });
	const d3 = dmr("DMR Simplex", 433450000, 433450000, local, { roaming: false });
	addEntry(m, "zones", { name: "Analog", members: [s1, s2, rptA, pmr] });
	addEntry(m, "zones", { name: "Digital", members: [d1, d2, d3] });
	addEntry(m, "scanLists", { name: "Calling", members: [s1, s2, rptA] });
	const r1 = addEntry(m, "roamingChannels", { name: "R1", rxHz: 439100000, txHz: 431500000, colorCode: 1 }).slot;
	const r2 = addEntry(m, "roamingChannels", { name: "R2", rxHz: 439125000, txHz: 431525000 }).slot;
	addEntry(m, "roamingZones", { name: "Network", members: [r1, r2] });
	m.settings.zoneA = m.zones[0].id;
	m.settings.zoneB = m.zones[1].id;
	m.settings.roamingZone = 0;
	return encode(m, base);
}

/// A practice radio. memory: CodeplugImage; unheld rows read as 0xFF, like
/// erased flash.
export class FakeRadio {
	/// dmmPrefs: DeltaMM's preferences record put into memory
	/// (practiceRecord); left out, memory keeps what it holds there.
	constructor({ memory = sampleImage(), model = L.MODEL, version = "V100", delayMs = 0, blockRewrite = "deltamm", dmmPrefs } = {}) {
		if (!["deltamm", "factory"].includes(blockRewrite)) throw new Error(`unknown blockRewrite ${blockRewrite}`);
		this.memory = memory;
		if (dmmPrefs !== undefined) {
			memory.create(L.DMM_PREFS, L.DMM_PREFS_BYTES, 0xff);
			memory.set(L.DMM_PREFS, practiceRecord(dmmPrefs));
		}
		this.blockRewrite = blockRewrite;
		this.sessionWrites = new Set(); // rows written since PROGRAM
		this.model = model;
		this.version = version;
		this.delayMs = delayMs;
		this.program = false;
		this.buffer = [];
		this.matched = 0;
		this.writes = []; // addresses written, in order
		this.reads = 0;
		this.sessions = 0;
		this.faults = { corruptReads: 0, refuseWrites: false, silent: false };
		this.lastPage = -1;
		this.link = new FakeLink((bytes, link) => this.receive(bytes, link));
	}

	async receive(bytes, link) {
		if (this.faults.silent) return;
		if (this.delayMs) await new Promise((r) => setTimeout(r, this.delayMs));
		for (const b of bytes) this.byte(b, link);
	}

	byte(b, link) {
		if (!this.program) {
			const enter = "PROGRAM";
			this.matched = b === enter.charCodeAt(this.matched) ? this.matched + 1 : b === 0x50 ? 1 : 0;
			if (this.matched === enter.length) {
				this.matched = 0;
				this.program = true;
				this.buffer = [];
				this.lastPage = -1;
				this.sessionWrites.clear();
				this.sessions++;
				link.feed(Uint8Array.of(0x51, 0x58, ACK));
			}
			return;
		}
		const c = this.buffer;
		c.push(b);
		const first = c[0];
		if (first === 0x02) {
			c.length = 0;
			const id = new Uint8Array(16);
			id[0] = 0x49;
			for (let i = 0; i < 7; i++) id[1 + i] = this.model.charCodeAt(i) || 0;
			id[8] = 0x03;
			for (let i = 0; i < 6; i++) id[9 + i] = this.version.charCodeAt(i) || 0;
			id[15] = ACK;
			link.feed(id);
		} else if (first === 0x52) {
			if (c.length < 6) return;
			const address = ((c[1] << 24) | (c[2] << 16) | (c[3] << 8) | c[4]) >>> 0, length = c[5];
			c.length = 0;
			if (length === 0 || length > 64) return;
			const reply = new Uint8Array(8 + length);
			reply.set([0x57, address >>> 24, (address >>> 16) & 0xff, (address >>> 8) & 0xff, address & 0xff, length]);
			for (let i = 0; i < length; i += 16) {
				const row = this.memory.rows.get(address + i - ((address + i) % 16));
				for (let j = 0; j < 16 && i + j < length; j++) reply[6 + i + j] = row ? row[(address + i + j) % 16] : 0xff;
			}
			reply[6 + length] = checksum(reply, 1, 6 + length);
			reply[7 + length] = ACK;
			if (this.faults.corruptReads > 0) {
				this.faults.corruptReads--;
				reply[6 + length] ^= 0xff;
			}
			this.reads++;
			link.feed(reply);
		} else if (first === 0x57) {
			if (c.length < 24) return;
			const address = ((c[1] << 24) | (c[2] << 16) | (c[3] << 8) | c[4]) >>> 0;
			const ok = c[5] === 16 && c[22] === checksum(c, 1, 22) && c[23] === ACK && this.accept(address);
			if (ok) {
				this.memory.rows.set(address, Uint8Array.from(c.slice(6, 22)));
				this.writes.push(address);
				this.sessionWrites.add(address);
			}
			c.length = 0;
			link.feed(Uint8Array.of(ok ? ACK : 0x15));
		} else if (first === 0x45) {
			const want = "END";
			if (c[c.length - 1] !== want.charCodeAt(c.length - 1)) c.length = 0;
			else if (c.length === want.length) {
				c.length = 0;
				this.program = false;
				if (this.blockRewrite === "factory") this.rewriteBlocks();
				link.feed(Uint8Array.of(ACK));
			}
		} else {
			c.length = 0;
		}
	}

	// The factory firmware at "END": each block written to holds only the
	// rows written to it in the session; the rest reads 0xFF.
	rewriteBlocks() {
		const blocks = new Set([...this.sessionWrites].map((a) => a - (a % L.BLOCK_BYTES)));
		for (const a of [...this.memory.rows.keys()]) {
			if (blocks.has(a - (a % L.BLOCK_BYTES)) && !this.sessionWrites.has(a)) this.memory.rows.delete(a);
		}
		this.sessionWrites.clear();
	}

	// DeltaMM's writer: codeplug ranges, first block of a pair, rising pages.
	accept(address) {
		if (this.faults.refuseWrites || !L.rowWritable(address)) return false;
		const page = Math.floor(address / PAGE);
		if (page < this.lastPage) return false;
		this.lastPage = page;
		return true;
	}
}
