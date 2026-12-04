// The sweep geometry on its own: no device, no shell.

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  USABLE_FRACTION,
  binFrequency,
  binToDb,
  planCenters,
  stitch,
} from '../driver/stepped-sweep.js';

const SR = 8e6;

test('a span that fits one capture is one centre, at its middle', () => {
  assert.deepEqual(
    planCenters({ startHz: 520e6, stopHz: 524e6, sampleRateHz: SR }),
    [522e6]
  );
});

test('a wide span is tiled with usable-width windows that leave no gap', () => {
  const startHz = 470e6;
  const stopHz = 616e6;
  const centers = planCenters({ startHz, stopHz, sampleRateHz: SR });
  const half = (SR * USABLE_FRACTION) / 2;
  assert.equal(centers.length, Math.ceil((stopHz - startHz) / (SR * USABLE_FRACTION)));
  assert.ok(centers[0] - half <= startHz);
  assert.ok(centers.at(-1) + half >= stopHz);
  for (let k = 1; k < centers.length; k += 1) {
    assert.ok(centers[k] - half <= centers[k - 1] + half, `gap before ${centers[k]}`);
  }
});

test('centres are kept inside the tuning range', () => {
  const centers = planCenters({
    startHz: 1_000,
    stopHz: 30e6,
    sampleRateHz: SR,
    minCenterHz: 1e6,
  });
  assert.ok(centers.every((c) => c >= 1e6));
});

test('bins are DC-centred and lowest first', () => {
  assert.equal(binFrequency(512, 1024, 100e6, SR), 100e6);
  assert.equal(binFrequency(0, 1024, 100e6, SR), 96e6);
  assert.ok(binFrequency(1023, 1024, 100e6, SR) < 104e6);
});

test('a byte maps linearly across the spectrum window', () => {
  assert.equal(binToDb(0, -140, 0), -140);
  assert.equal(binToDb(255, -140, 0), 0);
  assert.ok(Math.abs(binToDb(128, -140, 0) - -69.73) < 0.01);
});

const frame = (n, fill, spikes = {}) => {
  const bins = new Uint8Array(n).fill(fill);
  for (const [i, v] of Object.entries(spikes)) bins[i] = v;
  return bins;
};

test('decimating keeps a one-bin carrier: points take the peak of their bins', () => {
  // 1024 bins onto 101 points: ~10 bins per point. One hot bin must survive.
  const seg = {
    centerHz: 100e6,
    sampleRateHz: SR,
    bins: frame(1024, 50, { 700: 200 }),
    baseDb: -140,
    topDb: 0,
  };
  const out = stitch([seg], { startHz: 96e6, stopHz: 104e6, pointCount: 101 });
  assert.equal(out.length, 101);
  const peak = Math.max(...out);
  assert.equal(peak, Math.round(binToDb(200, -140, 0) * 10) / 10);
  const f = binFrequency(700, 1024, 100e6, SR);
  const j = Math.round((f - 96e6) / (8e6 / 100));
  assert.equal(out[j], peak, 'the peak lands on the point nearest its bin');
});

test('points finer than bins are interpolated, not left empty', () => {
  const seg = {
    centerHz: 100e6,
    sampleRateHz: SR,
    bins: frame(64, 100),
    baseDb: -140,
    topDb: 0,
  };
  const out = stitch([seg], { startHz: 99.9e6, stopHz: 100.1e6, pointCount: 501 });
  assert.equal(out.length, 501);
  assert.ok(out.every(Number.isFinite));
  assert.ok(out.every((v) => Math.abs(v - binToDb(100, -140, 0)) < 0.11));
});

test('the level offset is added to every point', () => {
  const seg = {
    centerHz: 100e6,
    sampleRateHz: SR,
    bins: frame(1024, 0),
    baseDb: -140,
    topDb: 0,
  };
  const out = stitch(
    [seg],
    { startHz: 99e6, stopHz: 101e6, pointCount: 11 },
    { offsetDb: 12.5 }
  );
  assert.ok(out.every((v) => v === -127.5));
});

test('a capture edge does not leak into its neighbour when stitched', () => {
  // two captures; the first has a hot rolled-off edge that should be ignored
  // because the second capture covers that frequency from its usable middle
  const usable = SR * USABLE_FRACTION;
  const c0 = 500e6;
  const c1 = c0 + usable;
  const n = 1000;
  const edge = Math.round(n * (0.5 + USABLE_FRACTION / 2)) + 20; // outside usable
  const segs = [
    { centerHz: c0, sampleRateHz: SR, bins: frame(n, 60, { [edge]: 250 }), baseDb: -140, topDb: 0 },
    { centerHz: c1, sampleRateHz: SR, bins: frame(n, 60), baseDb: -140, topDb: 0 },
  ];
  const out = stitch(segs, {
    startHz: c0 - usable / 2,
    stopHz: c1 + usable / 2,
    pointCount: 2001,
  });
  assert.ok(Math.max(...out) < binToDb(100, -140, 0), 'edge spike was used');
});
