/**
 * Monkey's Audio (.ape) и WavPack (.wv): удаление тегов и аудиоданные байт-в-байт.
 *
 * В обоих контейнерах метаданные лежат вне звука:
 *  - APEv2-тег в конце файла (футер `APETAGEX` 32 байта; бывает с заголовком
 *    и без него — заголовок учитывается по флагу «header present»);
 *  - реже APEv1-тег (футер `APETAGEX` версии 1000);
 *  - ID3v1 (`TAG`, 128 байт) в самом конце — после APEv2;
 *  - ведущий ID3v2 перед сигнатурой контейнера.
 * Всё это вырезается; звук (кадры Monkey's Audio / блоки `wvpk`) не меняется.
 * Разбор полей APEv2/ID3v1/ID3v2 — общий с MP3 (`formats/id3.js`).
 *
 * @module formats/ape
 */

import { u32le, matchesAt } from '../util/bytes.js';
import { field, finalizeFields } from '../util/field.js';
import { scanTrailingTags, stripLeadingTagsInfo } from './id3.js';

const NOT_APE = 'Файл повреждён или это не Monkey\'s Audio / WavPack';
const BROKEN_TAG = 'Файл повреждён: тег APEv2 обрезан или имеет неверный размер';
const OVERLAP = 'Файл повреждён: тег пересекается с аудиоданными WavPack';
const NO_META = 'Метаданные не найдены — файл не изменён';

/**
 * Ключи APEv2, которых нет в общей карте `id3.js`: имя поля оттуда (нижний регистр)
 * → [kind, русское название, риск]. Пример: ffmpeg пишет год в APEv2 как `date`, а не `year`.
 */
const EXTRA_APE_FIELDS = {
  'apev2: date': ['date', 'Год (APEv2)', 'medium'],
  'apev2: disc': ['other', 'Номер диска (APEv2)', 'low'],
  'apev2: discnumber': ['other', 'Номер диска (APEv2)', 'low'],
  'apev2: totaltracks': ['other', 'Всего треков (APEv2)', 'low'],
  'apev2: tool name': ['software', 'Программа кодирования (APEv2)', 'medium'],
  'apev2: publisher': ['author', 'Издатель (APEv2)', 'medium'],
  'apev2: label': ['author', 'Издатель (APEv2)', 'medium'],
  'apev2: conductor': ['author', 'Дирижёр (APEv2)', 'high'],
  'apev2: lyricist': ['author', 'Автор текста (APEv2)', 'high'],
  'apev2: lyric': ['comment', 'Текст песни (APEv2)', 'medium'],
  'apev2: lyrics': ['comment', 'Текст песни (APEv2)', 'medium'],
  'apev2: language': ['other', 'Язык (APEv2)', 'low'],
  'apev2: media': ['other', 'Тип носителя (APEv2)', 'low'],
  'apev2: isrc': ['serial', 'ISRC (APEv2)', 'medium'],
};

/**
 * Переименовывает «прочие» APEv2-поля (`APEv2: date` и т. п.) в русские названия.
 * @param {Array<{kind:string,name:string,value:string,risk:string}>} fields
 */
function relabelApeFields(fields) {
  const out = [];
  for (const f of fields) {
    const extra = f.kind === 'tag' ? EXTRA_APE_FIELDS[f.name.toLowerCase()] : null;
    if (!extra) {
      out.push(f);
      continue;
    }
    const mapped = field(extra[0], extra[1], f.value, extra[2]);
    if (mapped) out.push(mapped);
  }
  return finalizeFields(out);
}

/** Тип контейнера по сигнатуре в начале аудиоданных: 'ape' | 'wv' | null. */
function containerKind(bytes, offset) {
  if (offset < 0 || offset + 4 > bytes.length) return null;
  if (matchesAt(bytes, offset, 'MAC ')) return 'ape';
  if (matchesAt(bytes, offset, 'wvpk')) return 'wv';
  return null;
}

/**
 * Проверяет целостность APE-футера в самом конце (с учётом ID3v1 перед ним).
 * Битый/обрезанный тег — ошибка, а не тихое «тегов нет».
 * @param {Uint8Array} bytes
 */
function assertTrailingApeIntact(bytes) {
  let end = bytes.length;
  if (end >= 128 && matchesAt(bytes, end - 128, 'TAG')) end -= 128;
  if (end < 32) return;
  const p = end - 32;
  if (!matchesAt(bytes, p, 'APETAGEX')) return;
  const version = u32le(bytes, p + 8);
  const size = u32le(bytes, p + 12);
  const flags = u32le(bytes, p + 20);
  const hasHeader = (flags & 0x80000000) !== 0;
  const total = size + (hasHeader ? 32 : 0);
  if ((version !== 1000 && version !== 2000) || size < 32 || total > end) throw new Error(BROKEN_TAG);
}

/**
 * APEv1-тег (версия 1000) в конце: общий разбор APE в id3.js его не знает.
 * @param {Uint8Array} bytes
 * @param {number} end — конец области поиска
 * @returns {{start:number, total:number}|null}
 */
function apeV1At(bytes, end) {
  if (end < 32) return null;
  const p = end - 32;
  if (!matchesAt(bytes, p, 'APETAGEX')) return null;
  if (u32le(bytes, p + 8) !== 1000) return null;
  const size = u32le(bytes, p + 12);
  const flags = u32le(bytes, p + 20);
  const hasHeader = (flags & 0x80000000) !== 0;
  const total = size + (hasHeader ? 32 : 0);
  if (size < 32 || total > end) throw new Error(BROKEN_TAG);
  return { start: end - total, total };
}

/**
 * Теги в конце файла: APEv2, ID3v1, Lyrics3 (общий разбор) + APEv1.
 * @param {Uint8Array} bytes
 * @returns {{fields:Array, end:number, tags:Array<string>}}
 */
function scanTrailing(bytes) {
  const res = scanTrailingTags(bytes, bytes.length);
  let end = res.end;
  const fields = [...res.fields];
  const tags = [...res.tags];
  for (let guard = 0; guard < 2; guard++) {
    const v1 = apeV1At(bytes, end);
    if (!v1) break;
    fields.push(field('tag', 'Тег APEv1', `тег APEv1, ${v1.total} байт`, 'medium'));
    if (!tags.includes('APEv1')) tags.push('APEv1');
    end = v1.start;
  }
  return { fields: finalizeFields(fields), end, tags };
}

/**
 * Конец аудиоданных WavPack: идём по блокам `wvpk` (размер блока — 4 байта LE
 * по смещению 4, полный размер блока = size + 8).
 * @param {Uint8Array} bytes
 * @param {number} start — начало аудиоданных (после ведущих тегов)
 * @returns {number} позиция сразу после последнего целого блока
 */
function wavpackAudioEnd(bytes, start) {
  let p = start;
  while (p + 32 <= bytes.length && matchesAt(bytes, p, 'wvpk')) {
    const blockSize = u32le(bytes, p + 4);
    if (blockSize < 24) break;
    const next = p + 8 + blockSize;
    if (next > bytes.length) break;
    p = next;
  }
  return p;
}

/**
 * Поля отчёта: теги в начале и в конце файла.
 * @param {Uint8Array} bytes
 */
export function scan(bytes) {
  if (!(bytes instanceof Uint8Array)) throw new TypeError('Ожидался Uint8Array');
  const head = stripLeadingTagsInfo(bytes);
  if (!containerKind(bytes, head.start)) throw new Error(NOT_APE);
  assertTrailingApeIntact(bytes);
  const tails = scanTrailing(bytes);
  return relabelApeFields([...head.fields, ...tails.fields]);
}

/**
 * Очистка .ape/.wv: вырезаются ведущие ID3v2 и хвостовые APEv2/APEv1/ID3v1.
 * @param {Uint8Array} bytes
 * @param {{keepIcc?:boolean, scrubUnknown?:boolean}} [options] — для этих форматов не используются
 */
export function clean(bytes, options) {
  void options;
  if (!(bytes instanceof Uint8Array)) throw new TypeError('Ожидался Uint8Array');
  const head = stripLeadingTagsInfo(bytes);
  const kind = containerKind(bytes, head.start);
  if (!kind) throw new Error(NOT_APE);
  assertTrailingApeIntact(bytes);
  const tails = scanTrailing(bytes);

  const start = Math.min(head.start, bytes.length);
  const end = Math.max(start, Math.min(tails.end, bytes.length));
  if (end < bytes.length) {
    if (end <= start) throw new Error(BROKEN_TAG);
    if (kind === 'wv') {
      // тег не может начинаться внутри аудиоблоков
      const audioEnd = wavpackAudioEnd(bytes, head.start);
      if (end < audioEnd) throw new Error(OVERLAP);
    }
  }

  if (start === 0 && end === bytes.length) {
    return { bytes: null, status: 'clean_noop', message: NO_META };
  }
  const result = bytes.slice(start, end);
  const kinds = [];
  if (head.blocks > 0) kinds.push('ID3v2/APEv2 в начале');
  if (tails.tags.length) kinds.push(...tails.tags);
  const message = result.length === 0
    ? 'Файл состоял только из тегов — аудиоданных не осталось'
    : `Удалены теги: ${kinds.join(', ') || 'метаданные'}`;
  return { bytes: result, status: 'cleaned', message };
}
