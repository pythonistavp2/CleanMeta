/*
 * CleanMeta Web — логика интерфейса.
 *
 * Поток данных:
 *   File -> ArrayBuffer -> (Web Worker | основной поток) -> ядро src/index.js
 *   -> Report / результат очистки -> карточка в списке -> скачивание (Blob + <a download>).
 *
 * Сетевых запросов нет: ядро и вендорные библиотеки лежат рядом с сайтом.
 */

const CORE_URL = '../../src/index.js';
const MAX_VALUE_LENGTH = 120;
const WORKER_READY_TIMEOUT_MS = 8000;

const RISK_LABELS = {
  high: 'высокий риск',
  medium: 'средний риск',
  low: 'низкий риск',
};

const BASE_STATUS_LABELS = {
  cleaned: 'Очищено',
  clean_noop: 'Нечего удалять',
  partial: 'Очищено частично',
  unsupported: 'Не поддерживается',
  skipped: 'Пропущено',
  error: 'Ошибка',
};

/* ------------------------------------------------------------------ */
/*  Резервный список форматов (если ядро ещё не загрузилось)          */
/* ------------------------------------------------------------------ */

const FALLBACK_FORMATS = [
  { id: 'jpeg', label: 'JPEG', ext: ['jpg', 'jpeg'], support: 'full', note: 'EXIF (камера, дата съёмки, GPS-координаты), XMP, IPTC и комментарии. Цветовой профиль ICC сохраняется.' },
  { id: 'png', label: 'PNG', ext: ['png'], support: 'full', note: 'Текстовые блоки tEXt, iTXt, zTXt, EXIF (eXIf) и время изменения (tIME). ICC сохраняется.' },
  { id: 'webp', label: 'WebP', ext: ['webp'], support: 'full', note: 'EXIF- и XMP-блоки. ICC сохраняется.' },
  { id: 'gif', label: 'GIF', ext: ['gif'], support: 'full', note: 'Комментарии и XMP-блоки.' },
  { id: 'tiff', label: 'TIFF', ext: ['tif', 'tiff'], support: 'full', note: 'EXIF-теги (камера, дата, автор, описание), GPS-данные и геопривязка. Пиксели не перекодируются.' },
  { id: 'pdf', label: 'PDF', ext: ['pdf'], support: 'full', note: 'Автор, создатель, программа, заголовок, тема, ключевые слова, даты и XMP-метаданные. PDF, защищённые паролем, пропускаются.' },
  { id: 'ooxml', label: 'DOCX, XLSX, PPTX', ext: ['docx', 'xlsx', 'pptx', 'dotx', 'xltx', 'potx'], support: 'full', note: 'Автор, последний редактор, организация, заголовок и свойства, авторы правок и комментариев, даты создания файлов.' },
  { id: 'odf', label: 'ODT, ODS, ODP', ext: ['odt', 'ods', 'odp'], support: 'full', note: 'Создатель, даты, заголовок, описание, ключевые слова, число правок и миниатюра.' },
  { id: 'svg', label: 'SVG', ext: ['svg'], support: 'full', note: 'Блок metadata, XML-комментарии, атрибуты редакторов Inkscape и Sodipodi.' },
  { id: 'zip', label: 'ZIP', ext: ['zip'], support: 'full', note: 'Комментарии архива и записей, лишние поля, даты изменения файлов.' },
  { id: 'mp3', label: 'MP3', ext: ['mp3'], support: 'full', note: 'ID3v2 и ID3v1, APE-теги, Lyrics3 — название, исполнитель, обложка, комментарии.' },
  { id: 'flac', label: 'FLAC', ext: ['flac'], support: 'full', note: 'Vorbis-комментарии, обложка (PICTURE), служебные блоки APPLICATION.' },
  { id: 'ogg', label: 'OGG, OPUS', ext: ['ogg', 'oga', 'opus'], support: 'full', note: 'Vorbis-комментарии: теги, исполнитель, обложка. Аудиоданные не перепаковываются.' },
  { id: 'mp4', label: 'MP4, MOV, M4A, 3GP', ext: ['mp4', 'm4v', 'mov', '3gp', 'm4a'], support: 'full', note: 'Теги, название, создатель, GPS-координаты, XMP-блоки, даты создания.' },
  { id: 'wav', label: 'WAV', ext: ['wav'], support: 'full', note: 'Чанки с ID3-тегами, BWF-метаданные (bext), iXML и служебные метаданные LIST/INFO.' },
  { id: 'aiff', label: 'AIFF', ext: ['aiff', 'aif'], support: 'full', note: 'Чанк с ID3-тегами, NAME, AUTH, ANNO, COMT и (c).' },
  { id: 'wma', label: 'WMA (ASF)', ext: ['wma', 'asf'], support: 'full', note: 'Автор, исполнитель, название, альбом, жанр, год, комментарий, обложка, программа кодирования и дата создания.' },
  { id: 'ape', label: 'APE, WavPack', ext: ['ape', 'wv'], support: 'full', note: 'APE-теги (Monkey\'s Audio и WavPack): название, исполнитель, альбом, обложка; ID3-теги по краям файла. Звук не перекодируется.' },
  { id: 'mkv', label: 'MKV, WebM', ext: ['mkv', 'webm', 'mka'], support: 'full', note: 'Теги, название, программы записи, дата создания.' },
  { id: 'generic', label: 'Неизвестные форматы', ext: [], support: 'partial', note: 'Эвристика: встроенные XMP-пакеты, EXIF-блоки и ID3-теги затираются на месте, размер файла не меняется. Отключается в настройках.' },
  { id: 'unsupported', label: '7z, RAR, HEIC, AVIF, WMV, PSD и другие', ext: ['7z', 'rar', 'heic', 'heif', 'avif', 'wmv', 'psd', 'nef', 'dng', 'arw', 'orf', 'rw2', 'pef'], support: 'none', note: 'Не поддерживаются и не изменяются: чтобы не повредить файл, мы его не трогаем.' },
  { id: 'text', label: 'Текстовые файлы', ext: ['txt', 'md', 'json', 'csv', 'html'], support: 'none', note: 'В текстовых файлах метаданных нет — файл не изменяется.' },
];

const SUPPORT_META = {
  full: { label: 'Полная', tone: 'ok' },
  partial: { label: 'Частичная', tone: 'warn' },
  none: { label: 'Не поддерживается', tone: 'muted' },
};

/* ------------------------------------------------------------------ */
/*  DOM                                                               */
/* ------------------------------------------------------------------ */

const el = {};

function cacheDom() {
  el.dropzone = document.getElementById('dropzone');
  el.appCard = document.getElementById('app-card');
  el.fileInput = document.getElementById('file-input');
  el.pickBtn = document.getElementById('pick-btn');
  el.optKeepIcc = document.getElementById('opt-keep-icc');
  el.optScrubUnknown = document.getElementById('opt-scrub-unknown');
  el.btnScan = document.getElementById('btn-scan');
  el.btnCleanDownload = document.getElementById('btn-clean-download');
  el.btnCleanAll = document.getElementById('btn-clean-all');
  el.btnZip = document.getElementById('btn-zip');
  el.btnClear = document.getElementById('btn-clear');
  el.progress = document.getElementById('progress');
  el.progressLabel = document.getElementById('progress-label');
  el.progressCount = document.getElementById('progress-count');
  el.progressBar = document.getElementById('progress-bar');
  el.progressFill = document.getElementById('progress-fill');
  el.notice = document.getElementById('notice');
  el.summary = document.getElementById('summary');
  el.emptyState = document.getElementById('empty-state');
  el.fileList = document.getElementById('file-list');
  el.formatsGrid = document.getElementById('formats-grid');
  el.coreWarning = document.getElementById('core-warning');
}

/* ------------------------------------------------------------------ */
/*  Состояние                                                         */
/* ------------------------------------------------------------------ */

const state = {
  items: new Map(),
  order: [],
  nextId: 1,
  options: { keepIcc: true, scrubUnknown: true },
  activeBatches: 0,
  nameOwners: new Map(), // имя результата в нижнем регистре -> id файла
};

let core = null;
let actionLock = false;
let batchChain = Promise.resolve();
let noticeTimer = null;

/* ------------------------------------------------------------------ */
/*  Мелкие утилиты                                                    */
/* ------------------------------------------------------------------ */

const sizeFormatter = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 1 });

// Даём браузеру перерисовать интерфейс. Таймер, а не requestAnimationFrame:
// в фоновой вкладке rAF не вызывается и обработка бы «замирала».
function nextFrame() {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function h(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = text;
  return node;
}

function extOf(name) {
  const s = String(name || '');
  const dot = s.lastIndexOf('.');
  return dot > 0 ? s.slice(dot + 1).toLowerCase() : '';
}

function plural(n, one, few, many) {
  const mod10 = n % 10;
  const mod100 = n % 100;
  if (mod10 === 1 && mod100 !== 11) return one;
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return few;
  return many;
}

function formatSize(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} Б`;
  const units = ['КБ', 'МБ', 'ГБ', 'ТБ'];
  let value = n / 1024;
  let i = 0;
  while (value >= 1024 && i < units.length - 1) {
    value /= 1024;
    i += 1;
  }
  const rounded = value >= 100 ? Math.round(value) : Math.round(value * 10) / 10;
  return `${sizeFormatter.format(rounded)}\u00A0${units[i]}`;
}

function truncateValue(value) {
  let text;
  if (value === null || value === undefined) {
    text = '';
  } else if (typeof value === 'string') {
    text = value;
  } else if (typeof value === 'object') {
    try {
      text = JSON.stringify(value);
    } catch (err) {
      text = String(value);
    }
  } else {
    text = String(value);
  }
  text = text.replace(/\s+/g, ' ').trim();
  if (!text) return '—';
  return text.length > MAX_VALUE_LENGTH ? `${text.slice(0, MAX_VALUE_LENGTH)}…` : text;
}

function friendlyError(err, prefix) {
  const msg = err && err.message ? String(err.message) : '';
  return msg ? `${prefix}: ${msg}` : `${prefix}. Попробуйте ещё раз.`;
}

function defaultStatusMessage(status) {
  switch (status) {
    case 'cleaned': return 'Метаданные удалены. Файл готов к скачиванию.';
    case 'clean_noop': return 'Метаданных не найдено — файл не изменялся.';
    case 'partial': return 'Часть метаданных удалена, часть осталась.';
    case 'unsupported': return 'Этот формат не поддерживается — файл не изменялся.';
    case 'skipped': return 'Файл пропущен.';
    case 'error': return 'Не удалось очистить файл.';
    default: return '';
  }
}

function resultTone(status) {
  switch (status) {
    case 'cleaned': return 'ok';
    case 'partial':
    case 'skipped': return 'warn';
    case 'clean_noop':
    case 'unsupported': return 'muted';
    case 'error': return 'danger';
    default: return 'neutral';
  }
}

/* ------------------------------------------------------------------ */
/*  Ядро и фоновый воркер                                             */
/* ------------------------------------------------------------------ */

async function loadCore() {
  try {
    const mod = await import(CORE_URL);
    if (!mod || typeof mod.scanFile !== 'function' || typeof mod.cleanFile !== 'function') {
      throw new Error('Модуль обработки не содержит нужных функций');
    }
    core = mod;
  } catch (err) {
    core = null;
    console.warn('[CleanMeta] Не удалось загрузить ядро:', err);
  }
}

const workerState = {
  worker: null,
  initPromise: null,
  ready: false,
  failed: false,
  seq: 0,
  pending: new Map(),
};

function rejectPending(err) {
  for (const entry of workerState.pending.values()) entry.reject(err);
  workerState.pending.clear();
}

function onWorkerCrash() {
  if (workerState.failed) return;
  workerState.failed = true;
  workerState.ready = false;
  if (workerState.worker) {
    try { workerState.worker.terminate(); } catch (err) { /* уже остановлен */ }
    workerState.worker = null;
  }
  rejectPending(new Error('Фоновая обработка прервалась'));
}

function startWorker() {
  if (workerState.initPromise) return workerState.initPromise;

  workerState.initPromise = new Promise((resolve) => {
    if (typeof Worker === 'undefined') {
      workerState.failed = true;
      resolve(false);
      return;
    }

    let worker;
    try {
      worker = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
    } catch (err) {
      console.warn('[CleanMeta] Воркер не создался, работаем в основном потоке:', err);
      workerState.failed = true;
      resolve(false);
      return;
    }

    workerState.worker = worker;
    let settled = false;

    function finish(ok) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (ok) {
        workerState.ready = true;
      } else {
        workerState.failed = true;
        workerState.ready = false;
        if (workerState.worker) {
          try { workerState.worker.terminate(); } catch (err) { /* уже остановлен */ }
          workerState.worker = null;
        }
        rejectPending(new Error('Фоновая обработка недоступна'));
      }
      resolve(ok);
    }

    const timer = setTimeout(() => {
      console.warn('[CleanMeta] Воркер не ответил вовремя — работаем в основном потоке.');
      finish(false);
    }, WORKER_READY_TIMEOUT_MS);

    worker.addEventListener('message', (event) => {
      const data = event.data;
      if (!data || typeof data !== 'object') return;
      if (data.type === 'ready') {
        finish(true);
        return;
      }
      if (data.type === 'init-error') {
        finish(false);
        return;
      }
      const entry = workerState.pending.get(data.id);
      if (!entry) return;
      workerState.pending.delete(data.id);
      if (data.ok) entry.resolve(data.result);
      else entry.reject(new Error(data.error || 'Ошибка обработки файла'));
    });

    worker.addEventListener('error', () => {
      if (!settled) {
        console.warn('[CleanMeta] Воркер не запустился — работаем в основном потоке.');
        finish(false);
      } else {
        onWorkerCrash();
      }
    });

    worker.addEventListener('messageerror', () => {
      if (!settled) finish(false);
      else onWorkerCrash();
    });
  });

  return workerState.initPromise;
}

function workerRequest(type, payload) {
  return new Promise((resolve, reject) => {
    const id = (workerState.seq += 1);
    workerState.pending.set(id, { resolve, reject });
    const transfer = payload && payload.bytes && payload.bytes.buffer ? [payload.bytes.buffer] : [];
    try {
      workerState.worker.postMessage({ id, type, ...payload }, transfer);
    } catch (err) {
      workerState.pending.delete(id);
      reject(err);
    }
  });
}

async function localRequest(type, payload) {
  if (!core) throw new Error('Модуль обработки не загрузился. Обновите страницу.');
  if (type === 'scan') return core.scanFile(payload.bytes, payload.filename);
  if (type === 'clean') return core.cleanFile(payload.bytes, payload.filename, payload.options || {});
  if (type === 'listFormats') return core.listFormats();
  throw new Error('Неизвестная операция');
}

async function callEngine(type, payload) {
  if (!workerState.failed) {
    const ready = await startWorker();
    if (ready) {
      try {
        return await workerRequest(type, payload);
      } catch (err) {
        if (workerState.failed) {
          // Байты уже переданы воркеру и потеряны вместе с ним — просим повторить.
          throw new Error('Фоновая обработка прервалась. Попробуйте ещё раз — файл обработается в основном потоке.');
        }
        throw err;
      }
    }
  }
  return localRequest(type, payload);
}

/* ------------------------------------------------------------------ */
/*  Очередь пакетной обработки и прогресс                             */
/* ------------------------------------------------------------------ */

function showProgress(done, total, label) {
  el.progress.hidden = false;
  const pct = total > 0 ? Math.round((done / total) * 100) : 0;
  el.progressLabel.textContent = label || 'Обработка…';
  el.progressCount.textContent = total > 1 ? `${done} из ${total}` : '';
  el.progressFill.style.width = `${pct}%`;
  el.progressBar.setAttribute('aria-valuenow', String(pct));
  el.progressBar.setAttribute('aria-valuetext', total > 1 ? `${done} из ${total}` : `${pct}%`);
}

function hideProgress() {
  el.progress.hidden = true;
  el.progressFill.style.width = '0%';
  el.progressBar.setAttribute('aria-valuenow', '0');
}

/**
 * Выполняет задачи по одной в общем последовательном конвейере.
 * Возвращает промис, который разрешается после завершения всего пакета.
 */
function runBatch(items, task, label) {
  const list = items.filter(Boolean);
  state.activeBatches += 1;
  updateControls();

  const run = batchChain.then(async () => {
    if (!list.length) return;
    showProgress(0, list.length, label);
    let done = 0;
    for (const item of list) {
      try {
        await task(item);
      } catch (err) {
        console.error('[CleanMeta]', err);
      }
      done += 1;
      showProgress(done, list.length, label);
      await nextFrame();
    }
    hideProgress();
    updateSummary();
  });

  batchChain = run
    .catch((err) => {
      console.error('[CleanMeta]', err);
      hideProgress();
    })
    .then(() => {
      state.activeBatches = Math.max(0, state.activeBatches - 1);
      updateControls();
      updateSummary();
    });

  return batchChain;
}

async function runAction(fn) {
  if (actionLock) return;
  actionLock = true;
  try {
    await fn();
  } catch (err) {
    console.error('[CleanMeta]', err);
    setNotice('Что-то пошло не так. Попробуйте ещё раз.');
  } finally {
    actionLock = false;
  }
}

/* ------------------------------------------------------------------ */
/*  Добавление файлов и проверка                                      */
/* ------------------------------------------------------------------ */

function getItems() {
  return state.order.map((id) => state.items.get(id)).filter(Boolean);
}

function addFiles(fileList) {
  const files = Array.from(fileList || []).filter(
    (f) => f && typeof f.arrayBuffer === 'function'
  );
  if (!files.length) return;

  const created = [];
  for (const file of files) {
    const item = {
      id: state.nextId,
      file,
      name: file.name || 'файл без имени',
      size: typeof file.size === 'number' ? file.size : 0,
      formatLabel: '',
      formatId: '',
      support: '',
      status: 'pending',
      report: null,
      result: null,
      resultOptions: null,
      allocatedName: null,
      error: null,
      message: null,
      expanded: false,
    };
    state.nextId += 1;
    state.items.set(item.id, item);
    state.order.push(item.id);
    created.push(item);
  }

  renderList();
  updateControls();
  runBatch(created, scanItem, 'Проверяем файлы');
}

async function scanItem(item) {
  if (!state.items.has(item.id)) return;
  item.status = 'scanning';
  item.error = null;
  item.message = null;
  rerenderItem(item);
  await nextFrame();

  try {
    const bytes = new Uint8Array(await item.file.arrayBuffer());
    const report = await callEngine('scan', { bytes, filename: item.name });
    if (!state.items.has(item.id)) return;

    item.report = report || null;
    if (report) {
      item.formatLabel = report.formatLabel || item.formatLabel;
      item.formatId = report.formatId || item.formatId;
      item.support = report.support || '';
    }

    if (!report) {
      item.status = 'scan_error';
      item.error = 'Не удалось получить отчёт о файле.';
    } else if (report.error) {
      item.status = 'scan_error';
      item.error = String(report.error);
    } else if (report.support === 'none') {
      item.status = 'unsupported';
      item.message = (Array.isArray(report.notes) && report.notes[0])
        || 'Этот формат не поддерживается — файл не будет изменён.';
    } else if (isProtectedReport(report)) {
      // Например, PDF с паролем: метаданные не читаются, честно показываем это сразу.
      item.status = 'protected';
    } else {
      item.status = 'scanned';
    }
  } catch (err) {
    if (!state.items.has(item.id)) return;
    item.status = 'scan_error';
    item.error = friendlyError(err, 'Не удалось проверить файл');
  }

  rerenderItem(item);
  updateSummary();
}

/* ------------------------------------------------------------------ */
/*  Очистка                                                           */
/* ------------------------------------------------------------------ */

function hasFreshResult(item) {
  if (!item.result || !item.resultOptions) return false;
  return item.resultOptions.keepIcc === state.options.keepIcc
    && item.resultOptions.scrubUnknown === state.options.scrubUnknown;
}

function releaseAllocatedName(item) {
  if (!item.allocatedName) return;
  const key = item.allocatedName.toLowerCase();
  if (state.nameOwners.get(key) === item.id) state.nameOwners.delete(key);
  item.allocatedName = null;
}

function allocateResultName(item, rawName) {
  releaseAllocatedName(item);
  const wanted = String(rawName || 'file_clean');
  const owner = state.nameOwners.get(wanted.toLowerCase());
  let candidate = wanted;

  if (owner !== undefined && owner !== item.id) {
    const dot = wanted.lastIndexOf('.');
    const base = dot > 0 ? wanted.slice(0, dot) : wanted;
    const ext = dot > 0 ? wanted.slice(dot) : '';
    let n = 2;
    do {
      candidate = `${base}_${n}${ext}`;
      n += 1;
    } while (state.nameOwners.has(candidate.toLowerCase()) && state.nameOwners.get(candidate.toLowerCase()) !== item.id);
  }

  state.nameOwners.set(candidate.toLowerCase(), item.id);
  item.allocatedName = candidate;
  return candidate;
}

function fallbackCleanName(name) {
  const s = String(name || 'file');
  const dot = s.lastIndexOf('.');
  if (dot > 0) return `${s.slice(0, dot)}_clean${s.slice(dot)}`;
  return `${s}_clean`;
}

async function cleanItem(item, { force = false } = {}) {
  if (!state.items.has(item.id)) return null;
  if (!force && hasFreshResult(item)) return item.result;

  const options = { ...state.options };
  releaseAllocatedName(item);
  item.result = null;
  item.resultOptions = null;
  item.status = 'cleaning';
  item.error = null;
  item.message = null;
  rerenderItem(item);
  await nextFrame();

  try {
    const bytes = new Uint8Array(await item.file.arrayBuffer());
    const res = await callEngine('clean', { bytes, filename: item.name, options });
    if (!state.items.has(item.id)) return null;
    if (!res || typeof res !== 'object') throw new Error('Пустой ответ модуля обработки');

    const status = res.status || 'error';
    const result = {
      bytes: res.bytes || null,
      filename: res.filename || fallbackCleanName(item.name),
      status,
      message: res.message || '',
      reportBefore: res.reportBefore || item.report || null,
      reportAfter: res.reportAfter || null,
      options,
    };

    if (result.bytes) {
      result.filename = allocateResultName(item, result.filename);
    }

    item.result = result;
    item.resultOptions = options;
    item.status = status;
    if (result.reportBefore) {
      item.report = item.report || result.reportBefore;
      item.formatLabel = result.reportBefore.formatLabel || item.formatLabel;
      item.formatId = result.reportBefore.formatId || item.formatId;
    }

    if (status === 'error') {
      item.error = result.message || 'Не удалось очистить файл.';
      item.message = null;
    } else {
      item.message = result.message || defaultStatusMessage(status);
    }
  } catch (err) {
    if (!state.items.has(item.id)) return null;
    releaseAllocatedName(item);
    item.result = null;
    item.resultOptions = null;
    item.status = 'error';
    item.error = friendlyError(err, 'Не удалось очистить файл');
    item.message = null;
  }

  rerenderItem(item);
  updateSummary();
  return item.result;
}

/* ------------------------------------------------------------------ */
/*  Скачивание                                                        */
/* ------------------------------------------------------------------ */

const MIME_BY_EXT = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif',
  tif: 'image/tiff', tiff: 'image/tiff', svg: 'image/svg+xml',
  pdf: 'application/pdf', zip: 'application/zip',
  mp3: 'audio/mpeg', flac: 'audio/flac', ogg: 'audio/ogg', opus: 'audio/ogg', wav: 'audio/wav',
  aiff: 'audio/aiff', aif: 'audio/aiff', m4a: 'audio/mp4',
  mp4: 'video/mp4', m4v: 'video/mp4', mov: 'video/quicktime', mkv: 'video/x-matroska', webm: 'video/webm',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  odt: 'application/vnd.oasis.opendocument.text',
  ods: 'application/vnd.oasis.opendocument.spreadsheet',
  odp: 'application/vnd.oasis.opendocument.presentation',
};

function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.rel = 'noopener';
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}

function downloadBytes(bytes, filename, item) {
  const mime = (item && item.file && item.file.type) || MIME_BY_EXT[extOf(filename)] || 'application/octet-stream';
  downloadBlob(new Blob([bytes], { type: mime }), filename);
}

function zipName() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `cleanmeta_${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}.zip`;
}

/* ------------------------------------------------------------------ */
/*  Действия                                                          */
/* ------------------------------------------------------------------ */

function nothingToDownloadMessage(items) {
  const statuses = items.map((i) => i.status);
  const hasNoop = statuses.includes('clean_noop');
  const hasUnsupported = statuses.some((s) => s === 'unsupported' || s === 'skipped' || s === 'protected');
  const hasError = statuses.some((s) => s === 'error' || s === 'scan_error');
  if (hasNoop && !hasUnsupported && !hasError) {
    return 'Скачивать нечего: метаданных в файлах не найдено, файлы не изменялись.';
  }
  return 'Скачивать нечего: ни один файл не удалось очистить. Причина указана в карточке файла.';
}

function actionScanAll() {
  const items = getItems();
  if (!items.length) return Promise.resolve();
  clearNotice();
  return runBatch(items, scanItem, 'Проверяем файлы');
}

async function actionCleanAll(download) {
  const items = getItems();
  if (!items.length) return;
  clearNotice();

  const targets = items.filter((item) => !hasFreshResult(item));
  if (targets.length) {
    await runBatch(targets, (item) => cleanItem(item, { force: false }), 'Очищаем файлы');
  } else if (!download) {
    setNotice('Все файлы уже очищены с текущими настройками.');
    return;
  }

  const ready = items.filter((item) => hasFreshResult(item) && item.result && item.result.bytes);

  if (download) {
    if (!ready.length) {
      setNotice(nothingToDownloadMessage(items));
      return;
    }
    for (const item of ready) {
      downloadBytes(item.result.bytes, item.result.filename, item);
      await sleep(220);
    }
    setNotice(
      ready.length === 1
        ? `Файл «${ready[0].result.filename}» скачан. Оригинал не изменялся.`
        : `Скачиваем файлов: ${ready.length}. Если браузер спросит разрешение на несколько загрузок — разрешите.`
    );
  }
}

async function actionZip() {
  const items = getItems();
  if (!items.length) return;
  clearNotice();

  const targets = items.filter((item) => !hasFreshResult(item));
  if (targets.length) {
    await runBatch(targets, (item) => cleanItem(item, { force: false }), 'Очищаем файлы');
  }

  const ready = items.filter((item) => hasFreshResult(item) && item.result && item.result.bytes);
  if (!ready.length) {
    setNotice(nothingToDownloadMessage(items));
    return;
  }

  const JSZip = globalThis.JSZip;
  if (!JSZip) {
    setNotice('Не удалось собрать ZIP-архив: библиотека JSZip не загрузилась.');
    return;
  }

  try {
    setNotice('Собираем ZIP-архив…');
    const zip = new JSZip();
    for (const item of ready) zip.file(item.result.filename, item.result.bytes);
    // STORE — без пересжатия: быстро и без потерь для уже сжатых файлов.
    const blob = await zip.generateAsync({ type: 'blob', compression: 'STORE' });
    downloadBlob(blob, zipName());
    setNotice(`Архив скачан: ${ready.length} ${plural(ready.length, 'файл', 'файла', 'файлов')}. Сборка без пересжатия — быстро и без потерь.`);
  } catch (err) {
    console.error('[CleanMeta]', err);
    setNotice('Не удалось собрать ZIP-архив. Попробуйте скачать файлы по одному.');
  }
}

function actionClearList() {
  if (!state.order.length) return;
  for (const id of state.order) {
    const item = state.items.get(id);
    if (item) releaseAllocatedName(item);
  }
  state.items.clear();
  state.order = [];
  state.nameOwners.clear();
  el.fileList.textContent = '';
  clearNotice();
  hideProgress();
  updateSummary();
  updateControls();
  el.pickBtn.focus();
}

function removeItem(item) {
  if (!state.items.has(item.id)) return;
  releaseAllocatedName(item);
  state.items.delete(item.id);
  state.order = state.order.filter((id) => id !== item.id);
  const li = el.fileList.querySelector(`li[data-id="${item.id}"]`);
  if (li) li.remove();
  clearNotice();
  updateSummary();
  updateControls();
  el.pickBtn.focus();
}

async function actionCleanOne(item) {
  clearNotice();
  await runBatch([item], (it) => cleanItem(it, { force: true }), 'Очищаем файл');
}

async function actionDownloadItem(item) {
  if (!state.items.has(item.id)) return;
  clearNotice();

  if (!hasFreshResult(item)) {
    await runBatch([item], (it) => cleanItem(it, { force: false }), 'Очищаем файл');
  }

  if (!state.items.has(item.id)) return;
  if (!hasFreshResult(item) || !item.result) return; // ошибка уже показана в карточке
  if (!item.result.bytes) {
    setNotice(item.result.message || defaultStatusMessage(item.result.status) || 'Скачивать нечего: файл не изменялся.');
    return;
  }

  downloadBytes(item.result.bytes, item.result.filename, item);
  setNotice(`Файл «${item.result.filename}» скачан. Оригинал не изменялся.`);
}

/* ------------------------------------------------------------------ */
/*  Отрисовка: статусы и карточки файлов                              */
/* ------------------------------------------------------------------ */

/**
 * Отчёт о файле, который не читается без пароля (например, зашифрованный PDF):
 * ядро кладёт пояснение в notes, а полей не показывает.
 */
function isProtectedReport(report) {
  return Boolean(report && !report.error && Array.isArray(report.notes)
    && report.notes.some((n) => /парол/i.test(String(n))));
}

function statusLabel(item) {
  switch (item.status) {
    case 'pending': return 'В очереди';
    case 'scanning': return 'Проверяем…';
    case 'protected': return 'Защищён паролем';
    case 'scanned': {
      if (isProtectedReport(item.report)) return 'Защищён паролем';
      const n = item.report && Array.isArray(item.report.fields) ? item.report.fields.length : 0;
      return n > 0 ? `Найдено полей: ${n}` : 'Чисто';
    }
    case 'scan_error': return 'Ошибка проверки';
    case 'unsupported': return 'Не поддерживается';
    case 'cleaning': return 'Очищаем…';
    default: return BASE_STATUS_LABELS[item.status] || item.status || '';
  }
}

function statusTone(item) {
  switch (item.status) {
    case 'scanned': {
      const n = item.report && Array.isArray(item.report.fields) ? item.report.fields.length : 0;
      return n > 0 ? 'info' : 'ok';
    }
    case 'cleaned': return 'ok';
    case 'protected':
    case 'partial':
    case 'skipped': return 'warn';
    case 'clean_noop':
    case 'unsupported': return 'muted';
    case 'scan_error':
    case 'error': return 'danger';
    case 'scanning':
    case 'cleaning': return 'busy';
    default: return 'neutral';
  }
}

const IMAGE_IDS = new Set(['jpeg', 'jpg', 'png', 'webp', 'gif', 'tiff', 'tif', 'bmp', 'svg']);
const AUDIO_IDS = new Set(['mp3', 'flac', 'ogg', 'opus', 'wav', 'aiff', 'aif', 'm4a', 'wma']);
const VIDEO_IDS = new Set(['mp4', 'm4v', 'mov', 'mkv', 'webm', '3gp', 'avi']);
const IMAGE_EXT = new Set(['jpg', 'jpeg', 'png', 'webp', 'gif', 'tif', 'tiff', 'bmp', 'svg', 'heic', 'heif', 'avif']);
const AUDIO_EXT = new Set(['mp3', 'flac', 'ogg', 'oga', 'opus', 'wav', 'aiff', 'aif', 'm4a', 'wma']);
const VIDEO_EXT = new Set(['mp4', 'm4v', 'mov', 'mkv', 'webm', '3gp', 'avi']);
const DOC_EXT = new Set(['pdf', 'docx', 'xlsx', 'pptx', 'dotx', 'xltx', 'potx', 'odt', 'ods', 'odp', 'doc', 'xls', 'ppt', 'rtf']);
const ARCHIVE_EXT = new Set(['zip', '7z', 'rar', 'tar', 'gz']);
const TEXT_EXT = new Set(['txt', 'md', 'json', 'csv', 'html', 'htm', 'xml', 'js', 'css', 'log']);

function iconFor(item) {
  const id = String(item.formatId || '').toLowerCase();
  const ext = extOf(item.name);
  if (id === 'svg' || IMAGE_IDS.has(id) || IMAGE_EXT.has(ext)) return '🖼️';
  if (AUDIO_IDS.has(id) || AUDIO_EXT.has(ext)) return '🎵';
  if (VIDEO_IDS.has(id) || VIDEO_EXT.has(ext)) return '🎬';
  if (id === 'pdf' || ext === 'pdf') return '📄';
  if (DOC_EXT.has(ext) || id === 'ooxml' || id === 'odf') return '📝';
  if (id === 'zip' || ARCHIVE_EXT.has(ext)) return '🗜️';
  if (TEXT_EXT.has(ext) || id === 'text') return '📃';
  return '📎';
}

function fieldsMetaText(item) {
  const report = item.report;
  if (!report || report.error) return '';
  if (report.support === 'none') return 'формат не поддерживается';
  if (item.status === 'protected' || isProtectedReport(report)) return 'защищён паролем — пропуск';
  const n = Array.isArray(report.fields) ? report.fields.length : 0;
  return n > 0 ? `найдено полей: ${n}` : 'полей не найдено';
}

function createChevron() {
  const span = document.createElement('span');
  span.className = 'chevron';
  span.setAttribute('aria-hidden', 'true');
  // Статичная разметка, пользовательских данных здесь нет.
  span.innerHTML = '<svg viewBox="0 0 20 20" width="18" height="18" focusable="false"><path d="M5 7.5l5 5 5-5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  return span;
}

function makeButton(text, className, action) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = className;
  btn.dataset.action = action;
  btn.textContent = text;
  return btn;
}

function buildFieldsBlock(fields, titlePrefix, emptyText) {
  const block = h('div', 'fields-block');
  const list = Array.isArray(fields) ? fields : [];

  if (!list.length) {
    if (emptyText) block.appendChild(h('p', 'fields-empty', emptyText));
    return block;
  }

  block.appendChild(h('p', 'fields-title', `${titlePrefix}: ${list.length}`));
  const ul = h('ul', 'fields-list');
  for (const field of list) {
    const f = field && typeof field === 'object' ? field : {};
    const risk = f.risk === 'high' || f.risk === 'medium' ? f.risk : 'low';
    const li = h('li', `field field-${risk}`);
    li.appendChild(h('span', 'field-name', String(f.name || 'Поле')));
    li.appendChild(h('span', `field-risk risk-${risk}`, RISK_LABELS[risk]));
    li.appendChild(h('span', 'field-value', truncateValue(f.value)));
    ul.appendChild(li);
  }
  block.appendChild(ul);
  return block;
}

function buildDetails(item) {
  const frag = document.createDocumentFragment();

  if (item.error) {
    frag.appendChild(h('p', 'item-message item-message--error', item.error));
  }

  const report = item.report;
  if (report && !report.error) {
    if (report.support === 'none') {
      const text = (Array.isArray(report.notes) && report.notes.length)
        ? report.notes.join(' ')
        : 'Этот формат не поддерживается — файл не будет изменён.';
      frag.appendChild(h('p', 'item-message', text));
    } else {
      frag.appendChild(buildFieldsBlock(
        report.fields,
        'Найдено полей',
        'Метаданные не найдены — файл уже чистый.'
      ));
      if (Array.isArray(report.notes) && report.notes.length) {
        const notes = h('ul', 'item-notes');
        for (const note of report.notes) notes.appendChild(h('li', null, String(note)));
        frag.appendChild(notes);
      }
    }
  }

  if (item.status === 'pending' || item.status === 'scanning' || item.status === 'cleaning') {
    frag.appendChild(h(
      'p',
      'item-message',
      item.status === 'cleaning' ? 'Удаляем метаданные…' : 'Проверяем файл…'
    ));
  }

  if (item.result) {
    const res = item.result;
    const box = h('div', 'result-box');

    const head = h('p', 'result-head');
    head.appendChild(h('span', `status-badge status-${resultTone(res.status)}`, BASE_STATUS_LABELS[res.status] || res.status));
    head.appendChild(h('span', 'result-msg', res.message || defaultStatusMessage(res.status)));
    box.appendChild(head);

    if (res.reportAfter && !res.reportAfter.error && res.reportAfter.support !== 'none') {
      const beforeCount = res.reportBefore && Array.isArray(res.reportBefore.fields)
        ? res.reportBefore.fields.length
        : null;
      const afterFields = Array.isArray(res.reportAfter.fields) ? res.reportAfter.fields : [];
      const stats = beforeCount !== null
        ? `Полей до очистки: ${beforeCount}, после: ${afterFields.length}.`
        : `Полей после очистки: ${afterFields.length}.`;
      box.appendChild(h('p', 'result-stats', stats));
      if (afterFields.length) {
        box.appendChild(buildFieldsBlock(afterFields, 'Осталось полей', ''));
      }
    }

    if (res.bytes) {
      box.appendChild(h('p', 'result-file', `Имя очищенного файла: ${res.filename}`));
      box.appendChild(h('p', 'result-size', `Размер: ${formatSize(res.bytes.byteLength || res.bytes.length)}`));
    }

    frag.appendChild(box);
  } else if (item.message && !item.error) {
    frag.appendChild(h('p', 'item-message', item.message));
  }

  const actions = h('div', 'file-actions');
  const downloadBtn = makeButton('Скачать', 'btn btn-primary btn-sm', 'download');
  downloadBtn.title = 'Очистить и скачать файл';
  const cleanBtn = makeButton('Очистить', 'btn btn-secondary btn-sm', 'clean');
  cleanBtn.title = 'Удалить метаданные без скачивания';
  const removeBtn = makeButton('Убрать из списка', 'btn btn-ghost btn-sm', 'remove');
  actions.append(downloadBtn, cleanBtn, removeBtn);
  frag.appendChild(actions);

  return frag;
}

function buildItemEl(item) {
  const li = document.createElement('li');
  li.className = `file-item${item.expanded ? ' is-expanded' : ''}`;
  li.dataset.id = String(item.id);
  li.dataset.status = item.status;

  const detailsId = `file-details-${item.id}`;

  const toggle = document.createElement('button');
  toggle.type = 'button';
  toggle.className = 'file-toggle';
  toggle.dataset.action = 'toggle';
  toggle.setAttribute('aria-expanded', item.expanded ? 'true' : 'false');
  toggle.setAttribute('aria-controls', detailsId);

  const icon = h('span', 'file-icon', iconFor(item));
  icon.setAttribute('aria-hidden', 'true');

  const main = h('span', 'file-main');
  const name = h('span', 'file-name', item.name);
  name.title = item.name;
  const meta = h('span', 'file-meta');
  if (item.formatLabel) meta.appendChild(h('span', 'badge badge-format', item.formatLabel));
  meta.appendChild(h('span', 'file-size', formatSize(item.size)));
  const fieldsText = fieldsMetaText(item);
  if (fieldsText) meta.appendChild(h('span', 'file-fields', fieldsText));
  main.append(name, meta);

  const tone = statusTone(item);
  const status = h('span', `status-badge status-${tone}`, statusLabel(item));

  toggle.append(icon, main, status, createChevron());

  const details = h('div', 'file-details');
  details.id = detailsId;
  details.hidden = !item.expanded;
  if (item.expanded) details.appendChild(buildDetails(item));

  li.append(toggle, details);
  return li;
}

function updateEmptyState() {
  const empty = state.order.length === 0;
  el.emptyState.hidden = !empty;
  el.fileList.hidden = empty;
}

function renderList() {
  el.fileList.textContent = '';
  for (const id of state.order) {
    const item = state.items.get(id);
    if (item) el.fileList.appendChild(buildItemEl(item));
  }
  updateEmptyState();
}

function rerenderItem(item, focusSelector) {
  if (!state.items.has(item.id)) return;
  const selector = `li[data-id="${item.id}"]`;
  const old = el.fileList.querySelector(selector);

  let restore = focusSelector || null;
  if (!restore && old) {
    const active = document.activeElement;
    if (active && old.contains(active)) {
      const actionEl = active.closest('[data-action]');
      if (actionEl) restore = `[data-action="${actionEl.dataset.action}"]`;
    }
  }

  const fresh = buildItemEl(item);
  if (old) old.replaceWith(fresh);
  else el.fileList.appendChild(fresh);

  if (restore) {
    const target = fresh.querySelector(restore);
    if (target && !target.disabled) target.focus();
  }
  updateEmptyState();
}

/* ------------------------------------------------------------------ */
/*  Сводка, уведомления, кнопки                                       */
/* ------------------------------------------------------------------ */

function updateSummary() {
  const items = getItems();
  if (!items.length) {
    el.summary.hidden = true;
    el.summary.textContent = '';
    return;
  }

  const counts = {
    cleaned: 0, partial: 0, noop: 0, unsupported: 0, skipped: 0, errors: 0, working: 0,
  };
  for (const item of items) {
    switch (item.status) {
      case 'cleaned': counts.cleaned += 1; break;
      case 'partial': counts.partial += 1; break;
      case 'clean_noop': counts.noop += 1; break;
      case 'unsupported': counts.unsupported += 1; break;
      case 'protected':
      case 'skipped': counts.skipped += 1; break;
      case 'error':
      case 'scan_error': counts.errors += 1; break;
      default: counts.working += 1; break;
    }
  }

  const total = items.length;
  const processed = counts.cleaned + counts.partial + counts.noop + counts.unsupported + counts.skipped + counts.errors;
  el.summary.hidden = false;

  if (processed === 0) {
    el.summary.textContent = `Файлов в списке: ${total}. Проверяем метаданные…`;
    return;
  }

  const parts = [];
  const cleanedCount = counts.cleaned + counts.partial;
  if (cleanedCount) parts.push(`очищено ${cleanedCount}`);
  if (counts.noop) parts.push(`без изменений ${counts.noop}`);
  if (counts.unsupported) parts.push(`не поддерживается ${counts.unsupported}`);
  if (counts.skipped) parts.push(`пропущено ${counts.skipped}`);
  if (counts.errors) parts.push(`ошибок ${counts.errors}`);

  let text = `Обработано ${processed} из ${total} ${plural(total, 'файла', 'файлов', 'файлов')}`;
  if (parts.length) text += `: ${parts.join(', ')}`;
  if (counts.working) text += `. В работе: ${counts.working}`;
  el.summary.textContent = `${text}.`;
}

function setNotice(text) {
  if (noticeTimer) clearTimeout(noticeTimer);
  el.notice.textContent = text || '';
  el.notice.hidden = !text;
  if (text) {
    noticeTimer = setTimeout(() => {
      el.notice.hidden = true;
    }, 10000);
  }
}

function clearNotice() {
  if (noticeTimer) {
    clearTimeout(noticeTimer);
    noticeTimer = null;
  }
  el.notice.textContent = '';
  el.notice.hidden = true;
}

function updateControls() {
  const hasItems = state.order.length > 0;
  const busy = state.activeBatches > 0;
  const disable = !hasItems || busy;

  el.btnScan.disabled = disable;
  el.btnCleanDownload.disabled = disable;
  el.btnCleanAll.disabled = disable;
  el.btnZip.disabled = disable;
  el.btnClear.disabled = disable;
  el.fileList.setAttribute('aria-busy', busy ? 'true' : 'false');
  updateEmptyState();
}

/* ------------------------------------------------------------------ */
/*  Настройки                                                         */
/* ------------------------------------------------------------------ */

function readOptionsFromInputs() {
  state.options.keepIcc = el.optKeepIcc.checked;
  state.options.scrubUnknown = el.optScrubUnknown.checked;
}

function onOptionsChange() {
  readOptionsFromInputs();
  let changed = false;

  for (const item of state.items.values()) {
    if (!item.result || hasFreshResult(item)) continue;

    releaseAllocatedName(item);
    item.result = null;
    item.resultOptions = null;
    item.message = null;
    item.error = null;
    if (item.report && !item.report.error) {
      item.status = item.report.support === 'none' ? 'unsupported' : 'scanned';
    } else if (item.status !== 'pending' && item.status !== 'scanning') {
      item.status = 'scan_error';
    }
    rerenderItem(item);
    changed = true;
  }

  if (changed) {
    setNotice('Настройки изменились — очистите файлы заново.');
    updateSummary();
  }
}

/* ------------------------------------------------------------------ */
/*  Раздел «Поддерживаемые форматы»                                   */
/* ------------------------------------------------------------------ */

function normalizeFormat(raw) {
  const f = raw && typeof raw === 'object' ? raw : {};
  const support = f.support === 'full' || f.support === 'partial' || f.support === 'none' ? f.support : 'none';
  return {
    label: String(f.label || f.id || 'Формат'),
    ext: Array.isArray(f.ext) ? f.ext.map((x) => String(x).replace(/^\./, '')) : [],
    support,
    note: String(f.note || ''),
  };
}

function renderFormats() {
  let formats = null;
  try {
    if (core && typeof core.listFormats === 'function') {
      const fromCore = core.listFormats();
      if (Array.isArray(fromCore) && fromCore.length) formats = fromCore;
    }
  } catch (err) {
    console.warn('[CleanMeta] listFormats не сработал, показываем резервный список:', err);
  }

  const list = (formats || FALLBACK_FORMATS).map(normalizeFormat);
  el.formatsGrid.textContent = '';

  for (const format of list) {
    const support = SUPPORT_META[format.support] || SUPPORT_META.none;
    const card = h('article', `format-card format-card--${format.support}`);

    const head = h('div', 'format-head');
    head.appendChild(h('h3', 'format-name', format.label));
    head.appendChild(h('span', `status-badge status-${support.tone}`, support.label));
    card.appendChild(head);

    if (format.ext.length) {
      card.appendChild(h('p', 'format-ext', format.ext.map((e) => `.${e}`).join(' ')));
    }
    if (format.note) {
      card.appendChild(h('p', 'format-note', format.note));
    }
    el.formatsGrid.appendChild(card);
  }
}

/* ------------------------------------------------------------------ */
/*  События                                                           */
/* ------------------------------------------------------------------ */

function isFileDrag(event) {
  const dt = event.dataTransfer;
  if (!dt) return false;
  if (dt.types) {
    for (const type of dt.types) {
      if (type === 'Files') return true;
    }
  }
  return false;
}

function bindEvents() {
  // Выбор файлов
  el.pickBtn.addEventListener('click', (event) => {
    event.stopPropagation();
    el.fileInput.click();
  });

  el.dropzone.addEventListener('click', (event) => {
    if (event.target.closest('button')) return;
    el.fileInput.click();
  });

  el.fileInput.addEventListener('change', () => {
    if (el.fileInput.files && el.fileInput.files.length) {
      addFiles(el.fileInput.files);
    }
    el.fileInput.value = '';
  });

  // Drag & drop по всей карточке приложения
  let dragDepth = 0;
  el.appCard.addEventListener('dragenter', (event) => {
    if (!isFileDrag(event)) return;
    event.preventDefault();
    dragDepth += 1;
    el.dropzone.classList.add('is-dragover');
  });
  el.appCard.addEventListener('dragover', (event) => {
    if (!isFileDrag(event)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'copy';
  });
  el.appCard.addEventListener('dragleave', (event) => {
    if (!isFileDrag(event)) return;
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) el.dropzone.classList.remove('is-dragover');
  });
  el.appCard.addEventListener('drop', (event) => {
    if (!isFileDrag(event)) return;
    event.preventDefault();
    dragDepth = 0;
    el.dropzone.classList.remove('is-dragover');
    if (event.dataTransfer && event.dataTransfer.files && event.dataTransfer.files.length) {
      addFiles(event.dataTransfer.files);
    }
  });

  // Чтобы браузер не открывал файл, брошенный мимо зоны
  window.addEventListener('dragover', (event) => {
    if (isFileDrag(event)) event.preventDefault();
  });
  window.addEventListener('drop', (event) => {
    if (isFileDrag(event)) event.preventDefault();
  });

  // Вставка из буфера
  document.addEventListener('paste', (event) => {
    const files = event.clipboardData && event.clipboardData.files;
    if (files && files.length) {
      event.preventDefault();
      addFiles(files);
    }
  });

  // Опции
  el.optKeepIcc.addEventListener('change', onOptionsChange);
  el.optScrubUnknown.addEventListener('change', onOptionsChange);

  // Кнопки панели
  el.btnScan.addEventListener('click', () => runAction(actionScanAll));
  el.btnCleanDownload.addEventListener('click', () => runAction(() => actionCleanAll(true)));
  el.btnCleanAll.addEventListener('click', () => runAction(() => actionCleanAll(false)));
  el.btnZip.addEventListener('click', () => runAction(actionZip));
  el.btnClear.addEventListener('click', () => runAction(actionClearList));

  // Делегирование действий в списке файлов
  el.fileList.addEventListener('click', (event) => {
    const btn = event.target.closest('button[data-action]');
    if (!btn) return;
    const li = btn.closest('li[data-id]');
    if (!li) return;
    const item = state.items.get(Number(li.dataset.id));
    if (!item) return;

    switch (btn.dataset.action) {
      case 'toggle':
        item.expanded = !item.expanded;
        rerenderItem(item, '[data-action="toggle"]');
        break;
      case 'clean':
        runAction(() => actionCleanOne(item));
        break;
      case 'download':
        runAction(() => actionDownloadItem(item));
        break;
      case 'remove':
        if (state.activeBatches === 0) removeItem(item);
        break;
      default:
        break;
    }
  });
}

/* ------------------------------------------------------------------ */
/*  Старт                                                             */
/* ------------------------------------------------------------------ */

function init() {
  cacheDom();
  readOptionsFromInputs();
  bindEvents();
  updateControls();
  updateSummary();
  renderFormats(); // сначала резервный список, затем обновим из ядра

  startWorker();
  loadCore().then(() => {
    if (core) {
      renderFormats();
    } else {
      el.coreWarning.hidden = false;
    }
  });
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', init);
} else {
  init();
}
