// test/prefire.test.js — unit tests for /prefire (src/prefire.js + bot wiring).
//
// Everything runs against a stub provider and a dummy (random) wallet —
// nothing is broadcast to a real chain. The bot-handler test at the bottom
// imports bot.js (which starts polling with a dummy token; stopped in
// after()). Run with: npm test
import { test as nodeTest, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ethers } from 'ethers';
import { prepareMint, prepareMany, fireMany, waitUntil } from '../src/prefire.js';
import { getMintMechanisms } from '../src/seadrop.js';
import { forceGas, autoGas } from '../src/mint.js';
import { parseWhen, cleanTimeSpec } from '../src/schedule.js';

// Failure-tracked wrapper so the after() fast-exit below can never mask a
// failing test: exit(0) only happens when every test passed.
let failures = 0;
function it(name, fn) {
  nodeTest(name, async (t) => {
    try { await fn(t); } catch (e) { failures++; throw e; }
  });
}

const SEADROP_V2 = '0x00005EA00Ac477B1030CE78506496e8C2dE24bf5';
const TOKEN = '0x38f150e5f3bffb3b67b9bc10d215af0ae159250d';
const FEE = '0x1111111111111111111111111111111111111111';
const SIGNER_ADDR = '0x2222222222222222222222222222222222222222';

const SD = new ethers.Interface([
  'function getPublicDrop(address) view returns (tuple(uint80 mintPrice, uint48 startTime, uint48 endTime, uint16 maxTotalMintableByWallet, uint16 feeBps, bool restrictFeeRecipients))',
  'function getSignedDrop(address) view returns (tuple(uint80 mintPrice, uint48 startTime, uint48 endTime, uint16 maxTotalMintableByWallet, uint16 feeBps, bool restrictFeeRecipients))',
  'function getAllowListMerkleRoot(address) view returns (bytes32)',
  'function getAllowedFeeRecipients(address) view returns (address[])',
  'function getSigners(address) view returns (address[])',
  'function getTokenGatedAllowedTokens(address) view returns (address[])',
  'function mintPublic(address,address,address,uint256) payable',
]);
const SEL = Object.fromEntries(
  ['getPublicDrop', 'getSignedDrop', 'getAllowListMerkleRoot', 'getAllowedFeeRecipients', 'getSigners', 'getTokenGatedAllowedTokens', 'mintPublic']
    .map((n) => [n, SD.getFunction(n).selector]),
);
// Generic (non-SeaDrop) mint probe: mintPublic(uint256) — a different
// selector from SeaDrop's 4-arg mintPublic.
const GENERIC_MINT_SEL = new ethers.Interface(['function mintPublic(uint256)']).getFunction('mintPublic').selector;

function nowSec() { return Math.floor(Date.now() / 1000); }

// Stub provider: routes eth_call by selector, answers SeaDrop views from
// opts.drop/signers/feeRecipients, and can make the mint simulation (or the
// generic mint probe) revert. Also counts estimateGas / broadcasts.
class StubProvider {
  constructor(opts = {}) {
    this.opts = {
      drop: { mintPrice: 0n, startTime: 0, endTime: 0, maxTotalMintableByWallet: 1, feeBps: 0, restrictFeeRecipients: false },
      signedDrop: null, // null = no such view / unconfigured (SeaDrop v2); object = configured signed stage
      signers: [],
      feeRecipients: [FEE],
      mintReverts: true,
      genericMintReverts: false,
      estimateGas: 200000n,
      balance: ethers.parseEther('1'),
      balanceByAddress: null,
      nonce: 7,
      maxFeePerGas: ethers.parseUnits('10', 'gwei'),
      maxPriorityFeePerGas: ethers.parseUnits('1', 'gwei'),
      gasPrice: ethers.parseUnits('5', 'gwei'),
      ...opts,
    };
    this.calls = [];
    this.estimateGasCalls = 0;
    this.broadcasts = [];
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
    if (sel === SEL.getSignedDrop) {
      const s = this.opts.signedDrop;
      if (!s) return '0x'; // no such view (SeaDrop v2) -> decode fails -> null
      return coder.encode(
        ['tuple(uint80,uint48,uint48,uint16,uint16,bool)'],
        [[s.mintPrice, s.startTime, s.endTime, s.maxTotalMintableByWallet, s.feeBps, s.restrictFeeRecipients]],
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
    // Generic mint probe / price readers: empty success (fn exists, price 0).
    return '0x';
  }
  async estimateGas() { this.estimateGasCalls++; return this.opts.estimateGas; }
  async getFeeData() {
    return { maxFeePerGas: this.opts.maxFeePerGas, maxPriorityFeePerGas: this.opts.maxPriorityFeePerGas, gasPrice: this.opts.gasPrice };
  }
  async getBlock() {
    // Base fee blok terbaru — dipakai calcFees (gas.js). feeData di atas
    // sengaja berbeda (10 gwei) supaya fallback baseFee teruji di gas.test.js.
    return { number: 100, timestamp: 1700000000, baseFeePerGas: 8000000000n };
  }
  async getBalance(address) {
    if (this.opts.balanceByAddress && address) {
      const b = this.opts.balanceByAddress[address.toLowerCase()];
      if (b !== undefined) return b;
    }
    return this.opts.balance;
  }
  async getTransactionCount() { return this.opts.nonce; }
  async getNetwork() { return new ethers.Network('robinhood', 4663); }
  async broadcastTransaction(rawTx) {
    this.broadcasts.push(rawTx);
    const hash = ethers.keccak256(rawTx);
    return { hash, wait: async () => ({ blockNumber: 123456, gasUsed: 100000n, status: 1 }) };
  }
}

const dummyWallet = () => new ethers.Wallet(ethers.Wallet.createRandom().privateKey);
const directTarget = (contract = TOKEN) => ({ source: 'direct', contract, chain: 'robinhood', amount: 1 });
const unopenedDrop = () => ({ mintPrice: 0n, startTime: nowSec() + 3600, endTime: nowSec() + 7200, maxTotalMintableByWallet: 1, feeBps: 0, restrictFeeRecipients: false });

it('time: naive ISO is read as WIB, --at/quotes stripped (no 7h UTC bug)', () => {
  // 2026-11-29 04:00 WIB == 2026-11-28 21:00 UTC
  const expected = Math.floor(Date.UTC(2026, 10, 28, 21, 0, 0) / 1000);
  assert.equal(parseWhen('2026-11-29T04:00'), expected);
  assert.equal(parseWhen('--at "2026-11-29T04:00"'), expected);
  assert.equal(cleanTimeSpec('--at "2026-11-29T04:00"'), '2026-11-29T04:00');
  const expected230 = Math.floor(Date.UTC(2026, 10, 28, 19, 30, 0) / 1000);
  assert.equal(parseWhen('2026-11-29T02:30'), expected230);
});

it('force-prepare: unopened public drop signs without simulation', async () => {
  const stub = new StubProvider({ drop: unopenedDrop(), mintReverts: true });
  const wallet = dummyWallet();
  const prepared = await prepareMint(directTarget(), wallet, () => {}, { provider: stub });

  assert.equal(prepared.mode, 'force');
  assert.equal(prepared.gasLimit, 500000n);
  // fee math (gas.js): baseFee 8 gwei x 2.5 + priority 1 gwei x 3 = 23 gwei;
  // priority 1 gwei x 3 = 3 gwei.
  assert.equal(prepared.maxFeePerGas, 23_000_000_000n);
  assert.equal(prepared.maxPriorityFeePerGas, 3_000_000_000n);
  assert.equal(stub.estimateGasCalls, 0, 'force mode must never estimate gas');
  assert.equal(prepared.hash, ethers.keccak256(prepared.rawTx));
  assert.equal(prepared.nonce, 7);
  assert.equal(prepared.wallet, wallet.address);

  const tx = ethers.Transaction.from(prepared.rawTx);
  assert.equal(tx.from, wallet.address);
  assert.equal(tx.to, SEADROP_V2);
  assert.equal(tx.value, 0n);
  assert.equal(tx.nonce, 7);
  assert.equal(tx.chainId, 4663n);
  assert.equal(tx.type, 2);
});

it('normal prepare: simulation passes -> estimated gas (125% buffer)', async () => {
  const stub = new StubProvider({ drop: unopenedDrop(), mintReverts: false, estimateGas: 200000n });
  const prepared = await prepareMint(directTarget(), dummyWallet(), () => {}, { provider: stub });
  assert.equal(prepared.mode, 'normal');
  assert.equal(prepared.gasLimit, 250000n);
  assert.equal(stub.estimateGasCalls, 1);
});

it('forceGas mirrors autoGas fee markup exactly', async () => {
  const stub = new StubProvider();
  const forced = await forceGas(stub);
  const estimated = await autoGas(stub, { to: TOKEN, data: '0x', value: 0n });
  assert.equal(forced.gasLimit, 500000n);
  assert.equal(estimated.gasLimit, 250000n);
  assert.equal(forced.maxFeePerGas, estimated.maxFeePerGas);
  assert.equal(forced.maxPriorityFeePerGas, estimated.maxPriorityFeePerGas);
});

it('refusal: signed-only / unconfigured public drop (mentions /mintat)', async () => {
  // Zero public drop + a signer present + fee recipients (SeaDrop evidence) —
  // there is no public mint to build, so prefire must refuse, not force.
  const stub = new StubProvider({
    drop: { mintPrice: 0n, startTime: 0, endTime: 0, maxTotalMintableByWallet: 1, feeBps: 0, restrictFeeRecipients: false },
    signers: [SIGNER_ADDR],
    feeRecipients: [FEE],
    mintReverts: true,
  });
  await assert.rejects(
    () => prepareMint(directTarget(), dummyWallet(), () => {}, { provider: stub }),
    (e) => /tidak ada public mint/.test(e.message) && /\/mintat/.test(e.message),
  );
});

it('Job #3 regression: public-only drop with signers registered is PUBLIC, not signed', async () => {
  // Live config of 0xf83da117e2b0104b6dcefc46717de1062a99c4f5 (SeaDrop v2,
  // Robinhood): public drop configured (free, future window), a signer
  // registered, no allowlist, no signed stage (getSignedDrop reverts —
  // v2 has no such view). The old code read the signer registry as a
  // signed stage and steered the job away from the public path; 0xdd98
  // never minted (balanceOf 0). The fix: "signed" needs a configured
  // signed STAGE, not a registered signer.
  const stub = new StubProvider({
    drop: unopenedDrop(),
    signers: [SIGNER_ADDR],
    feeRecipients: [FEE],
    mintReverts: true,
  });
  const events = [];
  const wallet = dummyWallet();
  const prepared = await prepareMint(directTarget(), wallet, (ev) => events.push(ev), { provider: stub });
  assert.equal(prepared.mode, 'force');
  assert.equal(prepared.fn, 'seadrop v2 mintPublic × 1');
  const tx = ethers.Transaction.from(prepared.rawTx);
  assert.equal(tx.to, SEADROP_V2);
  assert.ok(!events.some((ev) => String(ev.reason || '').includes('signed')),
    'must not warn signed for a public-only drop');
  const mech = await getMintMechanisms(SEADROP_V2, TOKEN, stub);
  assert.deepEqual(mech.signers, [SIGNER_ADDR]);
  assert.equal(mech.signedStage, null);
});

it('signed stage configured (v1-style) still classifies signed', async () => {
  const signedDrop = { mintPrice: 0n, startTime: nowSec() + 3600, endTime: nowSec() + 7200, maxTotalMintableByWallet: 1, feeBps: 0, restrictFeeRecipients: false };
  const stub = new StubProvider({
    drop: { mintPrice: 0n, startTime: 0, endTime: 0, maxTotalMintableByWallet: 1, feeBps: 0, restrictFeeRecipients: false },
    signedDrop,
    signers: [SIGNER_ADDR],
    feeRecipients: [FEE],
    mintReverts: true,
  });
  const mech = await getMintMechanisms(SEADROP_V2, TOKEN, stub);
  assert.ok(mech.signedStage, 'configured signed drop must be detected');
  assert.equal(mech.signedStage.startTime, signedDrop.startTime);
});

it('refusal: scatter and opensea targets cannot be pre-signed', async () => {
  const stub = new StubProvider();
  await assert.rejects(
    () => prepareMint({ source: 'scatter', contract: TOKEN, chain: 'robinhood', amount: 1 }, dummyWallet(), () => {}, { provider: stub }),
    (e) => /tidak bisa pre-sign/.test(e.message) && /\/mintat/.test(e.message),
  );
  await assert.rejects(
    () => prepareMint({ source: 'opensea', slug: 'some-slug', contract: TOKEN, chain: 'robinhood', amount: 1 }, dummyWallet(), () => {}, { provider: stub }),
    (e) => /tidak bisa pre-sign/.test(e.message) && /\/mintat/.test(e.message),
  );
});

it('generic: detected fn + readable price force-prepares when simulation fails', async () => {
  // Not a SeaDrop token at all (zero drop, no fee recipients, no signers) —
  // the generic detector finds mintPublic(uint256) and price reads 0.
  const stub = new StubProvider({
    drop: { mintPrice: 0n, startTime: 0, endTime: 0, maxTotalMintableByWallet: 1, feeBps: 0, restrictFeeRecipients: false },
    feeRecipients: [],
    signers: [],
    genericMintReverts: true,
  });
  const wallet = dummyWallet();
  const prepared = await prepareMint(directTarget(), wallet, () => {}, { provider: stub });
  assert.equal(prepared.mode, 'force');
  assert.equal(prepared.gasLimit, 500000n);
  assert.ok(prepared.fn.startsWith('mintPublic(uint256)'));
  const tx = ethers.Transaction.from(prepared.rawTx);
  assert.equal(tx.to, ethers.getAddress(TOKEN));
  assert.equal(tx.from, wallet.address);
});

it('prepareMany: per-wallet results, failures captured not thrown', async () => {
  const w1 = dummyWallet();
  const w2 = dummyWallet();
  const stub = new StubProvider({
    drop: unopenedDrop(),
    mintReverts: true,
    balanceByAddress: { [w1.address.toLowerCase()]: ethers.parseEther('1'), [w2.address.toLowerCase()]: 0n },
  });
  const results = await prepareMany(directTarget(), [w1, w2], () => {}, { provider: stub });
  assert.equal(results.length, 2);
  assert.equal(results[0].mode, 'force');
  assert.equal(results[0].wallet, w1.address);
  assert.equal(results[1].status, 'error');
  assert.match(results[1].error, /saldo tidak cukup/);
});

it('fireMany: broadcast only, hash verified, receipt reported', async () => {
  const stub = new StubProvider({ drop: unopenedDrop(), mintReverts: true });
  const wallet = dummyWallet();
  const prepared = await prepareMint(directTarget(), wallet, () => {}, { provider: stub });
  const results = await fireMany([prepared], () => {}, { provider: stub });
  assert.equal(results.length, 1);
  assert.equal(results[0].status, 'success');
  assert.equal(results[0].hash, prepared.hash);
  assert.equal(results[0].block, 123456);
  assert.equal(stub.broadcasts.length, 1);
  assert.equal(stub.broadcasts[0], prepared.rawTx);
});

it('waitUntil: returns after the time, aborts on signal', async () => {
  const start = Date.now();
  // +2 whole seconds: the wait is 1–2s depending on the second boundary.
  await waitUntil(Math.floor(Date.now() / 1000) + 2);
  assert.ok(Date.now() - start >= 1000, 'should wait at least ~1s');
  const c = new AbortController();
  c.abort();
  await assert.rejects(() => waitUntil(Math.floor(Date.now() / 1000) + 3600, c.signal), /schedule cancelled/);
});

// --- Bot-handler test: startPrefireJob runs a prepared job to 'done', and
// jobs.json never contains the signed rawTx. ---------------------------------
const JOBS_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'jobs.json');

it('handler: startPrefireJob runs a prepared job to done; jobs.json holds metadata only', async () => {
  // Clean slate: a stale jobs.json would be re-armed on import.
  if (fs.existsSync(JOBS_FILE)) fs.rmSync(JOBS_FILE);

  const testKey = ethers.Wallet.createRandom().privateKey;
  process.env.TELEGRAM_BOT_TOKEN = 'test-token';
  process.env.PRIVATE_KEY = testKey;
  process.env.ALLOWED_USER_IDS = '123';
  const botMod = await import('../src/bot.js');
  const { bot, addJob, startPrefireJob, persistJobs } = botMod;

  const sent = [];
  bot.sendMessage = async (chatId, text) => { sent.push(String(text)); return { message_id: sent.length }; };
  bot.editMessageText = async () => ({ message_id: 1 });

  const wallet = new ethers.Wallet(testKey);
  const stub = new StubProvider({ drop: unopenedDrop(), mintReverts: true });
  const target = directTarget();
  const prepared = await prepareMint(target, wallet, () => {}, { provider: stub });
  assert.equal(prepared.mode, 'force');

  const whenUnix = Math.floor(Date.now() / 1000) + 1;
  const job = addJob({
    mode: 'prefire', whenUnix, contract: TOKEN, chain: 'robinhood', amount: 1,
    wallets: 1, maxPriceWei: 0n, isUnlimited: false, status: 'scheduled', chatId: 123, target,
  });
  job.prepared = [prepared];
  persistJobs();
  const persisted = fs.readFileSync(JOBS_FILE, 'utf8');
  assert.ok(!persisted.includes('rawTx'), 'jobs.json must never contain rawTx');
  assert.ok(!persisted.includes(prepared.hash), 'jobs.json must never contain the prepared hash');
  assert.ok(persisted.includes('"mode": "prefire"'), 'jobs.json should hold prefire metadata');

  startPrefireJob(job, [prepared], {
    isUnlimited: false, maxPriceWei: 0n,
    fire: (onEvent) => fireMany([prepared], onEvent, { provider: stub }),
  });
  // Wait for the job to reach 'done' (wait ~1s + fire).
  const deadline = Date.now() + 10000;
  while (job.status !== 'done' && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
  assert.equal(job.status, 'done');
  assert.equal(stub.broadcasts.length, 1);
  assert.ok(sent.some((t) => t.includes('MINTED!')), 'final receipt should say MINTED!');

  bot.stopPolling();
});

// --- /mintat auto-prefire routing (v2.2) ---------------------------------
// routeMintatPrepare decides the /mintat path from a prepareMany outcome.
const HOODGREMLIN = '0xc5bd41f56a8a56d4440e616a5d09adcd26c09c23';

it('mintat route: all ready -> prefired (broadcast-only)', async () => {
  const botMod = await import('../src/bot.js');
  const ready = [
    { wallet: '0x1111111111111111111111111111111111111111', status: 'success', mode: 'force' },
    { wallet: '0x2222222222222222222222222222222222222222', status: 'success', mode: 'normal' },
  ];
  const route = botMod.routeMintatPrepare(ready);
  assert.equal(route.kind, 'prefired');
  assert.equal(route.ready.length, 2);
  assert.equal(route.failed.length, 0);
});

it('mintat route: all unprefirable -> fallback (fetch-at-open)', async () => {
  const botMod = await import('../src/bot.js');
  const refused = [
    { wallet: '0x1111111111111111111111111111111111111111', status: 'error', error: 'prefire tidak bisa: stage ini signed saja', unprefirable: true },
  ];
  const route = botMod.routeMintatPrepare(refused);
  assert.equal(route.kind, 'fallback');
});

it('mintat route: hard failure -> refuse (schedule nothing)', async () => {
  const botMod = await import('../src/bot.js');
  const failed = [
    { wallet: '0x1111111111111111111111111111111111111111', status: 'error', error: 'saldo tidak cukup: butuh 0.01 ETH', unprefirable: false },
  ];
  const route = botMod.routeMintatPrepare(failed);
  assert.equal(route.kind, 'refuse');
  assert.equal(route.failed[0].error, 'saldo tidak cukup: butuh 0.01 ETH');
});

it('mintat route: partial prepare -> prefired, failed wallet reported', async () => {
  const botMod = await import('../src/bot.js');
  // Wallets must match balanceByAddress — use fixed keys for determinism.
  const w1 = new ethers.Wallet('0x' + '11'.repeat(32));
  const w2 = new ethers.Wallet('0x' + '22'.repeat(32));
  const stub2 = new StubProvider({
    drop: unopenedDrop(),
    mintReverts: true,
    balanceByAddress: { [w1.address.toLowerCase()]: ethers.parseEther('1'), [w2.address.toLowerCase()]: 0n },
  });
  const prepared = await prepareMany(directTarget(), [w1, w2], () => {}, { provider: stub2 });
  const route = botMod.routeMintatPrepare(prepared);
  assert.equal(route.kind, 'prefired');
  assert.equal(route.ready.length, 1);
  assert.equal(route.ready[0].mode, 'force');
  assert.equal(route.failed.length, 1);
  assert.equal(route.failed[0].wallet, w2.address);
  assert.match(route.failed[0].error, /saldo tidak cukup/);
});

it('mintat dry-run (HoodGremlin case): unopened public stage -> force prepare -> prefired', async () => {
  const botMod = await import('../src/bot.js');
  const stub = new StubProvider({ drop: unopenedDrop(), mintReverts: true });
  const target = { source: 'direct', contract: HOODGREMLIN, chain: 'robinhood', amount: 1 };
  const prepared = await prepareMany(target, [dummyWallet()], () => {}, { provider: stub });
  assert.equal(prepared.length, 1);
  assert.equal(prepared[0].mode, 'force');
  assert.equal(prepared[0].contract, HOODGREMLIN);
  assert.equal(stub.estimateGasCalls, 0, 'force mode must never estimate gas');
  const route = botMod.routeMintatPrepare(prepared);
  assert.equal(route.kind, 'prefired');
  assert.equal(route.ready.length, 1);
});

it('mintat dry-run: signed-only target refuses prepare -> fallback, flagged unprefirable', async () => {
  const botMod = await import('../src/bot.js');
  const stub = new StubProvider({
    drop: { mintPrice: 0n, startTime: 0, endTime: 0, maxTotalMintableByWallet: 1, feeBps: 0, restrictFeeRecipients: false },
    signers: [SIGNER_ADDR],
    feeRecipients: [FEE],
    mintReverts: true,
  });
  const prepared = await prepareMany(directTarget(), [dummyWallet()], () => {}, { provider: stub });
  assert.equal(prepared.length, 1);
  assert.equal(prepared[0].status, 'error');
  assert.equal(prepared[0].unprefirable, true);
  assert.match(prepared[0].error, /tidak ada public mint/);
  const route = botMod.routeMintatPrepare(prepared);
  assert.equal(route.kind, 'fallback');
});

it('mintat dry-run: insufficient balance -> refuse, not unprefirable', async () => {
  const botMod = await import('../src/bot.js');
  const stub = new StubProvider({ drop: unopenedDrop(), mintReverts: true, balance: 0n });
  const prepared = await prepareMany(directTarget(), [dummyWallet()], () => {}, { provider: stub });
  assert.equal(prepared[0].status, 'error');
  assert.equal(prepared[0].unprefirable, false);
  assert.match(prepared[0].error, /saldo tidak cukup/);
  const route = botMod.routeMintatPrepare(prepared);
  assert.equal(route.kind, 'refuse');
});

// --- Restart behavior: a prefire-prepared /mintat job is marked FAILED
// (its signed tx lived in memory only), while a plain fallback /mintat job
// re-arms. Drives reloadJobs() directly after writing jobs.json.
it('restart: prefired /mintat job FAILED with "kirim ulang /mintat"; fallback /mintat re-arms', async () => {
  const botMod = await import('../src/bot.js');
  const { bot, jobs, reloadJobs } = botMod;
  const mySent = [];
  bot.sendMessage = async (chatId, text) => { mySent.push(String(text)); return { message_id: mySent.length }; };
  bot.editMessageText = async () => ({ message_id: 1 });

  const future = Math.floor(Date.now() / 1000) + 3600;
  const base = {
    contract: TOKEN, chain: 'robinhood', amount: 1, wallets: 1, walletIndices: [0],
    maxPriceWei: '0', isUnlimited: false, status: 'scheduled', chatId: 123,
    createdAt: Date.now(), target: directTarget(),
  };
  const saved = [
    { ...base, id: '10', mode: 'at', whenUnix: future, prefired: true },
    { ...base, id: '11', mode: 'at', whenUnix: future },
  ];
  fs.writeFileSync(JOBS_FILE, JSON.stringify(saved, null, 2));

  reloadJobs();

  // Prefired job: failed synchronously, user told to re-send /mintat.
  const prefiredJob = jobs.get('10');
  assert.ok(prefiredJob, 'prefired job should stay in the map as failed');
  assert.equal(prefiredJob.status, 'failed');
  assert.ok(mySent.some((t) => t.includes('#10') && t.includes('kirim ulang /mintat')),
    'restart must tell the user to re-send /mintat for the prefired job');
  assert.ok(!mySent.some((t) => t.includes('#11') && t.includes('kirim ulang')),
    'fallback job must not get a re-send message');

  // Fallback job: re-armed (scheduled, then running once the runner starts).
  const deadline = Date.now() + 5000;
  let fallbackJob;
  while (Date.now() < deadline) {
    fallbackJob = jobs.get('11');
    if (fallbackJob && (fallbackJob.status === 'running' || fallbackJob.status === 'scheduled')) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.ok(fallbackJob, 'fallback job should be re-armed');
  assert.ok(['scheduled', 'running'].includes(fallbackJob.status), `fallback job status should be scheduled/running, got ${fallbackJob.status}`);

  // Stop the re-armed runner's wait loop (best effort — the after() hook
  // fast-exits the process regardless).
  fallbackJob.controller.abort();
});

after(() => {
  // Remove the jobs.json the handler test persisted (the tarball must not
  // ship it), then exit fast: the bot's 60s job-deletion timer is the only
  // pending handle. Only fast-exit when every test passed.
  try { if (fs.existsSync(JOBS_FILE)) fs.rmSync(JOBS_FILE); } catch { /* ignore */ }
  if (!failures) setTimeout(() => process.exit(0), 50);
});
