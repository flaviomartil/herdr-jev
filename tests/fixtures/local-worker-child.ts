import { existsSync } from "node:fs";
import { localBackend } from "../../src/harness/backend/local/index.js";

const [method, requestJson, gate] = process.argv.slice(2);
while (gate && !existsSync(gate)) await Bun.sleep(5);
const action = localBackend[method as "createWorker" | "settleWorker"] as (request: unknown) => unknown;
console.log(JSON.stringify(action(JSON.parse(requestJson!))));
