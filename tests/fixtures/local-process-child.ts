Object.defineProperty(process, "platform", { value: "win32" });
const { runGroupedCommand } = await import("../../src/harness/backend/local/process.js");

const result = await runGroupedCommand([process.execPath, "-e", "setInterval(() => {}, 1000)"], { cwd: process.cwd(), timeoutMs: 400 });
console.log(JSON.stringify({ timedOut: result.timedOut }));
