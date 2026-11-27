/**
 * MAVI (Multi-Asset Volume Intelligence) canonical contracts — FFB-105.
 * Read-only research contracts: no order placement, modification or position management
 * exists anywhere in this module, and nothing here performs network I/O.
 */
export * from "./instrument";
export * from "./measures";
export * from "./conversions";
export * from "./references";
export * from "./sourceSemantics";
export { add, subtract, divideToScale, floorToStep, isMultipleOf } from "./decimalMath";
