import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { APPLIED_KEY, REORDERS, applyReorders, moveFavorites, moveQuadSelections, planReorders } from '../../webcam-reorders.mjs';

const REORDER = { id: 'r1', resortId: 'r', before: ['a', 'b', 'c'] };
const catalog = order => [{ id: 'r', links: order.map(video => ({ video })) }, { id: 'other', links: [{ video: 'x' }] }];

function memoryStorage(entries = {}) {
  const map = new Map(Object.entries(entries).map(([key, value]) => [key, JSON.stringify(value)]));
  return { getItem: key => (map.has(key) ? map.get(key) : null), setItem: (key, value) => map.set(key, value), read: key => JSON.parse(map.get(key)) };
}

test('a catalog still in the old order moves nothing and is not recorded', () => {
  const plan = planReorders(catalog(['a', 'b', 'c']), [], [REORDER]);
  assert.deepEqual(plan.ids, []);
  const storage = memoryStorage({ quadViewSelections: ['r||1'] });
  assert.equal(applyReorders(catalog(['a', 'b', 'c']), storage, [REORDER]), false);
  assert.equal(storage.getItem(APPLIED_KEY), null);
});

test('saved positions follow their camera to its new position', () => {
  const plan = planReorders(catalog(['c', 'a', 'b']), [], [REORDER]);
  assert.deepEqual(plan.ids, ['r1']);
  assert.equal(plan.move('r', 0), 1);
  assert.equal(plan.move('r', 2), 0);
  assert.equal(plan.move('other', 0), 0);
  assert.deepEqual(moveQuadSelections(['r||0', 'other||0', '', 'r||2'], plan), ['r||1', 'other||0', '', 'r||0']);
  assert.deepEqual(moveFavorites([{ resortId: 'r', webcamIndex: 1, webcamName: 'B' }], plan), [{ resortId: 'r', webcamIndex: 2, webcamName: 'B' }]);
});

test('a camera that left the catalog empties its slot and drops its favorite', () => {
  const plan = planReorders(catalog(['c', 'a']), [], [REORDER]);
  assert.deepEqual(moveQuadSelections(['r||1'], plan), ['']);
  assert.deepEqual(moveFavorites([{ resortId: 'r', webcamIndex: 1 }], plan), []);
});

test('storage is rewritten once and the reorder is recorded', () => {
  const storage = memoryStorage({ quadViewSelections: ['r||0', '', '', ''], webcamFavorites: [{ resortId: 'r', webcamIndex: 2 }] });
  assert.equal(applyReorders(catalog(['c', 'a', 'b']), storage, [REORDER]), true);
  assert.deepEqual(storage.read('quadViewSelections'), ['r||1', '', '', '']);
  assert.deepEqual(storage.read('webcamFavorites'), [{ resortId: 'r', webcamIndex: 0 }]);
  assert.deepEqual(storage.read(APPLIED_KEY), ['r1']);
  assert.equal(applyReorders(catalog(['c', 'a', 'b']), storage, [REORDER]), false);
  assert.deepEqual(storage.read('quadViewSelections'), ['r||1', '', '', '']);
});

test('a first visit on the new order records the reorder without touching anything', () => {
  const storage = memoryStorage();
  assert.equal(applyReorders(catalog(['c', 'a', 'b']), storage, [REORDER]), false);
  assert.deepEqual(storage.read(APPLIED_KEY), ['r1']);
});

test('every listed reorder matches the shipped catalog', () => {
  const resorts = JSON.parse(readFileSync(new URL('../../links.json', import.meta.url), 'utf8'));
  for (const reorder of REORDERS) {
    const resort = resorts.find(r => r.id === reorder.resortId);
    const now = resort.links.map(webcam => webcam.video || webcam.link);
    assert.deepEqual([...now].sort(), [...reorder.before].sort(), reorder.id);
  }
});
