#!/usr/bin/env node
/**
 * Prepare a private, same-origin BentoPDF build.
 * All downloads occur during build/setup, never while processing user PDFs.
 * Upstream stays in app as a pinned AGPL-3.0 Git submodule.
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { gzipSync } from 'node:zlib';

const root = path.resolve(import.meta.dirname, '..');
const upstream = path.join(root, 'app');
const pub = path.join(upstream, 'public');
const base = process.env.BASE_URL || '/PDF/';
const normalizedBase = '/' + base.replace(/^\/+|\/+$/g, '') + '/';
const requireFile = p => { if (!fs.existsSync(p)) throw new Error('Missing ' + p + '. Did you run npm ci in app?'); };
requireFile(path.join(upstream, 'package.json'));
requireFile(path.join(upstream, 'node_modules', 'tesseract.js', 'package.json'));

function run(bin, args, options = {}) {
  const command = process.platform === 'win32' && bin === 'npm' ? 'npm.cmd' : bin;
  const r = spawnSync(command, args, { cwd: upstream, encoding: 'utf8', stdio: 'pipe', shell: process.platform === 'win32' && bin === 'npm', ...options });
  if (r.status !== 0) throw new Error(command + ' ' + args.join(' ') + '\n' + (r.stderr || r.stdout));
  return r.stdout.trim();
}
function extract(tgz, dest) {
  requireFile(tgz);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bento-package-'));
  try {
    run('tar', ['-xzf', tgz, '-C', tmp]);
    const pkg = path.join(tmp, 'package');
    requireFile(pkg);
    fs.rmSync(dest, { recursive: true, force: true });
    fs.cpSync(pkg, dest, { recursive: true });
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
}
function patch(file, search, replacement) {
  let s = fs.readFileSync(file, 'utf8');
  if (!s.includes(search)) throw new Error('Upstream changed; privacy patch failed: ' + file + ', expected ' + search);
  s = s.replace(search, replacement);
  fs.writeFileSync(file, s);
}

// BentoPDF's upstream SEO audit assumes domain-root hosting and flags /PDF/ as dead links.
// SEO validation is not appropriate for this private offline / GitHub Pages subpath build;
// functional tests and the strict post-build privacy/asset audit remain mandatory.
const pkgFile = path.join(upstream, 'package.json');
const pkg = JSON.parse(fs.readFileSync(pkgFile, 'utf8'));
const seoSuffix = ' && node scripts/seo-audit.mjs';
if (typeof pkg.scripts?.build !== 'string' || !pkg.scripts.build.endsWith(seoSuffix)) {
  throw new Error('Upstream build command changed; check SEO-audit removal before proceeding');
}
pkg.scripts.build = pkg.scripts.build.slice(0, -seoSuffix.length);
fs.writeFileSync(pkgFile, JSON.stringify(pkg, null, 2) + '\n');

// Bundle the prepackaged PyMuPDF + Ghostscript engines, rather than using a CDN at runtime.
extract(path.join(upstream, 'bentopdf-airgap-bundle', 'bentopdf-pymupdf-wasm-0.11.16.tgz'), path.join(pub, 'wasm', 'pymupdf'));
extract(path.join(upstream, 'bentopdf-airgap-bundle', 'bentopdf-gs-wasm-0.1.1.tgz'), path.join(pub, 'wasm', 'ghostscript'));
requireFile(path.join(pub, 'wasm', 'pymupdf', 'dist', 'index.js'));
requireFile(path.join(pub, 'wasm', 'ghostscript', 'assets', 'gs.js'));

// CoherentPDF package contains additional supporting assets beyond the browser JS entry.
const packDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bento-cpdf-'));
try {
  const npmFile = run('npm', ['pack', 'coherentpdf@2.5.5', '--pack-destination', packDir, '--silent']).split('\n').pop().trim();
  extract(path.join(packDir, npmFile), path.join(pub, 'wasm', 'cpdf-package'));
  const dist = path.join(pub, 'wasm', 'cpdf-package', 'dist');
  requireFile(path.join(dist, 'coherentpdf.browser.min.js'));
  fs.cpSync(dist, path.join(pub, 'wasm', 'cpdf'), { recursive: true, force: true });
  fs.rmSync(path.join(pub, 'wasm', 'cpdf-package'), { recursive: true, force: true });
} finally { fs.rmSync(packDir, { recursive: true, force: true }); }

// Self-host Tesseract workers and engine, and download only Vietnamese/English language data.
const ocr = path.join(pub, 'ocr');
fs.mkdirSync(path.join(ocr, 'lang'), { recursive: true });
const worker = path.join(upstream, 'node_modules', 'tesseract.js', 'dist', 'worker.min.js');
requireFile(worker);
fs.copyFileSync(worker, path.join(ocr, 'worker.min.js'));
const core = path.join(upstream, 'node_modules', 'tesseract.js-core');
requireFile(core);
fs.cpSync(core, path.join(ocr, 'core'), { recursive: true, force: true });
for (const code of ['vie','eng']) {
  const target = path.join(ocr, 'lang', code + '.traineddata.gz');
  if (fs.existsSync(target) && fs.statSync(target).size > 100000) continue;
  const url = 'https://raw.githubusercontent.com/tesseract-ocr/tessdata_fast/main/' + code + '.traineddata';
  console.log('[setup] Downloading ' + code + ' OCR dataset during BUILD only...');
  const response = await fetch(url);
  if (!response.ok) throw new Error('OCR download failed (' + code + '): HTTP ' + response.status);
  const buf = Buffer.from(await response.arrayBuffer());
  if (buf.length < 100000) throw new Error('OCR dataset suspiciously small: ' + code);
  fs.writeFileSync(target, gzipSync(buf));
}

// Embed Noto Sans, Noto Serif (Regular/Bold/Italic/BoldItalic), and Noto Sans Mono
// for OCR text layers and Edit PDF Text (Vietnamese + numbers) without CDN requests.
const fonts = path.join(ocr, 'fonts');
fs.mkdirSync(fonts, { recursive: true });
const NOTO_COMMIT = 'ffebf8c1ee449e544955a7e813c54f9b73848eac';
const NOTO_BASE = `https://raw.githubusercontent.com/googlefonts/noto-fonts/${NOTO_COMMIT}/hinted/ttf`;
const BUNDLED_FONTS = [
  ['NotoSans-Regular.ttf', 'NotoSans/NotoSans-Regular.ttf'],
  ['NotoSans-Bold.ttf', 'NotoSans/NotoSans-Bold.ttf'],
  ['NotoSans-Italic.ttf', 'NotoSans/NotoSans-Italic.ttf'],
  ['NotoSans-BoldItalic.ttf', 'NotoSans/NotoSans-BoldItalic.ttf'],
  ['NotoSerif-Regular.ttf', 'NotoSerif/NotoSerif-Regular.ttf'],
  ['NotoSerif-Bold.ttf', 'NotoSerif/NotoSerif-Bold.ttf'],
  ['NotoSerif-Italic.ttf', 'NotoSerif/NotoSerif-Italic.ttf'],
  ['NotoSerif-BoldItalic.ttf', 'NotoSerif/NotoSerif-BoldItalic.ttf'],
  ['NotoSansMono-Regular.ttf', 'NotoSansMono/NotoSansMono-Regular.ttf'],
];
for (const [fileName, repoPath] of BUNDLED_FONTS) {
  const target = path.join(fonts, fileName);
  if (fs.existsSync(target) && fs.statSync(target).size >= 100000) continue;
  const url = `${NOTO_BASE}/${repoPath}`;
  console.log('[setup] Downloading ' + fileName + ' during BUILD only...');
  const response = await fetch(url);
  if (!response.ok) throw new Error(fileName + ' download failed: HTTP ' + response.status);
  const buf = Buffer.from(await response.arrayBuffer());
  if (buf.length < 100000) throw new Error(fileName + ' suspiciously small');
  fs.writeFileSync(target, buf);
}

// Refuse user-configured remote WASM overrides, including stale localStorage values.
const provider = path.join(upstream, 'src', 'js', 'utils', 'wasm-provider.ts');
patch(provider,
  'return !!host && this.trustedHosts.has(host);',
  'return !!host && host === location.hostname;'
);
patch(provider,
  'if (!host) {\n      throw new Error(\'Invalid URL\');',
  'if (!host || host !== location.hostname) {\n      throw new Error(\'Only same-origin WASM assets are permitted\');'
);

// Explicitly prevent the service worker from fetching third-party URLs as well.
const sw = path.join(pub, 'sw.js');
patch(sw,
  "const trustedCdnOrigins = new Set(['https://cdn.jsdelivr.net']);",
  "const trustedCdnOrigins = new Set();"
);
patch(sw,
  "  if (!isLocal && !isCDN) {\n    return;\n  }",
  "  if (!isLocal) {\n    event.respondWith(Response.error()); // Block outbound requests from controlled clients\n    return;\n  }"
);
patch(sw,
  'trustedCdnOrigins.add(parsed.origin);',
  "if (parsed.origin === self.location.origin) trustedCdnOrigins.add(parsed.origin);"
);

// Make the previously built-in CDN fallbacks point to the owner's static website.
const replacements = new Map([
  ['https://cdn.jsdelivr.net/npm/@bentopdf/pymupdf-wasm@0.11.16/', normalizedBase + 'wasm/pymupdf/'],
  ['https://cdn.jsdelivr.net/npm/@bentopdf/gs-wasm@0.1.1/assets/', normalizedBase + 'wasm/ghostscript/assets/'],
  ['https://cdn.jsdelivr.net/npm/coherentpdf@2.5.5/dist/', normalizedBase + 'wasm/cpdf/']
]);
for (const [from, to] of replacements) patch(provider, from, to);
console.log('[setup] Private WASM, OCR and same-origin safeguards ready: ' + normalizedBase);

// Apply a private, white theme to the pinned BentoPDF source at build time.
const themeSource = path.join(root, 'customization', 'bento-light.css');
requireFile(themeSource);
const themeMarker = '/* PRIVATE_PDF_LIGHT_THEME_START */';
const cssTarget = path.join(upstream, 'src', 'css', 'styles.css');
const upstreamCss = fs.readFileSync(cssTarget, 'utf8');
const existingMarkerAt = upstreamCss.indexOf(themeMarker);
const cssBase = existingMarkerAt === -1 ? upstreamCss : upstreamCss.slice(0, existingMarkerAt);
fs.writeFileSync(cssTarget, cssBase.trimEnd() + String.fromCharCode(10, 10) + themeMarker + String.fromCharCode(10) + fs.readFileSync(themeSource, 'utf8'));
console.log('[setup] BentoPDF Simple Mode + personalized light theme enabled');
