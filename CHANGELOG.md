# Changelog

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
