/**
 * AssetFeed CLI Skill
 *
 * Read-only crowd data: how often an asset is mentioned in public posts and
 * the AssetFeed Sentiment Index (0 = very bearish, 100 = very bullish),
 * for the last 7 days (ASSETFEED_DAYS asks for a longer window). No prices,
 * no orders.
 *
 * API: https://assetfeed.com/market-data/api?utm_source=github&utm_medium=pr&utm_campaign=integrations&utm_content=CloddsBot
 *
 * Commands:
 * /assetfeed <asset> [class]   Mentions and sentiment for one asset
 * /assetfeed market            Sentiment of the whole market
 */

const API_BASE = 'https://api.assetfeed.com/api/v2';
const DEFAULT_DAYS = '7';
// The windows the API accepts. What a key may ask for depends on the key.
const DAY_CHOICES = ['3', '7', '14', '30', '90', '180', '365'];
const MAX_ROWS = 31;
const CLASSES = ['crypto', 'stock', 'etf', 'forex', 'commodity'];
const NOTE =
  'Data arrives with a delay, so the last date is the newest one AssetFeed returned. Crowd data only, not a trading signal.';

interface Asset {
  name: string;
  identifier: string;
}

interface MentionsData {
  asset: Asset;
  series: Array<{ date: string; value: number | null }>;
}

interface IndexData {
  asset?: Asset;
  as_of: string;
  current: { value: number | null; label: string | null; posts: number };
  insufficient_data: boolean;
  series: Array<{ day: string; value: number | null }>;
}

class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code?: string
  ) {
    super(`HTTP ${status}`);
  }
}

async function get<T>(endpoint: string, params: Record<string, string>): Promise<T> {
  const res = await fetch(`${API_BASE}/${endpoint}?${new URLSearchParams(params)}`, {
    headers: { Authorization: `Bearer ${process.env.ASSETFEED_API_KEY}` },
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as { error?: { code?: string } } | null;
    throw new ApiError(res.status, body?.error?.code);
  }
  return ((await res.json()) as { data: T }).data;
}

const days = () => process.env.ASSETFEED_DAYS?.trim() || DEFAULT_DAYS;

/** The last rows of a long window, so that a chat message stays readable. */
function table(header: string, rows: string[]): string[] {
  const shown = rows.slice(-MAX_ROWS);
  const cut = shown.length < rows.length ? [`(last ${shown.length} of ${rows.length} days)`] : [];
  return [...cut, header, ...shown];
}

function usage(): string {
  return [
    `**AssetFeed** - mentions and sentiment from public posts, last ${days()} days`,
    '',
    '  /assetfeed <asset> [class]   One asset, e.g. /assetfeed BTC or /assetfeed AAPL stock',
    '  /assetfeed market            The whole market',
    '',
    `  class: ${CLASSES.join(', ')} (default: crypto)`,
  ].join('\n');
}

// A mention count or an index value; anything else in a reply is treated as missing.
const isCount = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0;

const show = (value: unknown) => (isCount(value) ? String(value) : 'n/a');

function indexLine({ as_of, current, insufficient_data }: IndexData): string {
  if (insufficient_data || !isCount(current.value)) {
    return `Sentiment Index on ${as_of}: not enough posts`;
  }
  return `Sentiment Index on ${as_of}: ${current.value}/100 (${current.label}), ${current.posts} posts`;
}

async function marketReport(): Promise<string> {
  const index = await get<IndexData>('get_market_index', { days: days() });
  return [
    '**AssetFeed: whole market**',
    indexLine(index),
    '',
    ...table(
      'Date        Index',
      index.series.map((p) => `${p.day}  ${show(p.value)}`)
    ),
    '',
    NOTE,
  ].join('\n');
}

// The API takes a coin symbol, slug or name, a commodity slug, a stock or ETF ticker, or a pair such as EUR-USD.
function identifierFor(asset: string, assetClass: string): string {
  if (assetClass === 'commodity') return asset.toLowerCase();
  if (assetClass === 'forex') return asset.replace('/', '-').toUpperCase();
  return assetClass === 'crypto' ? asset : asset.toUpperCase();
}

async function assetReport(identifier: string, assetClass: string): Promise<string> {
  const params = { class: assetClass, identifier, days: days() };
  const [mentions, index] = await Promise.all([
    get<MentionsData>('get_chart_data', { ...params, kind: 'mentions' }),
    get<IndexData>('get_market_index', params),
  ]);

  const lines = [`**AssetFeed: ${mentions.asset.name} (${assetClass})**`];

  const known = mentions.series.filter((p) => isCount(p.value)) as Array<{ date: string; value: number }>;
  const latest = known.at(-1);
  if (latest) {
    const earlier = known.slice(0, -1);
    let line = `Mentions on ${latest.date}: ${latest.value}`;
    if (earlier.length > 0) {
      const average = earlier.reduce((sum, p) => sum + p.value, 0) / earlier.length;
      line += ` (average of the ${earlier.length} earlier days: ${Math.round(average)})`;
    }
    lines.push(line);
  } else {
    lines.push('Mentions: no data for these days');
  }
  lines.push(indexLine(index), '');

  const mentionsByDay = new Map(mentions.series.map((p) => [p.date, p.value]));
  const indexByDay = new Map(index.series.map((p) => [p.day, p.value]));
  const dates = [...new Set([...mentionsByDay.keys(), ...indexByDay.keys()])].sort();

  lines.push(
    ...table(
      'Date        Mentions  Index',
      dates.map((day) => `${day}  ${show(mentionsByDay.get(day)).padEnd(8)}  ${show(indexByDay.get(day))}`)
    ),
    '',
    NOTE
  );
  return lines.join('\n');
}

async function execute(args: string): Promise<string> {
  const [first = '', second = 'crypto', ...rest] = args.trim().split(/\s+/);
  const assetClass = second.toLowerCase();

  if (!first || first.toLowerCase() === 'help') return usage();
  if (rest.length > 0 || !CLASSES.includes(assetClass) || !/^[\w./-]{1,100}$/.test(first)) {
    return usage();
  }

  if (!DAY_CHOICES.includes(days())) {
    return `AssetFeed: ASSETFEED_DAYS must be one of ${DAY_CHOICES.join(', ')}.`;
  }

  let identifier = first;

  try {
    if (first.toLowerCase() === 'market') return await marketReport();
    identifier = identifierFor(first, assetClass);
    return await assetReport(identifier, assetClass);
  } catch (error) {
    if (error instanceof ApiError) {
      if (error.status === 401) return 'AssetFeed rejected the API key. Check ASSETFEED_API_KEY.';
      if (error.code === 'tier_restricted') {
        return 'AssetFeed: this key does not include that many days, use 7 or fewer (ASSETFEED_DAYS).';
      }
      if (error.status === 403) return 'AssetFeed refused this request for your API key.';
      if (error.status === 422) return `AssetFeed has no data for ${assetClass} "${identifier}".`;
      if (['credits_exhausted', 'insufficient_credits', 'member_limit_reached'].includes(error.code ?? '')) {
        return 'AssetFeed: this key has no requests left for now.';
      }
      if (error.status === 429) return 'AssetFeed: too many requests for now. Try again later.';
    }
    return `AssetFeed request failed: ${error instanceof Error ? error.message : String(error)}`;
  }
}

export default {
  name: 'assetfeed',
  description: 'Mentions and sentiment for crypto, stocks, ETFs, forex and commodities (AssetFeed)',
  commands: ['/assetfeed'],
  requires: { env: ['ASSETFEED_API_KEY'] },
  handle: execute,
};
