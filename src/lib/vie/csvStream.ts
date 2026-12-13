/**
 * Incremental, strict CSV tokenizer (RFC 4180 subset) for streaming imports.
 *
 * Text is pushed in arbitrary pieces; every state lives on the instance, so a record, a
 * quoted field, an escaped quote ("") or a CRLF pair may be split across any boundary and
 * the result is identical to tokenising the whole text at once (property-tested).
 *
 * Rules (the same strictness as the original whole-file `parseCsv`):
 *  - A quote may only open a field. A quote inside an unquoted field is an error.
 *  - After a closing quote only `,`, `\n`, `\r\n` or end of input may follow.
 *  - Inside quotes, `""` is a literal quote; commas and newlines are literal (multiline
 *    fields are supported and counted against the record-length limit).
 *  - `\r` immediately before `\n` is dropped (CRLF). A lone `\r` in an unquoted field is
 *    kept as content (as before); after a closing quote it is an error unless CRLF.
 *  - Records whose cells are all blank (empty lines) are skipped.
 *  - An unterminated quoted field at end of input is an error.
 *  - A UTF-8 BOM is NOT handled here: the byte decoder (TextDecoder) strips it, and the
 *    header normaliser strips a stray leading U+FEFF too.
 *
 * Bounded memory: a single record may not exceed `maxRecordChars` (default 64 KiB), so a
 * file with a never-closed quote cannot grow a field without limit.
 */
export class CsvSyntaxError extends Error {
  override name = "CsvSyntaxError";
  constructor(
    message: string,
    readonly line: number,
  ) {
    super(`${message} (line ${line})`);
  }
}

export interface CsvRecord {
  cells: string[];
  /** 1-based physical line on which the record starts. */
  line: number;
}

const enum S {
  FieldStart,
  Unquoted,
  Quoted,
  /** Just saw a quote while quoted: either an escaped quote or the closing quote. */
  QuoteInQuoted,
  /** After a closing quote: only a delimiter may follow. */
  AfterClose,
  /** After a closing quote and `\r`: only `\n` may follow. */
  AfterCloseCr,
}

export const DEFAULT_MAX_RECORD_CHARS = 64 * 1024;

export class CsvStreamParser {
  private state: S = S.FieldStart;
  private field = "";
  private row: string[] = [];
  private recordChars = 0;
  private line = 1;
  private recordLine = 1;
  private ended = false;

  constructor(private readonly maxRecordChars = DEFAULT_MAX_RECORD_CHARS) {}

  /** Feed the next piece of text; returns the records it completed. */
  push(text: string): CsvRecord[] {
    if (this.ended) throw new Error("CsvStreamParser.push after end()");
    const out: CsvRecord[] = [];
    for (let i = 0; i < text.length; i += 1) {
      const ch = text[i] as string;
      if (++this.recordChars > this.maxRecordChars) {
        throw new CsvSyntaxError(
          `A CSV record exceeds ${this.maxRecordChars} characters (unclosed quote?)`,
          this.recordLine,
        );
      }
      switch (this.state) {
        case S.FieldStart:
          if (ch === '"') {
            this.state = S.Quoted;
            break;
          }
          this.state = S.Unquoted;
          this.unquoted(ch, out);
          break;
        case S.Unquoted:
          this.unquoted(ch, out);
          break;
        case S.Quoted:
          if (ch === '"') this.state = S.QuoteInQuoted;
          else {
            if (ch === "\n") this.line += 1;
            this.field += ch;
          }
          break;
        case S.QuoteInQuoted:
          if (ch === '"') {
            this.field += '"';
            this.state = S.Quoted;
          } else {
            this.state = S.AfterClose;
            this.afterClose(ch, out);
          }
          break;
        case S.AfterClose:
          this.afterClose(ch, out);
          break;
        case S.AfterCloseCr:
          if (ch !== "\n")
            throw new CsvSyntaxError("CSV has characters after a closing quote", this.line);
          this.endRecord(out);
          break;
      }
    }
    return out;
  }

  /** Signal end of input; returns the final record, if any. */
  end(): CsvRecord[] {
    if (this.ended) return [];
    this.ended = true;
    const out: CsvRecord[] = [];
    if (this.state === S.Quoted)
      throw new CsvSyntaxError("CSV contains an unterminated quoted field", this.recordLine);
    if (this.state === S.AfterCloseCr) {
      this.endRecord(out);
      return out;
    }
    if (this.field.length || this.row.length || this.state !== S.FieldStart) {
      this.row.push(this.state === S.Unquoted ? this.field.replace(/\r$/, "") : this.field);
      this.emit(out);
    }
    return out;
  }

  private unquoted(ch: string, out: CsvRecord[]): void {
    if (ch === '"') throw new CsvSyntaxError("CSV has a stray quote inside a field", this.line);
    if (ch === ",") {
      this.row.push(this.field);
      this.field = "";
      this.state = S.FieldStart;
    } else if (ch === "\n") {
      this.field = this.field.replace(/\r$/, "");
      this.endRecord(out);
    } else {
      this.field += ch;
    }
  }

  private afterClose(ch: string, out: CsvRecord[]): void {
    if (ch === ",") {
      this.row.push(this.field);
      this.field = "";
      this.state = S.FieldStart;
    } else if (ch === "\n") {
      this.endRecord(out);
    } else if (ch === "\r") {
      this.state = S.AfterCloseCr;
    } else {
      throw new CsvSyntaxError("CSV has characters after a closing quote", this.line);
    }
  }

  private endRecord(out: CsvRecord[]): void {
    this.row.push(this.field);
    this.emit(out);
    this.line += 1;
    this.recordLine = this.line;
  }

  private emit(out: CsvRecord[]): void {
    const cells = this.row;
    if (cells.some((c) => c.trim() !== "")) out.push({ cells, line: this.recordLine });
    this.row = [];
    this.field = "";
    this.recordChars = 0;
    this.state = S.FieldStart;
  }
}

/** Tokenise a whole string (convenience for small inputs and tests). */
export function parseCsvRecords(text: string, maxRecordChars?: number): CsvRecord[] {
  const p = new CsvStreamParser(maxRecordChars);
  return [...p.push(text), ...p.end()];
}

/**
 * Incremental UTF-8 decoding with `fatal: true`: a multi-byte sequence split across byte
 * chunks is decoded correctly, and invalid bytes anywhere (including a truncated final
 * sequence) throw. The decoder strips a leading UTF-8 BOM.
 */
export class Utf8StreamDecoder {
  private readonly decoder = new TextDecoder("utf-8", { fatal: true });
  push(bytes: Uint8Array): string {
    try {
      return this.decoder.decode(bytes, { stream: true });
    } catch {
      throw new CsvSyntaxError("File is not valid UTF-8 text", 0);
    }
  }
  end(): string {
    try {
      return this.decoder.decode();
    } catch {
      throw new CsvSyntaxError("File is not valid UTF-8 text (truncated character at end)", 0);
    }
  }
}

/** Header normalisation shared by every CSV path: strip BOM, trim, lower-case. */
export function normaliseHeader(cells: readonly string[]): string[] {
  return cells.map((cell, i) =>
    (i === 0 ? cell.replace(/^\uFEFF/, "") : cell).trim().toLowerCase(),
  );
}
