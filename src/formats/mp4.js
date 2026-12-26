/**
 * MP4/MOV/M4A/3GP (ISOBMFF): удаление метаданных без перекодирования потоков.
 * Удаляются: `udta` (в `moov`/`trak`), `meta`/`ilst`/`©*`-теги (включая `©xyz` — GPS),
 * XMP `uuid`-боксы, верхнеуровневый `meta`; обнуляются даты создания/изменения в
 * `mvhd`/`tkhd`/`mdhd`. Данные `mdat` не трогаются: при сдвиге корректируются
 * `stco`/`co64` и `tfhd base_data_offset`, а если структуру нельзя безопасно
 * пересобрать (например, есть `sidx`/`mfra`) — удалённые боксы заменяются
 * `free`-блоками того же размера (смещения не меняются).
 * @module formats/mp4
 */

import {
  u16be, u32be, u64be, w32be, latin1Decode, smartDecode, ChunkBuilder,
} from '../util/bytes.js';
import { field, finalizeFields } from '../util/field.js';
import { parseAttributes, escapeXml } from '../util/xml.js';
import { parseXmpFields } from './xmp.js';

const NOT_MP4 = 'Файл повреждён или это не MP4';
const TRUNCATED = 'Файл повреждён или обрезан: неожиданный конец MP4';

/** UUID XMP-бокса (Adobe XMP в ISO BMFF). */
const XMP_UUID = [0xbe, 0x7a, 0xcf, 0xcb, 0x97, 0xa9, 0x42, 0xe8, 0x9c, 0x71, 0x99, 0x94, 0x91, 0xe3, 0xaf, 0xac];

/** Типы, с которых может начинаться корректный ISOBMFF-файл. */
const FIRST_BOX_TYPES = new Set(['ftyp', 'styp', 'moov', 'mdat', 'free', 'wide', 'skip', 'junk', 'pnot']);

/** Редкие, но допустимые первые боксы (фрагментированные/индексированные файлы, XMP). */
const FIRST_BOX_EXTRA = new Set(['uuid', 'moof', 'sidx', 'mfra', 'pdin', 'meta']);

/** Контейнеры, внутрь которых парсер заходит (у них дети начинаются сразу после заголовка). */
const CONTAINER_TYPES = new Set([
  'moov', 'trak', 'mdia', 'minf', 'stbl', 'edts', 'dinf', 'udta', 'ilst', 'moof', 'traf', 'mvex', 'tref',
  'gmhd', 'hnti', 'hinf', 'tapt', 'clip', 'matt', 'sinf', 'schi', 'rinf', 'strk', 'stri', 'strd',
]);

/** Контейнеры-теги `ilst`: тип → [kind, русское название, риск]. */
const ILST_TAGS = {
  '\u00a9nam': ['title', 'Название', 'medium'],
  '\u00a9ART': ['author', 'Исполнитель', 'high'],
  'aART': ['author', 'Альбомный исполнитель', 'high'],
  '\u00a9alb': ['other', 'Альбом', 'medium'],
  '\u00a9day': ['date', 'Дата', 'medium'],
  '\u00a9too': ['software', 'Программа (кодировщик)', 'medium'],
  '\u00a9swr': ['software', 'Программа', 'medium'],
  '\u00a9enc': ['software', 'Кодировщик', 'medium'],
  '\u00a9cmt': ['comment', 'Комментарий', 'medium'],
  '\u00a9des': ['description', 'Описание', 'medium'],
  '\u00a9wrt': ['author', 'Композитор', 'high'],
  '\u00a9gen': ['other', 'Жанр', 'low'],
  'gnre': ['other', 'Жанр', 'low'],
  '\u00a9cpy': ['copyright', 'Авторские права', 'high'],
  'cprt': ['copyright', 'Авторские права', 'high'],
  '\u00a9xyz': ['gps', 'GPS-координаты', 'high'],
  '\u00a9grp': ['other', 'Группировка', 'low'],
  '\u00a9lyr': ['comment', 'Текст песни', 'medium'],
  '\u00a9dir': ['author', 'Режиссёр', 'high'],
  '\u00a9prd': ['author', 'Продюсер', 'high'],
  '\u00a9st3': ['other', 'Название эпизода', 'low'],
  'desc': ['description', 'Описание', 'medium'],
  'ldes': ['description', 'Описание', 'medium'],
  'covr': ['cover', 'Обложка', 'low'],
  'loci': ['gps', 'Координаты места съёмки', 'high'],
  'keyw': ['keyword', 'Ключевые слова', 'medium'],
  'catg': ['other', 'Категория', 'low'],
  'apID': ['other', 'Учётная запись Apple', 'high'],
  'purd': ['date', 'Дата покупки', 'medium'],
  'trkn': ['other', 'Номер трека', 'low'],
  'disk': ['other', 'Номер диска', 'low'],
  'tmpo': ['other', 'Темп (BPM)', 'low'],
  'cpil': ['other', 'Флаг компиляции', 'low'],
  'pgap': ['other', 'Флаг gapless', 'low'],
  'stik': ['other', 'Тип медиа', 'low'],
  'rtng': ['other', 'Возрастной рейтинг', 'low'],
  'ownr': ['author', 'Владелец', 'high'],
};

/** Ключи mdta (`keys` + числовые элементы `ilst` в QuickTime-файлах). */
const MDTA_KEYS = {
  'com.apple.quicktime.location.iso6709': ['gps', 'GPS-координаты', 'high'],
  'com.apple.quicktime.make': ['camera', 'Камера', 'medium'],
  'com.apple.quicktime.model': ['camera', 'Модель камеры', 'medium'],
  'com.apple.quicktime.software': ['software', 'Программа', 'medium'],
  'com.apple.quicktime.creationdate': ['date', 'Дата создания', 'medium'],
  'com.apple.quicktime.author': ['author', 'Автор', 'high'],
  'com.apple.quicktime.title': ['title', 'Название', 'medium'],
  'com.apple.quicktime.comment': ['comment', 'Комментарий', 'medium'],
  'com.apple.quicktime.description': ['description', 'Описание', 'medium'],
  'com.apple.quicktime.artist': ['author', 'Исполнитель', 'high'],
  'com.apple.quicktime.copyright': ['copyright', 'Авторские права', 'high'],
  'com.apple.quicktime.album': ['other', 'Альбом', 'medium'],
  'com.apple.quicktime.genre': ['other', 'Жанр', 'low'],
  'com.apple.quicktime.displayname': ['title', 'Название (displayname)', 'medium'],
  'com.apple.quicktime.keywords': ['keyword', 'Ключевые слова', 'medium'],
};

/** Эпоха Mac (1904-01-01) в секундах Unix. */
const MAC_EPOCH_OFFSET = 2082844800;

/** Печатный ли это 4CC (разрешён `©` = 0xA9). */
function isPrintableType(type) {
  for (let i = 0; i < type.length; i++) {
    const c = type.charCodeAt(i);
    if (!((c >= 0x20 && c <= 0x7e) || c === 0xa9)) return false;
  }
  return type.length > 0;
}

/** Запись 64-битного BE (безопасно до 2^53). */
function w64be(b, o, v) {
  const hi = Math.floor(v / 0x100000000);
  const lo = v - hi * 0x100000000;
  w32be(b, o, hi);
  w32be(b, o + 4, lo);
}

function isCopyrightTag(type) {
  return type.charCodeAt(0) === 0xa9 || type === '----';
}

function isXmpUuid(bytes, node) {
  if (node.type !== 'uuid' || node.headerSize < 24) return false;
  const u = node.dataStart - 16;
  for (let i = 0; i < 16; i++) if (bytes[u + i] !== XMP_UUID[i]) return false;
  return true;
}

function isZero4(bytes, o) {
  return bytes[o] === 0 && bytes[o + 1] === 0 && bytes[o + 2] === 0 && bytes[o + 3] === 0;
}

/**
 * Разбирает последовательность боксов в диапазоне [start, end).
 * @param {Uint8Array} bytes
 * @param {number} start
 * @param {number} end
 * @returns {Array<object>}
 */
function parseBoxList(bytes, start, end) {
  const boxes = [];
  let pos = start;
  let guard = 0;
  while (pos < end) {
    if (guard++ > 500000) throw new Error(TRUNCATED);
    if (pos + 8 > end) {
      for (let i = pos; i < end; i++) if (bytes[i] !== 0) throw new Error(TRUNCATED);
      break;
    }
    const size = u32be(bytes, pos);
    const type = latin1Decode(bytes, pos + 4, pos + 8);
    let headerSize = 8;
    let large = false;
    let boxEnd;
    if (size === 1) {
      if (pos + 16 > end) throw new Error(TRUNCATED);
      large = true;
      headerSize = 16;
      const largeSize = u64be(bytes, pos + 8);
      if (largeSize < 16 || !Number.isSafeInteger(largeSize)) throw new Error(NOT_MP4);
      boxEnd = pos + largeSize;
    } else if (size === 0) {
      if (type === '\u0000\u0000\u0000\u0000') {
        for (let i = pos; i < end; i++) if (bytes[i] !== 0) throw new Error(TRUNCATED);
        break;
      }
      boxEnd = end;
    } else {
      if (size < 8) throw new Error(NOT_MP4);
      boxEnd = pos + size;
    }
    const sizeZero = size === 0;
    if (type === 'uuid') headerSize += 16;
    if (boxEnd > end) throw new Error(TRUNCATED);
    if (boxEnd < pos + headerSize) throw new Error(TRUNCATED);
    boxes.push({
      type,
      start: pos,
      headerSize,
      large,
      sizeZero,
      size: boxEnd - pos,
      dataStart: pos + headerSize,
      end: boxEnd,
      children: null,
      removed: false,
      modified: false,
      datePatch: null,
      patch: null,
    });
    pos = boxEnd;
  }
  return boxes;
}

function safeParseList(bytes, start, end) {
  try {
    return parseBoxList(bytes, start, end);
  } catch {
    return null;
  }
}

/** Похоже ли содержимое [start, end) на цепочку корректных боксов до самого конца. */
function looksLikeBoxChain(bytes, start, end) {
  if (start >= end || end - start < 8) return false;
  try {
    let pos = start;
    let count = 0;
    let guard = 0;
    while (pos < end) {
      if (guard++ > 100000) return false;
      if (pos + 8 > end) {
        for (let i = pos; i < end; i++) if (bytes[i] !== 0) return false;
        break;
      }
      const size = u32be(bytes, pos);
      const type = latin1Decode(bytes, pos + 4, pos + 8);
      let hs = 8;
      let boxEnd;
      if (size === 1) {
        if (pos + 16 > end) return false;
        hs = 16;
        boxEnd = pos + u64be(bytes, pos + 8);
      } else if (size === 0) {
        if (type === '\u0000\u0000\u0000\u0000') {
          for (let i = pos; i < end; i++) if (bytes[i] !== 0) return false;
          break;
        }
        boxEnd = end;
      } else {
        if (size < 8) return false;
        boxEnd = pos + size;
      }
      if (type === 'uuid') hs += 16;
      if (!isPrintableType(type)) return false;
      if (boxEnd > end || boxEnd < pos + hs) return false;
      count++;
      pos = boxEnd;
    }
    return count > 0 && pos === end;
  } catch {
    return false;
  }
}

/** Дети `meta`: в ISO это FullBox (4 байта version/flags), в QuickTime — обычный контейнер. */
function parseMetaChildren(bytes, node, depth) {
  const isoStart = node.dataStart + 4;
  const isoOk = isoStart < node.end && looksLikeBoxChain(bytes, isoStart, node.end);
  const qtOk = looksLikeBoxChain(bytes, node.dataStart, node.end);
  if (!isoOk && !qtOk) return null;
  let start;
  if (isoOk && (!qtOk || isZero4(bytes, node.dataStart))) start = isoStart;
  else if (qtOk) start = node.dataStart;
  else start = isoStart;
  const children = safeParseList(bytes, start, node.end);
  if (!children) return null;
  attachChildren(bytes, children, depth + 1, false);
  return children;
}

/**
 * Рекурсивно разбирает контейнеры (по известным типам), `meta` и элементы `ilst`.
 * Ошибки внутри контейнеров не фатальны: такой бокс остаётся «листом».
 */
function attachChildren(bytes, boxes, depth, inIlst) {
  if (depth > 12) return;
  for (const b of boxes) {
    if (b.type === 'meta') {
      const ch = parseMetaChildren(bytes, b, depth);
      if (ch) b.children = ch;
    } else if (CONTAINER_TYPES.has(b.type)) {
      const ch = safeParseList(bytes, b.dataStart, b.end);
      if (ch) {
        b.children = ch;
        attachChildren(bytes, ch, depth + 1, b.type === 'ilst');
      }
    } else if (inIlst && isCopyrightTag(b.type)) {
      // элемент ilst (`©nam`, `----`, ...) — контейнер с `data`/`mean`/`name`
      const ch = safeParseList(bytes, b.dataStart, b.end);
      if (ch && ch.length > 0) {
        b.children = ch;
        attachChildren(bytes, ch, depth + 1, false);
      }
    }
  }
}

/** Строгий разбор верхнего уровня. Бросает понятную ошибку. */
function parseTop(bytes) {
  if (!(bytes instanceof Uint8Array)) throw new TypeError('Ожидался Uint8Array');
  if (bytes.length < 8) throw new Error(NOT_MP4);
  // Быстрая проверка сигнатуры первого бокса: случайный мусор не должен
  // выглядеть как «обрезанный MP4» — сразу говорим, что это не MP4.
  const firstType = latin1Decode(bytes, 4, 8);
  if (!FIRST_BOX_TYPES.has(firstType) && !FIRST_BOX_EXTRA.has(firstType)) throw new Error(NOT_MP4);
  const top = parseBoxList(bytes, 0, bytes.length);
  if (top.length === 0 || !FIRST_BOX_TYPES.has(top[0].type)) throw new Error(NOT_MP4);
  for (const b of top) attachChildren(bytes, [b], 0, false);
  return top;
}

// ---------------------------------------------------------------------------
// Форматирование значений для отчёта
// ---------------------------------------------------------------------------

function pad2(n) {
  return String(n).padStart(2, '0');
}

/** Секунды от 1904-01-01 → «ГГГГ-ММ-ДД ЧЧ:ММ:СС UTC». */
function formatMacDate(sec) {
  if (!sec || !Number.isFinite(sec)) return '';
  const d = new Date((sec - MAC_EPOCH_OFFSET) * 1000);
  if (Number.isNaN(d.getTime())) return '';
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())} ${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}:${pad2(d.getUTCSeconds())} UTC`;
}

/** «+55.7558+037.6173/» → «55.7558, 37.6173». */
function formatIso6709(text) {
  const s = String(text || '').trim();
  const m = s.match(/([+-]\d+(?:\.\d+)?)\s*([+-]\d+(?:\.\d+)?)/);
  if (!m) return s;
  const lat = Number(m[1]);
  const lon = Number(m[2]);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return s;
  return `${lat}, ${lon}`;
}

function decodeUtf16be(bytes, start, end) {
  let out = '';
  for (let i = start; i + 1 < end; i += 2) out += String.fromCharCode((bytes[i] << 8) | bytes[i + 1]);
  return out.replace(/\u0000+$/g, '');
}

/** Значение `data`-бокса элемента ilst. */
function decodeDataBox(bytes, box) {
  const p = box.dataStart;
  if (box.end - p < 8) return null;
  const type = u32be(bytes, p);
  const vStart = p + 8;
  const len = box.end - vStart;
  if (type === 13) return { type, text: `[JPEG, ${len} байт]`, binary: true };
  if (type === 14) return { type, text: `[PNG, ${len} байт]`, binary: true };
  if (type === 27) return { type, text: `[BMP, ${len} байт]`, binary: true };
  if (type === 2) return { type, text: decodeUtf16be(bytes, vStart, box.end) };
  if (type === 21 || type === 22) {
    let v = 0;
    for (let i = vStart; i < box.end && i < vStart + 8; i++) v = v * 256 + bytes[i];
    return { type, text: String(v) };
  }
  if (type === 23 && len >= 4) {
    const dv = new DataView(bytes.buffer, bytes.byteOffset + vStart, 4);
    return { type, text: String(dv.getFloat32(0)) };
  }
  if (type === 24 && len >= 8) {
    const dv = new DataView(bytes.buffer, bytes.byteOffset + vStart, 8);
    return { type, text: String(dv.getFloat64(0)) };
  }
  const text = smartDecode(bytes, vStart, box.end).replace(/\u0000+$/g, '');
  return { type, text };
}

/** Координаты из значения QuickTime-бокса `loci` (best-effort). */
function parseLoci(bytes, start, end) {
  let p = start + 2; // reserved (2 байта)
  const readCstr = () => {
    const from = p;
    while (p < end && bytes[p] !== 0) p++;
    const s = smartDecode(bytes, from, p);
    if (p < end) p++;
    return s;
  };
  try {
    readCstr(); // имя
    readCstr(); // место
    readCstr(); // небесное тело
    readCstr(); // примечания
    if (p + 12 > end) return null;
    const lon = new DataView(bytes.buffer, bytes.byteOffset + p, 4).getInt32(0) / 65536;
    const lat = new DataView(bytes.buffer, bytes.byteOffset + p + 4, 4).getInt32(0) / 65536;
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
    if (lat < -90 || lat > 90 || lon < -180 || lon > 180) return null;
    return `${Number(lat.toFixed(6))}, ${Number(lon.toFixed(6))}`;
  } catch {
    return null;
  }
}

/** Поля дат из mvhd/tkhd/mdhd. */
function readDates(bytes, box) {
  const p = box.dataStart;
  if (p + 4 > box.end) return null;
  const version = bytes[p];
  if (version === 1) {
    if (p + 20 > box.end) return null;
    return { version, creation: u64be(bytes, p + 4), modification: u64be(bytes, p + 12) };
  }
  if (p + 12 > box.end) return null;
  return { version: 0, creation: u32be(bytes, p + 4), modification: u32be(bytes, p + 8) };
}

function pushDateFields(bytes, box, out) {
  const d = readDates(bytes, box);
  if (!d) return;
  const track = box.type !== 'mvhd';
  if (d.creation) {
    const f = field('date', track ? 'Дата создания дорожки' : 'Дата создания', formatMacDate(d.creation), 'medium');
    if (f) out.push(f);
  }
  if (d.modification) {
    const f = field('date', track ? 'Дата изменения дорожки' : 'Дата изменения', formatMacDate(d.modification), 'medium');
    if (f) out.push(f);
  }
}

function parseKeys(bytes, box) {
  const keys = [];
  if (box.end - box.dataStart < 8) return keys;
  const count = u32be(bytes, box.dataStart + 4);
  let p = box.dataStart + 8;
  for (let i = 0; i < count && p + 8 <= box.end && i < 4096; i++) {
    const size = u32be(bytes, p);
    if (size < 8 || p + size > box.end) break;
    keys.push(smartDecode(bytes, p + 8, p + size));
    p += size;
  }
  return keys;
}

function ilstInfo(typeOrKey) {
  if (Object.prototype.hasOwnProperty.call(ILST_TAGS, typeOrKey)) return ILST_TAGS[typeOrKey];
  const k = String(typeOrKey).toLowerCase();
  if (Object.prototype.hasOwnProperty.call(MDTA_KEYS, k)) return MDTA_KEYS[k];
  return null;
}

/** Поля QuickTime-тега `©xxx` прямо в `udta` (2 байта длины + 2 байта языка + текст). */
function scanQuickTimeTag(bytes, box, out) {
  const p = box.dataStart;
  const len = box.end - p;
  if (len <= 0) return;
  let text;
  if (len >= 4) {
    const strLen = u16be(bytes, p);
    if (strLen + 4 <= len) text = smartDecode(bytes, p + 4, p + 4 + strLen);
    else text = smartDecode(bytes, p + 4, box.end);
  } else {
    text = smartDecode(bytes, p, box.end);
  }
  text = text.replace(/\u0000+$/g, '');
  if (!text) return;
  if (box.type === '\u00a9xyz') text = formatIso6709(text);
  const info = ilstInfo(box.type);
  if (info) {
    const f = field(info[0], info[1], text, info[2]);
    if (f) out.push(f);
  } else {
    const f = field('tag', `MP4: ${box.type}`, text, 'low');
    if (f) out.push(f);
  }
}

function scanIlst(bytes, items, keys, out) {
  for (const item of items) {
    try {
      if (!item.children || item.children.length === 0) continue;
      let name = item.type;
      let keyName = item.type;
      // числовой тип элемента → ключ из `keys` (mdta)
      const typeBytes = [item.type.charCodeAt(0), item.type.charCodeAt(1), item.type.charCodeAt(2), item.type.charCodeAt(3)];
      if (keys && keys.length && typeBytes[0] === 0 && typeBytes[1] === 0) {
        const keyIdx = ((typeBytes[0] << 24) | (typeBytes[1] << 16) | (typeBytes[2] << 8) | typeBytes[3]) >>> 0;
        if (keyIdx >= 1 && keyIdx <= keys.length) keyName = keys[keyIdx - 1];
      }
      let displayName = keyName;
      const dataBoxes = [];
      if (item.type === '----') {
        let nm = '';
        for (const c of item.children) {
          if (c.type === 'name') {
            const p = c.dataStart;
            if (c.end - p >= 8) nm = smartDecode(bytes, p + 8, c.end).replace(/\u0000+$/g, '');
            else nm = smartDecode(bytes, p, c.end).replace(/\u0000+$/g, '');
          } else if (c.type === 'data') dataBoxes.push(c);
        }
        displayName = nm || '----';
        name = displayName;
      } else {
        for (const c of item.children) if (c.type === 'data') dataBoxes.push(c);
      }
      if (dataBoxes.length === 0) continue;
      const info = ilstInfo(name);
      const kind = info ? info[0] : 'tag';
      const ruName = info ? info[1] : `MP4: ${displayName}`;
      const risk = info ? info[2] : 'low';
      for (const db of dataBoxes) {
        const decoded = decodeDataBox(bytes, db);
        if (!decoded) continue;
        let text = decoded.text;
        if (!text) continue;
        if (name === '\u00a9xyz' || /iso6709$/i.test(name)) {
          text = formatIso6709(text);
        } else if (name === 'loci') {
          const coords = parseLoci(bytes, db.dataStart + 8, db.end);
          text = coords || `[координаты, ${db.end - db.dataStart} байт]`;
        }
        const f = field(kind, ruName, text, risk);
        if (f) out.push(f);
      }
    } catch {
      /* битый тег — пропускаем */
    }
  }
}

/**
 * Разворачивает XMP-пакет: убирает структурные обёртки (`x:xmpmeta`, `rdf:RDF`,
 * `rdf:Description`), а свойства-атрибуты `rdf:Description` превращает в элементы.
 * Нужно, потому что `parseXmpFields` рассчитан на «плоский» набор свойств.
 */
function flattenXmp(xml) {
  const attrElements = [];
  const descRe = /<rdf:Description\b([^>]*?)\/?>/g;
  let m;
  while ((m = descRe.exec(xml))) {
    const attrs = parseAttributes(m[1]);
    for (const [name, value] of Object.entries(attrs)) {
      if (name.startsWith('xmlns') || name.startsWith('xml:') || name.startsWith('rdf:')) continue;
      if (!name.includes(':')) continue;
      const v = String(value || '').trim();
      if (!v) continue;
      attrElements.push(`<${name}>${escapeXml(v)}</${name}>`);
    }
  }
  let out = xml
    .replace(/<\?xpacket\b[\s\S]*?\?>/g, '')
    .replace(/<\?xml\b[\s\S]*?\?>/g, '')
    .replace(/<\/?x:xmpmeta\b[^>]*>/g, '')
    .replace(/<\/?rdf:RDF\b[^>]*>/g, '')
    .replace(/<\/?rdf:Description\b[^>]*>/g, '')
    .trim();
  out += attrElements.join('');
  if (!out) return '';
  if (out.indexOf('rdf:') < 0) out = `<!-- rdf: -->${out}`;
  return out;
}

/** Поля XMP из текста пакета (с обходом ограничения parseXmpFields на вложенность). */
function xmpFieldsFromXml(xml) {
  if (!xml) return [];
  let direct = [];
  try {
    direct = parseXmpFields(xml);
  } catch {
    direct = [];
  }
  if (direct.length) return direct;
  const flat = flattenXmp(xml);
  if (!flat) return [];
  try {
    return parseXmpFields(flat);
  } catch {
    return [];
  }
}

function scanXmpUuid(bytes, box, out) {
  try {
    const xml = smartDecode(bytes, box.dataStart, box.end);
    out.push(...xmpFieldsFromXml(xml));
  } catch {
    /* битый XMP — пропускаем */
  }
}

function countChaptersInBox(bytes, box) {
  const p = box.dataStart;
  if (p + 5 > box.end) return 0;
  const count = bytes[p + 4];
  let pos = p + 5;
  if (count > 0) {
    for (let i = 0; i < count && pos + 9 <= box.end; i++) {
      pos += 8;
      const len = bytes[pos];
      pos += 1 + len;
    }
    return count;
  }
  let n = 0;
  while (pos + 9 <= box.end) {
    pos += 8;
    const len = bytes[pos];
    if (pos + 1 + len > box.end) break;
    pos += 1 + len;
    n++;
  }
  return n;
}

function scanUdta(bytes, udta, out) {
  const children = udta.children || [];
  for (const c of children) {
    try {
      if (c.type === 'meta') {
        scanMeta(bytes, c, out);
      } else if (c.type === 'chpl') {
        const n = countChaptersInBox(bytes, c);
        const f = field('other', 'Главы (chpl)', n > 0 ? `${n} глав` : 'список глав', 'low');
        if (f) out.push(f);
      } else if (c.type === 'uuid' && isXmpUuid(bytes, c)) {
        scanXmpUuid(bytes, c, out);
      } else if (isCopyrightTag(c.type)) {
        scanQuickTimeTag(bytes, c, out);
      } else if (c.children && c.children.length) {
        scanBoxes(bytes, c.children, out, c.type);
      } else if (c.type !== 'free' && c.type !== 'skip' && c.end - c.dataStart > 0) {
        const f = field('other', `udta: ${isPrintableType(c.type) ? c.type : 'блок'}`, `${c.end - c.dataStart} байт`, 'low');
        if (f) out.push(f);
      }
    } catch {
      /* битый блок udta — пропускаем */
    }
  }
}

function scanMeta(bytes, meta, out) {
  const children = meta.children || [];
  let keys = null;
  for (const c of children) if (c.type === 'keys') keys = parseKeys(bytes, c);
  for (const c of children) {
    try {
      if (c.type === 'ilst' && c.children) scanIlst(bytes, c.children, keys, out);
      else if (c.type === 'uuid' && isXmpUuid(bytes, c)) scanXmpUuid(bytes, c, out);
      else if (c.type === 'chpl') {
        const n = countChaptersInBox(bytes, c);
        const f = field('other', 'Главы (chpl)', n > 0 ? `${n} глав` : 'список глав', 'low');
        if (f) out.push(f);
      }
    } catch {
      /* битый блок meta — пропускаем */
    }
  }
}

function scanBoxes(bytes, boxes, out, parentType) {
  for (const b of boxes) {
    try {
      if (b.type === 'mvhd' || b.type === 'tkhd' || b.type === 'mdhd') {
        pushDateFields(bytes, b, out);
      } else if (b.type === 'udta') {
        scanUdta(bytes, b, out);
      } else if (b.type === 'meta') {
        scanMeta(bytes, b, out);
      } else if (b.type === 'uuid' && isXmpUuid(bytes, b)) {
        scanXmpUuid(bytes, b, out);
      } else if ((parentType === 'moov' || parentType === 'trak') && isCopyrightTag(b.type)) {
        scanQuickTimeTag(bytes, b, out);
      } else if (parentType === 'ilst' && isCopyrightTag(b.type)) {
        scanIlst(bytes, [b], null, out);
      } else if (b.children && b.children.length) {
        scanBoxes(bytes, b.children, out, b.type);
      }
    } catch {
      /* битый блок — пропускаем */
    }
  }
}

/**
 * Поля отчёта MP4/MOV.
 * @param {Uint8Array} bytes
 * @returns {Array<{kind:string,name:string,value:string,risk:string}>}
 */
export function scan(bytes) {
  const top = parseTop(bytes);
  const out = [];
  scanBoxes(bytes, top, out, 'root');
  return finalizeFields(out);
}

// ---------------------------------------------------------------------------
// Очистка
// ---------------------------------------------------------------------------

/** Считать ли `meta` метаданными (а не пустой оболочкой). */
function metaNeedsRemoval(bytes, node) {
  if (node.children) {
    return node.children.some((c) => c.type !== 'hdlr' && c.type !== 'free' && c.type !== 'skip');
  }
  return node.end - node.dataStart > 8;
}

/** Считать ли `udta` метаданными. */
function udtaNeedsRemoval(bytes, node) {
  if (node.children) {
    return node.children.some((c) => c.type !== 'free' && c.type !== 'skip');
  }
  return node.end - node.dataStart > 0;
}

function addChaptersCount(bytes, node, ctx) {
  if (!node.children) return;
  for (const c of node.children) {
    if (c.type === 'chpl') ctx.chapters += countChaptersInBox(bytes, c);
    else if (c.children) addChaptersCount(bytes, c, ctx);
  }
}

function markRemoved(node, ctx, label) {
  node.removed = true;
  ctx.removedCount++;
  if (!ctx.labels.includes(label)) ctx.labels.push(label);
}

/** Ставит пометку об обнулении дат, если даты ненулевые. */
function planDatePatch(bytes, node) {
  const d = readDates(bytes, node);
  if (!d) return false;
  if (!d.creation && !d.modification) return false;
  node.datePatch = { version: d.version };
  return true;
}

/**
 * Помечает узлы дерева к удалению/изменению.
 * @returns {boolean} изменился ли узел
 */
function markEdits(bytes, node, parentType, depth, ctx) {
  if (depth > 12) return false;
  if (node.type === 'uuid' && isXmpUuid(bytes, node)) {
    markRemoved(node, ctx, 'uuid (XMP)');
    return true;
  }
  if (node.type === 'meta') {
    if (metaNeedsRemoval(bytes, node)) {
      markRemoved(node, ctx, 'meta');
      return true;
    }
    return false; // meta не пересобираем: либо удаляем целиком, либо не трогаем
  }
  if (node.type === 'udta') {
    if (udtaNeedsRemoval(bytes, node)) {
      addChaptersCount(bytes, node, ctx);
      markRemoved(node, ctx, 'udta');
      return true;
    }
    return false;
  }
  if (node.type === 'ilst' && node.children && node.children.length) {
    markRemoved(node, ctx, 'ilst');
    return true;
  }
  if ((parentType === 'moov' || parentType === 'trak') && isCopyrightTag(node.type)) {
    markRemoved(node, ctx, '©-теги');
    return true;
  }
  if (node.type === 'mvhd' || node.type === 'tkhd' || node.type === 'mdhd') {
    if (planDatePatch(bytes, node)) {
      node.modified = true;
      ctx.zeroed++;
      if (!ctx.dateLabels.includes(node.type)) ctx.dateLabels.push(node.type);
      return true;
    }
    return false;
  }
  if (node.type === 'stco' || node.type === 'co64' || node.type === 'tfhd') {
    // Смещения могут измениться при сдвиге mdat — помечаем изменённым,
    // чтобы родители пересобрались и правка применилась.
    node.modified = true;
    ctx.offsetBoxes.push(node);
    return true;
  }
  if (node.children) {
    let changed = false;
    for (const c of node.children) {
      if (markEdits(bytes, c, node.type, depth + 1, ctx)) changed = true;
    }
    if (changed) node.modified = true;
    return changed;
  }
  return false;
}

/** Пересчёт новых размеров (shrink: размеры уменьшаются; pad: размеры не меняются). */
function measureNode(node, pad) {
  const origSize = node.end - node.start;
  const hasChildren = !!(node.children && node.children.length && node.type !== 'meta');
  if (node.removed) {
    node.newSize = pad ? origSize : 0;
    node.newHeaderSize = node.headerSize;
    return node.newSize;
  }
  if (pad || !node.modified || !hasChildren) {
    node.newSize = origSize;
    node.newHeaderSize = node.headerSize;
    if (pad && node.modified && hasChildren) {
      for (const c of node.children) measureNode(c, pad);
    }
    return node.newSize;
  }
  let payload = 0;
  for (const c of node.children) payload += measureNode(c, pad);
  let header = node.headerSize;
  let total = header + payload;
  if (!node.large && total > 0xffffffff) {
    header += 8;
    total += 8;
  }
  node.newHeaderSize = header;
  node.newSize = total;
  return total;
}

/** Раскладывает верхнеуровневые боксы в новом файле (новые начальные позиции). */
function planTop(top, pad) {
  let pos = 0;
  for (const b of top) {
    measureNode(b, pad);
    b.newStart = pos;
    pos += b.newSize;
  }
  return pos;
}

/** Старое абсолютное смещение → новое (или null, если ссылка сломалась). */
function mapOffset(top, p) {
  for (const b of top) {
    if (b.removed) continue;
    if (p >= b.start && p < b.end) {
      if (b.newSize !== b.end - b.start) return null;
      return b.newStart + (p - b.start);
    }
  }
  return null;
}

/** Проверяет и рассчитывает правки `stco`/`co64`/`tfhd`; false — пересборка небезопасна. */
function validateOffsets(bytes, boxes, top) {
  for (const node of boxes) {
    const p = node.dataStart;
    if (node.type === 'stco') {
      if (p + 8 > node.end) return false;
      const count = u32be(bytes, p + 4);
      if (p + 8 + count * 4 > node.end) return false;
      const values = new Array(count);
      for (let i = 0; i < count; i++) {
        const old = u32be(bytes, p + 8 + i * 4);
        const nv = mapOffset(top, old);
        if (nv == null || nv > 0xffffffff) return false;
        values[i] = nv;
      }
      node.patch = { kind: 'stco', values };
    } else if (node.type === 'co64') {
      if (p + 8 > node.end) return false;
      const count = u32be(bytes, p + 4);
      if (p + 8 + count * 8 > node.end) return false;
      const values = new Array(count);
      for (let i = 0; i < count; i++) {
        const old = u64be(bytes, p + 8 + i * 8);
        const nv = mapOffset(top, old);
        if (nv == null) return false;
        values[i] = nv;
      }
      node.patch = { kind: 'co64', values };
    } else if (node.type === 'tfhd') {
      if (p + 8 > node.end) continue;
      const flags = u32be(bytes, p) & 0xffffff;
      if (!(flags & 0x000001)) continue; // base_data_offset отсутствует
      if (p + 16 > node.end) return false;
      const old = u64be(bytes, p + 8);
      const nv = mapOffset(top, old);
      if (nv == null) return false;
      node.patch = { kind: 'tfhd', value: nv };
    }
  }
  return true;
}

/** Заголовок бокса с новым размером. */
function writeHeader(builder, type, size, headerSize, large) {
  const header = new Uint8Array(headerSize);
  if (large || size > 0xffffffff) {
    w32be(header, 0, 1);
    for (let i = 0; i < 4; i++) header[4 + i] = type.charCodeAt(i) & 0xff;
    w64be(header, 8, size);
  } else {
    w32be(header, 0, size);
    for (let i = 0; i < 4; i++) header[4 + i] = type.charCodeAt(i) & 0xff;
  }
  builder.push(header);
}

/** `free`-бокс заданной длины (с нулевым содержимым). */
function emitFree(builder, len) {
  if (len < 8) {
    builder.push(new Uint8Array(len));
    return;
  }
  if (len > 0xffffffff) {
    const header = new Uint8Array(16);
    w32be(header, 0, 1);
    header[4] = 0x66; header[5] = 0x72; header[6] = 0x65; header[7] = 0x65;
    w64be(header, 8, len);
    builder.push(header);
    builder.push(new Uint8Array(len - 16));
    return;
  }
  const header = new Uint8Array(8);
  w32be(header, 0, len);
  header[4] = 0x66; header[5] = 0x72; header[6] = 0x65; header[7] = 0x65;
  builder.push(header);
  if (len > 8) builder.push(new Uint8Array(len - 8));
}

function emitPatchedBox(bytes, node, builder) {
  const copy = bytes.slice(node.start, node.end);
  const base = node.dataStart - node.start;
  const patch = node.patch;
  if (patch.kind === 'stco') {
    for (let i = 0; i < patch.values.length; i++) w32be(copy, base + 8 + i * 4, patch.values[i]);
  } else if (patch.kind === 'co64') {
    for (let i = 0; i < patch.values.length; i++) w64be(copy, base + 8 + i * 8, patch.values[i]);
  } else if (patch.kind === 'tfhd') {
    w64be(copy, base + 8, patch.value);
  }
  builder.push(copy);
}

function emitDatePatchedBox(bytes, node, builder) {
  const copy = bytes.slice(node.start, node.end);
  const base = node.dataStart - node.start;
  if (node.datePatch.version === 1) {
    w64be(copy, base + 4, 0);
    w64be(copy, base + 12, 0);
  } else {
    w32be(copy, base + 4, 0);
    w32be(copy, base + 8, 0);
  }
  builder.push(copy);
}

function emitNode(bytes, node, builder, ctx) {
  if (node.removed) {
    if (ctx.pad) emitFree(builder, node.end - node.start);
    return;
  }
  if (node.type === 'mvhd' || node.type === 'tkhd' || node.type === 'mdhd') {
    if (node.datePatch) emitDatePatchedBox(bytes, node, builder);
    else builder.push(bytes.subarray(node.start, node.end));
    return;
  }
  if (node.patch && !ctx.pad) {
    emitPatchedBox(bytes, node, builder);
    return;
  }
  const hasChildren = !!(node.children && node.children.length && node.type !== 'meta');
  if (hasChildren && node.modified) {
    if (ctx.pad && !node.sizeZero) {
      builder.push(bytes.subarray(node.start, node.dataStart));
    } else {
      writeHeader(builder, node.type, node.newSize, node.newHeaderSize, node.large);
    }
    for (const c of node.children) emitNode(bytes, c, builder, ctx);
    return;
  }
  if (node.sizeZero && !ctx.pad && !node.large) {
    writeHeader(builder, node.type, node.newSize, node.newHeaderSize, node.large);
    builder.push(bytes.subarray(node.dataStart, node.end));
    return;
  }
  builder.push(bytes.subarray(node.start, node.end));
}

/**
 * Очистка MP4/MOV/M4A/3GP.
 * @param {Uint8Array} bytes
 * @param {{keepIcc?: boolean, scrubUnknown?: boolean}} [options]
 * @returns {{bytes: Uint8Array|null, status: 'cleaned'|'clean_noop'|'partial', message: string}}
 */
export function clean(bytes, options = {}) {
  void options;
  const top = parseTop(bytes);
  const ctx = {
    removedCount: 0,
    labels: [],
    zeroed: 0,
    dateLabels: [],
    chapters: 0,
    offsetBoxes: [],
  };
  for (const b of top) markEdits(bytes, b, 'root', 0, ctx);

  if (ctx.removedCount === 0 && ctx.zeroed === 0) {
    return { bytes: null, status: 'clean_noop', message: 'Метаданные не найдены — файл не изменён' };
  }

  // Режим пересборки: обычный (со сдвигом) или с сохранением размера (free-блоки).
  let pad = top.some((b) => b.type === 'sidx' || b.type === 'mfra');
  if (!pad) {
    planTop(top, false);
    if (!validateOffsets(bytes, ctx.offsetBoxes, top)) pad = true;
  }
  if (pad) {
    for (const node of ctx.offsetBoxes) node.patch = null;
    planTop(top, true);
  }

  const builder = new ChunkBuilder();
  const emitCtx = { pad };
  for (const b of top) emitNode(bytes, b, builder, emitCtx);
  const out = builder.toBytes();

  let message = `Удалено блоков метаданных: ${ctx.removedCount}`;
  if (ctx.labels.length) message += ` (${ctx.labels.join(', ')})`;
  if (ctx.zeroed) message += `; обнулены даты создания/изменения (${ctx.dateLabels.join(', ')})`;
  if (ctx.chapters) message += `; удалены главы: ${ctx.chapters}`;
  if (pad) message += '; структура пересобрана с сохранением размера (free-блоки)';

  return { bytes: out, status: 'cleaned', message };
}
