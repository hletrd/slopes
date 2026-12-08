// Stand-alone slope map page (slope-map.html), installable to the home screen apart from the main site.
import { BOOKMARKS_CHANGED, resortBookmarks } from './resort-bookmarks.mjs';
import { mountSlopeMap } from './slope-map.mjs';
import { slopeMapText } from './slope-map-text.mjs';
import { isStatusVisible } from './slope-status.mjs';

const { i18n } = window;
const LAST_RESORT = 'slopeMapResort';
const STATUS_INTERVAL = 10 * 60 * 1000;
const select = document.getElementById('resortSelect');
const mount = document.getElementById('mapMount');
const read = key => { try { return localStorage.getItem(key); } catch { return null; } };
const json = async (url, fallback) => {
  try {
    const response = await fetch(url);
    return response.ok ? await response.json() : fallback;
  } catch { return fallback; }
};

let dark = true;
try { dark = JSON.parse(read('webcamSettings') || '{}').darkMode !== false; } catch { /* Keep the dark default. */ }
document.body.classList.toggle('light-mode', !dark);

// --- install button ---------------------------------------------------------------------------------------
// Listeners go first: Chrome may offer the install prompt while the map data still loads.
const installButton = document.getElementById('installButton');
const modal = document.getElementById('installationModal');
const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const standalone = matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
let prompt = null;
document.getElementById(isIOS ? 'androidInstructions' : 'iOSInstructions').style.display = 'none';
// Inside the installed main site there is no share menu, so the button opens Safari, where the map can be added.
const inMainApp = standalone && isIOS && document.referrer.startsWith(location.origin) && !document.referrer.includes('slope-map.html');
installButton.hidden = (standalone && !inMainApp) || !(isIOS || /Android/.test(navigator.userAgent));
document.getElementById('backLink').hidden = standalone && !inMainApp;
addEventListener('beforeinstallprompt', event => {
  event.preventDefault();
  prompt = event;
  installButton.hidden = false;
});
addEventListener('appinstalled', () => { installButton.hidden = true; });
installButton.addEventListener('click', () => {
  if (prompt) { prompt.prompt(); prompt = null; return; }
  if (inMainApp) { location.href = `x-safari-${location.href}`; return; }
  modal.style.display = 'block';
  modal.offsetHeight;   // Lets the browser place the sheet below the screen first, so it slides in.
  modal.classList.add('active');
});
document.getElementById('closeModal').addEventListener('click', () => {
  modal.classList.remove('active');
  setTimeout(() => { modal.style.display = 'none'; }, 400);
});

if ('serviceWorker' in navigator && !['localhost', '127.0.0.1'].includes(location.hostname)) {
  navigator.serviceWorker.register('./service-worker.js').catch(error => console.error('Service Worker registration failed:', error));
}

// --- map --------------------------------------------------------------------------------------------------

const [, resorts, index, aliases, firstStatus] = await Promise.all([
  i18n.init(), json('links.json', []), json('maps/index.json', {}), json('maps/aliases.json', {}), json('slope-status.json', null),
]);
let statuses = firstStatus;
const t = i18n.t;
const statusOf = id => {
  const status = statuses?.resorts?.[id];
  return isStatusVisible(status) ? status : undefined;
};

const mapped = resorts.filter(resort => index[resort.id]);
const groups = [
  ['', mapped.filter(resort => !resort.closed && !resort.is_north_korea)],
  [t('nav.closedResorts'), mapped.filter(resort => resort.closed)],
  [t('nav.northKorea'), mapped.filter(resort => resort.is_north_korea)],
];
function fillSelect() {
  const chosen = select.value;
  const bookmarked = resortBookmarks().map(id => mapped.find(resort => resort.id === id)).filter(Boolean);
  // A bookmarked resort moves to the top of the list instead of appearing twice.
  const lists = [[t('bookmarks.resorts'), bookmarked], ...groups.map(([label, items]) => [label, items.filter(resort => !bookmarked.includes(resort))])];
  select.replaceChildren();
  for (const [label, items] of lists) {
    if (!items.length) continue;
    const options = items.map(resort => new Option(i18n.getResortName(resort.id, resort.name), resort.id));
    if (!label) { select.append(...options); continue; }
    const group = document.createElement('optgroup');
    group.label = label;
    group.append(...options);
    select.append(group);
  }
  if (chosen) select.value = chosen;
}
fillSelect();
addEventListener(BOOKMARKS_CHANGED, fillSelect);

let current = null;
function message(key) {
  const node = document.createElement('div');
  node.className = 'slope-map-message';
  node.textContent = t(key);
  mount.replaceChildren(node);
}

async function show(id) {
  current?.controller.abort();
  const entry = { id, controller: new AbortController(), view: null };
  current = entry;
  select.value = id;
  const title = select.selectedOptions[0].text;
  document.title = `${title} - ${t('slopeMap.title')}`;
  document.querySelector('meta[name="apple-mobile-web-app-title"]').content = i18n.getLanguage() === 'ko' ? index[id].short || title : title;
  document.getElementById('backLink').href = `./#${id}`;
  history.replaceState(null, '', `?resort=${id}`);
  try { localStorage.setItem(LAST_RESORT, id); } catch { /* Storage can be unavailable. */ }
  message('slopeMap.loading');
  try {
    entry.view = await mountSlopeMap(mount, {
      id, title, status: statusOf(id), aliases: aliases[id] || {}, language: i18n.getLanguage(), dark,
      signal: entry.controller.signal, text: slopeMapText(t),
    });
  } catch (error) {
    console.warn('Slope map failed:', error);
    if (current === entry) message('slopeMap.failed');
  }
}

async function refreshStatus() {
  if (document.hidden) return;
  statuses = await json(`slope-status.json?v=${Date.now()}`, statuses);
  if (current) await current.view?.update(statusOf(current.id));
}

if (mapped.length) {
  const wanted = [new URLSearchParams(location.search).get('resort'), read(LAST_RESORT)].find(id => mapped.some(resort => resort.id === id));
  // A browser tab reloads, so that adding the page to the home screen picks up the chosen resort's name and icon.
  select.addEventListener('change', () => {
    if (standalone) show(select.value); else location.search = `?resort=${select.value}`;
  });
  setInterval(refreshStatus, STATUS_INTERVAL);
  document.addEventListener('visibilitychange', refreshStatus);
  await show(wanted || groups.flatMap(([, items]) => items)[0].id);
} else message('slopeMap.failed');
