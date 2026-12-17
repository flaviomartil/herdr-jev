import { chmodSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { createHash } from "node:crypto";
import { localBackend } from "../src/harness/backend/local/index.js";
import { stageEventId, withStageEvents } from "../src/orchestration/stage-events.js";
import { main as panesMain } from "../src/panes/cli.js";
import { readEvents } from "../src/panes/events.js";
import { createLocalFixture } from "./local-fixture.js";
import { makeFakes, mkTmp } from "./panes/fakes.js";

export const REPLAY_PANE = "pane-current";
export const REPLAY_WORK = "/work/demo";
export const REPLAY_RUN = "run-0001";

const WORKERS = [
  { cli: "agy", model: "gemini-flash", effort: "low" },
  { cli: "codex", model: "gpt-5-5", effort: "low" },
  { cli: "kimi", model: "kimi-code/kimi-for-coding", effort: "high" },
];

function normalize(events: Array<Record<string, any>>, substitutions: Array<[string, string]>): Array<Record<string, any>> {
  return events.map((event) => {
    const { t, pid, pgid, wrapperPid, argv, ...rest } = event;
    return JSON.parse(substitutions.reduce((text, [from, to]) => text.split(from).join(to), JSON.stringify(rest)));
  });
}

export async function captureReplayableEvents(stateDir: string): Promise<Record<string, Array<Record<string, any>>>> {
  const fakes = makeFakes();
  const fixture = createLocalFixture();
  const work = mkTmp("replay-work");
  const promptFile = join(work, "prompt.txt");
  writeFileSync(promptFile, "do the thing");
  writeFileSync(join(fakes.dir, "kimi"), `#!/bin/sh\necho "out from kimi"\nexit 0\n`);
  chmodSync(join(fakes.dir, "kimi"), 0o755);
  const env = fakes.env({ HERDR_JEV_STATE_DIR: stateDir, HERDR_JEV_NO_TELEMETRY: "1", HERDR_JEV_PARENT: REPLAY_PANE, PATH: `${fakes.dir}${delimiter}/usr/bin${delimiter}/bin` });
  const write = process.stdout.write;
  process.stdout.write = (() => true) as typeof process.stdout.write;
  try {
    const captured: Record<string, Array<Record<string, any>>> = {};
    for (const worker of WORKERS) {
      const id = `parity-${worker.cli}`;
      await panesMain(["panes", "start", "--run", id, "--cli", worker.cli, "--model", worker.model, "--effort", worker.effort, "--prompt-file", promptFile,
        "--cwd", work, "--host", "background", "--telemetry-owned", "--session", "s-parity"], env);
      await panesMain(["worker-run", "--cli", worker.cli, "--model", worker.model, "--effort", worker.effort, "--prompt-file", promptFile,
        "--run-id", id, "--cwd", work, "--telemetry-owned"], env);
      captured[id] = normalize(readEvents(id, env), [[work, REPLAY_WORK]]);
    }
    const planned = [
      { role: "implementer", client: "codex", model: "gpt-5-5", effort: "high" },
      { role: "reviewer", client: "claude", model: "claude-opus-5-5", effort: "xhigh" },
    ] as any;
    const create = (objective: string) => localBackend.create({ client: "claude", model: "claude-opus-5-5", availableModels: [], role: "advisor", work: "substantive", cwd: fixture.repo,
      objectiveDigest: createHash("sha256").update(objective).digest("hex") }, planned);
    const working = create("working");
    const trackedWorking = withStageEvents(localBackend, working, REPLAY_PANE);
    const claimed = trackedWorking.run("claim", { id: working.id, stage: "implementer", timeoutMs: 60_000 });
    trackedWorking.run("ack", { id: working.id, stage: "implementer", token: claimed.token, pane: "pane-9" });
    const failing = create("failing");
    const trackedFailing = withStageEvents(localBackend, failing, REPLAY_PANE);
    const attempted = trackedFailing.run("claim", { id: failing.id, stage: "implementer", timeoutMs: 60_000 });
    trackedFailing.run("settle", { id: failing.id, stage: "implementer", token: attempted.token, state: "failed" });
    captured[`${REPLAY_RUN}-working-implementer`] = normalize(readEvents(stageEventId(working.id, "implementer"), env), [[fixture.repo, REPLAY_WORK], [working.id, `${REPLAY_RUN}-working`]]);
    captured[`${REPLAY_RUN}-failing-implementer`] = normalize(readEvents(stageEventId(failing.id, "implementer"), env), [[fixture.repo, REPLAY_WORK], [failing.id, `${REPLAY_RUN}-failing`]]);
    return captured;
  } finally {
    process.stdout.write = write;
    fixture.cleanup();
  }
}
