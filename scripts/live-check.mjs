#!/usr/bin/env node
// Talk to a real nRSP-ST and report what it says, without SoundBase.
//
//   NRSP_PASSWORD=… npm run live-check -- 192.168.0.233 --user admin
//   NRSP_PASSWORD=… npm run live-check -- nrsp240516f750.local --user admin --spectrum
//
// Read-only by default: it logs in, reads properties and changes nothing.
// --spectrum also subscribes to spectrum frames (this connection only) and
// reports their size, rate and levels — but only if the radio is already
// streaming. Add --start to let it start the radio, and stop it afterwards.
//
// This is the first thing to run against new hardware or firmware: the
// published API leaves the login reply, the spectrum bin count and the
// spectrum window's units unspecified, and this prints all three.
// The password comes from NRSP_PASSWORD so it stays out of shell history.

import { SdrConnectClient, DEFAULT_PORT } from '../driver/sdrconnect-client.js';

const args = process.argv.slice(2);
const flag = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const has = (name) => args.includes(name);
const host = args.find((a, i) => !a.startsWith('--') && !args[i - 1]?.startsWith('--user') && !args[i - 1]?.startsWith('--port'));

if (!host) {
  process.stderr.write(
    'usage: NRSP_PASSWORD=… npm run live-check -- <host> --user <name> [--port 5454] [--spectrum [--start]] [--plain]\n'
  );
  process.exit(2);
}

const client = new SdrConnectClient({
  host,
  port: Number(flag('--port')) || DEFAULT_PORT,
  secure: !has('--plain'),
  username: flag('--user') ?? process.env.NRSP_USER ?? '',
  password: process.env.NRSP_PASSWORD ?? '',
});

const out = (line = '') => process.stdout.write(`${line}\n`);

try {
  out(`connecting to ${client.url}`);
  await client.connect();
  out(`  certificate SHA-256  ${client.peerFingerprint ?? '(none: not TLS)'}`);
  out(`  login                ${client.authStatus === null ? 'not asked for' : `auth_status "${client.authStatus}"`}`);
  out();

  const names = [
    'api_version', 'active_device', 'valid_devices', 'can_control', 'started',
    'iq_available', 'device_center_frequency', 'device_sample_rate',
    'lna_state', 'lna_state_min', 'lna_state_max', 'valid_antennas',
    'active_antenna', 'overload', 'rf_notch_enable', 'dab_notch_enable',
    'spectrum_ref_level', 'spectrum_base',
  ];
  for (const name of names) {
    const value = await client.getProperty(name).catch((e) => `(no reply: ${e.message})`);
    out(`  ${name.padEnd(24)} ${JSON.stringify(value)}`);
  }

  if (has('--spectrum')) {
    out();
    const started = await client.getBoolean('started');
    let startedHere = false;
    if (!started) {
      if (!has('--start')) {
        out('the radio is not streaming; rerun with --start to start it for this check');
        throw new Error('done');
      }
      client.setDeviceStreaming(true);
      startedHere = true;
    }
    client.setSpectrumEnabled(true);
    const frames = [];
    for (let i = 0; i < 20; i += 1) frames.push(await client.nextFrame({ timeoutMs: 5_000 }));
    const lengths = [...new Set(frames.map((f) => f.bins.length))];
    const seconds = (frames.at(-1).at - frames[0].at) / 1000;
    const bins = [...frames.at(-1).bins].sort((a, b) => a - b);
    out(`  frames               ${frames.length}, ${lengths.join('/')} bins each`);
    out(`  rate                 ${(19 / seconds).toFixed(1)} frames/s`);
    out(`  last frame bytes     min ${bins[0]}  median ${bins[bins.length >> 1]}  max ${bins.at(-1)}  (0 = spectrum_base, 255 = spectrum_ref_level)`);
    client.setSpectrumEnabled(false);
    if (startedHere) client.setDeviceStreaming(false);
  }
} catch (err) {
  if (err.message !== 'done') {
    process.stderr.write(`\n${err.message}\n`);
    process.exitCode = 1;
  }
} finally {
  await new Promise((r) => setTimeout(r, 200)); // let the last sends flush
  client.close();
}
