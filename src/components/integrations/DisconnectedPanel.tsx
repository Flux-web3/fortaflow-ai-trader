import { Loader2, RefreshCw, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Panel, PanelHeader } from "@/components/ui/panel";
import { dateTime } from "@/lib/format";
import type { PublicConnection, PublicRetiredDevice } from "@/lib/types";

/**
 * A disconnected connection: what FortaFlow did, and separately what is known about the other
 * end. The second half is never inferred from the first. FortaFlow cannot close a program on
 * somebody's computer or delete a key at an exchange, so it says which of those is confirmed,
 * which is not, and what the trader can do about it.
 */
export function DisconnectedPanel({
  connection,
  checking,
  onCheckAgain,
  onDeleteHistory,
}: {
  connection: PublicConnection;
  checking: boolean;
  onCheckAgain: () => void;
  onDeleteHistory: () => void;
}) {
  const metatrader = connection.providerId === "metatrader5";
  const computers = connection.connector?.retired ?? [];
  const waiting = computers.some((c) => c.refusedAt === null && c.unpairedAt === null);

  return (
    <Panel>
      <PanelHeader
        title="Disconnected"
        subtitle={
          connection.disconnectedAt
            ? `Since ${dateTime(connection.disconnectedAt)}`
            : "FortaFlow no longer stores anything new for this connection"
        }
        action={
          waiting ? (
            <Button size="sm" variant="outline" onClick={onCheckAgain} disabled={checking}>
              {checking ? (
                <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
              ) : (
                <RefreshCw className="mr-1.5 h-3.5 w-3.5" />
              )}
              Check again
            </Button>
          ) : null
        }
      />

      <p className="mt-4 type-meta leading-relaxed text-on-surface-variant">
        {metatrader
          ? "FortaFlow has withdrawn every paired computer's access and accepts nothing more for this connection."
          : "FortaFlow has deleted the key it stored and reads nothing more from this connection."}{" "}
        What was already synced is still here. To start again, connect the account as a new
        connection.
      </p>

      <h3 className="mt-5 label-caps text-on-surface-variant">
        {metatrader ? "On your computers" : `At ${connection.providerName}`}
      </h3>
      {!metatrader ? (
        <p className="mt-2 type-meta leading-relaxed text-on-surface">
          Your API key still works at {connection.providerName} until you delete it there. FortaFlow
          cannot do that for you and has not checked whether you have.
        </p>
      ) : computers.length === 0 ? (
        <p className="mt-2 type-meta text-on-surface">
          No computer was ever paired, so there is nothing to stop.
        </p>
      ) : (
        <ul className="mt-2 flex flex-col gap-2">
          {computers.map((computer) => (
            <li
              key={computer.id}
              className="rounded-lg border border-outline-variant bg-surface-container-high p-3"
            >
              <p className="type-value text-on-surface">{computer.label ?? "Unnamed computer"}</p>
              <p className="mt-1 type-meta leading-relaxed text-on-surface-variant">
                {evidence(computer)}
              </p>
            </li>
          ))}
        </ul>
      )}
      {waiting ? (
        <p className="mt-3 type-meta leading-relaxed text-on-surface-variant">
          To finish on that computer, close the connector window and run{" "}
          <code className="text-on-surface">python -m fortaflow_connector unpair</code>. If you no
          longer have the computer, there is nothing more to do: its access is already gone.
        </p>
      ) : null}

      <Button
        variant="ghost"
        className="mt-4 text-destructive hover:text-destructive"
        onClick={onDeleteHistory}
      >
        <Trash2 className="h-4 w-4" />
        Delete the synced history
      </Button>
    </Panel>
  );
}

function evidence(computer: PublicRetiredDevice): string {
  if (computer.unpairedAt !== null)
    return `Confirmed: it reported removing its pairing on ${dateTime(computer.unpairedAt)}.`;
  if (computer.refusedAt !== null)
    return `Confirmed: it tried to send on ${dateTime(computer.refusedAt)} and was refused. The connector stops itself when that happens.`;
  return "Not confirmed yet: it has not contacted FortaFlow since its access was removed. It cannot send anything, but the connector may still be running.";
}
