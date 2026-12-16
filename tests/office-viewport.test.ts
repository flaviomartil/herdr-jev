import { runStateSummary } from '../src/orchestration/run-history.js';
import { expect, test } from 'bun:test';
import { eventFromMatch } from '../herdr-plugin/office/src/events.mjs';
import { timeChart } from '../herdr-plugin/office/src/charts.mjs';
import { Graphics } from '../herdr-plugin/office/src/graphics.mjs';
import { P } from '../herdr-plugin/office/src/theme.mjs';
import { renderFrame, resolveRunBadge } from '../herdr-plugin/office/src/render.mjs';

test.each([
  'reworking the parser',
  'updating broker client',
  'fixing error handling',
  'error handling',
  'diagnose error',
  'review failed checks',
  'unverified changes',
  'bypassed cache',
  'abandoned task',
])('run badge preserves task text in "%s"', (jevRun) => {
  expect(resolveRunBadge({ jevRun, status: 'working' }, 0)?.text).toBe(`${jevRun}: working`);
});

test.each([
  ['reviewer: verified', 'reviewer: verified'],
  ['triad: stage 1/3 (working)', 'triad: stage 1/3: working'],
  ['implementer:failed 2m ago', 'implementer: failed 2m ago'],
  ['failed · Bash 3s ago', 'Bash: failed 3s ago'],
  ['error: lint', 'lint: failed'],
  ['lint: error', 'lint: failed'],
  ['build: failed (lint), review: passed', 'build: failed'],
  ['fix failed checks failed', 'fix failed checks: failed'],
  ['review (working) data (working)', 'review (working) data: working'],
  ['parser done', 'parser: verified'],
  ['fixing error handling: working', 'fixing error handling: working'],
  ['reworking the parser (failed)', 'reworking the parser: failed'],
])('run badge recognizes the status in "%s"', (jevRun, expected) => {
  expect(resolveRunBadge({ jevRun, status: 'working' }, 0)?.text).toBe(expected);
});

test('unbalanced punctuation in a reason cannot hide a failed stage', () => {
  const jevRun = runStateSummary({ stages: [
    { id: 'build', state: 'blocked', blocked_reason: 'unexpected EOF while parsing (' },
    { id: 'lint', state: 'failed' }, { id: 'review', state: 'done' },
  ] });
  expect(resolveRunBadge({ jevRun }, 0)?.text).toBe('lint: failed');
});

test('a status inside the reason for a blocked stage is not a separate failure', () => {
  const jevRun = 'implementer:blocked(dependency unavailable, lint:error (2 retries), exhausted),reviewer:done 2m ago';
  expect(resolveRunBadge({ jevRun }, 0)?.text).toContain('reviewer: verified 2m ago');
});

test('an earlier failed stage wins over the last stage and the finished pane', () => {
  for (const last of ['queued', 'done', 'running']) {
    const jevRun = `implementer:failed,reviewer:${last} 2m ago`;
    expect(resolveRunBadge({ jevRun, status: 'done' }, 0)?.text).toBe('implementer: failed 2m ago');
  }
});

test('a comma inside a failure reason keeps the failed stage and run age', () => {
  const jevRun = 'implementer:failed(connection reset, retry exhausted),reviewer:done 2m ago';
  expect(resolveRunBadge({ jevRun, status: 'done' }, 0)?.text).toBe('implementer: failed 2m ago');
});

test('structured run badges keep their state exactly once', () => {
  const jevRun = { state: 'failed', summary: 'lint: failed' };
  expect(resolveRunBadge({ jevRun }, 0)?.text).toBe('lint: failed');
  expect(resolveRunBadge({ jevRun: { state: 'working', stage: 'reworking' } }, 0)?.text).toBe('reworking: working');
});

test('empty office fits the minimum supported pane width', () => {
  const { lines } = renderFrame({
    size: { cols: 20, rows: 16 }, counts: {}, people: [], now: 1,
  });
  const plain = lines.map(line => Bun.stripANSI(line));
  expect(plain.some(line => line.includes('Nenhum agente'))).toBe(true);
  expect(plain.every(line => Bun.stringWidth(line) === 20)).toBe(true);
});

test('one-pixel end segments stay inside the time chart track', () => {
  const caps = { cellW: 10, cellH: 20 };
  const pad = 6;
  const track = 88;
  for (const worked of [1, track - 1]) {
    const chart = timeChart({ spent: { working: worked, blocked: track - worked } }, 10, 1, caps);
    const middle = Math.floor(chart.canvas.h / 2);
    for (const x of [pad - 1, pad + track]) {
      const pos = (middle * chart.canvas.w + x) * 4;
      const rgb = Buffer.from(chart.canvas.data.slice(pos, pos + 3)).toString('hex');
      expect('#' + rgb).toBe(P.paper);
    }
  }
});

test('a change of cell height refreshes a cached chart with the same placement', async () => {
  const heights = [];
  let cellH = 16;
  const graphics = new Graphics({
    request: async (method, params) => {
      if (method === 'pane.graphics.info') return { cell_width_px: 8, cell_height_px: cellH };
      if (method === 'pane.graphics.set') heights.push(params.image_height);
    },
  }, 'test-pane');
  for (cellH of [16, 24, 24]) {
    const caps = await graphics.probe();
    const chart = timeChart({ spent: { working: 1 } }, 10, 1, caps);
    graphics.sync([{ id: 'board', region: { x: 0, y: 0, w: 10, h: 1 }, ...chart }]);
    await new Promise(resolve => setImmediate(resolve));
  }
  expect(heights).toEqual([16, 24]);
});

test('test summaries report positive counts and a zero-only match never replays old output', () => {
  expect(eventFromMatch({ matched_line: '100% tests passed, 0 tests failed out of 42' })?.kind).toBe('good');
  expect(eventFromMatch({ matched_line: '0 tests passed, 2 tests failed' })?.kind).toBe('broke');
  expect(eventFromMatch({ matched_line: '0 tests failed', read: { text: '2 failed\n0 tests failed' } })).toBeNull();
  expect(eventFromMatch({ read: { text: '2 failed' } })?.kind).toBe('broke');
});

test('decimal percentages only suppress zero test results', () => {
  expect(eventFromMatch({ matched_line: '95% tests passed, 5.0% tests failed' })?.kind).toBe('broke');
  expect(eventFromMatch({ matched_line: '0.50% tests failed' })?.kind).toBe('broke');
  expect(eventFromMatch({ matched_line: '100.0% tests passed, 0.00% tests failed' })?.kind).toBe('good');
  expect(eventFromMatch({ matched_line: '0.0% tests passed' })).toBeNull();
});

test('swarm panel keeps both border corners within a narrow pane', () => {
  const { lines } = renderFrame({
    size: { cols: 20, rows: 28 }, counts: {}, people: [], now: 1, swarm: { id: 'worker' },
  });
  const plain = lines.map(line => Bun.stripANSI(line));
  expect(plain.find(line => line.startsWith('╭─'))?.endsWith('╮')).toBe(true);
  expect(plain.find(line => line.startsWith('╰─'))?.endsWith('╯')).toBe(true);
  expect(plain.every(line => Bun.stringWidth(line) === 20)).toBe(true);
});

test('ended agents with wide names keep the client in the same column', () => {
  const { lines } = renderFrame({
    size: { cols: 130, rows: 40 }, counts: {}, people: [], now: 1, endedView: true,
    endedLog: [{ name: 'AA', kind: 'codex' }, { name: '界界', kind: 'codex' }],
  });
  const offsets = lines.map(line => Bun.stripANSI(line)).filter(line => line.includes('codex'))
    .map(line => Bun.stringWidth(line.slice(0, line.indexOf('codex'))));
  expect(offsets).toHaveLength(2);
  expect(offsets[0]).toBe(offsets[1]);
});
