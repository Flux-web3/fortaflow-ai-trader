/*
 * Pictures on a journal entry: staging an upload, linking it to a saved entry,
 * minting a view URL, and removing one.
 *
 * WHY UPLOAD AND LINK ARE TWO STEPS
 * An image is chosen while a trade is still being typed — before the entry
 * exists and therefore before it has an id to hang the row off. So `stage()`
 * uploads the bytes into the trader's own prefix and returns a handle, and
 * `attach()` records the `journal_entry_images` rows once the entry has been
 * saved and has an id. The create form stages on select and attaches after the
 * entry write returns; the edit form, where the entry already exists, can stage
 * and attach in one go. A form abandoned between the two leaves an object with
 * no row — a few kilobytes in the owner's prefix, unreachable by anyone else —
 * which `discardStaged()` cleans up on a deliberate cancel and migration 0015 §6
 * accepts as the cost of making attach work before the entry exists.
 *
 * THE PATH IS FLAT UNDER THE USER ID: `{userId}/{uuid}.{ext}`
 * Not nested under the entry id, precisely because the entry has no id yet at
 * upload time, and because the bucket's policies authorise on the FIRST path
 * segment being the caller's uid (0015 §6). The linkage to an entry lives in the
 * `journal_entry_images.entry_id` column, not in the object key.
 *
 * THE BUCKET IS PRIVATE
 * A path is not a capability. Reading the bytes needs a signed URL, minted by
 * `signedUrls()` for the authenticated owner, which is why the domain type stores
 * a key and never a URL. Signed links are made at render time and allowed to
 * expire rather than being persisted.
 *
 * The client-side size and type checks here are a courtesy that fails a bad file
 * in the same tick as the drop; the bucket enforces both limits itself (0015 §6),
 * so a crafted request cannot talk its way past them.
 */

import type { PostgrestError } from "@supabase/supabase-js";
import { getSupabase, requireUserId } from "@/lib/supabase/client";
import {
  JOURNAL_ENTRY_IMAGE_COLUMNS,
  toJournalEntryImage,
  type JournalEntryImageRow,
} from "@/lib/supabase/rows";
import {
  acceptedImageTypes,
  MAX_IMAGE_BYTES,
  type AcceptedImageType,
} from "@/lib/services/chartVisionService";
import type { JournalEntryImage } from "@/lib/types";

/** The private bucket from migration 0015 §6. */
const BUCKET = "journal-images";

/**
 * File extension per accepted MIME type. Keyed by {@link AcceptedImageType} so
 * adding a type to `acceptedImageTypes` without giving it an extension here is a
 * compile error rather than a runtime `undefined` in an object key.
 */
const EXT: Record<AcceptedImageType, string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/gif": "gif",
  "image/webp": "webp",
};

/**
 * An uploaded object not yet linked to an entry. Returned by {@link stage} and
 * handed back to {@link attach} once the entry exists. `caption` starts empty and
 * is the trader's to fill before attaching.
 */
export interface StagedImage {
  /** Object key `{userId}/{uuid}.{ext}`. Not a URL. */
  storagePath: string;
  caption: string;
  byteSize: number;
  contentType: AcceptedImageType;
  /** Pixel dimensions, or null when the browser could not decode the image. */
  width: number | null;
  height: number | null;
}

function fail(action: string, error: PostgrestError): never {
  throw new Error(`Could not ${action}: ${error.message}`);
}

/**
 * Decode dimensions from the file, or null on any failure. A format the browser
 * cannot render leaves both null — a true "unknown", which the schema stores as
 * NULL rather than as a fabricated 0 (migration 0015 §5).
 */
async function readDimensions(
  file: File,
): Promise<{ width: number | null; height: number | null }> {
  if (typeof createImageBitmap !== "function") return { width: null, height: null };
  try {
    const bitmap = await createImageBitmap(file);
    const dimensions = { width: bitmap.width, height: bitmap.height };
    bitmap.close();
    return dimensions;
  } catch {
    return { width: null, height: null };
  }
}

export const journalImageService = {
  /**
   * Whether a file may be attached, as a user-facing message or null when it is
   * fine. Mirrors the bucket's own limits so a bad file is rejected before an
   * upload the trader would otherwise watch fail.
   */
  validate(file: File): string | null {
    if (!(acceptedImageTypes as readonly string[]).includes(file.type)) {
      return "That file type is not supported — attach a JPEG, PNG, GIF or WebP image.";
    }
    if (file.size === 0) {
      return "That file is empty.";
    }
    if (file.size > MAX_IMAGE_BYTES) {
      return "That image is larger than the 5 MB limit.";
    }
    return null;
  },

  /**
   * Upload one file into the caller's prefix and return a handle to link later.
   * Throws with a user-facing message if the file fails {@link validate} or the
   * upload fails.
   */
  async stage(file: File): Promise<StagedImage> {
    const problem = journalImageService.validate(file);
    if (problem) throw new Error(problem);

    const userId = await requireUserId();
    // Safe cast: validate() has confirmed file.type is one of acceptedImageTypes.
    const contentType = file.type as AcceptedImageType;
    const storagePath = `${userId}/${crypto.randomUUID()}.${EXT[contentType]}`;

    const { error } = await getSupabase()
      .storage.from(BUCKET)
      .upload(storagePath, file, { contentType, upsert: false });
    if (error) throw new Error(`Could not upload that image: ${error.message}`);

    const { width, height } = await readDimensions(file);
    return { storagePath, caption: "", byteSize: file.size, contentType, width, height };
  },

  /**
   * Record staged uploads as rows on a saved entry, in order, and return them.
   *
   * @param startPosition the position the first image takes; the rest follow. Pass
   *   the current image count when appending to an entry that already has some, so
   *   positions stay contiguous and ascending.
   */
  async attach(
    entryId: string,
    staged: readonly StagedImage[],
    options?: { startPosition?: number },
  ): Promise<JournalEntryImage[]> {
    if (staged.length === 0) return [];
    const userId = await requireUserId();
    const base = options?.startPosition ?? 0;

    const rows = staged.map((image, index) => ({
      entry_id: entryId,
      // Denormalised onto the row so the "own rows" policy checks one column
      // without a join (migration 0015 §5).
      user_id: userId,
      storage_path: image.storagePath,
      caption: image.caption.slice(0, 500),
      position: base + index,
      width: image.width,
      height: image.height,
      byte_size: image.byteSize,
      content_type: image.contentType,
    }));

    const { data, error } = await getSupabase()
      .from("journal_entry_images")
      .insert(rows)
      .select(JOURNAL_ENTRY_IMAGE_COLUMNS);
    if (error) fail("attach the images", error);
    return (data as unknown as JournalEntryImageRow[]).map(toJournalEntryImage);
  },

  /**
   * Mint short-lived view URLs for a set of images, keyed by storage path. A path
   * with no signed URL (a deleted or missing object) is simply absent from the map,
   * so a caller renders what it can and shows nothing for the rest.
   */
  async signedUrls(
    images: readonly JournalEntryImage[],
    expiresIn = 3600,
  ): Promise<Record<string, string>> {
    if (images.length === 0) return {};
    const paths = images.map((image) => image.storagePath);

    const { data, error } = await getSupabase()
      .storage.from(BUCKET)
      .createSignedUrls(paths, expiresIn);
    if (error) throw new Error(`Could not prepare the images for viewing: ${error.message}`);

    const urls: Record<string, string> = {};
    for (const item of data ?? []) {
      if (item.path && item.signedUrl) urls[item.path] = item.signedUrl;
    }
    return urls;
  },

  /**
   * Remove one image: the row first, then the object.
   *
   * The order is deliberate and not reversible. An orphaned object in the owner's
   * own prefix is a few unreachable kilobytes; a row pointing at bytes that are
   * gone renders as a broken image indistinguishable from a storage outage. So the
   * harmless failure is the one left possible, and the storage error is swallowed
   * rather than raised after the row is already gone.
   */
  async remove(image: Pick<JournalEntryImage, "id" | "storagePath">): Promise<void> {
    const { error } = await getSupabase().from("journal_entry_images").delete().eq("id", image.id);
    if (error) fail("remove that image", error);

    await getSupabase().storage.from(BUCKET).remove([image.storagePath]);
  },

  /**
   * Delete staged objects that will never be linked — a cancelled create form.
   * Best-effort: an object that fails to delete is unreachable anyway, so a failure
   * here is not worth surfacing.
   */
  async discardStaged(paths: readonly string[]): Promise<void> {
    if (paths.length === 0) return;
    await getSupabase()
      .storage.from(BUCKET)
      .remove([...paths]);
  },
};
