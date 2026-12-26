'use strict';
/**
 * An employer's logo from its own website's homepage, for employers we know the website of
 * (employers.domain) but show no logo for: 12,664 employers / 296,869 visible jobs on 2026-12-10.
 *
 * Candidates, best first:
 *   1. schema.org Organization "logo" in JSON-LD (the site's own declaration of its logo);
 *   2. <link rel="apple-touch-icon"> (square, made for tiles), largest declared size first;
 *   3. an <img> whose class / id / alt / src says "logo";
 *   4. <link rel="icon"> declared 96px or larger, or an SVG icon.
 * og:image is not used: it is usually a marketing banner, not the logo.
 *
 * Each candidate is fetched and kept only if it is really an image of a usable size; raster
 * images must be at least MIN_SIDE pixels (read from the PNG / JPEG / GIF / WebP header). The
 * homepage must stay on the employer's own registrable domain: a redirect elsewhere (a parked
 * domain, a parent company) is not this employer's logo.
 */
const { registrable } = require('./board-page');
const { isPlatformHost } = require('../utils/employer-key');

// A logo hosted by a job platform or recruiting vendor is the vendor's, not the employer's: sites
// embed their ATS widget (TalentAdore, Jobilla, Recman, Teamtailor; 2026-12-10 dry run). Website
// builders and CDNs (Webflow, Wix, Squarespace, CloudFront...) are fine: the employer's own upload.
const VENDOR_HOST = /(?:^|\.)(?:talentadore\.com|jobilla\.\w+|recman\.(?:io|no)|teamtailor(?:-cdn)?\.com|recruitee(?:cdn)?\.com|successfactors\.\w+|sapsf\.\w+|workable\.com|personio\.\w+|smartrecruiters\.com|greenhouse\.io|lever\.co|icims\.com|bamboohr\.com|jobvite\.com|breezy\.hr|applytojob\.com|myworkdayjobs\.com|paylocity\.com|ultipro\.com|ukg\.net|indeed\.com|glassdoor\.\w+|linkedin\.com)$/i;
// A logo made for dark backgrounds, by its file name; invisible on a white tile (MinterEllison's
// minterellison-whitelogo.svg passed the colour check because its colours sit in a stylesheet).
const LIGHT_NAME = /white|negative|reverse[ds]?\b|inverse|knockout|[-_]wht[-_.]/i;

const MIN_SIDE = 48;
const MAX_BYTES = 2 * 1024 * 1024;
const UA = 'Mozilla/5.0 (compatible; job-board-logo-check/1.0)';

const attr = (tag, name) => {
  const m = tag.match(new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i'));
  return m ? (m[1] ?? m[2] ?? m[3]) : null;
};
const absolute = (src, base) => {
  if (!src || /^data:/i.test(src)) return null;
  try { const u = new URL(src.trim().replace(/&amp;/g, '&'), base); return /^https?:$/.test(u.protocol) ? u.href : null; } catch { return null; }
};
const sizeOf = (s) => Math.max(0, ...String(s || '').split(/\s+/).map((x) => Number(x.split(/x/i)[0]) || 0));

/** Candidate logo URLs from a homepage, best first, each { url, source }. */
function logoCandidates(html, base) {
  const out = [];
  const push = (url, source) => { const u = absolute(url, base); if (u && !out.some((c) => c.url === u)) out.push({ url: u, source }); };
  // 1. JSON-LD Organization logo
  for (const m of html.matchAll(/<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
    let ld; try { ld = JSON.parse(m[1]); } catch { continue; }
    const nodes = [].concat(ld, ld?.['@graph'] || []).flat();
    for (const n of nodes) {
      const t = [].concat(n?.['@type'] || []);
      if (!t.some((x) => /Organization|Corporation|Company|LocalBusiness|NGO|EducationalOrganization|GovernmentOrganization|Hospital/i.test(x))) continue;
      const logo = n.logo?.url || n.logo?.contentUrl || (typeof n.logo === 'string' ? n.logo : null);
      if (logo) push(logo, 'jsonld');
    }
  }
  const links = [...html.matchAll(/<link\b[^>]*>/gi)].map((m) => m[0]);
  // 2. apple-touch-icon, largest first
  links.filter((l) => /rel=["']?[^"'>]*apple-touch-icon/i.test(l))
    .sort((a, b) => sizeOf(attr(b, 'sizes')) - sizeOf(attr(a, 'sizes')))
    .forEach((l) => push(attr(l, 'href'), 'apple-touch-icon'));
  // 3. an <img> that says it is the logo
  for (const m of html.matchAll(/<img\b[^>]*>/gi)) {
    const tag = m[0];
    const hint = [attr(tag, 'class'), attr(tag, 'id'), attr(tag, 'alt'), attr(tag, 'src')].join(' ');
    if (/logo/i.test(hint) && !/sponsor|partner|award|badge|certif|client|footer-logo|payment/i.test(hint)) {
      push(attr(tag, 'src') || attr(tag, 'data-src'), 'img');
      if (out.filter((c) => c.source === 'img').length >= 2) break;
    }
  }
  // 4. big or vector site icons
  links.filter((l) => /rel=["']?(?:shortcut )?icon/i.test(l))
    .filter((l) => sizeOf(attr(l, 'sizes')) >= 96 || /svg/i.test(attr(l, 'type') || '') || /\.svg(\?|$)/i.test(attr(l, 'href') || ''))
    .forEach((l) => push(attr(l, 'href'), 'icon'));
  return out;
}

/** Width and height from a PNG, JPEG, GIF or WebP header; null when unknown (e.g. SVG). */
function imageSize(buf) {
  if (buf.length > 24 && buf.readUInt32BE(0) === 0x89504e47) return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20) };
  if (buf.length > 10 && buf.toString('ascii', 0, 3) === 'GIF') return { w: buf.readUInt16LE(6), h: buf.readUInt16LE(8) };
  if (buf.length > 30 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') {
    const kind = buf.toString('ascii', 12, 16);
    if (kind === 'VP8X') return { w: 1 + buf.readUIntLE(24, 3), h: 1 + buf.readUIntLE(27, 3) };
    if (kind === 'VP8 ') return { w: buf.readUInt16LE(26) & 0x3fff, h: buf.readUInt16LE(28) & 0x3fff };
    if (kind === 'VP8L') { const b = buf.readUInt32LE(21); return { w: 1 + (b & 0x3fff), h: 1 + ((b >> 14) & 0x3fff) }; }
  }
  if (buf.length > 4 && buf[0] === 0xff && buf[1] === 0xd8) {
    let i = 2;
    while (i + 9 < buf.length) {
      if (buf[i] !== 0xff) { i++; continue; }
      const marker = buf[i + 1];
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) return { w: buf.readUInt16BE(i + 7), h: buf.readUInt16BE(i + 5) };
      i += 2 + buf.readUInt16BE(i + 2);
    }
  }
  return null;
}

/** Is this fetched resource a usable logo image? */
function usableImage(contentType, buf) {
  const ct = String(contentType || '').toLowerCase();
  if (!buf || buf.length < 200 || buf.length > MAX_BYTES) return false;
  if (ct.includes('svg') || /^\s*(<\?xml[^>]*>\s*)?<svg\b/i.test(buf.subarray(0, 512).toString('utf8'))) return true;
  if (!ct.startsWith('image/') && !imageSize(buf)) return false;
  const s = imageSize(buf);
  if (!s) return ct.includes('icon') ? false : buf.length >= 1500; // unknown raster format: keep if not tiny
  if (Math.min(s.w, s.h) < MIN_SIDE) return false;
  // A photo, not a logo: Scania's JSON-LD "logo" is a 1200x630 truck JPEG (2026-12-10). Wide
  // wordmarks stay (a 1509x398 PNG is a logo); a JPEG 400+ px on its short side, or anything 900+
  // px both ways, is a picture.
  const jpeg = buf[0] === 0xff && buf[1] === 0xd8;
  if ((jpeg && Math.min(s.w, s.h) >= 400) || Math.min(s.w, s.h) >= 900) return false;
  return true;
}

async function fetchBuf(url, fetchImpl, timeoutMs = 10000) {
  const res = await fetchImpl(url, { redirect: 'follow', headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) return null;
  const len = Number(res.headers.get('content-length') || 0);
  if (len > MAX_BYTES) return null;
  return { url: res.url || url, type: res.headers.get('content-type'), buf: Buffer.from(await res.arrayBuffer()) };
}

/**
 * The logo for a website domain, or null. { url, source, homepage }.
 * isLight(buf, type) -> true to skip a white-on-transparent logo (src/enrich/logo-light.js), optional.
 */
async function siteLogo(domain, { fetchImpl = globalThis.fetch, isLight = null } = {}) {
  for (const home of [`https://${domain}/`, `https://www.${domain}/`]) {
    let page;
    try { page = await fetchBuf(home, fetchImpl); } catch { continue; }
    if (!page || !/html/i.test(page.type || '')) continue;
    let finalHost; try { finalHost = new URL(page.url).hostname; } catch { continue; }
    if (registrable(finalHost) !== registrable(domain)) return null; // left the employer's domain
    for (const c of logoCandidates(page.buf.toString('utf8').slice(0, 1500000), page.url)) {
      let host; try { host = new URL(c.url).hostname.toLowerCase(); } catch { continue; }
      if (VENDOR_HOST.test(host) || isPlatformHost(host)) continue;
      if (LIGHT_NAME.test(new URL(c.url).pathname)) continue;
      let img;
      try { img = await fetchBuf(c.url, fetchImpl); } catch { continue; }
      if (!img || !usableImage(img.type, img.buf)) continue;
      if (isLight && isLight(img.buf, img.type)) continue;
      return { url: c.url, source: c.source, homepage: page.url };
    }
    return null;
  }
  return null;
}

module.exports = { siteLogo, logoCandidates, imageSize, usableImage, MIN_SIDE };
