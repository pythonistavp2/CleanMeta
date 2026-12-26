/**
 * OpenDocument (odt, ods, odp).
 *
 * Удаляются: содержимое meta.xml (generator, creator, initial-creator, даты,
 * editing-cycles/duration, keyword, title, description, subject, printed-by, template),
 * Thumbnails/thumbnail.png (+ запись в META-INF/manifest.xml), метаданные ZIP-контейнера.
 * `mimetype` всегда пишется первым и без сжатия. Неизменённые части копируются
 * байт-в-байт (сжатыми, как были); изменённые (meta.xml, META-INF/manifest.xml)
 * перезаписываются без сжатия — файл может немного вырасти.
 * @module formats/odf
 */

import {
  readZip, readZipEntry, findEntry, keepEntry, writeZip, newStoredEntry,
} from '../util/zip.js';
import { utf8Decode, utf8Encode } from '../util/bytes.js';
import { field, finalizeFields } from '../util/field.js';

/** Поля meta.xml: префикс:имя → [kind, название, риск]. */
const META_FIELDS = [
  ['meta:generator', 'software', 'Программа (генератор)', 'medium'],
  ['meta:initial-creator', 'author', 'Первоначальный автор', 'high'],
  ['dc:creator', 'author', 'Автор (последний изменивший)', 'high'],
  ['meta:printed-by', 'author', 'Кто печатал', 'high'],
  ['dc:title', 'title', 'Заголовок', 'medium'],
  ['dc:description', 'description', 'Описание', 'medium'],
  ['dc:subject', 'description', 'Тема', 'medium'],
  ['meta:keyword', 'keyword', 'Ключевые слова', 'medium'],
  ['meta:creation-date', 'date', 'Дата создания', 'medium'],
  ['dc:date', 'date', 'Дата изменения', 'medium'],
  ['meta:date', 'date', 'Дата изменения', 'medium'],
  ['meta:editing-cycles', 'other', 'Число правок', 'low'],
  ['meta:editing-duration', 'other', 'Время правок', 'low'],
  ['meta:template', 'other', 'Шаблон', 'medium'],
  ['meta:document-statistic', 'other', 'Статистика документа', 'low'],
  ['meta:user-defined', 'tag', 'Пользовательское свойство', 'medium'],
];

const EMPTY_META_NS = 'xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" '
  + 'xmlns:meta="urn:oasis:names:tc:opendocument:xmlns:meta:1.0" '
  + 'xmlns:dc="http://purl.org/dc/elements/1.1/" '
  + 'xmlns:xlink="http://www.w3.org/1999/xlink" '
  + 'xmlns:ooo="http://openoffice.org/2004/office"';

/**
 * Текст части архива.
 * @param {Uint8Array} bytes
 * @param {object} zip
 * @param {string} name
 */
function partText(bytes, zip, name) {
  const e = findEntry(zip, name);
  if (!e) return null;
  try {
    return utf8Decode(readZipEntry(bytes, e));
  } catch {
    return null;
  }
}

/** Все значения элемента (любой префикс). */
function valuesOf(xml, qname) {
  const [prefix, local] = qname.includes(':') ? qname.split(':') : ['', qname];
  const re = new RegExp(`<(?:[A-Za-z0-9_.-]+:)?${local}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/(?:[A-Za-z0-9_.-]+:)?${local}>`, 'g');
  const out = [];
  let m;
  while ((m = re.exec(xml))) {
    const v = m[1].replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
    if (v) out.push(v);
  }
  void prefix;
  return out;
}

/**
 * Поля отчёта ODF.
 * @param {Uint8Array} bytes
 */
export function scan(bytes) {
  const zip = readZip(bytes);
  const out = [];
  const meta = partText(bytes, zip, 'meta.xml');
  if (meta) {
    for (const [qname, kind, name, risk] of META_FIELDS) {
      for (const v of valuesOf(meta, qname)) {
        if (qname === 'meta:user-defined') continue; // обрабатываем отдельно (есть атрибут name)
        out.push(field(kind, name, v, risk));
      }
    }
    // meta:user-defined name="..." — значения
    const re = /<meta:user-defined\b([^>]*)>([\s\S]*?)<\/meta:user-defined>/g;
    let m;
    while ((m = re.exec(meta))) {
      const nm = /meta:name="([^"]*)"/.exec(m[1]);
      const val = m[2].replace(/<[^>]*>/g, ' ').trim();
      if (val) out.push(field('tag', `Свойство: ${nm ? nm[1] : 'user-defined'}`, val, 'medium'));
    }
  }
  // миниатюра — сама по себе метаданные (превью документа)
  const thumb = findEntry(zip, 'Thumbnails/thumbnail.png');
  if (thumb) {
    const f = field('other', 'Миниатюра документа (Thumbnails/thumbnail.png)', `${thumb.uncompSize} байт`, 'medium');
    if (f) out.push(f);
  }
  // ZIP-комментарии
  if (zip.comment) out.push(field('comment', 'Комментарий архива', zip.comment, 'medium'));
  for (const e of zip.entries) {
    if (e.entryComment) out.push(field('comment', `Комментарий записи «${e.name}»`, e.entryComment, 'medium'));
  }
  return finalizeFields(out);
}

/**
 * Убирает элемент миниатюры из META-INF/manifest.xml.
 * @param {string} manifest
 */
function removeThumbFromManifest(manifest) {
  return manifest.replace(/<manifest:file-entry\b[^>]*\/>/g, (m) => (/Thumbnails\/thumbnail\.png/i.test(m) ? '' : m));
}

/**
 * Очистка ODF.
 * @param {Uint8Array} bytes
 */
export function clean(bytes) {
  const before = scan(bytes);
  if (before.length === 0) {
    return { bytes: null, status: 'clean_noop', message: 'Метаданные не найдены — файл не изменён' };
  }
  const zip = readZip(bytes);
  const meta = partText(bytes, zip, 'meta.xml') || '';
  const versionMatch = /office:version="([^"]+)"/.exec(meta);
  const version = versionMatch ? versionMatch[1] : '1.2';
  const emptyMeta = `<?xml version="1.0" encoding="UTF-8"?>\n<office:document-meta ${EMPTY_META_NS} office:version="${version}"><office:meta/></office:document-meta>`;

  /** @type {Map<string, string|null>} */
  const changes = new Map();
  let touched = 0;
  if (findEntry(zip, 'meta.xml')) {
    changes.set('meta.xml', emptyMeta);
    touched++;
  }
  const hasThumb = !!findEntry(zip, 'Thumbnails/thumbnail.png');
  if (hasThumb) {
    changes.set('Thumbnails/thumbnail.png', null);
    touched++;
    const manifest = partText(bytes, zip, 'META-INF/manifest.xml');
    if (manifest) {
      const cleaned = removeThumbFromManifest(manifest);
      if (cleaned !== manifest) changes.set('META-INF/manifest.xml', cleaned);
    }
  }

  // Порядок: mimetype первым и без сжатия, остальные — в исходном порядке
  const newEntries = [];
  const mimeEntry = zip.entries.find((e) => e.name === 'mimetype');
  if (mimeEntry) {
    let mimeData;
    try {
      mimeData = readZipEntry(bytes, mimeEntry);
    } catch {
      mimeData = utf8Encode('application/vnd.oasis.opendocument.text');
    }
    newEntries.push(newStoredEntry('mimetype', mimeData.slice(), mimeEntry));
  }
  for (const e of zip.entries) {
    if (e.name === 'mimetype') continue;
    if (changes.has(e.name)) {
      const val = changes.get(e.name);
      if (val === null) continue;
      newEntries.push(newStoredEntry(e.name, utf8Encode(val), e));
    } else {
      newEntries.push(keepEntry(bytes, e));
    }
  }
  const result = writeZip(newEntries);
  return {
    bytes: result,
    status: 'cleaned',
    message: `Очищено: meta.xml${hasThumb ? ', миниатюра' : ''}; метаданные контейнера ZIP удалены`,
  };
}
