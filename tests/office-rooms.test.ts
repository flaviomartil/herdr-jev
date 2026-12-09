import { test, expect } from 'bun:test';
import { assignRooms, roomsShown, roomOf, roomWall, ROOM_TINTS } from '../herdr-plugin/office/src/rooms.mjs';

test('assignRooms returns an empty map for fewer than two workspaces', () => {
  expect(assignRooms([])).toEqual(new Map());
  expect(assignRooms([{ workspaceId: 'w1' }])).toEqual(new Map());
  expect(assignRooms([{ workspaceId: 'w1' }, { workspaceId: 'w1' }])).toEqual(new Map());
});

test('assignRooms skips people without a workspaceId', () => {
  const rooms = assignRooms([
    { name: 'No workspace' },
    { workspaceId: '', workspaceName: 'Empty' },
    { workspaceId: 'w1', workspaceName: 'One' },
    { workspaceId: 'w2', workspaceName: 'Two' },
  ]);

  expect([...rooms.keys()]).toEqual(['w1', 'w2']);
});

test('assignRooms numbers rooms in first-seen floor order and falls back to id for name', () => {
  const rooms = assignRooms([
    { workspaceId: 'w2', workspaceName: 'Second' },
    { workspaceId: 'w1' },
    { workspaceId: 'w2', workspaceName: 'Later name is ignored' },
    { workspaceId: 'w3', workspaceName: '' },
  ]);

  expect([...rooms.entries()]).toEqual([
    ['w2', { index: 0, number: 1, name: 'Second', ...ROOM_TINTS[0] }],
    ['w1', { index: 1, number: 2, name: 'w1', ...ROOM_TINTS[1] }],
    ['w3', { index: 2, number: 3, name: 'w3', ...ROOM_TINTS[2] }],
  ]);
});

test('assignRooms wraps room colors after six rooms', () => {
  const people = Array.from({ length: 8 }, (_, i) => ({ workspaceId: `w${i + 1}` }));
  const rooms = assignRooms(people);

  expect(rooms.get('w7')).toMatchObject({ index: 6, number: 7, ...ROOM_TINTS[0] });
  expect(rooms.get('w8')).toMatchObject({ index: 7, number: 8, ...ROOM_TINTS[1] });
});

test('roomsShown handles invalid or empty maps', () => {
  expect(roomsShown(undefined as unknown as Map<string, unknown>, [{ workspaceId: 'w1' }])).toEqual([]);
  expect(roomsShown(new Map(), [{ workspaceId: 'w1' }])).toEqual([]);
});

test('roomsShown includes only visible rooms, sorted by index, without duplicates', () => {
  const roster = [
    { workspaceId: 'w3' },
    { workspaceId: 'w1' },
    { workspaceId: 'w2' },
  ];
  const rooms = assignRooms(roster);
  // On-screen order (w1 first) differs from floor order (w3 first), so sorting matters.
  const shown = roomsShown(rooms, [
    { workspaceId: 'w1' },
    { workspaceId: 'w3' },
    { workspaceId: 'w1' },
    { workspaceId: 'not-on-floor' },
  ]);

  expect(shown).toEqual([rooms.get('w3'), rooms.get('w1')]);
  expect(shown).not.toContain(rooms.get('w2'));
});

test('roomOf and roomWall return the room or the default wall', () => {
  const rooms = assignRooms([{ workspaceId: 'w1' }, { workspaceId: 'w2' }]);
  const person = { workspaceId: 'w2' };

  expect(roomOf(rooms, person)).toBe(rooms.get('w2'));
  expect(roomOf(null as unknown as Map<string, unknown>, person)).toBeNull();
  expect(roomWall(rooms, person)).toBe(rooms.get('w2')?.wall);
  expect(roomWall(new Map(), person)).toBe('#3a4658');
});
