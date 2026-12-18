// test/live-dry-run.mjs — live READY check for /prefire (NO broadcast).
//
// Usage: node test/live-dry-run.mjs
//
// Uses a RANDOM dummy wallet (no real key, no funds) against the REAL
// Robinhood mainnet RPC. It runs the full prepare path — SeaDrop detection,
// public-drop build, price protection, live simulation, fee data, nonce,
// SIGN — and reports READY (mode, hash prefix, nonce, gas) for each case.
// Nothing is broadcast; the process exits right after prepare.
//
// One deliberate fake: the dummy wallet holds 0 ETH, so the real balance
// check would always fail before signing. getBalance is overridden on the
// provider instance to return 1 ETH (clearly logged) so the LIVE build /
// simulate / fee / sign path can be verified. Everything else is live.
import { ethers } from 'ethers';
import { getProvider } from '../src/chains.js';
import { prepareMint } from '../src/prefire.js';

const CASES = [
  { name: 'MaruTales public', contract: '0xda820b7f5c8dceae35b522174c552ad068f341e6' },
  { name: 'Frenzz public', contract: '0x38f150e5f3bffb3b67b9bc10d215af0ae159250d' },
];

const wallet = ethers.Wallet.createRandom();
console.log(`dummy wallet: ${wallet.address} (random key, no funds, never broadcast)`);
console.log('note: getBalance faked to 1 ETH so the live prepare path can run; all other reads are live RPC\n');

const provider = getProvider('robinhood');
provider.getBalance = async () => ethers.parseEther('1');

let ok = 0;
for (const c of CASES) {
  const target = { source: 'direct', contract: c.contract, chain: 'robinhood', amount: 1 };
  try {
    const prepared = await prepareMint(target, wallet, (ev) => {
      if (ev.stage === 'force') console.log(`  [${c.name}] force mode: ${ev.reason}`);
      if (ev.stage === 'allowlist') console.log(`  [${c.name}] allowlist: eligible=${ev.eligible} ${ev.reason || ''}`);
    }, { provider, maxPriceWei: 0n });
    const tx = ethers.Transaction.from(prepared.rawTx);
    const sigOk = tx.from === wallet.address;
    console.log(`READY ${c.name}: mode=${prepared.mode} hash=${prepared.hash.slice(0, 14)}… nonce=${prepared.nonce} gas=${prepared.gasLimit} to=${prepared.to} sigRecovers=${sigOk}`);
    if (!sigOk) throw new Error('signature does not recover to the dummy wallet');
    ok++;
  } catch (e) {
    console.log(`FAIL ${c.name}: ${e.message}`);
  }
}
console.log(`\nlive dry run: ${ok}/${CASES.length} READY (no broadcast, nothing fired)`);
process.exit(ok === CASES.length ? 0 : 1);
