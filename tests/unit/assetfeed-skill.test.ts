import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import skill from '../../src/skills/bundled/assetfeed/index';
import { getSkillManifest } from '../../src/skills/executor';

const KEY = 'test-key-not-real';
const realFetch = globalThis.fetch;
const realKey = process.env.ASSETFEED_API_KEY;
const realDays = process.env.ASSETFEED_DAYS;
let requests: Array<{ url: URL; auth: string | null }> = [];

/** UTC date `n` days before now, as YYYY-MM-DD. */
const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString().slice(0, 10);

// Seven days that end the day before yesterday.
const DATES = [8, 7, 6, 5, 4, 3, 2].map(daysAgo);
const MENTIONS = [100, 120, 110, 130, 90, 110, 220];
const INDEX = [51, 52, null, 49, 55, 57, 62];

const chart = {
  success: true,
  data: {
    asset: { class: 'crypto', identifier: 'bitcoin', name: 'Bitcoin' },
    kind: 'mentions',
    unit: 'mentions per day',
    days: 7,
    series: DATES.map((date, i) => ({ date, value: MENTIONS[i] })),
  },
  meta: null,
};

const index = (scope: 'asset' | 'market') => ({
  success: true,
  data: {
    ...(scope === 'asset' ? { asset: chart.data.asset } : {}),
    name: 'AssetFeed Sentiment Index',
    scope,
    days: 7,
    as_of: DATES[6],
    current: { value: 62, label: 'Bullish', posts: 4100 },
    insufficient_data: false,
    series: DATES.map((day, i) => ({ day, value: INDEX[i], label: INDEX[i] === null ? null : 'Neutral' })),
  },
  meta: null,
});

function mockFetch(respond: (url: URL) => Response) {
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    requests.push({ url, auth: new Headers(init?.headers).get('authorization') });
    return respond(url);
  }) as typeof fetch;
}

const ok = (url: URL) =>
  Response.json(
    url.pathname.endsWith('/get_chart_data')
      ? chart
      : index(url.searchParams.has('identifier') ? 'asset' : 'market')
  );

beforeEach(() => {
  requests = [];
  process.env.ASSETFEED_API_KEY = KEY;
  delete process.env.ASSETFEED_DAYS;
  mockFetch(ok);
});

afterEach(() => {
  globalThis.fetch = realFetch;
  if (realKey === undefined) delete process.env.ASSETFEED_API_KEY;
  else process.env.ASSETFEED_API_KEY = realKey;
  if (realDays === undefined) delete process.env.ASSETFEED_DAYS;
  else process.env.ASSETFEED_DAYS = realDays;
});

test('asks for 7 days of mentions and index for one asset', async () => {
  await skill.handle('bitcoin');

  assert.deepEqual(requests.map((r) => r.url.pathname).sort(), [
    '/api/v2/get_chart_data',
    '/api/v2/get_market_index',
  ]);
  for (const { url, auth } of requests) {
    assert.equal(url.origin, 'https://api.assetfeed.com');
    assert.equal(url.searchParams.get('class'), 'crypto');
    // the server resolves a symbol, slug or name itself, so it gets the asset as typed
    assert.equal(url.searchParams.get('identifier'), 'bitcoin');
    assert.equal(url.searchParams.get('days'), '7');
    assert.equal(auth, `Bearer ${KEY}`);
    assert.ok(!url.href.includes(KEY));
  }
  const chartRequest = requests.find((r) => r.url.pathname.endsWith('/get_chart_data'))!;
  assert.equal(chartRequest.url.searchParams.get('kind'), 'mentions');
});

test('reports the latest day that arrived and all 7 points', async () => {
  const out = await skill.handle('BTC');

  assert.match(out, /Bitcoin \(crypto\)/);
  assert.match(out, new RegExp(`Mentions on ${DATES[6]}: 220`));
  // (100+120+110+130+90+110) / 6 = 110
  assert.match(out, /average of the 6 earlier days: 110\b/);
  assert.match(out, new RegExp(`Sentiment Index on ${DATES[6]}: 62/100 \\(Bullish\\), 4100 posts`));
  for (const date of DATES) assert.ok(out.includes(date), date);
  assert.match(out, new RegExp(`${DATES[2]}\\s+110\\s+n/a`));
  assert.ok(!out.includes(daysAgo(0)));
  assert.ok(!out.includes(daysAgo(1)));
  assert.match(out, /not a trading signal/);
});

test('passes the asset class through and accepts a slash in a forex pair', async () => {
  await skill.handle('eur/usd forex');

  for (const { url } of requests) {
    assert.equal(url.searchParams.get('class'), 'forex');
    assert.equal(url.searchParams.get('identifier'), 'EUR-USD');
  }
});

test('writes tickers in capitals and commodity slugs in lower case', async () => {
  for (const [args, identifier] of [
    ['aapl stock', 'AAPL'],
    ['spy etf', 'SPY'],
    ['Gold commodity', 'gold'],
  ]) {
    requests = [];
    await skill.handle(args);
    assert.deepEqual(
      requests.map((r) => r.url.searchParams.get('identifier')),
      [identifier, identifier]
    );
  }
});

test('market shows the whole-market index with one request', async () => {
  const out = await skill.handle('market');

  assert.equal(requests.length, 1);
  assert.equal(requests[0].url.pathname, '/api/v2/get_market_index');
  assert.equal(requests[0].url.searchParams.get('days'), '7');
  assert.equal(requests[0].url.searchParams.has('identifier'), false);
  assert.match(out, /whole market/);
  assert.match(out, new RegExp(`Sentiment Index on ${DATES[6]}: 62/100`));
});

test('says so when there are too few posts for an index', async () => {
  mockFetch((url) => {
    if (url.pathname.endsWith('/get_chart_data')) return Response.json(chart);
    const thin = index('asset');
    return Response.json({
      ...thin,
      data: { ...thin.data, insufficient_data: true, current: { value: null, label: null, posts: 3 } },
    });
  });

  const out = await skill.handle('BTC');

  assert.match(out, /Sentiment Index on .*: not enough posts/);
  assert.ok(!out.includes('null'));
});

test('shows a value that is not a count or an index as n/a', async () => {
  for (const bad of ['1e999', '-5', '"12"']) {
    mockFetch((url) => {
      if (!url.pathname.endsWith('/get_chart_data')) return ok(url);
      const body = JSON.stringify(chart).replace('"value":220', `"value":${bad}`);
      return new Response(body, { headers: { 'content-type': 'application/json' } });
    });

    const out = await skill.handle('BTC');

    assert.match(out, new RegExp(`Mentions on ${DATES[5]}: 110`), bad);
    assert.match(out, new RegExp(`${DATES[6]}\\s+n/a\\s+62`), bad);
  }
});

test('help and bad input make no request', async () => {
  for (const args of ['', 'help', 'BTC bond', 'BTC crypto extra', 'a&days=365']) {
    assert.match(await skill.handle(args), /\/assetfeed <asset>/);
  }
  assert.equal(requests.length, 0);
});

test('help names the number of days in use', async () => {
  assert.match(await skill.handle('help'), /last 7 days/);

  process.env.ASSETFEED_DAYS = '30';
  const out = await skill.handle('');

  assert.match(out, /last 30 days/);
  assert.ok(!out.includes('${'));
  assert.equal(requests.length, 0);
});

test('turns API errors into clear messages without the key', async () => {
  // status and body as the API sends them
  const cases: Array<[number, string, string, RegExp]> = [
    [401, 'invalid_api_key', 'Invalid or revoked API key.', /rejected the API key/],
    [403, 'tier_restricted', 'Your plan includes up to 7 days of history.', /does not include that many days, use 7 or fewer/],
    [403, 'waitlist_access_required', 'Waitlist.', /refused this request/],
    [422, 'unavailable', 'No crypto found for identifier: NOPE.', /no data for crypto "NOPE"/],
    [429, 'credits_exhausted', "You've used all your credits for this period.", /this key has no requests left for now/],
    [429, 'insufficient_credits', 'This call costs more than is left.', /this key has no requests left for now/],
    [429, 'member_limit_reached', 'Your organization limit is used up.', /this key has no requests left for now/],
    [429, 'rate_limited', 'Hourly limit reached.', /too many requests for now/],
    [500, 'server_error', 'x', /HTTP 500/],
  ];

  for (const [status, code, text, message] of cases) {
    mockFetch(() => Response.json({ success: false, error: { code, message: text } }, { status }));
    for (const args of ['NOPE', 'market']) {
      if (status === 422 && args === 'market') continue;
      const out = await skill.handle(args);
      assert.match(out, message, `${code} ${args}`);
      assert.ok(!out.includes(KEY));
    }
  }
});

test('ASSETFEED_DAYS asks for a longer window and keeps the table readable', async () => {
  process.env.ASSETFEED_DAYS = '90';
  const long = Array.from({ length: 90 }, (_, i) => ({ date: daysAgo(91 - i), value: 10 }));
  mockFetch((url) =>
    url.pathname.endsWith('/get_chart_data')
      ? Response.json({ ...chart, data: { ...chart.data, days: 90, series: long } })
      : ok(url)
  );

  const out = await skill.handle('BTC');

  for (const { url } of requests) assert.equal(url.searchParams.get('days'), '90');
  assert.match(out, /last 31 of 90 days/);
  assert.match(out, /average of the 89 earlier days: 10\b/);
});

test('a window the API does not have is explained without a request', async () => {
  process.env.ASSETFEED_DAYS = '45';

  assert.match(await skill.handle('BTC'), /ASSETFEED_DAYS must be one of 3, 7, 14/);
  assert.equal(requests.length, 0);
});

test('handles a network failure', async () => {
  mockFetch(() => {
    throw new TypeError('fetch failed');
  });

  assert.match(await skill.handle('BTC'), /AssetFeed request failed: fetch failed/);
});

test('is listed in the skill manifest and declares its key', () => {
  assert.ok(getSkillManifest().includes('assetfeed'));
  assert.equal(skill.name, 'assetfeed');
  assert.deepEqual(skill.commands, ['/assetfeed']);
  assert.deepEqual(skill.requires.env, ['ASSETFEED_API_KEY']);
});
