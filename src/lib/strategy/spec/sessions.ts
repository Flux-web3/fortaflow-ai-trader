import type { Session } from "../../types";

/** Every session the engine's session filter knows (src/lib/backtest/rules.ts `inSession`). */
export const SESSIONS_ALL: readonly Session[] = ["Asia", "London", "New York", "Sydney"];
