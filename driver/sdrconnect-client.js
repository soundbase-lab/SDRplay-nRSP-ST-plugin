// A client for the SDRconnect WebSocket API (1.0.4), as built into the
// nRSP-ST from firmware 1.0.23. Everything here is about the wire; none of it
// knows what SoundBase is. driver/protocol.md is the reference for what is
// sent and why.
//
//   - wss://<host>:5454 on an nRSP-ST: TLS and authentication are mandatory
//     there. The unit's certificate is self-signed unless the owner installed
//     one, so it is not verified against a CA; pin it with `fingerprint`.
//   - ws:// for SDRconnect desktop or headless (`secure: false`), which serve
//     the same API without TLS or authentication.
//
// Every JSON field is a string on the wire, numbers and booleans included.

import dns from 'node:dns/promises';
import { EventEmitter } from 'node:events';
import net from 'node:net';
import WebSocket from 'ws';

export const DEFAULT_PORT = 5454;

/** Binary payload types: the first two bytes, little-endian uint16. */
export const PAYLOAD = Object.freeze({
  AUDIO: 1,
  IQ: 2,
  SPECTRUM: 3,
  SECONDARY_AUDIO: 4,
  SECONDARY_IQ: 5,
  SECONDARY_SPECTRUM: 6,
});

const CONNECT_TIMEOUT_MS = 5_000;
const REPLY_TIMEOUT_MS = 4_000;
const AUTH_TIMEOUT_MS = 6_000;
// How long to wait for an auth_request before concluding the server does not
// want one. An nRSP-ST always asks; SDRconnect without TLS never does.
const AUTH_GRACE_SECURE_MS = 3_000;
const AUTH_GRACE_PLAIN_MS = 400;

// auth_status carries a value the published spec does not enumerate. These
// read as a refusal; anything else is taken as success, and the raw value is
// kept on the client so a surprise can be diagnosed from the log.
const AUTH_REFUSED = /fail|denied|invalid|reject|unauthori[sz]ed|forbidden|wrong|bad|^false$|^0$/i;

const normaliseFingerprint = (fp) =>
  String(fp ?? '')
    .replace(/[^0-9a-f]/gi, '')
    .toUpperCase();

export class SdrConnectError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

export class SdrConnectClient extends EventEmitter {
  #ws = null;
  #closedByUs = false;
  #dead = false;
  #pendingGets = new Map(); // property -> [{ resolve, reject, timer }]
  #frameWaiters = new Set();
  #authWaiter = null;

  /**
   * @param {object} opts
   * @param {string} opts.host
   * @param {number} [opts.port]
   * @param {boolean} [opts.secure]   wss:// (an nRSP-ST) or ws:// (SDRconnect)
   * @param {string} [opts.username]
   * @param {string} [opts.password]
   * @param {string} [opts.fingerprint] SHA-256 of the unit's certificate, to pin it
   */
  constructor({
    host,
    port = DEFAULT_PORT,
    secure = true,
    username = '',
    password = '',
    fingerprint = '',
    connectTimeoutMs = CONNECT_TIMEOUT_MS,
    replyTimeoutMs = REPLY_TIMEOUT_MS,
    authGraceMs,
  }) {
    super();
    this.host = host;
    this.port = port;
    this.secure = secure;
    this.username = username;
    this.password = password;
    this.fingerprint = normaliseFingerprint(fingerprint);
    this.connectTimeoutMs = connectTimeoutMs;
    this.replyTimeoutMs = replyTimeoutMs;
    this.authGraceMs =
      authGraceMs ?? (secure ? AUTH_GRACE_SECURE_MS : AUTH_GRACE_PLAIN_MS);

    /** last value seen per property, from responses and pushes alike */
    this.properties = new Map();
    /** the latest primary spectrum frame and a running count of them */
    this.frameSeq = 0;
    this.lastFrame = null;
    /** what the server presented, for the log and for pinning */
    this.peerFingerprint = null;
    this.authenticated = false;
    this.authStatus = null;
    /** set by the owner; called once when the connection dies unprompted */
    this.onFatal = null;
  }

  get url() {
    return `${this.secure ? 'wss' : 'ws'}://${this.host}:${this.port}/`;
  }

  get connected() {
    return this.#ws?.readyState === WebSocket.OPEN && !this.#dead;
  }

  async connect() {
    // Resolve first, IPv4 first. A .local name looked up any-family waits ~5s
    // for an AAAA answer an nRSP-ST never gives, which outlasts the handshake
    // timeout and turns "port closed" into a misleading "handshake timed out".
    const address = await resolveHost(this.host).catch((err) => {
      throw this.#describeConnectError(err);
    });
    const url = `${this.secure ? 'wss' : 'ws'}://${
      net.isIPv6(address) ? `[${address}]` : address
    }:${this.port}/`;

    // Everything that arrives before connect() resolves (the auth_request in
    // particular) has to be seen, so listeners go on before the socket opens.
    const ws = new WebSocket(url, {
      rejectUnauthorized: false, // self-signed by default; see `fingerprint`
      handshakeTimeout: this.connectTimeoutMs,
      perMessageDeflate: false,
      ...(net.isIP(this.host) ? {} : { servername: this.host }),
    });
    this.#ws = ws;
    ws.binaryType = 'nodebuffer';

    ws.on('upgrade', (res) => {
      const cert = res.socket?.getPeerCertificate?.();
      if (cert?.fingerprint256) this.peerFingerprint = cert.fingerprint256;
    });
    ws.on('message', (data, isBinary) => this.#onMessage(data, isBinary));

    await new Promise((resolve, reject) => {
      const fail = (err) => {
        cleanup();
        reject(this.#describeConnectError(err));
      };
      const opened = () => {
        cleanup();
        resolve();
      };
      const cleanup = () => {
        ws.off('open', opened);
        ws.off('error', fail);
      };
      ws.once('open', opened);
      ws.once('error', fail);
    });

    if (
      this.fingerprint &&
      normaliseFingerprint(this.peerFingerprint) !== this.fingerprint
    ) {
      this.close();
      throw new SdrConnectError(
        'certificate_mismatch',
        `${this.host} presented certificate ${this.peerFingerprint ?? '(none)'}, ` +
          `not the pinned ${this.fingerprint}. If the unit's certificate was ` +
          'replaced on purpose, update the pinned fingerprint.'
      );
    }

    ws.on('close', (code, reason) =>
      this.#die(
        new SdrConnectError(
          'closed',
          `connection to ${this.host}:${this.port} closed` +
            (code ? ` (${code}${reason?.length ? ` ${reason}` : ''})` : '')
        )
      )
    );
    ws.on('error', (err) => this.#die(err));

    await this.#authenticate();
  }

  // -- authentication --------------------------------------------------------

  async #authenticate() {
    // Wait briefly for the server to ask. Any other message first means it is
    // not going to.
    const request = await this.#waitForAuth(
      (m) => m.event_type === 'auth_request' || m.event_type !== 'auth_status',
      this.authGraceMs
    ).catch(() => null);

    if (this.#dead) {
      throw new SdrConnectError(
        'closed',
        `${this.host}:${this.port} closed the connection straight after opening it.`
      );
    }
    if (!request || request.event_type !== 'auth_request') {
      this.authenticated = !this.secure;
      return;
    }
    if (!this.username || !this.password) {
      this.close();
      throw new SdrConnectError(
        'credentials_required',
        `${this.host} requires a username and password. Set them in this ` +
          "device's settings, or as the plugin's default credentials."
      );
    }

    const status = this.#waitForAuth(
      (m) => m.event_type === 'auth_status',
      AUTH_TIMEOUT_MS
    );
    this.send('auth', this.username, this.password);
    let reply;
    try {
      reply = await status;
    } catch (err) {
      this.close();
      if (err.code === 'closed') {
        throw new SdrConnectError(
          'auth_refused',
          `${this.host} closed the connection after the credentials were sent: ` +
            'the username or password is probably wrong.'
        );
      }
      throw new SdrConnectError(
        'auth_timeout',
        `${this.host} did not answer the login within ${AUTH_TIMEOUT_MS / 1000}s.`
      );
    }
    this.authStatus = reply.value ?? '';
    if (AUTH_REFUSED.test(this.authStatus)) {
      this.close();
      throw new SdrConnectError(
        'auth_refused',
        `${this.host} refused the login for "${this.username}" ` +
          `(auth_status: ${this.authStatus || 'empty'}). Check the username and ` +
          'password in nRSP Administrator > Users.'
      );
    }
    this.authenticated = true;
  }

  #waitForAuth(match, timeoutMs) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#authWaiter = null;
        reject(new SdrConnectError('timeout', 'no auth message'));
      }, timeoutMs);
      this.#authWaiter = {
        match,
        resolve: (m) => {
          clearTimeout(timer);
          this.#authWaiter = null;
          resolve(m);
        },
        reject: (err) => {
          clearTimeout(timer);
          this.#authWaiter = null;
          reject(err);
        },
      };
    });
  }

  // -- incoming --------------------------------------------------------------

  #onMessage(data, isBinary) {
    if (isBinary) {
      if (data.length < 2) return;
      const type = data.readUInt16LE(0);
      if (type !== PAYLOAD.SPECTRUM) return; // audio, IQ, secondary tuner
      // copy: ws may reuse the buffer it handed us
      const bins = Uint8Array.prototype.slice.call(data, 2);
      this.frameSeq += 1;
      this.lastFrame = { seq: this.frameSeq, bins, at: Date.now() };
      for (const waiter of this.#frameWaiters) waiter.check();
      return;
    }

    let message;
    try {
      message = JSON.parse(data.toString('utf8'));
    } catch {
      return; // the spec says one JSON message per frame; ignore anything else
    }
    if (!message || typeof message !== 'object') return;

    if (this.#authWaiter?.match(message)) {
      this.#authWaiter.resolve(message);
      if (message.event_type === 'auth_request') return;
      if (message.event_type === 'auth_status') return;
    }

    const { event_type: type, property, value } = message;
    if (type === 'property_changed' || type === 'get_property_response') {
      if (typeof property !== 'string') return;
      const text = value == null ? '' : String(value);
      this.properties.set(property, text);
      if (type === 'get_property_response') {
        const queue = this.#pendingGets.get(property);
        const waiter = queue?.shift();
        if (waiter) {
          clearTimeout(waiter.timer);
          waiter.resolve(text);
        }
      }
      this.emit('property', property, text, message.device ?? 'primary');
    }
  }

  // -- outgoing --------------------------------------------------------------

  send(eventType, property = '', value = '') {
    if (!this.connected) {
      throw new SdrConnectError(
        'not_connected',
        `not connected to ${this.host}:${this.port}`
      );
    }
    this.#ws.send(
      JSON.stringify({
        event_type: eventType,
        property,
        value: String(value),
      })
    );
  }

  /** Ask for a property and resolve with its value, as a string. */
  getProperty(property) {
    return new Promise((resolve, reject) => {
      const queue = this.#pendingGets.get(property) ?? [];
      this.#pendingGets.set(property, queue);
      const waiter = { resolve, reject, timer: null };
      waiter.timer = setTimeout(() => {
        const i = queue.indexOf(waiter);
        if (i >= 0) queue.splice(i, 1);
        reject(
          new SdrConnectError(
            'timeout',
            `${this.host} did not report ${property} within ` +
              `${this.replyTimeoutMs / 1000}s`
          )
        );
      }, this.replyTimeoutMs);
      queue.push(waiter);
      try {
        this.send('get_property', property);
      } catch (err) {
        clearTimeout(waiter.timer);
        queue.splice(queue.indexOf(waiter), 1);
        reject(err);
      }
    });
  }

  /**
   * Set a property, then read it back. set_property has no acknowledgement of
   * its own, and the device clamps or ignores what it cannot do — the read-back
   * is the only statement of what is now in force.
   */
  async setProperty(property, value) {
    this.send('set_property', property, value);
    return this.getProperty(property);
  }

  /**
   * Resolve once `property` satisfies `predicate` — from the cache, a push or
   * a response — or with its last known value after `timeoutMs`. Never rejects:
   * the caller decides what a timeout means.
   */
  waitForProperty(property, predicate, timeoutMs) {
    const current = this.properties.get(property);
    if (current !== undefined && predicate(current)) return Promise.resolve(current);
    return new Promise((resolve) => {
      const onProperty = (name, value) => {
        if (name !== property || !predicate(value)) return;
        cleanup();
        resolve(value);
      };
      const timer = setTimeout(() => {
        cleanup();
        resolve(this.properties.get(property) ?? null);
      }, timeoutMs);
      const cleanup = () => {
        clearTimeout(timer);
        this.off('property', onProperty);
      };
      this.on('property', onProperty);
    });
  }

  async getNumber(property) {
    return parseNumber(await this.getProperty(property));
  }

  async setNumber(property, value) {
    return parseNumber(await this.setProperty(property, value));
  }

  async getBoolean(property) {
    return parseBoolean(await this.getProperty(property));
  }

  setSpectrumEnabled(on) {
    this.send('spectrum_enable', '', on ? 'true' : 'false');
  }

  setDeviceStreaming(on) {
    this.send('device_stream_enable', '', on ? 'true' : 'false');
  }

  selectDeviceByName(name) {
    this.send('selected_device_name', '', name);
  }

  /**
   * Resolve with the bins of the next primary spectrum frame after `after`
   * (default: the latest seen), having let `skip` more go by first. Skipping
   * is how a retune settles: frames already in flight describe the old centre.
   */
  nextFrame({ after = this.frameSeq, skip = 0, timeoutMs = 3_000 } = {}) {
    const wanted = after + skip + 1;
    return new Promise((resolve, reject) => {
      const waiter = {
        check: () => {
          if (this.lastFrame && this.lastFrame.seq >= wanted) {
            done();
            resolve(this.lastFrame);
          }
        },
        reject: (err) => {
          done();
          reject(err);
        },
      };
      const timer = setTimeout(() => {
        done();
        reject(
          new SdrConnectError(
            'no_spectrum',
            `${this.host} sent no spectrum for ${timeoutMs / 1000}s`
          )
        );
      }, timeoutMs);
      const done = () => {
        clearTimeout(timer);
        this.#frameWaiters.delete(waiter);
      };
      this.#frameWaiters.add(waiter);
      waiter.check();
    });
  }

  // -- teardown --------------------------------------------------------------

  #rejectAll(err) {
    for (const queue of this.#pendingGets.values()) {
      for (const waiter of queue.splice(0)) {
        clearTimeout(waiter.timer);
        waiter.reject(err);
      }
    }
    for (const waiter of [...this.#frameWaiters]) waiter.reject(err);
    this.#authWaiter?.reject(err);
  }

  #die(err) {
    if (this.#dead) return;
    this.#dead = true;
    const reason =
      err instanceof Error
        ? err
        : new SdrConnectError('closed', `connection to ${this.host} closed`);
    this.#rejectAll(reason);
    if (!this.#closedByUs) this.onFatal?.(reason);
  }

  close() {
    this.#closedByUs = true;
    this.onFatal = null; // a close we asked for is not a failure
    const ws = this.#ws;
    this.#die(
      new SdrConnectError('closed', `connection to ${this.host} was closed`)
    );
    if (ws && ws.readyState !== WebSocket.CLOSED) {
      try {
        ws.terminate();
      } catch {
        // already gone
      }
    }
    this.#ws = null;
  }

  #describeConnectError(err) {
    const where = `${this.host}:${this.port}`;
    switch (err?.code) {
      case 'ECONNREFUSED':
        return new SdrConnectError(
          'refused',
          `${where} refused the connection. On an nRSP-ST, turn on ` +
            '"Enable WebSocket API (port 5454)" in nRSP Administrator > ' +
            'Streaming (firmware 1.0.23 or later).'
        );
      case 'ENOTFOUND':
      case 'EAI_AGAIN':
        return new SdrConnectError(
          'not_found',
          `${this.host} could not be resolved. Use the unit's IP address if ` +
            'this computer cannot resolve .local names.'
        );
      case 'ETIMEDOUT':
      case 'EHOSTUNREACH':
      case 'ENETUNREACH':
        return new SdrConnectError(
          'unreachable',
          `${where} is not reachable from this computer. Check it is powered ` +
            'and on the same network.'
        );
      case 'EPROTO':
      case 'ERR_SSL_WRONG_VERSION_NUMBER':
        return new SdrConnectError(
          'tls',
          `${where} did not speak TLS. If this is SDRconnect rather than an ` +
            'nRSP-ST, turn off "Use TLS" for the device.'
        );
      default:
        if (/handshake timed out|Opening handshake has timed out/i.test(err?.message)) {
          return new SdrConnectError(
            'timeout',
            `${where} accepted a connection but did not complete the WebSocket ` +
              `handshake within ${this.connectTimeoutMs / 1000}s.`
          );
        }
        if (/Unexpected server response: (\d+)/.test(err?.message ?? '')) {
          return new SdrConnectError(
            'http',
            `${where} answered, but not as the SDRconnect WebSocket API ` +
              `(${err.message}).`
          );
        }
        return err instanceof Error
          ? err
          : new SdrConnectError('unknown', String(err));
    }
  }
}

async function resolveHost(host) {
  if (net.isIP(host)) return host;
  try {
    return (await dns.lookup(host, { family: 4 })).address;
  } catch (err) {
    // an IPv6-only host is plausible on a managed network; an IPv6-only
    // .local nRSP-ST is not, and asking again costs another 5s timeout
    if (/\.local\.?$/i.test(host)) throw err;
    return (await dns.lookup(host)).address;
  }
}

export function parseNumber(text) {
  const n = Number(String(text).trim());
  return Number.isFinite(n) ? n : null;
}

export function parseBoolean(text) {
  return /^(true|1|yes|on)$/i.test(String(text).trim());
}
