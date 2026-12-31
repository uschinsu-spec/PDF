import { describe, expect, it } from 'vitest';
import {
  estimateDominantColor,
  estimateStampBackgrounds,
  evaluateEdgeField,
  mapToneChannel,
  matchRegionColors,
  sampleSurroundingBackgrounds,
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
  it('finds the dominant paper color even when dark text is present', () => {
    const samples: number[] = [];
    for (let i = 0; i < 85; i++) samples.push(236, 232, 222);
    for (let i = 0; i < 15; i++) samples.push(28, 30, 32);

    const dominant = estimateDominantColor(samples);
    expect(dominant).not.toBeNull();
    expect(dominant![0]).toBeCloseTo(236, 0);
    expect(dominant![1]).toBeCloseTo(232, 0);
    expect(dominant![2]).toBeCloseTo(222, 0);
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
    // Stamp: warm off-white paper (224, 218, 204) with crisp dark ink in center
    const stamp = createBuffer(60, 40, (x, y) => {
      if (x >= 22 && x <= 38 && y >= 15 && y <= 25) return [24, 24, 26];
      return [224, 218, 204];
    });

    // Destination page: cooler brighter paper (246, 247, 249) around the stamp
    const page = createBuffer(200, 160, () => [246, 247, 249]);
    const rect = { x: 70, y: 60, w: 60, h: 40, rotation: 0 };

    const srcEdges = estimateStampBackgrounds(stamp);
    const dstEdges = sampleSurroundingBackgrounds(page, rect, srcEdges.global);
    expect(dstEdges).not.toBeNull();

    const matched = matchRegionColors(stamp, dstEdges!, srcEdges);

    // Interior paper matches destination closely
    const [pr, pg, pb, pa] = readPixel(matched, 60, 10, 10);
    expect(pr).toBeGreaterThanOrEqual(244);
    expect(pg).toBeGreaterThanOrEqual(245);
    expect(pb).toBeGreaterThanOrEqual(247);
    expect(pa).toBe(255);

    // Ink stays crisp and dark
    const [ir, ig, ib, ia] = readPixel(matched, 60, 30, 20);
    expect(ir).toBeLessThan(35);
    expect(ig).toBeLessThan(35);
    expect(ib).toBeLessThan(35);
    expect(ia).toBe(255);
  });

  it('tracks subtle lighting gradients across the destination page and ignores thick foreign edge bars', () => {
    // Page has a smooth left-to-right lighting gradient from 220 to 240,
    // plus an unrelated dark blue banner far along just the top edge.
    const page = createBuffer(200, 160, (x, y) => {
      if (y < 58) return [20, 40, 120]; // foreign dark bar touching top band
      const v = Math.round(220 + (x / 199) * 20);
      return [v, v - 2, v - 4];
    });

    const rect = { x: 60, y: 60, w: 80, h: 50, rotation: 0 };
    const dstEdges = sampleSurroundingBackgrounds(page, rect, [232, 230, 228]);
    expect(dstEdges).not.toBeNull();

    // Left edge should be darker than right edge
    expect(dstEdges!.left[0]).toBeLessThan(dstEdges!.right[0] - 4);
    // Foreign blue bar on top should be rejected in favor of global paper color
    expect(dstEdges!.top[0]).toBeGreaterThan(215);
    expect(evaluateEdgeField(dstEdges!, 0, 0.5, 0)).toBeLessThan(
      evaluateEdgeField(dstEdges!, 1, 0.5, 0)
    );
  });

  it('feathers background edge pixels while keeping foreground strokes near the edge opaque', () => {
    const stamp = createBuffer(40, 40, (x, y) => {
      // Dark stroke touching the very left edge at y = 20
      if (x === 0 && y === 20) return [20, 20, 20];
      return [230, 230, 230];
    });
    const bg: RgbColor = [245, 245, 245];
    const dstEdges = { global: bg, top: bg, bottom: bg, left: bg, right: bg };

    const matched = matchRegionColors(stamp, dstEdges);

    // Background corner pixel is subtly feathered
    expect(readPixel(matched, 40, 0, 0)[3]).toBeLessThan(255);
    // Ink pixel right on the edge remains 100% opaque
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

    // Center is (100, 95); rotated 90 deg -> vertical span is [55, 135], horizontal span is [85, 115]
    expect(pointInRotatedRect({ x: 100, y: 65 }, rect, 90)).toBe(true);
    expect(pointInRotatedRect({ x: 70, y: 95 }, rect, 90)).toBe(false);
  });
});
