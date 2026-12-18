// test/presign.test.js — unit tests untuk src/presign.js + src/broadcast.js
// (pre-sign multi-varian, broadcast multi-RPC, bump/re-sign, trigger blok).
//
// Stub provider + wallet dummy — tidak ada broadcast ke chain nyata.
// Jalankan: npm test
import { test as nodeTest } from 'node:test';
import assert from 'node:assert/strict';
import { ethers } from 'ethers';
import { prepareVariants, prepareVariantMany, dryRunSummary, isVariantPrepared, TIER_DEFS } from '../src/presign.js';
import { fireManyBumped } from '../src/prefire.js';
import { broadcastRawTx, waitForBlockTimestamp } from '../src/broadcast.js';
import { loadGasConfig } from '../src/gas.js';

let failures = 0;
function it(name, fn) {
  nodeTest(name, async (t) => {
    try { await fn(t); } catch (e) { failures++; throw e; }
  });
}

const GWEI = (n) => ethers.parseUnits(String(n), 'gwei');
const SEADROP_V2 = '0x00005EA00Ac477B1030CE78506496e8C2dE24bf5';
const TOKEN = '0x38f150e5f3bffb3b67b9bc10d215af0ae159250d';
const FEE = '0x1111111111111111111111111111111111111111';

const SD = new ethers.Interface([
  'function getPublicDrop(address) view returns (tuple(uint80 mintPrice, uint48 startTime, uint48 endTime, uint16 maxTotalMintableByWallet, uint16 feeBps, bool restrictFeeRecipients))',
  'function getAllowListMerkleRoot(address) view returns (bytes32)',
  'function getAllowedFeeRecipients(address) view returns (address[])',
  'function getSigners(address) view returns (address[])',
  'function getTokenGatedAllowedTokens(address) view returns (address[])',
  'function mintPublic(address,address,address,uint256) payable',
]);
const SEL = Object.fromEntries(
  ['getPublicDrop', 'getAllowListMerkleRoot', 'getAllowedFeeRecipients', 'getSigners', 'getTokenGatedAllowedTokens', 'mintPublic']
    .map((n) => [n, SD.getFunction(n).selector]),
);
const GENERIC_MINT_SEL = new ethers.Interface(['function mintPublic(uint256)']).getFunction('mintPublic').selector;

function nowSec() { return Math.floor(Date.now() / 1000); }

// Stub provider: salinan perilaku StubProvider di prefire.test.js (SeaDrop
// views + simulasi mint + fee) ditambah broadcast/receipt/blok untuk jalur
// fire. Mode receipt/broadcast diatur lewat opts.
class FireStub {
  constructor(opts = {}) {
    this.opts = {
      drop: { mintPrice: 0n, startTime: nowSec() + 3600, endTime: nowSec() + 7200, maxTotalMintableByWallet: 1, feeBps: 0, restrictFeeRecipients: false },
      signers: [],
      feeRecipients: [FEE],
      mintReverts: true,
      genericMintReverts: false,
      estimateGas: 200000n,
      balance: ethers.parseEther('1'),
      nonce: 7,
      maxFeePerGas: GWEI(10),
      maxPriorityFeePerGas: GWEI(1),
      gasPrice: GWEI(5),
      receiptMode: 'always', // always | afterSecondBroadcast | never | revert
      broadcastMode: 'ok', // ok | alreadyKnownOnce | fail
      blockTs: 1000,
      ...opts,
    };
    this.calls = [];
    this.estimateGasCalls = 0;
    this.broadcasts = [];
    this.blockNumber = 100;
  }
  async call(tx) {
    this.calls.push(tx);
    const sel = (tx.data || '0x').slice(0, 10);
    const coder = new ethers.AbiCoder();
    if (sel === SEL.getPublicDrop) {
      const d = this.opts.drop;
      return coder.encode(
        ['tuple(uint80,uint48,uint48,uint16,uint16,bool)'],
        [[d.mintPrice, d.startTime, d.endTime, d.maxTotalMintableByWallet, d.feeBps, d.restrictFeeRecipients]],
      );
    }
    if (sel === SEL.getAllowListMerkleRoot) return coder.encode(['bytes32'], [ethers.ZeroHash]);
    if (sel === SEL.getAllowedFeeRecipients) return coder.encode(['address[]'], [this.opts.feeRecipients]);
    if (sel === SEL.getSigners) return coder.encode(['address[]'], [this.opts.signers]);
    if (sel === SEL.getTokenGatedAllowedTokens) return coder.encode(['address[]'], [[]]);
    if (sel === SEL.mintPublic) {
      if (this.opts.mintReverts) {
        const e = new Error('execution reverted');
        e.data = '0x08c379a0';
        throw e;
      }
      return '0x';
    }
    if (sel === GENERIC_MINT_SEL && this.opts.genericMintReverts) {
      const e = new Error('execution reverted');
      e.data = '0x08c379a0';
      throw e;
    }
    return '0x';
  }
  async estimateGas() { this.estimateGasCalls++; return this.opts.estimateGas; }
  async getFeeData() {
    return { maxFeePerGas: this.opts.maxFeePerGas, maxPriorityFeePerGas: this.opts.maxPriorityFeePerGas, gasPrice: this.opts.gasPrice };
  }
  async getBlock() {
    // Timestamp naik 1 tiap panggilan — dipakai waitForBlockTimestamp.
    return { number: this.blockNumber, timestamp: this.opts.blockTs++, baseFeePerGas: 8000000000n };
  }
  async getBlockNumber() { return this.blockNumber++; }
  async getBalance() { return this.opts.balance; }
  async getTransactionCount() { return this.opts.nonce; }
  async getNetwork() { return new ethers.Network('robinhood', 4663); }
  async getFeeHistory() { throw new Error('eth_feeHistory not supported by stub'); }
  async broadcastTransaction(rawTx) {
    this.broadcasts.push(rawTx);
    if (this.opts.broadcastMode === 'fail') throw new Error('connection refused');
    if (this.opts.broadcastMode === 'alreadyKnownOnce' && this.broadcasts.length === 1) {
      throw new Error('already known');
    }
    const hash = ethers.keccak256(rawTx);
    return { hash, wait: async () => this.getTransactionReceipt(hash) };
  }
  async getTransactionReceipt() {
    if (this.opts.receiptMode === 'never') return null;
    if (this.opts.receiptMode === 'afterSecondBroadcast' && this.broadcasts.length < 2) return null;
    if (this.opts.receiptMode === 'revert') return { blockNumber: 105, status: 0, gasUsed: 100000n };
    return { blockNumber: 105, status: 1, gasUsed: 100000n };
  }
}

const dummyWallet = () => new ethers.Wallet(ethers.Wallet.createRandom().privateKey);
const directTarget = (contract = TOKEN) => ({ source: 'direct', contract, chain: 'robinhood', amount: 1 });
const unopenedDrop = () => ({ mintPrice: 0n, startTime: nowSec() + 3600, endTime: nowSec() + 7200, maxTotalMintableByWallet: 1, feeBps: 0, restrictFeeRecipients: false });

it('prepareVariants: 3 tier, nonce sama, fee naik, hash beda, rawTx pulih ke wallet', async () => {
  const stub = new FireStub({ drop: unopenedDrop(), mintReverts: true });
  const wallet = dummyWallet();
  const p = await prepareVariants(directTarget(), wallet, () => {}, { provider: stub });

  assert.equal(p.tiers.length, 3);
  assert.deepEqual(p.tiers.map((t) => t.tier), ['low', 'mid', 'high']);
  // Nonce SAMA di semua tier.
  assert.ok(p.tiers.every((t) => ethers.Transaction.from(t.rawTx).nonce === 7));
  // Fee: low 23, mid 69 (x3), high 46 (x2) gwei — mid paling mahal.
  assert.equal(p.tiers[0].maxFeePerGas, GWEI(23));
  assert.equal(p.tiers[1].maxFeePerGas, GWEI(69));
  assert.equal(p.tiers[2].maxFeePerGas, GWEI(46));
  assert.equal(p.tiers[0].maxPriorityFeePerGas, GWEI(3));
  assert.equal(p.tiers[1].maxPriorityFeePerGas, GWEI(6)); // 3 x 2
  assert.equal(p.tiers[2].maxPriorityFeePerGas, GWEI(3)); // 3 x 1
  // Hash beda semua; rawTx masing-masing pulih ke wallet yang sama.
  const hashes = new Set(p.tiers.map((t) => t.hash));
  assert.equal(hashes.size, 3);
  for (const t of p.tiers) {
    assert.equal(ethers.Transaction.from(t.rawTx).from, wallet.address);
  }
  // Kompatibel ke belakang: rawTx/hash = tier low.
  assert.equal(p.hash, p.tiers[0].hash);
  assert.equal(p.rawTx, p.tiers[0].rawTx);
  assert.equal(p.nonce, 7);
  assert.equal(p.mode, 'force');
  assert.equal(isVariantPrepared(p), true);
});

it('prepareVariants: tier di atas cap dilewati dengan warning; cap rendah gagal sebelum sign', async () => {
  const stub = new FireStub({ drop: unopenedDrop(), mintReverts: true });
  const events = [];
  const cfg30 = loadGasConfig({ MAX_FEE_CAP_GWEI: '30' });
  const p = await prepareVariants(directTarget(), dummyWallet(), (ev) => events.push(ev), { provider: stub, cfg: cfg30 });
  // Hanya low (23 gwei) yang lolos; mid 69 + high 46 dilewati.
  assert.equal(p.tiers.length, 1);
  assert.equal(p.tiers[0].tier, 'low');
  assert.equal(events.filter((e) => e.stage === 'tier_skipped').length, 2);

  // Cap 10 gwei: fee dasar 23 gwei sudah melebihi cap -> gagal di kalkulasi,
  // sebelum ada satu pun sign.
  const cfg10 = loadGasConfig({ MAX_FEE_CAP_GWEI: '10' });
  await assert.rejects(
    () => prepareVariants(directTarget(), dummyWallet(), () => {}, { provider: stub, cfg: cfg10 }),
    /melebihi MAX_FEE_CAP_GWEI/,
  );
});

it('prepareVariantMany: tiap wallet nonce sendiri + tiers', async () => {
  const stub = new FireStub({ drop: unopenedDrop(), mintReverts: true });
  const wallets = [dummyWallet(), dummyWallet()];
  const results = await prepareVariantMany(directTarget(), wallets, () => {}, { provider: stub });
  assert.equal(results.length, 2);
  for (let i = 0; i < 2; i++) {
    assert.equal(results[i].wallet, wallets[i].address);
    assert.equal(results[i].tiers.length, 3);
    assert.equal(results[i].nonce, 7);
  }
});

it('dryRunSummary: ringkasan fee/gas tanpa rawTx', async () => {
  const stub = new FireStub({ drop: unopenedDrop(), mintReverts: true });
  const wallet = dummyWallet();
  const p = await prepareVariants(directTarget(), wallet, () => {}, { provider: stub });
  const s = dryRunSummary(p);
  assert.equal(s.tiers.length, 3);
  assert.equal(s.tiers[0].maxFeePerGasGwei, '23.0');
  assert.equal(s.wallet, wallet.address);
  assert.equal(s.nonce, 7);
  assert.equal(s.gasLimit, '500000');
  assert.ok(!JSON.stringify(s).includes(p.rawTx.slice(0, 40)), 'ringkasan tidak boleh berisi rawTx');
  assert.ok(!('rawTx' in s.tiers[0]));
  assert.equal(isVariantPrepared({}), false);
});

it('fireManyBumped: broadcast sukses langsung (varian low), tanpa bump', async () => {
  const stub = new FireStub({ drop: unopenedDrop(), mintReverts: true });
  const wallet = dummyWallet();
  const p = await prepareVariants(directTarget(), wallet, () => {}, { provider: stub });
  const results = await fireManyBumped([p], [wallet], () => {}, { provider: stub, pollMs: 10, timeoutMs: 5000 });
  assert.equal(results.length, 1);
  assert.equal(results[0].status, 'success');
  assert.equal(results[0].hash, p.hash);
  assert.equal(stub.broadcasts.length, 1);
});

it('fireManyBumped: error "already known" dari broadcast ditoleransi', async () => {
  const stub = new FireStub({ drop: unopenedDrop(), mintReverts: true, broadcastMode: 'alreadyKnownOnce' });
  const wallet = dummyWallet();
  const p = await prepareVariants(directTarget(), wallet, () => {}, { provider: stub });
  const results = await fireManyBumped([p], [wallet], () => {}, { provider: stub, pollMs: 10, timeoutMs: 5000 });
  assert.equal(results[0].status, 'success');
  assert.equal(results[0].hash, p.hash);
});

it('fireManyBumped: tidak ada receipt -> bump +15% nonce sama, lalu sukses', async () => {
  const stub = new FireStub({ drop: unopenedDrop(), mintReverts: true, receiptMode: 'afterSecondBroadcast' });
  const wallet = dummyWallet();
  const events = [];
  const p = await prepareVariants(directTarget(), wallet, () => {}, { provider: stub });
  const results = await fireManyBumped([p], [wallet], (ev) => events.push(ev), { provider: stub, pollMs: 10, timeoutMs: 5000 });
  assert.equal(results[0].status, 'success');
  assert.equal(stub.broadcasts.length, 2);
  // Bump memakai nonce YANG SAMA dan fee naik 15% (23 -> 26.45 gwei).
  const tx1 = ethers.Transaction.from(stub.broadcasts[0]);
  const tx2 = ethers.Transaction.from(stub.broadcasts[1]);
  assert.equal(tx1.nonce, tx2.nonce);
  assert.equal(tx2.maxFeePerGas, 26_450_000_000n);
  assert.equal(tx2.maxPriorityFeePerGas, 3_450_000_000n);
  assert.notEqual(tx1.hash, tx2.hash);
  assert.ok(events.some((e) => e.stage === 'bump'), 'event bump harus ada');
  assert.equal(results[0].hash, tx2.hash);
});

it('fireManyBumped: tx revert -> BERHENTI, jangan bump, alasan di-decode', async () => {
  const stub = new FireStub({ drop: unopenedDrop(), mintReverts: true, receiptMode: 'revert' });
  const wallet = dummyWallet();
  const p = await prepareVariants(directTarget(), wallet, () => {}, { provider: stub });
  const results = await fireManyBumped([p], [wallet], () => {}, { provider: stub, pollMs: 10, timeoutMs: 5000 });
  assert.equal(results.length, 1);
  assert.equal(results[0].status, 'error');
  assert.match(results[0].error, /tx revert/);
  assert.equal(stub.broadcasts.length, 1, 'revert tidak boleh di-bump');
});

it('fireManyBumped: tidak ada receipt setelah MAX_BUMP_ATTEMPTS -> error, berhenti', async () => {
  const stub = new FireStub({ drop: unopenedDrop(), mintReverts: true, receiptMode: 'never' });
  const wallet = dummyWallet();
  const cfg = loadGasConfig({ MAX_BUMP_ATTEMPTS: '1' });
  const p = await prepareVariants(directTarget(), wallet, () => {}, { provider: stub });
  const results = await fireManyBumped([p], [wallet], () => {}, { provider: stub, cfg, pollMs: 10, timeoutMs: 5000 });
  assert.equal(results[0].status, 'error');
  assert.match(results[0].error, /tidak ada receipt setelah 1 bump/);
  assert.equal(stub.broadcasts.length, 2, '1 broadcast awal + 1 bump');
});

it('broadcastRawTx: sukses kalau salah satu RPC menerima; semua gagal -> lempar', async () => {
  const wallet = dummyWallet();
  const rawTx = await wallet.signTransaction({
    to: TOKEN, value: 0n, data: '0x', gasLimit: 100000n,
    maxFeePerGas: GWEI(23), maxPriorityFeePerGas: GWEI(3), nonce: 7, chainId: 4663, type: 2,
  });
  const cfg = loadGasConfig({});
  const okStub = new FireStub();
  const failStub = new FireStub({ broadcastMode: 'fail' });
  const sent = await broadcastRawTx(rawTx, 'robinhood', cfg, { providers: [failStub, okStub] });
  assert.equal(sent.hash, ethers.keccak256(rawTx));
  assert.equal(sent.acceptedBy, 1);
  await assert.rejects(
    () => broadcastRawTx(rawTx, 'robinhood', cfg, { providers: [failStub, new FireStub({ broadcastMode: 'fail' })] }),
    /broadcast gagal di semua RPC/,
  );
});

it('waitForBlockTimestamp: tunggu sampai timestamp blok mencapai target', async () => {
  const stub = new FireStub({ blockTs: 1000 });
  const block = await waitForBlockTimestamp(stub, 1002, { pollMs: 5, timeoutMs: 5000 });
  assert.ok(Number(block.timestamp) >= 1002);
  // Abort -> batal.
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    () => waitForBlockTimestamp(new FireStub({ blockTs: 1000 }), 9999, { pollMs: 5, timeoutMs: 5000, signal: controller.signal }),
    /schedule cancelled/,
  );
  // Timeout -> lempar.
  await assert.rejects(
    () => waitForBlockTimestamp(new FireStub({ blockTs: 1000 }), 9999, { pollMs: 5, timeoutMs: 50 }),
    /timeout menunggu timestamp blok/,
  );
});
