// HTTP client for resort servers. Connections are kept alive between a camera's requests, so each camera holds one
// connection, and new connections to a host are paced: High1's firewall blocked the relay after bursts of them.
import { Agent, buildConnector, fetch } from 'undici';

const CONNECT_BURST = 4;          // New connections a host may get at once...
const CONNECT_INTERVAL = 250;     // ...then one per this many milliseconds.
const KEEP_ALIVE = 30000;         // Longer than the slowest camera's 10 s segments, so its connection stays open.

// Returns how long a new connection must wait (generic cell rate algorithm, one schedule per host).
export function connectionPacer({ burst = CONNECT_BURST, intervalMs = CONNECT_INTERVAL, now = Date.now } = {}) {
  const schedule = new Map();
  return host => {
    const time = now();
    const at = Math.max(schedule.get(host) ?? time, time);
    schedule.set(host, at + intervalMs);
    return Math.max(0, at - time - (burst - 1) * intervalMs);
  };
}

export function createUpstream({ pace = connectionPacer(), connect = buildConnector({}) } = {}) {
  const connections = new Map();
  const dispatcher = new Agent({
    keepAliveTimeout: KEEP_ALIVE,
    keepAliveMaxTimeout: KEEP_ALIVE * 2,
    connect(options, callback) {
      const host = `${options.hostname}:${options.port || (options.protocol === 'https:' ? 443 : 80)}`;
      setTimeout(() => {
        connections.set(host, (connections.get(host) || 0) + 1);
        connect(options, callback);
      }, pace(host));
    },
  });
  return {
    fetch: (url, options = {}) => fetch(url, { ...options, dispatcher }),
    // New connections opened per host since start, for /healthz.
    get connections() { return Object.fromEntries(connections); },
    close: () => dispatcher.close(),
  };
}
