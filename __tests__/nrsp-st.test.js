// The plugin booted under the real shell, against a fake nRSP-ST, over HTTP.
//
// Written against the SpectrumAnalyzer contract rather than the fake's
// internals, so it keeps its meaning against hardware. The fake's carriers sit
// at fixed frequencies (500, 560.5 and 610 MHz), which is what lets a stitched
// wide sweep be checked for putting them in the right place.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runPlugin, SoundBasePlugin } from '@soundbase/plugin-shell';
import { startFakeNrsp, DEFAULT_CARRIERS } from '../driver/fake-nrsp.js';
import {
  PRODUCT,
  createSpectrumAnalyzerAdapter,
  discoverDevices,
} from '../adapter.js';

const manifest = JSON.parse(
  readFileSync(new URL('../soundbase-plugin.json', import.meta.url), 'utf8')
);
const cert = readFileSync(new URL('./fixtures/fake-nrsp-cert.pem', import.meta.url));
const key = readFileSync(new URL('./fixtures/fake-nrsp-key.pem', import.meta.url));

const unit = await startFakeNrsp({ cert, key, frameIntervalMs: 4 });
const ADDRESS = `127.0.0.1:${unit.port}`;
const DEVICE_ID = `net:${ADDRESS}`;
const DEVICE_PATH = `/devices/${encodeURIComponent(DEVICE_ID)}`;

// exactly what main.js does
class Plugin extends SoundBasePlugin {
  async discoverDevices() {
    return discoverDevices(this.config);
  }
  createSpectrumAnalyzerAdapter(device) {
    return createSpectrumAnalyzerAdapter(device, this.config);
  }
}

const handle = await runPlugin(Plugin, {
  manifestPath: new URL('../soundbase-plugin.json', import.meta.url),
  handleSignals: false,
});

const request = async (method, path, body) => {
  const res = await fetch(`${handle.url}${path}`, {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
};
const deviceRow = async (id = DEVICE_ID) =>
  (await request('GET', '/devices')).body.devices.find((d) => d.id === id);
const delay = (ms) => new Promise((r) => setTimeout(r, ms));

// mDNS off: a test must never find, and retune, a real unit on this network
await request('PUT', '/config', {
  values: {
    mdnsDiscovery: false,
    addresses: ADDRESS,
    username: 'admin',
    password: 'secret',
  },
});

test.after(async () => {
  await handle.close();
  await unit.close();
});

const nextTrace = async (after = 0, timeoutMs = 10_000) => {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const res = await request('GET', `${DEVICE_PATH}/trace`);
    if (res.status === 200 && res.body.sweepId > after) return res.body;
    if (Date.now() > deadline)
      throw new Error(`no trace after sweep ${after}: ${JSON.stringify(res.body)}`);
    await delay(20);
  }
};
const levelAt = (trace, hz) => {
  const i = Math.round(((hz - trace.startHz) / (trace.stopHz - trace.startHz)) * (trace.pointCount - 1));
  return Math.max(...trace.amplitudesDbm.slice(Math.max(0, i - 2), i + 3));
};
const median = (xs) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];

test('the product the adapter announces is the one the manifest declares', () => {
  const declared = manifest.products.map((p) => p.deviceTypeId);
  assert.deepEqual(declared, [PRODUCT]);
  assert.ok(PRODUCT.startsWith(`plugin:${manifest.id}/`));
});

test('a configured address is discovered with a stable, address-derived id', async () => {
  const device = await deviceRow();
  assert.ok(device, 'discovered');
  assert.equal(device.product, PRODUCT);
  assert.equal(device.discovered, true);
  assert.equal(device.transport.port, unit.port);
});

test('an address with nothing on it is an empty result, not an error', async () => {
  assert.deepEqual(
    await discoverDevices({ mdnsDiscovery: false, addresses: '127.0.0.1:1' }),
    []
  );
});

test('open() reports the range, RBWs from the bin count, and the unit\'s own controls', async () => {
  const applied = await request('POST', `${DEVICE_PATH}/configuration`, {
    startHz: 470e6,
    stopHz: 616e6,
    pointCount: 1461,
  });
  assert.equal(applied.status, 200, JSON.stringify(applied.body));
  const caps = (await deviceRow()).capabilities;
  assert.equal(caps.minFrequencyHz, 1_000);
  assert.equal(caps.maxFrequencyHz, 2_000_000_000);
  // 512 bins: sample rate / 512, for the rates the unit accepts
  assert.deepEqual(caps.rbwHz, [3906, 11719, 15625, 19531]);
  const byId = Object.fromEntries(caps.controls.map((c) => [c.id, c]));
  assert.deepEqual(Object.keys(byId), ['lnaState', 'antenna', 'levelOffsetDb', 'settleFrames']);
  assert.equal(byId.lnaState.max, 26, 'range read from lna_state_max');
  assert.deepEqual(
    byId.antenna.choices.map((c) => c.id),
    ['Antenna A', 'Antenna B', 'Antenna C']
  );
  assert.equal(unit.state.started, 'true', 'the radio was started to get spectrum');
  // the unit's own limits; it ignores anything wider
  assert.equal(unit.state.spectrum_ref_level, '0.000000');
  assert.equal(unit.state.spectrum_base, '-160.000000');
  assert.equal(unit.lnaApplied, 0, 'set explicitly, since the unit cannot report it');
});

test('a wide UHF span is stepped and stitched, with carriers where they really are', async (t) => {
  const applied = await request('POST', `${DEVICE_PATH}/configuration`, {
    startHz: 470e6,
    stopHz: 616e6,
    pointCount: 1461,
  });
  assert.equal(applied.body.startHz, 470e6);
  assert.equal(applied.body.stopHz, 616e6);
  assert.equal(applied.body.pointCount, 1461);
  assert.ok(applied.body.resolved.sweepTimeMs > 0, 'a sweep time estimate');
  assert.equal(applied.body.resolved.rbwHz, 19531, 'auto RBW: 10 MS/s, the fewest steps');
  assert.equal(unit.state.device_sample_rate, '10000000.000000');

  const retunes = unit.stats.retunes;
  await request('POST', `${DEVICE_PATH}/sweep/start`);
  t.after(() => request('POST', `${DEVICE_PATH}/sweep/stop`));
  // the first sweep may have begun before the plan settled; judge the second
  const first = await nextTrace(0);
  const trace = await nextTrace(first.sweepId);

  assert.equal(trace.amplitudesDbm.length, 1461);
  assert.equal(trace.unit, 'dBm');
  // 146 MHz in 7.5 MHz windows (75% of 10 MS/s): 20 retunes a sweep
  assert.ok(unit.stats.retunes - retunes >= 20, `${unit.stats.retunes - retunes} retunes`);

  const floor = median(trace.amplitudesDbm);
  assert.ok(floor > -104 && floor < -96, `noise floor ${floor}`);
  for (const c of DEFAULT_CARRIERS) {
    const level = levelAt(trace, c.hz);
    // within one 0.55 dB window step plus a point of slack
    assert.ok(Math.abs(level - c.db) < 1.5, `${c.hz / 1e6} MHz read ${level}, expected ${c.db}`);
  }
  // and nothing spurious: a carrier filed at the wrong centre would show here
  const quiet = [480e6, 530e6, 590e6].map((hz) => levelAt(trace, hz));
  assert.ok(quiet.every((v) => v < -90), `spurious energy: ${quiet}`);
});

// The fake, like the radio, applies a retune a frame after acknowledging it.
// Taking the very next frame files the previous step's spectrum under the new
// centre — which is the failure the settle frames exist to prevent, and proof
// that the test above can tell.
test('without settle frames a lagging retune misfiles captures', async (t) => {
  await request('POST', `${DEVICE_PATH}/configuration`, {
    startHz: 470e6,
    stopHz: 616e6,
    pointCount: 1461,
    controls: { settleFrames: 0 },
  });
  await request('POST', `${DEVICE_PATH}/sweep/start`);
  t.after(async () => {
    await request('POST', `${DEVICE_PATH}/sweep/stop`);
    await request('POST', `${DEVICE_PATH}/configuration`, { controls: { settleFrames: 3 } });
  });
  const first = await nextTrace(0);
  const trace = await nextTrace(first.sweepId);
  // each retune is overtaken by the next before it lands, so the captures
  // describe somewhere else and the 500 MHz carrier is not where it should be
  assert.ok(
    levelAt(trace, 500e6) < -70,
    `500 MHz still read ${levelAt(trace, 500e6)} with no settling`
  );
});

test('a span that fits one capture is served live, without retuning per sweep', async (t) => {
  await request('POST', `${DEVICE_PATH}/configuration`, {
    startHz: 558e6,
    stopHz: 563e6,
    pointCount: 501,
  });
  await request('POST', `${DEVICE_PATH}/sweep/start`);
  t.after(() => request('POST', `${DEVICE_PATH}/sweep/stop`));
  const first = await nextTrace(0);
  const retunes = unit.stats.retunes;
  let trace = first;
  for (let i = 0; i < 5; i += 1) trace = await nextTrace(trace.sweepId);
  assert.equal(unit.stats.retunes, retunes, 'stayed put');
  assert.ok(Math.abs(levelAt(trace, 560.5e6) - -55) < 1.5);
});

// Found on hardware: a stop followed at once by a start left the old sweep
// loop running beside the new one, two loops fighting over the tuner.
test('stop then start at once runs one sweep loop, not two', async (t) => {
  await request('POST', `${DEVICE_PATH}/configuration`, {
    startHz: 470e6,
    stopHz: 616e6,
    pointCount: 1461,
  });
  await request('POST', `${DEVICE_PATH}/sweep/start`);
  await nextTrace(0);
  await request('POST', `${DEVICE_PATH}/sweep/stop`);
  await request('POST', `${DEVICE_PATH}/sweep/start`);
  t.after(() => request('POST', `${DEVICE_PATH}/sweep/stop`));
  const a = await nextTrace((await request('GET', `${DEVICE_PATH}/trace`)).body.sweepId);
  const retunes = unit.stats.retunes;
  const b = await nextTrace(a.sweepId);
  const perSweep = (unit.stats.retunes - retunes) / (b.sweepId - a.sweepId);
  assert.ok(perSweep <= 21, `${perSweep} retunes per sweep: more than one loop is tuning`);
  const floor = median(b.amplitudesDbm);
  assert.ok(floor > -104, `floor ${floor}: captures misfiled`);
});

test('connecting raises no critical warning while control is being granted', async () => {
  const id = 'net:fresh-connect';
  const seen = [];
  const res = await fetch(`${handle.url}/events`);
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  (async () => {
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        seen.push(decoder.decode(value));
      }
    } catch {
      // cancelled below
    }
  })();
  await request('POST', '/devices', {
    id,
    product: PRODUCT,
    config: { host: '127.0.0.1', port: unit.port },
  });
  await request('POST', `/devices/${encodeURIComponent(id)}/configuration`, {
    startHz: 600e6,
    stopHz: 605e6,
  });
  await delay(100);
  await reader.cancel();
  const events = seen.join('');
  assert.ok(events.includes(id), 'events were captured');
  assert.ok(!events.includes('no-control'), 'a no-control warning was raised while connecting');
  await request('DELETE', `/devices/${encodeURIComponent(id)}`);
});

test('out-of-range configuration is clamped and echoed, not rejected', async () => {
  const applied = await request('POST', `${DEVICE_PATH}/configuration`, {
    startHz: 0,
    stopHz: 9e9,
    pointCount: 1e7,
  });
  assert.equal(applied.status, 200);
  assert.equal(applied.body.startHz, 1_000);
  assert.equal(applied.body.stopHz, 2_000_000_000);
  assert.equal(applied.body.pointCount, 20_001);
});

test('an RBW is met by choosing a sample rate, and the echo says what it became', async () => {
  const applied = await request('POST', `${DEVICE_PATH}/configuration`, {
    startHz: 470e6,
    stopHz: 616e6,
    pointCount: 1461,
    rbwHz: 2_500,
  });
  assert.equal(applied.body.rbwHz, 3906);
  assert.equal(unit.state.device_sample_rate, '2000000.000000');
  // put it back for what follows
  await request('POST', `${DEVICE_PATH}/configuration`, { rbwHz: 19_531 });
  assert.equal(unit.state.device_sample_rate, '10000000.000000');
});

test('a control outside its range is clamped; one control leaves the others in force', async () => {
  const applied = await request('POST', `${DEVICE_PATH}/configuration`, {
    controls: { lnaState: 99, levelOffsetDb: 3, settleFrames: -4 },
  });
  assert.equal(applied.status, 200);
  assert.equal(applied.body.controls.lnaState, 26);
  assert.equal(unit.lnaApplied, 26, 'applied, though the unit reports 0');
  assert.equal(applied.body.controls.settleFrames, 0);

  const second = await request('POST', `${DEVICE_PATH}/configuration`, {
    controls: { antenna: 'Antenna C' },
  });
  assert.equal(second.body.controls.antenna, 'Antenna C');
  assert.equal(unit.state.active_antenna, 'Antenna C');
  assert.equal(second.body.controls.lnaState, 26, 'still in force');
  assert.equal(second.body.controls.levelOffsetDb, 3, 'still in force');

  const bogus = await request('POST', `${DEVICE_PATH}/configuration`, {
    controls: { antenna: 'Antenna Z', lnaState: 0, settleFrames: 3, levelOffsetDb: 0 },
  });
  assert.equal(bogus.body.controls.antenna, 'Antenna C', 'unknown input keeps the current one');
});

test('the level offset moves the whole trace', async (t) => {
  await request('POST', `${DEVICE_PATH}/configuration`, {
    startHz: 558e6,
    stopHz: 563e6,
    pointCount: 501,
    controls: { levelOffsetDb: 10 },
  });
  await request('POST', `${DEVICE_PATH}/sweep/start`);
  t.after(async () => {
    await request('POST', `${DEVICE_PATH}/sweep/stop`);
    await request('POST', `${DEVICE_PATH}/configuration`, { controls: { levelOffsetDb: 0 } });
  });
  let trace = await nextTrace(0);
  trace = await nextTrace(trace.sweepId);
  assert.ok(Math.abs(levelAt(trace, 560.5e6) - -45) < 1.5);
  const ids = (await deviceRow()).status.warnings?.map((w) => w.id) ?? [];
  assert.ok(!ids.includes('uncalibrated'), 'an offset was set, so no uncalibrated note');
});

test('losing hardware control pauses sweeps with a critical warning, and recovers', async (t) => {
  await request('POST', `${DEVICE_PATH}/configuration`, {
    startHz: 558e6,
    stopHz: 563e6,
    pointCount: 501,
  });
  await request('POST', `${DEVICE_PATH}/sweep/start`);
  t.after(() => request('POST', `${DEVICE_PATH}/sweep/stop`));
  await nextTrace(0);

  unit.set('can_control', 'false');
  await delay(100);
  const warnings = (await deviceRow()).status.warnings ?? [];
  const noControl = warnings.find((w) => w.id === 'no-control');
  assert.ok(noControl, JSON.stringify(warnings));
  assert.equal(noControl.severity, 'critical');

  unit.set('can_control', 'true');
  await delay(100);
  assert.ok(!((await deviceRow()).status.warnings ?? []).some((w) => w.id === 'no-control'));
  const before = (await request('GET', `${DEVICE_PATH}/trace`)).body.sweepId;
  await nextTrace(before);
});

test('an overloaded front end is a warning, not a failure', async () => {
  unit.set('overload', 'true');
  await delay(50);
  const row = await deviceRow();
  assert.equal(row.status.status, 'ok');
  assert.ok(row.status.warnings.some((w) => w.id === 'overload' && w.severity === 'warning'));
  unit.set('overload', 'false');
});

test('a unit that drops off the network fails the device, and it reopens', async (t) => {
  await request('POST', `${DEVICE_PATH}/sweep/start`);
  t.after(() => request('POST', `${DEVICE_PATH}/sweep/stop`));
  await nextTrace(0);
  unit.dropAll();
  await delay(100);
  const row = await deviceRow();
  assert.equal(row.status.status, 'failed');
  assert.match(row.status.message, /Lost the nRSP-ST/);

  // the next operation reopens it
  const again = await request('POST', `${DEVICE_PATH}/configuration`, {
    startHz: 558e6,
    stopHz: 563e6,
  });
  assert.equal(again.status, 200, JSON.stringify(again.body));
  assert.equal((await deviceRow()).status.status, 'ok');
});

test('wrong credentials fail the device with a message an operator can act on', async () => {
  const id = `net:127.0.0.1:${unit.port}#wrong`;
  const added = await request('POST', '/devices', {
    id,
    product: PRODUCT,
    config: { host: '127.0.0.1', port: unit.port, username: 'admin', password: 'wrong' },
  });
  assert.equal(added.status, 201);
  await delay(200);
  const row = await deviceRow(id);
  assert.equal(row.status.status, 'failed');
  assert.match(row.status.message, /refused the login/);
  await request('DELETE', `/devices/${encodeURIComponent(id)}`);
});

test('a host-added device takes its address from config, not from this machine', async () => {
  const id = 'net:stage-left';
  const added = await request('POST', '/devices', {
    id,
    product: PRODUCT,
    config: { host: '127.0.0.1', port: unit.port },
  });
  assert.equal(added.status, 201);
  const applied = await request('POST', `/devices/${encodeURIComponent(id)}/configuration`, {
    startHz: 600e6,
    stopHz: 605e6,
  });
  assert.equal(applied.status, 200, JSON.stringify(applied.body));
  await request('DELETE', `/devices/${encodeURIComponent(id)}`);
});
