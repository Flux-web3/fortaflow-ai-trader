/**
 * VIE v1 public surface (FFB-092) plus the local-first FFB-131 import/storage foundation.
 * The local importer is not yet wired into a product route or hosted Edge Function.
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
export * from "./userSupplied";
export * from "./localImport";
export * from "./localStore";
