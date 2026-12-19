import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseWhen, cleanTimeSpec, busySleepUntil, mintWhenOpen } from '../src/schedule.js';

test('parseWhen: naive ISO dipin WIB +07:00', () => {
  assert.equal(parseWhen('2026-12-18T04:00'), Math.floor(Date.parse('2026-12-18T04:00+07:00') / 1000));
});

test('cleanTimeSpec: strip flag + quotes', () => {
  assert.equal(cleanTimeSpec('--at "2026-11-29T04:00"'), '2026-11-29T04:00');
});

test('busySleepUntil: mendarat dekat target, abort dihormati', async () => {
  const t0 = Date.now();
  await busySleepUntil(t0 + 120);
  const dt = Date.now() - t0;
  assert.ok(dt >= 115 && dt < 200, `dt=${dt}`);
  const ac = new AbortController(); ac.abort();
  await assert.rejects(() => busySleepUntil(Date.now() + 1000, ac.signal), /cancelled/);
});

const target = { contract: '0x0000000000000000000000000000000000000001', chain: 'ethereum', amount: 1 };
const wallets = [{ address: '0x0000000000000000000000000000000000000002' }];

test('mintWhenOpen v2.4: prepare paralel sebelum open, fire tepat open, tanpa mintOne/reprepare', async () => {
  const openAt = Math.floor(Date.now() / 1000) + 2;
  let prepareCalls = 0; let prepareAt = 0; let fireAt = 0; let mintOneCalls = 0;
  const results = await mintWhenOpen(target, wallets, () => {}, {
    startAtUnix: openAt, maxPriceWei: 0n, prepareLeadMs: 1500,
    prepareMany: async () => { prepareCalls++; prepareAt = Date.now(); return [{ wallet: wallets[0].address, hash: '0xabc' }]; },
    fireManyBumped: async (prepared) => { fireAt = Date.now(); return prepared.map((p) => ({ ...p, status: 'success' })); },
    mintOne: async () => { mintOneCalls++; throw new Error('should not be called'); },
  });
  assert.equal(prepareCalls, 1);
  assert.ok(prepareAt < openAt * 1000, 'prepare sebelum open');
  assert.ok(fireAt >= openAt * 1000 && fireAt - openAt * 1000 < 250, `fire delay ${fireAt - openAt * 1000}ms`);
  assert.equal(mintOneCalls, 0);
  assert.equal(results[0].status, 'success');
});

test('mintWhenOpen v2.4: prepare gagal semua (unprefirable) -> fallback poll mintOne', async () => {
  const openAt = Math.floor(Date.now() / 1000) + 1;
  let mintOneCalls = 0;
  const results = await mintWhenOpen(target, wallets, () => {}, {
    startAtUnix: openAt, maxPriceWei: 0n, prepareLeadMs: 800, pollMs: 10,
    prepareMany: async () => [{ wallet: wallets[0].address, status: 'error', error: 'signed only', unprefirable: true }],
    fireManyBumped: async () => { throw new Error('should not fire'); },
    mintOne: async () => { mintOneCalls++; return { status: 'success' }; },
  });
  assert.equal(mintOneCalls, 1);
  assert.equal(results[0].status, 'success');
});

test('mintWhenOpen v2.4: scatter skip prefire, langsung poll', async () => {
  const openAt = Math.floor(Date.now() / 1000) + 1;
  let prepareCalls = 0;
  const results = await mintWhenOpen({ ...target, source: 'scatter' }, wallets, () => {}, {
    startAtUnix: openAt, maxPriceWei: 0n, pollMs: 10, earlyFetch: false,
    prepareMany: async () => { prepareCalls++; return []; },
    mintOne: async () => ({ status: 'success' }),
  });
  assert.equal(prepareCalls, 0);
  assert.equal(results[0].status, 'success');
});
