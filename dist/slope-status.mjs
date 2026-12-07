// Shared slope and lift operating status helpers used by both main.js and slopes-vinext.
export const SLOPE_SESSIONS = ['dawn', 'day', 'night', 'late'];
export const HOUR_SLOTS = ['dawn', 'day', 'grooming', 'night', 'late'];
export const SLOPE_STATUS_MAX_AGE = 3 * 60 * 60 * 1000;

const LEVEL_CLASSES = [
  [/익스트림|파크|park/i, 'park'],
  [/최상/, 'expert'],
  [/중상/, 'advanced'],
  [/상급/, 'advanced'],
  [/초중|초\/중/, 'novice'],
  [/중급/, 'intermediate'],
  [/초/, 'beginner'],
];

export function levelClass(level) {
  const match = LEVEL_CLASSES.find(([pattern]) => pattern.test(level || ''));
  return match ? match[1] : 'other';
}

export function formatStatusTime(value, now = new Date()) {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  const dayOf = target => new Intl.DateTimeFormat('ko-KR', { timeZone: 'Asia/Seoul', month: 'numeric', day: 'numeric' }).format(target);
  const parts = Object.fromEntries(new Intl.DateTimeFormat('ko-KR', {
    timeZone: 'Asia/Seoul', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(date).map(part => [part.type, part.value]));
  const time = `${parts.hour}:${parts.minute}`;
  return dayOf(date) === dayOf(now) ? time : `${parts.month}/${parts.day} ${time}`;
}

export function parseTimeRange(range) {
  const match = /^(\d{1,2}):(\d{2})\s*[~-]\s*(\d{1,2}):(\d{2})$/.exec(String(range || '').trim());
  if (!match) return null;
  const start = Number(match[1]) * 60 + Number(match[2]);
  let end = Number(match[3]) * 60 + Number(match[4]);
  if (end <= start) end += 24 * 60;
  return { start, end };
}

export function kstMinutesOfDay(now = new Date()) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Seoul', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(now).map(part => [part.type, part.value]));
  return Number(parts.hour) * 60 + Number(parts.minute);
}

export function isTimeInRange(minutes, range) {
  const parsed = parseTimeRange(range);
  if (!parsed) return false;
  if (minutes >= parsed.start && minutes < parsed.end) return true;
  // Early-morning KST times (00:00..05:00) match overnight ranges like 22:00~02:00 or 24:00~02:00.
  return parsed.end > 24 * 60 && (minutes + 24 * 60) >= parsed.start && (minutes + 24 * 60) < parsed.end;
}

export function isStatusVisible(status, now = new Date()) {
  if (!status || !Array.isArray(status.slopes) || status.slopes.length === 0) return false;
  if (status.ok === false && !(now.getTime() - new Date(status.updatedAt || '').getTime() < SLOPE_STATUS_MAX_AGE)) return false;
  return true;
}

export function sortStatusItems(items) {
  return (items || [])
    .map((item, index) => ({ item, index }))
    .sort((a, b) => (Number(Boolean(b.item.open)) - Number(Boolean(a.item.open)))
      || (Number(Boolean(b.item.grooming)) - Number(Boolean(a.item.grooming)))
      || (a.index - b.index));
}

export function activeSessionSet(status) {
  const active = new Set();
  for (const slope of status?.slopes || []) {
    if (!slope.sessions) continue;
    for (const key of SLOPE_SESSIONS) {
      if (slope.sessions[key]) active.add(key);
    }
  }
  return active;
}

export function currentOperatingPhase(status, now = new Date()) {
  const hours = status?.hours;
  const slopes = status?.slopes || [];
  if (!hours || !slopes.length) return null;
  const anyOpen = slopes.some(slope => slope.open);
  const anyGroomingFlag = slopes.some(slope => slope.grooming);
  if (!anyOpen && !anyGroomingFlag) return null;
  const activeSessions = activeSessionSet(status);
  const minutes = kstMinutesOfDay(now);

  if (hours.grooming && isTimeInRange(minutes, hours.grooming)
    && (activeSessions.has('night') || activeSessions.has('late') || anyGroomingFlag)) {
    return { kind: 'grooming', slot: 'grooming', range: hours.grooming };
  }
  for (const key of SLOPE_SESSIONS) {
    if (!hours[key] || !isTimeInRange(minutes, hours[key])) continue;
    if (activeSessions.has(key) || (key === 'day' && activeSessions.size === 0 && anyOpen)) {
      return { kind: 'open', slot: key, range: hours[key] };
    }
  }
  return null;
}

export function scheduleSlots(status, now = new Date()) {
  const hours = status?.hours;
  if (!hours) return [];
  const activeSessions = activeSessionSet(status);
  const phase = currentOperatingPhase(status, now);
  const dawnRange = parseTimeRange(hours.dawn);
  // Elysian's "dawn" (00:00~03:00) follows late-night skiing, whereas Muju's (07:00~09:00) precedes daytime.
  const order = dawnRange && dawnRange.start < 4 * 60
    ? ['day', 'grooming', 'night', 'late', 'dawn']
    : HOUR_SLOTS;
  return order.filter(key => Boolean(hours[key])).map(key => ({
    key,
    range: hours[key],
    grooming: key === 'grooming',
    hasOpen: key === 'grooming'
      ? (activeSessions.has('night') || activeSessions.has('late') || (status?.slopes || []).some(slope => slope.grooming))
      : activeSessions.has(key),
    active: phase?.slot === key,
  }));
}

export function itemDisplayName(item) {
  return item.group && !item.name.includes(item.group) ? `${item.group} ${item.name}` : item.name;
}
