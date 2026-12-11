export type JudgeClass = "explore" | "search" | "summary" | "mechanical" | "feature" | "fix" | "review" | "architecture";
export type WorkerCli = "claude" | "codex" | "agy" | "kimi" | "opencode";
export type Worker = "claude-subagent" | "codex" | "agy" | "kimi" | "opencode";
export type Level = "cheap" | "mid" | "high" | "top";
export type Size = "small" | "large";
export type Effort = "low" | "medium" | "high" | "xhigh" | "max";
export type Models = {
  claude: { haiku: string; sonnet: string; opus: string; fable: string };
  codex: { luna: string; terra: string; sol: string; astra: string };
  agy: { flash: string; pro: string; hydrogen?: string; neon?: string; carbon?: string; orchestrator?: string };
  kimi?: { fast: string; coding: string; pro: string };
  opencode?: { fast: string; coding: string; pro: string };
};
export type Hints = {
  class?: JudgeClass;
  size?: Size;
  architecture?: boolean;
  prefer?: Worker;
  available?: Partial<Record<Worker, boolean>>;
};
export type Decision = {
  class: JudgeClass;
  worker: Worker;
  model: string;
  effort: Effort;
  reason: string;
  tier: string;
  level: Level;
  freshContext: boolean;
  agentType?: string;
};
export type SpawnLike = { subagentType?: string; model?: string; prompt: string; description?: string };
export type SpawnFix = { subagentType?: string; model?: string; prompt: string; changed: boolean; notes: string[] };

export const PASSO_0 = "Passo 0: localizar e seguir as skills que cobrem a tarefa; reportar quais usou.";
export const AGENT_PREFIX = "herdr-jev:";
export const DEFAULT_MODELS: Models = {
  claude: { haiku: "claude-haiku-5-5", sonnet: "claude-sonnet-5-5", opus: "claude-opus-5-5", fable: "claude-fable-5-2" },
  codex: { luna: "gpt-6-luna", terra: "gpt-6.1-terra", sol: "gpt-6.2-sol", astra: "gpt-6.2-astra" },
  agy: {
    flash: "gemini-4-hydrogen",
    pro: "gemini-4-neon",
    hydrogen: "gemini-4-hydrogen",
    neon: "gemini-4-neon",
    carbon: "gemini-4-carbon",
    orchestrator: "gemini-pro-orchestrator",
  },
  kimi: {
    fast: "kimi-code/kimi-for-coding-highspeed",
    coding: "kimi-code/kimi-for-coding",
    pro: "kimi-code/k3.1-pro",
  },
  opencode: {
    fast: "opencode-go/glm-5.3-flash",
    coding: "opencode-go/gpt-6-luna",
    pro: "opencode-go/gpt-6-luna",
  },
};
export const REGISTERED_PAIRS: readonly { tier: ClaudeTier; effort: Effort }[] = [
  { tier: "haiku", effort: "low" },
  { tier: "haiku", effort: "high" },
  { tier: "haiku", effort: "xhigh" },
  { tier: "sonnet", effort: "medium" },
  { tier: "sonnet", effort: "xhigh" },
  { tier: "opus", effort: "high" },
  { tier: "fable", effort: "high" },
  { tier: "fable", effort: "max" },
];
export type ClaudeTier = keyof Models["claude"];

const LEVEL_OF: Record<JudgeClass, Level> = {
  explore: "cheap",
  search: "cheap",
  summary: "cheap",
  mechanical: "cheap",
  feature: "mid",
  fix: "mid",
  review: "high",
  architecture: "top",
};
const TIERS: Record<
  Level,
  {
    claude: ClaudeTier;
    codex: keyof Models["codex"];
    agy: "hydrogen" | "neon" | "carbon" | "orchestrator";
    kimi: "fast" | "coding" | "pro";
    opencode: "fast" | "coding" | "pro";
  }
> = {
  cheap: { claude: "haiku", codex: "luna", agy: "hydrogen", kimi: "fast", opencode: "fast" },
  mid: { claude: "sonnet", codex: "terra", agy: "neon", kimi: "coding", opencode: "coding" },
  high: { claude: "opus", codex: "sol", agy: "carbon", kimi: "pro", opencode: "pro" },
  top: { claude: "fable", codex: "astra", agy: "orchestrator", kimi: "pro", opencode: "pro" },
};
const RULES: { cls: JudgeClass; re: RegExp }[] = [
  { cls: "review", re: /\b(?:review|revis|audit|code review)/i },
  { cls: "review", re: /\b(?:check|verif|valid|confirm|ensure|garant)\w*\b[^.\n]*\b(?:safe|safety|secur|seguro|seguran|quebr|broke|break|correct|corret|vulnerab|regress)/i },
  { cls: "summary", re: /\b(?:summari[sz]|summary|tl;?dr|resum|sumariz|sintetiz|digest)/i },
  { cls: "fix", re: /\b(?:fix|corrig|conserta|resolv|regression|broken|hotfix)/i },
  { cls: "feature", re: /\b(?:implement|refactor|refator|migrate\b|migrar\b|feature|funcionalidade|desenvolv|develop)/i },
  { cls: "mechanical", re: /\b(?:rename|renomea|bulk|convert|format|reformat|scaffold|replace all|mechanical|boilerplate|substitu)/i },
  { cls: "feature", re: /\b(?:add|create|write|cria|adicion|escrev|escrit|insert|inclu)/i },
  { cls: "explore", re: /^\W*(?:check|verif|valid|confirm)/i },
  { cls: "search", re: /\b(?:search|grep|find|locate|list|where|procur|busc|encontr|onde|lista|liste)/i },
  { cls: "explore", re: /\b(?:explor|investig|inspect|read\b|understand|entend|explain|expli|analy|an[aá]lis|analis|verif|valid|check|confirm|crash|le[ia]\b|descobr|mapeie|map\b)/i },
];
const EXPLICIT_TOP = /\b(use|usa|usar|com|with)\s+(fable|astra)\b|\bT0\b|\bdecis[aã]o (de )?arquitetura\b|\barchitecture (decision|review from scratch)\b/i;
const LARGE = /\b(entire|whole|across the (repo|codebase)|todo o (repo|c[oó]digo)|codebase inteir[ao])\b/i;

const NEGATED = /\b(?:n[aã]o|do not|don't|dont|sem|without|no need to)\b[^,.;\n]*?(?=,|\.|;|\n|$|\bbut\b|\bmas\b|\bjust\b|\bs[oó]\b|\bapenas\b)/gi;

export function stripNegated(text: string): string {
  return text.replace(NEGATED, " ");
}

function earlierAction(text: string, before: number): JudgeClass | null {
  let best: { cls: JudgeClass; at: number } | null = null;
  for (const rule of RULES) {
    if (rule.cls !== "fix" && rule.cls !== "feature") continue;
    const at = rule.re.exec(text)?.index;
    if (at !== undefined && at < before && (best === null || at < best.at)) best = { cls: rule.cls, at };
  }
  return best?.cls ?? null;
}

export function classify(text: string, hints: Hints = {}): { cls: JudgeClass; matched: boolean } {
  if (hints.class !== undefined) return { cls: hints.class, matched: true };
  if (hints.architecture === true || EXPLICIT_TOP.test(text)) return { cls: "architecture", matched: true };
  const clean = stripNegated(text);
  for (const rule of RULES) {
    const hit = rule.re.exec(clean);
    if (hit === null) continue;
    if (rule.cls === "review") {
      const earlier = earlierAction(clean, hit.index);
      if (earlier !== null) return { cls: earlier, matched: true };
    }
    return { cls: rule.cls, matched: true };
  }
  return { cls: "feature", matched: false };
}

export function sizeOf(text: string, hints: Hints = {}): Size {
  if (hints.size !== undefined) return hints.size;
  return text.length > 800 || LARGE.test(text) ? "large" : "small";
}

export function effortOf(level: Level, _size: Size = "small"): Effort {
  if (level === "top") return "max";
  if (level === "high") return "high";
  return "xhigh";
}

export function agentTypeFor(tier: ClaudeTier, effort: Effort): string {
  return `${AGENT_PREFIX}${tier}-${effort}`;
}

function candidates(hints: Hints): Worker[] {
  const base: Worker[] = ["claude-subagent", "codex", "agy", "kimi", "opencode"];
  const order = hints.prefer === undefined ? base : [hints.prefer, ...base.filter(w => w !== hints.prefer)];
  return order.filter(w => hints.available?.[w] !== false);
}

function modelForWorker(worker: Worker, level: Level, models: Models): { tier: string; model: string } {
  const tiers = TIERS[level];
  if (worker === "claude-subagent") return { tier: tiers.claude, model: models.claude[tiers.claude] };
  if (worker === "codex") return { tier: tiers.codex, model: models.codex[tiers.codex] };
  if (worker === "agy") {
    const agyTier = tiers.agy;
    const fallback = agyTier === "hydrogen" ? models.agy.flash : models.agy.pro;
    const model = models.agy[agyTier] ?? fallback ?? DEFAULT_MODELS.agy[agyTier]!;
    return { tier: agyTier, model };
  }
  if (worker === "kimi") {
    const kTier = tiers.kimi;
    const model = models.kimi?.[kTier] ?? DEFAULT_MODELS.kimi![kTier];
    return { tier: kTier, model };
  }
  const oTier = tiers.opencode;
  const model = models.opencode?.[oTier] ?? DEFAULT_MODELS.opencode![oTier];
  return { tier: oTier, model };
}

export function judge(text: string, hints: Hints = {}, models: Models = DEFAULT_MODELS): Decision {
  const { cls, matched } = classify(text, hints);
  const level = LEVEL_OF[cls];
  const size = sizeOf(text, hints);
  const effort = effortOf(level, size);
  const worker = candidates(hints)[0] ?? "claude-subagent";
  const { tier, model } = modelForWorker(worker, level, models);
  const why = `${cls}${matched ? "" : " (default)"}, ${level} tier, ${size}`;
  return {
    class: cls,
    worker,
    model,
    effort: worker === "claude-subagent" ? effort : externalEffort(effort, worker),
    tier,
    level,
    freshContext: cls === "review",
    reason: hints.prefer !== undefined && worker !== hints.prefer ? `${why}, ${hints.prefer} unavailable` : why,
    ...(worker === "claude-subagent" ? { agentType: agentTypeFor(TIERS[level].claude, effort) } : {}),
  };
}

export function parseModelOverrides(text: string): Partial<{ [K in keyof Models]: Partial<Models[K]> }> {
  const out: Record<string, Record<string, string>> = {};
  let group: string | null = null;
  for (const raw of text.split("\n")) {
    const line = raw.replace(/\s+#.*$/, "").replace(/\s+$/, "");
    if (line.trim() === "" || line.trim().startsWith("#")) continue;
    const m = /^(\s*)([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
    if (m === null) continue;
    const value = (m[3] ?? "").replace(/^["']|["']$/g, "");
    if ((m[1] ?? "").length === 0) {
      group = value === "" ? (m[2] ?? null) : null;
      if (group !== null) out[group] ??= {};
    } else if (group !== null && value !== "") {
      (out[group] as Record<string, string>)[m[2] as string] = value;
    }
  }
  return out as never;
}

export function mergeModels(base: Models, over: ReturnType<typeof parseModelOverrides>): Models {
  const pick = <T extends Record<string, string | undefined>>(b: T, o: Partial<T> | undefined): T => {
    const next: Record<string, string | undefined> = { ...b };
    for (const key of Object.keys(b)) {
      const v = o?.[key];
      if (typeof v === "string" && /^[A-Za-z0-9._:/-]+$/.test(v)) next[key] = v;
    }
    return next as T;
  };
  const agy = pick(base.agy, over.agy);
  if (over.agy?.flash && !over.agy?.hydrogen) agy.hydrogen = agy.flash;
  if (over.agy?.pro && !over.agy?.neon) agy.neon = agy.pro;
  return {
    claude: pick(base.claude, over.claude),
    codex: pick(base.codex, over.codex),
    agy,
    ...(base.kimi ? { kimi: pick(base.kimi, over.kimi) } : {}),
    ...(base.opencode ? { opencode: pick(base.opencode, over.opencode) } : {}),
  };
}

export type ChainStep = { worker: Worker; model: string; effort: Effort; tier: string; agentType?: string };
export type ChainOverrides = Partial<Record<JudgeClass, string>>;

const DEFAULT_CHAINS: Record<Level, string> = {
  cheap: "claude/haiku-xhigh, codex/luna-xhigh, agy/hydrogen-xhigh, kimi/fast",
  mid: "claude/sonnet-xhigh, codex/terra-xhigh, agy/neon-xhigh, kimi/coding",
  high: "claude/opus-high, codex/sol-high, agy/carbon-high, kimi/pro",
  top: "claude/fable-max, codex/astra-max, agy/orchestrator, kimi/pro",
};
const CHAIN_CLASSES: readonly JudgeClass[] = ["explore", "search", "summary", "mechanical", "feature", "fix", "review", "architecture"];

export function parseChainOverrides(text: string): ChainOverrides {
  const raw = (parseModelOverrides(text) as unknown as Record<string, Record<string, string>>).chains ?? {};
  const out: ChainOverrides = {};
  for (const cls of CHAIN_CLASSES) if (typeof raw[cls] === "string") out[cls] = raw[cls];
  return out;
}

function claudePair(tier: ClaudeTier, wanted: Effort | undefined, fallback: Effort): { tier: ClaudeTier; effort: Effort } {
  const exact = REGISTERED_PAIRS.find(p => p.tier === tier && p.effort === (wanted ?? fallback));
  return exact ?? (REGISTERED_PAIRS.find(p => p.tier === tier) as { tier: ClaudeTier; effort: Effort });
}

function externalEffort(effort: Effort, worker?: Worker): Effort {
  if (worker === "kimi") return "medium";
  if (worker === "agy" && effort === "max") return "xhigh";
  return effort;
}

export function chainFor(cls: JudgeClass, effort: Effort, models: Models = DEFAULT_MODELS, overrides: ChainOverrides = {}, available: Hints["available"] = {}): ChainStep[] {
  const spec = overrides[cls] ?? DEFAULT_CHAINS[LEVEL_OF[cls]];
  const steps: ChainStep[] = [];
  for (const part of spec.split(",")) {
    const m = /^\s*(codex|agy|claude|kimi|opencode)\/([A-Za-z0-9._:/-]+?)(?:-(low|medium|high|xhigh|max))?\s*$/.exec(part);
    if (m === null) continue;
    const cli = m[1] as WorkerCli;
    const alias = m[2] as string;
    const wanted = m[3] as Effort | undefined;
    if (cli === "claude") {
      if (!(alias in models.claude)) continue;
      const pair = claudePair(alias as ClaudeTier, wanted, effort);
      steps.push({ worker: "claude-subagent", model: models.claude[pair.tier], effort: pair.effort, tier: pair.tier, agentType: agentTypeFor(pair.tier, pair.effort) });
    } else {
      if (available?.[cli] === false) continue;
      const table = (models[cli] ?? DEFAULT_MODELS[cli] ?? {}) as Record<string, string | undefined>;
      steps.push({ worker: cli, model: table[alias] ?? alias, effort: wanted ?? externalEffort(effort, cli), tier: alias });
    }
  }
  return steps;
}

export function isRegisteredType(name: string | undefined): boolean {
  return REGISTERED_PAIRS.some(pair => agentTypeFor(pair.tier, pair.effort) === name);
}

const TYPE_RE = /^herdr-jev:(haiku|sonnet|opus|fable)-(low|medium|high|xhigh|max)$/;

function currentOf(s: SpawnLike): { tier: ClaudeTier; effort?: Effort; harness: boolean } | null {
  const hit = TYPE_RE.exec(s.subagentType ?? "");
  if (hit !== null) return { tier: hit[1] as ClaudeTier, effort: hit[2] as Effort, harness: true };
  if (s.subagentType?.startsWith(AGENT_PREFIX)) return null;
  const m = /haiku|sonnet|opus|fable/.exec((s.model ?? "").toLowerCase());
  return m === null ? null : { tier: m[0] as ClaudeTier, harness: false };
}

export const HAIKU_BASELINE_TOKENS = 43_000;
export const HAIKU_WARN_TOTAL_TOKENS = 80_000;
export const HAIKU_HARD_TOTAL_TOKENS = 100_000;
export const HAIKU_MAX_BRIEF_TOKENS = 55_000;

export interface HaikuBriefGuardResult {
  prompt: string;
  estimatedTotalTokens: number;
  estimatedBriefTokens: number;
  warn: boolean;
  compacted: boolean;
}

function utf8ByteLength(str: string): number {
  let bytes = 0;
  for (let i = 0; i < str.length; ) {
    const cp = str.codePointAt(i)!;
    bytes += cp <= 0x7f ? 1 : cp <= 0x7ff ? 2 : cp <= 0xffff ? 3 : 4;
    i += cp > 0xffff ? 2 : 1;
  }
  return bytes;
}

function sliceUtf8Prefix(str: string, maxBytes: number): string {
  let bytes = 0;
  let end = 0;
  for (let i = 0; i < str.length; ) {
    const cp = str.codePointAt(i)!;
    const w = cp <= 0x7f ? 1 : cp <= 0x7ff ? 2 : cp <= 0xffff ? 3 : 4;
    if (bytes + w > maxBytes) break;
    bytes += w;
    i += cp > 0xffff ? 2 : 1;
    end = i;
  }
  return str.slice(0, end);
}

function sliceUtf8Suffix(str: string, maxBytes: number, minStart: number): string {
  let bytes = 0;
  let start = str.length;
  for (let i = str.length; i > minStart; ) {
    let step = 1;
    let cp = str.charCodeAt(i - 1);
    if (cp >= 0xdc00 && cp <= 0xdfff && i - 2 >= minStart) {
      const hi = str.charCodeAt(i - 2);
      if (hi >= 0xd800 && hi <= 0xdbff) {
        cp = ((hi - 0xd800) << 10) + (cp - 0xdc00) + 0x10000;
        step = 2;
      }
    }
    const w = cp <= 0x7f ? 1 : cp <= 0x7ff ? 2 : cp <= 0xffff ? 3 : 4;
    if (bytes + w > maxBytes) break;
    bytes += w;
    i -= step;
    start = i;
  }
  return str.slice(start);
}

export function guardHaikuBrief(prompt: string): HaikuBriefGuardResult {
  const rawBytes = utf8ByteLength(prompt);
  const estimatedBriefTokens = Math.ceil(rawBytes / 4);
  const estimatedTotalTokens = HAIKU_BASELINE_TOKENS + estimatedBriefTokens;
  if (estimatedTotalTokens <= HAIKU_HARD_TOTAL_TOKENS) {
    return {
      prompt,
      estimatedTotalTokens,
      estimatedBriefTokens,
      warn: estimatedTotalTokens >= HAIKU_WARN_TOTAL_TOKENS,
      compacted: false,
    };
  }
  const maxBriefBytes = HAIKU_MAX_BRIEF_TOKENS * 4;
  const marker = "\n\n[Brief compacted to stay within 55k brief / 100k total Haiku token limit; read referenced files on demand.]";
  const markerBytes = utf8ByteLength(marker);
  const tailKeepBytes = 4096;
  const headBudget = Math.max(1024, maxBriefBytes - markerBytes - tailKeepBytes - 1);
  const head = sliceUtf8Prefix(prompt, headBudget);
  const tail = sliceUtf8Suffix(prompt, tailKeepBytes, head.length);
  let compacted = `${head}${marker}\n${tail}`;
  if (utf8ByteLength(compacted) > maxBriefBytes) {
    compacted = sliceUtf8Prefix(compacted, maxBriefBytes);
  }
  const compactedBriefTokens = Math.ceil(utf8ByteLength(compacted) / 4);
  return {
    prompt: compacted,
    estimatedTotalTokens: HAIKU_BASELINE_TOKENS + compactedBriefTokens,
    estimatedBriefTokens: compactedBriefTokens,
    warn: true,
    compacted: true,
  };
}

export function withPasso0(prompt: string): string {
  return prompt.includes("Passo 0:") ? prompt : `${PASSO_0}\n\n${prompt}`;
}

export function enforceSpawn(s: SpawnLike, models: Models = DEFAULT_MODELS): SpawnFix {
  let prompt = withPasso0(s.prompt);
  const notes: string[] = [];
  let subagentType = s.subagentType;
  let model = s.model;
  const cur = currentOf(s);
  if (cur !== null) {
    const byDescription = s.description === undefined ? null : classify(s.description);
    const picked = byDescription !== null && byDescription.matched ? byDescription : classify(s.prompt);
    const want = judge(`${s.description ?? ""}\n${s.prompt}`, { class: picked.cls, available: { codex: false, agy: false } }, models);
    const wantTier = want.tier as ClaudeTier;
    const defaulted = !picked.matched && (cur.tier === "sonnet" || (!cur.harness && cur.tier === "haiku"));
    let target: { tier: ClaudeTier; effort: Effort } | null = null;
    if (want.class === "feature" || want.class === "fix") {
      if (!defaulted && !(cur.harness && cur.tier === "sonnet" && cur.effort === "xhigh")) target = { tier: "sonnet", effort: "xhigh" };
    } else if (want.class === "review") {
      if (cur.tier !== "opus") target = { tier: "opus", effort: "high" };
      else if (cur.effort !== undefined && cur.effort !== "high") target = { tier: "opus", effort: "high" };
    } else if (want.level === "cheap") {
      if (cur.tier !== "haiku" || (cur.effort !== undefined && cur.effort !== want.effort)) target = { tier: "haiku", effort: want.effort };
    } else if (want.class === "architecture") {
      if (cur.tier !== "fable" || (cur.effort !== undefined && cur.effort !== "max")) target = { tier: "fable", effort: "max" };
    }
    if (target === null && !defaulted && cur.harness && cur.tier === wantTier && cur.effort !== want.effort && want.class !== "architecture") {
      target = { tier: wantTier, effort: want.effort };
    }
    if (target !== null) {
      subagentType = agentTypeFor(target.tier, target.effort);
      model = target.tier;
      notes.push(`${want.class}: ${cur.tier}${cur.effort ? `-${cur.effort}` : ""} -> ${target.tier}-${target.effort}`);
    }
  }
  const effectiveIsHaiku = subagentType?.startsWith("herdr-jev:haiku-")
    || (/haiku/.test((model ?? "").toLowerCase()) && !subagentType?.startsWith("herdr-jev:sonnet-") && !subagentType?.startsWith("herdr-jev:opus-"));
  if (effectiveIsHaiku) {
    const guarded = guardHaikuBrief(prompt);
    if (guarded.compacted) {
      prompt = guarded.prompt;
      notes.push(`haiku-brief-compacted:${guarded.estimatedBriefTokens}t`);
    } else if (guarded.warn) {
      notes.push(`haiku-brief-warn:${guarded.estimatedTotalTokens}t`);
    }
  }
  return { subagentType, model, prompt, changed: prompt !== s.prompt || subagentType !== s.subagentType || model !== s.model, notes };
}
