'use strict';
/**
 * Is a logo white (or near white) on a transparent background? Such a logo is made for a dark
 * page header (Teamtailor's logotype often is) and is invisible on a white logo tile, so the
 * board-page apply step skips it (owner's call, 2026-12-08) rather than show a blank square.
 *
 * Light = the image has real transparency (TRANSPARENT_SHARE of its pixels nearly clear) and
 * fewer than MARK_SHARE of its visible pixels are dark or coloured, so nothing would show on white.
 * A logo whose white wordmark sits beside a coloured symbol (Boxflow, Enerlis, Iberia: 12-27% of
 * visible pixels coloured on the 2026-12-08 sample) keeps its symbol visible and is not light; a
 * fully white one (Itero, O'Learys, Premier Golf: 0.0-1.3%) is. An opaque logo is never light: a
 * white background with dark marks renders fine on white. SVG: light when every fill and stroke
 * colour it names is near white (Orangetheory's otf-header-logo-white.svg: .st0{fill:#FFFFFF}).
 * Formats we do not decode (GIF, WebP) are unknown (null) and are not skipped. JPEG has no alpha.
 *
 * pngjs is a dev dependency (the laptop scripts use this; the worker does not), so it is required
 * lazily and a missing one makes the answer unknown.
 */
const TRANSPARENT_SHARE = 0.15;
const LIGHT_LUMA = 0.85;
const MARK_SHARE = 0.05;
const MARK_LUMA = 0.75;
const MARK_SATURATION = 0.25;
const ALPHA_VISIBLE = 32;

const luma = (r, g, b) => (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;

/** RGBA pixels -> { light, markShare, transparentShare }. Samples at most ~40k pixels. */
function measureRgba(data, width, height) {
  const n = width * height;
  if (!n) return null;
  const step = Math.max(1, Math.floor(n / 40000));
  let seen = 0, clear = 0, visible = 0, marks = 0;
  for (let p = 0; p < n; p += step) {
    const i = p * 4;
    seen++;
    if (data[i + 3] < ALPHA_VISIBLE) { clear++; continue; }
    visible++;
    const r = data[i], g = data[i + 1], b = data[i + 2];
    const sat = (Math.max(r, g, b) - Math.min(r, g, b)) / 255;
    if (luma(r, g, b) < MARK_LUMA || sat > MARK_SATURATION) marks++;
  }
  const transparentShare = clear / seen;
  const markShare = visible ? marks / visible : 0;
  return { light: transparentShare >= TRANSPARENT_SHARE && markShare < MARK_SHARE, markShare, transparentShare };
}

function colourLuma(c) {
  const s = String(c).trim().toLowerCase();
  if (s === 'white') return 1;
  if (s === 'black') return 0;
  let m = s.match(/^#([0-9a-f]{3})$/);
  if (m) { const [r, g, b] = m[1].split('').map((h) => parseInt(h + h, 16)); return luma(r, g, b); }
  m = s.match(/^#([0-9a-f]{6})/);
  if (m) return luma(parseInt(m[1].slice(0, 2), 16), parseInt(m[1].slice(2, 4), 16), parseInt(m[1].slice(4, 6), 16));
  m = s.match(/^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/);
  if (m) return luma(+m[1], +m[2], +m[3]);
  return null;   // currentColor, url(#gradient), none, ...
}

/** SVG text -> light when every colour it names is near white; null when it names none. */
function measureSvg(text) {
  const colours = [...String(text).matchAll(/(?:fill|stroke|stop-color)\s*[:=]\s*["']?\s*(#[0-9a-f]{3,8}|rgba?\([^)]*\)|white|black)/gi)]
    .map((m) => colourLuma(m[1])).filter((v) => v != null);
  if (!colours.length) return null;
  return { light: colours.every((v) => v >= LIGHT_LUMA), visibleLuma: colours.reduce((a, b) => a + b, 0) / colours.length };
}

/** buf + sniffed type -> { light, ... } or null when unknown. Never throws. */
function measureLogo(buf, type) {
  try {
    if (type === 'image/svg+xml') return measureSvg(buf.toString('utf8'));
    if (type === 'image/png') {
      const { PNG } = require('pngjs');
      const png = PNG.sync.read(buf);
      return measureRgba(png.data, png.width, png.height);
    }
    if (type === 'image/jpeg') return { light: false, markShare: null, transparentShare: 0 };   // no alpha: never light
    return null;
  } catch { return null; }
}

module.exports = { measureLogo, measureRgba, measureSvg, LIGHT_LUMA, TRANSPARENT_SHARE, MARK_SHARE };
