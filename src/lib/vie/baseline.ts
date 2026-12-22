/**
 * FFR-067 / FFB-094 primary baseline: the ONE implementation in the codebase.
 *
 * It lives in `supabase/functions/vie-alerts/core/baseline.ts` because Edge Functions cannot
 * import from `src/`, while the app can import that dependency-free module. Anything in the
 * app or in future VIE research (FFB-094/095 profiles, event studies) that needs the
 * seven-day comparable baseline must import it from here, never re-implement it:
 * `tests/architecture/vie-baseline-canonical.test.ts` fails on a second implementation.
 *
 * This is a re-export only. It adds no research capability: FFB-094's research profiles,
 * secondary median/MAD feature, non-USD conversion and low-liquidity flag are not built.
 */
export {
  BASELINE_LOOKBACK_DAYS,
  computeBaseline,
  turnoverNumber,
  type Baseline,
  type ExclusionReason,
} from "../../../supabase/functions/vie-alerts/core/baseline.ts";
