'use strict';
// Logos from an employer's own homepage (src/enrich/site-logo.js).
const test = require('node:test');
const assert = require('node:assert/strict');
const { siteLogo, logoCandidates, imageSize, usableImage } = require('../src/enrich/site-logo');

const png = (w, h, bytes = 4000) => { const b = Buffer.alloc(bytes); b.writeUInt32BE(0x89504e47, 0); b.writeUInt32BE(w, 16); b.writeUInt32BE(h, 20); return b; };

test('candidates: JSON-LD logo, then the largest touch icon, then a logo image, then big icons; og:image never', () => {
  const html = `<html><head>
    <meta property="og:image" content="/banner.jpg">
    <link rel="apple-touch-icon" sizes="120x120" href="/t120.png"><link rel="apple-touch-icon" sizes="180x180" href="/t180.png">
    <link rel="icon" sizes="32x32" href="/f32.png"><link rel="icon" type="image/svg+xml" href="/icon.svg">
    <script type="application/ld+json">{"@graph":[{"@type":"Organization","logo":{"@type":"ImageObject","url":"https://cdn.acme.com/logo.png"}}]}</script>
    </head><body><img class="partner-logo" src="/sponsor.png"><img class="site-logo" alt="Acme" src="/header-logo.svg"></body></html>`;
  assert.deepEqual(logoCandidates(html, 'https://acme.com/').map((c) => [c.source, c.url]), [
    ['jsonld', 'https://cdn.acme.com/logo.png'],
    ['apple-touch-icon', 'https://acme.com/t180.png'],
    ['apple-touch-icon', 'https://acme.com/t120.png'],
    ['img', 'https://acme.com/header-logo.svg'],
    ['icon', 'https://acme.com/icon.svg'],
  ]);
});

test('image checks: header sizes, too small, SVG, not an image', () => {
  assert.deepEqual(imageSize(png(180, 180)), { w: 180, h: 180 });
  assert.equal(usableImage('image/png', png(180, 180)), true);
  assert.equal(usableImage('image/png', png(32, 32)), false, 'favicon-sized');
  assert.equal(usableImage('image/svg+xml', Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg">${'<path d="M0 0"/>'.repeat(20)}</svg>`)), true);
  assert.equal(usableImage('text/html', Buffer.from('<html>'.repeat(100))), false);
});

test('siteLogo: first usable candidate wins; a redirect off the employer domain gives nothing', async () => {
  const pages = {
    'https://acme.com/': { url: 'https://www.acme.com/', type: 'text/html', body: '<link rel="apple-touch-icon" href="/tiny.png"><img class="logo" src="/logo.png">' },
    'https://www.acme.com/tiny.png': { type: 'image/png', body: png(16, 16) },
    'https://www.acme.com/logo.png': { type: 'image/png', body: png(240, 80) },
    'https://parked.com/': { url: 'https://domainsforsale.example/', type: 'text/html', body: '<img class="logo" src="/x.png">' },
  };
  const fetchImpl = async (u) => {
    const p = pages[u];
    if (!p) return new Response('', { status: 404 });
    const r = new Response(p.body, { headers: { 'content-type': p.type } });
    Object.defineProperty(r, 'url', { value: p.url || u });
    return r;
  };
  assert.deepEqual(await siteLogo('acme.com', { fetchImpl }), { url: 'https://www.acme.com/logo.png', source: 'img', homepage: 'https://www.acme.com/' });
  assert.equal(await siteLogo('parked.com', { fetchImpl }), null);
  assert.equal(await siteLogo('acme.com', { fetchImpl, isLight: () => true }), null, 'a white-on-transparent logo is skipped');
});

test('photos declared as logos are refused; wide wordmarks are kept', () => {
  const jpeg = (w, h) => { const b = Buffer.alloc(5000); b[0] = 0xff; b[1] = 0xd8; b[2] = 0xff; b[3] = 0xc0; b.writeUInt16BE(17, 4); b[6] = 8; b.writeUInt16BE(h, 7); b.writeUInt16BE(w, 9); return b; };
  assert.deepEqual(imageSize(jpeg(1200, 630)), { w: 1200, h: 630 });
  assert.equal(usableImage('image/jpeg', jpeg(1200, 630)), false, 'Scania truck photo');
  assert.equal(usableImage('image/jpeg', jpeg(300, 120)), true, 'a small JPEG logo');
  assert.equal(usableImage('image/png', png(1509, 398)), true, 'a wide PNG wordmark');
  assert.equal(usableImage('image/png', png(1000, 1000)), false, 'a huge square picture');
});

test('vendor-hosted and white-named logos are skipped', async () => {
  const pages = {
    'https://spesia.fi/': { type: 'text/html', body: '<script type="application/ld+json">{"@type":"Organization","logo":"https://ats.talentadore.com/static/images/TalentAdore-logo.svg"}</script>'
      + '<link rel="apple-touch-icon" href="/img/apple-touch-icon-white.png"><img class="site-logo" src="/touch.png">' },
    'https://spesia.fi/touch.png': { type: 'image/png', body: png(180, 180) },
  };
  const fetchImpl = async (u) => {
    const p = pages[u];
    if (!p) return new Response('', { status: 404 });
    const r = new Response(p.body, { headers: { 'content-type': p.type } });
    Object.defineProperty(r, 'url', { value: u });
    return r;
  };
  assert.deepEqual(await siteLogo('spesia.fi', { fetchImpl }), { url: 'https://spesia.fi/touch.png', source: 'img', homepage: 'https://spesia.fi/' },
    'the vendor logo (JSON-LD) and the white touch icon are passed over');
});
