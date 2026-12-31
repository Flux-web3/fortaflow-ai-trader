/**
 * Reads the upload as text, honouring UTF-16.
 *
 * `file.text()` alone would be enough if brokers wrote UTF-8, and most do. MetaTrader
 * on a non-Latin Windows locale does not: it writes UTF-16LE, where every ASCII
 * character is followed by a NUL byte. Decoded as UTF-8 the header "Ticket" arrives
 * as "T\0i\0c\0k\0e\0t\0", which matches no broker profile and no generic header, so
 * a perfectly valid export fails at column detection with nothing on screen to
 * explain it.
 */
export async function readUploadedText(file: File): Promise<string> {
  return decodeUploadedBytes(new Uint8Array(await file.arrayBuffer()));
}

/** The same decoding, for a caller that also needs the bytes (to hash them). */
export function decodeUploadedBytes(bytes: Uint8Array): string {
  const first = bytes[0];
  const second = bytes[1];

  if (first === 0xff && second === 0xfe) return new TextDecoder("utf-16le").decode(bytes);
  if (first === 0xfe && second === 0xff) return new TextDecoder("utf-16be").decode(bytes);

  // No BOM, so fall back to the shape of the bytes: interleaved NULs in the first
  // stretch of the file mean two-byte characters whichever way round they are.
  const head = bytes.subarray(0, 128);
  const nuls = head.reduce((count, byte) => (byte === 0 ? count + 1 : count), 0);
  if (nuls > head.length / 4) {
    const oddNuls = head.reduce(
      (count, byte, index) => (byte === 0 && index % 2 === 1 ? count + 1 : count),
      0,
    );
    return new TextDecoder(oddNuls > nuls / 2 ? "utf-16le" : "utf-16be").decode(bytes);
  }

  return new TextDecoder("utf-8").decode(bytes);
}
