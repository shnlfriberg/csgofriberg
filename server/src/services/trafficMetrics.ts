import type { RequestHandler, Response } from 'express';
import type { Server } from 'socket.io';
import { isGameId, type GameId } from '@friberg/shared-core';

const startedAt = new Date().toISOString();
const bounds = [5, 10, 25, 50, 100, 250, 500, 1000, 5000, Infinity];
type Timing = { requests: number; totalMs: number; maxMs: number; histogram: number[] };
type HttpMetric = Timing & { errors: number; serverErrors: number; bodyBytes: number };
const http = new Map<string, HttpMetric>();
const events = new Map<string, number>();
const acknowledgements = new Map<string, Timing>();
const matches = new Map<GameId, Timing>();
const waitBounds = [100, 500, 1000, 2500, 5000, 10000, 20000, 30000, 60000, 120000, 300000, Infinity];
const timing = (limits: number[]): Timing => ({ requests: 0, totalMs: 0, maxMs: 0, histogram: limits.map(() => 0) });

function observe(item: Timing, limits: number[], ms: number) {
  item.requests++;
  item.totalMs += ms;
  item.maxMs = Math.max(item.maxMs, ms);
  item.histogram[limits.findIndex(limit => ms <= limit)]++;
}

export function recordMatchWait(game: GameId, queuedAt: number | undefined) {
  if (!isGameId(game) || !queuedAt || !Number.isFinite(queuedAt) || queuedAt < 0) return;
  const item = matches.get(game) ?? timing(waitBounds);
  observe(item, waitBounds, Math.max(0, Date.now() - queuedAt));
  matches.set(game, item);
}

function boundedName(name: unknown) {
  return typeof name === 'string' && /^[a-zA-Z0-9:._-]{1,80}$/.test(name) ? name : 'unknown';
}
const wire = { connections: 0, active: 0, receivedBytes: 0, sentBytes: 0, enginePacketsIn: 0, enginePacketsOut: 0 };
const eventCount = (direction: string, name: string) => {
  const key = `${direction}:${boundedName(name)}`;
  const bounded = events.has(key) || events.size < 256 ? key : `${direction}:other`;
  events.set(bounded, (events.get(bounded) ?? 0) + 1);
};

/** Counts body writes without retaining or serialising response content. */
export const recordHttpTraffic: RequestHandler = (req, res, next) => {
  const start = performance.now();
  let bytes = 0;
  const size = (chunk: unknown, encoding?: unknown) => {
    if (typeof chunk === 'string') return Buffer.byteLength(chunk, typeof encoding === 'string' ? encoding as BufferEncoding : 'utf8');
    return Buffer.isBuffer(chunk) || chunk instanceof Uint8Array ? chunk.byteLength : 0;
  };
  const write = res.write, end = res.end;
  res.write = function (this: Response, chunk: unknown, ...args: any[]) { bytes += size(chunk, args[0]); return (write as any).call(this, chunk, ...args); } as typeof res.write;
  res.end = function (this: Response, chunk?: unknown, ...args: any[]) { bytes += size(chunk, args[0]); return (end as any).call(this, chunk, ...args); } as typeof res.end;
  let recorded = false;
  const finish = () => {
    if (recorded) return; recorded = true;
    const path = typeof req.route?.path === 'string' && /^[/a-z0-9_-]*$/i.test(req.baseUrl)
      ? `${req.baseUrl.toLowerCase()}${req.route.path}` : null;
    const family = req.originalUrl.startsWith('/location-assets/') ? 'images'
      : req.originalUrl.startsWith('/api/') ? 'api' : 'static';
    let key = `${req.method} ${family === 'api' ? path ?? '/api/<unmatched>' : family}`;
    if (!http.has(key) && http.size >= 255) key = 'OTHER other';
    const item = http.get(key) ?? { ...timing(bounds), errors: 0, serverErrors: 0, bodyBytes: 0 };
    observe(item, bounds, performance.now() - start);
    item.errors += Number(res.statusCode >= 400 || !res.writableFinished);
    item.serverErrors += Number(res.statusCode >= 500);
    item.bodyBytes += bytes;
    http.set(key, item);
  };
  res.once('finish', finish); res.once('close', finish);
  next();
};

/** Plain Node TCP counters include framing/ACKs and every receiving connection. */
export function recordSocketTraffic(io: Server): () => void {
  const sample = new Set<() => void>();
  io.engine.on('connection', connection => {
    const tcp = connection.request.socket;
    if (!tcp || tcp.destroyed) return;
    let read = 0, written = 0, closed = false;
    const flush = () => {
      wire.receivedBytes += Math.max(0, tcp.bytesRead - read);
      wire.sentBytes += Math.max(0, tcp.bytesWritten - written);
      read = tcp.bytesRead; written = tcp.bytesWritten;
    };
    const cleanup = () => {
      if (closed) return;
      closed = true;
      connection.off('close', cleanup);
      tcp.off('close', cleanup);
      flush();
      sample.delete(flush);
      wire.active--;
    };
    sample.add(flush); wire.connections++; wire.active++;
    connection.on('packet', () => { wire.enginePacketsIn++; });
    connection.on('packetCreate', () => { wire.enginePacketsOut++; });
    connection.once('close', cleanup);
    tcp.once('close', cleanup);
  });
  io.on('connection', socket => {
    socket.use((packet, next) => {
      const name = typeof packet[0] === 'string' && socket.listenerCount(packet[0]) ? boundedName(packet[0]) : 'unknown';
      eventCount('in', name);
      const ack = packet.at(-1);
      if (typeof ack === 'function') {
        const started = performance.now();
        let recorded = false;
        packet[packet.length - 1] = (...args: unknown[]) => {
          if (!recorded) {
            recorded = true;
            const key = acknowledgements.has(name) || acknowledgements.size < 255 ? name : 'other';
            const item = acknowledgements.get(key) ?? timing(bounds);
            observe(item, bounds, performance.now() - started);
            acknowledgements.set(key, item);
          }
          return ack(...args);
        };
      }
      next();
    });
    socket.onAnyOutgoing((name: string) => eventCount('out', name));
  });
  const timer = setInterval(() => { for (const flush of sample) flush(); }, 5000);
  timer.unref();
  return () => { clearInterval(timer); for (const flush of sample) flush(); };
}

export function trafficMetrics() {
  return { scope: 'current-process', pid: process.pid, startedAt, sampledAt: new Date().toISOString(),
    http: { byteScope: 'response-body writes at Node; excludes HTTP headers and proxy compression',
      latencyBucketUpperMs: bounds.map(value => Number.isFinite(value) ? value : '+Inf'), routes: Object.fromEntries(http) },
    websocket: { byteScope: 'Node TCP including handshake/framing/ACKs; excludes proxy TLS, IP headers and retransmissions',
      ...wire, events: Object.fromEntries(events), acknowledgements: Object.fromEntries(acknowledgements) },
    matchmaking: { latencyBucketUpperMs: waitBounds.map(value => Number.isFinite(value) ? value : '+Inf'), games: Object.fromEntries(matches) } };
}
