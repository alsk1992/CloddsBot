import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import skill, {
  evaluateOiSkew,
  handleOursMemeCommand,
} from '../../src/skills/bundled/oursmeme/index';

function mockFetch(routes: Record<string, unknown>): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const tool = url.split('/api/agent/tools/')[1] || '';
    const data = routes[tool];
    if (data === undefined) {
      return new Response(JSON.stringify({ code: 404, msg: `unmocked tool ${tool}` }), {
        status: 404,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    const body = typeof data === 'function' ? data(JSON.parse(String(init?.body || '{}'))) : data;
    return new Response(JSON.stringify({ code: 0, data: body }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as typeof fetch;
}

describe('oursmeme bundled skill', () => {
  it('exports expected CloddsBot skill metadata', () => {
    assert.equal(skill.name, 'oursmeme');
    assert.ok(skill.commands.includes('/oursmeme'));
    assert.equal(typeof skill.handle, 'function');
  });

  it('evaluates 0.02% OI-balancing vs 0.035% standard fee tiers accurately', () => {
    const longMinority = evaluateOiSkew(32.5);
    assert.equal(longMinority.side, 'long');
    assert.equal(longMinority.feeBps, 2);

    const shortMinority = evaluateOiSkew(71.0);
    assert.equal(shortMinority.side, 'short');
    assert.equal(shortMinority.feeBps, 2);

    const balanced = evaluateOiSkew(50.0);
    assert.equal(balanced.side, 'either');
    assert.equal(balanced.feeBps, 3.5);
  });

  it('lists markets and ranks skew opportunities', async () => {
    const fetchImpl = mockFetch({
      list_markets: {
        markets: [
          { slug: 'btc-usdc', under: 'BTC', longPct: 68.4, fundingHourly: 0.00012, maxLev: 100 },
          { slug: 'xau-usdc', under: 'XAU', longPct: 24.0, fundingHourly: -0.00009, maxLev: 50 },
        ],
      },
    });

    const out = await handleOursMemeCommand('skew', { fetchImpl });
    assert.match(out, /xau-usdc \[XAU\]: Long minority/);
    assert.match(out, /btc-usdc \[BTC\]: Short minority/);
    assert.ok(out.indexOf('xau-usdc') < out.indexOf('btc-usdc'));
  });

  it('formats live Pyth bid/ask/mid quote and spread', async () => {
    const fetchImpl = mockFetch({
      get_price: { bid: 3120.25, ask: 3120.75, mid: 3120.5 },
    });
    const out = await handleOursMemeCommand('price xau-usdc', { fetchImpl });
    assert.match(out, /Bid: \$3120\.2500/);
    assert.match(out, /Ask: \$3120\.7500/);
    assert.match(out, /Spread: 1\.60 bps/);
  });

  it('builds non-custodial unsigned open-position calldata with SubaccountRouter agent', async () => {
    let capturedPayload: Record<string, unknown> = {};
    const fetchImpl = mockFetch({
      build_open_position: (payload: Record<string, unknown>) => {
        capturedPayload = payload;
        return {
          summary: 'Open 5x LONG on btc-usdc',
          estimatedPrice: 95000,
          effectiveLeverage: 5,
          signer: payload.agent,
          steps: [
            {
              step: 1,
              description: 'Execute subaccount order',
              chainId: 97,
              to: '0x2222222222222222222222222222222222222222',
              data: '0x12345678deadbeef',
              value: '1000000000000000',
              maxGasPriceWei: '5000000000',
            },
          ],
        };
      },
    });

    const acct = '0x1111111111111111111111111111111111111111';
    const agent = '0x3333333333333333333333333333333333333333';
    const out = await handleOursMemeCommand(`open btc-usdc long 50 5 ${acct} ${agent}`, { fetchImpl });

    assert.equal(capturedPayload.isLong, true);
    assert.equal(capturedPayload.collateralUsdc, 50);
    assert.equal(capturedPayload.leverage, 5);
    assert.equal(capturedPayload.account, acct);
    assert.equal(capturedPayload.agent, agent);
    assert.match(out, /Unsigned EVM Calldata/);
    assert.match(out, /chainId=97/);
    assert.match(out, /selector=0x12345678/);
    assert.match(out, /maxGasPriceWei=5000000000/);
  });

  it('rejects invalid EVM addresses before issuing requests', async () => {
    const out = await handleOursMemeCommand('open btc-usdc long 50 5 not-an-address');
    assert.match(out, /Usage: \/oursmeme open/);
  });

  it('builds zero-lockup LP deposit calldata', async () => {
    const fetchImpl = mockFetch({
      build_deposit_lp: {
        summary: 'Deposit 100 USDC into btc-usdc MLV',
        steps: [
          {
            step: 1,
            chainId: 97,
            to: '0x4444444444444444444444444444444444444444',
            data: '0x095ea7b30000',
            value: '0',
          },
        ],
      },
    });
    const out = await handleOursMemeCommand(
      'lp deposit btc-usdc 100 0x1111111111111111111111111111111111111111',
      { fetchImpl },
    );
    assert.match(out, /LP Deposit 100 USDC/);
    assert.match(out, /selector=0x095ea7b3/);
  });

  it('renders help text by default', async () => {
    const out = await handleOursMemeCommand('help');
    assert.match(out, /11 Pyth feeds/);
    assert.match(out, /BNB Chain Testnet \(chainId 97\)/);
  });
});
