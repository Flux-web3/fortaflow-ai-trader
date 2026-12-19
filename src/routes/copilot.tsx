import { createFileRoute } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowUpRight,
  Bot,
  Calculator,
  History,
  Info,
  RefreshCw,
  SendHorizonal,
  ShieldCheck,
  User,
} from "lucide-react";
import type { ReactNode } from "react";
import { AppShell } from "@/components/layout/AppShell";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Callout, FactList, StatStrip } from "@/components/ui/report";
import { count } from "@/lib/format";
import { coachService, type CoachContext, type CoachTurn } from "@/lib/services";
import { cn } from "@/lib/utils";

export const Route = createFileRoute("/copilot")({
  head: () => ({
    meta: [
      { title: "Trading Coach — FortaFlow" },
      {
        name: "description",
        content:
          "Ask questions about your own strategies, backtests and journal. Every figure the coach quotes is computed by FortaFlow, not by the model.",
      },
      { property: "og:title", content: "Trading Coach — FortaFlow" },
      {
        property: "og:description",
        content: "Conversational analysis over your own trading record.",
      },
    ],
  }),
  component: Copilot,
});

interface Message {
  id: string;
  role: "user" | "assistant";
  content: string;
  /** Assistant messages only. False when no model answered — see coachService. */
  interpreted?: boolean;
  failed?: boolean;
}

/**
 * Openers, chosen against what the account actually holds.
 *
 * The four fixed prompts this replaced included "compare my London and New York
 * performance", offered to accounts with no journalled trades at all. Suggesting a
 * question the data cannot answer is worse than suggesting nothing: it reads as a
 * promise, and the answer it produces is "you have no trades".
 */
function suggestionsFor(context: CoachContext | undefined): string[] {
  if (!context) return [];
  const { journalEntries, backtests, strategies } = context.scope;

  if (!journalEntries && !backtests) {
    return strategies
      ? ["What should I test first on the strategies I have saved?"]
      : ["What does a strategy need before it is worth backtesting?"];
  }

  const prompts: string[] = [];
  if (journalEntries >= 10) {
    prompts.push("Which session is costing me the most?");
    prompts.push("Which rule do I break most, and what does it cost?");
  } else if (journalEntries) {
    prompts.push("What can I tell from the trades I have logged so far?");
  }
  if (backtests >= 2) prompts.push("Which of my backtested strategies holds up best?");
  else if (backtests) prompts.push("What does my backtest actually prove?");
  if (journalEntries >= 20) prompts.push("Is my recent performance different from my average?");
  return prompts.slice(0, 4);
}

/** Turns kept for context. Long enough for a follow-up, short enough to stay cheap. */
const HISTORY_TURNS = 8;

function Copilot() {
  const {
    data: context,
    isLoading,
    isError: contextFailed,
    error: contextError,
    refetch: refetchContext,
  } = useQuery({
    queryKey: ["coach-context"],
    queryFn: () => coachService.buildContext(),
    // Rebuilt on every visit rather than served from cache. A coach quoting a win
    // rate from before the trade the user just logged is the one failure that would
    // undo the point of this page.
    staleTime: 0,
  });

  const [messages, setMessages] = useState<Message[]>([]);
  const [input, setInput] = useState("");
  const [thinking, setThinking] = useState(false);
  const endRef = useRef<HTMLDivElement>(null);

  const scope = context?.scope;
  const empty = scope ? !scope.journalEntries && !scope.backtests && !scope.strategies : false;

  const greeting = !scope
    ? "Loading your record…"
    : empty
      ? "There is nothing on this account yet — no strategies, no backtest runs, no journalled trades. Save a strategy or log a trade and I will have something to work with."
      : `I have ${countText(scope.strategies, "strategy", "strategies")}, ` +
        `${countText(scope.backtests, "backtest run", "backtest runs")} and ` +
        `${countText(scope.journalEntries, "journalled trade", "journalled trades")} loaded. ` +
        `Every number I quote is computed by FortaFlow from those records — ask about a ` +
        `session, a strategy or a run.`;

  async function send(text: string) {
    const question = text.trim();
    if (!question || thinking || !context) return;

    const history: CoachTurn[] = messages
      .filter((message) => !message.failed)
      .slice(-HISTORY_TURNS)
      .map((message) => ({ role: message.role, content: message.content }));

    setMessages((prev) => [...prev, { id: `u-${Date.now()}`, role: "user", content: question }]);
    setInput("");
    setThinking(true);
    try {
      const reply = await coachService.ask(question, history, context);
      setMessages((prev) => [
        ...prev,
        {
          id: `a-${Date.now()}`,
          role: "assistant",
          content: reply.text,
          interpreted: reply.interpreted,
        },
      ]);
    } catch (error) {
      // Shown in the thread rather than as a toast. The question is still on screen
      // above it, so the failure needs to be attached to the question it belongs to.
      setMessages((prev) => [
        ...prev,
        {
          id: `e-${Date.now()}`,
          role: "assistant",
          content: error instanceof Error ? error.message : "The coach could not be reached.",
          failed: true,
        },
      ]);
    } finally {
      setThinking(false);
      requestAnimationFrame(() => endRef.current?.scrollIntoView({ behavior: "smooth" }));
    }
  }

  const suggestions = suggestionsFor(context);
  const busy = thinking || isLoading || !context;

  return (
    /*
      `p-0` deliberately cancels AppShell's own `p-4 pb-24` — this page is a full-height
      workspace that owns its own gutters, and the composer has to sit flush against the
      bottom edge rather than floating in page padding.
      Cancelling it also cancels the `pb-24` that clears the fixed MobileTabBar, because
      twMerge treats `p-0` as a superset of `pb-24` and drops it. The inset is therefore
      re-applied on the composer below, where it belongs: putting it back on `main` would
      strand a band of page background between the composer and the tab bar.
    */
    <AppShell title="Trading Coach" className="flex flex-col p-0 md:p-0">
      <div className="flex min-h-0 flex-1">
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          <div className="flex-1 overflow-y-auto px-4 py-6 md:px-8 md:py-10">
            <div
              className={cn(
                "mx-auto flex min-h-full max-w-3xl flex-col gap-7",
                // An empty thread centres the welcome; a conversation reads from the top.
                !messages.length && !contextFailed && "md:justify-center md:pb-16",
              )}
            >
              {/*
                A failed context build is not a slow one. Without this branch the greeting
                sat on "Loading your record…" for good and the composer stayed disabled,
                which reads as the coach thinking rather than as a request that failed.
              */}
              {contextFailed ? (
                <Callout
                  tone="danger"
                  role="alert"
                  title="Could not load your record"
                  action={
                    <Button size="sm" variant="outline" onClick={() => void refetchContext()}>
                      <RefreshCw className="mr-1.5 h-3.5 w-3.5" />
                      Try again
                    </Button>
                  }
                >
                  {contextError instanceof Error
                    ? contextError.message
                    : "Your strategies, backtests and journal did not come back."}{" "}
                  The coach will not answer without them.
                </Callout>
              ) : messages.length ? (
                <Turn role="assistant">{greeting}</Turn>
              ) : (
                <Welcome
                  greeting={greeting}
                  scope={scope}
                  suggestions={suggestions}
                  disabled={busy}
                  onPick={(suggestion) => void send(suggestion)}
                />
              )}

              {messages.map((message) => (
                <Turn
                  key={message.id}
                  role={message.role}
                  failed={message.failed === true}
                  uninterpreted={message.role === "assistant" && message.interpreted === false}
                >
                  {message.content}
                </Turn>
              ))}

              {thinking ? (
                <div className="flex gap-3" role="status" aria-live="polite">
                  <Avatar role="assistant" />
                  <span className="sr-only">The coach is working on your question.</span>
                  <div className="flex items-center gap-1.5 py-3">
                    {[0, 150, 300].map((delay) => (
                      <span
                        key={delay}
                        className="h-1.5 w-1.5 animate-pulse rounded-full bg-on-surface-variant"
                        style={{ animationDelay: `${delay}ms` }}
                      />
                    ))}
                  </div>
                </div>
              ) : null}
              <div ref={endRef} />
            </div>
          </div>

          {/*
            `pb-24 md:pb-4` is the tab-bar inset AppShell normally provides. The bar is
            `md:hidden` — it hands off to the sidebar's icon rail at 768px, not at 1024 — so
            the clearance is needed at every width below `md` and nowhere above it. This
            breakpoint has to track `MobileTabBar`'s own: when the two disagree the composer
            either sits under the bar or floats above 96px of nothing. Keeping the inset on
            this element means the composer's own background runs behind the bar instead of
            stopping short of it.
          */}
          <div className="border-t border-outline-variant bg-surface px-4 py-4 pb-24 md:px-8 md:pb-5">
            <div className="mx-auto max-w-3xl">
              <form
                onSubmit={(event) => {
                  event.preventDefault();
                  void send(input);
                }}
                className="flex items-center gap-2 rounded-xl border border-outline-variant bg-surface-container-lowest p-1.5 pl-3 transition-colors focus-within:border-primary/60 focus-within:ring-2 focus-within:ring-ring/30"
              >
                {/* A placeholder is not an accessible name, and this one changes with state. */}
                <label htmlFor="coach-question" className="sr-only">
                  Ask the trading coach a question
                </label>
                <Input
                  id="coach-question"
                  value={input}
                  onChange={(e) => setInput(e.target.value)}
                  placeholder={
                    contextFailed
                      ? "Your record could not be loaded"
                      : isLoading
                        ? "Loading your record…"
                        : "Ask about a strategy, session or run…"
                  }
                  disabled={isLoading || !context}
                  className="h-9 min-w-0 flex-1 border-0 bg-transparent px-0 shadow-none focus-visible:ring-0 focus-visible:ring-offset-0"
                />
                <Button
                  type="submit"
                  size="icon"
                  className="h-9 w-9 shrink-0 rounded-lg"
                  disabled={busy}
                  aria-label="Send message"
                >
                  <SendHorizonal className="h-4 w-4" />
                </Button>
              </form>
              <p className="mt-2 text-center type-meta text-on-surface-variant">
                Explains your record from figures FortaFlow computed. It does not forecast returns
                or tell you what to trade.
              </p>
            </div>
          </div>
        </div>

        <CoachContextRail scope={scope} loading={isLoading} />
      </div>
    </AppShell>
  );
}

/**
 * The opening state: what the coach has loaded, and questions that record can answer.
 * Replaces a lone greeting bubble over an empty column, with the openers parked by the
 * composer where they read as an afterthought.
 */
function Welcome({
  greeting,
  scope,
  suggestions,
  disabled,
  onPick,
}: {
  greeting: string;
  scope: CoachContext["scope"] | undefined;
  suggestions: string[];
  disabled: boolean;
  onPick: (suggestion: string) => void;
}) {
  return (
    <section aria-labelledby="coach-welcome" className="flex flex-col gap-6 pt-2 md:pt-6">
      <div className="flex flex-col gap-3">
        <span className="flex h-10 w-10 items-center justify-center rounded-xl border border-primary/40 bg-primary-container text-on-primary-container">
          <Bot className="h-5 w-5" aria-hidden="true" />
        </span>
        <h2 id="coach-welcome" className="type-page-title text-on-surface">
          Ask about your own record
        </h2>
        <p className="max-w-2xl type-value text-on-surface-variant">{greeting}</p>
      </div>

      {/* The rail carries this from xl up; below it, the welcome is the only place it shows. */}
      {scope ? (
        <StatStrip
          className="xl:hidden"
          columns={3}
          items={[
            { label: "Strategies", value: count(scope.strategies) },
            { label: "Backtest runs", value: count(scope.backtests) },
            { label: "Journalled trades", value: count(scope.journalEntries) },
          ]}
        />
      ) : null}

      {suggestions.length ? (
        <div className="flex flex-col gap-2">
          <span className="label-caps text-on-surface-variant">Start with</span>
          <div className="grid gap-2 sm:grid-cols-2">
            {suggestions.map((suggestion) => (
              <button
                key={suggestion}
                type="button"
                disabled={disabled}
                onClick={() => onPick(suggestion)}
                className="group flex items-start justify-between gap-3 rounded-lg border border-outline-variant bg-surface-container-lowest px-4 py-3 text-left type-value text-on-surface transition-colors hover:border-outline hover:bg-surface-container focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none disabled:opacity-60"
              >
                <span className="min-w-0">{suggestion}</span>
                <ArrowUpRight
                  className="mt-0.5 h-4 w-4 shrink-0 text-on-surface-variant transition-colors group-hover:text-primary"
                  aria-hidden="true"
                />
              </button>
            ))}
          </div>
        </div>
      ) : null}
    </section>
  );
}

/** What the coach can see and the rules it answers under; xl and up. */
function CoachContextRail({
  scope,
  loading,
}: {
  scope: CoachContext["scope"] | undefined;
  loading: boolean;
}) {
  return (
    <aside
      aria-label="Coach context"
      className="hidden w-80 shrink-0 flex-col gap-8 overflow-y-auto border-l border-outline-variant bg-surface-container-lowest px-6 py-8 xl:flex"
    >
      <div>
        <h2 className="label-caps text-on-surface-variant">Loaded record</h2>
        {scope ? (
          <FactList
            className="mt-2"
            facts={[
              { label: "Strategies", value: count(scope.strategies) },
              { label: "Backtest runs", value: count(scope.backtests) },
              { label: "Journalled trades", value: count(scope.journalEntries) },
            ]}
          />
        ) : (
          <p className="mt-2 type-meta text-on-surface-variant">
            {loading ? "Loading…" : "Not loaded."}
          </p>
        )}
        <p className="mt-3 type-meta text-on-surface-variant">
          Rebuilt each time you open this page, so it includes the trade you just logged.
        </p>
      </div>

      <div>
        <h2 className="label-caps text-on-surface-variant">How it answers</h2>
        <ul className="mt-3 flex flex-col gap-4">
          <RailRule icon={<Calculator className="h-4 w-4" />} title="FortaFlow's figures">
            Every statistic is computed by FortaFlow from your records. The coach is not permitted
            to calculate its own.
          </RailRule>
          <RailRule icon={<Info className="h-4 w-4" />} title="“Figures only” replies">
            Marked when no model answered: your own numbers, shown without interpretation.
          </RailRule>
          <RailRule icon={<ShieldCheck className="h-4 w-4" />} title="No forecasts">
            It explains your record. It does not forecast returns or tell you what to trade.
          </RailRule>
          <RailRule icon={<History className="h-4 w-4" />} title="Short memory">
            The last {HISTORY_TURNS} turns go with each question, so follow-ups work. Leaving the
            page clears the conversation.
          </RailRule>
        </ul>
      </div>
    </aside>
  );
}

function RailRule({
  icon,
  title,
  children,
}: {
  icon: ReactNode;
  title: string;
  children: ReactNode;
}) {
  return (
    <li className="flex gap-3">
      <span className="mt-0.5 shrink-0 text-on-surface-variant" aria-hidden="true">
        {icon}
      </span>
      <div className="min-w-0">
        <p className="type-value font-medium text-on-surface">{title}</p>
        <p className="mt-0.5 type-meta text-on-surface-variant">{children}</p>
      </div>
    </li>
  );
}

const countText = (count: number, one: string, many: string) =>
  `${count} ${count === 1 ? one : many}`;

function Avatar({ role, failed }: { role: Message["role"]; failed?: boolean }) {
  return (
    <span
      className={cn(
        "flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border",
        role === "user"
          ? "border-outline-variant bg-surface-container-high text-on-surface-variant"
          : failed
            ? "border-destructive/40 bg-surface-container-high text-destructive"
            : "border-primary/40 bg-primary-container text-on-primary-container",
      )}
    >
      {role === "user" ? (
        <User className="h-4 w-4" />
      ) : failed ? (
        <AlertTriangle className="h-4 w-4" />
      ) : (
        <Bot className="h-4 w-4" />
      )}
    </span>
  );
}

/**
 * One turn. The coach's answers read as text on the page, with the speaker marked by the
 * avatar; the trader's questions are compact bubbles on the right.
 *
 * `uninterpreted` gets its own visual treatment on purpose. Those replies are the
 * trader's own figures with no model behind them, and putting them in the same bubble
 * as reasoning — which is what the old hardcoded paragraph did — is precisely the
 * confusion this page was rebuilt to remove.
 */
function Turn({
  role,
  children,
  failed = false,
  uninterpreted = false,
}: {
  role: Message["role"];
  children: string;
  failed?: boolean;
  uninterpreted?: boolean;
}) {
  if (role === "user") {
    return (
      <div className="flex justify-end">
        <div className="max-w-[85%] whitespace-pre-wrap rounded-2xl rounded-br-md bg-surface-container-high px-4 py-2.5 type-value text-on-surface">
          <span className="sr-only">You: </span>
          {children}
        </div>
      </div>
    );
  }
  return (
    <div className="flex gap-3">
      <Avatar role="assistant" failed={failed} />
      <div
        className={cn(
          "min-w-0 flex-1 whitespace-pre-wrap pt-1 type-value text-on-surface",
          failed && "rounded-md border-l-[3px] border-destructive bg-surface-container px-4 py-3",
          uninterpreted &&
            "rounded-md border-l-[3px] border-warning bg-surface-container px-4 py-3",
        )}
      >
        <span className="sr-only">{failed ? "Coach error: " : "Coach: "}</span>
        {uninterpreted ? (
          <span className="mb-2 flex items-center gap-1.5 label-caps text-warning">
            <Info className="h-3.5 w-3.5 shrink-0" /> Figures only, not interpreted
          </span>
        ) : null}
        {children}
      </div>
    </div>
  );
}
