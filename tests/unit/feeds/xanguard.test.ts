/**
 * Xanguard Real-Time Twitter/X WebSocket Feed Tests
 */

import { describe, it } from 'node:test';
import assert from 'node:assert';
import { EventEmitter } from 'events';
import {
  assertXanguardCursor,
  classifyXanguardDisconnect,
  computeXanguardDedupeKey,
  createXanguardFeed,
  normalizeXanguardEventToNewsItem,
  shouldAdvanceXanguardCursor,
  type XanguardWebSocketLike,
} from '../../../src/feeds/xanguard/index';
import { getGlobalFeedRegistry, FeedCapability } from '../../../src/feeds/registry';
import { registerAllFeeds, allDescriptors } from '../../../src/feeds/descriptors';
import type { NewsItem } from '../../../src/types';

class FakeWebSocket extends EventEmitter implements XanguardWebSocketLike {
  readyState = 1; // OPEN
  sent: string[] = [];
  closed = false;

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.readyState = 3; // CLOSED
    this.emit('close');
  }

  pushServerJson(payload: unknown): void {
    this.emit('message', JSON.stringify(payload));
  }
}

describe('Xanguard Feed Helpers', () => {
  it('validates evt_ cursor prefix', () => {
    assert.doesNotThrow(() => assertXanguardCursor(undefined));
    assert.doesNotThrow(() => assertXanguardCursor('evt_1900000000000000001'));
    assert.throws(() => assertXanguardCursor('1900000000000000001'), /evt_/);
  });

  it('advances cursor only on twitter.post.new with evt_ prefix', () => {
    assert.strictEqual(
      shouldAdvanceXanguardCursor({ event: 'twitter.post.new', event_id: 'evt_123' }),
      true
    );
    assert.strictEqual(
      shouldAdvanceXanguardCursor({ event: 'twitter.post.update', event_id: 'evt_123' }),
      false
    );
    assert.strictEqual(
      shouldAdvanceXanguardCursor({ event: 'twitter.post.new', event_id: 'raw_123' }),
      false
    );
  });

  it('computes dedupe keys for posts, follows, and deletions', () => {
    assert.strictEqual(
      computeXanguardDedupeKey({ event: 'twitter.post.new', event_id: 'evt_1' }),
      'evt_1'
    );
    assert.strictEqual(
      computeXanguardDedupeKey({
        event: 'twitter.following.new',
        event_id: 'evt_2',
        data: { id: '42' },
      }),
      'evt_2:42'
    );
    assert.strictEqual(
      computeXanguardDedupeKey({
        event: 'twitter.tweet.deleted',
        event_id: 'evt_3',
        data: { tweet_id: '999' },
      }),
      'evt_3:999'
    );
    assert.strictEqual(
      computeXanguardDedupeKey({
        event: 'twitter.tweet.deleted',
        event_id: 'evt_4',
        data: {},
      }),
      null
    );
  });

  it('classifies fatal, retry_after, and transient disconnects', () => {
    assert.strictEqual(classifyXanguardDisconnect({ code: 'key_unknown' }).action, 'fatal');
    const retry = classifyXanguardDisconnect({ code: 'too_many_connections', retry_after: 15 });
    assert.strictEqual(retry.action, 'retry_after');
    assert.strictEqual(retry.retryAfterMs, 15000);
    assert.strictEqual(classifyXanguardDisconnect({ code: 'server_restart' }).action, 'reconnect');
  });

  it('normalizes tweet and OCR payloads into NewsItem', () => {
    const item = normalizeXanguardEventToNewsItem({
      event: 'twitter.post.new',
      event_id: 'evt_555',
      data: {
        tweet_id: '1888888888',
        author_handle: '@elonmusk',
        text: 'Fed rate cut announcement incoming for Bitcoin ETF',
        ocr_text: 'FOMC Statement',
        contract_addresses: ['So11111111111111111111111111111111111111112'],
        created_at: '2027-01-02T09:00:00Z',
      },
    });
    assert.ok(item);
    assert.strictEqual(item.sourceType, 'twitter');
    assert.strictEqual(item.author, 'elonmusk');
    assert.strictEqual(item.url, 'https://x.com/elonmusk/status/1888888888');
    assert.ok(item.content?.includes('[OCR] FOMC Statement'));
    assert.ok(item.content?.includes('So11111111111111111111111111111111111111112'));
    assert.ok(item.relevantMarkets?.includes('fed'));
    assert.ok(item.relevantMarkets?.includes('bitcoin'));
  });
});

describe('Xanguard WebSocket Protocol & Registry Integration', () => {
  it('registers xanguard in FeedRegistry and allDescriptors', () => {
    registerAllFeeds();
    const registry = getGlobalFeedRegistry();
    const desc = registry.get('xanguard');
    assert.ok(desc, 'xanguard descriptor should be registered');
    assert.strictEqual(desc.category, 'news');
    assert.strictEqual(desc.connectionType, 'websocket');
    assert.ok(desc.capabilities.includes(FeedCapability.NEWS));
    assert.deepStrictEqual(desc.requiredEnv, ['XANGUARD_API_KEY']);
    assert.ok(allDescriptors.some((d) => d.id === 'xanguard'));
  });

  it('completes HELLO -> LOGIN -> READY handshake and deduplicates events', async () => {
    const sockets: FakeWebSocket[] = [];
    const feed = await createXanguardFeed({
      apiKey: 'dt_test_key',
      sinceId: 'evt_100',
      onlyCA: true,
      webSocketFactory: () => {
        const ws = new FakeWebSocket();
        sockets.push(ws);
        return ws;
      },
    });

    const receivedNews: NewsItem[] = [];
    let readyFired = false;
    feed.on('ready', () => {
      readyFired = true;
    });
    feed.on('news', (item: NewsItem) => {
      receivedNews.push(item);
    });

    await feed.start();
    assert.strictEqual(sockets.length, 1);
    const ws = sockets[0];

    // Server sends op:10 HELLO
    ws.pushServerJson({ op: 10, d: { heartbeat_interval: 60000 } });
    assert.strictEqual(ws.sent.length, 1);
    const loginMsg = JSON.parse(ws.sent[0]);
    assert.strictEqual(loginMsg.op, 2);
    assert.strictEqual(loginMsg.d.api_key, 'dt_test_key');
    assert.strictEqual(loginMsg.d.since_id, 'evt_100');
    assert.strictEqual(loginMsg.d.onlyCA, true);

    // Server sends op:4 READY
    ws.pushServerJson({ op: 4, d: { session_id: 'sess_1' } });
    assert.strictEqual(readyFired, true);
    assert.strictEqual(feed.isConnected(), true);

    // Server dispatches duplicate twitter.post.new events
    const evt = {
      op: 0,
      d: {
        event: 'twitter.post.new',
        event_id: 'evt_200',
        data: {
          tweet_id: '2001',
          author_handle: 'Polymarket',
          text: 'Polymarket election odds shifted sharply',
        },
      },
    };
    ws.pushServerJson(evt);
    ws.pushServerJson(evt);

    assert.strictEqual(receivedNews.length, 1);
    assert.strictEqual(feed.getLastCursor(), 'evt_200');
    assert.strictEqual(feed.getRecentNews(5).length, 1);
    assert.strictEqual(feed.searchNews('election').length, 1);
    assert.strictEqual(feed.getNewsForMarket('Will election odds rise?').length, 1);

    feed.stop();
    assert.strictEqual(feed.isConnected(), false);
  });

  it('stops reconnecting on fatal disconnect code', async () => {
    const sockets: FakeWebSocket[] = [];
    const feed = await createXanguardFeed({
      apiKey: 'dt_bad_key',
      reconnectDelayMs: 100,
      webSocketFactory: () => {
        const ws = new FakeWebSocket();
        sockets.push(ws);
        return ws;
      },
    });

    const errors: Error[] = [];
    feed.on('error', (err: Error) => errors.push(err));

    await feed.start();
    sockets[0].pushServerJson({ op: 3, d: { code: 'key_unknown', message: 'Invalid key' } });

    assert.strictEqual(errors.length, 1);
    assert.ok(errors[0].message.includes('key_unknown'));
    assert.strictEqual(sockets[0].closed, true);
    feed.stop();
  });
});
