/**
 * Who can touch an object in the `journal-images` bucket, asked of the real Storage API.
 *
 * WHY THIS IS NOT ANOTHER SQL SUITE
 * `tests/sql/rls.sql` proves the four `storage.objects` policies from migration 0015 §6
 * say the right thing to Postgres. That is not the same as proving the Storage API
 * enforces them: the API decides which role it connects as, whether `upsert` becomes an
 * UPDATE, how `move` is checked on both ends and what a delete of an invisible object
 * returns. Only a request through `storage.from("journal-images")` answers those, so
 * that is all this file uses.
 *
 * WHEN IT RUNS
 * Only when all three of STAGING_SUPABASE_URL, STAGING_SUPABASE_ANON_KEY and
 * STAGING_SERVICE_ROLE_KEY are set; otherwise the suite is skipped, so the default
 * `bun test` stays offline. Setting only some of them is an error rather than a skip, so
 * a misnamed CI secret cannot turn the suite into a silent pass. Any value pointing at the
 * PRODUCTION project stops the file before a client is created (see
 * `scripts/qa/lib/staging-guard.mjs`).
 *
 * STAGING_SERVICE_ROLE_KEY must only ever be the STAGING project's key, supplied from the
 * shell or a CI secret. It must never be added to Vercel or to this repository: it
 * bypasses every RLS policy in the project.
 *
 * FIXTURES
 * Two synthetic users, `qa+<runId>-alice@example.test` and `...-bob@...` (a reserved,
 * undeliverable domain), with random passwords that are never printed, created through
 * the Admin API with `email_confirm: true` so no mail is sent. Every object key carries
 * `qa-<runId>`. afterAll removes only registered fixtures that still carry the run id, then
 * deletes the two users, then asserts nothing tagged with the run id is left.
 *
 * Partial setup failure: a user is registered as a fixture the moment the Admin API
 * returns it, before sign-in is attempted, and objects are registered before they are
 * uploaded. So if Bob's creation or either sign-in fails, afterAll still removes Alice
 * and anything already uploaded, and the run fails with "Cleanup incomplete" rather than
 * passing quietly if anything is left. The one gap: an Admin API call that times out
 * after creating a user returns no id to register; such a user is still identifiable by
 * its `qa+<runId>-` address on the undeliverable domain and can be removed by that tag.
 *
 * OWNERSHIP
 * Every check here asserts behaviour (who can read, overwrite, move or delete), never the
 * object's ownership column: the Storage API does not return one (`list()` omits it and
 * storage-js marks `owner` deprecated). The policies decide ownership by the first folder
 * of the key, `<uid>/…`, which is what these tests exercise. Where ownership must be read
 * from the database, for example in hosted post-run verification, use
 * `storage.objects.owner_id`; the deprecated `owner` column is not the forward-looking
 * source.
 *
 * Run: see docs/operations/staging-first-migrations.md, "Storage ownership test".
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { deflateSync } from "node:zlib";
import {
  assertNotProductionSupabase,
  createFixtureRegistry,
  isSyntheticEmailFor,
  newRunId,
  randomPassword,
  redact,
  syntheticEmail,
} from "../../scripts/qa/lib/staging-guard.mjs";

const env = {
  url: process.env["STAGING_SUPABASE_URL"] ?? "",
  anon: process.env["STAGING_SUPABASE_ANON_KEY"] ?? "",
  service: process.env["STAGING_SERVICE_ROLE_KEY"] ?? "",
};

// Before anything else, and at module load: a production target fails the file outright.
assertNotProductionSupabase({
  url: env.url,
  keys: {
    STAGING_SUPABASE_ANON_KEY: env.anon,
    STAGING_SERVICE_ROLE_KEY: env.service,
  },
});

const provided = [env.url, env.anon, env.service].filter(Boolean).length;
if (provided > 0 && provided < 3) {
  throw new Error(
    "storage-ownership: set all of STAGING_SUPABASE_URL, STAGING_SUPABASE_ANON_KEY and " +
      "STAGING_SERVICE_ROLE_KEY, or none of them.",
  );
}
const configured = provided === 3;

const BUCKET = "journal-images";
const NETWORK_TIMEOUT = 60_000;

// ---------------------------------------------------------------------------- PNG

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = (CRC_TABLE[(crc ^ byte) & 0xff] ?? 0) ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Uint8Array): Buffer {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, "ascii");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0);
  return Buffer.concat([head, data, crc]);
}

/** A real, decodable 1x1 RGB PNG of the given colour, built in memory. */
function tinyPng(red: number, green: number, blue: number): Uint8Array<ArrayBuffer> {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(1, 0);
  header.writeUInt32BE(1, 4);
  header[8] = 8; // bit depth
  header[9] = 2; // colour type: truecolour
  const pixels = deflateSync(Buffer.from([0, red, green, blue]));
  return Uint8Array.from(
    Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      chunk("IHDR", header),
      chunk("IDAT", pixels),
      chunk("IEND", new Uint8Array(0)),
    ]),
  );
}

// ---------------------------------------------------------------- observations

interface Observation {
  actor: string;
  action: string;
  error: { message: string; status?: unknown } | null;
  data: unknown;
}

const observations: Observation[] = [];

function describeError(error: unknown): Observation["error"] {
  if (!error) return null;
  const record = error as { message?: unknown; statusCode?: unknown; status?: unknown };
  return {
    message: redact(record.message ?? String(error)),
    status: record.statusCode ?? record.status,
  };
}

/** Record exactly what the API returned, without signed URLs or tokens. */
function observe<T extends { data: unknown; error: unknown }>(
  actor: string,
  action: string,
  result: T,
): T {
  let data: unknown = result.data;
  if (data instanceof Blob) data = { blobBytes: data.size, type: data.type };
  else if (data && typeof data === "object" && "signedUrl" in data)
    data = { signedUrl: "[redacted]" };
  observations.push({
    actor,
    action,
    error: describeError(result.error),
    data: JSON.parse(redact(JSON.stringify(data ?? null))),
  });
  return result;
}

// --------------------------------------------------------------------- clients

const sessionless = { auth: { persistSession: false, autoRefreshToken: false } } as const;

interface Tenant {
  id: string;
  email: string;
  client: SupabaseClient;
}

async function bytesOf(blob: Blob): Promise<Uint8Array> {
  return new Uint8Array(await blob.arrayBuffer());
}

describe.skipIf(!configured)("journal-images ownership through the Storage API (staging)", () => {
  const runId = newRunId();
  const fixtures = createFixtureRegistry(runId);
  const admin = configured ? createClient(env.url, env.service, sessionless) : (null as never);
  const alicePixel = tinyPng(20, 160, 90);
  const bobPixel = tinyPng(200, 30, 30);

  let alice: Tenant;
  let bob: Tenant;
  /** App convention, `{uid}/{uuid}.{ext}`, with the run tag in the file name. */
  let aliceFlat: string;
  /** The `{uid}/{entry}/{file}` shape, with the run tag as the middle segment. */
  let aliceNested: string;
  let bobOwn: string;

  async function createTenant(label: string): Promise<Tenant> {
    const email = syntheticEmail(runId, label);
    const password = randomPassword();
    const created = await admin.auth.admin.createUser({ email, password, email_confirm: true });
    if (created.error || !created.data.user) {
      throw new Error(`Could not create the ${label} test user: ${redact(created.error?.message)}`);
    }
    fixtures.add("user", created.data.user.id, { email });
    const client = createClient(env.url, env.anon, sessionless);
    const signedIn = await client.auth.signInWithPassword({ email, password });
    if (signedIn.error) {
      throw new Error(
        `Could not sign the ${label} test user in: ${redact(signedIn.error.message)}`,
      );
    }
    return { id: created.data.user.id, email, client };
  }

  function track(path: string) {
    fixtures.add("object", path);
    return path;
  }

  async function adminExists(path: string): Promise<boolean> {
    const slash = path.lastIndexOf("/");
    const { data, error } = await admin.storage
      .from(BUCKET)
      .list(path.slice(0, slash), { search: path.slice(slash + 1), limit: 100 });
    if (error) throw new Error(`Admin list failed: ${redact(error.message)}`);
    return (data ?? []).some((entry) => entry.name === path.slice(slash + 1));
  }

  beforeAll(async () => {
    alice = await createTenant("alice");
    bob = await createTenant("bob");
    aliceFlat = track(`${alice.id}/${fixtures.tag}-${crypto.randomUUID()}.png`);
    aliceNested = track(`${alice.id}/${fixtures.tag}/${crypto.randomUUID()}.png`);
    bobOwn = track(`${bob.id}/${fixtures.tag}-${crypto.randomUUID()}.png`);
  }, NETWORK_TIMEOUT);

  afterAll(async () => {
    const problems: string[] = [];
    // Objects first: owners' prefixes, and only keys carrying this run's tag.
    const paths = fixtures.of("object").map((entry) => entry.id);
    const ours = paths.filter((path) => fixtures.owns(path));
    const foreign = paths.filter((path) => !fixtures.owns(path));
    if (foreign.length) problems.push(`refused to delete ${foreign.length} untagged path(s)`);
    if (admin && ours.length) {
      const removed = await admin.storage.from(BUCKET).remove(ours);
      if (removed.error) problems.push(`object cleanup: ${redact(removed.error.message)}`);
    }
    // Users last, and only after re-reading that each is still this run's synthetic user.
    for (const entry of fixtures.of("user")) {
      const found = await admin.auth.admin.getUserById(entry.id);
      if (!isSyntheticEmailFor(runId, found.data.user?.email)) {
        problems.push(`refused to delete user ${entry.id}: not this run's fixture`);
        continue;
      }
      const deleted = await admin.auth.admin.deleteUser(entry.id);
      if (deleted.error) problems.push(`user cleanup: ${redact(deleted.error.message)}`);
    }
    // Nothing tagged with this run may remain.
    for (const path of ours) {
      if (await adminExists(path)) problems.push(`object still present after cleanup`);
    }

    console.log(
      `\nstorage-ownership observations (run ${runId}):\n` + JSON.stringify(observations, null, 2),
    );
    if (problems.length) throw new Error(`Cleanup incomplete: ${problems.join("; ")}`);
  }, NETWORK_TIMEOUT);

  test(
    "Alice uploads PNGs under her own prefix",
    async () => {
      for (const path of [aliceFlat, aliceNested]) {
        const result = observe(
          "alice",
          "upload own prefix",
          await alice.client.storage
            .from(BUCKET)
            .upload(path, alicePixel, { contentType: "image/png", upsert: false }),
        );
        expect(result.error).toBeNull();
        expect(result.data?.path).toBe(path);
      }
    },
    NETWORK_TIMEOUT,
  );

  test(
    "Alice reads her object back: download and a working signed URL",
    async () => {
      const downloaded = observe(
        "alice",
        "download own",
        await alice.client.storage.from(BUCKET).download(aliceFlat),
      );
      expect(downloaded.error).toBeNull();
      expect(await bytesOf(downloaded.data as Blob)).toEqual(alicePixel);

      const signed = observe(
        "alice",
        "createSignedUrl own",
        await alice.client.storage.from(BUCKET).createSignedUrl(aliceFlat, 60),
      );
      expect(signed.error).toBeNull();
      const response = await fetch(signed.data!.signedUrl);
      expect(response.status).toBe(200);
      expect(new Uint8Array(await response.arrayBuffer())).toEqual(alicePixel);
    },
    NETWORK_TIMEOUT,
  );

  test(
    "the bucket enforces its MIME list and 5 MB limit on the owner too",
    async () => {
      const text = track(`${alice.id}/${fixtures.tag}-not-an-image.txt`);
      const svg = track(`${alice.id}/${fixtures.tag}-script.svg`);
      const huge = track(`${alice.id}/${fixtures.tag}-too-big.png`);
      const storage = alice.client.storage.from(BUCKET);

      const asText = observe(
        "alice",
        "upload text/plain",
        await storage.upload(text, new TextEncoder().encode("not an image"), {
          contentType: "text/plain",
        }),
      );
      expect(asText.error).not.toBeNull();

      const asSvg = observe(
        "alice",
        "upload image/svg+xml",
        await storage.upload(
          svg,
          new TextEncoder().encode("<svg xmlns='http://www.w3.org/2000/svg'/>"),
          {
            contentType: "image/svg+xml",
          },
        ),
      );
      expect(asSvg.error).not.toBeNull();

      const oversized = new Uint8Array(5 * 1024 * 1024 + 1);
      oversized.set(alicePixel);
      const asHuge = observe(
        "alice",
        "upload 5 MiB + 1 byte",
        await storage.upload(huge, oversized, { contentType: "image/png" }),
      );
      expect(asHuge.error).not.toBeNull();
    },
    NETWORK_TIMEOUT,
  );

  test(
    "Bob cannot read Alice's object",
    async () => {
      const storage = bob.client.storage.from(BUCKET);
      const downloaded = observe("bob", "download alice", await storage.download(aliceFlat));
      expect(downloaded.data).toBeNull();
      expect(downloaded.error).not.toBeNull();

      const signed = observe(
        "bob",
        "createSignedUrl alice",
        await storage.createSignedUrl(aliceFlat, 60),
      );
      expect(signed.data).toBeNull();
      expect(signed.error).not.toBeNull();

      const listed = observe("bob", "list alice prefix", await storage.list(alice.id));
      expect(listed.data ?? []).toEqual([]);
    },
    NETWORK_TIMEOUT,
  );

  test(
    "Bob cannot overwrite Alice's object (upsert or update)",
    async () => {
      const storage = bob.client.storage.from(BUCKET);
      const upserted = observe(
        "bob",
        "upload upsert onto alice",
        await storage.upload(aliceFlat, bobPixel, { contentType: "image/png", upsert: true }),
      );
      expect(upserted.error).not.toBeNull();

      const updated = observe(
        "bob",
        "update alice",
        await storage.update(aliceFlat, bobPixel, { contentType: "image/png" }),
      );
      expect(updated.error).not.toBeNull();

      const check = await alice.client.storage.from(BUCKET).download(aliceFlat);
      expect(check.error).toBeNull();
      expect(await bytesOf(check.data as Blob)).toEqual(alicePixel);
    },
    NETWORK_TIMEOUT,
  );

  test(
    "Bob cannot move an object out of, or into, Alice's prefix",
    async () => {
      const storage = bob.client.storage.from(BUCKET);
      const stolen = track(`${bob.id}/${fixtures.tag}-stolen.png`);
      const outOf = observe(
        "bob",
        "move alice -> bob prefix",
        await storage.move(aliceFlat, stolen),
      );
      expect(outOf.error).not.toBeNull();
      expect(await adminExists(aliceFlat)).toBe(true);
      expect(await adminExists(stolen)).toBe(false);

      const own = observe(
        "bob",
        "upload own prefix",
        await storage.upload(bobOwn, bobPixel, { contentType: "image/png" }),
      );
      expect(own.error).toBeNull();
      const planted = track(`${alice.id}/${fixtures.tag}-planted.png`);
      const into = observe("bob", "move bob -> alice prefix", await storage.move(bobOwn, planted));
      expect(into.error).not.toBeNull();
      expect(await adminExists(bobOwn)).toBe(true);
      expect(await adminExists(planted)).toBe(false);
    },
    NETWORK_TIMEOUT,
  );

  test(
    "Bob cannot delete Alice's object, whatever the response says",
    async () => {
      // Supabase can answer a delete of an RLS-invisible object with success and an
      // empty list, so the response alone proves nothing: the object must still exist.
      const removed = observe(
        "bob",
        "remove alice",
        await bob.client.storage.from(BUCKET).remove([aliceFlat]),
      );
      expect(removed.error !== null || (removed.data ?? []).length === 0).toBe(true);

      const check = await alice.client.storage.from(BUCKET).download(aliceFlat);
      expect(check.error).toBeNull();
      expect(await bytesOf(check.data as Blob)).toEqual(alicePixel);
    },
    NETWORK_TIMEOUT,
  );

  test(
    "Alice cannot write into Bob's prefix",
    async () => {
      const intrusion = track(`${bob.id}/${fixtures.tag}-from-alice.png`);
      const result = observe(
        "alice",
        "upload into bob prefix",
        await alice.client.storage
          .from(BUCKET)
          .upload(intrusion, alicePixel, { contentType: "image/png" }),
      );
      expect(result.error).not.toBeNull();
      expect(await adminExists(intrusion)).toBe(false);
    },
    NETWORK_TIMEOUT,
  );

  test(
    "each owner deletes their own objects, and none of this run's objects remain",
    async () => {
      const aliceRemoved = observe(
        "alice",
        "remove own",
        await alice.client.storage.from(BUCKET).remove([aliceFlat, aliceNested]),
      );
      expect(aliceRemoved.error).toBeNull();
      expect((aliceRemoved.data ?? []).map((object) => object.name).sort()).toEqual(
        [aliceFlat, aliceNested].sort(),
      );

      const bobRemoved = observe(
        "bob",
        "remove own",
        await bob.client.storage.from(BUCKET).remove([bobOwn]),
      );
      expect(bobRemoved.error).toBeNull();

      for (const entry of fixtures.of("object")) {
        expect(await adminExists(entry.id)).toBe(false);
      }
    },
    NETWORK_TIMEOUT,
  );
});
