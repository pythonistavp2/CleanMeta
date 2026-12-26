/**
 * PDF: синхронное удаление метаданных с полной перезаписью файла.
 *
 * Что делает `clean`:
 *  - вырезает объект /Info (Author, Creator, Producer, Title, Subject, Keywords, даты…);
 *  - вырезает XMP-потоки (/Type /Metadata) и ссылки /Metadata из каталога и страниц;
 *  - распаковывает объектные потоки (ObjStm) и пишет объекты обычными;
 *  - выбрасывает потоковые xref и пишет классическую таблицу xref + новый trailer
 *    (без /Info, /Prev, /XRefStm и /ID);
 *  - содержимое страниц (потоки контента, шрифты, изображения) копируется байт-в-байт.
 * Зашифрованные PDF не изменяются: `clean` возвращает `{ status: 'skipped' }`,
 * `index.js` превращает это в статус `skipped`.
 *
 * Ядро синхронное (ТЗ §4), поэтому здесь свой парсер/писатель, а не pdf-lib
 * (pdf-lib используется в тестах для независимой проверки результата).
 * @module formats/pdf
 */

import {
  indexOfBytes, lastIndexOfBytes, latin1Decode, latin1Encode, utf8Encode, concatBytes,
  ChunkBuilder, w32be, w16be,
} from '../util/bytes.js';
import { field, finalizeFields } from '../util/field.js';
import { zlibInflate } from '../util/inflate.js';
import { parseXmpFields } from './xmp.js';

const NOT_PDF = 'Файл повреждён или это не PDF';
const WS = new Set([0x00, 0x09, 0x0a, 0x0c, 0x0d, 0x20]);
const DELIM = new Set([0x28, 0x29, 0x3c, 0x3e, 0x5b, 0x5d, 0x7b, 0x7d, 0x2f, 0x25]);

/** Информационные ключи /Info: ключ → [kind, название, риск]. */
const INFO_FIELDS = {
  Author: ['author', 'Автор', 'high'],
  Creator: ['software', 'Программа-создатель', 'medium'],
  Producer: ['software', 'Программа (Producer)', 'medium'],
  Title: ['title', 'Заголовок', 'medium'],
  Subject: ['description', 'Тема', 'medium'],
  Keywords: ['keyword', 'Ключевые слова', 'medium'],
  CreationDate: ['date', 'Дата создания', 'medium'],
  ModDate: ['date', 'Дата изменения', 'medium'],
  Trapped: ['other', 'Trapped', 'low'],
  Company: ['author', 'Организация', 'high'],
  SourceModified: ['date', 'Дата изменения исходника', 'low'],
};

// ---------------------------------------------------------------------------
// Лексер/парсер PDF-значений
// ---------------------------------------------------------------------------

/** @param {Uint8Array} b @param {number} p @param {number} end */
export function skipWs(b, p, end = b.length) {
  while (p < end) {
    const c = b[p];
    if (c === 0x25) {
      while (p < end && b[p] !== 0x0a && b[p] !== 0x0d) p++;
    } else if (WS.has(c)) {
      p++;
    } else {
      break;
    }
  }
  return p;
}

/** @param {Uint8Array} b @param {number} p */
function isRegular(b, p) {
  return !WS.has(b[p]) && !DELIM.has(b[p]);
}

/**
 * Читает «обычный» токен.
 * @param {Uint8Array} b
 * @param {number} p
 * @param {number} end
 */
function readToken(b, p, end) {
  const start = p;
  while (p < end && isRegular(b, p)) p++;
  return { text: latin1Decode(b, start, p), start, end: p };
}

/** @param {Uint8Array} b @param {number} p @param {number} end */
function parseLiteralString(b, p, end) {
  let depth = 0;
  let q = p;
  while (q < end) {
    const c = b[q];
    if (c === 0x5c) { q += 2; continue; } // '\'
    if (c === 0x28) depth++;
    else if (c === 0x29) {
      depth--;
      if (depth === 0) return { type: 'string', start: p, end: q + 1 };
    }
    q++;
  }
  return { type: 'string', start: p, end: Math.min(q, end) };
}

/** @param {Uint8Array} b @param {number} p @param {number} end */
function parseHexString(b, p, end) {
  let q = p + 1;
  while (q < end && b[q] !== 0x3e) q++;
  return { type: 'hex', start: p, end: Math.min(q + 1, end) };
}

/** @param {Uint8Array} b @param {number} p @param {number} end */
function parseName(b, p, end) {
  let q = p + 1;
  let value = '';
  while (q < end && isRegular(b, q)) {
    if (b[q] === 0x23 && q + 2 < end && isHex(b[q + 1]) && isHex(b[q + 2])) {
      value += String.fromCharCode(parseInt(latin1Decode(b, q + 1, q + 3), 16));
      q += 3;
    } else {
      value += String.fromCharCode(b[q]);
      q++;
    }
  }
  return { type: 'name', value, start: p, end: q };
}

/** @param {number} c */
function isHex(c) {
  return (c >= 0x30 && c <= 0x39) || (c >= 0x41 && c <= 0x46) || (c >= 0x61 && c <= 0x66);
}

/**
 * Значение PDF (словарь, массив, строка, имя, число, ссылка, ключевое слово).
 * @param {Uint8Array} b
 * @param {number} p
 * @param {number} end
 * @param {number} [depth]
 */
export function parseValue(b, p, end, depth = 0) {
  p = skipWs(b, p, end);
  if (p >= end) return { type: 'eof', start: p, end: p };
  if (depth > 64) return { type: 'keyword', value: '', start: p, end: p };
  const c = b[p];
  if (c === 0x3c && b[p + 1] === 0x3c) return parseDict(b, p, end, depth);
  if (c === 0x3c) return parseHexString(b, p, end);
  if (c === 0x5b) return parseArray(b, p, end, depth);
  if (c === 0x28) return parseLiteralString(b, p, end);
  if (c === 0x2f) return parseName(b, p, end);

  const tok = readToken(b, p, end);
  const t = tok.text;
  if (/^[+-]?\d+$/.test(t)) {
    // Возможно, это ссылка «N G R»
    const p2 = skipWs(b, tok.end, end);
    const tok2 = readToken(b, p2, end);
    if (/^\d+$/.test(tok2.text)) {
      const p3 = skipWs(b, tok2.end, end);
      if (b[p3] === 0x52 && (p3 + 1 >= end || !isRegular(b, p3 + 1))) {
        return { type: 'ref', num: parseInt(t, 10), gen: parseInt(tok2.text, 10), start: p, end: p3 + 1 };
      }
    }
    return { type: 'number', value: parseInt(t, 10), start: p, end: tok.end };
  }
  if (/^[+-]?(\d+\.\d*|\.\d+)$/.test(t)) {
    return { type: 'number', value: parseFloat(t), start: p, end: tok.end };
  }
  if (t === 'true' || t === 'false') return { type: 'bool', value: t === 'true', start: p, end: tok.end };
  if (t === 'null') return { type: 'null', start: p, end: tok.end };
  return { type: 'keyword', value: t, start: p, end: tok.end };
}

/** @param {Uint8Array} b @param {number} p @param {number} end @param {number} depth */
function parseArray(b, p, end, depth) {
  const items = [];
  let q = p + 1;
  for (;;) {
    q = skipWs(b, q, end);
    if (q >= end) break;
    if (b[q] === 0x5d) { q++; break; }
    const v = parseValue(b, q, end, depth + 1);
    if (v.type === 'eof') break;
    if (v.end <= q) { q++; continue; }
    items.push(v);
    q = v.end;
  }
  return { type: 'array', items, start: p, end: q };
}

/** @param {Uint8Array} b @param {number} p @param {number} end @param {number} depth */
function parseDict(b, p, end, depth) {
  /** @type {Array<object>} */
  const entries = [];
  const map = new Map();
  let q = p + 2;
  for (;;) {
    q = skipWs(b, q, end);
    if (q >= end) break;
    if (b[q] === 0x3e && b[q + 1] === 0x3e) { q += 2; break; }
    if (b[q] !== 0x2f) {
      // мусор в словаре — пропускаем токен
      const v = parseValue(b, q, end, depth + 1);
      if (v.end <= q) { q++; continue; }
      q = v.end;
      continue;
    }
    const key = parseName(b, q, end);
    const vStart = key.end;
    const value = parseValue(b, vStart, end, depth + 1);
    if (value.end <= vStart) { q = key.end; continue; }
    entries.push({ key: key.value, keyStart: key.start, valueStart: value.start, valueEnd: value.end, value });
    map.set(key.value, { key: key.value, keyStart: key.start, valueStart: value.start, valueEnd: value.end, value });
    q = value.end;
  }
  return { type: 'dict', entries, map, start: p, end: q };
}

// ---------------------------------------------------------------------------
// Декодирование строк и потоков
// ---------------------------------------------------------------------------

/**
 * Строка PDF (литерал или hex) → строка.
 * @param {Uint8Array} b
 * @param {object} node
 */
export function decodePdfString(b, node) {
  if (!node) return '';
  let raw = null;
  if (node.type === 'string') {
    const out = [];
    let p = node.start + 1;
    const end = node.end - 1;
    while (p < end) {
      const c = b[p];
      if (c === 0x5c) {
        p++;
        if (p >= end) break;
        const e = b[p];
        if (e === 0x6e) { out.push(0x0a); p++; }
        else if (e === 0x72) { out.push(0x0d); p++; }
        else if (e === 0x74) { out.push(0x09); p++; }
        else if (e === 0x62) { out.push(0x08); p++; }
        else if (e === 0x66) { out.push(0x0c); p++; }
        else if (e === 0x0a) { p++; }
        else if (e === 0x0d) { p++; if (b[p] === 0x0a) p++; }
        else if (e >= 0x30 && e <= 0x37) {
          let oct = '';
          while (oct.length < 3 && p < end && b[p] >= 0x30 && b[p] <= 0x37) oct += String.fromCharCode(b[p++]);
          out.push(parseInt(oct, 8) & 0xff);
        } else { out.push(e); p++; }
      } else {
        out.push(c);
        p++;
      }
    }
    raw = Uint8Array.from(out);
  } else if (node.type === 'hex') {
    let hex = '';
    for (let p = node.start + 1; p < node.end - 1 && p < b.length; p++) {
      if (isHex(b[p])) hex += String.fromCharCode(b[p]);
    }
    if (hex.length % 2 === 1) hex += '0';
    const out = new Uint8Array(hex.length / 2);
    for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.substr(i * 2, 2), 16);
    raw = out;
  } else {
    return '';
  }
  if (raw.length >= 2 && raw[0] === 0xfe && raw[1] === 0xff) {
    try {
      return new TextDecoder('utf-16be', { fatal: false }).decode(raw.subarray(2)).replace(/\u0000+$/g, '');
    } catch {
      return '';
    }
  }
  if (raw.length >= 3 && raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf) {
    return new TextDecoder('utf-8', { fatal: false }).decode(raw.subarray(3)).replace(/\u0000+$/g, '');
  }
  return latin1Decode(raw, 0, raw.length).replace(/\u0000+$/g, '');
}

/**
 * Дата PDF `D:YYYYMMDDHHmmSS+OH'mm'` → `YYYY-MM-DD HH:mm:SS`.
 * @param {string} s
 */
export function formatPdfDate(s) {
  const m = /^D?:?(\d{4})(\d{2})?(\d{2})?(\d{2})?(\d{2})?(\d{2})?/.exec(String(s).trim());
  if (!m) return String(s).trim();
  const [, y, mo, d, h, mi, se] = m;
  let out = y;
  if (mo) out += `-${mo}`;
  if (d) out += `-${d}`;
  if (h) out += ` ${h}:${mi || '00'}`;
  if (se) out += `:${se}`;
  const tz = /([+-Z])(\d{2})?'?(\d{2})?'?/.exec(String(s).slice(m[0].length));
  if (tz && tz[1] && tz[1] !== 'Z') out += ` (UTC${tz[1]}${tz[2] || '00'}:${tz[3] || '00'})`;
  return out;
}

/**
 * Применяет PNG-предиктор (DecodeParms /Predictor 10–15).
 * @param {Uint8Array} data
 * @param {object} params — {predictor, colors, bpc, columns}
 */
function pngPredicter(data, params) {
  const predictor = params.predictor || 1;
  if (predictor < 10) return data;
  const colors = params.colors || 1;
  const bpc = params.bpc || 8;
  const columns = params.columns || 1;
  const bpp = Math.max(1, Math.ceil((colors * bpc) / 8));
  const rowLen = Math.ceil((columns * colors * bpc) / 8);
  const rows = Math.floor(data.length / (rowLen + 1));
  const out = new Uint8Array(rows * rowLen);
  let prev = new Uint8Array(rowLen);
  let p = 0;
  for (let r = 0; r < rows; r++) {
    const filter = data[p++];
    const row = new Uint8Array(rowLen);
    for (let i = 0; i < rowLen; i++) {
      const raw = data[p + i];
      const left = i >= bpp ? row[i - bpp] : 0;
      const up = prev[i];
      const upLeft = i >= bpp ? prev[i - bpp] : 0;
      let val;
      switch (filter) {
        case 1: val = raw + left; break;
        case 2: val = raw + up; break;
        case 3: val = raw + ((left + up) >> 1); break;
        case 4: {
          const pa = Math.abs(up - upLeft);
          const pb = Math.abs(left - upLeft);
          const pc = Math.abs(left + up - 2 * upLeft);
          const pred = (pa <= pb && pa <= pc) ? left : (pb <= pc ? up : upLeft);
          val = raw + pred;
          break;
        }
        default: val = raw;
      }
      row[i] = val & 0xff;
    }
    p += rowLen;
    out.set(row, r * rowLen);
    prev = row;
  }
  return out;
}

/**
 * Декодирует поток объекта (FlateDecode + PNG-предиктор).
 * @param {Uint8Array} body — тело объекта (словарь + stream … endstream)
 * @param {object} dictNode
 * @param {number} dataStart — абсолютное смещение данных в файле
 * @param {number} dataEnd
 * @returns {Uint8Array|null}
 */
function decodeStreamData(body, dictNode, dataStart, dataEnd) {
  let filterNode = dictNode.map.get('Filter')?.value;
  let filters = [];
  if (filterNode) {
    if (filterNode.type === 'name') filters = [filterNode.value];
    else if (filterNode.type === 'array') filters = filterNode.items.filter((x) => x.type === 'name').map((x) => x.value);
  }
  let parmsNode = dictNode.map.get('DecodeParms')?.value || dictNode.map.get('DP')?.value;
  let parms = null;
  if (parmsNode) {
    if (parmsNode.type === 'dict') parms = parmsNode;
    else if (parmsNode.type === 'array') parms = parmsNode.items.find((x) => x.type === 'dict') || null;
  }
  let data = dataStart >= 0 ? body.subarray(dataStart, dataEnd) : new Uint8Array(0);
  for (let i = 0; i < filters.length; i++) {
    const f = filters[i];
    if (f === 'FlateDecode' || f === 'Fl') {
      data = zlibInflate(data);
      if (parms) {
        const get = (k) => {
          const v = parms.map.get(k)?.value;
          return v && v.type === 'number' ? v.value : undefined;
        };
        data = pngPredicter(data, { predictor: get('Predictor') || 1, colors: get('Colors') || 1, bpc: get('BitsPerComponent') || 8, columns: get('Columns') || 1 });
      }
    } else if (f === 'ASCIIHexDecode' || f === 'AHx') {
      let hex = '';
      for (const c of data) {
        if (isHex(c)) hex += String.fromCharCode(c);
        else if (c === 0x3e) break;
      }
      if (hex.length % 2) hex += '0';
      const out = new Uint8Array(hex.length / 2);
      for (let j = 0; j < out.length; j++) out[j] = parseInt(hex.substr(j * 2, 2), 16);
      data = out;
    } else {
      return null; // неподдерживаемый фильтр
    }
  }
  return data;
}

// ---------------------------------------------------------------------------
// Разбор файла
// ---------------------------------------------------------------------------

/**
 * Разбирает косвенный объект в позиции offset.
 * @param {Uint8Array} b
 * @param {number} offset
 * @returns {object|null}
 */
function parseIndirectObject(b, offset) {
  let p = skipWs(b, offset);
  const numTok = readToken(b, p, b.length);
  if (!/^\d+$/.test(numTok.text)) return null;
  const num = parseInt(numTok.text, 10);
  p = skipWs(b, numTok.end);
  const genTok = readToken(b, p, b.length);
  if (!/^\d+$/.test(genTok.text)) return null;
  const gen = parseInt(genTok.text, 10);
  p = skipWs(b, genTok.end);
  const kw = readToken(b, p, b.length);
  if (kw.text !== 'obj') return null;
  const bodyStart = skipWs(b, kw.end);
  const value = parseValue(b, bodyStart, b.length);
  if (value.type === 'eof') return null;
  let p2 = skipWs(b, value.end, b.length);
  let isStream = false;
  let dataStart = -1;
  let dataEnd = -1;
  let streamEnd = value.end;
  let bodyEnd = value.end;
  if (value.type === 'dict' && b[p2] === 0x73 && latin1Decode(b, p2, p2 + 6) === 'stream') {
    isStream = true;
    let ds = p2 + 6;
    if (b[ds] === 0x0d && b[ds + 1] === 0x0a) ds += 2;
    else if (b[ds] === 0x0a || b[ds] === 0x0d) ds += 1;
    dataStart = ds;
    // Длина потока: прямое число из /Length, иначе ищем endstream
    let length = -1;
    const lenNode = value.map.get('Length')?.value;
    if (lenNode && lenNode.type === 'number' && lenNode.value >= 0) length = lenNode.value;
    let found = -1;
    if (length >= 0 && dataStart + length <= b.length) {
      const after = skipWs(b, dataStart + length, b.length);
      if (latin1Decode(b, after, after + 9) === 'endstream') found = dataStart + length;
    }
    if (found < 0) {
      let searchFrom = dataStart;
      for (let guard = 0; guard < 1000; guard++) {
        const idx = indexOfBytes(b, 'endstream', searchFrom);
        if (idx < 0) break;
        const after = skipWs(b, idx + 9, b.length);
        if (latin1Decode(b, after, after + 6) === 'endobj' || after >= b.length || latin1Decode(b, after, after + 3) === 'obj') {
          found = idx;
          break;
        }
        searchFrom = idx + 9;
      }
    }
    if (found < 0) {
      found = b.length;
    } else if (length < 0 || found !== dataStart + length) {
      // подчистим перевод строки перед endstream
      if (found > dataStart && b[found - 1] === 0x0a) found--;
      if (found > dataStart && b[found - 1] === 0x0d) found--;
    }
    dataEnd = Math.max(dataStart, Math.min(found, b.length));
    const esIdx = indexOfBytes(b, 'endstream', dataEnd);
    streamEnd = esIdx >= 0 ? esIdx + 9 : dataEnd;
    bodyEnd = streamEnd;
    p2 = skipWs(b, streamEnd, b.length);
  }
  const endobj = readToken(b, p2, b.length);
  const objectEnd = endobj.text === 'endobj' ? endobj.end : p2;
  return {
    num, gen, bodyStart, bodyEnd, value, dictNode: value.type === 'dict' ? value : null,
    isStream, dataStart, dataEnd, objectEnd,
  };
}

/**
 * Разбирает классическую таблицу xref.
 * @param {Uint8Array} b
 * @param {number} offset
 */
function parseXrefTable(b, offset) {
  let p = skipWs(b, offset, b.length);
  if (latin1Decode(b, p, p + 4) !== 'xref') return null;
  p += 4;
  const entries = [];
  for (;;) {
    p = skipWs(b, p, b.length);
    if (latin1Decode(b, p, p + 7) === 'trailer') { p += 7; break; }
    const t1 = readToken(b, p, b.length);
    if (!/^\d+$/.test(t1.text)) return null;
    const start = parseInt(t1.text, 10);
    p = skipWs(b, t1.end, b.length);
    const t2 = readToken(b, p, b.length);
    if (!/^\d+$/.test(t2.text)) return null;
    const count = parseInt(t2.text, 10);
    p = skipWs(b, t2.end, b.length);
    for (let i = 0; i < count; i++) {
      // запись: 10 цифр offset, пробел, 5 цифр gen, пробел, тип (n/f), 2 байта EOL
      const line = latin1Decode(b, p, Math.min(p + 20, b.length));
      const m = /^(\d{10}) (\d{5}) ([nf])/.exec(line);
      if (!m) {
        const eol = indexOfBytes(b, '\n', p);
        if (eol < 0) return null;
        p = eol + 1;
        continue;
      }
      entries.push({ num: start + i, type: m[3] === 'n' ? 1 : 0, offset: parseInt(m[1], 10), gen: parseInt(m[2], 10) });
      p += 18;
      // Конец записи (20 байт): пробел + EOL (\r\n, \n) либо \r\n / \n
      if (b[p] === 0x20) {
        p++;
        if (b[p] === 0x0d) p++;
        if (b[p] === 0x0a) p++;
      } else if (b[p] === 0x0d) {
        p++;
        if (b[p] === 0x0a) p++;
      } else if (b[p] === 0x0a) {
        p++;
      }
    }
  }
  const trailer = parseValue(b, p, b.length);
  if (trailer.type !== 'dict') return null;
  return { entries, trailer };
}

/**
 * Разбирает xref-поток (объект с /Type /XRef).
 * @param {Uint8Array} b
 * @param {number} offset
 */
function parseXrefStream(b, offset) {
  const obj = parseIndirectObject(b, offset);
  if (!obj || !obj.isStream || !obj.dictNode) return null;
  if (obj.dictNode.map.get('Type')?.value?.value !== 'XRef') return null;
  const data = decodeStreamData(b.subarray(0, obj.dataEnd + 1), obj.dictNode, obj.dataStart, obj.dataEnd);
  if (!data) return null;
  const wNode = obj.dictNode.map.get('W')?.value;
  if (!wNode || wNode.type !== 'array') return null;
  const w = wNode.items.map((x) => (x.type === 'number' ? x.value : 0));
  if (w.length < 3) return null;
  const sizeNode = obj.dictNode.map.get('Size')?.value;
  const size = sizeNode && sizeNode.type === 'number' ? sizeNode.value : 0;
  const indexNode = obj.dictNode.map.get('Index')?.value;
  let ranges = [];
  if (indexNode && indexNode.type === 'array') {
    const arr = indexNode.items.filter((x) => x.type === 'number').map((x) => x.value);
    for (let i = 0; i + 1 < arr.length; i += 2) ranges.push([arr[i], arr[i + 1]]);
  } else if (size > 0) {
    ranges = [[0, size]];
  }
  const rowLen = w[0] + w[1] + w[2];
  if (rowLen <= 0) return null;
  const readField = (pos, width) => {
    let v = 0;
    for (let i = 0; i < width; i++) v = v * 256 + (data[pos + i] || 0);
    return v;
  };
  const entries = [];
  let p = 0;
  for (const [start, count] of ranges) {
    for (let i = 0; i < count; i++) {
      if (p + rowLen > data.length) break;
      const type = w[0] === 0 ? 1 : readField(p, w[0]);
      const f2 = readField(p + w[0], w[1]);
      const f3 = readField(p + w[0] + w[1], w[2]);
      p += rowLen;
      if (type === 1) entries.push({ num: start + i, type: 1, offset: f2, gen: f3 });
      else if (type === 2) entries.push({ num: start + i, type: 2, stm: f2, index: f3 });
    }
  }
  return { entries, trailer: obj.dictNode };
}

/**
 * Рекурсивно разбирает цепочку xref (таблицы и потоки, /Prev, /XRefStm).
 * @param {Uint8Array} b
 * @returns {{map: Map<number, object>, trailer: object|null}|null}
 */
function parseXrefChain(b) {
  const sx = lastIndexOfBytes(b, 'startxref');
  if (sx < 0) return null;
  let p = skipWs(b, sx + 9, b.length);
  const tok = readToken(b, p, b.length);
  if (!/^\d+$/.test(tok.text)) return null;
  let offset = parseInt(tok.text, 10);
  const map = new Map();
  const trailers = [];
  const visited = new Set();
  let guard = 0;
  const pending = [offset];
  while (pending.length && guard++ < 64) {
    const off = pending.shift();
    if (visited.has(off) || off <= 0 || off >= b.length) continue;
    visited.add(off);
    let section = null;
    try {
      section = parseXrefTable(b, off);
      if (!section) section = parseXrefStream(b, off);
    } catch {
      section = null;
    }
    if (!section) continue;
    for (const e of section.entries) {
      if (!map.has(e.num)) map.set(e.num, e);
    }
    trailers.push(section.trailer);
    const prev = section.trailer.map.get('Prev')?.value;
    if (prev && prev.type === 'number') pending.push(prev.value);
    const xstm = section.trailer.map.get('XRefStm')?.value;
    if (xstm && xstm.type === 'number') pending.push(xstm.value);
  }
  if (trailers.length === 0) return null;
  return { map, trailer: trailers };
}

/**
 * Резервный поиск объектов по всему файлу (когда xref повреждён).
 * @param {Uint8Array} b
 * @returns {Map<number, {offset:number, gen:number}>}
 */
function scanObjectsFallback(b) {
  const map = new Map();
  let from = 0;
  for (let guard = 0; guard < 200000; guard++) {
    const idx = indexOfBytes(b, 'obj', from);
    if (idx < 0) break;
    from = idx + 3;
    // перед 'obj' должен быть пробел, а до него — gen и num
    let p = idx - 1;
    if (p < 0 || !WS.has(b[p])) continue;
    while (p >= 0 && WS.has(b[p])) p--;
    const genEnd = p + 1;
    while (p >= 0 && b[p] >= 0x30 && b[p] <= 0x39) p--;
    const genStart = p + 1;
    if (genStart === genEnd) continue;
    if (p < 0 || !WS.has(b[p])) continue;
    while (p >= 0 && WS.has(b[p])) p--;
    const numEnd = p + 1;
    while (p >= 0 && b[p] >= 0x30 && b[p] <= 0x39) p--;
    const numStart = p + 1;
    if (numStart === numEnd) continue;
    if (p >= 0 && !WS.has(b[p]) && b[p] !== 0x3e && b[p] !== 0x5d) continue;
    // начало строки или разделитель перед num
    const num = parseInt(latin1Decode(b, numStart, numEnd), 10);
    const gen = parseInt(latin1Decode(b, genStart, genEnd), 10);
    if (!Number.isFinite(num) || num <= 0) continue;
    if (!map.has(num)) map.set(num, { offset: numStart, gen });
  }
  return map;
}

/**
 * Полный разбор PDF-файла в объекты.
 * @param {Uint8Array} bytes
 * @returns {object}
 */
export function parsePdf(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length < 8) throw new Error(NOT_PDF);
  const headerIdx = indexOfBytes(bytes, '%PDF-', 0);
  if (headerIdx < 0 || headerIdx > 1024) throw new Error(NOT_PDF);
  const version = latin1Decode(bytes, headerIdx + 5, Math.min(headerIdx + 8, bytes.length));
  const headerEnd = indexOfBytes(bytes, '\n', headerIdx);
  const headerLine = bytes.slice(headerIdx, headerEnd >= 0 ? headerEnd + 1 : Math.min(headerIdx + 20, bytes.length));

  let xref = null;
  try {
    xref = parseXrefChain(bytes);
  } catch {
    xref = null;
  }

  /** @type {Map<number, object>} */
  const objects = new Map();
  let trailer = null;
  let rootRef = null;
  let infoRef = null;
  let encrypted = false;
  /** @type {Set<number>} */
  const objStmNums = new Set();

  if (xref) {
    // Ищем trailer: последний словарь с /Root предпочтительнее
    for (const tr of xref.trailer) {
      if (!trailer) trailer = tr;
      const root = tr.map.get('Root')?.value;
      if (!rootRef && root && root.type === 'ref') rootRef = root;
      const info = tr.map.get('Info')?.value;
      if (!infoRef && info && info.type === 'ref') infoRef = info;
      if (tr.map.has('Encrypt')) encrypted = true;
    }
    // Сначала обычные объекты
    const failed = [];
    for (const [num, e] of xref.map) {
      if (e.type !== 1) continue;
      if (e.offset <= 0 || e.offset >= bytes.length) continue;
      let obj = null;
      try {
        obj = parseIndirectObject(bytes, e.offset);
      } catch {
        obj = null;
      }
      if (obj && obj.num === num) objects.set(num, obj);
      else failed.push(num);
    }
    // Если часть смещений в xref не сошлась — ищем эти объекты по всему файлу
    if (failed.length > 0) {
      const found = scanObjectsFallback(bytes);
      for (const num of failed) {
        const e = found.get(num);
        if (!e) continue;
        try {
          const obj = parseIndirectObject(bytes, e.offset);
          if (obj && obj.num === num) objects.set(num, obj);
        } catch { /* пропускаем */ }
      }
    }
    // Затем объекты из объектных потоков
    const stmCache = new Map();
    for (const [num, e] of xref.map) {
      if (e.type !== 2) continue;
      objStmNums.add(e.stm);
      let entries = stmCache.get(e.stm);
      if (entries === undefined) {
        entries = null;
        const stmObj = objects.get(e.stm);
        if (stmObj && stmObj.isStream && stmObj.dictNode) {
          try {
            const data = decodeStreamData(bytes, stmObj.dictNode, stmObj.dataStart, stmObj.dataEnd);
            const first = stmObj.dictNode.map.get('First')?.value;
            const n = stmObj.dictNode.map.get('N')?.value;
            if (data && first && first.type === 'number' && n && n.type === 'number') {
              const pairs = [];
              let p = 0;
              for (let i = 0; i < n.value; i++) {
                p = skipWs(data, p, data.length);
                let t = '';
                while (p < data.length && data[p] >= 0x30 && data[p] <= 0x39) t += String.fromCharCode(data[p++]);
                p = skipWs(data, p, data.length);
                let t2 = '';
                while (p < data.length && data[p] >= 0x30 && data[p] <= 0x39) t2 += String.fromCharCode(data[p++]);
                if (!t || !t2) break;
                pairs.push({ num: parseInt(t, 10), offset: parseInt(t2, 10) });
              }
              entries = { data, first: first.value, pairs };
            }
          } catch {
            entries = null;
          }
        }
        stmCache.set(e.stm, entries);
      }
      if (!entries) continue;
      const pair = entries.pairs.find((x) => x.num === num);
      if (!pair) continue;
      const start = entries.first + pair.offset;
      const nextOffsets = entries.pairs.map((x) => entries.first + x.offset).filter((o) => o > start).sort((a, b2) => a - b2);
      const stop = nextOffsets.length ? nextOffsets[0] : entries.data.length;
      const body = entries.data.slice(start, stop);
      const value = parseValue(body, 0, body.length);
      objects.set(num, {
        num, gen: 0, bodyStart: 0, bodyEnd: body.length, body,
        value, dictNode: value.type === 'dict' ? value : null,
        isStream: false, dataStart: -1, dataEnd: -1, fromObjStm: true,
      });
    }
  } else {
    // Резервный путь: сканируем объекты
    const found = scanObjectsFallback(bytes);
    for (const [num, e] of found) {
      let obj = null;
      try {
        obj = parseIndirectObject(bytes, e.offset);
      } catch {
        obj = null;
      }
      if (obj && obj.num === num) objects.set(num, obj);
    }
    const trailerIdx = lastIndexOfBytes(bytes, 'trailer');
    if (trailerIdx >= 0) {
      try {
        const v = parseValue(bytes, trailerIdx + 7, bytes.length);
        if (v.type === 'dict') {
          trailer = v;
          const root = v.map.get('Root')?.value;
          if (root && root.type === 'ref') rootRef = root;
          const info = v.map.get('Info')?.value;
          if (info && info.type === 'ref') infoRef = info;
          if (v.map.has('Encrypt')) encrypted = true;
        }
      } catch { /* нет trailer — ищем каталог */ }
    }
    if (!rootRef) {
      for (const [num, obj] of objects) {
        if (obj.dictNode && obj.dictNode.map.get('Type')?.value?.value === 'Catalog') {
          rootRef = { type: 'ref', num, gen: obj.gen };
          break;
        }
      }
    }
  }

  if (!rootRef || !objects.has(rootRef.num)) {
    if (objects.size === 0) throw new Error(NOT_PDF);
    throw new Error('Файл повреждён: не найден корневой объект PDF (каталог)');
  }

  return {
    version, headerLine, objects, trailer, rootRef, infoRef, encrypted, objStmNums,
  };
}

// ---------------------------------------------------------------------------
// Сканирование
// ---------------------------------------------------------------------------

/**
 * Поля отчёта по разобранному PDF.
 * @param {object} pdf
 * @param {Uint8Array} bytes
 */
function scanParsed(pdf, bytes) {
  if (pdf.encrypted) return [];
  const out = [];
  // /Info
  if (pdf.infoRef) {
    const infoObj = pdf.objects.get(pdf.infoRef.num);
    if (infoObj && infoObj.dictNode) {
      for (const [key, entry] of infoObj.dictNode.map) {
        const v = entry.value;
        let text = '';
        if (v.type === 'string' || v.type === 'hex') text = decodePdfString(bytes, v);
        else if (v.type === 'name') text = v.value;
        else if (v.type === 'number') text = String(v.value);
        if (!text) continue;
        const info = INFO_FIELDS[key];
        if (info) {
          if (key === 'CreationDate' || key === 'ModDate' || key === 'SourceModified') text = formatPdfDate(text);
          out.push(field(info[0], info[1], text, info[2]));
        } else {
          out.push(field('other', `PDF: ${key}`, text, 'medium'));
        }
      }
    }
  }
  // XMP-потоки
  for (const [, obj] of pdf.objects) {
    if (!obj.isStream || !obj.dictNode) continue;
    if (obj.dictNode.map.get('Type')?.value?.value !== 'Metadata') continue;
    try {
      const data = decodeStreamData(bytes, obj.dictNode, obj.dataStart, obj.dataEnd);
      if (!data) continue;
      const xml = new TextDecoder('utf-8', { fatal: false }).decode(data);
      out.push(...parseXmpFields(xml));
    } catch {
      const direct = latin1Decode(bytes, obj.dataStart, obj.dataEnd);
      out.push(...parseXmpFields(direct));
    }
  }
  return finalizeFields(out);
}

/**
 * Поля отчёта PDF.
 * @param {Uint8Array} bytes
 */
export function scan(bytes) {
  const pdf = parsePdf(bytes);
  return scanParsed(pdf, bytes);
}

/**
 * Признак шифрования (для index.js: статус `skipped`).
 * @param {Uint8Array} bytes
 * @returns {{encrypted: boolean}}
 */
export function inspect(bytes) {
  try {
    const pdf = parsePdf(bytes);
    return { encrypted: !!pdf.encrypted };
  } catch {
    return { encrypted: false };
  }
}

// ---------------------------------------------------------------------------
// Очистка
// ---------------------------------------------------------------------------

/**
 * Убирает из словаря объекта указанные ключи, возвращая новые байты тела объекта.
 * @param {Uint8Array} body — тело объекта
 * @param {object} dictNode — словарь (смещения словаря — в координатах файла или body)
 * @param {Set<string>} keys
 * @param {number} [base] — смещение, с которого начинается body в исходных данных
 *   (у объектов внутри объектных потоков — 0, у обычных объектов — bodyStart)
 * @returns {Uint8Array|null} новые байты тела или null, если менять нечего
 */
function stripDictKeys(body, dictNode, keys, base = 0) {
  const toRemove = dictNode.entries
    .filter((e) => keys.has(e.key))
    .map((e) => ({ keyStart: e.keyStart - base, valueEnd: e.valueEnd - base }))
    .sort((a, b) => b.keyStart - a.keyStart);
  if (toRemove.length === 0) return null;
  /** @type {Uint8Array[]} */
  const parts = [];
  let end = body.length;
  for (const e of toRemove) {
    // удаляем от keyStart до valueEnd (плюс пробелы после)
    let vEnd = e.valueEnd;
    while (vEnd < body.length && WS.has(body[vEnd])) vEnd++;
    parts.push(body.subarray(Math.max(0, Math.min(vEnd, end)), end));
    end = Math.max(0, Math.min(e.keyStart, end));
  }
  parts.push(body.subarray(0, end));
  parts.reverse();
  return concatBytes(parts);
}

/**
 * Очистка PDF.
 * @param {Uint8Array} bytes
 * @returns {{bytes: Uint8Array|null, status: 'cleaned'|'clean_noop'|'skipped', message: string}}
 */
export function clean(bytes) {
  const pdf = parsePdf(bytes);
  if (pdf.encrypted) {
    return {
      bytes: null,
      status: 'skipped',
      message: 'PDF защищён паролем: удалить метаданные без расшифровки нельзя, файл не изменён',
    };
  }
  const fields = scanParsed(pdf, bytes);

  /** @type {Set<number>} */
  const remove = new Set();
  if (pdf.infoRef) remove.add(pdf.infoRef.num);
  // XMP-объекты, xref-потоки, объектные потоки
  for (const [num, obj] of pdf.objects) {
    if (!obj.dictNode) continue;
    const type = obj.dictNode.map.get('Type')?.value?.value;
    if (type === 'Metadata' && obj.isStream) remove.add(num);
    if (type === 'XRef' && obj.isStream) remove.add(num);
  }
  for (const n of pdf.objStmNums) remove.add(n);

  /** @type {Map<number, Uint8Array>} */
  const modified = new Map();
  const metadataKeys = new Set(['Metadata']);
  for (const [num, obj] of pdf.objects) {
    if (remove.has(num) || !obj.dictNode) continue;
    const refsMeta = obj.dictNode.map.has('Metadata');
    if (!refsMeta) continue;
    // Убираем ссылку /Metadata (XMP) из каталога, страниц и прочих словарей
    const body = obj.fromObjStm ? obj.body : bytes.subarray(obj.bodyStart, obj.bodyEnd);
    const base = obj.fromObjStm ? 0 : obj.bodyStart;
    const newBody = stripDictKeys(body, obj.dictNode, metadataKeys, base);
    if (newBody) modified.set(num, newBody);
  }

  if (fields.length === 0 && remove.size === 0 && modified.size === 0) {
    return { bytes: null, status: 'clean_noop', message: 'Метаданные не найдены — файл не изменён' };
  }

  // Список выводимых объектов
  const nums = [...pdf.objects.keys()].filter((n) => !remove.has(n)).sort((a, b) => a - b);
  let maxObj = pdf.rootRef.num || 0;
  for (const n of nums) if (n > maxObj) maxObj = n;
  /** @type {Map<number, number>} num → смещение в новом файле */
  const newOffsets = new Map();
  const builder = new ChunkBuilder();
  let pos = 0;
  const push = (chunk) => {
    builder.push(chunk);
    pos += chunk.length;
  };

  // Заголовок
  const headerLine = pdf.headerLine && pdf.headerLine.length >= 8 ? pdf.headerLine : latin1Encode(`%PDF-${pdf.version || '1.7'}\n`);
  push(headerLine);
  push(new Uint8Array([0x25, 0xe2, 0xe3, 0xcf, 0xd3, 0x0a]));

  for (const num of nums) {
    const obj = pdf.objects.get(num);
    newOffsets.set(num, pos);
    let body;
    if (modified.has(num)) body = modified.get(num);
    else if (obj.fromObjStm) body = obj.body;
    else body = bytes.subarray(obj.bodyStart, obj.bodyEnd);
    const gen = obj.gen || 0;
    push(latin1Encode(`${num} ${gen} obj\n`));
    push(body);
    push(latin1Encode('\nendobj\n'));
  }

  // Классическая таблица xref
  const xrefOffset = pos;
  push(latin1Encode(`xref\n0 ${maxObj + 1}\n`));
  push(latin1Encode('0000000000 65535 f \n'));
  for (let n = 1; n <= maxObj; n++) {
    if (newOffsets.has(n)) {
      const obj = pdf.objects.get(n);
      const gen = obj.gen || 0;
      push(latin1Encode(`${String(newOffsets.get(n)).padStart(10, '0')} ${String(gen).padStart(5, '0')} n \n`));
    } else {
      push(latin1Encode('0000000000 65535 f \n'));
    }
  }
  const root = pdf.rootRef;
  push(latin1Encode(`trailer\n<< /Size ${maxObj + 1} /Root ${root.num} ${root.gen || 0} R >>\nstartxref\n${xrefOffset}\n%%EOF\n`));

  const result = builder.toBytes();
  const parts = [];
  if (pdf.infoRef) parts.push('объект /Info');
  if (remove.size > (pdf.infoRef ? 1 : 0)) parts.push(`${remove.size - (pdf.infoRef ? 1 : 0)} служебных объектов (XMP, потоки xref/objstm)`);
  if (modified.size) parts.push(`ссылки /Metadata в ${modified.size} объектах`);
  return {
    bytes: result,
    status: 'cleaned',
    message: `Удалено: ${parts.join(', ') || 'метаданные'}. Страницы и содержимое не изменены`,
  };
}

export { utf8Encode, w32be, w16be };
