/**
 * What every place for deletion records must do, whoever provides it. A new kind of store passes
 * these before it is used: `storeContract("name", make)`, where `make` gives an empty one.
 */
import { describe, expect, test } from "bun:test";
import {
  Conflict,
  markerName,
  markerOf,
  recordName,
  recordOf,
  recordText,
  type RecordStore,
} from "../../../supabase/functions/account-data/records.ts";

export interface Subject {
  store: RecordStore;
  /** Put something there behind the store's back. */
  plant(name: string, text: string): void;
  close?(): void;
}

export function storeContract(kind: string, make: () => Subject) {
  const record = (extra: object = {}) =>
    recordOf({ id: "r1", subject_digest: "d", status: "started", deletion_no: 1, ...extra });
  const using = async (run: (subject: Subject) => Promise<void>) => {
    const subject = make();
    try {
      await run(subject);
    } finally {
      subject.close?.();
    }
  };

  describe(`a ${kind} keeps the promises of a record store`, () => {
    test("it gives back exactly what it was given, and says so when it has nothing", () =>
      using(async ({ store }) => {
        const name = recordName(record());
        const text = await recordText(record());
        expect(await store.read(name)).toBeNull();
        await store.save(name, text);
        expect(await store.read(name)).toBe(text);
        await store.save(name, text); // again is no change
        expect(await store.read(name)).toBe(text);
        expect(await store.read(markerName(1))).toBeNull();
      }));

    test("another record under the same name is a conflict, and is not replaced", () =>
      using(async ({ store }) => {
        const name = recordName(record());
        const first = await recordText(record());
        await store.save(name, first);
        const other = await recordText(record({ subject_digest: "e" }));
        await expect(store.save(name, other)).rejects.toBeInstanceOf(Conflict);
        expect(await store.read(name)).toBe(first);
        await store.save(markerName(1), markerOf(record({ chain: "a" })));
        await expect(
          store.save(markerName(1), markerOf(record({ chain: "b" }))),
        ).rejects.toBeInstanceOf(Conflict);
      }));

    test("rubbish under a name is a fault, not a conflict, and is not replaced either", () =>
      using(async ({ store, plant }) => {
        const name = recordName(record());
        for (const rubbish of ["{", "{}", "null", "[]", "<html>login</html>"]) {
          plant(name, rubbish);
          const error = await store.save(name, await recordText(record())).then(
            () => null,
            (reason: unknown) => reason,
          );
          expect([rubbish, error instanceof Error, error instanceof Conflict]).toEqual([
            rubbish,
            true,
            false,
          ]);
          expect(await store.read(name)).toBe(rubbish);
        }
      }));

    test("two at once end with one text", () =>
      using(async ({ store }) => {
        const name = recordName(record());
        const text = await recordText(record());
        await Promise.all([store.save(name, text), store.save(name, text)]);
        expect(await store.read(name)).toBe(text);
      }));

    test("its name tells no secret and no path", () =>
      using(async ({ store }) => {
        expect(store.name).toMatch(/^[a-z0-9.:-]+( [a-z0-9-]+)?$/);
        expect(store.name).not.toContain("secret");
      }));
  });
}
