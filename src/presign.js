// presign.js — pre-sign multi-varian fee (satu nonce, beberapa tier fee).
//
// prepareVariants: bangun tx sekali (reuse prepareTxFields dari prefire.js),
// lalu sign 3 varian fee dengan NONCE YANG SAMA:
//   low  — fee dari kalkulasi gas (baseFee x 2.5 + priority x3)
//   mid  — low x 3 maxFee, x 2 maxPriorityFee
//   high — low x 2 maxFee, x 1 maxPriorityFee
// Tier yang melebihi MAX_FEE_CAP dilewati dengan event warning; kalau semua
// tier melebihi cap, lempar (JANGAN sign).
// Saat broadcast, fireWithBump (broadcast.js) memilih varian termurah yang
// baseFee-nya masih <= 80% dari maxFee varian itu; kalau tidak ada yang aman
// dan wallet tersedia, sign ulang cepat.
//
// RAW TX TIDAK PERNAH DI-LOG — hanya hash (dan prefix hash di dryRunSummary).
import { ethers } from 'ethers';
import { prepareTxFields, signTxFields, isUnprefirableError } from './prefire.js';
import { loadGasConfig } from './gas.js';

// Tier fee: pengali terhadap fee kalkulasi (low). maxFeePerGas dan
// maxPriorityFeePerGas diskalakan BERSAMAAN (ratio fee/priority).
export const TIER_DEFS = [
  { tier: 'low', maxFeeMul: 1, maxPriorityMul: 1 },
  { tier: 'mid', maxFeeMul: 3, maxPriorityMul: 2 },
  { tier: 'high', maxFeeMul: 2, maxPriorityMul: 1 },
];

// Skalakan satu set fee dengan pengali (legacy gasPrice-only: satu varian).
export function scaleFees(fees, maxFeeMul, maxPriorityMul) {
  if (fees.maxFeePerGas != null) {
    return {
      maxFeePerGas: fees.maxFeePerGas * BigInt(maxFeeMul),
      maxPriorityFeePerGas: fees.maxPriorityFeePerGas * BigInt(maxPriorityMul),
    };
  }
  return { gasPrice: fees.gasPrice * BigInt(maxFeeMul) };
}

// Cek apakah satu set fee masih di bawah cap (cap 0 = tidak ada cap).
export function withinCap(fees, cfg) {
  const cap = cfg.maxFeeCapWei;
  if (!cap || cap === 0n) return true;
  const fee = fees.maxFeePerGas ?? fees.gasPrice;
  return fee <= cap;
}

// Prepare satu wallet dengan beberapa varian fee (nonce sama).
// Kembalikan prepared + tiers[]. rawTx/hash (kompatibel ke belakang) = low tier.
export async function prepareVariants(target, wallet, onEvent = () => {}, opts = {}) {
  const cfg = opts.cfg ?? loadGasConfig();
  const fields = await prepareTxFields(target, wallet, onEvent, { ...opts, cfg });
  const { txRequest, gas, mode, nonce, chainId, fnLabel, price } = fields;

  // Base fee = fee hasil kalkulasi gas (bukan feeData mentah).
  const baseFees = gas.maxFeePerGas != null
    ? { maxFeePerGas: gas.maxFeePerGas, maxPriorityFeePerGas: gas.maxPriorityFeePerGas }
    : { gasPrice: gas.gasPrice };

  // Saldo dicek ulang terhadap tier TERTINGGI (worst case) — kalau high tier
  // tidak muat tapi low muat, high dilewati dengan warning (bukan gagal).
  const highFees = scaleFees(baseFees, TIER_DEFS[2].maxFeeMul, TIER_DEFS[2].maxPriorityMul);
  const maxCostHigh = BigInt(txRequest.value ?? 0n) + fields.gas.gasLimit * (highFees.maxFeePerGas ?? highFees.gasPrice);
  const balance = await fields.provider.getBalance(fields.signer.address);
  const highAffordable = balance >= maxCostHigh;

  const tiers = [];
  for (const def of TIER_DEFS) {
    const fees = scaleFees(baseFees, def.maxFeeMul, def.maxPriorityMul);
    if (!withinCap(fees, cfg)) {
      onEvent({ stage: 'tier_skipped', tier: def.tier, reason: `fee ${ethers.formatUnits(fees.maxFeePerGas ?? fees.gasPrice, 'gwei')} gwei melebihi cap ${cfg.maxFeeCapGwei} gwei` });
      continue;
    }
    if (def.tier === 'high' && !highAffordable) {
      onEvent({ stage: 'tier_skipped', tier: 'high', reason: `saldo tidak cukup untuk tier high (${ethers.formatEther(maxCostHigh)} ETH), saldo ${ethers.formatEther(balance)} ETH` });
      continue;
    }
    const { rawTx, hash } = await signTxFields(fields.signer, { ...fields, gas: { ...fields.gas, ...fees } });
    tiers.push({ ...fees, rawTx, hash, tier: def.tier });
  }
  if (tiers.length === 0) {
    throw new Error(`semua tier fee melebihi cap ${cfg.maxFeeCapGwei} gwei — batalkan, JANGAN sign`);
  }

  const low = tiers[0];
  const prepared = {
    rawTx: low.rawTx,
    hash: low.hash,
    tiers,
    to: txRequest.to,
    data: txRequest.data,
    value: txRequest.value ?? 0n,
    gasLimit: gas.gasLimit,
    maxFeePerGas: low.maxFeePerGas ?? null,
    maxPriorityFeePerGas: low.maxPriorityFeePerGas ?? null,
    gasPrice: low.gasPrice ?? null,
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
  onEvent({ stage: 'prepared', hash: low.hash, wallet: fields.signer.address, nonce, gasLimit: gas.gasLimit.toString(), mode, tiers: tiers.map((t) => t.tier) });
  return prepared;
}

// Prepare banyak wallet (nonce per wallet), seperti prepareMany.
export async function prepareVariantMany(target, wallets, onEvent = () => {}, opts = {}) {
  const results = new Array(wallets.length);
  await Promise.all(wallets.map(async (wallet, i) => {
    const tag = (ev) => onEvent({ ...ev, wallet: wallet.address });
    try {
      results[i] = await prepareVariants(target, wallet, tag, opts);
    } catch (e) {
      results[i] = { wallet: wallet.address, status: 'error', error: e.shortMessage || e.message, unprefirable: isUnprefirableError(e) };
      onEvent({ stage: 'wallet_error', wallet: wallet.address, error: results[i].error });
    }
  }));
  return results;
}

// Ringkasan dry-run: fee/gas/nonce/hash-prefix per tier. TIDAK PERNAH
// menampilkan rawTx (rahasia).
export function dryRunSummary(prepared) {
  const tiers = prepared.tiers?.length
    ? prepared.tiers
    : [{ ...prepared, tier: 'single' }];
  return {
    contract: prepared.contract,
    chain: prepared.chain,
    amount: prepared.amount,
    fn: prepared.fn,
    priceEth: prepared.priceEth,
    wallet: prepared.wallet,
    nonce: prepared.nonce,
    gasLimit: String(prepared.gasLimit),
    mode: prepared.mode,
    tiers: tiers.map((t) => ({
      tier: t.tier,
      maxFeePerGasGwei: t.maxFeePerGas != null ? ethers.formatUnits(t.maxFeePerGas, 'gwei') : null,
      maxPriorityFeePerGasGwei: t.maxPriorityFeePerGas != null ? ethers.formatUnits(t.maxPriorityFeePerGas, 'gwei') : null,
      gasPriceGwei: t.gasPrice != null ? ethers.formatUnits(t.gasPrice, 'gwei') : null,
      hashPrefix: String(t.hash).slice(0, 10),
    })),
  };
}

export function isVariantPrepared(prepared) {
  return Array.isArray(prepared?.tiers) && prepared.tiers.length > 0;
}
