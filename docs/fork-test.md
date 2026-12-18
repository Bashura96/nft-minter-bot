# Uji fork (Anvil) — pre-sign + gas + bump tanpa mainnet

Tujuan: jalankan jalur prepare → sign → broadcast → bump melawan fork
lokal chain Robinhood, tanpa mengirim tx ke mainnet dan tanpa membakar gas
beneran. Tidak ada dependency baru — Anvil hanya dipakai sebagai RPC
lokal; semua kode bot tetap yang di repo ini.

## 1. Install Foundry (sekali saja)

```bash
curl -L https://foundry.paradigm.xyz | bash
foundryup
anvil --version   # harus mencetak versi anvil
```

## 2. Jalankan fork Robinhood di latar belakang

```bash
# Terminal 1 — fork dari mainnet Robinhood, blok terbaru:
anvil --fork-url https://rpc.mainnet.chain.robinhood.com --port 8545
# Biarkan jalan. Anvil mencetak 10 akun test dengan 10000 ETH masing-masing
# (akun #0: 0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266).
```

## 3. Arahkan bot ke fork

Di shell tempat bot/test dijalankan (bukan di terminal Anvil):

```bash
export RPC_ROBINHOOD=http://127.0.0.1:8545
# Opsional, untuk menguji jalur multi-RPC + bump:
export RPC_URLS=http://127.0.0.1:8545
export PRESIGN_VARIANTS=1
export MAX_BUMP_ATTEMPTS=3
export BUMP_PCT=15
```

`getProvider('robinhood')` dan `getBroadcastProviders` membaca
`RPC_ROBINHOOD` / `RPC_URLS` dari env, jadi tidak ada kode yang diubah.

## 4. Jalankan live dry-run melawan fork

```bash
node test/live-dry-run.mjs
```

Skrip ini memakai wallet dummy acak (tanpa dana), menjalankan jalur
prepare lengkap — deteksi SeaDrop, build, simulasi, fee, nonce, SIGN —
lalu berhenti SEBELUM broadcast. Yang dicek di output:

- `READY` per kasus, mode `normal` / `force`, hash prefix, nonce, gas.
- Fee yang tercetak harus mengikuti rumus `src/gas.js`
  (maxFee = baseFee × 2.5 + priority × 3).

## 5. Uji broadcast + bump di fork (manual, sekali jalan)

1. Siapkan satu wallet fork dengan dana: import private key akun test
   Anvil #0 (`0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f3ff80`)
   ke `.env` SEMENTARA (jangan pernah pakai key ini di mainnet).
2. Jalankan bot (`node src/index.js` atau `npm start`), lalu dari Telegram:
   `/prefire <waktu 2 menit lagi> | <kontrak SeaDrop public di fork>`
   dengan `PRESIGN_VARIANTS=1`.
3. Di terminal Anvil, amati tx masuk. Untuk menguji bump: jalankan
   `cast rpc anvil_setIntervalMining 0` (matikan auto-mining) sebelum
   fire, lalu nyalakan lagi setelah 2 blok — bot harus me-bump fee
   (+15%, nonce sama) dan broadcast ulang.
4. Untuk menguji revert: pilih kontrak yang stage-nya belum buka dan
   kirim tanpa force — bot harus berhenti di `tx revert` dan TIDAK bump.

## 6. Bersihkan

- Matikan Anvil (`Ctrl+C` di terminal 1).
- Hapus key test dari `.env` — JANGAN biarkan key Anvil di file env.
- `unset RPC_ROBINHOOD RPC_URLS PRESIGN_VARIANTS` (atau tutup shell).

## Catatan

- Fork Anvil adalah snapshot mainnet pada blok fork — stage yang sudah
  tutup di mainnet tetap tutup di fork. Pilih kontrak yang stage-nya
  masih buka, atau pakai mode force (stage belum buka) untuk menguji
  jalur sign + broadcast.
- Unit test (`npm test`) tetap jadi gerbang utama — fork test ini hanya
  validasi end-to-end manual, bukan pengganti unit test.
- Tidak ada script `npm run test:fork` — Anvil belum tentu terinstall di
  semua mesin; langkah di atas sengaja manual supaya tidak ada perintah
  yang gagal diam-diam saat Anvil tidak ada.
