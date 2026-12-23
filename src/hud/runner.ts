import { renderHudFrame, type HudTab } from "./render.js";
import { loadHudState, type HudState, type LoadHudStateOptions } from "./state.js";

export interface HudOutputStream {
  write: (chunk: string) => unknown;
  isTTY?: boolean;
  columns?: number;
  rows?: number;
}

export interface HudInputStream {
  isTTY?: boolean;
  setRawMode?: (mode: boolean) => unknown;
  resume?: () => unknown;
  pause?: () => unknown;
  on: (event: string, listener: (...args: any[]) => void) => unknown;
  off?: (event: string, listener: (...args: any[]) => void) => unknown;
  removeListener?: (event: string, listener: (...args: any[]) => void) => unknown;
}

export interface HudRunnerOptions extends LoadHudStateOptions {
  once?: boolean;
  json?: boolean;
  tab?: HudTab | string;
  interval?: number | string;
  stdout?: HudOutputStream;
  stdin?: HudInputStream;
  loadState?: (opts: LoadHudStateOptions) => HudState;
}

const VALID_TABS = new Set<HudTab>(["agents", "evidence", "health"]);

export function parseHudTab(raw?: string): HudTab {
  if (!raw) return "agents";
  const lower = raw.trim().toLowerCase() as HudTab;
  if (!VALID_TABS.has(lower)) {
    throw new Error(`Invalid HUD tab "${raw}". Expected agents, evidence, or health.`);
  }
  return lower;
}

export function parseHudInterval(raw?: number | string): number {
  if (raw === undefined) return 1000;
  const num = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isFinite(num) || num < 100) {
    throw new Error(`Invalid HUD interval "${raw}". Expected >= 100 ms.`);
  }
  return Math.floor(num);
}

const TAB_ORDER: readonly HudTab[] = ["agents", "evidence", "health"];

/** Cycle tabs by offset (wraps). Used by h/l and Tab navigation. */
export function cycleTab(current: HudTab, offset: number): HudTab {
  const i = TAB_ORDER.indexOf(current);
  return TAB_ORDER[(i + offset + TAB_ORDER.length * 8) % TAB_ORDER.length]!;
}

export function tabForKey(key: string): HudTab | "quit" | "prev" | "next" | null {
  if (key === "h" || key === "H") return "prev";
  if (key === "l" || key === "L" || key === "\t") return "next";
  if (key === "1") return "agents";
  if (key === "2") return "evidence";
  if (key === "3") return "health";
  if (key === "q" || key === "Q" || key === "\x03") return "quit";
  return null;
}

const ANSI_ESCAPE_SEQ = /\x1b(?:\[[0-?]*[ -/]*[@-~]|O[ -~]|.)/g;

function stripEscapeSequences(chunk: string): string {
  if (!chunk.includes("\x1b")) return chunk;
  return chunk.replace(ANSI_ESCAPE_SEQ, "").replace(/\x1b/g, "");
}

export async function runHud(options: HudRunnerOptions = {}): Promise<number> {
  const tab = parseHudTab(options.tab);
  const interval = parseHudInterval(options.interval);
  const stdout = options.stdout ?? process.stdout;
  const stdin = options.stdin ?? (process.stdin as unknown as HudInputStream);
  const load = options.loadState ?? loadHudState;
  const stateOpts: LoadHudStateOptions = {
    stateDir: options.stateDir,
    healthPath: options.healthPath,
    sessionsDbPath: options.sessionsDbPath,
    env: options.env,
    now: options.now,
  };

  if (options.json) {
    const state = load(stateOpts);
    stdout.write(`${JSON.stringify(state, null, 2)}\n`);
    return 0;
  }

  const isTty = Boolean(stdout.isTTY);
  const forceColor = options.env?.FORCE_COLOR ?? process.env.FORCE_COLOR;
  const ansi = (options.env?.NO_COLOR ?? process.env.NO_COLOR) === undefined
    && (isTty || (forceColor !== undefined && forceColor !== "0"));
  if (options.once) {
    const state = load(stateOpts);
    const frame = renderHudFrame(state, {
      tab,
      width: stdout.columns ?? 100,
      height: stdout.rows ?? 24,
      ansi,
    });
    stdout.write(`${frame}\n`);
    return 0;
  }

  let activeTab: HudTab = tab;

  const draw = () => {
    const state = load({ ...stateOpts, now: options.now });
    const frame = renderHudFrame(state, {
      tab: activeTab,
      width: stdout.columns ?? 100,
      height: stdout.rows ?? 24,
      ansi,
    });
    stdout.write(isTty ? `\x1b[H\x1b[2J${frame}` : `${frame}\n`);
  };

  return new Promise<number>((resolve, reject) => {
    let closed = false;
    let timer: ReturnType<typeof setInterval> | undefined;

    const removeStdinListener = (event: string, listener: (...args: any[]) => void) => {
      if (typeof stdin.off === "function") stdin.off(event, listener);
      else if (typeof stdin.removeListener === "function") stdin.removeListener(event, listener);
    };

    const cleanup = (error?: unknown) => {
      if (closed) return;
      closed = true;
      if (timer) clearInterval(timer);
      removeStdinListener("data", onData);
      removeStdinListener("end", onStreamClose);
      removeStdinListener("close", onStreamClose);
      process.off("SIGINT", onSignal);
      process.off("SIGTERM", onSignal);
      if (stdin.isTTY && typeof stdin.setRawMode === "function") {
        try { stdin.setRawMode(false); } catch {}
      }
      if (typeof stdin.pause === "function") {
        try { stdin.pause(); } catch {}
      }
      if (isTty) {
        try { stdout.write("\x1b[?25h\x1b[?1049l"); } catch {}
      }
      if (error !== undefined) reject(error);
      else resolve(0);
    };

    const safeDraw = () => {
      try {
        draw();
      } catch (err) {
        cleanup(err);
      }
    };

    const onSignal = () => cleanup();
    const onStreamClose = () => cleanup();

    const onData = (chunk: Buffer | string) => {
      const raw = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      const str = stripEscapeSequences(raw);
      for (const ch of str) {
        const action = tabForKey(ch);
        if (action === "quit") {
          cleanup();
          return;
        }
        if (action) {
          activeTab = action === "prev" ? cycleTab(activeTab, -1) : action === "next" ? cycleTab(activeTab, 1) : action;
          safeDraw();
        }
      }
    };

    if (isTty) {
      stdout.write("\x1b[?1049h\x1b[?25l");
    }
    if (stdin.isTTY && typeof stdin.setRawMode === "function") {
      try { stdin.setRawMode(true); } catch {}
    }
    if (typeof stdin.resume === "function") {
      try { stdin.resume(); } catch {}
    }

    stdin.on("data", onData);
    stdin.on("end", onStreamClose);
    stdin.on("close", onStreamClose);
    process.on("SIGINT", onSignal);
    process.on("SIGTERM", onSignal);

    safeDraw();
    if (!closed) {
      timer = setInterval(safeDraw, interval);
    }
  });
}
