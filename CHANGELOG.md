# Changelog

## v2.6.0 — 20 Dec 2026 (race latensi signed/OS2)
- Post-mortem talktomyhandnft 04:00 WIB: OpenSea tidak menerbitkan
  signature sebelum stage aktif (MinterNotEligibleForActiveDropStageError
  sampai deadline), jadi pre-sign sebelum buka mustahil untuk drop ini —
  yang dilombakan adalah latensi setelah stage aktif. v2.5.0 membuangnya
  di: 2 RTT/poll (unauth gagal → auth), poll sekuensial + sleep, barrier
  Promise.all antar wallet, 4 RTT RPC setelah signature sebelum sign.
- earlyfetch.js: auth-first (cookie SIWE sekali, 1 RTT/poll); hedged
  polling (poll baru tiap 150ms di jendela panas tanpa menunggu RTT,
  sukses pertama menang, sisanya abort, cap EARLY_MAX_INFLIGHT=6, backoff
  429); nonce/gas/saldo precompute + refresh selama polling, jendela panas
  sign lokal tanpa simulasi/RPC; runEarlyFetchRace fire-as-ready per
  wallet (wallet lambat tidak menahan yang ready); priority race x5
  (RACE_PRIORITY_MULTIPLIER, cap fee tetap); pre-warm koneksi GraphQL+RPC.
- opensea-drop.js: AbortSignal ke GraphQL, sampel offset jam server
  (header Date) untuk koreksi fire time kalau jam HP meleset >2s,
  warmOpenseaConnection().
- schedule.js: jalur OS2/scatter memakai race; fallback mintOne hanya
  untuk wallet yang gagal sebelum broadcast (phase prepare), tidak pernah
  setelah broadcast (anti dobel). Grace polling open+20s.
- Batas jujur: signature tetap baru terbit saat stage aktif; latensi lokal
  dipangkas dari ~2 RTT+interval+4 RPC+barrier menjadi ~1 RTT hedged +
  sign + broadcast multi-RPC. Jarak HP→API dan RPC publik tetap kalah
  dari bot premium server+RPC private; isi RPC_URLS untuk broadcast
  paralel ke beberapa endpoint.
- Tests: 69/69 (8 baru race/hedged/auth-first/offset).

## v2.5.0 — 20 Dec 2026 (early-fetch signed payload)
- earlyfetch.js (baru): stage signed/scatter/OS2 tidak lagi fetch signature
  saat buka. Polling API OpenSea/Scatter mulai T-10m per wallet paralel
  (interval 5s → 1s → 250ms mendekati open), sign begitu server menerbitkan
  tx (force gas kalau stage belum aktif), broadcast-only saat open via
  fireManyBumped. Scatter ERC20 approve exact-need dilakukan lebih awal.
  Proteksi harga + cek saldo tetap berlaku sebelum sign.
- schedule.js: wake T-10m untuk target early-fetch; wallet yang
  signature-nya tidak terbit sampai open+30s fallback ke mintOne lama
  (tidak menahan wallet yang sudah ready).
- bot.js: pesan job signed/scatter/OS2 diperbarui.
- Tests: 61/61 (10 baru earlyfetch/schedule).

## v2.4.0 — 17 Dec 2026 (merge Grok patch, corrected)
- schedule.js: mintWhenOpen now pre-signs in parallel at T-45s via
  prefire.prepareMany / presign.prepareVariantMany (force mode
  allowInactive+forceGas), busy-sleeps in 5ms steps to open, then fires
  broadcast-only via fireManyBumped (multi-RPC + bump). No reprepare.
  Prepare failure before broadcast falls back to fetch-at-open polling
  (pollMs 400 -> 150); once firing starts there is no fallback
  (double-mint guard). Scatter / OpenSea OS2 skip prefire.
- mint.js: scatter ERC20 approve is exact-need, no longer MaxUint256.
- presign.js: prepareVariantMany preserves the unprefirable flag.
- Kept from v2.3.1: gas.js cap + 3x priority, signedStage, WIB pinning,
  OpenSea prewarm, window re-probe, price protection, receipt checks.
- Tests: 51/51 (6 new schedule tests).
