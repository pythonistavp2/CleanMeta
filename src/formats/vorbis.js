/**
 * VorbisComment и FLAC PICTURE — общие для FLAC и OGG (Vorbis/Opus).
 * @module formats/vorbis
 */

import { u32be, u32le, smartDecode, latin1Decode, utf8Decode } from '../util/bytes.js';
import { field, finalizeFields } from '../util/field.js';

/** Известные ключи VorbisComment: ключ (нижний регистр) → [kind, название, риск]. */
const VORBIS_KEYS = {
  title: ['title', 'Название', 'medium'],
  artist: ['author', 'Исполнитель', 'high'],
  albumartist: ['author', 'Альбомный исполнитель', 'high'],
  'album artist': ['author', 'Альбомный исполнитель', 'high'],
  album: ['other', 'Альбом', 'medium'],
  date: ['date', 'Дата', 'low'],
  year: ['date', 'Год', 'low'],
  comment: ['comment', 'Комментарий', 'medium'],
  description: ['description', 'Описание', 'medium'],
  copyright: ['copyright', 'Авторские права', 'high'],
  encoder: ['software', 'Программа кодирования', 'medium'],
  'encoded-by': ['software', 'Кодировщик', 'medium'],
  encoded_by: ['software', 'Кодировщик', 'medium'],
  encoding: ['software', 'Кодировка', 'low'],
  contact: ['author', 'Контакт', 'high'],
  organization: ['author', 'Организация', 'high'],
  composer: ['author', 'Композитор', 'high'],
  performer: ['author', 'Исполнитель', 'high'],
  lyricist: ['author', 'Автор текста', 'high'],
  conductor: ['author', 'Дирижёр', 'high'],
  license: ['other', 'Лицензия', 'low'],
  lyrics: ['comment', 'Текст песни', 'medium'],
  genre: ['other', 'Жанр', 'low'],
  tracknumber: ['other', 'Номер трека', 'low'],
  isrc: ['other', 'ISRC', 'medium'],
  location: ['gps', 'Место записи', 'high'],
  'replaygain_track_gain': ['other', 'ReplayGain', 'low'],
  'replaygain_track_peak': ['other', 'ReplayGain', 'low'],
  'replaygain_album_gain': ['other', 'ReplayGain', 'low'],
  'replaygain_album_peak': ['other', 'ReplayGain', 'low'],
};

/**
 * Разбирает блок VorbisComment.
 * @param {Uint8Array} bytes
 * @param {number} start
 * @param {number} limit
 * @returns {{vendor:string, comments:Array<{key:string,value:string}>, end:number, ok:boolean}}
 */
export function parseVorbisComment(bytes, start, limit = bytes.length) {
  const res = { vendor: '', comments: [], end: start, ok: false };
  let p = start;
  if (p + 4 > limit) return res;
  const vendorLen = u32le(bytes, p);
  p += 4;
  if (vendorLen > limit - p) return res;
  res.vendor = smartDecode(bytes, p, p + vendorLen).replace(/\u0000+$/g, '');
  p += vendorLen;
  if (p + 4 > limit) return res;
  const count = u32le(bytes, p);
  p += 4;
  if (count > 10000) return res;
  for (let i = 0; i < count; i++) {
    if (p + 4 > limit) return res;
    const len = u32le(bytes, p);
    p += 4;
    if (len > limit - p) return res;
    const item = smartDecode(bytes, p, p + len);
    p += len;
    const eq = item.indexOf('=');
    if (eq <= 0) continue;
    res.comments.push({ key: item.slice(0, eq), value: item.slice(eq + 1) });
  }
  res.end = p;
  res.ok = true;
  return res;
}

/**
 * Поля отчёта по VorbisComment.
 * @param {string} vendor
 * @param {Array<{key:string,value:string}>} comments
 * @returns {Array}
 */
export function vorbisCommentFields(vendor, comments) {
  const out = [];
  if (vendor) {
    const f = field('software', 'Программа (Vorbis vendor)', vendor, 'medium');
    if (f) out.push(f);
  }
  let generic = 0;
  for (const { key, value } of comments) {
    const k = key.toLowerCase();
    const info = VORBIS_KEYS[k];
    if (info) {
      const f = field(info[0], info[1], value, info[2]);
      if (f) out.push(f);
    } else if (generic < 15) {
      generic++;
      const f = field('tag', `Vorbis: ${key}`, value, 'low');
      if (f) out.push(f);
    }
  }
  return finalizeFields(out);
}

/**
 * Собирает новый VorbisComment: vendor пустой, комментариев нет.
 * @param {Uint8Array} prefix — `\x03vorbis` или `OpusTags`
 * @param {boolean} framing — нужен ли бит framing (Vorbis — да, Opus — нет)
 * @param {number} [padToLength] — добить нулями до длины (для безопасной замены на месте)
 * @returns {Uint8Array}
 */
export function buildEmptyVorbisComment(prefix, framing, padToLength = 0) {
  const core = new Uint8Array(prefix.length + 4 + 4 + (framing ? 1 : 0));
  core.set(prefix, 0);
  // vendorLen = 0 (4 нуля), count = 0 (4 нуля), framing = 1
  if (framing) core[core.length - 1] = 0x01;
  if (core.length >= padToLength) return core;
  const out = new Uint8Array(padToLength);
  out.set(core, 0);
  return out;
}

/**
 * Разбирает FLAC METADATA_BLOCK_PICTURE.
 * @param {Uint8Array} bytes
 * @param {number} start
 * @param {number} [limit]
 * @returns {{mime:string, description:string, width:number, height:number, dataLength:number, end:number}|null}
 */
export function parseFlacPicture(bytes, start, limit = bytes.length) {
  let p = start;
  if (p + 32 > limit) return null;
  try {
    const pictureType = u32be(bytes, p); p += 4;
    const mimeLen = u32be(bytes, p); p += 4;
    if (mimeLen > limit - p) return null;
    const mime = latin1Decode(bytes, p, p + mimeLen); p += mimeLen;
    const descLen = u32be(bytes, p); p += 4;
    if (descLen > limit - p) return null;
    const description = utf8Decode(bytes, p, p + descLen); p += descLen;
    const width = u32be(bytes, p); p += 4;
    const height = u32be(bytes, p); p += 4;
    const depth = u32be(bytes, p); p += 4;
    const colors = u32be(bytes, p); p += 4;
    const dataLength = u32be(bytes, p); p += 4;
    if (dataLength > limit - p) return null;
    p += dataLength;
    void pictureType; void depth; void colors;
    return { mime, description, width, height, dataLength, end: p };
  } catch {
    return null;
  }
}

/**
 * Поле отчёта для обложки FLAC.
 * @param {{mime:string, description:string, width:number, height:number, dataLength:number}} pic
 */
export function flacPictureField(pic) {
  const parts = [pic.mime || 'изображение'];
  if (pic.width && pic.height) parts.push(`${pic.width}×${pic.height}`);
  parts.push(`${pic.dataLength} байт`);
  return field('cover', 'Обложка', parts.join(', '), 'low');
}
