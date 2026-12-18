// gas.js — SATU-SATUNYA sumber rumus gas di repo ini.
//
// Semua jalur (mint biasa, prefire normal/force, pre-sign multi-varian,
// bump) menghitung fee lewat fungsi di sini, supaya angka tidak pernah
// drift antar jalur. Rumus:
//   gasLimit           = estimateGas x GAS_LIMIT_BUFFER (default 1.25);
//                        kalau estimate revert (sale belum buka) -> pakai
//                        GAS_LIMIT_FALLBACK (default 500000).
//   maxPriorityFee     = p90 eth_feeHistory beberapa blok terakhir (fallback
//                        eth_maxPriorityFeePerGas / feeData) x
//                        PRIORITY_MULTIPLIER (default 3). Bisa juga di kunci
//                        ke nilai tetap via FIXED_PRIORITY_FEE_GWEI.
//   maxFeePerGas       = baseFee sekarang x BASEFEE_MULTIPLIER (default 2.5)
//                        + maxPriorityFeePerGas.
//   MAX_FEE_CAP_GWEI   = pengaman: kalau maxFee hasil kalkulasi melebihi cap,
//                        JANGAN sign — lempar error yang jelas.
// Chain legacy (tanpa EIP-1559) tetap pakai gasPrice apa adanya.
import { ethers } from 'ethers';

export const DEFAULT_GAS_LIMIT_FALLBACK = 500000n;
export const DEFAULT_GAS_LIMIT_BUFFER = { num: 125n, den: 100n }; // x1.25
export const DEFAULT_PRIORITY_MULTIPLIER = { num: 3n, den: 1n }; // x3
export const DEFAULT_BASEFEE_MULTIPLIER = { num: 5n, den: 2n }; // x2.5
export const DEFAULT_MAX_FEE_CAP_GWEI = 500n;
export const DEFAULT_MAX_BUMP_ATTEMPTS = 3;
export const DEFAULT_BUMP_PCT = 15; // kenaikan fee tiap bump; minimal 10%
export const MIN_BUMP_PCT = 10; // replacement tx wajib naik >= 10% (aturan node)
export const DEFAULT_FEE_HISTORY_BLOCKS = 5;
// Varian dianggap aman selama baseFee sekarang <= 80% maxFee-nya.
export const VARIANT_SAFE_THRESHOLD_BPS = 8000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Parse desimal config ("1.25", "3", "2.5") jadi rasio BigInt { num, den }.
// Nilai tidak valid / <= 0 -> fallback.
export function parseDecimalRatio(raw, fallback) {
  if (raw == null || String(raw).trim() === '') return fallback;
  const m = String(raw).trim().match(/^(\d+)(?:\.(\d+))?$/);
  if (!m) return fallback;
  const den = 10n ** BigInt((m[2] || '').length);
  const num = BigInt(m[1]) * den + BigInt(m[2] || '0');
  if (num <= 0n) return fallback;
  return { num, den };
}

export function applyRatio(value, { num, den }) {
  return (BigInt(value) * num) / den;
}

function parseGwei(raw, fallback) {
  if (raw == null || String(raw).trim() === '') return fallback;
  try {
    const v = ethers.parseUnits(String(raw).trim(), 'gwei');
    return v >= 0n ? v : fallback;
  } catch { return fallback; }
}

function parseIntEnv(raw, fallback) {
  const n = Number.parseInt(String(raw ?? ''), 10);
  return Number.isInteger(n) && n >= 0 ? n : fallback;
}

// Baca semua konfigurasi gas dari env (default aman kalau tidak di-set).
// Dipanggil LAZY (bukan di top-level) supaya test bisa mengubah env dulu.
export function loadGasConfig(env = process.env) {
  const capRaw = env.MAX_FEE_CAP_GWEI;
  // 0 = tanpa cap (pengguna sadar risiko, disimpan sebagai 0n); default 500 gwei.
  const maxFeeCapWei = capRaw == null || String(capRaw).trim() === ''
    ? ethers.parseUnits(String(DEFAULT_MAX_FEE_CAP_GWEI), 'gwei')
    : parseGwei(capRaw, ethers.parseUnits(String(DEFAULT_MAX_FEE_CAP_GWEI), 'gwei'));
  const fallback = parseIntEnv(env.GAS_LIMIT_FALLBACK, Number(DEFAULT_GAS_LIMIT_FALLBACK));
  return {
    gasLimitFallback: fallback > 0 ? BigInt(fallback) : DEFAULT_GAS_LIMIT_FALLBACK,
    gasLimitBuffer: parseDecimalRatio(env.GAS_LIMIT_BUFFER, DEFAULT_GAS_LIMIT_BUFFER),
    priorityMultiplier: parseDecimalRatio(env.PRIORITY_MULTIPLIER, DEFAULT_PRIORITY_MULTIPLIER),
    basefeeMultiplier: parseDecimalRatio(env.BASEFEE_MULTIPLIER, DEFAULT_BASEFEE_MULTIPLIER),
    maxFeeCapWei,
    maxFeeCapGwei: Number(ethers.formatUnits(maxFeeCapWei, 'gwei')),
    fixedPriorityFeeWei: env.FIXED_PRIORITY_FEE_GWEI ? parseGwei(env.FIXED_PRIORITY_FEE_GWEI, null) : null,
    maxBumpAttempts: parseIntEnv(env.MAX_BUMP_ATTEMPTS, DEFAULT_MAX_BUMP_ATTEMPTS),
    bumpPct: parseIntEnv(env.BUMP_PCT, DEFAULT_BUMP_PCT),
    minBumpPct: MIN_BUMP_PCT,
    feeHistoryBlocks: parseIntEnv(env.FEE_HISTORY_BLOCKS, DEFAULT_FEE_HISTORY_BLOCKS) || DEFAULT_FEE_HISTORY_BLOCKS,
    mintStartTimestamp: env.MINT_START_TIMESTAMP ? parseIntEnv(env.MINT_START_TIMESTAMP, 0) || null : null,
    dryRun: env.DRY_RUN === '1' || String(env.DRY_RUN || '').toLowerCase() === 'true',
    presignVariants: env.PRESIGN_VARIANTS === '1' || String(env.PRESIGN_VARIANTS || '').toLowerCase() === 'true',
    rpcUrls: String(env.RPC_URLS || '').split(',').map((s) => s.trim()).filter(Boolean),
  };
}

// Panggil fn dengan retry untuk error RPC sementara (timeout/putus). Error
// revert (deterministik) tidak perlu di-retry oleh pemanggil — fungsi ini
// hanya dipakai untuk pembacaan fee, bukan untuk estimateGas.
export async function callWithRetry(fn, attempts = 3, delayMs = 250) {
  let last;
  for (let i = 0; i < attempts; i++) {
    try { return await fn(); } catch (e) { last = e; if (i < attempts - 1) await sleep(delayMs); }
  }
  throw last;
}

// Base fee blok terbaru. null kalau provider/chain tidak menyediakannya
// (legacy) — pemanggil lalu menurunkan dari feeData.
export async function getBaseFee(provider) {
  try {
    const block = await callWithRetry(() => provider.getBlock('latest'));
    return block?.baseFeePerGas ?? null;
  } catch { return null; }
}

// Priority fee mentah (SEBELUM multiplier): persentil 90 feeHistory beberapa
// blok terakhir (ambil nilai tertinggi antar blok — agresif tapi aman untuk
// mint yang harus masuk blok pertama). null kalau feeHistory tidak didukung.
export async function getPriorityFeeRaw(provider, blocks = DEFAULT_FEE_HISTORY_BLOCKS) {
  try {
    if (typeof provider.getFeeHistory !== 'function') return null;
    const hist = await callWithRetry(() => provider.getFeeHistory(blocks, 'latest', [90]));
    const rewards = (hist?.reward || []).flat().filter((v) => v != null && BigInt(v) > 0n);
    if (!rewards.length) return null;
    return rewards.reduce((a, b) => (BigInt(a) > BigInt(b) ? a : b));
  } catch { return null; }
}

// Rumus fee murni (tidak ada I/O) — satu-satunya tempat markup dihitung.
// feeData: hasil provider.getFeeData(). baseFeePerGas: dari getBaseFee()
// (null -> diturunkan dari feeData, atau jalur legacy).
// Lempar error kalau maxFee hasil kalkulasi melebihi cap.
export function deriveFees(feeData, baseFeePerGas, cfg = loadGasConfig()) {
  // Chain legacy (tanpa maxFeePerGas): gasPrice apa adanya, tanpa cap fee.
  if (feeData.maxFeePerGas == null) {
    return { gasPrice: feeData.gasPrice ?? ethers.parseUnits('1', 'gwei') };
  }

  // FIXED_PRIORITY_FEE_GWEI = nilai final (tidak dikali multiplier lagi);
  // kalau tidak di-set, priority mentah dikali PRIORITY_MULTIPLIER.
  let maxPriorityFeePerGas;
  if (cfg.fixedPriorityFeeWei != null) {
    maxPriorityFeePerGas = cfg.fixedPriorityFeeWei;
  } else {
    const priorityRaw = feeData.maxPriorityFeePerGas ?? ethers.parseUnits('1.5', 'gwei');
    maxPriorityFeePerGas = applyRatio(priorityRaw, cfg.priorityMultiplier);
  }

  let base = baseFeePerGas;
  if (base == null) {
    // feeData.maxFeePerGas dari node = ~2x baseFee + priority (ethers) ->
    // turunkan baseFee dari situ. Jangan sampai negatif.
    const derived = (feeData.maxFeePerGas - (feeData.maxPriorityFeePerGas ?? 0n)) / 2n;
    base = derived > 0n ? derived : feeData.maxFeePerGas;
  }
  const maxFeePerGas = applyRatio(base, cfg.basefeeMultiplier) + maxPriorityFeePerGas;

  // Cap 0n = tanpa cap (pengguna sadar risiko); cap lain: lempar, JANGAN sign.
  if (cfg.maxFeeCapWei != null && cfg.maxFeeCapWei !== 0n && maxFeePerGas > cfg.maxFeeCapWei) {
    throw new Error(
      `fee melebihi MAX_FEE_CAP_GWEI (${ethers.formatUnits(maxFeePerGas, 'gwei')} gwei > ${ethers.formatUnits(cfg.maxFeeCapWei, 'gwei')} gwei) — tidak sign, naikkan cap kalau memang mau lanjut`,
    );
  }
  return { maxPriorityFeePerGas, maxFeePerGas };
}

// Hitung fee lengkap: feeData + baseFee blok terbaru + priority dari
// feeHistory (fallback ke feeData). Satu panggilan untuk semua jalur.
export async function calcFees(provider, cfg = loadGasConfig()) {
  const feeData = await callWithRetry(() => provider.getFeeData());
  if (feeData.maxFeePerGas == null) return deriveFees(feeData, null, cfg);
  const baseFee = await getBaseFee(provider);
  let priorityRaw = null;
  if (cfg.fixedPriorityFeeWei == null) {
    priorityRaw = await getPriorityFeeRaw(provider, cfg.feeHistoryBlocks);
  }
  const merged = priorityRaw != null ? { ...feeData, maxPriorityFeePerGas: priorityRaw } : feeData;
  return deriveFees(merged, baseFee, cfg);
}

// Estimasi gasLimit dengan buffer. Kalau estimateGas revert (mis. sale belum
// buka sehingga eth_call gagal), JANGAN lempar — pakai GAS_LIMIT_FALLBACK
// dan laporkan estimated:false supaya pemanggil tahu limit ini tebakan.
export async function estimateGasLimit(provider, txRequest, cfg = loadGasConfig()) {
  try {
    const est = await provider.estimateGas(txRequest);
    return { gasLimit: applyRatio(est, cfg.gasLimitBuffer), estimated: true };
  } catch {
    return { gasLimit: cfg.gasLimitFallback, estimated: false };
  }
}

// Cek saldo sebelum sign: saldo >= value + gasLimit x maxFee (atau gasPrice).
// Pesan error memakai format yang sama dengan prefire supaya test lama tetap lolos.
export async function checkBalance(provider, address, value, gasLimit, feePerGas, priceEth = null) {
  const maxCost = BigInt(value ?? 0n) + BigInt(gasLimit) * BigInt(feePerGas);
  const balance = await provider.getBalance(address);
  if (balance < maxCost) {
    const priceTxt = priceEth != null ? `harga ${priceEth} + gas` : 'harga + gas';
    throw new Error(
      `saldo tidak cukup: butuh ${ethers.formatEther(maxCost)} ETH (${priceTxt}), saldo ${ethers.formatEther(balance)} ETH`,
    );
  }
  return { balance, maxCost };
}

// Pilih varian termurah yang masih aman pada baseFee sekarang: varian aman
// kalau baseFeeNow <= 80% dari maxFeePerGas-nya. Varian harus terurut naik
// berdasarkan maxFeePerGas. Kembalikan null kalau tidak ada varian yang aman
// (pemanggil harus sign ulang cepat dengan fee baru).
export function selectVariant(variants, baseFeeNow) {
  if (!variants?.length) return null;
  if (baseFeeNow == null) return variants[0]; // chain legacy: tidak ada baseFee
  // Chain legacy (gasPrice-only): tidak ada maxFee untuk dibandingkan.
  if (variants[0].maxFeePerGas == null) return variants[0];
  const sorted = [...variants].sort((a, b) => (a.maxFeePerGas < b.maxFeePerGas ? -1 : a.maxFeePerGas > b.maxFeePerGas ? 1 : 0));
  for (const v of sorted) {
    if (v.maxFeePerGas == null) continue;
    if (BigInt(baseFeeNow) * 10000n <= BigInt(v.maxFeePerGas) * BigInt(VARIANT_SAFE_THRESHOLD_BPS)) return v;
  }
  return null;
}

// Naikkan fee untuk bump: maxFee DAN priority naik bumpPct% (minimal 10% —
// aturan replacement node). Lempar kalau hasil bump melewati cap.
export function bumpFees(fees, cfg = loadGasConfig()) {
  const pct = Math.max(MIN_BUMP_PCT, cfg.bumpPct ?? DEFAULT_BUMP_PCT);
  const up = (v) => (BigInt(v) * BigInt(100 + pct)) / 100n;
  if (fees.gasPrice != null) {
    return { gasPrice: up(fees.gasPrice) };
  }
  const out = { maxFeePerGas: up(fees.maxFeePerGas), maxPriorityFeePerGas: up(fees.maxPriorityFeePerGas) };
  // Cap 0n = tanpa cap; cap lain: bump yang melewati cap dibatalkan.
  if (cfg.maxFeeCapWei != null && cfg.maxFeeCapWei !== 0n && out.maxFeePerGas > cfg.maxFeeCapWei) {
    throw new Error(
      `bump dibatalkan: fee hasil bump (${ethers.formatUnits(out.maxFeePerGas, 'gwei')} gwei) melebihi MAX_FEE_CAP_GWEI (${ethers.formatUnits(cfg.maxFeeCapWei, 'gwei')} gwei)`,
    );
  }
  return out;
}

export function formatGwei(wei) {
  if (wei == null) return '—';
  return `${ethers.formatUnits(BigInt(wei), 'gwei')} gwei`;
}
