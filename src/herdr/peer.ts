import { triageTaskWithJev } from "../triage/client.js";
import { resolveStageSpec } from "../pipelines/matrix.js";
import { configuredPeers, resolveDelegatedClient, parseCrossHarnessConfig, type CrossHarnessConfig } from "../delegation/cross-harness.js";
import { resolveBaseClientKind, BASE_CLIENTS, loadClientAliases } from "../config/aliases.js";
import { isClientExhausted } from "../config/catalog.js";
import { canRunModel, capableClients, listsModelExactly, modelFit, namedAfterFamily } from "../config/model-owner.js";
import { defaultInstalledClients } from "../config/quota-health.js";
import { classifyPaneBlock, createHerdrClient, readHerdrObservedState, type HerdrClient } from "./client.js";
import { classifyHerdrError } from "./errors.js";
import { inspectPromptBoxAnsi } from "./prompt-box.js";
import type { BaseClientKind, ClientKind, HerdrCommandResult, RoleKind, ReasoningEffort, StageSpec, TriageDecision } from "../types/index.js";
import { reserveHerdrHandle } from "./reservation.js";
import { hasExhaustedUsageQuota } from "../harness/quota.js";
import { readGridWorkerRecords } from "./launcher.js";
import { resolveHerdrContext } from "./context.js";

function assertModelFitsTarget(model: string, target: ClientKind): void {
  if (!BASE_CLIENTS.includes(target as BaseClientKind) || target === "opencode" || canRunModel(target, model)) return;
  const capable = capableClients(model);
  if (capable.length > 0) throw new Error(`Model ${model.trim()} belongs to ${capable.join(" or ")}, not ${target}`);
}

function installedBases(source: ClientKind): ReadonlySet<BaseClientKind> | undefined {
  const installed = defaultInstalledClients();
  if (!installed?.length) return undefined;
  return new Set([resolveBaseClientKind(source), ...installed.map((client) => resolveBaseClientKind(client))]);
}

function quotaRefusal(model: string, base: BaseClientKind, role: RoleKind): Error {
  return new Error(`Model ${model} must run on ${base}, which is quota exhausted for role ${role}`);
}

function placeOnOwnCli(label: ClientKind, role: RoleKind, triage: TriageDecision): { client: ClientKind; account?: string; usable: boolean } {
  const own = resolveDelegatedClient(label, role, { triage, config: parseCrossHarnessConfig("disabled") });
  const usable = own.account !== undefined || resolveBaseClientKind(own.client) === "kiro" || !isClientExhausted(own.client, role);
  return { client: own.client, ...(own.account ? { account: own.account } : {}), usable };
}

function permittedLabel(cli: BaseClientKind, source: ClientKind, config: CrossHarnessConfig, allowed: readonly ClientKind[]): ClientKind {
  const refused = () => new Error(`Peer target ${cli} is disallowed by cross-harness configuration for ${source}`);
  if (config.mode === "disabled") throw refused();
  if (config.mode === "auto") return cli;
  const aliases = loadClientAliases();
  const label = allowed.includes(cli)
    ? cli
    : allowed.find((peer) => (BASE_CLIENTS.includes(peer as BaseClientKind) || Object.hasOwn(aliases, peer)) && resolveBaseClientKind(peer) === cli);
  if (!label) throw refused();
  return label;
}

function namedChoice(candidates: readonly BaseClientKind[], model: string): BaseClientKind | undefined {
  const named = candidates.filter((base) => namedAfterFamily(base, model));
  const exact = named.filter((base) => listsModelExactly(base, model));
  const pool = exact.length > 0 ? exact : named;
  return pool.length === 1 ? pool[0] : undefined;
}

function placeExplicitModel(input: { source: ClientKind; model: string }, role: RoleKind, triage: TriageDecision, config: CrossHarnessConfig, allowed: readonly ClientKind[], delegated: { client: ClientKind }): { client: ClientKind; account?: string } | undefined {
  const model = input.model.trim();
  if (listsModelExactly(delegated.client, model)) return undefined;
  const sourceBase = resolveBaseClientKind(input.source);
  const own = modelFit(input.source, model) === "yes" ? placeOnOwnCli(input.source, role, triage) : undefined;
  if (own?.usable) return { client: own.client, ...(own.account ? { account: own.account } : {}) };
  if (canRunModel(delegated.client, model)) return undefined;
  const capable = capableClients(model);
  const installed = installedBases(input.source);
  const present = (installed ? capable.filter((base) => installed.has(base)) : capable).filter((base) => base !== sourceBase);
  const chosen = present.length === 1 ? present[0]
    : present.length > 1 ? namedChoice(present, model)
    : capable.length === 1 && capable[0] !== sourceBase ? capable[0] : undefined;
  if (chosen) {
    const label = permittedLabel(chosen, input.source, config, allowed);
    if (installed && !installed.has(chosen)) throw new Error(`Model ${model} needs ${chosen}, which is not installed`);
    const placed = placeOnOwnCli(label, role, triage);
    if (!placed.usable) throw quotaRefusal(model, chosen, role);
    return { client: placed.client, ...(placed.account ? { account: placed.account } : {}) };
  }
  if (own) throw quotaRefusal(model, sourceBase, role);
  if (capable.length > 0) {
    const named = capable.map((base) => (installed && !installed.has(base) ? `${base} (not installed)` : base));
    throw new Error(`Model ${model} cannot run on ${delegated.client}; CLIs that can run it: ${named.join(", ")}`);
  }
  return undefined;
}

export async function resolvePeerStage(input: { prompt: string; source: ClientKind; target?: ClientKind; role?: RoleKind; model?: string; effort?: string; crossHarness?: string }) {
  if (!input.prompt?.trim()) throw new Error("A nonempty peer prompt is required");
  const role = input.role ?? "researcher";
  if (!["researcher", "implementer", "reviewer", "advisor", "reader"].includes(role)) throw new Error("Invalid peer role");
  if (input.effort && !["standard", "high", "xhigh"].includes(input.effort)) throw new Error("Invalid effort: standard, high or xhigh required");
  const config = parseCrossHarnessConfig(input.crossHarness ?? process.env.HERDR_JEV_CROSS_HARNESS ?? "auto");
  const allowed = configuredPeers(input.source, config);
  if (input.target && input.target !== input.source &&
    (config.mode === "disabled" || (config.mode === "mapped" && !allowed.includes(input.target)))) {
    throw new Error(`Peer target ${input.target} is disallowed by cross-harness configuration for ${input.source}`);
  }
  if (input.target && input.model?.trim()) assertModelFitsTarget(input.model, input.target);
  const triage = await triageTaskWithJev(input.prompt);
  const delegated = resolveDelegatedClient(input.source, role, { triage, config });
  let client: ClientKind = delegated.client;
  let delegatedAccount = delegated.account;
  if (input.target) {
    client = input.target;
    delegatedAccount = undefined;
  } else {
    const placed = input.model?.trim() ? placeExplicitModel({ source: input.source, model: input.model }, role, triage, config, allowed, delegated) : undefined;
    if (placed) {
      client = placed.client;
      delegatedAccount = placed.account;
    } else if (delegated.allExhausted) {
      throw new Error(`All configured peer and source harnesses are quota exhausted for role ${role}`);
    }
  }
  if (!BASE_CLIENTS.includes(client as any) && !loadClientAliases()[client]) throw new Error(`Unknown peer harness: ${client}`);
  const base = resolveBaseClientKind(client);
  if (base === "codex" && !delegatedAccount && hasExhaustedUsageQuota("codex")) throw new Error("Codex account quota is exhausted in a fresh usage observation; select another permitted peer");
  if (base === "kiro" && !input.model?.trim()) throw new Error("Kiro peer requires a verified model from kiro-cli chat --list-models --format json");
  const isDifferentClient = base !== resolveBaseClientKind(input.source);
  const stageEffort = input.effort ?? (isDifferentClient || role === "reader" ? undefined : triage.effort);
  const stage = base === "kiro"
    ? { role, client, model: input.model!.trim(), effort: (input.effort ?? triage.effort) as ReasoningEffort, extraFlags: [] as string[], description: "Kiro peer with explicit model; native scalar effort unavailable" }
    : resolveStageSpec(client, role, stageEffort as ReasoningEffort | undefined);
  if (input.model) stage.model = input.model;
  stage.client = client;
  if (delegatedAccount) (stage as StageSpec).account = delegatedAccount;
  if (input.effort && !["codex", "claude", "antigravity"].includes(base)) throw new Error(`Explicit effort is unsupported by ${client}`);
  return { client, stage, triage };
}

export interface BroadcastPeerMessageInput {
  text: string;
  wait?: boolean;
  timeoutMs?: number;
  lines?: number;
  exclude?: string | string[];
  callerPaneId?: string;
}

export interface PeerBroadcastResult {
  agent: string;
  paneId: string;
  acknowledged: boolean;
  state: string;
}

export async function broadcastPeerMessage(
  input: BroadcastPeerMessageInput,
  herdr: HerdrClient = createHerdrClient(),
): Promise<PeerBroadcastResult[]> {
  if (!input.text?.trim()) throw new Error("A nonempty message is required");
  const timeoutMs = input.timeoutMs ?? 900000;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 3600000) throw new Error("Timeout must be from 1 to 3600000 ms");
  const lines = input.lines ?? 2000;
  if (!Number.isInteger(lines) || lines < 1 || lines > 100000) throw new Error("Line limit must be an integer from 1 to 100000");

  let callerPaneId = input.callerPaneId;
  if (!callerPaneId) {
    if (process.env.HERDR_ENV === "1") {
      const context = await resolveHerdrContext({});
      callerPaneId = context.sourcePaneId;
    } else {
      try {
        const context = await resolveHerdrContext({});
        callerPaneId = context.sourcePaneId;
      } catch {}
      if (!callerPaneId) {
        callerPaneId = process.env.HERDR_PANE_ID ?? process.env.HERDR_JEV_SOURCE_PANE_ID;
      }
    }
  }
  if (!callerPaneId) throw new Error("Caller pane unavailable");

  const records = readGridWorkerRecords(callerPaneId);
  let livePaneIds: Set<string> | null = null;
  const byTerminal = new Map<string, string>();
  let liveScope: "all" | "tab" = "all";

  const parsePaneSet = (stdout: string): { paneIds: Set<string>; terminalMap: Map<string, string> } | null => {
    try {
      const parsed = JSON.parse(stdout);
      const rawPanes =
        parsed?.result?.panes
        ?? parsed?.panes
        ?? parsed?.result?.layout?.panes
        ?? parsed?.layout?.panes
        ?? (Array.isArray(parsed?.result) ? parsed.result : Array.isArray(parsed) ? parsed : null);
      if (!Array.isArray(rawPanes)) return null;
      const paneIds = new Set<string>();
      const terminalMap = new Map<string, string>();
      for (const p of rawPanes) {
        if (typeof p === "string" && p) {
          paneIds.add(p);
          continue;
        }
        if (!p || typeof p !== "object") continue;
        const pid = p.pane_id ?? p.id;
        if (typeof pid === "string" && pid) {
          paneIds.add(pid);
          const tid = p.terminal_id ?? p.terminalId;
          if (typeof tid === "string" && tid) terminalMap.set(tid, pid);
        }
      }
      return { paneIds, terminalMap };
    } catch {
      return null;
    }
  };

  if (herdr.listPanes) {
    try {
      const listResult = await herdr.listPanes();
      if (listResult.ok) {
        const parsed = parsePaneSet(listResult.stdout);
        if (parsed) {
          livePaneIds = parsed.paneIds;
          for (const [tid, pid] of parsed.terminalMap) byTerminal.set(tid, pid);
        }
      }
    } catch {}
  }

  if (livePaneIds === null && herdr.paneLayout) {
    try {
      const layoutResult = await herdr.paneLayout(callerPaneId);
      if (layoutResult.ok) {
        const parsed = parsePaneSet(layoutResult.stdout);
        if (parsed) {
          livePaneIds = parsed.paneIds;
          liveScope = "tab";
          for (const [tid, pid] of parsed.terminalMap) byTerminal.set(tid, pid);
        }
      }
    } catch {}
  }

  const resolvedWorkers: Array<{ paneId: string; recordHandle?: string | null }> = [];
  const seenWorkers = new Set<string>();
  for (const record of records) {
    let targetId: string | null = null;
    if (livePaneIds === null) {
      targetId = record.paneId;
    } else if (livePaneIds.has(record.paneId)) {
      targetId = record.paneId;
    } else if (record.terminalId && byTerminal.has(record.terminalId)) {
      targetId = byTerminal.get(record.terminalId)!;
    } else if (liveScope === "tab" && record.layout === "tab") {
      targetId = record.paneId;
    } else if (herdr.getAgent) {
      const check = await herdr.getAgent(record.paneId);
      if (check?.ok) {
        let checkedPane = record.paneId;
        try {
          const parsed = JSON.parse(check.stdout);
          const agentPane = parsed?.result?.agent?.pane_id ?? parsed?.agent?.pane_id;
          if (typeof agentPane === "string" && agentPane) checkedPane = agentPane;
        } catch {}
        targetId = checkedPane;
      }
    }
    if (targetId && targetId !== callerPaneId && !seenWorkers.has(targetId)) {
      seenWorkers.add(targetId);
      resolvedWorkers.push({ paneId: targetId, recordHandle: record.handle });
    }
  }
  const workers = resolvedWorkers;

  const excluded = new Set<string>();
  if (input.exclude) {
    const rawList = typeof input.exclude === "string" ? input.exclude.split(",") : input.exclude;
    for (const item of rawList) {
      const trimmed = item.trim();
      if (trimmed) excluded.add(trimmed);
    }
  }

  const results: PeerBroadcastResult[] = [];
  const deadline = Date.now() + timeoutMs;

  for (const worker of workers) {
    const workerPaneId = worker.paneId;
    let agentName = workerPaneId;
    let paneId = workerPaneId;
    const identity = await herdr.getAgent?.(workerPaneId);
    if (identity?.ok) {
      try {
        const data = JSON.parse(identity.stdout);
        const agentObj = data.result?.agent ?? data.agent;
        if (agentObj) {
          if (typeof agentObj.name === "string" && agentObj.name) agentName = agentObj.name;
          else if (typeof agentObj.tokens?.jev_handle === "string" && agentObj.tokens.jev_handle) agentName = agentObj.tokens.jev_handle;
          if (typeof agentObj.pane_id === "string" && agentObj.pane_id) paneId = agentObj.pane_id;
        }
      } catch {}
    }

    if (paneId === callerPaneId || agentName === callerPaneId) continue;
    if (
      excluded.has(agentName) ||
      excluded.has(paneId) ||
      excluded.has(workerPaneId) ||
      (worker.recordHandle && excluded.has(worker.recordHandle))
    ) continue;

    const remainingTimeout = deadline - Date.now();
    if (remainingTimeout <= 0) {
      results.push({ agent: agentName, paneId, acknowledged: false, state: "timeout" });
      continue;
    }

    let sendTarget = workerPaneId;
    if (agentName !== workerPaneId) {
      const check = await herdr.getAgent?.(agentName);
      if (check?.ok) sendTarget = agentName;
    }

    try {
      const resStr = await converseWithPeer(
        { target: sendTarget, text: input.text, wait: input.wait, timeoutMs: remainingTimeout, lines },
        herdr,
      );
      const parsed = JSON.parse(resStr);
      const state = parsed.state ?? (input.wait ? "done" : "working");
      results.push({ agent: agentName, paneId, acknowledged: true, state });
    } catch (error: any) {
      let state = "unknown";
      const message = error?.message ?? "";
      const match = message.match(/Peer (?:is|response is) ([a-zA-Z0-9_-]+)/);
      if (match) {
        state = match[1];
      } else if (/timeout/i.test(message)) {
        state = "timeout";
      } else if (/blocked|trust/i.test(message)) {
        state = "blocked";
      } else if (/draft_hold/i.test(message)) {
        state = "draft_hold";
      } else {
        try {
          const status = await herdr.getAgent?.(sendTarget);
          if (status?.ok) state = readHerdrObservedState(status) ?? "unknown";
        } catch {}
      }
      results.push({ agent: agentName, paneId, acknowledged: false, state });
    }
  }

  return results;
}

function peerIdentity(stdout: string) {
  try {
    const parsed = JSON.parse(stdout);
    const agent = parsed?.result?.agent ?? parsed?.agent;
    const kind = typeof agent?.agent === "string" && agent.agent ? agent.agent : undefined;
    return {
      pane: agent?.pane_id,
      terminal: agent?.terminal_id,
      session: agent?.agent_session?.value,
      name: agent?.name,
      handle: agent?.tokens?.jev_handle,
      clientKind: kind === "agy" ? "antigravity" : kind,
    };
  } catch {
    return {};
  }
}

export async function converseWithPeer(
  input: {
    target?: string;
    expectedPaneId?: string;
    all?: boolean;
    exclude?: string | string[];
    callerPaneId?: string;
    text?: string;
    wait?: boolean;
    timeoutMs?: number;
    lines?: number;
  },
  herdr: HerdrClient = createHerdrClient(),
) {
  if (input.all) {
    if (input.target) throw new Error("--all is mutually exclusive with target");
    const results = await broadcastPeerMessage(
      {
        text: input.text ?? "",
        callerPaneId: input.callerPaneId,
        exclude: input.exclude,
        wait: input.wait,
        timeoutMs: input.timeoutMs,
        lines: input.lines,
      },
      herdr,
    );
    return JSON.stringify(results);
  }
  const handle = input.target;
  if (!handle?.trim()) throw new Error("Peer agent handle is required");
  if (input.text !== undefined && !input.text.trim()) throw new Error("A nonempty message is required");
  const timeoutMs = input.timeoutMs ?? 900000;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 3600000) throw new Error("Timeout must be from 1 to 3600000 ms");
  const lines = input.lines ?? 2000;
  if (!Number.isInteger(lines) || lines < 1 || lines > 100000) throw new Error("Line limit must be an integer from 1 to 100000");
  const identity = await herdr.getAgent?.(handle);
  if (!identity?.ok) throw new Error("Cannot resolve the existing peer");
  const resolved = peerIdentity(identity.stdout);
  const { pane } = resolved;
  let { clientKind } = resolved;
  if (!pane) throw new Error("Peer pane identity unavailable");
  if (input.expectedPaneId !== undefined && pane !== input.expectedPaneId) throw new Error("Peer pane identity changed");
  const target = input.expectedPaneId ?? handle;
  const snapshot = async (state: ReturnType<typeof readHerdrObservedState>) => {
    const screen = await herdr.readAgent!(target, lines, state === "idle" || state === "done" ? "recent" : "visible");
    if (!screen.ok) throw new Error(screen.stderr || screen.stdout);
    return JSON.stringify({ target, paneId: pane, state, observedStateOnly: true,
      output: screen.stdout, lineLimit: lines, source: "bounded terminal snapshot; increase lines to inspect a longer response" });
  };
  if (input.text === undefined) {
    let state = readHerdrObservedState(identity);
    if (input.wait) {
      const waited = await herdr.waitFor({ target, timeoutMs, waitForReply: true });
      if (!waited.ok) throw new Error(waited.stderr || waited.stdout);
      state = readHerdrObservedState(waited);
      if (state !== "idle" && state !== "done") throw new Error(`Peer response is ${state ?? "unknown"}; inspect the existing peer`);
    }
    return snapshot(state);
  }
  const release = await reserveHerdrHandle(`pane:${pane}`);
  try {
    let expected = resolved;
    const checkTarget = (status: HerdrCommandResult | undefined) => {
      const state = status?.ok ? readHerdrObservedState(status) : null;
      if (status?.ok) {
        const current = peerIdentity(status.stdout);
        if (input.expectedPaneId !== undefined && Object.entries(expected).some(
          ([key, value]) => value != null && value !== current[key as keyof typeof current],
        )) throw new Error("Peer pane identity changed");
        expected = current;
        clientKind = current.clientKind ?? clientKind;
      }
      if (state !== "idle" && state !== "done") throw new Error(`Peer is ${state ?? "unknown"}; read or wait before sending another turn`);
      return state;
    };
    const state = checkTarget(await herdr.getAgent?.(target));
    let before = await herdr.readAgent?.(target, undefined, undefined, "ansi");
    if (before && !before.ok && !/agent_not_found|pane_not_found/i.test(`${before.stdout}\n${before.stderr}`)) {
      const plainFallback = await herdr.readAgent?.(target);
      if (plainFallback?.ok) before = plainFallback;
    }
    if (!before?.ok) throw new Error(before?.stderr || "Peer read unavailable");
    const block = classifyPaneBlock(before);
    if (block === "trust") throw new Error("Resolve repository trust in the peer pane before messaging");
    if (block === "selection") throw new Error("Resolve the selection menu in the peer pane before messaging");
    const hasAnsi = /\x1b\[/.test(before.stdout);
    const hasExplicitDraft = /\[Pasted text #\d+/i.test(before.stdout) || /(?:^|\n)\s*(?:[│┃]\s*)?[❯›]\s*!/.test(before.stdout);
    if (hasAnsi || hasExplicitDraft) {
      const promptBox = inspectPromptBoxAnsi(before.stdout, { clientKind, agentStatus: state });
      if (promptBox.state === "human_draft" && promptBox.shouldHold) {
        throw new Error("Human draft present in peer prompt box (draft_hold); clear or submit it before messaging");
      }
    }
    if (input.expectedPaneId !== undefined) checkTarget(await herdr.getAgent?.(target));
    const sent = await herdr.prompt({ target, text: input.text, wait: true, waitForStart: !input.wait, waitForReply: input.wait, timeoutMs });
    if (!sent.ok) {
      const classified = classifyHerdrError(sent);
      const detail = classified.message || sent.stderr || sent.stdout || "no acknowledgement";
      throw new Error(
        `Message acknowledgement uncertain (${classified.category}${classified.code ? `:${classified.code}` : ""}); inspect the existing peer before retrying: ${detail}`,
      );
    }
    if (!input.wait) return JSON.stringify({ target, paneId: pane, acknowledged: true, state: "working" });
    const completed = readHerdrObservedState(sent);
    if (completed !== "idle" && completed !== "done") throw new Error(`Peer response is ${completed ?? "unknown"}; inspect the existing peer`);
    return await snapshot(completed);
  } finally { await release(); }
}
