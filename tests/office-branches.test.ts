import { test, expect } from 'bun:test';
import { MAX_BRANCH, cleanBranch, cleanRepo, branchFromList } from '../herdr-plugin/office/src/branches.mjs';

const payload = (worktrees: unknown, repoName = 'herdr-jev') => ({ source: { repo_name: repoName }, worktrees });

test('cleanBranch strips a leading refs/heads/', () => {
  expect(cleanBranch('refs/heads/main')).toBe('main');
  expect(cleanBranch('refs/heads/feature/x')).toBe('feature/x');
  expect(cleanBranch('feature/refs/heads/x')).toBe('feature/refs/heads/x');
});

test('cleanBranch turns newlines and control characters into one line', () => {
  expect(cleanBranch('fix\nmore\r\nlines')).toBe('fix more lines');
  expect(cleanBranch('a\tb\x07c\x1bd')).toBe('a b c d');
  expect(cleanBranch('  padded  ')).toBe('padded');
});

test('cleanBranch returns null for empty, blank or null input', () => {
  expect(cleanBranch('')).toBeNull();
  expect(cleanBranch('   \n\t')).toBeNull();
  expect(cleanBranch(null)).toBeNull();
  expect(cleanBranch(undefined)).toBeNull();
  expect(cleanBranch('refs/heads/')).toBeNull();
});

test('cleanBranch cuts to MAX_BRANCH characters', () => {
  expect(MAX_BRANCH).toBe(32);
  const long = `feature/${'x'.repeat(60)}`;
  expect(cleanBranch(long)).toBe(long.slice(0, MAX_BRANCH));
  expect(cleanBranch(`refs/heads/${long}`)).toHaveLength(MAX_BRANCH);
  expect(cleanBranch('y'.repeat(MAX_BRANCH))).toBe('y'.repeat(MAX_BRANCH));
});

test('cleanRepo cleans like cleanBranch and cuts to 24 characters', () => {
  expect(cleanRepo('herdr\njev')).toBe('herdr jev');
  expect(cleanRepo('r'.repeat(40))).toBe('r'.repeat(24));
  expect(cleanRepo('refs/heads/main')).toBe('refs/heads/main');
});

test('cleanRepo returns null when empty', () => {
  expect(cleanRepo('')).toBeNull();
  expect(cleanRepo(' \n ')).toBeNull();
  expect(cleanRepo(null)).toBeNull();
  expect(cleanRepo(undefined)).toBeNull();
});

test('branchFromList returns no branch and no repo for an empty cwd', () => {
  const list = payload([{ path: '/repo', branch: 'main' }]);
  expect(branchFromList(list, '')).toEqual({ branch: null, repo: null });
  expect(branchFromList(list, null)).toEqual({ branch: null, repo: null });
  expect(branchFromList(list, undefined)).toEqual({ branch: null, repo: null });
});

test('branchFromList picks the worktree whose path contains cwd', () => {
  const list = payload([
    { path: '/other', branch: 'other' },
    { path: '/repo', branch: 'refs/heads/main' },
  ]);
  expect(branchFromList(list, '/repo')).toEqual({ branch: 'main', repo: 'herdr-jev' });
  expect(branchFromList(list, '/repo/src/office')).toEqual({ branch: 'main', repo: 'herdr-jev' });
  expect(branchFromList(list, '/elsewhere')).toEqual({ branch: null, repo: 'herdr-jev' });
});

test('branchFromList picks the deepest worktree when worktrees are nested', () => {
  const trees = [
    { path: '/repo', branch: 'main' },
    { path: '/repo/.worktrees/fix', branch: 'fix/thing' },
  ];
  expect(branchFromList(payload(trees), '/repo/.worktrees/fix/src').branch).toBe('fix/thing');
  // Order in the payload must not matter.
  expect(branchFromList(payload([...trees].reverse()), '/repo/.worktrees/fix/src').branch).toBe('fix/thing');
  // A directory beside the linked worktree still belongs to the main checkout.
  expect(branchFromList(payload(trees), '/repo/src').branch).toBe('main');
});

test('branchFromList does not treat /foo/bar-baz as inside /foo/bar', () => {
  const list = payload([{ path: '/foo/bar', branch: 'main' }]);
  expect(branchFromList(list, '/foo/bar-baz')).toEqual({ branch: null, repo: 'herdr-jev' });
  expect(branchFromList(list, '/foo/bar-baz/src').branch).toBeNull();
  expect(branchFromList(list, '/foo/bar/baz').branch).toBe('main');
  expect(branchFromList(payload([{ path: '/foo/bar/', branch: 'main' }]), '/foo/bar/baz').branch).toBe('main');
});

test('branchFromList gives no branch but keeps the repo for a detached worktree', () => {
  expect(branchFromList(payload([{ path: '/repo', branch: 'main', is_detached: true }]), '/repo')).toEqual({
    branch: null,
    repo: 'herdr-jev',
  });
});

test('branchFromList gives no branch but keeps the repo for a bare worktree', () => {
  expect(branchFromList(payload([{ path: '/repo', branch: 'main', is_bare: true }]), '/repo')).toEqual({
    branch: null,
    repo: 'herdr-jev',
  });
});

test('branchFromList does not throw on a missing or malformed worktrees field', () => {
  expect(branchFromList({}, '/repo')).toEqual({ branch: null, repo: null });
  expect(branchFromList(null, '/repo')).toEqual({ branch: null, repo: null });
  expect(branchFromList(undefined, '/repo')).toEqual({ branch: null, repo: null });
  expect(branchFromList(payload('not a list'), '/repo')).toEqual({ branch: null, repo: 'herdr-jev' });
  expect(branchFromList(payload({ path: '/repo' }), '/repo')).toEqual({ branch: null, repo: 'herdr-jev' });
  expect(branchFromList(payload([null, 42, 'x', {}, { path: '' }, { path: '/repo', branch: 'main' }]), '/repo')).toEqual({
    branch: 'main',
    repo: 'herdr-jev',
  });
});
