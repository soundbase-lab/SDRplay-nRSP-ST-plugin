// Turning an SDR's spectrum frames into a swept-analyzer trace.
//
// The nRSP-ST sees at most one sample rate's worth of spectrum at a time
// (≤ 10 MHz). SoundBase asks for arbitrary start/stop — 470–616 MHz is a
// normal UHF coordination span — so a sweep is a sequence of captures at
// stepped centre frequencies, stitched onto the requested point grid.
//
// Pure functions only, so the geometry is testable without a device.

/**
 * Fraction of each capture that is used. On an nRSP-ST the outer 1/16 of the
 * bins at each end are always zero, and at 2 MS/s the next 1/16 or so rolls
 * off by several dB (measured on firmware 1.0.23+, API 1.0.4). Keeping only
 * the middle 75% avoids a scalloped noise floor across a stitched sweep.
 */
export const USABLE_FRACTION = 0.75;

/**
 * The centre frequencies one sweep visits.
 *
 * A span that fits in one capture is one centre at its middle: the device
 * stays put and every frame is a sweep, which is what makes a narrow span
 * live. A wider one is tiled with `usable`-wide windows from startHz upward.
 */
export function planCenters({
  startHz,
  stopHz,
  sampleRateHz,
  minCenterHz = 0,
  maxCenterHz = Infinity,
  usableFraction = USABLE_FRACTION,
}) {
  const usable = sampleRateHz * usableFraction;
  const span = stopHz - startHz;
  const clampCenter = (c) =>
    Math.round(Math.min(maxCenterHz, Math.max(minCenterHz, c)));
  if (span <= usable) return [clampCenter((startHz + stopHz) / 2)];
  const steps = Math.ceil(span / usable);
  return Array.from({ length: steps }, (_, k) =>
    clampCenter(startHz + usable * (k + 0.5))
  );
}

/**
 * Bin `i` of an `n`-bin frame centred on `centerHz`. SDRconnect's spectrum is
 * DC-centred, lowest frequency first: bin n/2 sits on the centre frequency.
 */
export const binFrequency = (i, n, centerHz, sampleRateHz) =>
  centerHz + ((i - n / 2) * sampleRateHz) / n;

/**
 * The bins are uint8, "normalised to visible range": 0 is the spectrum
 * window's bottom (spectrum_base) and 255 its top (spectrum_ref_level).
 */
export const binToDb = (value, baseDb, topDb) =>
  baseDb + (value / 255) * (topDb - baseDb);

/**
 * Stitch captures onto `pointCount` points from startHz to stopHz.
 *
 * Each segment: { centerHz, sampleRateHz, bins: Uint8Array, baseDb, topDb }.
 *
 * Where a trace point spans several bins it takes their **maximum** — a peak
 * detector. Averaging would let a narrow carrier vanish into the floor when
 * the span is zoomed out, and a coordinator would then hand out a frequency
 * that is in use. Where bins are coarser than points, the point is linearly
 * interpolated from the two bins either side of it.
 */
export function stitch(
  segments,
  { startHz, stopHz, pointCount },
  { offsetDb = 0, usableFraction = USABLE_FRACTION } = {}
) {
  const out = new Array(pointCount).fill(-Infinity);
  const step = pointCount > 1 ? (stopHz - startHz) / (pointCount - 1) : 1;
  const single = segments.length === 1;

  // pass 1: every usable bin lands in the point bucket it falls in
  for (const seg of segments) {
    const n = seg.bins.length;
    if (!n) continue;
    const halfUsable = (seg.sampleRateHz * (single ? 1 : usableFraction)) / 2;
    for (let i = 0; i < n; i += 1) {
      const f = binFrequency(i, n, seg.centerHz, seg.sampleRateHz);
      if (Math.abs(f - seg.centerHz) > halfUsable) continue;
      const j = Math.round((f - startHz) / step);
      if (j < 0 || j >= pointCount) continue;
      const db = binToDb(seg.bins[i], seg.baseDb, seg.topDb);
      if (db > out[j]) out[j] = db;
    }
  }

  // pass 2: buckets no bin fell in are interpolated from the nearest capture
  for (let j = 0; j < pointCount; j += 1) {
    if (out[j] !== -Infinity) continue;
    const f = startHz + j * step;
    const seg = nearestSegment(segments, f);
    if (!seg) continue;
    out[j] = interpolate(seg, f);
  }

  // pass 3: anything still empty (no segments at all) borrows a neighbour,
  // so the trace is never ragged; a real gap would have thrown earlier
  for (let j = 0; j < pointCount; j += 1) {
    if (Number.isFinite(out[j])) continue;
    const k = out.findIndex(Number.isFinite);
    out[j] = k >= 0 ? out[k] : -140;
  }

  return out.map((db) => Math.round((db + offsetDb) * 10) / 10);
}

function nearestSegment(segments, f) {
  let best = null;
  let bestDistance = Infinity;
  for (const seg of segments) {
    if (!seg.bins.length) continue;
    const d = Math.abs(f - seg.centerHz);
    if (d < bestDistance) {
      best = seg;
      bestDistance = d;
    }
  }
  return best;
}

function interpolate(seg, f) {
  const n = seg.bins.length;
  const x = ((f - seg.centerHz) * n) / seg.sampleRateHz + n / 2;
  const i0 = Math.max(0, Math.min(n - 1, Math.floor(x)));
  const i1 = Math.min(n - 1, i0 + 1);
  const t = Math.max(0, Math.min(1, x - i0));
  const a = binToDb(seg.bins[i0], seg.baseDb, seg.topDb);
  const b = binToDb(seg.bins[i1], seg.baseDb, seg.topDb);
  return a + (b - a) * t;
}

/** Fraction of bins pinned at the top of the window: the window is clipping. */
export function clippedFraction(segments) {
  let pinned = 0;
  let total = 0;
  for (const seg of segments) {
    for (const v of seg.bins) {
      total += 1;
      if (v === 255) pinned += 1;
    }
  }
  return total ? pinned / total : 0;
}
