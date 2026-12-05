#!/usr/bin/env bun
if (process.argv[2] === "rules") {
  const { main } = await import("../src/rules/cli.ts");
  process.exit(await main(process.argv.slice(3)));
}
if (process.argv[2] === "proxies") {
  const { main } = await import("../src/proxies/cli.ts");
  process.exit(await main(process.argv.slice(2)));
}
if (process.argv[2] === "health") {
  const { main } = await import("../src/failover/cli.ts");
  process.exit(main(process.argv.slice(3)));
}
if (process.argv[2] === "worker-run" || process.argv[2] === "panes") {
  const { main } = await import("../src/panes/cli.ts");
  process.exit(await main(process.argv.slice(2)));
}
if (process.argv[2] === "route-turn") {
  const { main } = await import("../src/routing/route-turn-fast.ts");
  process.exit(await main(process.argv.slice(3)));
}
if (process.argv[2] === "statusline") {
  const args = process.argv.slice(3);
  const sub = args[0];
  if (sub !== "install" && sub !== "help" && !args.includes("-h") && !args.includes("--help")) {
    const opts = {};
    let fallbackToCli = false;
    for (let i = 0; i < args.length; i++) {
      const arg = args[i];
      const nextVal = (flag) => {
        if (arg.startsWith(`${flag}=`)) return arg.slice(flag.length + 1);
        if (i + 1 < args.length) return args[++i];
        return undefined;
      };
      if (arg === "--ascii") {
        opts.ascii = true;
      } else if (arg === "--plain") {
        opts.noColor = true;
      } else if (arg === "--width" || arg.startsWith("--width=")) {
        const raw = nextVal("--width");
        if (raw === undefined) {
          fallbackToCli = true;
          break;
        }
        const n = Number(raw);
        if (Number.isFinite(n)) opts.width = n;
      } else if (arg === "--style" || arg.startsWith("--style=")) {
        const raw = nextVal("--style");
        if (raw === undefined) {
          fallbackToCli = true;
          break;
        }
        opts.style = raw;
      } else if (arg === "--theme" || arg.startsWith("--theme=")) {
        const raw = nextVal("--theme");
        if (raw === undefined) {
          fallbackToCli = true;
          break;
        }
        opts.theme = raw;
      } else if (arg === "--caps" || arg.startsWith("--caps=")) {
        const raw = nextVal("--caps");
        if (raw === undefined) {
          fallbackToCli = true;
          break;
        }
        opts.caps = raw;
      } else if (arg === "--hud" || arg.startsWith("--hud=")) {
        const raw = nextVal("--hud");
        if (raw === undefined) {
          fallbackToCli = true;
          break;
        }
        opts.hud = raw;
      } else {
        fallbackToCli = true;
        break;
      }
    }
    if (!fallbackToCli) {
      const {
        runStatusLineCli,
        normalizeStatusLineStyle,
        normalizeStatusLineTheme,
        normalizeStatusLineCaps,
        normalizeStatusLineHud,
      } = await import("../src/statusline/render.ts");
      const output = await runStatusLineCli({
        width: opts.width,
        style: opts.style !== undefined ? normalizeStatusLineStyle(opts.style) : undefined,
        theme: opts.theme !== undefined ? normalizeStatusLineTheme(opts.theme) : undefined,
        caps: opts.caps !== undefined ? normalizeStatusLineCaps(opts.caps) : undefined,
        hud: opts.hud !== undefined ? normalizeStatusLineHud(opts.hud) : undefined,
        ascii: opts.ascii,
        noColor: opts.noColor,
      });
      process.stdout.write(`${output}\n`);
      process.exit(0);
    }
  }
}
await import("../src/cli.ts");
