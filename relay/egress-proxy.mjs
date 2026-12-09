// Fetches one resort's HLS files for the relay from another network. High1 blocked the relay's address and sends it
// only about 70 KB/s per connection, while a home line gets about 560 KB/s. It runs on Mac mini #3 and listens on
// its Tailscale address only; it serves GET requests for live playlists and segments and nothing else.
import { createServer } from 'node:http';
import { Readable } from 'node:stream';
import { pathToFileURL } from 'node:url';

const STREAM_PATH = /^\/live\/_definst_\/[\w-]+\.stream\/[\w-]+\.(?:m3u8|ts)$/;
const PASSED_HEADERS = ['content-type', 'content-length', 'cache-control'];

export function createEgressProxy({ target, fetchImpl = fetch, timeoutMs = 30000 }) {
  return createServer(async (request, response) => {
    const url = new URL(request.url, 'http://proxy');
    if (request.method !== 'GET' || !STREAM_PATH.test(url.pathname) || url.search) {
      response.writeHead(404).end();
      return;
    }
    try {
      const upstream = await fetchImpl(new URL(url.pathname, target), { redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
      const headers = Object.fromEntries(PASSED_HEADERS.filter(name => upstream.headers.has(name))
        .map(name => [name, upstream.headers.get(name)]));
      response.writeHead(upstream.status, headers);
      if (!upstream.body) { response.end(); return; }
      const body = Readable.fromWeb(upstream.body);
      body.on('error', () => response.destroy());
      response.on('close', () => body.destroy());
      body.pipe(response);
    } catch (_) {
      if (!response.headersSent) response.writeHead(502);
      response.end();
    }
  });
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [host, port] = (process.env.PROXY_LISTEN || '127.0.0.1:8791').split(':');
  const target = process.env.PROXY_TARGET || 'http://59.30.12.195:1935';
  createEgressProxy({ target }).listen(Number(port), host, () => console.log(`Egress proxy on ${host}:${port} for ${target}`));
}
