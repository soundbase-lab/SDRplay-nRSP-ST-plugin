// Finding nRSP-ST units on the local network.
//
// Every nRSP unit advertises `_sdrplay-nrsp-connect._tcp` over mDNS, with an
// instance and host name derived from its serial number:
//
//   nrsp240516f750._sdrplay-nrsp-connect._tcp.local.  ->  nrsp240516f750.local.:50000
//   TXT  VERSION=1 LABEL=nRSP
//
// Port 50000 is SDRconnect's native protocol. The WebSocket API is a separate
// listener on 5454 that is off by default, so the advertisement says a unit
// exists, not that this plugin can talk to it; `portOpen` answers that.
//
// The browser runs only while discovery is being asked for. The shell calls
// discoverDevices once a second during an enumeration window and never
// otherwise, so the socket closes itself after IDLE_STOP_MS without a call
// and an idle plugin sends no multicast at all.

import net from 'node:net';
import createMdns from 'multicast-dns';

export const SERVICE = '_sdrplay-nrsp-connect._tcp.local';
const QUERY_EVERY_MS = 3_000;
const IDLE_STOP_MS = 30_000;
const FORGET_AFTER_MS = 45_000;
const PORT_CHECK_TTL_MS = 10_000;
const PORT_CHECK_TIMEOUT_MS = 800;

const strip = (name) => String(name ?? '').replace(/\.$/, '');

class NrspBrowser {
  #mdns = null;
  #queryTimer = null;
  #idleTimer = null;
  /** instance -> { instance, hostname, port, addresses: Set, txt, seenAt } */
  units = new Map();
  /** hostname -> IPv4, for hosts this machine cannot resolve as .local */
  addressOf = new Map();

  touch() {
    if (!this.#mdns) this.#start();
    clearTimeout(this.#idleTimer);
    this.#idleTimer = setTimeout(() => this.stop(), IDLE_STOP_MS);
    this.#idleTimer.unref?.();
  }

  #start() {
    try {
      this.#mdns = createMdns();
    } catch {
      this.#mdns = null; // no multicast here (sandbox, no interface): no units
      return;
    }
    this.#mdns.on('response', (packet) => this.#onPacket(packet));
    this.#mdns.on('error', () => {}); // a flaky interface is not a crash
    this.#query();
    this.#queryTimer = setInterval(() => this.#query(), QUERY_EVERY_MS);
    this.#queryTimer.unref?.();
  }

  #query() {
    try {
      this.#mdns?.query({ questions: [{ name: SERVICE, type: 'PTR' }] });
    } catch {
      // sending can fail transiently when an interface goes away
    }
  }

  #onPacket(packet) {
    const records = [...(packet.answers ?? []), ...(packet.additionals ?? [])];
    const now = Date.now();
    for (const r of records) {
      if (r.type === 'PTR' && strip(r.name) === SERVICE) {
        const instance = strip(r.data);
        const unit = this.units.get(instance) ?? {
          instance,
          hostname: null,
          port: null,
          txt: {},
          seenAt: now,
        };
        unit.seenAt = now;
        this.units.set(instance, unit);
      }
    }
    for (const r of records) {
      if (r.type === 'SRV' && strip(r.name).endsWith(SERVICE)) {
        const instance = strip(r.name);
        const unit = this.units.get(instance) ?? { instance, txt: {} };
        unit.hostname = strip(r.data?.target);
        unit.port = r.data?.port ?? null;
        unit.seenAt = now;
        this.units.set(instance, unit);
      } else if (r.type === 'TXT' && strip(r.name).endsWith(SERVICE)) {
        const unit = this.units.get(strip(r.name));
        if (unit) unit.txt = parseTxt(r.data);
      } else if (r.type === 'A') {
        this.addressOf.set(strip(r.name).toLowerCase(), r.data);
      }
    }
    // a SRV without its A record: ask for the address
    for (const unit of this.units.values()) {
      if (unit.hostname && !this.addressOf.has(unit.hostname.toLowerCase())) {
        try {
          this.#mdns?.query({ questions: [{ name: unit.hostname, type: 'A' }] });
        } catch {
          // next round
        }
      }
    }
  }

  list() {
    const now = Date.now();
    for (const [instance, unit] of this.units) {
      if (now - unit.seenAt > FORGET_AFTER_MS) this.units.delete(instance);
    }
    return [...this.units.values()].filter((u) => u.hostname);
  }

  stop() {
    clearInterval(this.#queryTimer);
    clearTimeout(this.#idleTimer);
    this.#queryTimer = null;
    try {
      this.#mdns?.destroy();
    } catch {
      // already closed
    }
    this.#mdns = null;
  }
}

function parseTxt(data) {
  const entries = Array.isArray(data) ? data : [data];
  const txt = {};
  for (const entry of entries) {
    const text = Buffer.isBuffer(entry) ? entry.toString('utf8') : String(entry);
    const eq = text.indexOf('=');
    if (eq > 0) txt[text.slice(0, eq)] = text.slice(eq + 1);
  }
  return txt;
}

let browser = null;

/** nRSP units currently advertising, as { instance, hostname, address, txt }. */
export function browseNrsp() {
  browser ??= new NrspBrowser();
  browser.touch();
  return browser.list().map((u) => ({
    instance: u.instance.replace(`.${SERVICE}`, ''),
    hostname: u.hostname,
    address: browser.addressOf.get(u.hostname.toLowerCase()) ?? null,
    txt: u.txt,
  }));
}

/** The IPv4 mDNS last gave for a .local hostname, if any. */
export function mdnsAddressOf(hostname) {
  return browser?.addressOf.get(String(hostname).toLowerCase()) ?? null;
}

export function stopBrowsing() {
  browser?.stop();
}

const portChecks = new Map(); // "host:port" -> { at, open: Promise<boolean> }

/**
 * Is something listening at host:port? A bare TCP connect, never a WebSocket
 * session: a login every few seconds would show up as a user on the unit.
 * Cached briefly, so the one-second discovery cadence costs one connect per
 * ten seconds per address.
 */
export function portOpen(host, port) {
  const key = `${host}:${port}`;
  const cached = portChecks.get(key);
  if (cached && Date.now() - cached.at < PORT_CHECK_TTL_MS) return cached.open;
  const open = new Promise((resolve) => {
    const socket = net.createConnection({ host, port });
    const finish = (result) => {
      socket.destroy();
      resolve(result);
    };
    socket.setTimeout(PORT_CHECK_TIMEOUT_MS, () => finish(false));
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
  });
  portChecks.set(key, { at: Date.now(), open });
  return open;
}
