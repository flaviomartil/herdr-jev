import { describe, expect, it } from "bun:test";
import { HANDOFF_FIELD_PATTERN, REDACTION_PATTERN_NAMES, containsHandoffCredential, maskForHandoff, maskSecrets } from "../src/harness/backend/local/redaction.js";
import { trimTrailingReplacement } from "../src/harness/backend/local/review-report.js";

const BUDGET_MS = 1_500;
const SIZE = 200_000;
const CREDENTIAL = ["abcdefghijklmnop", "1234"].join("");

function elapsed(action: () => unknown): number {
  const started = performance.now();
  action();
  return performance.now() - started;
}

const cat = (...parts: string[]) => parts.join("");
const repeat = (seed: string) => seed.repeat(Math.ceil(SIZE / seed.length)).slice(0, SIZE);

const ADVERSARIAL: Record<string, string[]> = {
  authorization_header: ["\n", "  \n", "authorization\n", "authorization  ", "proxy-authorization:\n"],
  cookie_header: ["\r\n", "cookie\r\n", "set-cookie  ", "\t\r"],
  private_key: [cat("-----BEGIN ", "PRIVATE KEY-----"), cat("-----BEGIN RSA ", "PRIVATE KEY-----\n-----END")],
  secret_assignment: ["TOKEN", "TOKEN\n", "A_TOKEN ", "TOKEN=\n", "SECRET:  \n", "A"],
  aws_access_key: [cat("AK", "IA"), cat("AK", "IA", "A".repeat(16)), cat("AS", "IA")],
  provider_token: ["ghp_", "gho_a", "github_pat_", "xoxb-", "xoxp-a"],
  openai_key: [cat("s", "k-"), cat("s", "k-a"), cat("s", "k-1"), cat("s", "k-", "a".repeat(60), "-")],
  jwt: ["eyJ-", "eyJaaaaaaaa.", "eyJaaaaaaaa.eyJaaaaaaaa.", "eyJ.", "eyJaaaaaaaa.-", cat("eyJ", "a".repeat(1020), "."), cat("eyJaaaaaaaa.", "b".repeat(2000)), "eyJaaaaaaaa.bbbbbbbb", "eyJ-eyJ-eyJ-."],
  credential_url: ["a.", "a-", "a+", "a://", "a://b:", "a://b:c", "http://", "glpat-"],
  inline_secret: ["authorization ", "cookie:  ", "set-cookie: a\n", "proxy-authorization:"],
  query_secret: ["?token=", "&api_key=", "?secret=&"],
  bearer_token: ["Bearer ", "Bearer  ", "Bearer a"],
  gitlab_token: ["glpat-", "glpat-a"],
  google_api_key: [cat("AI", "za"), cat("AI", "za", "a".repeat(36))],
  npm_token: [cat("np", "m_"), cat("np", "m_", "a".repeat(36))],
};

const PATHS = ["/home/", " /home/", "C:\\", "C:\\a\\", "x:\\a\\b"];

describe("redaction patterns", () => {
  it("masks a header or assignment after blank lines and indentation", () => {
    const text = "\n\n  Authorization: Basic dXNlcjpwYXNz\n\t\nCookie: session=abc\n   API_TOKEN = value-1234\nnote";
    const masked = maskSecrets(text);
    expect(masked).not.toContain("dXNlcjpwYXNz");
    expect(masked).not.toContain("session=abc");
    expect(masked).not.toContain("value-1234");
    expect(masked).toContain("note");
  });

  it("masks a header whose value starts on the next line", () => {
    expect(maskSecrets(`Authorization:\nBearer ${CREDENTIAL}`)).not.toContain(CREDENTIAL);
  });

  it("keeps a placeholder assignment untouched", () => {
    expect(maskSecrets("API_TOKEN=required")).toBe("API_TOKEN=required");
  });

  it("still masks every credential format, wherever it sits in a line", () => {
    const samples: Record<string, string> = {
      aws: ["AKIA", "ABCDEFGHIJKLMNOP"].join(""),
      github: ["gh", "p_", "a".repeat(24)].join(""),
      githubPat: ["github", "_pat_", "a".repeat(24)].join(""),
      openai: ["sk", "-", "abcdef0123456789abcdef"].join(""),
      slack: ["xo", "xb-", "abcdefghijklmnopqrstu"].join(""),
      gitlab: ["glp", "at-", "a".repeat(22)].join(""),
      google: ["AI", "za", "a".repeat(35)].join(""),
      npm: ["npm", "_", "a".repeat(36)].join(""),
      jwt: ["eyJhbGciOiJIUzI1NiJ9", "eyJzdWIiOiIxMjM0NTY3ODkwIn0", "dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U"].join("."),
      url: ["postgres://app:", "pw1234", "@localhost:5432/app"].join(""),
      urlDotted: ["see.https://deploy:", "pw1234", "@example.test/repo"].join(""),
      urlLongScheme: [`${"a".repeat(40)}://deploy:`, "pw1234", "@example.test"].join(""),
      bearer: ["Bear", "er ", "abcdefghijklmnop", "qrstuv"].join(""),
      basic: ["Author", "ization: Basic ", "dXNlcjpw", "YXNz"].join(""),
    };
    for (const [name, sample] of Object.entries(samples)) {
      const secret = name === "url" || name.startsWith("url") ? "pw1234" : name === "bearer" ? "abcdefghijklmnop" : name === "basic" ? "dXNlcjpw" : sample.slice(-12);
      expect(`${name}: ${maskSecrets(`prefix ${sample} suffix`).includes(secret)}`).toBe(`${name}: false`);
      expect(`${name}: ${maskSecrets(`line one\n${sample}\n`).includes(secret)}`).toBe(`${name}: false`);
    }
  });

  it("has an adversarial input for every pattern", () => {
    expect(Object.keys(ADVERSARIAL).sort()).toEqual([...REDACTION_PATTERN_NAMES].sort());
  });

  describe.each(Object.entries(ADVERSARIAL))("%s", (_name, seeds) => {
    it.each(seeds)("masks and scans %j repeated in linear time", (seed) => {
      const input = repeat(seed);
      expect(elapsed(() => maskSecrets(input))).toBeLessThan(BUDGET_MS);
      expect(elapsed(() => containsHandoffCredential(input))).toBeLessThan(BUDGET_MS);
    });
  });

  it.each([
    ["dashes", "eyJ-".repeat(250_000)],
    ["header dots", cat("eyJ", "a".repeat(1020), ".").repeat(1000)],
    ["long second segment", cat("eyJaaaaaaaa.", "b".repeat(1_000_000))],
    ["short segments", "eyJaaaaaaaa.bbbbbbbb".repeat(50_000)],
    ["long header, no dot", cat("eyJ", "a".repeat(1_000_000))],
  ])("scans a megabyte of the jwt input %s in linear time", (_name, input) => {
    expect(input.length).toBeGreaterThanOrEqual(1_000_000);
    expect(elapsed(() => maskSecrets(input))).toBeLessThan(BUDGET_MS);
    expect(elapsed(() => containsHandoffCredential(input))).toBeLessThan(BUDGET_MS);
  });

  it.each(PATHS)("masks and scans the path seed %j repeated in linear time", (seed) => {
    const input = repeat(seed);
    expect(elapsed(() => maskSecrets(input))).toBeLessThan(BUDGET_MS);
  });

  it.each([
    ["blank lines", "\n".repeat(100_000) + "x"],
    ["whitespace lines", "  \n".repeat(60_000) + "x"],
    ["long name without separator", `${"A".repeat(150_000)}_SECRET`],
    ["authorization scheme words", "authorization: bearer ".repeat(10_000)],
    ["cookie pairs", "cookie: a=".repeat(20_000)],
  ])("handles %s in linear time", (_name, input) => {
    expect(elapsed(() => maskSecrets(input))).toBeLessThan(BUDGET_MS);
    expect(elapsed(() => containsHandoffCredential(input))).toBeLessThan(BUDGET_MS);
  });
});

describe("jwt masking", () => {
  const segment = (length: number, seed = "A") => seed.repeat(length);
  const SIGNATURE = "c2lnbmF0dXJlc2lnbmF0dXJl";
  const token = (headerLength: number) => cat("eyJ", segment(headerLength), ".eyJzdWIiOiIxIn0.", SIGNATURE);

  it.each([8, 1000, 1021, 1022, 1025, 1100, 2000, 20_000, 200_000])("masks and refuses a token whose first segment has %i characters", (length) => {
    const sample = `jwt: ${token(length)} end`;
    expect(maskSecrets(sample)).toBe("jwt: <REDACTED:jwt> end");
    expect(containsHandoffCredential(sample)).toBe(true);
  });

  it("matches the unbounded definition of the token on random text", () => {
    const reference = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g;
    let seed = 20261217;
    const random = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
    const pick = <T,>(items: T[]): T => items[Math.floor(random() * items.length)]!;
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-";
    const run = (length: number) => Array.from({ length }, () => alphabet[Math.floor(random() * alphabet.length)]).join("");
    const separators = [" ", "\n", ".", "-", "_", "=", "\u00e9", "", "/", ":", "\"", "."];
    const jwtLike = () => cat(pick(["", "x", "_", "-", "9"]), "eyJ", run(Math.floor(random() * 30)), pick([".", ".", "..", "-."]), run(Math.floor(random() * 30)), pick([".", ".", "-"]), run(Math.floor(random() * 30)), pick(["", "-", "_", "."]));
    let compared = 0;
    let replaced = 0;
    for (let index = 0; index < 4000; index++) {
      let text = "";
      for (let part = 0; part < 1 + Math.floor(random() * 4); part++) text += pick(separators) + (random() < 0.7 ? jwtLike() : run(Math.floor(random() * 20))) + pick(separators);
      if (random() < 0.05) text += token(1030 + Math.floor(random() * 3000));
      const masked = maskSecrets(text);
      if (/<REDACTED:(?!jwt>)/.test(masked)) continue;
      compared++;
      expect(masked).toBe(text.replace(reference, "<REDACTED:jwt>"));
      expect(containsHandoffCredential(text)).toBe(new RegExp(reference.source).test(text));
      if (masked !== text) replaced++;
    }
    expect(compared).toBeGreaterThan(3500);
    expect(replaced).toBeGreaterThan(500);
  });
});

describe("handoff credentials", () => {
  const prose = [
    "Fixed authorization: the middleware now rejects expired sessions.",
    "Cookie: header parsing now ignores empty pairs.",
    "Changed Set-Cookie: SameSite=Lax for the session cookie.",
    "tokenizer: switched to bpe",
    "Authorization: Bearer authentication is required for the admin routes.",
    "Requests use Bearer authentication; the header is Bearer <token>.",
    "Cloned from https://git@github.com/org/repo.git and ssh://deploy@host/x",
    "Fixed in commit 3f2a9c1e8b7d6a5f4e3d2c1b0a9f8e7d6c5b4a39",
    "Updated the TOKEN_COLORS map and see https://github.com/org/repo/pull/101",
    "Document how to generate a PRIVATE KEY with openssl.",
    cat("Call GET /items?api", "_key=YOUR_KEY (placeholder from the docs)."),
  ];

  it.each(prose)("keeps ordinary text: %s", (text) => {
    expect(containsHandoffCredential(text)).toBe(false);
  });

  const credentials: Record<string, string> = {
    postgresUrl: ["postgres://app:", "app", "@localhost:5432/app"].join(""),
    deployUrl: ["https://deploy:", "hunter2value", "@example.test/repo"].join(""),
    jwt: ["eyJhbGciOiJIUzI1NiJ9", "eyJzdWIiOiIxMjM0NTY3ODkwIn0", "dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U"].join("."),
    awsKey: ["AKIA", "IOSFODNN7EXAMPLE"].join(""),
    basic: `${["Author", "ization"].join("")}: Basic ${["dXNlcjpw", "YXNz"].join("")}`,
    bearer: `${["Author", "ization"].join("")}: Bearer ${["abcdefghij", "klmnopqrstuv"].join("")}`,
    bareBearer: `${["Bear", "er"].join("")} ${["abcdefghij", "klmnopqrstuv"].join("")}`,
    github: ["gh", "p_", "a".repeat(24)].join(""),
    openai: ["sk", "-", "abcdef0123456789abcdef"].join(""),
    gitlab: `${["glp", "at-"].join("")}${["abcdefghij", "klmnopqrstuvwx"].join("")}`,
    cookie: `${["Set-", "Cookie"].join("")}: ${["sessionid=", "a1b2c3d4e5f6", "g7h8i9j0k1"].join("")}`,
    privateKey: `${["-----BEGIN ", "PRIVATE KEY-----"].join("")}\nMIIE\n`,
  };

  it.each(Object.entries(credentials))("refuses %s", (_name, text) => {
    expect(containsHandoffCredential(`Pushed with ${text}\n`)).toBe(true);
  });
});

describe("trailing replacement trim", () => {
  it("drops only the replacement characters at the end", () => {
    expect(trimTrailingReplacement("ab\ufffd\ufffdc\ufffd\ufffd")).toBe("ab\ufffd\ufffdc");
    expect(trimTrailingReplacement("\ufffd\ufffd")).toBe("");
    expect(trimTrailingReplacement("plain")).toBe("plain");
  });

  it("handles a long run in linear time", () => {
    const input = `${"\ufffd".repeat(2_000_000)}a`;
    expect(elapsed(() => trimTrailingReplacement(input))).toBeLessThan(BUDGET_MS);
    expect(trimTrailingReplacement(input)).toBe(input);
  });
});

describe("text written by the pipeline itself", () => {
  const phrases = ["- The refresh token: rotation now happens.", "- password = hash(input)", "api_key: is read", "- the secret=value form"];

  it.each(phrases)("never trips the handoff check once sanitized: %s", (phrase) => {
    const sanitized = maskForHandoff(`Notes\n${phrase}\nmore`, 8000);
    expect(HANDOFF_FIELD_PATTERN.test(sanitized)).toBe(false);
    expect(containsHandoffCredential(sanitized)).toBe(false);
    expect(sanitized).toContain("Notes");
    expect(sanitized).toContain("more");
  });

  it("masks credential formats and the legacy field patterns while keeping the surrounding words", () => {
    const sanitized = maskForHandoff(`See ${["Author", "ization"].join("")}: ${["Bear", "er"].join("")} ${CREDENTIAL}\nand token: rotation, then done.`, 8000);
    expect(sanitized).not.toContain(CREDENTIAL);
    expect(sanitized).not.toContain("rotation");
    expect(sanitized).toContain("then done.");
  });

  it("stays within the limit when masking makes the text longer, and clips before it can leave a half secret", () => {
    const expanding = "token:a ".repeat(4000);
    const sanitized = maskForHandoff(expanding, 8000);
    expect(sanitized.length).toBeLessThanOrEqual(8000 + "\n[truncated]".length);
    expect(HANDOFF_FIELD_PATTERN.test(sanitized)).toBe(false);
    const edge = `${"x".repeat(7990)}password = hunter2value`;
    const cut = maskForHandoff(edge, 8004);
    expect(cut).not.toContain("= hun");
    expect(cut).not.toContain("password");
    expect(HANDOFF_FIELD_PATTERN.test(cut)).toBe(false);
  });

  it("scans a long input in linear time", () => {
    for (const seed of ["token:a ", "-----BEGIN ", "password=", "eyJ-", "sk-"]) {
      const input = repeat(seed);
      expect(elapsed(() => maskForHandoff(input, 8000))).toBeLessThan(BUDGET_MS);
    }
  });
});
