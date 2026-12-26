/**
 * IPTC IIM и Photoshop Image Resource Blocks (APP13 JPEG / тег 34377 TIFF).
 * Только чтение — для отчёта `scan`.
 * @module formats/iptc
 */

import { u16be, u32be, smartDecode } from '../util/bytes.js';
import { field, finalizeFields } from '../util/field.js';

/** Датасеты IPTC IIM: `record:dataset` → [kind, название, риск]. */
const IPTC_INFO = {
  '2:5': ['title', 'Заголовок (IPTC)', 'medium'],
  '2:10': ['other', 'Срочность (IPTC)', 'low'],
  '2:15': ['keyword', 'Категория (IPTC)', 'low'],
  '2:20': ['keyword', 'Доп. категории (IPTC)', 'low'],
  '2:25': ['keyword', 'Ключевые слова (IPTC)', 'low'],
  '2:40': ['comment', 'Специальные указания (IPTC)', 'low'],
  '2:55': ['date', 'Дата создания (IPTC)', 'medium'],
  '2:60': ['date', 'Время создания (IPTC)', 'low'],
  '2:65': ['software', 'Программа (IPTC)', 'medium'],
  '2:70': ['software', 'Версия программы (IPTC)', 'low'],
  '2:80': ['author', 'Автор (IPTC)', 'high'],
  '2:85': ['author', 'Должность автора (IPTC)', 'high'],
  '2:90': ['other', 'Город (IPTC)', 'high'],
  '2:92': ['other', 'Район (IPTC)', 'high'],
  '2:95': ['other', 'Регион (IPTC)', 'high'],
  '2:100': ['other', 'Код страны (IPTC)', 'medium'],
  '2:101': ['other', 'Страна (IPTC)', 'high'],
  '2:103': ['other', 'Номер задания (IPTC)', 'low'],
  '2:105': ['title', 'Заголовок (IPTC)', 'medium'],
  '2:110': ['author', 'Источник (Credit, IPTC)', 'medium'],
  '2:115': ['other', 'Первоисточник (IPTC)', 'medium'],
  '2:116': ['copyright', 'Авторские права (IPTC)', 'high'],
  '2:118': ['author', 'Контакт (IPTC)', 'high'],
  '2:120': ['description', 'Подпись (IPTC)', 'medium'],
  '2:122': ['author', 'Автор подписи (IPTC)', 'high'],
  '2:130': ['title', 'Название изображения (IPTC)', 'medium'],
};

/**
 * Разбирает IPTC IIM (наборы «маркер 0x1C, запись, датасет, длина, данные»).
 * @param {Uint8Array} bytes
 * @returns {Array<{kind:string,name:string,value:string,risk:string}>}
 */
export function parseIptcFields(bytes) {
  const out = [];
  if (!bytes || bytes.length < 5) return out;
  let p = 0;
  while (p + 5 <= bytes.length) {
    if (bytes[p] !== 0x1c) { p++; continue; }
    const record = bytes[p + 1];
    const dataset = bytes[p + 2];
    let len = u16be(bytes, p + 3);
    let dataStart = p + 5;
    if (len & 0x8000) {
      const extLen = len & 0x7fff;
      if (extLen > 4 || dataStart + extLen > bytes.length) break;
      len = 0;
      for (let i = 0; i < extLen; i++) len = len * 256 + bytes[dataStart + i];
      dataStart += extLen;
    }
    if (dataStart + len > bytes.length) break;
    const info = IPTC_INFO[`${record}:${dataset}`];
    if (info) {
      const text = smartDecode(bytes, dataStart, dataStart + len).trim();
      if (text) out.push(field(info[0], info[1], text, info[2]));
    }
    p = dataStart + len;
  }
  return finalizeFields(out);
}

/**
 * Разбирает блоки Photoshop Image Resource (APP13 / тег 34377).
 * @param {Uint8Array} bytes
 * @returns {{iptc: Uint8Array|null, xmp: Uint8Array|null}}
 */
export function parsePhotoshopResources(bytes) {
  let iptc = null;
  let xmp = null;
  if (!bytes || bytes.length < 12) return { iptc, xmp };
  let p = 0;
  // Необязательный префикс "Photoshop 3.0\0"
  const prefix = 'Photoshop 3.0\u0000';
  let startsWithPrefix = true;
  for (let i = 0; i < prefix.length; i++) {
    if (bytes[i] !== prefix.charCodeAt(i)) { startsWithPrefix = false; break; }
  }
  if (startsWithPrefix) p = prefix.length;

  while (p + 12 <= bytes.length) {
    // Сигнатура 8BIM (или другие 4-байтовые сигнатуры)
    if (!(bytes[p] === 0x38 && bytes[p + 1] === 0x42 && bytes[p + 2] === 0x49 && bytes[p + 3] === 0x4d)) break;
    const id = u16be(bytes, p + 4);
    const nameLen = bytes[p + 6];
    let q = p + 7 + nameLen;
    if ((nameLen + 1) % 2 === 1) q += 1; // паддинг имени до чётной длины
    if (q + 4 > bytes.length) break;
    const size = u32be(bytes, q);
    const dataStart = q + 4;
    if (dataStart + size > bytes.length) break;
    if (id === 0x0404 && !iptc) iptc = bytes.subarray(dataStart, dataStart + size);
    if (id === 0x0424 && !xmp) xmp = bytes.subarray(dataStart, dataStart + size);
    p = dataStart + size + (size % 2);
  }
  return { iptc, xmp };
}
