/**
 * AIFF/AIFC: удаление чанков `ID3 `/`id3 `, `NAME`, `AUTH`, `ANNO`, `COMT`, `(c) `.
 * Звуковые данные (`SSND`, `COMM`, `FVER`, `MARK`, `INST`, `CHAN`, `APPL`) не изменяются.
 * @module formats/aiff
 */

import { u16be, u32be, w32be, latin1Decode, smartDecode, ChunkBuilder } from '../util/bytes.js';
import { field, finalizeFields } from '../util/field.js';
import { readId3v2Header, parseId3v2Fields } from './id3.js';

const NOT_AIFF = 'Файл повреждён или это не AIFF';

/** Чанки, которые удаляются целиком. */
const STRIP_CHUNKS = new Set(['ID3 ', 'id3 ', 'NAME', 'AUTH', 'ANNO', 'COMT', '(c) ']);

/**
 * Разбирает FORM/AIFF.
 * @param {Uint8Array} bytes
 * @returns {{formType:string, chunks:Array<{id:string,start:number,dataStart:number,dataEnd:number,end:number}>}}
 */
export function parseAiff(bytes) {
  if (bytes.length < 12) throw new Error(NOT_AIFF);
  if (latin1Decode(bytes, 0, 4) !== 'FORM') throw new Error(NOT_AIFF);
  const formType = latin1Decode(bytes, 8, 12);
  if (formType !== 'AIFF' && formType !== 'AIFC') throw new Error(NOT_AIFF);
  const chunks = [];
  let pos = 12;
  while (pos + 8 <= bytes.length) {
    const id = latin1Decode(bytes, pos, pos + 4);
    const size = u32be(bytes, pos + 4);
    const dataStart = pos + 8;
    const dataEnd = dataStart + size;
    if (dataEnd > bytes.length) throw new Error('Файл повреждён или обрезан: неожиданный конец AIFF');
    chunks.push({ id, start: pos, dataStart, dataEnd, end: dataEnd + (size & 1) });
    pos = dataEnd + (size & 1);
  }
  if (chunks.length === 0) throw new Error(NOT_AIFF);
  return { formType, chunks };
}

/**
 * Текст из диапазона с обрезкой нулей.
 * @param {Uint8Array} bytes
 * @param {number} start
 * @param {number} end
 */
function textOf(bytes, start, end) {
  let e = Math.min(end, bytes.length);
  while (e > start && bytes[e - 1] === 0) e--;
  if (e <= start) return '';
  return smartDecode(bytes, start, e).replace(/\u0000+$/g, '').trim();
}

/**
 * Поля отчёта AIFF.
 * @param {Uint8Array} bytes
 */
export function scan(bytes) {
  const { chunks } = parseAiff(bytes);
  const out = [];
  for (const ch of chunks) {
    try {
      if (ch.id === 'NAME') {
        const f = field('title', 'Название (NAME)', textOf(bytes, ch.dataStart, ch.dataEnd), 'medium');
        if (f) out.push(f);
      } else if (ch.id === 'AUTH') {
        const f = field('author', 'Автор (AUTH)', textOf(bytes, ch.dataStart, ch.dataEnd), 'high');
        if (f) out.push(f);
      } else if (ch.id === '(c) ') {
        const f = field('copyright', 'Авторские права (c)', textOf(bytes, ch.dataStart, ch.dataEnd), 'high');
        if (f) out.push(f);
      } else if (ch.id === 'ANNO') {
        const f = field('comment', 'Комментарий (ANNO)', textOf(bytes, ch.dataStart, ch.dataEnd), 'medium');
        if (f) out.push(f);
      } else if (ch.id === 'COMT') {
        // numComments(2), затем записи: timeStamp(4), marker(2), count(2), текст
        let p = ch.dataStart + 2;
        if (p <= ch.dataEnd) {
          const num = u16be(bytes, ch.dataStart);
          for (let i = 0; i < num && p + 8 <= ch.dataEnd; i++) {
            const count = u16be(bytes, p + 6);
            const tStart = p + 8;
            const tEnd = Math.min(tStart + count, ch.dataEnd);
            const text = textOf(bytes, tStart, tEnd);
            const f = field('comment', 'Комментарий (COMT)', text, 'medium');
            if (f) out.push(f);
            p = tEnd;
          }
        }
      } else if (ch.id === 'ID3 ' || ch.id === 'id3 ') {
        const data = bytes.subarray(ch.dataStart, ch.dataEnd);
        const tag = readId3v2Header(data, 0);
        if (tag) out.push(...parseId3v2Fields(data, tag));
      }
    } catch { /* битый чанк — пропускаем */ }
  }
  return finalizeFields(out);
}

/**
 * Очистка AIFF/AIFC.
 * @param {Uint8Array} bytes
 */
export function clean(bytes) {
  const { chunks } = parseAiff(bytes);
  const kept = chunks.filter((ch) => !STRIP_CHUNKS.has(ch.id));
  const removed = chunks.length - kept.length;
  if (removed === 0) {
    return { bytes: null, status: 'clean_noop', message: 'Метаданные не найдены — файл не изменён' };
  }
  const builder = new ChunkBuilder();
  builder.push(bytes.subarray(0, 12)); // FORM + размер + тип
  for (const ch of kept) builder.push(bytes.subarray(ch.start, Math.min(ch.end, bytes.length)));
  const result = builder.toBytes();
  w32be(result, 4, Math.min(result.length - 8, 0xffffffff));
  return { bytes: result, status: 'cleaned', message: `Удалено чанков метаданных: ${removed}; звуковые данные не изменены` };
}
