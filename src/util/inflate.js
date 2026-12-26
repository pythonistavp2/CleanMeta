/**
 * Синхронный декодер DEFLATE (RFC 1951) и zlib-обёртки (RFC 1950).
 * Нужен для чтения сжатых записей ZIP (OOXML, ODF, ZIP) и текстовых чанков PNG.
 * Алгоритм — канонический (puff-подобный), без рекурсии и без глобального состояния.
 * @module util/inflate
 */

const MAX_BITS = 15;

const LEN_BASE = [
  3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31,
  35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258,
];
const LEN_EXTRA = [
  0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2,
  3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0,
];
const DIST_BASE = [
  1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193,
  257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577,
];
const DIST_EXTRA = [
  0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6,
  7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13,
];
const CODE_LENGTH_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

const INFLATE_ERROR = 'Повреждённые сжатые данные';

/**
 * Строит каноническую таблицу Хаффмана.
 * @param {Uint8Array|number[]} lengths — длины кодов по символам
 */
function buildHuffman(lengths) {
  const counts = new Int32Array(MAX_BITS + 1);
  for (let i = 0; i < lengths.length; i++) {
    const l = lengths[i];
    if (l > MAX_BITS) throw new Error(INFLATE_ERROR);
    if (l) counts[l]++;
  }
  const offsets = new Int32Array(MAX_BITS + 2);
  for (let len = 1; len <= MAX_BITS; len++) offsets[len + 1] = offsets[len] + counts[len];
  const symbols = new Uint16Array(lengths.length);
  const cursor = offsets.slice();
  for (let s = 0; s < lengths.length; s++) {
    const l = lengths[s];
    if (l) symbols[cursor[l]++] = s;
  }
  return { counts, symbols };
}

let FIXED_LIT = null;
let FIXED_DIST = null;

function fixedTables() {
  if (!FIXED_LIT) {
    const lit = new Uint8Array(288);
    lit.fill(8, 0, 144);
    lit.fill(9, 144, 256);
    lit.fill(7, 256, 280);
    lit.fill(8, 280, 288);
    FIXED_LIT = buildHuffman(lit);
    const dist = new Uint8Array(30).fill(5);
    FIXED_DIST = buildHuffman(dist);
  }
  return { lit: FIXED_LIT, dist: FIXED_DIST };
}

/**
 * Распаковка raw DEFLATE.
 * @param {Uint8Array} src
 * @param {number} [expectedSize] — подсказка для начального размера буфера
 * @returns {Uint8Array}
 */
export function inflateRaw(src, expectedSize = 0) {
  let out = new Uint8Array(Math.max(1024, Math.min(expectedSize || 0, 1 << 26)));
  let outLen = 0;

  const ensure = (n) => {
    if (outLen + n <= out.length) return;
    let cap = out.length;
    while (cap < outLen + n) cap *= 2;
    const nb = new Uint8Array(cap);
    nb.set(out.subarray(0, outLen));
    out = nb;
  };

  let pos = 0;
  let bitBuf = 0;
  let bitCnt = 0;

  const bits = (n) => {
    while (bitCnt < n) {
      if (pos >= src.length) throw new Error(INFLATE_ERROR);
      bitBuf |= src[pos++] << bitCnt;
      bitCnt += 8;
    }
    const v = bitBuf & ((1 << n) - 1);
    bitBuf >>>= n;
    bitCnt -= n;
    return v;
  };

  const decode = (h) => {
    let code = 0;
    let first = 0;
    let index = 0;
    for (let len = 1; len <= MAX_BITS; len++) {
      code |= bits(1);
      const count = h.counts[len];
      if (code - count < first) return h.symbols[index + (code - first)];
      index += count;
      first += count;
      first <<= 1;
      code <<= 1;
    }
    throw new Error(INFLATE_ERROR);
  };

  const inflateBlock = (lit, dist) => {
    for (;;) {
      const sym = decode(lit);
      if (sym < 256) {
        ensure(1);
        out[outLen++] = sym;
      } else if (sym === 256) {
        return;
      } else {
        const li = sym - 257;
        if (li >= LEN_BASE.length) throw new Error(INFLATE_ERROR);
        const length = LEN_BASE[li] + (LEN_EXTRA[li] ? bits(LEN_EXTRA[li]) : 0);
        const di = decode(dist);
        if (di >= DIST_BASE.length) throw new Error(INFLATE_ERROR);
        const distance = DIST_BASE[di] + (DIST_EXTRA[di] ? bits(DIST_EXTRA[di]) : 0);
        if (distance > outLen) throw new Error(INFLATE_ERROR);
        ensure(length);
        let from = outLen - distance;
        for (let i = 0; i < length; i++) out[outLen++] = out[from++];
      }
    }
  };

  let last = 0;
  do {
    last = bits(1);
    const type = bits(2);
    if (type === 0) {
      // Stored block: выровнять на байт
      bitBuf = 0;
      bitCnt = 0;
      if (pos + 4 > src.length) throw new Error(INFLATE_ERROR);
      const len = src[pos] | (src[pos + 1] << 8);
      const nlen = src[pos + 2] | (src[pos + 3] << 8);
      pos += 4;
      if ((len ^ 0xffff) !== nlen) throw new Error(INFLATE_ERROR);
      if (pos + len > src.length) throw new Error(INFLATE_ERROR);
      ensure(len);
      out.set(src.subarray(pos, pos + len), outLen);
      outLen += len;
      pos += len;
    } else if (type === 1) {
      const { lit, dist } = fixedTables();
      inflateBlock(lit, dist);
    } else if (type === 2) {
      const hlit = bits(5) + 257;
      const hdist = bits(5) + 1;
      const hclen = bits(4) + 4;
      if (hlit > 286 || hdist > 30) throw new Error(INFLATE_ERROR);
      const clLens = new Uint8Array(19);
      for (let i = 0; i < hclen; i++) clLens[CODE_LENGTH_ORDER[i]] = bits(3);
      const clTable = buildHuffman(clLens);
      const lengths = new Uint8Array(hlit + hdist);
      let i = 0;
      while (i < lengths.length) {
        const sym = decode(clTable);
        if (sym < 16) {
          lengths[i++] = sym;
        } else if (sym === 16) {
          if (i === 0) throw new Error(INFLATE_ERROR);
          const prev = lengths[i - 1];
          let repeat = 3 + bits(2);
          if (i + repeat > lengths.length) throw new Error(INFLATE_ERROR);
          while (repeat--) lengths[i++] = prev;
        } else if (sym === 17) {
          let repeat = 3 + bits(3);
          if (i + repeat > lengths.length) throw new Error(INFLATE_ERROR);
          while (repeat--) lengths[i++] = 0;
        } else if (sym === 18) {
          let repeat = 11 + bits(7);
          if (i + repeat > lengths.length) throw new Error(INFLATE_ERROR);
          while (repeat--) lengths[i++] = 0;
        } else {
          throw new Error(INFLATE_ERROR);
        }
      }
      const lit = buildHuffman(lengths.subarray(0, hlit));
      const dist = buildHuffman(lengths.subarray(hlit));
      inflateBlock(lit, dist);
    } else {
      throw new Error(INFLATE_ERROR);
    }
  } while (!last);

  return out.slice(0, outLen);
}

/**
 * Распаковка zlib-потока (RFC 1950): 2-байтный заголовок + raw DEFLATE + Adler-32.
 * @param {Uint8Array} src
 * @param {number} [expectedSize]
 * @returns {Uint8Array}
 */
export function zlibInflate(src, expectedSize = 0) {
  if (src.length < 2) throw new Error(INFLATE_ERROR);
  const cmf = src[0];
  const flg = src[1];
  if ((cmf & 0x0f) !== 8) throw new Error(INFLATE_ERROR);
  if (((cmf << 8) | flg) % 31 !== 0) throw new Error(INFLATE_ERROR);
  if (flg & 0x20) throw new Error('Сжатые данные используют предустановленный словарь — не поддерживается');
  return inflateRaw(src.subarray(2), expectedSize);
}

/** @returns {boolean} является ли поток zlib-потоком (по заголовку) */
export function looksLikeZlib(src) {
  if (src.length < 2) return false;
  const cmf = src[0];
  const flg = src[1];
  return (cmf & 0x0f) === 8 && ((cmf << 8) | flg) % 31 === 0;
}
