import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ethers } from 'ethers';
import {
  isEarlyFetchTarget, earlyPollIntervalMs, earlyStaggerMs, pollSignedTx,
  prepareEarlyMint, prepareEarlyMany, runEarlyFetchRace, fetchSignedTx,
  raceGasConfig, EARLY_FETCH_LEAD_MS,
} from '../src/earlyfetch.js';
import { noteServerDate, getServerOffsetMs, __resetServerOffset } from '../src/opensea-drop.js';
import { mintWhenOpen } from '../src/schedule.js';

test('isEarlyFetchTarget: scatter + opensea slug saja', () => {
  assert.equal(isEarlyFetchTarget({ source: 'scatter' }), true);
  assert.equal(isEarlyFetchTarget({ source: 'opensea', slug: 'x' }), true);
  assert.equal(isEarlyFetchTarget({ source: 'opensea' }), false);
  assert.equal(isEarlyFetchTarget({ source: 'seadrop' }), false);
  assert.equal(EARLY_FETCH_LEAD_MS, 600_000);
});

test('earlyStaggerMs: mengecil mendekati open (jendela panas 150ms)', () => {
  assert.equal(earlyStaggerMs(300_000), 5_000);
  assert.equal(earlyStaggerMs(30_000), 1_000);
  assert.equal(earlyStaggerMs(5_000), 150);
  assert.equal(earlyStaggerMs(-1_000), 150);
  assert.equal(earlyPollIntervalMs, earlyStaggerMs);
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

test('mintWhenOpen v2.6: OS2 race fire-as-ready, tanpa fallback', async () => {
  const openAt = Math.floor(Date.now() / 1000) + 2;
  const target = { contract: '0x0000000000000000000000000000000000000001', chain: 'robinhood', amount: 1, source: 'opensea', slug: 'x' };
  const wallets = [{ address: '0x0000000000000000000000000000000000000002' }];
  let raceAt = 0; let mintOneCalls = 0;
  const results = await mintWhenOpen(target, wallets, () => {}, {
    startAtUnix: openAt, maxPriceWei: 0n, earlyLeadMs: 1500,
    runEarlyFetchRace: async () => { raceAt = Date.now(); return [{ wallet: wallets[0].address, status: 'success', hash: '0xabc' }]; },
    mintOne: async () => { mintOneCalls++; throw new Error('should not be called'); },
  });
  assert.ok(raceAt < openAt * 1000, 'race mulai sebelum open');
  assert.equal(mintOneCalls, 0);
  assert.equal(results[0].status, 'success');
});

test('mintWhenOpen v2.6: race gagal phase prepare -> fallback mintOne', async () => {
  const openAt = Math.floor(Date.now() / 1000) + 1;
  const target = { contract: '0x0000000000000000000000000000000000000001', chain: 'robinhood', amount: 1, source: 'scatter' };
  const wallets = [{ address: '0x0000000000000000000000000000000000000002' }];
  let mintOneCalls = 0;
  const results = await mintWhenOpen(target, wallets, () => {}, {
    startAtUnix: openAt, maxPriceWei: 0n, earlyLeadMs: 800, pollMs: 10,
    runEarlyFetchRace: async () => [{ wallet: wallets[0].address, status: 'error', phase: 'prepare', error: 'signature belum terbit' }],
    mintOne: async () => { mintOneCalls++; return { status: 'success' }; },
  });
  assert.equal(mintOneCalls, 1);
  assert.equal(results[0].status, 'success');
});

test('mintWhenOpen v2.6: race gagal phase fire -> TIDAK fallback (anti dobel)', async () => {
  const openAt = Math.floor(Date.now() / 1000) + 1;
  const target = { contract: '0x0000000000000000000000000000000000000001', chain: 'robinhood', amount: 1, source: 'scatter' };
  const wallets = [{ address: '0x0000000000000000000000000000000000000002' }];
  let mintOneCalls = 0;
  const results = await mintWhenOpen(target, wallets, () => {}, {
    startAtUnix: openAt, maxPriceWei: 0n, earlyLeadMs: 800, pollMs: 10,
    runEarlyFetchRace: async () => [{ wallet: wallets[0].address, status: 'error', phase: 'fire', error: 'tx revert: sold out' }],
    mintOne: async () => { mintOneCalls++; return { status: 'success' }; },
  });
  assert.equal(mintOneCalls, 0);
  assert.equal(results[0].status, 'error');
});

test('pollSignedTx hedged: poll lambat tidak menahan deteksi sukses', async () => {
  // Poll pertama hang 2s, poll berikutnya (stagger 50ms) sukses cepat.
  // Sekuensial v2.5.0 akan menunggu 2s; hedged harus < 1s.
  let calls = 0;
  const t0 = Date.now();
  const tx = await pollSignedTx(async () => {
    calls++;
    if (calls === 1) { await new Promise((r) => setTimeout(r, 2_000)); throw new Error('DropNotMintingError'); }
    return { to: '0x1', data: '0x4b61cd6f', value: 0n };
  }, { openAtMs: Date.now() + 5_000, deadlineMs: Date.now() + 5_000, staggerMs: 50 });
  assert.ok(tx);
  assert.ok(Date.now() - t0 < 1_000, `hedged harus cepat, aktual ${Date.now() - t0}ms`);
  assert.ok(calls >= 2);
});

test('pollSignedTx hedged: cap in-flight dihormati', async () => {
  let inflight = 0; let maxSeen = 0;
  await assert.rejects(
    () => pollSignedTx(async () => {
      inflight++; maxSeen = Math.max(maxSeen, inflight);
      await new Promise((r) => setTimeout(r, 120));
      inflight--;
      throw new Error('DropNotMintingError');
    }, { openAtMs: Date.now() + 5_000, deadlineMs: Date.now() + 600, staggerMs: 20, maxInflight: 3 }),
    /signature belum terbit/,
  );
  assert.ok(maxSeen <= 3, `max in-flight ${maxSeen} > cap 3`);
});

test('fetchSignedTx auth-first: cookie ada -> tepat 1 request, tanpa unauth dulu', async () => {
  const target = { source: 'opensea', slug: 'x', contract: '0x0000000000000000000000000000000000000001', chain: 'robinhood' };
  const seen = [];
  const built = await fetchSignedTx(target, { address: '0x0000000000000000000000000000000000000002' }, 1, () => {}, {
    cookie: 'access_token=abc',
    buildOpenseaMint: async (args) => {
      seen.push(args.cookie ?? null);
      return { to: target.contract, data: '0x4b61cd6f', value: 0n, stageType: 'SIGNED_PRESALE', stageIndex: 1 };
    },
  });
  assert.deepEqual(seen, ['access_token=abc']);
  assert.equal(built.stageType, 'SIGNED_PRESALE');
});

test('runEarlyFetchRace: wallet cepat fire tanpa menunggu wallet lambat', async () => {
  const target = { source: 'opensea', slug: 'x', contract: '0x0000000000000000000000000000000000000001', chain: 'robinhood', amount: 1 };
  const wallets = [
    { address: '0x0000000000000000000000000000000000000002' },
    { address: '0x0000000000000000000000000000000000000003' },
  ];
  const fireTimes = {};
  const t0 = Date.now();
  const results = await runEarlyFetchRace(target, wallets, () => {}, {
    openAtMs: Date.now() - 1000, // sudah buka
    warm: async () => {},
    getServerOffsetMs: () => null,
    prepareEarlyMint: async (t, w) => {
      if (w.address.endsWith('3')) await new Promise((r) => setTimeout(r, 800));
      return { wallet: w.address, contract: t.contract, chain: t.chain, amount: 1, fn: 'x', priceEth: '0', hash: '0xabc' };
    },
    fireWithBump: async (prepared, w) => {
      fireTimes[w.address] = Date.now() - t0;
      return { hash: '0xabc', receipt: { blockNumber: 1, gasUsed: 21000n, status: 1 } };
    },
  });
  assert.equal(results.filter((r) => r.status === 'success').length, 2);
  assert.ok(fireTimes[wallets[0].address] < 400, `wallet cepat fire di ${fireTimes[wallets[0].address]}ms, tidak ditahan barrier`);
  assert.ok(fireTimes[wallets[1].address] >= 800);
});

test('prepareEarlyMint jendela panas: sign dari precompute tanpa simulasi', async () => {
  const target = { source: 'opensea', slug: 'x', contract: '0x0000000000000000000000000000000000000001', chain: 'robinhood', amount: 1 };
  let simCalls = 0;
  const provider = { ...fakeProvider, call: async () => { simCalls++; throw new Error('revert'); } };
  const prepared = await prepareEarlyMint(target, fakeWallet('0x0000000000000000000000000000000000000002'), () => {}, {
    provider,
    openAtMs: Date.now() + 1_000, // jendela panas
    maxPriceWei: 0n,
    cookie: 'access_token=abc',
    fetchSignedTx: async () => ({ to: target.contract, data: '0x4b61cd6f', value: 0n, fnLabel: 'opensea presale × 1', price: 0n, erc20s: [] }),
  });
  assert.equal(prepared.mode, 'race');
  assert.equal(simCalls, 0, 'tidak ada simulasi di jendela panas');
  assert.equal(prepared.nonce, 7);
});

test('raceGasConfig: priority multiplier minimal x5', () => {
  const cfg = raceGasConfig({ priorityMultiplier: { num: 3n, den: 1n } });
  assert.equal(Number(cfg.priorityMultiplier.num) / Number(cfg.priorityMultiplier.den), 5);
  const cfg2 = raceGasConfig({ priorityMultiplier: { num: 9n, den: 1n } });
  assert.equal(Number(cfg2.priorityMultiplier.num), 9);
});

test('server offset: median sampel header Date', () => {
  __resetServerOffset();
  const base = Date.now();
  for (let i = 0; i < 3; i++) {
    // Server 5 detik lebih cepat dari lokal.
    noteServerDate(new Date(base + 5_000).toUTCString(), base, base + 100);
  }
  const offset = getServerOffsetMs();
  assert.ok(Math.abs(offset - 4_950) < 1_000, `offset ${offset}`);
  __resetServerOffset();
  assert.equal(getServerOffsetMs(), null);
});
