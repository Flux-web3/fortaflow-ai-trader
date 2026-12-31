import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, Loader2, Plug, RefreshCw } from "lucide-react";
import { toast } from "sonner";
import { AppShell } from "@/components/layout/AppShell";
import { ThemeChoiceChips } from "@/components/theme/ThemeToggle";
import { Panel } from "@/components/ui/panel";
import { FactList, PageHeader, SplitSection } from "@/components/ui/report";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { PreferencesPanel } from "@/components/settings/PreferencesPanel";
import { DeleteAccountPanel, ExportPanel } from "@/components/settings/AccountDataPanel";
import { MeasurementPanel } from "@/components/settings/MeasurementPanel";
import { ACCOUNT_DATA_UI_ENABLED, PRODUCT_MEASUREMENT_ENABLED } from "@/lib/operations/flags";
import { deletionReturn, forgetDeletion } from "@/lib/account/deletionReturn";
import { accountDataService, type DeletionOutcome } from "@/lib/services/accountDataService";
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
  const {
    data: saved,
    isLoading,
    isError,
    error,
    refetch,
  } = useQuery({
    // The state, not the bare number: `startingEquity()` substitutes a placeholder for a
    // balance nobody entered, and this is the one screen where the trader would read that
    // placeholder as their own figure and might save it. Under the "starting-equity" prefix
    // so the existing invalidations reach it.
    queryKey: ["starting-equity", "state"],
    queryFn: () => profileService.startingEquityState(),
  });

  return (
    <Panel>
      {isLoading ? (
        <div role="status" aria-live="polite">
          <span className="sr-only">Loading your starting balance…</span>
          <Skeleton className="h-10 rounded-md" />
        </div>
      ) : isError || !saved ? (
        <div className="flex flex-wrap items-center gap-3">
          <p className="type-value text-on-surface-variant">
            {error instanceof Error ? error.message : "Could not load your starting balance."}
          </p>
          <Button size="sm" variant="outline" onClick={() => void refetch()}>
            <RefreshCw className="mr-1.5 h-3.5 w-3.5" />
            Try again
          </Button>
        </div>
      ) : (
        /*
         * Keyed on the stored value, which is the whole fix.
         *
         * This form used to hold the server's number in its own useState, seeded
         * by an effect. A React initialiser runs once, so the field kept showing
         * whatever arrived first and an effect that re-seeds it is a second copy
         * of the cache racing the first — the failure mode being that a trader
         * looks at a stale figure and presses Save, writing it back over a newer
         * one they were never shown.
         *
         * `key` makes the identity of this form *be* the value it is editing:
         * when the stored number changes, this is a different form, so React
         * mounts a new one already holding the truth. The draft state is then
         * genuinely local and needs no syncing at all.
         *
         * The trade is that a change landing mid-edit discards what was typed.
         * That is the right way round: it can only happen when the number under
         * the field actually moved, and losing an unsaved keystroke is cheaper
         * than silently overwriting a value the user never saw.
         */
        <BalanceForm
          key={saved.isSet ? saved.value : "unset"}
          saved={saved.isSet ? saved.value : null}
        />
      )}
    </Panel>
  );
}

function BalanceForm({ saved }: { saved: number | null }) {
  const queryClient = useQueryClient();
  // Unset opens empty: a balance is only ever shown when the trader supplied one.
  const [value, setValue] = useState(() => (saved === null ? "" : String(saved)));

  const save = useMutation({
    mutationFn: (equity: number) => profileService.setStartingEquity(equity),
    onSuccess: async (stored) => {
      toast.success(`Starting balance set to ${currency(stored)}.`);
      // Every derived percentage on these two pages uses this as its denominator,
      // so they are stale the moment it changes. Invalidating "starting-equity"
      // also re-keys this form, so the field ends up showing what was actually
      // stored — rounded to the cent — rather than whatever was typed.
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
  const unchanged = parsed === saved;

  /*
   * The message is derived, not stored in state, and it is deliberately not shown
   * while the field is empty-but-untouched — `value` is seeded from the saved
   * number, so the only way to reach an invalid state here is to have edited it.
   *
   * Two distinct causes get two distinct messages because the fix differs: a
   * non-number is a typo, whereas zero or a negative is a number the app cannot
   * divide by. "Invalid input" would tell the user neither.
   */
  const problem = valid
    ? null
    : value.trim() === ""
      ? saved === null
        ? null
        : "Enter your starting balance."
      : Number.isFinite(parsed)
        ? "Starting balance must be greater than zero."
        : "Enter a number, without currency symbols or letters.";

  return (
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
            /*
             * h-11 is 44px — SC 2.5.8's target minimum — and it relaxes to the
             * app's standard 40px control from sm up, where a pointer is likely.
             * Full width on a phone rather than a fixed 12rem: at 375px the field
             * and the Save button cannot sit side by side without wrapping
             * awkwardly, so they stack and each fill the column.
             */
            className="h-11 w-full sm:h-10 sm:w-48"
            value={value}
            onChange={(event) => setValue(event.target.value)}
            disabled={save.isPending}
            required
            /*
             * SC 1.4.1 and 3.3.1: `border-input` turning red is not available to
             * anyone who cannot see it or cannot distinguish it, so the state is
             * carried by aria-invalid and by the text below. `aria-describedby`
             * names both the error and the always-present explanation, so a screen
             * reader gets the problem *and* the context in one pass.
             */
            aria-invalid={problem !== null}
            aria-describedby={
              problem ? "starting-equity-error starting-equity-hint" : "starting-equity-hint"
            }
          />
          <Button
            type="submit"
            className="min-h-11 w-full sm:min-h-0 sm:w-auto"
            disabled={save.isPending || !valid || unchanged}
          >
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
        {/*
         * `role="alert"` rather than a bare paragraph: this appears in response to
         * typing, after the initial render, so it has to be announced rather than
         * merely present. Rendered conditionally and not hidden with CSS, so the
         * live region is empty until there is genuinely something to say.
         */}
        {problem ? (
          <p
            id="starting-equity-error"
            role="alert"
            className="flex items-center gap-1.5 type-meta text-destructive"
          >
            <AlertTriangle className="h-3.5 w-3.5 shrink-0" aria-hidden />
            {problem}
          </p>
        ) : null}
      </div>
      {saved === null ? (
        <p className="type-meta text-on-surface" data-testid="starting-equity-unset">
          Not set yet. Until you enter one, equity figures use a placeholder and say so.
        </p>
      ) : null}
      <p id="starting-equity-hint" className="type-meta text-on-surface-variant">
        Account equity is this figure plus the P&L of every trade in your journal. Drawdown and
        monthly return are percentages of it, so an inaccurate number here makes all three wrong —
        it does not affect your trades themselves.
      </p>
    </form>
  );
}

function SettingsPage() {
  const { user, signOut } = useAuth();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const userId = user?.id;
  const [returned, setReturned] = useState(false);
  useEffect(() => {
    if (!userId || deletionReturn(userId) !== "same") return;
    forgetDeletion();
    setReturned(true);
  }, [userId]);

  /** The login is gone: clear this browser, then say what happened on the public page. */
  const afterDeletion = async (outcome: DeletionOutcome) => {
    const { localDataRemoved } = user
      ? await accountDataService.clearThisDevice(user.id)
      : { localDataRemoved: false };
    queryClient.clear();
    await signOut();
    await navigate({ to: "/", replace: true });
    const notes = [
      outcome.status === "completed"
        ? "Your account and its data were deleted."
        : "Your account was deleted, but we could not confirm that every record is gone.",
      localDataRemoved ? "" : "Clear this site's data in your browser to remove what it kept.",
      outcome.remoteUnresolved > 0 ? "Change your MetaTrader investor password." : "",
      `Reference: ${outcome.receiptId}`,
    ];
    toast(notes.filter(Boolean).join(" "), { duration: Infinity, closeButton: true });
  };

  return (
    <AppShell title="Settings">
      <div className="flex max-w-5xl flex-col gap-8">
        <PageHeader
          title="Settings"
          meta="Your profile, how FortaFlow looks, and the defaults your analysis starts from."
        />

        <div className="flex flex-col">
          <SplitSection
            id="profile"
            title="Profile"
            description="The account you are signed in with."
          >
            <Panel className="py-1">
              <FactList
                className="[&>div:last-child]:border-b-0"
                facts={[
                  { label: "Name", value: user?.name ?? "—", mono: false },
                  { label: "Email", value: user?.email ?? "—" },
                  {
                    label: "Onboarding",
                    value: user?.onboarded ? "Complete" : "Incomplete",
                    mono: false,
                  },
                ]}
              />
            </Panel>
          </SplitSection>

          <SplitSection
            id="appearance"
            title="Appearance"
            description="Stored per browser rather than on your account, so each device keeps its own choice."
          >
            <Panel>
              <ThemeChoiceChips />
              <p className="mt-3 type-meta text-on-surface-variant">
                System follows your operating system&rsquo;s light or dark setting and changes with
                it.
              </p>
            </Panel>
          </SplitSection>

          <SplitSection
            id="preferences"
            title="Trading preferences"
            description="What you trade and the default risk new backtests start from."
          >
            <PreferencesPanel heading={false} />
          </SplitSection>

          <SplitSection
            id="starting-balance"
            title="Starting balance"
            description="The account size your equity, drawdown and monthly-return percentages are measured against."
          >
            <StartingBalancePanel />
          </SplitSection>

          {/* /accounts stays out of the mobile tab bar — five slots, all of them owed to
              a surface used daily. The header's account menu links to it at every width;
              this group remains because Settings is where someone looks for a connection
              they set up once and have not thought about since. */}
          <SplitSection
            id="accounts"
            title="Connected trading accounts"
            description="Sync your closed trades from MetaTrader 4, MetaTrader 5 or cTrader."
          >
            <Button asChild variant="outline">
              <Link to="/accounts">
                <Plug className="h-4 w-4" /> Manage connected accounts
              </Link>
            </Button>
          </SplitSection>

          {PRODUCT_MEASUREMENT_ENABLED ? (
            <SplitSection
              id="measurement"
              title="Product measurement"
              description="Whether we may count the steps you complete. Off unless you allow it."
            >
              <MeasurementPanel />
            </SplitSection>
          ) : null}

          {ACCOUNT_DATA_UI_ENABLED ? (
            <>
              <SplitSection
                id="export"
                title="Your data"
                description="Take a copy of everything held for your account."
              >
                <ExportPanel service={accountDataService} />
              </SplitSection>
              <SplitSection
                id="delete-account"
                title="Delete account"
                description="Permanently remove your account and its data."
              >
                <DeleteAccountPanel
                  service={accountDataService}
                  email={user?.email ?? ""}
                  returned={returned}
                  onDeleted={afterDeletion}
                />
              </SplitSection>
            </>
          ) : null}

          <SplitSection id="session" title="Session" description="Sign out of this device.">
            <Button
              variant="outline"
              onClick={async () => {
                await signOut();
                navigate({ to: "/", replace: true });
              }}
            >
              Sign out
            </Button>
          </SplitSection>
        </div>
      </div>
    </AppShell>
  );
}
