import { afterEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parseReviewJudgeReport, validateImpactEvidence } from "../src/harness/backend/local/review-report.js";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function repo(files: Record<string, string>): string {
  const cwd = mkdtempSync(join(tmpdir(), "review-tolerance-"));
  roots.push(cwd);
  Bun.spawnSync(["/usr/bin/git", "-C", cwd, "init", "-q"]);
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(cwd, path)), { recursive: true });
    writeFileSync(join(cwd, path), content);
  }
  Bun.spawnSync(["/usr/bin/git", "-C", cwd, "add", "."]);
  return cwd;
}

type Search = { category: string; query: string; matches: number; paths?: string[] };
type Reference = { file: string; line: number; evidence: string };

const check = (cwd: string, impact: { searches?: Search[]; callers?: Reference[] }) => validateImpactEvidence(cwd, {
  coverage: { impact: { callers: [], dependents: [], tests: [], searches: [], ...impact } },
} as never);

const accepts = (cwd: string, impact: { searches?: Search[]; callers?: Reference[] }) => expect(() => check(cwd, impact)).not.toThrow();
const rejects = (cwd: string, impact: { searches?: Search[]; callers?: Reference[] }) => expect(() => check(cwd, impact)).toThrow();
const search = (query: string, matches: number, paths?: string[]): Search => ({ category: "callers", query, matches, ...(paths ? { paths } : {}) });

describe("evidence window", () => {
  const cwd = () => repo({ "a.ts": "one\ntwo\nconst longEvidenceLine = compute(value);\nfour\nfive\nsix\nseven\n" });

  it("accepts a quote of 8 or more characters up to three lines off", () => {
    accepts(cwd(), { callers: [{ file: "a.ts", line: 5, evidence: "const longEvidenceLine = compute(value);" }] });
  });

  it("rejects a short quote that is not on the cited line", () => {
    rejects(cwd(), { callers: [{ file: "a.ts", line: 5, evidence: "two" }] });
  });

  it("rejects a quote more than three lines off", () => {
    rejects(cwd(), { callers: [{ file: "a.ts", line: 7, evidence: "const longEvidenceLine = compute(value);" }] });
  });

  it("rejects a line past the end of the file", () => {
    rejects(cwd(), { callers: [{ file: "a.ts", line: 8, evidence: "seven" }] });
  });

  it("accepts a whitespace-only difference", () => {
    accepts(repo({ "a.ts": "function  go(a,\t b) {\n" }), { callers: [{ file: "a.ts", line: 1, evidence: "function go(a, b) {" }] });
  });

  it("rejects a quote that is not in the file", () => {
    rejects(cwd(), { callers: [{ file: "a.ts", line: 3, evidence: "const somethingElse = other(value);" }] });
  });

  it("rejects an unknown file", () => {
    rejects(cwd(), { callers: [{ file: "missing.ts", line: 1, evidence: "one" }] });
  });
});

describe("search scope", () => {
  const files = { "src/in.ts": "inside text\n", "docs/out.ts": "outside needle\n", "src/needle.ts": "scoped needle\n" };

  it("accepts matches:0 when the text exists only outside the declared scope", () => {
    accepts(repo(files), { searches: [search("outside needle", 0, ["src"])] });
  });

  it("rejects matches:0 when the text exists inside the declared scope", () => {
    rejects(repo(files), { searches: [search("scoped needle", 0, ["src"])] });
  });

  it("rejects matches:0 for text anywhere when no scope is declared", () => {
    rejects(repo(files), { searches: [search("outside needle", 0)] });
  });

  it("rejects a positive search whose text exists only outside the declared scope", () => {
    rejects(repo(files), { searches: [search("outside needle", 1, ["src"])] });
  });

  it("rejects a declared scope that matches no file", () => {
    rejects(repo(files), { searches: [search("zzz", 0, ["nowhere"])] });
  });

  it("matches a glob entry", () => {
    accepts(repo(files), { searches: [search("scoped needle", 1, ["src/*.ts"])] });
  });

  it("treats ./ and a trailing slash as the same directory", () => {
    accepts(repo(files), { searches: [search("scoped needle", 1, ["./src/"])] });
  });
});

describe("regex retry", () => {
  const files = { "src/in.ts": "export function handler42(value) {}\n", "docs/out.ts": "export function other99(value) {}\n" };

  it("accepts a regex that matches inside the scope", () => {
    accepts(repo(files), { searches: [search("handler\\d+", 1, ["src"])] });
  });

  it("rejects a regex that only matches outside the scope", () => {
    rejects(repo(files), { searches: [search("other\\d+", 1, ["src"])] });
  });

  it("treats empty-matching, invalid and oversized patterns as not found", () => {
    for (const query of ["x*", "[a-", "a".repeat(129)]) rejects(repo(files), { searches: [search(query, 1)] });
  });

  it("rejects matches:0 when the pattern matches text in the repository", () => {
    const callers = repo({ "src/callers.ts": "call mySymbol (2);\n" });
    expect(() => check(callers, { searches: [search("mySymbol\\s*\\(", 0)] })).toThrow("review_findings_schema:impact_search_mismatch");
    expect(() => check(repo(files), { searches: [search("handler\\d+", 0, ["src"])] })).toThrow("review_findings_schema:impact_search_mismatch");
  });

  it("accepts matches:0 when the pattern matches nothing or only text outside the scope", () => {
    accepts(repo(files), { searches: [search("missing\\d+", 0)] });
    accepts(repo(files), { searches: [search("other\\d+", 0, ["src"])] });
  });

  it("accepts matches:0 for a plain identifier with dots even when a regex reading of it would match", () => {
    const ids = repo({ "src/ids.ts": "const user_id = 1;\nconst userXid = 2;\n" });
    accepts(ids, { searches: [search("user.id", 0)] });
    accepts(ids, { searches: [search("userXid.", 0)] });
    expect(() => check(repo({ "src/ids.ts": "const user.id = 1;\n" }), { searches: [search("user.id", 0)] })).toThrow("impact_search_mismatch");
    expect(() => check(repo({ "src/callers.ts": "call mySymbol (2);\nconst user_id = 1;\n" }), { searches: [search("mySymbol\\s*\\(", 0), search("user.id", 0)] })).toThrow("impact_search_mismatch");
  });

  it("keeps the regex retry for a positive search on a plain identifier with dots", () => {
    accepts(repo({ "src/ids.ts": "const user_id = 1;\n" }), { searches: [search("user.id", 1)] });
  });

  it("accepts matches:0 for empty-matching, invalid and oversized patterns", () => {
    for (const query of ["x*", "[a-", "a".repeat(129)]) accepts(repo(files), { searches: [search(query, 0)] });
  });

  it("checks zero and positive searches of one report together", () => {
    accepts(repo(files), { searches: [search("handler\\d+", 1, ["src"]), search("other\\d+", 0, ["src"])] });
    rejects(repo(files), { searches: [search("handler\\d+", 1, ["src"]), search("handler\\d+", 0, ["src"])] });
  });

  it("treats a pattern crafted to leave the probe script as data", () => {
    rejects(repo(files), { searches: [search('"));process.exit(3);//', 1)] });
    accepts(repo({ "a.ts": 'x "));process.exit(3);// y\n' }), { searches: [search('"));process.exit(3);//', 1)] });
  });
});

describe("report search entries", () => {
  const report = (searchEntry: Record<string, unknown>) => `REVIEW_GATE_REPORT: ${JSON.stringify({
    schemaVersion: 1,
    context: null,
    findings: [],
    coverage: {
      changedFiles: "complete",
      graph: "absent",
      impact: {
        source: "source-fallback",
        limitPerCategory: 5,
        truncated: false,
        searchFileLimit: 100,
        searchByteLimit: 100000,
        searches: [{ category: "callers", query: "q", matches: 0, ...searchEntry }, { category: "dependents", query: "q", matches: 0 }, { category: "tests", query: "q", matches: 0 }],
        callers: [],
        dependents: [],
        tests: [],
      },
    },
  })}\nREVIEW_GATE_VERDICT: APPROVE`;

  it("accepts a paths array and keeps it", () => {
    const parsed: any = parseReviewJudgeReport(report({ paths: ["src"] }), "APPROVE");
    expect(parsed.coverage.impact.searches[0].paths).toEqual(["src"]);
  });

  it("treats an empty paths array as no scope", () => {
    const parsed: any = parseReviewJudgeReport(report({ paths: [] }), "APPROVE");
    expect(parsed.coverage.impact.searches[0].paths).toBeUndefined();
  });

  it("rejects a files key, a bare string and malformed entries", () => {
    for (const entry of [{ files: ["src"] }, { paths: "src" }, { paths: [""] }, { paths: [1] }, { paths: ["a\0b"] }, { paths: ["a".repeat(513)] }, { paths: Array(51).fill("a") }]) {
      expect(() => parseReviewJudgeReport(report(entry), "APPROVE")).toThrow("review_findings_schema:search_entry");
    }
  });
});

describe("earlier verdict lines", () => {
  const body = `REVIEW_GATE_REPORT: {"a":1}`;

  it("rejects an approval preceded by an earlier verdict line", () => {
    expect(() => parseReviewJudgeReport(`${body}\nREVIEW_GATE_VERDICT: CHANGES_REQUIRED\n${body}\nREVIEW_GATE_VERDICT: APPROVE`, "APPROVE")).toThrow("review_findings_schema:report_position");
  });
});
