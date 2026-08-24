/**
 * Palette verifier for the near-black retune.
 *
 * Two different measures, because they answer different questions and neither substitutes
 * for the other:
 *
 *   - WCAG contrast ratio, for text on a surface and for interactive component boundaries.
 *     Normative, but useless for comparing two dark surfaces: the +0.05 flare term
 *     compresses the near-black region so hard that #000000 vs #221f25 scores 1.29:1
 *     despite being obviously two different greys.
 *   - OKLab dL, for surface-against-surface separation, where lightness distance is what
 *     the eye actually reads.
 *
 * Run: node scripts/check-palette.mjs
 */

// --- oklch -> sRGB ------------------------------------------------------------------

const cbrt = (x) => Math.cbrt(x);

function oklchToSrgb(L, C, hDeg) {
  const h = (hDeg * Math.PI) / 180;
  const a = C * Math.cos(h);
  const b = C * Math.sin(h);

  const l_ = L + 0.3963377774 * a + 0.2158037573 * b;
  const m_ = L - 0.1055613458 * a - 0.0638541728 * b;
  const s_ = L - 0.0894841775 * a - 1.291485548 * b;

  const l = l_ * l_ * l_;
  const m = m_ * m_ * m_;
  const s = s_ * s_ * s_;

  const r = +4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s;
  const g = -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s;
  const bl = -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s;

  return [r, g, bl];
}

const encode = (c) => (c <= 0.0031308 ? 12.92 * c : 1.055 * Math.pow(c, 1 / 2.4) - 0.055);
const clamp = (x) => Math.min(1, Math.max(0, x));

function hex(L, C, h) {
  const [r, g, b] = oklchToSrgb(L, C, h).map((c) => Math.round(clamp(encode(c)) * 255));
  return "#" + [r, g, b].map((v) => v.toString(16).padStart(2, "0")).join("");
}

/** Relative luminance per WCAG 2.x, from linear-light sRGB. */
function luminance(L, C, h) {
  const lin = oklchToSrgb(L, C, h).map(clamp);
  return 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2];
}

function contrast(a, b) {
  const la = luminance(...a);
  const lb = luminance(...b);
  const [hi, lo] = la > lb ? [la, lb] : [lb, la];
  return (hi + 0.05) / (lo + 0.05);
}

// --- the proposed dark ramp ---------------------------------------------------------

const DARK = {
  background: [0.13, 0.008, 305],
  surfaceDim: [0.1, 0.008, 305],
  containerLowest: [0.105, 0.008, 305],
  containerLow: [0.165, 0.009, 305],
  container: [0.195, 0.009, 305],
  containerHigh: [0.235, 0.009, 305],
  containerHighest: [0.275, 0.009, 305],
  surfaceBright: [0.3, 0.008, 305],

  onSurface: [0.92, 0.007, 305],
  onSurfaceVariant: [0.78, 0.017, 305],
  outline: [0.6, 0.022, 305],
  outlineVariant: [0.3, 0.014, 305],
  input: [0.56, 0.016, 305],

  primary: [0.82, 0.1, 313],
  onPrimary: [0.28, 0.1, 313],
  success: [0.83, 0.156, 165],
  destructive: [0.79, 0.098, 20],
  warning: [0.83, 0.145, 82],
};

console.log("=== resolved hex ===");
for (const [name, v] of Object.entries(DARK)) {
  console.log(`  ${name.padEnd(18)} ${hex(...v)}`);
}

console.log("\n=== surface separation (OKLab dL; >=0.03 perceptible, >=0.05 comfortable) ===");
const steps = [
  ["canvas -> container-low", DARK.background, DARK.containerLow],
  ["canvas -> container", DARK.background, DARK.container],
  ["container-low -> container", DARK.containerLow, DARK.container],
  ["container -> container-high", DARK.container, DARK.containerHigh],
  ["container-high -> highest", DARK.containerHigh, DARK.containerHighest],
];
for (const [label, a, b] of steps) {
  const dL = Math.abs(a[0] - b[0]);
  console.log(`  ${label.padEnd(30)} dL ${dL.toFixed(3)}  ${dL >= 0.03 ? "ok" : "TOO CLOSE"}`);
}

console.log("\n=== text on surfaces (WCAG; body >=4.5, large >=3.0) ===");
const surfaces = [
  ["canvas", DARK.background],
  ["container-low", DARK.containerLow],
  ["container", DARK.container],
  ["container-high", DARK.containerHigh],
  ["container-highest", DARK.containerHighest],
];
const inks = [
  ["on-surface", DARK.onSurface, 4.5],
  ["on-surface-variant", DARK.onSurfaceVariant, 4.5],
  ["success", DARK.success, 4.5],
  ["destructive", DARK.destructive, 4.5],
  ["warning", DARK.warning, 4.5],
];
for (const [sName, s] of surfaces) {
  const parts = inks.map(([iName, ink, min]) => {
    const r = contrast(ink, s);
    return `${iName} ${r.toFixed(2)}${r >= min ? "" : " FAIL"}`;
  });
  console.log(`  ${sName.padEnd(18)} ${parts.join("  ")}`);
}

console.log("\n=== boundaries (WCAG SC 1.4.11 non-text >=3.0) ===");
// The floating tiers are included because a form field very often sits on one — a dialog is
// the commonest place to put an input, and --input is the SC 1.4.11 boundary that tells you
// a field is a field. An earlier --surface-dialog at 0.30 put it at 2.92:1.
surfaces.push(
  ["popover/raised", [0.235, 0.009, 305]],
  ["surface-dialog", [0.255, 0.009, 305]],
  ["sidebar", [0.105, 0.008, 305]],
);
for (const [sName, s] of surfaces) {
  const inp = contrast(DARK.input, s);
  const out = contrast(DARK.outline, s);
  const ov = contrast(DARK.outlineVariant, s);
  console.log(
    `  ${sName.padEnd(18)} input ${inp.toFixed(2)}${inp >= 3 ? "" : " FAIL"}   outline ${out.toFixed(2)}   outline-variant ${ov.toFixed(2)} (decorative)`,
  );
}

console.log("\n=== primary as a FILL, not as text ===");
console.log(`  on-primary on primary   ${contrast(DARK.onPrimary, DARK.primary).toFixed(2)}`);
console.log(
  `  primary vs container    ${contrast(DARK.primary, DARK.container).toFixed(2)}  (chart stroke / bar fill legibility)`,
);
