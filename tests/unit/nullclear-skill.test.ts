import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import skill, { execute, tools } from '../../src/skills/bundled/nullclear/index.js';

const originalFetch = globalThis.fetch;
const originalApiKey = process.env.NULLCLEAR_API_KEY;
const originalApiUrl = process.env.NULLCLEAR_API_URL;

afterEach(() => {
  globalThis.fetch = originalFetch;
  if (originalApiKey === undefined) delete process.env.NULLCLEAR_API_KEY;
  else process.env.NULLCLEAR_API_KEY = originalApiKey;
  if (originalApiUrl === undefined) delete process.env.NULLCLEAR_API_URL;
  else process.env.NULLCLEAR_API_URL = originalApiUrl;
});

describe('nullclear bundled skill', () => {
  it('exports default contract and agent tools', () => {
    assert.equal(skill.name, 'nullclear');
    assert.deepEqual(skill.commands, ['/nullclear']);
    assert.equal(typeof skill.handle, 'function');
    assert.equal(tools.length, 3);
  });

  it('returns help text when invoked without args', async () => {
    const out = await execute('');
    assert.match(out, /\/nullclear guard/);
    assert.match(out, /\/nullclear scan/);
  });

  it('guards an EVM transaction and formats verdict + EIP-712 receipt', async () => {
    process.env.NULLCLEAR_API_URL = 'https://api.nullclear.dev/';
    delete process.env.NULLCLEAR_API_KEY;
    let capturedUrl = '';
    let capturedBody = '';
    globalThis.fetch = async (url, init) => {
      capturedUrl = String(url);
      capturedBody = String(init?.body ?? '');
      return new Response(
        JSON.stringify({
          recommendedAgentAction: 'ABORT_DRAINER_APPROVAL',
          chain: 'base',
          guardType: 'EVM_TX_GUARD',
          willRevert: false,
          warnings: ['UNLIMITED_APPROVAL_DETECTED'],
          provenance: { attestationSha256: '0xabc123' },
          signedReceipt: { signerAddress: '0xfd74fF802EA0E735514C070AF04E0D6528deD145' },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    };

    const out = await execute(
      'guard base 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913 0x095ea7b3 --from 0x000000000000000000000000000000000000dEaD --value 0x0',
    );
    assert.equal(capturedUrl, 'https://api.nullclear.dev/v1/guard');
    assert.equal(JSON.parse(capturedBody).from, '0x000000000000000000000000000000000000dEaD');
    assert.match(out, /ABORT_DRAINER_APPROVAL/);
    assert.match(out, /UNLIMITED_APPROVAL_DETECTED/);
    assert.match(out, /0xfd74fF802EA0E735514C070AF04E0D6528deD145/);
  });

  it('forwards Bearer NULLCLEAR_API_KEY on scan and handles 402 clearly', async () => {
    process.env.NULLCLEAR_API_KEY = 'nc_live_demo';
    let authHeader = '';
    globalThis.fetch = async (_url, init) => {
      authHeader = (init?.headers as Record<string, string>)?.Authorization ?? '';
      return new Response(JSON.stringify({ error: 'quota exceeded' }), {
        status: 402,
        headers: { 'Content-Type': 'application/json' },
      });
    };

    const out = await execute('scan base 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913');
    assert.equal(authHeader, 'Bearer nc_live_demo');
    assert.match(out, /HTTP 402/);
    assert.match(out, /NULLCLEAR_API_KEY/);
  });

  it('rejects unsupported chains cleanly', async () => {
    const out = await execute('scan mars 0x1234');
    assert.match(out, /Unsupported chain/);
  });
});
