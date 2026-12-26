/**
 * MP3: удаление ID3v2 (все версии, с unsynchronisation/footer), ID3v1, APEv2, Lyrics3.
 * Аудиокадры копируются байт-в-байт.
 * @module formats/mp3
 */

import { finalizeFields } from '../util/field.js';
import { stripLeadingTagsInfo, scanTrailingTags } from './id3.js';

const NOT_MP3 = 'Файл повреждён или это не MP3';

/**
 * Поля отчёта MP3.
 * @param {Uint8Array} bytes
 */
export function scan(bytes) {
  const head = stripLeadingTagsInfo(bytes);
  const tails = scanTrailingTags(bytes, bytes.length);
  return finalizeFields([...head.fields, ...tails.fields]);
}

/**
 * Очистка MP3.
 * @param {Uint8Array} bytes
 */
export function clean(bytes) {
  let head;
  let tails;
  try {
    head = stripLeadingTagsInfo(bytes);
    tails = scanTrailingTags(bytes, bytes.length);
  } catch {
    throw new Error(NOT_MP3);
  }
  const start = Math.min(head.start, bytes.length);
  const end = Math.max(start, Math.min(tails.end, bytes.length));
  if (start === 0 && end === bytes.length) {
    return { bytes: null, status: 'clean_noop', message: 'Метаданные не найдены — файл не изменён' };
  }
  const result = bytes.slice(start, end);
  const kinds = [];
  if (head.blocks > 0) kinds.push('ID3v2/APEv2 в начале');
  if (tails.tags.length) kinds.push(...tails.tags);
  const msg = result.length === 0
    ? 'Файл состоял только из тегов — аудиоданных не осталось'
    : `Удалены теги: ${kinds.join(', ') || 'метаданные'}`;
  return { bytes: result, status: 'cleaned', message: msg };
}
