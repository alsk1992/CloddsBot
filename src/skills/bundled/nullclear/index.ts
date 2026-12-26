/**
 * NullClear Skill - Non-custodial 7-chain pre-sign transaction firewall
 *
 * Complements /audit (GoPlus token scans) with recursive calldata/EIP-712
 * decoding, stateful eth_simulateV1 / Solana wire-tx simulation, proxy &
 * bytecode inspection, and multi-oracle honeypot consensus.
 *
 * Commands:
 * /nullclear guard <chain> <to> <data> [--from 0x...] [--value 0x0]
 * /nullclear guard solana <base64-wire-tx>
 * /nullclear scan [chain] <address>
 * /nullclear inspect [chain] <address>
 * /nullclear decode [chain] <hex-calldata-or-revert>
 * /nullclear help
 */

const DEFAULT_BASE_URL = 'https://api.nullclear.dev';
const DEFAULT_TIMEOUT_MS = 15_000;

export const SUPPORTED_CHAINS = [
  'base',
  'eth',
  'arbitrum',
  'optimism',
  'polygon',
  'bsc',
  'solana',
] as const;

export type NullClearChain = (typeof SUPPORTED_CHAINS)[number];

const CHAIN_ALIASES: Record<string, NullClearChain> = {
  base: 'base',
  eth: 'eth',
  ethereum: 'eth',
  mainnet: 'eth',
  arb: 'arbitrum',
  arbitrum: 'arbitrum',
  op: 'optimism',
  optimism: 'optimism',
  poly: 'polygon',
  polygon: 'polygon',
  matic: 'polygon',
  bsc: 'bsc',
  bnb: 'bsc',
  sol: 'solana',
  solana: 'solana',
};

const HELP = `NullClear — 7-chain pre-sign transaction firewall & calldata decoder

Usage:
  /nullclear guard <chain> <to> <data> [--from 0x...] [--value 0x0]
  /nullclear guard solana <base64-wire-tx>
  /nullclear scan [chain] <address>
  /nullclear inspect [chain] <address>
  /nullclear decode [chain] <hex-calldata-or-revert>
  /nullclear help

Chains: base, eth, arbitrum, optimism, polygon, bsc, solana

Auth:
  No API key required for the free tier (10 calls/day/IP).
  Set NULLCLEAR_API_KEY="nc_live_..." for higher limits.

Examples:
  /nullclear scan base 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913
  /nullclear inspect base 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913
  /nullclear guard base 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913 0x095ea7b3...
  /nullclear decode base 0x095ea7b3...`;

function getBaseUrl(): string {
  const raw = process.env.NULLCLEAR_API_URL?.trim();
  return raw ? raw.replace(/\/+$/, '') : DEFAULT_BASE_URL;
}

function normalizeChain(input: string): NullClearChain | null {
  return CHAIN_ALIASES[input.toLowerCase()] ?? null;
}

function detectChain(address: string): NullClearChain {
  if (address.startsWith('0x') && address.length === 42) return 'base';
  if (!address.startsWith('0x') && address.length >= 32 && address.length <= 44) return 'solana';
  return 'base';
}

function buildHeaders(hasBody: boolean): Record<string, string> {
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (hasBody) headers['Content-Type'] = 'application/json';
  const apiKey = process.env.NULLCLEAR_API_KEY?.trim();
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
  return headers;
}

async function callApi(
  path: string,
  method: 'GET' | 'POST',
  body?: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), DEFAULT_TIMEOUT_MS);

  try {
    const res = await fetch(`${getBaseUrl()}${path}`, {
      method,
      headers: buildHeaders(method === 'POST'),
      body: method === 'POST' ? JSON.stringify(body ?? {}) : undefined,
      signal: controller.signal,
    });

    const text = await res.text();
    let parsed: Record<string, unknown>;
    try {
      parsed = text ? (JSON.parse(text) as Record<string, unknown>) : {};
    } catch {
      parsed = { raw: text };
    }

    if (!res.ok) {
      if (res.status === 402) {
        throw new Error(
          'HTTP 402 — free tier limit reached (10/day/IP). Set NULLCLEAR_API_KEY with an nc_live_... pass from https://api.nullclear.dev/v1/pass/buy',
        );
      }
      const msg = typeof parsed.error === 'string' ? parsed.error : `HTTP ${res.status} ${res.statusText}`;
      throw new Error(msg);
    }

    return parsed;
  } finally {
    clearTimeout(timeout);
  }
}

function parseFlag(tokens: string[], flag: string): string | undefined {
  const idx = tokens.indexOf(flag);
  if (idx === -1 || idx + 1 >= tokens.length) return undefined;
  return tokens[idx + 1];
}

function formatGuardResult(data: Record<string, unknown>): string {
  const lines: string[] = ['NullClear Pre-Sign Guard', '='.repeat(40)];
  if (data.recommendedAgentAction) lines.push(`Action:    ${String(data.recommendedAgentAction)}`);
  if (data.chain) lines.push(`Chain:     ${String(data.chain)}`);
  if (data.guardType) lines.push(`Type:      ${String(data.guardType)}`);
  if (typeof data.willRevert === 'boolean') lines.push(`Reverts:   ${data.willRevert ? 'YES' : 'No'}`);
  if (data.estimatedGas !== undefined) lines.push(`Est. Gas:  ${String(data.estimatedGas)}`);
  if (Array.isArray(data.warnings) && data.warnings.length > 0) {
    lines.push(`Warnings:  ${data.warnings.map(String).join(', ')}`);
  }
  const prov = data.provenance as Record<string, unknown> | undefined;
  if (prov?.attestationSha256) {
    lines.push(`Attest:    ${String(prov.attestationSha256)}`);
  }
  const receipt = data.signedReceipt as Record<string, unknown> | undefined;
  if (receipt?.signerAddress) {
    lines.push(`Receipt:   EIP-712 signed by ${String(receipt.signerAddress)}`);
  }
  return lines.join('\n');
}

function formatScanResult(data: Record<string, unknown>): string {
  const lines: string[] = ['NullClear Token Scan', '='.repeat(40)];
  if (data.symbol || data.name) {
    lines.push(`Token:     ${String(data.name ?? '?')} (${String(data.symbol ?? '?')})`);
  }
  if (data.chain) lines.push(`Chain:     ${String(data.chain)}`);
  if (data.address) lines.push(`Address:   ${String(data.address)}`);
  if (data.score !== undefined) lines.push(`Score:     ${String(data.score)}/100`);
  if (data.verdict) lines.push(`Verdict:   ${String(data.verdict)}`);
  if (data.recommendedAgentAction) lines.push(`Action:    ${String(data.recommendedAgentAction)}`);
  if (typeof data.isHoneypot === 'boolean') lines.push(`Honeypot:  ${data.isHoneypot ? 'YES' : 'No'}`);
  if (data.buyTaxPercent !== undefined || data.sellTaxPercent !== undefined) {
    lines.push(`Taxes:     buy ${String(data.buyTaxPercent ?? '?')}% / sell ${String(data.sellTaxPercent ?? '?')}%`);
  }
  if (typeof data.isProxy === 'boolean') lines.push(`Proxy:     ${data.isProxy ? 'YES' : 'No'}`);
  return lines.join('\n');
}

function formatInspectResult(data: Record<string, unknown>): string {
  const lines: string[] = ['NullClear Contract Inspect', '='.repeat(40)];
  if (data.chain) lines.push(`Chain:     ${String(data.chain)}`);
  if (data.address) lines.push(`Address:   ${String(data.address)}`);
  if (typeof data.isProxy === 'boolean') {
    const proxyType = data.proxyType ? ` (${String(data.proxyType)})` : '';
    lines.push(`Proxy:     ${data.isProxy ? 'YES' : 'No'}${proxyType}`);
  }
  if (data.implementationAddress) lines.push(`Impl:      ${String(data.implementationAddress)}`);
  if (data.functionSelectorsCount !== undefined) {
    lines.push(`Selectors: ${String(data.functionSelectorsCount)}`);
  }
  if (typeof data.hasSelfDestruct === 'boolean') {
    lines.push(`SelfDestr: ${data.hasSelfDestruct ? 'YES' : 'No'}`);
  }
  if (typeof data.hasDelegateCall === 'boolean') {
    lines.push(`Delegate:  ${data.hasDelegateCall ? 'YES' : 'No'}`);
  }
  return lines.join('\n');
}

async function handleGuard(tokens: string[]): Promise<string> {
  if (tokens.length < 2) {
    return 'Usage:\n  /nullclear guard <chain> <to> <data> [--from 0x...] [--value 0x0]\n  /nullclear guard solana <base64-wire-tx>';
  }

  const chain = normalizeChain(tokens[0]);
  if (!chain) {
    return `Unsupported chain "${tokens[0]}". Supported: ${SUPPORTED_CHAINS.join(', ')}`;
  }

  if (chain === 'solana') {
    const result = await callApi('/v1/guard', 'POST', {
      chain: 'solana',
      transaction: tokens[1],
    });
    return formatGuardResult(result);
  }

  if (tokens.length < 3) {
    return 'Usage: /nullclear guard <chain> <to> <data> [--from 0x...] [--value 0x0]';
  }

  const body: Record<string, unknown> = {
    chain,
    to: tokens[1],
    data: tokens[2],
  };
  const from = parseFlag(tokens, '--from');
  const value = parseFlag(tokens, '--value');
  if (from) body.from = from;
  if (value) body.value = value;

  const result = await callApi('/v1/guard', 'POST', body);
  return formatGuardResult(result);
}

async function handleChainAddressCommand(
  verb: 'scan' | 'inspect',
  tokens: string[],
): Promise<string> {
  if (tokens.length === 0) {
    return `Usage: /nullclear ${verb} [chain] <address>`;
  }

  let chain: NullClearChain;
  let address: string;
  if (tokens.length >= 2) {
    const parsed = normalizeChain(tokens[0]);
    if (!parsed) {
      return `Unsupported chain "${tokens[0]}". Supported: ${SUPPORTED_CHAINS.join(', ')}`;
    }
    chain = parsed;
    address = tokens[1];
  } else {
    address = tokens[0];
    chain = detectChain(address);
  }

  const path = `/v1/${verb}/${encodeURIComponent(chain)}/${encodeURIComponent(address)}`;
  const result = await callApi(path, 'GET');
  return verb === 'scan' ? formatScanResult(result) : formatInspectResult(result);
}

async function handleDecode(tokens: string[]): Promise<string> {
  if (tokens.length === 0) {
    return 'Usage: /nullclear decode [chain] <hex-calldata-or-revert>';
  }

  let chain: NullClearChain = 'base';
  let input: string;
  if (tokens.length >= 2) {
    const parsed = normalizeChain(tokens[0]);
    if (!parsed) {
      return `Unsupported chain "${tokens[0]}". Supported: ${SUPPORTED_CHAINS.join(', ')}`;
    }
    chain = parsed;
    input = tokens[1];
  } else {
    input = tokens[0];
  }

  const result = await callApi('/v1/decode', 'POST', { chain, input });
  return `NullClear Decode (${chain})\n${'='.repeat(40)}\n${JSON.stringify(result, null, 2)}`;
}

export async function execute(args: string): Promise<string> {
  const tokens = args.trim().split(/\s+/).filter(Boolean);
  const cmd = (tokens[0] || 'help').toLowerCase();
  const rest = tokens.slice(1);

  try {
    switch (cmd) {
      case 'guard':
        return await handleGuard(rest);
      case 'scan':
        return await handleChainAddressCommand('scan', rest);
      case 'inspect':
        return await handleChainAddressCommand('inspect', rest);
      case 'decode':
        return await handleDecode(rest);
      case 'help':
      default:
        return HELP;
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return `NullClear error: ${message}`;
  }
}

export const tools = [
  {
    name: 'nullclear_guard',
    description:
      'Run NullClear pre-sign transaction firewall on an EVM tx, EIP-712 typedData payload, or Solana wire transaction before signing.',
    parameters: {
      type: 'object',
      properties: {
        chain: { type: 'string', enum: [...SUPPORTED_CHAINS], description: 'Target chain (default: base)' },
        from: { type: 'string', description: 'Caller EVM address' },
        to: { type: 'string', description: 'Target contract address (EVM)' },
        data: { type: 'string', description: 'Hex calldata (EVM)' },
        value: { type: 'string', description: 'Wei value (hex or decimal string)' },
        typedData: { type: 'object', description: 'EIP-712 typed data payload to audit' },
        transaction: { type: 'string', description: 'Base64 Solana wire transaction' },
      },
      required: ['chain'],
    },
    execute: async (params: Record<string, unknown>) => {
      const chain = normalizeChain(String(params.chain ?? 'base'));
      if (!chain) return `Unsupported chain. Supported: ${SUPPORTED_CHAINS.join(', ')}`;
      const result = await callApi('/v1/guard', 'POST', { ...params, chain });
      return JSON.stringify(result, null, 2);
    },
  },
  {
    name: 'nullclear_scan',
    description: 'Scan a token for honeypots, buy/sell taxes, proxy risks, and Token-2022 extensions via NullClear.',
    parameters: {
      type: 'object',
      properties: {
        chain: { type: 'string', enum: [...SUPPORTED_CHAINS], description: 'Target chain' },
        address: { type: 'string', description: 'Token contract or Solana mint address' },
      },
      required: ['chain', 'address'],
    },
    execute: async (params: { chain: string; address: string }) => {
      const chain = normalizeChain(params.chain);
      if (!chain) return `Unsupported chain. Supported: ${SUPPORTED_CHAINS.join(', ')}`;
      const result = await callApi(
        `/v1/scan/${encodeURIComponent(chain)}/${encodeURIComponent(params.address)}`,
        'GET',
      );
      return JSON.stringify(result, null, 2);
    },
  },
  {
    name: 'nullclear_inspect',
    description: 'Inspect a smart contract proxy implementation, Sourcify v2 ABI selectors, and CFG risk opcodes via NullClear.',
    parameters: {
      type: 'object',
      properties: {
        chain: { type: 'string', enum: [...SUPPORTED_CHAINS], description: 'Target chain' },
        address: { type: 'string', description: 'Contract address' },
      },
      required: ['chain', 'address'],
    },
    execute: async (params: { chain: string; address: string }) => {
      const chain = normalizeChain(params.chain);
      if (!chain) return `Unsupported chain. Supported: ${SUPPORTED_CHAINS.join(', ')}`;
      const result = await callApi(
        `/v1/inspect/${encodeURIComponent(chain)}/${encodeURIComponent(params.address)}`,
        'GET',
      );
      return JSON.stringify(result, null, 2);
    },
  },
];

export default {
  name: 'nullclear',
  description: 'NullClear - 7-chain pre-sign transaction firewall, calldata decoder, proxy inspector, and honeypot scanner',
  commands: ['/nullclear'],
  handle: execute,
  tools,
};
