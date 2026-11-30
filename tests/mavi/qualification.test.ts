/**
 * FFB-106 — provider qualification ledger: schema, rights, semantics, provenance, costs,
 * cross-instrument mapping, isolation and the no-activation boundary.
 *
 * The ledger is real research data (30 Nov 2026). Negative cases use mutated deep copies so
 * the validator is exercised against each rule independently.
 */
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

import {
  CUSTOMER_FACING_OPERATIONS,
  FEATURES,
  MVP_INSTRUMENTS,
  QUALIFICATION_LEDGER_VERSION,
  TERM_KEYS,
  customerFacingAllowed,
  effectiveRight,
  featureSupport,
  lookupRight,
  recordsFor,
  right,
  stateAfterEvidence,
  supportedFeatures,
  validateCost,
  validateLedger,
  validateRecord,
  type EvidenceRef,
  type QualificationLedger,
  type QualificationRecord,
} from "../../src/lib/mavi/qualification";
import {
  COSTS,
  E,
  LEDGER_AS_OF,
  MAVI_QUALIFICATION_LEDGER as L,
} from "../../src/lib/mavi/qualificationLedger";
import { REFERENCE_PRODUCTS } from "../../src/lib/mavi/references";
import { decimal } from "../../src/lib/vie/decimal";
import { OPERATIONS } from "../../src/lib/vie/entitlements";

const byId = (id: string): QualificationRecord => {
  const r = L.records.find((x) => x.id === id);
  if (!r) throw new Error(`no record ${id}`);
  return r;
};
const clone = <T>(x: T): T => structuredClone(x);
const rules = (r: QualificationRecord) => validateRecord(r, L.asOf).map((p) => p.rule);
const messages = (r: QualificationRecord) =>
  validateRecord(r, L.asOf)
    .map((p) => p.message)
    .join(" | ");
const contract: EvidenceRef = {
  kind: "executed_contract",
  ref: "contract:test",
  date: "2026-11-30",
};

/** A synthetic record with every MVP operation approved by a (test) executed contract. */
function fullyApproved(): QualificationRecord {
  const r = clone(byId("lmax-rt-eurusd"));
  r.provider = "Test Venue";
  for (const op of OPERATIONS) r.rights[op] = right("approved", [contract], ["test"]);
  r.terms.territory = { value: "worldwide", evidence: contract };
  r.exactSymbol = { value: "EUR/USD", evidence: contract };
  r.dataset.history = { value: "10 years", evidence: contract };
  r.status = "qualified";
  r.blockers = [];
  return r;
}

describe("schema: the ledger is complete and valid", () => {
  test("the real ledger passes every rule", () => {
    expect(validateLedger(L)).toEqual([]);
    expect(L.version).toBe(QUALIFICATION_LEDGER_VERSION);
    expect(L.asOf).toBe(LEDGER_AS_OF);
  });
  test("AC-1/AC-8: every record states all 12 operations and every commercial term", () => {
    for (const r of L.records) {
      expect(Object.keys(r.rights).sort()).toEqual([...OPERATIONS].sort());
      expect(Object.keys(r.terms).sort()).toEqual([...TERM_KEYS].sort());
      expect(r.provider && r.product && r.venue && r.channel && r.dataset.name).toBeTruthy();
    }
  });
  test("all three MVP instruments are assessed independently, including silver", () => {
    expect([...MVP_INSTRUMENTS]).toEqual(["EURUSD", "XAUUSD", "XAGUSD"]);
    for (const i of MVP_INSTRUMENTS) {
      const rs = recordsFor(L, i);
      expect(rs.length).toBeGreaterThanOrEqual(10);
      // Each instrument has its own broker, futures and vendor rows — none shared.
      expect(rs.some((r) => r.productType === "broker_cfd")).toBe(true);
      expect(rs.some((r) => r.productType === "futures")).toBe(true);
      expect(rs.every((r) => r.instrument === i)).toBe(true);
    }
  });
  test("record ids are unique and every cost reference resolves", () => {
    const dup = clone(L);
    dup.records.push(clone(dup.records[0]!));
    expect(validateLedger(dup).map((p) => p.rule)).toContain("id");
    const bad = clone(L);
    bad.records[0]!.costIds = ["nope"];
    expect(validateLedger(bad).map((p) => p.rule)).toContain("cost.ref");
    const ver = clone(L) as unknown as { version: string };
    ver.version = "mavi-qual-0";
    expect(validateLedger(ver as unknown as QualificationLedger).map((p) => p.rule)).toContain(
      "version",
    );
  });
});

describe("no approval exists, and none can be manufactured", () => {
  test("no record is qualified and no operation is approved on 30 Nov 2026", () => {
    for (const r of L.records) {
      expect(r.status).not.toBe("qualified");
      for (const op of OPERATIONS) expect(r.rights[op].state).not.toBe("approved");
    }
  });
  test("AC-13: no customer-facing use is allowed for any record", () => {
    for (const r of L.records)
      for (const op of OPERATIONS) expect(customerFacingAllowed(r, op, L.asOf)).toBe(false);
  });
  test("an approval needs an executed contract", () => {
    const r = clone(byId("mh-swfx-xauusd"));
    r.rights.display_customer = right("approved", [E.mhProposed], ["x"]);
    expect(messages(r)).toContain("display_customer approved without an executed contract");
    r.rights.display_customer = right("approved", [E.lmax23], ["x"]);
    expect(rules(r)).toContain("rights.approval");
  });
  test("synthetic fixtures cannot satisfy commercial approval", () => {
    const r = fullyApproved();
    r.provider = "synthetic:fixture";
    expect(rules(r)).toContain("rights.synthetic");
    const s = fullyApproved();
    s.rights.ingest = right("approved", [
      contract,
      { kind: "synthetic_fixture", ref: "f", date: "2026-11-30" },
    ]);
    expect(rules(s)).toContain("rights.synthetic");
  });
  test("an approval with unknown territory is refused", () => {
    const r = fullyApproved();
    r.terms.territory = { value: null, evidence: null };
    expect(messages(r)).toContain("territory is unknown");
  });
  test("qualified requires every MVP operation approved, the symbol, history and no blockers", () => {
    const ok = fullyApproved();
    expect(validateRecord(ok, L.asOf)).toEqual([]);
    expect(customerFacingAllowed(ok, "display_customer", L.asOf)).toBe(true);
    const missing = fullyApproved();
    missing.rights.backtest = right("conditional", [E.lmax23], ["x"]);
    expect(messages(missing)).toContain("qualified requires backtest approved");
    const blocked = fullyApproved();
    blocked.blockers = ["x"];
    expect(messages(blocked)).toContain("cannot be qualified");
    const noHistory = fullyApproved();
    noHistory.dataset.history = { value: null, evidence: null };
    expect(messages(noHistory)).toContain("sourced history");
  });
  test("incomplete records must name their blockers", () => {
    const r = clone(byId("cme-gc-xauusd"));
    r.blockers = [];
    expect(messages(r)).toContain("must list its blockers");
  });
});

describe("unknown, conditional, expired and revoked rights", () => {
  const vendor = E.lmax23;
  test("evidence moves state conservatively; only an executed contract approves", () => {
    expect(stateAfterEvidence("unknown", vendor, true)).toBe("conditional");
    expect(stateAfterEvidence("unknown", E.mhProposed, true)).toBe("conditional");
    expect(stateAfterEvidence("unknown", E.ice23, false)).toBe("denied");
    expect(stateAfterEvidence("conditional", contract, true)).toBe("approved");
    expect(stateAfterEvidence("pending_review", E.mhOwner, true)).toBe("pending_review");
    expect(stateAfterEvidence("unknown", E.cmeFees, true)).toBe("unknown");
    expect(stateAfterEvidence("revoked", vendor, true)).toBe("revoked");
    expect(stateAfterEvidence("expired", E.mhProposed, true)).toBe("expired");
    expect(stateAfterEvidence("revoked", contract, true)).toBe("approved");
  });
  test("AC-14: an API key or a downloaded sample never changes the state", () => {
    const key: EvidenceRef = { kind: "api_access", ref: "key issued", date: "2026-11-30" };
    const sample: EvidenceRef = { kind: "sample_download", ref: "sample.csv", date: "2026-11-30" };
    for (const s of ["unknown", "pending_review", "conditional", "denied"] as const) {
      expect(stateAfterEvidence(s, key, true)).toBe(s);
      expect(stateAfterEvidence(s, sample, true)).toBe(s);
    }
  });
  test("an approval past its expiry reads as expired and fails validation if still marked approved", () => {
    const entry = right("approved", [contract], ["x"], "2026-11-01");
    expect(effectiveRight(entry, "2026-11-30")).toBe("expired");
    expect(effectiveRight(entry, "2026-10-31")).toBe("approved");
    const r = fullyApproved();
    r.rights.store = entry;
    expect(rules(r)).toContain("rights.expired");
    expect(
      customerFacingAllowed(
        { ...r, rights: { ...r.rights, display_customer: entry } },
        "display_customer",
        L.asOf,
      ),
    ).toBe(false);
  });
  test("conditional and denied need written evidence; conditional needs conditions", () => {
    const r = clone(byId("lmax-flow-eurusd"));
    r.rights.alert = right("conditional", [], []);
    expect(messages(r)).toContain("alert is conditional without evidence");
    r.rights.alert = right("conditional", [E.lmaxPage], ["x"]);
    expect(messages(r)).toContain("without written evidence");
    r.rights.alert = right("conditional", [E.lmax23], []);
    expect(messages(r)).toContain("states no condition");
    r.rights.alert = right("revoked", []);
    expect(messages(r)).toContain("alert is revoked without evidence");
  });
  test("conflicting vendor answers stay pending review (Twelve Data backtesting)", () => {
    const td = byId("twelvedata-xauusd");
    expect(td.rights.backtest.state).toBe("pending_review");
    expect(td.rights.backtest.evidence.map((e) => e.ref)).toEqual([E.td23.ref, E.td24.ref]);
  });
});

describe("exact identity: provider × product × instrument × dataset × channel", () => {
  test("wildcards and blanks are refused", () => {
    for (const field of ["provider", "product", "venue", "channel"] as const) {
      const r = clone(byId("mh-swfx-xagusd"));
      r[field] = "*";
      expect(messages(r)).toContain(`${field} must be exact`);
    }
    const d = clone(byId("mh-swfx-xagusd"));
    d.dataset.name = "any";
    expect(messages(d)).toContain("dataset must be exact");
  });
  test("instruments outside the MVP are refused", () => {
    const r = clone(byId("mh-swfx-xauusd")) as unknown as { instrument: string };
    r.instrument = "XPTUSD";
    expect(messages(r as unknown as QualificationRecord)).toContain("not a MAVI MVP instrument");
  });
  test("a right never transfers across channel, dataset or instrument", () => {
    const r = byId("lmax-rt-eurusd");
    const key = {
      provider: r.provider,
      product: r.product,
      instrument: r.instrument,
      dataset: r.dataset.name,
      channel: r.channel,
    };
    expect(lookupRight(L, key, "derive")).toBe("conditional");
    expect(lookupRight(L, { ...key, channel: "WebSocket" }, "derive")).toBe("unknown");
    expect(lookupRight(L, { ...key, dataset: "Flow Trade data" }, "derive")).toBe("unknown");
    expect(lookupRight(L, { ...key, instrument: "XAGUSD", dataset: "nope" }, "derive")).toBe(
      "unknown",
    );
  });
  test("evidence must be dated and not in the future", () => {
    const r = clone(byId("mh-swfx-xauusd"));
    r.rights.ingest = right("conditional", [{ ...E.mhProposed, date: "2026-12-01" }], ["x"]);
    expect(messages(r)).toContain("after 2026-11-30");
    r.rights.ingest = right("conditional", [{ ...E.mhProposed, date: "30/11/2026" }], ["x"]);
    expect(rules(r)).toContain("evidence.date");
  });
});

describe("coverage and history", () => {
  test("a stated fact needs a source", () => {
    const r = clone(byId("lbma-trade-data-xauusd"));
    r.dataset.history = { value: "since 2019", evidence: null };
    expect(messages(r)).toContain("history is stated without a source");
  });
  test("relative activity needs a sourced history baseline", () => {
    expect(featureSupport(byId("lmax-hist-eurusd"), "relative_activity").supported).toBe(true);
    const mt5 = featureSupport(byId("mt5-broker-xagusd"), "relative_activity");
    expect(mt5.supported).toBe(false);
    expect(mt5.reasons.join()).toContain("history depth unknown");
  });
  test("AC-2: FX Tape+ is four named CLOBs, never a global tape; the 55-pair series is separate", () => {
    const tape = byId("cme-fx-tape-plus-eurusd");
    expect(tape.coverageScope).toBe("venue_set");
    expect(tape.venueSet).toEqual(["CME FX futures", "EBS Market", "FX Link", "FX Spot+"]);
    expect(tape.limitations.join()).toContain("NOT a complete global OTC FX tape");
    const fx55 = byId("cme-historical-fx-55-eurusd");
    expect(fx55.limitations.join()).toContain("NOT 55-pair FX Tape+ executed-volume coverage");
    expect(supportedFeatures(fx55)).toEqual([]);
    const v = clone(tape);
    v.venueSet = null;
    expect(messages(v)).toContain("must name its venues");
  });
  test("no source claims global coverage", () => {
    for (const r of L.records) expect(r.coverageScope).not.toMatch(/global/);
  });
});

describe("quote and volume semantics", () => {
  test("Market History metals volume is quoted size, never executed volume", () => {
    for (const id of ["mh-swfx-xauusd", "mh-swfx-xagusd"]) {
      const r = byId(id);
      expect(r.dataset.quantityUnit.value).toContain("quoted size");
      expect(r.dataset.measures).not.toContain("EXECUTED_TRADE_VOLUME");
      expect(featureSupport(r, "executed_volume").supported).toBe(false);
      expect(featureSupport(r, "quoted_size").supported).toBe(true);
      expect(r.productType).toBe("vendor_cfd_quote");
    }
  });
  test("a VWAP reference rate is not an executed-volume feed or an executable quote", () => {
    const r = byId("finfeed-ref-xagusd");
    expect(supportedFeatures(r)).toEqual(["vwap_reference"]);
    expect(featureSupport(r, "transaction_vwap").supported).toBe(false);
    const bad = clone(r);
    bad.dataset.measures = ["EXECUTED_TRADE_VOLUME"];
    expect(messages(bad)).toContain("EXECUTED_TRADE_VOLUME without executed trade quantity");
    bad.dataset.capabilities.tradeQuantity = true;
    expect(messages(bad)).toContain("VWAP reference rate is not an executed-volume feed");
  });
  test("transaction VWAP needs trade prices and quantities", () => {
    expect(featureSupport(byId("lmax-flow-eurusd"), "transaction_vwap").reasons.join()).toContain(
      "prices and quantities",
    );
  });
  test("AC-5: no source has a verified aggressor side, so CVD and footprint are unavailable everywhere", () => {
    for (const r of L.records) {
      expect(r.dataset.capabilities.aggressorSide).not.toBe("verified");
      expect(featureSupport(r, "cvd").supported).toBe(false);
      expect(featureSupport(r, "footprint").supported).toBe(false);
    }
    const flow = featureSupport(byId("lmax-flow-eurusd"), "cvd");
    expect(flow.reasons).toContain("aggressor side is unverified");
  });
  test("broker tick activity only from a broker feed; never relabelled as executed", () => {
    const mt5 = byId("mt5-broker-xauusd");
    expect(supportedFeatures(mt5)).toContain("broker_tick_activity");
    expect(featureSupport(mt5, "executed_volume").supported).toBe(false);
    const lmax = clone(byId("lmax-rt-xauusd"));
    lmax.dataset.measures = ["BROKER_TICK_ACTIVITY"];
    expect(messages(lmax)).toContain("BROKER_TICK_ACTIVITY outside a broker feed");
  });
  test("depth and imbalance need a multi-level book (a quoted size is not depth)", () => {
    expect(featureSupport(byId("lmax-rt-xagusd"), "depth_imbalance").supported).toBe(true);
    expect(featureSupport(byId("mh-swfx-xagusd"), "order_book_depth").supported).toBe(false);
  });
  test("undocumented capabilities are potential, never supported (CME datasets)", () => {
    const gc = featureSupport(byId("cme-gc-xauusd"), "executed_volume");
    expect(gc).toMatchObject({ supported: false, potential: true });
    expect(gc.reasons.join()).toContain("not verified against the dataset");
  });
  test("AC-4: LMAX real-time book and delayed Flow are separate records with their own timing", () => {
    const rt = byId("lmax-rt-eurusd");
    const flow = byId("lmax-flow-eurusd");
    expect(rt.dataset.temporalClass).toBe("real_time");
    expect(flow.dataset.temporalClass).toBe("delayed_intraday");
    expect(flow.dataset.publicationDelaySec.value).toBe(300);
    expect(flow.limitations.join()).toContain("never real-time scalping data");
    const bad = clone(flow);
    bad.dataset.temporalClass = "real_time";
    expect(messages(bad)).toContain("cannot have a 300s publication delay");
    const bad2 = clone(flow);
    bad2.dataset.publicationDelaySec = { value: 0, evidence: E.lmaxPage };
    expect(messages(bad2)).toContain("must state a non-zero delay");
    // Metals' delay class is not assumed to be "major".
    expect(byId("lmax-flow-xauusd").dataset.publicationDelaySec.value).toBeNull();
  });
  test("AC-10: LBMA, ICE benchmarks and COT are context, not intraday feeds", () => {
    for (const id of [
      "lbma-trade-data-xauusd",
      "lbma-trade-data-xagusd",
      "ice-iba-lbma-price-xauusd",
      "cftc-cot-gc-xauusd",
      "cftc-cot-si-xagusd",
      "cftc-cot-6e-eurusd",
    ]) {
      const r = byId(id);
      expect(r.status).toBe("context_only");
      for (const f of FEATURES.filter(
        (x) => x !== "aggregated_turnover" && x !== "positioning_context",
      ))
        expect(featureSupport(r, f).supported).toBe(false);
    }
    const q = clone(byId("cftc-cot-gc-xauusd"));
    q.status = "qualified";
    expect(messages(q)).toContain("context data cannot be qualified");
    const c = clone(byId("lmax-rt-eurusd"));
    c.status = "context_only";
    expect(messages(c)).toContain("context_only is for daily/weekly context data");
  });
  test("AC-11: scheduled publications are ingested by actual release time", () => {
    for (const r of L.records.filter((x) => x.productType === "positioning_report")) {
      expect(r.releasePolicy).toBe("actual_release_timestamp");
      expect(r.limitations.join()).toContain("semiweekly");
    }
  });
});

describe("broker-symbol provenance (AC-6, AC-7)", () => {
  test("broker records stay blocked until the exact server's symbol properties are exported", () => {
    for (const i of MVP_INSTRUMENTS) {
      const r = byId(`mt5-broker-${i.toLowerCase()}`);
      expect(r.status).toBe("blocked");
      expect(r.broker!.server.value).toBeNull();
      expect(r.blockers.join()).toContain("exact server");
      expect(r.blockers.join()).toContain("tick_volume / real_volume population");
      const promoted = clone(r);
      promoted.status = "conditional";
      expect(messages(promoted)).toContain("status must be blocked");
    }
  });
  test("symbol properties without the server they came from are refused", () => {
    const r = clone(byId("mt5-broker-xauusd"));
    r.broker!.symbolProperties = {
      value: { SYMBOL_TRADE_CONTRACT_SIZE: "100" },
      evidence: E.mql5Rates,
    };
    expect(messages(r)).toContain("without the exact server");
  });
  test("only broker records carry broker provenance; broker records require it", () => {
    const r = clone(byId("cme-gc-xauusd"));
    r.broker = clone(byId("mt5-broker-xauusd").broker);
    expect(messages(r)).toContain("only broker records carry broker provenance");
    const b = clone(byId("mt5-broker-xauusd"));
    b.broker = null;
    expect(messages(b)).toContain("needs broker provenance");
  });
  test("real_volume and buy/sell tick flags are not treated as executed or aggressor data", () => {
    const r = byId("mt5-broker-eurusd");
    expect(r.dataset.capabilities.tradeQuantity).toBe(false);
    expect(r.dataset.capabilities.aggressorSide).toBe("absent");
    expect(r.limitations.join()).toContain("real_volume is not executed market volume");
  });
  test("AC-7: GC/MGC (and SI/SIL, 6E) specs are CME-verified; broker XAUUSD is assessed separately", () => {
    for (const root of ["6E", "GC", "MGC", "SI", "SIL"] as const) {
      const t = REFERENCE_PRODUCTS[root];
      for (const f of [
        t.contractSize,
        t.quotation,
        t.minimumTick,
        t.session,
        t.listingRule,
        t.terminationRule,
      ])
        expect(f.provenance).toBe("verified");
      expect(t.contractSize.ref).toContain("cmegroup.com");
    }
    expect(REFERENCE_PRODUCTS.GC.minimumTick.value).toEqual({
      tick: decimal("0.1"),
      valueUsd: decimal("10"),
    });
    expect(REFERENCE_PRODUCTS.MGC.minimumTick.value).toEqual({
      tick: decimal("0.1"),
      valueUsd: decimal("1"),
    });
    expect(REFERENCE_PRODUCTS.SIL.contractSize.value).toBe(decimal("1000"));
    expect(byId("mt5-broker-xauusd").status).toBe("blocked");
  });
});

describe("costs and quotation reconciliation (AC-12)", () => {
  const cost = (id: string) => COSTS.find((c) => c.id === id)!;
  test("the $99 and $125 Market History quotes stay distinct, dated and unaccepted", () => {
    const b = cost("mh-option-b");
    const x = cost("mh-option-b-expanded");
    expect([b.amount, b.quotedAt, b.basis]).toEqual(["99", "2026-11-22", "vendor_quote"]);
    expect([x.amount, x.quotedAt, x.basis]).toEqual(["125", "2026-11-30", "proposed_agreement"]);
    expect(x.supersedes).toBe("mh-option-b");
    expect(b.accepted || x.accepted).toBe(false);
    expect(b.scope).not.toContain("metals");
    expect(x.scope).toContain("commodities/global");
  });
  test("CME's figure is a preliminary per-DCM minimum, and both DCMs are needed", () => {
    const c = cost("cme-derived-data");
    expect([c.amount, c.period, c.basis]).toEqual(["12500", "quarter", "preliminary_indication"]);
    const dcms = new Set(
      L.records
        .filter((r) => r.provider === "CME Group" && r.productType === "futures")
        .map((r) => r.venue.split(" ")[0]),
    );
    expect([...dcms].sort()).toEqual(["CME", "COMEX"]);
    expect(Number(c.amount) * dcms.size).toBe(25000);
  });
  test("AC-9: CME records carry both the derived-data and the non-display cost", () => {
    for (const r of L.records.filter(
      (x) => x.provider === "CME Group" && x.productType === "futures",
    ))
      expect(r.costIds).toEqual(["cme-derived-data", "cme-non-display-c"]);
    expect(cost("cme-non-display-c").basis).toBe("search_snippet");
  });
  test("every cost has currency, date, basis and all components; nothing is accepted", () => {
    for (const c of COSTS) {
      expect(validateCost(c, L.asOf)).toEqual([]);
      expect(c.accepted).toBe(false);
    }
    const bad = { ...cost("lmax-data"), currency: "usd", quotedAt: "Nov 23" };
    expect(
      validateCost(bad, L.asOf)
        .map((p) => p.rule)
        .sort(),
    ).toEqual(["cost.currency", "cost.date"]);
    expect(
      validateCost({ ...cost("mh-option-b"), accepted: true }, L.asOf).map((p) => p.rule),
    ).toContain("cost.accepted");
    expect(
      validateCost({ ...cost("mh-option-b"), period: "unknown" }, L.asOf).map((p) => p.rule),
    ).toContain("cost.period");
    expect(
      validateCost({ ...cost("mh-option-b"), amount: "99 USD" }, L.asOf).map((p) => p.rule),
    ).toContain("cost.amount");
  });
});

describe("cross-instrument mapping regression", () => {
  test("CME futures records map to the FFB-105 reference templates and their instrument", () => {
    const map: Record<string, string> = {
      "6E": "EURUSD",
      GC: "XAUUSD",
      MGC: "XAUUSD",
      SI: "XAGUSD",
      SIL: "XAGUSD",
    };
    for (const [root, inst] of Object.entries(map)) {
      const r = byId(`cme-${root.toLowerCase()}-${inst.toLowerCase()}`);
      const t = REFERENCE_PRODUCTS[root as keyof typeof REFERENCE_PRODUCTS];
      expect(`${t.base}${t.quote}`).toBe(inst);
      expect(r.exactSymbol.value).toContain(root);
      expect(r.limitations.join()).toContain("never global OTC spot volume");
    }
  });
  test("vendor CFD quotes, venue books and futures never share an identity", () => {
    for (const i of MVP_INSTRUMENTS) {
      const ids = recordsFor(L, i).map((r) => r.id);
      expect(new Set(ids).size).toBe(ids.length);
    }
    expect(byId("mh-swfx-xauusd").limitations.join()).toContain("not COMEX GC/MGC or SI/SIL");
  });
});

describe("isolation and the no-activation boundary", () => {
  const SRC = join(import.meta.dir, "../../src");
  const SUPA = join(import.meta.dir, "../../supabase");
  const walk = (dir: string): string[] =>
    readdirSync(dir).flatMap((f) => {
      const p = join(dir, f);
      return statSync(p).isDirectory() ? walk(p) : /\.(ts|tsx)$/.test(f) ? [p] : [];
    });
  test("no runtime module imports the qualification ledger (it cannot become an entitlement system)", () => {
    for (const f of [...walk(SRC), ...walk(SUPA)]) {
      if (f.includes("/src/lib/mavi/")) continue;
      expect(readFileSync(f, "utf8")).not.toMatch(/mavi\/qualification/);
    }
  });
  test("the ledger exposes no conversion to a VIE entitlement", () => {
    const src = readFileSync(join(SRC, "lib/mavi/qualification.ts"), "utf8");
    expect(src).not.toMatch(
      /approved_commercial|approved_personal|EntitlementRegistry|: Entitlement\b/,
    );
  });
  test("no credentials or keys are recorded in the ledger", () => {
    const src = readFileSync(join(SRC, "lib/mavi/qualificationLedger.ts"), "utf8");
    expect(src).not.toMatch(
      /api[_-]?key\s*[:=]|secret\s*[:=]|password|sk_live|Bearer\s+[A-Za-z0-9]/i,
    );
  });
  test("customer-facing operations are a subset of the VIE vocabulary", () => {
    for (const op of CUSTOMER_FACING_OPERATIONS) expect(OPERATIONS).toContain(op);
  });
});
