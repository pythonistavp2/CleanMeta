/**
 * Разбор TIFF/EXIF-структур (общий для JPEG, TIFF, WebP, PNG eXIf, generic).
 * Только чтение: используется для отчёта `scan`. Пересборка TIFF — в formats/tiff.js.
 * @module formats/exif
 */

import { u16be, u16le, u32be, u32le, latin1Decode, smartDecode, formatNumber } from '../util/bytes.js';
import { field, finalizeFields, safeTry } from '../util/field.js';
import { parseXmpFields } from './xmp.js';
import { parseIptcFields, parsePhotoshopResources } from './iptc.js';

/** Размеры типов TIFF. */
const TYPE_SIZES = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 6: 1, 7: 1, 8: 2, 9: 4, 10: 8, 11: 4, 12: 8 };

export const TAG = {
  ImageDescription: 270, Make: 271, Model: 272, Software: 305, DateTime: 306,
  Artist: 315, HostComputer: 316, Copyright: 33432, DocumentName: 269, PageName: 285,
  XMP: 700, IPTC: 33723, Photoshop: 34377, ICC: 34675, Rating: 18246, RatingPercent: 18249,
  ExifIFD: 34665, GPSIFD: 34853, InteropIFD: 40965, SubIFDs: 330,
  JPEGInterchangeFormat: 513, JPEGInterchangeFormatLength: 514,
  UserComment: 37510,
  DateTimeOriginal: 36867, DateTimeDigitized: 36868,
  OffsetTime: 36880, OffsetTimeOriginal: 36881, OffsetTimeDigitized: 36882,
  ExposureTime: 33434, FNumber: 33437, ISOSpeed: 34855, FocalLength: 37386,
  ImageUniqueID: 42016, CameraOwnerName: 42032, BodySerialNumber: 42033,
  LensSerialNumber: 42034, LensMake: 42035, LensModel: 42036, LensSpecification: 42037,
  XPAuthor: 40093, XPComment: 40094, XPKeywords: 40095, XPSubject: 40096,
  ImageSourceData: 37724, ImageHistory: 37395, ImageID: 32781,
};

/**
 * Заголовок TIFF.
 * @param {Uint8Array} bytes
 * @returns {{le: boolean, ifd0: number}}
 */
export function parseTiffHeader(bytes) {
  if (bytes.length < 8) throw new Error('TIFF: файл слишком короткий');
  let le;
  if (bytes[0] === 0x49 && bytes[1] === 0x49) le = true;
  else if (bytes[0] === 0x4d && bytes[1] === 0x4d) le = false;
  else throw new Error('TIFF: неверная сигнатура');
  const magic = le ? u16le(bytes, 2) : u16be(bytes, 2);
  if (magic === 43) throw new Error('BigTIFF не поддерживается');
  if (magic !== 42) throw new Error('TIFF: неверная сигнатура');
  const ifd0 = le ? u32le(bytes, 4) : u32be(bytes, 4);
  return { le, ifd0 };
}

/**
 * Читает таблицу IFD «как есть» (смещения относительно начала TIFF-данных).
 * @param {Uint8Array} bytes
 * @param {number} offset
 * @param {boolean} le
 * @returns {{offset:number,count:number,entries:Array<object>,nextOffset:number,end:number}}
 */
export function readIfdRaw(bytes, offset, le) {
  const r16 = (o) => (le ? u16le(bytes, o) : u16be(bytes, o));
  const r32 = (o) => (le ? u32le(bytes, o) : u32be(bytes, o));
  if (offset < 8 || offset + 2 > bytes.length) throw new Error('TIFF: смещение IFD вне файла');
  const count = r16(offset);
  const tableEnd = offset + 2 + count * 12;
  if (tableEnd + 4 > bytes.length) throw new Error('TIFF: таблица IFD обрезана');
  const entries = [];
  for (let i = 0; i < count; i++) {
    const eOff = offset + 2 + i * 12;
    const tag = r16(eOff);
    const type = r16(eOff + 2);
    const cnt = r32(eOff + 4);
    const typeSize = TYPE_SIZES[type] || 1;
    const size = cnt * typeSize;
    const valueFieldOffset = eOff + 8;
    const dataOffset = size <= 4 ? valueFieldOffset : r32(eOff + 8);
    entries.push({ tag, type, count: cnt, entryOffset: eOff, valueFieldOffset, size, dataOffset });
  }
  const nextOffset = r32(tableEnd);
  return { offset, count, entries, nextOffset, end: tableEnd + 4 };
}

/**
 * Значения записи IFD.
 * @param {Uint8Array} bytes
 * @param {boolean} le
 * @param {object} entry — из readIfdRaw
 * @returns {{kind:'ascii'|'numbers'|'bytes', value:any}|null}
 */
export function readEntryValues(bytes, le, entry) {
  const { type, count, dataOffset, size } = entry;
  if (type === 2) {
    // ASCII
    if (dataOffset + count > bytes.length) return null;
    return { kind: 'ascii', value: cleanExifString(latin1Decode(bytes, dataOffset, Math.min(dataOffset + count, bytes.length))) };
  }
  if (type === 7 || type === 1 || type === 6) {
    if (dataOffset + size > bytes.length) return null;
    return { kind: 'bytes', value: bytes.subarray(dataOffset, dataOffset + size) };
  }
  if (count > 4096 || dataOffset + size > bytes.length) return null;
  const r16 = (o) => (le ? u16le(bytes, o) : u16be(bytes, o));
  const r32 = (o) => (le ? u32le(bytes, o) : u32be(bytes, o));
  const out = [];
  for (let i = 0; i < count; i++) {
    switch (type) {
      case 3: out.push(r16(dataOffset + i * 2)); break;
      case 4: out.push(r32(dataOffset + i * 4)); break;
      case 8: out.push((r16(dataOffset + i * 2) << 16) >> 16); break;
      case 9: out.push(r32(dataOffset + i * 4) | 0); break;
      case 5: {
        const num = r32(dataOffset + i * 8);
        const den = r32(dataOffset + i * 8 + 4);
        out.push(den === 0 ? 0 : num / den);
        break;
      }
      case 10: {
        const num = r32(dataOffset + i * 8) | 0;
        const den = r32(dataOffset + i * 8 + 4) | 0;
        out.push(den === 0 ? 0 : num / den);
        break;
      }
      case 11: {
        const tmp = new Uint8Array(4);
        tmp.set(bytes.subarray(dataOffset + i * 4, dataOffset + i * 4 + 4));
        const dv = new DataView(tmp.buffer);
        out.push(le ? dv.getFloat32(0, true) : dv.getFloat32(0, false));
        break;
      }
      case 12: {
        const tmp = new Uint8Array(8);
        tmp.set(bytes.subarray(dataOffset + i * 8, dataOffset + i * 8 + 8));
        const dv = new DataView(tmp.buffer);
        out.push(le ? dv.getFloat64(0, true) : dv.getFloat64(0, false));
        break;
      }
      default:
        return null;
    }
  }
  return { kind: 'numbers', value: out };
}

/**
 * Чистит ASCII-строку EXIF: убирает нули и хвостовые пробелы.
 * @param {string} s
 */
export function cleanExifString(s) {
  return String(s).replace(/\u0000+$/g, '').replace(/\u0000/g, ' ').trim();
}

/**
 * Декодирует текстовые байты (UTF-8, иначе Latin-1).
 * @param {Uint8Array} bytes
 */
export function decodeText(bytes) {
  let b = bytes;
  let end = b.length;
  while (end > 0 && b[end - 1] === 0) end--;
  if (end === 0) return '';
  return smartDecode(b, 0, end).trim();
}

/**
 * Декодирует UTF-16LE (теги XP*).
 * @param {Uint8Array} bytes
 */
export function decodeUtf16le(bytes) {
  let end = bytes.length;
  while (end >= 2 && bytes[end - 1] === 0 && bytes[end - 2] === 0) end -= 2;
  if (end === 0) return '';
  try {
    return new TextDecoder('utf-16le', { fatal: false }).decode(bytes.subarray(0, end)).replace(/\u0000/g, '').trim();
  } catch {
    return '';
  }
}

/**
 * UserComment (37510): 8-байтный заголовок кодировки + текст.
 * @param {Uint8Array} bytes
 */
export function decodeUserComment(bytes) {
  if (bytes.length <= 8) return '';
  const head = latin1Decode(bytes, 0, 8);
  const body = bytes.subarray(8);
  let end = body.length;
  while (end > 0 && body[end - 1] === 0) end--;
  if (end === 0) return '';
  const trimmed = body.subarray(0, end);
  if (head.startsWith('UNICODE')) {
    try {
      if (trimmed.length >= 2 && trimmed[0] === 0xff && trimmed[1] === 0xfe) {
        return new TextDecoder('utf-16le').decode(trimmed.subarray(2)).replace(/\u0000/g, '').trim();
      }
      if (trimmed.length >= 2 && trimmed[0] === 0xfe && trimmed[1] === 0xff) {
        return new TextDecoder('utf-16be').decode(trimmed.subarray(2)).replace(/\u0000/g, '').trim();
      }
      return new TextDecoder('utf-16be').decode(trimmed).replace(/\u0000/g, '').trim();
    } catch {
      return '';
    }
  }
  if (head.startsWith('ASCII') || head.startsWith('\u0000\u0000\u0000\u0000')) return decodeText(trimmed);
  if (head.startsWith('JIS')) return '';
  return decodeText(trimmed);
}

/**
 * ЭКСИФ-дата `2024:05:01 12:30:00` → `2024-05-01 12:30:00`.
 * @param {string} s
 */
export function formatExifDate(s) {
  const t = cleanExifString(s);
  const m = /^(\d{4}):(\d{2}):(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/.exec(t);
  if (m) return `${m[1]}-${m[2]}-${m[3]} ${m[4]}:${m[5]}:${m[6]}`;
  const d = /^(\d{4}):(\d{2}):(\d{2})$/.exec(t);
  if (d) return `${d[1]}-${d[2]}-${d[3]}`;
  return t;
}

/** Описания тегов IFD0/Exif: tag → [kind, name, risk]. */
const TAG_INFO = {
  269: ['other', 'Имя документа', 'low'],
  270: ['description', 'Описание изображения', 'medium'],
  271: ['camera', 'Камера (производитель)', 'medium'],
  272: ['camera', 'Модель камеры', 'medium'],
  285: ['other', 'Имя страницы', 'low'],
  305: ['software', 'Программа', 'medium'],
  306: ['date', 'Дата изменения', 'medium'],
  315: ['author', 'Автор', 'high'],
  316: ['software', 'Компьютер', 'medium'],
  33432: ['copyright', 'Авторские права', 'high'],
  18246: ['other', 'Рейтинг', 'low'],
  18249: ['other', 'Рейтинг (проценты)', 'low'],
  37510: ['comment', 'Комментарий пользователя', 'medium'],
  36867: ['date', 'Дата съёмки', 'medium'],
  36868: ['date', 'Дата оцифровки', 'medium'],
  36880: ['date', 'Часовой пояс', 'low'],
  36881: ['date', 'Часовой пояс съёмки', 'low'],
  36882: ['date', 'Часовой пояс оцифровки', 'low'],
  40093: ['author', 'Автор (XPAuthor)', 'high'],
  40094: ['comment', 'Комментарий (XPComment)', 'medium'],
  40095: ['keyword', 'Ключевые слова (XPKeywords)', 'medium'],
  40096: ['description', 'Тема (XPSubject)', 'medium'],
  42016: ['serial', 'Уникальный ID изображения', 'high'],
  42032: ['author', 'Владелец камеры', 'high'],
  42033: ['serial', 'Серийный номер камеры', 'high'],
  42034: ['serial', 'Серийный номер объектива', 'high'],
  42035: ['camera', 'Производитель объектива', 'medium'],
  42036: ['camera', 'Модель объектива', 'medium'],
  42037: ['camera', 'Характеристики объектива', 'low'],
  37395: ['other', 'История изображения', 'medium'],
  32781: ['serial', 'ImageID', 'high'],
  // Геопривязка GeoTIFF/GDAL
  33550: ['gps', 'Геопривязка: масштаб (GeoTIFF)', 'high'],
  33922: ['gps', 'Геопривязка: координаты (GeoTIFF)', 'high'],
  34264: ['gps', 'Геопривязка: матрица (GeoTIFF)', 'high'],
  34735: ['gps', 'Геопривязка: ключи (GeoTIFF)', 'high'],
  34737: ['gps', 'Геопривязка: параметры (GeoTIFF)', 'high'],
  42112: ['description', 'Метаданные GDAL', 'medium'],
  42113: ['other', 'Значение NoData (GDAL)', 'low'],
};

const XP_TAGS = new Set([40093, 40094, 40095, 40096]);

/**
 * Форматирует координату из трёх рациональных чисел.
 * @param {number[]} parts
 */
function rationalToDegrees(parts) {
  if (!Array.isArray(parts) || parts.length === 0) return NaN;
  let deg = 0;
  const mult = [1, 60, 3600];
  for (let i = 0; i < parts.length && i < 3; i++) deg += (Number(parts[i]) || 0) / mult[i];
  return deg;
}

/**
 * Поля GPS-IFD.
 * @param {Uint8Array} bytes
 * @param {boolean} le
 * @param {number} offset
 * @param {Array} out
 */
function collectGps(bytes, le, offset, out) {
  if (!offset || offset >= bytes.length) return;
  let ifd;
  try {
    ifd = readIfdRaw(bytes, offset, le);
  } catch {
    return;
  }
  /** @type {Map<number, any>} */
  const vals = new Map();
  for (const e of ifd.entries) {
    const v = safeTry(() => readEntryValues(bytes, le, e), null);
    if (v) vals.set(e.tag, v);
  }
  const ref = (tag) => {
    const v = vals.get(tag);
    if (!v) return '';
    if (v.kind === 'ascii') return String(v.value).trim();
    if (v.kind === 'bytes') return latin1Decode(v.value, 0, v.value.length).replace(/\u0000/g, '').trim();
    return '';
  };
  const num = (tag) => {
    const v = vals.get(tag);
    if (!v || v.kind !== 'numbers' || v.value.length === 0) return null;
    return Number(v.value[0]);
  };
  const nums = (tag) => {
    const v = vals.get(tag);
    return v && v.kind === 'numbers' ? v.value : null;
  };

  const latParts = nums(2);
  const lonParts = nums(4);
  if (latParts || lonParts) {
    let lat = latParts ? rationalToDegrees(latParts) : NaN;
    let lon = lonParts ? rationalToDegrees(lonParts) : NaN;
    const latRef = ref(1).toUpperCase();
    const lonRef = ref(3).toUpperCase();
    if (latRef === 'S' && Number.isFinite(lat)) lat = -lat;
    if (lonRef === 'W' && Number.isFinite(lon)) lon = -lon;
    const parts = [];
    if (Number.isFinite(lat)) parts.push(formatNumber(lat, 4));
    if (Number.isFinite(lon)) parts.push(formatNumber(lon, 4));
    if (parts.length) {
      out.push(field('gps', 'GPS-координаты', parts.join(', '), 'high'));
      out.push(field('gps', 'GPS (широта)', formatNumber(lat, 6), 'high'));
      out.push(field('gps', 'GPS (долгота)', formatNumber(lon, 6), 'high'));
    }
  }
  const alt = num(6);
  if (alt !== null && Number.isFinite(alt)) {
    const altRef = num(5);
    const sign = altRef === 1 ? '-' : '';
    out.push(field('gps', 'GPS-высота', `${sign}${formatNumber(alt, 1)} м`, 'high'));
  }
  const dateStamp = ref(29);
  if (dateStamp) out.push(field('gps', 'GPS-дата', formatExifDate(dateStamp), 'high'));
  const timeStamp = nums(7);
  if (timeStamp && timeStamp.length >= 2) {
    const hh = String(Math.floor(timeStamp[0])).padStart(2, '0');
    const mm = String(Math.floor(timeStamp[1])).padStart(2, '0');
    const ss = String(Math.floor(timeStamp[2] ?? 0)).padStart(2, '0');
    out.push(field('gps', 'GPS-время (UTC)', `${hh}:${mm}:${ss}`, 'high'));
  }
  const satellites = ref(8);
  if (satellites) out.push(field('gps', 'GPS-спутники', satellites, 'low'));
  const datum = ref(18);
  if (datum) out.push(field('gps', 'GPS-датум', datum, 'low'));
}

/**
 * Строка параметров съёмки из Exif-IFD.
 * @param {Map<number, any>} vals
 */
function captureSummary(vals) {
  const num = (tag) => {
    const v = vals.get(tag);
    if (!v || v.kind !== 'numbers' || !v.value.length) return null;
    return Number(v.value[0]);
  };
  const parts = [];
  const exposure = num(TAG.ExposureTime);
  if (exposure && exposure > 0) {
    if (exposure < 1) parts.push(`выдержка 1/${Math.round(1 / exposure)} с`);
    else parts.push(`выдержка ${formatNumber(exposure, 2)} с`);
  }
  const fnum = num(TAG.FNumber);
  if (fnum) parts.push(`f/${formatNumber(fnum, 1)}`);
  const iso = num(TAG.ISOSpeed);
  if (iso) parts.push(`ISO ${iso}`);
  const focal = num(TAG.FocalLength);
  if (focal) parts.push(`фокусное ${formatNumber(focal, 1)} мм`);
  return parts.join(', ');
}

/**
 * Обрабатывает один IFD (основной/Exif) и возвращает поля.
 * @param {Uint8Array} bytes
 * @param {boolean} le
 * @param {object} ifd
 * @param {Array} out
 * @param {'main'|'exif'} mode
 * @param {Set<number>} visited — защита от циклов
 */
function collectIfdFields(bytes, le, ifd, out, mode, visited) {
  const vals = new Map();
  for (const e of ifd.entries) {
    if (e.tag === TAG.XMP) {
      const v = safeTry(() => readEntryValues(bytes, le, e), null);
      if (v && v.kind === 'bytes' && v.value.length) {
        try {
          const xml = smartDecode(v.value, 0, v.value.length);
          for (const f of parseXmpFields(xml)) out.push(f);
        } catch { /* игнорируем битый XMP */ }
      }
      continue;
    }
    if (e.tag === TAG.IPTC) {
      const v = safeTry(() => readEntryValues(bytes, le, e), null);
      if (v && v.kind === 'bytes') {
        for (const f of safeTry(() => parseIptcFields(v.value), [])) out.push(f);
      }
      continue;
    }
    if (e.tag === TAG.Photoshop) {
      const v = safeTry(() => readEntryValues(bytes, le, e), null);
      if (v && v.kind === 'bytes') {
        const res = safeTry(() => parsePhotoshopResources(v.value), null);
        if (res) {
          if (res.iptc) for (const f of safeTry(() => parseIptcFields(res.iptc), [])) out.push(f);
          if (res.xmp) for (const f of safeTry(() => parseXmpFields(smartDecode(res.xmp, 0, res.xmp.length)), [])) out.push(f);
        }
      }
      continue;
    }
    if (e.tag === TAG.ExifIFD || e.tag === TAG.GPSIFD || e.tag === TAG.InteropIFD || e.tag === TAG.SubIFDs) continue;
    const info = TAG_INFO[e.tag];
    if (!info) continue;
    vals.set(e.tag, safeTry(() => readEntryValues(bytes, le, e), null));
  }

  for (const [tag, info] of Object.entries(TAG_INFO)) {
    const t = Number(tag);
    const v = vals.get(t);
    if (!v) continue;
    let text = '';
    if (XP_TAGS.has(t) && v.kind === 'bytes') text = decodeUtf16le(v.value);
    else if (t === TAG.UserComment && v.kind === 'bytes') text = decodeUserComment(v.value);
    else if (v.kind === 'ascii') text = v.value;
    else if (v.kind === 'numbers') text = v.value.join(', ');
    else if (v.kind === 'bytes') text = decodeText(v.value);
    if (!text) continue;
    if (t === TAG.DateTime || t === TAG.DateTimeOriginal || t === TAG.DateTimeDigitized) text = formatExifDate(text);
    out.push(field(info[0], info[1], text, info[2]));
  }

  if (mode === 'exif') {
    const summary = captureSummary(vals);
    if (summary) out.push(field('camera', 'Параметры съёмки', summary, 'low'));
  }
}

/**
 * Сканирует TIFF-данные (EXIF-блок): IFD0, Exif-IFD, GPS-IFD, цепочка страниц.
 * @param {Uint8Array} bytes — данные, начинающиеся с TIFF-заголовка (`II*\0`/`MM\0*`)
 * @param {{maxIfds?: number}} [options]
 * @returns {Array<{kind:string,name:string,value:string,risk:string}>}
 */
export function scanExifTiff(bytes, options = {}) {
  const out = [];
  let header;
  try {
    header = parseTiffHeader(bytes);
  } catch {
    return out;
  }
  const { le } = header;
  const visited = new Set();
  const queue = [{ offset: header.ifd0, mode: 'main', depth: 0 }];
  let processed = 0;
  const maxIfds = options.maxIfds || 16;

  while (queue.length && processed < maxIfds) {
    const item = queue.shift();
    if (!item.offset || visited.has(item.offset) || item.offset >= bytes.length) continue;
    visited.add(item.offset);
    processed++;
    let ifd;
    try {
      ifd = readIfdRaw(bytes, item.offset, le);
    } catch {
      continue;
    }
    try {
      collectIfdFields(bytes, le, ifd, out, item.mode, visited);
    } catch { /* частичный отчёт лучше, чем ничего */ }

    // Указатели на вложенные IFD
    for (const e of ifd.entries) {
      if (e.tag === TAG.ExifIFD) {
        const v = safeTry(() => readEntryValues(bytes, le, e), null);
        if (v && v.kind === 'numbers' && v.value[0]) queue.push({ offset: v.value[0], mode: 'exif', depth: item.depth + 1 });
      } else if (e.tag === TAG.GPSIFD) {
        const v = safeTry(() => readEntryValues(bytes, le, e), null);
        if (v && v.kind === 'numbers' && v.value[0]) safeTry(() => collectGps(bytes, le, v.value[0], out), null);
      } else if (e.tag === TAG.SubIFDs && item.depth < 2) {
        const v = safeTry(() => readEntryValues(bytes, le, e), null);
        if (v && v.kind === 'numbers') {
          for (const off of v.value) if (off) queue.push({ offset: off, mode: 'main', depth: item.depth + 1 });
        }
      }
    }
    if (ifd.nextOffset && item.depth === 0) queue.push({ offset: ifd.nextOffset, mode: 'main', depth: 0 });
  }

  return finalizeFields(out);
}

/**
 * Поля из EXIF-блока вида `Exif\0\0` + TIFF (используется generic-эвристикой).
 * @param {Uint8Array} bytes — байты, начиная с сигнатуры `Exif\0\0`
 * @returns {Array}
 */
export function scanExifBlock(bytes) {
  if (bytes.length < 14) return [];
  return scanExifTiff(bytes.subarray(6));
}

/**
 * Вычисляет конец метаданных TIFF-блока (для затирания в generic).
 * Возвращает смещение за последним байтом IFD-структур и их значений
 * (без пиксельных данных).
 * @param {Uint8Array} bytes — TIFF-данные
 * @returns {number} длина метаданных или 0
 */
export function tiffMetadataExtent(bytes) {
  let header;
  try {
    header = parseTiffHeader(bytes);
  } catch {
    return 0;
  }
  const { le } = header;
  let maxEnd = 8;
  const visited = new Set();
  const queue = [header.ifd0];
  let guard = 0;
  while (queue.length && guard++ < 64) {
    const off = queue.shift();
    if (!off || visited.has(off) || off >= bytes.length) continue;
    visited.add(off);
    let ifd;
    try {
      ifd = readIfdRaw(bytes, off, le);
    } catch {
      continue;
    }
    maxEnd = Math.max(maxEnd, ifd.end);
    for (const e of ifd.entries) {
      const isData = e.size > 4 ? e.size <= 0x100000 : false;
      if (isData && e.tag !== TAG.JPEGInterchangeFormat) {
        if (e.dataOffset + e.size <= bytes.length) maxEnd = Math.max(maxEnd, e.dataOffset + e.size);
      }
      if (e.tag === TAG.ExifIFD || e.tag === TAG.GPSIFD || e.tag === TAG.InteropIFD || e.tag === TAG.SubIFDs) {
        const v = safeTry(() => readEntryValues(bytes, le, e), null);
        if (v && v.kind === 'numbers') for (const o of v.value) if (o) queue.push(o);
      }
    }
    if (ifd.nextOffset) queue.push(ifd.nextOffset);
  }
  return Math.min(maxEnd, bytes.length);
}
