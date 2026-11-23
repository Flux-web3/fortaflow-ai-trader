/**
 * VIE v1 public surface (FFB-092). Synthetic and personal-use only: this module is not
 * wired into any route, Edge Function or deployment. See docs/vie/ffb092-implementation.md.
 */
export * from "./decimal";
export * from "./instrument";
export * from "./quality";
export * from "./events";
export * from "./entitlements";
export * from "./registry";
export * from "./series";
export * from "./book";
export * from "./bridge";
export * as binance from "./adapters/binance";
export * as synthetic from "./adapters/synthetic";
