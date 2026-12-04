// SDRplay nRSP-ST as a SoundBase spectrum analyzer, over the SDRconnect
// WebSocket API the unit serves on port 5454 (firmware 1.0.23 and later).
//
//   driver/sdrconnect-client.js  the wire: TLS, login, properties, spectrum frames
//   driver/stepped-sweep.js      captures -> a start/stop/pointCount trace
//   driver/discovery.js          mDNS (_sdrplay-nrsp-connect._tcp) and port checks
//   driver/fake-nrsp.js          a unit to test against
//   driver/protocol.md           what the API says, and what it leaves open
//
// The nRSP-ST is an SDR, not a swept analyzer: it sees one sample rate's worth
// of spectrum (≤ 10 MHz) at a time. A span that fits is served live, a frame
// per sweep. A wider span — 470–616 MHz is an ordinary UHF coordination — is
// a stepped sweep: retune, let the radio settle, take a frame, move on, and
// stitch the captures onto the requested grid.

import { HttpError } from '@soundbase/plugin-shell';
import {
  DEFAULT_PORT,
  SdrConnectClient,
  parseBoolean,
  parseNumber,
} from './driver/sdrconnect-client.js';
import {
  USABLE_FRACTION,
  clippedFraction,
  planCenters,
  stitch,
} from './driver/stepped-sweep.js';
import { browseNrsp, mdnsAddressOf, portOpen } from './driver/discovery.js';

// MUST be a deviceTypeId declared in soundbase-plugin.json; a test and
// `npm run doctor` both check it.
export const PRODUCT = 'plugin:sdrplay-nrsp/nrsp-st';

// RSP tuning range. The unit reports no limits of its own over this API.
const MIN_FREQUENCY_HZ = 1_000;
const MAX_FREQUENCY_HZ = 2_000_000_000;
// Sample rates offered as RBW choices: the ones an nRSP-ST was seen to accept
// (4 MS/s is silently refused). Each is read back after it is set anyway.
const SAMPLE_RATES_HZ = [2e6, 6e6, 8e6, 10e6];
// "Auto" RBW: the widest capture, so a wide span takes the fewest steps.
const AUTO_SAMPLE_RATE_HZ = 10e6;
// The spectrum window the bins are scaled into: 0 = bottom, 255 = top. These
// are the unit's limits — it ignores, rather than clamps, anything outside
// them — and its noise floor sits around -151 at LNA state 0, inside the
// window. 160 dB over 255 steps is 0.63 dB a step.
const SPECTRUM_TOP_DB = 0;
const SPECTRUM_BASE_DB = -160;
// The unit grants hardware control about a second after login; until then
// can_control reads false and every set is silently ignored.
const CONTROL_GRANT_WAIT_MS = 3_000;

const DEFAULT_START_HZ = 470_000_000;
const DEFAULT_STOP_HZ = 616_000_000;
const DEFAULT_POINTS = 1001;
const MAX_POINTS = 20_001;
// A retune is acknowledged in ~6 ms but reaches the spectrum 0–4 frames later
// (usually 1–2, at ~12.6 frames/s), measured on an nRSP-ST.
const DEFAULT_SETTLE_FRAMES = 3;
const MAX_SETTLE_FRAMES = 10;
const FRAME_TIMEOUT_MS = 3_000;
const RETUNE_ESTIMATE_MS = 60;
const RETRY_AFTER_ERROR_MS = 1_000;
const NO_CONTROL_POLL_MS = 500;

const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const nearest = (list, v) =>
  list.reduce((a, b) => (Math.abs(b - v) < Math.abs(a - v) ? b : a));

const log = (level, message) =>
  process.stdout.write(
    `[${new Date().toISOString()}] [${level}] [nrsp] ${message}\n`
  );

// ---------------------------------------------------------------------------
// discovery
// ---------------------------------------------------------------------------

/**
 * nRSP units advertising on this network, plus any addresses typed into the
 * plugin's settings (for a unit on another subnet, where mDNS does not reach).
 *
 * An advertised unit is listed even when its WebSocket API is off — that is
 * the most likely state of a new unit — and says so in its name, so the user
 * learns what to fix from the picker rather than from a silent absence.
 */
export async function discoverDevices(pluginConfig = {}) {
  const found = new Map();

  if (pluginConfig.mdnsDiscovery !== false) {
    const units = browseNrsp();
    await Promise.all(
      units.map(async (unit) => {
        const host = unit.hostname;
        const open = await portOpen(unit.address ?? host, DEFAULT_PORT);
        const id = `net:${host}`;
        found.set(id, {
          // the mDNS hostname carries the serial number, so the id survives a
          // DHCP lease changing the unit's address
          id,
          name: `nRSP-ST ${unit.instance}${open ? '' : ' (WebSocket API off)'}`,
          product: PRODUCT,
          transport: {
            kind: 'network',
            host,
            port: DEFAULT_PORT,
            ...(unit.address ? { address: unit.address } : {}),
          },
          config: { host, port: DEFAULT_PORT },
        });
      })
    );
  }

  await Promise.all(
    parseAddresses(pluginConfig.addresses).map(async ({ host, port }) => {
      if (!(await portOpen(host, port))) return; // nothing there: a normal result
      const id = port === DEFAULT_PORT ? `net:${host}` : `net:${host}:${port}`;
      if (found.has(id)) return;
      found.set(id, {
        id,
        name: `nRSP-ST ${host}`,
        product: PRODUCT,
        transport: { kind: 'network', host, port },
        config: { host, port },
      });
    })
  );

  return [...found.values()];
}

/** "192.168.0.233, nrsp.example:5455" -> [{ host, port }, …] */
function parseAddresses(raw) {
  if (typeof raw !== 'string') return [];
  return raw
    .split(/[,\s]+/)
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => {
      const match = /^(.+?)(?::(\d+))?$/.exec(entry);
      return { host: match[1], port: Number(match[2]) || DEFAULT_PORT };
    });
}

// ---------------------------------------------------------------------------
// the analyzer
// ---------------------------------------------------------------------------

export function createSpectrumAnalyzerAdapter(device, pluginConfig) {
  return new NrspAnalyzerAdapter(device, pluginConfig);
}

class NrspAnalyzerAdapter {
  constructor(device, pluginConfig = {}) {
    this.device = device;
    this.target = connectionTarget(device, pluginConfig);
    this.client = null;
    this.effective = null;
    this.plan = null;
    this.generation = 0;
    this.sweeping = false;
    // Each sweep loop owns a token; stopping retires it. A stop followed at
    // once by a start would otherwise leave the old loop running beside the
    // new one, the two fighting over the tuner and filing each other's frames.
    this.loopToken = 0;
    this.startedStreaming = false;

    // what the unit last told us
    this.sampleRateHz = null;
    this.tunedCenterHz = null;
    this.binCount = null;
    this.frameIntervalMs = 50;
    this.canControl = true;
    this.overload = false;
    this.window = { topDb: SPECTRUM_TOP_DB, baseDb: SPECTRUM_BASE_DB };
    this.lna = { value: 0, min: 0, max: 0 };
    this.antennas = [];
    this.antenna = null;

    this.conditions = new Map(); // warning id -> warning
    // can_control reads false until the unit grants it, ~1 s after login:
    // reporting that as a critical warning on every connect would cry wolf
    this.opened = false;
    // assigned by the shell
    this.onFatal = null;
    this.onWarnings = null;
  }

  async open() {
    try {
      return await this.#open();
    } catch (err) {
      // a half-open session holds a login on the unit: give it back
      const c = this.client;
      this.client = null;
      c?.close();
      throw err;
    }
  }

  async #open() {
    this.client = await this.#connect();
    const c = this.client;
    c.onFatal = (err) =>
      this.onFatal?.(
        new Error(`Lost the nRSP-ST at ${this.target.host}: ${err.message}`)
      );
    c.on('property', (name, value) => this.#onProperty(name, value));

    const [apiVersion, activeDevice, validDevices] = await Promise.all([
      c.getProperty('api_version'),
      c.getProperty('active_device'),
      c.getProperty('valid_devices'),
    ]);
    if (!activeDevice && validDevices) {
      // SDRconnect with nothing selected; an nRSP-ST always has its own tuner
      c.selectDeviceByName(validDevices.split(',')[0].trim());
    }

    await c.getProperty('can_control');
    const canControl = parseBoolean(
      await c.waitForProperty('can_control', parseBoolean, CONTROL_GRANT_WAIT_MS)
    );
    const [started, sampleRate, center, lnaMin, lnaMax] = await Promise.all([
      c.getBoolean('started'),
      c.getNumber('device_sample_rate'),
      c.getNumber('device_center_frequency'),
      c.getNumber('lna_state_min'),
      c.getNumber('lna_state_max'),
    ]);
    const [antennas, antenna, overload] = await Promise.all([
      c.getProperty('valid_antennas'),
      c.getProperty('active_antenna'),
      c.getBoolean('overload'),
    ]);
    this.canControl = canControl;
    this.overload = overload;
    this.sampleRateHz = sampleRate;
    this.tunedCenterHz = center;
    // lna_state always reads 0 on an nRSP-ST, whatever it is set to, so the
    // current value is unknowable: the first applyConfig sets it explicitly,
    // and from then on the plugin remembers what it set.
    this.lna = {
      min: lnaMin ?? 0,
      max: lnaMax ?? lnaMin ?? 0,
      value: lnaMin ?? 0,
      known: false,
    };
    this.antennas = antennas
      .split(',')
      .map((a) => a.trim())
      .filter(Boolean);
    this.antenna = antenna || this.antennas[0] || null;
    if (!isNum(sampleRate) || sampleRate <= 0) {
      throw new Error(
        `The nRSP-ST at ${this.target.host} reported no sample rate ` +
          `("${c.properties.get('device_sample_rate')}"), so its spectrum ` +
          'cannot be placed on a frequency axis.'
      );
    }

    await this.#setSpectrumWindow();

    c.setSpectrumEnabled(true);
    if (!started) {
      // the radio only produces spectrum while it streams; put it back the
      // way it was found on close()
      if (!canControl) {
        throw new Error(
          `The nRSP-ST at ${this.target.host} is idle and another client holds ` +
            'its hardware control, so SoundBase cannot start it.'
        );
      }
      c.setDeviceStreaming(true);
      this.startedStreaming = true;
    }

    // the bin count is not a property: learn it, and the frame rate, from the
    // first frames
    const first = await c.nextFrame({ timeoutMs: FRAME_TIMEOUT_MS * 2 }).catch(
      () => {
        throw new Error(
          `The nRSP-ST at ${this.target.host} accepted the connection but sent ` +
            'no spectrum. Check that it is not in use in a mode that disables ' +
            'spectrum streaming.'
        );
      }
    );
    const second = await c.nextFrame({ timeoutMs: FRAME_TIMEOUT_MS });
    this.binCount = second.bins.length || first.bins.length;
    this.frameIntervalMs = clamp(second.at - first.at, 5, 1_000);

    this.opened = true;
    this.#updateWarnings();
    log(
      'info',
      `${this.target.host}: ${activeDevice || 'nRSP'}, API ${apiVersion}, ` +
        `${this.binCount} bins at ${this.sampleRateHz / 1e6} MS/s, ` +
        `~${Math.round(1000 / this.frameIntervalMs)} frames/s` +
        (c.peerFingerprint ? `, certificate ${c.peerFingerprint}` : '') +
        (c.authStatus ? `, login: ${c.authStatus}` : '')
    );

    return {
      capabilities: {
        minFrequencyHz: MIN_FREQUENCY_HZ,
        maxFrequencyHz: MAX_FREQUENCY_HZ,
        rbwHz: this.#rbwChoices(),
        controls: this.#controls(),
      },
      identity: {
        manufacturer: 'SDRplay',
        model: 'nRSP-ST',
        firmware: `WebSocket API ${apiVersion}`,
      },
    };
  }

  async #connect() {
    const client = new SdrConnectClient(this.target);
    try {
      await client.connect();
      return client;
    } catch (err) {
      // a .local name this machine cannot resolve: use the address mDNS gave
      const fallback = mdnsAddressOf(this.target.host);
      if (err.code !== 'not_found' || !fallback) throw err;
      const retry = new SdrConnectClient({ ...this.target, host: fallback });
      await retry.connect();
      return retry;
    }
  }

  async #setSpectrumWindow() {
    const c = this.client;
    let top = await c.getNumber('spectrum_ref_level');
    let base = await c.getNumber('spectrum_base');
    if (this.canControl) {
      top = (await c.setNumber('spectrum_ref_level', SPECTRUM_TOP_DB)) ?? top;
      base = (await c.setNumber('spectrum_base', SPECTRUM_BASE_DB)) ?? base;
    }
    if (!isNum(top) || !isNum(base) || top <= base) {
      throw new Error(
        `The nRSP-ST at ${this.target.host} reported no usable spectrum window ` +
          `(ref level "${c.properties.get('spectrum_ref_level')}", base ` +
          `"${c.properties.get('spectrum_base')}"), which is needed to turn ` +
          'its spectrum into levels.'
      );
    }
    this.window = { topDb: top, baseDb: base };
  }

  #rbwChoices() {
    return [
      ...new Set(SAMPLE_RATES_HZ.map((sr) => Math.round(sr / this.binCount))),
    ];
  }

  #controls() {
    const controls = [
      {
        id: 'lnaState',
        type: 'number',
        label: 'LNA state',
        default: this.lna.value,
        min: this.lna.min,
        max: this.lna.max,
        step: 1,
        help:
          'RF gain: higher is more gain, and the range depends on the band ' +
          '(0–20 across UHF). Readings move with it — the ' +
          "nRSP-ST's scale is not gain-compensated — so set Level offset again " +
          'after changing it. Lower it if the overload warning appears near ' +
          'strong transmitters.',
      },
    ];
    if (this.antennas.length > 1) {
      controls.push({
        id: 'antenna',
        type: 'dropdown',
        label: 'Antenna input',
        default: this.antenna,
        choices: this.antennas.map((a) => ({ id: a, label: a })),
      });
    }
    controls.push(
      {
        id: 'levelOffsetDb',
        type: 'number',
        label: 'Level offset',
        unit: 'dB',
        default: 0,
        min: -60,
        max: 60,
        step: 0.5,
        help:
          'Added to every reading. The nRSP-ST reports its spectrum on its ' +
          'display scale, not in calibrated dBm, and that scale moves with the ' +
          'LNA state: measure a known signal at the LNA state you will use and ' +
          'set this so the trace agrees with it.',
      },
      {
        id: 'settleFrames',
        type: 'number',
        label: 'Retune settle',
        unit: 'frames',
        default: DEFAULT_SETTLE_FRAMES,
        min: 0,
        max: MAX_SETTLE_FRAMES,
        step: 1,
        help:
          'Spectrum frames discarded after each retune of a wide sweep. Raise ' +
          'it if carriers appear doubled or smeared at regular intervals across ' +
          'the span; lower it for faster sweeps.',
      }
    );
    return controls;
  }

  /**
   * Apply what was asked, return what is in force. Absent fields are
   * unchanged; out-of-range ones are clamped and echoed, never rejected.
   */
  async applyConfig(cfg = {}) {
    const c = this.#requireClient();
    const prev = this.effective ?? {
      startHz: DEFAULT_START_HZ,
      stopHz: DEFAULT_STOP_HZ,
      pointCount: DEFAULT_POINTS,
      controls: {
        lnaState: this.lna.value,
        ...(this.antenna ? { antenna: this.antenna } : {}),
        levelOffsetDb: 0,
        settleFrames: DEFAULT_SETTLE_FRAMES,
      },
    };

    const startHz = Math.round(
      clamp(
        isNum(cfg.startHz) ? cfg.startHz : prev.startHz,
        MIN_FREQUENCY_HZ,
        MAX_FREQUENCY_HZ - 1
      )
    );
    const stopHz = Math.round(
      clamp(
        isNum(cfg.stopHz) ? cfg.stopHz : prev.stopHz,
        startHz + 1,
        MAX_FREQUENCY_HZ
      )
    );
    const span = stopHz - startHz;
    let pointCount = prev.pointCount;
    if (isNum(cfg.pointCount)) pointCount = Math.round(cfg.pointCount);
    else if (isNum(cfg.stepHz) && cfg.stepHz > 0)
      pointCount = Math.round(span / cfg.stepHz) + 1;
    pointCount = clamp(pointCount, 2, MAX_POINTS);

    // RBW is the bin width: sample rate / bins. Choosing one is choosing the
    // sample rate, so a narrower RBW costs more steps per sweep.
    let rbwHz = prev.rbwHz;
    if (isNum(cfg.rbwHz) && cfg.rbwHz > 0) {
      const wanted = nearest(SAMPLE_RATES_HZ, cfg.rbwHz * this.binCount);
      if (this.canControl && wanted !== this.sampleRateHz) {
        const got = await c.setNumber('device_sample_rate', wanted);
        if (isNum(got) && got > 0) this.sampleRateHz = got;
      }
      rbwHz = Math.round(this.sampleRateHz / this.binCount);
    } else if (isNum(rbwHz)) {
      rbwHz = Math.round(this.sampleRateHz / this.binCount);
    } else if (this.canControl && this.sampleRateHz !== AUTO_SAMPLE_RATE_HZ) {
      const got = await c.setNumber('device_sample_rate', AUTO_SAMPLE_RATE_HZ);
      if (isNum(got) && got > 0) this.sampleRateHz = got;
    }

    const controls = { ...prev.controls };
    const asked = cfg.controls ?? {};
    const askedLna =
      asked.lnaState !== undefined && asked.lnaState !== null
        ? asked.lnaState
        : this.lna.known
          ? undefined
          : controls.lnaState;
    if (askedLna !== undefined) {
      const wanted = Math.round(
        clamp(Number(askedLna) || 0, this.lna.min, this.lna.max)
      );
      if (this.canControl && (wanted !== this.lna.value || !this.lna.known)) {
        // no read-back: the unit applies it but always reports 0
        c.send('set_property', 'lna_state', String(wanted));
        this.lna.value = wanted;
        this.lna.known = true;
      }
      controls.lnaState = this.lna.value;
    }
    if (asked.antenna !== undefined && this.antennas.length) {
      const wanted = this.antennas.includes(asked.antenna)
        ? asked.antenna
        : this.antenna;
      if (this.canControl && wanted !== this.antenna) {
        const got = await c.setProperty('active_antenna', wanted);
        if (got) this.antenna = got;
      }
      controls.antenna = this.antenna;
    }
    if (asked.levelOffsetDb !== undefined) {
      const v = Number(asked.levelOffsetDb);
      controls.levelOffsetDb = Number.isFinite(v)
        ? Math.round(clamp(v, -60, 60) * 10) / 10
        : 0;
    }
    if (asked.settleFrames !== undefined) {
      const v = Number(asked.settleFrames);
      controls.settleFrames = Number.isFinite(v)
        ? Math.round(clamp(v, 0, MAX_SETTLE_FRAMES))
        : DEFAULT_SETTLE_FRAMES;
    }

    const effective = { startHz, stopHz, pointCount, controls };
    if (isNum(rbwHz)) effective.rbwHz = rbwHz;
    this.effective = effective;
    this.#replan();
    effective.resolved = {
      ...(isNum(rbwHz)
        ? {}
        : { rbwHz: Math.round(this.sampleRateHz / this.binCount) }),
      sweepTimeMs: this.#estimateSweepMs(),
    };
    this.#updateWarnings();
    return { ...effective };
  }

  #replan() {
    if (!this.effective || !isNum(this.sampleRateHz)) return;
    const { startHz, stopHz, pointCount } = this.effective;
    this.plan = {
      startHz,
      stopHz,
      pointCount,
      centers: planCenters({
        startHz,
        stopHz,
        sampleRateHz: this.sampleRateHz,
        minCenterHz: MIN_FREQUENCY_HZ,
        maxCenterHz: MAX_FREQUENCY_HZ,
      }),
    };
    this.generation += 1;
  }

  #estimateSweepMs() {
    const steps = this.plan?.centers.length ?? 1;
    if (steps === 1) return Math.round(this.frameIntervalMs);
    const settle = this.effective?.controls.settleFrames ?? DEFAULT_SETTLE_FRAMES;
    return Math.round(
      steps * (RETUNE_ESTIMATE_MS + (settle + 1) * this.frameIntervalMs)
    );
  }

  async startSweep(onTrace) {
    this.#requireClient();
    if (this.sweeping) return;
    if (!this.effective) await this.applyConfig({});
    this.sweeping = true;
    const token = ++this.loopToken;
    this.#loop(onTrace, () => this.sweeping && token === this.loopToken);
  }

  async #loop(onTrace, live) {
    while (live() && this.client) {
      if (!this.canControl) {
        await sleep(NO_CONTROL_POLL_MS);
        continue;
      }
      const generation = this.generation;
      try {
        const result = await this.#sweepOnce(generation, live);
        if (!result || !live() || generation !== this.generation) continue;
        this.#setCondition('stalled', null);
        this.#setCondition(
          'clipping',
          result.clipped > 0.001
            ? {
                severity: 'warning',
                message:
                  `Signals above ${this.window.topDb + (this.effective.controls.levelOffsetDb ?? 0)} dB ` +
                  'are clipped at the top of the spectrum window, so their ' +
                  'peaks read low. Lower the LNA state.',
              }
            : null
        );
        this.#updateWarnings();
        onTrace(result.amplitudes);
      } catch (err) {
        if (!live() || !this.client?.connected) return; // fatal path owns it
        this.#setCondition('stalled', {
          severity: 'critical',
          message: `The nRSP-ST stopped delivering spectrum: ${err.message} Retrying.`,
        });
        this.#updateWarnings();
        await sleep(RETRY_AFTER_ERROR_MS);
      }
    }
  }

  /** One complete sweep, or null if the configuration changed under it. */
  async #sweepOnce(generation, live) {
    const c = this.client;
    const { plan } = this;
    const settle = this.effective.controls.settleFrames ?? DEFAULT_SETTLE_FRAMES;
    const segments = [];
    for (const center of plan.centers) {
      if (!live() || generation !== this.generation) return null;
      let skip = 0;
      let segmentCenter = this.tunedCenterHz;
      if (this.tunedCenterHz !== center) {
        const actual = await c.setNumber('device_center_frequency', center);
        // the unit ignores a retune it will not do (another client holds
        // control); data from wherever it stayed must not be filed here
        const tolerance = (this.sampleRateHz * USABLE_FRACTION) / 2;
        if (!isNum(actual) || Math.abs(actual - center) > tolerance) {
          throw new Error(
            `it did not retune to ${(center / 1e6).toFixed(3)} MHz ` +
              `(it reports ${actual ?? 'nothing'}).`
          );
        }
        this.tunedCenterHz = actual;
        segmentCenter = actual;
        skip = settle;
      }
      const frame = await c.nextFrame({ skip, timeoutMs: FRAME_TIMEOUT_MS });
      segments.push({
        centerHz: segmentCenter,
        sampleRateHz: this.sampleRateHz,
        bins: frame.bins,
        baseDb: this.window.baseDb,
        topDb: this.window.topDb,
      });
    }
    if (!live() || generation !== this.generation) return null;
    return {
      amplitudes: stitch(segments, plan, {
        offsetDb: this.effective.controls.levelOffsetDb ?? 0,
      }),
      clipped: clippedFraction(segments),
    };
  }

  async stopSweep() {
    this.sweeping = false;
    this.loopToken += 1;
  }

  async close() {
    this.sweeping = false;
    this.loopToken += 1;
    const c = this.client;
    this.client = null;
    if (!c) return;
    try {
      if (c.connected) {
        c.setSpectrumEnabled(false);
        if (this.startedStreaming) c.setDeviceStreaming(false);
      }
    } catch {
      // closing anyway
    }
    c.close();
  }

  // -- what the unit pushes ---------------------------------------------------

  #onProperty(name, value) {
    switch (name) {
      case 'device_center_frequency':
        this.tunedCenterHz = parseNumber(value);
        break;
      case 'device_sample_rate': {
        const sr = parseNumber(value);
        if (isNum(sr) && sr > 0 && sr !== this.sampleRateHz) {
          this.sampleRateHz = sr;
          this.#replan(); // windows are sample-rate wide: re-tile the span
        }
        break;
      }
      case 'spectrum_ref_level':
      case 'spectrum_base': {
        const v = parseNumber(value);
        if (!isNum(v)) break;
        if (name === 'spectrum_ref_level') this.window.topDb = v;
        else this.window.baseDb = v;
        break;
      }
      case 'lna_state':
        break; // always "0" on an nRSP-ST: not evidence of anything
      case 'lna_state_min':
      case 'lna_state_max': {
        // the range is per band (0–18 at 1 GHz, 0–20 across UHF, 0–27 at
        // 250 MHz) and is pushed when a retune crosses into another one
        const v = parseNumber(value);
        if (!isNum(v)) break;
        if (name === 'lna_state_max') this.lna.max = v;
        else this.lna.min = v;
        break;
      }
      case 'active_antenna':
        if (value) this.antenna = value;
        break;
      case 'can_control':
        this.canControl = parseBoolean(value);
        this.#updateWarnings();
        break;
      case 'overload':
        this.overload = parseBoolean(value);
        this.#updateWarnings();
        break;
      default:
        break;
    }
  }

  // -- warnings ---------------------------------------------------------------

  #setCondition(id, warning) {
    if (warning) this.conditions.set(id, { id, ...warning });
    else this.conditions.delete(id);
  }

  #updateWarnings() {
    if (!this.opened) return;
    this.#setCondition(
      'no-control',
      this.canControl
        ? null
        : {
            severity: 'critical',
            message:
              'Another client holds hardware control of this nRSP-ST, so ' +
              'SoundBase cannot tune it and sweeps are paused. Release control ' +
              'in the other SDRconnect session, or give this user control in ' +
              'nRSP Administrator.',
          }
    );
    this.#setCondition(
      'overload',
      this.overload
        ? {
            severity: 'warning',
            message:
              'The nRSP-ST front end is overloaded: strong signals are ' +
              'producing false ones. Lower the LNA state.',
          }
        : null
    );
    const offset = this.effective?.controls.levelOffsetDb ?? 0;
    this.#setCondition(
      'uncalibrated',
      offset === 0
        ? {
            severity: 'info',
            message:
              "Levels are on the nRSP-ST's spectrum display scale, which is " +
              'not calibrated dBm and moves with the LNA state. Relative ' +
              'readings are sound; set Level offset against a known signal for ' +
              'absolute ones.',
          }
        : null
    );
    this.onWarnings?.([...this.conditions.values()]);
  }

  #requireClient() {
    if (!this.client) {
      throw new HttpError(503, 'device_unavailable', 'the nRSP-ST is not open');
    }
    return this.client;
  }
}

/**
 * Where to connect and as whom. Addressing comes from the device's own
 * configuration (the SoundBase project), falling back to the address its id
 * encodes — never from anything on this machine. Credentials may also come
 * from the plugin's defaults, so a unit picked straight from discovery works.
 */
function connectionTarget(device, pluginConfig) {
  const config = device.config ?? {};
  const fromId = /^net:(.+?)(?::(\d+))?$/.exec(device.id ?? '');
  const host = String(config.host ?? '').trim() || fromId?.[1];
  if (!host) {
    throw new Error(
      `device ${device.id} has no address: set its IP address or hostname`
    );
  }
  return {
    host,
    port: Number(config.port) || Number(fromId?.[2]) || DEFAULT_PORT,
    secure: config.tls !== false,
    username: String(config.username ?? '').trim() ||
      String(pluginConfig.username ?? '').trim(),
    password: String(config.password ?? '') || String(pluginConfig.password ?? ''),
    fingerprint: String(config.tlsFingerprint ?? '').trim(),
  };
}
