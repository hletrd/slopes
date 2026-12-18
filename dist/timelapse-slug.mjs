// Timelapse frames are stored per camera under a slug made from the resort id and the camera's catalog name, so a
// camera keeps its frames when the scraper reorders the catalog. Shared by the relay, main.js and vinext.
// The slug is the 32-bit FNV-1a hash of "<resortId>/<name>" (UTF-8, name in NFC with whitespace collapsed), in hex.
export function cameraSlug(resortId, name) {
  const text = `${resortId}/${String(name).normalize('NFC').trim().replace(/\s+/g, ' ')}`;
  let hash = 0x811c9dc5;
  for (const byte of new TextEncoder().encode(text)) hash = Math.imul(hash ^ byte, 0x01000193) >>> 0;
  return hash.toString(16).padStart(8, '0');
}

// Where the timelapse of a camera lives, relative to the site root (or ski.atik.kr from GitHub Pages).
export function timelapsePath(resortId, name) {
  return `/timelapse/${resortId}/${cameraSlug(resortId, name)}/`;
}
