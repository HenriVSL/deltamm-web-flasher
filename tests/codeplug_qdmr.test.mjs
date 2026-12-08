// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Henri Lavikainen
//
// QDMR YAML export and import of the covered codeplug parts.

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { sampleImage } from "../static/js/codeplug/fakeradio.js";
import { decode, encode } from "../static/js/codeplug/model.js";
import { exportQdmr, importQdmr, QdmrError } from "../static/js/codeplug/qdmr.js";
import { parse, Tag } from "../static/js/codeplug/yaml.js";
import { writePlan } from "../static/js/codeplug/plan.js";

// The model without what only says where it came from.
function content(m) {
	return JSON.parse(
		JSON.stringify({ ...m, origSlots: undefined, meta: undefined, contactOrder: undefined }, (k, v) =>
			k === "_orig" || k === "id" || k === "_base" ? undefined : v,
		),
	);
}
const zonesOf = (m) => m.zones.map((z) => ({ name: z.name, members: z.members, hidden: z.hidden }));
const withoutZones = (m) => ({ ...content(m), zones: undefined, settings: { ...content(m).settings, zoneA: undefined, zoneB: undefined } });

test("export writes QDMR's structure", () => {
	const doc = parse(exportQdmr(decode(sampleImage())));
	assert.equal(doc.version, "0.15.1");
	assert.equal(doc.settings.defaultID, "id1");
	assert.equal(doc.channels.length, 7);
	const fm = doc.channels[2].fm;
	assert.equal(fm.name, "Repeater A");
	assert.equal(fm.rxFrequency, "145.6250 MHz");
	assert.equal(fm.txFrequency, "145.0250 MHz");
	assert.deepEqual(fm.txTone, { ctcss: "88.5 Hz" });
	const dmr = doc.channels[4].dmr;
	assert.equal(dmr.timeSlot, "TS2");
	assert.equal(dmr.contact, "cont1");
	assert.equal(dmr.groupList, "grp1");
	assert.ok(dmr.roaming instanceof Tag && dmr.roaming.tag === "!default");
	assert.equal(doc.channels[6].dmr.roaming, undefined); // excluded from roaming
	assert.deepEqual(doc.zones[0].A, ["ch1", "ch2", "ch3", "ch4"]);
	assert.deepEqual(doc.contacts[3].dmr, { id: "cont4", name: "Friend", ring: false, type: "PrivateCall", number: 7654321 });
	assert.deepEqual(doc.roamingChannels[0], { id: "rch1", name: "R1", rxFrequency: "439.1000 MHz", txFrequency: "431.5000 MHz", colorCode: 1, timeSlot: "TS1" });
	assert.equal(doc.roamingChannels[1].colorCode, undefined);
	assert.deepEqual(doc.roamingZones[0].channels, ["rch1", "rch2"]);
	assert.equal(doc.settings.anytone.roamingSettings.defaultZone, "roam1");
});

test("export, then import onto the same codeplug, changes nothing", () => {
	const img = sampleImage();
	const m = decode(img);
	const yaml = exportQdmr(m);
	const target = decode(img);
	assert.deepEqual(importQdmr(target, yaml), []);
	assert.deepEqual(withoutZones(target), withoutZones(m));
	assert.deepEqual(zonesOf(target), zonesOf(m));
	const out = encode(target, img.clone());
	assert.deepEqual(writePlan(out, img), []);
});

test("import reads QDMR's forms: DCS, tags, older keys, references", () => {
	const yaml = `---
version: 0.12.0
settings:
  introLine1: HELLO
  defaultID: id1
radioIDs:
  - dmr: {id: id1, name: Me, number: 2621370}
contacts:
  - dmr: {id: cont1, name: Local, ring: false, type: GroupCall, number: 9}
  - dtmf: {id: dtmf1, name: X, number: "123"}
groupLists:
  - {id: grp1, name: Local, contacts: [cont1, cont99]}
channels:
  - digital:
      id: ch1
      name: L9 Test
      rxFrequency: 439.5625
      txFrequency: 431.9625
      colorCode: 1
      timeSlot: TS2
      groupList: grp1
      contact: cont1
      power: !<!default> ""
      roaming: !<!default> ""
  - analog:
      id: ch2
      name: FM DCS
      rxFrequency: 145.5 MHz
      txFrequency: 145.5 MHz
      rxTone: {dcs: i023}
      txTone: {dcs: n754}
      bandwidth: Narrow
      scanList: scan1
  - m17: {id: ch3, name: M17, rxFrequency: 433.5}
zones:
  - id: zone1
    name: Home
    A: [ch1, ch2]
    B: [ch1]
scanLists:
  - {id: scan1, name: S, primary: !selected "", channels: [ch2, ch1]}
...
`;
	const m = decode(sampleImage());
	const warnings = importQdmr(m, yaml);
	assert.ok(warnings.some((w) => /cont99/.test(w)));
	assert.ok(warnings.some((w) => /m17/.test(w)));
	assert.ok(warnings.some((w) => /list B/.test(w)));
	assert.equal(m.settings.intro1, "HELLO");
	assert.equal(m.settings.primaryNumber, 2621370);
	assert.deepEqual(m.contacts.map((c) => c.name), ["Local"]);
	assert.deepEqual(m.groupLists[0].members, [0]);
	const [d, f] = m.channels;
	assert.equal(m.channels.length, 2);
	assert.equal(d.rxHz, 439562500);
	assert.equal(d.mode, 1);
	assert.equal(d.timeSlot, 2);
	assert.equal(d.roaming, true);
	assert.equal(d.power, 2);
	assert.deepEqual(f.rxTone, { dcs: 0o23, inverted: true });
	assert.deepEqual(f.txTone, { dcs: 0o754, inverted: false });
	assert.equal(f.wide, false);
	assert.equal(f.scanList, 0);
	assert.deepEqual(m.scanLists[0], { slot: 0, name: "S", members: [1, 0], primary: "selected", secondary: null });
	assert.deepEqual(m.zones[0].members, [0, 1]);
	// and it encodes
	const back = decode(encode(m, sampleImage()));
	assert.equal(back.channels[1].name, "FM DCS");
	assert.deepEqual(back.channels[1].rxTone, { dcs: 0o23, inverted: true });
});

test("import refuses what the radio cannot hold", () => {
	const m = decode(sampleImage());
	assert.throws(() => importQdmr(m, "channels:\n  - fm: {id: ch1, name: X, rxFrequency: 27.5}\n"), QdmrError);
	assert.throws(() => importQdmr(decode(sampleImage()), "- just a list\n"), QdmrError);
	assert.throws(() => importQdmr(decode(sampleImage()), "a: [\n"), QdmrError);
});

// A real codeplug, if one is on this computer: only its shape is checked.
const REAL = "/home/hene/Documents/AnytoneSoftware/codeplugs/plug-20261029-4000.yaml";
test("a real QDMR codeplug imports, encodes and exports again", { skip: !fs.existsSync(REAL) && "no local codeplug" }, () => {
	const img = sampleImage();
	const m = decode(img);
	importQdmr(m, fs.readFileSync(REAL, "utf8"));
	assert.ok(m.channels.length > 0 && m.zones.length > 0);
	const once = decode(encode(m, img.clone()));
	assert.deepEqual(withoutZones(once), withoutZones(m));
	assert.deepEqual(zonesOf(once), zonesOf(m));
	const again = decode(img);
	importQdmr(again, exportQdmr(once));
	assert.deepEqual(withoutZones(again), withoutZones(once));
});
