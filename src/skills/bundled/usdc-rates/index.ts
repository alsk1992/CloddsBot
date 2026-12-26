const MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const ENDPOINT = 'https://www.bitpont.com/api/opportunities?network=solana&category=lend&q=USDC';
const PROTOCOLS = { kamino: 'Kamino', 'jupiter-lend': 'Jupiter Lend' } as const;

interface Market {
  network: string;
  category: string;
  protocol: string;
  symbol: string;
  tokens: string[];
  sourceId: string;
  baseApy: number;
  tvlUsd: number;
  at: number;
}

interface Page {
  rows: Market[];
  at: number;
  page: number;
  pages: number;
  total: number;
  stale: boolean;
  error: unknown;
}

async function snapshot() {
  const signal = AbortSignal.timeout(10000);
  const rows: Market[] = [];
  let first: Page | undefined;
  for (let page = 1; page <= 5; page++) {
    const response = await fetch(ENDPOINT + '&page=' + page, { signal, redirect: 'error' });
    if (!response.ok) throw new Error('Unavailable');
    const data = await response.json() as Page;
    first ??= data;
    const age = Date.now() - data.at;
    if (data.stale !== false || data.error || !Number.isSafeInteger(data.at) ||
        age < -30000 || age > 30 * 60 * 1000 || data.at !== first.at ||
        data.page !== page || data.pages !== first.pages || data.total !== first.total ||
        !Array.isArray(data.rows)) throw new Error('Invalid snapshot');
    rows.push(...data.rows);
    if (page === data.pages && rows.length === data.total) return { rows, at: data.at };
    if (page >= data.pages) break;
  }
  throw new Error('Incomplete snapshot');
}

function summarize(rows: Market[], at: number): string {
  const lines = ['Solana USDC · Base APY by protocol (largest eligible market by TVL)'];
  for (const [id, label] of Object.entries(PROTOCOLS)) {
    const [market] = rows.filter(row =>
      row.network === 'solana' && row.category === 'lend' && row.protocol === id &&
      row.symbol === 'USDC' && Array.isArray(row.tokens) && row.tokens.length === 1 &&
      row.tokens[0] === MINT && row.at === at && Number.isFinite(row.baseApy) &&
      Number.isFinite(row.tvlUsd) && row.tvlUsd > 0 &&
      typeof row.sourceId === 'string' && /^[a-f0-9-]{36}$/.test(row.sourceId)
    ).sort((a, b) => b.tvlUsd - a.tvlUsd);
    lines.push(label + ': ' + (market
      ? market.baseApy.toFixed(2) + '% · TVL $' + Math.round(market.tvlUsd).toLocaleString('en-US') +
        ' · pool ' + market.sourceId
      : 'unavailable'));
  }
  lines.push('DefiLlama via Bitpont · ' + new Date(at).toISOString(),
    'Variable rates excluding incentives. TVL is not available liquidity.',
    'https://www.bitpont.com/earn/solana/lend/');
  return lines.join('\n');
}

export default {
  name: 'usdc-rates',
  description: 'Compare native Solana USDC lending base APYs on Kamino and Jupiter Lend via Bitpont',
  commands: ['/usdc-rates'],
  async handle(args: string): Promise<string> {
    if (args.trim()) return 'Usage: /usdc-rates (no wallet or arguments needed)';
    try {
      const { rows, at } = await snapshot();
      return summarize(rows, at);
    } catch {
      return 'Solana USDC rates unavailable: could not verify a recent, complete Bitpont snapshot.';
    }
  },
};
