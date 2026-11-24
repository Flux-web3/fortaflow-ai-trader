# FFB-131 local import and storage contract

**Status:** Draft implementation slice. The importer and local store are not wired into a product route, backtest service or hosted API yet. No raw files or events are uploaded to Supabase.

## 1. Supported user-supplied CSV

The CSV must have a header row containing:

- Required: `timestamp,open,high,low,close`
- Optional volume column: `volume`, or `base_volume` / `quote_volume` when the semantics are explicit.

The caller must explicitly select:

- Timestamp format: `unix_ms`, `unix_us` (must resolve exactly to milliseconds), or `iso8601` with an explicit timezone.
- Volume semantics: `traded`, `quoted_size`, or `none`.

The importer never infers timestamp units or volume meaning. If volume is declared traded/quoted but a row is blank, that row is rejected; blank is not zero. A literal zero is recorded as `measured_zero`. Generic CSV is header-based; Binance Vision's headerless Spot CSV uses its separate verified adapter, not this generic parser.

## 2. Supported JSON interchange format

The JSON document must have:

```json
{
  "format": "fortaflow-vie-candles-v1",
  "instrumentId": "binance:spot:BTCUSDT",
  "intervalMs": 60000,
  "candles": [
    {
      "openTimeMs": 1735689600000,
      "open": "100",
      "high": "102",
      "low": "99",
      "close": "101",
      "volumeSemantics": "traded",
      "baseVolume": "1.25",
      "quoteVolume": null
    }
  ]
}
```

For `traded`, provide baseVolume only; for `quoted_size`, provide quoteVolume only; for `none`, both must be null. The selected instrument and interval must match the JSON header. Any provider/provenance fields inside the file are ignored and replaced by importer-generated user-supplied provenance.

## 3. Rights attestation and provenance

Every user-supplied import requires a current, explicit personal-local-use declaration:

- Basis: owned, licensed, public domain or other permission.
- Licensed/other-permission basis requires a permission reference.
- The declaration is tied to the exact SHA-256 fingerprint of the uploaded bytes.
- The record is labelled user-attested; FortaFlow does not independently verify the provider's rights.
- The declaration covers personal, local, non-commercial research/backtesting and local storage/replay only. No customer display, multi-user access, redistribution or commercial use.

The SHA-256 value is an integrity fingerprint of the uploaded file, not proof of source authenticity. The importer does not claim an official provider checksum has been verified.

## 4. Quality and engine boundary

The importer validates canonical instrument identity, timestamp, decimal OHLC values, non-negative volume and volume semantics. It reports rejected rows, duplicates, out-of-order events and gaps. It does not repair, interpolate or fabricate bars. The VIE bridge authorises provider × venue × product × channel and admits only final bars with usable quality to the existing Quant Engine.

Limits in this slice: 50 MiB per file and 250,000 data rows (in-memory importer). The streaming importer that replaced it in the UI has measured, configurable limits: see [research-store.md](research-store.md).

## 5. Local storage and source-specific permissions

Canonical events are stored in browser IndexedDB, namespaced by the current user ID. The store contains parsed events and provenance metadata, not the original file bytes. It is local to the browser profile and is not encrypted by this module; users must protect their device/browser profile.

The store operation is checked against the entitlement registry before writing:

- **User-supplied:** local storage/replay is allowed only under the per-file user attestation.
- **Synthetic P0:** local development/personal storage is allowed and must remain labelled synthetic.
- **Market History P3A–P3C:** personal local storage is permitted for the exact approved historical-bar scopes (Binance Spot, Binance linear perpetual, Bybit linear perpetual); no raw redistribution or customer display.
- **Binance Vision P1:** the current implementation grants local historical backtesting but does not grant FortaFlow-managed storage/replay. This remains disabled pending a precise interpretation of caching versus hosting.
- **Binance REST P4, OKX P2, Tardis P6:** pending; no adapter is enabled. Yahoo P5 is restricted.

MAVI FX/commodities/indices are outside this VIE crypto contract and require a separate schema and qualification.

## 6. Current implementation boundary

Implemented in this slice: user-supplied CSV/JSON parser, exact-byte SHA-256, per-file user-attestation entitlement, VIE provenance creation, quality/bridge validation, Memory store for tests and IndexedDB store adapter with user-scoped get/list/delete/clear.

Implemented in the core: authenticated client-side facade derives the user ID from the Supabase session, provides preview-before-save, and exposes user-scoped list/load/delete/clear methods. Not implemented yet: browser upload UI, import preview presentation, Market History adapter, Binance Vision UI importer, backtest-service series injection, provenance UI, deletion UX and synthetic end-to-end product route. The UI must obtain the user ID from the authenticated Supabase session; it must never ask the user to type an ID. Client-side entitlement checks are compliance controls, not a tamper-proof server security boundary.
