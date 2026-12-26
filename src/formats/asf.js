/**
 * WMA / ASF (Advanced Systems Format): удаление метаданных из Header Object.
 *
 * Что удаляется (объекты ASF внутри Header Object):
 *  - Content Description Object — Title, Author, Copyright, Description, Rating;
 *  - Extended Content Description Object — теги `title`, `Author`, `WM/AlbumTitle`,
 *    `WM/Genre`, `WM/Year`, `WM/TrackNumber`, `WM/Picture` (обложка), `WM/EncodingSettings` и др.;
 *  - вложенные в Header Extension Object: Metadata Object и Metadata Library Object
 *    (там же обычно лежит `WM/Picture`).
 * В File Properties Object обнуляется Creation Date (FILETIME, 8 байт).
 * Пересчитываются: размер Header Object, размер Header Extension Object (и его
 * Extension Data Size), число объектов заголовка и File Size в File Properties.
 * Data Object (звук) и все объекты после заголовка копируются байт-в-байт.
 * Stream Properties, Codec List, Stream Bitrate Properties, Padding — не трогаются.
 *
 * @module formats/asf
 */

import { u16le, u32le, u64le, w32le, ChunkBuilder } from '../util/bytes.js';
import { field, finalizeFields } from '../util/field.js';

const NOT_ASF = 'Файл повреждён или это не WMA/ASF';
const BROKEN = 'Файл повреждён: нарушена структура ASF';

/**
 * GUID объектов ASF ровно в том виде, как они записаны в файле
 * (первые три поля — little-endian, 32 hex-символа в нижнем регистре).
 */
const GUID = {
  header: '3026b2758e66cf11a6d900aa0062ce6c',
  fileProperties: 'a1dcab8c47a9cf118ee400c00c205365',
  headerExtension: 'b503bf5f2ea9cf118ee300c00c205365',
  contentDescription: '3326b2758e66cf11a6d900aa0062ce6c',
  extendedContentDescription: '40a4d0d207e3d21197f000a0c95ea850',
  metadata: 'eacbf8c5af5b77488467aa8c44fa4cca',
  metadataLibrary: '941c23449894d149a1411d134e457054',
  streamProperties: '9107dcb7b7a9cf118ee600c00c205365',
  videoMedia: 'c0ef19bc4d5bcf11a8fd00805f5c442b',
};

/** Ключи дескрипторов (нижний регистр) → [kind, название, риск]. */
const KEY_INFO = {
  // Content Description Object
  title: ['title', 'Название', 'medium'],
  author: ['author', 'Автор', 'high'],
  copyright: ['copyright', 'Авторские права', 'high'],
  description: ['description', 'Описание', 'medium'],
  rating: ['other', 'Рейтинг', 'low'],
  // Extended Content Description / Metadata
  'wm/title': ['title', 'Название', 'medium'],
  'wm/author': ['author', 'Автор', 'high'],
  'wm/albumartist': ['author', 'Альбомный исполнитель', 'high'],
  'wm/album artist': ['author', 'Альбомный исполнитель', 'high'],
  'wm/composer': ['author', 'Композитор', 'high'],
  'wm/conductor': ['author', 'Дирижёр', 'high'],
  'wm/writer': ['author', 'Автор текста', 'high'],
  'wm/originalartist': ['author', 'Оригинальный исполнитель', 'high'],
  'wm/originalauthor': ['author', 'Автор оригинала', 'high'],
  'wm/publisher': ['author', 'Издатель', 'medium'],
  'wm/encodedby': ['software', 'Кодировщик', 'medium'],
  'wm/encodingsettings': ['software', 'Программа кодирования', 'medium'],
  'wm/toolname': ['software', 'Программа кодирования', 'medium'],
  'wm/toolversion': ['software', 'Версия программы кодирования', 'medium'],
  'wm/encodingtime': ['date', 'Дата кодирования', 'medium'],
  'wm/albumtitle': ['other', 'Альбом', 'medium'],
  album: ['other', 'Альбом', 'medium'],
  'wm/genre': ['other', 'Жанр', 'medium'],
  genre: ['other', 'Жанр', 'medium'],
  'wm/year': ['date', 'Год', 'medium'],
  date: ['date', 'Год', 'medium'],
  'wm/originalreleaseyear': ['date', 'Год оригинального релиза', 'medium'],
  comment: ['comment', 'Комментарий', 'medium'],
  'wm/comments': ['comment', 'Комментарий', 'medium'],
  'wm/description': ['description', 'Описание', 'medium'],
  'wm/lyrics': ['comment', 'Текст песни', 'medium'],
  'wm/tracknumber': ['other', 'Номер трека', 'low'],
  'wm/track': ['other', 'Номер трека', 'low'],
  'wm/partofset': ['other', 'Номер диска', 'low'],
  'wm/copyright': ['copyright', 'Авторские права', 'high'],
  'wm/isrc': ['serial', 'ISRC', 'medium'],
  'wm/language': ['other', 'Язык', 'low'],
  'wm/beatsperminute': ['other', 'Темп (BPM)', 'low'],
  'wm/initialkey': ['other', 'Тональность', 'low'],
  'wm/mood': ['other', 'Настроение', 'low'],
  'wm/mediatype': ['other', 'Тип носителя', 'low'],
  'wm/authorurl': ['other', 'Ссылка на автора', 'low'],
  'wm/providerurl': ['other', 'Ссылка на источник', 'low'],
  'wm/provider': ['author', 'Поставщик содержимого', 'medium'],
  'wm/contentdistributor': ['author', 'Распространитель содержимого', 'medium'],
  'wm/shareduserrating': ['other', 'Оценка пользователя', 'low'],
  'wm/authorrating': ['other', 'Оценка автора', 'low'],
  'wm/picture': ['cover', 'Обложка (WM/Picture)', 'low'],
};

/** Правило риска для прочих `WM/*`: гео/пользователь/владелец — high. */
const RISKY_KEY = /geo|user|owner|e-?mail|passw|login|account/i;

/** Читает GUID (16 байт) как 32 hex-символа. */
function readGuid(bytes, offset) {
  let s = '';
  for (let i = 0; i < 16; i++) s += bytes[offset + i].toString(16).padStart(2, '0');
  return s;
}

/** Записывает 64-битное little-endian число (безопасно до 2^53). */
function writeU64le(bytes, offset, value) {
  const lo = value % 0x100000000;
  const hi = Math.floor(value / 0x100000000);
  w32le(bytes, offset, lo);
  w32le(bytes, offset + 4, hi);
}

/** Декодирует UTF-16LE строку, убирая нули-терминаторы. */
function decodeUtf16(bytes, start, len) {
  const end = Math.min(start + len, bytes.length);
  if (end <= start) return '';
  try {
    return new TextDecoder('utf-16le', { fatal: false }).decode(bytes.subarray(start, end))
      .replace(/\u0000+$/g, '')
      .replace(/\u0000/g, ' ')
      .trim();
  } catch {
    return '';
  }
}

/** Размер для показа: байты или КБ. */
function formatSize(n) {
  if (n >= 1024) return `${Math.round(n / 1024)} КБ`;
  return `${n} байт`;
}

/**
 * Разбирает Header Object и список объектов верхнего уровня.
 * @param {Uint8Array} bytes
 * @returns {{headerSize:number, objects:Array<{guid:string,start:number,size:number,end:number}>}}
 */
function parseHeader(bytes) {
  if (bytes.length < 30) throw new Error(NOT_ASF);
  if (readGuid(bytes, 0) !== GUID.header) throw new Error(NOT_ASF);
  let headerSize;
  try {
    headerSize = u64le(bytes, 16);
  } catch {
    throw new Error(NOT_ASF);
  }
  if (!Number.isSafeInteger(headerSize) || headerSize < 30 || headerSize > bytes.length) throw new Error(BROKEN);
  const numObjects = u32le(bytes, 24);
  if (numObjects < 1 || numObjects > 100000) throw new Error(BROKEN);
  const objects = [];
  let p = 30;
  for (let i = 0; i < numObjects; i++) {
    if (p + 24 > headerSize) throw new Error(BROKEN);
    const guid = readGuid(bytes, p);
    const size = u64le(bytes, p + 16);
    if (!Number.isSafeInteger(size) || size < 24 || p + size > headerSize) throw new Error(BROKEN);
    objects.push({ guid, start: p, size, end: p + size });
    p += size;
  }
  if (p !== headerSize) throw new Error(BROKEN);
  return { headerSize, objects };
}

/**
 * Есть ли в ASF-контейнере видео-поток (то есть это WMV, а не WMA).
 * Проверяет Stream Properties Object в Header Object: тип потока Video Media.
 * Повреждённый файл — `false` (пусть дальше решают scan/clean).
 * @param {Uint8Array} bytes
 * @returns {boolean}
 */
export function hasVideoStream(bytes) {
  try {
    if (!(bytes instanceof Uint8Array)) return false;
    const { objects } = parseHeader(bytes);
    for (const o of objects) {
      if (o.guid === GUID.streamProperties && o.size >= 24 + 16 && readGuid(bytes, o.start + 24) === GUID.videoMedia) {
        return true;
      }
    }
  } catch {
    /* повреждённый заголовок — не наше дело, пусть падает на scan/clean */
  }
  return false;
}

/**
 * Разбирает Header Extension Object и вложенные в него объекты.
 * @param {Uint8Array} bytes
 * @param {{start:number,size:number,end:number}} obj
 */
function parseHeaderExtension(bytes, obj) {
  if (obj.size < 46) throw new Error(BROKEN);
  const dataSize = u32le(bytes, obj.start + 42);
  const dataStart = obj.start + 46;
  const dataEnd = dataStart + dataSize;
  if (dataEnd > obj.end) throw new Error(BROKEN);
  const nested = [];
  let p = dataStart;
  while (p < dataEnd) {
    if (p + 24 > dataEnd) throw new Error(BROKEN);
    const guid = readGuid(bytes, p);
    const size = u64le(bytes, p + 16);
    if (!Number.isSafeInteger(size) || size < 24 || p + size > dataEnd) throw new Error(BROKEN);
    nested.push({ guid, start: p, size, end: p + size });
    p += size;
  }
  return { dataStart, dataEnd, nested };
}

/**
 * Content Description Object: 5 длин (WORD) + 5 строк UTF-16LE.
 * @param {Uint8Array} bytes
 * @param {{start:number,size:number,end:number}} obj
 */
function parseContentDescription(bytes, obj) {
  const out = [];
  if (obj.size < 34) throw new Error(BROKEN);
  const defs = [
    ['title', 'Название', 'medium'],
    ['author', 'Автор', 'high'],
    ['copyright', 'Авторские права', 'high'],
    ['description', 'Описание', 'medium'],
    ['other', 'Рейтинг', 'low'],
  ];
  let q = obj.start + 34;
  for (let i = 0; i < 5; i++) {
    const len = u16le(bytes, obj.start + 24 + i * 2);
    if (q + len > obj.end) throw new Error(BROKEN);
    const text = decodeUtf16(bytes, q, len);
    if (text) out.push(field(defs[i][0], defs[i][1], text, defs[i][2]));
    q += len;
  }
  return out;
}

/**
 * Превращает сырое значение дескриптора в поле отчёта.
 * @param {string} name — имя дескриптора (как в файле)
 * @param {number} type — тип данных ASF
 * @param {Uint8Array} bytes
 * @param {number} start
 * @param {number} len
 * @param {boolean} metadata — объект метаданных (BOOL занимает 2 байта, а не 4)
 */
function descriptorField(name, type, bytes, start, len, metadata) {
  const key = name.toLowerCase();
  const info = KEY_INFO[key];
  const isCover = key === 'wm/picture';
  if (type === 0) {
    const text = decodeUtf16(bytes, start, len);
    if (!text) return null;
    if (info) return field(info[0], info[1], text, info[2]);
    if (key.startsWith('wm/')) return field('tag', `ASF: ${name}`, text, RISKY_KEY.test(key) ? 'high' : 'medium');
    return field('tag', `ASF: ${name}`, text, RISKY_KEY.test(key) ? 'high' : 'low');
  }
  if (type === 1) {
    // Байтовый массив: WM/Picture — тип(1) + размер данных(4) + MIME (UTF-16LE) + данные
    let size = len;
    if (isCover && len >= 5) {
      const dataLen = u32le(bytes, start + 1);
      if (dataLen > 0 && dataLen <= len) size = dataLen;
    }
    if (isCover) return field('cover', 'Обложка (WM/Picture)', `обложка, ${formatSize(size)}`, 'low');
    if (info) return field(info[0], info[1], `двоичные данные, ${len} байт`, info[2]);
    return field('tag', `ASF: ${name}`, `двоичные данные, ${len} байт`, RISKY_KEY.test(key) ? 'high' : 'low');
  }
  if (type === 2) {
    const flag = metadata ? (len >= 2 ? u16le(bytes, start) : 0) : (len >= 4 ? u32le(bytes, start) : 0);
    const text = flag ? 'да' : 'нет';
    if (info) return field(info[0], info[1], text, info[2]);
    return field('tag', `ASF: ${name}`, text, 'low');
  }
  if (type === 3 && len >= 4) {
    const text = String(u32le(bytes, start));
    if (info) return field(info[0], info[1], text, info[2]);
    return field('tag', `ASF: ${name}`, text, RISKY_KEY.test(key) ? 'high' : 'low');
  }
  if (type === 4 && len >= 8) {
    const text = String(u64le(bytes, start));
    if (info) return field(info[0], info[1], text, info[2]);
    return field('tag', `ASF: ${name}`, text, RISKY_KEY.test(key) ? 'high' : 'low');
  }
  if (type === 5 && len >= 2) {
    const text = String(u16le(bytes, start));
    if (info) return field(info[0], info[1], text, info[2]);
    return field('tag', `ASF: ${name}`, text, RISKY_KEY.test(key) ? 'high' : 'low');
  }
  if (type === 6 && len >= 16) {
    const text = readGuid(bytes, start);
    if (info) return field(info[0], info[1], text, info[2]);
    return field('tag', `ASF: ${name}`, text, 'low');
  }
  return null;
}

/**
 * Extended Content Description Object: count(WORD), затем записи
 * «длина имени(WORD) + имя(UTF-16LE) + тип(WORD) + длина значения(WORD) + значение».
 * @param {Uint8Array} bytes
 * @param {{start:number,size:number,end:number}} obj
 */
function parseExtendedContentDescription(bytes, obj) {
  const out = [];
  if (obj.size < 26) throw new Error(BROKEN);
  const count = u16le(bytes, obj.start + 24);
  let q = obj.start + 26;
  for (let i = 0; i < count; i++) {
    if (q + 2 > obj.end) throw new Error(BROKEN);
    const nameLen = u16le(bytes, q);
    q += 2;
    if (q + nameLen + 4 > obj.end) throw new Error(BROKEN);
    const name = decodeUtf16(bytes, q, nameLen);
    q += nameLen;
    const type = u16le(bytes, q);
    const valueLen = u16le(bytes, q + 2);
    q += 4;
    if (q + valueLen > obj.end) throw new Error(BROKEN);
    const f = descriptorField(name, type, bytes, q, valueLen, false);
    if (f) out.push(f);
    q += valueLen;
  }
  return out;
}

/**
 * Metadata Object / Metadata Library Object:
 * count(WORD), затем записи «4 поля по WORD + длина данных(DWORD) + имя(UTF-16LE) + данные».
 * @param {Uint8Array} bytes
 * @param {{start:number,size:number,end:number}} obj
 */
function parseMetadataObject(bytes, obj) {
  const out = [];
  if (obj.size < 26) throw new Error(BROKEN);
  const count = u16le(bytes, obj.start + 24);
  let q = obj.start + 26;
  for (let i = 0; i < count; i++) {
    if (q + 12 > obj.end) throw new Error(BROKEN);
    const nameLen = u16le(bytes, q + 4);
    const type = u16le(bytes, q + 6);
    const dataLen = u32le(bytes, q + 8);
    q += 12;
    if (q + nameLen > obj.end || q + nameLen + dataLen > obj.end) throw new Error(BROKEN);
    const name = decodeUtf16(bytes, q, nameLen);
    q += nameLen;
    const f = descriptorField(name, type, bytes, q, dataLen, true);
    if (f) out.push(f);
    q += dataLen;
  }
  return out;
}

/**
 * Поле «Дата создания» из File Properties Object (FILETIME: 100 нс от 1601-01-01 UTC).
 * @param {Uint8Array} bytes
 * @param {{start:number,size:number}} obj
 */
function creationDateField(bytes, obj) {
  if (obj.size < 104) return null;
  const ft = u64le(bytes, obj.start + 48);
  if (!ft || !Number.isFinite(ft)) return null;
  const ms = Math.round(ft / 10000) - 11644473600000;
  const d = new Date(ms);
  const year = d.getUTCFullYear();
  if (!Number.isFinite(ms) || Number.isNaN(d.getTime()) || year < 1601 || year > 9999) return null;
  const iso = d.toISOString().replace('T', ' ').replace(/\.\d+Z$/, ' UTC');
  return field('date', 'Дата создания', iso, 'medium');
}

/**
 * Поля отчёта: теги и дата создания из заголовка ASF.
 * @param {Uint8Array} bytes
 */
export function scan(bytes) {
  if (!(bytes instanceof Uint8Array)) throw new TypeError('Ожидался Uint8Array');
  const { objects } = parseHeader(bytes);
  const out = [];
  for (const obj of objects) {
    try {
      if (obj.guid === GUID.contentDescription) {
        out.push(...parseContentDescription(bytes, obj));
      } else if (obj.guid === GUID.extendedContentDescription) {
        out.push(...parseExtendedContentDescription(bytes, obj));
      } else if (obj.guid === GUID.fileProperties) {
        const f = creationDateField(bytes, obj);
        if (f) out.push(f);
      } else if (obj.guid === GUID.headerExtension) {
        const ext = parseHeaderExtension(bytes, obj);
        for (const n of ext.nested) {
          if (n.guid === GUID.metadata || n.guid === GUID.metadataLibrary) {
            out.push(...parseMetadataObject(bytes, n));
          }
        }
      }
    } catch {
      /* битый объект с метаданными — пропускаем, файл всё равно чистим целиком */
    }
  }
  return finalizeFields(out);
}

/**
 * Очистка WMA/ASF: удаление объектов с метаданными и обнуление даты создания.
 * @param {Uint8Array} bytes
 * @param {{keepIcc?:boolean, scrubUnknown?:boolean}} [options] — для ASF не используются
 */
export function clean(bytes, options) {
  void options;
  if (!(bytes instanceof Uint8Array)) throw new TypeError('Ожидался Uint8Array');
  const { headerSize, objects } = parseHeader(bytes);
  /** @type {Array<{guid:string, data:Uint8Array}>} */
  const parts = [];
  const removed = [];
  let creationZeroed = false;

  for (const obj of objects) {
    if (obj.guid === GUID.contentDescription) {
      removed.push('описание файла (Content Description)');
      continue;
    }
    if (obj.guid === GUID.extendedContentDescription) {
      removed.push('расширенные теги (Extended Content Description)');
      continue;
    }
    if (obj.guid === GUID.headerExtension) {
      const ext = parseHeaderExtension(bytes, obj);
      const keptNested = [];
      let nestedRemoved = 0;
      for (const n of ext.nested) {
        if (n.guid === GUID.metadata) {
          nestedRemoved++;
          removed.push('объект метаданных (Metadata)');
          continue;
        }
        if (n.guid === GUID.metadataLibrary) {
          nestedRemoved++;
          removed.push('библиотека метаданных (Metadata Library)');
          continue;
        }
        keptNested.push(n);
      }
      if (nestedRemoved === 0) {
        parts.push({ guid: obj.guid, data: bytes.subarray(obj.start, obj.end) });
        continue;
      }
      // Пересобираем Header Extension Object: шапка 46 байт + оставшиеся вложенные объекты
      const nestedBuilder = new ChunkBuilder();
      for (const n of keptNested) nestedBuilder.push(bytes.subarray(n.start, n.end));
      const nested = nestedBuilder.toBytes();
      const extHead = bytes.slice(obj.start, obj.start + 46);
      writeU64le(extHead, 16, 46 + nested.length);
      w32le(extHead, 42, nested.length);
      const builder = new ChunkBuilder();
      builder.push(extHead).push(nested);
      parts.push({ guid: obj.guid, data: builder.toBytes() });
      continue;
    }
    if (obj.guid === GUID.fileProperties) {
      const copy = bytes.slice(obj.start, obj.end);
      if (copy.length >= 104 && u64le(copy, 48) !== 0) {
        copy.fill(0, 48, 56); // Creation Date → 0
        creationZeroed = true;
      }
      parts.push({ guid: obj.guid, data: copy });
      continue;
    }
    parts.push({ guid: obj.guid, data: bytes.subarray(obj.start, obj.end) });
  }

  if (removed.length === 0 && !creationZeroed) {
    return { bytes: null, status: 'clean_noop', message: 'Метаданные не найдены — файл не изменён' };
  }

  let bodySize = 0;
  for (const p of parts) bodySize += p.data.length;
  const newHeaderSize = 30 + bodySize;
  const tail = bytes.subarray(headerSize);
  const newFileSize = newHeaderSize + tail.length;
  for (const p of parts) {
    if (p.guid === GUID.fileProperties && p.data.length >= 104) writeU64le(p.data, 40, newFileSize);
  }
  const head = bytes.slice(0, 30);
  writeU64le(head, 16, newHeaderSize);
  w32le(head, 24, parts.length);

  const builder = new ChunkBuilder();
  builder.push(head);
  for (const p of parts) builder.push(p.data);
  builder.push(tail);

  const notes = [];
  if (removed.length) notes.push(`удалено: ${removed.join(', ')}`);
  if (creationZeroed) notes.push('дата создания обнулена');
  return {
    bytes: builder.toBytes(),
    status: 'cleaned',
    message: `Метаданные WMA/ASF очищены (${notes.join('; ')})`,
  };
}
