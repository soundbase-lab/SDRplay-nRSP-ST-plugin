// The wire client against the fake unit: TLS, login, properties, frames.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { X509Certificate } from 'node:crypto';
import { SdrConnectClient } from '../driver/sdrconnect-client.js';
import { startFakeNrsp } from '../driver/fake-nrsp.js';

const cert = readFileSync(new URL('./fixtures/fake-nrsp-cert.pem', import.meta.url));
const key = readFileSync(new URL('./fixtures/fake-nrsp-key.pem', import.meta.url));
const FINGERPRINT = new X509Certificate(cert).fingerprint256;

const unit = await startFakeNrsp({ cert, key, frameIntervalMs: 10 });
test.after(() => unit.close());

const client = (opts = {}) =>
  new SdrConnectClient({
    host: '127.0.0.1',
    port: unit.port,
    username: 'admin',
    password: 'secret',
    ...opts,
  });

test('logs in over TLS when asked, and reads properties as strings', async (t) => {
  const c = client();
  t.after(() => c.close());
  await c.connect();
  assert.equal(c.authenticated, true);
  assert.equal(c.authStatus, 'true', 'what a real unit answers');
  assert.equal(await c.getProperty('api_version'), '1.0.4');
  assert.equal(await c.getNumber('lna_state_max'), 26);
  assert.equal(c.peerFingerprint, FINGERPRINT);
});

test('hardware control arrives after login, as a push', async (t) => {
  const c = client();
  t.after(() => c.close());
  await c.connect();
  assert.equal(await c.getBoolean('can_control'), false, 'not yet');
  const granted = await c.waitForProperty('can_control', (v) => v === 'true', 2000);
  assert.equal(granted, 'true');
});

test('an unknown property gets no reply, which times out rather than hangs', async (t) => {
  const c = new SdrConnectClient({
    host: '127.0.0.1',
    port: unit.port,
    username: 'admin',
    password: 'secret',
    replyTimeoutMs: 200,
  });
  t.after(() => c.close());
  await c.connect();
  await assert.rejects(c.getProperty('iq_available'), { code: 'timeout' });
});

test('a wrong password is refused with a message that says so', async () => {
  const before = unit.stats.refusedLogins;
  await assert.rejects(client({ password: 'nope' }).connect(), (err) => {
    assert.equal(err.code, 'auth_refused');
    assert.match(err.message, /refused the login for "admin"/);
    return true;
  });
  assert.equal(unit.stats.refusedLogins, before + 1);
});

test('no credentials is a configuration problem, named as one', async () => {
  await assert.rejects(client({ username: '', password: '' }).connect(), {
    code: 'credentials_required',
  });
});

test('a pinned certificate that does not match is refused before logging in', async () => {
  const logins = unit.stats.logins;
  await assert.rejects(
    client({ fingerprint: 'AA:BB:CC' }).connect(),
    { code: 'certificate_mismatch' }
  );
  assert.equal(unit.stats.logins, logins, 'no credentials were sent');

  const pinned = client({ fingerprint: FINGERPRINT.toLowerCase() });
  await pinned.connect();
  pinned.close();
});

test('nothing listening reads as "turn the WebSocket API on"', async () => {
  await assert.rejects(
    new SdrConnectClient({ host: '127.0.0.1', port: 1 }).connect(),
    (err) => {
      assert.equal(err.code, 'refused');
      assert.match(err.message, /Enable WebSocket API/);
      return true;
    }
  );
});

test('a set is read back: an out-of-range value is ignored, and that is visible', async (t) => {
  const c = client();
  t.after(() => c.close());
  await c.connect();
  await c.waitForProperty('can_control', (v) => v === 'true', 2000);
  assert.equal(await c.setNumber('device_sample_rate', 4e6), 2e6, '4 MS/s refused');
  assert.equal(await c.setNumber('device_sample_rate', 8e6), 8e6);
  assert.equal(await c.setNumber('spectrum_base', -200), -145, 'below -160: ignored');
  assert.equal(await c.setNumber('spectrum_base', -160), -160);
  // lna_state applies but always reads 0
  assert.equal(await c.setNumber('lna_state', 12), 0);
  assert.equal(unit.lnaApplied, 12);
  c.send('set_property', 'lna_state', '0');
  await c.setNumber('device_sample_rate', 2e6);
  await c.setNumber('spectrum_base', -145);
});

test('without control every set is silently ignored', async (t) => {
  const c = client();
  t.after(() => c.close());
  await c.connect(); // control has not been granted yet
  assert.equal(await c.setNumber('device_center_frequency', 101e6), 100e6);
});

test('spectrum frames arrive once enabled and streaming, header stripped', async (t) => {
  const c = client();
  t.after(() => {
    c.setDeviceStreaming(false);
    c.close();
  });
  await c.connect();
  c.setSpectrumEnabled(true);
  c.setDeviceStreaming(true);
  const frame = await c.nextFrame({ timeoutMs: 2000 });
  assert.equal(frame.bins.length, 512);
  assert.equal(frame.bins[0], 0, 'the outer bins are dead, as on the unit');
  const later = await c.nextFrame({ skip: 2 });
  assert.ok(later.seq >= frame.seq + 3);
});

test('a dropped connection is reported once, through onFatal', async () => {
  const c = client();
  await c.connect();
  const fatal = new Promise((resolve) => {
    c.onFatal = resolve;
  });
  const pending = c.getProperty('api_version').catch((e) => e);
  unit.dropAll();
  const err = await fatal;
  assert.match(err.message, /closed/);
  assert.ok((await pending) instanceof Error || (await pending) === '1.0.4');
  c.close();
});

test('SDRconnect without TLS or a login works with secure: false', async (t) => {
  const plain = await startFakeNrsp({ secure: false });
  t.after(() => plain.close());
  const c = new SdrConnectClient({ host: '127.0.0.1', port: plain.port, secure: false });
  t.after(() => c.close());
  await c.connect();
  assert.equal(await c.getProperty('api_version'), '1.0.4');
});
