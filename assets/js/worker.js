/*
 * CleanMeta Web — фоновый воркер обработки (модульный Web Worker).
 *
 * В модульном воркере нет importScripts, поэтому вендорные UMD-библиотеки
 * подключаются как ES-модули: при импорте они сами выставляют глобалы
 * self.JSZip и self.PDFLib, которые использует ядро (src/index.js).
 * Если воркер или его зависимости не загрузятся, интерфейс автоматически
 * переключится на обработку в основном потоке (см. assets/js/app.js).
 */

import '../../vendor/jszip.min.js';
import '../../vendor/pdf-lib.min.js';
import * as core from '../../src/index.js';

self.addEventListener('message', (event) => {
  const msg = event.data;
  if (!msg || typeof msg !== 'object') return;

  const { id, type } = msg;
  try {
    if (type === 'scan') {
      const report = core.scanFile(toBytes(msg.bytes), msg.filename);
      self.postMessage({ id, ok: true, result: report });
      return;
    }

    if (type === 'clean') {
      const result = core.cleanFile(toBytes(msg.bytes), msg.filename, msg.options || {});
      const transfer = result && result.bytes && result.bytes.buffer ? [result.bytes.buffer] : [];
      self.postMessage({ id, ok: true, result }, transfer);
      return;
    }

    if (type === 'listFormats') {
      self.postMessage({ id, ok: true, result: core.listFormats() });
      return;
    }

    self.postMessage({ id, ok: false, error: 'Неизвестная операция фоновой обработки' });
  } catch (err) {
    self.postMessage({ id, ok: false, error: toMessage(err) });
  }
});

function toBytes(value) {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  throw new Error('Некорректные данные файла');
}

function toMessage(err) {
  if (err && typeof err.message === 'string' && err.message) return err.message;
  return 'Внутренняя ошибка обработки';
}

// Сообщаем интерфейсу, что воркер, библиотеки и ядро успешно загружены.
self.postMessage({ type: 'ready' });
