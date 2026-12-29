/* global TextEncoder */
// Job payload of the ckautomata-payment service. Plain ES module, no imports; browsers and Node >= 18.

const M64 = (1n << 64n) - 1n;

// ---- hex helpers ------------------------------------------------------------------------------

function hexToBytes(hex, what = "hex") {
  if (typeof hex !== "string" || !/^0x([0-9a-fA-F]{2})*$/.test(hex))
    throw new Error(`${what}: expected 0x-prefixed even-length hex`);
  const out = new Uint8Array((hex.length - 2) / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(2 + 2 * i, 4 + 2 * i), 16);
  return out;
}

function bytesToHex(b) {
  let s = "0x";
  for (const x of b) s += x.toString(16).padStart(2, "0");
  return s;
}

function hash32(hex, what) {
  const b = hexToBytes(hex, what);
  if (b.length !== 32) throw new Error(`${what}: expected 32 bytes`);
  return b;
}

function concat(parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

function u32(n) {
  if (!Number.isInteger(n) || n < 0 || n > 0xffffffff) throw new Error("u32 out of range");
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, n, true);
  return b;
}

/**
 * Payload of the `ckautomata-payment` service (see ../README.md). `jobOutPoint` is the CKAutomata Job Cell in the
 * transaction that created it; `campaignOutPoint` is set for a scheduled payment only. The locks are molecule `Script`s.
 */
export function ckautomataPaymentPayload({
  jobOutPoint,
  campaignOutPoint,
  cellDeps,
  recipientLock,
  ownerLock,
}) {
  const op = (o, what) => {
    if (!o) throw new Error(`${what}: missing`);
    return concat([hash32(o.txHash, `${what}.txHash`), u32(o.index)]);
  };
  if (!Array.isArray(cellDeps) || cellDeps.length < 1 || cellDeps.length > 8)
    throw new Error("cellDeps: expected 1..8");
  const dep = (d, i) => {
    const type = ["code", "depGroup"].indexOf(d.depType);
    if (type < 0) throw new Error(`cellDeps[${i}].depType: expected code or depGroup`);
    return concat([op(d.outPoint, `cellDeps[${i}]`), new Uint8Array([type])]);
  };
  const lock = (hex, what) => {
    const b = hexToBytes(hex, what);
    if (b.length < 53 || b.length > 1024)
      throw new Error(`${what}: expected a molecule Script of at most 1024 bytes`);
    return concat([u32(b.length), b]);
  };
  return bytesToHex(
    concat([
      new TextEncoder().encode("CKA1"),
      new Uint8Array([campaignOutPoint ? 1 : 2]),
      op(jobOutPoint, "jobOutPoint"),
      ...(campaignOutPoint ? [op(campaignOutPoint, "campaignOutPoint")] : []),
      new Uint8Array([cellDeps.length]),
      ...cellDeps.map(dep),
      lock(recipientLock, "recipientLock"),
      lock(ownerLock, "ownerLock"),
    ]),
  );
}

// ---- blake2b-256 (ckb-default-hash) -----------------------------------------------------------

const IV = [
  0x6a09e667f3bcc908n,
  0xbb67ae8584caa73bn,
  0x3c6ef372fe94f82bn,
  0xa54ff53a5f1d36f1n,
  0x510e527fade682d1n,
  0x9b05688c2b3e6c1fn,
  0x1f83d9abfb41bd6bn,
  0x5be0cd19137e2179n,
];
const SIGMA = [
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
  [14, 10, 4, 8, 9, 15, 13, 6, 1, 12, 0, 2, 11, 7, 5, 3],
  [11, 8, 12, 0, 5, 2, 15, 13, 10, 14, 3, 6, 7, 1, 9, 4],
  [7, 9, 3, 1, 13, 12, 11, 14, 2, 6, 5, 10, 4, 0, 15, 8],
  [9, 0, 5, 7, 2, 4, 10, 15, 14, 1, 11, 12, 6, 8, 3, 13],
  [2, 12, 6, 10, 0, 11, 8, 3, 4, 13, 7, 5, 15, 14, 1, 9],
  [12, 5, 1, 15, 14, 13, 4, 10, 0, 7, 6, 3, 9, 2, 8, 11],
  [13, 11, 7, 14, 12, 1, 3, 9, 5, 0, 15, 4, 8, 6, 2, 10],
  [6, 15, 14, 9, 11, 3, 0, 8, 12, 2, 13, 7, 1, 4, 10, 5],
  [10, 2, 8, 4, 7, 6, 1, 5, 15, 11, 9, 14, 3, 12, 13, 0],
];
const rotr = (x, n) => ((x >> n) | (x << (64n - n))) & M64;

function compress(h, block, t, last) {
  const dv = new DataView(block.buffer, block.byteOffset, 128);
  const m = Array.from({ length: 16 }, (_, i) => dv.getBigUint64(8 * i, true));
  const v = [...h, ...IV];
  v[12] ^= t & M64;
  v[13] ^= t >> 64n;
  if (last) v[14] ^= M64;
  const g = (a, b, c, d, x, y) => {
    v[a] = (v[a] + v[b] + x) & M64;
    v[d] = rotr(v[d] ^ v[a], 32n);
    v[c] = (v[c] + v[d]) & M64;
    v[b] = rotr(v[b] ^ v[c], 24n);
    v[a] = (v[a] + v[b] + y) & M64;
    v[d] = rotr(v[d] ^ v[a], 16n);
    v[c] = (v[c] + v[d]) & M64;
    v[b] = rotr(v[b] ^ v[c], 63n);
  };
  for (let r = 0; r < 12; r++) {
    const s = SIGMA[r % 10];
    g(0, 4, 8, 12, m[s[0]], m[s[1]]);
    g(1, 5, 9, 13, m[s[2]], m[s[3]]);
    g(2, 6, 10, 14, m[s[4]], m[s[5]]);
    g(3, 7, 11, 15, m[s[6]], m[s[7]]);
    g(0, 5, 10, 15, m[s[8]], m[s[9]]);
    g(1, 6, 11, 12, m[s[10]], m[s[11]]);
    g(2, 7, 8, 13, m[s[12]], m[s[13]]);
    g(3, 4, 9, 14, m[s[14]], m[s[15]]);
  }
  for (let i = 0; i < 8; i++) h[i] ^= v[i] ^ v[i + 8];
}

/** blake2b with 32-byte output and the CKB personalization "ckb-default-hash"; `data` is a Uint8Array. */
export function blake2b256(data) {
  const person = new TextEncoder().encode("ckb-default-hash");
  const pdv = new DataView(person.buffer);
  const h = [...IV];
  h[0] ^= 0x01010020n;
  h[6] ^= pdv.getBigUint64(0, true);
  h[7] ^= pdv.getBigUint64(8, true);
  let off = 0;
  while (data.length - off > 128) {
    compress(h, data.subarray(off, off + 128), BigInt(off + 128), false);
    off += 128;
  }
  const last = new Uint8Array(128);
  last.set(data.subarray(off));
  compress(h, last, BigInt(data.length), true);
  const out = new Uint8Array(32);
  const odv = new DataView(out.buffer);
  for (let i = 0; i < 4; i++) odv.setBigUint64(8 * i, h[i], true);
  return out;
}
