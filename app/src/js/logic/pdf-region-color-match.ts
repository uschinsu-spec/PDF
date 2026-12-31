export type RgbColor = readonly [number, number, number];

export type EdgeBackgrounds = {
  global: RgbColor;
  top: RgbColor;
  bottom: RgbColor;
  left: RgbColor;
  right: RgbColor;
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

const BIN_SHIFT = 3; // 8-value RGB quantization bins (32x32x32)
const BIN_SIZE = 1 << BIN_SHIFT;
const REFINE_DISTANCE = 20;
const MAX_SIDE_DEVIATION = 36;

function clampByte(value: number): number {
  return Math.max(0, Math.min(255, value));
}

function rgbDistance(a: RgbColor, b: RgbColor): number {
  const dr = a[0] - b[0];
  const dg = a[1] - b[1];
  const db = a[2] - b[2];
  return Math.hypot(dr, dg, db);
}

/**
 * Estimate the dominant background color from a flat RGB sample array [r0, g0, b0, ...].
 * Uses 3D histogram clustering with 3x3x3 neighborhood scoring and mean refinement so
 * foreground text or lines near the sampling region do not skew the background estimate.
 */
export function estimateDominantColor(
  samples: ArrayLike<number>,
  reference?: RgbColor
): RgbColor | null {
  const count = Math.floor(samples.length / 3);
  if (count === 0) return null;

  const bins = new Map<number, number>();
  for (let i = 0; i < count; i++) {
    const idx = i * 3;
    const br = samples[idx] >> BIN_SHIFT;
    const bg = samples[idx + 1] >> BIN_SHIFT;
    const bb = samples[idx + 2] >> BIN_SHIFT;
    const key = (br << 10) | (bg << 5) | bb;
    bins.set(key, (bins.get(key) ?? 0) + 1);
  }

  let bestKey = -1;
  let bestScore = -1;
  for (const [key] of bins) {
    const br = (key >> 10) & 31;
    const bg = (key >> 5) & 31;
    const bb = key & 31;
    let neighborhood = 0;
    for (let dr = -1; dr <= 1; dr++) {
      const nr = br + dr;
      if (nr < 0 || nr > 31) continue;
      for (let dg = -1; dg <= 1; dg++) {
        const ng = bg + dg;
        if (ng < 0 || ng > 31) continue;
        for (let db = -1; db <= 1; db++) {
          const nb = bb + db;
          if (nb < 0 || nb > 31) continue;
          const nKey = (nr << 10) | (ng << 5) | nb;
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
  const centerR = (((bestKey >> 10) & 31) + 0.5) * BIN_SIZE;
  const centerG = (((bestKey >> 5) & 31) + 0.5) * BIN_SIZE;
  const centerB = ((bestKey & 31) + 0.5) * BIN_SIZE;

  let sumR = 0;
  let sumG = 0;
  let sumB = 0;
  let matched = 0;
  const maxDistSq = REFINE_DISTANCE * REFINE_DISTANCE;
  for (let i = 0; i < count; i++) {
    const idx = i * 3;
    const r = samples[idx];
    const g = samples[idx + 1];
    const b = samples[idx + 2];
    const dr = r - centerR;
    const dg = g - centerG;
    const db = b - centerB;
    if (dr * dr + dg * dg + db * db <= maxDistSq) {
      sumR += r;
      sumG += g;
      sumB += b;
      matched++;
    }
  }

  if (matched === 0) {
    return [clampByte(centerR), clampByte(centerG), clampByte(centerB)];
  }
  return [
    clampByte(sumR / matched),
    clampByte(sumG / matched),
    clampByte(sumB / matched),
  ];
}

function acceptSideColor(
  sideSamples: number[],
  global: RgbColor
): RgbColor {
  if (sideSamples.length < 16 * 3) return global;
  const estimated = estimateDominantColor(sideSamples, global);
  if (!estimated) return global;
  return rgbDistance(estimated, global) <= MAX_SIDE_DEVIATION
    ? estimated
    : global;
}

/**
 * Estimate global and per-edge background colors from the inner border of a stamp image.
 */
export function estimateStampBackgrounds(
  buffer: PixelBuffer
): EdgeBackgrounds {
  const { data, width, height } = buffer;
  const border = Math.max(
    4,
    Math.min(24, Math.round(Math.min(width, height) * 0.14))
  );
  const stepX = Math.max(1, Math.floor(width / 160));
  const stepY = Math.max(1, Math.floor(height / 160));

  const all: number[] = [];
  const top: number[] = [];
  const bottom: number[] = [];
  const left: number[] = [];
  const right: number[] = [];

  const pushPixel = (x: number, y: number, target: number[]) => {
    const idx = (y * width + x) * 4;
    if (data[idx + 3] < 200) return;
    const r = data[idx];
    const g = data[idx + 1];
    const b = data[idx + 2];
    target.push(r, g, b);
    all.push(r, g, b);
  };

  const topLimit = Math.min(height, border);
  const bottomStart = Math.max(0, height - border);
  const leftLimit = Math.min(width, border);
  const rightStart = Math.max(0, width - border);

  for (let y = 0; y < topLimit; y += stepY) {
    for (let x = 0; x < width; x += stepX) pushPixel(x, y, top);
  }
  for (let y = bottomStart; y < height; y += stepY) {
    for (let x = 0; x < width; x += stepX) pushPixel(x, y, bottom);
  }
  for (let y = 0; y < height; y += stepY) {
    for (let x = 0; x < leftLimit; x += stepX) pushPixel(x, y, left);
  }
  for (let y = 0; y < height; y += stepY) {
    for (let x = rightStart; x < width; x += stepX) pushPixel(x, y, right);
  }

  let global = estimateDominantColor(all);
  if (!global) {
    const fallback: number[] = [];
    for (let y = 0; y < height; y += stepY) {
      for (let x = 0; x < width; x += stepX) {
        const idx = (y * width + x) * 4;
        if (data[idx + 3] < 200) continue;
        fallback.push(data[idx], data[idx + 1], data[idx + 2]);
      }
    }
    global = estimateDominantColor(fallback) ?? [255, 255, 255];
  }

  return {
    global,
    top: acceptSideColor(top, global),
    bottom: acceptSideColor(bottom, global),
    left: acceptSideColor(left, global),
    right: acceptSideColor(right, global),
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
  const { data, width, height } = pageBuffer;
  const w = Math.max(1, rect.w);
  const h = Math.max(1, rect.h);
  const cx = rect.x + w / 2;
  const cy = rect.y + h / 2;
  const rad = ((rect.rotation ?? 0) * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);

  const gap = 2;
  const band = Math.max(6, Math.min(18, Math.round(Math.min(w, h) * 0.18)));
  const stepX = Math.max(1, Math.floor(w / 140));
  const stepY = Math.max(1, Math.floor(h / 140));
  const stepBand = Math.max(1, Math.floor(band / 8));

  const all: number[] = [];
  const top: number[] = [];
  const bottom: number[] = [];
  const left: number[] = [];
  const right: number[] = [];

  const sampleLocal = (lx: number, ly: number, target: number[]) => {
    const dx = lx - w / 2;
    const dy = ly - h / 2;
    const gx = Math.round(cx + dx * cos - dy * sin);
    const gy = Math.round(cy + dx * sin + dy * cos);
    if (gx < 0 || gx >= width || gy < 0 || gy >= height) return;
    const idx = (gy * width + gx) * 4;
    if (data[idx + 3] < 200) return;
    const r = data[idx];
    const g = data[idx + 1];
    const b = data[idx + 2];
    target.push(r, g, b);
    all.push(r, g, b);
  };

  for (let d = gap; d < gap + band; d += stepBand) {
    for (let lx = 0; lx <= w; lx += stepX) {
      sampleLocal(lx, -d, top);
      sampleLocal(lx, h + d, bottom);
    }
    for (let ly = 0; ly <= h; ly += stepY) {
      sampleLocal(-d, ly, left);
      sampleLocal(w + d, ly, right);
    }
  }

  const global = estimateDominantColor(all, referenceBg);
  if (!global) return null;

  return {
    global,
    top: acceptSideColor(top, global),
    bottom: acceptSideColor(bottom, global),
    left: acceptSideColor(left, global),
    right: acceptSideColor(right, global),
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
 * Match a stamp image's background color and lighting gradient to the destination edges,
 * with subtle background-only edge feathering that keeps foreground text crisp.
 */
export function matchRegionColors(
  stampBuffer: PixelBuffer,
  dstEdges: EdgeBackgrounds,
  srcEdges: EdgeBackgrounds = estimateStampBackgrounds(stampBuffer)
): Uint8ClampedArray {
  const { data, width, height } = stampBuffer;
  const out = new Uint8ClampedArray(data.length);
  const maxU = Math.max(1, width - 1);
  const maxV = Math.max(1, height - 1);
  const featherPx = Math.min(
    3,
    Math.max(1, Math.round(Math.min(width, height) * 0.015))
  );
  const bgTolerance = 28;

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

      const srcR = evaluateEdgeField(srcEdges, u, v, 0);
      const srcG = evaluateEdgeField(srcEdges, u, v, 1);
      const srcB = evaluateEdgeField(srcEdges, u, v, 2);
      const dstR = evaluateEdgeField(dstEdges, u, v, 0);
      const dstG = evaluateEdgeField(dstEdges, u, v, 1);
      const dstB = evaluateEdgeField(dstEdges, u, v, 2);

      out[idx] = Math.round(mapToneChannel(r, srcR, dstR));
      out[idx + 1] = Math.round(mapToneChannel(g, srcG, dstG));
      out[idx + 2] = Math.round(mapToneChannel(b, srcB, dstB));

      const edgeDist = Math.min(edgeY, x, width - 1 - x);
      if (edgeDist < featherPx) {
        const bgDiff = Math.max(
          Math.abs(r - srcR),
          Math.abs(g - srcG),
          Math.abs(b - srcB)
        );
        if (bgDiff < bgTolerance) {
          const bgWeight = 1 - bgDiff / bgTolerance;
          const edgeFactor = (edgeDist + 0.5) / featherPx;
          out[idx + 3] = Math.round(origA * (1 - bgWeight * (1 - edgeFactor)));
          continue;
        }
      }
      out[idx + 3] = origA;
    }
  }

  return out;
}
