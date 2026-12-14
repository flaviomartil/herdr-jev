import { test, expect } from 'bun:test';
import { parseElapsed, parseProcessTable, descendantsOf } from '../herdr-plugin/office/src/ps.mjs';

// A `ps -axo pid=,ppid=,etime=,ucomm=,args=` table, written by hand.
const SAMPLE = [
  '  100     1       01:02:03 zsh          -zsh',
  '  200   100          05:00 node         node agent.js --flag',
  '  300   200          00:07 sleep        sleep 30',
  '  400   300    2-03:04:05 cargo        cargo build --release',
  '  500     1          00:01 other        other',
].join('\n');

test('parseElapsed converts MM:SS to seconds', () => {
  expect(parseElapsed('00:00')).toBe(0);
  expect(parseElapsed('05:09')).toBe(309);
  expect(parseElapsed(' 59:59 ')).toBe(3599);
});

test('parseElapsed converts HH:MM:SS to seconds', () => {
  expect(parseElapsed('01:02:03')).toBe(3723);
  expect(parseElapsed('23:59:59')).toBe(86399);
});

test('parseElapsed converts DD-HH:MM:SS to seconds', () => {
  expect(parseElapsed('2-03:04:05')).toBe(2 * 86400 + 3 * 3600 + 4 * 60 + 5);
  expect(parseElapsed('10-00:00:00')).toBe(864000);
});

test('parseElapsed returns null for anything else', () => {
  for (const bad of ['', '   ', null, undefined, 'garbage', '12', '1:2:3:4', '-01:00', '01:xx', 'a-01:02:03']) {
    expect(parseElapsed(bad)).toBeNull();
  }
});

test('parseProcessTable parses rows into a Map keyed by pid', () => {
  const rows = parseProcessTable(SAMPLE, { self: 0 });
  expect(rows).toBeInstanceOf(Map);
  expect([...rows.keys()]).toEqual([100, 200, 300, 400, 500]);
  expect(rows.get(200)).toEqual({
    pid: 200,
    ppid: 100,
    age: 300,
    name: 'node',
    argv0: 'node',
    argv: ['node', 'agent.js', '--flag'],
  });
  expect(rows.get(400)?.age).toBe(2 * 86400 + 3 * 3600 + 4 * 60 + 5);
});

test('parseProcessTable falls back to the name as argv when there are no arguments', () => {
  const rows = parseProcessTable('  7  1  00:01 kworker', { self: 0 });
  expect(rows.get(7)?.argv).toEqual(['kworker']);
});

test('parseProcessTable skips lines that do not match', () => {
  const text = [
    '  PID  PPID     ELAPSED UCOMM   ARGS',
    '',
    'not a process line',
    '  12',
    '  x13  1  00:01 bad  bad',
    '  14  1  00:01 good  good',
  ].join('\n');
  const rows = parseProcessTable(text, { self: 0 });
  expect([...rows.keys()]).toEqual([14]);
  expect(parseProcessTable('', { self: 0 }).size).toBe(0);
  expect(parseProcessTable(null, { self: 0 }).size).toBe(0);
});

test('parseProcessTable keeps the first row when a pid repeats', () => {
  const rows = parseProcessTable(['  9  1  00:01 first  first', '  9  2  00:02 second  second'].join('\n'), {
    self: 0,
  });
  expect(rows.size).toBe(1);
  expect(rows.get(9)).toMatchObject({ ppid: 1, name: 'first' });
});

test('parseProcessTable drops the row whose pid is self', () => {
  const rows = parseProcessTable(SAMPLE, { self: 300 });
  expect(rows.has(300)).toBe(false);
  expect(rows.has(200)).toBe(true);
  expect(rows.has(400)).toBe(true);
});

test('parseProcessTable takes the name from ucomm when the path in the arguments has spaces', () => {
  const line = '  42  1  01:00 kiro-cli  /Users/you/.local/tools/kiro-cli/2.0.0/Kiro CLI.app/Contents/MacOS/kiro chat';
  const row = parseProcessTable(line, { self: 0 }).get(42);
  expect(row?.name).toBe('kiro-cli');
  expect(row?.argv0).toBe('kiro-cli');
  expect(row?.argv[0]).toBe('/Users/you/.local/tools/kiro-cli/2.0.0/Kiro');
});

test('descendantsOf returns every process below the roots, deepest first, without the roots', () => {
  const table = parseProcessTable(SAMPLE, { self: 0 });
  const found = descendantsOf(table, [100]);
  expect(found.map((row) => row.pid)).toEqual([400, 300, 200]);
  expect(found.map((row) => row.depth)).toEqual([2, 1, 0]);
  expect(found.some((row) => row.pid === 100 || row.pid === 500)).toBe(false);
  expect(descendantsOf(table, [300]).map((row) => row.pid)).toEqual([400]);
  expect(descendantsOf(table, [400])).toEqual([]);
});

test('descendantsOf terminates on a cycle created by pid reuse', () => {
  // 10 and 11 each claim the other as parent; 12 hangs below 11.
  const table = parseProcessTable(
    ['  10  11  00:01 a  a', '  11  10  00:01 b  b', '  12  11  00:01 c  c'].join('\n'),
    { self: 0 },
  );
  const found = descendantsOf(table, [10]);
  expect(found.map((row) => row.pid)).toEqual([12, 11]);
});

test('descendantsOf returns [] for an empty table or a non-Map', () => {
  expect(descendantsOf(new Map(), [1])).toEqual([]);
  expect(descendantsOf(null, [1])).toEqual([]);
  expect(descendantsOf(undefined, [1])).toEqual([]);
  expect(descendantsOf([{ pid: 2, ppid: 1 }], [1])).toEqual([]);
  expect(descendantsOf({ 2: { pid: 2, ppid: 1 } }, [1])).toEqual([]);
});
