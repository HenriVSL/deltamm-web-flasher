// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Henri Lavikainen
//
// Where the AT-D878UVII keeps each part of its codeplug, as addresses of the
// radio's programming protocol. Facts from DeltaMM's reader
// (services/src/d878uv2_layout.h) and from the field notes in
// qdmr-d878uv2-codeplug-fields.md; DeltaMM and the factory firmware use the
// same layout.

export const ROW = 16; // bytes per protocol read or write

// Channels: 4000 records of 0x40 bytes, 128 per bank, banks 0x40000 apart;
// each has an extension record 0x2000 after it.
export const CHANNELS = 0x00800000;
export const CHANNEL_BANK_STRIDE = 0x00040000;
export const CHANNELS_PER_BANK = 128;
export const CHANNEL_BYTES = 0x40;
export const CHANNEL_EXT_OFFSET = 0x2000;
export const MAX_CHANNELS = 4000;
export const CHANNEL_BITMAP = 0x024c1500; // set = in use
export const CHANNEL_BITMAP_BYTES = 0x200;

export const channelAddress = (i) =>
	CHANNELS + Math.floor(i / CHANNELS_PER_BANK) * CHANNEL_BANK_STRIDE + (i % CHANNELS_PER_BANK) * CHANNEL_BYTES;

// Zones: member list (250 u16 channel indices, 0xFFFF after the last) and
// name (16 bytes in a 0x20 slot).
export const ZONE_CHANNELS = 0x01000000;
export const ZONE_CHANNELS_STRIDE = 0x200;
export const ZONE_NAMES = 0x02540000;
export const ZONE_NAME_STRIDE = 0x20;
export const MAX_ZONES = 250;
export const MAX_ZONE_MEMBERS = 250;
export const ZONE_BITMAP = 0x024c1300; // set = in use
export const HIDDEN_ZONE_BITMAP = 0x024c1360; // set = hidden
export const ZONE_SELECTIONS = 0x02500100; // u16 per zone, side A; side B 0x200 later
export const ZONE_SELECTION_B = 0x200;

// Radio IDs: 0x20 bytes each, BCD number then name at 5.
export const RADIO_IDS = 0x02580000;
export const RADIO_ID_BYTES = 0x20;
export const MAX_RADIO_IDS = 250;
export const RADIO_ID_BITMAP = 0x024c1320;
export const PRIMARY_ID = 0x02582000; // number, enabled flag at 4, name at 5

// Contacts: 0x64 bytes each, 1000 per bank, banks 0x40000 apart. Read in
// groups of four (0x190 bytes), which start on a row.
export const CONTACTS = 0x02680000;
export const CONTACT_BANK_STRIDE = 0x00040000;
export const CONTACTS_PER_BANK = 1000;
export const CONTACT_BYTES = 0x64;
export const CONTACT_GROUP = 4;
export const CONTACT_GROUP_BYTES = CONTACT_BYTES * CONTACT_GROUP;
export const MAX_CONTACTS = 10000;
export const CONTACT_BITMAP = 0x02640000; // inverted: clear = in use
export const CONTACT_BITMAP_BYTES = 0x500;
export const CONTACT_INDEX = 0x02600000; // u32 LE contact index per contact, then 0xFF
export const CONTACT_IDS = 0x04800000; // sorted 8-byte entries: (BCD ID << 1 | group), index
export const CONTACT_ID_BYTES = 8;

export const contactAddress = (i) =>
	CONTACTS + Math.floor(i / CONTACTS_PER_BANK) * CONTACT_BANK_STRIDE + (i % CONTACTS_PER_BANK) * CONTACT_BYTES;
export const contactGroupAddress = (i) =>
	CONTACTS +
	Math.floor(i / CONTACTS_PER_BANK) * CONTACT_BANK_STRIDE +
	Math.floor((i % CONTACTS_PER_BANK) / CONTACT_GROUP) * CONTACT_GROUP_BYTES;

// Receive group lists: 64 u32 LE contact indices (0xFFFFFFFF unused), name at 0x100.
export const GROUP_LISTS = 0x02980000;
export const GROUP_LIST_STRIDE = 0x200;
export const GROUP_LIST_BYTES = 0x120;
export const MAX_GROUP_LISTS = 250;
export const MAX_GROUP_MEMBERS = 64;
export const GROUP_LIST_BITMAP = 0x025c0b10;

// Scan lists: 0x90 bytes, 16 per bank; name at 0x0F, 50 u16 members at 0x20.
export const SCAN_LISTS = 0x01080000;
export const SCAN_LIST_BANK_STRIDE = 0x00040000;
export const SCAN_LISTS_PER_BANK = 16;
export const SCAN_LIST_STRIDE = 0x200;
export const SCAN_LIST_BYTES = 0x90;
export const MAX_SCAN_LISTS = 250;
export const MAX_SCAN_MEMBERS = 50;
export const SCAN_LIST_BITMAP = 0x024c1340;

export const scanListAddress = (i) =>
	SCAN_LISTS + Math.floor(i / SCAN_LISTS_PER_BANK) * SCAN_LIST_BANK_STRIDE + (i % SCAN_LISTS_PER_BANK) * SCAN_LIST_STRIDE;

// Roaming channels (0x20: rx, tx BCD, colour code, slot, name at 0x0A) and
// roaming zones (0x80: 64 u8 members, 0xFF unused, name at 0x40).
export const ROAMING_CHANNELS = 0x01040000;
export const ROAMING_CHANNEL_BYTES = 0x20;
export const MAX_ROAMING_CHANNELS = 250;
export const ROAMING_CHANNEL_BITMAP = 0x01042000;
export const ROAMING_ZONES = 0x01043000;
export const ROAMING_ZONE_BYTES = 0x80;
export const MAX_ROAMING_ZONES = 64;
export const MAX_ROAMING_MEMBERS = 64;
export const ROAMING_ZONE_BITMAP = 0x01042080;

// Settings.
export const SETTINGS = 0x02500000; // general settings, 0x100
export const BOOT_SETTINGS = 0x02500600; // intro lines at 0 and 0x10, password at 0x20
export const APRS_SETTINGS = 0x02501000; // DMR APRS channel indices at 0x40 (8 x u16)
export const SETTINGS_EXTENSION = 0x02501400;
export const APRS_CURRENT_CHANNEL = 0x0fa2;

// DeltaMM's preferences record (dmm_prefs.js; DeltaMM's layout constant
// Preferences): 128 bytes in the first channel bank's block, past its
// channels and their extension records. Codeplugs keep nothing there; the
// factory firmware ignores it. All 0xFF until DeltaMM first writes it.
export const DMM_PREFS = 0x0081e000;
export const DMM_PREFS_BYTES = 0x80;

/// Rows read first: every bitmap and the fixed blocks, [address, length].
/// What else to read follows from the bitmaps (plan.js).
export const FIXED_RANGES = [
	[ROAMING_CHANNEL_BITMAP, 0x90], // roaming channel and zone bitmaps
	[ZONE_BITMAP, 0x80], // zone, radio ID, scan list, hidden zone bitmaps
	[CHANNEL_BITMAP, CHANNEL_BITMAP_BYTES],
	[SETTINGS, 0x500], // general settings and per-zone selections
	[BOOT_SETTINGS, 0x30],
	[APRS_SETTINGS, 0x100],
	[SETTINGS_EXTENSION, 0x200],
	[PRIMARY_ID, 0x20],
	[GROUP_LIST_BITMAP, 0x20],
	[CONTACT_BITMAP, CONTACT_BITMAP_BYTES],
	[DMM_PREFS, DMM_PREFS_BYTES],
];

/// Where DeltaMM's codeplug writer takes writes, [first, end): from the first
/// channel bank to below the radio's own data, and the contact ID table.
export const WRITE_RANGES = [
	[0x00800000, 0x02f00000],
	[0x04800000, 0x04880000],
];
/// Flash blocks of 128 KB are kept in pairs; codeplugs address the first of
/// each pair, whose last 8 bytes hold the copy markers.
export const BLOCK_BYTES = 0x20000;
export const MARKER_BYTES = 8;

/// True if one row at @p address may be written: inside the ranges, in the
/// first block of a pair and clear of its markers.
export function rowWritable(address) {
	if (address % ROW !== 0) return false;
	if (!WRITE_RANGES.some(([first, end]) => address >= first && address + ROW <= end)) return false;
	if (Math.floor(address / BLOCK_BYTES) % 2 !== 0) return false;
	return (address % BLOCK_BYTES) + ROW <= BLOCK_BYTES - MARKER_BYTES;
}

/// The model string the radio answers to identify; others are refused.
export const MODEL = "D878UV2";
