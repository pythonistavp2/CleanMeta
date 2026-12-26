/**
 * MKV/WebM (EBML/Matroska): удаление метаданных без перекодирования потоков.
 * Удаляются: `Segment → Tags` (0x1254C367) целиком; из `Segment → Info` —
 * `Title`, `MuxingApp`, `WritingApp`, `DateUTC`, `SegmentFilename`, `PrevFilename`,
 * `NextFilename` (с пересчётом размеров EBML). Потоки (`Cluster`), `Tracks`,
 * `Attachments` и `Chapters` не трогаются. После сдвига позиций пересчитываются
 * `SeekHead` (`SeekPosition`) и `Cues` (`CueClusterPosition`); если это невозможно —
 * они удаляются целиком (файл остаётся читаемым). Устаревшие CRC-32 (0xBF) в
 * изменённых родителях удаляются.
 * @module formats/mkv
 */

import { smartDecode, concatBytes, ChunkBuilder } from '../util/bytes.js';
import { field, finalizeFields } from '../util/field.js';

const NOT_MKV = 'Файл повреждён или это не MKV/WebM';
const TRUNCATED = 'Файл повреждён или обрезан: неожиданный конец MKV';

/** ID элементов EBML/Matroska. */
const ID = {
  EBML: 0x1a45dfa3,
  DOCTYPE: 0x4282,
  SEGMENT: 0x18538067,
  SEEKHEAD: 0x114d9b74,
  SEEK: 0x4dbb,
  SEEK_ID: 0x53ab,
  SEEK_POSITION: 0x53ac,
  INFO: 0x1549a966,
  TITLE: 0x7ba9,
  MUXING_APP: 0x4d80,
  WRITING_APP: 0x5741,
  DATE_UTC: 0x4461,
  SEGMENT_FILENAME: 0x7384,
  PREV_FILENAME: 0x3cb923,
  NEXT_FILENAME: 0x3c83ab,
  TRACKS: 0x1654ae6b,
  CLUSTER: 0x1f43b675,
  CUES: 0x1c53bb6b,
  CUE_POINT: 0xbb,
  CUE_TRACK_POSITIONS: 0xb7,
  CUE_CLUSTER_POSITION: 0xf1,
  TAGS: 0x1254c367,
  TAG: 0x7373,
  SIMPLE_TAG: 0x67c8,
  TAG_NAME: 0x45a3,
  TAG_STRING: 0x4487,
  TAG_BINARY: 0x4485,
  VOID: 0xec,
  CRC32: 0xbf,
};

/** Дочерние ID кластера (для кластеров с неизвестным размером). */
const CLUSTER_CHILD_IDS = new Set([
  0xe7, 0x5854, 0xa7, 0xab, 0xa3, 0xa0, 0xec, 0xbf, 0x75a2, 0xaf,
]);

/** Поля Info, которые удаляются: ID → русское название (для сообщения). */
const INFO_STRIP = new Map([
  [ID.TITLE, 'Название'],
  [ID.MUXING_APP, 'Программа-муксер'],
  [ID.WRITING_APP, 'Программа записи'],
  [ID.DATE_UTC, 'Дата создания'],
  [ID.SEGMENT_FILENAME, 'Имя файла сегмента'],
  [ID.PREV_FILENAME, 'Имя предыдущего файла'],
  [ID.NEXT_FILENAME, 'Имя следующего файла'],
]);

/** Известные имена тегов Matroska (SimpleTag → TagName): имя → [kind, название, риск]. */
const MKV_TAG_NAMES = {
  ARTIST: ['author', 'Исполнитель', 'high'],
  LEAD_PERFORMER: ['author', 'Исполнитель', 'high'],
  PERFORMER: ['author', 'Исполнитель', 'high'],
  COMPOSER: ['author', 'Композитор', 'high'],
  ARRANGER: ['author', 'Аранжировщик', 'high'],
  AUTHOR: ['author', 'Автор', 'high'],
  DIRECTOR: ['author', 'Режиссёр', 'high'],
  PRODUCER: ['author', 'Продюсер', 'high'],
  COPYRIGHT: ['copyright', 'Авторские права', 'high'],
  OWNER: ['author', 'Владелец', 'high'],
  CONTACT: ['author', 'Контакт', 'high'],
  EMAIL: ['author', 'E-mail', 'high'],
  ENCODED_BY: ['software', 'Кодировщик', 'medium'],
  ENCODER: ['software', 'Кодировщик', 'medium'],
  ENCODER_SETTINGS: ['software', 'Настройки кодировщика', 'medium'],
  TITLE: ['title', 'Название', 'medium'],
  COMMENT: ['comment', 'Комментарий', 'medium'],
  DESCRIPTION: ['description', 'Описание', 'medium'],
  SUMMARY: ['description', 'Описание', 'medium'],
  SYNOPSIS: ['description', 'Описание', 'medium'],
  DATE_RECORDED: ['date', 'Дата записи', 'medium'],
  DATE_RELEASED: ['date', 'Дата выпуска', 'medium'],
  DATE_ENCODED: ['date', 'Дата кодирования', 'medium'],
  DATE: ['date', 'Дата', 'medium'],
  LOCATION: ['other', 'Место', 'high'],
  PLACE: ['other', 'Место', 'high'],
  GPS: ['gps', 'GPS-координаты', 'high'],
  ALBUM: ['other', 'Альбом', 'medium'],
  GENRE: ['other', 'Жанр', 'low'],
  TRACK_NUMBER: ['other', 'Номер трека', 'low'],
  PART_NUMBER: ['other', 'Номер части', 'low'],
  KEYWORDS: ['keyword', 'Ключевые слова', 'medium'],
  LABEL: ['other', 'Лейбл', 'low'],
  LICENSE: ['other', 'Лицензия', 'low'],
  PURCHASE_ITEM: ['other', 'Артикул', 'low'],
  ORIGINAL_MEDIA_TYPE: ['other', 'Тип медиа', 'low'],
  CONTENT_TYPE: ['other', 'Тип содержимого', 'low'],
  URL: ['other', 'Ссылка', 'low'],
  WEBSITE: ['other', 'Сайт', 'medium'],
};

// ---------------------------------------------------------------------------
// EBML: разбор
// ---------------------------------------------------------------------------

/** Читает ID элемента (VINT с маркерными битами, 1–4 байта). */
function readElementId(bytes, pos, limit) {
  if (pos >= limit) return null;
  const first = bytes[pos];
  if (first === 0) return null;
  let len = 1;
  let mask = 0x80;
  while (len <= 4 && (first & mask) === 0) {
    mask >>= 1;
    len++;
  }
  if (len > 4 || pos + len > limit) return null;
  let value = 0;
  for (let i = 0; i < len; i++) value = value * 256 + bytes[pos + i];
  return { id: value, len };
}

/** Читает VINT размера (1–8 байт); `unknown` — все биты значения единицы. */
function readVint(bytes, pos, limit, maxLen = 8) {
  if (pos >= limit) return null;
  const first = bytes[pos];
  if (first === 0) return null;
  let len = 1;
  let mask = 0x80;
  while (len <= maxLen && (first & mask) === 0) {
    mask >>= 1;
    len++;
  }
  if (len > maxLen || pos + len > limit) return null;
  let value = first & (mask - 1);
  let allOnes = value === mask - 1;
  for (let i = 1; i < len; i++) {
    value = value * 256 + bytes[pos + i];
    if (bytes[pos + i] !== 0xff) allOnes = false;
  }
  return { value, len, unknown: allOnes };
}

/** Помещается ли значение в VINT заданной ширины (без резерва «unknown»). */
function fitsVint(value, width) {
  return value >= 0 && value <= Math.pow(2, 7 * width) - 2;
}

/** Минимальная ширина VINT для значения. */
function minWidth(value) {
  for (let w = 1; w <= 8; w++) if (fitsVint(value, w)) return w;
  throw new Error('Файл повреждён: слишком большой размер элемента MKV');
}

/** Ширина VINT: по возможности исходная, иначе минимально необходимая. */
function chooseWidth(value, preferred) {
  if (preferred >= 1 && preferred <= 8 && fitsVint(value, preferred)) return preferred;
  return minWidth(value);
}

/** Кодирует VINT заданной ширины. */
function encodeVint(value, width) {
  if (!fitsVint(value, width)) throw new Error('Файл повреждён: размер элемента MKV не помещается');
  const out = new Uint8Array(width);
  let v = value;
  for (let i = width - 1; i >= 0; i--) {
    out[i] = v % 256;
    v = Math.floor(v / 256);
  }
  out[0] |= 0x80 >> (width - 1);
  return out;
}

/** Минимальное big-endian представление беззнакового целого. */
function encodeUint(value) {
  if (value === 0) return new Uint8Array([0]);
  const tmp = [];
  let v = value;
  while (v > 0) {
    tmp.unshift(v % 256);
    v = Math.floor(v / 256);
  }
  return Uint8Array.from(tmp);
}

function readUintBE(bytes, el) {
  let v = 0;
  for (let i = el.dataStart; i < el.dataEnd; i++) v = v * 256 + bytes[i];
  return v;
}

/** Конец кластера с неизвестным размером: идём по его дочерним элементам. */
function findClusterEnd(bytes, start, limit) {
  let pos = start;
  let guard = 0;
  while (pos < limit) {
    if (guard++ > 2000000) throw new Error(TRUNCATED);
    const idInfo = readElementId(bytes, pos, limit);
    if (!idInfo || !CLUSTER_CHILD_IDS.has(idInfo.id)) break;
    const sizeInfo = readVint(bytes, pos + idInfo.len, limit, 8);
    if (!sizeInfo || sizeInfo.unknown) break;
    const next = pos + idInfo.len + sizeInfo.len + sizeInfo.value;
    if (next > limit) break;
    pos = next;
  }
  return pos;
}

/** Дети Segment: допускает кластеры с неизвестным размером. */
function parseSegmentChildren(bytes, start, end) {
  const list = [];
  let pos = start;
  let guard = 0;
  while (pos < end) {
    if (guard++ > 500000) throw new Error(TRUNCATED);
    const idInfo = readElementId(bytes, pos, end);
    if (!idInfo) {
      for (let i = pos; i < end; i++) if (bytes[i] !== 0) throw new Error(TRUNCATED);
      break;
    }
    const sizeInfo = readVint(bytes, pos + idInfo.len, end, 8);
    if (!sizeInfo) throw new Error(TRUNCATED);
    const headerSize = idInfo.len + sizeInfo.len;
    const dataStart = pos + headerSize;
    let dataEnd;
    if (sizeInfo.unknown) {
      if (idInfo.id !== ID.CLUSTER) throw new Error(TRUNCATED);
      dataEnd = findClusterEnd(bytes, dataStart, end);
    } else {
      if (sizeInfo.value > Number.MAX_SAFE_INTEGER) throw new Error(TRUNCATED);
      dataEnd = dataStart + sizeInfo.value;
      if (dataEnd > end) throw new Error(TRUNCATED);
    }
    list.push({
      id: idInfo.id,
      start: pos,
      idLen: idInfo.len,
      sizeLen: sizeInfo.len,
      headerSize,
      dataStart,
      dataEnd,
      end: dataEnd,
      size: dataEnd - pos,
      unknown: !!sizeInfo.unknown,
      newStart: pos,
      newSize: dataEnd - pos,
      newBytes: null,
      removed: false,
    });
    pos = dataEnd;
  }
  return list;
}

/** Строго разбирает дочерние элементы с известными размерами; null — если структура неясна. */
function parseChildElements(bytes, start, end) {
  const list = [];
  let pos = start;
  let guard = 0;
  while (pos < end) {
    if (guard++ > 200000) return null;
    const idInfo = readElementId(bytes, pos, end);
    if (!idInfo) return null;
    const sizeInfo = readVint(bytes, pos + idInfo.len, end, 8);
    if (!sizeInfo || sizeInfo.unknown) return null;
    if (sizeInfo.value > Number.MAX_SAFE_INTEGER) return null;
    const headerSize = idInfo.len + sizeInfo.len;
    const dataStart = pos + headerSize;
    const dataEnd = dataStart + sizeInfo.value;
    if (dataEnd > end) return null;
    list.push({
      id: idInfo.id,
      start: pos,
      idLen: idInfo.len,
      sizeLen: sizeInfo.len,
      headerSize,
      dataStart,
      dataEnd,
      end: dataEnd,
      size: dataEnd - pos,
      unknown: false,
    });
    pos = dataEnd;
  }
  return pos === end ? list : null;
}

/**
 * Разбирает файл целиком: EBML-заголовок, Segment и его дети.
 * @param {Uint8Array} bytes
 */
function readModel(bytes) {
  if (!(bytes instanceof Uint8Array)) throw new TypeError('Ожидался Uint8Array');
  if (bytes.length < 8) throw new Error(NOT_MKV);
  if (!(bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3)) throw new Error(NOT_MKV);
  let ebml = null;
  let seg = null;
  let pos = 0;
  while (pos < bytes.length) {
    const idInfo = readElementId(bytes, pos, bytes.length);
    if (!idInfo) throw new Error(TRUNCATED);
    const sizeInfo = readVint(bytes, pos + idInfo.len, bytes.length, 8);
    if (!sizeInfo) throw new Error(TRUNCATED);
    const headerSize = idInfo.len + sizeInfo.len;
    const dataStart = pos + headerSize;
    let dataEnd;
    if (sizeInfo.unknown) {
      if (idInfo.id !== ID.SEGMENT) throw new Error(TRUNCATED);
      dataEnd = bytes.length;
    } else {
      if (sizeInfo.value > Number.MAX_SAFE_INTEGER) throw new Error(TRUNCATED);
      dataEnd = dataStart + sizeInfo.value;
      if (dataEnd > bytes.length) throw new Error(TRUNCATED);
    }
    const el = {
      id: idInfo.id, start: pos, idLen: idInfo.len, sizeLen: sizeInfo.len, headerSize,
      dataStart, dataEnd, end: dataEnd, size: dataEnd - pos, unknown: !!sizeInfo.unknown,
    };
    if (el.id === ID.EBML && !ebml) ebml = el;
    else if (el.id === ID.SEGMENT && !seg) seg = el;
    pos = dataEnd;
  }
  if (!ebml || !seg) throw new Error(NOT_MKV);
  // DocType (matroska/webm) — если он есть и чужой, это не наш формат
  const ebmlChildren = parseChildElements(bytes, ebml.dataStart, ebml.dataEnd);
  if (ebmlChildren) {
    for (const c of ebmlChildren) {
      if (c.id === ID.DOCTYPE) {
        const dt = smartDecode(bytes, c.dataStart, c.dataEnd).replace(/\u0000+$/g, '').trim().toLowerCase();
        if (dt !== 'matroska' && dt !== 'webm') throw new Error(NOT_MKV);
      }
    }
  }
  const segmentChildren = parseSegmentChildren(bytes, seg.dataStart, seg.dataEnd);
  return { ebml, seg, segmentChildren };
}

// ---------------------------------------------------------------------------
// Отчёт (scan)
// ---------------------------------------------------------------------------

function elementText(bytes, el) {
  return smartDecode(bytes, el.dataStart, el.dataEnd).replace(/\u0000+$/g, '').replace(/^\u0000+/g, '');
}

/** Наносекунды от 2001-01-01 UTC → «ГГГГ-ММ-ДД ЧЧ:ММ:СС UTC». */
function formatDateUtc(value) {
  const base = Date.UTC(2001, 0, 1);
  const d = new Date(base + Math.round(value / 1e6));
  if (Number.isNaN(d.getTime())) return '';
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())} UTC`;
}

/** Знаковое целое из элемента DateUTC. */
function readSignedBE(bytes, el) {
  const len = el.dataEnd - el.dataStart;
  if (len < 1 || len > 8) return null;
  let v = 0;
  for (let i = el.dataStart; i < el.dataEnd; i++) v = v * 256 + bytes[i];
  if (bytes[el.dataStart] & 0x80) v -= Math.pow(2, 8 * len);
  return v;
}

function scanInfo(bytes, el, out) {
  const children = parseChildElements(bytes, el.dataStart, el.dataEnd);
  if (!children) return;
  for (const c of children) {
    let f = null;
    if (c.id === ID.TITLE) f = field('title', 'Название', elementText(bytes, c), 'medium');
    else if (c.id === ID.MUXING_APP) f = field('software', 'Программа-муксер', elementText(bytes, c), 'medium');
    else if (c.id === ID.WRITING_APP) f = field('software', 'Программа записи', elementText(bytes, c), 'medium');
    else if (c.id === ID.DATE_UTC) {
      const v = readSignedBE(bytes, c);
      if (v) f = field('date', 'Дата создания', formatDateUtc(v), 'medium');
    } else if (c.id === ID.SEGMENT_FILENAME) f = field('other', 'Имя файла сегмента', elementText(bytes, c), 'medium');
    else if (c.id === ID.PREV_FILENAME) f = field('other', 'Имя предыдущего файла', elementText(bytes, c), 'medium');
    else if (c.id === ID.NEXT_FILENAME) f = field('other', 'Имя следующего файла', elementText(bytes, c), 'medium');
    if (f) out.push(f);
  }
}

function pushTagField(name, value, out) {
  if (!value) return;
  const key = String(name || '').toUpperCase().replace(/[^A-Z0-9_]/g, '_');
  const info = Object.prototype.hasOwnProperty.call(MKV_TAG_NAMES, key) ? MKV_TAG_NAMES[key] : null;
  const f = info
    ? field(info[0], info[1], value, info[2])
    : field('tag', `Метка MKV: ${name || 'без имени'}`, value, 'low');
  if (f) out.push(f);
}

function scanSimpleTag(bytes, el, out) {
  const children = parseChildElements(bytes, el.dataStart, el.dataEnd);
  if (!children) return;
  let name = '';
  let value = '';
  const nested = [];
  for (const c of children) {
    if (c.id === ID.TAG_NAME) name = elementText(bytes, c);
    else if (c.id === ID.TAG_STRING) value = elementText(bytes, c);
    else if (c.id === ID.TAG_BINARY) value = value || `[двоичные данные, ${c.dataEnd - c.dataStart} байт]`;
    else if (c.id === ID.SIMPLE_TAG) nested.push(c);
  }
  if (name && value) pushTagField(name, value, out);
  for (const n of nested) scanSimpleTag(bytes, n, out);
}

function scanTag(bytes, el, out) {
  const children = parseChildElements(bytes, el.dataStart, el.dataEnd);
  if (!children) return;
  for (const c of children) if (c.id === ID.SIMPLE_TAG) scanSimpleTag(bytes, c, out);
}

function scanTags(bytes, el, out) {
  const children = parseChildElements(bytes, el.dataStart, el.dataEnd);
  if (!children) return;
  for (const c of children) if (c.id === ID.TAG) scanTag(bytes, c, out);
}

/**
 * Поля отчёта MKV/WebM.
 * @param {Uint8Array} bytes
 * @returns {Array<{kind:string,name:string,value:string,risk:string}>}
 */
export function scan(bytes) {
  const { segmentChildren } = readModel(bytes);
  const out = [];
  for (const el of segmentChildren) {
    try {
      if (el.id === ID.INFO) scanInfo(bytes, el, out);
      else if (el.id === ID.TAGS) scanTags(bytes, el, out);
    } catch {
      /* битый элемент — пропускаем */
    }
  }
  return finalizeFields(out);
}

// ---------------------------------------------------------------------------
// Очистка
// ---------------------------------------------------------------------------

/** Собирает элемент EBML из ID и частей содержимого (минимальная ширина размера). */
function buildElement(idBytes, parts) {
  let len = 0;
  for (const p of parts) len += p.length;
  return concatBytes([idBytes, encodeVint(len, minWidth(len)), ...parts]);
}

function layoutSegment(children, newMap, dataStart) {
  let pos = dataStart;
  for (const c of children) {
    const nb = newMap.get(c);
    c.newStart = pos;
    if (nb && nb.kind === 'removed') {
      c.newSize = 0;
      c.newBytes = null;
      c.removed = true;
    } else if (nb && nb.kind === 'bytes') {
      c.newSize = nb.bytes.length;
      c.newBytes = nb.bytes;
      c.removed = false;
    } else {
      c.newSize = c.end - c.start;
      c.newBytes = null;
      c.removed = false;
    }
    pos += c.newSize;
  }
  return pos - dataStart;
}

/** Старое абсолютное смещение → новое (или null, если цель удалена/непереносима). */
function makeLookup(children) {
  return (oldAbs) => {
    for (const c of children) {
      if (oldAbs >= c.start && oldAbs < c.end) {
        if (c.removed) return null;
        if (oldAbs === c.start) return c.newStart;
        if (c.newBytes) return null; // изменённый элемент: внутренние смещения не переносим
        return c.newStart + (oldAbs - c.start);
      }
    }
    return null;
  };
}

/**
 * Пересобирает Cues с новыми CueClusterPosition.
 * @returns {{ok:boolean, bytes:Uint8Array|null}} bytes=null — изменений нет
 */
function rebuildCues(bytes, node, lookup, oldSegStart, newSegStart) {
  const children = parseChildElements(bytes, node.dataStart, node.dataEnd);
  if (!children) return { ok: false, bytes: null };
  let changed = false;
  const parts = [];
  for (const c of children) {
    if (c.id === ID.CRC32) continue;
    if (c.id === ID.CUE_POINT) {
      const r = rebuildCuePoint(bytes, c, lookup, oldSegStart, newSegStart);
      if (!r.ok) return { ok: false, bytes: null };
      if (r.bytes) {
        changed = true;
        parts.push(r.bytes);
      } else {
        parts.push(bytes.subarray(c.start, c.end));
      }
    } else {
      parts.push(bytes.subarray(c.start, c.end));
    }
  }
  if (!changed) return { ok: true, bytes: null };
  return { ok: true, bytes: buildElement(bytes.subarray(node.start, node.start + node.idLen), parts) };
}

function rebuildCuePoint(bytes, node, lookup, oldSegStart, newSegStart) {
  const children = parseChildElements(bytes, node.dataStart, node.dataEnd);
  if (!children) return { ok: false, bytes: null };
  let changed = false;
  const parts = [];
  for (const c of children) {
    if (c.id === ID.CRC32) continue;
    if (c.id === ID.CUE_TRACK_POSITIONS) {
      const r = rebuildCueTrackPositions(bytes, c, lookup, oldSegStart, newSegStart);
      if (!r.ok) return { ok: false, bytes: null };
      if (r.bytes) {
        changed = true;
        parts.push(r.bytes);
      } else {
        parts.push(bytes.subarray(c.start, c.end));
      }
    } else {
      parts.push(bytes.subarray(c.start, c.end));
    }
  }
  if (!changed) return { ok: true, bytes: null };
  return { ok: true, bytes: buildElement(bytes.subarray(node.start, node.start + node.idLen), parts) };
}

function rebuildCueTrackPositions(bytes, node, lookup, oldSegStart, newSegStart) {
  const children = parseChildElements(bytes, node.dataStart, node.dataEnd);
  if (!children) return { ok: false, bytes: null };
  let changed = false;
  const parts = [];
  for (const c of children) {
    if (c.id === ID.CRC32) continue;
    if (c.id === ID.CUE_CLUSTER_POSITION) {
      const oldVal = readUintBE(bytes, c);
      const newAbs = lookup(oldSegStart + oldVal);
      if (newAbs == null) return { ok: false, bytes: null };
      const newVal = newAbs - newSegStart;
      if (newVal < 0) return { ok: false, bytes: null };
      if (newVal === oldVal) {
        parts.push(bytes.subarray(c.start, c.end));
        continue;
      }
      changed = true;
      parts.push(buildElement(bytes.subarray(c.start, c.start + c.idLen), [encodeUint(newVal)]));
    } else {
      parts.push(bytes.subarray(c.start, c.end));
    }
  }
  if (!changed) return { ok: true, bytes: null };
  return { ok: true, bytes: buildElement(bytes.subarray(node.start, node.start + node.idLen), parts) };
}

function rebuildSeek(bytes, node, lookup, oldSegStart, newSegStart) {
  const children = parseChildElements(bytes, node.dataStart, node.dataEnd);
  if (!children) return { ok: false, bytes: null, drop: true };
  let posEl = null;
  for (const c of children) if (c.id === ID.SEEK_POSITION) posEl = c;
  if (!posEl) return { ok: true, bytes: null, drop: false };
  const oldVal = readUintBE(bytes, posEl);
  const newAbs = lookup(oldSegStart + oldVal);
  if (newAbs == null) return { ok: true, bytes: null, drop: true };
  const newVal = newAbs - newSegStart;
  if (newVal < 0) return { ok: true, bytes: null, drop: true };
  if (newVal === oldVal) return { ok: true, bytes: null, drop: false };
  const parts = [];
  for (const c of children) {
    if (c.id === ID.CRC32) continue;
    if (c === posEl) parts.push(buildElement(bytes.subarray(c.start, c.start + c.idLen), [encodeUint(newVal)]));
    else parts.push(bytes.subarray(c.start, c.end));
  }
  return { ok: true, bytes: buildElement(bytes.subarray(node.start, node.start + node.idLen), parts), drop: false };
}

function rebuildSeekHead(bytes, node, lookup, oldSegStart, newSegStart) {
  const children = parseChildElements(bytes, node.dataStart, node.dataEnd);
  if (!children) return { ok: false, bytes: null, drop: true };
  let changed = false;
  const parts = [];
  for (const c of children) {
    if (c.id === ID.CRC32) continue;
    if (c.id === ID.SEEK) {
      const r = rebuildSeek(bytes, c, lookup, oldSegStart, newSegStart);
      if (!r.ok) return { ok: false, bytes: null, drop: true };
      if (r.drop) {
        changed = true;
        continue;
      }
      if (r.bytes) {
        changed = true;
        parts.push(r.bytes);
      } else {
        parts.push(bytes.subarray(c.start, c.end));
      }
    } else {
      parts.push(bytes.subarray(c.start, c.end));
    }
  }
  if (!changed) return { ok: true, bytes: null, drop: false };
  if (parts.length === 0) return { ok: true, bytes: null, drop: true };
  return { ok: true, bytes: buildElement(bytes.subarray(node.start, node.start + node.idLen), parts), drop: false };
}

/** Готовит новые байты Info (без удаляемых полей и без CRC-32). */
function prepareInfo(bytes, node) {
  if (!node) return { node: null, bytes: null, removedLabels: [] };
  const children = parseChildElements(bytes, node.dataStart, node.dataEnd);
  if (!children) return { node, bytes: null, removedLabels: [] };
  const removedLabels = [];
  for (const c of children) {
    if (INFO_STRIP.has(c.id)) removedLabels.push(INFO_STRIP.get(c.id));
  }
  if (removedLabels.length === 0) return { node, bytes: null, removedLabels };
  const parts = [];
  for (const c of children) {
    if (INFO_STRIP.has(c.id) || c.id === ID.CRC32) continue;
    parts.push(bytes.subarray(c.start, c.end));
  }
  let payloadLen = 0;
  for (const p of parts) payloadLen += p.length;
  const idBytes = bytes.subarray(node.start, node.start + node.idLen);
  const width = chooseWidth(payloadLen, node.sizeLen);
  const out = concatBytes([idBytes, encodeVint(payloadLen, width), ...parts]);
  return { node, bytes: out, removedLabels };
}

/**
 * Очистка MKV/WebM.
 * @param {Uint8Array} bytes
 * @param {{keepIcc?: boolean, scrubUnknown?: boolean}} [options]
 * @returns {{bytes: Uint8Array|null, status: 'cleaned'|'clean_noop'|'partial', message: string}}
 */
export function clean(bytes, options = {}) {
  void options;
  const { seg, segmentChildren } = readModel(bytes);

  const infoNode = segmentChildren.find((el) => el.id === ID.INFO) || null;
  const tagsNodes = segmentChildren.filter((el) => el.id === ID.TAGS);
  const cuesNode = segmentChildren.find((el) => el.id === ID.CUES) || null;
  const seekNodes = segmentChildren.filter((el) => el.id === ID.SEEKHEAD);
  const segCrcNodes = segmentChildren.filter((el) => el.id === ID.CRC32);

  const info = prepareInfo(bytes, infoNode);
  if (info.removedLabels.length === 0 && tagsNodes.length === 0) {
    return { bytes: null, status: 'clean_noop', message: 'Метаданные не найдены — файл не изменён' };
  }

  const baseMap = new Map();
  if (info.bytes) baseMap.set(info.node, { kind: 'bytes', bytes: info.bytes });
  for (const t of tagsNodes) baseMap.set(t, { kind: 'removed' });
  for (const c of segCrcNodes) baseMap.set(c, { kind: 'removed' });

  // Cues/SeekHead зависят от новых позиций, а их новые размеры — от позиций:
  // итерируем до стабилизации размеров (обычно 1–2 прохода).
  let cuesState = null; // null — не менять; 'drop' — удалить; Uint8Array — новые байты
  let seekState = new Map(); // node → Uint8Array (изменён) | null (удалить); отсутствует — не менять
  let cuesStatus = 'none';
  let seekStatus = 'none';
  let finalMap = null;

  const buildMap = () => {
    const m = new Map(baseMap);
    if (cuesNode) {
      if (cuesState === 'drop') m.set(cuesNode, { kind: 'removed' });
      else if (cuesState) m.set(cuesNode, { kind: 'bytes', bytes: cuesState });
    }
    for (const [n, b] of seekState) {
      if (b === null) m.set(n, { kind: 'removed' });
      else m.set(n, { kind: 'bytes', bytes: b });
    }
    return m;
  };
  const stateKey = () => {
    const c = cuesState === 'drop' ? 'D' : cuesState ? `B${cuesState.length}` : '-';
    const s = seekNodes
      .map((n) => {
        if (!seekState.has(n)) return `${n.start}:-`;
        const b = seekState.get(n);
        return `${n.start}:${b === null ? 'D' : `B${b.length}`}`;
      })
      .join(',');
    return `${c}|${s}`;
  };

  for (let iter = 0; iter < 6; iter++) {
    const before = stateKey();
    const layoutMap = buildMap();
    layoutSegment(segmentChildren, layoutMap, seg.dataStart);
    const lookup = makeLookup(segmentChildren);

    let nextCues = cuesState;
    if (cuesNode) {
      const r = rebuildCues(bytes, cuesNode, lookup, seg.dataStart, seg.dataStart);
      nextCues = r.ok ? r.bytes : 'drop';
    }
    const nextSeek = new Map();
    for (const n of seekNodes) {
      const r = rebuildSeekHead(bytes, n, lookup, seg.dataStart, seg.dataStart);
      if (!r.ok || r.drop) nextSeek.set(n, null);
      else if (r.bytes) nextSeek.set(n, r.bytes);
    }
    cuesState = nextCues;
    seekState = nextSeek;

    const converged = stateKey() === before;
    if (converged || iter === 5) {
      if (!converged) {
        // Не сошлось — безопасный вариант: удаляем индекс и SeekHead целиком.
        cuesState = cuesNode ? 'drop' : null;
        for (const n of seekNodes) seekState.set(n, null);
      }
      cuesStatus = cuesState === 'drop' ? 'dropped' : cuesState ? 'updated' : 'unchanged';
      const anySeekRemoved = seekNodes.some((n) => seekState.has(n) && seekState.get(n) === null);
      const anySeekUpdated = seekNodes.some((n) => {
        const b = seekState.get(n);
        return b instanceof Uint8Array;
      });
      seekStatus = anySeekRemoved ? 'dropped' : anySeekUpdated ? 'updated' : 'unchanged';
      finalMap = buildMap();
      break;
    }
  }

  const contentLength = layoutSegment(segmentChildren, finalMap, seg.dataStart);
  if (!seg.unknown && !fitsVint(contentLength, seg.sizeLen)) {
    throw new Error('Файл повреждён: не удалось пересобрать структуру MKV');
  }

  const builder = new ChunkBuilder();
  builder.push(bytes.subarray(0, seg.start));
  if (seg.unknown) {
    builder.push(bytes.subarray(seg.start, seg.dataStart)); // размер «до конца файла» — не меняем
  } else {
    builder.push(bytes.subarray(seg.start, seg.start + seg.idLen));
    builder.push(encodeVint(contentLength, seg.sizeLen));
  }
  for (const c of segmentChildren) {
    if (c.removed) continue;
    if (c.newBytes) builder.push(c.newBytes);
    else builder.push(bytes.subarray(c.start, c.end));
  }
  if (!seg.unknown && seg.end < bytes.length) builder.push(bytes.subarray(seg.end));

  const parts = [];
  if (tagsNodes.length) parts.push(`блоки тегов (Tags): ${tagsNodes.length}`);
  if (info.removedLabels.length) parts.push(`поля Info: ${[...new Set(info.removedLabels)].join(', ')}`);
  if (cuesStatus === 'updated') parts.push('пересчитаны позиции Cues');
  else if (cuesStatus === 'dropped') parts.push('удалён индекс Cues');
  if (seekStatus === 'updated') parts.push('пересчитаны позиции SeekHead');
  else if (seekStatus === 'dropped') parts.push('удалён SeekHead');
  if (segCrcNodes.length) parts.push('удалены устаревшие CRC-32');
  const message = `Удалены метаданные MKV: ${parts.join('; ')}`;

  return { bytes: builder.toBytes(), status: 'cleaned', message };
}
