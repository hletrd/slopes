import test from 'node:test';
import assert from 'node:assert/strict';
import {
  currentOperatingPhase,
  formatStatusTime,
  isStatusVisible,
  isTimeInRange,
  levelClass,
  parseTimeRange,
  scheduleSlots,
  sortStatusItems,
} from '../../slope-status.mjs';

test('parseTimeRange and isTimeInRange handle daytime and overnight ranges', () => {
  assert.deepEqual(parseTimeRange('09:00~16:30'), { start: 540, end: 990 });
  assert.equal(isTimeInRange(9 * 60, '09:00~16:30'), true);
  assert.equal(isTimeInRange(16 * 60 + 30, '09:00~16:30'), false);
  assert.equal(isTimeInRange(30, '24:00~02:00'), true);
  assert.equal(isTimeInRange(120, '24:00~02:00'), false);
  assert.equal(isTimeInRange(23 * 60 + 15, '22:00~02:00'), true);
  assert.equal(isTimeInRange(45, '22:00~02:00'), true);
});

test('currentOperatingPhase detects daytime open and grooming break in KST', () => {
  const status = {
    ok: true,
    hours: { day: '09:00~16:30', grooming: '16:30~18:00', night: '18:00~22:00' },
    slopes: [{ name: '레드', open: true, sessions: { day: true, night: true } }],
  };
  assert.deepEqual(currentOperatingPhase(status, new Date('2026-12-07T14:00:00+09:00')), {
    kind: 'open', slot: 'day', range: '09:00~16:30',
  });
  assert.deepEqual(currentOperatingPhase(status, new Date('2026-12-07T17:15:00+09:00')), {
    kind: 'grooming', slot: 'grooming', range: '16:30~18:00',
  });
  assert.deepEqual(currentOperatingPhase(status, new Date('2026-12-07T19:00:00+09:00')), {
    kind: 'open', slot: 'night', range: '18:00~22:00',
  });
  // Day-only resort is not in grooming when night is closed.
  const dayOnly = {
    ok: true,
    hours: { day: '09:00~16:30', grooming: '16:30~18:00', night: '18:00~22:00' },
    slopes: [{ name: '레드', open: true, sessions: { day: true, night: false } }],
  };
  assert.equal(currentOperatingPhase(dayOnly, new Date('2026-12-07T17:15:00+09:00')), null);
});

test('scheduleSlots marks active slot and open availability', () => {
  const status = {
    ok: true,
    hours: { day: '09:00~17:00', grooming: '17:00~18:30', night: '18:30~22:00' },
    slopes: [{ name: 'I', open: true, sessions: { day: true, night: true } }],
  };
  const slots = scheduleSlots(status, new Date('2026-12-07T17:30:00+09:00'));
  assert.deepEqual(slots.map(s => [s.key, s.active, s.grooming]), [
    ['day', false, false],
    ['grooming', true, true],
    ['night', false, false],
  ]);

  // Overnight dawn (00:00~03:00 like Elysian) orders chronologically after late; morning dawn (07:00~09:00 like Muju) stays first.
  const elysian = {
    ok: true,
    hours: { day: '09:00~17:00', grooming: '17:00~18:30', night: '18:30~22:00', late: '22:00~00:00', dawn: '00:00~03:00' },
    slopes: [{ name: '팬더', open: true, sessions: { day: true, dawn: true } }],
  };
  assert.deepEqual(scheduleSlots(elysian, new Date('2026-12-07T01:30:00+09:00')).map(s => [s.key, s.active]), [
    ['day', false],
    ['grooming', false],
    ['night', false],
    ['late', false],
    ['dawn', true],
  ]);
  const muju = {
    ok: true,
    hours: { dawn: '07:00~09:00', day: '09:00~16:00', grooming: '16:00~18:00', night: '18:00~22:00' },
    slopes: [{ name: '스피츠', open: true, sessions: { dawn: true, day: true } }],
  };
  assert.equal(scheduleSlots(muju, new Date('2026-12-07T07:30:00+09:00'))[0].key, 'dawn');
});

test('sortStatusItems orders open, grooming, then closed while preserving relative order', () => {
  const items = [
    { name: 'C', open: false },
    { name: 'G', open: false, grooming: true },
    { name: 'A', open: true },
    { name: 'B', open: true },
  ];
  assert.deepEqual(sortStatusItems(items).map(x => x.item.name), ['A', 'B', 'G', 'C']);
});

test('levelClass, formatStatusTime, and isStatusVisible behave consistently', () => {
  assert.equal(levelClass('초급'), 'beginner');
  assert.equal(levelClass('초/중급'), 'novice');
  assert.equal(levelClass('최상급'), 'expert');
  assert.equal(formatStatusTime('2026-12-07T14:30:00+09:00', new Date('2026-12-07T15:00:00+09:00')), '14:30');
  assert.equal(formatStatusTime('2026-12-06T14:30:00+09:00', new Date('2026-12-07T15:00:00+09:00')), '12/6 14:30');
  assert.equal(isStatusVisible({ ok: false, updatedAt: '2026-12-07T10:00:00+09:00', slopes: [{ name: 'A', open: true }] }, new Date('2026-12-07T15:00:00+09:00')), false);
  assert.equal(isStatusVisible({ ok: false, updatedAt: '2026-12-07T14:00:00+09:00', slopes: [{ name: 'A', open: true }] }, new Date('2026-12-07T15:00:00+09:00')), true);
  // A stopped cron leaves ok: true behind, so age alone must hide it.
  assert.equal(isStatusVisible({ ok: true, updatedAt: '2026-12-01T14:00:00+09:00', slopes: [{ name: 'A', open: true }] }, new Date('2026-12-07T15:00:00+09:00')), false);
});
