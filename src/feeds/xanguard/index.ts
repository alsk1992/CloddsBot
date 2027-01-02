/**
 * Xanguard Feed - Real-time Twitter/X WebSocket event stream and REST lookups
 *
 * Connects to Xanguard's B2B WebSocket endpoint (wss://api.xanguard.tech/v1/dt/realtime/ws)
 * to deliver low-latency tweets, deleted posts, image OCR text/contract addresses,
 * follow changes, and profile updates as normalized NewsItem events.
 *
 * Docs: https://docs.xanguard.tech/b2b/
 */

import { EventEmitter } from 'eventemitter3';
import WebSocket from 'ws';
import type { NewsItem } from '../../types';
import { logger } from '../../utils/logger';

export const DEFAULT_XANGUARD_BASE_URL = 'https://api.xanguard.tech';
export const DEFAULT_XANGUARD_WS_URL = 'wss://api.xanguard.tech/v1/dt/realtime/ws';

const FATAL_DISCONNECT_CODES = new Set([
  'key_missing',
  'key_malformed',
  'key_unknown',
  'key_expired',
  'key_deactivated',
  'login_invalid',
  'subscription_expired',
]);

const RETRY_AFTER_DISCONNECT_CODES = new Set([
  'key_blocked',
  'ip_blocked',
  'too_many_connections',
]);

const FOLLOW_EVENTS = new Set([
  'twitter.following.new',
  'twitter.following.removed',
  'twitter.follower.new',
]);

const MARKET_KEYWORDS = [
  'trump', 'biden', 'election', 'campaign', 'candidate', 'congress', 'senate',
  'fed', 'federal reserve', 'rate cut', 'rate hike', 'inflation', 'cpi', 'fomc',
  'powell', 'tariff', 'sec', 'etf', 'bitcoin', 'btc', 'ethereum', 'eth', 'solana',
  'sol', 'crypto', 'polymarket', 'kalshi', 'hyperliquid', 'listing', 'hack',
  'exploit', 'airdrop', 'token', 'launch',
];

export interface XanguardWebSocketLike {
  readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  on?(event: string, listener: (...args: unknown[]) => void): void;
  addEventListener?(event: string, listener: (...args: unknown[]) => void): void;
}

export type XanguardWebSocketFactory = (url: string) => XanguardWebSocketLike;

export interface XanguardConfig {
  /** B2B API key (defaults to process.env.XANGUARD_API_KEY) */
  apiKey?: string;
  /** REST base URL (default: https://api.xanguard.tech) */
  baseUrl?: string;
  /** WebSocket endpoint (default: wss://api.xanguard.tech/v1/dt/realtime/ws) */
  wsUrl?: string;
  /** Optional replay cursor (must start with 'evt_') */
  sinceId?: string;
  /** Optional replay timestamp (Unix seconds) */
  sinceTime?: number;
  /** Restrict stream to posts containing contract addresses */
  onlyCA?: boolean;
  /** Restrict stream to posts containing $tickers */
  onlyTicker?: boolean;
  /** Optional event type filter */
  types?: string[];
  /** Optional category filter */
  categories?: string[];
  /** Maximum cached NewsItem entries (default: 500) */
  maxCacheSize?: number;
  /** Maximum deduplication keys tracked in memory (default: 10000) */
  dedupeMax?: number;
  /** Initial reconnect delay in ms (default: 1000) */
  reconnectDelayMs?: number;
  /** Maximum reconnect backoff in ms (default: 30000) */
  maxReconnectDelayMs?: number;
  /** REST request timeout in ms (default: 10000) */
  requestTimeoutMs?: number;
  /** Custom WebSocket constructor/factory for testing */
  webSocketFactory?: XanguardWebSocketFactory;
}

export interface XanguardEvent {
  event: string;
  event_id?: string;
  timestamp?: string | number;
  data?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface XanguardDisconnectVerdict {
  action: 'fatal' | 'retry_after' | 'reconnect';
  code: string;
  message: string;
  retryAfterMs: number | null;
}

export interface XanguardFeed extends EventEmitter {
  start(): Promise<void>;
  stop(): void;
  isConnected(): boolean;
  getLastCursor(): string | undefined;
  getRecentNews(limit?: number): NewsItem[];
  searchNews(query: string): NewsItem[];
  getNewsForMarket(marketQuestion: string): NewsItem[];
  listTargets(): Promise<unknown>;
  addTarget(handle: string, clientRef?: string): Promise<unknown>;
  removeTarget(handle: string): Promise<unknown>;
  lookupProfile(handle: string): Promise<unknown>;
  getTweet(tweetId: string): Promise<unknown>;
}

/**
 * Validate native WebSocket replay cursor format.
 * Native /v1/dt/realtime/ws LOGIN.d.since_id must start with 'evt_'.
 */
export function assertXanguardCursor(sinceId?: string): void {
  if (sinceId !== undefined && !sinceId.startsWith('evt_')) {
    throw new Error(
      "Xanguard native WebSocket sinceId must start with 'evt_' (for example 'evt_1900000000000000001')."
    );
  }
}

/**
 * Advance the replay cursor only for new post events carrying an evt_ event_id.
 */
export function shouldAdvanceXanguardCursor(evt: XanguardEvent): boolean {
  return (
    evt.event === 'twitter.post.new' &&
    typeof evt.event_id === 'string' &&
    evt.event_id.startsWith('evt_')
  );
}

/**
 * Compute stable deduplication key matching Xanguard SDK semantics.
 */
export function computeXanguardDedupeKey(evt: XanguardEvent): string | null {
  const data = evt.data && typeof evt.data === 'object' ? evt.data : {};
  if (FOLLOW_EVENTS.has(evt.event)) {
    return `${evt.event_id ?? ''}:${String(data.id ?? '')}`;
  }
  if (evt.event === 'twitter.tweet.deleted') {
    const tweetId = data.tweet_id;
    if (tweetId === null || tweetId === undefined || String(tweetId).trim() === '') {
      return null;
    }
    return `${evt.event_id ?? ''}:${String(tweetId)}`;
  }
  return evt.event_id ?? null;
}

/**
 * Classify server op:3 DISCONNECT payloads into fatal, retry_after, or reconnect.
 */
export function classifyXanguardDisconnect(payload: unknown): XanguardDisconnectVerdict {
  const d = payload && typeof payload === 'object' ? (payload as Record<string, unknown>) : {};
  const code = typeof d.code === 'string' ? d.code.trim() : '';
  const message = String(d.message ?? d.reason ?? 'Server disconnect');

  if (FATAL_DISCONNECT_CODES.has(code)) {
    return { action: 'fatal', code, message, retryAfterMs: null };
  }
  if (RETRY_AFTER_DISCONNECT_CODES.has(code)) {
    const raw = Number(d.retry_after);
    const secs = Number.isFinite(raw) && raw > 0 ? raw : 60;
    return {
      action: 'retry_after',
      code,
      message,
      retryAfterMs: Math.max(1, secs) * 1000,
    };
  }
  return {
    action: 'reconnect',
    code: code || 'unknown',
    message,
    retryAfterMs: null,
  };
}

function findRelevantMarkets(text: string): string[] {
  const lower = text.toLowerCase();
  const matches: string[] = [];
  for (const kw of MARKET_KEYWORDS) {
    if (lower.includes(kw)) {
      matches.push(kw);
    }
  }
  return [...new Set(matches)];
}

function extractString(obj: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === 'string' && val.trim().length > 0) {
      return val.trim();
    }
  }
  return undefined;
}

/**
 * Normalize a Xanguard WebSocket event into a Clodds NewsItem when applicable.
 */
export function normalizeXanguardEventToNewsItem(evt: XanguardEvent): NewsItem | null {
  const data = evt.data && typeof evt.data === 'object' ? evt.data : {};
  const authorObj =
    data.author && typeof data.author === 'object'
      ? (data.author as Record<string, unknown>)
      : undefined;

  const author =
    extractString(data, 'author_handle', 'handle', 'username', 'screen_name') ??
    (authorObj ? extractString(authorObj, 'username', 'handle', 'screen_name') : undefined);

  const tweetId = extractString(data, 'tweet_id', 'id');
  const baseText =
    extractString(data, 'text', 'full_text', 'content', 'summary') ??
    (evt.event === 'twitter.tweet.deleted' ? '[Deleted tweet]' : undefined);

  const ocrText = extractString(data, 'ocr_text');
  const rawAddresses = Array.isArray(data.contract_addresses)
    ? data.contract_addresses.filter((v): v is string => typeof v === 'string' && v.length > 0)
    : [];

  if (!baseText && !ocrText && rawAddresses.length === 0) {
    return null;
  }

  const contentParts: string[] = [];
  if (baseText) contentParts.push(baseText);
  if (ocrText) contentParts.push(`[OCR] ${ocrText}`);
  if (rawAddresses.length > 0) contentParts.push(`[CA] ${rawAddresses.join(', ')}`);
  const fullContent = contentParts.join('\n');

  const explicitUrl = extractString(data, 'url', 'tweet_url');
  const url =
    explicitUrl ??
    (author && tweetId
      ? `https://x.com/${author.replace(/^@/, '')}/status/${tweetId}`
      : author
        ? `https://x.com/${author.replace(/^@/, '')}`
        : 'https://x.com');

  const rawTs = data.created_at ?? data.received_at ?? evt.timestamp;
  const parsedDate =
    typeof rawTs === 'number'
      ? new Date(rawTs > 1e12 ? rawTs : rawTs * 1000)
      : typeof rawTs === 'string' && rawTs.length > 0
        ? new Date(rawTs)
        : new Date();
  const publishedAt = Number.isNaN(parsedDate.getTime()) ? new Date() : parsedDate;

  const cleanAuthor = author?.replace(/^@/, '');
  const id = evt.event_id ?? (tweetId ? `xanguard-${tweetId}` : `xanguard-${Date.now()}`);

  return {
    id,
    source: cleanAuthor ? `Xanguard @${cleanAuthor}` : 'Xanguard',
    sourceType: 'twitter',
    author: cleanAuthor,
    title: (baseText ?? fullContent).slice(0, 280),
    content: fullContent,
    url,
    publishedAt,
    relevantMarkets: findRelevantMarkets(fullContent),
  };
}

function attachWsListener(
  ws: XanguardWebSocketLike,
  event: string,
  handler: (...args: unknown[]) => void
): void {
  if (typeof ws.on === 'function') {
    ws.on(event, handler);
  } else if (typeof ws.addEventListener === 'function') {
    ws.addEventListener(event, handler);
  }
}

export async function createXanguardFeed(config: XanguardConfig = {}): Promise<XanguardFeed> {
  assertXanguardCursor(config.sinceId);

  const emitter = new EventEmitter() as XanguardFeed;
  const apiKey = config.apiKey ?? process.env.XANGUARD_API_KEY ?? '';
  const baseUrl = (config.baseUrl ?? process.env.XANGUARD_BASE_URL ?? DEFAULT_XANGUARD_BASE_URL).replace(/\/$/, '');
  const wsUrl = config.wsUrl ?? process.env.XANGUARD_WS_URL ?? DEFAULT_XANGUARD_WS_URL;
  const maxCacheSize = Math.max(10, config.maxCacheSize ?? 500);
  const dedupeMax = Math.max(100, config.dedupeMax ?? 10000);
  const initialReconnectMs = Math.max(100, config.reconnectDelayMs ?? 1000);
  const maxReconnectMs = Math.max(initialReconnectMs, config.maxReconnectDelayMs ?? 30000);
  const requestTimeoutMs = Math.max(1000, config.requestTimeoutMs ?? 10000);
  const wsFactory: XanguardWebSocketFactory =
    config.webSocketFactory ?? ((url: string) => new WebSocket(url));

  const newsCache: NewsItem[] = [];
  const seenKeys = new Set<string>();

  let ws: XanguardWebSocketLike | null = null;
  let hbTimer: NodeJS.Timeout | null = null;
  let reconnectTimer: NodeJS.Timeout | null = null;
  let lastEventId: string | undefined = config.sinceId;
  let backoffMs = initialReconnectMs;
  let connected = false;
  let stopping = false;

  function stopHeartbeat(): void {
    if (hbTimer) {
      clearInterval(hbTimer);
      hbTimer = null;
    }
  }

  function rememberKey(key: string): boolean {
    if (seenKeys.has(key)) return false;
    seenKeys.add(key);
    if (seenKeys.size > dedupeMax) {
      const oldest = seenKeys.values().next().value;
      if (oldest !== undefined) seenKeys.delete(oldest);
    }
    return true;
  }

  function scheduleReconnect(overrideMs?: number | null): void {
    if (stopping) return;
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    let delay: number;
    if (overrideMs !== undefined && overrideMs !== null) {
      delay = overrideMs;
    } else {
      delay = backoffMs + Math.floor(Math.random() * 500);
      backoffMs = Math.min(backoffMs * 2, maxReconnectMs);
    }
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      connect();
    }, delay);
  }

  function sendJson(socket: XanguardWebSocketLike, payload: unknown): void {
    if (socket.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify(payload));
    }
  }

  function connect(): void {
    if (stopping) return;
    if (!apiKey) {
      const err = new Error('XANGUARD_API_KEY is required to start the Xanguard feed');
      logger.warn(err.message);
      emitter.emit('error', err);
      return;
    }

    const socket = wsFactory(wsUrl);
    ws = socket;

    let heartbeatIntervalMs = 30000;
    let lastAckMs = Date.now();
    let retryOverrideMs: number | null = null;

    const handleDisconnect = (payload: unknown): void => {
      const verdict = classifyXanguardDisconnect(payload);
      emitter.emit('disconnected', verdict);
      if (verdict.action === 'fatal') {
        stopping = true;
        connected = false;
        stopHeartbeat();
        const err = new Error(`Fatal Xanguard disconnect (${verdict.code}): ${verdict.message}`);
        logger.error({ code: verdict.code }, err.message);
        emitter.emit('error', err);
        socket.close();
        return;
      }
      if (verdict.action === 'retry_after') {
        retryOverrideMs = verdict.retryAfterMs;
        logger.warn(
          { code: verdict.code, retryAfterMs: verdict.retryAfterMs },
          'Xanguard temporary disconnect; scheduling retry'
        );
        socket.close();
        return;
      }
      socket.close();
    };

    const handleRawMessage = (raw: unknown): void => {
      let text: string;
      if (typeof raw === 'string') {
        text = raw;
      } else if (raw instanceof Buffer) {
        text = raw.toString('utf8');
      } else if (raw && typeof raw === 'object' && 'data' in raw) {
        const inner = (raw as { data: unknown }).data;
        text = typeof inner === 'string' ? inner : String(inner);
      } else {
        text = String(raw);
      }

      let msg: { op?: number; d?: unknown };
      try {
        msg = JSON.parse(text) as { op?: number; d?: unknown };
      } catch {
        return;
      }

      if (msg.op === 10) {
        const d = (msg.d && typeof msg.d === 'object' ? msg.d : {}) as Record<string, unknown>;
        const rawInterval = Number(d.heartbeat_interval);
        heartbeatIntervalMs = Number.isFinite(rawInterval) && rawInterval > 0 ? rawInterval : 30000;

        const loginPayload: Record<string, unknown> = { api_key: apiKey };
        if (lastEventId) {
          loginPayload.since_id = lastEventId;
        } else if (config.sinceTime !== undefined) {
          loginPayload.since_time = config.sinceTime;
        }
        if (config.onlyCA) loginPayload.onlyCA = true;
        if (config.onlyTicker) loginPayload.onlyTicker = true;
        if (config.types?.length) loginPayload.types = config.types;
        if (config.categories?.length) loginPayload.categories = config.categories;

        sendJson(socket, { op: 2, d: loginPayload });
      } else if (msg.op === 4) {
        connected = true;
        backoffMs = initialReconnectMs;
        lastAckMs = Date.now();
        stopHeartbeat();
        hbTimer = setInterval(() => {
          if (Date.now() - lastAckMs > 2 * heartbeatIntervalMs + 5000) {
            logger.warn('Xanguard heartbeat ACK timeout; reconnecting');
            socket.close();
            return;
          }
          sendJson(socket, { op: 1 });
        }, heartbeatIntervalMs);
        emitter.emit('ready', msg.d);
      } else if (msg.op === 11) {
        lastAckMs = Date.now();
      } else if (msg.op === 3) {
        handleDisconnect(msg.d);
      } else if (msg.op === 0 && msg.d && typeof msg.d === 'object') {
        const env = msg.d as XanguardEvent;
        if (shouldAdvanceXanguardCursor(env)) {
          lastEventId = env.event_id;
        }
        if (env.event !== 'twitter.post.update' && env.event_id) {
          const key = computeXanguardDedupeKey(env);
          if (key !== null && !rememberKey(key)) {
            return;
          }
        }

        emitter.emit('event', env);

        const newsItem = normalizeXanguardEventToNewsItem(env);
        if (newsItem) {
          newsCache.unshift(newsItem);
          while (newsCache.length > maxCacheSize) {
            newsCache.pop();
          }
          emitter.emit('news', newsItem);
        }
      }
    };

    attachWsListener(socket, 'message', handleRawMessage);

    attachWsListener(socket, 'error', (err: unknown) => {
      logger.warn({ err }, 'Xanguard WebSocket error');
      try {
        socket.close();
      } catch {
        // ignore close errors on errored sockets
      }
    });

    attachWsListener(socket, 'close', () => {
      connected = false;
      stopHeartbeat();
      if (ws === socket) {
        ws = null;
      }
      scheduleReconnect(retryOverrideMs);
    });
  }

  async function apiRequest(method: string, path: string, body?: unknown): Promise<unknown> {
    if (!apiKey) {
      throw new Error('XANGUARD_API_KEY is required for Xanguard REST requests');
    }
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), requestTimeoutMs);
    try {
      const response = await fetch(`${baseUrl}${path}`, {
        method,
        signal: controller.signal,
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'X-API-Key': apiKey,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      const text = await response.text();
      let parsed: Record<string, unknown> = {};
      if (text) {
        try {
          parsed = JSON.parse(text) as Record<string, unknown>;
        } catch {
          throw new Error(`Xanguard API ${response.status}: non-JSON response`);
        }
      }
      if (!response.ok || parsed.ok === false) {
        const code = typeof parsed.code === 'string' ? parsed.code : 'error';
        const message = typeof parsed.error === 'string' ? parsed.error : response.statusText;
        throw new Error(`Xanguard API ${response.status} (${code}): ${message}`);
      }
      return parsed.data !== undefined ? parsed.data : parsed;
    } finally {
      clearTimeout(timeout);
    }
  }

  emitter.start = async () => {
    stopping = false;
    logger.info('Starting Xanguard real-time WebSocket feed');
    connect();
  };

  emitter.stop = () => {
    stopping = true;
    connected = false;
    stopHeartbeat();
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    if (ws) {
      try {
        ws.close();
      } catch {
        // ignore close errors during shutdown
      }
      ws = null;
    }
    logger.info('Xanguard feed stopped');
  };

  emitter.isConnected = () => connected;
  emitter.getLastCursor = () => lastEventId;

  emitter.getRecentNews = (limit = 20) => newsCache.slice(0, limit);

  emitter.searchNews = (query: string) => {
    const q = query.toLowerCase();
    return newsCache.filter(
      (item) =>
        item.title.toLowerCase().includes(q) ||
        (item.content?.toLowerCase().includes(q) ?? false)
    );
  };

  emitter.getNewsForMarket = (marketQuestion: string) => {
    const words = marketQuestion
      .toLowerCase()
      .split(/\s+/)
      .filter((w) => w.length > 3);
    if (words.length === 0) return [];
    return newsCache
      .filter((item) => {
        const haystack = `${item.title} ${item.content ?? ''}`.toLowerCase();
        return words.some((word) => haystack.includes(word));
      })
      .slice(0, 10);
  };

  emitter.listTargets = () => apiRequest('GET', '/v1/dt/targets');

  emitter.addTarget = (handle: string, clientRef?: string) => {
    const clean = handle.replace(/^@/, '');
    return apiRequest('POST', '/v1/dt/targets', {
      handle: clean,
      ...(clientRef ? { client_ref: clientRef } : {}),
    });
  };

  emitter.removeTarget = (handle: string) => {
    const clean = encodeURIComponent(handle.replace(/^@/, ''));
    return apiRequest('DELETE', `/v1/dt/targets/${clean}`);
  };

  emitter.lookupProfile = (handle: string) => {
    const clean = encodeURIComponent(handle.replace(/^@/, ''));
    return apiRequest('GET', `/v1/dt/profile-lookup/${clean}`);
  };

  emitter.getTweet = (tweetId: string) => {
    const clean = encodeURIComponent(tweetId);
    return apiRequest('GET', `/v1/dt/tweet/${clean}`);
  };

  return emitter;
}
