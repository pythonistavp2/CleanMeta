/**
 * Эвристика для неизвестных форматов: затирание встроенных блоков метаданных
 * **на месте**, без изменения размера и смещений файла.
 *
 * Ищутся: XMP-пакеты (`<?xpacket begin … <?xpacket end…` / `<x:xmpmeta>…</x:xmpmeta>`),
 * EXIF-блоки (`Exif\0\0` + TIFF-заголовок, а также встроенные TIFF-структуры с EXIF-тегами),
 * ID3v2 в начале файла, ID3v1 в конце.
 * Отключается опцией `scrubUnknown:false`.
 * @module formats/generic
 */

import { indexOfBytes, latin1Decode, smartDecode } from '../util/bytes.js';
import { field, finalizeFields } from '../util/field.js';
import { scanExifTiff, scanExifBlock, tiffMetadataExtent, parseTiffHeader } from './exif.js';
import { parseXmpFields } from './xmp.js';
import { readId3v2Header, parseId3v2Fields, scanId3v1 } from './id3.js';

const XMP_START_1 = '<?xpacket begin';
const XMP_END_1 = '<?xpacket end';
const XMP_START_2 = '<x:xmpmeta';
const XMP_END_2 = '</x:xmpmeta>';
const EXIF_SIG = 'Exif\u0000\u0000';

/**
 * Поиск XMP-пакетов.
 * @param {Uint8Array} bytes
 * @returns {Array<{kind:string, start:number, end:number, fill:number, text:string}>}
 */
function findXmp(bytes) {
  const blocks = [];
  const push = (start, end) => {
    let e = end;
    // захватим закрывающий '?>' у инструкции xpacket end
    if (e < bytes.length && latin1Decode(bytes, e, e + 2) === '?>') e += 2;
    const text = smartDecode(bytes, start, e);
    blocks.push({ kind: 'xmp', start, end: e, fill: 0x20, text });
  };
  // Вариант 1: <?xpacket begin ... <?xpacket end="w"?>
  let from = 0;
  for (let guard = 0; guard < 64; guard++) {
    const s = indexOfBytes(bytes, XMP_START_1, from);
    if (s < 0) break;
    const e = indexOfBytes(bytes, XMP_END_1, s);
    if (e < 0) { from = s + XMP_START_1.length; continue; }
    let end = e;
    const gt = indexOfBytes(bytes, '?>', e);
    if (gt >= 0 && gt - e <= 64) end = gt + 2; else end = e + XMP_END_1.length;
    push(s, end);
    from = end;
  }
  if (blocks.length > 0) return blocks;
  // Вариант 2: <x:xmpmeta ... </x:xmpmeta>
  from = 0;
  for (let guard = 0; guard < 64; guard++) {
    const s = indexOfBytes(bytes, XMP_START_2, from);
    if (s < 0) break;
    const e = indexOfBytes(bytes, XMP_END_2, s);
    if (e < 0) break;
    push(s, e + XMP_END_2.length);
    from = e + XMP_END_2.length;
  }
  return blocks;
}

/**
 * Поиск EXIF-блоков (`Exif\0\0` + TIFF и «голых» TIFF-структур с EXIF-полями).
 * @param {Uint8Array} bytes
 * @returns {Array<{kind:string, start:number, end:number, fill:number, fields:Array, sub:Uint8Array}>}
 */
function findExif(bytes) {
  const blocks = [];
  // 1) Exif\0\0 + TIFF
  let from = 0;
  for (let guard = 0; guard < 64; guard++) {
    const s = indexOfBytes(bytes, EXIF_SIG, from);
    if (s < 0) break;
    from = s + 6;
    const tiffStart = s + 6;
    if (tiffStart + 8 > bytes.length) break;
    try {
      const h = parseTiffHeader(bytes.subarray(tiffStart));
      if (!h) continue;
      const ext = tiffMetadataExtent(bytes.subarray(tiffStart));
      if (ext <= 0) continue;
      const end = tiffStart + ext;
      blocks.push({ kind: 'exif', start: s, end, fill: 0x00, fields: scanExifBlock(bytes.subarray(s, end)), sub: bytes.subarray(s, end) });
      from = end;
    } catch { /* не наш блок */ }
  }
  if (blocks.length > 0) return blocks;

  // 2) «Голый» TIFF-заголовок внутри неизвестного файла
  from = 0;
  for (let guard = 0; guard < 32; guard++) {
    let s = -1;
    const i1 = indexOfBytes(bytes, [0x49, 0x49, 0x2a, 0x00], from);
    const i2 = indexOfBytes(bytes, [0x4d, 0x4d, 0x00, 0x2a], from);
    if (i1 < 0 && i2 < 0) break;
    s = i1 < 0 ? i2 : (i2 < 0 ? i1 : Math.min(i1, i2));
    from = s + 4;
    if (s + 8 > bytes.length) break;
    try {
      const h = parseTiffHeader(bytes.subarray(s));
      void h;
      const ext = tiffMetadataExtent(bytes.subarray(s));
      if (ext < 8) continue;
      const fields = scanExifTiff(bytes.subarray(s, s + ext), { maxIfds: 4 });
      if (fields.length === 0) continue;
      blocks.push({ kind: 'exif', start: s, end: s + ext, fill: 0x00, fields, sub: bytes.subarray(s, s + ext) });
      from = s + ext;
    } catch { /* не TIFF */ }
  }
  return blocks;
}

/**
 * Все блоки метаданных, которые эвристика умеет затирать.
 * @param {Uint8Array} bytes
 * @returns {Array<object>}
 */
export function findGenericBlocks(bytes) {
  const blocks = [];
  for (const b of findXmp(bytes)) blocks.push(b);
  for (const b of findExif(bytes)) blocks.push(b);
  // ID3v2 в начале
  const tag = readId3v2Header(bytes, 0);
  if (tag) {
    let fields = [];
    try {
      fields = parseId3v2Fields(bytes, tag);
    } catch { fields = []; }
    blocks.push({ kind: 'id3v2', start: 0, end: tag.totalSize, fill: 0x00, fields });
  }
  // ID3v1 в конце
  const v1 = scanId3v1(bytes);
  if (v1.found) {
    blocks.push({ kind: 'id3v1', start: v1.start, end: bytes.length, fill: 0x20, fields: v1.fields });
  }
  // Убираем перекрытия и сортируем
  blocks.sort((a, b) => a.start - b.start || b.end - a.end);
  const merged = [];
  for (const b of blocks) {
    const last = merged[merged.length - 1];
    if (last && b.start < last.end) {
      if (b.end > last.end) last.end = b.end;
      if (!last.fields && b.fields) last.fields = b.fields;
      continue;
    }
    merged.push({ ...b });
  }
  return merged;
}

/**
 * Поля отчёта для неизвестного файла (эвристика).
 * @param {Uint8Array} bytes
 */
export function scan(bytes) {
  const blocks = findGenericBlocks(bytes);
  const out = [];
  for (const b of blocks) {
    if (b.kind === 'xmp') {
      const xmpFields = parseXmpFields(b.text);
      if (xmpFields.length) out.push(...xmpFields);
      else {
        const f = field('xmp', 'XMP-пакет', `${b.text.length} символов по смещению ${b.start}`, 'medium');
        if (f) out.push(f);
      }
    } else if (b.kind === 'exif') {
      if (b.fields && b.fields.length) out.push(...b.fields);
      else {
        const f = field('other', 'EXIF-блок', `смещение ${b.start}, ${b.end - b.start} байт`, 'high');
        if (f) out.push(f);
      }
    } else if (b.kind === 'id3v2') {
      if (b.fields && b.fields.length) out.push(...b.fields);
      const f = field('other', 'ID3v2-тег в начале файла', `${b.end} байт`, 'medium');
      if (f && (!b.fields || b.fields.length === 0)) out.push(f);
    } else if (b.kind === 'id3v1') {
      if (b.fields && b.fields.length) out.push(...b.fields);
      else {
        const f = field('other', 'ID3v1-тег в конце файла', '128 байт', 'medium');
        if (f) out.push(f);
      }
    }
  }
  return finalizeFields(out);
}

/**
 * Очистка неизвестного файла: затирание блоков на месте.
 * @param {Uint8Array} bytes
 * @param {{scrubUnknown?: boolean}} [options]
 * @returns {{bytes: Uint8Array|null, status: 'cleaned'|'clean_noop', message: string}}
 */
export function clean(bytes, options = {}) {
  if (options.scrubUnknown === false) {
    return {
      bytes: null,
      status: 'clean_noop',
      message: 'Зачистка метаданных в неизвестных форматах отключена в настройках — файл не изменён',
    };
  }
  const blocks = findGenericBlocks(bytes);
  if (blocks.length === 0) {
    return { bytes: null, status: 'clean_noop', message: 'Метаданные не найдены — файл не изменён' };
  }
  const out = bytes.slice();
  const kinds = [];
  for (const b of blocks) {
    const start = Math.max(0, Math.min(b.start, out.length));
    const end = Math.max(start, Math.min(b.end, out.length));
    out.fill(b.fill, start, end);
    kinds.push(b.kind === 'xmp' ? 'XMP' : b.kind === 'exif' ? 'EXIF' : b.kind === 'id3v2' ? 'ID3v2' : 'ID3v1');
  }
  return {
    bytes: out,
    status: 'cleaned',
    message: `Метаданные зачищены эвристически (блоков: ${blocks.length} — ${[...new Set(kinds)].join(', ')}). Размер файла не изменён`,
  };
}
