#!/usr/bin/env node
// Read everything a real AXT600 lets a controller read, and write it down.
//
//   npm run inventory -- 192.168.3.3
//
// READ ONLY: it sends nothing but reads (DMP GET). It writes no setting, starts
// no scan, and touches no firmware, network or reset property. Quit Wireless
// Workbench first so the unit accepts the session.
//
// Each property is read on its own, so one the unit refuses does not hide the
// others. The result is printed and saved to inventory-axt600-<time>.json
// beside this repository (git ignores it): send it back.

import { writeFileSync } from 'node:fs';
import { Axt600NetworkLink } from '../driver/axt600-link.js';
import { SlpListener } from '../driver/slp.js';
import { cidToString, decodeString } from '../driver/acn.js';

// What to read, and how to show it. Only properties the unit offers for
// reading; none that are private or only written.
const str = (b) => decodeString(b);
const u8 = (b) => b[0];
const i8 = (b) => b.readInt8(0);
const bool = (b) => b[0] === 1;
const u32 = (b) => b.readUInt32BE(0);
const i16 = (b) => b.readInt16BE(0);
const hex = (b) => b.toString('hex');
const ip = (b) => [...b.subarray(0, 4)].join('.');
const cid = (b) => (b.length >= 16 ? cidToString(b.subarray(0, 16)) : hex(b));
const version = (b) => (b.length >= 6 ? `${b.readUInt16BE(0)}.${b.readUInt16BE(2)}.${b.readUInt16BE(4)}` : hex(b));
const mac = (b) => [...b].map((x) => x.toString(16).padStart(2, '0')).join(':');
const khz = (b) => `${u32(b)} kHz`;
const tenthsDbm = (b) => `${(i16(b) / 10).toFixed(1)} dBm`;
const enumOf = (names) => (b) => names[b.readInt8(0)] ?? names[b[0]] ?? `${b[0]} (?)`;

const PROPERTIES = [
  // identity and health
  [0x01000000, 'model name', str],
  [0x01000001, 'manufacturer', str],
  [0x01000002, 'serial number', str],
  [0x01000004, 'firmware', version],
  [0x01000005, 'firmware valid', bool],
  [0x01000012, 'device name', str],
  [0x01000023, 'power lock', bool],
  [0x01000024, 'temperature, °C', i8],
  [0x01000025, 'fan mode', enumOf({ 0: 'Auto', 1: 'High', 2: 'Low' })],
  [0x01000026, 'fans', enumOf({ 0: 'OK', 1: 'need service' })],
  [0x01000028, 'temperature alarm', enumOf({ 0: 'OK', 1: 'over temperature' })],
  [0x0100002b, 'uptime', str],
  [0x01000070, 'firmware A', version],
  [0x01000071, 'firmware B', version],
  [0x01000072, 'firmware C', version],
  [0x010000a0, 'board A serial', str],
  [0x010000a1, 'board B serial', str],
  [0x010000a2, 'board C serial', str],
  [0x010000a4, 'board E serial', str],
  [0x010000b0, 'board A id', u8],
  [0x010000b1, 'board B id', u8],
  [0x010000b2, 'board C id', u8],
  [0x010000b4, 'board E id', u8],
  // network (read only here)
  [0x01010000, 'network interfaces', u8],
  [0x01010100, 'MAC address', mac],
  [0x01010101, 'IP mode', enumOf({ 0: 'DHCP', 1: 'Static' })],
  [0x01010102, 'current IP address', ip],
  [0x01010103, 'current subnet mask', ip],
  [0x01010104, 'current gateway', ip],
  [0x01010105, 'static IP address', ip],
  [0x01010106, 'static subnet mask', ip],
  [0x01010107, 'static gateway', ip],
  [0x01010201, 'FTP service', bool],
  [0x01010202, 'telnet shell service', bool],
  [0x01010203, 'CLI service', bool],
  [0x01030000, 'ACN network status', enumOf({ 0: 'no other ACN device', 1: 'other ACN devices found' })],
  [0x01030002, 'ACN interface id', u32],
  [0x01030010, 'component id (CID)', cid],
  [0x01030020, 'device class id (DCID)', cid],
  // RF and scanning
  [0x01070001, 'band lower limit', khz],
  [0x01070002, 'band upper limit', khz],
  [0x0107010a, 'scan peak hold', bool],
  [0x0107010b, 'sweep option', enumOf({ '-1': 'repeat for ever', 1: 'one pass' })],
  [0x0107010f, 'scan id offered', u8],
  ...Array.from({ length: 16 }, (_, i) => [0x01070110 + i, `scan ${i} progress, %`, u8]),
  ...Array.from({ length: 16 }, (_, i) => [
    0x01070120 + i,
    `scan ${i} completed`,
    enumOf({ 0: 'not completed', 1: 'completed', 2: 'aborted' }),
  ]),
  [0x01070131, 'scan status', enumOf({ 0: 'Idle', 1: 'Scan in progress', 2: 'Channel scan', 3: 'Group scan' })],
  [0x01070132, 'active scan source (CID)', cid],
  [0x01070134, 'active scan id', u8],
  [0x01070200, 'scan data address mapping', enumOf({ 0: 'linear' })],
  [0x01070201, 'scan data base frequency', khz],
  [0x01070202, 'scan data frequency step', khz],
  [0x01070210, 'scan data values per frequency', u8],
  [0x01070220, 'supported scan steps, kHz', str],
  [0x01070221, 'supported resolution bandwidths, kHz', str],
  [0x01070300, 'frequency request (spectrum manager)', u8],
  [0x01070301, 'channel 1 frequency request', khz],
  [0x01070302, 'channel 2 frequency request', khz],
  // antennas
  [0x01070401, 'antenna cascade mode', enumOf({ 1: 'On', 2: 'Auto' })],
  [0x01070402, 'antenna cascade status', enumOf({ 0: 'Off', 1: 'On' })],
  [0x01070405, 'antenna DC power', enumOf({ 0: 'Off', 1: 'On' })],
  [0x01070406, 'antenna port A DC fault', enumOf({ 0: 'no fault', 1: 'fault sensed' })],
  [0x01070407, 'antenna port B DC fault', enumOf({ 0: 'no fault', 1: 'fault sensed' })],
  // frequency coordination held by the unit
  [0x01090003, 'TV format', enumOf({ 0: 'unknown', 6: 'US', 7: 'AUS', 8: 'EU', 22: 'JA' })],
  [0x01090004, 'country', str],
  [0x01090005, 'user group', str],
  [0x01090006, 'calculation threshold', tenthsDbm],
  [0x01090008, 'TV format parameters', str],
  [0x0109002b, 'CFL export file name', str],
  [0x0109002c, 'CFL export transaction id', u8],
  [0x01090073, 'user group names', str],
  [0x01090101, 'zone name', str],
  [0x01090102, 'zone id', cid],
  // front panel
  [0x010c0001, 'front panel brightness', enumOf({ 0: 'Auto', 1: 'Low', 2: 'Med', 3: 'Hi' })],
  [0x010c0002, 'front panel invert', enumOf({ 0: 'Normal', 1: 'Inverted' })],
  [0x010c0003, 'front panel LCD contrast', i8],
  [0x010c0010, 'front panel lock', bool],
  // logging
  [0x01300100, 'file logging', bool],
  [0x01300101, 'network logging', bool],
  [0x01300103, 'log subsystem filter', u32],
  [0x01300104, 'log category filter', u32],
  [0x01300105, 'log severity filter', u32],
  [0x01300106, 'last log event', str],
];

const args = process.argv.slice(2);
const host = args.find((a) => /^\d+\.\d+\.\d+\.\d+$/.test(a));
if (!host) {
  console.error('usage: npm run inventory -- <AXT600 IP address>');
  process.exit(2);
}

const log = (line) => console.log(line);
const testPort = Number(process.env.SB_AXT600_SLP_PORT);
const slp = new SlpListener(testPort ? { port: testPort, multicast: false } : {});
const link = new Axt600NetworkLink({ host, slp, log: () => {} });
const report = { host, at: new Date().toISOString(), identity: null, properties: [], error: null };

try {
  log(`listening for the AXT600 at ${host} (it advertises every ~4 s)…`);
  report.identity = await link.connect();
  log(`connected: ${JSON.stringify(report.identity)}\n`);
  let answered = 0;
  for (const [address, name, decode] of PROPERTIES) {
    const entry = { address: `0x${address.toString(16).padStart(8, '0')}`, name };
    try {
      const raw = (await link.session.get([address])).get(address);
      if (raw === null || raw === undefined) entry.refused = true;
      else {
        entry.raw = raw.toString('hex');
        try {
          entry.value = decode(raw);
        } catch {
          entry.value = `(could not decode ${raw.length} bytes)`;
        }
        answered += 1;
      }
    } catch (err) {
      entry.error = err.message;
    }
    report.properties.push(entry);
    const shown = entry.refused ? '— (not answered)' : entry.error ? `ERROR ${entry.error}` : String(entry.value);
    log(`${entry.address}  ${name.padEnd(38)} ${shown}`);
  }
  log(`\n${answered} of ${PROPERTIES.length} properties answered.`);
} catch (err) {
  report.error = err.message;
  log(`FAILED: ${err.message}`);
} finally {
  link.close();
  slp.close();
  const file = `inventory-axt600-${new Date().toISOString().replace(/[:.]/g, '-')}.json`;
  writeFileSync(new URL(`../${file}`, import.meta.url), JSON.stringify(report, null, 1));
  console.log(`report written to ${file} — send it back.`);
  process.exit(report.error ? 1 : 0);
}
