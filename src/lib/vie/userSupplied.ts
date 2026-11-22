import type { Entitlement } from "./entitlements";

export const USER_SUPPLIED_CHANNELS = [
  "user-supplied:ohlcv:v1",
  "user-supplied:vie-json:v1",
] as const;

export type UserRightsBasis = "owned" | "licensed" | "public_domain" | "other_permission";

export interface UserRightsAttestation {
  id: string;
  userId: string;
  sourceName: string;
  basis: UserRightsBasis;
  permissionReference?: string;
  acknowledgedAt: string;
  statementVersion: "local-personal-data-v1";
  acknowledged: true;
}

/**
 * This is a per-file user declaration, not legal verification by FortaFlow.
 * The resulting row grants only personal/local operations and is bound to the file hash.
 */
export function userSuppliedEntitlement(input: {
  attestation: UserRightsAttestation;
  fileSha256: string;
}): Entitlement {
  const { attestation, fileSha256 } = input;
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(attestation.userId)) {
    throw new Error("A valid signed-in user UUID is required");
  }
  if (!["owned", "licensed", "public_domain", "other_permission"].includes(attestation.basis)) {
    throw new Error("A supported rights basis must be selected");
  }
  if (!/^[A-Za-z0-9_-]{1,80}$/.test(attestation.id)) {
    throw new Error("Attestation ID must be 1–80 safe characters");
  }
  if (!attestation.sourceName.trim() || attestation.sourceName.length > 200) {
    throw new Error("Source name must contain 1–200 characters");
  }
  if (!/^[a-f0-9]{64}$/i.test(fileSha256)) throw new Error("File SHA-256 must be 64 hex characters");
  if (!Number.isFinite(Date.parse(attestation.acknowledgedAt))) {
    throw new Error("Attestation timestamp is invalid");
  }
  if (
    (attestation.basis === "licensed" || attestation.basis === "other_permission") &&
    (!attestation.permissionReference?.trim() || attestation.permissionReference.length > 2000)
  ) {
    throw new Error("A valid permission reference (max 2,000 characters) is required");
  }
  if (attestation.acknowledged !== true || attestation.statementVersion !== "local-personal-data-v1") {
    throw new Error("The current personal-data rights declaration must be acknowledged");
  }

  const checkedAt = new Date(attestation.acknowledgedAt).toISOString();
  const reference = [
    `attestation=${attestation.id}`,
    `file_sha256=${fileSha256.toLowerCase()}`,
    `source=${attestation.sourceName.trim()}`,
    `basis=${attestation.basis}`,
    attestation.permissionReference ? `permission_ref=${attestation.permissionReference.trim()}` : null,
  ].filter((value): value is string => value !== null).join("; ");

  return {
    id: `USER-SUPPLIED-${attestation.id}-${fileSha256.slice(0, 12).toLowerCase()}`,
    provider: "user_supplied",
    venues: "any",
    productTypes: "any",
    datasets: ["klines"],
    channels: USER_SUPPLIED_CHANNELS,
    scope: { kind: "user", userId: attestation.userId },
    profiles: ["personal"],
    environments: ["local"],
    operations: ["ingest", "process", "store", "replay", "derive", "backtest", "display_personal"],
    territories: "any",
    retentionDays: null,
    attribution: null,
    effectiveFrom: checkedAt,
    expiresAt: null,
    evidence: { kind: "user_attestation", ref: reference, checkedAt },
    status: "approved_personal",
    restrictions: [
      "Rights are user-attested for this exact file hash; FortaFlow has not independently verified provider rights.",
      "Personal, local, non-commercial research and backtesting only.",
      "No customer display, multi-user access, redistribution, commercial use or commercial AI training.",
      "The user is responsible for confirming that the declared source and permission cover personal local storage and replay.",
    ],
  };
}
