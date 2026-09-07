/**
 * Randomness on top of Web Crypto so the same code runs in Node (>=19) and Cloudflare Workers.
 */
const webcrypto = globalThis.crypto;

/** Uniform integer in [0, max). */
function randomInt(max) {
  if (!(max > 0)) throw new RangeError('max must be > 0');
  if (max === 1) return 0;
  const buf = new Uint32Array(1);
  const limit = Math.floor(0x100000000 / max) * max; // rejection sampling: no modulo bias
  let x;
  do { webcrypto.getRandomValues(buf); x = buf[0]; } while (x >= limit);
  return x % max;
}

function randomHex(bytes) {
  const b = new Uint8Array(bytes);
  webcrypto.getRandomValues(b);
  return Array.from(b, x => x.toString(16).padStart(2, '0')).join('');
}

module.exports = { randomInt, randomHex };
