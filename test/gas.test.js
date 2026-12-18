// test/gas.test.js — unit tests untuk src/gas.js (satu-satunya sumber rumus
// fee). Stub provider + wallet dummy; tidak ada broadcast ke chain nyata.
// Jalankan: npm test
import { test as nodeTest } from 'node:test';
import assert from 'node:assert/strict';
import { ethers } from 'ethers';
import {
  loadGasConfig, deriveFees, calcFees, estimateGasLimit, checkBalance,
  selectVariant, bumpFees, formatGwei,
} from '../src/gas.js';

let failures = 0;
function it(name, fn) {
  nodeTest(name, async (t) => {
    try { await fn(t); } catch (e) { failures++; throw e; }
  });
}

const GWEI = (n) => ethers.parseUnits(String(n), 'gwei');

// Stub provider minimal untuk kalkulasi gas.
class FeeStub {
  constructor(opts = {}) {
    this.opts = {
      baseFee: GWEI(8),
      maxFeePerGas: GWEI(10),
      maxPriorityFeePerGas: GWEI(1),
      gasPrice: GWEI(5),
      feeHistoryReward: null, // null = feeHistory tidak didukung
      estimateGas: 200000n,
      estimateReverts: false,
      balance: ethers.parseEther('1'),
      block: null, // null = getBlock mengembalikan baseFee di atas
      ...opts,
    };
  }
  async getFeeData() {
    return { maxFeePerGas: this.opts.maxFeePerGas, maxPriorityFeePerGas: this.opts.maxPriorityFeePerGas, gasPrice: this.opts.gasPrice };
  }
  async getBlock() {
    return this.opts.block ?? { number: 100, timestamp: 1700000000, baseFeePerGas: this.opts.baseFee };
  }
  async getFeeHistory() {
    if (!this.opts.feeHistoryReward) throw new Error('eth_feeHistory not supported by stub');
    return { baseFeePerGas: [], reward: this.opts.feeHistoryReward };
  }
  async estimateGas() {
    if (this.opts.estimateReverts) throw new Error('execution reverted');
    return this.opts.estimateGas;
  }
  async getBalance() { return this.opts.balance; }
}

// Provider tanpa getBlock — calcFees harus fallback ke feeData.
class NoBlockStub extends FeeStub {
  getBlock() { throw new Error('no getBlock'); }
}

it('loadGasConfig: default sesuai spek (1.25 / 3 / 2.5, cap 500, bump 15%)', () => {
  const cfg = loadGasConfig({});
  assert.equal(cfg.gasLimitFallback, 500000n);
  assert.deepEqual(cfg.gasLimitBuffer, { num: 125n, den: 100n }); // x1.25
  assert.deepEqual(cfg.priorityMultiplier, { num: 3n, den: 1n }); // x3
  assert.deepEqual(cfg.basefeeMultiplier, { num: 5n, den: 2n }); // x2.5
  assert.equal(cfg.maxFeeCapGwei, 500);
  assert.equal(cfg.maxFeeCapWei, GWEI(500));
  assert.equal(cfg.maxBumpAttempts, 3);
  assert.equal(cfg.bumpPct, 15);
  assert.equal(cfg.minBumpPct, 10);
  assert.equal(cfg.feeHistoryBlocks, 5);
  assert.equal(cfg.dryRun, false);
  assert.equal(cfg.presignVariants, false);
  assert.equal(cfg.mintStartTimestamp, null);
  assert.deepEqual(cfg.rpcUrls, []);
  assert.equal(cfg.fixedPriorityFeeWei, null);
});

it('loadGasConfig: baca env (dan env kosong = default)', () => {
  const cfg = loadGasConfig({
    GAS_LIMIT_FALLBACK: '300000',
    GAS_LIMIT_BUFFER: '1.5',
    PRIORITY_MULTIPLIER: '2',
    BASEFEE_MULTIPLIER: '2',
    MAX_FEE_CAP_GWEI: '100',
    MAX_BUMP_ATTEMPTS: '2',
    BUMP_PCT: '20',
    MINT_START_TIMESTAMP: '1796225400',
    RPC_URLS: 'https://a.example, https://b.example ',
    DRY_RUN: '1',
    PRESIGN_VARIANTS: '1',
    FIXED_PRIORITY_FEE_GWEI: '4',
  });
  assert.equal(cfg.gasLimitFallback, 300000n);
  assert.deepEqual(cfg.gasLimitBuffer, { num: 15n, den: 10n }); // 1.5
  assert.deepEqual(cfg.priorityMultiplier, { num: 2n, den: 1n }); // 2
  assert.deepEqual(cfg.basefeeMultiplier, { num: 2n, den: 1n }); // 2
  assert.equal(cfg.maxFeeCapGwei, 100);
  assert.equal(cfg.maxBumpAttempts, 2);
  assert.equal(cfg.bumpPct, 20);
  assert.equal(cfg.mintStartTimestamp, 1796225400);
  assert.deepEqual(cfg.rpcUrls, ['https://a.example', 'https://b.example']);
  assert.equal(cfg.dryRun, true);
  assert.equal(cfg.presignVariants, true);
  assert.equal(cfg.fixedPriorityFeeWei, GWEI(4));
  // MAX_FEE_CAP_GWEI=0 berarti tidak ada cap.
  assert.equal(loadGasConfig({ MAX_FEE_CAP_GWEI: '0' }).maxFeeCapWei, 0n);
});

it('deriveFees: priority x3, maxFee = baseFee x2.5 + priority', () => {
  const cfg = loadGasConfig({});
  const fees = deriveFees(
    { maxFeePerGas: GWEI(10), maxPriorityFeePerGas: GWEI(1) },
    GWEI(8),
    cfg,
  );
  assert.equal(fees.maxPriorityFeePerGas, GWEI(3));
  assert.equal(fees.maxFeePerGas, GWEI(23)); // 8*2.5 + 3
});

it('deriveFees: cap melebihi -> lempar, JANGAN sign', () => {
  const cfg = loadGasConfig({ MAX_FEE_CAP_GWEI: '20' });
  assert.throws(
    () => deriveFees({ maxFeePerGas: GWEI(10), maxPriorityFeePerGas: GWEI(1) }, GWEI(8), cfg),
    /melebihi MAX_FEE_CAP_GWEI/,
  );
});

it('deriveFees: chain legacy (tanpa maxFeePerGas) -> gasPrice apa adanya', () => {
  const cfg = loadGasConfig({});
  const fees = deriveFees({ gasPrice: GWEI(5) }, null, cfg);
  assert.equal(fees.gasPrice, GWEI(5));
  assert.equal(fees.maxFeePerGas, undefined);
});

it('deriveFees: FIXED_PRIORITY_FEE_GWEI mengganti multiplier', () => {
  const cfg = loadGasConfig({ FIXED_PRIORITY_FEE_GWEI: '4' });
  const fees = deriveFees({ maxFeePerGas: GWEI(10), maxPriorityFeePerGas: GWEI(1) }, GWEI(8), cfg);
  assert.equal(fees.maxPriorityFeePerGas, GWEI(4));
  assert.equal(fees.maxFeePerGas, GWEI(24)); // 8*2.5 + 4
});

it('calcFees: pakai feeHistory p90 kalau ada, fallback feeData kalau tidak', async () => {
  const cfg = loadGasConfig({});
  // feeHistory p90 = 2 gwei -> priority 6 gwei, maxFee 8*2.5+6 = 26 gwei.
  const withHistory = new FeeStub({ feeHistoryReward: [['0x77359400']] }); // 2 gwei
  const f1 = await calcFees(withHistory, cfg);
  assert.equal(f1.maxPriorityFeePerGas, GWEI(6));
  assert.equal(f1.maxFeePerGas, GWEI(26));
  // Tanpa feeHistory -> priority feeData 1 gwei x3 = 3, maxFee 23 gwei.
  const noHistory = new FeeStub();
  const f2 = await calcFees(noHistory, cfg);
  assert.equal(f2.maxPriorityFeePerGas, GWEI(3));
  assert.equal(f2.maxFeePerGas, GWEI(23));
});

it('calcFees: tanpa getBlock -> baseFee dari feeData (maxFee - priority) / 2', async () => {
  const cfg = loadGasConfig({});
  const f = await calcFees(new NoBlockStub(), cfg);
  // baseFee fallback (10-1)/2 = 4.5 gwei -> maxFee 4.5*2.5 + 3 = 14.25 gwei.
  assert.equal(f.maxFeePerGas, 14_250_000_000n);
  assert.equal(f.maxPriorityFeePerGas, GWEI(3));
});

it('estimateGasLimit: estimate x buffer 1.25; revert -> fallback, estimated:false', async () => {
  const cfg = loadGasConfig({});
  const ok = await estimateGasLimit(new FeeStub(), { to: '0x1111111111111111111111111111111111111111', data: '0x', value: 0n }, cfg);
  assert.equal(ok.gasLimit, 250000n);
  assert.equal(ok.estimated, true);
  const reverted = await estimateGasLimit(new FeeStub({ estimateReverts: true }), { to: '0x1111111111111111111111111111111111111111', data: '0x', value: 0n }, cfg);
  assert.equal(reverted.gasLimit, 500000n);
  assert.equal(reverted.estimated, false);
});

it('checkBalance: cukup lolos, kurang lempar pesan jelas', async () => {
  const cfg = loadGasConfig({});
  await checkBalance(new FeeStub(), '0x2222222222222222222222222222222222222222', 0n, 250000n, GWEI(23), '0');
  const poor = new FeeStub({ balance: ethers.parseEther('0.001') });
  await assert.rejects(
    () => checkBalance(poor, '0x2222222222222222222222222222222222222222', 0n, 250000n, GWEI(23), '0'),
    /saldo tidak cukup/,
  );
});

it('selectVariant: varian termurah yang baseFee-nya <= 80% maxFee', () => {
  const tiers = [
    { tier: 'low', maxFeePerGas: GWEI(23), maxPriorityFeePerGas: GWEI(3) },
    { tier: 'mid', maxFeePerGas: GWEI(69), maxPriorityFeePerGas: GWEI(6) },
    { tier: 'high', maxFeePerGas: GWEI(46), maxPriorityFeePerGas: GWEI(3) },
  ];
  // Tier diurutkan naik menurut maxFee: low 23 < high 46 < mid 69 gwei.
  assert.equal(selectVariant(tiers, GWEI(8)).tier, 'low'); // 8 <= 18.4
  assert.equal(selectVariant(tiers, GWEI(20)).tier, 'high'); // low 20 > 18.4, high 20 <= 36.8
  assert.equal(selectVariant(tiers, GWEI(40)).tier, 'mid'); // high 40 > 36.8, mid 40 <= 55.2
  assert.equal(selectVariant(tiers, GWEI(60)), null); // semua di atas 80%
  assert.equal(selectVariant(tiers, null).tier, 'low'); // baseFee tidak diketahui -> termurah
  // Legacy gasPrice-only: varian pertama.
  assert.equal(selectVariant([{ tier: 'low', gasPrice: GWEI(5) }], GWEI(8)).tier, 'low');
});

it('bumpFees: +15% keduanya, minimal 10% dipaksa, cap dihormati', () => {
  const cfg = loadGasConfig({});
  const bumped = bumpFees({ maxFeePerGas: GWEI(23), maxPriorityFeePerGas: GWEI(3) }, cfg);
  assert.equal(bumped.maxFeePerGas, 26_450_000_000n); // 23 * 1.15
  assert.equal(bumped.maxPriorityFeePerGas, 3_450_000_000n); // 3 * 1.15
  // BUMP_PCT=5 dipaksa naik jadi minimal 10%.
  const lowPct = loadGasConfig({ BUMP_PCT: '5' });
  const bumped10 = bumpFees({ maxFeePerGas: GWEI(20), maxPriorityFeePerGas: GWEI(2) }, lowPct);
  assert.equal(bumped10.maxFeePerGas, GWEI(22));
  assert.equal(bumped10.maxPriorityFeePerGas, 2_200_000_000n);
  // Cap: bump yang melewati cap lempar.
  const capped = loadGasConfig({ MAX_FEE_CAP_GWEI: '25' });
  assert.throws(
    () => bumpFees({ maxFeePerGas: GWEI(23), maxPriorityFeePerGas: GWEI(3) }, capped),
    /melebihi MAX_FEE_CAP_GWEI/,
  );
  // Legacy: gasPrice ikut naik.
  const legacy = bumpFees({ gasPrice: GWEI(10) }, cfg);
  assert.equal(legacy.gasPrice, GWEI(11.5));
});

it('formatGwei: format singkat', () => {
  assert.equal(formatGwei(GWEI(23)), '23.0 gwei');
  assert.equal(formatGwei(null), '—');
});
