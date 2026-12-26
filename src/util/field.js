/**
 * Поля отчёта: единый формат `Field` и хелперы.
 * @module util/field
 */

/** Максимальная длина значения поля в отчёте (ТЗ §7). */
export const MAX_VALUE_LENGTH = 120;

/**
 * Приводит значение поля к аккуратной строке: убирает управляющие символы,
 * схлопывает пробелы, обрезает до 120 символов с «…».
 * @param {unknown} value
 * @returns {string}
 */
export function normalizeValue(value) {
  if (value === null || value === undefined) return '';
  let s = typeof value === 'string' ? value : String(value);
  // Управляющие символы (кроме обычных пробелов) → пробел; переводы строк → пробел
  s = s.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (s.length > MAX_VALUE_LENGTH) s = s.slice(0, MAX_VALUE_LENGTH - 1).trimEnd() + '…';
  return s;
}

/**
 * Создаёт поле отчёта. Пустые значения отбрасываются (возвращается null).
 * @param {string} kind — категория: gps, camera, date, software, author, copyright,
 *   description, comment, serial, title, keyword, cover, xmp, iptc, id3, tag, other...
 * @param {string} name — человекочитаемое русское название
 * @param {unknown} value
 * @param {'high'|'medium'|'low'} [risk]
 * @returns {{kind:string,name:string,value:string,risk:string}|null}
 */
export function field(kind, name, value, risk = 'low') {
  const v = normalizeValue(value);
  if (!v) return null;
  return { kind, name, value: v, risk };
}

/**
 * Убирает null-поля, дубликаты (kind+name+value) и ограничивает количество.
 * @param {Array<object|null>} list
 * @param {number} [limit]
 * @returns {Array<{kind:string,name:string,value:string,risk:string}>}
 */
export function finalizeFields(list, limit = 80) {
  const seen = new Set();
  const out = [];
  for (const f of list) {
    if (!f || !f.value) continue;
    const key = `${f.kind}\u0000${f.name}\u0000${f.value}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(f);
    if (out.length >= limit) break;
  }
  return out;
}

/**
 * Безопасно вызывает сборщик полей: ошибки парсинга метаданных не должны ронять скан.
 * @template T
 * @param {() => T} fn
 * @param {T} fallback
 * @returns {T}
 */
export function safeTry(fn, fallback) {
  try {
    return fn();
  } catch {
    return fallback;
  }
}
