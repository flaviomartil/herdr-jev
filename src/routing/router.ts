import { performance } from "node:perf_hooks";
import { randomUUID } from "node:crypto";
import { Lru, hashKey } from "../cache/lru.js";
import {
  ResilientJevClient,
  getGlobalJevClient,
  type ResilientJevOptions,
  type JevFailure,
  JevError,
} from "../triage/jev-client.js";
import {
  COMMAND_PREFIX,
  CONTINUATIONS,
  DEFAULT_MODELS,
  DEFAULT_TOOLS,
  type ModelTierCard,
  type SkillCard,
  type ToolDef,
} from "./catalog.js";
import {
  decideRoute,
  DEFAULT_POLICY_THRESHOLDS,
  resolveRouteDelegation,
  type PolicyThresholds,
  type RoutePolicyOptions,
  type RouteTurnDecision,
} from "./policy.js";
import { buildRoutingQuestions, routingAnswersStatus, type WorkShape } from "./questions.js";
import { ROUTE_CACHE_VERSION, type RouteDiskCache } from "./route-cache.js";
import type { ClientKind } from "../types/index.js";

export type RouteMode = "off" | "shadow" | "active";
export type RouteReason = "judged" | "shortcut" | "off" | "shadow" | "invalid_answer" | "abstained" | JevFailure;

export interface RouteSummary {
  tier: RouteTurnDecision["tier"];
  effort: RouteTurnDecision["effort"];
  toolCount: number;
  hasSkill: boolean;
}

export interface RouteObservation {
  id: string;
  specId: "turn.route";
  specVersion: 1;
  mode: RouteMode;
  source: RouterTelemetry["source"];
  reason: RouteReason;
  applied: RouteSummary;
  judged: RouteSummary | null;
  latencyMs: number;
  inputTokens: number;
  outputTokens: number;
}

function summarizeRoute(decision: RouteTurnDecision): RouteSummary {
  return { tier: decision.tier, effort: decision.effort, toolCount: decision.tools.length, hasSkill: decision.skill !== null };
}

export interface TurnInput {
  message: string;
  recentContext?: string;
  unavailableTools?: string[];
  client?: ClientKind;
  configDir?: string;
  stateDir?: string;
}

export interface RouterTelemetry {
  totalMs: number;
  jevMs: number;
  source: "shortcut" | "cache" | "jev" | "fallback";
  model: string;
  requestId?: string;
  recorded?: boolean;
}

export interface FullRouteResult {
  decision: RouteTurnDecision;
  telemetry: RouterTelemetry;
  observation: RouteObservation;
}

export function normalizeDiacritics(text: string): string {
  return text.normalize("NFD").replace(/[\u0300-\u036f]/g, "");
}

export function isShortcut(input: TurnInput): boolean {
  const text = input.message.trim();
  if (text.length === 0) return true;
  if (COMMAND_PREFIX.test(text)) return true;
  const bare = normalizeDiacritics(text.toLowerCase().replace(/[.!¡]+$/, ""));
  return CONTINUATIONS.has(bare);
}

export function shortcutRoute(input: TurnInput, policyOptions: RoutePolicyOptions = {}): RouteTurnDecision {
  const text = input.message.trim();
  const why = COMMAND_PREFIX.test(text)
    ? ["slash command: harness already has explicit intent"]
    : text.length === 0
      ? ["empty turn"]
      : ["bare continuation acknowledgment"];
  const delegation = resolveRouteDelegation("direct", {
    client: input.client ?? policyOptions.client,
    configDir: input.configDir ?? policyOptions.configDir,
    stateDir: input.stateDir ?? policyOptions.stateDir,
    env: policyOptions.env,
  });
  return {
    tier: "fast",
    model: DEFAULT_MODELS[0].id,
    effort: "low",
    tools: [],
    skill: null,
    why,
    gateScore: 0,
    workShape: "direct",
    delegation,
  };
}

function inferHeuristicWorkShape(message: string, combinedText: string): WorkShape {
  const trimmed = message.trim();
  const normMessage = normalizeDiacritics(trimmed);
  if (/\b(do not|don't|dont|nao)\s+(delegate|delegar|delegue|spawn)\b/i.test(combinedText)) return "direct";

  // Strip quoted titles/strings so quoted verbs like '"Fix the API" is the patch title; review it' don't trigger implement
  const unquoted = normMessage.replace(/"[^"]*"|`[^`]*`|“[^”]*”|(?:^|[\s(])'[^'\n]*'|‘[^’]*’/g, " ");

  // Questions and advice/guidance requests stay direct inline
  if (/^\s*(?:how|what|why|where|when|como|por que|o que)\b/i.test(unquoted)) return "direct";
  if (/^\s*(?:tell me|me diga|diga o que|describe|descreva|show me|mostre|teach me|ensine|suggest|give me (?:a plan|advice|guidance)|i need guidance)\b/i.test(unquoted)) {
    return "direct";
  }

  // Review/audit vs writing intent (with explicit investigate+fix repair exception)
  const writing = /\b(?:implement|implemente|implementar|refactor|refatore|refatorar|build|construa|create|crie|fix|corrija|corrigir|conserte|consertar|add|adicione|adicionar|migrate|migrar|write tests|escreva testes|update|atualize|change|altere|modify|modifique)\b/i.exec(unquoted);
  const reading = /\b(?:review|revis(?:e|ao)|audit|audite|auditoria|inspect|inspecione|check|cheque|verif(?:y|ique)|analy[sz]e|analise|evaluate|avalie|investigate|investigue|diagnose|diagnostique|debug|explain|explique|describe|descreva|show|mostre|teach|ensine|find bugs|encontre bugs)\b/i.exec(unquoted);

  if (reading) {
    const repair = /(?:\b(?:and|then|e|depois)|[.,;:])\s+(?:fix|implement|corrija|implemente)\b(?!\s+(?:for|of|de|para)\b)/i.exec(unquoted);
    const repairRequested =
      repair !== null &&
      ["investigate", "diagnose", "debug", "investigue", "diagnostique"].includes(reading[0].toLowerCase()) &&
      !/\b(?:guide|tutorial|article|documentation|description|manual|reference|example|instructions|guia|artigo|documentacao|descricao|exemplo|instrucoes)\b.*\b(?:how|como)\b/is.test(unquoted.slice(0, repair.index)) &&
      (!/\b(?:how|como)\s+(?!to\b)/i.test(unquoted.slice(0, repair.index)) || /^[.;:]/.test(repair[0]));

    if (!writing || (reading.index < writing.index && !repairRequested)) {
      return /\b(?:review|revis(?:e|ao)|audit|audite|auditoria|security|regress)\b/i.test(unquoted) ? "review" : "direct";
    }
    if (repairRequested) return "implement";
  }

  if (writing) {
    const prefix = unquoted.slice(0, writing.index);
    const politePrefix = /^\s*(?:(?:(?:can|could|would|will)\s+you|(?:i|we)\s+(?:want|need)\s+(?:you\s+)?to|(?:quero|preciso)(?:\s+que\s+voce)?)\s+)?(?:(?:please|por\s+favor)[,\s]+)?$/i;
    if (prefix.trim().length > 0 && !politePrefix.test(prefix) && /\b(?:developers?|teams?|people|they|guide|article|how)\b/i.test(prefix)) {
      return "direct";
    }
  }

  if (/\b(arquitet|architect|design decision|decisao de arquitetura|multi-tenant|protocolo|consenso|cross-system|migration plan)\b/i.test(unquoted)) {
    return "architecture";
  }
  if (/\b(bulk|mass|sweep|across (the |all )?(repo|codebase|files)|all files|todos os arquivos|parallel|paralelo|rename all|replace all|find all|search all|grep all)\b/i.test(unquoted)) {
    return "bulk_parallel";
  }
  if (writing) return "implement";
  if (trimmed.length > 250) return "implement";
  return "direct";
}

export function heuristicRoute(
  input: TurnInput,
  toolsCatalog: Record<string, ToolDef> = DEFAULT_TOOLS,
  modelsCatalog: readonly ModelTierCard[] = DEFAULT_MODELS,
  skillsCatalog: Record<string, SkillCard> = {},
  policyOptions: RoutePolicyOptions = {},
): RouteTurnDecision {
  const mergedPolicy: RoutePolicyOptions = {
    client: input.client ?? policyOptions.client,
    configDir: input.configDir ?? policyOptions.configDir,
    stateDir: input.stateDir ?? policyOptions.stateDir,
    env: policyOptions.env,
  };
  if (isShortcut(input)) return shortcutRoute(input, mergedPolicy);

  const text = normalizeDiacritics(`${input.message}\n${input.recentContext ?? ""}`);

  // Tier heuristic: highest matching card
  let modelIdx = 0;
  modelsCatalog.forEach((m, idx) => {
    if (m.hints?.some((h) => h.test(text))) {
      modelIdx = Math.max(modelIdx, idx);
    }
  });
  if (input.message.trim().length > 250) {
    modelIdx = Math.max(modelIdx, 1); // at least balanced for long prompts
  }

  const modelCard = modelsCatalog[modelIdx] ?? modelsCatalog[0];
  const tier = modelCard.tier;
  const effort = modelIdx >= 2 ? "xhigh" : modelIdx === 1 ? "high" : "low";

  // Tools heuristic
  const tools: string[] = [];
  const blocked = new Set(input.unavailableTools ?? []);
  for (const [toolName, def] of Object.entries(toolsCatalog)) {
    if (blocked.has(toolName)) continue;
    if (def.hints?.some((h) => h.test(text))) {
      tools.push(toolName);
    }
  }

  // Skills heuristic
  let skill: string | null = null;
  for (const [skillId, card] of Object.entries(skillsCatalog)) {
    if (card.hints?.some((h) => h.test(text))) {
      skill = skillId;
      break;
    }
  }

  const workShape = inferHeuristicWorkShape(input.message, text);
  const delegation = resolveRouteDelegation(workShape, mergedPolicy);

  return {
    tier,
    model: modelCard.id,
    effort,
    tools,
    skill,
    why: ["deterministic regex heuristic fallback"],
    gateScore: skill ? 0.75 : 0.25,
    workShape,
    delegation,
  };
}

export class TurnRouter {
  private readonly jevClient: ResilientJevClient;
  private readonly cache = new Lru<{ decision: RouteTurnDecision; judged: RouteSummary | null; reason: RouteReason }>(256);
  private readonly tools: Record<string, ToolDef>;
  private readonly models: readonly ModelTierCard[];
  private readonly skills: Record<string, SkillCard>;
  private readonly thresholds: PolicyThresholds;
  private readonly mode: RouteMode;
  private readonly policyOptions: RoutePolicyOptions;
  private readonly diskCache: RouteDiskCache | null;
  private late: Promise<void> | null = null;
  private writes: Promise<unknown> | null = null;

  constructor(options: {
    jevOptions?: ResilientJevOptions;
    tools?: Record<string, ToolDef>;
    models?: readonly ModelTierCard[];
    skills?: Record<string, SkillCard>;
    thresholds?: PolicyThresholds;
    mode?: RouteMode;
    client?: ClientKind;
    configDir?: string;
    stateDir?: string;
    env?: NodeJS.ProcessEnv;
    diskCache?: RouteDiskCache | null;
  } = {}) {
    this.diskCache = options.diskCache ?? null;
    this.jevClient = options.jevOptions
      ? new ResilientJevClient(options.jevOptions)
      : getGlobalJevClient();
    this.tools = options.tools ?? DEFAULT_TOOLS;
    this.models = options.models ?? DEFAULT_MODELS;
    this.skills = options.skills ?? {};
    this.thresholds = options.thresholds ?? DEFAULT_POLICY_THRESHOLDS;
    this.mode = options.mode ?? "active";
    this.policyOptions = {
      client: options.client,
      configDir: options.configDir,
      stateDir: options.stateDir,
      env: options.env,
    };
    if (!["off", "shadow", "active"].includes(this.mode)) throw new Error("invalid_route_mode");
  }

  get deadlineMs(): number {
    return this.jevClient.deadline;
  }

  settleLate(timeoutMs: number): Promise<void> {
    return this.settle(this.late, timeoutMs);
  }

  settleWrites(timeoutMs: number): Promise<void> {
    return this.settle(this.writes, timeoutMs);
  }

  private persist(diskKey: string, answers: unknown): void {
    const cache = this.diskCache;
    if (!cache) return;
    const previous = this.writes ?? Promise.resolve();
    this.writes = previous
      .then(() => new Promise<void>((resolve) => setImmediate(resolve)))
      .then(() => cache.set(diskKey, answers))
      .catch(() => false);
  }

  private async settle(pending: Promise<unknown> | null, timeoutMs: number): Promise<void> {
    if (!pending) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const bound = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, Math.max(0, timeoutMs));
    });
    try {
      await Promise.race([pending, bound]);
    } finally {
      clearTimeout(timer);
    }
  }

  prewarm(): Promise<boolean> {
    return this.mode === "off" ? Promise.resolve(true) : this.jevClient.prewarm();
  }

  async route(input: TurnInput, signal?: AbortSignal): Promise<FullRouteResult> {
    const started = performance.now();
    const elapsed = () => performance.now() - started;
    const finish = (decision: RouteTurnDecision, telemetry: RouterTelemetry, reason: RouteReason, judged: RouteSummary | null = null, inputTokens = 0, outputTokens = 0): FullRouteResult => ({
      decision,
      telemetry,
      observation: { id: randomUUID(), specId: "turn.route", specVersion: 1, mode: this.mode, source: telemetry.source, reason, applied: summarizeRoute(decision), judged, latencyMs: telemetry.totalMs, inputTokens, outputTokens },
    });

    const effectivePolicy: RoutePolicyOptions = {
      client: input.client ?? this.policyOptions.client,
      configDir: input.configDir ?? this.policyOptions.configDir,
      stateDir: input.stateDir ?? this.policyOptions.stateDir,
      env: this.policyOptions.env,
    };

    // Lane 1: Shortcut (0ms)
    if (isShortcut(input)) {
      return finish(shortcutRoute(input, effectivePolicy), {
          totalMs: elapsed(),
          jevMs: 0,
          source: "shortcut",
          model: "none",
        }, "shortcut");
    }

    if (this.mode === "off") return finish(heuristicRoute(input, this.tools, this.models, this.skills, effectivePolicy), { totalMs: elapsed(), jevMs: 0, source: "fallback", model: "heuristic" }, "off");

    // Lane 2: Cache
    const key = hashKey("turn_route", {
      message: input.message.trim(),
      context: input.recentContext?.trim() ?? "",
      client: effectivePolicy.client ?? "claude",
      tools: Object.keys(this.tools),
      skills: Object.keys(this.skills),
      unavailableTools: [...new Set(input.unavailableTools ?? [])].sort(),
    });

    const cached = this.cache.get(key);
    if (cached) {
      return finish(cached.decision, {
          totalMs: elapsed(),
          jevMs: 0,
          source: "cache",
          model: "cache",
        }, cached.reason, cached.judged);
    }

    const availableToolsList: Record<string, ToolDef> = {};
    const blocked = new Set(input.unavailableTools ?? []);
    for (const [toolName, def] of Object.entries(this.tools)) {
      if (!blocked.has(toolName)) {
        availableToolsList[toolName] = def;
      }
    }

    const questions = buildRoutingQuestions(availableToolsList, this.skills);
    const diskKey = this.diskCache
      ? hashKey("turn_route_disk", { key, schema: ROUTE_CACHE_VERSION, jev: this.jevClient.modelId, questions })
      : "";

    const stored = this.diskCache?.get(diskKey) ?? null;
    if (stored && routingAnswersStatus(stored, questions) === "valid") {
      const judged = decideRoute(stored, availableToolsList, this.models, this.thresholds, effectivePolicy);
      const decision = this.mode === "active" ? judged : heuristicRoute(input, availableToolsList, this.models, this.skills, effectivePolicy);
      const reason = this.mode === "shadow" ? "shadow" : "judged";
      this.cache.set(key, { decision, judged: summarizeRoute(judged), reason });
      return finish(decision, {
          totalMs: elapsed(),
          jevMs: 0,
          source: "cache",
          model: "cache",
        }, reason, summarizeRoute(judged));
    }

    // Lane 3: Jev Call with strict deadline and fallback
    const statePayload = {
      latest_user_message: input.message.slice(0, 1500),
      recent_context: (input.recentContext ?? "").slice(0, 800),
    };

    let lateDone: () => void = () => {};
    let lateWrite: Promise<unknown> = Promise.resolve();
    const latePromise = new Promise<void>((resolve) => {
      lateDone = resolve;
    });

    try {
      const outcome = await this.jevClient.ask(
        statePayload,
        questions,
        signal,
        (late) => {
          if (routingAnswersStatus(late.answers, questions) !== "valid") return;
          if (this.mode === "active") {
            const lateDecision = decideRoute(late.answers, availableToolsList, this.models, this.thresholds, effectivePolicy);
            this.cache.set(key, { decision: lateDecision, judged: summarizeRoute(lateDecision), reason: "judged" });
          }
          if (this.diskCache) lateWrite = this.diskCache.set(diskKey, late.answers);
        },
        () => {
          void lateWrite.finally(lateDone);
        },
      );

      const status = routingAnswersStatus(outcome.answers, questions);
      const judged = status === "valid" ? decideRoute(outcome.answers, availableToolsList, this.models, this.thresholds, effectivePolicy) : null;
      const decision = judged && this.mode === "active" ? judged : heuristicRoute(input, availableToolsList, this.models, this.skills, effectivePolicy);
      const reason = status !== "valid" ? status : this.mode === "shadow" ? "shadow" : "judged";
      if (judged) {
        this.cache.set(key, { decision, judged: summarizeRoute(judged), reason });
        this.persist(diskKey, outcome.answers);
      }

      return finish(decision, {
          totalMs: elapsed(),
          jevMs: outcome.jevMs,
          source: outcome.fromCache ? "cache" : judged ? "jev" : "fallback",
          model: outcome.model,
          requestId: outcome.requestId,
        }, reason, judged ? summarizeRoute(judged) : null, outcome.fromCache ? 0 : outcome.inputTokens, outcome.fromCache ? 0 : outcome.outputTokens);
    } catch (err) {
      // Lane 4: Fallback
      const fallbackDecision = heuristicRoute(input, availableToolsList, this.models, this.skills, effectivePolicy);
      const reason: RouteReason = err instanceof JevError ? err.failure : "network";
      fallbackDecision.why.unshift(`fallback triggered: ${reason}`);
      if (reason === "deadline") this.late = latePromise;
      return finish(fallbackDecision, {
          totalMs: elapsed(),
          jevMs: Math.min(elapsed(), this.jevClient.deadline),
          source: "fallback",
          model: "heuristic",
        }, reason);
    }
  }
}
