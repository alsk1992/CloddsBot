import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Wallet } from 'ethers';
import {
  buildSignedOrder,
  buildSignedOrderV2,
  getOrderAmounts,
  OrderValidationError,
  SignatureType,
  CTF_EXCHANGE_V2,
} from '../../src/utils/polymarket-order-signer';
import { createExecutionService } from '../../src/execution';

const TEST_PRIVATE_KEY = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const SAMPLE_TOKEN_ID = '21742633143463906290569050155826241533067272736897614950488156847949938836455';

describe('Polymarket tick-size precision & bounds (0.1, 0.01, 0.001, 0.0001)', () => {
  it('preserves 3-decimal (0.001) and 4-decimal (0.0001) prices without rounding to 2 decimals', async () => {
    const buy001 = getOrderAmounts(0.505, 1000, 'buy', '0.001');
    assert.equal(buy001.makerAmount, '505000000');
    assert.equal(buy001.takerAmount, '1000000000');

    const sell001 = getOrderAmounts(0.504, 1000, 'sell', '0.001');
    assert.equal(sell001.makerAmount, '1000000000');
    assert.equal(sell001.takerAmount, '504000000');

    const signed = buildSignedOrderV2(
      { tokenId: SAMPLE_TOKEN_ID, price: 0.505, size: 1000, side: 'buy', tickSize: '0.001' },
      { privateKey: TEST_PRIVATE_KEY, signatureType: SignatureType.EOA },
    );
    assert.equal(signed.order.makerAmount, '505000000');
    assert.equal(signed.order.takerAmount, '1000000000');

    const wallet = new Wallet(TEST_PRIVATE_KEY);
    const refSig = await wallet.signTypedData(
      { name: 'Polymarket CTF Exchange', version: '2', chainId: 137, verifyingContract: CTF_EXCHANGE_V2 },
      {
        Order: [
          { name: 'salt', type: 'uint256' },
          { name: 'maker', type: 'address' },
          { name: 'signer', type: 'address' },
          { name: 'tokenId', type: 'uint256' },
          { name: 'makerAmount', type: 'uint256' },
          { name: 'takerAmount', type: 'uint256' },
          { name: 'side', type: 'uint8' },
          { name: 'signatureType', type: 'uint8' },
          { name: 'timestamp', type: 'uint256' },
          { name: 'metadata', type: 'bytes32' },
          { name: 'builder', type: 'bytes32' },
        ],
      },
      {
        salt: signed.order.salt.toString(),
        maker: signed.order.maker,
        signer: signed.order.signer,
        tokenId: signed.order.tokenId,
        makerAmount: signed.order.makerAmount,
        takerAmount: signed.order.takerAmount,
        side: 0,
        signatureType: signed.order.signatureType,
        timestamp: signed.order.timestamp,
        metadata: signed.order.metadata,
        builder: signed.order.builder,
      },
    );
    assert.equal(signed.order.signature.toLowerCase(), refSig.toLowerCase());
  });

  it('accepts sub-cent (0.006) and >0.99 (0.9995) prices when tickSize permits, and enforces [tick, 1 - tick]', () => {
    const subCentV1 = buildSignedOrder(
      { tokenId: SAMPLE_TOKEN_ID, price: 0.006, size: 500, side: 'buy', tickSize: '0.001' },
      { privateKey: TEST_PRIVATE_KEY, signatureType: SignatureType.EOA },
    );
    assert.equal(subCentV1.order.makerAmount, '3000000');
    assert.equal(subCentV1.order.takerAmount, '500000000');

    const highProbV2 = buildSignedOrderV2(
      { tokenId: SAMPLE_TOKEN_ID, price: 0.9995, size: 100, side: 'buy', tickSize: '0.0001' },
      { privateKey: TEST_PRIVATE_KEY, signatureType: SignatureType.EOA },
    );
    assert.equal(highProbV2.order.makerAmount, '99950000');
    assert.equal(highProbV2.order.takerAmount, '100000000');

    // Default 0.01 tick still rejects 0.006
    assert.throws(
      () =>
        buildSignedOrderV2(
          { tokenId: SAMPLE_TOKEN_ID, price: 0.006, size: 500, side: 'buy' },
          { privateKey: TEST_PRIVATE_KEY },
        ),
      OrderValidationError,
    );

    // 0.1 tick enforces [0.1, 0.9] and 3-decimal USDC amount precision
    const coarse = getOrderAmounts(0.3, 10.55, 'buy', '0.1');
    assert.equal(coarse.makerAmount, '3165000');
    assert.throws(
      () =>
        buildSignedOrderV2(
          { tokenId: SAMPLE_TOKEN_ID, price: 0.95, size: 10, side: 'buy', tickSize: '0.1' },
          { privateKey: TEST_PRIVATE_KEY },
        ),
      OrderValidationError,
    );
  });

  it('allows valid sub-cent Polymarket orders through execution service pre-trade validation', async () => {
    const service = createExecutionService({ dryRun: true });
    const res = await service.buyLimit({
      platform: 'polymarket',
      marketId: 'market-subcent',
      tokenId: SAMPLE_TOKEN_ID,
      price: 0.006,
      size: 500,
    });
    assert.equal(res.success, true);

    // Non-Polymarket venues still enforce [0.01, 0.99]
    const kalshiRes = await service.buyLimit({
      platform: 'kalshi',
      marketId: 'KX-SUBCENT',
      outcome: 'yes',
      price: 0.006,
      size: 500,
    });
    assert.equal(kalshiRes.success, false);
    assert.match(kalshiRes.error ?? '', /out of range \[0\.01, 0\.99\]/);
  });
});
