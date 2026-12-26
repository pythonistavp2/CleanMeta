/**
 * CleanMeta Web — публичный API ядра (контракт из ТЗ §4).
 *
 * Все функции синхронные и работают с `Uint8Array`; сетевых запросов и DOM нет.
 *   listFormats()                        → Array<{id,label,family,support,ext,note}>
 *   detectFormat(bytes, filename)        → {id,label,family,support,note}
 *   scanFile(bytes, filename)            → Report
 *   cleanFile(bytes, filename, options)  → {bytes, filename, status, message, reportBefore, reportAfter}
 *   uniqueName(name, taken)              → имя без совпадений (photo_clean.jpg → photo_clean_2.jpg)
 *
 * `scanFile` ничего не меняет. `cleanFile` сам вызывает `scanFile` до и после очистки
 * и никогда не выбрасывает исключений наружу: при любой внутренней ошибке
 * возвращается `status:'error'` с понятным русским сообщением.
 * @module index
 */

import { listFormats, detectFormat as detectPublic, detectDetailed } from './detect.js';
import * as handlerJpeg from './formats/jpeg.js';
import * as handlerPng from './formats/png.js';
import * as handlerWebp from './formats/webp.js';
import * as handlerGif from './formats/gif.js';
import * as handlerTiff from './formats/tiff.js';
import * as handlerPdf from './formats/pdf.js';
import * as handlerOoxml from './formats/ooxml.js';
import * as handlerOdf from './formats/odf.js';
import * as handlerSvg from './formats/svg.js';
import * as handlerZip from './formats/zip.js';
import * as handlerMp3 from './formats/mp3.js';
import * as handlerFlac from './formats/flac.js';
import * as handlerOgg from './formats/ogg.js';
import * as handlerMp4 from './formats/mp4.js';
import * as handlerWav from './formats/wav.js';
import * as handlerAiff from './formats/aiff.js';
import * as handlerAsf from './formats/asf.js';
import * as handlerApe from './formats/ape.js';
import * as handlerMkv from './formats/mkv.js';
import * as handlerGeneric from './formats/generic.js';

/** Ключ обработчика → модуль с { scan, clean }. */
const HANDLERS = {
  jpeg: handlerJpeg,
  png: handlerPng,
  webp: handlerWebp,
  gif: handlerGif,
  tiff: handlerTiff,
  pdf: handlerPdf,
  ooxml: handlerOoxml,
  odf: handlerOdf,
  svg: handlerSvg,
  zip: handlerZip,
  mp3: handlerMp3,
  flac: handlerFlac,
  ogg: handlerOgg,
  mp4: handlerMp4,
  wav: handlerWav,
  aiff: handlerAiff,
  asf: handlerAsf,
  ape: handlerApe,
  mkv: handlerMkv,
  generic: handlerGeneric,
};

/** Допустимые статусы `cleanFile` (ТЗ §4). */
const CLEAN_STATUSES = new Set(['cleaned', 'clean_noop', 'partial', 'unsupported', 'skipped', 'error']);

export { listFormats };

/**
 * Приводит вход к Uint8Array (принимает также ArrayBuffer и представления).
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView} input
 * @returns {Uint8Array}
 */
function toBytes(input) {
  if (input instanceof Uint8Array) return input;
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  if (ArrayBuffer.isView(input)) return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  throw new Error('Ожидались байты файла (Uint8Array)');
}

/**
 * Сообщение об ошибке на русском.
 * @param {unknown} err
 * @param {string} fallback
 */
function errorText(err, fallback) {
  const m = err && err.message ? String(err.message) : '';
  if (!m) return fallback;
  if (/^[А-ЯЁ]/.test(m)) return m; // уже понятное русское сообщение обработчика
  return `${fallback}: ${m}`;
}

/**
 * Определение формата по содержимому.
 * @param {Uint8Array} bytes
 * @param {string} [filename]
 * @returns {{id:string,label:string,family:string,support:string,note:string}}
 */
export function detectFormat(bytes, filename = '') {
  try {
    const data = toBytes(bytes);
    return detectPublic(data, String(filename || ''));
  } catch {
    const f = detectDetailed(new Uint8Array(0), '');
    return { id: f.id, label: f.label, family: f.family, support: f.support, note: f.note };
  }
}

/**
 * Нормализует поле отчёта под контракт (kind/name/value/risk/removable).
 * @param {object} f
 */
function normalizeField(f) {
  if (!f || typeof f !== 'object') return null;
  const value = typeof f.value === 'string' ? f.value : String(f.value ?? '');
  if (!value) return null;
  const risk = f.risk === 'high' || f.risk === 'medium' ? f.risk : 'low';
  return {
    kind: String(f.kind || 'other'),
    name: String(f.name || 'Поле'),
    value,
    risk,
    removable: true,
  };
}

/**
 * Отчёт о файле (не меняет данные).
 * @param {Uint8Array} bytes
 * @param {string} [filename]
 * @returns {{filename:string,size:number,formatId:string,formatLabel:string,family:string,support:string,
 *   fields:Array<{kind:string,name:string,value:string,risk:string,removable:boolean}>,notes:string[],error:string|null}}
 */
export function scanFile(bytes, filename = '') {
  const name = String(filename || '');
  let data;
  try {
    data = toBytes(bytes);
  } catch (err) {
    return {
      filename: name, size: 0, formatId: 'generic', formatLabel: 'Неизвестный файл', family: 'generic',
      support: 'none', fields: [], notes: [], error: errorText(err, 'Не удалось прочитать файл'),
    };
  }
  if (data.length === 0) {
    return {
      filename: name, size: 0, formatId: 'generic', formatLabel: 'Пустой файл', family: 'generic',
      support: 'none', fields: [], notes: ['Файл пуст'], error: 'Файл пуст',
    };
  }

  let fmt;
  try {
    fmt = detectDetailed(data, name);
  } catch (err) {
    fmt = {
      id: 'generic', label: 'Неизвестный файл', family: 'generic', support: 'partial', handler: 'generic',
      note: 'Формат не распознан — метаданные ищутся эвристически',
    };
  }

  /** @type {{filename:string,size:number,formatId:string,formatLabel:string,family:string,support:string,fields:Array,notes:string[],error:string|null}} */
  const report = {
    filename: name,
    size: data.length,
    formatId: fmt.id,
    formatLabel: fmt.label,
    family: fmt.family,
    support: fmt.support,
    fields: [],
    notes: [],
    error: null,
  };

  // Неподдерживаемые и текстовые форматы: только честное сообщение, без эвристики
  if (fmt.support === 'none' || !fmt.handler) {
    report.notes.push(fmt.note || 'Формат не поддерживается — файл не изменяется');
    return report;
  }

  const handler = HANDLERS[fmt.handler];
  if (!handler || typeof handler.scan !== 'function') {
    report.error = 'Внутренняя ошибка: для этого формата нет обработчика';
    return report;
  }

  try {
    // PDF под паролем: метаданные не читаются, файл будет пропущен
    if (fmt.id === 'pdf' && typeof handlerPdf.inspect === 'function') {
      const info = handlerPdf.inspect(data);
      if (info && info.encrypted) {
        report.notes.push('PDF защищён паролем — метаданные не читаются, файл будет пропущен при очистке');
        return report;
      }
    }
    const raw = handler.scan(data, fmt) || [];
    report.fields = raw.map(normalizeField).filter(Boolean);
    if (fmt.id === 'generic') {
      report.notes.push('Формат определён эвристически: затираются только встроенные XMP-пакеты, EXIF-блоки и ID3-теги');
      if (report.fields.length === 0) report.notes.push('Встроенных блоков метаданных не найдено');
    }
  } catch (err) {
    report.fields = [];
    report.error = errorText(err, `Не удалось разобрать файл (${fmt.label})`);
  }
  return report;
}

/**
 * Имя результата: `photo.jpg` → `photo_clean.jpg`, `README` → `README_clean`.
 * @param {string} filename
 * @returns {string}
 */
export function cleanFileName(filename) {
  const s = String(filename || 'file');
  const trimmed = s.replace(/^.*[\\/]/, '');
  const base = trimmed || 'file';
  const dot = base.lastIndexOf('.');
  if (dot > 0) return `${base.slice(0, dot)}_clean${base.slice(dot)}`;
  return `${base}_clean`;
}

/**
 * Подбирает свободное имя: `photo_clean.jpg` → `photo_clean_2.jpg`, `photo_clean_3.jpg`…
 * @param {string} name — желаемое имя (обычно результат `cleanFile`)
 * @param {Iterable<string>|Set<string>} [taken] — занятые имена (сравнение без учёта регистра)
 * @returns {string}
 */
export function uniqueName(name, taken = []) {
  const lower = new Set();
  if (taken && typeof taken[Symbol.iterator] === 'function') {
    for (const t of taken) lower.add(String(t).toLowerCase());
  }
  const wanted = String(name || 'file_clean');
  if (!lower.has(wanted.toLowerCase())) return wanted;
  const dot = wanted.lastIndexOf('.');
  const base = dot > 0 ? wanted.slice(0, dot) : wanted;
  const ext = dot > 0 ? wanted.slice(dot) : '';
  let n = 2;
  for (;;) {
    const candidate = `${base}_${n}${ext}`;
    if (!lower.has(candidate.toLowerCase())) return candidate;
    n += 1;
  }
}

/**
 * Очистка файла.
 * @param {Uint8Array} bytes
 * @param {string} [filename]
 * @param {{keepIcc?: boolean, scrubUnknown?: boolean}} [options]
 * @returns {{bytes: Uint8Array|null, filename: string, status: string, message: string,
 *   reportBefore: object|null, reportAfter: object|null}}
 */
export function cleanFile(bytes, filename = '', options = {}) {
  const name = String(filename || '');
  const outName = cleanFileName(name);
  const opts = {
    keepIcc: !(options && options.keepIcc === false),
    scrubUnknown: !(options && options.scrubUnknown === false),
  };
  let reportBefore = null;
  const fail = (status, message, withReport = true) => ({
    bytes: null,
    filename: outName,
    status: CLEAN_STATUSES.has(status) ? status : 'error',
    message,
    reportBefore: withReport ? reportBefore : null,
    reportAfter: null,
  });

  try {
    const data = toBytes(bytes);
    if (data.length === 0) {
      reportBefore = scanFile(data, name);
      return fail('error', 'Файл пуст — очищать нечего');
    }
    reportBefore = scanFile(data, name);

    let fmt;
    try {
      fmt = detectDetailed(data, name);
    } catch {
      return fail('error', 'Не удалось определить формат файла');
    }

    // Неподдерживаемые и текстовые форматы — файл не трогаем
    if (fmt.support === 'none' || !fmt.handler) {
      if (fmt.id === 'text') return fail('unsupported', 'В текстовых файлах метаданных нет — файл не изменён');
      return fail('unsupported', fmt.note || 'Этот формат не поддерживается — файл не изменён');
    }
    if (reportBefore.error) return fail('error', reportBefore.error);

    const handler = HANDLERS[fmt.handler];
    if (!handler || typeof handler.clean !== 'function') {
      return fail('error', 'Внутренняя ошибка: для этого формата нет обработчика очистки');
    }

    // PDF под паролем — пропускаем
    if (fmt.id === 'pdf' && typeof handlerPdf.inspect === 'function') {
      const info = handlerPdf.inspect(data);
      if (info && info.encrypted) {
        return fail('skipped', 'PDF защищён паролем: удалить метаданные без расшифровки нельзя — файл не изменён');
      }
    }

    const res = handler.clean(data, opts, fmt) || {};
    const st = res.status;

    if (st === 'clean_noop') {
      return fail('clean_noop', res.message || 'Метаданные не найдены — файл не изменён');
    }
    if (st === 'skipped') {
      return fail('skipped', res.message || 'Файл пропущен');
    }
    if (st !== 'cleaned' && st !== 'partial') {
      return fail('error', res.message || 'Не удалось очистить файл');
    }
    if (!(res.bytes instanceof Uint8Array)) {
      return fail('error', 'Обработчик не вернул очищенные данные');
    }

    const outBytes = res.bytes;
    const reportAfter = scanFile(outBytes, outName);
    let status = st;
    let message = res.message || 'Метаданные удалены';

    // Самопроверка: после очистки полей быть не должно
    if (reportAfter.error) {
      status = 'partial';
      message += '. Проверка результата не удалась: ' + reportAfter.error;
    } else if (reportAfter.fields.length > 0) {
      status = 'partial';
      message += `. Внимание: после очистки осталось полей: ${reportAfter.fields.length}`;
    } else if (status === 'cleaned' && reportBefore.fields.length === 0) {
      message = message || 'Файл очищен';
    }

    return {
      bytes: outBytes,
      filename: outName,
      status,
      message,
      reportBefore,
      reportAfter,
    };
  } catch (err) {
    return {
      bytes: null,
      filename: outName,
      status: 'error',
      message: errorText(err, 'Не удалось очистить файл'),
      reportBefore,
      reportAfter: null,
    };
  }
}
