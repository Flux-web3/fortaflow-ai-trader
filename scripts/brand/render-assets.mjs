/**
 * Renders every raster brand asset in public/ from the vector source of truth.
 *
 *   public/icon-192.png            tile, rounded, transparent corners
 *   public/icon-512.png            tile, rounded, transparent corners
 *   public/icon-maskable-512.png   full-bleed field, mark inside the 80% safe zone
 *   public/apple-touch-icon.png    full-bleed 180px (iOS applies its own mask)
 *   public/favicon.ico             16/32/48 PNG-in-ICO, from the tile
 *   public/og-image.png            1200x630 social card
 *
 * The geometry and colours are read from public/icon.svg and public/logo.svg, which
 * mirror src/components/brand/FortaFlowLogo.tsx. Re-run after any brand change:
 *
 *   node scripts/brand/render-assets.mjs
 *
 * Needs Playwright's Chromium (pre-installed in CI images that run the E2E suite).
 */

import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const root = (p) => fileURLToPath(new URL(`../../${p}`, import.meta.url));
const iconSvg = readFileSync(root("public/icon.svg"), "utf8");
const logoSvg = readFileSync(root("public/logo.svg"), "utf8");

const SAIL = iconSvg.match(/<path d="(M55 0[^"]+)"/)[1];
const BOLT = iconSvg.match(/<path d="(M496 14[^"]+)"/)[1];
const FROM = "#0E2F86";
const TO = "#2A6CF0";

/** A full-bleed (square-cornered) tile with the glyph scaled to `scale` of the side. */
function squareTile(size, glyphFraction) {
  // The glyph box is 497x504; centre it with the same optical offset as icon.svg.
  const s = (512 * glyphFraction) / 504;
  const tx = (512 - 497 * s) / 2 - 4.6 * (glyphFraction / 0.629);
  const ty = (512 - 504 * s) / 2 - 0.3;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512" width="${size}" height="${size}">
  <defs><linearGradient id="g" gradientUnits="userSpaceOnUse" x1="0" y1="0" x2="512" y2="512">
  <stop offset="0" stop-color="${FROM}"/><stop offset="1" stop-color="${TO}"/></linearGradient></defs>
  <rect width="512" height="512" fill="url(#g)"/>
  <g transform="translate(${tx.toFixed(1)} ${ty.toFixed(1)}) scale(${s.toFixed(4)})" fill="#FFFFFF">
  <path d="${SAIL}"/><path d="${BOLT}"/></g></svg>`;
}

const sized = (svg, size) =>
  svg.replace(/width="\d+" height="\d+"/, `width="${size}" height="${size}"`);

const OG_HTML = `<!doctype html><html><head>
<link href="https://fonts.googleapis.com/css2?family=Hanken+Grotesk:wght@600;700&family=Inter:wght@400;500;600&family=JetBrains+Mono:wght@500&display=block" rel="stylesheet">
<style>
  * { margin: 0; box-sizing: border-box; }
  body { width: 1200px; height: 630px; background: #070a0f; color: #e5e8ed;
    font-family: Inter, system-ui, sans-serif; position: relative; overflow: hidden; }
  .grid { position: absolute; inset: 0;
    background-image: linear-gradient(#ffffff08 1px, transparent 1px), linear-gradient(90deg, #ffffff08 1px, transparent 1px);
    background-size: 48px 48px; mask-image: radial-gradient(ellipse at 80% 40%, #000 0%, transparent 70%); }
  .glow { position: absolute; width: 760px; height: 760px; right: -220px; top: -260px;
    background: radial-gradient(circle, #2a6cf033 0%, transparent 65%); }
  .wrap { position: absolute; inset: 72px 80px; display: flex; flex-direction: column; }
  .lockup { display: flex; align-items: center; gap: 18px; }
  .lockup svg { width: 56px; height: 57px; }
  .name { font-family: "Hanken Grotesk", sans-serif; font-weight: 700; font-size: 34px; letter-spacing: -0.02em; }
  h1 { margin-top: 64px; font-family: "Hanken Grotesk", sans-serif; font-weight: 700; font-size: 66px;
    line-height: 1.04; letter-spacing: -0.03em; max-width: 860px; }
  h1 span { color: #5ba8fc; }
  p { margin-top: 26px; font-size: 26px; line-height: 1.4; color: #b0b8c4; max-width: 820px; }
  .foot { margin-top: auto; display: flex; gap: 28px; font-family: "JetBrains Mono", monospace;
    font-size: 18px; color: #7a8493; letter-spacing: 0.02em; }
  .foot b { color: #b0b8c4; font-weight: 500; }
  .rule { position: absolute; left: 0; right: 0; bottom: 0; height: 6px;
    background: linear-gradient(90deg, ${FROM}, ${TO} 60%, #5ba8fc); }
</style></head><body>
<div class="grid"></div><div class="glow"></div>
<div class="wrap">
  <div class="lockup">${logoSvg.replace(/<title>[\s\S]*?-->/, "")}<span class="name">FortaFlow</span></div>
  <h1>Trading strategy research, <span>backed by evidence.</span></h1>
  <p>Define versioned rules, backtest them with transparent costs, stress-test the result and compare it with how you actually trade.</p>
  <div class="foot"><span><b>Crypto</b> &amp; <b>Forex</b></span><span>Not a broker</span><span>No order execution</span><span>Not financial advice</span></div>
</div>
<div class="rule"></div>
</body></html>`;

/** Pack PNG buffers into a PNG-in-ICO container (supported by every current browser). */
function ico(entries) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(entries.length, 4);
  const dir = Buffer.alloc(16 * entries.length);
  let offset = 6 + dir.length;
  entries.forEach(({ size, png }, i) => {
    const o = i * 16;
    dir.writeUInt8(size >= 256 ? 0 : size, o);
    dir.writeUInt8(size >= 256 ? 0 : size, o + 1);
    dir.writeUInt8(0, o + 2);
    dir.writeUInt8(0, o + 3);
    dir.writeUInt16LE(1, o + 4);
    dir.writeUInt16LE(32, o + 6);
    dir.writeUInt32LE(png.length, o + 8);
    dir.writeUInt32LE(offset, o + 12);
    offset += png.length;
  });
  return Buffer.concat([header, dir, ...entries.map((e) => e.png)]);
}

const browser = await chromium.launch();
const page = await browser.newPage({ deviceScaleFactor: 1 });

async function shoot(svg, size, { omitBackground = true } = {}) {
  await page.setViewportSize({ width: size, height: size });
  await page.setContent(`<html><body style="margin:0;background:transparent">${svg}</body></html>`);
  return page.screenshot({ omitBackground, clip: { x: 0, y: 0, width: size, height: size } });
}

const out = [];
const write = (path, buf) => {
  writeFileSync(root(path), buf);
  out.push(`${path} (${buf.length} bytes)`);
};

write("public/icon-192.png", await shoot(sized(iconSvg, 192), 192));
write("public/icon-512.png", await shoot(sized(iconSvg, 512), 512));
// Maskable: the platform crops to a circle/squircle inside the central 80%, so the
// glyph shrinks to fit the safe zone and the field runs to the edges.
write(
  "public/icon-maskable-512.png",
  await shoot(squareTile(512, 0.5), 512, { omitBackground: false }),
);
write(
  "public/apple-touch-icon.png",
  await shoot(squareTile(180, 0.629), 180, { omitBackground: false }),
);
const favs = [];
for (const size of [16, 32, 48]) favs.push({ size, png: await shoot(sized(iconSvg, size), size) });
write("public/favicon.ico", ico(favs));

await page.setViewportSize({ width: 1200, height: 630 });
await page.setContent(OG_HTML, { waitUntil: "networkidle" }).catch(() => {});
await page.evaluate(() => document.fonts.ready);
write(
  "public/og-image.png",
  await page.screenshot({ clip: { x: 0, y: 0, width: 1200, height: 630 } }),
);

await browser.close();
console.log(out.join("\n"));
