/**
 * WebP: удаление чанков EXIF и XMP с правкой флагов VP8X и размера RIFF.
 * Сжатые данные изображения (VP8/VP8L/ALPH/ANMF) не трогаются.
 * @module formats/webp
 */

import { u32le, w32le, latin1Decode, smartDecode, ChunkBuilder } from '../util/bytes.js';
import { finalizeFields, field } from '../util/field.js';
import { scanExifTiff } from './exif.js';
import { parseXmpFields } from './xmp.js';

const NOT_WEBP = 'Файл повреждён или это не WebP';

/** Флаги VP8X. */
const FLAG_ICC = 0x20;
const FLAG_EXIF = 0x08;
const FLAG_XMP = 0x04;

/**
 * Разбирает RIFF/WEBP.
 * @param {Uint8Array} bytes
 * @returns {{chunks: Array<{fourcc:string, start:number, end:number, dataStart:number, dataEnd:number}>, sizeField:number}}
 */
export function parseWebp(bytes) {
  if (bytes.length < 12) throw new Error(NOT_WEBP);
  if (latin1Decode(bytes, 0, 4) !== 'RIFF' || latin1Decode(bytes, 8, 12) !== 'WEBP') throw new Error(NOT_WEBP);
  const sizeField = u32le(bytes, 4);
  const limit = Math.min(bytes.length, 8 + sizeField);
  const chunks = [];
  let pos = 12;
  while (pos + 8 <= limit) {
    const fourcc = latin1Decode(bytes, pos, pos + 4);
    const size = u32le(bytes, pos + 4);
    const dataStart = pos + 8;
    const dataEnd = dataStart + size;
    if (dataEnd > bytes.length) throw new Error('Файл повреждён или обрезан: неожиданный конец WebP');
    chunks.push({ fourcc, start: pos, end: dataEnd + (size & 1), dataStart, dataEnd });
    pos = dataEnd + (size & 1);
  }
  if (chunks.length === 0) throw new Error(NOT_WEBP);
  return { chunks, sizeField };
}

/**
 * Поля отчёта WebP.
 * @param {Uint8Array} bytes
 */
export function scan(bytes) {
  const out = [];
  const { chunks } = parseWebp(bytes);
  for (const ch of chunks) {
    try {
      if (ch.fourcc === 'EXIF') {
        let data = bytes.subarray(ch.dataStart, ch.dataEnd);
        if (data.length > 6 && latin1Decode(data, 0, 6) === 'Exif\u0000\u0000') data = data.subarray(6);
        out.push(...scanExifTiff(data));
      } else if (ch.fourcc === 'XMP ') {
        const xml = smartDecode(bytes, ch.dataStart, ch.dataEnd);
        out.push(...parseXmpFields(xml));
      }
    } catch {
      /* битый чанк — пропускаем */
    }
  }
  return finalizeFields(out);
}

/**
 * Очистка WebP.
 * @param {Uint8Array} bytes
 * @param {{keepIcc?: boolean}} options
 */
export function clean(bytes, options = {}) {
  const keepIcc = options.keepIcc !== false;
  const { chunks } = parseWebp(bytes);
  const builder = new ChunkBuilder();
  const header = new Uint8Array(12);
  header.set(bytes.subarray(0, 8), 0);
  header.set(bytes.subarray(8, 12), 8);
  builder.push(header);
  let removed = 0;
  let bodyLen = 0;

  // Сначала определяем, что удаляем, чтобы правильно поправить флаги VP8X
  const hasExif = chunks.some((c) => c.fourcc === 'EXIF');
  const hasXmp = chunks.some((c) => c.fourcc === 'XMP ');
  const hasIcc = chunks.some((c) => c.fourcc === 'ICCP');
  for (const ch of chunks) {
    if (ch.fourcc === 'EXIF' || ch.fourcc === 'XMP ') {
      removed++;
      continue;
    }
    if (ch.fourcc === 'ICCP' && !keepIcc) {
      removed++;
      continue;
    }
    if (ch.fourcc === 'VP8X' && ch.dataEnd - ch.dataStart >= 1) {
      const chunkBytes = bytes.slice(ch.start, Math.min(ch.end, ch.dataStart + (ch.dataEnd - ch.dataStart)));
      // флаги: dataStart — первый байт данных
      const flagsOffsetInChunk = ch.dataStart - ch.start;
      let flags = chunkBytes[flagsOffsetInChunk];
      // EXIF- и XMP-чанки удаляются всегда — сбрасываем оба флага целиком.
      // (Раньше условие было перевёрнуто: флаг снимался только при отсутствии чанка,
      //  и в результате очищенный файл ссылался на уже удалённые блоки.)
      flags &= ~(FLAG_EXIF | FLAG_XMP);
      if (!keepIcc || !hasIcc) flags &= ~FLAG_ICC;
      chunkBytes[flagsOffsetInChunk] = flags & 0xff;
      builder.push(chunkBytes);
      bodyLen += chunkBytes.length;
      continue;
    }
    const raw = bytes.slice(ch.start, ch.end);
    builder.push(raw);
    bodyLen += raw.length;
  }
  // если чанк был обрезан по границе данных (нечётный размер без паддинга)
  if (removed === 0) {
    return { bytes: null, status: 'clean_noop', message: 'Метаданные не найдены — файл не изменён' };
  }
  const result = builder.toBytes();
  // Размер RIFF = длина файла − 8 (пересчитываем по факту)
  w32le(result, 4, result.length - 8);
  return { bytes: result, status: 'cleaned', message: `Удалено чанков метаданных: ${removed}` };
}
