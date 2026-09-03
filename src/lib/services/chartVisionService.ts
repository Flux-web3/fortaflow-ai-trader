/**
 * Reading a strategy out of a chart screenshot.
 *
 * WHAT THIS IS FOR
 * A trader who already has the idea on a chart — marked levels, a drawn structure, an
 * annotated setup — should not have to retype it as prose so `aiService.parseStrategy`
 * can keyword-match it back into conditions. This sends the picture to a model that can
 * actually look at it, and gets back the same `ParsedStrategyDraft` shape the text path
 * produces, so everything downstream of the draft is unchanged.
 *
 * WHAT COMES BACK, AND WHY IT IS THREE THINGS AND NOT ONE
 * The function returns the draft alongside `reading` and `dropped`. That split is the
 * point of the feature rather than a debugging convenience. A model looking at a chart
 * will confidently produce a rule for something it half-saw, and the trader has no way
 * to tell which rule that was — so the function reports what it claims to have observed,
 * what it could not determine, and a reason for everything the server discarded while
 * narrowing the answer into real conditions. The UI shows all three before the draft is
 * accepted. A panel that renders only the draft would be a more confident product and a
 * less trustworthy one.
 *
 * The division of labour matches coachService: the model interprets, and nothing
 * numeric or persisted is invented here.
 */

import { getSupabase, isSupabaseConfigured } from "@/lib/supabase/client";
import type { ParsedStrategyDraft } from "@/lib/services";

/**
 * The image types the edge function accepts. Anthropic's vision input takes exactly
 * these four, so anything else is refused rather than converted — a client-side canvas
 * re-encode would silently resample a chart, and a resampled chart is the one input
 * where losing a few pixels can lose a price level.
 */
export const acceptedImageTypes = ["image/jpeg", "image/png", "image/gif", "image/webp"] as const;

export type AcceptedImageType = (typeof acceptedImageTypes)[number];

/** The `accept` attribute for a file input, kept beside the list it is derived from. */
export const chartImageAccept = acceptedImageTypes.join(",");

/**
 * Both limits are the server's, restated. The server is the real gate — it re-checks
 * the note length and the decoded image size and refuses on its own terms — and these
 * copies exist only so a 12 MB screenshot fails in the same tick as the drop instead of
 * after a slow upload the trader is watching a spinner through.
 */
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
export const MAX_NOTE_LENGTH = 600;

/** What the model says it read, against what it says it could not. */
export interface ChartReading {
  /** Things claimed to be visible in the image, in the model's own words. */
  observed: string[];
  /** Things a strategy needs that the image did not settle — the honesty half. */
  undetermined: string[];
  /** The model's own confidence in the reading, 0–1. */
  confidence: number;
}

/**
 * The three outcomes, as a discriminated union rather than a nullable draft plus an
 * optional message. The states are genuinely disjoint — a draft with an error string is
 * not a thing that can happen — and modelling them as one loose object is how a UI ends
 * up rendering an error banner above a strategy it is also offering to save.
 */
export type ChartVisionResult =
  | {
      status: "draft";
      draft: ParsedStrategyDraft;
      reading: ChartReading;
      /** A diagnosable reason for every condition or field narrowing threw away. */
      dropped: string[];
      /**
       * Server-derived as `entryConditions.length > 0`. It describes what survived
       * narrowing, not what the model believed it saw — a reading can be confident and
       * still leave nothing testable behind, and the UI has to say which happened.
       */
      usable: boolean;
    }
  | {
      /** No `ANTHROPIC_API_KEY` on the deployment. Nothing the trader did. */
      status: "unconfigured";
      reason: string;
    }
  | {
      status: "error";
      message: string;
      /** True when the same image is worth sending again — rate limits, upstream blips. */
      retryable: boolean;
    };

export interface ChartVisionInput {
  file: File;
  /** Optional context the picture cannot carry, e.g. which timeframe it is of. */
  note?: string;
}

/** The wire shape. Kept local because only this file talks to the function. */
interface ChartVisionResponse {
  configured?: boolean;
  usable?: boolean;
  draft?: ParsedStrategyDraft;
  reading?: ChartReading;
  dropped?: string[];
  reason?: string;
  error?: string;
  retryable?: boolean;
}

export const chartVisionService = {
  /**
   * Sends one chart image and returns whatever the model could make of it.
   *
   * Never throws for an expected failure. Every outcome a trader can cause — a file too
   * large, an unsupported type, a rate limit, an unconfigured deployment — arrives as a
   * value in the union, because the panel has to render all of them and a `try`/`catch`
   * around a call that fails in four distinguishable ways collapses them into one.
   */
  async readChart({ file, note }: ChartVisionInput): Promise<ChartVisionResult> {
    if (!isSupabaseConfigured) {
      return {
        status: "unconfigured",
        reason: "this build has no Supabase connection, so no model can be reached",
      };
    }

    const mediaType = file.type;
    if (!isAcceptedImageType(mediaType)) {
      return {
        status: "error",
        // Named rather than listed as MIME types: a trader re-saving a screenshot is
        // choosing between menu entries, not editing a Content-Type header.
        message:
          "That file is not a chart image. Save the screenshot as PNG, JPEG, WebP or GIF and try again.",
        retryable: false,
      };
    }

    if (file.size > MAX_IMAGE_BYTES) {
      return {
        status: "error",
        message: `That image is ${describeSize(file.size)}, over the ${describeSize(
          MAX_IMAGE_BYTES,
        )} limit. Crop it to the chart area, or export it at a lower resolution.`,
        retryable: false,
      };
    }

    let data: string;
    try {
      data = await encodeBase64(file);
    } catch {
      return {
        status: "error",
        message: "That image could not be read from disk. Try choosing it again.",
        retryable: true,
      };
    }

    // Base64 inflates by 4/3, and the server measures the cap from the encoded length,
    // so a file just under 5 MB on disk can still be refused. Checking here means the
    // trader hears it before the upload rather than after it.
    if (data.length > MAX_IMAGE_BYTES) {
      return {
        status: "error",
        message: `Encoded for upload that image is over the ${describeSize(
          MAX_IMAGE_BYTES,
        )} limit. Crop it to the chart area, or export it at a lower resolution.`,
        retryable: false,
      };
    }

    const trimmed = (note ?? "").trim();
    const body = {
      image: { mediaType, data },
      // Omitted rather than sent as an empty string: `exactOptionalPropertyTypes` is on,
      // and the function treats an absent note and a blank one differently in its prompt.
      ...(trimmed ? { note: trimmed.slice(0, MAX_NOTE_LENGTH) } : {}),
    };

    const { data: payload, error } = await getSupabase().functions.invoke<ChartVisionResponse>(
      "chart-vision",
      { body },
    );

    if (error) {
      return { status: "error", message: await messageFrom(error), retryable: true };
    }

    // A 202 is a success as far as supabase-js is concerned, so a retryable failure
    // arrives in the body rather than in `error`. Same arrangement as the coach.
    if (payload && typeof payload.error === "string" && payload.error) {
      return {
        status: "error",
        message: payload.error,
        retryable: payload.retryable === true,
      };
    }

    if (payload?.configured === false) {
      return {
        status: "unconfigured",
        reason: payload.reason ?? "no vision model is connected to this deployment",
      };
    }

    const draft = payload?.draft;
    if (!draft) {
      return {
        status: "error",
        message: "The model did not return a strategy for that chart. Try again in a moment.",
        retryable: true,
      };
    }

    return {
      status: "draft",
      draft,
      // Defaulted rather than trusted: an older deployment of the function that omits
      // these would otherwise render as `undefined.observed` in the panel, and the
      // honesty display is the one thing that must not be the part that breaks.
      reading: payload.reading ?? { observed: [], undetermined: [], confidence: 0 },
      dropped: payload.dropped ?? [],
      // Derived server-side, but recomputed when absent so `usable` never silently
      // reads false and tells the trader nothing survived when something did.
      usable: payload.usable ?? draft.entryConditions.length > 0,
    };
  },
};

/* ------------------------------------------------------------------ */

function isAcceptedImageType(value: string): value is AcceptedImageType {
  return (acceptedImageTypes as readonly string[]).includes(value);
}

/**
 * Encodes a File to BARE base64 — no `data:` prefix.
 *
 * WHY `arrayBuffer()` AND NOT `FileReader.readAsDataURL`
 * The function rejects a `data:` URI outright rather than stripping it, so there is
 * exactly one accepted encoding and the client has to produce it. `readAsDataURL` gives
 * the other one: it would mean reading the file, then finding the first comma and
 * slicing past it — a correct-looking `split(",")[1]` that quietly depends on the browser
 * never emitting a prefix shaped differently, and which under `noUncheckedIndexedAccess`
 * is a `string | undefined` needing a guard for a case that cannot be tested. Reading the
 * bytes and encoding them here has no prefix to remove and no callback to wrap in a
 * promise.
 *
 * The chunking is not premature. `btoa(String.fromCharCode(...bytes))` on a 5 MB image
 * spreads five million arguments into one call and throws a RangeError on the engine's
 * argument limit — around 64k on some, over 100k on others, which is the worst failure
 * mode available: it works on the developer's small test screenshot and fails on the
 * trader's full-screen one. 0x8000 is comfortably under every limit.
 */
async function encodeBase64(file: File): Promise<string> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  const chunkSize = 0x8000;
  let binary = "";
  for (let index = 0; index < bytes.length; index += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(index, index + chunkSize));
  }
  return btoa(binary);
}

/**
 * Turns whatever supabase-js threw into a sentence a trader can act on.
 *
 * Three shapes arrive here, and the same three are handled the same way in
 * `integrationService.failureFrom` — this is that treatment applied to the chart reader,
 * not a second convention.
 *
 * A `FunctionsHttpError` carries the real body on `error.context` as an unread
 * `Response`, and that body is the only place the function's own sentence exists;
 * `error.message` is the literal string "Edge Function returned a non-2xx status code",
 * which names the transport and not the problem. The Response is cloned before reading
 * because a body can only be consumed once.
 *
 * A `FunctionsFetchError` means the request never arrived — the network is down, or the
 * function is not deployed to this project. Its `error.message` is "Failed to send a
 * request to the Edge Function", which reads to a trader as though they did something
 * wrong. They did not, and no retry of theirs will help until someone deploys or their
 * connection returns, so it is worth saying which of those it might be.
 *
 * Anything else is reported as itself rather than flattened, because an unrecognised
 * error with a real message is more use than a generic one.
 */
async function messageFrom(error: unknown): Promise<string> {
  const context = (error as { context?: unknown } | null)?.context;
  if (context instanceof Response) {
    try {
      const body = (await context.clone().json()) as { error?: unknown };
      if (typeof body.error === "string" && body.error) return body.error;
    } catch {
      // Not JSON: a gateway or a proxy answered instead of the function, so the status
      // is the only signal left and a guess from it beats an empty message.
    }
    return context.status >= 500
      ? "The chart reader is not responding at the moment. Try again shortly."
      : "The chart reader refused that image.";
  }

  if ((error as { name?: unknown } | null)?.name === "FunctionsFetchError") {
    return "The chart reader could not be reached. Check your connection — if it stays down, this deployment may not have the chart reader installed yet.";
  }

  return error instanceof Error && error.message
    ? error.message
    : "The chart could not be sent for reading.";
}

/** Sizes in the message the trader sees, so "5 MB" is not spelled "5242880". */
function describeSize(bytes: number): string {
  const mb = bytes / (1024 * 1024);
  return mb >= 1 ? `${mb.toFixed(mb >= 10 ? 0 : 1)} MB` : `${Math.round(bytes / 1024)} KB`;
}
