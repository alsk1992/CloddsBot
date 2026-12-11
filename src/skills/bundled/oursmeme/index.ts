/**
 * OursMeme Skill
 *
 * Non-custodial BNB Chain Pyth perpetual futures intelligence and unsigned EVM
 * calldata builder covering 11 Pyth feeds (BTC, ETH, XAU, XAG, BNB, SOL, XRP,
 * DOGE, HYPE, TRX, PYTH), 0.02% OI-balancing / 0.035% standard fee evaluation,
 * zero-lockup GM/MLV LP steps, and SubaccountRouter delegation.
 *
 * Default endpoint runs on BNB Chain Testnet (chainId 97). No private keys are
 * ever accepted, stored, or transmitted by this skill.
 */

const DEFAULT_API_BASE = 'https://devapi.ours.meme';
const REQUEST_TIMEOUT_MS = 12_000;
const EVM_ADDRESS_RE = /^0x[a-fA-F0-9]{40}$/;

export interface OursMemeOptions {
  baseUrl?: string;
  apiKey?: string;
  fetchImpl?: typeof fetch;
}

export interface OursMarket {
  id?: string;
  slug: string;
  sym?: string;
  name?: string;
  under: string;
  markPrice?: number;
  price?: number;
  longPct: number;
  fundingHourly?: number;
  maxLev?: number;
  official?: boolean;
}

export interface OursPriceQuote {
  bid: number;
  ask: number;
  mid: number;
  market?: string;
  underlying?: string;
}

export interface UnsignedTxStep {
  step?: number;
  description?: string;
  chainId: number;
  from?: string;
  to: string;
  data: string;
  value: string;
  maxGasPriceWei?: string;
}

export interface BuildTxPlan {
  summary?: string;
  estimatedPrice?: number;
  acceptablePrice?: number;
  effectiveLeverage?: number;
  signer?: string;
  steps: UnsignedTxStep[];
}

export interface SkewRecommendation {
  side: 'long' | 'short' | 'either';
  feeBps: number;
  imbalancePct: number;
  label: string;
}

function resolveBaseUrl(override?: string): string {
  return (override || process.env.OURSMEME_API_URL || DEFAULT_API_BASE).replace(/\/+$/, '');
}

function resolveApiKey(override?: string): string {
  return (override ?? process.env.OURSMEME_API_KEY ?? '').trim();
}

export function evaluateOiSkew(longPct: number): SkewRecommendation {
  const clamped = Math.max(0, Math.min(100, Number.isFinite(longPct) ? longPct : 50));
  const imbalancePct = Math.abs(clamped - 50);
  if (clamped < 49.5) {
    return {
      side: 'long',
      feeBps: 2,
      imbalancePct,
      label: `Long minority (${clamped.toFixed(1)}% L) -> 0.02% (2 bps) open long`,
    };
  }
  if (clamped > 50.5) {
    return {
      side: 'short',
      feeBps: 2,
      imbalancePct,
      label: `Short minority (${clamped.toFixed(1)}% L) -> 0.02% (2 bps) open short`,
    };
  }
  return {
    side: 'either',
    feeBps: 3.5,
    imbalancePct,
    label: `Balanced (${clamped.toFixed(1)}% L) -> 0.035% (3.5 bps) standard fee`,
  };
}

export async function callOursTool<T = Record<string, unknown>>(
  toolName: string,
  payload: Record<string, unknown>,
  opts: OursMemeOptions = {},
): Promise<T> {
  const fetchFn = opts.fetchImpl || fetch;
  const baseUrl = resolveBaseUrl(opts.baseUrl);
  const apiKey = resolveApiKey(opts.apiKey);

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'User-Agent': 'clodds-oursmeme-skill/1.0',
  };
  if (apiKey) {
    headers['X-API-Key'] = apiKey;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const res = await fetchFn(`${baseUrl}/api/agent/tools/${encodeURIComponent(toolName)}`, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal: controller.signal,
    });

    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error(`HTTP ${res.status} calling ${toolName}: ${body.slice(0, 200)}`);
    }

    const json = (await res.json()) as { code?: number; msg?: string; data?: T };
    if (typeof json.code === 'number' && json.code !== 0) {
      throw new Error(`OursMeme ${toolName} returned code ${json.code}: ${json.msg || 'unknown error'}`);
    }
    return (json.data !== undefined ? json.data : json) as T;
  } finally {
    clearTimeout(timer);
  }
}

function extractMarkets(data: unknown): OursMarket[] {
  if (Array.isArray(data)) return data as OursMarket[];
  if (data && typeof data === 'object') {
    const obj = data as Record<string, unknown>;
    if (Array.isArray(obj.markets)) return obj.markets as OursMarket[];
    if (Array.isArray(obj.items)) return obj.items as OursMarket[];
  }
  return [];
}

function formatUnsignedPlan(title: string, plan: BuildTxPlan): string {
  const steps = Array.isArray(plan.steps) ? plan.steps : [];
  const lines: string[] = [
    `**${title} (Unsigned EVM Calldata — Not Broadcast)**`,
    '',
  ];
  if (plan.summary) lines.push(`Summary: ${plan.summary}`);
  if (typeof plan.estimatedPrice === 'number') {
    lines.push(`Est. Price: $${plan.estimatedPrice.toFixed(4)}`);
  }
  if (typeof plan.effectiveLeverage === 'number') {
    lines.push(`Effective Leverage: ${plan.effectiveLeverage.toFixed(2)}x`);
  }
  if (plan.signer) lines.push(`Expected Signer: ${plan.signer}`);
  lines.push(`Steps: ${steps.length}`);
  lines.push('');

  for (let i = 0; i < steps.length; i++) {
    const s = steps[i];
    const selector = typeof s.data === 'string' && s.data.startsWith('0x') ? s.data.slice(0, 10) : 'n/a';
    lines.push(
      `  Step ${s.step ?? i + 1}: chainId=${s.chainId} to=${s.to} selector=${selector} value=${s.value}` +
        (s.maxGasPriceWei ? ` maxGasPriceWei=${s.maxGasPriceWei}` : '') +
        (s.description ? ` (${s.description})` : ''),
    );
  }

  lines.push('');
  lines.push('Verify chainId, contract address, selector, value, and maxGasPriceWei before signing locally.');
  return lines.join('\n');
}

async function handleMarkets(asset?: string, opts?: OursMemeOptions): Promise<string> {
  const payload: Record<string, unknown> = { limit: 15 };
  if (asset) payload.underlying = asset.toUpperCase();
  const raw = await callOursTool('list_markets', payload, opts);
  const markets = extractMarkets(raw);

  if (markets.length === 0) {
    return asset
      ? `No active OursMeme perpetual markets found for underlying ${asset.toUpperCase()}.`
      : 'No active OursMeme perpetual markets returned.';
  }

  const lines = [
    `**OursMeme Pyth Perpetual Markets${asset ? ` (${asset.toUpperCase()})` : ''}**`,
    '_BNB Chain Testnet (chainId 97) · 0.02% OI-balancing / 0.035% standard · 0% profit haircut_',
    '',
  ];
  for (const m of markets.slice(0, 12)) {
    const skew = evaluateOiSkew(m.longPct);
    const funding = typeof m.fundingHourly === 'number' ? ` funding=${(m.fundingHourly * 100).toFixed(4)}%/h` : '';
    const maxLev = typeof m.maxLev === 'number' ? ` max=${m.maxLev}x` : '';
    lines.push(`  ${m.slug} [${m.under}]${maxLev}${funding} — ${skew.label}`);
  }
  return lines.join('\n');
}

async function handleSkew(asset?: string, opts?: OursMemeOptions): Promise<string> {
  const payload: Record<string, unknown> = { limit: 25 };
  if (asset) payload.underlying = asset.toUpperCase();
  const raw = await callOursTool('list_markets', payload, opts);
  const markets = extractMarkets(raw);
  if (markets.length === 0) return 'No markets available to evaluate OI skew.';

  const ranked = markets
    .map((m) => ({ market: m, skew: evaluateOiSkew(m.longPct) }))
    .sort((a, b) => b.skew.imbalancePct - a.skew.imbalancePct)
    .slice(0, 10);

  const lines = [
    '**OursMeme Top 0.02% (2 bps) OI-Balancing Opportunities**',
    '',
  ];
  for (const { market, skew } of ranked) {
    const funding = typeof market.fundingHourly === 'number' ? ` | funding ${(market.fundingHourly * 100).toFixed(4)}%/h` : '';
    lines.push(`  ${market.slug} [${market.under}]: ${skew.label}${funding}`);
  }
  return lines.join('\n');
}

async function handlePrice(market: string | undefined, opts?: OursMemeOptions): Promise<string> {
  if (!market) return 'Usage: /oursmeme price <market-slug-or-symbol>';
  const quote = await callOursTool<OursPriceQuote>('get_price', { market }, opts);
  const spreadBps = quote.mid > 0 ? ((quote.ask - quote.bid) / quote.mid) * 10_000 : 0;
  return [
    `**OursMeme Pyth Quote: ${market}**`,
    `Bid: $${Number(quote.bid).toFixed(4)}`,
    `Ask: $${Number(quote.ask).toFixed(4)}`,
    `Mid: $${Number(quote.mid).toFixed(4)}`,
    `Spread: ${spreadBps.toFixed(2)} bps`,
  ].join('\n');
}

async function handleAccount(address: string | undefined, opts?: OursMemeOptions): Promise<string> {
  if (!address || !EVM_ADDRESS_RE.test(address)) {
    return 'Usage: /oursmeme account <0xWalletAddress>';
  }
  const acct = await callOursTool<Record<string, unknown>>('get_account', { account: address }, opts);
  const positions = Array.isArray(acct.positions) ? acct.positions : [];
  const orders = Array.isArray(acct.orders) ? acct.orders : [];
  return [
    `**OursMeme Account (Read-Only): ${address}**`,
    `Open Positions: ${positions.length}`,
    `Pending Orders: ${orders.length}`,
  ].join('\n');
}

async function handleOpen(parts: string[], opts?: OursMemeOptions): Promise<string> {
  const [market, sideRaw, collateralRaw, leverageRaw, account, agent] = parts;
  const side = sideRaw?.toLowerCase();
  const collateral = Number(collateralRaw);
  const leverage = Number(leverageRaw);

  if (
    !market ||
    (side !== 'long' && side !== 'short') ||
    !Number.isFinite(collateral) ||
    collateral <= 0 ||
    !Number.isFinite(leverage) ||
    leverage < 1 ||
    !account ||
    !EVM_ADDRESS_RE.test(account)
  ) {
    return 'Usage: /oursmeme open <market> <long|short> <collateralUsdc> <leverage> <0xAccount> [0xAgent]';
  }
  if (agent && !EVM_ADDRESS_RE.test(agent)) {
    return 'Invalid optional agent address; must be a 0x-prefixed 40-hex EVM address.';
  }

  const payload: Record<string, unknown> = {
    market,
    isLong: side === 'long',
    collateralUsdc: collateral,
    leverage,
    account,
  };
  if (agent) payload.agent = agent;

  const plan = await callOursTool<BuildTxPlan>('build_open_position', payload, opts);
  return formatUnsignedPlan(`Open ${side.toUpperCase()} ${market} (${collateral} USDC @ ${leverage}x)`, plan);
}

async function handleClose(parts: string[], opts?: OursMemeOptions): Promise<string> {
  const [market, account, sizeUsdRaw] = parts;
  if (!market || !account || !EVM_ADDRESS_RE.test(account)) {
    return 'Usage: /oursmeme close <market> <0xAccount> [sizeUsd]';
  }
  const payload: Record<string, unknown> = { market, account };
  if (sizeUsdRaw !== undefined) {
    const sizeUsd = Number(sizeUsdRaw);
    if (!Number.isFinite(sizeUsd) || sizeUsd <= 0) {
      return 'Optional sizeUsd must be a positive number.';
    }
    payload.sizeUsd = sizeUsd;
  }
  const plan = await callOursTool<BuildTxPlan>('build_close_position', payload, opts);
  return formatUnsignedPlan(`Close ${market}`, plan);
}

async function handleLp(parts: string[], opts?: OursMemeOptions): Promise<string> {
  const [action, market, amountRaw, account] = parts;
  if (
    (action !== 'deposit' && action !== 'withdraw') ||
    !market ||
    !amountRaw ||
    !account ||
    !EVM_ADDRESS_RE.test(account)
  ) {
    return 'Usage: /oursmeme lp <deposit|withdraw> <market> <amount|all> <0xAccount>';
  }

  if (action === 'deposit') {
    const usdc = Number(amountRaw);
    if (!Number.isFinite(usdc) || usdc <= 0) {
      return 'Deposit amount must be a positive USDC number.';
    }
    const plan = await callOursTool<BuildTxPlan>('build_deposit_lp', { market, usdc, account }, opts);
    return formatUnsignedPlan(`LP Deposit ${usdc} USDC -> ${market} (0 Lockup)`, plan);
  }

  const payload: Record<string, unknown> = { market, account };
  if (amountRaw.toLowerCase() !== 'all') {
    const shares = Number(amountRaw);
    if (!Number.isFinite(shares) || shares <= 0) {
      return 'Withdraw amount must be a positive share count or "all".';
    }
    payload.shares = shares;
  }
  const plan = await callOursTool<BuildTxPlan>('build_withdraw_lp', payload, opts);
  return formatUnsignedPlan(`LP Withdraw (${amountRaw}) <- ${market}`, plan);
}

function renderHelp(): string {
  return [
    '**OursMeme — BNB Chain Pyth Perpetuals (Non-Custodial)**',
    '11 Pyth feeds (BTC, ETH, XAU, XAG, BNB, SOL, XRP, DOGE, HYPE, TRX, PYTH) · 0.02% OI-balancing / 0.035% standard · 0% profit haircut · 0-lockup LP',
    '',
    'Market Data:',
    '  /oursmeme markets [asset]      List active markets and OI skew fee tier',
    '  /oursmeme skew [asset]         Rank top 0.02% OI-balancing skew opportunities',
    '  /oursmeme price <market>       Fetch live Pyth bid/ask/mid quote',
    '  /oursmeme account <0xAddr>     Read-only positions and open orders',
    '',
    'Unsigned Calldata Builders (No Private Keys Sent):',
    '  /oursmeme open <mkt> <long|short> <usdc> <lev> <0xAcct> [0xAgent]',
    '  /oursmeme close <mkt> <0xAcct> [sizeUsd]',
    '  /oursmeme lp deposit <mkt> <usdc> <0xAcct>',
    '  /oursmeme lp withdraw <mkt> <shares|all> <0xAcct>',
    '',
    'Network: Default endpoint targets BNB Chain Testnet (chainId 97).',
  ].join('\n');
}

export async function handleOursMemeCommand(
  args: string,
  opts?: OursMemeOptions,
): Promise<string> {
  const parts = args.trim().split(/\s+/).filter(Boolean);
  const cmd = (parts[0] || 'help').toLowerCase();

  try {
    switch (cmd) {
      case 'markets':
      case 'm':
        return await handleMarkets(parts[1], opts);
      case 'skew':
      case 'arb':
        return await handleSkew(parts[1], opts);
      case 'price':
      case 'p':
        return await handlePrice(parts[1], opts);
      case 'account':
      case 'acct':
      case 'pos':
        return await handleAccount(parts[1], opts);
      case 'open':
        return await handleOpen(parts.slice(1), opts);
      case 'close':
        return await handleClose(parts.slice(1), opts);
      case 'lp':
        return await handleLp(parts.slice(1), opts);
      case 'help':
      default:
        return renderHelp();
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return `OursMeme ${cmd} error: ${message}`;
  }
}

const skill = {
  name: 'oursmeme',
  description:
    'BNB Chain Pyth perpetual DEX intelligence (11 feeds, 0.02% OI-balancing skew) and non-custodial unsigned EVM calldata builders',
  commands: ['/oursmeme', '/ours'],
  handle: (args: string) => handleOursMemeCommand(args),
};

export default skill;
