/**
 * ZIP: удаление комментариев архива/записей, extra-полей и дат (→ 1980-01-01).
 * Содержимое записей не перепаковывается: сжатые байты копируются как есть.
 * @module formats/zip
 */

import { readZip, writeZip, keepEntry, DOS_DATE_1980, DOS_TIME_1980 } from '../util/zip.js';
import { field, finalizeFields } from '../util/field.js';

/** Названия распространённых extra-полей. */
const EXTRA_NAMES = {
  0x0001: 'Zip64',
  0x0007: 'AV Info',
  0x0009: 'OS/2',
  0x000a: 'NTFS (время)',
  0x000c: 'Unix (время)',
  0x000d: 'Unix (UID/GID)',
  0x000e: 'PKWARE Unix',
  0x0014: 'PKCS#7',
  0x0015: 'X.509',
  0x0017: 'Strong Encryption',
  0x0018: 'Record Management',
  0x0019: 'PKCS#7 (ключ)',
  0x5455: 'Extended Timestamp',
  0x5855: 'Info-ZIP Unix',
  0x6375: 'Unicode Comment',
  0x7075: 'Unicode Path',
  0x7875: 'Unix UID/GID',
  0x9901: 'AES Encryption',
  0x9902: 'Info-ZIP Unicode',
};

/**
 * DOS-дата/время → строка.
 * @param {number} date
 * @param {number} time
 */
export function dosDateTimeToString(date, time) {
  const day = date & 0x1f;
  const month = (date >> 5) & 0x0f;
  const year = 1980 + ((date >> 9) & 0x7f);
  const sec = (time & 0x1f) * 2;
  const min = (time >> 5) & 0x3f;
  const hour = (time >> 11) & 0x1f;
  const p2 = (n) => String(n).padStart(2, '0');
  return `${year}-${p2(month)}-${p2(day)} ${p2(hour)}:${p2(min)}:${p2(sec)}`;
}

/**
 * Есть ли в архиве метаданные контейнера.
 * @param {object} zip
 */
export function zipHasContainerMeta(zip) {
  if (zip.comment) return true;
  for (const e of zip.entries) {
    if (e.entryComment) return true;
    if (e.modDate !== DOS_DATE_1980 || e.modTime !== DOS_TIME_1980) return true;
    if (e.extraFields.some((f) => f.id !== 0x0001)) return true;
  }
  return false;
}

/**
 * Поля отчёта ZIP.
 * @param {Uint8Array} bytes
 */
export function scan(bytes) {
  const zip = readZip(bytes);
  const out = [];
  if (zip.comment) out.push(field('comment', 'Комментарий архива', zip.comment, 'medium'));
  for (const e of zip.entries) {
    if (e.entryComment) out.push(field('comment', `Комментарий записи «${e.name}»`, e.entryComment, 'medium'));
  }
  let extraCount = 0;
  const extraKinds = new Set();
  for (const e of zip.entries) {
    for (const f of e.extraFields) {
      if (f.id === 0x0001) continue; // Zip64 — структурное поле
      extraCount++;
      extraKinds.add(EXTRA_NAMES[f.id] || `0x${f.id.toString(16).padStart(4, '0')}`);
    }
  }
  if (extraCount > 0) {
    const f = field('other', 'Дополнительные поля записей (extra)', `${extraCount} шт.: ${[...extraKinds].slice(0, 6).join(', ')}`, 'low');
    if (f) out.push(f);
  }
  const dates = new Set();
  for (const e of zip.entries) {
    if (e.modDate !== DOS_DATE_1980 || e.modTime !== DOS_TIME_1980) {
      dates.add(dosDateTimeToString(e.modDate, e.modTime));
    }
  }
  if (dates.size > 0) {
    const list = [...dates].sort();
    const f = field('date', 'Даты изменения файлов в архиве', `${list.slice(0, 4).join('; ')}${list.length > 4 ? ` и ещё ${list.length - 4}` : ''}`, 'low');
    if (f) out.push(f);
  }
  return finalizeFields(out);
}

/**
 * Очистка ZIP (контейнер).
 * @param {Uint8Array} bytes
 */
export function clean(bytes) {
  const zip = readZip(bytes);
  if (!zipHasContainerMeta(zip)) {
    return { bytes: null, status: 'clean_noop', message: 'Метаданные не найдены — файл не изменён' };
  }
  const entries = zip.entries.map((e) => keepEntry(bytes, e));
  const result = writeZip(entries);
  return { bytes: result, status: 'cleaned', message: 'Удалены комментарии, extra-поля и даты; содержимое записей не изменено' };
}

/** Экспорт для ooxml/odf: проверка «есть ли контейнерные метаданные». */
export { readZip, writeZip, keepEntry };
