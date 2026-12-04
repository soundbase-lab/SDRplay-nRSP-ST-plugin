#!/usr/bin/env node
// Run a fake nRSP-ST, to try the plugin in SoundBase with no hardware.
//
//   npm run fake                       # wss://127.0.0.1:5454, admin / secret
//   npm run fake -- --port 5455 --user me --pass word
//
// Then add a device by hand in SoundBase with host 127.0.0.1, that port and
// those credentials. Carriers sit at 500, 560.5 and 610 MHz.

import { readFileSync } from 'node:fs';
import { X509Certificate } from 'node:crypto';
import { startFakeNrsp } from '../driver/fake-nrsp.js';

const args = process.argv.slice(2);
const flag = (name, fallback) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : fallback;
};

const cert = readFileSync(new URL('../__tests__/fixtures/fake-nrsp-cert.pem', import.meta.url));
const key = readFileSync(new URL('../__tests__/fixtures/fake-nrsp-key.pem', import.meta.url));
const username = flag('--user', 'admin');
const password = flag('--pass', 'secret');

const unit = await startFakeNrsp({
  port: Number(flag('--port', 5454)),
  cert,
  key,
  username,
  password,
  frameIntervalMs: Number(flag('--frame-ms', 40)),
});

process.stdout.write(
  `fake nRSP-ST on wss://127.0.0.1:${unit.port}  login ${username} / ${password}\n` +
    `certificate SHA-256 ${new X509Certificate(cert).fingerprint256}\n` +
    'Ctrl-C to stop.\n'
);
process.on('SIGINT', async () => {
  await unit.close();
  process.exit(0);
});
