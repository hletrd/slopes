// Copies the files vinext shares with the main site into public/ before dev and build.
// Checked-in copies drifted for months (stylesheet, Vivaldi player, translations, catalog), so the site is the only source.
import { copyFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const SHARED = ['main.css', 'links.json', 'vivaldi.html', 'vivaldi.js', 'vivaldi-player.js', 'lang/ko.json', 'lang/en.json'];
const root = fileURLToPath(new URL('../../', import.meta.url));
const target = fileURLToPath(new URL('../public/', import.meta.url));
for (const file of SHARED) {
  mkdirSync(dirname(target + file), { recursive: true });
  copyFileSync(root + file, target + file);
}
console.log(`synced ${SHARED.length} shared files into public/`);
