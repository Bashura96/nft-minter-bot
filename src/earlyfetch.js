// earlyfetch.js — fetch signed payload untuk stage yang tx-nya dibangun
// server (OpenSea OS2 signed/scatter), sign + broadcast secepat mungkin.
//
// v2.5.0 kalah FCFS talktomyhandnft (20 Des 2026 04:00 WIB): OpenSea TIDAK
// menerbitkan signature sebelum stage aktif (MinterNotEligibleForActive-
// DropStageError sampai deadline), jadi "pre-sign sebelum buka" mustahil
// untuk drop seperti ini. Yang bisa dimenangkan adalah LATENSI setelah
// stage aktif. v2.5.0 membuang latensi di empat tempat:
//   1. tiap poll = 2 RTT berurutan (unauthenticated gagal dulu, baru auth);
//   2. poll sekuensial: tunggu RTT penuh + sleep 250ms sebelum poll berikut;
//   3. wallet yang sudah ready ditahan Promise.all sampai wallet paling
//      lambat deadline (open+30s) sebelum broadcast;
//   4. setelah signature dapat: simulate + autoGas + checkBalance + nonce
//      = 4 RTT RPC berurutan sebelum sign.
// v2.6.0 memperbaikinya:
//   1. auth-first: cookie SIWE diambil SEKALI sebelum polling, tiap poll
//      tepat 1 request GraphQL;
//   2. hedged polling: poll baru diluncurkan tiap stagger (150ms di jendela
//      panas) TANPA menunggu poll sebelumnya selesai; yang pertama sukses
//      menang, sisanya di-abort. Deteksi stage-aktif ≈ stagger + RTT
//      tercepat, bukan RTT + interval. Cap in-flight + backoff saat 429;
//   3. fire-as-ready: pipeline per wallet independen (poll → sign →
//      broadcast begitu open/signature terbit), tidak ada barrier antar
//      wallet;
//   4. nonce/gas/saldo di-precompute + di-refresh berkala SELAMA polling;
//      di jendela panas signature → sign lokal → broadcast multi-RPC,
//      tanpa RTT tambahan. Simulasi hanya kalau signature terbit jauh
//      sebelum open (masih ada waktu).
// Plus: pre-warm koneksi GraphQL+RPC, koreksi offset jam lokal vs server
// (header Date) kalau selisih >2s, priority fee race lebih agresif.
//
// Batas jujur: signature tetap hanya terbit saat stage aktif di server
// OpenSea. Bot premium yang menang adalah yang RTT-nya paling kecil
// (server dekat API + RPC private). Upgrade ini memangkas latensi lokal
// dari ~2 RTT + 250ms + 4 RPC + barrier menjadi ~1 RTT hedged + sign +
// broadcast — tidak bisa mengalahkan fisika jarak HP→API.
import { ethers } from 'ethers';
import { getProvider, CHAIN_IDS } from './chains.js';
import { buildOpenseaMint, explainOpenseaError, warmOpenseaConnection, getServerOffsetMs } from './opensea-drop.js';
import { getSessionCookies } from './opensea-auth.js';
import { getEligibleLists, pickBestList, buildScatterMint } from './scatter.js';
import { simulateTx, autoGas, forceGas } from './mint.js';
import { signTxFields } from './prefire.js';
import { assertPriceProtection } from './price.js';
import { loadGasConfig } from './gas.js';
import { fireWithBump } from './broadcast.js';
import { waitAndReport } from './mint.js';

export const EARLY_FETCH_LEAD_MS = 10 * 60 * 1000; // mulai polling T-10m
export const EARLY_FETCH_GRACE_MS = 20 * 1000;     // lanjut polling s.d. open+20s
// Di dalam jendela ini sebelum open (atau sesudahnya) tidak ada simulasi /
// autoGas — langsung sign dengan gas precompute.
export const HOT_WINDOW_MS = 15 * 1000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Target yang tx-nya dibangun server → kandidat early-fetch.
export function isEarlyFetchTarget(target) {
  return target.source === 'scatter' || (target.source === 'opensea' && !!target.slug);
}

// Jarak peluncuran poll baru (hedged). Jauh dari open hemat rate-limit;
// jendela panas rapat supaya deteksi stage-aktif tidak menunggu RTT penuh.
export function earlyStaggerMs(remainingMs) {
  if (remainingMs > 60_000) return 5_000;
  if (remainingMs > 10_000) return 1_000;
  return 150;
}
// Back-compat nama lama (dipakai test/pemanggil lama).
export const earlyPollIntervalMs = earlyStaggerMs;

function maxInflight(opts = {}) {
  const n = Number(opts.maxInflight ?? process.env.EARLY_MAX_INFLIGHT);
  return Number.isInteger(n) && n > 0 ? n : 6;
}

// Error yang TIDAK akan berubah dengan retry sebelum open. Hati-hati:
// NotEligible/InsufficientMintsRemaining bisa saja baru akurat setelah stage
// aktif, jadi hanya dianggap fatal SETELAH open (lihat pollSignedTx).
// MinterNotEligibleForActiveDropStageError = stage yang aktif sekarang bukan
// stage wallet ini (atau belum ada yang aktif) — sebelum open itu normal,
// sesudah open + grace singkat tetap retry karena stage bisa bergeser
// beberapa detik; fatal hanya setelah open+5s.
const FATAL_AFTER_OPEN_RE = /(?<!Minter)NotEligibleError|InsufficientMintsRemainingError|not eligible|jatah mint habis/i;
const FATAL_ALWAYS_RE = /proteksi harga|price exceeded|melebihi batas proteksi|insufficient funds|saldo tidak cukup/i;
const RATE_LIMIT_RE = /429|rate.?limit|too many requests/i;

// Ambil tx siap-sign dari server untuk satu wallet (satu percobaan).
// opts.cookie: session SIWE yang sudah diambil sekali sebelum polling —
// poll jadi tepat 1 RTT (auth-first). Tanpa cookie: unauthenticated saja.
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

  const build = opts.buildOpenseaMint ?? buildOpenseaMint;
  const buildArgs = {
    slug: target.slug,
    minterAddress: signer.address,
    contract: target.contract,
    chain: target.chain,
    tokenId: target.tokenId || '0',
    quantity: amount,
    signal: opts.signal,
  };
  let built;
  if (opts.cookie) {
    // Auth-first, 1 RTT. Error stage (belum aktif/tidak eligible) langsung
    // propagate — retry unauthenticated tidak akan mengubahnya.
    try {
      built = await build({ ...buildArgs, cookie: opts.cookie });
    } catch (authErr) {
      if (authErr?.name === 'AbortError') throw authErr;
      const { meaning } = explainOpenseaError(authErr.message);
      throw new Error(`opensea: ${meaning} (${authErr.message})`);
    }
  } else {
    try {
      built = await build(buildArgs);
    } catch (firstErr) {
      if (firstErr?.name === 'AbortError') throw firstErr;
      let cookie;
      try {
        cookie = await (opts.getSessionCookies ?? getSessionCookies)(signer);
      } catch {
        throw firstErr;
      }
      try {
        built = await build({ ...buildArgs, cookie });
      } catch (authErr) {
        const { meaning } = explainOpenseaError(authErr.message);
        throw new Error(`opensea: ${meaning} (${authErr.message})`);
      }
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

// Hedged polling: luncurkan poll baru tiap stagger tanpa menunggu yang
// lama; sukses pertama menang, in-flight lain di-abort. fetchFn({signal}).
// Berhenti pada: sukses, error fatal, deadline, abort eksternal.
// 429 → jeda peluncuran (backoff naik), poll in-flight tetap jalan.
export async function pollSignedTx(fetchFn, { openAtMs, deadlineMs, signal, onEvent = () => {}, wallet, maxInflight: capOpt, staggerMs } = {}) {
  const deadline = deadlineMs ?? (openAtMs + EARLY_FETCH_GRACE_MS);
  const cap = maxInflight({ maxInflight: capOpt });
  let attempts = 0;
  let lastErr = new Error('early-fetch: belum ada percobaan');
  let rateLimitUntil = 0;
  let rateLimitBackoffMs = 1_000;

  return await new Promise((resolve, reject) => {
    const controllers = new Set();
    let settled = false;
    let timer = null;

    const finish = (fn, val) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      for (const c of controllers) { try { c.abort(); } catch { /* noop */ } }
      fn(val);
    };
    const failDeadline = () => finish(reject, new Error(
      `early-fetch: signature belum terbit sampai deadline (${attempts} percobaan). last: ${lastErr.shortMessage || lastErr.message}`,
    ));

    const launch = () => {
      if (settled) return;
      if (signal?.aborted) return finish(reject, new Error('schedule cancelled'));
      const now = Date.now();
      if (now >= deadline) return failDeadline();
      if (controllers.size < cap && now >= rateLimitUntil) {
        attempts += 1;
        const ctrl = new AbortController();
        controllers.add(ctrl);
        const onExtAbort = () => { try { ctrl.abort(); } catch { /* noop */ } };
        signal?.addEventListener?.('abort', onExtAbort, { once: true });
        Promise.resolve()
          .then(() => fetchFn({ signal: ctrl.signal }))
          .then((tx) => {
            controllers.delete(ctrl);
            signal?.removeEventListener?.('abort', onExtAbort);
            if (settled) return;
            onEvent({ stage: 'early_fetched', wallet, attempts, leadMs: openAtMs - Date.now() });
            finish(resolve, tx);
          })
          .catch((e) => {
            controllers.delete(ctrl);
            signal?.removeEventListener?.('abort', onExtAbort);
            if (settled || e?.name === 'AbortError') return;
            lastErr = e;
            const msg = e.shortMessage || e.message || '';
            if (RATE_LIMIT_RE.test(msg)) {
              rateLimitUntil = Date.now() + rateLimitBackoffMs;
              rateLimitBackoffMs = Math.min(rateLimitBackoffMs * 2, 8_000);
              onEvent({ stage: 'early_rate_limited', wallet, attempts, backoffMs: rateLimitBackoffMs });
              return;
            }
            if (FATAL_ALWAYS_RE.test(msg)) return finish(reject, e);
            const t = Date.now();
            if (t >= openAtMs && FATAL_AFTER_OPEN_RE.test(msg)) return finish(reject, e);
            if (attempts % 10 === 0) onEvent({ stage: 'early_waiting', wallet, attempts, lastErr: msg });
            if (t >= deadline && controllers.size === 0) failDeadline();
          });
      }
      const remaining = openAtMs - Date.now();
      const stagger = staggerMs ?? earlyStaggerMs(remaining);
      const wait = Math.max(10, Math.min(stagger, deadline - Date.now()));
      timer = setTimeout(launch, wait);
    };
    launch();
  });
}

const ERC20_ABI = [
  'function allowance(address owner, address spender) view returns (uint256)',
  'function approve(address spender, uint256 amount) returns (bool)',
];

// Snapshot precompute: nonce + gas (force) + saldo, diambil paralel dan
// di-refresh berkala selama polling supaya saat signature terbit tidak ada
// RTT RPC tersisa sebelum sign. Refresh berhenti saat stop() dipanggil.
export function startPrecompute(provider, signer, cfg, opts = {}) {
  const state = { nonce: null, gas: null, balance: null, at: 0, error: null };
  let stopped = false;
  const refresh = async () => {
    try {
      const [nonce, gas, balance] = await Promise.all([
        provider.getTransactionCount(signer.address, 'pending'),
        (opts.forceGas ?? forceGas)(provider, cfg),
        provider.getBalance(signer.address),
      ]);
      if (!stopped) Object.assign(state, { nonce, gas, balance, at: Date.now(), error: null });
    } catch (e) {
      if (!stopped) state.error = e;
    }
  };
  const first = refresh();
  const iv = setInterval(() => { if (!stopped) refresh(); }, opts.refreshMs ?? 5_000);
  iv.unref?.();
  return {
    state,
    ready: first,
    stop() { stopped = true; clearInterval(iv); },
    // Snapshot cukup segar untuk dipakai tanpa RTT baru?
    fresh(maxAgeMs = 15_000) {
      return state.nonce != null && state.gas != null && Date.now() - state.at <= maxAgeMs;
    },
  };
}

// Cek saldo lokal (tanpa RPC) dari snapshot precompute.
function assertBalanceLocal(balance, value, gas, priceEth) {
  const feePerGas = gas.maxFeePerGas ?? gas.gasPrice;
  const maxCost = BigInt(value ?? 0n) + BigInt(gas.gasLimit) * BigInt(feePerGas);
  if (balance != null && balance < maxCost) {
    throw new Error(
      `saldo tidak cukup: butuh ${ethers.formatEther(maxCost)} ETH (harga ${priceEth} + gas), saldo ${ethers.formatEther(balance)} ETH`,
    );
  }
}

// Prepare satu wallet: cookie sekali → precompute jalan di latar → hedged
// polling signature → proteksi harga → sign. Di jendela panas: tanpa
// simulasi/RPC tambahan. Return prepared object kompatibel fireWithBump.
export async function prepareEarlyMint(target, wallet, onEvent = () => {}, opts = {}) {
  const provider = opts.provider ?? getProvider(target.chain);
  const signer = wallet.connect ? wallet.connect(provider) : wallet;
  const amount = target.amount || 1;
  const chainId = CHAIN_IDS[target.chain];
  if (!chainId) throw new Error(`unknown chain: ${target.chain}`);
  const openAtMs = opts.openAtMs ?? Date.now();
  const cfg = opts.cfg ?? loadGasConfig();

  onEvent({ stage: 'target', contract: target.contract, chain: target.chain, amount });
  onEvent({ stage: 'early_polling', wallet: signer.address, leadMs: openAtMs - Date.now() });

  // Cookie SIWE sekali di depan (auth-first 1 RTT/poll). Gagal login →
  // polling unauthenticated (public stage masih bisa).
  let cookie = opts.cookie ?? null;
  if (!cookie && target.source === 'opensea' && !opts.fetchSignedTx) {
    try { cookie = await (opts.getSessionCookies ?? getSessionCookies)(signer); } catch { cookie = null; }
  }

  const pre = opts.precompute ?? startPrecompute(provider, signer, cfg, opts);
  try {
    const fetchFn = opts.fetchSignedTx
      ? ({ signal } = {}) => opts.fetchSignedTx({ signal })
      : ({ signal } = {}) => fetchSignedTx(target, signer, amount, onEvent, { ...opts, cookie, signal });
    const built = await pollSignedTx(fetchFn, {
      openAtMs,
      deadlineMs: opts.deadlineMs,
      signal: opts.signal,
      onEvent,
      wallet: signer.address,
      maxInflight: opts.maxInflight,
      staggerMs: opts.staggerMs,
    });

    assertPriceProtection({ actualPriceWei: built.price, maxPriceWei: opts.maxPriceWei, context: built.fnLabel });
    onEvent({ stage: 'detected', fn: built.fnLabel, price: ethers.formatEther(built.price) });

    // Scatter ERC20 approve exact-need lebih awal (sebelum open bila bisa).
    for (const erc20 of built.erc20s || []) {
      const token = new ethers.Contract(erc20.address, ERC20_ABI, signer);
      const need = BigInt(erc20.amount);
      const have = await token.allowance(signer.address, target.contract);
      if (have < need) {
        onEvent({ stage: 'approve', token: erc20.address, amount: erc20.amount, early: true });
        const atx = await token.approve(target.contract, need);
        await atx.wait();
        // Approve mengonsumsi nonce — snapshot precompute tidak valid lagi.
        pre.state.nonce = null; pre.state.at = 0;
      }
    }

    const txRequest = { to: built.to, from: signer.address, data: built.data, value: built.value };
    const hot = openAtMs - Date.now() <= HOT_WINDOW_MS;
    let gas; let nonce; let balance; let mode;
    if (hot && pre.fresh()) {
      // Jendela panas: sign SEKARANG dari snapshot, nol RTT tambahan.
      ({ gas, nonce, balance } = pre.state);
      mode = 'race';
    } else if (!hot) {
      // Masih ada waktu: simulasi + autoGas seperti v2.5.0.
      try {
        await simulateTx(provider, txRequest);
        onEvent({ stage: 'simulated' });
        gas = await autoGas(provider, txRequest, cfg);
        mode = 'early';
      } catch {
        mode = 'early-force';
        onEvent({ stage: 'force', reason: 'signature dapat duluan, stage belum buka — tanpa simulasi', wallet: signer.address });
        gas = pre.fresh() ? pre.state.gas : await forceGas(provider, cfg);
      }
      [nonce, balance] = await Promise.all([
        provider.getTransactionCount(signer.address, 'pending'),
        provider.getBalance(signer.address),
      ]);
    } else {
      // Panas tapi snapshot basi/gagal: satu putaran paralel, bukan berurutan.
      mode = 'race';
      [gas, nonce, balance] = await Promise.all([
        forceGas(provider, cfg),
        provider.getTransactionCount(signer.address, 'pending'),
        provider.getBalance(signer.address),
      ]);
    }
    onEvent({ stage: 'gas', gasLimit: gas.gasLimit.toString() });
    assertBalanceLocal(balance, txRequest.value, gas, ethers.formatEther(built.price));

    const { rawTx, hash } = await signTxFields(signer, { txRequest, gas, nonce, chainId });
    const prepared = {
      rawTx, hash,
      to: txRequest.to, data: txRequest.data, value: txRequest.value ?? 0n,
      gasLimit: gas.gasLimit,
      maxFeePerGas: gas.maxFeePerGas ?? null,
      maxPriorityFeePerGas: gas.maxPriorityFeePerGas ?? null,
      gasPrice: gas.gasPrice ?? null,
      nonce, chainId,
      contract: target.contract, chain: target.chain, amount,
      fn: built.fnLabel, priceEth: ethers.formatEther(built.price),
      wallet: signer.address,
      preparedAt: Math.floor(Date.now() / 1000),
      mode,
    };
    onEvent({ stage: 'prepared', hash, wallet: signer.address, nonce, gasLimit: gas.gasLimit.toString(), mode });
    return prepared;
  } finally {
    pre.stop();
  }
}

// Prepare semua wallet paralel (kompatibilitas; jalur race memakai
// runEarlyFetchRace yang fire per wallet tanpa barrier).
export async function prepareEarlyMany(target, wallets, onEvent = () => {}, opts = {}) {
  const results = new Array(wallets.length);
  await Promise.all(wallets.map(async (w, i) => {
    const tag = (ev) => onEvent({ ...ev, wallet: w.address });
    try {
      results[i] = await prepareEarlyMint(target, w, tag, opts);
    } catch (e) {
      results[i] = { wallet: w.address, status: 'error', error: e.shortMessage || e.message, phase: 'prepare' };
      onEvent({ stage: 'wallet_error', wallet: w.address, error: results[i].error });
    }
  }));
  return results;
}

// Gas race: priority multiplier minimal x5 (env RACE_PRIORITY_MULTIPLIER)
// kecuali pengguna sudah mengaturnya lebih tinggi. Cap fee tetap berlaku.
export function raceGasConfig(cfg = loadGasConfig()) {
  const raceMult = Number(process.env.RACE_PRIORITY_MULTIPLIER) || 5;
  const cur = Number(cfg.priorityMultiplier.num) / Number(cfg.priorityMultiplier.den);
  if (cur >= raceMult) return cfg;
  return { ...cfg, priorityMultiplier: { num: BigInt(raceMult), den: 1n } };
}

// Fire-as-ready race: tiap wallet pipeline sendiri — poll signature → sign
// → (tunggu open bila signature terbit duluan) → broadcast+bump SEGERA.
// Wallet lambat/gagal tidak menahan wallet lain. Hasil per wallet:
// sukses mint, atau { status:'error', phase:'prepare'|'fire', error }.
// phase 'prepare' = belum broadcast apa pun (aman fallback mintOne);
// phase 'fire' = broadcast sudah dicoba (JANGAN fallback, risiko dobel).
export async function runEarlyFetchRace(target, wallets, onEvent = () => {}, opts = {}) {
  const cfg = opts.cfg ?? raceGasConfig();
  let openAtMs = opts.openAtMs ?? Date.now();

  // Pre-warm koneksi GraphQL + RPC paralel (best-effort, tidak menahan).
  const warm = opts.warm ?? (async () => {
    await Promise.allSettled([
      target.source === 'opensea' ? warmOpenseaConnection() : Promise.resolve(),
      (opts.provider ?? getProvider(target.chain)).getBlockNumber(),
    ]);
  });
  warm().catch(() => {});

  // Koreksi jam lokal vs server OpenSea (header Date dari poll-poll awal
  // mengisi sampel; dicek lagi tepat sebelum fire per wallet).
  const correctedOpenMs = () => {
    const offset = (opts.getServerOffsetMs ?? getServerOffsetMs)();
    return offset != null && Math.abs(offset) >= 2_000 ? openAtMs - offset : openAtMs;
  };

  const prepareFn = opts.prepareEarlyMint ?? prepareEarlyMint;
  const fireFn = opts.fireWithBump ?? fireWithBump;

  const runWallet = async (wallet) => {
    const tag = (ev) => onEvent({ ...ev, wallet: wallet.address });
    let prepared;
    try {
      prepared = await prepareFn(target, wallet, tag, { ...opts, cfg, openAtMs });
    } catch (e) {
      tag({ stage: 'wallet_error', error: e.shortMessage || e.message, phase: 'prepare' });
      return { wallet: wallet.address, status: 'error', phase: 'prepare', error: e.shortMessage || e.message };
    }
    // Signature terbit sebelum open → tahan sampai open (busy-sleep 5ms).
    const fireAt = correctedOpenMs();
    while (Date.now() < fireAt) {
      if (opts.signal?.aborted) return { wallet: wallet.address, status: 'error', phase: 'prepare', error: 'schedule cancelled' };
      await sleep(Math.min(fireAt - Date.now(), 5));
    }
    tag({ stage: 'broadcasting', count: 1 });
    try {
      const { hash, receipt } = await fireFn(prepared, wallet, tag, { cfg, pollMs: opts.receiptPollMs ?? 250 });
      return await waitAndReport(
        { hash, wait: async () => receipt },
        { contract: prepared.contract, chain: prepared.chain, amount: prepared.amount, fnLabel: prepared.fn, priceEth: prepared.priceEth },
        tag,
      );
    } catch (e) {
      tag({ stage: 'wallet_error', error: e.shortMessage || e.message, phase: 'fire' });
      return { wallet: wallet.address, status: 'error', phase: 'fire', error: e.shortMessage || e.message };
    }
  };

  return Promise.all(wallets.map(runWallet));
}
