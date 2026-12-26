/*
 * CleanMeta Web — фоновый воркер обработки (модульный Web Worker).
 *
 * Воркеру нужно только ядро (src/index.js): все форматы разбираются
 * собственным синхронным кодом без сторонних библиотек. Вендорный JSZip
 * подключается в index.html для основного потока и используется только
 * при сборке общего ZIP-архива («Скачать всё ZIP»).
 * Если воркер или ядро не загрузятся, интерфейс автоматически переключится
 * на обработку в основном потоке (см. assets/js/app.js).
 */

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

// Сообщаем интерфейсу, что воркер и ядро успешно загружены.
self.postMessage({ type: 'ready' });
