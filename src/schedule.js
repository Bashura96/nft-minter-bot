import { ethers } from 'ethers';
import { fmtWIB } from './time.js';
import { getProvider } from './chains.js';
import { mintOne } from './mint.js';
import { detectSeadrop, getPublicDrop } from './seadrop.js';
import { getSessionCookies } from './opensea-auth.js';
import { getEligibleOpenWindow } from './opensea-drop.js';
import { resolveTargetPrice, assertPriceProtection } from './price.js';
import { prepareMany, fireManyBumped } from './prefire.js';
import { prepareVariantMany } from './presign.js';
import { isEarlyFetchTarget, runEarlyFetchRace, EARLY_FETCH_LEAD_MS } from './earlyfetch.js';
import { loadGasConfig } from './gas.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Pre-warm OpenSea SIWE sessions for all wallets so login never sits in the
// mint critical path. Tokens are valid for hours; warming during the wait
// phase means the mint moment only pays for tx-build + send. Best-effort:
// a failed warm-up is retried lazily by mintOne at mint time.
async function prewarmOpensea(target, wallets, onEvent) {
  if (target.source !== 'opensea' || !target.slug) return;
  const list = Array.isArray(wallets) ? wallets : [wallets];
  await Promise.all(list.map(async (w) => {
    try {
      await getSessionCookies(w);
      onEvent({ stage: 'allowlist', eligible: true, wallet: w.address, reason: 'opensea session pre-warmed' });
    } catch (e) {
      onEvent({ stage: 'allowlist', eligible: false, wallet: w.address, reason: `pre-warm gagal: ${e.message}` });
    }
  }));
}

// Strip prefire-CLI style flags / quotes a user may paste into Telegram, e.g.
//   --at "2026-11-29T04:00"  →  2026-11-29T04:00
//   --when 'in 5m'           →  in 5m
export function cleanTimeSpec(spec) {
  let s = String(spec).trim();
  s = s.replace(/^(?:--at|--when|--time)(?:=|\s+)/i, '').trim();
  // Strip surrounding quotes (single/double/backtick), possibly repeated.
  s = s.replace(/^['"`]+|['"`]+$/g, '').trim();
  return s;
}

// Parse a "when" spec into an absolute unix seconds timestamp.
// Accepts: unix seconds (10 digits), unix ms (13 digits), ISO 8601,
// relative "in 30s|5m|2h|1d" / "30s" / "5m", or "HH:MM" (next occurrence, WIB).
// A naive ISO datetime (no Z / offset) is interpreted as WIB (UTC+7) — the
// bot's users schedule in WIB, and the VM clock is UTC, so a bare
// Date.parse would silently shift the job 7 hours late.
export function parseWhen(spec, nowMs = Date.now()) {
  const s = cleanTimeSpec(spec).toLowerCase();

  // relative: optional leading "in "
  let m = s.match(/^(?:in\s+)?(\d+)\s*(s|sec|secs|m|min|mins|h|hr|hrs|d|day|days)$/);
  if (m) {
    const n = Number(m[1]);
    const unit = m[2][0];
    const mult = { s: 1, m: 60, h: 3600, d: 86400 }[unit];
    return Math.floor(nowMs / 1000) + n * mult;
  }

  // unix ms
  if (/^\d{13}$/.test(s)) return Math.floor(Number(s) / 1000);
  // unix seconds
  if (/^\d{10}$/.test(s)) return Number(s);

  // HH:MM — interpreted as WIB (UTC+7), next occurrence.
  m = s.match(/^(\d{1,2}):(\d{2})$/);
  if (m) {
    const WIB = 7 * 3600 * 1000;
    // Shift into WIB wall-clock, set the hh:mm there, shift back to UTC.
    const d = new Date(nowMs + WIB);
    d.setUTCHours(Number(m[1]), Number(m[2]), 0, 0);
    let t = Math.floor((d.getTime() - WIB) / 1000);
    if (t * 1000 <= nowMs) t += 86400; // already passed today → tomorrow
    return t;
  }

  // ISO / Date-parseable. A naive "YYYY-MM-DDTHH:MM[:SS]" or date-only
  // "YYYY-MM-DD" (no timezone designator) means WIB — pin it to +07:00
  // instead of letting Date.parse read it as UTC/local time.
  const naive = s.match(/^(\d{4}-\d{2}-\d{2})(?:[t ](\d{1,2}:\d{2}(?::\d{2})?))?$/);
  if (naive) {
    const withTz = naive[2] ? `${naive[1]}T${naive[2]}+07:00` : `${naive[1]}T00:00:00+07:00`;
    const parsed = Date.parse(withTz);
    if (!Number.isNaN(parsed)) return Math.floor(parsed / 1000);
  }

  const parsed = Date.parse(spec);
  if (!Number.isNaN(parsed)) return Math.floor(parsed / 1000);

  throw new Error(`cannot parse time: "${spec}"`);
}

// Resolve the on-chain launch window for a Seadrop target. Returns
// { startTime, endTime } unix seconds (endTime 0 → open-ended), or null if the
// target isn't a configured Seadrop.
export async function resolveOpenWindow(target) {
  const provider = getProvider(target.chain);
  const sd = await detectSeadrop(target.contract, provider);
  if (!sd.version) return null;
  const drop = await getPublicDrop(sd.seadrop, target.contract, provider);
  if (!(drop.startTime > 0)) return null;
  return { startTime: drop.startTime, endTime: drop.endTime > 0 ? drop.endTime : 0 };
}

// Back-compat: just the open time (used for display). null when unknown.
export async function resolveOpenTime(target) {
  const win = await resolveOpenWindow(target);
  return win ? win.startTime : null;
}

// Mint at (or just after) an absolute unix timestamp. Delegates the full
// precise wait + hot-path landing to mintWhenOpen (startAtUnix), so waiting
// never competes with the poll watch-window. `wallets` may be one or an array.
export async function mintAt(target, wallets, whenUnix, onEvent = () => {}, opts = {}) {
  const waitMs = Math.max(0, whenUnix * 1000 - Date.now());
  onEvent({ stage: 'scheduled', when: whenUnix, waitMs, wib: fmtWIB(whenUnix) });
  return mintWhenOpen(target, wallets, onEvent, { ...opts, startAtUnix: whenUnix });
}

// Tunables adopted from osnm-z:
//   HOT_LEAD_MS   — wake precisely this long before open, then busy-sleep to the
//                   exact second (osnm-z CALLDATA_HOT_LEAD_MS = 2000).
//   REFRESH_MS    — while waiting far out, re-probe the on-chain window this
//                   often so a shifted start time is picked up (StageChanged).
const HOT_LEAD_MS = 2000;
const REFRESH_MS = 30_000;
// v2.4.0 merge: prepare (force-mode pre-sign, parallel) this long before
// open, then busy-sleep in 5ms steps (adopted from the Grok patch) and fire
// broadcast-only. NO reprepare near open — repreparing at T-450ms pushed
// broadcast past open in the Grok version.
export const PREPARE_LEAD_MS = 45_000;
export const BUSY_SLEEP_MS = 5;

// Sleep until an absolute ms timestamp; final stretch in BUSY_SLEEP_MS
// steps so fire lands within ~5ms of open instead of a poll interval late.
export async function busySleepUntil(targetMs, signal) {
  for (;;) {
    if (signal?.aborted) throw new Error('schedule cancelled');
    const remainingMs = targetMs - Date.now();
    if (remainingMs <= 0) return;
    await sleep(remainingMs > HOT_LEAD_MS ? remainingMs - HOT_LEAD_MS : Math.min(remainingMs, BUSY_SLEEP_MS));
  }
}

const CLOSED_RE = /not active|belum aktif|notactive|not started|notstarted|notenabled|not enabled|invalidmerkleproof|invalid merkle|simulation revert|execution reverted|mint not|before start|too early/i;
const FATAL_RE = /insufficient funds|invalid private key|unknown chain|no recognized mint|proteksi harga|price exceeded|melebihi batas proteksi/i;

// Poll until the mint is actually open, then send from every wallet. For
// Seadrop, spins from `startAtUnix` (or the resolved startTime). For generic
// mints, just polls the simulation. `wallets` may be one wallet or an array.
// `opts` can include `maxPriceWei` to protect against price changes.
export async function mintWhenOpen(target, wallets, onEvent = () => {}, opts = {}) {
  const list = Array.isArray(wallets) ? wallets : [wallets];

  const pollMs = opts.pollMs ?? 150; // small fallback poll (Grok patch)
  const timeoutMs = opts.timeoutMs ?? 10 * 60 * 1000; // 10 min watch window (polling phase only)
  // Injectable for tests; defaults to the real engine. Prod behavior unchanged.
  const attemptMint = opts.mintOne ?? mintOne;
  // attemptMany dibangun dari attemptMint (bukan mintMany mentah) supaya
  // injeksi mintOne di test berlaku dan error per wallet selalu tertangkap
  // (mintMany 1 wallet melempar, yang bisa membatalkan fallback race).
  const attemptMany = opts.mintMany ?? (async (t, ws, ev, o) => Promise.all(ws.map(async (w) => {
    const tag = (e) => ev({ ...e, wallet: w.address });
    try { return await attemptMint(t, w, tag, o); }
    catch (e) {
      const error = e.shortMessage || e.message;
      tag({ stage: 'wallet_error', error });
      return { wallet: w.address, status: 'error', error };
    }
  })));

  // Resolve the launch window. Prefer an explicit start (scheduled /ma). For
  // OpenSea drops, resolve the earliest stage THIS wallet is eligible for
  // (GTD/presale usually opens earlier and cheaper than public) via an
  // authenticated session — not the public stage. Falls back to the on-chain
  // Seadrop window for non-OpenSea / when eligibility can't be resolved.
  let openAt = opts.startAtUnix ?? null;
  let endAt = opts.endAtUnix ?? 0;
  let eligibleStage = null;

  // Resolve price protection: explicit maxPriceWei or auto-lock to initial detected price.
  let maxPriceWei = opts.maxPriceWei;
  if (maxPriceWei === undefined) {
    try {
      const pInfo = await resolveTargetPrice(target, list[0]);
      if (pInfo && pInfo.priceWei != null) {
        maxPriceWei = pInfo.priceWei;
        onEvent({
          stage: 'price_protect',
          maxPriceWei,
          maxPriceEth: pInfo.priceEth,
          auto: true,
          source: pInfo.source,
        });
      }
    } catch { /* if price can't be resolved, maxPriceWei remains undefined */ }
  } else if (maxPriceWei != null) {
    onEvent({
      stage: 'price_protect',
      maxPriceWei,
      maxPriceEth: ethers.formatEther(maxPriceWei),
      auto: false,
    });
  }

  if (openAt == null && target.source === 'opensea' && target.slug) {
    try {
      const cookie = await getSessionCookies(list[0]);
      const win = await getEligibleOpenWindow(target.slug, list[0].address, cookie);
      if (win) {
        eligibleStage = win;
        openAt = win.startTime;
        endAt = win.endTime;
        const label = win.stageType === 'PUBLIC_SALE' ? 'public'
          : win.stageType === 'SIGNED_PRESALE' ? 'presale/GTD'
          : win.stageType === 'MERKLE_PRESALE' ? 'allowlist' : `stage ${win.stageIndex}`;
        const priceTxt = win.priceUnit ? `${win.priceUnit} ${win.symbol}` : 'FREE';
        onEvent({ stage: 'eligible_stage', stageIndex: win.stageIndex, stageType: win.stageType, label, price: priceTxt, openAt: win.startTime, wib: fmtWIB(win.startTime) });
      }
    } catch { /* eligibility resolve failed → fall through to on-chain */ }
  }
  if (openAt == null) {
    try {
      const win = await resolveOpenWindow(target);
      if (win) { openAt = win.startTime; endAt = win.endTime; }
    } catch { openAt = null; }
  }

  const nowSec = () => Math.floor(Date.now() / 1000);
  if (openAt != null && endAt > 0 && nowSec() >= endAt) {
    throw new Error(`stage sudah berakhir (tutup ${fmtWIB(endAt)}) — tidak ada yang bisa di-mint`);
  }

  // Two-phase wait (osnm-z pattern):
  //  1. Coarse loop far from open — re-probe the on-chain window each REFRESH_MS
  //     so a shifted start time is picked up; abort if the drop ended meanwhile.
  //  2. Hot path — once within HOT_LEAD_MS of open, busy-sleep to the exact
  //     second so the tx is submitted on the first live block, not a poll later.
  // Prefire path: known-unprefirable sources (scatter, OpenSea OS2) skip
  // straight to fetch-at-open polling; everything else pre-signs.
  const prefireEnabled = opts.prefire !== false
    && target.source !== 'scatter'
    && !(target.source === 'opensea' && target.slug);
  // v2.5.0 early-fetch: scatter/OS2 signed stage — polling signature dari
  // T-10m, pre-sign begitu server menerbitkan tx, broadcast-only saat open.
  // Gagal early-fetch (signature baru terbit saat open) → fallback polling
  // mintOne lama, tidak lebih buruk dari v2.4.0.
  const earlyFetchEnabled = opts.earlyFetch !== false && isEarlyFetchTarget(target);
  const prepareLeadMs = opts.prepareLeadMs ?? PREPARE_LEAD_MS;
  const earlyLeadMs = opts.earlyLeadMs ?? EARLY_FETCH_LEAD_MS;
  const wakeLeadMs = prefireEnabled
    ? Math.max(HOT_LEAD_MS, prepareLeadMs)
    : earlyFetchEnabled
      ? Math.max(HOT_LEAD_MS, earlyLeadMs)
      : HOT_LEAD_MS;

  if (openAt != null) {
    while (true) {
      if (opts.signal?.aborted) throw new Error('schedule cancelled');
      const remainingMs = openAt * 1000 - Date.now();
      if (remainingMs <= wakeLeadMs) break;

      const chunk = Math.min(remainingMs - wakeLeadMs, REFRESH_MS);
      onEvent({ stage: 'waiting_open', openAt, wib: fmtWIB(openAt) });
      await sleep(chunk);

      // Re-probe the SAME source the window came from, so an OpenSea
      // eligibility-anchored target never falls back to the on-chain PUBLIC
      // window (that would silently jump the wait from GTD to public open).
      // A creator can move the start; follow it. Best-effort — keep the old
      // openAt if the probe fails transiently.
      if (opts.startAtUnix == null) {
        try {
          if (eligibleStage) {
            const cookie = await getSessionCookies(list[0]);
            const win = await getEligibleOpenWindow(target.slug, list[0].address, cookie);
            if (win) {
              if (win.endTime > 0 && nowSec() >= win.endTime) {
                throw new Error(`stage sudah berakhir (tutup ${fmtWIB(win.endTime)}) — tidak ada yang bisa di-mint`);
              }
              if (maxPriceWei != null && win.priceUnit != null) {
                const curWei = ethers.parseEther(String(win.priceUnit)) * BigInt(target.amount || 1);
                assertPriceProtection({ actualPriceWei: curWei, maxPriceWei, context: 'stage update' });
              }
              eligibleStage = win;
              openAt = win.startTime; endAt = win.endTime;
            }
          } else {
            const win = await resolveOpenWindow(target);
            if (win) {
              if (win.endTime > 0 && nowSec() >= win.endTime) {
                throw new Error(`stage sudah berakhir (tutup ${fmtWIB(win.endTime)}) — tidak ada yang bisa di-mint`);
              }
              openAt = win.startTime; endAt = win.endTime;
            }
            if (maxPriceWei != null) {
              try {
                const provider = getProvider(target.chain);
                const sd = await detectSeadrop(target.contract, provider);
                if (sd.version) {
                  const drop = await getPublicDrop(sd.seadrop, target.contract, provider);
                  if (drop.mintPrice != null) {
                    const curWei = drop.mintPrice * BigInt(target.amount || 1);
                    assertPriceProtection({ actualPriceWei: curWei, maxPriceWei, context: 'drop update' });
                  }
                }
              } catch (e) {
                if (/proteksi harga/i.test(e.message)) throw e;
              }
            }
          }
        } catch (e) {
          if (/sudah berakhir|proteksi harga/i.test(e.message)) throw e;
        }
      }
    }

    // Warm OpenSea sessions before the hot path so login is off the critical
    // path and tokens are fresh at open. No-op for non-OpenSea targets.
    await prewarmOpensea(target, list, onEvent);

    // v2.6.0: early-fetch race (scatter/OS2). Pipeline per wallet
    // independen: hedged polling signature (auth-first 1 RTT/poll) →
    // sign dari precompute → broadcast+bump begitu open/signature terbit.
    // Wallet lambat tidak menahan wallet ready (v2.5.0 Promise.all barrier
    // adalah penyebab kalah talktomyhandnft). Fallback mintOne HANYA untuk
    // wallet yang gagal sebelum broadcast (phase 'prepare'); yang sudah
    // broadcast (phase 'fire') tidak pernah di-fallback (risiko dobel).
    if (earlyFetchEnabled && openAt * 1000 > Date.now() - (opts.earlyGraceMs ?? 20_000)) {
      const raceFn = opts.runEarlyFetchRace ?? runEarlyFetchRace;
      onEvent({ stage: 'early_preparing', wallets: list.length, leadMs: openAt * 1000 - Date.now() });
      const raced = await raceFn(target, list, onEvent, {
        maxPriceWei, cfg: opts.cfg, openAtMs: openAt * 1000, signal: opts.signal,
      });
      const fallbackIdx = raced
        .map((r, i) => (r.status === 'error' && r.phase === 'prepare' ? i : -1))
        .filter((i) => i >= 0);
      if (fallbackIdx.length === 0) return raced;
      if (fallbackIdx.length === list.length) {
        onEvent({ stage: 'early_fallback', reason: raced[0]?.error || 'early-fetch gagal semua wallet' });
      }
      const fallback = await attemptMany(target, fallbackIdx.map((i) => list[i]), onEvent, { ...opts, maxPriceWei });
      fallbackIdx.forEach((idx, k) => { raced[idx] = fallback[k]; });
      return raced;
    }

    // v2.4.0: pre-sign in parallel (force mode when stage not open yet,
    // fee variants when PRESIGN_VARIANTS on), then fire broadcast-only at
    // open via multi-RPC + bump. Prepare failure BEFORE any broadcast is
    // the only fallback trigger — once firing starts there is no mintOne
    // fallback (double-mint risk).
    if (prefireEnabled && openAt * 1000 > Date.now()) {
      const prepareFn = opts.prepareMany
        ?? ((opts.presignVariants ?? loadGasConfig().presignVariants) ? prepareVariantMany : prepareMany);
      const fireFn = opts.fireManyBumped ?? fireManyBumped;
      onEvent({ stage: 'preparing', wallets: list.length, leadMs: openAt * 1000 - Date.now() });
      const prepared = await prepareFn(target, list, onEvent, { maxPriceWei, cfg: opts.cfg });
      const ready = prepared.filter((p) => p.status !== 'error');
      if (ready.length > 0) {
        onEvent({ stage: 'prefire_ready', ready: ready.length, failed: prepared.length - ready.length });
        await busySleepUntil(openAt * 1000, opts.signal);
        onEvent({ stage: 'broadcasting', count: ready.length });
        return fireFn(prepared, list, onEvent, { cfg: opts.cfg });
      }
      onEvent({ stage: 'prefire_fallback', reason: prepared[0]?.error || 'prepare gagal semua wallet' });
    }

    // Hot path: busy-sleep precisely to the open second.
    await busySleepUntil(openAt * 1000, opts.signal);
  } else {
    // No known open time (generic contract): warm now, poll the simulation.
    await prewarmOpensea(target, list, onEvent);
  }

  // Start the poll watch-window AFTER the wait, so the full timeout covers the
  // polling phase — never consumed by waiting for open.
  const deadline = Date.now() + timeoutMs;
  onEvent({ stage: 'polling', pollMs });

  let attempts = 0;
  let lastErr = 'unknown';
  const mintOpts = { ...opts, maxPriceWei };
  while (Date.now() < deadline) {
    if (opts.signal?.aborted) throw new Error('schedule cancelled');
    attempts += 1;
    try {
      // Probe openness with the first wallet. A fatal (non-timing) error
      // aborts; a closed-style revert means keep polling; success means open
      // → fan out to the remaining wallets.
      const first = await attemptMint(target, list[0], onEvent, mintOpts);
      if (list.length === 1) return [first];
      const rest = await attemptMany(target, list.slice(1), onEvent, mintOpts);
      return [first, ...rest];
    } catch (e) {
      lastErr = e.shortMessage || e.message;
      if (FATAL_RE.test(lastErr) && !CLOSED_RE.test(lastErr)) throw e;
      if (attempts % 10 === 0) onEvent({ stage: 'still_closed', attempts, lastErr });
      await sleep(pollMs);
    }
  }
  throw new Error(`watch window elapsed (${attempts} attempts). last: ${lastErr}`);
}
