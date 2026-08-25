import { KeyRound, ShieldCheck, ShieldX } from "lucide-react";
import { cn } from "@/lib/utils";
import type { PublicDescriptor } from "@/lib/types";

/**
 * The three-permission statement, shown before a trader is asked for a key.
 *
 * WHY THIS IS A COMPONENT AND NOT A SENTENCE IN A FORM
 * "Read only" is a claim, and a claim in small grey text next to a password field is
 * not believed by exactly the people whose keys are worth most. The distinction that
 * actually matters to an exchange user is three-way — read, trade, withdraw — and
 * every one of those is a separate checkbox on Binance's and Kraken's key screens.
 * So the component names all three and says which FortaFlow uses, because a trader
 * who ticks "Enable Withdrawals" out of habit has handed over something we never
 * wanted and cannot un-see.
 *
 * The withdraw row is styled as a refusal rather than an absence. "We do not request
 * withdrawal access" and "withdrawal access is off by default" are the same fact and
 * different promises, and only the first one survives the trader wondering later.
 */
export function PermissionNotice({
  provider,
  className,
}: {
  provider?: PublicDescriptor | undefined;
  className?: string;
}) {
  const isExchange = provider?.kind !== "broker";

  return (
    /*
      A real surface step plus a solid mint border. `bg-secondary/5` was about a 1.03:1
      lift on the near-black canvas, so the one block on the connect flow that tells a
      trader we cannot trade or withdraw their funds had no visible boundary at all and
      dissolved into the page. The heading, the glyph and the shield-x rows carry the
      meaning; the surface just has to exist.
    */
    <div
      className={cn("rounded-lg border border-secondary bg-surface-container-high p-4", className)}
    >
      <div className="flex items-start gap-2.5">
        <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-secondary" aria-hidden />
        <div className="min-w-0">
          <p className="type-value font-semibold text-on-surface">
            FortaFlow reads. It never trades and never withdraws.
          </p>
          <p className="mt-1 type-meta text-on-surface-variant">
            {provider
              ? `Everything below is what ${provider.name} will let us see. Nothing in FortaFlow can place an order or move funds — there is no code path for it.`
              : "Nothing in FortaFlow can place an order or move funds — there is no code path for it."}
          </p>
        </div>
      </div>

      <ul className="mt-3.5 flex flex-col gap-2">
        <PermissionRow
          state="required"
          title={isExchange ? "Read data — grant this" : "Read the account — grant this"}
          detail={
            isExchange
              ? "Your balances, positions, orders and fills. This is the only permission FortaFlow needs."
              : "Your account details and trade history. This is the only access FortaFlow needs."
          }
        />
        <PermissionRow
          state="refused"
          title={
            isExchange ? "Execute trades — withhold this" : "Trade the account — withhold this"
          }
          detail="FortaFlow never places, changes or cancels an order. If your key can trade, FortaFlow still will not, but the key is riskier than it needs to be."
        />
        <PermissionRow
          state="refused"
          title="Withdraw funds — withhold this"
          detail="Never grant this to any analytics tool, including this one. FortaFlow does not ask for it and cannot use it."
        />
      </ul>

      {provider && !provider.capabilities.includes("permissionIntrospection") ? (
        <p className="mt-3 flex items-start gap-2 text-[11px] leading-relaxed text-on-surface-variant">
          <KeyRound className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <span>
            {provider.name} will not tell us what a key is permitted to do, so FortaFlow cannot
            check this for you and will not claim to have. Please set the permissions yourself when
            you create the key.
          </span>
        </p>
      ) : null}
    </div>
  );
}

function PermissionRow({
  state,
  title,
  detail,
}: {
  state: "required" | "refused";
  title: string;
  detail: string;
}) {
  const refused = state === "refused";
  return (
    <li className="flex items-start gap-2.5">
      {refused ? (
        <ShieldX className="mt-0.5 h-3.5 w-3.5 shrink-0 text-destructive" />
      ) : (
        <ShieldCheck className="mt-0.5 h-3.5 w-3.5 shrink-0 text-secondary" />
      )}
      <div className="min-w-0">
        <p
          className={cn("text-[12px] font-medium", refused ? "text-on-surface" : "text-secondary")}
        >
          {title}
        </p>
        <p className="text-[11px] leading-relaxed text-on-surface-variant">{detail}</p>
      </div>
    </li>
  );
}
