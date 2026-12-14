import { test, expect, beforeAll, afterAll } from 'bun:test';
import { spawnSync } from 'child_process';
import { join } from 'path';
import { rmSync, mkdirSync, writeFileSync } from 'fs';

const OFFICE_SCRIPT = join(import.meta.dir, '..', 'herdr-plugin', 'office', 'office.mjs');
const FIXTURES_DIR = join(import.meta.dir, 'fixtures', 'office');
const CLOCK = 1700000000000;

import { tmpdir } from 'os';
import { mkdtempSync } from 'fs';
const STATE_DIR = mkdtempSync(join(tmpdir(), 'office-test-'));


beforeAll(() => {
  rmSync(STATE_DIR, { recursive: true, force: true });
  mkdirSync(join(STATE_DIR, 'office'), { recursive: true });
  const d = new Date(CLOCK);
  const pad = (n: number) => String(n).padStart(2, '0');
  const todayStr = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const endedLog = [
    { name: 'Fake 1', kind: 'claude', project: 'web', branch: 'main', task: 'test', state: 'done', firstSeen: CLOCK - 3600000, lastSeen: CLOCK - 3000000, worked: 600000, waiting: 0 },
    { name: 'Fake 2', kind: 'codex', project: 'api', branch: 'fix', task: 'auth', state: 'blocked', firstSeen: CLOCK - 7200000, lastSeen: CLOCK - 3600000, worked: 3000000, waiting: 600000 }
  ];
  writeFileSync(join(STATE_DIR, 'office', `ended-${todayStr}.json`), JSON.stringify(endedLog));
});

afterAll(() => {
  rmSync(STATE_DIR, { recursive: true, force: true });
});

function buildChildEnv(columns: number) {
  const env = { ...process.env, COLUMNS: String(columns), HERDR_JEV_STATE_DIR: STATE_DIR, NO_COLOR: '1', HERDR_SOCKET_PATH: '/fake/sock', HERDR_ENV: 'live', HERDR_PANE_ID: 'w1:p1', HERDR_TAB_ID: 't1', HERDR_WORKSPACE_ID: 'w1', HERDR_PLUGIN_CONTEXT_JSON: '{}' };
  for (const key of Object.keys(env)) {
    if (key.startsWith('HERDR_OFFICE_TEST_')) delete env[key];
  }
  return env;
}

function runOffice(args: string[], columns: number) {
  const res = spawnSync('node', [OFFICE_SCRIPT, '--once', `--clock=${CLOCK}`, ...args], {
    env: buildChildEnv(columns)
  });
  if (res.status !== 0) throw new Error(res.stderr.toString());
  return res.stdout.toString('utf8');
}

const widths = [100, 120, 140];

const stripAnsi = (str: string) => str.replace(/\x1b\[[0-9;]*m/g, '');

test('blocked desk (banner text, double border, header pill)', () => {
  for (const w of widths) {
    const out = runOffice(['--roster', join(FIXTURES_DIR, 'blocked.json')], w);
    expect(out).toContain('PRECISA DE VOCE');
    expect(out).toContain('╔════════════'); // double border
    expect(out).toContain('1 need you'); // header pill
    expect(stripAnsi(out.split('\n')[0]).length).toBe(w);
  }
});

test('disconnected state', () => {
  for (const w of widths) {
    const out = runOffice(['--roster', join(FIXTURES_DIR, 'empty.json'), '--state', 'disconnected'], w);
    expect(out).toContain('HERDR DESCONECTADO');
    expect(stripAnsi(out.split('\n')[0]).length).toBe(w);
  }
});

test('empty scope', () => {
  for (const w of widths) {
    const out = runOffice(['--roster', join(FIXTURES_DIR, 'empty.json'), '--state', 'empty'], w);
    expect(out).toContain('Nenhum agente neste escopo');
    expect(out).toContain('w amplia o escopo');
    expect(out).toContain('+ contrata');
    expect(stripAnsi(out.split('\n')[0]).length).toBe(w);
  }
});

test('ended view', () => {
  for (const w of widths) {
    const out = runOffice(['--roster', join(FIXTURES_DIR, 'empty.json'), '--ended'], w);
    expect(out).toContain('ENCERRADOS');
    expect(out).toContain('Fake 1');
    expect(out).toContain('Fake 2');
    expect(out).toContain('Vistos hoje: 2');
    expect(stripAnsi(out.split('\n')[0]).length).toBe(w);
  }
});

import { parseGauge } from '../herdr-plugin/office/src/head.mjs';
import { renderFrame } from '../herdr-plugin/office/src/render.mjs';

test('parseGauge handles opencode-go slash-prefixed muse/deepseek/minimax/glm models', () => {
  expect(parseGauge('opencode-go/muse-ember-1.1-free | context: 42%')?.model).toBe('muse-ember-1.1-free');
  expect(parseGauge('opencode-go/deepseek-v4.1-flash | ◑ 55%')?.model).toBe('deepseek-v4.1-flash');
  expect(parseGauge('opencode-go/glm-5.3-flash · Context: 18%')?.model).toBe('glm-5.3-flash');
  expect(parseGauge('opencode-go/minimax-m2 | context: 12%')?.model).toBe('minimax');
  expect(parseGauge('opencode | context: 9%')?.model).toBe('opencode');
});

test('compactFloor and swarmPanel preserve readable slash-prefixed model names', () => {
  const now = CLOCK;
  const person = {
    id: 'w1:p1',
    name: 'Nova',
    kind: 'opencode',
    jevModel: 'opencode-go/muse-ember-1.1-free',
    status: 'working',
    title: 'fix tests',
    tabName: 'worker',
    since: now - 5000,
    cwd: '/repo',
  };
  const listOut = stripAnsi(renderFrame({
    size: { cols: 120, rows: 24 },
    people: [person],
    now,
    frame: 0,
    zoom: 'list',
    counts: { working: 1 },
    stats: {},
  }).lines.join('\n'));
  expect(listOut).toContain('muse-ember-1.1-free');
  expect(listOut).not.toContain('opencode…');

  const swarmOut = stripAnsi(renderFrame({
    size: { cols: 120, rows: 24 },
    people: [person],
    now,
    frame: 0,
    swarm: {
      id: 'w1:p1',
      subagents: [
        { slot: 1, state: 'working', handle: 'sub-1', client: 'opencode', model: 'opencode-go/muse-ember-1.1-free', branch: 'main' },
      ],
    },
    counts: { working: 1 },
    stats: {},
  }).lines.join('\n'));
  expect(swarmOut).toContain('opencode/muse-ember-1.1-free');
});

test('office.mjs resolves state dir via HERDR_PLUGIN_STATE_DIR, tool-env.json, and XDG_STATE_HOME', () => {
  const root = mkdtempSync(join(tmpdir(), 'office-statedir-'));
  const d = new Date(CLOCK);
  const pad = (n: number) => String(n).padStart(2, '0');
  const todayStr = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const writeEnded = (dir: string, label: string) => {
    mkdirSync(join(dir, 'office'), { recursive: true });
    writeFileSync(
      join(dir, 'office', `ended-${todayStr}.json`),
      JSON.stringify([{ name: label, kind: 'opencode', project: 'web', branch: 'main', task: 'run', state: 'done', firstSeen: CLOCK - 1000, lastSeen: CLOCK, worked: 1000, waiting: 0 }]),
    );
  };
  try {
    const pluginDir = join(root, 'plugin-state');
    const toolEnvDir = join(root, 'tool-env-state');
    const genDir = join(root, 'generated');
    const xdgDir = join(root, 'xdg');
    writeEnded(pluginDir, 'PluginDir');
    writeEnded(toolEnvDir, 'ToolEnvDir');
    writeEnded(join(xdgDir, 'herdr-jev'), 'XdgStateDir');
    mkdirSync(genDir, { recursive: true });
    writeFileSync(join(genDir, 'tool-env.json'), JSON.stringify({ tools: { 'herdr-jev': { stateDir: toolEnvDir } } }));

    const baseEnv = { ...process.env, COLUMNS: '120', NO_COLOR: '1', HERDR_SOCKET_PATH: '/fake/sock', HERDR_ENV: 'live', AI_HARNESS_GENERATED_DIR: genDir };
    delete (baseEnv as Record<string, string | undefined>).HERDR_JEV_STATE_DIR;
    delete (baseEnv as Record<string, string | undefined>).HERDR_PLUGIN_STATE_DIR;
    delete (baseEnv as Record<string, string | undefined>).HERDR_JEV_TEST_GUARD;
    delete (baseEnv as Record<string, string | undefined>).AI_HARNESS_TEST_GUARD;
    delete (baseEnv as Record<string, string | undefined>).HERDR_PLUGIN_ID;

    const fromPlugin = spawnSync('node', [OFFICE_SCRIPT, '--once', `--clock=${CLOCK}`, '--roster', join(FIXTURES_DIR, 'empty.json'), '--ended'], {
      env: { ...baseEnv, HERDR_PLUGIN_STATE_DIR: pluginDir, XDG_STATE_HOME: xdgDir },
    }).stdout.toString('utf8');
    expect(fromPlugin).toContain('PluginDir');

    const fromToolEnv = spawnSync('node', [OFFICE_SCRIPT, '--once', `--clock=${CLOCK}`, '--roster', join(FIXTURES_DIR, 'empty.json'), '--ended'], {
      env: { ...baseEnv, XDG_STATE_HOME: xdgDir },
    }).stdout.toString('utf8');
    expect(fromToolEnv).toContain('ToolEnvDir');

    const fromXdg = spawnSync('node', [OFFICE_SCRIPT, '--once', `--clock=${CLOCK}`, '--roster', join(FIXTURES_DIR, 'empty.json'), '--ended'], {
      env: { ...baseEnv, AI_HARNESS_GENERATED_DIR: join(root, 'missing-gen'), XDG_STATE_HOME: xdgDir },
    }).stdout.toString('utf8');
    expect(fromXdg).toContain('XdgStateDir');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('reduced motion (two frames at different clocks are identical)', () => {
  // If reduced motion is on, the clock tick does not show seconds, so a small time delta produces identical output
  for (const w of widths) {
    const res1 = spawnSync('node', [OFFICE_SCRIPT, '--once', `--clock=${CLOCK}`, '--roster', join(FIXTURES_DIR, 'blocked.json'), '--reduced-motion'], {
      env: buildChildEnv(w)
    }).stdout.toString('utf8');
    const res2 = spawnSync('node', [OFFICE_SCRIPT, '--once', `--clock=${CLOCK + 1000}`, '--roster', join(FIXTURES_DIR, 'blocked.json'), '--reduced-motion'], {
      env: buildChildEnv(w)
    }).stdout.toString('utf8');
    expect(res1).toEqual(res2);
  }
});
