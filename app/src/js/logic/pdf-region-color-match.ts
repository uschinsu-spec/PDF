export type RgbColor = readonly [number, number, number];

export type EdgeBackgrounds = {
  global: RgbColor;
  top: RgbColor;
  bottom: RgbColor;
  left: RgbColor;
  right: RgbColor;
};

export type BoundaryField = EdgeBackgrounds & {
  segments: number;
  topProfile: RgbColor[];
  bottomProfile: RgbColor[];
  leftProfile: RgbColor[];
  rightProfile: RgbColor[];
  corners: readonly [RgbColor, RgbColor, RgbColor, RgbColor]; // TL, TR, BL, BR
  noiseStdDev: number;
  inkLuminance: number | null;
};

export type PixelBuffer = {
  data: Uint8ClampedArray;
  width: number;
  height: number;
};

export type RegionRect = {
  x: number;
  y: number;
  w: number;
  h: number;
  rotation?: number;
};

const BIN_SHIFT = 2; // 4-value RGB quantization bins (64x64x64) for tight mode locking
const BIN_SIZE = 1 << BIN_SHIFT;
const BIN_MAX = (256 >> BIN_SHIFT) - 1;
const MAX_SIDE_DEVIATION = 40;
const PROFILE_SEGMENTS = 16;

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function clampByte(value: number): number {
  return Math.max(0, Math.min(255, value));
}

function luminance(r: number, g: number, b: number): number {
  return 0.299 * r + 0.587 * g + 0.114 * b;
}

function rgbDistance(a: RgbColor, b: RgbColor): number {
  return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
}

function medianOf(values: number[]): number {
  if (values.length === 0) return 0;
  values.sort((a, b) => a - b);
  const mid = values.length >> 1;
  return values.length % 2 === 1
    ? values[mid]
    : (values[mid - 1] + values[mid]) * 0.5;
}

function percentileOf(values: number[], fraction: number): number {
  if (values.length === 0) return 0;
  values.sort((a, b) => a - b);
  const pos = clamp(fraction, 0, 1) * (values.length - 1);
  const lo = Math.floor(pos);
  const hi = Math.min(values.length - 1, lo + 1);
  return values[lo] + (values[hi] - values[lo]) * (pos - lo);
}

/** Deterministic zero-mean triangular noise in [-1, 1] for subtle paper grain matching. */
function paperGrainNoise(x: number, y: number): number {
  let h1 = Math.imul(x + 374761393, 668265263) ^ Math.imul(y + 1442695041, 2246822519);
  h1 = Math.imul(h1 ^ (h1 >>> 13), 1274126177);
  const u1 = ((h1 ^ (h1 >>> 16)) >>> 0) / 4294967295;

  let h2 = Math.imul(x + 1597334677, 2246822519) ^ Math.imul(y + 3812015801, 3266489917);
  h2 = Math.imul(h2 ^ (h2 >>> 13), 668265263);
  const u2 = ((h2 ^ (h2 >>> 16)) >>> 0) / 4294967295;

  return u1 - u2;
}

type DominantCluster = {
  color: RgbColor;
  stdDev: number;
};

function estimateDominantCluster(
  samples: ArrayLike<number>,
  reference?: RgbColor
): DominantCluster | null {
  const count = Math.floor(samples.length / 3);
  if (count === 0) return null;

  const bins = new Map<number, number>();
  for (let i = 0; i < count; i++) {
    const idx = i * 3;
    const br = samples[idx] >> BIN_SHIFT;
    const bg = samples[idx + 1] >> BIN_SHIFT;
    const bb = samples[idx + 2] >> BIN_SHIFT;
    const key = (br << 12) | (bg << 6) | bb;
    bins.set(key, (bins.get(key) ?? 0) + 1);
  }

  let bestKey = -1;
  let bestScore = -1;
  for (const [key] of bins) {
    const br = (key >> 12) & BIN_MAX;
    const bg = (key >> 6) & BIN_MAX;
    const bb = key & BIN_MAX;
    let neighborhood = 0;
    for (let dr = -1; dr <= 1; dr++) {
      const nr = br + dr;
      if (nr < 0 || nr > BIN_MAX) continue;
      for (let dg = -1; dg <= 1; dg++) {
        const ng = bg + dg;
        if (ng < 0 || ng > BIN_MAX) continue;
        for (let db = -1; db <= 1; db++) {
          const nb = bb + db;
          if (nb < 0 || nb > BIN_MAX) continue;
          const nKey = (nr << 12) | (ng << 6) | nb;
          neighborhood += bins.get(nKey) ?? 0;
        }
      }
    }
    const center: RgbColor = [
      (br + 0.5) * BIN_SIZE,
      (bg + 0.5) * BIN_SIZE,
      (bb + 0.5) * BIN_SIZE,
    ];
    const score = reference
      ? neighborhood / (1 + rgbDistance(center, reference) / 240)
      : neighborhood;
    if (score > bestScore) {
      bestScore = score;
      bestKey = key;
    }
  }

  if (bestKey < 0) return null;
  const centerR = (((bestKey >> 12) & BIN_MAX) + 0.5) * BIN_SIZE;
  const centerG = (((bestKey >> 6) & BIN_MAX) + 0.5) * BIN_SIZE;
  const centerB = ((bestKey & BIN_MAX) + 0.5) * BIN_SIZE;

  const rs: number[] = [];
  const gs: number[] = [];
  const bs: number[] = [];
  const maxChannelDiff = 16;
  for (let i = 0; i < count; i++) {
    const idx = i * 3;
    const r = samples[idx];
    const g = samples[idx + 1];
    const b = samples[idx + 2];
    if (
      Math.abs(r - centerR) <= maxChannelDiff &&
      Math.abs(g - centerG) <= maxChannelDiff &&
      Math.abs(b - centerB) <= maxChannelDiff
    ) {
      rs.push(r);
      gs.push(g);
      bs.push(b);
    }
  }

  if (rs.length === 0) {
    return {
      color: [clampByte(centerR), clampByte(centerG), clampByte(centerB)],
      stdDev: 0,
    };
  }

  // Median per channel is immune to asymmetric anti-aliased text halo tails.
  const medR = medianOf(rs);
  const medG = medianOf(gs);
  const medB = medianOf(bs);

  let varSum = 0;
  for (let i = 0; i < rs.length; i++) {
    const dr = rs[i] - medR;
    const dg = gs[i] - medG;
    const db = bs[i] - medB;
    varSum += (dr * dr + dg * dg + db * db) / 3;
  }

  return {
    color: [clampByte(medR), clampByte(medG), clampByte(medB)],
    stdDev: Math.sqrt(varSum / rs.length),
  };
}

/**
 * Estimate the dominant background color from a flat RGB sample array [r0, g0, b0, ...].
 * Uses fine 3D histogram clustering with 3x3x3 neighborhood scoring and per-channel
 * median refinement so text and anti-aliased edges do not pull the background tone.
 */
export function estimateDominantColor(
  samples: ArrayLike<number>,
  reference?: RgbColor
): RgbColor | null {
  return estimateDominantCluster(samples, reference)?.color ?? null;
}

function acceptSideCluster(
  sideSamples: number[],
  global: RgbColor,
  minSamples = 16
): DominantCluster | null {
  if (sideSamples.length < minSamples * 3) return null;
  const cluster = estimateDominantCluster(sideSamples, global);
  if (!cluster) return null;
  return rgbDistance(cluster.color, global) <= MAX_SIDE_DEVIATION
    ? cluster
    : null;
}

function acceptSideColor(
  sideSamples: number[],
  global: RgbColor,
  minSamples = 16
): RgbColor | null {
  return acceptSideCluster(sideSamples, global, minSamples)?.color ?? null;
}

function buildSmoothedProfile(
  buckets: number[][],
  global: RgbColor,
  fallbackSide: RgbColor,
  localNoiseOut?: number[]
): RgbColor[] {
  const n = buckets.length;
  const raw: Array<RgbColor | null> = buckets.map((bucket) => {
    const cluster = acceptSideCluster(bucket, global, 6);
    if (!cluster) return null;
    if (localNoiseOut) localNoiseOut.push(cluster.stdDev);
    return cluster.color;
  });

  // Fill missing/rejected segments by interpolating between nearest valid neighbors.
  const filled: RgbColor[] = new Array(n);
  for (let i = 0; i < n; i++) {
    if (raw[i]) {
      filled[i] = raw[i]!;
      continue;
    }
    let leftIdx = i - 1;
    while (leftIdx >= 0 && !raw[leftIdx]) leftIdx--;
    let rightIdx = i + 1;
    while (rightIdx < n && !raw[rightIdx]) rightIdx++;

    if (leftIdx >= 0 && rightIdx < n) {
      const t = (i - leftIdx) / (rightIdx - leftIdx);
      const a = raw[leftIdx]!;
      const b = raw[rightIdx]!;
      filled[i] = [
        a[0] + (b[0] - a[0]) * t,
        a[1] + (b[1] - a[1]) * t,
        a[2] + (b[2] - a[2]) * t,
      ];
    } else if (leftIdx >= 0) {
      filled[i] = raw[leftIdx]!;
    } else if (rightIdx < n) {
      filled[i] = raw[rightIdx]!;
    } else {
      filled[i] = fallbackSide;
    }
  }

  // Two gentle 3-tap smoothing passes prevent segment stepping while preserving gradients.
  let current = filled;
  for (let pass = 0; pass < 2; pass++) {
    const next: RgbColor[] = new Array(n);
    for (let i = 0; i < n; i++) {
      const prev = current[Math.max(0, i - 1)];
      const cur = current[i];
      const after = current[Math.min(n - 1, i + 1)];
      next[i] = [
        prev[0] * 0.25 + cur[0] * 0.5 + after[0] * 0.25,
        prev[1] * 0.25 + cur[1] * 0.5 + after[1] * 0.25,
        prev[2] * 0.25 + cur[2] * 0.5 + after[2] * 0.25,
      ];
    }
    current = next;
  }
  return current;
}

function harmonizeCorners(
  topProfile: RgbColor[],
  bottomProfile: RgbColor[],
  leftProfile: RgbColor[],
  rightProfile: RgbColor[]
): readonly [RgbColor, RgbColor, RgbColor, RgbColor] {
  const lastTop = topProfile.length - 1;
  const lastBottom = bottomProfile.length - 1;
  const lastLeft = leftProfile.length - 1;
  const lastRight = rightProfile.length - 1;

  const avg = (a: RgbColor, b: RgbColor): RgbColor => [
    (a[0] + b[0]) * 0.5,
    (a[1] + b[1]) * 0.5,
    (a[2] + b[2]) * 0.5,
  ];

  const tl = avg(topProfile[0], leftProfile[0]);
  const tr = avg(topProfile[lastTop], rightProfile[0]);
  const bl = avg(bottomProfile[0], leftProfile[lastLeft]);
  const br = avg(bottomProfile[lastBottom], rightProfile[lastRight]);

  topProfile[0] = tl;
  leftProfile[0] = tl;
  topProfile[lastTop] = tr;
  rightProfile[0] = tr;
  bottomProfile[0] = bl;
  leftProfile[lastLeft] = bl;
  bottomProfile[lastBottom] = br;
  rightProfile[lastRight] = br;

  return [tl, tr, bl, br];
}

function estimateNeutralInkLuminance(
  samples: ArrayLike<number>,
  bgColor: RgbColor
): number | null {
  const bgLum = luminance(bgColor[0], bgColor[1], bgColor[2]);
  if (bgLum < 165) return null;

  const count = Math.floor(samples.length / 3);
  const darkLums: number[] = [];
  const threshold = bgLum - 55;
  for (let i = 0; i < count; i++) {
    const idx = i * 3;
    const r = samples[idx];
    const g = samples[idx + 1];
    const b = samples[idx + 2];
    const lum = luminance(r, g, b);
    if (lum >= threshold) continue;
    const chroma = Math.max(r, g, b) - Math.min(r, g, b);
    if (chroma > 42) continue;
    darkLums.push(lum);
  }

  if (darkLums.length < 12) return null;
  // 20th percentile captures the core ink stroke darkness rather than anti-aliased edge gray.
  return clamp(percentileOf(darkLums, 0.2), 0, 125);
}

function isBoundaryField(
  edges: EdgeBackgrounds | BoundaryField
): edges is BoundaryField {
  return 'topProfile' in edges && Array.isArray(edges.topProfile);
}

function sampleProfile(
  profile: readonly RgbColor[],
  t: number,
  channel: 0 | 1 | 2
): number {
  const maxIdx = profile.length - 1;
  if (maxIdx <= 0) return profile[0]?.[channel] ?? 255;
  const pos = clamp(t, 0, 1) * maxIdx;
  const lo = Math.floor(pos);
  const hi = Math.min(maxIdx, lo + 1);
  const frac = pos - lo;
  return profile[lo][channel] * (1 - frac) + profile[hi][channel] * frac;
}

/**
 * Estimate rich multi-segment boundary background field, paper grain level, and ink darkness
 * from a stamp image.
 */
export function estimateStampBoundaryField(
  buffer: PixelBuffer
): BoundaryField {
  const { data, width, height } = buffer;
  const border = Math.max(
    4,
    Math.min(24, Math.round(Math.min(width, height) * 0.14))
  );
  const stepX = Math.max(1, Math.floor(width / 180));
  const stepY = Math.max(1, Math.floor(height / 180));

  const all: number[] = [];
  const top: number[] = [];
  const bottom: number[] = [];
  const left: number[] = [];
  const right: number[] = [];
  const topBuckets: number[][] = Array.from({ length: PROFILE_SEGMENTS }, (): number[] => []);
  const bottomBuckets: number[][] = Array.from({ length: PROFILE_SEGMENTS }, (): number[] => []);
  const leftBuckets: number[][] = Array.from({ length: PROFILE_SEGMENTS }, (): number[] => []);
  const rightBuckets: number[][] = Array.from({ length: PROFILE_SEGMENTS }, (): number[] => []);

  const pushBorderPixel = (
    x: number,
    y: number,
    target: number[],
    buckets: number[][],
    frac: number
  ) => {
    const idx = (y * width + x) * 4;
    if (data[idx + 3] < 200) return;
    const r = data[idx];
    const g = data[idx + 1];
    const b = data[idx + 2];
    target.push(r, g, b);
    all.push(r, g, b);
    const seg = Math.min(
      PROFILE_SEGMENTS - 1,
      Math.max(0, Math.floor(frac * PROFILE_SEGMENTS))
    );
    buckets[seg].push(r, g, b);
  };

  const topLimit = Math.min(height, border);
  const bottomStart = Math.max(0, height - border);
  const leftLimit = Math.min(width, border);
  const rightStart = Math.max(0, width - border);
  const invW = 1 / Math.max(1, width);
  const invH = 1 / Math.max(1, height);

  for (let y = 0; y < topLimit; y += stepY) {
    for (let x = 0; x < width; x += stepX) {
      pushBorderPixel(x, y, top, topBuckets, x * invW);
    }
  }
  for (let y = bottomStart; y < height; y += stepY) {
    for (let x = 0; x < width; x += stepX) {
      pushBorderPixel(x, y, bottom, bottomBuckets, x * invW);
    }
  }
  for (let y = 0; y < height; y += stepY) {
    for (let x = 0; x < leftLimit; x += stepX) {
      pushBorderPixel(x, y, left, leftBuckets, y * invH);
    }
  }
  for (let y = 0; y < height; y += stepY) {
    for (let x = rightStart; x < width; x += stepX) {
      pushBorderPixel(x, y, right, rightBuckets, y * invH);
    }
  }

  let cluster = estimateDominantCluster(all);
  const interiorSamples: number[] = [];
  const intStepX = Math.max(1, Math.floor(width / 120));
  const intStepY = Math.max(1, Math.floor(height / 120));
  for (let y = 0; y < height; y += intStepY) {
    for (let x = 0; x < width; x += intStepX) {
      const idx = (y * width + x) * 4;
      if (data[idx + 3] < 200) continue;
      interiorSamples.push(data[idx], data[idx + 1], data[idx + 2]);
    }
  }
  if (!cluster) {
    cluster = estimateDominantCluster(interiorSamples) ?? {
      color: [255, 255, 255],
      stdDev: 0,
    };
  }

  const global = cluster.color;
  const topColor = acceptSideColor(top, global) ?? global;
  const bottomColor = acceptSideColor(bottom, global) ?? global;
  const leftColor = acceptSideColor(left, global) ?? global;
  const rightColor = acceptSideColor(right, global) ?? global;

  const localNoise: number[] = [];
  const topProfile = buildSmoothedProfile(topBuckets, global, topColor, localNoise);
  const bottomProfile = buildSmoothedProfile(bottomBuckets, global, bottomColor, localNoise);
  const leftProfile = buildSmoothedProfile(leftBuckets, global, leftColor, localNoise);
  const rightProfile = buildSmoothedProfile(rightBuckets, global, rightColor, localNoise);
  const corners = harmonizeCorners(
    topProfile,
    bottomProfile,
    leftProfile,
    rightProfile
  );

  return {
    global,
    top: topColor,
    bottom: bottomColor,
    left: leftColor,
    right: rightColor,
    segments: PROFILE_SEGMENTS,
    topProfile,
    bottomProfile,
    leftProfile,
    rightProfile,
    corners,
    noiseStdDev: localNoise.length > 0 ? medianOf(localNoise) : cluster.stdDev,
    inkLuminance: estimateNeutralInkLuminance(interiorSamples, global),
  };
}

/**
 * Estimate global and per-edge background colors from the inner border of a stamp image.
 */
export function estimateStampBackgrounds(
  buffer: PixelBuffer
): EdgeBackgrounds {
  const field = estimateStampBoundaryField(buffer);
  return {
    global: field.global,
    top: field.top,
    bottom: field.bottom,
    left: field.left,
    right: field.right,
  };
}

/**
 * Sample the surrounding ring outside a pasted region (supporting rotation) on the underlying page
 * to build a dense 4-edge Coons boundary field plus surrounding paper grain and ink darkness.
 */
export function sampleSurroundingBoundaryField(
  pageBuffer: PixelBuffer,
  rect: RegionRect,
  referenceBg?: RgbColor
): BoundaryField | null {
  const { data, width, height } = pageBuffer;
  const w = Math.max(1, rect.w);
  const h = Math.max(1, rect.h);
  const cx = rect.x + w / 2;
  const cy = rect.y + h / 2;
  const rad = ((rect.rotation ?? 0) * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);

  const gap = 1;
  const band = Math.max(6, Math.min(18, Math.round(Math.min(w, h) * 0.16)));
  const stepX = Math.max(1, Math.floor(w / 160));
  const stepY = Math.max(1, Math.floor(h / 160));
  const stepBand = Math.max(1, Math.floor(band / 9));

  const all: number[] = [];
  const top: number[] = [];
  const bottom: number[] = [];
  const left: number[] = [];
  const right: number[] = [];
  const topBuckets: number[][] = Array.from({ length: PROFILE_SEGMENTS }, (): number[] => []);
  const bottomBuckets: number[][] = Array.from({ length: PROFILE_SEGMENTS }, (): number[] => []);
  const leftBuckets: number[][] = Array.from({ length: PROFILE_SEGMENTS }, (): number[] => []);
  const rightBuckets: number[][] = Array.from({ length: PROFILE_SEGMENTS }, (): number[] => []);

  const readAtLocal = (lx: number, ly: number): RgbColor | null => {
    const dx = lx - w / 2;
    const dy = ly - h / 2;
    const gx = Math.round(cx + dx * cos - dy * sin);
    const gy = Math.round(cy + dx * sin + dy * cos);
    if (gx < 0 || gx >= width || gy < 0 || gy >= height) return null;
    const idx = (gy * width + gx) * 4;
    if (data[idx + 3] < 200) return null;
    return [data[idx], data[idx + 1], data[idx + 2]];
  };

  const sampleEdge = (
    lx: number,
    ly: number,
    target: number[],
    buckets: number[][],
    frac: number
  ) => {
    const rgb = readAtLocal(lx, ly);
    if (!rgb) return;
    target.push(rgb[0], rgb[1], rgb[2]);
    all.push(rgb[0], rgb[1], rgb[2]);
    const seg = Math.min(
      PROFILE_SEGMENTS - 1,
      Math.max(0, Math.floor(frac * PROFILE_SEGMENTS))
    );
    buckets[seg].push(rgb[0], rgb[1], rgb[2]);
  };

  for (let d = gap; d < gap + band; d += stepBand) {
    for (let lx = 0; lx <= w; lx += stepX) {
      const u = lx / w;
      sampleEdge(lx, -d, top, topBuckets, u);
      sampleEdge(lx, h + d, bottom, bottomBuckets, u);
    }
    for (let ly = 0; ly <= h; ly += stepY) {
      const v = ly / h;
      sampleEdge(-d, ly, left, leftBuckets, v);
      sampleEdge(w + d, ly, right, rightBuckets, v);
    }
  }

  const cluster = estimateDominantCluster(all, referenceBg);
  if (!cluster) return null;
  const global = cluster.color;

  const topColor = acceptSideColor(top, global) ?? global;
  const bottomColor = acceptSideColor(bottom, global) ?? global;
  const leftColor = acceptSideColor(left, global) ?? global;
  const rightColor = acceptSideColor(right, global) ?? global;

  const localNoise: number[] = [];
  const topProfile = buildSmoothedProfile(topBuckets, global, topColor, localNoise);
  const bottomProfile = buildSmoothedProfile(bottomBuckets, global, bottomColor, localNoise);
  const leftProfile = buildSmoothedProfile(leftBuckets, global, leftColor, localNoise);
  const rightProfile = buildSmoothedProfile(rightBuckets, global, rightColor, localNoise);
  const corners = harmonizeCorners(
    topProfile,
    bottomProfile,
    leftProfile,
    rightProfile
  );

  // Sample a wider context ring to detect nearby destination text darkness reliably.
  const inkSamples: number[] = [...all];
  const outerBand = Math.max(24, Math.min(64, Math.round(Math.min(w, h) * 0.5)));
  const outerStep = Math.max(2, Math.floor(outerBand / 10));
  const outerStepX = Math.max(2, Math.floor((w + 2 * outerBand) / 90));
  const outerStepY = Math.max(2, Math.floor((h + 2 * outerBand) / 90));
  for (let d = gap + band; d < gap + outerBand; d += outerStep) {
    for (let lx = -d; lx <= w + d; lx += outerStepX) {
      const topRgb = readAtLocal(lx, -d);
      if (topRgb) inkSamples.push(topRgb[0], topRgb[1], topRgb[2]);
      const botRgb = readAtLocal(lx, h + d);
      if (botRgb) inkSamples.push(botRgb[0], botRgb[1], botRgb[2]);
    }
    for (let ly = 0; ly <= h; ly += outerStepY) {
      const leftRgb = readAtLocal(-d, ly);
      if (leftRgb) inkSamples.push(leftRgb[0], leftRgb[1], leftRgb[2]);
      const rightRgb = readAtLocal(w + d, ly);
      if (rightRgb) inkSamples.push(rightRgb[0], rightRgb[1], rightRgb[2]);
    }
  }

  return {
    global,
    top: topColor,
    bottom: bottomColor,
    left: leftColor,
    right: rightColor,
    segments: PROFILE_SEGMENTS,
    topProfile,
    bottomProfile,
    leftProfile,
    rightProfile,
    corners,
    noiseStdDev: localNoise.length > 0 ? medianOf(localNoise) : cluster.stdDev,
    inkLuminance: estimateNeutralInkLuminance(inkSamples, global),
  };
}

/**
 * Sample the surrounding ring outside a pasted region (supporting rotation) on the underlying page.
 */
export function sampleSurroundingBackgrounds(
  pageBuffer: PixelBuffer,
  rect: RegionRect,
  referenceBg?: RgbColor
): EdgeBackgrounds | null {
  const field = sampleSurroundingBoundaryField(pageBuffer, rect, referenceBg);
  if (!field) return null;
  return {
    global: field.global,
    top: field.top,
    bottom: field.bottom,
    left: field.left,
    right: field.right,
  };
}

/**
 * Evaluate a planar lighting field from 4 edge colors at normalized coordinates (u, v) in [0, 1].
 */
export function evaluateEdgeField(
  edges: EdgeBackgrounds,
  u: number,
  v: number,
  channel: 0 | 1 | 2
): number {
  const top = edges.top[channel];
  const bottom = edges.bottom[channel];
  const left = edges.left[channel];
  const right = edges.right[channel];
  const center = (top + bottom + left + right) * 0.25;
  return clampByte(
    center + (u - 0.5) * (right - left) + (v - 0.5) * (bottom - top)
  );
}

/**
 * Evaluate a Coons-patch transfinite boundary field at normalized coordinates (u, v) in [0, 1].
 * Matches all 4 boundary profiles exactly at the edges and interpolates smoothly across the interior.
 */
export function evaluateBoundaryField(
  field: EdgeBackgrounds | BoundaryField,
  u: number,
  v: number,
  channel: 0 | 1 | 2
): number {
  if (!isBoundaryField(field)) {
    return evaluateEdgeField(field, u, v, channel);
  }
  const cu = clamp(u, 0, 1);
  const cv = clamp(v, 0, 1);
  const top = sampleProfile(field.topProfile, cu, channel);
  const bottom = sampleProfile(field.bottomProfile, cu, channel);
  const left = sampleProfile(field.leftProfile, cv, channel);
  const right = sampleProfile(field.rightProfile, cv, channel);
  const [tl, tr, bl, br] = field.corners;

  const value =
    (1 - cv) * top +
    cv * bottom +
    (1 - cu) * left +
    cu * right -
    (1 - cu) * (1 - cv) * tl[channel] -
    cu * (1 - cv) * tr[channel] -
    (1 - cu) * cv * bl[channel] -
    cu * cv * br[channel];
  return clampByte(value);
}

/**
 * Map a single RGB channel value so srcBg maps exactly to dstBg while preserving
 * dark ink (0 -> 0) and bright foreground highlights without clipping artifacts.
 */
export function mapToneChannel(
  value: number,
  srcBg: number,
  dstBg: number
): number {
  const safeSrc = Math.max(1, Math.min(255, srcBg));
  const safeDst = clampByte(dstBg);
  if (Math.abs(safeDst - safeSrc) < 0.25) return value;

  if (value <= safeSrc) {
    return clampByte(value * (safeDst / safeSrc));
  }
  if (safeDst < safeSrc && safeSrc >= 180) {
    // Light paper darkened to a deeper paper tone: keep linear scaling so bright
    // paper grain does not jump toward pure white.
    return clampByte(value * (safeDst / safeSrc));
  }
  const slope = Math.min(1.5, (255 - safeDst) / Math.max(1, 255 - safeSrc));
  return clampByte(safeDst + (value - safeSrc) * slope);
}

/**
 * Match a stamp image's background color, 2D illumination gradient, neutral ink darkness,
 * and paper grain to the destination boundary field, with smooth background-only edge feathering.
 */
export function matchRegionColors(
  stampBuffer: PixelBuffer,
  dstField: EdgeBackgrounds | BoundaryField,
  srcField: EdgeBackgrounds | BoundaryField = estimateStampBoundaryField(stampBuffer)
): Uint8ClampedArray {
  const { data, width, height } = stampBuffer;
  const out = new Uint8ClampedArray(data.length);
  const maxU = Math.max(1, width - 1);
  const maxV = Math.max(1, height - 1);
  const featherPx = Math.min(
    10,
    Math.max(3, Math.round(Math.min(width, height) * 0.03))
  );
  const bgTolerance = 28;

  const srcNoise = isBoundaryField(srcField) ? srcField.noiseStdDev : 0;
  const dstNoise = isBoundaryField(dstField) ? dstField.noiseStdDev : 0;
  const compressNoiseRatio =
    srcNoise > dstNoise + 1.2 && srcNoise > 0.5
      ? clamp(dstNoise / srcNoise, 0.35, 1)
      : 1;
  const addGrainStd =
    dstNoise > srcNoise + 1.5
      ? Math.min(4.5, Math.sqrt(Math.max(0, dstNoise * dstNoise - srcNoise * srcNoise)))
      : 0;

  const srcInkLum = isBoundaryField(srcField) ? srcField.inkLuminance : null;
  const dstInkLum = isBoundaryField(dstField) ? dstField.inkLuminance : null;
  const srcGlobalLum = luminance(
    srcField.global[0],
    srcField.global[1],
    srcField.global[2]
  );
  const dstGlobalLum = luminance(
    dstField.global[0],
    dstField.global[1],
    dstField.global[2]
  );
  let inkDelta = 0;
  let mappedSrcInkLum = 0;
  if (
    srcInkLum !== null &&
    dstInkLum !== null &&
    srcGlobalLum >= 165 &&
    dstGlobalLum >= 165
  ) {
    mappedSrcInkLum = mapToneChannel(srcInkLum, srcGlobalLum, dstGlobalLum);
    const rawDelta = dstInkLum - mappedSrcInkLum;
    if (Math.abs(rawDelta) >= 4) {
      inkDelta = clamp(rawDelta, -75, 75);
    }
  }

  for (let y = 0; y < height; y++) {
    const v = y / maxV;
    const edgeY = Math.min(y, height - 1 - y);
    for (let x = 0; x < width; x++) {
      const idx = (y * width + x) * 4;
      const origA = data[idx + 3];
      if (origA === 0) {
        out[idx] = data[idx];
        out[idx + 1] = data[idx + 1];
        out[idx + 2] = data[idx + 2];
        out[idx + 3] = 0;
        continue;
      }

      const u = x / maxU;
      const r = data[idx];
      const g = data[idx + 1];
      const b = data[idx + 2];

      const srcR = evaluateBoundaryField(srcField, u, v, 0);
      const srcG = evaluateBoundaryField(srcField, u, v, 1);
      const srcB = evaluateBoundaryField(srcField, u, v, 2);
      const dstR = evaluateBoundaryField(dstField, u, v, 0);
      const dstG = evaluateBoundaryField(dstField, u, v, 1);
      const dstB = evaluateBoundaryField(dstField, u, v, 2);

      let mr = mapToneChannel(r, srcR, dstR);
      let mg = mapToneChannel(g, srcG, dstG);
      let mb = mapToneChannel(b, srcB, dstB);

      const bgDiff = Math.max(
        Math.abs(r - srcR),
        Math.abs(g - srcG),
        Math.abs(b - srcB)
      );
      const bgWeight = clamp(1 - bgDiff / bgTolerance, 0, 1);

      // Harmonize background paper grain (smooth overly noisy patches or add subtle scan grain).
      if (bgWeight > 0) {
        if (compressNoiseRatio < 1) {
          const factor = 1 - bgWeight * (1 - compressNoiseRatio);
          mr = dstR + (mr - dstR) * factor;
          mg = dstG + (mg - dstG) * factor;
          mb = dstB + (mb - dstB) * factor;
        }
        if (addGrainStd > 0) {
          const grain = paperGrainNoise(x, y) * addGrainStd * bgWeight;
          mr += grain;
          mg += grain;
          mb += grain;
        }
      }

      // Match neutral dark ink tone to nearby destination text without tinting colored stamps.
      if (inkDelta !== 0) {
        const mappedLum = luminance(mr, mg, mb);
        const dstLocalLum = luminance(dstR, dstG, dstB);
        const chroma = Math.max(mr, mg, mb) - Math.min(mr, mg, mb);
        const neutralWeight = clamp(1 - (chroma - 20) / 40, 0, 1);
        const strokeSpan = Math.max(30, dstLocalLum - mappedSrcInkLum);
        const strokeWeight = clamp((dstLocalLum - mappedLum) / strokeSpan, 0, 1);
        const shift = inkDelta * strokeWeight * neutralWeight;
        if (shift !== 0) {
          mr += shift;
          mg += shift;
          mb += shift;
        }
      }

      out[idx] = Math.round(clampByte(mr));
      out[idx + 1] = Math.round(clampByte(mg));
      out[idx + 2] = Math.round(clampByte(mb));

      const edgeDist = Math.min(edgeY, x, width - 1 - x);
      if (edgeDist < featherPx && bgWeight > 0) {
        const t = (edgeDist + 0.5) / featherPx;
        const smooth = t * t * (3 - 2 * t);
        out[idx + 3] = Math.round(origA * (1 - bgWeight * (1 - smooth)));
      } else {
        out[idx + 3] = origA;
      }
    }
  }

  return out;
}
