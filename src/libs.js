/**
 * Доступ к вендорным UMD-библиотекам (pdf-lib, JSZip).
 *
 * В браузере ядру эти библиотеки не нужны: из вендорных подключается только
 * `vendor/jszip.min.js` (обычным <script>-тегом в index.html → globalThis.JSZip)
 * и используется интерфейсом для сборки общего ZIP-архива.
 * В Node (тесты, инструменты) обе библиотеки — pdf-lib и JSZip — берутся из
 * `vendor/` через createRequire для независимой проверки результата.
 *
 * Ядро синхронное (ТЗ §4), поэтому в рантайм-пути `scanFile`/`cleanFile`
 * эти библиотеки не вызываются: они используются в тестах и инструментах
 * для независимой проверки результата, а JSZip — в UI для сборки общего ZIP.
 * @module libs
 */

/** @type {{ pdfLib: any, JSZip: any }} */
const cache = { pdfLib: null, JSZip: null };

/** @returns {any} глобальный объект (браузер/Node) */
function globalScope() {
  if (typeof globalThis !== 'undefined') return globalThis;
  if (typeof self !== 'undefined') return self;
  if (typeof window !== 'undefined') return window;
  return null;
}

/**
 * Синхронный require для Node (без верхнеуровневого импорта node-модулей,
 * чтобы файл оставался браузерным ES-модулем).
 * @returns {((id: string) => any)|null}
 */
function nodeRequire() {
  try {
    if (typeof process === 'undefined' || !process || typeof process.getBuiltinModule !== 'function') return null;
    const mod = process.getBuiltinModule('node:module');
    if (!mod || typeof mod.createRequire !== 'function') return null;
    return mod.createRequire(import.meta.url);
  } catch {
    return null;
  }
}

/**
 * pdf-lib: объект с `PDFDocument`, `rgb`, `StandardFonts` и т. д.
 * @returns {any}
 */
export function getPDFLib() {
  const g = globalScope();
  if (g && g.PDFLib && g.PDFLib.PDFDocument) return g.PDFLib;
  if (cache.pdfLib) return cache.pdfLib;
  const req = nodeRequire();
  if (req) {
    try {
      const lib = req('../vendor/pdf-lib.min.js');
      if (lib && lib.PDFDocument) {
        cache.pdfLib = lib;
        return lib;
      }
    } catch {
      /* падать не должны — сообщим ниже понятной ошибкой */
    }
  }
  throw new Error('Библиотека pdf-lib не загружена: подключите vendor/pdf-lib.min.js перед модулем ядра');
}

/**
 * JSZip: конструктор с `loadAsync`/`generateAsync`.
 * @returns {any}
 */
export function getJSZip() {
  const g = globalScope();
  if (g && typeof g.JSZip === 'function') return g.JSZip;
  if (cache.JSZip) return cache.JSZip;
  const req = nodeRequire();
  if (req) {
    try {
      let lib = req('../vendor/jszip.min.js');
      if (lib && typeof lib !== 'function' && typeof lib.default === 'function') lib = lib.default;
      if (typeof lib === 'function') {
        cache.JSZip = lib;
        return lib;
      }
    } catch {
      /* см. ниже */
    }
  }
  throw new Error('Библиотека JSZip не загружена: подключите vendor/jszip.min.js перед модулем ядра');
}

/**
 * Проверка доступности библиотек без исключений.
 * @returns {{ pdfLib: boolean, jszip: boolean }}
 */
export function libsAvailable() {
  let pdfLib = false;
  let jszip = false;
  try {
    getPDFLib();
    pdfLib = true;
  } catch {
    pdfLib = false;
  }
  try {
    getJSZip();
    jszip = true;
  } catch {
    jszip = false;
  }
  return { pdfLib, jszip };
}
