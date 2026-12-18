// resolve.js — resolve an OpenSea slug or Scatter slug into contract + chain
import { chainSlug } from './parse.js';
import { chainKeyFromId, getProvider, RPCS } from './chains.js';
import { getScatterCollection } from './scatter.js';

// Probe every supported chain's RPC for bytecode at `contract`.
// Returns the single chain where code exists. Throws when the contract is
// deployed on none of the chains (bad address / wrong network) or on more
// than one (ambiguous — the user must name the chain explicitly).
// Each probe is bounded so one dead RPC can't stall the whole detection.
export async function detectChainForContract(contract, timeoutMs = 5000) {
  const chains = Object.keys(RPCS);
  const probe = async (chain) => {
    try {
      const code = await Promise.race([
        getProvider(chain).getCode(contract),
        new Promise((_, reject) => setTimeout(() => reject(new Error('rpc timeout')), timeoutMs)),
      ]);
      return { chain, hasCode: typeof code === 'string' && code !== '0x' && code.length > 2 };
    } catch {
      return { chain, hasCode: false };
    }
  };
  // Probe in small batches: firing all 13 RPCs at once trips request
  // timeouts on throttled/flaky egress (verified live), while sequential
  // probing is needlessly slow. Batches of 3 complete in ~11s.
  const found = [];
  for (let i = 0; i < chains.length; i += 3) {
    const batch = await Promise.all(chains.slice(i, i + 3).map(probe));
    found.push(...batch.filter((r) => r.hasCode).map((r) => r.chain));
  }
  if (found.length === 1) return found[0];
  if (found.length === 0) {
    throw new Error(
      `kontrak ${contract} tidak ditemukan di chain mana pun (cek alamatnya) — atau tambahkan chain, mis. \`robinhood\``,
    );
  }
  throw new Error(
    `kontrak ${contract} ada di beberapa chain (${found.join(', ')}) — tambahkan chain, mis. \`${found[0]}\``,
  );
}

// Resolve an OpenSea collection slug → { contract, chain }.
// Order: (1) OpenSea API v2 WITHOUT a key (the public collections endpoint
// answers keyless), (2) same endpoint WITH OPENSEA_KEY if set, (3) HTML
// scrape of the collection page as a last resort. The old code only tried
// the API when a key was set, so without OPENSEA_KEY every slug fell through
// to a scrape that finds nothing in current OpenSea pages.
export async function resolveOpenseaSlug(slug) {
  const key = process.env.OPENSEA_KEY;
  const attempts = [
    { headers: {} },
    ...(key ? [{ headers: { 'x-api-key': key } }] : []),
  ];
  for (const { headers } of attempts) {
    try {
      const r = await fetch(`https://api.opensea.io/api/v2/collections/${slug}`, { headers });
      if (r.ok) {
        const j = await r.json();
        const c = j?.contracts?.[0];
        if (c?.address && !/^0x0+$/.test(c.address)) {
          return { contract: c.address, chain: chainSlug(c.chain) };
        }
      }
    } catch { /* transient fetch failure → try the next source */ }
  }

  // Fallback: scrape the public collection page for the embedded contracts array.
  try {
    const html = await (await fetch(`https://opensea.io/collection/${slug}`, {
      headers: { 'User-Agent': 'Mozilla/5.0' },
    })).text();

    const block = html.match(/"contracts":\[[^\]]{0,500}\]/);
    if (block) {
      const addr = block[0].match(/0x[a-fA-F0-9]{40}/);
      const chainM = block[0].match(/"chain":"([\w-]+)"/);
      if (addr && !/^0x0+$/.test(addr[0])) {
        return { contract: addr[0], chain: chainSlug(chainM?.[1] || 'ethereum') };
      }
    }
  } catch { /* scrape failure → fall through to the error below */ }

  throw new Error(
    `could not resolve contract for slug "${slug}" (contract may not be deployed yet) — paste the 0x… contract address directly instead, e.g. \`/mint 0x… robinhood\``,
  );
}

// Normalize a parsed target into { contract, chain, amount, tokenId? }.
export async function resolveTarget(target) {
  if (target.source === 'opensea_slug') {
    const { contract, chain } = await resolveOpenseaSlug(target.slug);
    // Keep the slug: OpenSea Drops (OS2) mint via GraphQL keyed by slug.
    return { ...target, source: 'opensea', slug: target.slug, contract, chain };
  }
  if (target.source === 'scatter') {
    const col = await getScatterCollection(target.slug);
    if (!col) throw new Error(`scatter collection "${target.slug}" not found (check the slug)`);
    const chain = chainKeyFromId(col.chainId);
    if (!chain) throw new Error(`scatter collection on unsupported chainId ${col.chainId}`);
    return { ...target, contract: col.address, chain, scatter: col };
  }
  if (target.source === 'manifold') {
    throw new Error('manifold claims require the claim contract; paste the 0x… contract instead');
  }
  if (target.source === 'direct' && !target.chainExplicit) {
    // No chain was given for a bare 0x contract. NEVER silently default to
    // ethereum — a job scheduled on the wrong chain would fire there and burn
    // gas (or worse). Auto-detect from on-chain bytecode instead.
    const chain = await detectChainForContract(target.contract);
    return { ...target, chain };
  }
  return target;
}
