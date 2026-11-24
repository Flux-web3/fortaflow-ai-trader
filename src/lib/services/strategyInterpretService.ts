import { getSupabase, isSupabaseConfigured } from "@/lib/supabase/client";
import type { ParsedStrategyDraft } from "@/lib/services";

/**
 * The browser side of `supabase/functions/strategy-interpret` — the model-assisted reading
 * of a trader's written strategy (text-first mode).
 *
 * A discriminated result, like chartVisionService, so an unconfigured or failed reading can
 * never be rendered as one that happened. The caller (the conversation screen) falls back
 * to the keyword parser when the model is unavailable and SAYS SO; it never labels the
 * keyword parser's output as the model's.
 */
export interface InterpretedQuestion {
  topic: "Market" | "Entry" | "Exit" | "Risk";
  prompt: string;
  why: string;
}

export type InterpretResult =
  | {
      status: "reading";
      draft: ParsedStrategyDraft;
      questions: InterpretedQuestion[];
      /** What narrowing to the canonical vocabulary threw away, and why. */
      dropped: string[];
      model: string;
      /** False when the model gave no valid timeframe and a placeholder was filled in. */
      timeframeStated: boolean;
    }
  | { status: "unconfigured"; reason: string }
  | { status: "error"; message: string; retryable: boolean };

interface InterpretResponse {
  configured?: boolean;
  reason?: string;
  model?: string;
  draft?: ParsedStrategyDraft;
  questions?: InterpretedQuestion[];
  dropped?: string[];
  timeframeStated?: boolean;
  error?: string;
  retryable?: boolean;
}

export const strategyInterpretService = {
  async interpret(input: {
    description: string;
    answers: { question: string; answer: string }[];
    observations: string[];
  }): Promise<InterpretResult> {
    if (!isSupabaseConfigured) {
      return {
        status: "unconfigured",
        reason: "this build has no Supabase connection, so no model can be reached",
      };
    }
    const { data, error } = await getSupabase().functions.invoke<InterpretResponse>(
      "strategy-interpret",
      {
        body: input,
      },
    );
    if (error) {
      return {
        status: "error",
        message:
          "The strategy interpreter could not be reached. Your text is kept; try again or continue without it.",
        retryable: true,
      };
    }
    if (data?.error)
      return { status: "error", message: data.error, retryable: data.retryable === true };
    if (data?.configured === false) {
      return {
        status: "unconfigured",
        reason: data.reason ?? "no model is connected to this deployment",
      };
    }
    if (!data?.draft) {
      return {
        status: "error",
        message: "The interpreter returned no reading. Try again in a moment.",
        retryable: true,
      };
    }
    return {
      status: "reading",
      draft: data.draft,
      questions: (data.questions ?? []).slice(0, 8),
      dropped: data.dropped ?? [],
      model: data.model ?? "model",
      timeframeStated: data.timeframeStated === true,
    };
  },
};

/**
 * Attachments: an explicit allowlist, checked by the file's own bytes, not its name or the
 * browser-reported type. Only chart images are supported; their content goes through the
 * existing chart-vision function. Any other file is refused with a reason, never silently
 * ignored and never described as read.
 */
export const ATTACHMENT_RULES = {
  accepted: ["PNG", "JPEG", "WebP", "GIF"] as const,
  maxBytes: 5 * 1024 * 1024,
  maxFiles: 4,
};

export function sniffImageType(
  bytes: Uint8Array,
): "image/png" | "image/jpeg" | "image/gif" | "image/webp" | null {
  const starts = (sig: number[], offset = 0) => sig.every((b, i) => bytes[offset + i] === b);
  if (starts([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "image/png";
  if (starts([0xff, 0xd8, 0xff])) return "image/jpeg";
  if (starts([0x47, 0x49, 0x46, 0x38])) return "image/gif";
  if (starts([0x52, 0x49, 0x46, 0x46]) && starts([0x57, 0x45, 0x42, 0x50], 8)) return "image/webp";
  return null;
}

export async function checkAttachment(
  file: File,
): Promise<{ ok: true; type: string } | { ok: false; reason: string }> {
  if (file.size > ATTACHMENT_RULES.maxBytes) {
    return {
      ok: false,
      reason: `${file.name} is over the 5 MB limit. Crop it to the chart area and try again.`,
    };
  }
  const head = new Uint8Array(await file.slice(0, 16).arrayBuffer());
  const type = sniffImageType(head);
  if (!type) {
    return {
      ok: false,
      reason: `${file.name} is not a supported attachment. Only chart images (PNG, JPEG, WebP, GIF) can be read; documents and other files are not supported yet.`,
    };
  }
  return { ok: true, type };
}
