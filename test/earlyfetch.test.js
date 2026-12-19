import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ethers } from 'ethers';
import {
  isEarlyFetchTarget, earlyPollIntervalMs, pollSignedTx,
  prepareEarlyMint, prepareEarlyMany, EARLY_FETCH_LEAD_MS,
} from '../src/earlyfetch.js';
import { mintWhenOpen } from '../src/schedule.js';

test('isEarlyFetchTarget: scatter + opensea slug saja', () => {
  assert.equal(isEarlyFetchTarget({ source: 'scatter' }), true);
  assert.equal(isEarlyFetchTarget({ source: 'opensea', slug: 'x' }), true);
  assert.equal(isEarlyFetchTarget({ source: 'opensea' }), false);
  assert.equal(isEarlyFetchTarget({ source: 'seadrop' }), false);
  assert.equal(EARLY_FETCH_LEAD_MS, 600_000);
});

test('earlyPollIntervalMs: mengecil mendekati open', () => {
  assert.equal(earlyPollIntervalMs(300_000), 5_000);
  assert.equal(earlyPollIntervalMs(30_000), 1_000);
  assert.equal(earlyPollIntervalMs(5_000), 250);
  assert.equal(earlyPollIntervalMs(-1_000), 250);
});

test('pollSignedTx: retry sampai signature terbit sebelum open', async () => {
  let calls = 0;
  const openAtMs = Date.now() + 60_000;
  const tx = await pollSignedTx(async () => {
    calls++;
    if (calls < 3) throw new Error('opensea drop: DropNotMintingError');
    return { to: '0x1', data: '0x4b61cd6f', value: 0n };
  }, { openAtMs, deadlineMs: Date.now() + 5_000 });
  assert.equal(calls, 3);
  assert.equal(tx.data, '0x4b61cd6f');
});

test('pollSignedTx: NotEligible sebelum open tetap retry, setelah open fatal', async () => {
  let calls = 0;
  const tx = await pollSignedTx(async () => {
    calls++;
    if (calls < 2) throw new Error('opensea: wallet tidak eligible (NotEligibleError)');
    return { to: '0x1', data: '0x', value: 0n };
  }, { openAtMs: Date.now() + 60_000, deadlineMs: Date.now() + 5_000 });
  assert.equal(calls, 2);
  assert.ok(tx);
  await assert.rejects(
    () => pollSignedTx(async () => { throw new Error('NotEligibleError'); },
      { openAtMs: Date.now() - 1000, deadlineMs: Date.now() + 5_000 }),
    /NotEligible/,
  );
});

test('pollSignedTx: deadline lewat -> throw dengan percobaan', async () => {
  await assert.rejects(
    () => pollSignedTx(async () => { throw new Error('DropNotMintingError'); },
      { openAtMs: Date.now() + 100, deadlineMs: Date.now() + 350 }),
    /signature belum terbit/,
  );
});

// Fake provider/signer: simulasi revert (belum buka) -> early-force.
function fakeWallet(address) {
  const signer = {
    address,
    signTransaction: async (tx) => {
      assert.equal(tx.from, undefined);
      assert.ok(tx.nonce != null && tx.chainId === 4663);
      return '0xdeadbeef';
    },
  };
  return { address, connect: () => signer };
}
const fakeProvider = {
  call: async () => { throw new Error('execution reverted: not active'); },
  getTransactionCount: async () => 7,
  getBalance: async () => ethers.parseEther('1'),
  getFeeData: async () => ({ gasPrice: 1_000_000_000n, maxFeePerGas: null, maxPriorityFeePerGas: null }),
  getBlock: async () => ({ baseFeePerGas: 1_000_000_000n }),
  send: async () => '0x0',
};

test('prepareEarlyMint: signature duluan -> sign sebelum open (early-force)', async () => {
  const target = { source: 'opensea', slug: 'talktomyhandnft', contract: '0x77a39390c62b6616cc404f32b4a4fa45e2f61ac4', chain: 'robinhood', amount: 1 };
  let fetchCalls = 0;
  const prepared = await prepareEarlyMint(target, fakeWallet('0x0000000000000000000000000000000000000002'), () => {}, {
    provider: fakeProvider,
    openAtMs: Date.now() + 60_000,
    maxPriceWei: 0n,
    fetchSignedTx: async () => {
      fetchCalls++;
      if (fetchCalls < 2) throw new Error('DropNotMintingError');
      return { to: target.contract, data: '0x4b61cd6f', value: 0n, fnLabel: 'opensea public × 1', price: 0n, erc20s: [] };
    },
  });
  assert.equal(fetchCalls, 2);
  assert.equal(prepared.mode, 'early-force');
  assert.equal(prepared.nonce, 7);
  assert.ok(prepared.rawTx && prepared.hash);
  assert.ok(prepared.preparedAt * 1000 < Date.now() + 60_000);
});

test('prepareEarlyMint: proteksi harga menolak signature mahal', async () => {
  const target = { source: 'opensea', slug: 'x', contract: '0x0000000000000000000000000000000000000001', chain: 'robinhood', amount: 1 };
  await assert.rejects(
    () => prepareEarlyMint(target, fakeWallet('0x0000000000000000000000000000000000000002'), () => {}, {
      provider: fakeProvider, openAtMs: Date.now() + 1000, maxPriceWei: 0n,
      fetchSignedTx: async () => ({ to: target.contract, data: '0x', value: ethers.parseEther('0.1'), fnLabel: 'x', price: ethers.parseEther('0.1'), erc20s: [] }),
    }),
    /proteksi harga|price/i,
  );
});

test('prepareEarlyMany: paralel, gagal per wallet tidak reject kesatuan', async () => {
  const target = { source: 'scatter', slug: 'x', contract: '0x0000000000000000000000000000000000000001', chain: 'robinhood', amount: 1 };
  const wallets = [fakeWallet('0x0000000000000000000000000000000000000002'), fakeWallet('0x0000000000000000000000000000000000000003')];
  let n = 0;
  const results = await prepareEarlyMany(target, wallets, () => {}, {
    provider: fakeProvider, openAtMs: Date.now() + 1000, maxPriceWei: 0n, deadlineMs: Date.now() + 300,
    fetchSignedTx: async () => {
      n++;
      if (n === 1) return { to: target.contract, data: '0x', value: 0n, fnLabel: 'scatter', price: 0n, erc20s: [] };
      throw new Error('DropNotMintingError');
    },
  });
  assert.equal(results.filter((r) => r.status !== 'error').length, 1);
  assert.equal(results.filter((r) => r.status === 'error').length, 1);
});

test('mintWhenOpen v2.5: OS2 early-fetch pre-sign sebelum open, fire tepat open', async () => {
  const openAt = Math.floor(Date.now() / 1000) + 2;
  const target = { contract: '0x0000000000000000000000000000000000000001', chain: 'robinhood', amount: 1, source: 'opensea', slug: 'x' };
  const wallets = [{ address: '0x0000000000000000000000000000000000000002' }];
  let earlyAt = 0; let fireAt = 0; let mintOneCalls = 0;
  const results = await mintWhenOpen(target, wallets, () => {}, {
    startAtUnix: openAt, maxPriceWei: 0n, earlyLeadMs: 1500,
    prepareEarlyMany: async () => { earlyAt = Date.now(); return [{ wallet: wallets[0].address, hash: '0xabc' }]; },
    fireManyBumped: async (prepared) => { fireAt = Date.now(); return prepared.map((p) => ({ ...p, status: 'success' })); },
    mintOne: async () => { mintOneCalls++; throw new Error('should not be called'); },
  });
  assert.ok(earlyAt < openAt * 1000, 'early-fetch sebelum open');
  assert.ok(fireAt >= openAt * 1000 && fireAt - openAt * 1000 < 250);
  assert.equal(mintOneCalls, 0);
  assert.equal(results[0].status, 'success');
});

test('mintWhenOpen v2.5: early-fetch gagal semua -> fallback mintOne lama', async () => {
  const openAt = Math.floor(Date.now() / 1000) + 1;
  const target = { contract: '0x0000000000000000000000000000000000000001', chain: 'robinhood', amount: 1, source: 'scatter' };
  const wallets = [{ address: '0x0000000000000000000000000000000000000002' }];
  let mintOneCalls = 0;
  const results = await mintWhenOpen(target, wallets, () => {}, {
    startAtUnix: openAt, maxPriceWei: 0n, earlyLeadMs: 800, pollMs: 10,
    prepareEarlyMany: async () => [{ wallet: wallets[0].address, status: 'error', error: 'signature belum terbit' }],
    fireManyBumped: async () => { throw new Error('should not fire'); },
    mintOne: async () => { mintOneCalls++; return { status: 'success' }; },
  });
  assert.equal(mintOneCalls, 1);
  assert.equal(results[0].status, 'success');
});
