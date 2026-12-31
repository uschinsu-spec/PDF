import { describe, expect, it } from 'vitest';
import {
  estimateDominantColor,
  estimateStampBackgrounds,
  estimateStampBoundaryField,
  evaluateBoundaryField,
  evaluateEdgeField,
  mapToneChannel,
  matchRegionColors,
  sampleSurroundingBackgrounds,
  sampleSurroundingBoundaryField,
  type PixelBuffer,
  type RgbColor,
} from '../js/logic/pdf-region-color-match';
import { pointInRotatedRect } from '../js/logic/pdf-region-geometry';

function createBuffer(
  width: number,
  height: number,
  fill: (x: number, y: number) => readonly [number, number, number, number?]
): PixelBuffer {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const [r, g, b, a = 255] = fill(x, y);
      const idx = (y * width + x) * 4;
      data[idx] = r;
      data[idx + 1] = g;
      data[idx + 2] = b;
      data[idx + 3] = a;
    }
  }
  return { data, width, height };
}

function readPixel(
  data: Uint8ClampedArray,
  width: number,
  x: number,
  y: number
): [number, number, number, number] {
  const idx = (y * width + x) * 4;
  return [data[idx], data[idx + 1], data[idx + 2], data[idx + 3]];
}

describe('PDF region color matching', () => {
  it('finds the dominant paper color accurately even with dark text and anti-aliased gray halos', () => {
    const samples: number[] = [];
    for (let i = 0; i < 80; i++) samples.push(236, 232, 222);
    for (let i = 0; i < 10; i++) samples.push(224, 220, 210); // anti-aliased halo tail
    for (let i = 0; i < 15; i++) samples.push(28, 30, 32);

    const dominant = estimateDominantColor(samples);
    expect(dominant).not.toBeNull();
    expect(Math.abs(dominant![0] - 236)).toBeLessThanOrEqual(1);
    expect(Math.abs(dominant![1] - 232)).toBeLessThanOrEqual(1);
    expect(Math.abs(dominant![2] - 222)).toBeLessThanOrEqual(1);
  });

  it('finds dark colored backgrounds accurately without confusing white text for background', () => {
    const samples: number[] = [];
    for (let i = 0; i < 85; i++) samples.push(32, 54, 98);
    for (let i = 0; i < 15; i++) samples.push(248, 248, 250);

    const dominant = estimateDominantColor(samples, [240, 240, 240]);
    expect(dominant).not.toBeNull();
    expect(dominant![0]).toBeCloseTo(32, 0);
    expect(dominant![1]).toBeCloseTo(54, 0);
    expect(dominant![2]).toBeCloseTo(98, 0);
  });

  it('maps background tones accurately while preserving dark ink and white highlights', () => {
    // Lightening scanned warm paper
    expect(mapToneChannel(225, 225, 245)).toBeCloseTo(245, 1);
    expect(mapToneChannel(20, 225, 245)).toBeCloseTo(21.78, 1);
    expect(mapToneChannel(240, 225, 245)).toBeGreaterThan(245);
    expect(mapToneChannel(240, 225, 245)).toBeLessThan(255);

    // Darkening bright white paper to tinted paper without white highlight spikes
    expect(mapToneChannel(250, 250, 220)).toBeCloseTo(220, 1);
    expect(mapToneChannel(255, 250, 220)).toBeCloseTo(224.4, 1);
    expect(mapToneChannel(20, 250, 220)).toBeCloseTo(17.6, 1);

    // Dark box with white text keeps white text bright
    expect(mapToneChannel(45, 45, 65)).toBeCloseTo(65, 1);
    expect(mapToneChannel(245, 45, 65)).toBeGreaterThan(240);
  });

  it('matches a pasted stamp background to the surrounding destination area while keeping text dark', () => {
    const stamp = createBuffer(60, 40, (x, y) => {
      if (x >= 22 && x <= 38 && y >= 15 && y <= 25) return [24, 24, 26];
      return [224, 218, 204];
    });

    const page = createBuffer(200, 160, () => [246, 247, 249]);
    const rect = { x: 70, y: 60, w: 60, h: 40, rotation: 0 };

    const srcEdges = estimateStampBackgrounds(stamp);
    const dstEdges = sampleSurroundingBackgrounds(page, rect, srcEdges.global);
    expect(dstEdges).not.toBeNull();

    const matched = matchRegionColors(stamp, dstEdges!, srcEdges);

    const [pr, pg, pb, pa] = readPixel(matched, 60, 10, 10);
    expect(pr).toBeGreaterThanOrEqual(244);
    expect(pg).toBeGreaterThanOrEqual(245);
    expect(pb).toBeGreaterThanOrEqual(247);
    expect(pa).toBe(255);

    const [ir, ig, ib, ia] = readPixel(matched, 60, 30, 20);
    expect(ir).toBeLessThan(35);
    expect(ig).toBeLessThan(35);
    expect(ib).toBeLessThan(35);
    expect(ia).toBe(255);
  });

  it('tracks curved non-linear illumination across edges with Coons-patch boundary interpolation', () => {
    // Destination page has a curved shadow: brighter in the horizontal center (~242)
    // and darker on both left and right edges (~222), which a linear plane cannot fit.
    const page = createBuffer(240, 160, (x) => {
      const norm = (x - 120) / 80;
      const v = Math.round(Math.max(210, Math.min(246, 242 - 20 * norm * norm)));
      return [v, v - 1, v - 3];
    });
    const rect = { x: 40, y: 50, w: 160, h: 60, rotation: 0 };
    const stamp = createBuffer(160, 60, () => [235, 235, 235]);

    const srcField = estimateStampBoundaryField(stamp);
    const dstField = sampleSurroundingBoundaryField(page, rect, srcField.global);
    expect(dstField).not.toBeNull();

    // Top-middle should be noticeably brighter than top-left and top-right corners
    const topLeft = evaluateBoundaryField(dstField!, 0, 0, 0);
    const topMid = evaluateBoundaryField(dstField!, 0.5, 0, 0);
    const topRight = evaluateBoundaryField(dstField!, 1, 0, 0);
    expect(topMid).toBeGreaterThan(topLeft + 10);
    expect(topMid).toBeGreaterThan(topRight + 10);

    const matched = matchRegionColors(stamp, dstField!, srcField);
    const [midR] = readPixel(matched, 160, 80, 10);
    const [edgeR] = readPixel(matched, 160, 10, 10);
    expect(midR).toBeGreaterThan(edgeR + 8);
  });

  it('matches neutral ink darkness to nearby destination text while keeping colored seals vivid', () => {
    // Stamp has faded gray text (85, 85, 85) and a red seal (205, 38, 36) on off-white paper
    const stamp = createBuffer(80, 60, (x, y) => {
      if (x >= 16 && x <= 32 && y >= 22 && y <= 38) return [85, 85, 85];
      if (x >= 48 && x <= 62 && y >= 22 && y <= 38) return [205, 38, 36];
      return [240, 238, 232];
    });

    // Destination page has crisp black text (22, 22, 22) around the pasted region
    const page = createBuffer(240, 200, (x, y) => {
      if (x >= 80 && x <= 140 && y >= 30 && y <= 46) return [22, 22, 22];
      return [238, 236, 232];
    });
    const rect = { x: 80, y: 70, w: 80, h: 60, rotation: 0 };

    const srcField = estimateStampBoundaryField(stamp);
    const dstField = sampleSurroundingBoundaryField(page, rect, srcField.global);
    expect(dstField).not.toBeNull();
    expect(srcField.inkLuminance).not.toBeNull();
    expect(dstField!.inkLuminance).not.toBeNull();

    const matched = matchRegionColors(stamp, dstField!, srcField);

    // Faded gray text should deepen toward destination's crisp dark ink (~22)
    const [inkR, inkG, inkB] = readPixel(matched, 80, 24, 30);
    expect(inkR).toBeLessThan(40);
    expect(inkG).toBeLessThan(40);
    expect(inkB).toBeLessThan(40);

    // Red seal should stay clearly red (high R - G chroma preserved)
    const [sealR, sealG, sealB] = readPixel(matched, 80, 55, 30);
    expect(sealR - sealG).toBeGreaterThan(140);
    expect(sealR - sealB).toBeGreaterThan(140);
  });

  it('harmonizes noisy stamp background down toward smooth destination paper', () => {
    // Noisy stamp paper (alternating ±8 around 230)
    const stamp = createBuffer(60, 40, (x, y) => {
      const n = (x + y) % 2 === 0 ? 8 : -8;
      return [230 + n, 230 + n, 230 + n];
    });
    // Smooth destination paper (constant 238)
    const page = createBuffer(200, 160, () => [238, 238, 238]);
    const rect = { x: 70, y: 60, w: 60, h: 40, rotation: 0 };

    const srcField = estimateStampBoundaryField(stamp);
    const dstField = sampleSurroundingBoundaryField(page, rect, srcField.global);
    const matched = matchRegionColors(stamp, dstField!, srcField);

    // Noise amplitude should be reduced significantly compared to original ±8 spread
    const [a] = readPixel(matched, 60, 20, 20);
    const [b] = readPixel(matched, 60, 21, 20);
    expect(Math.abs(a - b)).toBeLessThan(10);
  });

  it('tracks subtle lighting gradients across the destination page and ignores thick foreign edge bars', () => {
    const page = createBuffer(200, 160, (x, y) => {
      if (y < 58) return [20, 40, 120];
      const v = Math.round(220 + (x / 199) * 20);
      return [v, v - 2, v - 4];
    });

    const rect = { x: 60, y: 60, w: 80, h: 50, rotation: 0 };
    const dstEdges = sampleSurroundingBackgrounds(page, rect, [232, 230, 228]);
    expect(dstEdges).not.toBeNull();

    expect(dstEdges!.left[0]).toBeLessThan(dstEdges!.right[0] - 4);
    expect(dstEdges!.top[0]).toBeGreaterThan(215);
    expect(evaluateEdgeField(dstEdges!, 0, 0.5, 0)).toBeLessThan(
      evaluateEdgeField(dstEdges!, 1, 0.5, 0)
    );
  });

  it('feathers background edge pixels while keeping foreground strokes near the edge opaque', () => {
    const stamp = createBuffer(40, 40, (x, y) => {
      if (x === 0 && y === 20) return [20, 20, 20];
      return [230, 230, 230];
    });
    const bg: RgbColor = [245, 245, 245];
    const dstEdges = { global: bg, top: bg, bottom: bg, left: bg, right: bg };

    const matched = matchRegionColors(stamp, dstEdges);

    expect(readPixel(matched, 40, 0, 0)[3]).toBeLessThan(255);
    expect(readPixel(matched, 40, 0, 20)[3]).toBe(255);
  });

  it('samples surrounding background accurately for rotated stamps and hit-tests rotated rectangles', () => {
    const page = createBuffer(200, 200, () => [238, 234, 224]);
    const rect = { x: 60, y: 80, w: 80, h: 30, rotation: 90 };
    const dstEdges = sampleSurroundingBackgrounds(page, rect, [250, 250, 250]);
    expect(dstEdges).not.toBeNull();
    expect(dstEdges!.global[0]).toBeCloseTo(238, 0);
    expect(dstEdges!.global[1]).toBeCloseTo(234, 0);
    expect(dstEdges!.global[2]).toBeCloseTo(224, 0);

    expect(pointInRotatedRect({ x: 100, y: 65 }, rect, 90)).toBe(true);
    expect(pointInRotatedRect({ x: 70, y: 95 }, rect, 90)).toBe(false);
  });
});

