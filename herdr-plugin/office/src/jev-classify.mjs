import { spawn } from 'node:child_process';
import { summarize } from './summary.mjs';

let inflight = null;

export const CLASSIFY_TAIL_LINES = 30;

const MAX_STDOUT_BYTES = 64 * 1024;
const KILL_GRACE_MS = 200;

export function jevClassificationEnabled(env = process.env, argv = process.argv) {
  if (Array.isArray(env)) {
    argv = env;
    env = process.env;
  }
  if (argv?.includes?.('--demo')) {
    return false;
  }
  const raw = env?.HERDR_JEV_OFFICE_JEV;
  if (raw !== undefined) {
    const val = String(raw).trim().toLowerCase();
    if (val === '0' || val === 'false' || val === 'off') {
      return false;
    }
  }
  return true;
}

export async function classifyPane(paneId, revision, person, outputLines) {
  if (!jevClassificationEnabled()) {
    return { summary: summarize(person, outputLines), state: null, attention: null };
  }

  const defaultSummary = summarize(person, outputLines);
  const fallback = { summary: defaultSummary, state: null, attention: null, isFallback: true };

  if (inflight) return fallback;

  inflight = new Promise((resolve) => {
    const herdrJevBin = process.env.HERDR_JEV_BIN || 'herdr-jev';
    const child = spawn(herdrJevBin, ['classify-pane', '--json'], {
      stdio: ['pipe', 'pipe', 'ignore']
    });

    let stdout = '';
    let stdoutBytes = 0;
    let done = false;
    let timer = null;
    let killTimer = null;

    const finish = (value) => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      try { child.stdout.destroy(); } catch (e) {}
      resolve(value);
    };

    child.stdout.on('data', (d) => {
      if (done || stdoutBytes >= MAX_STDOUT_BYTES) return;
      const chunk = d.length > MAX_STDOUT_BYTES - stdoutBytes
        ? d.subarray(0, MAX_STDOUT_BYTES - stdoutBytes)
        : d;
      stdoutBytes += chunk.length;
      stdout += chunk.toString();
    });

    timer = setTimeout(() => {
      if (done) return;
      try { child.kill('SIGTERM'); } catch (e) {}
      killTimer = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch (e) {}
        finish(fallback);
      }, KILL_GRACE_MS);
      killTimer.unref?.();
    }, 3000);
    timer.unref?.();

    child.on('close', (code) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      if (code === 0 && stdout) {
        try {
          const firstBrace = stdout.indexOf('{');
          const lastBrace = stdout.lastIndexOf('}');
          if (firstBrace !== -1 && lastBrace !== -1 && lastBrace >= firstBrace) {
            const rawJson = stdout.substring(firstBrace, lastBrace + 1);
            const ans = JSON.parse(rawJson);
            const result = {
            summary: defaultSummary,
            state: ans.stateConfidence >= 0.7 && ans.state !== 'unknown' ? ans.state : null,
            attention: ans.attention,
            confidence: ans.stateConfidence ?? 0,
            blockedReason: ans.blockedReason,
            blockedReasonConfidence: ans.blockedReasonConfidence ?? 0,
            activity: ans.activityConfidence >= 0.45 ? ans.activity : undefined
          };
            resolve(result);
            return;
          }
        } catch (e) {}
      }
      resolve(fallback);
    });

    child.on('error', () => {
      finish(fallback);
    });

    child.stdin.on('error', () => {});
    child.stdin.write(JSON.stringify({
      paneText: outputLines.slice(-CLASSIFY_TAIL_LINES).join('\n'),
      agent: person.kind || 'unknown',
      status: person.status
    }));
    child.stdin.end();
  });

  try {
    return await inflight;
  } finally {
    inflight = null;
  }
}
