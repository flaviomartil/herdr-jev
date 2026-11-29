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
  ["find where the retry config is defined", "search", "claude-subagent", "claude-haiku-5-5", "low"],
  ["explore the auth module and explain it", "explore", "claude-subagent", "claude-haiku-5-5", "low"],
  ["summarize the last 20 commits", "summary", "claude-subagent", "claude-haiku-5-5", "low"],
  ["rename Foo to Bar everywhere", "mechanical", "claude-subagent", "claude-haiku-5-5", "low"],
  ["resumir o log de deploy", "summary", "claude-subagent", "claude-haiku-5-5", "low"],
  ["fix the null pointer in the invoice parser", "fix", "claude-subagent", "claude-haiku-5-5", "xhigh"],
  ["add a retry option to the http client", "feature", "claude-subagent", "claude-haiku-5-5", "xhigh"],
  ["review the diff on this branch", "review", "claude-subagent", "claude-opus-5-5", "high"],
  ["use fable to decide the data model", "architecture", "claude-subagent", "claude-fable-5-2", "high"],
  ["do the thing", "feature", "claude-subagent", "claude-haiku-5-5", "xhigh"],
];

describe("judge table", () => {
  for (const [text, cls, worker, model, effort] of table) {
    test(text, () => {
      const d = judge(text);
      expect([d.class, d.worker, d.model, d.effort]).toEqual([cls, worker, model, effort]);
      expect(d.reason.length).toBeGreaterThan(0);
    });
  }
  test("large cheap task gets high effort", () => expect(judge("search the whole codebase for callers", {}).effort).toBe("high"));
  test("review needs a fresh context", () => expect(judge("review this").freshContext).toBe(true));
  test("plain architecture wording never climbs to T0", () => expect(judge("improve the architecture of the cache layer").level).not.toBe("top"));
  test("cheap work prefers codex luna when asked and installed", () => {
    const d = judge("find the config", { prefer: "codex", available: { codex: true } });
    expect([d.worker, d.model, d.agentType]).toEqual(["codex", "luna", undefined]);
  });
  test("agy flash when preferred", () => expect(judge("find the config", { prefer: "agy" }).model).toBe("gemini-flash"));
  test("unavailable cli falls back to claude", () => {
    const d = judge("find the config", { prefer: "codex", available: { codex: false } });
    expect(d.worker).toBe("claude-subagent");
    expect(d.reason).toContain("unavailable");
  });
  test("agent type matches the pair", () => expect(judge("fix the bug").agentType).toBe("harness:haiku-xhigh"));
  test("codex keeps the medium effort of the external chain", () => expect(judge("fix the bug", { prefer: "codex" }).effort).toBe("medium"));
  test("agy keeps the medium effort of the external chain", () => expect(judge("fix the bug", { prefer: "agy" }).effort).toBe("medium"));
  test("claude subagent keeps xhigh for mid work without prefer", () => {
    const d = judge("fix the bug");
    expect([d.worker, d.effort, d.agentType]).toEqual(["claude-subagent", "xhigh", "harness:haiku-xhigh"]);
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
    expect(merged.codex.luna).toBe("luna");
    expect(merged.agy.flash).toBe("flash-9");
    expect(judge("find x", {}, merged).model).toBe("my-haiku");
  });
});

describe("spawn enforcement", () => {
  test("implementing with opus becomes haiku xhigh with passo 0", () => {
    const fix = enforceSpawn({ model: "opus", subagentType: "general-purpose", prompt: "Implement the pagination endpoint", description: "implement pagination" });
    expect([fix.subagentType, fix.model]).toEqual(["harness:haiku-xhigh", "haiku"]);
    expect(fix.prompt.startsWith(PASSO_0)).toBe(true);
  });
  test("implementing with sonnet or fable becomes haiku xhigh", () => {
    expect(enforceSpawn({ model: "sonnet", prompt: "Implement the endpoint", description: "implement" }).subagentType).toBe("harness:haiku-xhigh");
    expect(enforceSpawn({ model: "fable", prompt: "Implement the endpoint", description: "implement" }).subagentType).toBe("harness:haiku-xhigh");
  });
  test("implementing with general-purpose on haiku becomes haiku xhigh", () => {
    const fix = enforceSpawn({ subagentType: "general-purpose", model: "haiku", prompt: "Implement the endpoint", description: "implement" });
    expect([fix.subagentType, fix.model]).toEqual(["harness:haiku-xhigh", "haiku"]);
  });
  test("an implementation spawn already on harness haiku xhigh is unchanged", () => {
    const fix = enforceSpawn({ subagentType: "harness:haiku-xhigh", model: "haiku", prompt: "Implement the endpoint", description: "implement" });
    expect([fix.subagentType, fix.model, fix.notes]).toEqual(["harness:haiku-xhigh", "haiku", []]);
  });
  test("review on sonnet becomes opus", () => {
    const fix = enforceSpawn({ subagentType: "harness:sonnet-medium", prompt: "Review the diff", description: "review diff" });
    expect(fix.subagentType).toBe("harness:opus-high");
  });
  test("explore on opus becomes haiku low", () => {
    const fix = enforceSpawn({ model: "claude-opus-5-5", prompt: "Find where routes are declared", description: "find routes" });
    expect([fix.subagentType, fix.model]).toEqual(["harness:haiku-low", "haiku"]);
  });
  test("wrong effort on the right tier is rewritten", () => {
    const fix = enforceSpawn({ subagentType: "harness:haiku-high", prompt: "Fix the parser bug", description: "fix parser" });
    expect(fix.subagentType).toBe("harness:haiku-xhigh");
  });
  test("a correct spawn only gets passo 0, and never twice", () => {
    const base = { subagentType: "harness:haiku-xhigh", prompt: "Fix the parser bug", description: "fix parser" };
    const once = enforceSpawn(base);
    expect(once.subagentType).toBe("harness:haiku-xhigh");
    expect(enforceSpawn({ ...base, prompt: once.prompt }).changed).toBe(false);
  });
  test("review on harness haiku xhigh becomes opus high", () => {
    expect(enforceSpawn({ subagentType: "harness:haiku-xhigh", prompt: "Review the diff", description: "review diff" }).subagentType).toBe("harness:opus-high");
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
  test("an unmatched prompt on an opus spawn still leaves opus for haiku xhigh", () => {
    const fix = enforceSpawn({ model: "opus", prompt: "Olhe o modulo de pagamentos e me diga como o retry funciona", description: "retry no pagamento" });
    expect([fix.subagentType, fix.model]).toEqual(["harness:haiku-xhigh", "haiku"]);
  });
  test("an unmatched prompt on a harness haiku spawn at low or high is left as requested", () => {
    const prompt = "Olhe o modulo de pagamentos e me diga como o retry funciona";
    for (const subagentType of ["harness:haiku-low", "harness:haiku-high"]) {
      const fix = enforceSpawn({ subagentType, model: "haiku", prompt, description: "retry no pagamento" });
      expect([fix.subagentType, fix.model, fix.notes]).toEqual([subagentType, "haiku", []]);
    }
  });
  test("harness haiku xhigh is a registered type and parses in enforcement", () => {
    expect(isRegisteredType("harness:haiku-xhigh")).toBe(true);
    expect(enforceSpawn({ subagentType: "harness:haiku-xhigh", prompt: "Find where routes are declared", description: "find routes" }).subagentType).toBe("harness:haiku-low");
  });
  test("mid chain starts on claude haiku at xhigh and keeps the codex terra fallback at medium", () => {
    const steps = chainFor("feature", "xhigh");
    expect(steps[0]).toMatchObject({ worker: "claude-subagent", model: "claude-haiku-5-5", effort: "xhigh", agentType: "harness:haiku-xhigh" });
    expect(steps[1]).toMatchObject({ worker: "codex", model: "terra", effort: "medium" });
  });
  test("chain step accepts an explicit xhigh suffix", () => {
    expect(chainFor("search", "low", DEFAULT_MODELS, { search: "claude/haiku-xhigh" })[0]).toMatchObject({ agentType: "harness:haiku-xhigh", effort: "xhigh" });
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
      subagentType: "harness:haiku-xhigh",
      model: "haiku",
      prompt: `Implement feature: ${"d".repeat(160_000)}`,
      description: "implement feature",
    });
    expect(warnSpawn.notes.some((n) => n.startsWith("haiku-brief-warn:"))).toBe(true);

    const hugePrompt = `Implement feature: ${"e".repeat(240_000)} END_MARKER`;
    const compactSpawn = enforceSpawn({
      subagentType: "harness:haiku-xhigh",
      model: "haiku",
      prompt: hugePrompt,
      description: "implement feature",
    });
    expect(compactSpawn.notes.some((n) => n.startsWith("haiku-brief-compacted:"))).toBe(true);
    expect(compactSpawn.prompt).toContain("END_MARKER");
    expect(compactSpawn.prompt.length).toBeLessThan(hugePrompt.length);

    const opusReview = enforceSpawn({
      subagentType: "harness:sonnet-medium",
      prompt: `Review the diff: ${"r".repeat(240_000)} REVIEW_END`,
      description: "review diff",
    });
    expect(opusReview.subagentType).toBe("harness:opus-high");
    expect(opusReview.notes.some((n) => n.startsWith("haiku-brief-"))).toBe(false);
    expect(opusReview.prompt).toContain("REVIEW_END");
    expect(opusReview.prompt.length).toBeGreaterThan(240_000);

    const implHaiku = enforceSpawn({
      subagentType: "harness:implementer",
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
