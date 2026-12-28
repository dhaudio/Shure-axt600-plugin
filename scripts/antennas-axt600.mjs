#!/usr/bin/env node
// Find out whether a real AXT600 can give one curve per antenna.
//
//   npm run antennas -- 192.168.3.3
//   npm run antennas -- 192.168.3.3 --start 470 --stop 616 --step 200
//
// Quit Wireless Workbench first. A transmitter close to ONE antenna makes the
// result easy to read.
//
// Why: each point of a pass arrives twice, and the second reading has never
// been lower than the first, which looked like "one antenna, then the stronger
// of the two". The device description names a scan peak-hold setting
// (0x0107010a) and an event saying which antenna the current sweep is on
// (0x0107013b). With peak hold off, the second sweep may be antenna B on its own.
//
// What it does:
//   1. reads peak hold, and listens for the sweep id and sweep antenna events;
//   2. scans two passes as the unit is set now;
//   3. turns peak hold off, if it was on, and scans two passes more;
//   4. puts peak hold back as it found it, stops the scan and leaves.
// What it writes: the scan settings, start and release of the scan (as the
// plugin and Wireless Workbench do), and peak hold, always restored. Nothing else.
//
// Saves antennas-axt600-<time>.json beside this repository: send it back.

import { writeFileSync } from 'node:fs';
import { Axt600NetworkLink } from '../driver/axt600-link.js';
import { SlpListener } from '../driver/slp.js';
import { planScan } from '../driver/scan-plan.js';
import { u8 } from '../driver/acn.js';

const PEAK_HOLD = 0x0107010a;
const SWEEP_ID = 0x0107013a;
const SWEEP_ANTENNA = 0x0107013b;
const ANTENNA = { 0: 'A', 1: 'B' };

const args = process.argv.slice(2);
const flag = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? Number(args[i + 1]) : fallback;
};
const host = args.find((a) => /^\d+\.\d+\.\d+\.\d+$/.test(a));
if (!host) {
  console.error('usage: npm run antennas -- <AXT600 IP address> [--start MHz] [--stop MHz] [--step kHz]');
  process.exit(2);
}
const plan = planScan({
  startHz: flag('start', 470) * 1e6,
  stopHz: flag('stop', 616) * 1e6,
  rbwHz: flag('step', 200) * 1e3,
});
const PASSES = 2;

const t0 = Date.now();
const since = () => +((Date.now() - t0) / 1000).toFixed(2);
const report = { host, plan: { startHz: plan.startHz, stepHz: plan.stepHz, points: plan.deviceCount }, log: [], phases: [], error: null };
const log = (line) => {
  report.log.push(`${since()} s  ${line}`);
  console.log(`${String(since()).padStart(7)} s  ${line}`);
};

const testPort = Number(process.env.SB_AXT600_SLP_PORT);
const slp = new SlpListener(testPort ? { port: testPort, multicast: false } : {});
const link = new Axt600NetworkLink({ host, slp, log });

// every event, and every reading tagged with the antenna announced last
let phase = null;
let antenna = null;
let sweepId = null;
const original = link.handleDmp.bind(link);
link.handleDmp = (items) => {
  for (const item of items) {
    if (item.vector !== 4 || !phase) continue;
    if (item.single && item.address === SWEEP_ANTENNA) {
      antenna = ANTENNA[item.value[0]] ?? `?${item.value[0]}`;
      phase.events.push([since(), 'antenna', antenna]);
    } else if (item.single && item.address === SWEEP_ID && item.value.length >= 4) {
      sweepId = item.value.readUInt32BE(0);
      phase.events.push([since(), 'sweep', sweepId]);
    } else if (!item.single && item.address >= 0x10000000) {
      const index = item.address - 0x10000000;
      for (let j = 0; j < item.count; j += 1) {
        const k = 470_000 + index * 25 + (j * plan.stepHz) / 1000;
        const seen = phase.readings.get(k) ?? [];
        seen.push([item.value.readInt16BE(j * 2) / 10, antenna, sweepId]);
        phase.readings.set(k, seen);
      }
    }
  }
  original(items);
};

async function runPhase(name) {
  phase = { name, events: [], readings: new Map(), passes: [] };
  antenna = null;
  sweepId = null;
  log(`--- ${name}`);
  await link.configureScan(plan);
  let passes = 0;
  const started = Date.now();
  let passStart = started;
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => resolve(), Math.max(30_000, plan.sweepTimeMs * (PASSES + 1) * 1.5));
    link
      .startScan(
        () => {},
        () => {
          passes += 1;
          phase.passes.push(+((Date.now() - passStart) / 1000).toFixed(1));
          passStart = Date.now();
          log(`pass ${passes} complete in ${phase.passes.at(-1)} s`);
          if (passes >= PASSES) {
            clearTimeout(timer);
            resolve();
          }
        }
      )
      .catch((err) => {
        clearTimeout(timer);
        reject(err);
      });
  });
  await link.stopScan();
  await new Promise((r) => setTimeout(r, 1_000));

  // how the readings of each point relate, and which antenna each came under
  let higher = 0, equal = 0, lower = 0;
  const tags = {};
  for (const values of phase.readings.values()) {
    for (const [, a] of values) tags[a ?? 'none'] = (tags[a ?? 'none'] ?? 0) + 1;
    if (values.length >= 2) {
      if (values[1][0] > values[0][0]) higher += 1;
      else if (values[1][0] === values[0][0]) equal += 1;
      else lower += 1;
    }
  }
  const summary = {
    name,
    passSeconds: phase.passes,
    antennaEvents: phase.events.filter((e) => e[1] === 'antenna').length,
    sweepEvents: phase.events.filter((e) => e[1] === 'sweep').length,
    readingsByAntenna: tags,
    secondVsFirst: { higher, equal, lower },
    events: phase.events.slice(0, 200),
    readings: [...phase.readings].sort((a, b) => a[0] - b[0]).map(([k, v]) => [k / 1000, ...v]),
  };
  report.phases.push(summary);
  log(`antenna events ${summary.antennaEvents}, sweep events ${summary.sweepEvents}`);
  log(`readings by antenna ${JSON.stringify(tags)}; 2nd vs 1st ${JSON.stringify(summary.secondVsFirst)}`);
  phase = null;
}

let peakHold = null;
try {
  log(`listening for the AXT600 at ${host}…`);
  log(`connected: ${JSON.stringify(await link.connect())}`);
  const v = await link.session.get([PEAK_HOLD]);
  peakHold = v.get(PEAK_HOLD)?.length ? v.get(PEAK_HOLD)[0] : null;
  report.peakHoldFound = peakHold;
  log(`scan peak hold is ${peakHold === null ? 'not readable' : peakHold ? 'on' : 'off'}`);
  try {
    const rejected = await link.session.subscribe([SWEEP_ID, SWEEP_ANTENNA]);
    report.subscribeRejected = rejected ?? [];
    log(`listening for sweep id and sweep antenna events${rejected?.length ? ` (refused: ${rejected.join(', ')})` : ''}`);
  } catch (err) {
    log(`subscribing to the antenna events: ${err.message}`);
  }

  await runPhase(`peak hold as found (${peakHold ? 'on' : peakHold === 0 ? 'off' : 'unknown'})`);
  if (peakHold === 1) {
    await link.session.set([[PEAK_HOLD, u8(0)]]);
    log('peak hold turned off for the second test');
    await runPhase('peak hold off');
  } else {
    log('peak hold was not on: second test skipped');
  }
} catch (err) {
  report.error = err.message;
  log(`FAILED: ${err.message}`);
} finally {
  try {
    if (peakHold !== null && link.session?.dmpConnected) {
      await link.stopScan();
      await link.session.set([[PEAK_HOLD, u8(peakHold)]]);
      log(`peak hold restored (${peakHold ? 'on' : 'off'})`);
    }
  } catch (err) {
    report.restoreError = err.message;
    log(`COULD NOT RESTORE peak hold (${err.message}): set it back to ${peakHold ? 'on' : 'off'} in Wireless Workbench`);
  }
  link.close();
  slp.close();
  const file = `antennas-axt600-${new Date().toISOString().replace(/[:.]/g, '-')}.json`;
  writeFileSync(new URL(`../${file}`, import.meta.url), JSON.stringify(report, null, 1));
  console.log(`\nreport written to ${file} — send it back.`);
  process.exit(report.error ? 1 : 0);
}
