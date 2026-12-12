// Stand-alone weather map page (weather-map.html).
import { LAYERS, mountWeatherMap } from './weather-map.mjs';

const { i18n } = window;
const read = key => { try { return localStorage.getItem(key); } catch { return null; } };
let dark = true;
try { dark = JSON.parse(read('webcamSettings') || '{}').darkMode !== false; } catch { /* Keep the dark default. */ }
document.body.classList.toggle('light-mode', !dark);

if ('serviceWorker' in navigator && !['localhost', '127.0.0.1'].includes(location.hostname)) {
  navigator.serviceWorker.register('./service-worker.js').catch(error => console.error('Service Worker registration failed:', error));
}

const [, resorts] = await Promise.all([
  i18n.init(),
  fetch('links.json').then(response => (response.ok ? response.json() : [])).catch(() => []),
]);
document.title = `${i18n.t('weatherMap.title')} - Slopes cam`;
const params = new URLSearchParams(location.search);
const layer = LAYERS[params.get('layer')] ? params.get('layer') : 'tmp';
mountWeatherMap(document.getElementById('weatherMap'), {
  t: i18n.t,
  lang: i18n.getLanguage(),
  resorts,
  resortName: resort => i18n.getResortName(resort.id, resort.name),
  layer,
  // The address keeps the chosen layer, so a reload or a shared link opens the same one.
  onLayer: key => history.replaceState(null, '', `?layer=${key}`),
});
