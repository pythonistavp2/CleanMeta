/**
 * SVG: удаление `<metadata>`, XML-комментариев и служебных данных редакторов
 * (inkscape/sodipodi). Элементы рисунка не изменяются, XML остаётся валидным.
 * @module formats/svg
 */

import { utf8Encode, latin1Decode } from '../util/bytes.js';
import { field, finalizeFields } from '../util/field.js';
import { decodeXmlEntities, escapeXml } from '../util/xml.js';
import { parseXmpFields } from './xmp.js';

const NOT_SVG = 'Файл повреждён или это не SVG';

/**
 * Декодирует SVG-текст (UTF-8 / UTF-16 по BOM).
 * @param {Uint8Array} bytes
 * @returns {{text: string, encoding: 'utf-8'|'utf-16le'|'utf-16be', bom: boolean, prefixBytes: Uint8Array}}
 */
export function decodeSvg(bytes) {
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    const text = new TextDecoder('utf-16le').decode(bytes.subarray(2));
    return { text, encoding: 'utf-16le', bom: true, prefixBytes: bytes.subarray(0, 2) };
  }
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    const text = new TextDecoder('utf-16be').decode(bytes.subarray(2));
    return { text, encoding: 'utf-16be', bom: true, prefixBytes: bytes.subarray(0, 2) };
  }
  let start = 0;
  let bom = false;
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    start = 3;
    bom = true;
  }
  const text = new TextDecoder('utf-8', { fatal: false }).decode(bytes.subarray(start));
  return { text, encoding: 'utf-8', bom, prefixBytes: bytes.subarray(0, start) };
}

/**
 * Похоже ли содержимое на SVG.
 * @param {Uint8Array} bytes
 */
export function looksLikeSvg(bytes) {
  const head = latin1Decode(bytes, 0, Math.min(bytes.length, 4096));
  if (!/<svg[\s>]/i.test(head)) return false;
  // Отсекаем HTML-документы с встроенным <svg> (начинаются с <!DOCTYPE html> / <html)
  if (/^\s*(?:<\?xml[^>]*\?>\s*)?(?:<!DOCTYPE\s+html|<html[\s>])/i.test(head)) return false;
  return true;
}

/**
 * Значение атрибутов inkscape/sodipodi.
 * @param {string} text
 * @returns {Array<{name:string, value:string}>}
 */
function editorAttributes(text) {
  const out = [];
  const re = /\b((?:inkscape|sodipodi):[A-Za-z0-9_-]+)\s*=\s*"([^"]*)"/g;
  let m;
  while ((m = re.exec(text))) out.push({ name: m[1], value: decodeXmlEntities(m[2]) });
  const re2 = /\b((?:inkscape|sodipodi):[A-Za-z0-9_-]+)\s*=\s*'([^']*)'/g;
  while ((m = re2.exec(text))) out.push({ name: m[1], value: decodeXmlEntities(m[2]) });
  return out;
}

/**
 * Значения простых элементов dc:* внутри metadata.
 * @param {string} xml
 */
function metadataFields(xml) {
  const out = [];
  const map = [
    ['dc:creator', 'author', 'Автор (SVG)', 'high'],
    ['dc:title', 'title', 'Заголовок (SVG)', 'medium'],
    ['dc:description', 'description', 'Описание (SVG)', 'medium'],
    ['dc:rights', 'copyright', 'Авторские права (SVG)', 'high'],
    ['dc:date', 'date', 'Дата (SVG)', 'medium'],
    ['dc:publisher', 'author', 'Издатель (SVG)', 'medium'],
    ['dc:language', 'other', 'Язык (SVG)', 'low'],
    ['cc:license', 'copyright', 'Лицензия (SVG)', 'low'],
    ['dc:subject', 'keyword', 'Тема (SVG)', 'medium'],
  ];
  for (const [qname, kind, name, risk] of map) {
    const local = qname.split(':')[1];
    const re = new RegExp(`<(?:[A-Za-z0-9_.-]+:)?${local}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/(?:[A-Za-z0-9_.-]+:)?${local}>`, 'g');
    let m;
    while ((m = re.exec(xml))) {
      const v = decodeXmlEntities(m[1].replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();
      if (v) out.push(field(kind, name, v, risk));
    }
  }
  // RDF-атрибуты (например, rdf:about, rdf:resource)
  const re = /\brdf:(?:about|resource)\s*=\s*"([^"]+)"/g;
  let m;
  while ((m = re.exec(xml))) {
    if (m[1] && m[1] !== '') out.push(field('other', 'RDF-ссылка (SVG)', m[1], 'low'));
  }
  return out;
}

/**
 * Поля отчёта SVG.
 * @param {Uint8Array} bytes
 */
export function scan(bytes) {
  const { text } = decodeSvg(bytes);
  if (!/<svg[\s>]/i.test(text)) throw new Error(NOT_SVG);
  const out = [];

  // <metadata>
  const metaRe = /<(?:[A-Za-z0-9_.-]+:)?metadata\b[^>]*>([\s\S]*?)<\/(?:[A-Za-z0-9_.-]+:)?metadata>/gi;
  let m;
  while ((m = metaRe.exec(text))) {
    const inner = m[1];
    const before = out.length;
    if (/rdf:RDF/i.test(inner)) out.push(...parseXmpFields(inner));
    out.push(...metadataFields(inner));
    if (out.length === before) {
      const raw = inner.replace(/\s+/g, ' ').trim();
      const f = raw
        ? field('other', 'Блок <metadata>', raw, 'medium')
        : field('other', 'Пустой блок <metadata>', 'есть', 'low');
      if (f) out.push(f);
    }
  }
  // самозакрывающийся <metadata/>
  if (/<(?:[A-Za-z0-9_.-]+:)?metadata\b[^>]*\/>/i.test(text)) {
    const f = field('other', 'Блок <metadata>', 'есть', 'low');
    if (f) out.push(f);
  }

  // комментарии
  const commentRe = /<!--([\s\S]*?)-->/g;
  let comments = 0;
  while ((m = commentRe.exec(text))) {
    const t = m[1].replace(/\s+/g, ' ').trim();
    if (!t) continue;
    comments++;
    if (comments <= 15) out.push(field('comment', 'Комментарий в SVG', t, 'medium'));
  }

  // атрибуты редакторов
  const seen = new Set();
  for (const a of editorAttributes(text)) {
    const key = `${a.name}=${a.value}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const risk = /export-filename|export-filename|absref/i.test(a.name) ? 'high' : 'medium';
    out.push(field('other', `Атрибут ${a.name}`, a.value, risk));
  }
  if (/<(?:[A-Za-z0-9_.-]+:)?namedview\b/i.test(text)) {
    const f = field('other', 'Служебные данные редактора (sodipodi:namedview)', 'есть', 'low');
    if (f) out.push(f);
  }
  return finalizeFields(out);
}

/**
 * Схлопывает лишние пробелы внутри тегов (вне кавычек), чтобы XML выглядел аккуратно.
 * @param {string} text
 */
function normalizeTags(text) {
  return text.replace(/<[^>]*>/g, (tag) => {
    let out = '';
    let quote = '';
    let prevSpace = false;
    for (let i = 0; i < tag.length; i++) {
      const ch = tag[i];
      if (quote) {
        out += ch;
        if (ch === quote) quote = '';
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        prevSpace = false;
        out += ch;
        continue;
      }
      if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
        if (!prevSpace) out += ' ';
        prevSpace = true;
        continue;
      }
      prevSpace = false;
      out += ch;
    }
    return out.replace(/ >/g, '>').replace(/ \/>/g, '/>').replace(/^< /, '<');
  });
}

/**
 * Удаляет из текста комментарии, <metadata>, элементы и атрибуты inkscape/sodipodi.
 * @param {string} text
 * @returns {string}
 */
export function scrubSvgText(text) {
  let out = text;
  // комментарии
  out = out.replace(/<!--[\s\S]*?-->/g, '');
  // <metadata>...</metadata> и <metadata/>
  out = out.replace(/<(?:[A-Za-z0-9_.-]+:)?metadata\b[^>]*\/>/gi, '');
  out = out.replace(/<(?:[A-Za-z0-9_.-]+:)?metadata\b[^>]*>[\s\S]*?<\/(?:[A-Za-z0-9_.-]+:)?metadata>/gi, '');
  // <sodipodi:namedview .../> и парный
  out = out.replace(/<sodipodi:namedview\b[^>]*\/>/g, '');
  out = out.replace(/<sodipodi:namedview\b[^>]*>[\s\S]*?<\/sodipodi:namedview>/g, '');
  // объявления пространств имён редакторов
  out = out.replace(/\s+xmlns:inkscape\s*=\s*("[^"]*"|'[^']*')/g, '');
  out = out.replace(/\s+xmlns:sodipodi\s*=\s*("[^"]*"|'[^']*')/g, '');
  // атрибуты inkscape:*/sodipodi:*
  out = out.replace(/\s+(?:inkscape|sodipodi):[A-Za-z0-9_-]+\s*=\s*"[^"]*"/g, '');
  out = out.replace(/\s+(?:inkscape|sodipodi):[A-Za-z0-9_-]+\s*=\s*'[^']*'/g, '');
  return normalizeTags(out);
}

/**
 * Очистка SVG.
 * @param {Uint8Array} bytes
 */
export function clean(bytes) {
  const decoded = decodeSvg(bytes);
  const { text, encoding, bom, prefixBytes } = decoded;
  if (!/<svg[\s>]/i.test(text)) throw new Error(NOT_SVG);
  const cleaned = scrubSvgText(text);
  if (cleaned === text) {
    return { bytes: null, status: 'clean_noop', message: 'Метаданные не найдены — файл не изменён' };
  }
  // Проверка, что рисунок на месте
  if (!/<svg[\s>]/i.test(cleaned)) {
    throw new Error('Не удалось безопасно очистить SVG: структура файла необычна');
  }
  let encoded;
  if (encoding === 'utf-8') {
    encoded = utf8Encode(cleaned);
    if (bom) {
      const withBom = new Uint8Array(encoded.length + 3);
      withBom.set([0xef, 0xbb, 0xbf], 0);
      withBom.set(encoded, 3);
      encoded = withBom;
    }
    void prefixBytes;
  } else {
    // Перекодируем в UTF-8 с BOM (XML-декларация обновится ниже)
    void bom;
    encoded = utf8Encode(cleaned.replace(/encoding\s*=\s*["'][^"']*["']/, 'encoding="UTF-8"'));
  }
  return { bytes: encoded, status: 'cleaned', message: 'Удалены <metadata>, комментарии и служебные данные редактора' };
}

export { escapeXml };
