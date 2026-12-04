// A fake nRSP-ST speaking the SDRconnect WebSocket API, for tests and for
// trying the plugin in SoundBase with no hardware (`npm run fake`).
//
// It mimics what a real nRSP-ST (API 1.0.4) was measured doing — see
// driver/protocol.md, "Observed on hardware":
//
//   - wss:// with an auth_request on connect; auth_status "true" on success
//   - hardware control granted shortly *after* login; sets before then, or
//     without control, are silently ignored
//   - every value a string, floats as "2000000.000000"; unknown properties
//     get no reply at all
//   - out-of-range values ignored rather than clamped (spectrum window limits
//     -160 / 0; sample rates 2, 6, 8, 10 MS/s only)
//   - lna_state applies (it is RF gain: higher is more) but always reads 0
//   - 512-bin type-3 spectrum frames, DC-centred, outer 1/16 each side zero,
//     only while the device is streaming
//   - a retune that reaches the spectrum frames *after* it is acknowledged,
//     which is the reason the adapter discards frames after every step
//
// The signals sit at fixed absolute frequencies, so a stitched wide sweep can
// be checked for carriers in the right places.

import http from 'node:http';
import https from 'node:https';
import { WebSocketServer } from 'ws';

export const FAKE_SAMPLE_RATES_HZ = [2e6, 6e6, 8e6, 10e6];
const LNA_DB_PER_STEP = 2.3; // measured: 0 -> 20 raised a carrier ~45 dB

export const DEFAULT_CARRIERS = [
  { hz: 500_000_000, db: -40, widthHz: 100_000 },
  { hz: 560_500_000, db: -55, widthHz: 100_000 },
  { hz: 610_000_000, db: -60, widthHz: 100_000 },
];

const READ_ONLY = new Set([
  'lna_state_min',
  'lna_state_max',
  'started',
  'overload',
  'valid_antennas',
  'valid_devices',
  'active_device',
  'api_version',
  'iq_available',
  'demod_max_bandwidth',
  'signal_power',
  'signal_snr',
]);

export async function startFakeNrsp({
  port = 0,
  host = '127.0.0.1',
  secure = true,
  cert,
  key,
  username = 'admin',
  password = 'secret',
  authStatusOk = 'true',
  authStatusRefused = 'false',
  binCount = 512,
  frameIntervalMs = 80,
  retuneLagFrames = 2,
  controlGrantDelayMs = 50,
  carriers = DEFAULT_CARRIERS,
  noiseDb = -100,
} = {}) {
  if (secure && !(cert && key)) {
    throw new Error('a secure fake needs cert and key');
  }
  const state = {
    device_center_frequency: '100000000',
    device_sample_rate: '2000000.000000',
    device_vfo_frequency: '100000000',
    lna_state: '0.000000', // what it reports, always
    lna_state_min: '0.000000',
    lna_state_max: '26.000000',
    valid_antennas: 'Antenna A,Antenna B,Antenna C',
    active_antenna: 'Antenna A',
    started: 'false',
    overload: 'false',
    spectrum_ref_level: '-20.000000',
    spectrum_base: '-145.000000',
    api_version: '1.0.4',
    valid_devices: 'nRSP-ST (WebSocket API)',
    active_device: '0',
  };
  // what lna_state really is, which the unit never reports
  let lnaApplied = 0;
  // whether the unit lets anyone have control (test hook: set('can_control'))
  let controlAllowed = true;
  // what the radio is really tuned to, which trails the property on a retune
  let rfCenter = Number(state.device_center_frequency);
  let pendingRetune = null;
  const sessions = new Set();
  const stats = { logins: 0, refusedLogins: 0, retunes: 0, framesSent: 0 };

  const server = secure
    ? https.createServer({ cert, key })
    : http.createServer();
  const wss = new WebSocketServer({ server });

  const valueFor = (session, property) =>
    property === 'can_control'
      ? String(session.canControl && controlAllowed)
      : state[property];

  const push = (property) => {
    for (const s of sessions) {
      if (s.authed) {
        s.sendJson({
          event_type: 'property_changed',
          property,
          device: 'primary',
          value: valueFor(s, property),
        });
      }
    }
  };

  const setState = (property, value) => {
    if (property === 'can_control') {
      controlAllowed = String(value) === 'true';
      push('can_control');
      return;
    }
    const text = String(value);
    if (state[property] === text) return;
    state[property] = text;
    if (property === 'device_center_frequency') {
      stats.retunes += 1;
      pendingRetune = { hz: Number(text), frames: retuneLagFrames };
    }
    push(property);
  };

  // What the hardware does with a set: the new value as it reports it, or
  // null when it ignores the request. It ignores out-of-range values rather
  // than clamping them.
  const f6 = (n) => n.toFixed(6);
  const settle = (property, raw) => {
    const n = Number(raw);
    switch (property) {
      case 'device_center_frequency':
      case 'device_vfo_frequency':
        return Number.isFinite(n) && n >= 1e3 && n <= 2e9
          ? String(Math.round(n))
          : null;
      case 'device_sample_rate':
        return FAKE_SAMPLE_RATES_HZ.includes(n) ? f6(n) : null;
      case 'spectrum_base':
        return Number.isFinite(n) && n >= -160 && n < Number(state.spectrum_ref_level)
          ? f6(n)
          : null;
      case 'spectrum_ref_level':
        return Number.isFinite(n) && n <= 0 && n > Number(state.spectrum_base)
          ? f6(n)
          : null;
      case 'active_antenna':
        return state.valid_antennas.split(',').includes(String(raw))
          ? String(raw)
          : null;
      default:
        return null;
    }
  };

  const buildFrame = () => {
    if (pendingRetune) {
      if (pendingRetune.frames <= 0) {
        rfCenter = pendingRetune.hz;
        pendingRetune = null;
      } else {
        pendingRetune.frames -= 1;
      }
    }
    const sr = Number(state.device_sample_rate);
    const top = Number(state.spectrum_ref_level);
    const base = Number(state.spectrum_base);
    const gain = lnaApplied * LNA_DB_PER_STEP;
    const dead = binCount / 16;
    const buf = Buffer.alloc(2 + binCount);
    buf.writeUInt16LE(3, 0);
    for (let i = 0; i < binCount; i += 1) {
      if (i < dead || i >= binCount - dead) continue; // stays 0, as on the unit
      const f = rfCenter + ((i - binCount / 2) * sr) / binCount;
      let db = noiseDb + gain + (Math.random() * 3 - 1.5);
      for (const c of carriers) {
        const shaped = c.db + gain - 40 * ((f - c.hz) / c.widthHz) ** 2;
        if (shaped > db) db = shaped;
      }
      const t = (db - base) / (top - base);
      buf[2 + i] = Math.round(Math.min(1, Math.max(0, t)) * 255);
    }
    return buf;
  };

  wss.on('connection', (ws) => {
    const session = {
      ws,
      canControl: false,
      authed: !secure,
      spectrum: false,
      timer: null,
      sendJson: (m) => {
        if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(m));
      },
    };
    sessions.add(session);

    const updateStream = () => {
      const want = session.spectrum && state.started === 'true';
      if (want && !session.timer) {
        session.timer = setInterval(() => {
          if (ws.readyState !== ws.OPEN) return;
          ws.send(buildFrame());
          stats.framesSent += 1;
        }, frameIntervalMs);
      } else if (!want && session.timer) {
        clearInterval(session.timer);
        session.timer = null;
      }
    };
    session.updateStream = updateStream;

    if (secure) session.sendJson({ event_type: 'auth_request', property: '', value: '' });
    const grantControl = () => {
      session.controlTimer = setTimeout(() => {
        session.canControl = true;
        session.sendJson({
          event_type: 'property_changed',
          property: 'can_control',
          device: 'primary',
          value: String(controlAllowed),
        });
      }, controlGrantDelayMs);
    };
    if (!secure) grantControl();

    ws.on('message', (data, isBinary) => {
      if (isBinary) return;
      let m;
      try {
        m = JSON.parse(data.toString('utf8'));
      } catch {
        return;
      }
      const { event_type: type, property = '', value = '' } = m;
      if (type === 'auth') {
        if (property === username && value === password) {
          session.authed = true;
          stats.logins += 1;
          session.sendJson({ event_type: 'auth_status', property: '', value: authStatusOk });
          grantControl();
        } else {
          stats.refusedLogins += 1;
          session.sendJson({ event_type: 'auth_status', property: '', value: authStatusRefused });
          ws.close();
        }
        return;
      }
      if (!session.authed) return; // the unit ignores everything before a login

      switch (type) {
        case 'get_property': {
          const v = valueFor(session, property);
          if (v === undefined) break; // the unit does not answer for unknown properties
          session.sendJson({
            event_type: 'get_property_response',
            property,
            device: 'primary',
            value: v,
          });
          break;
        }
        case 'set_property': {
          if (READ_ONLY.has(property)) break;
          if (!(session.canControl && controlAllowed)) break; // ignored
          if (property === 'lna_state') {
            const n = Number(value);
            if (Number.isInteger(n) && n >= 0 && n <= Number(state.lna_state_max)) {
              lnaApplied = n;
            }
            push('lna_state'); // reports "0.000000", as the unit does
            break;
          }
          const settled = settle(property, value);
          if (settled !== null) setState(property, settled);
          break;
        }
        case 'spectrum_enable':
          session.spectrum = value === 'true';
          updateStream();
          break;
        case 'device_stream_enable':
          setState('started', value === 'true' ? 'true' : 'false');
          for (const s of sessions) s.updateStream?.();
          break;
        case 'selected_device_name':
          if (state.valid_devices.split(',').includes(value)) {
            setState('active_device', value);
          }
          break;
        default:
          break; // audio, IQ, recording: not modelled
      }
    });

    ws.on('close', () => {
      clearTimeout(session.controlTimer);
      clearInterval(session.timer);
      sessions.delete(session);
    });
  });

  await new Promise((resolve) => server.listen(port, host, resolve));

  return {
    port: server.address().port,
    host,
    state,
    stats,
    get rfCenter() {
      return rfCenter;
    },
    /** the LNA state really in force, which the unit never reports */
    get lnaApplied() {
      return lnaApplied;
    },
    get clientCount() {
      return sessions.size;
    },
    /** change a value as the unit itself would, pushing it to every client */
    set(property, value) {
      setState(property, value);
      for (const s of sessions) s.updateStream?.();
    },
    /** drop every connection, as a unit losing power would */
    dropAll() {
      for (const s of sessions) s.ws.terminate();
    },
    async close() {
      for (const s of sessions) {
        clearInterval(s.timer);
        clearTimeout(s.controlTimer);
        s.ws.terminate();
      }
      await new Promise((resolve) => wss.close(() => resolve()));
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}
