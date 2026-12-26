/**
 * Байтовые хелперы для ядра CleanMeta.
 * Только чистые функции, без глобального состояния и без DOM.
 * @module util/bytes
 */

/** Ошибка «неожиданный конец данных» — единый текст для пользователя. */
export const TRUNCATED_MESSAGE = 'Файл повреждён или обрезан: неожиданный конец данных';

/**
 * Проверяет, что диапазон [offset, offset+length) внутри массива.
 * @param {Uint8Array} b
 * @param {number} offset
 * @param {number} length
 */
export function assertRange(b, offset, length = 1) {
  if (!(b instanceof Uint8Array)) throw new TypeError('Ожидался Uint8Array');
  if (!Number.isInteger(offset) || offset < 0 || offset + length > b.length) {
    throw new RangeError(TRUNCATED_MESSAGE);
  }
}

/** @param {Uint8Array} b @param {number} o */
export function u8(b, o) {
  assertRange(b, o, 1);
  return b[o];
}

/** @param {Uint8Array} b @param {number} o */
export function u16be(b, o) {
  assertRange(b, o, 2);
  return ((b[o] << 8) | b[o + 1]) >>> 0;
}

/** @param {Uint8Array} b @param {number} o */
export function u16le(b, o) {
  assertRange(b, o, 2);
  return (b[o] | (b[o + 1] << 8)) >>> 0;
}

/** @param {Uint8Array} b @param {number} o */
export function u32be(b, o) {
  assertRange(b, o, 4);
  return (((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0);
}

/** @param {Uint8Array} b @param {number} o */
export function u32le(b, o) {
  assertRange(b, o, 4);
  return (((b[o + 3] << 24) | (b[o + 2] << 16) | (b[o + 1] << 8) | b[o]) >>> 0);
}

/**
 * 64-битное беззнаковое BE как Number (безопасно до 2^53).
 * @param {Uint8Array} b @param {number} o
 */
export function u64be(b, o) {
  assertRange(b, o, 8);
  return u32be(b, o) * 0x100000000 + u32be(b, o + 4);
}

/**
 * 64-битное беззнаковое LE как Number (безопасно до 2^53).
 * @param {Uint8Array} b @param {number} o
 */
export function u64le(b, o) {
  assertRange(b, o, 8);
  return u32le(b, o + 4) * 0x100000000 + u32le(b, o);
}

/** @param {Uint8Array} b @param {number} o @param {number} v */
export function w16be(b, o, v) {
  b[o] = (v >>> 8) & 0xff;
  b[o + 1] = v & 0xff;
}

/** @param {Uint8Array} b @param {number} o @param {number} v */
export function w16le(b, o, v) {
  b[o] = v & 0xff;
  b[o + 1] = (v >>> 8) & 0xff;
}

/** @param {Uint8Array} b @param {number} o @param {number} v */
export function w32be(b, o, v) {
  b[o] = (v >>> 24) & 0xff;
  b[o + 1] = (v >>> 16) & 0xff;
  b[o + 2] = (v >>> 8) & 0xff;
  b[o + 3] = v & 0xff;
}

/** @param {Uint8Array} b @param {number} o @param {number} v */
export function w32le(b, o, v) {
  b[o] = v & 0xff;
  b[o + 1] = (v >>> 8) & 0xff;
  b[o + 2] = (v >>> 16) & 0xff;
  b[o + 3] = (v >>> 24) & 0xff;
}

// ---------------------------------------------------------------------------
// CRC32 (IEEE 802.3, полином 0xEDB88320) — для ZIP, PNG, OGG
// ---------------------------------------------------------------------------

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c >>> 0;
  }
  return t;
})();

/**
 * CRC32 по диапазону байтов.
 * @param {Uint8Array} bytes
 * @param {number} [start]
 * @param {number} [end]
 * @param {number} [seed] — предыдущее значение (для продолжения)
 * @returns {number} беззнаковое 32-битное
 */
export function crc32(bytes, start = 0, end = bytes.length, seed = 0) {
  let c = (seed ^ 0xffffffff) >>> 0;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

// ---------------------------------------------------------------------------
// Текст: UTF-8 / Latin-1
// ---------------------------------------------------------------------------

const UTF8_ENCODER = new TextEncoder();
const UTF8_DECODER = new TextDecoder('utf-8', { fatal: false });

/**
 * Кодирует строку в UTF-8.
 * @param {string} text
 * @returns {Uint8Array}
 */
export function utf8Encode(text) {
  return UTF8_ENCODER.encode(String(text));
}

/**
 * Декодирует UTF-8.
 * @param {Uint8Array} bytes
 * @param {number} [start]
 * @param {number} [end]
 * @returns {string}
 */
export function utf8Decode(bytes, start = 0, end = bytes.length) {
  return UTF8_DECODER.decode(bytes.subarray(start, end));
}

/**
 * Декодирует байты как Latin-1 (побайтово, без перекодировки).
 * @param {Uint8Array} bytes
 * @param {number} [start]
 * @param {number} [end]
 * @returns {string}
 */
export function latin1Decode(bytes, start = 0, end = bytes.length) {
  const from = Math.max(0, Math.min(start, bytes.length));
  const to = Math.max(from, Math.min(end, bytes.length));
  let out = '';
  const CHUNK = 0x4000;
  for (let i = from; i < to; i += CHUNK) {
    const stop = Math.min(i + CHUNK, to);
    let part = '';
    for (let j = i; j < stop; j++) part += String.fromCharCode(bytes[j]);
    out += part;
  }
  return out;
}

/**
 * Латиница-1 → байты (для служебных строк в форматах).
 * @param {string} text
 * @returns {Uint8Array}
 */
export function latin1Encode(text) {
  const s = String(text);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i) & 0xff;
  return out;
}

/**
 * Толерантное декодирование «почти UTF-8»: если байты — валидный UTF-8, вернуть
 * строку, иначе — Latin-1.
 * @param {Uint8Array} bytes
 * @param {number} [start]
 * @param {number} [end]
 */
export function smartDecode(bytes, start = 0, end = bytes.length) {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(start, end));
  } catch {
    return latin1Decode(bytes, start, end);
  }
}

/**
 * Шестнадцатеричная строка (нижний регистр). Для отчётов и отладки.
 * @param {Uint8Array} bytes
 * @param {number} [max] — ограничение числа байт
 * @returns {string}
 */
export function toHex(bytes, max = bytes.length) {
  const n = Math.min(bytes.length, max);
  let out = '';
  for (let i = 0; i < n; i++) out += bytes[i].toString(16).padStart(2, '0');
  return out;
}

/**
 * Сравнение диапазона с сигнатурой (массив байт или строка Latin-1).
 * @param {Uint8Array} bytes
 * @param {number} offset
 * @param {number[]|Uint8Array|string} signature
 * @returns {boolean}
 */
export function matchesAt(bytes, offset, signature) {
  if (offset < 0 || offset > bytes.length) return false;
  if (typeof signature === 'string') {
    if (offset + signature.length > bytes.length) return false;
    for (let i = 0; i < signature.length; i++) {
      if (bytes[offset + i] !== (signature.charCodeAt(i) & 0xff)) return false;
    }
    return true;
  }
  if (offset + signature.length > bytes.length) return false;
  for (let i = 0; i < signature.length; i++) if (bytes[offset + i] !== signature[i]) return false;
  return true;
}

/**
 * Поиск подстроки в массиве байтов (Boyer–Moore–Horspool для длинных игл).
 * @param {Uint8Array} hay
 * @param {Uint8Array|number[]|string} needle
 * @param {number} [from]
 * @returns {number} индекс или -1
 */
export function indexOfBytes(hay, needle, from = 0) {
  const pat = typeof needle === 'string' ? latin1Encode(needle) : (needle instanceof Uint8Array ? needle : Uint8Array.from(needle));
  const n = pat.length;
  if (n === 0) return from >= 0 && from <= hay.length ? from : -1;
  const start = Math.max(0, from);
  if (start + n > hay.length) return -1;
  if (n === 1) {
    const first = pat[0];
    for (let i = start; i < hay.length; i++) if (hay[i] === first) return i;
    return -1;
  }
  // Таблица сдвигов
  const shift = new Uint32Array(256).fill(n);
  for (let i = 0; i < n - 1; i++) shift[pat[i]] = n - 1 - i;
  let i = start;
  const last = n - 1;
  while (i + n <= hay.length) {
    const c = hay[i + last];
    if (c === pat[last]) {
      let k = last - 1;
      while (k >= 0 && hay[i + k] === pat[k]) k--;
      if (k < 0) return i;
    }
    i += shift[c] || 1;
  }
  return -1;
}

/**
 * Поиск подстроки с конца.
 * @param {Uint8Array} hay
 * @param {Uint8Array|number[]|string} needle
 * @param {number} [fromEnd] — с какого индекса (включительно) искать назад
 * @returns {number}
 */
export function lastIndexOfBytes(hay, needle, fromEnd = hay.length) {
  const pat = typeof needle === 'string' ? latin1Encode(needle) : (needle instanceof Uint8Array ? needle : Uint8Array.from(needle));
  const n = pat.length;
  if (n === 0) return Math.min(fromEnd, hay.length);
  const start = Math.min(fromEnd, hay.length) - n;
  for (let i = start; i >= 0; i--) {
    let k = 0;
    while (k < n && hay[i + k] === pat[k]) k++;
    if (k === n) return i;
  }
  return -1;
}

/**
 * Склейка нескольких массивов за O(сумма длин).
 * @param {Array<Uint8Array>} parts
 * @returns {Uint8Array}
 */
export function concatBytes(parts) {
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let pos = 0;
  for (const p of parts) {
    out.set(p, pos);
    pos += p.length;
  }
  return out;
}

/**
 * Копия диапазона.
 * @param {Uint8Array} bytes
 * @param {number} start
 * @param {number} [end]
 * @returns {Uint8Array}
 */
export function sliceBytes(bytes, start, end = bytes.length) {
  const s = Math.max(0, Math.min(start, bytes.length));
  const e = Math.max(s, Math.min(end, bytes.length));
  return bytes.slice(s, e);
}

/**
 * Копия массива (гарантированно новый буфер).
 * @param {Uint8Array} bytes
 * @returns {Uint8Array}
 */
export function copyBytes(bytes) {
  return bytes.slice();
}

/**
 * Заполняет диапазон одним значением (без выхода за границы).
 * @param {Uint8Array} bytes
 * @param {number} start
 * @param {number} end
 * @param {number} value
 */
export function fillRange(bytes, start, end, value = 0) {
  const s = Math.max(0, Math.min(start, bytes.length));
  const e = Math.max(s, Math.min(end, bytes.length));
  if (e > s) bytes.fill(value, s, e);
}

/**
 * Сборщик байтов без квадратичных склеек.
 */
export class ChunkBuilder {
  constructor() {
    /** @type {Uint8Array[]} */
    this.parts = [];
    this.length = 0;
  }

  /**
   * @param {Uint8Array|number[]} chunk
   * @returns {this}
   */
  push(chunk) {
    if (!chunk || chunk.length === 0) return this;
    const part = chunk instanceof Uint8Array ? chunk : Uint8Array.from(chunk);
    this.parts.push(part);
    this.length += part.length;
    return this;
  }

  /** @returns {Uint8Array} */
  toBytes() {
    return concatBytes(this.parts);
  }
}

/**
 * Последовательный читатель с проверкой границ.
 * Бросает RangeError(TRUNCATED_MESSAGE) при выходе за пределы.
 */
export class ByteReader {
  /** @param {Uint8Array} bytes @param {number} [pos] */
  constructor(bytes, pos = 0) {
    this.bytes = bytes;
    this.pos = pos;
    this.le = false;
  }

  get remaining() {
    return this.bytes.length - this.pos;
  }

  /** @param {number} [n] */
  ensure(n = 1) {
    assertRange(this.bytes, this.pos, n);
    return this;
  }

  skip(n) {
    this.ensure(n);
    this.pos += n;
    return this;
  }

  seek(pos) {
    if (pos < 0 || pos > this.bytes.length) throw new RangeError(TRUNCATED_MESSAGE);
    this.pos = pos;
    return this;
  }

  u8() {
    this.ensure(1);
    return this.bytes[this.pos++];
  }

  u16() {
    this.ensure(2);
    const v = this.le ? u16le(this.bytes, this.pos) : u16be(this.bytes, this.pos);
    this.pos += 2;
    return v;
  }

  u32() {
    this.ensure(4);
    const v = this.le ? u32le(this.bytes, this.pos) : u32be(this.bytes, this.pos);
    this.pos += 4;
    return v;
  }

  u64() {
    this.ensure(8);
    const v = this.le ? u64le(this.bytes, this.pos) : u64be(this.bytes, this.pos);
    this.pos += 8;
    return v;
  }

  /** @param {number} n */
  bytesOf(n) {
    this.ensure(n);
    const out = this.bytes.subarray(this.pos, this.pos + n);
    this.pos += n;
    return out;
  }

  /** @param {number} n */
  ascii(n) {
    this.ensure(n);
    const s = latin1Decode(this.bytes, this.pos, this.pos + n);
    this.pos += n;
    return s;
  }

  fourcc() {
    return this.ascii(4);
  }
}

/**
 * Форматирует число с плавающей точкой для показа (без хвостовых нулей).
 * @param {number} value
 * @param {number} [digits]
 */
export function formatNumber(value, digits = 4) {
  if (!Number.isFinite(value)) return '';
  return String(Number(value.toFixed(digits)));
}
