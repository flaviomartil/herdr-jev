import { repositorySnapshot } from "../../src/harness/backend/local/review-context.js";

const [cwd, budget] = process.argv.slice(2);
try {
  console.log(JSON.stringify({ ok: true, value: repositorySnapshot(cwd!, budget ? Number(budget) : undefined) }));
} catch (error) {
  console.log(JSON.stringify({ ok: false, error: (error as Error).message }));
}
