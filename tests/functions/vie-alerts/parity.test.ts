/**
 * The Edge Function core cannot import from src/, so it carries its own copy of the VIE
 * vocabulary. This test fails the moment the copies drift from src/lib/vie.
 */
import { expect, test } from "bun:test";
import { PRODUCT_TYPES, VENUES } from "../../../src/lib/vie/instrument";
import { DATA_QUALITY as APP_QUALITY } from "../../../src/lib/vie/quality";
import {
  ALERT_PRODUCTS,
  ALERT_VENUES,
  DATA_QUALITY,
} from "../../../supabase/functions/vie-alerts/core/types.ts";

test("data-quality states match src/lib/vie/quality.ts exactly", () => {
  expect([...DATA_QUALITY]).toEqual([...APP_QUALITY]);
});

test("alert venues and products are a subset of the VIE catalogue, crypto only", () => {
  for (const v of ALERT_VENUES) expect(VENUES as readonly string[]).toContain(v);
  for (const p of ALERT_PRODUCTS) expect(PRODUCT_TYPES as readonly string[]).toContain(p);
  expect(ALERT_VENUES as readonly string[]).not.toContain("fx_otc");
  expect(ALERT_PRODUCTS as readonly string[]).not.toContain("fx_spot");
  expect(ALERT_PRODUCTS as readonly string[]).not.toContain("inverse_perpetual");
});
