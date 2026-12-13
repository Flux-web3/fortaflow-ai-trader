/**
 * VIE v1 entitlements (FFB-092 §5): who may do what with which data, and why.
 *
 * Three tracks that never substitute for each other:
 *   - personal:   one owner's own research (`approved_personal`, user-scoped)
 *   - commercial: multi-tenant, customer-facing (`approved_commercial`, contract evidence only)
 *   - synthetic:  generated test data (`synthetic_only`, provider "synthetic" only)
 *
 * Deny by default. Every decision names the rule that produced it and the evidence it rests
 * on, so an allow or a deny can be audited after the fact. The registry validates its own
 * rows on load: a commercial approval without a contract, or a personal approval that grants
 * a customer-facing operation, is refused before it can authorise anything.
 */
import type { ProductType, VenueId } from "./instrument";

export const ENTITLEMENT_STATUSES = [
  "approved_personal",
  "approved_commercial",
  "restricted",
  "pending_review",
  "revoked",
  "expired",
  "synthetic_only",
] as const;
export type EntitlementStatus = (typeof ENTITLEMENT_STATUSES)[number];

export type Profile = "personal" | "commercial" | "development";
export type Environment = "local" | "staging" | "production";

export const OPERATIONS = [
  "ingest",
  "process",
  "store",
  "replay",
  "derive",
  "backtest",
  "alert",
  "display_personal",
  "display_customer",
  "export",
  "redistribute",
  "ai_process",
] as const;
export type Operation = (typeof OPERATIONS)[number];

/** Operations that only a commercial licence can grant. */
export const COMMERCIAL_ONLY_OPERATIONS: readonly Operation[] = [
  "display_customer",
  "redistribute",
];

export type EvidenceKind =
  | "contract"
  | "published_terms"
  | "provider_statement"
  | "search_snippet"
  | "internal"
  | "user_attestation";

export interface Evidence {
  kind: EvidenceKind;
  /** Where the evidence is: a document anchor, URL or message id. */
  ref: string;
  /** ISO date the evidence was read. */
  checkedAt: string;
}

export type EntitlementScope =
  { kind: "user"; userId: string } | { kind: "tenant_all" } | { kind: "project" };

export interface Entitlement {
  id: string;
  provider: string;
  venues: readonly VenueId[] | "any";
  productTypes: readonly ProductType[] | "any";
  /** e.g. "klines", "agg_trades"; "*" for every dataset of the provider. */
  datasets: readonly string[];
  channels: readonly string[] | "any";
  scope: EntitlementScope;
  profiles: readonly Profile[];
  environments: readonly Environment[];
  operations: readonly Operation[];
  territories: readonly string[] | "any";
  retentionDays: number | null;
  attribution: string | null;
  effectiveFrom: string;
  expiresAt: string | null;
  evidence: Evidence;
  status: EntitlementStatus;
  /** Plain-language restrictions, shown with every decision. */
  restrictions: readonly string[];
}

export interface AccessRequest {
  provider: string;
  dataset: string;
  operation: Operation;
  profile: Profile;
  environment: Environment;
  venue?: VenueId;
  productType?: ProductType;
  channel?: string;
  /** The requesting user; required for user-scoped (personal) entitlements. */
  userId?: string;
  territory?: string;
  at: Date;
}

export type DenyReason =
  | "no_entitlement"
  | "status_denies"
  | "not_yet_effective"
  | "expired"
  | "profile_not_granted"
  | "environment_not_granted"
  | "operation_not_granted"
  | "scope_mismatch"
  | "territory_not_granted"
  | "personal_cannot_grant_commercial";

export interface Decision {
  allowed: boolean;
  /** "granted" when allowed, otherwise the reason of the closest candidate. */
  reason: "granted" | DenyReason;
  entitlementId: string | null;
  status: EntitlementStatus | null;
  evidence: Evidence | null;
  restrictions: readonly string[];
  /** Every candidate considered and why each was or was not used: the audit trail. */
  evaluated: ReadonlyArray<{ id: string; reason: "granted" | DenyReason }>;
  request: AccessRequest;
}

export class RegistryError extends Error {
  override name = "RegistryError";
}

const PERSONAL_EVIDENCE: readonly EvidenceKind[] = [
  "contract",
  "published_terms",
  "provider_statement",
];

function validate(e: Entitlement): void {
  const where = `entitlement ${e.id}`;
  if (!e.id) throw new RegistryError("entitlement without id");
  if (Number.isNaN(Date.parse(e.effectiveFrom))) throw new RegistryError(`${where}: effectiveFrom`);
  if (e.expiresAt !== null && Number.isNaN(Date.parse(e.expiresAt))) {
    throw new RegistryError(`${where}: expiresAt`);
  }
  if (!e.evidence.ref) throw new RegistryError(`${where}: evidence reference is required`);
  for (const op of e.operations) {
    if (!(OPERATIONS as readonly string[]).includes(op))
      throw new RegistryError(`${where}: op ${op}`);
  }
  switch (e.status) {
    case "approved_commercial":
      if (e.evidence.kind !== "contract") {
        throw new RegistryError(`${where}: a commercial approval needs written contract evidence`);
      }
      if (e.scope.kind === "user") {
        throw new RegistryError(`${where}: a commercial approval is not user-scoped`);
      }
      break;
    case "approved_personal": {
      const userAttested = e.provider === "user_supplied" && e.evidence.kind === "user_attestation";
      if (
        (!PERSONAL_EVIDENCE.includes(e.evidence.kind) && !userAttested) ||
        (e.provider === "user_supplied" && !userAttested) ||
        (e.evidence.kind === "user_attestation" && e.provider !== "user_supplied")
      ) {
        throw new RegistryError(
          `${where}: ${e.evidence.kind} evidence cannot approve personal use for provider ${e.provider}`,
        );
      }
      if (userAttested) {
        const allowed: readonly Operation[] = [
          "ingest",
          "process",
          "store",
          "replay",
          "derive",
          "backtest",
          "display_personal",
        ];
        if (e.operations.some((op) => !allowed.includes(op))) {
          throw new RegistryError(
            `${where}: user-attested data grants only local personal operations`,
          );
        }
      }
      if (userAttested && e.environments.some((env) => env !== "local")) {
        throw new RegistryError(`${where}: user-attested data is local-only`);
      }
      if (e.scope.kind !== "user") {
        throw new RegistryError(`${where}: a personal approval is scoped to one user`);
      }
      if (e.profiles.some((p) => p !== "personal")) {
        throw new RegistryError(`${where}: a personal approval grants only the personal profile`);
      }
      for (const op of COMMERCIAL_ONLY_OPERATIONS) {
        if (e.operations.includes(op)) {
          throw new RegistryError(`${where}: a personal approval cannot grant ${op}`);
        }
      }
      break;
    }
    case "synthetic_only":
      if (e.provider !== "synthetic") {
        throw new RegistryError(`${where}: synthetic_only applies only to provider "synthetic"`);
      }
      break;
    default:
      break;
  }
}

const matchesList = <T extends string>(list: readonly T[] | "any", value: T | undefined): boolean =>
  list === "any" || (value !== undefined && list.includes(value));

function candidateFor(e: Entitlement, r: AccessRequest): boolean {
  if (e.provider !== r.provider) return false;
  if (!(e.datasets.includes("*") || e.datasets.includes(r.dataset))) return false;
  // A scoped row must never become broader because the caller omitted a dimension.
  if (!matchesList(e.venues, r.venue)) return false;
  if (!matchesList(e.productTypes, r.productType)) return false;
  if (!matchesList(e.channels, r.channel)) return false;
  return true;
}

function evaluate(e: Entitlement, r: AccessRequest): "granted" | DenyReason {
  const granting =
    e.status === "approved_personal" ||
    e.status === "approved_commercial" ||
    e.status === "synthetic_only";
  if (!granting) return "status_denies";
  const at = r.at.getTime();
  if (at < Date.parse(e.effectiveFrom)) return "not_yet_effective";
  if (e.expiresAt !== null && at >= Date.parse(e.expiresAt)) return "expired";
  if (e.status === "approved_personal" && r.profile === "commercial") {
    return "personal_cannot_grant_commercial";
  }
  if (!e.profiles.includes(r.profile)) return "profile_not_granted";
  if (!e.environments.includes(r.environment)) return "environment_not_granted";
  if (e.scope.kind === "user" && e.scope.userId !== r.userId) return "scope_mismatch";
  if (!e.operations.includes(r.operation)) return "operation_not_granted";
  if (
    e.territories !== "any" &&
    (r.territory === undefined || !e.territories.includes(r.territory))
  ) {
    return "territory_not_granted";
  }
  return "granted";
}

/** Closer-to-granted reasons are reported in preference to "this row does not apply at all". */
const DENY_RANK: readonly DenyReason[] = [
  "operation_not_granted",
  "territory_not_granted",
  "scope_mismatch",
  "environment_not_granted",
  "profile_not_granted",
  "personal_cannot_grant_commercial",
  "expired",
  "not_yet_effective",
  "status_denies",
  "no_entitlement",
];

export class EntitlementRegistry {
  private readonly rows: readonly Entitlement[];

  constructor(entitlements: readonly Entitlement[]) {
    const ids = new Set<string>();
    for (const e of entitlements) {
      validate(e);
      if (ids.has(e.id)) throw new RegistryError(`duplicate entitlement ${e.id}`);
      ids.add(e.id);
    }
    this.rows = Object.freeze([...entitlements]);
  }

  get entitlements(): readonly Entitlement[] {
    return this.rows;
  }

  authorise(request: AccessRequest): Decision {
    const candidates = this.rows.filter((e) => candidateFor(e, request));
    const evaluated = candidates.map((e) => ({ id: e.id, reason: evaluate(e, request) }));
    const granted = evaluated.find((x) => x.reason === "granted");
    const pick =
      granted ??
      [...evaluated].sort(
        (a, b) =>
          DENY_RANK.indexOf(a.reason as DenyReason) - DENY_RANK.indexOf(b.reason as DenyReason),
      )[0];
    const row = pick ? candidates.find((e) => e.id === pick.id) : undefined;
    return {
      allowed: granted !== undefined,
      reason: pick ? pick.reason : "no_entitlement",
      entitlementId: row?.id ?? null,
      status: row?.status ?? null,
      evidence: row?.evidence ?? null,
      restrictions: row?.restrictions ?? [],
      evaluated,
      request,
    };
  }
}

export class EntitlementDenied extends Error {
  constructor(readonly decision: Decision) {
    super(
      `Data use denied (${decision.reason}) for ${decision.request.provider}/` +
        `${decision.request.dataset} → ${decision.request.operation} ` +
        `[profile ${decision.request.profile}, ${decision.request.environment}]`,
    );
    this.name = "EntitlementDenied";
  }
}

/** authorise() that throws, for paths that must not continue on a deny. */
export function requireEntitlement(
  registry: EntitlementRegistry,
  request: AccessRequest,
): Decision {
  const decision = registry.authorise(request);
  if (!decision.allowed) throw new EntitlementDenied(decision);
  return decision;
}
