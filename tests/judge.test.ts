import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  DEFAULT_MODELS,
  HAIKU_BASELINE_TOKENS,
  HAIKU_HARD_TOTAL_TOKENS,
  HAIKU_MAX_BRIEF_TOKENS,
  HAIKU_WARN_TOTAL_TOKENS,
  PASSO_0,
  chainFor,
  classify,
  enforceSpawn,
  guardHaikuBrief,
  isRegisteredType,
  judge,
  mergeModels,
  parseModelOverrides,
} from "../src/judge/index.js";

const table: [string, string, string, string, string][] = [
  ["find where the retry config is defined", "search", "claude-subagent", "claude-haiku-5-5", "xhigh"],
  ["explore the auth module and explain it", "explore", "claude-subagent", "claude-haiku-5-5", "xhigh"],
  ["summarize the last 20 commits", "summary", "claude-subagent", "claude-haiku-5-5", "xhigh"],
  ["rename Foo to Bar everywhere", "mechanical", "claude-subagent", "claude-haiku-5-5", "xhigh"],
  ["resumir o log de deploy", "summary", "claude-subagent", "claude-haiku-5-5", "xhigh"],
  ["fix the null pointer in the invoice parser", "fix", "claude-subagent", "claude-sonnet-5-5", "xhigh"],
  ["add a retry option to the http client", "feature", "claude-subagent", "claude-sonnet-5-5", "xhigh"],
  ["review the diff on this branch", "review", "claude-subagent", "claude-opus-5-5", "high"],
  ["use fable to decide the data model", "architecture", "claude-subagent", "claude-fable-5-2", "max"],
  ["do the thing", "feature", "claude-subagent", "claude-sonnet-5-5", "xhigh"],
];

describe("judge table", () => {
  for (const [text, cls, worker, model, effort] of table) {
    test(text, () => {
      const d = judge(text);
      expect([d.class, d.worker, d.model, d.effort]).toEqual([cls, worker, model, effort]);
      expect(d.reason.length).toBeGreaterThan(0);
    });
  }
  test("large cheap task gets xhigh effort", () => expect(judge("search the whole codebase for callers", {}).effort).toBe("xhigh"));
  test("review needs a fresh context", () => expect(judge("review this").freshContext).toBe(true));
  test("plain architecture wording never climbs to T0", () => expect(judge("improve the architecture of the cache layer").level).not.toBe("top"));
  test("cheap work prefers codex luna when asked and installed", () => {
    const d = judge("find the config", { prefer: "codex", available: { codex: true } });
    expect([d.worker, d.model, d.effort, d.agentType]).toEqual(["codex", "gpt-6-luna", "xhigh", undefined]);
  });
  test("agy hydrogen when preferred for cheap work", () => expect(judge("find the config", { prefer: "agy" }).model).toBe("gemini-4-hydrogen"));
  test("kimi and opencode workers are supported", () => {
    expect(judge("fix the bug", { prefer: "kimi" })).toMatchObject({ worker: "kimi", model: "kimi-code/kimi-for-coding", effort: "medium" });
    expect(judge("find the config", { prefer: "opencode" })).toMatchObject({ worker: "opencode", model: "opencode-go/glm-5.3-flash", effort: "xhigh" });
  });
  test("unavailable cli falls back to claude", () => {
    const d = judge("find the config", { prefer: "codex", available: { codex: false } });
    expect(d.worker).toBe("claude-subagent");
    expect(d.reason).toContain("unavailable");
  });
  test("agent type matches the pair", () => expect(judge("fix the bug").agentType).toBe("herdr-jev:sonnet-xhigh"));
  test("codex preserves xhigh effort without downgrading to medium", () => expect(judge("fix the bug", { prefer: "codex" }).effort).toBe("xhigh"));
  test("agy preserves xhigh effort without downgrading to medium", () => expect(judge("fix the bug", { prefer: "agy" }).effort).toBe("xhigh"));
  test("claude subagent uses sonnet xhigh for mid work without prefer", () => {
    const d = judge("fix the bug");
    expect([d.worker, d.effort, d.agentType]).toEqual(["claude-subagent", "xhigh", "herdr-jev:sonnet-xhigh"]);
  });
});


const real: [string, string][] = [
  ["Revisa o diff da branch", "review"],
  ["Review the changes in PR 42", "review"],
  ["Faça uma revisão do módulo de pagamentos", "review"],
  ["Audit the auth middleware", "review"],
  ["Verifique se o build passa", "explore"],
  ["Check whether the migration ran", "explore"],
  ["Valide o schema do payload", "explore"],
  ["Explique como funciona o cache", "explore"],
  ["Explain the retry flow", "explore"],
  ["Analisar o fluxo de login", "explore"],
  ["Análise do consumo de memória", "explore"],
  ["Investigate why the login crashes", "explore"],
  ["Investigue por que o worker trava", "explore"],
  ["Refatorar o serviço de notificações", "feature"],
  ["Refactor the billing module", "feature"],
  ["Implementa o endpoint de exportação", "feature"],
  ["Write a summary of the last release", "summary"],
  ["Escreva um resumo dos commits da semana", "summary"],
  ["Resuma o log de deploy", "summary"],
  ["Summarize the incident thread", "summary"],
  ["Corrigir o erro de timeout no upload", "fix"],
  ["Fix the off-by-one in pagination", "fix"],
  ["Conserta o teste que está falhando", "fix"],
  ["Add a retry option to the http client", "feature"],
  ["Adicione validação no formulário de cadastro", "feature"],
  ["Create a new endpoint for invoices", "feature"],
  ["Find where the invoice total is computed", "search"],
  ["Onde fica a configuração de CORS?", "search"],
  ["Procura todos os usos de getUser", "search"],
  ["Liste os arquivos que importam o logger", "search"],
  ["Rename getUser to fetchUser", "mechanical"],
  ["Renomear a variável tmp em todo o arquivo", "mechanical"],
  ["Convert the config files from json to yaml", "mechanical"],
  ["Scaffold a new service folder", "mechanical"],
  ["Explore the payments module", "explore"],
  ["nao precisa revisar, so implementa o form", "feature"],
  ["do not fix anything, just explain the flow", "explore"],
  ["Implement the form and review it", "feature"],
  ["adiciona logs e depois revisa", "feature"],
  ["Check whether the migration is safe", "review"],
  ["Verifique se o deploy quebrou algo", "review"],
  ["check where the token is defined", "explore"],
];

describe("realistic task texts", () => {
  for (const [text, cls] of real) test(text, () => expect(judge(text).class).toBe(cls));
});

describe("model overrides", () => {
  test("local yaml replaces ids and ignores junk", () => {
    const over = parseModelOverrides("claude:\n  haiku: my-haiku # note\ncodex:\n  luna: 'x y'\nagy:\n  flash: flash-9\n");
    const merged = mergeModels(DEFAULT_MODELS, over);
    expect(merged.claude.haiku).toBe("my-haiku");
    expect(merged.codex.luna).toBe("gpt-6-luna");
    expect(merged.agy.flash).toBe("flash-9");
    expect(merged.agy.hydrogen).toBe("flash-9");
    expect(judge("find x", {}, merged).model).toBe("my-haiku");
  });
});

describe("spawn enforcement", () => {
  test("implementing with opus becomes sonnet xhigh with passo 0", () => {
    const fix = enforceSpawn({ model: "opus", subagentType: "general-purpose", prompt: "Implement the pagination endpoint", description: "implement pagination" });
    expect([fix.subagentType, fix.model]).toEqual(["herdr-jev:sonnet-xhigh", "sonnet"]);
    expect(fix.prompt.startsWith(PASSO_0)).toBe(true);
  });
  test("implementing with haiku or fable becomes sonnet xhigh", () => {
    expect(enforceSpawn({ model: "haiku", prompt: "Implement the endpoint", description: "implement" }).subagentType).toBe("herdr-jev:sonnet-xhigh");
    expect(enforceSpawn({ model: "fable", prompt: "Implement the endpoint", description: "implement" }).subagentType).toBe("herdr-jev:sonnet-xhigh");
  });
  test("implementing with general-purpose on sonnet becomes sonnet xhigh", () => {
    const fix = enforceSpawn({ subagentType: "general-purpose", model: "sonnet", prompt: "Implement the endpoint", description: "implement" });
    expect([fix.subagentType, fix.model]).toEqual(["herdr-jev:sonnet-xhigh", "sonnet"]);
  });
  test("an implementation spawn already on harness sonnet xhigh is unchanged", () => {
    const fix = enforceSpawn({ subagentType: "herdr-jev:sonnet-xhigh", model: "sonnet", prompt: "Implement the endpoint", description: "implement" });
    expect([fix.subagentType, fix.model, fix.notes]).toEqual(["herdr-jev:sonnet-xhigh", "sonnet", []]);
  });
  test("review on sonnet becomes opus high", () => {
    const fix = enforceSpawn({ subagentType: "herdr-jev:sonnet-medium", prompt: "Review the diff", description: "review diff" });
    expect(fix.subagentType).toBe("herdr-jev:opus-high");
  });
  test("explore on opus becomes haiku xhigh", () => {
    const fix = enforceSpawn({ model: "claude-opus-5-5", prompt: "Find where routes are declared", description: "find routes" });
    expect([fix.subagentType, fix.model]).toEqual(["herdr-jev:haiku-xhigh", "haiku"]);
  });
  test("wrong effort on the right tier is rewritten", () => {
    const fix = enforceSpawn({ subagentType: "herdr-jev:sonnet-medium", prompt: "Fix the parser bug", description: "fix parser" });
    expect(fix.subagentType).toBe("herdr-jev:sonnet-xhigh");
  });
  test("a correct spawn only gets passo 0, and never twice", () => {
    const base = { subagentType: "herdr-jev:sonnet-xhigh", prompt: "Fix the parser bug", description: "fix parser" };
    const once = enforceSpawn(base);
    expect(once.subagentType).toBe("herdr-jev:sonnet-xhigh");
    expect(enforceSpawn({ ...base, prompt: once.prompt }).changed).toBe(false);
  });
  test("review on harness haiku xhigh becomes opus high", () => {
    expect(enforceSpawn({ subagentType: "herdr-jev:haiku-xhigh", prompt: "Review the diff", description: "review diff" }).subagentType).toBe("herdr-jev:opus-high");
  });
  test("a spawn with no model and no harness type is not rewritten", () => {
    const fix = enforceSpawn({ prompt: "Implement the endpoint", description: "implement" });
    expect([fix.subagentType, fix.model]).toEqual([undefined, undefined]);
  });
  test("an unmatched prompt on a plain haiku or sonnet spawn is not rewritten", () => {
    const description = "retry no pagamento";
    const prompt = "Olhe o modulo de pagamentos e me diga como o retry funciona";
    expect([classify(description).matched, classify(prompt).matched]).toEqual([false, false]);
    expect(classify("Quais arquivos tratam o login?").matched).toBe(false);
    const explore = enforceSpawn({ subagentType: "Explore", model: "haiku", prompt, description });
    expect([explore.subagentType, explore.model, explore.notes]).toEqual(["Explore", "haiku", []]);
    const sonnet = enforceSpawn({ subagentType: "Explore", model: "sonnet", prompt: "Quais arquivos tratam o login?" });
    expect([sonnet.subagentType, sonnet.model, sonnet.notes]).toEqual(["Explore", "sonnet", []]);
  });
  test("an unmatched prompt on an opus spawn leaves opus for sonnet xhigh", () => {
    const fix = enforceSpawn({ model: "opus", prompt: "Olhe o modulo de pagamentos e me diga como o retry funciona", description: "retry no pagamento" });
    expect([fix.subagentType, fix.model]).toEqual(["herdr-jev:sonnet-xhigh", "sonnet"]);
  });
  test("an unmatched prompt on a harness sonnet spawn is left as requested", () => {
    const prompt = "Olhe o modulo de pagamentos e me diga como o retry funciona";
    for (const subagentType of ["herdr-jev:sonnet-medium", "herdr-jev:sonnet-xhigh"]) {
      const fix = enforceSpawn({ subagentType, model: "sonnet", prompt, description: "retry no pagamento" });
      expect([fix.subagentType, fix.model, fix.notes]).toEqual([subagentType, "sonnet", []]);
    }
  });
  test("harness sonnet xhigh, haiku xhigh, and fable max are registered types", () => {
    expect(isRegisteredType("herdr-jev:sonnet-xhigh")).toBe(true);
    expect(isRegisteredType("herdr-jev:haiku-xhigh")).toBe(true);
    expect(isRegisteredType("herdr-jev:fable-max")).toBe(true);
    expect(enforceSpawn({ subagentType: "herdr-jev:haiku-low", prompt: "Find where routes are declared", description: "find routes" }).subagentType).toBe("herdr-jev:haiku-xhigh");
  });
  test("mid chain starts on claude sonnet at xhigh and keeps codex terra fallback at xhigh", () => {
    const steps = chainFor("feature", "xhigh");
    expect(steps[0]).toMatchObject({ worker: "claude-subagent", model: "claude-sonnet-5-5", effort: "xhigh", agentType: "herdr-jev:sonnet-xhigh" });
    expect(steps[1]).toMatchObject({ worker: "codex", model: "gpt-6.1-terra", effort: "xhigh" });
  });
  test("chain step accepts an explicit xhigh suffix and kimi/opencode workers", () => {
    expect(chainFor("search", "low", DEFAULT_MODELS, { search: "claude/haiku-xhigh" })[0]).toMatchObject({ agentType: "herdr-jev:haiku-xhigh", effort: "xhigh" });
    const ext = chainFor("feature", "xhigh", DEFAULT_MODELS, { feature: "kimi/coding, opencode/coding" });
    expect(ext[0]).toMatchObject({ worker: "kimi", model: "kimi-code/kimi-for-coding" });
    expect(ext[1]).toMatchObject({ worker: "opencode", model: "opencode-go/gpt-6-luna" });
  });
});

describe("guardHaikuBrief", () => {
  test("passes short briefs with no warning or compaction", () => {
    const res = guardHaikuBrief("Implement endpoint X");
    expect(res.warn).toBe(false);
    expect(res.compacted).toBe(false);
    expect(res.estimatedTotalTokens).toBeLessThan(HAIKU_WARN_TOTAL_TOKENS);
  });

  test("warns at 80k-100k total tokens without compacting", () => {
    const warnText = "a".repeat(160_000);
    const res = guardHaikuBrief(warnText);
    expect(res.estimatedTotalTokens).toBeGreaterThanOrEqual(HAIKU_WARN_TOTAL_TOKENS);
    expect(res.estimatedTotalTokens).toBeLessThanOrEqual(HAIKU_HARD_TOTAL_TOKENS);
    expect(res.warn).toBe(true);
    expect(res.compacted).toBe(false);
    expect(res.prompt).toBe(warnText);
  });

  test("compacts >100k total briefs to <=55k brief / <=98k total preserving prefix and tail idempotently", () => {
    const huge = `${PASSO_0}\n${"b".repeat(240_000)}\nTAIL_KEEP`;
    const first = guardHaikuBrief(huge);
    expect(first.warn).toBe(true);
    expect(first.compacted).toBe(true);
    expect(first.estimatedBriefTokens).toBeLessThanOrEqual(HAIKU_MAX_BRIEF_TOKENS);
    expect(first.estimatedTotalTokens).toBe(HAIKU_BASELINE_TOKENS + first.estimatedBriefTokens);
    expect(first.estimatedTotalTokens).toBeLessThanOrEqual(98_000);
    expect(first.prompt.startsWith(PASSO_0)).toBe(true);
    expect(first.prompt.includes("TAIL_KEEP")).toBe(true);

    const second = guardHaikuBrief(first.prompt);
    expect(second.compacted).toBe(false);
    expect(second.prompt).toBe(first.prompt);
  });

  test("preserves valid UTF-16 surrogate pairs when compacting", () => {
    const emojiPrompt = "🚀".repeat(70_000);
    const res = guardHaikuBrief(emojiPrompt);
    expect(res.compacted).toBe(true);
    expect(res.estimatedBriefTokens).toBeLessThanOrEqual(HAIKU_MAX_BRIEF_TOKENS);
    expect(res.prompt.isWellFormed()).toBe(true);
  });

  test("enforceSpawn emits warn/compact notes for Haiku and leaves Opus reviews uncompacted", () => {
    const warnSpawn = enforceSpawn({
      subagentType: "herdr-jev:haiku-xhigh",
      model: "haiku",
      prompt: `Search callers: ${"d".repeat(160_000)}`,
      description: "search callers",
    });
    expect(warnSpawn.notes.some((n) => n.startsWith("haiku-brief-warn:"))).toBe(true);

    const hugePrompt = `Search callers: ${"e".repeat(240_000)} END_MARKER`;
    const compactSpawn = enforceSpawn({
      subagentType: "herdr-jev:haiku-xhigh",
      model: "haiku",
      prompt: hugePrompt,
      description: "search callers",
    });
    expect(compactSpawn.notes.some((n) => n.startsWith("haiku-brief-compacted:"))).toBe(true);
    expect(compactSpawn.prompt).toContain("END_MARKER");
    expect(compactSpawn.prompt.length).toBeLessThan(hugePrompt.length);

    const opusReview = enforceSpawn({
      subagentType: "herdr-jev:sonnet-medium",
      prompt: `Review the diff: ${"r".repeat(240_000)} REVIEW_END`,
      description: "review diff",
    });
    expect(opusReview.subagentType).toBe("herdr-jev:opus-high");
    expect(opusReview.notes.some((n) => n.startsWith("haiku-brief-"))).toBe(false);
    expect(opusReview.prompt).toContain("REVIEW_END");
    expect(opusReview.prompt.length).toBeGreaterThan(240_000);

    const implHaiku = enforceSpawn({
      subagentType: "herdr-jev:implementer",
      model: "claude-haiku-5-5",
      prompt: `Implement step: ${"f".repeat(240_000)} IMPL_END`,
      description: "implement step",
    });
    expect(implHaiku.notes.some((n) => n.startsWith("haiku-brief-compacted:"))).toBe(true);
    expect(implHaiku.prompt).toContain("IMPL_END");
    expect(implHaiku.prompt.length).toBeLessThan(240_000);
  });
});

describe("plugin copy", () => {
  test("judge core is in sync with src", () => {
    const root = join(import.meta.dir, "..");
    expect(readFileSync(join(root, "claude-plugin/hooks/judge-core.ts"), "utf8")).toBe(readFileSync(join(root, "src/judge/index.ts"), "utf8"));
  });
});
