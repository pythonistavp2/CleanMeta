/**
 * WAV (RIFF/WAVE): удаление чанков `id3 `/`ID3 `, `bext` (Broadcast Wave),
 * `iXML`, `XMP `/`_PMX`/`axml` и `LIST`→`INFO`.
 * Звуковые данные (`data`, `fmt `, `fact`, `cue `, `smpl`, `JUNK`, `PAD `) не изменяются.
 * @module formats/wav
 */

import { u16le, u32le, w32le, latin1Decode, smartDecode, ChunkBuilder, formatNumber } from '../util/bytes.js';
import { field, finalizeFields } from '../util/field.js';
import { parseXmpFields } from './xmp.js';
import { readId3v2Header, parseId3v2Fields } from './id3.js';

const NOT_WAV = 'Файл повреждён или это не WAV';

/** Поля LIST/INFO: код → [kind, название, риск]. */
const INFO_FIELDS = {
  INAM: ['title', 'Название (INFO)', 'medium'],
  IART: ['author', 'Исполнитель (INFO)', 'high'],
  IPRD: ['other', 'Альбом (INFO)', 'medium'],
  ICMT: ['comment', 'Комментарий (INFO)', 'medium'],
  ICRD: ['date', 'Дата (INFO)', 'medium'],
  IDIT: ['date', 'Дата создания (INFO)', 'medium'],
  ISFT: ['software', 'Программа (INFO)', 'medium'],
  ICOP: ['copyright', 'Авторские права (INFO)', 'high'],
  IENG: ['author', 'Инженер (INFO)', 'high'],
  IARL: ['other', 'Место записи (INFO)', 'high'],
  ISRC: ['other', 'Источник (INFO)', 'medium'],
  ISBJ: ['description', 'Тема (INFO)', 'medium'],
  IGNR: ['other', 'Жанр (INFO)', 'low'],
  ITCH: ['author', 'Техник (INFO)', 'high'],
  ICMS: ['author', 'Композитор (INFO)', 'high'],
  IKEY: ['keyword', 'Ключевые слова (INFO)', 'low'],
  IMED: ['other', 'Носитель (INFO)', 'low'],
  ILNG: ['other', 'Язык (INFO)', 'low'],
  IWRI: ['author', 'Автор текста (INFO)', 'high'],
  IPRT: ['other', 'Номер трека (INFO)', 'low'],
  IAAR: ['author', 'Альбомный исполнитель (INFO)', 'high'],
  ISRF: ['other', 'Форма источника (INFO)', 'low'],
};

/** Чанки, которые удаляются целиком. */
const STRIP_CHUNKS = new Set(['id3 ', 'ID3 ', 'bext', 'iXML', 'XMP ', '_PMX', 'axml']);

/**
 * Разбирает RIFF/WAVE на чанки.
 * @param {Uint8Array} bytes
 * @returns {{chunks: Array<{fourcc:string,start:number,dataStart:number,dataEnd:number,end:number}>, formType:string}}
 */
export function parseWav(bytes) {
  if (bytes.length < 12) throw new Error(NOT_WAV);
  if (latin1Decode(bytes, 0, 4) !== 'RIFF' || latin1Decode(bytes, 8, 12) !== 'WAVE') throw new Error(NOT_WAV);
  const chunks = [];
  let pos = 12;
  while (pos + 8 <= bytes.length) {
    const fourcc = latin1Decode(bytes, pos, pos + 4);
    const size = u32le(bytes, pos + 4);
    const dataStart = pos + 8;
    const dataEnd = dataStart + size;
    if (dataEnd > bytes.length) throw new Error('Файл повреждён или обрезан: неожиданный конец WAV');
    chunks.push({ fourcc, start: pos, dataStart, dataEnd, end: dataEnd + (size & 1) });
    pos = dataEnd + (size & 1);
  }
  if (chunks.length === 0) throw new Error(NOT_WAV);
  return { chunks, formType: 'WAVE' };
}

/**
 * Текст из диапазона с обрезкой нулей.
 * @param {Uint8Array} bytes
 * @param {number} start
 * @param {number} end
 */
function textOf(bytes, start, end) {
  let e = Math.min(end, bytes.length);
  while (e > start && bytes[e - 1] === 0) e--;
  if (e <= start) return '';
  return smartDecode(bytes, start, e).trim();
}

/**
 * Поля LIST/INFO.
 * @param {Uint8Array} bytes
 * @param {number} start
 * @param {number} end
 */
function infoFields(bytes, start, end) {
  const out = [];
  let p = start + 4; // после 'INFO'
  while (p + 8 <= end) {
    const id = latin1Decode(bytes, p, p + 4);
    const size = u32le(bytes, p + 4);
    const dStart = p + 8;
    const dEnd = Math.min(dStart + size, end);
    if (dEnd < dStart) break;
    const text = textOf(bytes, dStart, dEnd);
    const info = INFO_FIELDS[id];
    if (text) {
      if (info) out.push(field(info[0], info[1], text, info[2]));
      else out.push(field('other', `INFO: ${id}`, text, 'medium'));
    }
    p = dEnd + (size & 1);
  }
  return out;
}

/**
 * Поля BWF bext.
 * @param {Uint8Array} bytes
 * @param {number} start
 * @param {number} end
 */
function bextFields(bytes, start, end) {
  const out = [];
  const len = end - start;
  if (len < 348) return out;
  const push = (kind, name, value, risk) => {
    const f = field(kind, name, value, risk);
    if (f) out.push(f);
  };
  push('description', 'Описание (BWF)', textOf(bytes, start, start + 256), 'medium');
  push('author', 'Источник записи (BWF Originator)', textOf(bytes, start + 256, start + 288), 'high');
  push('serial', 'Идентификатор источника (BWF OriginatorReference)', textOf(bytes, start + 288, start + 320), 'high');
  push('date', 'Дата записи (BWF)', textOf(bytes, start + 320, start + 330), 'medium');
  push('date', 'Время записи (BWF)', textOf(bytes, start + 330, start + 338), 'low');
  // UMID (64 байта) может содержать идентификатор материала
  const umid = bytes.subarray(start + 348, Math.min(start + 412, end));
  let umidNonZero = false;
  for (const b of umid) if (b !== 0) { umidNonZero = true; break; }
  if (umidNonZero) push('serial', 'UMID (BWF)', 'идентификатор материала (64 байта)', 'high');
  if (len > 602) push('software', 'История кодирования (BWF CodingHistory)', textOf(bytes, start + 602, end), 'medium');
  return out;
}

/**
 * Поля iXML.
 * @param {string} xml
 */
function ixmlFields(xml) {
  const out = [];
  const map = [
    ['PROJECT', 'title', 'Проект (iXML)', 'medium'],
    ['NOTE', 'comment', 'Заметка (iXML)', 'medium'],
    ['NOTES', 'comment', 'Заметка (iXML)', 'medium'],
    ['SCENE', 'other', 'Сцена (iXML)', 'low'],
    ['TAKE', 'other', 'Дубль (iXML)', 'low'],
    ['TAPE', 'other', 'Лента (iXML)', 'low'],
    ['FILE_SET', 'other', 'Набор файлов (iXML)', 'low'],
  ];
  const found = [];
  for (const [tag, kind, name, risk] of map) {
    const re = new RegExp(`<${tag}>([\\s\\S]*?)<\\/${tag}>`, 'gi');
    let m;
    while ((m = re.exec(xml))) {
      const v = m[1].replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
      if (v) found.push(field(kind, name, v, risk));
    }
  }
  out.push(...found);
  if (found.length === 0) {
    const f = field('other', 'Метаданные iXML', xml.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim(), 'medium');
    if (f) out.push(f);
  }
  return out;
}

/**
 * Поля отчёта WAV.
 * @param {Uint8Array} bytes
 */
export function scan(bytes) {
  const { chunks } = parseWav(bytes);
  const out = [];
  for (const ch of chunks) {
    try {
      if (ch.fourcc === 'LIST') {
        if (latin1Decode(bytes, ch.dataStart, Math.min(ch.dataStart + 4, ch.dataEnd)) === 'INFO') {
          out.push(...infoFields(bytes, ch.dataStart, ch.dataEnd));
        }
      } else if (ch.fourcc === 'id3 ' || ch.fourcc === 'ID3 ') {
        const data = bytes.subarray(ch.dataStart, ch.dataEnd);
        const tag = readId3v2Header(data, 0);
        if (tag) out.push(...parseId3v2Fields(data, tag));
      } else if (ch.fourcc === 'bext') {
        out.push(...bextFields(bytes, ch.dataStart, ch.dataEnd));
      } else if (ch.fourcc === 'iXML') {
        out.push(...ixmlFields(smartDecode(bytes, ch.dataStart, ch.dataEnd)));
      } else if (ch.fourcc === 'XMP ' || ch.fourcc === '_PMX' || ch.fourcc === 'axml') {
        out.push(...parseXmpFields(smartDecode(bytes, ch.dataStart, ch.dataEnd)));
      }
    } catch { /* битый чанк — пропускаем */ }
  }
  return finalizeFields(out);
}

/**
 * Очистка WAV.
 * @param {Uint8Array} bytes
 */
export function clean(bytes) {
  const { chunks } = parseWav(bytes);
  const builder = new ChunkBuilder();
  let removed = 0;
  const kept = [];
  for (const ch of chunks) {
    if (STRIP_CHUNKS.has(ch.fourcc)) {
      removed++;
      continue;
    }
    if (ch.fourcc === 'LIST' && latin1Decode(bytes, ch.dataStart, Math.min(ch.dataStart + 4, ch.dataEnd)) === 'INFO') {
      removed++;
      continue;
    }
    kept.push(ch);
  }
  if (removed === 0) {
    return { bytes: null, status: 'clean_noop', message: 'Метаданные не найдены — файл не изменён' };
  }
  let total = 12;
  for (const ch of kept) total += ch.end - ch.start;
  const header = new Uint8Array(12);
  header.set(bytes.subarray(0, 8), 0);
  header.set(bytes.subarray(8, 12), 8);
  builder.push(header);
  for (const ch of kept) builder.push(bytes.subarray(ch.start, ch.end));
  const result = builder.toBytes();
  w32le(result, 4, Math.min(result.length - 8, 0xffffffff));
  void total;
  return { bytes: result, status: 'cleaned', message: `Удалено чанков метаданных: ${removed}; звуковые данные не изменены` };
}

export { u16le, formatNumber };
