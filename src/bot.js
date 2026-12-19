#!/usr/bin/env node
// bot.js — Telegram NFT minter bot. Owner-guarded. Wraps the mint engine.
//
// Commands:
//   /mint <url|contract> [chain] [amount]   — detect + simulate + send + report
//   /mintat <time> | <url|contract> ...      — mint at a scheduled time
//   /mintopen <url|contract> ...             — poll on-chain open, mint the instant it opens
//   /check <url|contract> [chain]            — dry-run: detect fn/price, no send
//   /jobs                                    — list scheduled/running mint jobs
//   /cancel <id>                             — cancel a scheduled job
//   /wallet                                  — show wallet address + balances
//   /help
import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import TelegramBot from 'node-telegram-bot-api';
import { ethers } from 'ethers';
import { parseTarget } from './parse.js';
import { resolveTarget } from './resolve.js';
import { mintOne, mintMany, detectMintFunction, detectPrice } from './mint.js';
import { prepareMany, fireMany, fireManyBumped, waitUntil } from './prefire.js';
import { prepareVariantMany, dryRunSummary } from './presign.js';
import { waitForBlockTimestamp } from './broadcast.js';
import { loadGasConfig } from './gas.js';
import { extractMaxPriceSpec, parsePriceSpec, resolveTargetPrice } from './price.js';
import { detectSeadrop, getPublicDrop, getAllowlistRoot, getMintMechanisms, tokenStatus } from './seadrop.js';
import { checkAllowlist } from './allowlist.js';
import { getEligibleLists, pickBestList } from './scatter.js';
import { getDropStages, getDropEligibility, getCollectionMeta, getEligibleOpenWindow } from './opensea-drop.js';
import { getSessionCookies } from './opensea-auth.js';
import { getProvider, CHAIN_IDS, explorerUrl } from './chains.js';
import { mintAt, mintWhenOpen, parseWhen, cleanTimeSpec, resolveOpenTime } from './schedule.js';
import { loadWallets, selectWallets, extractWalletSpec } from './wallets.js';
import { fmtWIB, fmtDuration } from './time.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const TOKEN = process.env.TELEGRAM_BOT_TOKEN;
if (!TOKEN) { console.error('[FAIL] TELEGRAM_BOT_TOKEN not set'); process.exit(1); }
if (!process.env.PRIVATE_KEY) { console.error('[FAIL] PRIVATE_KEY not set'); process.exit(1); }

// Owner allowlist: comma-separated Telegram user IDs. Empty = deny all (safe default).
const ALLOWED = (process.env.ALLOWED_USER_IDS || '')
  .split(',').map((s) => s.trim()).filter(Boolean);

const WALLETS = loadWallets();
const wallet = WALLETS[0];
if (!wallet) { console.error('[FAIL] no wallets loaded (set PRIVATE_KEY in .env)'); process.exit(1); }
// dropPendingUpdates: ignore the backlog Telegram queued while the bot was
// offline (or from a previous deployment sharing this token), so stale/foreign
// commands aren't processed on start.
// Resilient polling: bounded long-poll + auto-restart on transient network
// errors so an unstable laptop/VPS connection can't leave the bot hung.
const bot = new TelegramBot(TOKEN, {
  polling: {
    params: { timeout: 30 },
    interval: 300,
    autoStart: true,
    dropPendingUpdates: true,
  },
  request: { timeout: 30000 }, // fail a stuck HTTP call instead of hanging forever
});

// Send that never throws — a blocked user / 403 must not crash the process.
async function safeSend(chatId, text, opts) {
  try {
    return await bot.sendMessage(chatId, text, opts);
  } catch (e) {
    console.error(`[send] ${chatId}: ${e.message}`);
    return null;
  }
}

function isAllowed(msg) {
  if (ALLOWED.length === 0) return false;
  return ALLOWED.includes(String(msg.from?.id));
}

function guard(handler) {
  return async (msg, match) => {
    if (!isAllowed(msg)) {
      await safeSend(msg.chat.id, `⛔ Not authorized. Your ID: ${msg.from?.id}`);
      return;
    }
    try {
      await handler(msg, match);
    } catch (e) {
      await safeSend(msg.chat.id, `❌ ${e.message}`);
    }
  };
}

// Scheduled/running mint jobs. Persisted to jobs.json next to the bot so a
// restart (or an overnight phone reboot) does NOT lose a scheduled mint —
// on startup, jobs still in the future are re-armed (see reloadJobs()).
// jobs.json holds job metadata only (contract, chain, time, wallet indices);
// it never contains a private key or bot token.
const JOBS_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'jobs.json');
const jobs = new Map();
let jobSeq = 0;

function persistJobs() {
  try {
    const data = [...jobs.values()].map((j) => ({
      id: j.id,
      mode: j.mode,
      whenUnix: j.whenUnix ?? null,
      contract: j.contract,
      chain: j.chain,
      amount: j.amount,
      wallets: j.wallets,
      walletIndices: j.walletIndices ?? [0],
      maxPriceWei: j.maxPriceWei != null ? String(j.maxPriceWei) : null,
      isUnlimited: !!j.isUnlimited,
      prefired: !!j.prefired,
      status: j.status,
      chatId: j.chatId,
      createdAt: j.createdAt,
      target: j.target ?? null,
    }));
    fs.writeFileSync(JOBS_FILE, JSON.stringify(data, null, 2));
  } catch (e) {
    console.error(`[jobs] persist failed: ${e.message}`);
  }
}

function addJob(meta) {
  const id = String(++jobSeq);
  const job = { id, controller: new AbortController(), createdAt: Date.now(), ...meta };
  jobs.set(id, job);
  persistJobs();
  return job;
}

// Shared runner: wires a job to streamMint and keeps its persisted status in
// sync. `runner` is (onEvent) => mintAt(...) | mintWhenOpen(...).
// Called by /mintat, /mintopen AND by reloadJobs() on startup.
function startMintJob(job, target, chosen, { runner, isUnlimited, maxPriceWei }) {
  job.target = target;
  job.walletIndices = chosen.map((w) => WALLETS.indexOf(w)).filter((i) => i >= 0);
  persistJobs();
  streamMint(job.chatId, target, (onEvent) => {
    job.status = 'running';
    persistJobs();
    return runner(onEvent);
  }, chosen.length).then((r) => {
    job.status = r.ok === r.total ? 'done' : (r.ok ? 'partial' : 'reverted');
    persistJobs();
  }).catch((e) => {
    job.status = 'failed';
    persistJobs();
    safeSend(job.chatId, `❌ job #${job.id}: ${e.message}`);
  }).finally(() => {
    persistJobs();
    setTimeout(() => { jobs.delete(job.id); persistJobs(); }, 60_000);
  });
}

// Prefire runner: the txs were already signed at prepare time, so the runner
// only WAITS for the scheduled time and then BROADCASTS the prepared rawTxs.
// The prepared txs live in memory only (job.prepared) — persistJobs() never
// writes them (it maps metadata fields only), and a restart loses them.
function startPrefireJob(job, prepared, { isUnlimited, maxPriceWei, fire } = {}) {
  job.walletIndices = prepared.map((p) => WALLETS.findIndex((w) => w.address.toLowerCase() === p.wallet.toLowerCase())).filter((i) => i >= 0);
  persistJobs();
  const doFire = fire ?? ((onEvent) => fireManyBumped(prepared, WALLETS, onEvent));
  streamMint(job.chatId, job.target, async (onEvent) => {
    job.status = 'running';
    persistJobs();
    onEvent({ stage: 'scheduled', when: job.whenUnix, waitMs: Math.max(0, job.whenUnix * 1000 - Date.now()), wib: fmtWIB(job.whenUnix) });
    // Trigger berdasarkan timestamp BLOK kalau MINT_START_TIMESTAMP di-set
    // dan masih di masa depan — jam lokal tidak dipercaya untuk buka sale.
    // Kalau tidak di-set, pakai waitUntil (jam lokal) seperti sebelumnya.
    const cfg = loadGasConfig();
    if (cfg.mintStartTimestamp && cfg.mintStartTimestamp * 1000 > Date.now() && job.target?.chain) {
      await waitForBlockTimestamp(getProvider(job.target.chain), cfg.mintStartTimestamp, { signal: job.controller.signal });
    } else {
      await waitUntil(job.whenUnix, job.controller.signal);
    }
    return doFire(onEvent);
  }, prepared.length).then((r) => {
    job.status = r.ok === r.total ? 'done' : (r.ok ? 'partial' : 'reverted');
    persistJobs();
  }).catch((e) => {
    // A cancelled job is silent (the user already got the /cancel reply).
    if (job.controller.signal.aborted) {
      job.status = 'cancelled';
      persistJobs();
      return;
    }
    job.status = 'failed';
    persistJobs();
    safeSend(job.chatId, `❌ job #${job.id}: ${e.message}`);
  }).finally(() => {
    persistJobs();
    setTimeout(() => { jobs.delete(job.id); persistJobs(); }, 60_000);
  });
}

// Route a /mintat prepare outcome (pure, unit-tested):
//   'prefired' — at least one wallet signed up front: the job fires
//     broadcast-only; failed wallets are reported, never silently dropped.
//   'fallback' — every wallet refused with an UNPREFIRABLE reason
//     (signed-only stage, scatter, OS2): use the fetch-at-open runner.
//   'refuse'   — no wallet ready and at least one hard failure (e.g.
//     insufficient balance, unknown chain): schedule NOTHING.
export function routeMintatPrepare(prepared) {
  const ready = prepared.filter((p) => p.status !== 'error');
  const failed = prepared.filter((p) => p.status === 'error');
  if (ready.length) return { kind: 'prefired', ready, failed };
  if (failed.length && failed.every((p) => p.unprefirable)) return { kind: 'fallback', ready, failed };
  return { kind: 'refuse', ready, failed };
}

// Satu baris ringkasan dry-run untuk satu prepared wallet (fee/gas/nonce
// per tier). TIDAK PERNAH menampilkan rawTx.
function formatDryRunLine(p) {
  const s = dryRunSummary(p);
  const tierLines = s.tiers.map((t) => `  • ${t.tier}: maxFee ${t.maxFeePerGasGwei ?? t.gasPriceGwei} gwei, priority ${t.maxPriorityFeePerGasGwei ?? '—'} gwei, hash \`${t.hashPrefix}…\``).join('\n');
  return `👛 \`${s.wallet.slice(0, 6)}…${s.wallet.slice(-4)}\` nonce ${s.nonce} gas ${s.gasLimit} (${s.mode})\n${tierLines}`;
}

// Reload persisted jobs after a restart and re-arm the ones still in the
// future. Past /mintat jobs are marked failed (their time already passed);
// /mintopen jobs (no fixed time) are always re-armed.
function reloadJobs() {
  let saved = [];
  try {
    if (fs.existsSync(JOBS_FILE)) saved = JSON.parse(fs.readFileSync(JOBS_FILE, 'utf8'));
  } catch (e) {
    console.error(`[jobs] reload failed (starting fresh): ${e.message}`);
    return;
  }
  if (!Array.isArray(saved) || !saved.length) return;
  jobSeq = Math.max(0, ...saved.map((j) => Number(j.id) || 0));
  let rearmed = 0;
  for (const s of saved) {
    if (!['scheduled', 'watching', 'running'].includes(s.status)) continue;
    if (s.mode === 'prefire' || s.prefired) {
      // A prefire job's signed tx lives in memory only — a restart loses it.
      // It can never be re-armed without re-signing; mark failed and tell
      // the user to re-send. Do NOT pretend it survived. Same rule covers
      // a /mintat job that was prefire-prepared (s.prefired).
      const cmd = s.mode === 'prefire' ? '/prefire' : '/mintat';
      const label = s.mode === 'prefire' ? 'prefire' : 'mintat pre-sign';
      console.log(`[jobs] #${s.id} (${label} ${s.contract}) lost on restart — marking failed`);
      s.status = 'failed';
      jobs.set(s.id, { ...s, controller: new AbortController() });
      safeSend(s.chatId, `❌ job #${s.id} (${label} \`${(s.contract || '').slice(0, 10)}…\`): bot restart — kirim ulang ${cmd}`);
      continue;
    }
    if (s.mode === 'at' && s.whenUnix && s.whenUnix * 1000 <= Date.now()) {
      console.log(`[jobs] #${s.id} (${s.contract}) time passed while offline — marking failed`);
      s.status = 'failed';
      jobs.set(s.id, { ...s, controller: new AbortController() });
      continue;
    }
    const target = s.target || { source: 'direct', contract: s.contract, chain: s.chain, amount: s.amount || 1 };
    const indices = Array.isArray(s.walletIndices) && s.walletIndices.length ? s.walletIndices : [0];
    const chosen = indices.map((i) => WALLETS[i]).filter(Boolean);
    if (!chosen.length) continue;
    const job = {
      ...s,
      controller: new AbortController(),
      status: s.mode === 'at' ? 'scheduled' : 'watching',
      maxPriceWei: s.maxPriceWei != null ? BigInt(s.maxPriceWei) : null,
    };
    jobs.set(job.id, job);
    const maxPriceWei = job.isUnlimited ? null : job.maxPriceWei;
    const runner = (onEvent) => (job.mode === 'at'
      ? mintAt(target, chosen, job.whenUnix, onEvent, { signal: job.controller.signal, maxPriceWei })
      : mintWhenOpen(target, chosen, onEvent, { signal: job.controller.signal, maxPriceWei }));
    startMintJob(job, target, chosen, { runner, isUnlimited: job.isUnlimited, maxPriceWei });
    rearmed += 1;
    console.log(`[jobs] re-armed #${job.id} (${job.mode}) ${target.contract} on ${target.chain} at ${job.whenUnix ? fmtWIB(job.whenUnix) : 'open'}`);
  }
  persistJobs();
  if (rearmed) console.log(`[jobs] re-armed ${rearmed} job(s) from previous run`);
}

function fmtJob(j) {
  const when = j.whenUnix ? fmtWIB(j.whenUnix) : (j.mode === 'open' ? '⚡ saat buka' : '—');
  const w = j.wallets > 1 ? ` · ${j.wallets}w` : '';
  const p = j.maxPriceWei != null ? ` · 🛡 max ${ethers.formatEther(j.maxPriceWei)} ETH` : '';
  const dot = j.status === 'running' ? '🟢' : j.status === 'watching' ? '👀' : j.status === 'done' ? '✅' : j.status === 'failed' ? '❌' : '⚪';
  const pre = j.prefired ? ' ⚡pre-sign' : '';
  return `${dot} *#${j.id}* ${j.mode}${pre} — \`${j.contract.slice(0, 8)}…\` × ${j.amount}${w}${p}\n     ${j.chain} · ${when} · _${j.status}_`;
}

bot.onText(/^\/start$|^\/help$/, guard(async (msg) => {
  await bot.sendMessage(msg.chat.id, [
    '🤖 *NFT MINTER BOT*',
    '━━━━━━━━━━━━━━━━━━━━',
    '',
    '⚡ *Mint*',
    '`/mint` (`/m`) `<url|contract> [chain] [amount] [max:price]` — mint sekarang',
    '`/mintat` (`/ma`) `<time> | <target> … [max:price]` — mint terjadwal (auto pre-sign kalau bisa, fallback signed saat buka)',
    '`/mintopen` (`/mo`) `<target> … [max:price]` — mint saat buka',
    '`/prefire` (`/pf`) `<time> | <target> … [max:price]` — pre-sign sekarang, kirim pas waktunya (chain auto-detect, jangan ketik chain)',
    '',
    '🛡 *Proteksi Harga* (cegah bait-and-switch / kenaikan harga)',
    '   `max:0.01` · `max:free` · `max:0.05total` · `max:any` (unlimited)',
    '   _Default di /mintopen: auto-lock ke harga awal yang terdeteksi._',
    '',
    '🔍 *Info & Job*',
    '`/check` (`/c`) `<target>` — cek drop + eligibility (no send)',
    '`/jobs` · `/cancel <id>` — kelola job terjadwal',
    '`/wallet` — daftar wallet + saldo',
    '',
    '⏱ *Waktu*  ISO `2026-08-12T14:00`, unix, `in 5m`, `30s`, `2h`, `HH:MM` (WIB)',
    '👛 *Wallets*  default primary. `wallets:all` · `wallets:3` · `wallets:1,2`',
    '',
    '🔗 *Chains*  ethereum · base · polygon · arbitrum · optimism · zora · bsc · avalanche · bera · peaq · robinhood · ink · arc',
    '🧠 Auto-detect: mint fn · harga · gas · Seadrop v1/v2 · allowlist',
  ].join('\n'), { parse_mode: 'Markdown' });
}));

bot.onText(/^\/wallet$/, guard(async (msg) => {
  const chains = Object.keys(CHAIN_IDS);
  const lines = [`👛 *WALLETS — ${WALLETS.length}*`, '━━━━━━━━━━━━━━━━━━━━', ''];
  for (let i = 0; i < WALLETS.length; i++) {
    const w = WALLETS[i];
    const bals = await Promise.allSettled(chains.map(async (chain) => {
      const bal = await getProvider(chain).getBalance(w.address);
      return { chain, bal };
    }));
    // Only show chains with a non-zero balance to keep it compact.
    const nonzero = bals
      .filter((r) => r.status === 'fulfilled' && r.value.bal > 0n)
      .map((r) => `${r.value.chain} *${ethers.formatEther(r.value.bal)}*`);
    const label = i === 0 ? ' 🔑 primary' : '';
    lines.push(`*${i + 1}.*${label} \`${w.address}\``);
    lines.push(`     💰 ${nonzero.length ? nonzero.join('  ·  ') : '_saldo 0 di semua chain_'}`, '');
  }
  await bot.sendMessage(msg.chat.id, lines.join('\n'), { parse_mode: 'Markdown' });
}));

// Format token supply compactly (e.g. "10,000 (sold out)", "10,000 (3,500 minted)", "10,000").
function fmtSupply(maxSup, totalSup) {
  let max = null;
  let tot = null;
  try { if (maxSup != null) max = BigInt(maxSup); } catch { /* ignore */ }
  try { if (totalSup != null) tot = BigInt(totalSup); } catch { /* ignore */ }
  if (max == null && tot == null) return null;
  if (max != null && tot != null) {
    return (max > 0n && tot >= max)
      ? `${max.toLocaleString('en-US')} (sold out)`
      : `${max.toLocaleString('en-US')} (${tot.toLocaleString('en-US')} minted)`;
  }
  if (max != null) return `${max.toLocaleString('en-US')}`;
  return `${tot.toLocaleString('en-US')} minted`;
}

// Run the collection-check flow for a raw target string (used by /check and by
// the bare-URL auto-listener). `rawInput` may include a wallet spec.
async function runCheck(msg, rawInput) {
  const { chosen, rest } = pickWallets(rawInput);
  const target = await resolveTarget(parseTarget(rest));
  const provider = getProvider(target.chain);
  const signer = wallet.connect(provider);
  const amount = target.amount || 1;

  const lines = [
    '🔍 *COLLECTION CHECK*',
    '━━━━━━━━━━━━━━━━━━━━',
    `📄 \`${target.contract}\``,
    `🔗 ${target.chain}  ·  🎯 mint × ${amount}`,
    '',
  ];

  // OpenSea Drops (OS2): list drop stages; note the relayer/GraphQL mint path.
  if (target.source === 'opensea' && target.slug) {
    const drop = await getDropStages(target.slug).catch(() => null);
    if (drop && drop.stages.length) {
      const now = Math.floor(Date.now() / 1000);
      const [meta, st] = await Promise.all([
        getCollectionMeta(target.slug).catch(() => null),
        tokenStatus(target.contract, provider).catch(() => null),
      ]);
      const title = meta?.name || target.slug;
      lines.push(`⚙️  *OpenSea Drop* — ${title}${meta?.verified ? ' ✔️' : ''}`);
      const links = [];
      if (meta?.website) links.push(`[Website](${meta.website})`);
      if (meta?.twitter) links.push(`[Twitter](${meta.twitter})`);
      if (meta?.discord) links.push(`[Discord](${meta.discord})`);
      if (meta?.telegram) links.push(`[Telegram](${meta.telegram})`);
      links.push(`[explorer](${explorerUrl(target.chain, '').replace(/\/tx\/$/, '/address/') + target.contract})`);
      lines.push(`🔗 ${links.join('  ·  ')}`);
      if (meta?.owner) {
        const oUrl = explorerUrl(target.chain, '').replace(/\/tx\/$/, '/address/') + meta.owner;
        lines.push(`👤 deployer: [${meta.owner.slice(0, 10)}…${meta.owner.slice(-4)}](${oUrl})`);
      }
      const maxSup = st?.maxSupply ?? meta?.totalSupply ?? null;
      const supText = fmtSupply(maxSup, st?.totalSupply);
      if (supText) lines.push(`📦 supply: ${supText}`);
      lines.push('', '🎬 *Stages (WIB)*');
      for (const s of drop.stages) {
        const price = s.priceUnit ? `${s.priceUnit} ${s.symbol}` : 'FREE';
        const when = s.startTime ? (s.startTime > now ? fmtWIB(s.startTime) : '*🟢 BUKA*') : '—';
        // MintModuleQuery does not return stageType (that's auth-gated in
        // DropEligibilityQuery), so infer the icon from stageType when present,
        // else from the label text (Public / GTD / presale / allowlist).
        const lbl = (s.label || '').toLowerCase();
        let tag;
        if (s.stageType === 'PUBLIC_SALE' || /public/.test(lbl)) tag = '🌐';
        else if (s.stageType === 'SIGNED_PRESALE' || /presale|signed/.test(lbl)) tag = '🔏';
        else if (/gtd|allowlist|allow list|holder|wl\b|whitelist/.test(lbl)) tag = '🎫';
        else tag = '•';
        // Two-line card: header (icon · name · access stats), footer (price ·
        // max · window). Keeps long labels/timestamps from wrapping mid-token.
        const access = [];
        if (s.maxPerWallet != null) access.push(`max ${s.maxPerWallet}/wallet`);
        if (s.allowlistMemberCount != null) access.push(`👥 ${s.allowlistMemberCount}`);
        lines.push(
          `${tag} *${s.label || `stage ${s.stageIndex}`}*`,
          `   ${price}  ·  ${access.join('  ·  ') || 'tanpa batas'}  ·  ${when}`,
        );
      }
      // Per-wallet eligibility via DropEligibilityQuery (authed session with the
      // connected-account hint cookie). This resolves per-stage eligibility even
      // BEFORE a stage opens — no mint-probe needed.
      // stageIndex → real stage label from MintModuleQuery ("GTD c00l", "FCFS
      // c00l", …). DropEligibilityQuery has no label field; both queries key
      // the same drop stages, so join here (same approach as getEligibleOpenWindow).
      const stageLabels = new Map(drop.stages.map((s) => [String(s.stageIndex), s.label]));
      lines.push('', '━━━━━━━━━━━━━━━━━━━━', `👛 *Eligibility — ${chosen.length} wallet*`);
      for (const w of chosen) {
        try {
          const cookie = await getSessionCookies(w.connect(provider));
          const elig = await getDropEligibility(target.slug, w.address, cookie);
          if (!elig || !elig.authed) {
            lines.push(`⚠️ \`${w.address.slice(0, 10)}…\`  eligibility tak terbaca (login OK, resolver null)`);
            continue;
          }
          const ok = elig.stages.filter((s) => s.isEligible);
          // Drop-wide wallet stats (new OpenSea accountStageEligibility data).
          const stats = [];
          if (elig.allowlistedWalletCount != null) stats.push(`👥 ${elig.allowlistedWalletCount} wallet di allowlist`);
          if (elig.walletCount != null) stats.push(`📋 ${elig.walletCount} wallet terlacak`);
          if (stats.length) lines.push(`   ${stats.join('  ·  ')}`);
          if (ok.length) {
            const parts = ok.map((s) => {
              // Prefer the drop's own stage name; fall back to the type bucket.
              const label = stageLabels.get(String(s.stageIndex))
                || (s.stageType === 'PUBLIC_SALE' ? 'public' : s.stageType === 'SIGNED_PRESALE' ? 'presale/GTD' : `stage ${s.stageIndex}`);
              const price = s.priceUnit != null ? (s.priceUnit ? `${s.priceUnit} ${s.symbol}` : 'FREE') : '';
              // Per-stage competition: allowlist members vs other tracked wallets.
              const bits = [];
              if (s.allowlistMemberCount != null) bits.push(`allowlist ${s.allowlistMemberCount}`);
              const others = elig.otherEligibleByStage?.[s.stageIndex];
              if (others != null) bits.push(`+${others} wallet lain eligible`);
              return `${label}${price ? ` (${price})` : ''}${bits.length ? ` — ${bits.join(', ')}` : ''}`;
            });
            lines.push(`✅ \`${w.address.slice(0, 10)}…\`  eligible:`, ...parts.map((p) => `  - ${p}`));
          } else {
            lines.push(`⚪ \`${w.address.slice(0, 10)}…\`  tidak eligible stage apa pun`);
          }
        } catch (e) {
          lines.push(`❌ \`${w.address.slice(0, 10)}…\`  gagal cek: ${e.message}`);
        }
      }
      await bot.sendMessage(msg.chat.id, lines.join('\n'), { parse_mode: 'Markdown', disable_web_page_preview: true });
      return;
    }
    // Not an OS2 drop (older Seadrop-direct) → fall through to Seadrop checks.
  }

  // Scatter.art collections: list mint lists + per-wallet eligibility.
  if (target.source === 'scatter') {
    const col = target.scatter;
    const scLinks = [];
    if (col?.website) scLinks.push(`[Website](${col.website})`);
    if (col?.twitter) scLinks.push(`[Twitter](${col.twitter})`);
    if (col?.discord) scLinks.push(`[Discord](${col.discord})`);
    if (col?.opensea) scLinks.push(`[OpenSea](${col.opensea})`);
    lines.push(`⚙️  *Scatter* — ${col?.name || target.slug}`);
    if (scLinks.length) lines.push(`🔗 ${scLinks.join('  ·  ')}`);
    if (col?.creator) {
      const cUrl = explorerUrl(target.chain, '').replace(/\/tx\/$/, '/address/') + col.creator;
      lines.push(`👤 deployer: [${col.creator.slice(0, 10)}…${col.creator.slice(-4)}](${cUrl})`);
    }
    const supText = fmtSupply(col?.maxItems, col?.numItems);
    if (supText) lines.push(`📦 supply: ${supText}`);
    lines.push(
      '',
      '━━━━━━━━━━━━━━━━━━━━',
      `👛 *Eligibility — ${chosen.length} wallet*`,
    );
    for (const w of chosen) {
      const lists = await getEligibleLists(target.slug, w.address);
      const best = pickBestList(lists);
      if (!best) {
        lines.push(`⚪ \`${w.address.slice(0, 10)}…\`  →  _tidak eligible list apa pun_`);
        continue;
      }
      const priceLabel = best.token_price === '0' ? 'FREE' : `${best.token_price} ${best.currency_symbol || ''}`.trim();
      const others = lists.length > 1 ? ` (+${lists.length - 1} list lain)` : '';
      lines.push(`✅ \`${w.address.slice(0, 10)}…\`  →  *${best.name}*  ·  ${priceLabel}${others}`);
    }
    await bot.sendMessage(msg.chat.id, lines.join('\n'), { parse_mode: 'Markdown', disable_web_page_preview: true });
    return;
  }

  const sd = await detectSeadrop(target.contract, provider);
  if (sd.version) {
    const [drop, root, mech, st] = await Promise.all([
      getPublicDrop(sd.seadrop, target.contract, provider),
      getAllowlistRoot(sd.seadrop, target.contract, provider),
      getMintMechanisms(sd.seadrop, target.contract, provider),
      tokenStatus(target.contract, provider).catch(() => null),
    ]);
    const now = Math.floor(Date.now() / 1000);
    const active = drop.startTime <= now && (drop.endTime === 0 || drop.endTime >= now);
    const countdown = drop.startTime > now
      ? `⏳ buka dalam *${fmtDuration(drop.startTime - now)}*`
      : (active ? '🟢 *SEDANG BUKA*' : '🔴 sudah tutup');
    const window = drop.endTime ? fmtDuration(drop.endTime - drop.startTime) : '∞';

    // Gated mechanisms the bot cannot resolve on-chain. "Signed" means a
    // signed STAGE is configured (getSignedDrop) — a registered signer alone
    // is not a stage (SeaDrop v2 keeps the registry for public-only drops,
    // Job #3), so signers.length must never classify a drop as signed.
    const hasSigned = mech.signedStage != null;
    const hasGated = mech.tokenGated.length > 0;
    const gates = [];
    if (root) gates.push('🔐 merkle allowlist');
    if (hasSigned) gates.push('🔏 signed (server signature)');
    if (hasGated) gates.push('🎫 token-gated');
    if (!gates.length) gates.push('🌐 public only');

    lines.push(
      `⚙️  Seadrop *${sd.version}*  ·  ${active ? '🟢 ACTIVE' : '🔴 inactive'}`,
      countdown,
    );
    const supText = fmtSupply(st?.maxSupply, st?.totalSupply);
    if (supText) lines.push(`📦 supply: ${supText}`);
    lines.push(
      '',
      '💰 *Harga*',
      `    ${ethers.formatEther(drop.mintPrice)} ETH / unit`,
      `    ${ethers.formatEther(drop.mintPrice * BigInt(amount))} ETH total (× ${amount})`,
      '',
      '🕒 *Jadwal (WIB)*',
      `    buka   ${fmtWIB(drop.startTime)}`,
      `    tutup  ${drop.endTime ? fmtWIB(drop.endTime) : 'tanpa batas'}`,
      `    window ${window}`,
      '',
      '📋 *Aturan*',
      `    max/wallet  ${drop.maxPerWallet}`,
      `    mekanisme   ${gates.join(', ')}`,
    );

    // Warn when eligibility is off-chain (signed / token-gated). The bot can
    // only mint public + merkle allowlist; signed/GTD need OpenSea's signature.
    if (hasSigned || hasGated) {
      lines.push('', '⚠️ *Eligibility off-chain*');
      if (hasSigned) lines.push('    🔏 signed mint — signature diterbitkan server OpenSea per wallet.');
      if (hasGated) lines.push('    🎫 token-gated — butuh token syarat di wallet.');
      lines.push(
        '    Bot *tidak bisa* baca eligibility ini on-chain (bukan merkle).',
        '    Wallet yang eligible di OpenSea *tidak* terdeteksi di sini.',
        '    Mint signed/GTD: pakai OpenSea UI, atau tunggu window public.',
      );
    }

    // Per-wallet MERKLE eligibility only (the part the bot can resolve).
    lines.push('', '━━━━━━━━━━━━━━━━━━━━', `👛 *Eligibility merkle — ${chosen.length} wallet*`);
    if (root) {
      for (const w of chosen) {
        const al = await checkAllowlist(sd.seadrop, target.contract, w.address, provider, root);
        if (al.eligible) {
          const alPrice = ethers.formatEther(al.mintParams[0]);
          lines.push(`✅ \`${w.address.slice(0, 10)}…\`  →  allowlist  ·  ${alPrice} ETH  ·  max ${al.mintParams[1]}`);
        } else {
          lines.push(`⚪ \`${w.address.slice(0, 10)}…\`  →  ${al.reason || 'tidak di merkle allowlist'}`);
        }
      }
    } else if (hasSigned || hasGated) {
      lines.push('_tidak ada merkle allowlist — eligibility via signed/token-gated (off-chain)_');
    } else {
      lines.push(`🌐 semua ${chosen.length} wallet → *mint public* (tidak ada gate)`);
    }
  } else {
    const st = await tokenStatus(target.contract, provider);
    lines.push('⚙️  *Generic contract* (bukan Seadrop)', '');
    try {
      const fn = await detectMintFunction(target.contract, signer, amount);
      const price = await detectPrice(target.contract, provider, amount);
      lines.push(
        '💰 *Mint*',
        `    fn     \`${fn.sig}\``,
        `    price  ${ethers.formatEther(price)} ETH`,
      );
    } catch (e) {
      lines.push(`⚠️  mint fn tak dikenali: _${e.message}_`);
    }
    const supText = fmtSupply(st.maxSupply, st.totalSupply);
    if (supText) lines.push('', `📦 supply: ${supText}`);
  }
  await bot.sendMessage(msg.chat.id, lines.join('\n'), { parse_mode: 'Markdown', disable_web_page_preview: true });
}

bot.onText(/^\/(?:check|c)\s+(.+)/s, guard(async (msg, match) => {
  await runCheck(msg, match[1]);
}));

// Auto-listener: a bare message that is just a supported mint URL (OpenSea /
// Scatter collection, or a raw 0x contract) triggers /check automatically.
const BARE_TARGET_RE = /^(?:https?:\/\/(?:www\.)?(?:opensea\.io|scatter\.art)\/\S+(?:\s.*)?|0x[a-fA-F0-9]{40}(?:\s.*)?)$/;
bot.onText(BARE_TARGET_RE, guard(async (msg) => {
  const text = (msg.text || '').trim();
  // Ignore anything that's actually a command (handled elsewhere).
  if (text.startsWith('/')) return;
  await runCheck(msg, text);
}));

// Shared streaming-mint runner: streams progress into one editable message,
// then posts a final receipt. `runner(onEvent)` performs the actual mint.
async function streamMint(chatId, target, runner, walletCount = 1) {
  // The opening status message must never kill the mint: on a flaky phone
  // connection this send can throw (ECONNRESET/ESOCKETTIMEDOUT) — fall back
  // to a null status and skip edits, but ALWAYS run the mint itself.
  let status = null;
  try {
    status = await bot.sendMessage(chatId, `⏳ \`${target.contract}\` on ${target.chain}${walletCount > 1 ? ` — ${walletCount} wallet` : ''}…`, { parse_mode: 'Markdown' });
  } catch (e) {
    console.error(`[send] streamMint status message failed (mint continues): ${e.message}`);
  }
  const log = [];
  const push = async (line) => {
    log.push(line);
    if (log.length > 14) log.shift();
    if (!status) return;
    await bot.editMessageText(log.join('\n'), {
      chat_id: chatId, message_id: status.message_id, parse_mode: 'Markdown',
    }).catch(() => {});
  };

  const tag = (ev) => (ev.wallet ? ` \`${ev.wallet.slice(0, 8)}\`` : '');
  const onEvent = async (ev) => {
    switch (ev.stage) {
      case 'scheduled': await push(`🕒 dijadwalkan ${ev.wib} — mulai ${fmtDuration(ev.waitMs / 1000)} lagi`); break;
      case 'waiting_open': await push(`⏱ nunggu buka on-chain: ${ev.wib}`); break;
      case 'polling': await push(`🔁 polling tiap ${ev.pollMs}ms sampai buka…`); break;
      case 'still_closed': await push(`🔒 percobaan #${ev.attempts} — ${ev.lastErr}`); break;
      case 'target': await push(`🎯${tag(ev)} target \`${ev.contract}\` × ${ev.amount}`); break;
      case 'allowlist': await push(ev.eligible ? `🔐${tag(ev)} allowlist — eligible ✅` : `🌐${tag(ev)} public — _${ev.reason || 'tak di allowlist'}_`); break;
      case 'price_protect': await push(`🛡 proteksi harga: max ${ev.maxPriceEth} ETH${ev.auto ? ' (auto-lock)' : ''}`); break;
      case 'detected': await push(`🧩${tag(ev)} ${ev.fn} — 💰 ${ev.price} ETH`); break;
      case 'gas': await push(`⛽${tag(ev)} gas limit ${ev.gasLimit}`); break;
      case 'sent': await push(`📤${tag(ev)} terkirim \`${ev.hash.slice(0, 14)}…\``); break;
      case 'wallet_error': await push(`❌ \`${ev.wallet.slice(0, 8)}\` ${ev.error}`); break;
    }
  };

  const results = await runner(onEvent);
  const arr = Array.isArray(results) ? results : [results];
  const ok = arr.filter((r) => r.status === 'success').length;
  const multi = arr.length > 1;

  const header = multi
    ? (ok === arr.length ? `🎉 *${ok}/${arr.length} MINTED*` : ok ? `📊 *${ok}/${arr.length} MINTED* (${arr.length - ok} gagal)` : `⚠️ *0/${arr.length} — SEMUA GAGAL*`)
    : (arr[0].status === 'success' ? '🎉 *MINTED!*' : arr[0].status === 'error' ? '❌ *GAGAL*' : '⚠️ *REVERTED*');
  const lines = [header, '━━━━━━━━━━━━━━━━━━━━', `📄 \`${target.contract}\``, `🔗 ${target.chain}`, ''];
  for (const r of arr) {
    if (r.status === 'error') { lines.push(`❌ \`${r.wallet.slice(0, 10)}…\`  ${r.error}`); continue; }
    const mark = r.status === 'success' ? '✅' : '⚠️';
    const who = r.wallet ? `\`${r.wallet.slice(0, 8)}…\`  ` : '';
    lines.push(`${mark} ${who}[${r.hash.slice(0, 12)}…](${r.explorer}) · blok ${r.block}`);
  }
  await bot.sendMessage(chatId, lines.join('\n'), { parse_mode: 'Markdown', disable_web_page_preview: true });
  return { ok, total: arr.length, results: arr };
}

// Pull optional wallet spec and max-price spec from the command args.
function pickWalletsAndPrice(input) {
  const { spec: walletSpec, rest: r1 } = extractWalletSpec(input);
  const { spec: priceSpec, rest } = extractMaxPriceSpec(r1);
  const chosen = selectWallets(WALLETS, walletSpec);
  return { chosen, priceSpec, rest };
}

function pickWallets(input) {
  return pickWalletsAndPrice(input);
}

bot.onText(/^\/(?:mint|m)\s+([\s\S]+)/, guard(async (msg, match) => {
  const { chosen, priceSpec, rest } = pickWalletsAndPrice(match[1]);
  const target = await resolveTarget(parseTarget(rest));
  const parsedPrice = priceSpec ? parsePriceSpec(priceSpec, target.amount) : null;
  const maxPriceWei = parsedPrice?.isUnlimited ? null : parsedPrice?.maxPriceWei;
  await streamMint(msg.chat.id, target, (onEvent) => mintMany(target, chosen, onEvent, { maxPriceWei }), chosen.length);
}));

// /mintat <time> | <url|contract> [chain] [amount] [wallets:all|N|1,2] [max:price]
// The "|" separates the time spec from the target (times may contain spaces).
//
// v2.2: /mintat tries the /prefire path FIRST — it signs everything at
// schedule time, so fire time is broadcast-only (the 1 Dec HoodGremlin
// public race was lost because /mintat did all its work at fire time).
// Only when the target provably cannot be pre-signed (signed-only stage,
// scatter, OS2) does it fall back to the fetch-at-open runner, and any
// other prepare failure (e.g. insufficient balance) refuses outright —
// no job is ever saved that cannot run.
bot.onText(/^\/(?:mintat|ma)\s+([\s\S]+)/, guard(async (msg, match) => {
  const raw = match[1];
  const bar = raw.indexOf('|');
  if (bar === -1) throw new Error('usage: /mintat <time> | <url|contract> [chain] [amount] [wallets:all|N] [max:price]');
  const whenSpec = cleanTimeSpec(raw.slice(0, bar).trim());
  const { chosen, priceSpec, rest: targetSpec } = pickWalletsAndPrice(raw.slice(bar + 1).trim());
  const whenUnix = parseWhen(whenSpec);
  if (whenUnix * 1000 <= Date.now()) throw new Error('waktu itu sudah lewat');

  const target = await resolveTarget(parseTarget(targetSpec));
  const parsedPrice = priceSpec ? parsePriceSpec(priceSpec, target.amount) : null;
  let maxPriceWei = parsedPrice?.maxPriceWei;
  const isUnlimited = parsedPrice?.isUnlimited;
  let isAutoProtect = false;

  if (maxPriceWei === undefined && !isUnlimited) {
    try {
      const pInfo = await resolveTargetPrice(target, chosen[0]);
      if (pInfo && pInfo.priceWei != null) {
        maxPriceWei = pInfo.priceWei;
        isAutoProtect = true;
      }
    } catch { /* ignore */ }
  }

  // Prepare NOW (sign up front) — no job exists yet, so a failed prepare
  // reports the exact reason and schedules nothing. rawTx stays in memory
  // only; the console logs the hash prefix.
  console.log(`[mintat] preparing ${target.contract} on ${target.chain} for ${chosen.length} wallet(s) @ ${fmtWIB(whenUnix)}`);
  const gasCfg = loadGasConfig();
  const prepareFn = gasCfg.presignVariants ? prepareVariantMany : prepareMany;
  const prepared = await prepareFn(target, chosen, (ev) => {
    if (ev.stage === 'prepared') console.log(`[mintat] READY ${ev.wallet} hash ${ev.hash.slice(0, 10)}… nonce ${ev.nonce} gas ${ev.gasLimit} (${ev.mode})`);
    else if (ev.stage === 'wallet_error') console.log(`[mintat] prepare failed ${ev.wallet}: ${ev.error}`);
  }, { maxPriceWei: isUnlimited ? null : maxPriceWei, cfg: gasCfg });
  if (gasCfg.dryRun) {
    // DRY RUN: kirim ringkasan fee/gas, JANGAN buat job, JANGAN broadcast.
    const dryReady = prepared.filter((p) => p.status !== 'error');
    if (!dryReady.length) throw new Error(prepared[0]?.error || 'prepare gagal');
    await safeSend(msg.chat.id, [
      '🧪 *DRY RUN — sign saja, TANPA broadcast*',
      '━━━━━━━━━━━━━━━━━━━━',
      `📄 \`${target.contract}\``,
      `🔗 ${target.chain}  ·  🎯 × ${target.amount || 1}`,
      ...dryReady.map((p) => formatDryRunLine(p)),
      'Tidak ada job yang dibuat dan tidak ada tx yang dikirim.',
    ].join('\n'), { parse_mode: 'Markdown' });
    return;
  }
  const route = routeMintatPrepare(prepared);
  if (route.kind === 'refuse') {
    throw new Error(route.failed[0]?.error || 'prepare gagal');
  }
  const prefired = route.kind === 'prefired';

  const job = addJob({
    mode: 'at',
    whenUnix,
    contract: target.contract,
    chain: target.chain,
    amount: target.amount || 1,
    wallets: prefired ? route.ready.length : chosen.length,
    maxPriceWei: maxPriceWei ?? null,
    isUnlimited,
    prefired,
    status: 'scheduled',
    chatId: msg.chat.id,
    target,
  });

  let protectText = '';
  if (isUnlimited) {
    protectText = '🛡 Proteksi harga: *nonaktif (unlimited)*';
  } else if (maxPriceWei != null) {
    const label = maxPriceWei === 0n ? 'FREE (0 ETH)' : `${ethers.formatEther(maxPriceWei)} ETH`;
    protectText = `🛡 Proteksi harga: max *${label}*${isAutoProtect ? ' _(auto-lock harga awal)_' : ''}`;
  }

  // Confirmation send must NEVER throw (safeSend) and must NEVER gate the
  // mint: even if this send fails on a flaky connection, the job is persisted
  // and streamMint starts regardless — otherwise the job would sit
  // 'scheduled' forever and never fire.
  if (prefired) {
    // Memory only — persistJobs() maps metadata fields and never writes this.
    job.prepared = route.ready;
    const force = route.ready.some((p) => p.mode === 'force');
    const readyLines = route.ready.map((p) => {
      const modeLabel = p.mode === 'force' ? 'force — tanpa simulasi' : 'simulasi lolos';
      return `✅ \`${p.wallet.slice(0, 6)}…${p.wallet.slice(-4)}\` READY hash \`${(p.hash || p.tiers?.[0]?.hash || '').slice(0, 10)}…\` nonce ${p.nonce} gas ${p.gasLimit} (${modeLabel})`;
    });
    const failedLines = route.failed.map((p) => `❌ \`${p.wallet.slice(0, 6)}…${p.wallet.slice(-4)}\` ${p.error}`);
    await safeSend(msg.chat.id, [
      `🔥 *Job #${job.id} — MINTAT (pre-sign, broadcast-only)*`,
      '━━━━━━━━━━━━━━━━━━━━',
      `📄 \`${target.contract}\``,
      `🔗 ${target.chain}  ·  🎯 × ${job.amount}  ·  👛 ${route.ready.length} wallet`,
      ...(protectText ? [protectText] : []),
      `⏰ ${fmtWIB(whenUnix)}`,
      ...readyLines,
      ...failedLines,
      '⚡ tx sudah di-sign sekarang — saat waktunya tiba hanya broadcast (tanpa deteksi/simulasi lagi).',
      ...(force ? [
        '⚠️ *force-prepare:* tx belum terverifikasi (bisa revert saat fire, gas hangus). Fee dikunci saat prepare — prepare dekat jam buka. Jangan kirim tx lain dari wallet ini sebelum fire (nonce terkunci).',
      ] : []),
    ].join('\n'), { parse_mode: 'Markdown' });

    startPrefireJob(job, route.ready, { isUnlimited, maxPriceWei });
    return;
  }

  // Signed-only stage / scatter / OS2 — v2.6.0 race: hedged polling
  // signature (auth-first) dari T-10m, sign dari precompute, broadcast
  // per wallet begitu open/signature terbit. OpenSea sering baru
  // menerbitkan signature saat stage aktif, jadi ini lomba latensi.
  await safeSend(msg.chat.id, [
    `🗓 *Job #${job.id} dijadwalkan*`,
    '━━━━━━━━━━━━━━━━━━━━',
    `📄 \`${target.contract}\``,
    `🔗 ${target.chain}  ·  🎯 × ${job.amount}  ·  👛 ${chosen.length} wallet`,
    ...(protectText ? [protectText] : []),
    `⏰ ${fmtWIB(whenUnix)}`,
    '🔏 signed/scatter/OS2: polling signature rapat mulai T-10m (hedged, auth-first), sign+broadcast secepatnya begitu terbit — per wallet, tanpa nunggu wallet lain.',
  ].join('\n'), { parse_mode: 'Markdown' });

  startMintJob(job, target, chosen, {
    isUnlimited,
    maxPriceWei,
    runner: (onEvent) => mintAt(target, chosen, whenUnix, onEvent, {
      signal: job.controller.signal,
      maxPriceWei: isUnlimited ? null : maxPriceWei,
    }),
  });
}));

// /prefire <time> | <url|contract> [amount] [wallets:all|N] [max:price]
// Pre-signs the mint NOW and broadcasts at the scheduled time. The chain is
// NEVER typed by the user: slugs resolve it from the OpenSea API and bare
// contracts go through detectChainForContract; an explicit chain word is
// only a last-resort fallback when auto-detection fails (see the check
// below — a missing/unknown chain is a hard refusal, never a default).
bot.onText(/^\/(?:prefire|pf)\s+([\s\S]+)/, guard(async (msg, match) => {
  const raw = match[1];
  const bar = raw.indexOf('|');
  if (bar === -1) throw new Error('usage: /prefire <time> | <url|contract> [amount] [wallets:all|N] [max:price]');
  const whenSpec = cleanTimeSpec(raw.slice(0, bar).trim());
  const { chosen, priceSpec, rest: targetSpec } = pickWalletsAndPrice(raw.slice(bar + 1).trim());
  const whenUnix = parseWhen(whenSpec);
  if (whenUnix * 1000 <= Date.now()) throw new Error('waktu itu sudah lewat');

  const target = await resolveTarget(parseTarget(targetSpec));
  // Chain MUST be resolved by now — resolveTarget auto-detects it for bare
  // contracts and resolves it from the API for slugs. Never proceed with an
  // unresolved chain, and never silently default to ethereum.
  if (!target.chain || !CHAIN_IDS[target.chain]) {
    throw new Error(`chain tidak terdeteksi untuk \`${target.contract.slice(0, 10)}…\` — tambahkan chain secara eksplisit, mis. \`robinhood\``);
  }

  const parsedPrice = priceSpec ? parsePriceSpec(priceSpec, target.amount) : null;
  let maxPriceWei = parsedPrice?.maxPriceWei;
  const isUnlimited = parsedPrice?.isUnlimited;
  let isAutoProtect = false;
  if (maxPriceWei === undefined && !isUnlimited) {
    try {
      const pInfo = await resolveTargetPrice(target, chosen[0]);
      if (pInfo && pInfo.priceWei != null) { maxPriceWei = pInfo.priceWei; isAutoProtect = true; }
    } catch { /* ignore */ }
  }

  // Prepare NOW (sign up front). This can take a while (chain auto-detect
  // probes RPCs + simulation) — no job is created until at least one wallet
  // is READY, so a failed prepare reports the exact reason and nothing is
  // scheduled. rawTx stays in memory only; the console logs the hash prefix.
  console.log(`[prefire] preparing ${target.contract} on ${target.chain} for ${chosen.length} wallet(s) @ ${fmtWIB(whenUnix)}`);
  const gasCfg = loadGasConfig();
  const prepareFn = gasCfg.presignVariants ? prepareVariantMany : prepareMany;
  const prepared = await prepareFn(target, chosen, (ev) => {
    if (ev.stage === 'prepared') console.log(`[prefire] READY ${ev.wallet} hash ${ev.hash.slice(0, 10)}… nonce ${ev.nonce} gas ${ev.gasLimit} (${ev.mode})`);
    else if (ev.stage === 'wallet_error') console.log(`[prefire] prepare failed ${ev.wallet}: ${ev.error}`);
  }, { maxPriceWei: isUnlimited ? null : maxPriceWei, cfg: gasCfg });
  const ready = prepared.filter((p) => p.status !== 'error');
  const failed = prepared.filter((p) => p.status === 'error');
  if (!ready.length) throw new Error(failed[0]?.error || 'prepare gagal');
  if (gasCfg.dryRun) {
    // DRY RUN: kirim ringkasan fee/gas, JANGAN buat job, JANGAN broadcast.
    await safeSend(msg.chat.id, [
      '🧪 *DRY RUN — sign saja, TANPA broadcast*',
      '━━━━━━━━━━━━━━━━━━━━',
      `📄 \`${target.contract}\``,
      `🔗 ${target.chain}  ·  🎯 × ${target.amount || 1}`,
      ...ready.map((p) => formatDryRunLine(p)),
      'Tidak ada job yang dibuat dan tidak ada tx yang dikirim.',
    ].join('\n'), { parse_mode: 'Markdown' });
    return;
  }

  const job = addJob({
    mode: 'prefire',
    whenUnix,
    contract: target.contract,
    chain: target.chain,
    amount: target.amount || 1,
    wallets: ready.length,
    maxPriceWei: maxPriceWei ?? null,
    isUnlimited,
    status: 'scheduled',
    chatId: msg.chat.id,
    target,
  });
  // Memory only — persistJobs() maps metadata fields and never writes this.
  job.prepared = ready;

  let protectText = '';
  if (isUnlimited) {
    protectText = '🛡 Proteksi harga: *nonaktif (unlimited)*';
  } else if (maxPriceWei != null) {
    const label = maxPriceWei === 0n ? 'FREE (0 ETH)' : `${ethers.formatEther(maxPriceWei)} ETH`;
    protectText = `🛡 Proteksi harga: max *${label}*${isAutoProtect ? ' _(auto-lock harga awal)_' : ''}`;
  }

  const force = ready.some((p) => p.mode === 'force');
  const readyLines = ready.map((p) => {
    const modeLabel = p.mode === 'force' ? 'force — tanpa simulasi' : 'simulasi lolos';
    return `✅ \`${p.wallet.slice(0, 6)}…${p.wallet.slice(-4)}\` READY hash \`${(p.hash || p.tiers?.[0]?.hash || '').slice(0, 10)}…\` nonce ${p.nonce} gas ${p.gasLimit} (${modeLabel})`;
  });
  const failedLines = failed.map((p) => `❌ \`${p.wallet.slice(0, 6)}…${p.wallet.slice(-4)}\` ${p.error}`);

  await safeSend(msg.chat.id, [
    `🔥 *Job #${job.id} — PREFIRE dijadwalkan*`,
    '━━━━━━━━━━━━━━━━━━━━',
    `📄 \`${target.contract}\``,
    `🔗 ${target.chain}  ·  🎯 × ${job.amount}  ·  👛 ${ready.length} wallet`,
    ...(protectText ? [protectText] : []),
    `⏰ ${fmtWIB(whenUnix)}`,
    ...readyLines,
    ...failedLines,
    ...(force ? [
      '⚠️ *force-prepare:* tx belum terverifikasi (bisa revert saat fire, gas hangus). Fee dikunci saat prepare — prepare dekat jam buka. Jangan kirim tx lain dari wallet ini sebelum fire (nonce terkunci).',
    ] : []),
  ].join('\n'), { parse_mode: 'Markdown' });

  startPrefireJob(job, ready, { isUnlimited, maxPriceWei });
}));

// /mintopen <url|contract> [chain] [amount] [wallets:all|N] [max:price] — mint on open.
bot.onText(/^\/(?:mintopen|mo)\s+([\s\S]+)/, guard(async (msg, match) => {
  const { chosen, priceSpec, rest } = pickWalletsAndPrice(match[1]);
  const target = await resolveTarget(parseTarget(rest));

  const parsedPrice = priceSpec ? parsePriceSpec(priceSpec, target.amount) : null;
  let maxPriceWei = parsedPrice ? parsedPrice.maxPriceWei : undefined;
  const isUnlimited = parsedPrice?.isUnlimited;
  let isAutoProtect = false;

  // Resolve the stage this wallet is actually eligible for. For OpenSea drops
  // this is the earliest eligible stage (GTD/presale before public); falls
  // back to the on-chain Seadrop window. Shown on the card so the user sees
  // which stage + price + time will be targeted, not "unknown".
  let openAt = null;
  let stageLabel = null;
  if (target.source === 'opensea' && target.slug) {
    try {
      const cookie = await getSessionCookies(chosen[0]);
      const win = await getEligibleOpenWindow(target.slug, chosen[0].address, cookie);
      if (win) {
        openAt = win.startTime;
        const kind = win.stageType === 'PUBLIC_SALE' ? 'public'
          : win.stageType === 'SIGNED_PRESALE' ? 'presale/GTD'
          : win.stageType === 'MERKLE_PRESALE' ? 'allowlist' : `stage ${win.stageIndex}`;
        const price = win.priceUnit ? `${win.priceUnit} ${win.symbol}` : 'FREE';
        stageLabel = `${kind} #${win.stageIndex} · ${price}`;
      }
    } catch { /* eligibility resolve failed → try on-chain below */ }
  }
  if (openAt == null) {
    try { openAt = await resolveOpenTime(target); } catch { /* not seadrop */ }
  }

  // If maxPrice wasn't explicitly provided and not unlimited, auto-lock initial expected price
  if (maxPriceWei === undefined && !isUnlimited) {
    try {
      const pInfo = await resolveTargetPrice(target, chosen[0]);
      if (pInfo && pInfo.priceWei != null) {
        maxPriceWei = pInfo.priceWei;
        isAutoProtect = true;
      }
    } catch { /* ignore */ }
  }

  const job = addJob({
    mode: 'open',
    whenUnix: openAt,
    contract: target.contract,
    chain: target.chain,
    amount: target.amount || 1,
    wallets: chosen.length,
    maxPriceWei: maxPriceWei ?? null,
    isUnlimited,
    status: 'watching',
    chatId: msg.chat.id,
    target,
  });

  const when = openAt ? fmtWIB(openAt) : '_belum diketahui — poll simulasi on-chain_';
  let protectText = '';
  if (isUnlimited) {
    protectText = '🛡 Proteksi harga: *nonaktif (unlimited)*';
  } else if (maxPriceWei != null) {
    const label = maxPriceWei === 0n ? 'FREE (0 ETH)' : `${ethers.formatEther(maxPriceWei)} ETH`;
    protectText = `🛡 Proteksi harga: max *${label}*${isAutoProtect ? ' _(auto-lock harga awal)_' : ''}`;
  } else {
    protectText = '🛡 Proteksi harga: _belum terdeteksi (gunakan max:<harga> untuk menetapkan batas)_';
  }

  // Same rule as /mintat: confirmation send must never throw and never gate
  // the mint — the job is persisted and streamMint starts regardless.
  await safeSend(msg.chat.id, [
    `👀 *Job #${job.id} — pantau buka*`,
    '━━━━━━━━━━━━━━━━━━━━',
    `📄 \`${target.contract}\``,
    `🔗 ${target.chain}  ·  🎯 × ${job.amount}  ·  👛 ${chosen.length} wallet`,
    ...(stageLabel ? [`🎟 ${stageLabel}`] : []),
    protectText,
    `⏰ ${when}`,
  ].join('\n'), { parse_mode: 'Markdown' });

  startMintJob(job, target, chosen, {
    isUnlimited,
    maxPriceWei,
    runner: (onEvent) => mintWhenOpen(target, chosen, onEvent, {
      signal: job.controller.signal,
      maxPriceWei: isUnlimited ? null : maxPriceWei,
    }),
  });
}));

bot.onText(/^\/jobs$/, guard(async (msg) => {
  const active = [...jobs.values()];
  if (!active.length) { await bot.sendMessage(msg.chat.id, '📭 tidak ada job'); return; }
  await bot.sendMessage(msg.chat.id, [`📋 *JOBS — ${active.length}*`, '━━━━━━━━━━━━━━━━━━━━', ...active.map(fmtJob)].join('\n'), { parse_mode: 'Markdown' });
}));

bot.onText(/^\/cancel\s+(\S+)/, guard(async (msg, match) => {
  const job = jobs.get(match[1].trim());
  if (!job) { await bot.sendMessage(msg.chat.id, `no job #${match[1]}`); return; }
  job.controller.abort();
  job.status = 'cancelled';
  jobs.delete(job.id);
  persistJobs();
  await bot.sendMessage(msg.chat.id, `🛑 cancelled job #${job.id}`);
}));

// Polling error handler with auto-recovery. Network blips (ETIMEDOUT, ENOTFOUND,
// EFATAL, socket hang up) can silently stop the poll loop; detect them and
// restart polling with backoff so an unstable connection self-heals.
// Retries until startPolling succeeds (3s → 10s → 30s → every 60s) — a single
// failed restart used to leave the bot deaf with only a log line.
const POLL_BACKOFFS_MS = [3000, 10000, 30000, 60000];
let pollRestarting = false;
bot.on('polling_error', async (e) => {
  const msg = e?.message || String(e);
  console.error('[poll]', msg);
  const transient = /ETIMEDOUT|ENOTFOUND|ECONNRESET|EAI_AGAIN|EFATAL|socket hang up|network|timeout|aggregate/i.test(msg);
  if (!transient || pollRestarting) return;
  pollRestarting = true;
  try {
    await bot.stopPolling().catch(() => {});
    let attempt = 0;
    for (;;) {
      const delay = POLL_BACKOFFS_MS[Math.min(attempt, POLL_BACKOFFS_MS.length - 1)];
      console.error(`[poll] restart attempt ${attempt + 1} in ${delay}ms…`);
      await sleep(delay);
      try {
        await bot.startPolling();
        console.error('[poll] polling restarted after transient error');
        return;
      } catch (err) {
        console.error('[poll] restart attempt failed:', err?.message);
        attempt += 1;
      }
    }
  } finally {
    pollRestarting = false;
  }
});

// Last-resort guard: an unexpected async error (e.g. a background sendMessage
// to a blocked user) must be logged, not crash the whole bot.
process.on('unhandledRejection', (e) => console.error('[unhandled]', e?.message || e));
process.on('uncaughtException', (e) => console.error('[uncaught]', e?.message || e));

console.log(`[BOT] up as ${wallet.address}`);
console.log(`[BOT] allowed users: ${ALLOWED.length ? ALLOWED.join(', ') : '(none — set ALLOWED_USER_IDS)'}`);

// Re-arm any scheduled jobs that survived a restart (persisted in jobs.json).
reloadJobs();

// Exported for tests (e.g. simulating a failed confirmation send).
export { bot, jobs, addJob, startPrefireJob, startMintJob, reloadJobs, persistJobs };
