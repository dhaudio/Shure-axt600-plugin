// The real AXT600, over the network: a link (see driver/link.js) built on an
// SDT session.
//
// The properties, from captures of Wireless Workbench scanning a unit on
// firmware 2.1.41 (docs/protocolo.md has the whole map):
//
//   0x01000012  model name             "AXT600"
//   0x01000004  firmware               four u16: 2, 1, 41, 0
//   0x01070100  scan start, kHz        u32
//   0x01070101  scan stop, kHz         u32
//   0x01070102  scan step, kHz         u32    25, 200 or 1000
//   0x01070108  resolution, kHz        u32    25, 200 or 1000; WWB sets it = step
//   0x01070109  repeat                 i8     -1 (0xff) for ever, 1 for one pass
//   0x0107010f  scan id                u8     the id to scan with, read first
//   0x01070103  start scan             u8     write the scan id
//   0x0107010e  release scan id        u8     write the scan id: stops it
//   0x01070110+id  scan progress, %    u8     event, 0…100 in steps of 5
//   0x01070131  scan status            u8     event, 0 idle, 1 scanning
//   0x01070132  active scan source     16 B   component id of the controller scanning
//   0x01070134  active scan id         u8     255 when none
//   0x1fffffff  scan data subscription
//   0x10000000+i  scan data            event, range: int16 BE tenths of dBm;
//                                      the first point at 470 MHz + i × 25 kHz,
//                                      the rest one scan step apart
//
// A pass is reported twice over: the first half of it carries one antenna, the
// second half the same points again as the stronger of the two. The second
// report of a point is never lower than the first. So the latest value of each
// point is the combined level, and the pass is complete when progress reaches
// 100 % — which is when the link reports it.

import { SessionError, SdtSession } from './sdt-session.js';
import { cidToString, decodeString, u32, u8 } from './acn.js';
import { buildAdvert } from './slp.js';

export const P = {
  MODEL: 0x01000012,
  FIRMWARE: 0x01000004,
  SCAN_START_KHZ: 0x01070100,
  SCAN_STOP_KHZ: 0x01070101,
  SCAN_STEP_KHZ: 0x01070102,
  SCAN_RBW_KHZ: 0x01070108,
  SCAN_FLAGS: 0x01070109,
  SCAN_GO: 0x01070103,
  SCAN_STOP: 0x0107010e,
  SCAN_PROGRESS: 0x01070110,
  SCAN_STATE_A: 0x01070120,
  SCAN_RUNNING: 0x01070131,
  SCAN_ID: 0x0107010f,
  ACTIVE_SCAN_SOURCE: 0x01070132,
  ACTIVE_SCAN_ID: 0x01070134,
  // the scan-data layout: one value per frequency, linear from 470 MHz in 25 kHz
  DATA_PROPS_PER_FREQ: 0x01070210,
  DATA_MAPPING_MODE: 0x01070200,
  DATA_BASE_KHZ: 0x01070201,
  DATA_STEP_KHZ: 0x01070202,
  // health and antennas, read only
  TEMPERATURE_C: 0x01000024, // i8
  SERVICE_FANS: 0x01000026, // 1: fans need service
  OVER_TEMPERATURE: 0x01000028, // 1: over temperature
  ANT_DC_POWER: 0x01070405, // 1: DC power to the antennas on
  ANT_DC_FAULT_A: 0x01070406, // 1: power fault sensed on port A
  ANT_DC_FAULT_B: 0x01070407,
  PEAK_HOLD: 0x0107010a, // the unit's own scan peak hold (front panel Manual > Scan)
  SCAN_DATA_SUB: 0x1fffffff,
  SCAN_DATA_BASE: 0x10000000,
};

const DATA_END = 0x1fffffff;
const GRID_ORIGIN_HZ = 470_000_000;
const GRID_HZ = 25_000;
const START_RETRY_MS = [500, 1_000, 2_000]; // waits between attempts to start a scan

// The units this process has a session with, by component id and by address.
// SoundBase can list one AXT600 twice (as found on the network and as added by
// its IP); a second session to the same unit stalls both, so it is refused.
const inUse = new Map(); // 'cid:<hex>' | 'host:<ip>' -> link

function claimKeys(host, cid) {
  return [cid ? `cid:${Buffer.from(cid).toString('hex')}` : null, host ? `host:${host}` : null].filter(Boolean);
}

export class Axt600NetworkLink {
  constructor({ host, cid = null, port = null, slp, log = () => {} }) {
    this.host = host;
    this.cid = cid;
    this.port = port;
    this.slp = slp;
    this.log = log;
    this.session = null;
    this.scan = null;
    this.indexOrigin = 'band';
    this.lastProgress = null;
    /** assigned by the user; called when the link dies unprompted */
    this.onFatal = null;
  }

  async connect() {
    let cid = this.cid;
    let port = this.port;
    let name = null;
    if (!port || !this.host) {
      // a unit known by its component id is wherever it last announced itself;
      // one known only by address is looked up there
      const advert = cid
        ? await this.slp?.advertForCid(cid)
        : await this.slp?.advertFor(this.host);
      if (advert) {
        if (this.host && advert.host !== this.host) {
          this.log(`the AXT600 is now at ${advert.host} (was ${this.host})`);
        }
        this.host = advert.host;
        cid ??= advert.cid;
        port ??= advert.port;
        name = advert.uacn ?? null;
      } else if (!cid || !this.host) {
        const looking = cid
          ? `The AXT600 with component ID ${cidToString(cid)} is not announcing itself on ` +
            `any network this computer is on.`
          : `No AXT600 is advertising at ${this.host}.`;
        throw new SessionError(`${looking} ${this.#whatIsHeard()}`, 'not_found');
      }
    }

    this.#claim(this.host, cid);

    this.session = new SdtSession({
      host: this.host,
      port: port ?? undefined,
      deviceCid: cid,
      log: this.log,
      announce: this.slp
        ? ({ cid: ours, host, port: localPort }) =>
            host &&
            this.slp.advertise(buildAdvert({ cidText: cidToString(ours), host, port: localPort }), host)
        : null,
    });
    this.session.onFatal = (err) => this.onFatal?.(err);
    this.session.onDmp = (items) => this.handleDmp(items);
    try {
      await this.session.open();
    } catch (err) {
      this.session = null;
      this.#release();
      throw err;
    }

    const values = await this.session.get([P.MODEL, P.FIRMWARE]);
    const fw = values.get(P.FIRMWARE);
    const firmware =
      fw && fw.length >= 6
        ? `${fw.readUInt16BE(0)}.${fw.readUInt16BE(2)}.${fw.readUInt16BE(4)}`
        : undefined;
    return {
      model: decodeString(values.get(P.MODEL)) || 'AXT600',
      firmware,
      ...(name ? { name } : {}),
    };
  }

  /**
   * Write the scan settings. The AXT600 does not echo them; the plan fits it.
   *
   * Done the way Wireless Workbench does it: read the scan state, subscribe to
   * it, and only then write. A unit that is already scanning — left so by
   * another controller, or by us before a retune — is stopped first, because
   * a unit refused every setting with DMP reason 5 when written mid-scan.
   */
  /** What discovery can see right now, so a failure says what to fix. */
  #whatIsHeard() {
    const slp = this.slp;
    if (!slp) return '';
    if (slp.unavailable) {
      return (
        `This computer cannot listen for AXT600 adverts (${slp.unavailable}): another ` +
        `program may be holding the port — quit Wireless Workbench and restart SoundBase.`
      );
    }
    const heard = slp.devices();
    if (heard.length) {
      const list = heard.map((a) => `${a.host}${a.uacn && a.uacn !== a.fctn ? ` (${a.uacn})` : ''}`);
      return (
        `AXT600s heard on this network now: ${list.join(', ')}. If one of them is this ` +
        `unit, its address has changed: pick it again in the device list, or set its IP ` +
        `address in the device settings.`
      );
    }
    const on = slp.listeningOn?.() ?? [];
    return (
      `No AXT600 at all is being heard` +
      (on.length ? ` (listening on ${on.join(', ')})` : '') +
      `. Check that it is switched on and cabled to this computer, that both are on the ` +
      `same subnet — an address starting 169.254 means the unit or the computer found no ` +
      `DHCP server and picked one itself — and, on Windows, that the firewall lets ` +
      `SoundBase receive network traffic.`
    );
  }

  /**
   * `rbwKhz` and `flags` are for experiments (scripts/probe-axt600.mjs):
   * Wireless Workbench always writes the RBW equal to the step and 0xff.
   */
  async configureScan({ startHz, stepHz, deviceCount, rbwKhz = null, flags = 0xff }) {
    const startKhz = Math.round(startHz / 1000);
    const stepKhz = Math.round(stepHz / 1000);
    const stopKhz = startKhz + (deviceCount - 1) * stepKhz;
    const settings = [
      [P.SCAN_START_KHZ, u32(startKhz)],
      [P.SCAN_STOP_KHZ, u32(stopKhz)],
      [P.SCAN_STEP_KHZ, u32(stepKhz)],
      [P.SCAN_RBW_KHZ, u32(rbwKhz ?? stepKhz)],
      [P.SCAN_FLAGS, u8(flags)],
    ];

    await this.#watchScanState();
    let state = await this.#readScanState();
    if (state.running) {
      const holder = await this.#scanHolder();
      const who = this.#describeHolder(holder);
      if (holder?.cid && !/SoundBase/.test(who ?? '')) {
        // another controller's scan: not ours to stop
        throw new SessionError(
          `The AXT600's scanner is in use by ${who}. Stop the scan there, or take the ` +
            `AXT600 offline in Wireless Workbench, and start the scan again.`,
          'scan_refused'
        );
      }
      this.log('the unit is already scanning: stopping it before changing the scan');
      await this.#stopAndWait();
    }

    try {
      await this.session.set(settings);
    } catch (err) {
      if (err.code !== 'set_refused') throw err;
      // once more, from a stopped scan, before giving up
      this.log(`${err.message}; scan state ${JSON.stringify(state)}; stopping and retrying`);
      await this.#stopAndWait();
      state = await this.#readScanState();
      try {
        await this.session.set(settings);
      } catch (again) {
        if (again.code !== 'set_refused') throw again;
        this.log(`refused again; scan state ${JSON.stringify(state)}`);
        throw new SessionError(
          `The AXT600 refused the scan settings ${startKhz}–${stopKhz} kHz, step ${stepKhz} kHz ` +
            `(${again.reasons}). It is usually busy with another controller: quit Wireless ` +
            `Workbench on every computer on this network, leave the unit's front panel on its ` +
            `home screen, and start the scan again.`,
          'scan_refused'
        );
      }
    }
    this.scan = { startHz, stepHz, deviceCount };
    this.indexOrigin = 'band';
    this.log(`scan set: ${startKhz}–${stopKhz} kHz, step ${stepKhz} kHz`);
    return { ...this.scan };
  }

  async startScan(onTile, onPassEnd) {
    this.onTile = onTile;
    this.onPassEnd = onPassEnd;
    this.lastProgress = null;
    let state = await this.#readScanState();
    this.scanId = this.#pickScanId(state);
    await this.#watchScanState();
    await this.session.subscribe([P.SCAN_DATA_SUB]);
    // A unit that has just stopped, or just taken new scan settings, can still
    // be winding down and refuses the start with reason 5 (seen on a real
    // AXT600 after changing the RBW). Make sure it is stopped, give it a
    // moment, and try again, a few times, before giving up.
    for (let attempt = 0; ; attempt += 1) {
      try {
        await this.session.set([[P.SCAN_GO, u8(this.scanId)]]);
        break;
      } catch (err) {
        if (err.code !== 'set_refused') throw err;
        const holder = await this.#scanHolder();
        const who = this.#describeHolder(holder);
        if (attempt >= START_RETRY_MS.length) {
          throw new SessionError(
            `The AXT600 refused to start scanning (${err.reasons}). ` +
              (who
                ? `Its scanner is in use by ${who}` +
                  (/workbench/i.test(who) ? ': stop the scan there, or take the AXT600 offline in Wireless Workbench. ' : '. ')
                : `It is still busy with another controller: quit Wireless Workbench on every computer on this network, ` +
                  `or take the AXT600 offline in it. `) +
              `If SoundBase was just closed or updated, wait 30 s, or power-cycle the AXT600, ` +
              `and start the scan again.`,
            'scan_refused'
          );
        }
        state = await this.#readScanState();
        this.log(
          `${err.message}; scan state ${JSON.stringify(state)}; scanner held by ` +
            `${who ?? 'nobody the unit names'} (scan id ${holder?.id ?? '?'}); retrying the start`
        );
        // stop only a scan that is ours, or one nobody claims: never another
        // controller's (Wireless Workbench's) scan
        const ours = !holder?.cid || /SoundBase/.test(who ?? '');
        if (state.running && ours) await this.#stopAndWait();
        await new Promise((r) => setTimeout(r, START_RETRY_MS[attempt]));
        const offered = this.#pickScanId(await this.#readScanState());
        if (offered !== this.scanId) {
          this.log(`the unit now offers scan id ${offered} (was ${this.scanId})`);
          this.scanId = offered;
          await this.#watchScanState();
        }
      }
    }
    this.log(`scan started (scan id ${this.scanId})`);
  }

  /**
   * The unit's health, read only: temperature and its alarm, the fans, and
   * the antenna DC power and faults. Properties a unit does not answer are null.
   */
  async readHealth() {
    if (!this.session?.dmpConnected) return null;
    const v = await this.session.get([
      P.TEMPERATURE_C,
      P.SERVICE_FANS,
      P.OVER_TEMPERATURE,
      P.ANT_DC_POWER,
      P.ANT_DC_FAULT_A,
      P.ANT_DC_FAULT_B,
      P.PEAK_HOLD,
    ]);
    const byte = (a) => (v.get(a)?.length ? v.get(a)[0] : null);
    const t = v.get(P.TEMPERATURE_C);
    return {
      temperatureC: t?.length ? t.readInt8(0) : null,
      serviceFans: byte(P.SERVICE_FANS) === null ? null : byte(P.SERVICE_FANS) === 1,
      overTemperature: byte(P.OVER_TEMPERATURE) === null ? null : byte(P.OVER_TEMPERATURE) === 1,
      antennaDcPower: byte(P.ANT_DC_POWER) === null ? null : byte(P.ANT_DC_POWER) === 1,
      antennaDcFaultA: byte(P.ANT_DC_FAULT_A) === null ? null : byte(P.ANT_DC_FAULT_A) === 1,
      antennaDcFaultB: byte(P.ANT_DC_FAULT_B) === null ? null : byte(P.ANT_DC_FAULT_B) === 1,
      peakHold: byte(P.PEAK_HOLD) === null ? null : byte(P.PEAK_HOLD) === 1,
    };
  }

  /** Stop handing scan data on, without telling the unit anything. */
  detach() {
    this.onTile = null;
    this.onPassEnd = null;
  }

  /** The scan-state properties Wireless Workbench reads before a scan. */
  async #readScanState() {
    const v = await this.session.get([
      P.SCAN_RUNNING,
      P.SCAN_ID,
      P.DATA_PROPS_PER_FREQ,
      P.DATA_MAPPING_MODE,
      P.DATA_BASE_KHZ,
      P.DATA_STEP_KHZ,
    ]);
    const byte = (a) => (v.get(a)?.length ? v.get(a)[0] : null);
    const word = (a) => (v.get(a)?.length >= 4 ? v.get(a).readUInt32BE(0) : null);
    return {
      running: byte(P.SCAN_RUNNING) === 1,
      status: byte(P.SCAN_RUNNING),
      scanId: byte(P.SCAN_ID),
      dataBaseKhz: word(P.DATA_BASE_KHZ),
      dataStepKhz: word(P.DATA_STEP_KHZ),
    };
  }

  /**
   * Who has the scanner, as the unit reports it: the component id of the
   * controller scanning and its scan id. Units that do not report it give null.
   */
  async #scanHolder() {
    try {
      const v = await this.session.get([P.ACTIVE_SCAN_SOURCE, P.ACTIVE_SCAN_ID]);
      const source = v.get(P.ACTIVE_SCAN_SOURCE);
      const id = v.get(P.ACTIVE_SCAN_ID)?.[0] ?? null;
      if (!source || source.length < 16 || source.subarray(0, 16).every((b) => b === 0)) return { id, cid: null };
      return { id, cid: Buffer.from(source.subarray(0, 16)) };
    } catch {
      return null;
    }
  }

  /** "Wireless Workbench (192.168.3.20)" or similar, for a refusal message. */
  #describeHolder(holder) {
    if (!holder?.cid) return null;
    if (this.session?.cid && holder.cid.equals(this.session.cid)) return 'this SoundBase session';
    const advert = this.slp?.heardCid?.(holder.cid);
    if (advert) {
      const who = /soundbase/i.test(advert.fctn) ? 'an earlier SoundBase session' : advert.uacn || advert.fctn;
      return `${who} (${advert.host})`;
    }
    return `another controller (component id ${cidToString(holder.cid)})`;
  }

  /**
   * The scan id to use: the one the unit offers, as Wireless Workbench reads
   * it before every scan (it was 0 on the unit tested). The id names the
   * start, the progress property and the release.
   */
  #pickScanId(state) {
    const id = state?.scanId;
    return Number.isInteger(id) && id >= 0 && id <= 15 ? id : 0;
  }

  async #watchScanState() {
    const id = this.scanId ?? 0;
    if (this.watchingId === id) return;
    await this.session.subscribe([P.SCAN_STATE_A + id, P.SCAN_PROGRESS + id, P.SCAN_RUNNING]);
    this.watchingId = id;
  }

  /** Stop the unit's scan and wait (briefly) until it says it has stopped. */
  async #stopAndWait() {
    await this.session.set([[P.SCAN_STOP, u8(this.scanId ?? 0)]]);
    const deadline = Date.now() + 3_000;
    while (Date.now() < deadline) {
      const { running } = await this.#readScanState();
      if (!running) return;
      await new Promise((r) => setTimeout(r, 250));
    }
    this.log('the unit still reports scanning 3 s after being stopped');
  }

  async stopScan() {
    this.onTile = null;
    this.onPassEnd = null;
    if (!this.session?.dmpConnected) return;
    try {
      await this.session.set([[P.SCAN_STOP, u8(this.scanId ?? 0)]]);
      this.session.unsubscribe([P.SCAN_DATA_SUB]);
      this.log('scan stopped');
    } catch (err) {
      this.log(`stopping the scan: ${err.message}`);
    }
  }

  #claimed = [];

  #claim(host, cid) {
    const keys = claimKeys(host, cid);
    const holder = keys.map((k) => inUse.get(k)).find((l) => l && l !== this);
    if (holder) {
      throw new SessionError(
        `This AXT600 (${host}) is already open in SoundBase under another device entry. ` +
          `The same unit can appear twice in the list (found on the network and added by its IP): ` +
          `use only one of them and close the other first.`,
        'in_use'
      );
    }
    for (const k of keys) inUse.set(k, this);
    this.#claimed = keys;
  }

  #release() {
    for (const k of this.#claimed) if (inUse.get(k) === this) inUse.delete(k);
    this.#claimed = [];
  }

  close() {
    this.onFatal = null;
    const session = this.session;
    this.session = null;
    this.#release();
    session?.close();
  }

  /** Every DMP message from the unit; public so the index rules can be tested. */
  handleDmp(items) {
    for (const item of items) {
      if (item.vector !== 4 /* EVENT */) continue;
      if (item.single && item.address === P.SCAN_PROGRESS + (this.scanId ?? 0) && item.value?.length) {
        const progress = item.value[0];
        if (progress >= 100 && this.lastProgress !== null && this.lastProgress < 100) {
          this.onPassEnd?.();
        }
        this.lastProgress = progress;
      } else if (
        !item.single &&
        item.address >= P.SCAN_DATA_BASE &&
        item.address < DATA_END &&
        item.value
      ) {
        this.#scanData(item);
      }
    }
  }

  #scanData({ address, count, value }) {
    if (!this.scan || !this.onTile) return;
    const n = Math.min(count, Math.floor(value.length / 2));
    const amplitudesDbm = new Array(n);
    for (let k = 0; k < n; k += 1) amplitudesDbm[k] = value.readInt16BE(2 * k) / 10;
    const index = address - P.SCAN_DATA_BASE;
    const { startHz, stepHz, deviceCount } = this.scan;
    const stopHz = startHz + (deviceCount - 1) * stepHz;

    // A tile's index places its first point on the band's 25 kHz grid from
    // 470 MHz — the eight scanning modules start at fixed frequencies (index
    // 1920 is 518 MHz whatever the step) — and its points then follow one scan
    // step apart. Measured on a unit scanning 470–616 MHz at 200 kHz.
    // Should a unit count from the scan's own start instead, a tile would
    // land outside the scan; then indexes are read from the start.
    let first = GRID_ORIGIN_HZ + index * GRID_HZ;
    if (this.indexOrigin === 'start' || first < startHz - stepHz / 2 || first > stopHz + stepHz / 2) {
      if (this.indexOrigin !== 'start') {
        this.indexOrigin = 'start';
        this.log(`scan data index ${index} falls outside the scan: reading indexes from the scan start`);
      }
      first = startHz + index * GRID_HZ;
    }
    this.onTile({ startHz: first, stepHz, amplitudesDbm });
  }
}
