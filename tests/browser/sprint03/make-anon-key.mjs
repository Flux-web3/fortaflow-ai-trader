// Writes anon.key: an HS256 JWT with role "anon", signed with the LOCAL stack secret in
// stack.mjs / postgrest.conf. Not a Supabase key; valid only against this local stack.
import crypto from "node:crypto";
import { writeFileSync } from "node:fs";
const SECRET = "local-acceptance-jwt-secret-not-a-real-secret-0123456789";
const b = (x) => Buffer.from(x).toString("base64url");
const head = b(JSON.stringify({ alg: "HS256", typ: "JWT" }));
const body = b(
  JSON.stringify({ role: "anon", iss: "local-acceptance", iat: 1700000000, exp: 2000000000 }),
);
const sig = crypto.createHmac("sha256", SECRET).update(`${head}.${body}`).digest("base64url");
writeFileSync(new URL("./anon.key", import.meta.url), `${head}.${body}.${sig}\n`);
console.log("anon.key written");
