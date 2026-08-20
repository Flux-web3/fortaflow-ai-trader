import { createFileRoute } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { Bot, SendHorizonal, User } from "lucide-react";
import { AppShell } from "@/components/layout/AppShell";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { aiService, strategyService } from "@/lib/services";
import { cn } from "@/lib/utils";

export const Route = createFileRoute("/copilot")({
  head: () => ({
    meta: [
      { title: "Forta AI Copilot — FortaFlow" },
      {
        name: "description",
        content:
          "Ask Forta AI about your strategies, backtests and journal to find what is actually driving or draining your edge.",
      },
      { property: "og:title", content: "Forta AI Copilot — FortaFlow" },
      {
        property: "og:description",
        content: "Conversational strategy intelligence over your own trading data.",
      },
    ],
  }),
  component: Copilot,
});

interface Message {
  id: string;
  role: "user" | "assistant";
  content: string;
}

const suggestions = [
  "Why is my win rate dropping this month?",
  "Which session should I stop trading?",
  "Compare my London and New York performance",
  "What is the weakest condition in my best strategy?",
];

function Copilot() {
  const { data: strategies } = useQuery({
    queryKey: ["strategies"],
    queryFn: () => strategyService.list(),
  });
  const [messages, setMessages] = useState<Message[]>([
    {
      id: "welcome",
      role: "assistant",
      content:
        "I have your strategies, backtests and journal loaded. Ask me what is working, what is not, and what to test next.",
    },
  ]);
  const [input, setInput] = useState("");
  const [thinking, setThinking] = useState(false);
  const endRef = useRef<HTMLDivElement>(null);

  async function send(text: string) {
    const question = text.trim();
    if (!question || thinking) return;
    setMessages((prev) => [...prev, { id: `u-${Date.now()}`, role: "user", content: question }]);
    setInput("");
    setThinking(true);
    try {
      const context = `"${question}" across ${strategies?.length ?? 0} strategies`;
      const answer = await aiService.analyze(context);
      setMessages((prev) => [
        ...prev,
        { id: `a-${Date.now()}`, role: "assistant", content: answer },
      ]);
    } finally {
      setThinking(false);
      requestAnimationFrame(() => endRef.current?.scrollIntoView({ behavior: "smooth" }));
    }
  }

  return (
    <AppShell title="Forta AI Copilot" className="flex flex-col p-0 md:p-0">
      <div className="flex min-h-0 flex-1 flex-col">
        <div className="flex-1 overflow-y-auto px-4 py-6 md:px-6">
          <div className="mx-auto flex max-w-3xl flex-col gap-5">
            {messages.map((message) => (
              <div
                key={message.id}
                className={cn(
                  "flex gap-3",
                  message.role === "user" ? "flex-row-reverse" : "flex-row",
                )}
              >
                <span
                  className={cn(
                    "flex h-8 w-8 shrink-0 items-center justify-center rounded-full border",
                    message.role === "assistant"
                      ? "border-primary/40 bg-primary/15 text-primary"
                      : "border-outline-variant bg-surface-container-high text-on-surface-variant",
                  )}
                >
                  {message.role === "assistant" ? (
                    <Bot className="h-4 w-4" />
                  ) : (
                    <User className="h-4 w-4" />
                  )}
                </span>
                <div
                  className={cn(
                    "max-w-[80%] rounded-lg border px-4 py-3 text-[13px] leading-relaxed",
                    message.role === "assistant"
                      ? "border-outline-variant bg-surface-container text-on-surface"
                      : "border-primary/30 bg-primary/10 text-on-surface",
                  )}
                >
                  {message.content}
                </div>
              </div>
            ))}
            {thinking ? (
              <div className="flex gap-3">
                <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full border border-primary/40 bg-primary/15 text-primary">
                  <Bot className="h-4 w-4" />
                </span>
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
            {messages.length <= 1 ? (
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
                placeholder="Ask about a strategy, session or trade…"
              />
              <Button type="submit" size="icon" disabled={thinking} aria-label="Send message">
                <SendHorizonal className="h-4 w-4" />
              </Button>
            </form>
          </div>
        </div>
      </div>
    </AppShell>
  );
}
