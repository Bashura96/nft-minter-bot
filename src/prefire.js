// prefire.js — prepare (sign everything up front) + fire (broadcast only).
//
// Model: saat /prefire diterima, seluruh alur mint dijalankan SEKARANG —
// deteksi fungsi/harga, proteksi harga, simulasi, gas, cek saldo, kunci
// nonce — lalu tx di-SIGN. rawTx yang sudah ter-sign dipegang di MEMORY saja
// dan TIDAK PERNAH ditulis ke disk, jobs.json, atau log (yang dicatat hanya
// hash). Saat waktunya tiba, firePrepared() hanya me-broadcast rawTx itu.
//
// Dua mode prepare:
//   normal — simulasi live lolos → gas dari estimasi (seperti mint biasa).
//   force  — simulasi gagal KARENA stage belum buka, dan public mint-nya
//     memang terkonfigurasi (atau allowlist merkle / generic yang terdeteksi)
//     → skip simulasi + estimasi, gas limit tetap 500000, fee mengikuti
//     rumus autoGas. Tx-nya TIDAK terverifikasi dan bisa revert saat fire.
//     Dipakai hanya kalau stage belum buka; stage yang sudah buka tapi
//     simulasinya gagal (sold out, sudah mint, dsb.) tetap dilempar sebagai
//     error, bukan di-force.
//
// Batasan jujur: stage SIGNED (signature diterbitkan server OpenSea saat
// buka) tidak bisa di-pre-sign oleh siapa pun — kalau tidak ada public mint
// yang bisa dibangun, prepare menolak dengan jelas (pakai /mintat).
import { ethers } from 'ethers';
import { getProvider, CHAIN_IDS } from './chains.js';
import { buildMintTxRequest, simulateTx, autoGas, forceGas, waitAndReport } from './mint.js';
import { assertPriceProtection } from './price.js';
import { loadGasConfig, checkBalance } from './gas.js';
import { broadcastRawTx, fireWithBump } from './broadcast.js';

// Sources whose tx cannot be fully built up front.
const UNPREFIRABLE = {
  scatter: 'prefire tidak bisa: scatter butuh approve ERC20 + API saat buka — tidak bisa pre-sign (pakai /mintat)',
  opensea: 'prefire tidak bisa: tx OpenSea OS2 dibangun server OpenSea saat buka — tidak bisa pre-sign (pakai /mintat)',
};

// A refusal (not a failure): the target provably cannot be pre-signed, so
// the caller should fall back to the fetch-at-open path instead of failing.
// Carried as `error.code` so prepareMany can preserve it per wallet.
export function isUnprefirableError(e) {
  return e?.code === 'UNPREFIRABLE';
}
function unprefirableError(message) {
  const e = new Error(message);
  e.code = 'UNPREFIRABLE';
  return e;
}

// Build + simulate-or-force + gas + balance + nonce — SEMUA langkah prepare
// KECUALI sign. Dipakai prepareMint (sign sekali) dan prepareVariants di
// presign.js (sign beberapa varian fee dengan nonce yang sama), supaya logika
// build tidak pernah diduplikasi. Kembalikan fields yang siap di-sign.
export async function prepareTxFields(target, wallet, onEvent = () => {}, opts = {}) {
  if (target.source === 'scatter') throw unprefirableError(UNPREFIRABLE.scatter);
  if (target.source === 'opensea' && target.slug) throw unprefirableError(UNPREFIRABLE.opensea);

  // Injectable for tests; defaults to the real chain provider.
  const provider = opts.provider ?? getProvider(target.chain);
  const signer = wallet.connect(provider);
  const amount = target.amount || 1;
  const chainId = CHAIN_IDS[target.chain];
  if (!chainId) throw new Error(`unknown chain: ${target.chain}`);

  onEvent({ stage: 'target', contract: target.contract, chain: target.chain, amount });

  // allowInactive: return the built tx even when its stage is not open yet —
  // prefire decides force vs refuse from the stage metadata instead of
  // failing here with "belum aktif".
  const built = await buildMintTxRequest(target, signer, provider, amount, onEvent, { allowInactive: true });
  const { txRequest, fnLabel, price } = built;
  onEvent({ stage: 'detected', fn: fnLabel, price: ethers.formatEther(price) });
  assertPriceProtection({ actualPriceWei: price, maxPriceWei: opts.maxPriceWei, context: fnLabel });

  // Try a live simulation first: an open stage prepares the normal way.
  // Only when simulation fails AND the stage is provably not open yet do we
  // fall back to force mode.
  let gas;
  let mode = 'normal';
  try {
    await simulateTx(provider, txRequest);
    onEvent({ stage: 'simulated' });
    gas = await autoGas(provider, txRequest, opts.cfg);
  } catch (e) {
    const simErr = e;
    // Signed-only drops have no public mint to build — refuse instead of
    // signing a tx that must revert. (An unconfigured drop reports
    // active=true vacuously, so dropConfigured — not active — is the gate.)
    if (built.kind === 'public' && !built.dropConfigured) {
      throw unprefirableError('prefire tidak bisa: tidak ada public mint yang bisa di-pre-sign (stage ini signed saja) — pakai /mintat, tx-nya dibangun OpenSea saat buka');
    }
    // Stage open but simulation still fails = a real problem (sold out,
    // already minted, bad params) — never paper over it with force mode.
    // Generic mints carry no window info, so a detected fn + readable price
    // is the "configured" signal and force applies there.
    const notOpenYet = built.kind === 'generic' ? true : !built.active;
    if (!notOpenYet) throw simErr;
    mode = 'force';
    onEvent({ stage: 'force', reason: 'stage belum buka — tanpa simulasi', wallet: signer.address });
    gas = await forceGas(provider, opts.cfg);
  }
  onEvent({ stage: 'gas', gasLimit: gas.gasLimit.toString() });

  // Balance check: mint price + worst-case gas cost must fit the wallet.
  const feePerGas = gas.maxFeePerGas ?? gas.gasPrice;
  await checkBalance(provider, signer.address, txRequest.value ?? 0n, gas.gasLimit, feePerGas, ethers.formatEther(price));

  // Nonce is locked NOW (pending). If this wallet sends any other tx before
  // fire, the prepared tx's nonce goes stale and broadcast will fail.
  const nonce = await provider.getTransactionCount(signer.address, 'pending');

  return { txRequest, gas, mode, nonce, chainId, fnLabel, price, signer, provider, target, amount };
}

// Sign fields lengkap jadi rawTx. ethers v6 Wallet.signTransaction does NOT
// populate missing fields — every field must be set explicitly here (type,
// gas, nonce, chainId). `from` must not be part of a signed tx.
export async function signTxFields(signer, fields) {
  const is1559 = fields.gas.maxFeePerGas != null;
  const fullTx = {
    ...fields.txRequest,
    ...fields.gas,
    nonce: fields.nonce,
    chainId: fields.chainId,
    type: is1559 ? 2 : 0,
  };
  delete fullTx.from; // `from` must not be part of a signed tx
  const rawTx = await signer.signTransaction(fullTx);
  return { rawTx, hash: ethers.keccak256(rawTx) };
}

// Prepare one wallet: build + simulate-or-force + gas + balance + nonce + SIGN.
// Returns a prepared object held in memory only. The rawTx field must never
// be logged or written to disk — log only `hash`. `data` ikut disimpan (bukan
// rahasia — calldata publik) supaya bump loop bisa sign ulang dari fields
// yang sama tanpa membangun ulang tx.
export async function prepareMint(target, wallet, onEvent = () => {}, opts = {}) {
  const fields = await prepareTxFields(target, wallet, onEvent, opts);
  const { rawTx, hash } = await signTxFields(fields.signer, fields);
  const { txRequest, gas, mode, nonce, chainId, fnLabel, price } = fields;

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
    amount: fields.amount,
    fn: fnLabel,
    priceEth: ethers.formatEther(price),
    wallet: fields.signer.address,
    preparedAt: Math.floor(Date.now() / 1000),
    mode,
  };
  onEvent({ stage: 'prepared', hash, wallet: fields.signer.address, nonce, gasLimit: gas.gasLimit.toString(), mode });
  return prepared;
}

// Prepare every wallet. Each wallet gets its own nonce. Never rejects as a
// whole — a failed wallet is captured per wallet. Never pass the same wallet
// twice: the second prepare would reuse the same nonce.
export async function prepareMany(target, wallets, onEvent = () => {}, opts = {}) {
  const results = new Array(wallets.length);
  await Promise.all(wallets.map(async (w, i) => {
    const tag = (ev) => onEvent({ ...ev, wallet: w.address });
    try {
      results[i] = await prepareMint(target, w, tag, opts);
    } catch (e) {
      results[i] = { wallet: w.address, status: 'error', error: e.shortMessage || e.message, unprefirable: isUnprefirableError(e) };
      onEvent({ stage: 'wallet_error', wallet: w.address, error: results[i].error });
    }
  }));
  return results;
}

// Fire one prepared tx: broadcast ONLY. No signing, no simulation, no fetch.
// Verifies the broadcast hash matches the hash predicted at prepare time.
// Broadcast lewat semua RPC (RPC_URLS) sekaligus — default AKTIF. Broadcast
// lama lewat provider tunggal adalah kasus khusus dengan satu URL.
export async function firePrepared(prepared, onEvent = () => {}, opts = {}) {
  // Injectable for tests; defaults to the real chain provider.
  const cfg = opts.cfg ?? loadGasConfig();
  const provider = opts.provider ?? getProvider(prepared.chain);
  // broadcastRawTx mengembalikan TransactionResponse dari provider pertama
  // yang menerima (kalau ada), supaya waitAndReport bisa menunggu receipt
  // seperti jalur lama. Kalau RPC hanya mengembalikan hash string, poll
  // getTransactionReceipt sampai receipt-nya muncul.
  const sent = await broadcastRawTx(prepared.rawTx, prepared.chain, cfg, { provider });
  if (sent.hash.toLowerCase() !== prepared.hash.toLowerCase()) {
    throw new Error(`hash broadcast (${sent.hash}) tidak cocok dengan hash prepare (${prepared.hash})`);
  }
  const tx = sent.txResponse ?? {
    hash: sent.hash,
    wait: async () => {
      for (;;) {
        const receipt = await provider.getTransactionReceipt(sent.hash);
        if (receipt) return receipt;
        await new Promise((r) => setTimeout(r, 1000));
      }
    },
  };
  return waitAndReport(tx, {
    contract: prepared.contract,
    chain: prepared.chain,
    amount: prepared.amount,
    fnLabel: prepared.fn,
    priceEth: prepared.priceEth,
  }, onEvent);
}

// Fire every prepared tx concurrently. Never rejects as a whole — failures
// are captured per wallet. Error entries from prepareMany are passed through
// untouched (nothing to broadcast for them).
export async function fireMany(preparedList, onEvent = () => {}, opts = {}) {
  const results = new Array(preparedList.length);
  await Promise.all(preparedList.map(async (p, i) => {
    const tag = (ev) => onEvent({ ...ev, wallet: p.wallet });
    if (p.status === 'error') { results[i] = p; return; }
    try {
      results[i] = await firePrepared(p, tag, opts);
    } catch (e) {
      results[i] = { wallet: p.wallet, status: 'error', error: e.shortMessage || e.message };
      onEvent({ stage: 'wallet_error', wallet: p.wallet, error: results[i].error });
    }
  }));
  return results;
}

// Fire banyak prepared tx dengan bump otomatis (fireWithBump per wallet).
// Sama seperti fireMany — tidak pernah reject sebagai satu kesatuan, gagal
// per wallet ditangkap di results. Wallets dicocokkan dari prepared[].wallet
// (address); wallet yang tidak ketemu = null -> tidak bisa bump/re-sign,
// hanya broadcast satu varian.
export async function fireManyBumped(preparedList, wallets, onEvent = () => {}, opts = {}) {
  const results = new Array(preparedList.length);
  await Promise.all(preparedList.map(async (p, i) => {
    const tag = (ev) => onEvent({ ...ev, wallet: p.wallet });
    if (p.status === 'error') { results[i] = p; return; }
    const wallet = (wallets || []).find((w) => w.address?.toLowerCase() === String(p.wallet).toLowerCase()) ?? null;
    try {
      const { hash, receipt } = await fireWithBump(p, wallet, tag, opts);
      results[i] = await waitAndReport({ hash, wait: async () => receipt }, { contract: p.contract, chain: p.chain, amount: p.amount, fnLabel: p.fn, priceEth: p.priceEth }, tag);
    } catch (e) {
      results[i] = { wallet: p.wallet, status: 'error', error: e.shortMessage || e.message };
      onEvent({ stage: 'wallet_error', wallet: p.wallet, error: results[i].error });
    }
  }));
  return results;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Sleep until an absolute unix timestamp, abortable via an AbortSignal.
// Throws 'schedule cancelled' on abort so the caller can stop silently.
export async function waitUntil(whenUnix, signal) {
  for (;;) {
    if (signal?.aborted) throw new Error('schedule cancelled');
    const remainingMs = whenUnix * 1000 - Date.now();
    if (remainingMs <= 0) return;
    await sleep(Math.min(remainingMs, 5000));
  }
}
