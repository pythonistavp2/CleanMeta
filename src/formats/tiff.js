/**
 * TIFF: пересборка IFD-структуры без перекодирования пикселей.
 *
 * Новые IFD пишутся в конец файла, заголовок переводится на новый IFD0,
 * цепочка страниц (next IFD) сохраняется. StripOffsets/StripByteCounts и все
 * прочие «полезные» теги указывают на исходные данные. Старые таблицы IFD
 * и значения удалённых тегов (включая Exif-IFD, GPS-IFD и превью-миниатюру)
 * затираются нулями.
 * @module formats/tiff
 */

import { u16be, u16le, u32be, u32le, w16be, w16le, w32be, w32le, ChunkBuilder } from '../util/bytes.js';
import { scanExifTiff, parseTiffHeader, readIfdRaw, readEntryValues, TAG } from './exif.js';

/** Теги, которые удаляются из любых IFD. */
const REMOVE_TAGS = new Set([
  // Имена/описания/авторы/ПО/даты
  269, 270, 271, 272, 285, 305, 306, 315, 316, 33432,
  // Exif/GPS/Interop указатели и служебные
  34665, 34853, 40965,
  // XMP / IPTC / Photoshop / прочие встроенные блоки
  700, 33723, 34377, 37724, 37395, 32781,
  // Рейтинги и Windows-теги
  18246, 18249, 40093, 40094, 40095, 40096,
  // Даты/комментарии/серийники (если лежат прямо в IFD0)
  36867, 36868, 36880, 36881, 36882, 37510,
  42016, 42032, 42033, 42034, 42035, 42036, 42037,
  // Геопривязка (GeoTIFF/GDAL) — координаты места
  33550, 33922, 34264, 34735, 34736, 34737, 42112, 42113,
]);

const THUMB_OFFSET_TAG = TAG.JPEGInterchangeFormat;
const THUMB_LENGTH_TAG = TAG.JPEGInterchangeFormatLength;

/**
 * Поля отчёта TIFF (IFD0, Exif, GPS, под-IFD, XMP/IPTC-теги).
 * @param {Uint8Array} bytes
 */
export function scan(bytes) {
  return scanExifTiff(bytes, { maxIfds: 32 });
}

/**
 * Очистка TIFF.
 * @param {Uint8Array} bytes
 * @param {{keepIcc?: boolean}} options
 */
export function clean(bytes, options = {}) {
  const keepIcc = options.keepIcc !== false;
  const header = parseTiffHeader(bytes);
  const le = header.le;
  const r16 = (o) => (le ? u16le(bytes, o) : u16be(bytes, o));
  const r32 = (o) => (le ? u32le(bytes, o) : u32be(bytes, o));
  const w16 = (arr, o, v) => (le ? w16le(arr, o, v) : w16be(arr, o, v));
  const w32 = (arr, o, v) => (le ? w32le(arr, o, v) : w32be(arr, o, v));

  /** @type {Array<[number, number]>} диапазоны для затирания в исходной части файла */
  const zeroRanges = [];
  const zero = (start, end) => {
    const s = Math.max(0, Math.min(start, bytes.length));
    const e = Math.max(s, Math.min(end, bytes.length));
    if (e > s) zeroRanges.push([s, e]);
  };
  const ifdCache = new Map();
  const getIfd = (off) => {
    if (!ifdCache.has(off)) ifdCache.set(off, readIfdRaw(bytes, off, le));
    return ifdCache.get(off);
  };
  const numbersOf = (entry) => {
    try {
      const v = readEntryValues(bytes, le, entry);
      return v && v.kind === 'numbers' ? v.value : null;
    } catch {
      return null;
    }
  };

  const zeroed = new Set();
  /**
   * Полностью затирает IFD (таблицу и значения его тегов) — для Exif/GPS/превью/под-IFD.
   * @param {number} offset
   * @param {number} depth
   */
  function zeroIfdDeep(offset, depth = 0) {
    if (!offset || depth > 8 || zeroed.has(offset) || offset >= bytes.length) return;
    zeroed.add(offset);
    let ifd;
    try {
      ifd = getIfd(offset);
    } catch {
      return;
    }
    zero(ifd.offset, ifd.end);
    let thumbLen = 0;
    let thumbOff = 0;
    for (const e of ifd.entries) {
      if (e.tag === THUMB_LENGTH_TAG) {
        const v = numbersOf(e);
        if (v && v.length) thumbLen = v[0] || 0;
        continue;
      }
      if (e.tag === THUMB_OFFSET_TAG) {
        const v = numbersOf(e);
        if (v && v.length) thumbOff = v[0] || 0;
        continue;
      }
      if (e.tag === TAG.ExifIFD || e.tag === TAG.GPSIFD || e.tag === TAG.InteropIFD) {
        const v = numbersOf(e);
        if (v) for (const o of v) if (o) zeroIfdDeep(o, depth + 1);
        continue;
      }
      if (e.tag === TAG.SubIFDs) {
        const v = numbersOf(e);
        if (v) for (const o of v) if (o) zeroIfdDeep(o, depth + 1);
      }
      if (e.size > 4 && e.dataOffset + e.size <= bytes.length && e.size <= bytes.length) {
        zero(e.dataOffset, e.dataOffset + e.size);
      }
    }
    if (thumbOff && thumbLen) zero(thumbOff, thumbOff + thumbLen);
    if (ifd.nextOffset && ifd.nextOffset < bytes.length) zeroIfdDeep(ifd.nextOffset, depth + 1);
  }

  const seen = new Set();
  let removedCount = 0;

  /**
   * Строит план нового IFD (и его под-IFD).
   * @param {number} offset
   * @param {boolean} inChain — является ли IFD звеном основной цепочки страниц
   * @param {number} depth
   * @returns {object|null}
   */
  function buildNode(offset, inChain, depth) {
    if (!offset || offset >= bytes.length || seen.has(offset) || depth > 8) return null;
    seen.add(offset);
    let ifd;
    try {
      ifd = getIfd(offset);
    } catch {
      return null;
    }
    // IFD с JPEG-превью (IFD1 у камер) — удаляем целиком: внутри миниатюры тоже бывают метаданные
    if (ifd.entries.some((e) => e.tag === THUMB_OFFSET_TAG)) {
      zeroIfdDeep(offset, depth);
      removedCount++;
      return null;
    }
    const node = { oldOffset: offset, entries: [], next: null, newOffset: 0 };
    zero(ifd.offset, ifd.end);

    for (const e of ifd.entries) {
      if (e.tag === TAG.ExifIFD || e.tag === TAG.GPSIFD || e.tag === TAG.InteropIFD) {
        const v = numbersOf(e);
        if (v) for (const o of v) if (o) zeroIfdDeep(o, depth + 1);
        removedCount++;
        continue;
      }
      if (e.tag === TAG.SubIFDs) {
        const v = numbersOf(e) || [];
        const children = [];
        for (const o of v) {
          const c = buildNode(o, false, depth + 1);
          if (c) children.push(c);
        }
        if (e.size > 4) zero(e.dataOffset, e.dataOffset + e.size);
        if (children.length) node.entries.push({ tag: e.tag, type: 4, count: children.length, subNodes: children });
        else removedCount++;
        continue;
      }
      if (e.tag === THUMB_LENGTH_TAG) {
        removedCount++;
        continue;
      }
      if (REMOVE_TAGS.has(e.tag) || (e.tag === TAG.ICC && !keepIcc)) {
        if (e.size > 4 && e.dataOffset + e.size <= bytes.length) zero(e.dataOffset, e.dataOffset + e.size);
        removedCount++;
        continue;
      }
      // Оставляем тег как есть: inline-байты или ссылка на прежнее значение
      node.entries.push({
        tag: e.tag,
        type: e.type,
        count: e.count,
        inline: e.size <= 4 ? bytes.slice(e.valueFieldOffset, e.valueFieldOffset + 4) : null,
        reuseOffset: e.size > 4 ? e.dataOffset : null,
      });
    }
    node.entries.sort((a, b) => a.tag - b.tag);
    if (inChain && ifd.nextOffset) node.next = buildNode(ifd.nextOffset, true, depth);
    return node;
  }

  const root = buildNode(header.ifd0, true, 0);
  if (!root) throw new Error('Файл повреждён или это не TIFF: не удалось прочитать IFD0');
  if (removedCount === 0) {
    return { bytes: null, status: 'clean_noop', message: 'Метаданные не найдены — файл не изменён' };
  }

  // Пост-порядок: под-IFD раньше родителей, звенья цепочки — по порядку
  const order = [];
  const visit = (node) => {
    for (const e of node.entries) {
      if (e.subNodes) for (const c of e.subNodes) visit(c);
    }
    order.push(node);
  };
  for (let n = root; n; n = n.next) visit(n);

  // Размещение: каждый IFD = таблица (2 + 12n + 4) + значения-массивы (для SubIFDs)
  let cursor = bytes.length + (bytes.length % 2);
  for (const node of order) {
    node.newOffset = cursor;
    const tableSize = 2 + 12 * node.entries.length + 4;
    let valueCursor = cursor + tableSize;
    for (const e of node.entries) {
      if (e.subNodes) {
        e.count = e.subNodes.length;
        if (e.subNodes.length > 1) {
          e.valueOffset = valueCursor;
          valueCursor += e.subNodes.length * 4;
        }
      }
    }
    cursor = valueCursor + (valueCursor % 2);
    node.totalSize = cursor - node.newOffset;
  }

  // Сборка результата
  const builder = new ChunkBuilder();
  builder.push(bytes);
  if (cursor > bytes.length) builder.push(new Uint8Array(cursor - bytes.length));
  const out = builder.toBytes();

  for (const node of order) {
    let p = node.newOffset;
    w16(out, p, node.entries.length);
    p += 2;
    for (const e of node.entries) {
      w16(out, p, e.tag);
      w16(out, p + 2, e.type);
      w32(out, p + 4, e.count);
      if (e.subNodes) {
        if (e.subNodes.length === 1) w32(out, p + 8, e.subNodes[0].newOffset);
        else w32(out, p + 8, e.valueOffset);
      } else if (e.reuseOffset !== null) {
        w32(out, p + 8, e.reuseOffset);
      } else if (e.inline) {
        out.set(e.inline, p + 8);
      } else {
        w32(out, p + 8, 0);
      }
      p += 12;
    }
    w32(out, p, node.next ? node.next.newOffset : 0);
    // Значения-массивы SubIFDs
    for (const e of node.entries) {
      if (e.subNodes && e.subNodes.length > 1) {
        let q = e.valueOffset;
        for (const c of e.subNodes) {
          w32(out, q, c.newOffset);
          q += 4;
        }
      }
    }
  }

  // Затираем старые структуры метаданных
  for (const [s, e] of zeroRanges) {
    for (let i = s; i < e; i++) out[i] = 0;
  }
  // Заголовок → новый IFD0
  w32(out, 4, root.newOffset);

  return {
    bytes: out,
    status: 'cleaned',
    message: `Удалено тегов метаданных: ${removedCount}`,
  };
}
