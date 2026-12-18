# Changelog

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
