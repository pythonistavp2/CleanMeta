/**
 * XML-хелперы: экранирование/декодирование сущностей, простое извлечение значений.
 * Разбор намеренно облегчённый (без DOM): нужен только для метаданных XMP/RDF/SVG.
 * @module util/xml
 */

/**
 * Экранирует текст для XML.
 * @param {string} text
 * @returns {string}
 */
export function escapeXml(text) {
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/**
 * Экранирует значение атрибута XML.
 * @param {string} text
 * @returns {string}
 */
export function escapeXmlAttr(text) {
  return escapeXml(text).replace(/"/g, '&quot;');
}

/**
 * Декодирует именованные и числовые XML-сущности.
 * @param {string} text
 * @returns {string}
 */
export function decodeXmlEntities(text) {
  return String(text).replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (m, ent) => {
    if (ent === 'amp') return '&';
    if (ent === 'lt') return '<';
    if (ent === 'gt') return '>';
    if (ent === 'quot') return '"';
    if (ent === 'apos') return "'";
    if (ent[0] === '#') {
      const code = ent[1] === 'x' || ent[1] === 'X' ? parseInt(ent.slice(2), 16) : parseInt(ent.slice(1), 10);
      if (Number.isFinite(code) && code >= 0 && code <= 0x10ffff) {
        try {
          return String.fromCodePoint(code);
        } catch {
          return m;
        }
      }
    }
    return m;
  });
}

/**
 * Убирает теги из фрагмента XML и декодирует сущности, схлопывает пробелы.
 * @param {string} xml
 * @returns {string}
 */
export function xmlText(xml) {
  return decodeXmlEntities(String(xml).replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();
}

/**
 * Разбирает атрибуты из строки вида `a="1" b='2'`.
 * @param {string} attrText
 * @returns {Record<string, string>}
 */
export function parseAttributes(attrText) {
  /** @type {Record<string,string>} */
  const out = {};
  const re = /([A-Za-z_][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let m;
  while ((m = re.exec(attrText))) {
    out[m[1]] = decodeXmlEntities(m[2] !== undefined ? m[2] : m[3]);
  }
  return out;
}

/**
 * Значение простого элемента `<tag>...</tag>` (первое вхождение).
 * @param {string} xml
 * @param {string} tag — полное имя с префиксом, напр. `dc:title`
 * @returns {string|null}
 */
export function elementText(xml, tag) {
  const escaped = tag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`<${escaped}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${escaped}>`);
  const m = re.exec(xml);
  if (!m) return null;
  return xmlText(m[1]);
}
