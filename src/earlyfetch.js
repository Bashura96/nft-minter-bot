// earlyfetch.js — fetch signed payload LEBIH AWAL untuk stage yang tx-nya
// dibangun server (OpenSea OS2 signed/scatter), lalu pre-sign sebelum buka.
//
// v2.4.0: stage signed/scatter/OS2 di-skip prefire → signature baru diambil
// SAAT buka (fetch + sign + broadcast = telat 1–2 detik, kalah FCFS).
// v2.5.0: mulai polling API sejak T-10m (EARLY_FETCH_LEAD_MS). Begitu server
// mau menerbitkan tx/signature (sering beberapa menit sebelum open, karena
// stage sudah terbaca di API), tx langsung di-sign (force gas kalau simulasi
// masih revert karena belum buka) dan dipegang di memory. Saat open, tinggal
// broadcast-only via fireManyBumped — sama seperti jalur prefire biasa.
//
// Kalau server tetap menolak sampai open (signature benar-benar baru terbit
// saat buka), polling lanjut sampai open+grace lalu menyerah per wallet;
// schedule.js fallback ke mintOne untuk wallet yang gagal (perilaku lama,
// tidak lebih buruk). Polling paralel per wallet, interval mengecil
// mendekati open: >60s → 5s, >10s → 1s, <=10s → 250ms.
import { ethers } from 'ethers';
import { getProvider, CHAIN_IDS } from './chains.js';
import { buildOpenseaMint, explainOpenseaError } from './opensea-drop.js';
import { getSessionCookies } from './opensea-auth.js';
import { getEligibleLists, pickBestList, buildScatterMint } from './scatter.js';
import { simulateTx, autoGas, forceGas } from './mint.js';
import { signTxFields } from './prefire.js';
import { assertPriceProtection } from './price.js';
import { loadGasConfig, checkBalance } from './gas.js';

export const EARLY_FETCH_LEAD_MS = 10 * 60 * 1000; // mulai polling T-10m
export const EARLY_FETCH_GRACE_MS = 30 * 1000;     // lanjut polling s.d. open+30s

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Target yang tx-nya dibangun server → kandidat early-fetch.
export function isEarlyFetchTarget(target) {
  return target.source === 'scatter' || (target.source === 'opensea' && !!target.slug);
}

// Interval polling berdasarkan sisa waktu ke open.
export function earlyPollIntervalMs(remainingMs) {
  if (remainingMs > 60_000) return 5_000;
  if (remainingMs > 10_000) return 1_000;
  return 250;
}

// Error yang TIDAK akan berubah dengan retry sebelum open — berhenti polling
// wallet ini lebih awal supaya tidak membakar rate-limit API. Hati-hati:
// NotEligible/InsufficientMintsRemaining bisa saja baru akurat setelah stage
// aktif, jadi hanya dianggap fatal SETELAH open (lihat pollSignedTx).
const FATAL_AFTER_OPEN_RE = /NotEligibleError|InsufficientMintsRemainingError|not eligible|jatah mint habis/i;
const FATAL_ALWAYS_RE = /proteksi harga|price exceeded|melebihi batas proteksi|insufficient funds|saldo tidak cukup/i;

// Ambil tx siap-sign dari server untuk satu wallet (satu percobaan).
// Return { to, data, value, fnLabel, price, erc20s } atau throw.
export async function fetchSignedTx(target, signer, amount, onEvent = () => {}, opts = {}) {
  if (target.source === 'scatter') {
    const slug = target.scatter?.slug || target.slug;
    const getLists = opts.getEligibleLists ?? getEligibleLists;
    const build = opts.buildScatterMint ?? buildScatterMint;
    const lists = await getLists(slug, signer.address);
    const list = pickBestList(lists);
    if (!list) throw new Error(`scatter: wallet ${signer.address.slice(0, 10)}… not eligible for any mint list`);
    const built = await build({
      collectionAddress: target.contract,
      chainId: target.scatter?.chainId ?? undefined,
      minterAddress: signer.address,
      lists: [{ id: list.id, quantity: amount }],
      affiliate: target.affiliate,
    });
    return {
      to: built.to, data: built.data, value: built.value,
      fnLabel: `scatter "${list.name}" × ${amount}`,
      price: built.value, erc20s: built.erc20s || [],
    };
  }

  // OpenSea OS2: coba unauthenticated dulu (public), lalu authenticated
  // (signed/GTD) — sama seperti mintOpenseaDrop, tapi tanpa sign/send.
  const build = opts.buildOpenseaMint ?? buildOpenseaMint;
  const buildArgs = {
    slug: target.slug,
    minterAddress: signer.address,
    contract: target.contract,
    chain: target.chain,
    tokenId: target.tokenId || '0',
    quantity: amount,
  };
  let built;
  try {
    built = await build(buildArgs);
  } catch (firstErr) {
    let cookie;
    try {
      cookie = await (opts.getSessionCookies ?? getSessionCookies)(signer);
    } catch {
      throw firstErr; // login gagal → error publik lebih jelas
    }
    try {
      built = await build({ ...buildArgs, cookie });
    } catch (authErr) {
      const { meaning } = explainOpenseaError(authErr.message);
      throw new Error(`opensea: ${meaning} (${authErr.message})`);
    }
  }
  const stageLabel = built.stageType === 'PUBLIC_SALE' ? 'public'
    : built.stageType === 'SIGNED_PRESALE' ? 'presale/GTD'
    : built.stageType === 'MERKLE_PRESALE' ? 'allowlist'
    : built.stageType || '?';
  return {
    to: built.to, data: built.data, value: built.value,
    fnLabel: `opensea ${stageLabel}${built.stageIndex != null ? ` #${built.stageIndex}` : ''} × ${amount}`,
    price: built.value, erc20s: [],
    stageType: built.stageType, stageIndex: built.stageIndex,
  };
}

// Poll fetchFn sampai tx didapat / deadline / error fatal / abort.
// deadlineMs default open+grace. Return tx; throw error terakhir.
export async function pollSignedTx(fetchFn, { openAtMs, deadlineMs, signal, onEvent = () => {}, wallet } = {}) {
  const deadline = deadlineMs ?? (openAtMs + EARLY_FETCH_GRACE_MS);
  let attempts = 0;
  let lastErr = new Error('early-fetch: belum ada percobaan');
  for (;;) {
    if (signal?.aborted) throw new Error('schedule cancelled');
    attempts += 1;
    try {
      const tx = await fetchFn();
      onEvent({ stage: 'early_fetched', wallet, attempts, leadMs: openAtMs - Date.now() });
      return tx;
    } catch (e) {
      lastErr = e;
      const msg = e.shortMessage || e.message || '';
      if (FATAL_ALWAYS_RE.test(msg)) throw e;
      if (Date.now() >= openAtMs && FATAL_AFTER_OPEN_RE.test(msg)) throw e;
      const now = Date.now();
      if (now >= deadline) break;
      if (attempts % 10 === 0) onEvent({ stage: 'early_waiting', wallet, attempts, lastErr: msg });
      const wait = Math.min(earlyPollIntervalMs(openAtMs - now), deadline - now);
      await sleep(Math.max(10, wait));
    }
  }
  throw new Error(`early-fetch: signature belum terbit sampai deadline (${attempts} percobaan). last: ${lastErr.shortMessage || lastErr.message}`);
}

const ERC20_ABI = [
  'function allowance(address owner, address spender) view returns (uint256)',
  'function approve(address spender, uint256 amount) returns (bool)',
];

// Prepare satu wallet jalur early-fetch: polling signature → (scatter:
// approve ERC20 exact-need LEBIH AWAL, sebelum open) → proteksi harga →
// gas (auto kalau simulasi lolos, force kalau belum buka) → saldo → nonce →
// SIGN. Return prepared object kompatibel fireManyBumped.
export async function prepareEarlyMint(target, wallet, onEvent = () => {}, opts = {}) {
  const provider = opts.provider ?? getProvider(target.chain);
  const signer = wallet.connect ? wallet.connect(provider) : wallet;
  const amount = target.amount || 1;
  const chainId = CHAIN_IDS[target.chain];
  if (!chainId) throw new Error(`unknown chain: ${target.chain}`);
  const openAtMs = opts.openAtMs ?? Date.now();

  onEvent({ stage: 'target', contract: target.contract, chain: target.chain, amount });
  onEvent({ stage: 'early_polling', wallet: signer.address, leadMs: openAtMs - Date.now() });

  const fetchFn = opts.fetchSignedTx
    ?? (() => fetchSignedTx(target, signer, amount, onEvent, opts));
  const built = await pollSignedTx(fetchFn, {
    openAtMs,
    deadlineMs: opts.deadlineMs,
    signal: opts.signal,
    onEvent,
    wallet: signer.address,
  });

  assertPriceProtection({ actualPriceWei: built.price, maxPriceWei: opts.maxPriceWei, context: built.fnLabel });
  onEvent({ stage: 'detected', fn: built.fnLabel, price: ethers.formatEther(built.price) });

  // Scatter ERC20: approve exact-need sekarang (sebelum open), tunggu mined,
  // baru kunci nonce mint — approve tidak lagi makan waktu di detik open.
  for (const erc20 of built.erc20s || []) {
    const token = new ethers.Contract(erc20.address, ERC20_ABI, signer);
    const need = BigInt(erc20.amount);
    const have = await token.allowance(signer.address, target.contract);
    if (have < need) {
      onEvent({ stage: 'approve', token: erc20.address, amount: erc20.amount, early: true });
      const atx = await token.approve(target.contract, need);
      await atx.wait();
    }
  }

  const txRequest = { to: built.to, from: signer.address, data: built.data, value: built.value };
  let gas;
  let mode = 'early';
  try {
    await simulateTx(provider, txRequest);
    onEvent({ stage: 'simulated' });
    gas = await autoGas(provider, txRequest, opts.cfg);
  } catch {
    // Stage belum buka (signature sudah terbit tapi mint belum aktif) →
    // force gas seperti prefire force mode. Kalau ternyata sudah buka dan
    // simulasi gagal karena sebab lain, tx bisa revert saat fire — sama
    // risikonya dengan force mode yang sudah ada, dan proteksi harga +
    // saldo tetap dicek di bawah.
    mode = 'early-force';
    onEvent({ stage: 'force', reason: 'signature dapat duluan, stage belum buka — tanpa simulasi', wallet: signer.address });
    gas = await forceGas(provider, opts.cfg);
  }
  onEvent({ stage: 'gas', gasLimit: gas.gasLimit.toString() });

  const feePerGas = gas.maxFeePerGas ?? gas.gasPrice;
  await checkBalance(provider, signer.address, txRequest.value ?? 0n, gas.gasLimit, feePerGas, ethers.formatEther(built.price));

  const nonce = await provider.getTransactionCount(signer.address, 'pending');
  const { rawTx, hash } = await signTxFields(signer, { txRequest, gas, nonce, chainId });

  const prepared = {
    rawTx,
    hash,
    to: txRequest.to,
    data: txRequest.data,
    value: txRequest.value ?? 0n,
    gasLimit: gas.gasLimit,
    maxFeePerGas: gas.maxFeePerGas ?? null,
    maxPriorityFeePerGas: gas.maxPriorityFeePerGas ?? null,
    gasPrice: gas.gasPrice ?? null,
    nonce,
    chainId,
    contract: target.contract,
    chain: target.chain,
    amount,
    fn: built.fnLabel,
    priceEth: ethers.formatEther(built.price),
    wallet: signer.address,
    preparedAt: Math.floor(Date.now() / 1000),
    mode,
  };
  onEvent({ stage: 'prepared', hash, wallet: signer.address, nonce, gasLimit: gas.gasLimit.toString(), mode });
  return prepared;
}

// Prepare semua wallet paralel (nonce per wallet). Tidak pernah reject
// sebagai kesatuan — gagal per wallet ditangkap, schedule fallback mintOne.
export async function prepareEarlyMany(target, wallets, onEvent = () => {}, opts = {}) {
  const results = new Array(wallets.length);
  await Promise.all(wallets.map(async (w, i) => {
    const tag = (ev) => onEvent({ ...ev, wallet: w.address });
    try {
      results[i] = await prepareEarlyMint(target, w, tag, opts);
    } catch (e) {
      results[i] = { wallet: w.address, status: 'error', error: e.shortMessage || e.message };
      onEvent({ stage: 'wallet_error', wallet: w.address, error: results[i].error });
    }
  }));
  return results;
}
