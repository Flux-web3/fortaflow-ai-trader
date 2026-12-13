// Make emitted .d.ts files resolvable under Node's ESM rules ("moduleResolution": "nodenext"),
// which need explicit file extensions: rewrite each extensionless relative specifier to the
// file that exists (./x -> ./x.js, ./dir -> ./dir/index.js). Declarations only; no runtime code.
import { readdirSync, readFileSync, statSync, writeFileSync, existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const root = resolve(process.argv[2] ?? "dist/types");
const walk = (d) =>
  readdirSync(d).flatMap((n) => {
    const p = join(d, n);
    return statSync(p).isDirectory() ? walk(p) : p.endsWith(".d.ts") ? [p] : [];
  });
const re = /(from\s+|import\(\s*)(["'])(\.{1,2}\/[^"']*)\2/g;
let changed = 0;
for (const file of walk(root)) {
  const src = readFileSync(file, "utf8");
  const out = src.replace(re, (m, pre, q, spec) => {
    const base = resolve(dirname(file), spec.replace(/\.(ts|js)$/, ""));
    if (existsSync(`${base}.d.ts`)) return `${pre}${q}${spec.replace(/\.(ts|js)$/, "")}.js${q}`;
    if (existsSync(join(base, "index.d.ts")))
      return `${pre}${q}${spec.replace(/\/$/, "")}/index.js${q}`;
    return m;
  });
  if (out !== src) {
    writeFileSync(file, out);
    changed += 1;
  }
}
console.log(`fix-dts-specifiers: ${changed} declaration files updated`);
