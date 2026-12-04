// Muju's CDN rejects stream URLs once their roughly nine-hour token expires, and the catalog
// scraper does not run often enough to keep them fresh. The relay fetches each camera's token
// from the official popup page instead and ignores the token the viewer sent.
const HOST = 'muju.cache.cdn.cloudn.co.kr';
const CAMERA = /^\/mujuresort\/_definst_\/cam(\d{2})\.stream\//;
const USER_AGENT = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Safari/537.36';

export class MujuTokens {
  constructor({ fetchImpl = fetch, refreshMs = 10 * 60 * 1000, retryMs = 60 * 1000 } = {}) {
    Object.assign(this, { fetchImpl, refreshMs, retryMs });
    this.tokens = new Map();
  }

  camera(url) {
    return url.hostname === HOST ? CAMERA.exec(url.pathname)?.[1] : undefined;
  }

  key(url) {
    if (!this.camera(url)) return url.href;
    const unsigned = new URL(url);
    unsigned.searchParams.delete('e');
    unsigned.searchParams.delete('h');
    return unsigned.href;
  }

  async sign(url) {
    const camera = this.camera(url);
    if (!camera) return url;
    const token = await this.token(camera);
    if (!token) return url;
    const signed = new URL(url);
    signed.searchParams.set('e', token.e);
    signed.searchParams.set('h', token.h);
    return signed;
  }

  token(camera) {
    const cached = this.tokens.get(camera);
    if (cached?.pending) return cached.pending;
    if (cached && cached.refreshAt > Date.now()) return Promise.resolve(cached.value);
    const pending = this.fetchToken(camera).then(
      value => {
        this.tokens.set(camera, { value, refreshAt: Number(value.e) * 1000 - this.refreshMs });
        return value;
      },
      () => {
        const value = cached?.value && Number(cached.value.e) * 1000 > Date.now() ? cached.value : null;
        this.tokens.set(camera, { value, refreshAt: Date.now() + this.retryMs });
        return value;
      });
    this.tokens.set(camera, { ...cached, pending });
    return pending;
  }

  async fetchToken(camera) {
    const response = await this.fetchImpl(`http://www.mdysresort.com/guide/webcam_popup_jh.asp?cam_num=${camera}`, {
      signal: AbortSignal.timeout(10000), headers: { 'User-Agent': USER_AGENT } });
    if (!response.ok) throw new Error(`Token page status ${response.status}`);
    const html = await response.text();
    const match = new RegExp(`cam${camera}\\.stream/playlist\\.m3u8\\?e=(\\d+)&(?:amp;)?h=([0-9a-f]{32})`).exec(html);
    if (!match) throw new Error('Token not found');
    return { e: match[1], h: match[2] };
  }
}
