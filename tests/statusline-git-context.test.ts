import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  renderStatusLine,
  type StatusLineGitInfo,
  type StatusLineInput,
  type StatusLineStyle,
} from "../src/statusline/render.js";

const ANSI_RE = /\x1b\[[0-9;:]*m/g;
const PRINTABLE_ASCII_RE = /^[\x20-\x7e\n]*$/;
const ENV: NodeJS.ProcessEnv = { HOME: "/home/alice" };
const STYLES: readonly StatusLineStyle[] = ["powerline", "arc", "minimal"];
const MAIN_DIR = "/home/alice/projects/herdr-jev";
const GENERATED = "agent-aedcd90e5bbc76e37";
const GENERATED_DIR = `${MAIN_DIR}/.claude/worktrees/${GENERATED}`;

const linked = (name: string) => ({ repo: "herdr-jev", name });

interface RenderCase {
  name: string;
  dir: string;
  git: StatusLineGitInfo | null;
  expected: Record<StatusLineStyle, string>;
  absent: readonly string[];
}

const CASES: readonly RenderCase[] = [
  {
    name: "linked worktree with a generated name",
    dir: GENERATED_DIR,
    git: { branch: "fix/pane-scope-owned-runs", dirty: 0, worktree: linked(GENERATED) },
    expected: {
      powerline: "herdr-jev  ⎇ fix/pane-scope-owned-runs  ⌂ agent-aedcd9…",
      arc: "herdr-jev (⎇ fix/pane-scope-owned-runs ⌂ agent-aedcd9…)",
      minimal: "herdr-jev ⎇ fix/pane-scope-owned-runs · ⌂ agent-aedcd9…",
    },
    absent: ["aedcd90e5bbc76e37"],
  },
  {
    name: "linked worktree with a readable name",
    dir: "/home/alice/worktrees/herdr-jev-statusline-git",
    git: {
      branch: "feat/statusline-git-context",
      dirty: 2,
      ahead: 1,
      worktree: linked("herdr-jev-statusline-git"),
    },
    expected: {
      powerline: "herdr-jev  ⎇ feat/statusline-git-context *2 ↑1  ⌂ herdr-jev-statusline-git",
      arc: "herdr-jev (⎇ feat/statusline-git-context *2 ↑1 ⌂ herdr-jev-statusline-git)",
      minimal: "herdr-jev ⎇ feat/statusline-git-context *2 ↑1 · ⌂ herdr-jev-statusline-git",
    },
    absent: [],
  },
  {
    name: "main checkout",
    dir: MAIN_DIR,
    git: { branch: "main", dirty: 3, ahead: 1 },
    expected: {
      powerline: "herdr-jev  ⎇ main *3 ↑1",
      arc: "herdr-jev (⎇ main *3 ↑1)",
      minimal: "herdr-jev ⎇ main *3 ↑1",
    },
    absent: ["⌂"],
  },
  {
    name: "detached HEAD with its commit",
    dir: MAIN_DIR,
    git: { branch: "HEAD", detachedAt: "a1b2c3d", dirty: 0 },
    expected: {
      powerline: "herdr-jev  ⎇ HEAD@a1b2c3d",
      arc: "herdr-jev (⎇ HEAD@a1b2c3d)",
      minimal: "herdr-jev ⎇ HEAD@a1b2c3d",
    },
    absent: ["⌂"],
  },
  {
    name: "detached HEAD without a commit",
    dir: MAIN_DIR,
    git: { branch: "HEAD", dirty: 0 },
    expected: {
      powerline: "herdr-jev  ⎇ HEAD",
      arc: "herdr-jev (⎇ HEAD)",
      minimal: "herdr-jev ⎇ HEAD",
    },
    absent: ["⌂", "HEAD@"],
  },
  {
    name: "directory outside git",
    dir: "/home/alice/notes",
    git: null,
    expected: { powerline: "notes", arc: "notes", minimal: "notes" },
    absent: ["⎇", "⌂"],
  },
];

function render(
  dir: string,
  git: StatusLineGitInfo | null,
  style: StatusLineStyle,
  width = 200,
  options: { ascii?: boolean; noColor?: boolean } = {},
): string {
  const input: StatusLineInput = {
    model: "Opus",
    workspace: { current_dir: dir },
    context_window: { used_percentage: 33 },
  };
  const state = { activeRuns: 0, lockouts: [], git, style, noColor: options.noColor ?? true, ascii: options.ascii ?? false };
  return renderStatusLine(input, state, width, { env: ENV });
}

describe("statusline git context", () => {
  for (const item of CASES) {
    for (const style of STYLES) {
      test(`${item.name} renders marked segments (${style})`, () => {
        const out = render(item.dir, item.git, style);
        expect(out).toContain(item.expected[style]);
        for (const fragment of item.absent) expect(out).not.toContain(fragment);
      });
    }
  }

  const NAME_CASES: ReadonlyArray<readonly [string, string]> = [
    [GENERATED, "agent-aedcd9…"],
    ["aedcd90e5bbc76e37", "aedcd9…"],
    ["wt_1a2b3c4d5e6f", "wt_1a2b3c…"],
    ["release-20261216", "release-20261216"],
    ["job-20261216a", "job-20261216a"],
    ["job-20261216b", "job-20261216b"],
    ["v1-abcdef12", "v1-abcdef12"],
    ["pr-1234abcd", "pr-1234abcd"],
    ["deadbeef", "deadbeef"],
    ["deadbeefcafe", "deadbeefcafe"],
    ["build-202612161530", "build-202612161530"],
    ["20261216", "20261216"],
    ["statusline-git", "statusline-git"],
    ["fix-1a2b3c4d-final", "fix-1a2b3c4d-final"],
  ];

  for (const [name, shown] of NAME_CASES) {
    test(`worktree directory ${name} is shown as ${shown}`, () => {
      const out = render(`/w/${name}`, { branch: "main", dirty: 0, worktree: linked(name) }, "powerline");
      expect(out).toContain(`⌂ ${shown} `);
    });
  }

  test("ASCII mode marks branch and worktree with plain labels in every style", () => {
    const item = CASES[0]!;
    for (const style of STYLES) {
      const out = render(item.dir, item.git, style, 200, { ascii: true });
      expect(out).toMatch(PRINTABLE_ASCII_RE);
      expect(out).toContain("br:fix/pane-scope-owned-runs");
      expect(out).toContain("wt:agent-aedcd9.");
    }
  });

  test("colored powerline paints branch and worktree markers with the segment colours", () => {
    const item = CASES[0]!;
    const out = render(item.dir, item.git, "powerline", 200, { noColor: false });
    expect(out).toMatch(/\x1b\[38;2;[0-9;]+m⎇ fix\/pane-scope-owned-runs/);
    expect(out).toMatch(/\x1b\[38;2;[0-9;]+m⌂ agent-aedcd9/);
    expect(out.replace(ANSI_RE, "")).toContain(item.expected.powerline);
  });

  test("narrow widths never overflow and give up the worktree before the branch", () => {
    const item = CASES[0]!;
    for (const style of STYLES) {
      for (const width of [200, 120, 100, 72, 55, 40, 28]) {
        const out = render(item.dir, item.git, style, width);
        for (const line of out.split("\n")) expect(Bun.stringWidth(line)).toBeLessThanOrEqual(width);
      }
    }
    expect(render(item.dir, item.git, "powerline", 200)).toContain("⌂ agent-aedcd9");
    for (const style of STYLES) {
      for (const ascii of [false, true]) {
        const narrow = render(item.dir, item.git, style, 60, { ascii });
        expect(narrow).not.toContain(ascii ? "wt:" : "⌂");
        expect(narrow).toContain(ascii ? "br:fix/pane-scope-owned-runs" : "⎇ fix/pane-scope-owned-runs");
        expect(narrow.split("(").length).toBe(narrow.split(")").length);
      }
    }
  });
});

const CLEAN_ENV = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));

function git(cwd: string, ...args: string[]): string {
  const identity = ["-c", "user.name=Test", "-c", "user.email=test@example.com"];
  const env = { ...CLEAN_ENV, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  return execFileSync("git", [...identity, ...args], { cwd, env, encoding: "utf8" }).trim();
}

function readStatuses(cwds: string[], env: NodeJS.ProcessEnv = CLEAN_ENV): Array<StatusLineGitInfo | null> {
  const render = new URL("../src/statusline/render.ts", import.meta.url).href;
  const script = `import { readGitStatus } from ${JSON.stringify(render)}; console.log(JSON.stringify(JSON.parse(process.argv[1]).map(readGitStatus)));`;
  const out = execFileSync(process.execPath, ["-e", script, JSON.stringify(cwds)], { env, encoding: "utf8" });
  return JSON.parse(out);
}

interface ExpectedStatus {
  branch: string;
  worktree: { repo: string; name: string } | null;
  detached?: true;
}

const MAIN_STATUS: ExpectedStatus = { branch: "main", worktree: null };
const GENERATED_STATUS: ExpectedStatus = { branch: "feat/x", worktree: { repo: "herdr-jev", name: GENERATED } };
const INNER = `${GENERATED}/inner`;

const SCENARIOS: ReadonlyArray<readonly [string, string, ExpectedStatus]> = [
  ["main checkout", "herdr-jev", MAIN_STATUS],
  ["main subdirectory", "herdr-jev/src/deep", MAIN_STATUS],
  ["main subdirectory through a symlink", "alias/src/deep", MAIN_STATUS],
  ["linked worktree", GENERATED, GENERATED_STATUS],
  ["linked worktree subdirectory", INNER, GENERATED_STATUS],
  ["linked worktree below an empty nested .git directory", `${INNER}/empty/deep`, GENERATED_STATUS],
  ["linked worktree below an unreadable nested .git directory", `${INNER}/locked/deep`, GENERATED_STATUS],
  ["detached linked worktree", "detached-wt", { branch: "HEAD", worktree: { repo: "herdr-jev", name: "detached-wt" }, detached: true }],
  ["worktree of a bare repository", "from-bare", { branch: "main", worktree: { repo: "herdr-jev-bare", name: "from-bare" } }],
];

describe("statusline git context from real repositories", () => {
  let root = "";
  let sha = "";
  let statuses: Array<StatusLineGitInfo | null> = [];
  const at = (relative: string) => join(root, relative);

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "statusline-worktree-"));
    const repo = at("herdr-jev");
    mkdirSync(join(repo, "src", "deep"), { recursive: true });
    git(repo, "init", "-q", "-b", "main");
    git(repo, "commit", "-q", "--allow-empty", "-m", "init");
    git(repo, "worktree", "add", "-q", "-b", "feat/x", at(GENERATED));
    git(repo, "worktree", "add", "-q", "--detach", at("detached-wt"));
    mkdirSync(at(`${INNER}/empty/.git`), { recursive: true });
    mkdirSync(at(`${INNER}/empty/deep`));
    mkdirSync(at(`${INNER}/locked/.git`), { recursive: true });
    mkdirSync(at(`${INNER}/locked/deep`));
    chmodSync(at(`${INNER}/locked/.git`), 0);
    symlinkSync(repo, at("alias"));
    sha = git(repo, "rev-parse", "HEAD").slice(0, 7);
    git(root, "clone", "-q", "--bare", repo, at("herdr-jev-bare.git"));
    git(at("herdr-jev-bare.git"), "worktree", "add", "-q", at("from-bare"), "main");
    statuses = readStatuses(SCENARIOS.map(([, relative]) => at(relative)));
  });

  afterAll(() => {
    chmodSync(at(`${INNER}/locked/.git`), 0o700);
    rmSync(root, { recursive: true, force: true });
  });

  SCENARIOS.forEach(([label, , expected], index) => {
    test(`readGitStatus reports ${label}`, () => {
      const { detached, ...status } = expected;
      expect(statuses[index]).toMatchObject({ ...status, detachedAt: detached ? sha : null });
    });
  });

  for (const [variable, value] of [["GIT_DIR", "herdr-jev/.git"], ["GIT_WORK_TREE", GENERATED], ["GIT_COMMON_DIR", "herdr-jev/.git"]] as const) {
    test(`readGitStatus skips the checkout files when ${variable} points git elsewhere`, () => {
      const [status] = readStatuses([at(GENERATED)], { ...CLEAN_ENV, [variable]: at(value) });
      expect(status).not.toBeNull();
      expect(status!.worktree ?? null).toBeNull();
      expect(status!.detachedAt ?? null).toBeNull();
    });
  }
});
