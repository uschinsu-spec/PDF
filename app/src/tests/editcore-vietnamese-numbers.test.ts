// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import { readFile } from 'node:fs/promises';
import { PDFDocument } from 'pdf-lib';
import fontkit from '@pdf-lib/fontkit';
import {
  createEngine,
  loadEditCore,
  modelOf,
  paragraphText,
  runsFrom,
  type Engine,
} from './helpers/editcore-harness';
import {
  classifyFontKind,
  normalizeFontFamilyName,
  normalizeRunText,
} from '../js/editcore/core.js';

describe('Edit Text Vietnamese and number font fidelity', () => {
  let engine: Engine;
  let sansRegular: Uint8Array;
  let sansBold: Uint8Array;
  let sansItalic: Uint8Array;
  let serifRegular: Uint8Array;
  let serifBold: Uint8Array;
  let monoRegular: Uint8Array;

  let localFonts: Map<string, Uint8Array>;
  let fallbackFonts: Map<string, Uint8Array>;

  beforeAll(async () => {
    engine = await createEngine();
    const mod = (await loadEditCore()) as unknown as {
      PdfEngine: {
        localFonts: Map<string, Uint8Array>;
        fallbackFonts: Map<string, Uint8Array>;
      };
    };
    localFonts = mod.PdfEngine.localFonts;
    fallbackFonts = mod.PdfEngine.fallbackFonts;

    async function loadFirstAvailableFont(
      candidates: Array<string | URL>,
      fallback?: Uint8Array
    ): Promise<Uint8Array> {
      for (const candidate of candidates) {
        try {
          return new Uint8Array(await readFile(candidate));
        } catch {
          // Try next candidate path
        }
      }
      if (fallback) return fallback;
      throw new Error(`No test font found in: ${candidates.join(', ')}`);
    }

    sansRegular = await loadFirstAvailableFont([
      '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf',
      new URL(
        '../../public/pdfjs-viewer/standard_fonts/LiberationSans-Regular.ttf',
        import.meta.url
      ),
    ]);
    sansBold = await loadFirstAvailableFont(
      [
        '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf',
        new URL(
          '../../public/pdfjs-viewer/standard_fonts/LiberationSans-Bold.ttf',
          import.meta.url
        ),
      ],
      sansRegular
    );
    sansItalic = await loadFirstAvailableFont(
      [
        '/usr/share/fonts/truetype/dejavu/DejaVuSans-Oblique.ttf',
        '/usr/share/fonts/truetype/freefont/FreeSansOblique.ttf',
        '/usr/share/fonts/truetype/dejavu/DejaVuSansMono-Oblique.ttf',
        new URL(
          '../../public/pdfjs-viewer/standard_fonts/LiberationSans-Italic.ttf',
          import.meta.url
        ),
      ],
      sansRegular
    );
    serifRegular = await loadFirstAvailableFont(
      ['/usr/share/fonts/truetype/dejavu/DejaVuSerif.ttf'],
      sansRegular
    );
    serifBold = await loadFirstAvailableFont(
      ['/usr/share/fonts/truetype/dejavu/DejaVuSerif-Bold.ttf'],
      sansBold
    );
    monoRegular = await loadFirstAvailableFont(
      ['/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf'],
      sansRegular
    );
  });

  afterEach(() => {
    engine.close();
    localFonts.clear();
    fallbackFonts.clear();
  });

  afterAll(() => {
    engine.close();
  });

  function registerStyledFallbackPack() {
    fallbackFonts.set('Noto Sans|00', sansRegular);
    fallbackFonts.set('Noto Sans', sansRegular);
    fallbackFonts.set('Noto Sans|10', sansBold);
    fallbackFonts.set('Noto Sans|01', sansItalic);
    fallbackFonts.set('Noto Serif|00', serifRegular);
    fallbackFonts.set('Noto Serif', serifRegular);
    fallbackFonts.set('Noto Serif|10', serifBold);
    fallbackFonts.set('Noto Sans Mono|00', monoRegular);
    fallbackFonts.set('Noto Sans Mono', monoRegular);
  }

  async function subsetPdf(
    text: string,
    fontBytes: Uint8Array
  ): Promise<Uint8Array> {
    const doc = await PDFDocument.create();
    doc.registerFontkit(fontkit);
    const font = await doc.embedFont(fontBytes, { subset: true });
    const page = doc.addPage([595, 842]);
    page.drawText(text, { x: 60, y: 740, size: 14, font });
    return new Uint8Array(await doc.save());
  }

  it('normalizes PDF subset and PostScript font names to match system font families', () => {
    expect(normalizeFontFamilyName('TimesNewRomanPSMT')).toBe('timesnewroman');
    expect(normalizeFontFamilyName('ABCDEF+TimesNewRomanPS-BoldMT')).toBe(
      'timesnewroman'
    );
    expect(normalizeFontFamilyName('TimesNewRomanPS-BoldItalicMT')).toBe(
      'timesnewroman'
    );
    expect(normalizeFontFamilyName('Times New Roman')).toBe('timesnewroman');
    expect(normalizeFontFamilyName('XYZABC+Arial-BoldMT')).toBe('arial');
    expect(normalizeFontFamilyName('Calibri-Italic')).toBe('calibri');
    expect(normalizeFontFamilyName('CourierNewPS-BoldMT')).toBe('couriernew');
  });

  it('classifies serif, sans, and mono PDF font families accurately', () => {
    expect(classifyFontKind('TimesNewRomanPSMT')).toBe('serif');
    expect(classifyFontKind('VNI-Times')).toBe('serif');
    expect(classifyFontKind('.VnTime')).toBe('serif');
    expect(classifyFontKind('CustomFont serif')).toBe('serif');
    expect(classifyFontKind('CourierNewPSMT')).toBe('mono');
    expect(classifyFontKind('CustomFont mono')).toBe('mono');
    expect(classifyFontKind('ArialMT')).toBe('sans');
    expect(classifyFontKind('Calibri')).toBe('sans');
  });

  it('keeps clean font fidelity when editing only digits in a subset-embedded PDF font', async () => {
    registerStyledFallbackPack();
    const pdfBytes = await subsetPdf('1205', sansRegular);
    const model = modelOf(engine, pdfBytes);

    engine.commitParagraph(
      model[0].id,
      runsFrom(model[0], '893746'),
      model[0].format
    );
    const saved = await engine.saveSpliced();
    expect(saved).toBeTruthy();

    const reopened = modelOf(engine, saved!);
    expect(paragraphText(reopened[0])).toBe('893746');
    expect(reopened[0].runs[0].family).not.toBe('Chrom Sans OTF');
  });

  it('keeps clean font fidelity when editing Latin-1 Vietnamese and digits in a subset font', async () => {
    registerStyledFallbackPack();
    const pdfBytes = await subsetPdf('cô bé 12', sansRegular);
    const model = modelOf(engine, pdfBytes);

    engine.commitParagraph(
      model[0].id,
      runsFrom(model[0], 'bà già 89 - ngày 30/04/2026'),
      model[0].format
    );
    const saved = await engine.saveSpliced();
    expect(saved).toBeTruthy();

    const reopened = modelOf(engine, saved!);
    expect(paragraphText(reopened[0])).toBe('bà già 89 - ngày 30/04/2026');
    expect(reopened[0].runs[0].family).not.toBe('Chrom Sans OTF');
  });

  it('preserves Bold weight when editing Vietnamese text and digits in a bold subset PDF', async () => {
    const renderEngine = await createEngine();
    try {
      registerStyledFallbackPack();
      const pdfBytes = await subsetPdf('Hợp đồng số 12', sansBold);
      const model = modelOf(renderEngine, pdfBytes);
      expect(model[0].runs[0].bold).toBe(true);

      const edited = 'Hợp đồng số 9876 - Độc lập Tự do Hạnh phúc';
      renderEngine.commitParagraph(
        model[0].id,
        runsFrom(model[0], edited),
        model[0].format
      );
      const savedBold = await renderEngine.saveSpliced();
      expect(savedBold).toBeTruthy();
      const reopenedBold = modelOf(renderEngine, savedBold!);
      expect(paragraphText(reopenedBold[0])).toBe(edited);
      const renderRegion = (
        renderEngine as unknown as {
          renderPageRegion(
            fw: number,
            fh: number,
            px: number,
            py: number,
            pw: number,
            ph: number
          ): { data: Uint8ClampedArray } | null;
        }
      ).renderPageRegion.bind(renderEngine);
      const countInk = (buf: Uint8ClampedArray) => {
        let dark = 0;
        for (let i = 0; i < buf.length; i += 4) {
          if (buf[i] < 200) dark++;
        }
        return dark;
      };
      const boldInk = countInk(renderRegion(595, 842, 40, 70, 500, 60)!.data);

      // Repeat with ONLY Regular registered to prove Bold fallback actually produced thicker glyphs
      fallbackFonts.clear();
      fallbackFonts.set('Noto Sans|00', sansRegular);
      fallbackFonts.set('Noto Sans', sansRegular);
      const modelReg = modelOf(renderEngine, pdfBytes);
      renderEngine.commitParagraph(
        modelReg[0].id,
        runsFrom(modelReg[0], edited),
        modelReg[0].format
      );
      const savedReg = await renderEngine.saveSpliced();
      modelOf(renderEngine, savedReg!);
      const regInk = countInk(renderRegion(595, 842, 40, 70, 500, 60)!.data);
      expect(boldInk).toBeGreaterThan(regInk * 1.15);
    } finally {
      renderEngine.close();
    }
  });

  it('preserves Serif class and Bold glyph outlines when editing a bold serif Vietnamese PDF', async () => {
    const renderEngine = await createEngine();
    try {
      registerStyledFallbackPack();
      const pdfBytes = await subsetPdf('Cộng hòa 2025', serifBold);
      const model = modelOf(renderEngine, pdfBytes);
      expect(model[0].runs[0].bold).toBe(true);

      const edited = 'Cộng hòa xã hội chủ nghĩa Việt Nam 2026 - 987';
      renderEngine.commitParagraph(
        model[0].id,
        runsFrom(model[0], edited),
        model[0].format
      );
      const saved = await renderEngine.saveSpliced();
      expect(saved).toBeTruthy();

      const reopened = modelOf(renderEngine, saved!);
      expect(paragraphText(reopened[0])).toBe(edited);
      expect(reopened[0].runs[0].family.toLowerCase()).toContain('serif');

      const countInk = (buf: Uint8ClampedArray) => {
        let dark = 0;
        for (let i = 0; i < buf.length; i += 4) {
          if (buf[i] < 200) dark++;
        }
        return dark;
      };
      const renderRegion = (
        renderEngine as unknown as {
          renderPageRegion(
            fw: number,
            fh: number,
            px: number,
            py: number,
            pw: number,
            ph: number
          ): { data: Uint8ClampedArray } | null;
        }
      ).renderPageRegion.bind(renderEngine);
      const serifBoldInk = countInk(
        renderRegion(595, 842, 40, 70, 500, 60)!.data
      );

      // Compare against Regular Serif only to verify Bold Serif outlines were embedded
      fallbackFonts.clear();
      fallbackFonts.set('Noto Serif|00', serifRegular);
      fallbackFonts.set('Noto Serif', serifRegular);
      const modelReg = modelOf(renderEngine, pdfBytes);
      renderEngine.commitParagraph(
        modelReg[0].id,
        runsFrom(modelReg[0], edited),
        modelReg[0].format
      );
      const savedReg = await renderEngine.saveSpliced();
      modelOf(renderEngine, savedReg!);
      const serifRegInk = countInk(
        renderRegion(595, 842, 40, 70, 500, 60)!.data
      );
      expect(serifBoldInk).toBeGreaterThan(serifRegInk * 1.15);
    } finally {
      renderEngine.close();
    }
  });

  it('normalizes NFD decomposed Vietnamese input to NFC through commit and save round-trip', async () => {
    registerStyledFallbackPack();
    const pdfBytes = await subsetPdf('Số 12 tháng 05', sansRegular);
    const model = modelOf(engine, pdfBytes);
    const expectedNfc = 'Tiếng Việt đầy đủ dấu: ă â ê ô ơ ư đ 2026';
    const decomposedNfd = expectedNfc.normalize('NFD');
    expect(decomposedNfd).not.toBe(expectedNfc);
    expect(normalizeRunText(decomposedNfd)).toBe(expectedNfc);

    engine.commitParagraph(
      model[0].id,
      runsFrom(model[0], decomposedNfd),
      model[0].format
    );
    const saved = await engine.saveSpliced();
    expect(saved).toBeTruthy();

    const reopened = modelOf(engine, saved!);
    expect(paragraphText(reopened[0])).toBe(expectedNfc);
  });

  it('keeps other text boxes fixed when deleting lines or adding lines in an edited paragraph', async () => {
    const { buildTextPdf } = await import('./helpers/pdf-builder');
    const { paragraphContent, PARA_A, PARA_B } = await import(
      './helpers/editcore-fixtures'
    );
    const sourcePdf = buildTextPdf({
      content:
        paragraphContent(PARA_A, 72, 740) + paragraphContent(PARA_B, 72, 520),
    });
    const initial = modelOf(engine, sourcePdf);
    expect(initial.length).toBe(2);
    const secondInitialX = initial[1].box.x;
    const secondInitialTop = initial[1].box.top;

    // 1. Delete text so the first paragraph shrinks from 3 lines down to 1 line
    engine.commitParagraph(
      initial[0].id,
      runsFrom(initial[0], 'Short'),
      initial[0].format
    );
    const savedShrunk = await engine.saveSpliced();
    expect(savedShrunk).toBeTruthy();
    const afterShrink = modelOf(engine, savedShrunk!);
    expect(afterShrink.length).toBe(2);
    expect(afterShrink[1].box.x).toBeCloseTo(secondInitialX, 1);
    expect(afterShrink[1].box.top).toBeCloseTo(secondInitialTop, 1);

    // 2. Add multiple lines so the first paragraph grows taller (1 line -> 5 lines)
    engine.commitParagraph(
      afterShrink[0].id,
      runsFrom(afterShrink[0], 'Line 1\nLine 2\nLine 3\nLine 4\nLine 5'),
      afterShrink[0].format
    );
    const savedGrown = await engine.saveSpliced();
    expect(savedGrown).toBeTruthy();
    const afterGrow = modelOf(engine, savedGrown!);
    expect(afterGrow.length).toBe(2);
    expect(paragraphText(afterGrow[1])).toContain('second paragraph');
    expect(afterGrow[1].box.x).toBeCloseTo(secondInitialX, 1);
    expect(afterGrow[1].box.top).toBeCloseTo(secondInitialTop, 1);

    // 3. Guard that editor UI layer does not cascade-move sibling paragraphs
    const appSource = await readFile(
      new URL('../js/editcore/app.js', import.meta.url),
      'utf8'
    );
    expect(appSource).not.toContain('cascadeParagraphGrowth');
  });
});
