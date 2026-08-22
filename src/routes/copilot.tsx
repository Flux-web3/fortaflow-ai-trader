import { createFileRoute } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { AlertTriangle, Bot, Info, SendHorizonal, User } from "lucide-react";
import { AppShell } from "@/components/layout/AppShell";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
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
  const { data: context, isLoading } = useQuery({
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

  return (
    <AppShell title="Trading Coach" className="flex flex-col p-0 md:p-0">
      <div className="flex min-h-0 flex-1 flex-col">
        <div className="flex-1 overflow-y-auto px-4 py-6 md:px-6">
          <div className="mx-auto flex max-w-3xl flex-col gap-5">
            <Bubble role="assistant">{greeting}</Bubble>

            {messages.map((message) => (
              <Bubble
                key={message.id}
                role={message.role}
                failed={message.failed === true}
                uninterpreted={message.role === "assistant" && message.interpreted === false}
              >
                {message.content}
              </Bubble>
            ))}

            {thinking ? (
              <div className="flex gap-3">
                <Avatar role="assistant" />
                <div className="flex items-center gap-1.5 rounded-lg border border-outline-variant bg-surface-container px-4 py-4">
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

        <div className="border-t border-outline-variant bg-surface px-4 py-4 md:px-6">
          <div className="mx-auto max-w-3xl">
            {!messages.length && suggestions.length ? (
              <div className="mb-3 flex flex-wrap gap-2">
                {suggestions.map((suggestion) => (
                  <button
                    key={suggestion}
                    onClick={() => send(suggestion)}
                    className="rounded-full border border-outline-variant bg-surface-container px-3 py-1.5 text-[12px] text-on-surface-variant transition-colors hover:border-primary/50 hover:text-primary"
                  >
                    {suggestion}
                  </button>
                ))}
              </div>
            ) : null}
            <form
              onSubmit={(event) => {
                event.preventDefault();
                send(input);
              }}
              className="grid grid-cols-[minmax(0,1fr)_auto] gap-2"
            >
              <Input
                value={input}
                onChange={(e) => setInput(e.target.value)}
                placeholder={
                  isLoading ? "Loading your record…" : "Ask about a strategy, session or run…"
                }
                disabled={isLoading || !context}
              />
              <Button
                type="submit"
                size="icon"
                disabled={thinking || isLoading || !context}
                aria-label="Send message"
              >
                <SendHorizonal className="h-4 w-4" />
              </Button>
            </form>
            <p className="mt-2 text-[11px] leading-relaxed text-on-surface-variant">
              The coach reads statistics FortaFlow computed and is not permitted to calculate its
              own. It explains your record; it does not forecast returns or tell you what to trade.
            </p>
          </div>
        </div>
      </div>
    </AppShell>
  );
}

const countText = (count: number, one: string, many: string) =>
  `${count} ${count === 1 ? one : many}`;

function Avatar({ role, failed }: { role: Message["role"]; failed?: boolean }) {
  return (
    <span
      className={cn(
        "flex h-8 w-8 shrink-0 items-center justify-center rounded-full border",
        role === "user"
          ? "border-outline-variant bg-surface-container-high text-on-surface-variant"
          : failed
            ? "border-destructive/40 bg-destructive/10 text-destructive"
            : "border-primary/40 bg-primary/15 text-primary",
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
 * One turn.
 *
 * `uninterpreted` gets its own visual treatment on purpose. Those replies are the
 * trader's own figures with no model behind them, and putting them in the same bubble
 * as reasoning — which is what the old hardcoded paragraph did — is precisely the
 * confusion this page was rebuilt to remove.
 */
function Bubble({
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
  return (
    <div className={cn("flex gap-3", role === "user" ? "flex-row-reverse" : "flex-row")}>
      <Avatar role={role} failed={failed} />
      <div
        className={cn(
          "max-w-[80%] whitespace-pre-wrap rounded-lg border px-4 py-3 text-[13px] leading-relaxed",
          role === "user"
            ? "border-primary/30 bg-primary/10 text-on-surface"
            : failed
              ? "border-destructive/40 bg-destructive/5 text-on-surface"
              : "border-outline-variant bg-surface-container text-on-surface",
        )}
      >
        {uninterpreted ? (
          <span className="mb-2 flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wide text-warning">
            <Info className="h-3.5 w-3.5 shrink-0" /> Figures only, not interpreted
          </span>
        ) : null}
        {children}
      </div>
    </div>
  );
}
