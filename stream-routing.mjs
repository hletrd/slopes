// Origins with a valid HTTPS certificate and CORS on playlists and segments play directly from the source,
// resort-operated or CDN alike. Only HTTP-only hosts and hosts whose certificate does not match go through the relay.
const EXTERNAL_HOSTS = new Set([
  'konjiam.live.cdn.cloudn.co.kr', 'muju.cache.cdn.cloudn.co.kr',
  'cctv-oak9.ktcdn.co.kr', 'live.wellihillipark.com', 'live.yongpyong.co.kr',
  'streaming.phoenixhnr.co.kr',
  'ant.livecity.co.kr', 'sn.rtsp.me',
  ...Array.from({ length: 8 }, (_, index) => `webcam0${index + 1}.elysian.co.kr`),
]);

export function isDirectStream(url) {
  return url.protocol === 'https:' && EXTERNAL_HOSTS.has(url.hostname);
}

export function relayVideoUrl(value, hostname = globalThis.location?.hostname || '') {
  if (!/\.m3u8(?:\?|$)/i.test(value)) return value;
  const raw = value.replace(/^(?:https?:\/\/[^/]+)?\/(?:stream_proxy|relay\/hls)\/(https?)\//, '$1://');
  const source = new URL(raw);
  if (isDirectStream(source)) return source.href;
  const base = hostname === 'hletrd.github.io' ? 'https://ski.atik.kr' : '';
  return `${base}/relay/hls/${source.protocol.slice(0, -1)}/${source.host}${source.pathname}${source.search}`;
}

// Still cameras serve JPEG over plain HTTP; the relay fetches them once for all viewers.
export function relayImageUrl(value, hostname = globalThis.location?.hostname || '') {
  const source = new URL(value);
  if (source.protocol !== 'http:') return source.href;
  const base = hostname === 'hletrd.github.io' ? 'https://ski.atik.kr' : '';
  return `${base}/relay/image/http/${source.host}${source.pathname}${source.search}`;
}
