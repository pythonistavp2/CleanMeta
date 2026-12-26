/**
 * Определение формата по сигнатурам + таблица форматов.
 * Расширение файла — только подсказка для SVG и текстовых форматов.
 * @module detect
 */

import { latin1Decode, matchesAt, u16le, u32le } from './util/bytes.js';
import { readZip, readZipEntry, findEntry, looksLikeZip } from './util/zip.js';
import { readId3v2Header } from './formats/id3.js';
import { hasVideoStream as asfHasVideoStream } from './formats/asf.js';
import { looksLikeSvg } from './formats/svg.js';

/**
 * Публичная таблица форматов (id совпадает с тем, что ожидает UI).
 * `handler` — ключ обработчика внутри ядра (в listFormats не отдаётся).
 */
export const FORMATS = [
  {
    id: 'jpeg', label: 'JPEG', family: 'image', support: 'full', handler: 'jpeg', ext: ['jpg', 'jpeg'],
    note: 'EXIF (камера, дата съёмки, GPS-координаты), XMP, IPTC и комментарии. Цветовой профиль ICC сохраняется.',
  },
  {
    id: 'png', label: 'PNG', family: 'image', support: 'full', handler: 'png', ext: ['png'],
    note: 'Текстовые блоки tEXt, iTXt, zTXt, EXIF (eXIf) и время изменения (tIME). ICC сохраняется.',
  },
  {
    id: 'webp', label: 'WebP', family: 'image', support: 'full', handler: 'webp', ext: ['webp'],
    note: 'EXIF- и XMP-блоки. ICC сохраняется.',
  },
  {
    id: 'gif', label: 'GIF', family: 'image', support: 'full', handler: 'gif', ext: ['gif'],
    note: 'Комментарии и XMP-блоки.',
  },
  {
    id: 'tiff', label: 'TIFF', family: 'tiff', support: 'full', handler: 'tiff', ext: ['tif', 'tiff'],
    note: 'EXIF-теги (камера, дата, автор, описание), GPS-данные и геопривязка. Пиксели не перекодируются.',
  },
  {
    id: 'pdf', label: 'PDF', family: 'pdf', support: 'full', handler: 'pdf', ext: ['pdf'],
    note: 'Автор, создатель, программа, заголовок, тема, ключевые слова, даты и XMP-метаданные. PDF, защищённые паролем, пропускаются.',
  },
  {
    id: 'ooxml', label: 'DOCX, XLSX, PPTX', family: 'ooxml', support: 'full', handler: 'ooxml',
    ext: ['docx', 'xlsx', 'pptx', 'dotx', 'xltx', 'potx'],
    note: 'Автор, последний редактор, организация, заголовок и свойства, авторы правок и комментариев, даты создания файлов.',
  },
  {
    id: 'odf', label: 'ODT, ODS, ODP', family: 'odf', support: 'full', handler: 'odf', ext: ['odt', 'ods', 'odp'],
    note: 'Создатель, даты, заголовок, описание, ключевые слова, число правок и миниатюра.',
  },
  {
    id: 'svg', label: 'SVG', family: 'svg', support: 'full', handler: 'svg', ext: ['svg'],
    note: 'Блок metadata, XML-комментарии, атрибуты редакторов Inkscape и Sodipodi.',
  },
  {
    id: 'zip', label: 'ZIP', family: 'zip', support: 'full', handler: 'zip', ext: ['zip'],
    note: 'Комментарии архива и записей, лишние поля, даты изменения файлов.',
  },
  {
    id: 'mp3', label: 'MP3', family: 'audio', support: 'full', handler: 'mp3', ext: ['mp3'],
    note: 'ID3v2 и ID3v1, APE-теги, Lyrics3 — название, исполнитель, обложка, комментарии.',
  },
  {
    id: 'flac', label: 'FLAC', family: 'audio', support: 'full', handler: 'flac', ext: ['flac'],
    note: 'Vorbis-комментарии, обложка (PICTURE), служебные блоки APPLICATION.',
  },
  {
    id: 'ogg', label: 'OGG, OPUS', family: 'audio', support: 'full', handler: 'ogg', ext: ['ogg', 'oga', 'opus'],
    note: 'Vorbis-комментарии: теги, исполнитель, обложка. Аудиоданные не перепаковываются.',
  },
  {
    id: 'mp4', label: 'MP4, MOV, M4A, 3GP', family: 'mp4', support: 'full', handler: 'mp4',
    ext: ['mp4', 'm4v', 'mov', '3gp', 'm4a'],
    note: 'Теги, название, создатель, GPS-координаты, XMP-блоки, даты создания.',
  },
  {
    id: 'wav', label: 'WAV', family: 'audio', support: 'full', handler: 'wav', ext: ['wav'],
    note: 'Чанки с ID3-тегами, BWF-метаданные (bext), iXML и служебные метаданные LIST/INFO.',
  },
  {
    id: 'aiff', label: 'AIFF', family: 'audio', support: 'full', handler: 'aiff', ext: ['aiff', 'aif'],
    note: 'Чанк с ID3-тегами, NAME, AUTH, ANNO, COMT и (c).',
  },
  {
    id: 'wma', label: 'WMA (ASF)', family: 'audio', support: 'full', handler: 'asf', ext: ['wma', 'asf'],
    note: 'Автор, исполнитель, название, альбом, жанр, год, комментарий, обложка, программа кодирования и дата создания.',
  },
  {
    id: 'ape', label: 'APE, WavPack', family: 'audio', support: 'full', handler: 'ape', ext: ['ape', 'wv'],
    note: 'APE-теги (Monkey\'s Audio и WavPack): название, исполнитель, альбом, обложка; ID3-теги по краям файла. Звук не перекодируется.',
  },
  {
    id: 'mkv', label: 'MKV, WebM', family: 'mkv', support: 'full', handler: 'mkv', ext: ['mkv', 'webm', 'mka'],
    note: 'Теги, название, программы записи, дата создания.',
  },
  {
    id: 'generic', label: 'Неизвестные форматы', family: 'generic', support: 'partial', handler: 'generic', ext: [],
    note: 'Эвристика: встроенные XMP-пакеты, EXIF-блоки и ID3-теги затираются на месте, размер файла не меняется. Отключается в настройках.',
  },
  {
    id: 'unsupported', label: '7z, RAR, HEIC, AVIF, WMV, PSD и другие', family: 'unsupported', support: 'none',
    handler: null, ext: ['7z', 'rar', 'heic', 'heif', 'avif', 'wmv', 'psd', 'nef', 'dng', 'arw', 'orf', 'rw2', 'pef'],
    note: 'Не поддерживаются и не изменяются: чтобы не повредить файл, мы его не трогаем.',
  },
  {
    id: 'text', label: 'Текстовые файлы', family: 'text', support: 'none', handler: null,
    ext: ['txt', 'md', 'json', 'csv', 'html'],
    note: 'В текстовых файлах метаданных нет — файл не изменяется.',
  },
];

const FORMAT_BY_ID = new Map(FORMATS.map((f) => [f.id, f]));

/** Расширения текстовых файлов (эвристика не применяется). */
const TEXT_EXTS = new Set([
  'txt', 'md', 'markdown', 'json', 'csv', 'tsv', 'html', 'htm', 'xml', 'css', 'scss', 'less', 'js', 'mjs', 'cjs',
  'ts', 'tsx', 'jsx', 'yaml', 'yml', 'ini', 'cfg', 'conf', 'log', 'toml', 'rtf', 'srt', 'vtt', 'sql', 'sh', 'bat',
  'cmd', 'ps1', 'py', 'rb', 'java', 'c', 'h', 'cpp', 'hpp', 'cs', 'go', 'rs', 'php', 'tex', 'properties',
  'gradle', 'env', 'gitignore', 'editorconfig', 'svgz', 'diff', 'patch', 'rst', 'adoc', 'nfo', 'm3u', 'pls',
]);

/** Бренды ftyp, которые не поддерживаются. */
const HEIC_BRANDS = new Set(['heic', 'heix', 'hevc', 'hevx', 'heim', 'heis', 'hevm', 'hevs', 'mif1', 'mif2', 'msf1']);
const AVIF_BRANDS = new Set(['avif', 'avis']);

/** Расширения RAW-фото на основе TIFF: не поддерживаются, файл не изменяется. */
const RAW_EXTS = new Set([
  'nef', 'nrw', 'dng', 'arw', 'srf', 'sr2', 'orf', 'rw2', 'pef', 'srw', 'mef', 'raw', '3fr', 'erf', 'kdc', 'mrw',
]);

/**
 * Расширение имени файла в нижнем регистре (без точки).
 * @param {string} filename
 */
export function extOf(filename) {
  const s = String(filename || '');
  const dot = s.lastIndexOf('.');
  if (dot <= 0 || dot === s.length - 1) return '';
  return s.slice(dot + 1).toLowerCase();
}

/**
 * Публичный список форматов (копии, чтобы UI не мог испортить таблицу).
 * @returns {Array<{id:string,label:string,family:string,support:string,ext:string[],note:string}>}
 */
export function listFormats() {
  return FORMATS.map((f) => ({
    id: f.id, label: f.label, family: f.family, support: f.support, ext: f.ext.slice(), note: f.note,
  }));
}

/** Полное описание формата по id (внутреннее). */
export function getFormatDef(id) {
  return FORMAT_BY_ID.get(id) || null;
}

/**
 * Возвращает копию определения формата с уточнёнными label/note.
 * @param {object} def
 * @param {{label?:string, note?:string, support?:string}} [over]
 */
function withOverrides(def, over = {}) {
  return {
    id: def.id,
    label: over.label || def.label,
    family: def.family,
    support: over.support || def.support,
    note: over.note || def.note,
    handler: def.handler,
  };
}

/** Неподдерживаемый формат с конкретным названием. */
function unsupportedAs(label, note) {
  return withOverrides(FORMAT_BY_ID.get('unsupported'), { label, note });
}

/** @param {Uint8Array} b */
function isTextLike(b) {
  const n = Math.min(b.length, 4096);
  if (n === 0) return false;
  let bad = 0;
  for (let i = 0; i < n; i++) {
    const c = b[i];
    if (c === 0) return false;
    if (c < 0x20 && c !== 0x09 && c !== 0x0a && c !== 0x0d && c !== 0x0c && c !== 0x0b) bad++;
    else if (c === 0x7f) bad++;
  }
  return bad / n <= 0.02;
}

/**
 * Проверка PE (MZ + e_lfanew → 'PE\0\0').
 * @param {Uint8Array} b
 */
function isPe(b) {
  if (b.length < 0x40) return false;
  if (b[0] !== 0x4d || b[1] !== 0x5a) return false;
  const lfanew = u32le(b, 0x3c);
  if (lfanew >= b.length || lfanew + 4 > b.length) return false;
  return b[lfanew] === 0x50 && b[lfanew + 1] === 0x45 && b[lfanew + 2] === 0 && b[lfanew + 3] === 0;
}

/**
 * Различает ZIP-архивы: OOXML, ODF или обычный ZIP.
 * @param {Uint8Array} b
 */
function detectZip(b) {
  let zip = null;
  try {
    zip = readZip(b);
  } catch {
    return withOverrides(FORMAT_BY_ID.get('zip'));
  }
  const names = new Set(zip.entries.map((e) => e.name));
  const hasContentTypes = names.has('[Content_Types].xml');
  const hasOfficePart = [...names].some((n) => n.startsWith('word/') || n.startsWith('xl/') || n.startsWith('ppt/'));
  if (hasContentTypes && hasOfficePart) {
    return withOverrides(FORMAT_BY_ID.get('ooxml'));
  }
  const mimeEntry = findEntry(zip, 'mimetype');
  if (mimeEntry) {
    try {
      const mime = latin1Decode(readZipEntry(b, mimeEntry)).trim();
      if (mime.startsWith('application/vnd.oasis.opendocument')) {
        return withOverrides(FORMAT_BY_ID.get('odf'));
      }
    } catch { /* не смогли прочитать mimetype — считаем обычным ZIP */ }
  }
  return withOverrides(FORMAT_BY_ID.get('zip'));
}

/**
 * Определяет формат (внутреннее представление с ключом обработчика).
 * @param {Uint8Array} b
 * @param {string} ext
 */
function detectInternal(b, ext) {
  const gen = withOverrides(FORMAT_BY_ID.get('generic'));

  if (!(b instanceof Uint8Array)) b = new Uint8Array(0);
  if (b.length === 0) {
    return { ...gen, label: 'Пустой файл', note: 'Файл пуст' };
  }

  // Изображения
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return withOverrides(FORMAT_BY_ID.get('jpeg'));
  if (matchesAt(b, 0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return withOverrides(FORMAT_BY_ID.get('png'));
  if (latin1Decode(b, 0, 6) === 'GIF87a' || latin1Decode(b, 0, 6) === 'GIF89a') return withOverrides(FORMAT_BY_ID.get('gif'));

  // RIFF-семейство
  if (b.length >= 12 && latin1Decode(b, 0, 4) === 'RIFF') {
    const type = latin1Decode(b, 8, 12);
    if (type === 'WEBP') return withOverrides(FORMAT_BY_ID.get('webp'));
    if (type === 'WAVE') return withOverrides(FORMAT_BY_ID.get('wav'));
    if (type === 'AVI ') return unsupportedAs('Видео AVI', 'Видео AVI не поддерживается — файл не изменяется');
  }

  // TIFF (и его варианты)
  if (matchesAt(b, 0, [0x49, 0x49, 0x2a, 0x00]) || matchesAt(b, 0, [0x4d, 0x4d, 0x00, 0x2a])) {
    if (b.length >= 10 && latin1Decode(b, 8, 10) === 'CR') {
      return unsupportedAs('Canon RAW (CR2)', 'RAW-файлы Canon (CR2) не поддерживаются — файл не изменяется');
    }
    // RAW-фото других камер (NEF, DNG, ARW, ORF, RW2, PEF…) тоже основаны на TIFF,
    // но пересборка IFD может повредить RAW-данные — такие файлы не трогаем.
    if (RAW_EXTS.has(ext)) {
      return unsupportedAs('RAW-фото (NEF, DNG, ARW и другие)', 'RAW-файлы не поддерживаются — файл не изменяется');
    }
    return withOverrides(FORMAT_BY_ID.get('tiff'));
  }
  if (matchesAt(b, 0, [0x49, 0x49, 0x2b, 0x00]) || matchesAt(b, 0, [0x4d, 0x4d, 0x00, 0x2b])) {
    return unsupportedAs('BigTIFF', 'BigTIFF не поддерживается — файл не изменяется');
  }

  // PDF
  if (b.length >= 5) {
    let found = -1;
    for (let i = 0; i <= Math.min(1024, b.length - 5); i++) {
      if (b[i] === 0x25 && b[i + 1] === 0x50 && b[i + 2] === 0x44 && b[i + 3] === 0x46 && b[i + 4] === 0x2d) {
        found = i;
        break;
      }
    }
    if (found >= 0) return withOverrides(FORMAT_BY_ID.get('pdf'));
  }

  // ZIP → OOXML / ODF / ZIP
  if (looksLikeZip(b)) return detectZip(b);

  // Старый Office (OLE2)
  if (matchesAt(b, 0, [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])) {
    return unsupportedAs('Документ Microsoft Office 97–2003 (DOC/XLS/PPT)', 'Старый формат Office (OLE2) не поддерживается — файл не изменяется');
  }

  // FLAC / Monkey's Audio / WavPack / MP3 / ID3
  const id3 = readId3v2Header(b, 0);
  const afterId3 = (sig) => Boolean(id3) && latin1Decode(b, id3.totalSize, id3.totalSize + sig.length) === sig;
  if (latin1Decode(b, 0, 4) === 'fLaC' || afterId3('fLaC')) return withOverrides(FORMAT_BY_ID.get('flac'));
  if (latin1Decode(b, 0, 4) === 'MAC ' || afterId3('MAC ')) {
    return withOverrides(FORMAT_BY_ID.get('ape'), { label: 'Monkey\'s Audio (APE)' });
  }
  if (latin1Decode(b, 0, 4) === 'wvpk' || afterId3('wvpk')) return withOverrides(FORMAT_BY_ID.get('ape'), { label: 'WavPack' });
  if (id3) return withOverrides(FORMAT_BY_ID.get('mp3'));
  if (latin1Decode(b, 0, 4) === 'OggS') return withOverrides(FORMAT_BY_ID.get('ogg'));
  if (b.length >= 12 && latin1Decode(b, 0, 4) === 'FORM') {
    const formType = latin1Decode(b, 8, 12);
    if (formType === 'AIFF' || formType === 'AIFC') return withOverrides(FORMAT_BY_ID.get('aiff'));
  }
  if (b.length >= 2 && b[0] === 0xff && (b[1] & 0xe0) === 0xe0 && (b[1] & 0x06) !== 0 && b[1] !== 0xff) {
    // Синхроданные MPEG-аудио (без ID3)
    return withOverrides(FORMAT_BY_ID.get('mp3'));
  }

  // ISO BMFF: ftyp
  if (b.length >= 12 && latin1Decode(b, 4, 8) === 'ftyp') {
    const brand = latin1Decode(b, 8, 12);
    if (HEIC_BRANDS.has(brand)) {
      return unsupportedAs('HEIC/HEIF (изображение Apple)', 'HEIC/HEIF не поддерживается: метаданные внутри такого файла безопасно удалить нельзя — файл не изменяется');
    }
    if (AVIF_BRANDS.has(brand)) {
      return unsupportedAs('AVIF (изображение)', 'AVIF не поддерживается — файл не изменяется');
    }
    if (brand === 'crx ') {
      return unsupportedAs('Canon RAW (CR3)', 'RAW-файлы Canon (CR3) не поддерживаются — файл не изменяется');
    }
    return withOverrides(FORMAT_BY_ID.get('mp4'));
  }

  // Matroska / WebM (EBML)
  if (matchesAt(b, 0, [0x1a, 0x45, 0xdf, 0xa3])) {
    const head = latin1Decode(b, 0, Math.min(b.length, 128));
    const isWebm = head.includes('webm');
    const isMatroska = head.includes('matroska');
    if (isWebm) return withOverrides(FORMAT_BY_ID.get('mkv'), { label: 'WebM' });
    if (isMatroska) return withOverrides(FORMAT_BY_ID.get('mkv'));
    return unsupportedAs('EBML-файл', 'Неизвестный формат EBML не поддерживается — файл не изменяется');
  }

  // Честно неподдерживаемые сигнатуры
  if (matchesAt(b, 0, [0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c])) {
    return unsupportedAs('Архив 7z', 'Архивы 7z не поддерживаются: удалить метаданные без повреждения архива нельзя — файл не изменяется');
  }
  if (matchesAt(b, 0, [0x52, 0x61, 0x72, 0x21, 0x1a, 0x07])) {
    return unsupportedAs('Архив RAR', 'Архивы RAR не поддерживаются: удалить метаданные без повреждения архива нельзя — файл не изменяется');
  }
  // WMA (ASF): аудио поддерживается, видео WMV — нет.
  // WMV определяется по содержимому: наличие видео-потока в Stream Properties
  // (расширение .wmv — лишь дополнительная подсказка).
  if (matchesAt(b, 0, [0x30, 0x26, 0xb2, 0x75, 0x8e, 0x66, 0xcf, 0x11])) {
    if (asfHasVideoStream(b) || ext === 'wmv') {
      return unsupportedAs('Видео WMV (ASF)', 'Видео WMV не поддерживается — файл не изменяется (аудио WMA поддерживается)');
    }
    return withOverrides(FORMAT_BY_ID.get('wma'));
  }
  if (matchesAt(b, 0, [0x11, 0xcf, 0x66, 0x8e, 0x75, 0xb2, 0x26, 0x30])) {
    return unsupportedAs('WMA/WMV (ASF)', 'Формат ASF в нестандартной записи не поддерживается — файл не изменяется');
  }
  if (latin1Decode(b, 0, 4) === '8BPS') {
    return unsupportedAs('Photoshop PSD', 'Photoshop PSD не поддерживается: метаданные встроены в структуру файла — файл не изменяется');
  }
  if (isPe(b) || ['exe', 'dll', 'sys', 'ocx', 'scr', 'com'].includes(ext) && b[0] === 0x4d && b[1] === 0x5a) {
    return unsupportedAs('Исполняемый файл Windows (EXE/DLL)', 'Исполняемые файлы не поддерживаются — файл не изменяется');
  }
  if (matchesAt(b, 0, [0x7f, 0x45, 0x4c, 0x46])) {
    return unsupportedAs('Исполняемый файл ELF', 'Исполняемые файлы не поддерживаются — файл не изменяется');
  }
  if (matchesAt(b, 0, [0xfe, 0xed, 0xfa, 0xce]) || matchesAt(b, 0, [0xfe, 0xed, 0xfa, 0xcf])
    || matchesAt(b, 0, [0xce, 0xfa, 0xed, 0xfe]) || matchesAt(b, 0, [0xcf, 0xfa, 0xed, 0xfe])) {
    return unsupportedAs('Исполняемый файл Mach-O', 'Исполняемые файлы не поддерживаются — файл не изменяется');
  }
  if (b.length > 0x8006) {
    for (const off of [0x8001, 0x8801, 0x9001, 0x9801]) {
      if (latin1Decode(b, off, off + 5) === 'CD001') {
        return unsupportedAs('Образ диска ISO', 'Образы ISO не поддерживаются — файл не изменяется');
      }
    }
  }
  if (latin1Decode(b, 0, 16) === 'SQLite format 3\u0000') {
    return unsupportedAs('База данных SQLite', 'Базы SQLite не поддерживаются — файл не изменяется');
  }
  if (b.length >= 4 && b[0] === 0x46 && b[1] === 0x4c && b[2] === 0x56 && b[3] === 0x01) {
    return unsupportedAs('Видео FLV', 'Видео FLV не поддерживается — файл не изменяется');
  }

  // SVG и текстовые форматы
  if (looksLikeSvg(b)) return withOverrides(FORMAT_BY_ID.get('svg'));
  if (TEXT_EXTS.has(ext)) {
    return withOverrides(FORMAT_BY_ID.get('text'), { label: `Текстовый файл (.${ext})` });
  }
  if (isTextLike(b)) return withOverrides(FORMAT_BY_ID.get('text'));

  return gen;
}

/**
 * Определяет формат по содержимому (и расширению как подсказке).
 * @param {Uint8Array} bytes
 * @param {string} [filename]
 * @returns {{id:string,label:string,family:string,support:string,note:string}}
 */
export function detectFormat(bytes, filename = '') {
  const res = detectInternal(bytes, extOf(filename));
  return { id: res.id, label: res.label, family: res.family, support: res.support, note: res.note };
}

/**
 * Внутреннее определение формата вместе с ключом обработчика.
 * @param {Uint8Array} bytes
 * @param {string} [filename]
 */
export function detectDetailed(bytes, filename = '') {
  return detectInternal(bytes, extOf(filename));
}
