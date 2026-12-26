/**
 * Синхронный разбор и сборка ZIP-контейнеров (нужен для ZIP, OOXML, ODF).
 *
 * Чтение: центральный каталог (+Zip64), имена, флаги, метод сжатия,
 * распаковка записей (stored/deflate) через собственный inflate.
 * Запись: новые локальные заголовки; неизменённые записи переносятся
 * «как есть» (их сжатые байты копируются без перепаковки → содержимое
 * записей байт-в-байт), даты и комментарии сбрасываются.
 * @module util/zip
 */

import {
  u16le, u32le, u64le, w16le, w32le, crc32, utf8Encode, latin1Decode, indexOfBytes, ChunkBuilder,
} from './bytes.js';
import { inflateRaw } from './inflate.js';

export const SIG_LOCAL = 0x04034b50;
export const SIG_CENTRAL = 0x02014b50;
export const SIG_EOCD = 0x06054b50;
export const SIG_EOCD64 = 0x06064b50;
export const SIG_EOCD64_LOCATOR = 0x07064b50;
export const SIG_DESCRIPTOR = 0x08074b50;

/** Дата DOS для 1980-01-01 00:00:00 (обнулённая дата в ZIP). */
export const DOS_TIME_1980 = 0x0000;
export const DOS_DATE_1980 = 0x0021;

const ZIP_ERROR = 'ZIP-архив повреждён или обрезан';

/**
 * Ищет EOCD-запись с конца файла.
 * @param {Uint8Array} bytes
 * @returns {number} смещение или -1
 */
function findEocd(bytes) {
  const minStart = Math.max(0, bytes.length - 22 - 0xffff);
  for (let i = bytes.length - 22; i >= minStart; i--) {
    if (bytes[i] === 0x50 && bytes[i + 1] === 0x4b && bytes[i + 2] === 0x05 && bytes[i + 3] === 0x06) {
      const commentLen = u16le(bytes, i + 20);
      if (i + 22 + commentLen === bytes.length) return i;
    }
  }
  // Файлы с «хвостом» после комментария — берём последний валидный EOCD
  for (let i = bytes.length - 22; i >= minStart; i--) {
    if (bytes[i] === 0x50 && bytes[i + 1] === 0x4b && bytes[i + 2] === 0x05 && bytes[i + 3] === 0x06) {
      const commentLen = u16le(bytes, i + 20);
      if (i + 22 + commentLen <= bytes.length) return i;
    }
  }
  return -1;
}

/**
 * Разбирает extra-поле на подполя.
 * @param {Uint8Array} extra
 * @returns {Array<{id:number,data:Uint8Array}>}
 */
export function parseExtraFields(extra) {
  const out = [];
  let p = 0;
  while (p + 4 <= extra.length) {
    const id = u16le(extra, p);
    const size = u16le(extra, p + 2);
    if (p + 4 + size > extra.length) break;
    out.push({ id, data: extra.subarray(p + 4, p + 4 + size) });
    p += 4 + size;
  }
  return out;
}

/**
 * Декодирует имя записи: UTF-8 при флаге 0x0800, иначе — UTF-8 если валиден, иначе Latin-1.
 * @param {Uint8Array} bytes
 * @param {boolean} utf8Flag
 */
function decodeName(bytes, utf8Flag) {
  if (utf8Flag) return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return latin1Decode(bytes, 0, bytes.length);
  }
}

/**
 * Читает ZIP-контейнер.
 * @param {Uint8Array} bytes
 * @returns {{entries: Array<object>, comment: string, commentBytes: Uint8Array, eocdOffset: number}}
 */
export function readZip(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length < 22) throw new Error(ZIP_ERROR);
  const eocd = findEocd(bytes);
  if (eocd < 0) throw new Error(ZIP_ERROR);

  let totalEntries = u16le(bytes, eocd + 10);
  let cdSize = u32le(bytes, eocd + 12);
  let cdOffset = u32le(bytes, eocd + 16);
  const commentLen = u16le(bytes, eocd + 20);
  const commentBytes = bytes.subarray(eocd + 22, Math.min(bytes.length, eocd + 22 + commentLen));
  let comment = '';
  try {
    comment = decodeName(commentBytes, true);
  } catch {
    comment = latin1Decode(commentBytes, 0, commentBytes.length);
  }

  if (eocd >= 20 && u32le(bytes, eocd - 20) === SIG_EOCD64_LOCATOR) {
    const eocd64Offset = u64le(bytes, eocd - 12);
    if (eocd64Offset + 56 <= bytes.length && u32le(bytes, eocd64Offset) === SIG_EOCD64) {
      totalEntries = u64le(bytes, eocd64Offset + 32);
      cdSize = u64le(bytes, eocd64Offset + 40);
      cdOffset = u64le(bytes, eocd64Offset + 48);
    }
  }
  if (cdOffset + cdSize > bytes.length) throw new Error(ZIP_ERROR);

  const entries = [];
  let p = cdOffset;
  const cdEnd = cdOffset + cdSize;
  for (let i = 0; i < totalEntries && p + 46 <= cdEnd; i++) {
    if (u32le(bytes, p) !== SIG_CENTRAL) throw new Error(ZIP_ERROR);
    const flags = u16le(bytes, p + 8);
    const method = u16le(bytes, p + 10);
    const modTime = u16le(bytes, p + 12);
    const modDate = u16le(bytes, p + 14);
    let crc = u32le(bytes, p + 16);
    let compSize = u32le(bytes, p + 20);
    let uncompSize = u32le(bytes, p + 24);
    const nameLen = u16le(bytes, p + 28);
    const extraLen = u16le(bytes, p + 30);
    const entryCommentLen = u16le(bytes, p + 32);
    const diskStart = u16le(bytes, p + 34);
    const internalAttrs = u16le(bytes, p + 36);
    const externalAttrs = u32le(bytes, p + 38);
    let localOffset = u32le(bytes, p + 42);
    const nameStart = p + 46;
    const extraStart = nameStart + nameLen;
    const commentStart = extraStart + extraLen;
    if (commentStart + entryCommentLen > cdEnd) throw new Error(ZIP_ERROR);
    const nameBytes = bytes.subarray(nameStart, extraStart);
    const extra = bytes.subarray(extraStart, commentStart);
    const entryCommentBytes = bytes.subarray(commentStart, commentStart + entryCommentLen);

    let zip64 = false;
    for (const f of parseExtraFields(extra)) {
      if (f.id === 0x0001) {
        zip64 = true;
        let q = 0;
        if (uncompSize === 0xffffffff && q + 8 <= f.data.length) {
          uncompSize = u64le(f.data, q);
          q += 8;
        }
        if (compSize === 0xffffffff && q + 8 <= f.data.length) {
          compSize = u64le(f.data, q);
          q += 8;
        }
        if (localOffset === 0xffffffff && q + 8 <= f.data.length) {
          localOffset = u64le(f.data, q);
          q += 8;
        }
        if (diskStart === 0xffff && q + 4 <= f.data.length) q += 4;
      }
    }

    // Локальный заголовок: имя и extra могут отличаться от центрального каталога
    if (localOffset + 30 > bytes.length) throw new Error(ZIP_ERROR);
    if (u32le(bytes, localOffset) !== SIG_LOCAL) throw new Error(ZIP_ERROR);
    const localNameLen = u16le(bytes, localOffset + 26);
    const localExtraLen = u16le(bytes, localOffset + 28);
    const dataOffset = localOffset + 30 + localNameLen + localExtraLen;
    if (dataOffset + compSize > bytes.length) throw new Error(ZIP_ERROR);

    entries.push({
      name: decodeName(nameBytes, (flags & 0x0800) !== 0),
      index: i,
      versionMadeBy: u16le(bytes, p + 4),
      versionNeeded: u16le(bytes, p + 6),
      flags,
      method,
      modTime,
      modDate,
      crc32: crc,
      compSize,
      uncompSize,
      nameLen,
      localNameLen,
      extraLen,
      localExtraLen,
      commentLen: entryCommentLen,
      internalAttrs,
      externalAttrs,
      localOffset,
      dataOffset,
      nameBytes,
      extra,
      entryComment: decodeName(entryCommentBytes, (flags & 0x0800) !== 0),
      extraFields: parseExtraFields(extra),
      zip64,
      encrypted: (flags & 0x0001) !== 0,
      isDirectory: nameBytes.length > 0 && nameBytes[nameBytes.length - 1] === 0x2f,
    });

    p = commentStart + entryCommentLen;
  }

  return { entries, comment, commentBytes, eocdOffset: eocd };
}

/**
 * Распакованное содержимое записи.
 * @param {Uint8Array} bytes — весь архив
 * @param {object} entry — из readZip
 * @returns {Uint8Array}
 */
export function readZipEntry(bytes, entry) {
  if (entry.encrypted) throw new Error('Запись ZIP защищена паролем');
  const raw = bytes.subarray(entry.dataOffset, entry.dataOffset + entry.compSize);
  if (entry.method === 0) {
    if (entry.compSize === entry.uncompSize || entry.uncompSize === 0) return raw.slice();
    return raw.slice(0, entry.uncompSize);
  }
  if (entry.method === 8) return inflateRaw(raw, entry.uncompSize);
  throw new Error(`ZIP: метод сжатия ${entry.method} не поддерживается`);
}

/**
 * Распакованное содержимое записи по имени (или null).
 * @param {Uint8Array} bytes
 * @param {object} zip — результат readZip
 * @param {string} name
 * @returns {Uint8Array|null}
 */
export function readZipEntryByName(bytes, zip, name) {
  const e = zip.entries.find((x) => x.name === name);
  if (!e) return null;
  return readZipEntry(bytes, e);
}

/**
 * Находит запись по имени.
 * @param {object} zip
 * @param {string} name
 */
export function findEntry(zip, name) {
  return zip.entries.find((e) => e.name === name) || null;
}

/**
 * Готовит запись для перезаписи без изменений: сжатые байты копируются как есть.
 * @param {Uint8Array} bytes
 * @param {object} entry
 */
export function keepEntry(bytes, entry) {
  return {
    name: entry.nameBytes.slice(),
    nameIsBytes: true,
    compressed: bytes.subarray(entry.dataOffset, entry.dataOffset + entry.compSize),
    method: entry.method,
    flags: entry.flags,
    encrypted: entry.encrypted,
    crc32: entry.crc32,
    uncompSize: entry.uncompSize,
    versionMadeBy: entry.versionMadeBy,
    internalAttrs: entry.internalAttrs,
    externalAttrs: entry.externalAttrs,
  };
}

/**
 * Создаёт запись с новым содержимым (без сжатия — stored).
 * @param {string} name
 * @param {Uint8Array} data
 * @param {object} [base] — исходная запись (для атрибутов)
 */
export function newStoredEntry(name, data, base = null) {
  return {
    name,
    data,
    method: 0,
    flags: 0,
    encrypted: false,
    versionMadeBy: base ? base.versionMadeBy : 20,
    internalAttrs: base ? base.internalAttrs : 0,
    externalAttrs: base ? base.externalAttrs : 0,
  };
}

/**
 * Собирает ZIP-архив.
 * Запись: `{ name | nameBytes, data? (несжатые), compressed? + crc32 + uncompSize + method,
 *   flags?, encrypted?, versionMadeBy?, internalAttrs?, externalAttrs? }`.
 * Даты всегда 1980-01-01, extra-поля и комментарии не пишутся.
 * @param {Array<object>} entries
 * @param {{comment?: string}} [options]
 * @returns {Uint8Array}
 */
export function writeZip(entries, options = {}) {
  const builder = new ChunkBuilder();
  let offset = 0;
  const push = (chunk) => {
    builder.push(chunk);
    offset += chunk.length;
  };

  const centralRecords = [];

  for (const e of entries) {
    const nameBytes = e.nameIsBytes && e.nameBytes instanceof Uint8Array
      ? e.nameBytes
      : (typeof e.name === 'string' ? utf8Encode(e.name) : Uint8Array.from(e.name));
    let data = null;
    let compressed;
    let method;
    let crc;
    let uncompSize;
    let compSize;
    if (e.data instanceof Uint8Array) {
      data = e.data;
      method = 0;
      crc = crc32(data);
      uncompSize = data.length;
      compSize = data.length;
      compressed = data;
    } else if (e.compressed instanceof Uint8Array) {
      compressed = e.compressed;
      method = e.method === 8 ? 8 : 0;
      crc = e.crc32 >>> 0;
      uncompSize = e.uncompSize >>> 0;
      compSize = compressed.length;
    } else {
      throw new Error('ZIP: запись без данных');
    }

    // Флаги: только шифрование (bit 0) и UTF-8 имена (bit 11); data descriptor не нужен
    let nameIsAscii = true;
    for (let i = 0; i < nameBytes.length; i++) if (nameBytes[i] > 0x7f) { nameIsAscii = false; break; }
    let flags = 0;
    if (e.encrypted || (e.flags & 0x0001)) flags |= 0x0001;
    if (!nameIsAscii || (e.flags & 0x0800)) flags |= 0x0800;

    const localOffset = offset;
    const needLocalZip64 = compSize > 0xffffffff || uncompSize > 0xffffffff;
    const needCentralZip64 = needLocalZip64 || localOffset > 0xffffffff;

    // Локальный заголовок
    const localExtra = [];
    let localComp = compSize;
    let localUncomp = uncompSize;
    if (needLocalZip64) {
      const z = new Uint8Array(20);
      w16le(z, 0, 0x0001);
      w16le(z, 2, 16);
      w32le(z, 4, uncompSize % 0x100000000);
      w32le(z, 8, Math.floor(uncompSize / 0x100000000));
      w32le(z, 12, compSize % 0x100000000);
      w32le(z, 16, Math.floor(compSize / 0x100000000));
      localExtra.push(z);
      localComp = 0xffffffff;
      localUncomp = 0xffffffff;
    }
    const localExtraLen = localExtra.reduce((s, x) => s + x.length, 0);
    const header = new Uint8Array(30);
    w32le(header, 0, SIG_LOCAL);
    w16le(header, 4, needLocalZip64 ? 45 : (e.versionNeeded || 20));
    w16le(header, 6, flags);
    w16le(header, 8, method);
    w16le(header, 10, DOS_TIME_1980);
    w16le(header, 12, DOS_DATE_1980);
    w32le(header, 14, crc);
    w32le(header, 18, localComp);
    w32le(header, 22, localUncomp);
    w16le(header, 26, nameBytes.length);
    w16le(header, 28, localExtraLen);
    push(header);
    push(nameBytes);
    for (const x of localExtra) push(x);
    push(compressed);

    centralRecords.push({
      nameBytes, flags, method, crc, compSize, uncompSize, localOffset,
      needCentralZip64, needLocalZip64,
      versionMadeBy: e.versionMadeBy || 20,
      internalAttrs: e.internalAttrs || 0,
      externalAttrs: e.externalAttrs || 0,
    });
  }

  // Центральный каталог
  const cdOffset = offset;
  for (const r of centralRecords) {
    const centralExtra = [];
    let cComp = r.compSize;
    let cUncomp = r.uncompSize;
    let cOffset = r.localOffset;
    if (r.needCentralZip64) {
      const z = new Uint8Array(28);
      w16le(z, 0, 0x0001);
      w16le(z, 2, 24);
      w32le(z, 4, r.uncompSize % 0x100000000);
      w32le(z, 8, Math.floor(r.uncompSize / 0x100000000));
      w32le(z, 12, r.compSize % 0x100000000);
      w32le(z, 16, Math.floor(r.compSize / 0x100000000));
      w32le(z, 20, r.localOffset % 0x100000000);
      w32le(z, 24, Math.floor(r.localOffset / 0x100000000));
      centralExtra.push(z);
      cComp = 0xffffffff;
      cUncomp = 0xffffffff;
      cOffset = 0xffffffff;
    }
    const extraLen = centralExtra.reduce((s, x) => s + x.length, 0);
    const rec = new Uint8Array(46);
    w32le(rec, 0, SIG_CENTRAL);
    w16le(rec, 4, r.versionMadeBy);
    w16le(rec, 6, r.needLocalZip64 || r.needCentralZip64 ? 45 : 20);
    w16le(rec, 8, r.flags);
    w16le(rec, 10, r.method);
    w16le(rec, 12, DOS_TIME_1980);
    w16le(rec, 14, DOS_DATE_1980);
    w32le(rec, 16, r.crc);
    w32le(rec, 20, cComp);
    w32le(rec, 24, cUncomp);
    w16le(rec, 28, r.nameBytes.length);
    w16le(rec, 30, extraLen);
    w16le(rec, 32, 0);
    w16le(rec, 34, 0);
    w16le(rec, 36, r.internalAttrs);
    w32le(rec, 38, r.externalAttrs);
    w32le(rec, 42, cOffset);
    push(rec);
    push(r.nameBytes);
    for (const x of centralExtra) push(x);
  }
  const cdSize = offset - cdOffset;
  const count = centralRecords.length;
  const needZip64Eocd = count > 0xffff || cdOffset > 0xffffffff || cdSize > 0xffffffff;

  if (needZip64Eocd) {
    // Zip64 end of central directory record (56 байт), затем locator (20 байт)
    const eocd64 = new Uint8Array(56);
    w32le(eocd64, 0, SIG_EOCD64);
    w64le(eocd64, 4, 44); // размер оставшейся части записи
    w16le(eocd64, 12, 45); // version made by
    w16le(eocd64, 14, 45); // version needed
    w32le(eocd64, 16, 0); // номер диска
    w32le(eocd64, 20, 0); // диск с центральным каталогом
    w64le(eocd64, 24, count);
    w64le(eocd64, 32, count);
    w64le(eocd64, 40, cdSize);
    w64le(eocd64, 48, cdOffset);
    const locator = new Uint8Array(20);
    w32le(locator, 0, SIG_EOCD64_LOCATOR);
    w32le(locator, 4, 0);
    w64le(locator, 8, offset); // EOCD64 идёт сразу после центрального каталога
    w32le(locator, 16, 1);
    push(eocd64);
    push(locator);
  }

  const eocd = new Uint8Array(22);
  w32le(eocd, 0, SIG_EOCD);
  w16le(eocd, 4, 0);
  w16le(eocd, 6, 0);
  w16le(eocd, 8, Math.min(count, 0xffff));
  w16le(eocd, 10, Math.min(count, 0xffff));
  w32le(eocd, 12, Math.min(cdSize, 0xffffffff));
  w32le(eocd, 16, Math.min(cdOffset, 0xffffffff));
  w16le(eocd, 20, 0);
  push(eocd);
  return builder.toBytes();
}

/** @param {Uint8Array} b @param {number} o @param {number} v */
function w64le(b, o, v) {
  w32le(b, o, v % 0x100000000);
  w32le(b, o + 4, Math.floor(v / 0x100000000));
}

/**
 * Есть ли в архиве запись с таким именем.
 * @param {object} zip
 * @param {string} name
 */
export function hasEntry(zip, name) {
  return zip.entries.some((e) => e.name === name);
}

/**
 * Является ли файл ZIP-архивом (по сигнатуре локального заголовка или EOCD).
 * @param {Uint8Array} bytes
 */
export function looksLikeZip(bytes) {
  if (bytes.length < 4) return false;
  if (bytes[0] === 0x50 && bytes[1] === 0x4b) {
    return (bytes[2] === 0x03 && bytes[3] === 0x04)
      || (bytes[2] === 0x05 && bytes[3] === 0x06)
      || (bytes[2] === 0x07 && bytes[3] === 0x08);
  }
  return false;
}

export { indexOfBytes };
