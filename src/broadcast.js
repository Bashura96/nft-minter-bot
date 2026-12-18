// broadcast.js — broadcast mentah + bump/re-sign otomatis + trigger blok.
//
// Satu-satunya tempat rawTx yang sudah di-sign dikirim ke chain:
//   broadcastRawTx      — kirim ke SEMUA RPC sekaligus (RPC_URLS), sukses
//                         kalau salah satu menerima.
//   fireWithBump        — broadcast, tunggu 1-2 blok; kalau belum ada
//                         receipt, bump fee (+15%, minimal 10%) dengan nonce
//                         YANG SAMA, sign ulang, broadcast lagi. Berhenti
//                         kalau tx revert (bukan bump) atau cap terlampaui.
//   waitForBlockTimestamp / waitForSaleOpen — trigger berdasarkan timestamp
//                         blok / state kontrak, bukan jam lokal.
//
// RAW TX TIDAK PERNAH DI-LOG di sini — hanya hash-nya.
import { ethers } from 'ethers';
import { getProvider, makeRpcProvider, RPCS } from './chains.js';
import { loadGasConfig, getBaseFee, calcFees, bumpFees, selectVariant } from './gas.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Error broadcast yang berarti "tx sudah ada di mempool" — bukan kegagalan.
const BENIGN_RE = /already known|nonce too low|already imported|transaction already in/i;

// Provider untuk broadcast: RPC_URLS (comma-separated) kalau di-set, kalau
// tidak pakai RPC per-chain yang sudah ada (perilaku lama, jangan rusak).
export function getBroadcastProviders(chain, cfg = loadGasConfig()) {
  const urls = cfg.rpcUrls?.length ? cfg.rpcUrls : [RPCS[chain]];
  if (!urls[0]) throw new Error(`unknown chain: ${chain}`);
  return urls.map((u) => makeRpcProvider(u, chain));
}

async function sendOne(provider, rawTx) {
  if (typeof provider.broadcastTransaction === 'function') {
    const res = await provider.broadcastTransaction(rawTx);
    // ethers TransactionResponse (punya .wait) — kembalikan apa adanya.
    if (res && typeof res === 'object') return res;
    return { hash: res };
  }
  // RPC mentah (eth_sendRawTransaction) hanya mengembalikan hash string.
  const hash = await provider.send('eth_sendRawTransaction', [rawTx]);
  return { hash };
}

function providerUrl(p) {
  try { return p?._getConnection?.().url ?? null; } catch { return null; }
}

// Kirim rawTx ke semua provider paralel. Sukses kalau >= 1 menerima; error
// "already known"/"nonce too low" dari endpoint lain diabaikan. Kalau semua
// gagal, lempar error pertama yang bukan benign. Kembalikan juga txResponse
// dari provider pertama yang menerima (untuk menunggu receipt).
// Provider: opts.providers (eksplisit) > opts.provider + RPC_URLS > RPC_URLS
// atau RPC per-chain. Endpoint yang sama (URL sama) hanya dikirim sekali.
export async function broadcastRawTx(rawTx, chain, cfg = loadGasConfig(), opts = {}) {
  let providers;
  if (opts.providers) {
    providers = opts.providers;
  } else if (opts.provider) {
    providers = [opts.provider];
    if (cfg.rpcUrls?.length) providers.push(...cfg.rpcUrls.map((u) => makeRpcProvider(u, chain)));
  } else {
    providers = getBroadcastProviders(chain, cfg);
  }
  const seenUrls = new Set();
  providers = providers.filter((p) => {
    const u = providerUrl(p);
    if (!u || !seenUrls.has(u)) { if (u) seenUrls.add(u); return true; }
    return false;
  });
  const hash = ethers.keccak256(rawTx);
  const settled = await Promise.allSettled(providers.map(async (p) => {
    try {
      return await sendOne(p, rawTx);
    } catch (e) {
      // Retry sekali hanya untuk error jaringan/timeout — revert/benign
      // tidak perlu diulang.
      const msg = e?.shortMessage || e?.message || '';
      if (!BENIGN_RE.test(msg) && /timeout|network|ECONN|ENOTFOUND|socket hang up/i.test(msg)) {
        await sleep(200);
        return await sendOne(p, rawTx);
      }
      throw e;
    }
  }));
  let accepted = 0;
  let alreadyKnown = 0;
  let firstErr = null;
  let txResponse = null;
  for (const s of settled) {
    if (s.status === 'fulfilled') {
      const h = s.value?.hash;
      if (h && String(h).toLowerCase() !== hash.toLowerCase()) continue; // hash tidak cocok — jangan hitung
      accepted++;
      if (!txResponse && s.value && typeof s.value.wait === 'function') txResponse = s.value;
    } else {
      const msg = s.reason?.shortMessage || s.reason?.message || '';
      if (BENIGN_RE.test(msg)) alreadyKnown++;
      else if (!firstErr) firstErr = s.reason;
    }
  }
  if (accepted > 0) return { hash, acceptedBy: accepted, txResponse };
  if (alreadyKnown > 0) return { hash, acceptedBy: 0, alreadyKnown: true, txResponse: null };
  throw new Error(`broadcast gagal di semua RPC (${providers.length}): ${firstErr?.shortMessage || firstErr?.message || 'unknown'}`);
}

// Tunggu receipt sampai `blocks` blok berlalu sejak blok sekarang. Kembalikan
// receipt, atau null kalau tidak ada receipt dalam jendela itu.
export async function waitReceiptOrTimeout(provider, hash, blocks = 2, opts = {}) {
  const pollMs = opts.pollMs ?? 1000;
  const timeoutMs = opts.timeoutMs ?? 90_000;
  const deadline = Date.now() + timeoutMs;
  let startBlock = null;
  try { startBlock = await provider.getBlockNumber(); } catch { startBlock = null; }
  for (;;) {
    try {
      const receipt = await provider.getTransactionReceipt(hash);
      if (receipt) return receipt;
    } catch { /* RPC goyah — coba lagi */ }
    if (startBlock != null) {
      try {
        const bn = await provider.getBlockNumber();
        if (bn >= startBlock + blocks) return null;
      } catch { /* abaikan, andalkan timeout */ }
    }
    if (Date.now() >= deadline) return null;
    await sleep(pollMs);
  }
}

// Decode alasan revert dengan me-replay tx di blok receipt-nya (best effort).
// Tidak pernah lempar — kembalikan string alasan atau 'unknown'.
export async function decodeRevertReason(provider, fields, blockNumber) {
  try {
    await provider.call(
      { to: fields.to, from: fields.from, data: fields.data, value: fields.value ?? 0n },
      blockNumber,
    );
    return 'unknown (replay lolos — revert tidak bisa di-decode)';
  } catch (e) {
    return e?.shortMessage || e?.reason || e?.info?.error?.message || e?.message || 'unknown';
  }
}

// Tunggu sampai timestamp blok terbaru >= targetTs (unix detik). Dipakai
// sebagai trigger broadcast — jam lokal tidak dipercaya.
export async function waitForBlockTimestamp(provider, targetTs, opts = {}) {
  const pollMs = opts.pollMs ?? 1000;
  const timeoutMs = opts.timeoutMs ?? 10 * 60 * 1000;
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (opts.signal?.aborted) throw new Error('schedule cancelled');
    const block = await provider.getBlock('latest');
    if (block && Number(block.timestamp) >= targetTs) return block;
    if (Date.now() >= deadline) throw new Error(`timeout menunggu timestamp blok ${targetTs}`);
    await sleep(pollMs);
  }
}

// Tunggu sampai jendela sale on-chain buka (block timestamp >= startTime).
// resolveWindow: async (target) => { startTime, endTime } | null — default
// null (pemanggil yang menyuntikkan resolveOpenWindow dari schedule.js).
// Lempar kalau stage sudah berakhir sebelum sempat buka.
export async function waitForSaleOpen(target, provider, opts = {}) {
  const resolveWindow = opts.resolveWindow ?? (async () => null);
  const pollMs = opts.pollMs ?? 5000;
  const timeoutMs = opts.timeoutMs ?? 10 * 60 * 1000;
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (opts.signal?.aborted) throw new Error('schedule cancelled');
    const win = await resolveWindow(target);
    if (win && win.startTime > 0) {
      const block = await provider.getBlock('latest');
      const nowBlock = block ? Number(block.timestamp) : Math.floor(Date.now() / 1000);
      if (win.endTime > 0 && nowBlock >= win.endTime) throw new Error('stage sudah berakhir sebelum sempat buka');
      if (nowBlock >= win.startTime) return win;
    }
    if (Date.now() >= deadline) throw new Error('timeout menunggu sale buka');
    await sleep(pollMs);
  }
}

// Bidang tx lengkap untuk (re-)sign dari objek prepared. `from` diisi dari
// wallet saat sign, bukan dari prepared.
function fieldsOf(prepared, fees) {
  const is1559 = fees.maxFeePerGas != null;
  return {
    to: prepared.to,
    data: prepared.data,
    value: prepared.value ?? 0n,
    gasLimit: prepared.gasLimit,
    nonce: prepared.nonce,
    chainId: prepared.chainId,
    type: is1559 ? 2 : 0,
    ...(is1559
      ? { maxFeePerGas: fees.maxFeePerGas, maxPriorityFeePerGas: fees.maxPriorityFeePerGas }
      : { gasPrice: fees.gasPrice }),
  };
}

async function signFields(wallet, fields) {
  const rawTx = await wallet.signTransaction(fields);
  return { rawTx, hash: ethers.keccak256(rawTx) };
}

function currentFeesOf(entry) {
  return entry.maxFeePerGas != null
    ? { maxFeePerGas: entry.maxFeePerGas, maxPriorityFeePerGas: entry.maxPriorityFeePerGas }
    : { gasPrice: entry.gasPrice };
}

// Broadcast satu prepared tx dengan bump otomatis.
//   prepared: objek dari prepareMint/prepareVariants (atau bentuk yang sama
//     dari jalur live — rawTx boleh null, nanti di-sign dari fields).
//   wallet: signer ethers — WAJIB kalau bump/re-sign mungkin terjadi; boleh
//     null kalau hanya broadcast satu varian tanpa bump.
// Kembalikan { hash, receipt, attempts (jumlah bump), bumped, tier }.
//   - receipt.status 1 -> sukses.
//   - receipt.status 0 -> lempar 'tx revert: <alasan>' — BERHENTI, jangan bump.
//   - tidak ada receipt setelah MAX_BUMP_ATTEMPTS -> lempar (cek manual).
export async function fireWithBump(prepared, wallet, onEvent = () => {}, opts = {}) {
  const cfg = opts.cfg ?? loadGasConfig();
  const provider = opts.provider ?? getProvider(prepared.chain);
  const waitBlocks = opts.waitBlocks ?? 2;

  // 1. Pilih varian awal (kalau prepared punya tiers) atau sign fresh kalau
  //    rawTx belum ada (jalur live mintOne). Tanpa tiers + ada rawTx: pakai itu.
  let current;
  if (prepared.tiers?.length) {
    const baseFee = await getBaseFee(provider);
    const picked = selectVariant(prepared.tiers, baseFee);
    if (picked) {
      current = { ...picked, tier: picked.tier };
    } else if (!wallet) {
      throw new Error('tidak ada varian fee yang aman pada baseFee sekarang dan tidak ada wallet untuk sign ulang — batalkan');
    } else {
      const fees = await calcFees(provider, cfg);
      const signed = await signFields(wallet, fieldsOf(prepared, fees));
      current = { ...signed, tier: 'resigned', ...fees };
      onEvent({ stage: 'resigned', reason: 'semua varian tidak memadai pada baseFee sekarang — sign ulang cepat' });
    }
  } else if (prepared.rawTx) {
    current = { rawTx: prepared.rawTx, hash: prepared.hash, tier: null, ...currentFeesOf(prepared) };
  } else if (wallet) {
    const fees = currentFeesOf(prepared);
    const signed = await signFields(wallet, fieldsOf(prepared, fees));
    current = { ...signed, tier: null, ...fees };
  } else {
    throw new Error('tidak ada rawTx dan tidak ada wallet untuk sign — tidak bisa broadcast');
  }

  let attempts = 0;
  for (;;) {
    const sent = await broadcastRawTx(current.rawTx, prepared.chain, cfg, { provider });
    if (sent.hash.toLowerCase() !== current.hash.toLowerCase()) {
      throw new Error(`hash broadcast (${sent.hash}) tidak cocok dengan hash prepare (${current.hash})`);
    }
    onEvent({ stage: 'broadcast', hash: sent.hash, attempt: attempts, tier: current.tier ?? undefined, acceptedBy: sent.acceptedBy });

    const receipt = await waitReceiptOrTimeout(provider, sent.hash, waitBlocks, opts);
    if (receipt) {
      if (receipt.status === 1) {
        return { hash: sent.hash, receipt, attempts, bumped: attempts > 0, tier: current.tier ?? null };
      }
      // Revert = final. Decode alasannya, laporkan, BERHENTI — jangan bump.
      const reason = wallet
        ? await decodeRevertReason(provider, { ...fieldsOf(prepared, currentFeesOf(current)), from: wallet.address }, receipt.blockNumber)
        : 'unknown (tidak ada wallet untuk replay)';
      onEvent({ stage: 'reverted', hash: sent.hash, reason });
      throw new Error(`tx revert: ${reason} (hash ${sent.hash}) — bump dihentikan`);
    }

    // Belum ada receipt setelah N blok -> bump (nonce SAMA, fee naik).
    if (attempts >= cfg.maxBumpAttempts) {
      throw new Error(`tidak ada receipt setelah ${attempts} bump (hash terakhir ${sent.hash}) — berhenti, cek manual di explorer`);
    }
    if (!wallet) {
      throw new Error(`tidak ada receipt setelah ${waitBlocks} blok dan tidak ada wallet untuk bump — berhenti (hash ${sent.hash})`);
    }
    const bumped = bumpFees(currentFeesOf(current), cfg); // lempar kalau kena cap
    const signed = await signFields(wallet, fieldsOf(prepared, bumped));
    attempts++;
    current = { ...signed, tier: current.tier ?? null, ...bumped };
    onEvent({ stage: 'bump', attempt: attempts, hash: current.hash, maxFeePerGas: bumped.maxFeePerGas ?? bumped.gasPrice });
  }
}
