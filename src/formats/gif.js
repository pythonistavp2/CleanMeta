/**
 * GIF: удаление comment extension (0xFE), XMP application extension и ICC (при keepIcc:false)
 * без перекодирования кадров. Кадры и графика копируются байт-в-байт.
 * @module formats/gif
 */

import { latin1Decode, smartDecode, indexOfBytes, ChunkBuilder } from '../util/bytes.js';
import { field, finalizeFields } from '../util/field.js';
import { parseXmpFields } from './xmp.js';

const NOT_GIF = 'Файл повреждён или это не GIF';

/** Волшебный трейлер XMP в GIF: 0x01, 0xFF…0x01, 0x00 (257 байт). */
const XMP_TRAILER = (() => {
  const t = new Uint8Array(257);
  t[0] = 0x01;
  for (let i = 0; i < 255; i++) t[1 + i] = 0xff - i;
  t[256] = 0x00;
  return t;
})();

/**
 * Пропускает цепочку подблоков GIF (length-prefixed), включая терминатор 0.
 * @param {Uint8Array} bytes
 * @param {number} pos
 * @returns {number} позиция после терминатора
 */
function skipSubBlocks(bytes, pos) {
  let p = pos;
  while (p < bytes.length) {
    const size = bytes[p];
    p += 1;
    if (size === 0) return p;
    p += size;
  }
  throw new Error('Файл повреждён или обрезан: неожиданный конец GIF');
}

/**
 * Разбирает GIF на блоки.
 * @param {Uint8Array} bytes
 * @returns {{blocks: Array<{kind:string, start:number, end:number, label?:number, appId?:string, text?:string, xmp?:string, frameEnd?:number}>}}
 */
export function parseGif(bytes) {
  if (bytes.length < 13) throw new Error(NOT_GIF);
  const sig = latin1Decode(bytes, 0, 6);
  if (sig !== 'GIF87a' && sig !== 'GIF89a') throw new Error(NOT_GIF);
  const packed = bytes[10];
  let pos = 13;
  if (packed & 0x80) pos += 3 * (1 << ((packed & 0x07) + 1));
  if (pos > bytes.length) throw new Error('Файл повреждён или обрезан: неожиданный конец GIF');
  const blocks = [];
  let sawTrailer = false;

  while (pos < bytes.length) {
    const start = pos;
    const introducer = bytes[pos];
    if (introducer === 0x3b) {
      blocks.push({ kind: 'trailer', start, end: pos + 1 });
      pos += 1;
      sawTrailer = true;
      break;
    }
    if (introducer === 0x2c) {
      // Image descriptor
      if (pos + 10 > bytes.length) throw new Error('Файл повреждён или обрезан: неожиданный конец GIF');
      const imgPacked = bytes[pos + 9];
      let p = pos + 10;
      if (imgPacked & 0x80) p += 3 * (1 << ((imgPacked & 0x07) + 1));
      if (p + 1 > bytes.length) throw new Error('Файл повреждён или обрезан: неожиданный конец GIF');
      p += 1; // LZW minimum code size
      p = skipSubBlocks(bytes, p);
      blocks.push({ kind: 'image', start, end: p });
      pos = p;
      continue;
    }
    if (introducer === 0x21) {
      if (pos + 2 > bytes.length) throw new Error('Файл повреждён или обрезан: неожиданный конец GIF');
      const label = bytes[pos + 1];
      if (label === 0xfe) {
        // Comment extension: собираем текст
        let p = pos + 2;
        const parts = [];
        while (p < bytes.length) {
          const size = bytes[p];
          p += 1;
          if (size === 0) break;
          if (p + size > bytes.length) throw new Error('Файл повреждён или обрезан: неожиданный конец GIF');
          parts.push(latin1Decode(bytes, p, p + size));
          p += size;
        }
        blocks.push({ kind: 'comment', start, end: p, label, text: parts.join('') });
        pos = p;
        continue;
      }
      if (label === 0xff) {
        // Application extension
        const size = bytes[pos + 2];
        if (size !== 11 || pos + 3 + 11 > bytes.length) throw new Error(NOT_GIF);
        const appId = latin1Decode(bytes, pos + 3, pos + 3 + 11);
        let p = pos + 3 + 11;
        if (appId === 'XMP DataXMP') {
          const trailerAt = indexOfBytes(bytes, XMP_TRAILER, p);
          let end;
          let xmpBytes;
          if (trailerAt >= 0) {
            end = trailerAt + XMP_TRAILER.length;
            xmpBytes = bytes.subarray(p, trailerAt);
          } else {
            // Трейлера нет — ищем конец по следующему блоку не получается; считаем до конца
            end = bytes.length;
            xmpBytes = bytes.subarray(p, bytes.length);
          }
          blocks.push({ kind: 'xmp', start, end, label, appId, xmp: smartDecode(xmpBytes, 0, xmpBytes.length) });
          pos = end;
          continue;
        }
        const end = skipSubBlocks(bytes, p);
        blocks.push({ kind: 'app', start, end, label, appId });
        pos = end;
        continue;
      }
      const end = skipSubBlocks(bytes, pos + 2);
      blocks.push({ kind: 'extension', start, end, label });
      pos = end;
      continue;
    }
    throw new Error(NOT_GIF);
  }
  if (!sawTrailer) throw new Error('Файл повреждён или обрезан: в GIF нет завершающего блока');
  return { blocks };
}

/**
 * Поля отчёта GIF.
 * @param {Uint8Array} bytes
 */
export function scan(bytes) {
  const out = [];
  const { blocks } = parseGif(bytes);
  for (const b of blocks) {
    if (b.kind === 'comment' && b.text) {
      const f = field('comment', 'Комментарий GIF', b.text.trim(), 'medium');
      if (f) out.push(f);
    } else if (b.kind === 'xmp' && b.xmp) {
      const xml = b.xmp.replace(/\u0000+$/g, '');
      out.push(...parseXmpFields(xml));
      if (!parseXmpFields(xml).length) {
        // xmp-блок без RDF — всё равно метаданные
        const f = field('xmp', 'XMP-пакет GIF', `${xml.length} символов`, 'medium');
        if (f) out.push(f);
      }
    }
  }
  return finalizeFields(out);
}

/**
 * Очистка GIF.
 * @param {Uint8Array} bytes
 * @param {{keepIcc?: boolean}} options
 */
export function clean(bytes, options = {}) {
  const keepIcc = options.keepIcc !== false;
  const { blocks } = parseGif(bytes);
  const builder = new ChunkBuilder();
  let removed = 0;
  // Заголовок + логический экран + глобальная палитра
  const packed = bytes[10];
  let headerEnd = 13 + ((packed & 0x80) ? 3 * (1 << ((packed & 0x07) + 1)) : 0);
  builder.push(bytes.subarray(0, headerEnd));
  for (const b of blocks) {
    if (b.kind === 'comment' || b.kind === 'xmp') {
      removed++;
      continue;
    }
    if (b.kind === 'app' && b.appId === 'ICCRGBG1012' && !keepIcc) {
      removed++;
      continue;
    }
    if (b.kind === 'trailer') continue; // добавим в конце
    builder.push(bytes.subarray(b.start, b.end));
  }
  if (removed === 0) {
    return { bytes: null, status: 'clean_noop', message: 'Метаданные не найдены — файл не изменён' };
  }
  builder.push(new Uint8Array([0x3b]));
  return { bytes: builder.toBytes(), status: 'cleaned', message: `Удалено блоков метаданных: ${removed}` };
}
