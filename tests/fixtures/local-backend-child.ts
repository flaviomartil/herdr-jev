import { existsSync } from "node:fs";
import { localBackend } from "../../src/harness/backend/local/index.js";

const [action, requestJson, gate] = process.argv.slice(2);
while (gate && !existsSync(gate)) await Bun.sleep(5);
try {
  console.log(JSON.stringify({ ok: true, value: localBackend.run(action as never, JSON.parse(requestJson!)) }));
} catch (error) {
  console.log(JSON.stringify({ ok: false, error: (error as Error).message }));
}
