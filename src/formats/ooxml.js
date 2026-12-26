/**
 * Office OpenXML (docx, xlsx, pptx, dotx, xltx, potx).
 *
 * Удаляются/обезличиваются: docProps/core.xml (заменяется пустым каркасом),
 * поля Company/Manager/HyperlinkBase/Template в docProps/app.xml,
 * docProps/custom.xml (часть удаляется, ссылки чистятся), авторы комментариев
 * и правок (w:author → Author, xl/comments*, ppt/commentAuthors.xml, persons),
 * даты правок; контейнерные метаданные ZIP (комментарии, extra, даты → 1980-01-01).
 * Остальные части копируются байт-в-байт (их сжатые данные не перепаковываются).
 * @module formats/ooxml
 */

import {
  readZip, readZipEntry, findEntry, keepEntry, writeZip, newStoredEntry,
} from '../util/zip.js';
import { utf8Decode, utf8Encode } from '../util/bytes.js';
import { field, finalizeFields } from '../util/field.js';

/** Пустой каркас core.xml (валидный для всех OOXML-пакетов). */
const EMPTY_CORE_XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
  + '<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" '
  + 'xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" '
  + 'xmlns:dcmitype="http://purl.org/dc/dcmitype/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">'
  + '</cp:coreProperties>';

/** Поля core.xml: локальное имя элемента → [kind, название, риск]. */
const CORE_FIELDS = {
  creator: ['author', 'Автор', 'high'],
  lastModifiedBy: ['author', 'Последний изменивший', 'high'],
  title: ['title', 'Заголовок', 'medium'],
  subject: ['description', 'Тема', 'medium'],
  description: ['description', 'Описание', 'medium'],
  keywords: ['keyword', 'Ключевые слова', 'medium'],
  category: ['other', 'Категория', 'low'],
  contentStatus: ['other', 'Статус документа', 'low'],
  identifier: ['other', 'Идентификатор', 'medium'],
  language: ['other', 'Язык', 'low'],
  version: ['other', 'Версия', 'low'],
  revision: ['other', 'Номер ревизии', 'low'],
  created: ['date', 'Дата создания', 'medium'],
  modified: ['date', 'Дата изменения', 'medium'],
  lastPrinted: ['date', 'Дата печати', 'low'],
};

/** Поля app.xml, которые удаляются: локальное имя → [kind, название, риск]. */
const APP_FIELDS = {
  Company: ['author', 'Организация', 'high'],
  Manager: ['author', 'Руководитель', 'high'],
  HyperlinkBase: ['other', 'Базовый URL (HyperlinkBase)', 'medium'],
  Template: ['other', 'Шаблон (Template)', 'medium'],
};

const FIXED_DATE = '1980-01-01T00:00:00Z';

/**
 * Текст XML-части архива.
 * @param {Uint8Array} bytes
 * @param {object} zip
 * @param {string} name
 * @returns {string|null}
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

/**
 * Значения простых элементов по локальному имени (без учёта префикса).
 * @param {string} xml
 * @param {string} local
 * @returns {string[]}
 */
function elementValues(xml, local) {
  const re = new RegExp(`<(?:[A-Za-z0-9_.-]+:)?${local}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/(?:[A-Za-z0-9_.-]+:)?${local}>`, 'g');
  const out = [];
  let m;
  while ((m = re.exec(xml))) {
    const v = m[1].replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
    if (v) out.push(v);
  }
  return out;
}

/**
 * Свойства custom.xml: name → value.
 * @param {string} xml
 * @returns {Array<{name:string, value:string}>}
 */
function parseCustomProps(xml) {
  const out = [];
  const re = /<property\b([^>]*)>([\s\S]*?)<\/property>/g;
  let m;
  while ((m = re.exec(xml))) {
    const nameMatch = /name="([^"]*)"/.exec(m[1]);
    if (!nameMatch) continue;
    const value = m[2].replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
    out.push({ name: nameMatch[1], value });
  }
  return out;
}

/**
 * Авторы, упомянутые в XML-частях (w:author, xl-авторы, ppt-авторы, persons).
 * @param {string} name — имя части
 * @param {string} text
 * @returns {string[]}
 */
function extractAuthors(name, text) {
  const out = [];
  const add = (v) => {
    const t = String(v || '').trim();
    // «Author» — наш собственный обезличенный плейсхолдер, его в отчёт не берём
    if (t && t !== 'Author') out.push(t);
  };
  const reW = /\bw:author="([^"]*)"/g;
  let m;
  while ((m = reW.exec(text))) add(m[1]);
  const reW15 = /\bw15:author="([^"]*)"/g;
  while ((m = reW15.exec(text))) add(m[1]);
  if (/^xl\/comments[^/]*\.xml$/.test(name)) {
    const re = /<author>([\s\S]*?)<\/author>/g;
    while ((m = re.exec(text))) add(m[1].replace(/<[^>]*>/g, '').trim());
  }
  if (name === 'ppt/commentAuthors.xml') {
    const re = /<p:cmAuthor\b[^>]*\bname="([^"]*)"/g;
    while ((m = re.exec(text))) add(m[1]);
  }
  if (/^xl\/persons\/person[^/]*\.xml$/.test(name)) {
    const re = /\bdisplayName="([^"]*)"/g;
    while ((m = re.exec(text))) add(m[1]);
  }
  return out;
}

/**
 * Поля отчёта OOXML.
 * @param {Uint8Array} bytes
 */
export function scan(bytes) {
  const zip = readZip(bytes);
  const out = [];
  const core = partText(bytes, zip, 'docProps/core.xml');
  if (core) {
    for (const [local, info] of Object.entries(CORE_FIELDS)) {
      for (const v of elementValues(core, local)) {
        if (info[0] === 'date') {
          const d = /^\d{4}-\d{2}-\d{2}T/.test(v) ? v.replace('T', ' ').replace(/\.\d+Z?$/, '').replace(/Z$/, '') : v;
          out.push(field(info[0], info[1], d, info[2]));
        } else {
          out.push(field(info[0], info[1], v, info[2]));
        }
      }
    }
  }
  const app = partText(bytes, zip, 'docProps/app.xml');
  if (app) {
    for (const [local, info] of Object.entries(APP_FIELDS)) {
      for (const v of elementValues(app, local)) out.push(field(info[0], info[1], v, info[2]));
    }
  }
  const custom = partText(bytes, zip, 'docProps/custom.xml');
  if (custom) {
    for (const p of parseCustomProps(custom)) {
      if (p.value) out.push(field('tag', `Свойство документа: ${p.name}`, p.value, 'medium'));
    }
  }
  const authors = new Set();
  for (const e of zip.entries) {
    if (!/^(word|xl|ppt)\/[^]*\.xml$/.test(e.name)) continue;
    let text;
    try {
      text = utf8Decode(readZipEntry(bytes, e));
    } catch {
      continue;
    }
    for (const a of extractAuthors(e.name, text)) authors.add(a);
  }
  for (const a of authors) out.push(field('author', 'Автор комментария или правки', a, 'high'));
  return finalizeFields(out);
}

/** Удаляет пары <Tag>…</Tag> и одиночные <Tag/> по списку локальных имён. */
function removeElements(xml, names) {
  let out = xml;
  for (const n of names) {
    const re = new RegExp(`<(?:[A-Za-z0-9_.-]+:)?${n}(?:\\s[^>]*)?\\/>`, 'g');
    out = out.replace(re, '');
    const re2 = new RegExp(`<(?:[A-Za-z0-9_.-]+:)?${n}(?:\\s[^>]*)?>[\\s\\S]*?<\\/(?:[A-Za-z0-9_.-]+:)?${n}>`, 'g');
    out = out.replace(re2, '');
  }
  return out;
}

/**
 * Обезличивает авторов/даты в XML-части.
 * @param {string} name
 * @param {string} text
 * @returns {string}
 */
function scrubAuthors(name, text) {
  let out = text;
  out = out.replace(/\b(w:author|w15:author)="[^"]*"/g, '$1="Author"');
  out = out.replace(/\bw:initials="[^"]*"/g, 'w:initials="A"');
  out = out.replace(/\bw:date="[^"]*"/g, `w:date="${FIXED_DATE}"`);
  out = out.replace(/\bp:dt="[^"]*"/g, `p:dt="${FIXED_DATE}"`);
  // В ppt/comments*.xml дата комментария хранится в атрибуте dt="…" без префикса:
  // <p:cm authorId="0" dt="2024-05-01T10:00:00.000">
  if (/^ppt\/comments\/[^/]*\.xml$/.test(name)) {
    out = out.replace(/(<p:cm\b[^>]*?)\bdt="[^"]*"/g, `$1dt="${FIXED_DATE}"`);
  }
  if (/^xl\/comments[^/]*\.xml$/.test(name)) {
    out = out.replace(/<author>[\s\S]*?<\/author>/g, '<author>Author</author>');
  }
  if (name === 'ppt/commentAuthors.xml') {
    out = out.replace(/(<p:cmAuthor\b[^>]*?)\bname="[^"]*"/g, '$1name="Author"');
    out = out.replace(/(<p:cmAuthor\b[^>]*?)\binitials="[^"]*"/g, '$1initials="A"');
  }
  if (/^xl\/persons\/person[^/]*\.xml$/.test(name)) {
    out = out.replace(/\bdisplayName="[^"]*"/g, 'displayName="Author"');
    out = out.replace(/\suserId="[^"]*"/g, '');
  }
  if (/^xl\/threadedComments\/[^/]*\.xml$/.test(name)) {
    out = out.replace(/\bcreated="[^"]*"/g, `created="${FIXED_DATE}"`);
  }
  return out;
}

/**
 * Очистка OOXML.
 * @param {Uint8Array} bytes
 */
export function clean(bytes) {
  const before = scan(bytes);
  if (before.length === 0) {
    return { bytes: null, status: 'clean_noop', message: 'Метаданные не найдены — файл не изменён' };
  }
  const zip = readZip(bytes);
  /** @type {Map<string, string|null>} имя части → новое содержимое (null = удалить) */
  const changes = new Map();
  let touched = 0;

  // core.xml — пустой каркас
  const coreName = zip.entries.find((e) => e.name === 'docProps/core.xml');
  if (coreName) {
    const core = partText(bytes, zip, 'docProps/core.xml');
    if (core && core !== EMPTY_CORE_XML) {
      changes.set('docProps/core.xml', EMPTY_CORE_XML);
      touched++;
    }
  }

  // app.xml — удаляем Company/Manager/HyperlinkBase/Template
  if (zip.entries.some((e) => e.name === 'docProps/app.xml')) {
    const app = partText(bytes, zip, 'docProps/app.xml');
    if (app) {
      const cleaned = removeElements(app, Object.keys(APP_FIELDS));
      if (cleaned !== app) {
        changes.set('docProps/app.xml', cleaned);
        touched++;
      }
    }
  }

  // custom.xml — удаляем часть и ссылки на неё
  if (zip.entries.some((e) => e.name === 'docProps/custom.xml')) {
    const custom = partText(bytes, zip, 'docProps/custom.xml');
    const props = custom ? parseCustomProps(custom) : [];
    if (props.length > 0) {
      changes.set('docProps/custom.xml', null);
      touched++;
      const rels = partText(bytes, zip, '_rels/.rels');
      if (rels) {
        const cleanedRels = rels.replace(/<Relationship\b[^>]*\/>/g, (m) => (/custom-properties/i.test(m) || /docProps\/custom\.xml/i.test(m) ? '' : m));
        if (cleanedRels !== rels) changes.set('_rels/.rels', cleanedRels);
      }
      const ct = partText(bytes, zip, '[Content_Types].xml');
      if (ct) {
        const cleanedCt = ct.replace(/<Override\b[^>]*\/>/g, (m) => (/docProps\/custom\.xml/i.test(m) ? '' : m));
        if (cleanedCt !== ct) changes.set('[Content_Types].xml', cleanedCt);
      }
    }
  }

  // авторы и даты правок в XML-частях word/xl/ppt
  for (const e of zip.entries) {
    if (!/^(word|xl|ppt)\/[^]*\.xml$/.test(e.name)) continue;
    if (changes.has(e.name)) continue;
    let text;
    try {
      text = utf8Decode(readZipEntry(bytes, e));
    } catch {
      continue;
    }
    if (!/author=|w:date=|p:dt=|<author>|created=|displayName=|cmAuthor|initials=|\bdt=/.test(text)) continue;
    const cleaned = scrubAuthors(e.name, text);
    if (cleaned !== text) {
      changes.set(e.name, cleaned);
      touched++;
    }
  }

  const newEntries = [];
  for (const e of zip.entries) {
    if (changes.has(e.name)) {
      const val = changes.get(e.name);
      if (val === null) continue; // часть удалена
      newEntries.push(newStoredEntry(e.name, utf8Encode(val), e));
    } else {
      newEntries.push(keepEntry(bytes, e));
    }
  }
  const result = writeZip(newEntries);
  return {
    bytes: result,
    status: 'cleaned',
    message: `Очищено частей документа: ${touched}; метаданные контейнера ZIP удалены`,
  };
}
