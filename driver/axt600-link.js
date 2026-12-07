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
//   0x01070108  resolution, kHz        u32    Wireless Workbench sets it = step
//   0x01070109  (scan flags)           u8     Wireless Workbench writes 0xff
//   0x01070103  start scanning         u8     write 0
//   0x0107010e  stop scanning          u8     write 0
//   0x01070110  scan progress, %       u8     event, 0…100 in steps of 5
//   0x01070131  scanning               u8     event, 1 while a scan runs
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
  SCAN_STATE_F: 0x0107010f,
  SCAN_STATE_210: 0x01070210,
  SCAN_STATE_200: 0x01070200,
  SCAN_LAST_START: 0x01070201,
  SCAN_LAST_STEP: 0x01070202,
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
    await this.#watchScanState();
    await this.session.subscribe([P.SCAN_DATA_SUB]);
    // A unit that has just stopped, or just taken new scan settings, can still
    // be winding down and refuses the start with reason 5 (seen on a real
    // AXT600 after changing the RBW). Make sure it is stopped, give it a
    // moment, and try again, a few times, before giving up.
    for (let attempt = 0; ; attempt += 1) {
      try {
        await this.session.set([[P.SCAN_GO, u8(0)]]);
        break;
      } catch (err) {
        if (err.code !== 'set_refused') throw err;
        if (attempt >= START_RETRY_MS.length) {
          throw new SessionError(
            `The AXT600 refused to start scanning (${err.reasons}). It is still busy with ` +
              `another controller: quit Wireless Workbench on every computer on this network. ` +
              `If SoundBase was just closed or updated, wait 30 s, or power-cycle the AXT600, ` +
              `and start the scan again.`,
            'scan_refused'
          );
        }
        const state = await this.#readScanState();
        this.log(`${err.message}; scan state ${JSON.stringify(state)}; retrying the start`);
        if (state.running) await this.#stopAndWait();
        await new Promise((r) => setTimeout(r, START_RETRY_MS[attempt]));
      }
    }
    this.log('scan started');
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
      P.SCAN_STATE_F,
      P.SCAN_STATE_210,
      P.SCAN_STATE_200,
      P.SCAN_LAST_START,
      P.SCAN_LAST_STEP,
    ]);
    const byte = (a) => (v.get(a)?.length ? v.get(a)[0] : null);
    const word = (a) => (v.get(a)?.length >= 4 ? v.get(a).readUInt32BE(0) : null);
    return {
      running: byte(P.SCAN_RUNNING) === 1,
      f: byte(P.SCAN_STATE_F),
      s210: byte(P.SCAN_STATE_210),
      s200: byte(P.SCAN_STATE_200),
      lastStartKhz: word(P.SCAN_LAST_START),
      lastStepKhz: word(P.SCAN_LAST_STEP),
    };
  }

  async #watchScanState() {
    if (this.watching) return;
    await this.session.subscribe([P.SCAN_STATE_A, P.SCAN_PROGRESS, P.SCAN_RUNNING]);
    this.watching = true;
  }

  /** Stop the unit's scan and wait (briefly) until it says it has stopped. */
  async #stopAndWait() {
    await this.session.set([[P.SCAN_STOP, u8(0)]]);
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
      await this.session.set([[P.SCAN_STOP, u8(0)]]);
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
      if (item.single && item.address === P.SCAN_PROGRESS && item.value?.length) {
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
