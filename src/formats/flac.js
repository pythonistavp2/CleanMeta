/**
 * FLAC: удаление блоков VORBIS_COMMENT, PICTURE, APPLICATION (и ведущего ID3v2, если есть).
 * Аудиокадры (после метаданных) копируются байт-в-байт; STREAMINFO, SEEKTABLE, CUESHEET остаются.
 * @module formats/flac
 */

import { latin1Decode, ChunkBuilder } from '../util/bytes.js';
import { finalizeFields } from '../util/field.js';
import { parseVorbisComment, vorbisCommentFields, parseFlacPicture, flacPictureField } from './vorbis.js';
import { readId3v2Header } from './id3.js';

const NOT_FLAC = 'Файл повреждён или это не FLAC';

/** Типы метаданных FLAC. */
const BLOCK = {
  STREAMINFO: 0, PADDING: 1, APPLICATION: 2, SEEKTABLE: 3,
  VORBIS_COMMENT: 4, CUESHEET: 5, PICTURE: 6,
};

/** Блоки, которые удаляются. */
const STRIP_TYPES = new Set([BLOCK.APPLICATION, BLOCK.VORBIS_COMMENT, BLOCK.PICTURE]);

/**
 * Разбирает заголовок FLAC и блоки метаданных.
 * @param {Uint8Array} bytes
 * @returns {{id3Size:number, blocks:Array<{type:number,isLast:boolean,start:number,dataStart:number,dataEnd:number,end:number}>, audioStart:number}}
 */
export function parseFlac(bytes) {
  let id3Size = 0;
  const tag = readId3v2Header(bytes, 0);
  if (tag) id3Size = tag.totalSize;
  if (bytes.length < id3Size + 8) throw new Error(NOT_FLAC);
  if (latin1Decode(bytes, id3Size, id3Size + 4) !== 'fLaC') throw new Error(NOT_FLAC);
  let p = id3Size + 4;
  const blocks = [];
  let guard = 0;
  while (p + 4 <= bytes.length) {
    if (guard++ > 10000) throw new Error(NOT_FLAC);
    const header = bytes[p];
    const isLast = (header & 0x80) !== 0;
    const type = header & 0x7f;
    if (type === 127) throw new Error('Файл повреждён: недопустимый тип блока FLAC');
    const len = (bytes[p + 1] << 16) | (bytes[p + 2] << 8) | bytes[p + 3];
    const dataStart = p + 4;
    const dataEnd = dataStart + len;
    if (dataEnd > bytes.length) throw new Error('Файл повреждён или обрезан: неожиданный конец FLAC');
    blocks.push({ type, isLast, start: p, dataStart, dataEnd, end: dataEnd });
    p = dataEnd;
    if (isLast) break;
  }
  if (blocks.length === 0 || blocks[0].type !== BLOCK.STREAMINFO) throw new Error(NOT_FLAC);
  return { id3Size, blocks, audioStart: p };
}

/**
 * Поля отчёта FLAC.
 * @param {Uint8Array} bytes
 */
export function scan(bytes) {
  const out = [];
  const { blocks } = parseFlac(bytes);
  for (const b of blocks) {
    try {
      const data = bytes.subarray(b.dataStart, b.dataEnd);
      if (b.type === BLOCK.VORBIS_COMMENT) {
        const vc = parseVorbisComment(bytes, b.dataStart, b.dataEnd);
        if (vc.ok) out.push(...vorbisCommentFields(vc.vendor, vc.comments));
      } else if (b.type === BLOCK.PICTURE) {
        const pic = parseFlacPicture(bytes, b.dataStart, b.dataEnd);
        if (pic) {
          const f = flacPictureField(pic);
          if (f) out.push(f);
        }
        void data;
      } else if (b.type === BLOCK.APPLICATION) {
        const id = latin1Decode(bytes, b.dataStart, Math.min(b.dataStart + 4, b.dataEnd));
        const f = { kind: 'other', name: 'Приложение (FLAC APPLICATION)', value: `${id} (${b.dataEnd - b.dataStart} байт)`, risk: 'medium' };
        out.push(f);
      }
    } catch {
      /* битый блок — пропускаем */
    }
  }
  return finalizeFields(out);
}

/**
 * Очистка FLAC.
 * @param {Uint8Array} bytes
 */
export function clean(bytes) {
  const { id3Size, blocks, audioStart } = parseFlac(bytes);
  const kept = blocks.filter((b) => !STRIP_TYPES.has(b.type));
  const removed = blocks.length - kept.length;
  if (removed === 0 && id3Size === 0) {
    return { bytes: null, status: 'clean_noop', message: 'Метаданные не найдены — файл не изменён' };
  }
  const builder = new ChunkBuilder();
  builder.push(bytes.subarray(id3Size, id3Size + 4)); // 'fLaC'
  kept.forEach((b, i) => {
    const isLast = i === kept.length - 1;
    const header = ((isLast ? 0x80 : 0) | (b.type & 0x7f)) & 0xff;
    builder.push(new Uint8Array([header, bytes[b.start + 1], bytes[b.start + 2], bytes[b.start + 3]]));
    builder.push(bytes.subarray(b.dataStart, b.dataEnd));
  });
  builder.push(bytes.subarray(audioStart));
  return {
    bytes: builder.toBytes(),
    status: 'cleaned',
    message: `Удалено блоков метаданных FLAC: ${removed}${id3Size ? '; удалён ведущий ID3v2' : ''}`,
  };
}
