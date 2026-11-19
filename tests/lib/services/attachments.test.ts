/**
 * AC-SB attachment allowlist: the type is decided by the file's bytes, not its name or its
 * declared MIME type, and the size limit is enforced before anything is read or sent.
 */
import { describe, expect, test } from "bun:test";
import {
  ATTACHMENT_RULES,
  checkAttachment,
  sniffImageType,
} from "../../../src/lib/services/strategyInterpretService.ts";

const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const JPEG = [0xff, 0xd8, 0xff, 0xe0];
const GIF = [0x47, 0x49, 0x46, 0x38, 0x39, 0x61];
const WEBP = [0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50];
const PDF = [0x25, 0x50, 0x44, 0x46, 0x2d];

const bytes = (sig: number[], pad = 32) => new Uint8Array([...sig, ...new Array(pad).fill(0)]);

describe("sniffImageType", () => {
  test("recognises the four allowed formats by magic bytes", () => {
    expect(sniffImageType(bytes(PNG))).toBe("image/png");
    expect(sniffImageType(bytes(JPEG))).toBe("image/jpeg");
    expect(sniffImageType(bytes(GIF))).toBe("image/gif");
    expect(sniffImageType(bytes(WEBP))).toBe("image/webp");
  });

  test("rejects documents and RIFF files that are not WebP", () => {
    expect(sniffImageType(bytes(PDF))).toBeNull();
    const wav = [0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x41, 0x56, 0x45];
    expect(sniffImageType(bytes(wav))).toBeNull();
    expect(sniffImageType(new Uint8Array())).toBeNull();
  });
});

describe("checkAttachment", () => {
  test("accepts a PNG whatever its name says", async () => {
    const file = new File([bytes(PNG)], "chart.pdf", { type: "application/pdf" });
    expect(await checkAttachment(file)).toEqual({ ok: true, type: "image/png" });
  });

  test("refuses a PDF renamed to .png, and says only chart images are supported", async () => {
    const file = new File([bytes(PDF)], "chart.png", { type: "image/png" });
    const result = await checkAttachment(file);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toContain("PNG, JPEG, WebP, GIF");
  });

  test("refuses a file over the size limit before reading it", async () => {
    const big = new File([new Uint8Array(ATTACHMENT_RULES.maxBytes + 1)], "huge.png");
    const result = await checkAttachment(big);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toContain("5 MB");
  });

  test("the limits are the documented ones", () => {
    expect(ATTACHMENT_RULES.maxFiles).toBe(4);
    expect(ATTACHMENT_RULES.maxBytes).toBe(5 * 1024 * 1024);
  });
});
