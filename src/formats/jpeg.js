/**
 * JPEG: побайтовое удаление метаданных без перекодирования.
 * Удаляются APP1 (EXIF, XMP), APP13 (IPTC/Photoshop), COM, APP2 не-ICC, APP3…APP13;
 * ICC (APP2 ICC_PROFILE) сохраняется при `keepIcc`, APP0 (JFIF) и APP14 (Adobe) остаются.
 * @module formats/jpeg
 */

import { u16be, latin1Decode, ChunkBuilder, smartDecode } from '../util/bytes.js';
import { field, finalizeFields } from '../util/field.js';
import { scanExifTiff } from './exif.js';
import { parseXmpFields } from './xmp.js';
import { parsePhotoshopResources, parseIptcFields } from './iptc.js';

const NOT_JPEG = 'Файл повреждён или это не JPEG';
const XMP_HEADER = 'http://ns.adobe.com/xap/1.0/\u0000';
const XMP_EXT_HEADER = 'http://ns.adobe.com/xmp/extension/\u0000';
const ICC_HEADER = 'ICC_PROFILE\u0000';

/** Маркеры без поля длины. */
function isStandalone(marker) {
  return marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7);
}

/**
 * Разбирает JPEG на сегменты. Бросает понятную ошибку при повреждении.
 * @param {Uint8Array} bytes
 * @returns {{segments: Array<object>, trailingStart: number}}
 *  сегмент: `{marker, start, end, payloadStart, payloadEnd, entropyEnd?}`
 */
export function parseJpeg(bytes) {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) throw new Error(NOT_JPEG);
  const segments = [];
  let pos = 2;
  let eoiEnd = -1;
  let guard = 0;

  while (pos < bytes.length) {
    if (guard++ > 100000) throw new Error(NOT_JPEG);
    if (bytes[pos] !== 0xff) throw new Error(NOT_JPEG);
    const start = pos;
    while (pos < bytes.length && bytes[pos] === 0xff) pos++;
    if (pos >= bytes.length) throw new Error('Файл повреждён или обрезан: неожиданный конец JPEG');
    const marker = bytes[pos++];
    if (marker === 0x00) throw new Error(NOT_JPEG);
    if (marker === 0xd9) {
      // EOI
      segments.push({ marker, start, end: pos, payloadStart: pos, payloadEnd: pos });
      eoiEnd = pos;
      break;
    }
    if (isStandalone(marker)) {
      segments.push({ marker, start, end: pos, payloadStart: pos, payloadEnd: pos });
      continue;
    }
    if (pos + 2 > bytes.length) throw new Error('Файл повреждён или обрезан: неожиданный конец JPEG');
    const segLen = u16be(bytes, pos);
    if (segLen < 2) throw new Error(NOT_JPEG);
    const payloadStart = pos + 2;
    const payloadEnd = pos + segLen;
    if (payloadEnd > bytes.length) throw new Error('Файл повреждён или обрезан: неожиданный конец JPEG');
    if (marker === 0xda) {
      // SOS: после заголовка идут сжатые данные до следующего маркера
      let p = payloadEnd;
      let entropyEnd = -1;
      while (p < bytes.length) {
        if (bytes[p] !== 0xff) { p++; continue; }
        let q = p + 1;
        while (q < bytes.length && bytes[q] === 0xff) q++;
        if (q >= bytes.length) break;
        const next = bytes[q];
        if (next === 0x00 || (next >= 0xd0 && next <= 0xd7)) {
          p = q + 1;
          continue;
        }
        entropyEnd = p;
        break;
      }
      if (entropyEnd < 0) throw new Error('Файл повреждён или обрезан: неожиданный конец JPEG');
      segments.push({ marker, start, end: payloadEnd, payloadStart, payloadEnd, entropyEnd, hasEntropy: true });
      pos = entropyEnd;
      continue;
    }
    segments.push({ marker, start, end: payloadEnd, payloadStart, payloadEnd });
    pos = payloadEnd;
  }

  if (eoiEnd < 0) throw new Error('Файл повреждён или обрезан: в JPEG нет маркера конца изображения');
  return { segments, trailingStart: eoiEnd };
}

/**
 * Нужно ли удалить сегмент.
 * @param {Uint8Array} bytes
 * @param {object} seg
 * @param {boolean} keepIcc
 */
function shouldStrip(bytes, seg, keepIcc) {
  const m = seg.marker;
  if (m === 0xfe) return true; // COM
  if (m === 0xe1) return true; // APP1: EXIF, XMP, extended XMP
  if (m === 0xe2) {
    // APP2: ICC_PROFILE оставляем при keepIcc, остальное (MPF и пр.) — метаданные
    const isIcc = seg.payloadEnd - seg.payloadStart >= ICC_HEADER.length
      && latin1Decode(bytes, seg.payloadStart, seg.payloadStart + ICC_HEADER.length) === ICC_HEADER;
    return !(isIcc && keepIcc);
  }
  if (m === 0xee) return false; // APP14 Adobe — нужен для цветовой трансформации
  if (m === 0xe0) return false; // APP0 JFIF
  if (m >= 0xe3 && m <= 0xef) return true; // APP3..APP13, APP15 — метаданные
  return false;
}

/**
 * Поля отчёта JPEG.
 * @param {Uint8Array} bytes
 * @returns {Array<{kind:string,name:string,value:string,risk:string}>}
 */
export function scan(bytes) {
  const out = [];
  let parsed;
  try {
    parsed = parseJpeg(bytes);
  } catch (e) {
    throw new Error(e && e.message ? e.message : NOT_JPEG);
  }
  for (const seg of parsed.segments) {
    const p = seg.payloadStart;
    const pe = seg.payloadEnd;
    const payload = bytes.subarray(p, pe);
    if (seg.marker === 0xe1) {
      if (payload.length > 6 && latin1Decode(payload, 0, 6) === 'Exif\u0000\u0000') {
        out.push(...scanExifTiff(payload.subarray(6)));
      } else if (payload.length > XMP_HEADER.length && latin1Decode(payload, 0, XMP_HEADER.length) === XMP_HEADER) {
        const xml = smartDecode(payload, XMP_HEADER.length, payload.length);
        out.push(...parseXmpFields(xml));
      } else if (payload.length > XMP_EXT_HEADER.length && latin1Decode(payload, 0, XMP_EXT_HEADER.length) === XMP_EXT_HEADER) {
        const f = field('xmp', 'Расширенный XMP (Extended XMP)', `${payload.length - XMP_EXT_HEADER.length} байт`, 'medium');
        if (f) out.push(f);
      }
    } else if (seg.marker === 0xed) {
      const res = parsePhotoshopResources(payload);
      if (res.iptc) out.push(...parseIptcFields(res.iptc));
      if (res.xmp) out.push(...parseXmpFields(smartDecode(res.xmp, 0, res.xmp.length)));
    } else if (seg.marker === 0xfe) {
      const text = smartDecode(bytes, p, pe).replace(/\u0000/g, ' ').trim();
      const f = field('comment', 'Комментарий (COM)', text, 'medium');
      if (f) out.push(f);
    }
  }
  return finalizeFields(out);
}

/**
 * Очистка JPEG.
 * @param {Uint8Array} bytes
 * @param {{keepIcc?: boolean}} options
 * @returns {{bytes: Uint8Array|null, status: 'cleaned'|'clean_noop', message?: string}}
 */
export function clean(bytes, options = {}) {
  const keepIcc = options.keepIcc !== false;
  const parsed = parseJpeg(bytes);
  const builder = new ChunkBuilder();
  builder.push(bytes.subarray(0, 2)); // SOI
  let removed = 0;
  for (const seg of parsed.segments) {
    if (seg.marker === 0xd9) continue; // EOI добавим в конце
    if (shouldStrip(bytes, seg, keepIcc)) {
      removed++;
      continue;
    }
    builder.push(bytes.subarray(seg.start, seg.end));
    if (seg.hasEntropy) builder.push(bytes.subarray(seg.payloadEnd, seg.entropyEnd));
  }
  if (removed === 0) {
    return { bytes: null, status: 'clean_noop', message: 'Метаданные не найдены — файл не изменён' };
  }
  builder.push(new Uint8Array([0xff, 0xd9]));
  return { bytes: builder.toBytes(), status: 'cleaned', message: `Удалено блоков метаданных: ${removed}` };
}
