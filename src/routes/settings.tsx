import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Loader2, Plug } from "lucide-react";
import { toast } from "sonner";
import { AppShell } from "@/components/layout/AppShell";
import { ThemeChoiceChips } from "@/components/theme/ThemeToggle";
import { Panel, PanelHeader } from "@/components/ui/panel";
import { StatRow } from "@/components/ui/metric-card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { useAuth } from "@/lib/auth/AuthProvider";
import { profileService } from "@/lib/services";
import { currency } from "@/lib/format";

export const Route = createFileRoute("/settings")({
  head: () => ({
    meta: [
      { title: "Settings — FortaFlow" },
      {
        name: "description",
        content: "Manage your FortaFlow profile, default risk preferences and session.",
      },
      { property: "og:title", content: "Settings — FortaFlow" },
      { property: "og:description", content: "Profile and workspace preferences for FortaFlow." },
    ],
  }),
  component: SettingsPage,
});

/**
 * The starting balance every percentage on the dashboard is divided by.
 *
 * This is the only writable setting in the app, and it had no field until now —
 * account equity, drawdown and monthly return were all measured against a
 * placeholder that could not be corrected from the UI.
 */
function StartingBalancePanel() {
  const queryClient = useQueryClient();
  const { data: saved, isLoading } = useQuery({
    queryKey: ["starting-equity"],
    queryFn: () => profileService.startingEquity(),
  });
  const [value, setValue] = useState("");

  // Seeded from the server value once it arrives, and re-seeded after a save so
  // the field shows what was actually stored (rounded to the cent) rather than
  // whatever was typed.
  useEffect(() => {
    if (saved !== undefined) setValue(String(saved));
  }, [saved]);

  const save = useMutation({
    mutationFn: (equity: number) => profileService.setStartingEquity(equity),
    onSuccess: async (stored) => {
      toast.success(`Starting balance set to ${currency(stored)}.`);
      // Every derived percentage on these two pages uses this as its denominator,
      // so they are stale the moment it changes.
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["starting-equity"] }),
        queryClient.invalidateQueries({ queryKey: ["dashboard"] }),
        queryClient.invalidateQueries({ queryKey: ["analytics"] }),
      ]);
    },
    onError: (error) =>
      toast.error(error instanceof Error ? error.message : "Could not save your starting balance"),
  });

  const parsed = Number(value);
  const valid = Number.isFinite(parsed) && parsed > 0;
  const unchanged = saved !== undefined && parsed === saved;

  return (
    <Panel>
      <PanelHeader
        title="Starting balance"
        subtitle="The account size your percentages are measured against"
      />
      {isLoading ? (
        <Skeleton className="mt-5 h-10 rounded-md" />
      ) : (
        <form
          className="mt-5 flex flex-col gap-3"
          onSubmit={(event) => {
            event.preventDefault();
            if (valid) save.mutate(parsed);
          }}
        >
          <div className="flex flex-col gap-2">
            <Label htmlFor="starting-equity">Balance when you started journalling</Label>
            <div className="flex flex-wrap items-center gap-2">
              <Input
                id="starting-equity"
                type="number"
                inputMode="decimal"
                min="1"
                step="any"
                className="h-10 w-48"
                value={value}
                onChange={(event) => setValue(event.target.value)}
                disabled={save.isPending}
                required
              />
              <Button type="submit" disabled={save.isPending || !valid || unchanged}>
                {save.isPending ? (
                  <>
                    <Loader2 className="animate-spin" />
                    Saving…
                  </>
                ) : (
                  "Save"
                )}
              </Button>
            </div>
          </div>
          <p className="text-[12px] leading-relaxed text-on-surface-variant">
            Account equity is this figure plus the P&L of every trade in your journal. Drawdown and
            monthly return are percentages of it, so an inaccurate number here makes all three wrong
            — it does not affect your trades themselves.
          </p>
        </form>
      )}
    </Panel>
  );
}

function SettingsPage() {
  const { user, signOut } = useAuth();
  const navigate = useNavigate();

  return (
    <AppShell title="Settings">
      <div className="grid max-w-3xl gap-6">
        <Panel>
          <PanelHeader title="Profile" />
          <div className="divide-y divide-outline-variant pt-2">
            <StatRow label="Name" value={user?.name ?? "—"} />
            <StatRow label="Email" value={user?.email ?? "—"} />
            <StatRow label="Onboarding" value={user?.onboarded ? "Complete" : "Incomplete"} />
          </div>
        </Panel>

        <Panel>
          <PanelHeader title="Appearance" subtitle="How FortaFlow looks on this device" />
          <div className="mt-5">
            <ThemeChoiceChips />
            <p className="mt-3 text-[12px] leading-relaxed text-on-surface-variant">
              System follows your operating system's light or dark setting and changes with it. This
              is stored per browser rather than on your account, so each device you sign in from
              keeps its own choice.
            </p>
          </div>
        </Panel>

        <StartingBalancePanel />

        {/* The only way to /accounts on a phone: the mobile tab bar has five slots
            and they are reserved for the pages used daily. */}
        <Panel>
          <PanelHeader
            title="Connected trading accounts"
            subtitle="Sync your closed trades from MetaTrader 4, MetaTrader 5 or cTrader"
          />
          <Button asChild variant="outline" className="mt-5">
            <Link to="/accounts">
              <Plug className="h-4 w-4" /> Manage connected accounts
            </Link>
          </Button>
        </Panel>

        <Panel>
          <PanelHeader title="Session" subtitle="Sign out of this device" />
          <Button
            variant="outline"
            className="mt-5"
            onClick={async () => {
              await signOut();
              navigate({ to: "/", replace: true });
            }}
          >
            Sign out
          </Button>
        </Panel>
      </div>
    </AppShell>
  );
}
