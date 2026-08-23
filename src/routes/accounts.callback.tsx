import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import { TriangleAlert } from "lucide-react";
import {
  FortaFlowLockup,
  FortaFlowMark,
  FortaFlowWordmark,
} from "@/components/brand/FortaFlowLogo";
import { Button } from "@/components/ui/button";
import { brokerService } from "@/lib/services";

/**
 * Where cTrader sends the user back to after they grant access.
 *
 * A route of its own rather than a modal on /accounts because the visitor leaves
 * this app entirely and comes back on a fresh page load holding a single-use code
 * in the URL. There is no component still mounted to hand it to.
 *
 * The code is redeemed server-side. It can only be exchanged alongside the cTrader
 * client secret, and that secret cannot exist in a browser — so this page's job is
 * to pass the code to the Edge Function, pull each account it authorised, and get
 * out of the way.
 */
export const Route = createFileRoute("/accounts/callback")({
  head: () => ({
    meta: [
      { title: "Connecting your cTrader account — FortaFlow" },
      // A live authorisation code in the URL is not something to hand to a crawler.
      { name: "robots", content: "noindex, nofollow" },
    ],
  }),
  component: CtraderCallback,
});

function CtraderCallback() {
  const navigate = useNavigate();
  const [failure, setFailure] = useState<string | null>(null);
  const [progress, setProgress] = useState("Finishing the connection…");
  // The code is single-use and expires in about a minute. A second attempt would
  // fail and overwrite a success with an error message, so it runs exactly once.
  const started = useRef(false);

  useEffect(() => {
    if (started.current) return;
    started.current = true;

    const params = new URLSearchParams(window.location.search);
    const denied = params.get("error");
    const code = params.get("code");

    if (denied) {
      setFailure(
        denied === "access_denied"
          ? "You cancelled that authorisation. Nothing has been connected."
          : `cTrader refused the authorisation (${denied}).`,
      );
      return;
    }
    if (!code) {
      setFailure("That link is missing its authorisation code. Start the connection again.");
      return;
    }

    void (async () => {
      try {
        const redirectUri = `${window.location.origin}/accounts/callback`;
        const { connectionIds } = await brokerService.completeCtrader(code, redirectUri);

        // One grant can cover several accounts, so they are pulled one at a time —
        // in parallel they would compete for the same function instance and the
        // slowest would time out. A single account that fails does not undo the
        // rest: the connection exists either way and its card offers Sync.
        for (const [index, id] of connectionIds.entries()) {
          setProgress(`Pulling your trade history (${index + 1} of ${connectionIds.length})…`);
          try {
            await brokerService.sync(id);
          } catch {
            // Reported on the account's card, which shows the reason it stopped.
          }
        }

        navigate({ to: "/accounts", replace: true });
      } catch (error) {
        setFailure(
          error instanceof Error
            ? error.message
            : "We could not complete that cTrader connection. Please try again.",
        );
      }
    })();
  }, [navigate]);

  if (failure) {
    return (
      <main className="flex min-h-screen items-center justify-center bg-background p-6">
        <div className="w-full max-w-md text-center">
          {/* Standalone route, reached on a fresh page load from cTrader, so none of
              the app shell is mounted around this card. The waiting branch below
              carries a mark for exactly that reason; a failure that drops it looks
              like the broker sent the user somewhere broken. */}
          <FortaFlowLockup
            className="mb-8 justify-center"
            markClassName="h-8 w-8"
            wordmarkClassName="text-xl"
          />
          <span className="mx-auto flex h-11 w-11 items-center justify-center rounded-full bg-destructive/15">
            <TriangleAlert className="h-5 w-5 text-destructive" />
          </span>
          <h1 className="mt-5 font-display text-xl font-bold text-on-surface">
            That connection didn't finish
          </h1>
          <p className="mt-2 text-balance text-sm leading-relaxed text-on-surface-variant">
            {failure}
          </p>
          <Button asChild className="mt-6">
            <Link to="/accounts">Back to connected accounts</Link>
          </Button>
        </div>
      </main>
    );
  }

  return (
    <main role="status" className="flex min-h-screen items-center justify-center bg-background p-6">
      <div className="flex flex-col items-center gap-4">
        <FortaFlowMark className="h-11 w-11 animate-pulse" />
        <FortaFlowWordmark />
        <p className="text-[13px] text-on-surface-variant">{progress}</p>
      </div>
    </main>
  );
}
