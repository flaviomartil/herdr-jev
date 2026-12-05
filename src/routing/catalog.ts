export type ToolRisk = "read" | "write" | "execute";

export interface ToolDef {
  readonly description: string;
  readonly risk: ToolRisk;
  readonly threshold?: number;
  readonly hints?: readonly RegExp[];
}

export interface ModelTierCard {
  readonly tier: "fast" | "balanced" | "deep";
  readonly id: string;
  readonly label: string;
  readonly use: string;
  readonly hints?: readonly RegExp[];
}

export interface SkillCard {
  readonly description: string;
  readonly notFor?: string;
  readonly examples?: readonly string[];
  readonly detail?: string;
  readonly hints?: readonly RegExp[];
}

export const DEFAULT_MODELS: readonly ModelTierCard[] = [
  {
    tier: "fast",
    id: "claude-haiku-5-5",
    label: "Bulk / Haiku",
    use: "Quick questions, parallel reads, searches, mechanical edits, and bulk sweeps.",
    hints: [/\b(simples?|rapido|status|checa|olha|typo|fix typo|bulk|search|find|grep|rename|list)\b/i],
  },
  {
    tier: "balanced",
    id: "claude-sonnet-5-5",
    label: "Implementer / Sonnet",
    use: "Standard development, debugging across files, feature implementation, and tests.",
    hints: [/\b(implement|refator|refactor|bug|fix|endpoint|service|component|test|feature)\b/i],
  },
  {
    tier: "deep",
    id: "claude-opus-5-5",
    label: "Reviewer / Architect (Opus / Fable)",
    use: "Independent code review, architectural design, cross-cutting migrations, and security invariants.",
    hints: [/\b(arquitet|architect|distribu|protocolo|consenso|multi-tenant|seguran|vulnerab|review|audit)\b/i],
  },
] as const;

export const DEFAULT_TOOLS: Record<string, ToolDef> = {
  Read: {
    description: "Inspect files, read documentation, search symbols or view code without altering anything.",
    risk: "read",
    threshold: 0.35,
    hints: [/\b(le|ler|leia|veja|mostre|search|find|view|open|cat|grep)\b/i],
  },
  Edit: {
    description: "Modify existing files, apply patches, fix code, or update configurations in place.",
    risk: "write",
    threshold: 0.6,
    hints: [/\b(edite|altere|modifique|corrija|mude|troque|patch|replace)\b/i],
  },
  Write: {
    description: "Create new files, write fresh documents, generate scripts, or scaffold modules.",
    risk: "write",
    threshold: 0.6,
    hints: [/\b(crie|criar|escreva|adicione|novo|gerar|scaffold)\b/i],
  },
  Bash: {
    description: "Run shell commands: build, test, git operations, migration executions, or external CLIs.",
    risk: "execute",
    threshold: 0.8,
    hints: [/\b(rode|rodar|execute|executar|bash|sh|cmd|npm|git|bun|cargo)\b/i],
  },
};

export const CONTINUATIONS: ReadonlySet<string> = new Set([
  "dale",
  "dale dale",
  "continua",
  "prossiga",
  "vai",
  "avanca",
  "ok",
  "sim",
  "yes",
  "pode ir",
  "manda bala",
  "segue",
  "siga",
  "yes please",
  "continue",
  "proceed",
  "go",
]);

export const COMMAND_PREFIX = /^[/!#]/;
