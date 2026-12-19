import { Link } from "@tanstack/react-router";
import { Plus, RefreshCw } from "lucide-react";
import { Callout, ReportSection } from "@/components/ui/report";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { ConnectionCard } from "@/components/integrations/ConnectionCard";
import { useConnections } from "@/components/integrations/queries";

/**
 * Step 1: the Connections surface, as a section on the existing /accounts page.
 *
 * WHY THIS LIVES ON /accounts RATHER THAN A NEW /connections ROUTE
 * /accounts is already the page a trader goes to when they want to connect something,
 * it is already in the nav, and it already holds the MetaTrader and cTrader flows. A
 * second top-level page would mean two places that both answer "where are my
 * connections" and neither of which answers it fully — and the legacy broker cards
 * would slowly become the ones nobody finds. So this is a section above them, and the
 * legacy form and cards on that page are untouched.
 *
 * WHY A FAILED READ IS NOT AN EMPTY LIST
 * A network error here would otherwise render as "you have no connections", which for
 * someone with six of them is alarming in a way that a missing-data message is not.
 */
export function IntegrationsSection() {
  const connections = useConnections();
  const items = connections.data ?? [];

  return (
    <ReportSection
      id="exchanges-brokers"
      title="Exchanges and brokers"
      description="Connected with a read-only API key or sign-in. Fills, orders, positions and balances arrive on their own."
      action={
        <Button size="sm" variant="outline" asChild>
          <Link to="/accounts/connect">
            <Plus className="h-3.5 w-3.5" />
            Connect
          </Link>
        </Button>
      }
    >
      {connections.isLoading ? (
        <div className="grid gap-4 lg:grid-cols-2">
          <Skeleton className="h-[118px] rounded-lg" />
          <Skeleton className="h-[118px] rounded-lg" />
        </div>
      ) : connections.isError ? (
        <Callout
          tone="danger"
          role="alert"
          title="Could not load your connections"
          action={
            <Button size="sm" variant="outline" onClick={() => void connections.refetch()}>
              <RefreshCw className="h-3.5 w-3.5" />
              Try again
            </Button>
          }
        >
          {connections.error instanceof Error
            ? connections.error.message
            : "Nothing has changed with them — only this page failed to read them."}
        </Callout>
      ) : items.length === 0 ? (
        <div className="rounded-lg border border-dashed border-outline-variant px-6 py-10 text-center">
          <h3 className="type-value font-medium text-on-surface">
            No exchange or broker connected yet
          </h3>
          <p className="mx-auto mt-1.5 max-w-md text-balance type-meta text-on-surface-variant">
            Connect one with a read-only API key and FortaFlow pulls your fills, orders, positions
            and balances in automatically. It shows you exactly what it will read before you create
            the key.
          </p>
          <Button size="sm" className="mt-4" asChild>
            <Link to="/accounts/connect">Connect an account</Link>
          </Button>
        </div>
      ) : (
        <ul className="grid gap-4 lg:grid-cols-2">
          {items.map((connection) => (
            <li key={connection.id} className="min-w-0">
              <ConnectionCard connection={connection} />
            </li>
          ))}
        </ul>
      )}
    </ReportSection>
  );
}
