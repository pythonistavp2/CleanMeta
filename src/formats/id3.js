/**
 * ID3v2 / ID3v1 / APEv2 / Lyrics3: разбор для отчёта и поиск границ тегов
 * для побайтового удаления (MP3, WAV, AIFF, FLAC с ID3, generic-эвристика).
 * @module formats/id3
 */

import { u32le, latin1Decode, latin1Encode, smartDecode } from '../util/bytes.js';
import { field, finalizeFields } from '../util/field.js';

const ID3V2_ERROR = 'ID3v2: повреждённый тег';

/** Синхсаф-число (7 бит на байт). */
function synchsafe(bytes, o) {
  return ((bytes[o] & 0x7f) << 21) | ((bytes[o + 1] & 0x7f) << 14) | ((bytes[o + 2] & 0x7f) << 7) | (bytes[o + 3] & 0x7f);
}

/**
 * Проверяет наличие ID3v2 в позиции offset и возвращает размер тега.
 * @param {Uint8Array} bytes
 * @param {number} [offset]
 * @returns {{totalSize:number, major:number, minor:number, flags:number, bodyStart:number, bodyEnd:number}|null}
 */
export function readId3v2Header(bytes, offset = 0) {
  if (offset + 10 > bytes.length) return null;
  if (!(bytes[offset] === 0x49 && bytes[offset + 1] === 0x44 && bytes[offset + 2] === 0x33)) return null;
  const major = bytes[offset + 3];
  const minor = bytes[offset + 4];
  if (major < 2 || major > 4 || minor === 0xff) return null;
  const flags = bytes[offset + 5];
  const size = synchsafe(bytes, offset + 6);
  const hasFooter = major === 4 && (flags & 0x10) !== 0;
  const totalSize = 10 + size + (hasFooter ? 10 : 0);
  if (totalSize > bytes.length - offset) {
    // тег обрезан — считаем, что он занимает всё до конца файла
    return { totalSize: bytes.length - offset, major, minor, flags, bodyStart: offset + 10, bodyEnd: bytes.length, truncated: true };
  }
  return { totalSize, major, minor, flags, bodyStart: offset + 10, bodyEnd: offset + 10 + size, truncated: false };
}

/**
 * Декодирует текст ID3 по байту кодировки (0 Latin-1, 1 UTF-16 с BOM, 2 UTF-16BE, 3 UTF-8).
 * Возвращает строки, разделённые нулём, через запятую.
 * @param {number} encoding
 * @param {Uint8Array} bytes
 * @param {number} [start]
 * @param {number} [end]
 */
export function decodeId3Text(encoding, bytes, start = 0, end = bytes.length) {
  const raw = bytes.subarray(start, end);
  if (raw.length === 0) return '';
  try {
    if (encoding === 0) {
      let s = latin1Decode(raw, 0, raw.length);
      return s.replace(/\u0000+$/g, '').replace(/\u0000/g, ', ').trim();
    }
    if (encoding === 3) {
      const s = new TextDecoder('utf-8', { fatal: false }).decode(raw);
      return s.replace(/\u0000+$/g, '').replace(/\u0000/g, ', ').trim();
    }
    // UTF-16
    let le = encoding === 1;
    let data = raw;
    if (encoding === 1) {
      if (raw.length >= 2 && raw[0] === 0xfe && raw[1] === 0xff) { le = false; data = raw.subarray(2); }
      else if (raw.length >= 2 && raw[0] === 0xff && raw[1] === 0xfe) { le = true; data = raw.subarray(2); }
    }
    let s = new TextDecoder(le ? 'utf-16le' : 'utf-16be', { fatal: false }).decode(data);
    return s.replace(/\u0000+$/g, '').replace(/\u0000/g, ', ').trim();
  } catch {
    return '';
  }
}

/** Карта кадров ID3v2.2 → эквиваленты v2.3. */
const V22_MAP = {
  TT2: 'TIT2', TP1: 'TPE1', TP2: 'TPE2', TP3: 'TPE3', TP4: 'TPE4', TAL: 'TALB', TYE: 'TYER',
  TRK: 'TRCK', TCO: 'TCON', COM: 'COMM', PIC: 'APIC', TCM: 'TCOM', TCR: 'TCOP', TPB: 'TPUB',
  TSS: 'TSSE', TEN: 'TENC', TEXT: 'TEXT', TT1: 'TIT1', TT3: 'TIT3', TPA: 'TPOS', TBP: 'TBPM',
  TKE: 'TKEY', TLA: 'TLAN', TMT: 'TMED', TRC: 'TSRC', TOT: 'TOAL', TOA: 'TOPE', TXX: 'TXXX',
  WXX: 'WXXX', GEO: 'GEOB', UFI: 'UFID', POP: 'POPM', CNT: 'PCNT', ULT: 'USLT', TFT: 'TFLT',
  TOL: 'TOLY', TOR: 'TORY', TSI: 'TSIZ', TST: 'TSOT', TSP: 'TSO2', TSA: 'TSOA', TCP: 'TCMP',
};

/** Кадры ID3v2: id → [kind, название, риск]. */
const FRAME_INFO = {
  TIT2: ['title', 'Название', 'medium'],
  TIT1: ['other', 'Группировка', 'low'],
  TIT3: ['title', 'Подзаголовок', 'low'],
  TPE1: ['author', 'Исполнитель', 'high'],
  TPE2: ['author', 'Альбомный исполнитель', 'high'],
  TPE3: ['author', 'Дирижёр', 'high'],
  TPE4: ['author', 'Аранжировщик', 'high'],
  TALB: ['other', 'Альбом', 'medium'],
  TDRC: ['date', 'Год', 'low'],
  TYER: ['date', 'Год', 'low'],
  TRCK: ['other', 'Номер трека', 'low'],
  TPOS: ['other', 'Номер диска', 'low'],
  TCON: ['other', 'Жанр', 'low'],
  COMM: ['comment', 'Комментарий', 'medium'],
  USLT: ['comment', 'Текст песни', 'medium'],
  SYLT: ['comment', 'Синхронизированный текст', 'medium'],
  TCOM: ['author', 'Композитор', 'high'],
  TEXT: ['author', 'Автор текста', 'high'],
  TCOP: ['copyright', 'Авторские права', 'high'],
  TPUB: ['author', 'Издатель', 'medium'],
  TSSE: ['software', 'Программа кодирования', 'medium'],
  TENC: ['software', 'Кодировщик', 'medium'],
  TBPM: ['other', 'Темп (BPM)', 'low'],
  TKEY: ['other', 'Тональность', 'low'],
  TLAN: ['other', 'Язык', 'low'],
  TMED: ['other', 'Тип носителя', 'low'],
  TSRC: ['other', 'ISRC', 'medium'],
  TOAL: ['other', 'Оригинальный альбом', 'low'],
  TOPE: ['author', 'Оригинальный исполнитель', 'high'],
  TOLY: ['author', 'Автор оригинала', 'high'],
  IPLS: ['author', 'Участники записи', 'high'],
  TIPL: ['author', 'Участники записи', 'high'],
  TMCL: ['author', 'Музыканты', 'high'],
  TCMP: ['other', 'Компиляция', 'low'],
  TSO2: ['author', 'Сортировка: исполнитель', 'medium'],
  TSOA: ['other', 'Сортировка: альбом', 'medium'],
  TSOT: ['title', 'Сортировка: название', 'medium'],
  MVNM: ['other', 'Название клипа', 'medium'],
  MVIN: ['other', 'Номер клипа', 'low'],
  APIC: ['cover', 'Обложка', 'low'],
  GEOB: ['other', 'Вложенный объект', 'low'],
  PRIV: ['other', 'Приватные данные (PRIV)', 'high'],
  UFID: ['serial', 'Уникальный ID файла (UFID)', 'high'],
  POPM: ['other', 'Рейтинг', 'low'],
  PCNT: ['other', 'Счётчик воспроизведений', 'low'],
  MCDI: ['serial', 'Идентификатор CD (MCDI)', 'high'],
  TXXX: ['other', 'Пользовательский тег', 'medium'],
  WXXX: ['other', 'Ссылка', 'low'],
  TFLT: ['other', 'Тип файла', 'low'],
  TOWN: ['author', 'Владелец файла', 'high'],
};

/**
 * Разбирает кадры ID3v2 и возвращает поля.
 * @param {Uint8Array} bytes
 * @param {object} tag — из readId3v2Header
 * @returns {Array<{kind:string,name:string,value:string,risk:string}>}
 */
export function parseId3v2Fields(bytes, tag) {
  const out = [];
  if (!tag || tag.truncated) return out;
  const { major, bodyStart, bodyEnd } = tag;
  let p = bodyStart;
  const extended = (tag.flags & 0x40) !== 0;
  if (extended) {
    if (major === 4) {
      if (p + 4 > bodyEnd) return out;
      const extSize = synchsafe(bytes, p);
      p += extSize > 0 ? extSize : 4;
    } else {
      if (p + 4 > bodyEnd) return out;
      const extSize = ((bytes[p] << 24) | (bytes[p + 1] << 16) | (bytes[p + 2] << 8) | bytes[p + 3]) >>> 0;
      p += 4 + extSize;
    }
  }
  let generic = 0;
  while (p + 6 <= bodyEnd && p < bytes.length) {
    let id;
    let size;
    let frameFlags = 0;
    let dataStart;
    if (major === 2) {
      if (bytes[p] === 0) break;
      id = latin1Decode(bytes, p, p + 3);
      size = (bytes[p + 3] << 16) | (bytes[p + 4] << 8) | bytes[p + 5];
      dataStart = p + 6;
    } else {
      if (bytes[p] === 0) break;
      id = latin1Decode(bytes, p, p + 4);
      if (!/^[A-Z0-9]{4}$/.test(id)) break;
      if (major === 4) size = synchsafe(bytes, p + 4);
      else size = ((bytes[p + 4] << 24) | (bytes[p + 5] << 16) | (bytes[p + 6] << 8) | bytes[p + 7]) >>> 0;
      frameFlags = (bytes[p + 8] << 8) | bytes[p + 9];
      dataStart = p + 10;
    }
    if (size <= 0 || dataStart + size > bodyEnd) break;
    const dataEnd = dataStart + size;
    let frameData = bytes.subarray(dataStart, dataEnd);
    // Флаги формата кадра (v2.4): сжатие/шифрование/группировка/unsync
    if (major === 4) {
      if (frameFlags & 0x0002) frameData = deunsync(frameData);
      if (frameFlags & 0x0008) frameData = frameData.subarray(1); // group id
      if (frameFlags & 0x0004) frameData = new Uint8Array(0); // encrypted
      if (frameFlags & 0x0001) {
        // data length indicator
        frameData = frameData.subarray(4);
      }
    } else if (major === 3) {
      if (frameFlags & 0x0080) frameData = frameData.subarray(4); // compression: 4-byte decompressed size
      if (frameFlags & 0x0040) frameData = frameData.subarray(1); // encryption
      if (frameFlags & 0x0020) frameData = frameData.subarray(1); // grouping
    }
    const normId = major === 2 ? (V22_MAP[id] || id) : id;
    const info = FRAME_INFO[normId];
    // Некоторые кадры (TXXX) могут быть сгруппированы: у TXXX-подобных нет флагов группировки
    if (!info) {
      if (/^T[A-Z0-9]{3}$/.test(normId) && normId !== 'TXXX' && generic < 10) {
        generic++;
        const text = decodeId3Text(frameData[0], frameData, 1, frameData.length);
        if (text) out.push(field('id3', `Тег ${normId}`, text, 'medium'));
      } else if (/^W[A-Z0-9]{3}$/.test(normId) && generic < 15) {
        generic++;
        const text = latin1Decode(frameData, 0, Math.min(frameData.length, 200)).replace(/\u0000/g, '').trim();
        if (text) out.push(field('other', `Ссылка ${normId}`, text, 'low'));
      }
      p = dataEnd;
      continue;
    }
    const [kind, name, risk] = info;
    if (normId === 'APIC' || normId === 'PIC') {
      // encoding(1), mime (v2.3, latin1 до нуля; v2.2 — 3 байта), picture type(1), описание(до нуля), данные
      const enc = frameData[0];
      let q = 1;
      let mime = '';
      if (normId === 'PIC') {
        mime = latin1Decode(frameData, q, q + 3);
        q += 3;
      } else {
        const start = q;
        while (q < frameData.length && frameData[q] !== 0) q++;
        mime = latin1Decode(frameData, start, q);
        q++;
      }
      const picType = q < frameData.length ? frameData[q] : 0;
      q++;
      // описание до нуля (с учётом кодировки)
      if (enc === 1 || enc === 2) {
        while (q + 1 < frameData.length && !(frameData[q] === 0 && frameData[q + 1] === 0)) q += 2;
        q += 2;
      } else {
        while (q < frameData.length && frameData[q] !== 0) q++;
        q++;
      }
      const imgSize = Math.max(0, frameData.length - q);
      out.push(field('cover', 'Обложка', `${mime || 'изображение'}, ${imgSize} байт`, 'low'));
    } else if (normId === 'COMM' || normId === 'USLT') {
      const enc = frameData[0];
      // language(3), краткое описание до нуля, текст
      let q = 4;
      if (enc === 1 || enc === 2) {
        while (q + 1 < frameData.length && !(frameData[q] === 0 && frameData[q + 1] === 0)) q += 2;
        q += 2;
      } else {
        while (q < frameData.length && frameData[q] !== 0) q++;
        q++;
      }
      const text = decodeId3Text(enc, frameData, q, frameData.length);
      if (text) out.push(field(kind, name, text, risk));
    } else if (normId === 'TXXX' || normId === 'WXXX') {
      const enc = frameData[0];
      let q = 1;
      let desc = '';
      if (enc === 1 || enc === 2) {
        let e = q;
        while (e + 1 < frameData.length && !(frameData[e] === 0 && frameData[e + 1] === 0)) e += 2;
        desc = decodeId3Text(enc, frameData, q, e);
        q = e + 2;
      } else {
        let e = q;
        while (e < frameData.length && frameData[e] !== 0) e++;
        desc = decodeId3Text(enc, frameData, q, e);
        q = e + 1;
      }
      const value = normId === 'TXXX'
        ? decodeId3Text(enc, frameData, q, frameData.length)
        : latin1Decode(frameData, q, Math.min(frameData.length, q + 200)).replace(/\u0000/g, '').trim();
      if (value) out.push(field('tag', `Тег: ${desc || normId}`, value, 'medium'));
    } else if (normId === 'PRIV') {
      const text = latin1Decode(frameData, 0, Math.min(frameData.length, 120)).replace(/\u0000/g, ' ').trim();
      out.push(field('other', 'Приватные данные (PRIV)', text, 'high'));
    } else if (normId === 'UFID') {
      const text = latin1Decode(frameData, 0, Math.min(frameData.length, 120)).replace(/\u0000/g, ' ').trim();
      out.push(field('serial', 'Уникальный ID файла (UFID)', text, 'high'));
    } else if (normId === 'GEOB') {
      out.push(field('other', 'Вложенный объект (GEOB)', `${frameData.length} байт`, 'low'));
    } else if (normId === 'POPM' || normId === 'PCNT' || normId === 'MCDI') {
      if (normId === 'MCDI') out.push(field('serial', 'Идентификатор CD (MCDI)', `${frameData.length} байт`, 'high'));
    } else if (normId[0] === 'T') {
      const enc = frameData[0];
      const text = decodeId3Text(enc, frameData, 1, frameData.length);
      if (text) out.push(field(kind, name, text, risk));
    } else {
      const text = latin1Decode(frameData, 0, Math.min(frameData.length, 200)).replace(/\u0000/g, ' ').trim();
      if (text) out.push(field(kind, name, text, risk));
    }
    p = dataEnd;
  }
  return finalizeFields(out);
}

/**
 * Снимает unsynchronisation (0xFF 0x00 → 0xFF).
 * @param {Uint8Array} data
 */
export function deunsync(data) {
  let count = 0;
  for (let i = 0; i < data.length - 1; i++) if (data[i] === 0xff && data[i + 1] === 0x00) count++;
  if (count === 0) return data;
  const out = new Uint8Array(data.length - count);
  let o = 0;
  for (let i = 0; i < data.length; i++) {
    if (data[i] === 0xff && i + 1 < data.length && data[i + 1] === 0x00) {
      out[o++] = 0xff;
      i++;
    } else {
      out[o++] = data[i];
    }
  }
  return out.subarray(0, o);
}

/**
 * Поля из ID3v2 в начале данных.
 * @param {Uint8Array} bytes
 * @param {number} [offset]
 * @returns {{fields: Array, end: number, found: boolean}}
 */
export function scanId3v2(bytes, offset = 0) {
  const tag = readId3v2Header(bytes, offset);
  if (!tag) return { fields: [], end: offset, found: false };
  let fields = [];
  try {
    fields = parseId3v2Fields(bytes, tag);
  } catch {
    fields = [];
  }
  return { fields, end: offset + tag.totalSize, found: true, tag };
}

/** Поля ID3v1 (последние 128 байт, сигнатура 'TAG'). */
export function scanId3v1(bytes) {
  const end = bytes.length;
  if (end < 128) return { fields: [], found: false, start: end };
  const p = end - 128;
  if (!(bytes[p] === 0x54 && bytes[p + 1] === 0x41 && bytes[p + 2] === 0x47)) return { fields: [], found: false, start: end };
  const read = (from, len) => {
    let s = latin1Decode(bytes, from, Math.min(from + len, end));
    s = s.replace(/\u0000.*$/s, '').trim();
    return s;
  };
  const out = [];
  const title = read(p + 3, 30);
  const artist = read(p + 33, 30);
  const album = read(p + 63, 30);
  const year = read(p + 93, 4);
  const isV11 = bytes[p + 125] === 0 && bytes[p + 126] !== 0;
  const comment = read(p + 97, isV11 ? 28 : 30);
  const track = isV11 ? bytes[p + 126] : 0;
  if (title) out.push(field('title', 'Название (ID3v1)', title, 'medium'));
  if (artist) out.push(field('author', 'Исполнитель (ID3v1)', artist, 'high'));
  if (album) out.push(field('other', 'Альбом (ID3v1)', album, 'medium'));
  if (year) out.push(field('date', 'Год (ID3v1)', year, 'low'));
  if (comment) out.push(field('comment', 'Комментарий (ID3v1)', comment, 'medium'));
  if (track) out.push(field('other', 'Номер трека (ID3v1)', String(track), 'low'));
  return { fields: finalizeFields(out), found: true, start: p };
}

const APE_KEYS = {
  title: ['title', 'Название (APEv2)', 'medium'],
  artist: ['author', 'Исполнитель (APEv2)', 'high'],
  'album artist': ['author', 'Альбомный исполнитель (APEv2)', 'high'],
  album: ['other', 'Альбом (APEv2)', 'medium'],
  comment: ['comment', 'Комментарий (APEv2)', 'medium'],
  genre: ['other', 'Жанр (APEv2)', 'low'],
  year: ['date', 'Год (APEv2)', 'low'],
  track: ['other', 'Номер трека (APEv2)', 'low'],
  composer: ['author', 'Композитор (APEv2)', 'high'],
  copyright: ['copyright', 'Авторские права (APEv2)', 'high'],
  encoder: ['software', 'Программа кодирования (APEv2)', 'medium'],
  'replaygain_track_gain': ['other', 'ReplayGain (APEv2)', 'low'],
  'replaygain_track_peak': ['other', 'ReplayGain (APEv2)', 'low'],
  'replaygain_album_gain': ['other', 'ReplayGain (APEv2)', 'low'],
  'replaygain_album_peak': ['other', 'ReplayGain (APEv2)', 'low'],
};

/**
 * Ищет и разбирает APEv2-тег (футер в конце или заголовок в начале).
 * @param {Uint8Array} bytes
 * @param {number} [end] — граница поиска футера
 * @returns {{fields: Array, start: number, end: number, found: boolean}}
 */
export function scanApev2(bytes, end = bytes.length) {
  if (end < 32) return { fields: [], start: end, end, found: false };
  const isApe = (p) => p >= 0 && p + 8 <= bytes.length
    && bytes[p] === 0x41 && bytes[p + 1] === 0x50 && bytes[p + 2] === 0x45 && bytes[p + 3] === 0x54
    && bytes[p + 4] === 0x41 && bytes[p + 5] === 0x47 && bytes[p + 6] === 0x45 && bytes[p + 7] === 0x58;

  // APEv2 в начале файла (заголовок)
  if (isApe(0)) {
    const size = u32le(bytes, 12);
    const total = size + 32;
    if (size >= 32 && total <= bytes.length) {
      const fields = parseApeItems(bytes, 32, size - 32);
      return { fields, start: 0, end: total, found: true };
    }
  }
  const footer = end - 32;
  if (!isApe(footer)) return { fields: [], start: end, end, found: false };
  const version = u32le(bytes, footer + 8);
  const size = u32le(bytes, footer + 12);
  const itemCount = u32le(bytes, footer + 16);
  const flags = u32le(bytes, footer + 20);
  const hasHeader = (flags & 0x80000000) !== 0;
  const total = size + (hasHeader ? 32 : 0);
  if (version !== 2000 || size < 32 || total > end) return { fields: [], start: end, end, found: false };
  const start = end - total;
  const itemsSize = size - 32;
  const fields = parseApeItems(bytes, start + (hasHeader ? 32 : 0), itemsSize, itemCount);
  return { fields, start, end, found: true };
}

/**
 * @param {Uint8Array} bytes
 * @param {number} start
 * @param {number} size
 * @param {number} [itemCount]
 */
function parseApeItems(bytes, start, size, itemCount = 0) {
  const out = [];
  const end = Math.min(start + size, bytes.length);
  let p = start;
  let count = 0;
  let generic = 0;
  while (p + 8 <= end && (itemCount === 0 || count < itemCount + 2)) {
    const valueSize = u32le(bytes, p);
    const flags = u32le(bytes, p + 4);
    if (valueSize > end - p) break;
    let q = p + 8;
    let keyEnd = q;
    while (keyEnd < end && bytes[keyEnd] !== 0) keyEnd++;
    const key = latin1Decode(bytes, q, Math.min(keyEnd, q + 200));
    const valueStart = keyEnd + 1;
    const valueEnd = valueStart + valueSize;
    if (valueEnd > end) break;
    const valueType = (flags >> 1) & 3;
    const keyLower = key.toLowerCase();
    const info = APE_KEYS[keyLower];
    let value = '';
    if (valueType === 0) value = smartDecode(bytes, valueStart, valueEnd).replace(/\u0000/g, ', ').trim();
    else if (keyLower.startsWith('cover art') || keyLower === 'cover art (front)' || keyLower === 'cover art (back)') value = `изображение, ${valueSize} байт`;
    else value = `двоичные данные, ${valueSize} байт`;
    if (keyLower.startsWith('cover art')) {
      out.push(field('cover', 'Обложка (APEv2)', value, 'low'));
    } else if (info) {
      if (value) out.push(field(info[0], info[1], value, info[2]));
    } else if (value && generic < 10 && valueType === 0) {
      generic++;
      out.push(field('tag', `APEv2: ${key}`, value, 'low'));
    }
    p = valueEnd;
    count++;
  }
  return finalizeFields(out);
}

/**
 * Начало аудиоданных после ведущих тегов (ID3v2, APEv2-заголовок).
 * @param {Uint8Array} bytes
 * @returns {{start:number, fields:Array, blocks:number}}
 */
export function stripLeadingTagsInfo(bytes) {
  let start = 0;
  let blocks = 0;
  const fields = [];
  for (let guard = 0; guard < 4; guard++) {
    const tag = readId3v2Header(bytes, start);
    if (tag) {
      blocks++;
      try {
        fields.push(...parseId3v2Fields(bytes, tag));
      } catch { /* битый тег — просто пропускаем */ }
      start += tag.totalSize;
      continue;
    }
    if (start + 32 <= bytes.length) {
      const ape = scanApev2At(bytes, start);
      if (ape) {
        blocks++;
        fields.push(...ape.fields);
        start = ape.end;
        continue;
      }
    }
    break;
  }
  return { start, fields, blocks };
}

/**
 * APEv2-заголовок в конкретной позиции.
 * @param {Uint8Array} bytes
 * @param {number} p
 */
function scanApev2At(bytes, p) {
  if (p + 32 > bytes.length) return null;
  const sig = 'APETAGEX';
  for (let i = 0; i < 8; i++) if (bytes[p + i] !== sig.charCodeAt(i)) return null;
  const size = u32le(bytes, p + 12);
  const flags = u32le(bytes, p + 20);
  if ((flags & 0x20000000) === 0) return null; // это футер, а не заголовок
  const total = size + 32;
  if (size < 32 || p + total > bytes.length) return null;
  return { fields: parseApeItems(bytes, p + 32, size - 32), end: p + total };
}

/**
 * Поля тегов в конце файла: ID3v1, APEv2, Lyrics3.
 * @param {Uint8Array} bytes
 * @param {number} [limit] — исходный конец (до которого ищем)
 * @returns {{fields:Array, end:number, tags:Array<string>}}
 */
export function scanTrailingTags(bytes, limit = bytes.length) {
  const fields = [];
  const tags = [];
  let end = limit;
  for (let guard = 0; guard < 5; guard++) {
    let changed = false;
    // ID3v1
    if (end >= 128) {
      const p = end - 128;
      if (bytes[p] === 0x54 && bytes[p + 1] === 0x41 && bytes[p + 2] === 0x47) {
        const v1 = scanId3v1(bytes.subarray(0, end));
        if (v1.found) {
          fields.push(...v1.fields);
          tags.push('ID3v1');
          end = p;
          changed = true;
          continue;
        }
      }
    }
    // APEv2
    const ape = scanApev2(bytes, end);
    if (ape.found && ape.start < end) {
      fields.push(...ape.fields);
      tags.push('APEv2');
      end = ape.start;
      changed = true;
      continue;
    }
    // Lyrics3v2: 'LYRICS200' + 6 цифр длины
    if (end >= 15) {
      const tail = latin1Decode(bytes, end - 9, end);
      if (tail === 'LYRICS200') {
        const sizeStr = latin1Decode(bytes, end - 15, end - 9);
        if (/^\d{6}$/.test(sizeStr)) {
          const size = parseInt(sizeStr, 10);
          const start = end - 15 - size;
          if (start >= 0 && latin1Decode(bytes, start, start + 11) === 'LYRICSBEGIN') {
            tags.push('Lyrics3v2');
            end = start;
            changed = true;
            continue;
          }
        }
      }
      if (tail === 'LYRICSEND') {
        const start = Math.max(0, end - 11 - 5100);
        const idx = latin1Decode(bytes, start, end - 9).lastIndexOf('LYRICSBEGIN');
        if (idx >= 0) {
          tags.push('Lyrics3v1');
          end = start + idx;
          changed = true;
          continue;
        }
      }
    }
    if (!changed) break;
  }
  return { fields: finalizeFields(fields), end, tags };
}

/**
 * Все поля ID3/APE в файле (для generic-эвристики и простых контейнеров).
 * @param {Uint8Array} bytes
 * @param {{leading?:boolean, trailing?:boolean}} [opts]
 */
export function scanAllId3(bytes, opts = {}) {
  const out = [];
  const leading = opts.leading !== false;
  const trailing = opts.trailing !== false;
  if (leading) {
    const head = stripLeadingTagsInfo(bytes);
    out.push(...head.fields);
  }
  if (trailing) {
    const tails = scanTrailingTags(bytes);
    out.push(...tails.fields);
  }
  return finalizeFields(out);
}

export { latin1Encode };
