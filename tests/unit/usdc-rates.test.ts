import { test } from 'node:test';
import assert from 'node:assert/strict';
import skill from '../../src/skills/bundled/usdc-rates/index';

const at = Date.now();
const market = {
  sourceId: '6d681636-0c6d-5ad3-b05f-46117f1f02ae',
  network: 'solana', category: 'lend', protocol: 'kamino', symbol: 'USDC',
  tokens: ['EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'],
  at, baseApy: 2, tvlUsd: 300,
};
const first = { rows: [market], at, stale: false, page: 1, pages: 1, total: 1 };

test('selects by TVL across pages and excludes non-native mints', async t => {
  const page1 = { ...first, pages: 2, total: 4, rows: [
    { ...market, baseApy: 9, tvlUsd: 100 },
    { ...market, tokens: ['other'], tvlUsd: 900 },
  ] };
  const page2 = { ...page1, page: 2, rows: [market, { ...market, protocol: 'jupiter-lend', baseApy: 0 }] };
  const request = t.mock.method(globalThis, 'fetch', async (url: string) =>
    Response.json(url.endsWith('page=1') ? page1 : page2));
  const result = await skill.handle('');
  assert.equal(request.mock.callCount(), 2);
  assert.match(result, /Kamino: 2\.00%/);
  assert.match(result, /Jupiter Lend: 0\.00%/);
});

test('rejects stale, expired and incomplete snapshots', async t => {
  for (const data of [{ ...first, stale: true }, { ...first, at: at - 3600000 }, { ...first, total: 2 }]) {
    const request = t.mock.method(globalThis, 'fetch', async () => Response.json(data));
    assert.match(await skill.handle(''), /rates unavailable/);
    request.mock.restore();
  }
});

test('never forwards command arguments', async t => {
  const request = t.mock.method(globalThis, 'fetch', async () => Response.json(first));
  assert.match(await skill.handle('private input'), /Usage/);
  assert.equal(request.mock.callCount(), 0);
});

test('does not present a missing protocol as a zero rate', async t => {
  t.mock.method(globalThis, 'fetch', async () => Response.json(first));
  assert.match(await skill.handle(''), /Jupiter Lend: unavailable/);
});
