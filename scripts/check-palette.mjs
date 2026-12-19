/**
 * Palette verifier for the FortaFlow Blue colour system.
 *
 * Reads the token values straight out of src/styles.css — both the dark (`:root, .dark`)
 * and the light (`.light`) block — so this script can never drift from the stylesheet it
 * is checking. Exits non-zero when any requirement fails.
 *
 * Two different measures, because they answer different questions:
 *
 *   - WCAG contrast ratio, for text on a surface and for interactive component boundaries.
 *     Normative, but useless for comparing two dark surfaces: the +0.05 flare term
 *     compresses the near-black region so hard that two plainly different greys score ~1.3.
 *   - OKLab dL, for surface-against-surface separation, where lightness distance is what
 *     the eye actually reads.
 *
 * Run: node scripts/check-palette.mjs
 */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

// Comments stripped first: prose such as "Above --card: a popover…" would otherwise parse
// as a declaration.
const css = readFileSync(
  fileURLToPath(new URL("../src/styles.css", import.meta.url)),
  "utf8",
).replace(/\/\*[\s\S]*?\*\//g, "");

// --- token extraction --------------------------------------------------------------

function block(selectorStart) {
  const start = css.indexOf(selectorStart);
  if (start < 0) throw new Error(`block not found: ${selectorStart}`);
  const open = css.indexOf("{", start);
  const close = css.indexOf("\n}", open);
  return css.slice(open + 1, close);
}

function parse(body, inherit = {}) {
  const out = { ...inherit };
  const raw = {};
  for (const m of body.matchAll(/--([a-z0-9-]+):\s*([^;]+);/g)) raw[m[1]] = m[2].trim();
  const resolve = (v, depth = 0) => {
    const ok = v.match(/^oklch\(([\d.]+)\s+([\d.]+)\s+([\d.]+)/);
    if (ok) return [Number(ok[1]), Number(ok[2]), Number(ok[3])];
    const ref = v.match(/^var\(--([a-z0-9-]+)\)$/);
    if (ref && depth < 5) {
      const target = raw[ref[1]];
      return target ? resolve(target, depth + 1) : out[ref[1]];
    }
    return undefined;
  };
  for (const [k, v] of Object.entries(raw)) {
    const r = resolve(v);
    if (r) out[k] = r;
  }
  return out;
}

const DARK = parse(block(":root,\n.dark"));
const LIGHT = parse(block(".light {"));

// --- oklch -> sRGB -----------------------------------------------------------------

function oklchToLinear(L, C, hDeg) {
  const h = (hDeg * Math.PI) / 180;
  const a = C * Math.cos(h);
  const b = C * Math.sin(h);
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
  return [
    +4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
  ];
}

const encode = (c) => (c <= 0.0031308 ? 12.92 * c : 1.055 * Math.pow(c, 1 / 2.4) - 0.055);
const clamp = (x) => Math.min(1, Math.max(0, x));

function hex(v) {
  return (
    "#" +
    oklchToLinear(...v)
      .map((c) => Math.round(clamp(encode(c)) * 255))
      .map((n) => n.toString(16).padStart(2, "0"))
      .join("")
  );
}

function inGamut(v) {
  return oklchToLinear(...v).every((c) => c >= -0.001 && c <= 1.001);
}

function luminance(v) {
  const lin = oklchToLinear(...v).map(clamp);
  return 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2];
}

function contrast(a, b) {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

// --- checks ------------------------------------------------------------------------

let failures = 0;
function check(label, value, min, unit = ":1") {
  const ok = value >= min - 1e-9;
  if (!ok) failures += 1;
  console.log(`  ${label.padEnd(48)} ${value.toFixed(2)}${unit}  ${ok ? "ok" : `FAIL (< ${min})`}`);
}

function run(name, T, { dark }) {
  console.log(`\n================ ${name} ================`);

  console.log("\n--- gamut ---");
  for (const [k, v] of Object.entries(T)) {
    if (!inGamut(v)) {
      failures += 1;
      console.log(`  ${k} ${JSON.stringify(v)} OUT OF sRGB GAMUT`);
    }
  }
  console.log("  (all tokens checked)");

  const surfaces = [
    ["canvas", T.background],
    ["container-low", T["surface-container-low"]],
    ["container", T["surface-container"]],
    ["container-high", T["surface-container-high"]],
    ["popover", T.popover],
    ["dialog", T["surface-dialog"]],
    ["sidebar", T.sidebar],
  ];

  if (dark) {
    console.log("\n--- surface separation (OKLab dL >= 0.03) ---");
    const ramp = [
      ["sidebar -> canvas", T.sidebar, T.background],
      ["canvas -> container-low", T.background, T["surface-container-low"]],
      ["container-low -> container", T["surface-container-low"], T["surface-container"]],
      ["container -> container-high", T["surface-container"], T["surface-container-high"]],
      ["container-high -> highest", T["surface-container-high"], T["surface-container-highest"]],
    ];
    for (const [label, a, b] of ramp) check(label, Math.abs(a[0] - b[0]), 0.03, " dL");
  } else {
    console.log("\n--- surface separation (OKLab dL >= 0.02 in light) ---");
    check("canvas -> card", Math.abs(T.background[0] - T.card[0]), 0.02, " dL");
    check(
      "canvas -> container-high",
      Math.abs(T.background[0] - T["surface-container-high"][0]),
      0.02,
      " dL",
    );
  }

  console.log("\n--- text on surfaces (WCAG >= 4.5) ---");
  const inks = ["on-surface", "on-surface-variant", "muted-foreground", "primary"];
  const semantic = ["success", "destructive", "warning"];
  for (const [sName, s] of surfaces) {
    for (const ink of [...inks, ...semantic]) check(`${ink} on ${sName}`, contrast(T[ink], s), 4.5);
  }

  console.log("\n--- fills carrying text (WCAG >= 4.5) ---");
  check("on-primary on primary", contrast(T["on-primary"], T.primary), 4.5);
  check(
    "on-primary-container on primary-container (buttons)",
    contrast(T["on-primary-container"], T["primary-container"]),
    4.5,
  );
  check(
    "destructive-foreground on destructive",
    contrast(T["destructive-foreground"], T.destructive),
    4.5,
  );

  console.log("\n--- non-text boundaries (WCAG SC 1.4.11 >= 3.0) ---");
  for (const [sName, s] of surfaces) {
    check(`input on ${sName}`, contrast(T.input, s), 3);
    check(`ring on ${sName}`, contrast(T.ring, s), 3);
    check(`chart-1 on ${sName}`, contrast(T["chart-1"], s), 3);
  }
  check("button fill vs canvas", contrast(T["primary-container"], T.background), dark ? 2 : 3);

  console.log("\n--- resolved hex (reference) ---");
  for (const k of [
    "background",
    "surface-container",
    "on-surface",
    "on-surface-variant",
    "primary",
    "primary-container",
    "success",
    "destructive",
    "chart-5",
  ]) {
    console.log(`  ${k.padEnd(22)} ${hex(T[k])}`);
  }
}

run("DARK", DARK, { dark: true });
run("LIGHT", LIGHT, { dark: false });

console.log(
  failures === 0 ? "\nAll palette checks passed." : `\n${failures} palette check(s) failed.`,
);
process.exit(failures === 0 ? 0 : 1);
