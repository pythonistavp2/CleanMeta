/**
 * PNG: удаление текстовых чанков и EXIF без перекодирования пикселей (IDAT не трогается).
 * Удаляются tEXt, zTXt, iTXt, eXIf, tIME; iCCP — только при `keepIcc:false`.
 * @module formats/png
 */

import { u32be, latin1Decode, smartDecode, crc32, ChunkBuilder } from '../util/bytes.js';
import { field, finalizeFields } from '../util/field.js';
import { zlibInflate } from '../util/inflate.js';
import { scanExifTiff } from './exif.js';
import { parseXmpFields } from './xmp.js';

const PNG_SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const NOT_PNG = 'Файл повреждён или это не PNG';

const TEXT_KEYWORDS = {
  author: ['author', 'Автор', 'high'],
  title: ['title', 'Заголовок', 'medium'],
  description: ['description', 'Описание', 'medium'],
  copyright: ['copyright', 'Авторские права', 'high'],
  'creation time': ['date', 'Дата создания', 'medium'],
  software: ['software', 'Программа', 'medium'],
  'disclaimer': ['comment', 'Отказ от гарантий', 'low'],
  warning: ['comment', 'Предупреждение', 'low'],
  source: ['other', 'Источник', 'medium'],
  comment: ['comment', 'Комментарий', 'medium'],
};

/**
 * Разбирает чанки PNG.
 * @param {Uint8Array} bytes
 * @returns {{chunks: Array<{type:string, start:number, end:number, dataStart:number, dataEnd:number, data:Uint8Array}>, end:number}}
 */
export function parsePng(bytes) {
  if (bytes.length < 8) throw new Error(NOT_PNG);
  for (let i = 0; i < 8; i++) if (bytes[i] !== PNG_SIG[i]) throw new Error(NOT_PNG);
  const chunks = [];
  let pos = 8;
  let sawIend = false;
  while (pos + 8 <= bytes.length) {
    const length = u32be(bytes, pos);
    const type = latin1Decode(bytes, pos + 4, pos + 8);
    const dataStart = pos + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > bytes.length) throw new Error('Файл повреждён или обрезан: неожиданный конец PNG');
    chunks.push({ type, start: pos, end: dataEnd + 4, dataStart, dataEnd, data: bytes.subarray(dataStart, dataEnd) });
    pos = dataEnd + 4;
    if (type === 'IEND') {
      sawIend = true;
      break;
    }
  }
  if (!sawIend) throw new Error('Файл повреждён или обрезан: в PNG нет чанка IEND');
  return { chunks, end: pos };
}

/**
 * Декодирует текст чанка по ключевому слову.
 * @param {string} keyword
 * @param {string} text
 * @param {Array} out
 */
function pushText(keyword, text, out) {
  const kw = keyword.toLowerCase();
  if (kw === 'xml:com.adobe.xmp' || kw === 'raw profile type xmp') {
    out.push(...parseXmpFields(text));
    return;
  }
  if (kw.startsWith('raw profile type')) {
    const f = field('other', `Профиль PNG (${keyword})`, `${text.length} символов`, 'low');
    if (f) out.push(f);
    return;
  }
  const info = TEXT_KEYWORDS[kw];
  if (info) {
    const f = field(info[0], info[1], text, info[2]);
    if (f) out.push(f);
    return;
  }
  const f = field('other', `PNG: ${keyword}`, text, 'medium');
  if (f) out.push(f);
}

/**
 * Поля отчёта PNG.
 * @param {Uint8Array} bytes
 */
export function scan(bytes) {
  const out = [];
  const { chunks } = parsePng(bytes);
  for (const ch of chunks) {
    try {
      if (ch.type === 'tEXt') {
        const data = ch.data;
        const zero = data.indexOf(0);
        if (zero < 0) continue;
        const keyword = latin1Decode(data, 0, zero);
        const text = latin1Decode(data, zero + 1, data.length);
        pushText(keyword, text.trim(), out);
      } else if (ch.type === 'zTXt') {
        const data = ch.data;
        const zero = data.indexOf(0);
        if (zero < 0 || zero + 2 > data.length) continue;
        const keyword = latin1Decode(data, 0, zero);
        const text = smartDecode(zlibInflate(data.subarray(zero + 2)));
        pushText(keyword, text.trim(), out);
      } else if (ch.type === 'iTXt') {
        const data = ch.data;
        const zero = data.indexOf(0);
        if (zero < 0 || zero + 3 > data.length) continue;
        const keyword = latin1Decode(data, 0, zero);
        const compFlag = data[zero + 1];
        // compMethod = data[zero+2], затем languageTag\0 translatedKeyword\0 text
        let p = zero + 3;
        while (p < data.length && data[p] !== 0) p++;
        p++;
        while (p < data.length && data[p] !== 0) p++;
        p++;
        const raw = data.subarray(p);
        const text = compFlag === 1 ? smartDecode(zlibInflate(raw)) : smartDecode(raw);
        pushText(keyword, text.trim(), out);
      } else if (ch.type === 'eXIf') {
        let data = ch.data;
        if (data.length > 6 && latin1Decode(data, 0, 6) === 'Exif\u0000\u0000') data = data.subarray(6);
        out.push(...scanExifTiff(data));
      } else if (ch.type === 'tIME') {
        if (ch.data.length >= 7) {
          const year = (ch.data[0] << 8) | ch.data[1];
          const d = `${year}-${String(ch.data[2]).padStart(2, '0')}-${String(ch.data[3]).padStart(2, '0')} ${String(ch.data[4]).padStart(2, '0')}:${String(ch.data[5]).padStart(2, '0')}:${String(ch.data[6]).padStart(2, '0')}`;
          const f = field('date', 'Дата изменения (tIME)', d, 'medium');
          if (f) out.push(f);
        }
      }
    } catch {
      /* битый текстовый чанк — пропускаем */
    }
  }
  return finalizeFields(out);
}

/**
 * Очистка PNG.
 * @param {Uint8Array} bytes
 * @param {{keepIcc?: boolean}} options
 */
export function clean(bytes, options = {}) {
  const keepIcc = options.keepIcc !== false;
  const { chunks } = parsePng(bytes);
  const strip = new Set(['tEXt', 'zTXt', 'iTXt', 'eXIf', 'tIME', 'dSIG']);
  if (!keepIcc) strip.add('iCCP');
  const builder = new ChunkBuilder();
  builder.push(bytes.subarray(0, 8));
  let removed = 0;
  for (const ch of chunks) {
    if (strip.has(ch.type)) {
      removed++;
      continue;
    }
    builder.push(bytes.subarray(ch.start, ch.end));
  }
  if (removed === 0) {
    return { bytes: null, status: 'clean_noop', message: 'Метаданные не найдены — файл не изменён' };
  }
  return { bytes: builder.toBytes(), status: 'cleaned', message: `Удалено чанков метаданных: ${removed}` };
}

/** Хелпер для тестов: CRC32 чанка. */
export function pngChunkCrc(bytes, chunk) {
  return crc32(bytes, chunk.start + 4, chunk.dataEnd);
}
