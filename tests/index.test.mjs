/**
 * Тесты публичного API ядра (`src/index.js`) на готовых фикстурах из `tests/fixtures/`.
 *
 * Фикстуры только читаются; результаты очистки держатся в памяти — временные
 * файлы не создаются. Формат каждого теста — атомарная проверка контракта
 * из `docs/TZ.md` §4, большие группы статусов идут параметризованным циклом.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  listFormats,
  detectFormat,
  scanFile,
  cleanFile,
  cleanFileName,
  uniqueName,
} from '../src/index.js';

// ---------------------------------------------------------------------------
// Вспомогательные функции
// ---------------------------------------------------------------------------

const FIXTURES = new Map();

/** Содержимое фикстуры (свежая копия Uint8Array при каждом вызове). */
function fixture(name) {
  if (!FIXTURES.has(name)) {
    FIXTURES.set(name, fs.readFileSync(fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url))));
  }
  return new Uint8Array(FIXTURES.get(name));
}

/** Есть ли подстрока (latin1) в байтах результата. */
function containsText(bytes, text) {
  return Buffer.from(bytes).includes(Buffer.from(text, 'latin1'));
}

/**
 * Отбрасывает произвольные байты входа: проверка неизменности переданного массива.
 * (Возвращается копия для сравнения через assert.deepEqual.)
 */
function snapshot(bytes) {
  return Uint8Array.from(bytes);
}

// --- Минимальный синтетический WMA/ASF (только заголовок + Content Description) ---

const ASF_GUID = {
  header: '3026b2758e66cf11a6d900aa0062ce6c',
  fileProperties: 'a1dcab8c47a9cf118ee400c00c205365',
  contentDescription: '3326b2758e66cf11a6d900aa0062ce6c',
  data: '3626b2758e66cf11a6d900aa0062ce6c',
};

function u16(v) {
  const b = Buffer.alloc(2);
  b.writeUInt16LE(v, 0);
  return b;
}

function u32(v) {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(v >>> 0, 0);
  return b;
}

function u64(v) {
  const b = Buffer.alloc(8);
  b.writeUInt32LE(v % 0x100000000, 0);
  b.writeUInt32LE(Math.floor(v / 0x100000000), 4);
  return b;
}

/** Объект ASF: GUID(16) + размер(8) + данные. */
function asfObject(guidHex, payload) {
  return Buffer.concat([Buffer.from(guidHex, 'hex'), u64(24 + payload.length), payload]);
}

/**
 * WMA-подобный файл с Content Description (Название + Автор), собирается в памяти.
 * `track.wma` в фикстурах нет, поэтому ASF-путь публичного API проверяется на синтетике.
 * @param {{title?:string, author?:string}} [meta]
 * @returns {Uint8Array}
 */
function makeWma({ title = 'Test Title', author = 'Test Author' } = {}) {
  const strings = [title, author, '', '', ''].map((s) => (s ? Buffer.from(s, 'utf16le') : Buffer.alloc(0)));
  const contentDescription = asfObject(
    ASF_GUID.contentDescription,
    Buffer.concat([...strings.map((s) => u16(s.length)), ...strings]),
  );
  const fileProperties = asfObject(
    ASF_GUID.fileProperties,
    Buffer.concat([
      Buffer.alloc(16), // File ID
      u64(0), // File Size — заполняется ниже
      u64(0), // Creation Date
      u64(0), // Data Packets Count
      u64(0), // Play Duration
      u64(0), // Send Duration
      u64(0), // Preroll
      u32(2), u32(0), u32(0), u32(0), // Flags, Min/Max packet size, Max bitrate
    ]),
  );
  const headerSize = 30 + fileProperties.length + contentDescription.length;
  const header = Buffer.concat([
    Buffer.from(ASF_GUID.header, 'hex'),
    u64(headerSize),
    u32(2),
    Buffer.from([1, 2]),
  ]);
  const data = asfObject(ASF_GUID.data, Buffer.concat([Buffer.alloc(16), u64(0), u16(0x0101)]));
  const total = headerSize + data.length;
  const head = Buffer.concat([header, fileProperties]);
  head.writeUInt32LE(total % 0x100000000, 30 + 40);
  head.writeUInt32LE(Math.floor(total / 0x100000000), 30 + 44);
  return new Uint8Array(Buffer.concat([head, contentDescription, data]));
}

// ---------------------------------------------------------------------------
// Группы фикстур по ожидаемому статусу cleanFile({keepIcc:true, scrubUnknown:true})
// ---------------------------------------------------------------------------

const CLEANED_IMAGES = ['photo.jpg', 'photo.png', 'photo.webp', 'photo.gif'];
const CLEANED_TIFF = ['photo.tif', 'bigendian.tif', 'multi.tif', 'thumb.tif'];
const CLEANED_OFFICE = ['doc.pdf', 'doc.docx', 'doc_tracked.docx', 'book.xlsx', 'slides.pptx', 'doc.odt'];
const CLEANED_OTHER = ['icon.svg', 'archive.zip'];
const CLEANED_AUDIO = ['tags.mp3', 'tags.flac', 'tags.ogg', 'tags.opus', 'tags.m4a', 'tags.wav', 'tags.aiff'];
const CLEANED_VIDEO = ['tags.mp4', 'tags.mov', 'tags.mkv', 'tags.webm'];
// В этих «чистых» файлах есть служебные теги ffmpeg (Lavf/ISFT) — поэтому это cleaned, а не clean_noop
const CLEANED_FF = ['clean.flac', 'clean.ogg', 'clean.opus', 'clean.wav', 'clean.mkv', 'clean.webm', 'clean.mp4', 'clean.m4a'];
const CLEANED_UNKNOWN = ['unknown.bin', 'unknown_id3.bin'];

const NOOP_FILES = [
  'clean.jpg', 'clean.png', 'clean.webp', 'clean.gif', 'clean.tif', 'clean.mp3', 'clean.aiff', 'clean.svg',
  'icc_only.jpg', 'icc_only.png', 'icc_only.webp', 'icc_only.tif',
  'unknown_clean.bin', 'garbage.bin',
];

const UNSUPPORTED_FILES = [
  'notes.txt', 'data.json', 'page.html',
  'fake.7z', 'fake.rar', 'fake.heic', 'fake.avif', 'fake.psd', 'fake.exe', 'fake.iso', 'fake.ole.doc',
];

const ERROR_FILES = ['truncated.jpg', 'broken.pdf', 'empty.bin', 'fake.wma'];

const REPORT_KEYS = ['filename', 'size', 'formatId', 'formatLabel', 'family', 'support', 'fields', 'notes', 'error'];
const FIELD_KEYS = ['kind', 'name', 'value', 'risk', 'removable'];
const RESULT_KEYS = ['bytes', 'filename', 'status', 'message', 'reportBefore', 'reportAfter'];
const STATUSES = ['cleaned', 'clean_noop', 'partial', 'unsupported', 'skipped', 'error'];

// ---------------------------------------------------------------------------
// Общие проверки
// ---------------------------------------------------------------------------

/** Форма отчёта `scanFile` (все ключи и типы). */
function assertReportShape(report, label) {
  assert.ok(report && typeof report === 'object', `${label}: отчёт должен быть объектом`);
  assert.deepEqual(Object.keys(report), REPORT_KEYS, `${label}: ключи отчёта`);
  assert.equal(typeof report.filename, 'string', `${label}: filename`);
  assert.equal(typeof report.size, 'number', `${label}: size`);
  assert.ok(Number.isInteger(report.size) && report.size >= 0, `${label}: size — целое >= 0`);
  assert.equal(typeof report.formatId, 'string', `${label}: formatId`);
  assert.ok(report.formatId.length > 0, `${label}: formatId непустой`);
  assert.equal(typeof report.formatLabel, 'string', `${label}: formatLabel`);
  assert.ok(report.formatLabel.length > 0, `${label}: formatLabel непустой`);
  assert.equal(typeof report.family, 'string', `${label}: family`);
  assert.ok(['full', 'partial', 'none'].includes(report.support), `${label}: support`);
  assert.ok(Array.isArray(report.fields), `${label}: fields — массив`);
  assert.ok(Array.isArray(report.notes), `${label}: notes — массив`);
  assert.ok(report.notes.every((n) => typeof n === 'string'), `${label}: notes — строки`);
  assert.ok(report.error === null || typeof report.error === 'string', `${label}: error — строка или null`);
  for (const f of report.fields) assertFieldShape(f, `${label}/${f && f.name}`);
}

/** Форма поля отчёта. */
function assertFieldShape(field, label) {
  assert.deepEqual(Object.keys(field), FIELD_KEYS, `${label}: ключи поля`);
  assert.ok(typeof field.kind === 'string' && field.kind.length > 0, `${label}: kind`);
  assert.ok(typeof field.name === 'string' && field.name.length > 0, `${label}: name`);
  assert.ok(typeof field.value === 'string' && field.value.length > 0, `${label}: value — непустая строка`);
  assert.ok(['high', 'medium', 'low'].includes(field.risk), `${label}: risk`);
  assert.equal(field.removable, true, `${label}: removable всегда true`);
}

/** Проверка результата `cleanFile` для файла, который должен очиститься. */
function assertCleaned(file, options = { keepIcc: true, scrubUnknown: true }) {
  const src = fixture(file);
  const copy = snapshot(src);
  const res = cleanFile(src, file, options);
  assert.deepEqual(Object.keys(res), RESULT_KEYS, `${file}: ключи результата`);
  assert.equal(res.status, 'cleaned', `${file}: статус (${res.message})`);
  assert.ok(res.bytes instanceof Uint8Array, `${file}: bytes — Uint8Array`);
  assert.ok(res.bytes.length > 0, `${file}: bytes непустой`);
  assert.notEqual(res.bytes, src, `${file}: возвращается новый массив`);
  assert.equal(res.filename, cleanFileName(file), `${file}: имя результата`);
  assert.ok(/_clean(\.|$)/.test(res.filename), `${file}: имя содержит _clean`);
  assert.ok(typeof res.message === 'string' && res.message.length > 0, `${file}: message непустое`);
  assert.ok(res.reportBefore, `${file}: reportBefore на месте`);
  assert.ok(res.reportAfter, `${file}: reportAfter на месте`);
  assertReportShape(res.reportBefore, `${file}: reportBefore`);
  assertReportShape(res.reportAfter, `${file}: reportAfter`);
  assert.ok(res.reportBefore.fields.length > 0, `${file}: до очистки поля были`);
  assert.equal(res.reportAfter.fields.length, 0, `${file}: после очистки полей нет`);
  assert.equal(res.reportAfter.error, null, `${file}: reportAfter без ошибки`);
  assert.equal(res.reportAfter.filename, res.filename, `${file}: имя в reportAfter`);
  assert.deepEqual(src, copy, `${file}: исходный массив не мутирован`);
  return res;
}

/** Проверка результата `cleanFile` без полезной нагрузки (noop/unsupported/skipped/error). */
function assertNoBytes(file, expectedStatus, options = { keepIcc: true, scrubUnknown: true }) {
  const src = fixture(file);
  const copy = snapshot(src);
  const res = cleanFile(src, file, options);
  assert.deepEqual(Object.keys(res), RESULT_KEYS, `${file}: ключи результата`);
  assert.equal(res.status, expectedStatus, `${file}: статус (${res.message})`);
  assert.ok(STATUSES.includes(res.status), `${file}: статус из контракта`);
  assert.equal(res.bytes, null, `${file}: bytes должен быть null`);
  assert.equal(res.reportAfter, null, `${file}: reportAfter должен быть null`);
  assert.equal(res.filename, cleanFileName(file), `${file}: имя результата`);
  assert.ok(typeof res.message === 'string' && res.message.length > 0, `${file}: message непустое`);
  assert.ok(res.reportBefore, `${file}: reportBefore на месте`);
  assertReportShape(res.reportBefore, `${file}: reportBefore`);
  assert.deepEqual(src, copy, `${file}: исходный массив не мутирован`);
  return res;
}

// ---------------------------------------------------------------------------
// 1. listFormats
// ---------------------------------------------------------------------------

test('listFormats: массив форматов нужной формы, без внутреннего ключа handler', () => {
  const list = listFormats();
  assert.ok(Array.isArray(list), 'listFormats возвращает массив');
  assert.ok(list.length >= 15, `ожидалось много форматов, получено ${list.length}`);
  for (const f of list) {
    assert.deepEqual(Object.keys(f), ['id', 'label', 'family', 'support', 'ext', 'note'], `ключи формата ${f.id}`);
    assert.ok(typeof f.id === 'string' && f.id.length > 0, 'id');
    assert.ok(typeof f.label === 'string' && f.label.length > 0, `label у ${f.id}`);
    assert.ok(typeof f.family === 'string' && f.family.length > 0, `family у ${f.id}`);
    assert.ok(['full', 'partial', 'none'].includes(f.support), `support у ${f.id}`);
    assert.ok(Array.isArray(f.ext), `ext у ${f.id} — массив`);
    assert.ok(f.ext.every((e) => typeof e === 'string' && e.length > 0 && e === e.toLowerCase()), `ext у ${f.id}`);
    assert.ok(typeof f.note === 'string' && f.note.length > 0, `note у ${f.id}`);
    assert.ok(!('handler' in f), `handler не должен отдаваться наружу (${f.id})`);
  }
});

test('listFormats: id уникальны, ключевые форматы на месте', () => {
  const list = listFormats();
  const ids = list.map((f) => f.id);
  assert.equal(new Set(ids).size, ids.length, 'id должны быть уникальными');
  for (const id of ['jpeg', 'png', 'webp', 'gif', 'tiff', 'pdf', 'ooxml', 'odf', 'svg', 'zip',
    'mp3', 'flac', 'ogg', 'mp4', 'wav', 'aiff', 'wma', 'ape', 'mkv', 'generic', 'unsupported', 'text']) {
    assert.ok(ids.includes(id), `в списке нет формата ${id}`);
  }
});

test('listFormats: wma, ape, mkv — поддерживаемые, generic — частично', () => {
  const byId = new Map(listFormats().map((f) => [f.id, f]));
  const wma = byId.get('wma');
  assert.equal(wma.family, 'audio');
  assert.equal(wma.support, 'full');
  assert.ok(wma.ext.includes('wma'));
  const ape = byId.get('ape');
  assert.equal(ape.family, 'audio');
  assert.equal(ape.support, 'full');
  assert.ok(ape.ext.includes('ape'));
  const mkv = byId.get('mkv');
  assert.equal(mkv.support, 'full');
  assert.ok(mkv.ext.includes('mkv') && mkv.ext.includes('webm'));
  const generic = byId.get('generic');
  assert.equal(generic.support, 'partial');
  assert.deepEqual(generic.ext, []);
  assert.match(generic.note, /эвристик/i);
});

test('listFormats: unsupported и text — support none', () => {
  const byId = new Map(listFormats().map((f) => [f.id, f]));
  for (const id of ['unsupported', 'text']) {
    const f = byId.get(id);
    assert.equal(f.support, 'none', `${id}: support должен быть none`);
    assert.ok(f.label.length > 0 && f.note.length > 0, `${id}: label/note заполнены`);
  }
  assert.equal(byId.get('unsupported').family, 'unsupported');
  assert.equal(byId.get('text').family, 'text');
});

test('listFormats: возвращает копии — правка результата не портит таблицу', () => {
  const first = listFormats();
  const jpeg = first.find((f) => f.id === 'jpeg');
  jpeg.ext.push('zzz');
  jpeg.label = 'Испорчено';
  const second = listFormats();
  const jpeg2 = second.find((f) => f.id === 'jpeg');
  assert.ok(!jpeg2.ext.includes('zzz'), 'ext должен быть копией');
  assert.notEqual(jpeg2.label, 'Испорчено', 'label должен быть передан заново');
});

// ---------------------------------------------------------------------------
// 2. detectFormat (форма и характерные сигнатуры; детали — в detect.test.mjs)
// ---------------------------------------------------------------------------

test('detectFormat: photo.jpg → jpeg (форма ответа)', () => {
  const res = detectFormat(fixture('photo.jpg'), 'photo.jpg');
  assert.deepEqual(Object.keys(res), ['id', 'label', 'family', 'support', 'note']);
  assert.equal(res.id, 'jpeg');
  assert.equal(res.family, 'image');
  assert.equal(res.support, 'full');
  assert.ok(res.label.length > 0 && res.note.length > 0);
});

test('detectFormat: офисные и PDF: doc.docx → ooxml, doc.odt → odf, doc.pdf → pdf, archive.zip → zip', () => {
  assert.equal(detectFormat(fixture('doc.docx'), 'doc.docx').id, 'ooxml');
  assert.equal(detectFormat(fixture('doc.odt'), 'doc.odt').id, 'odf');
  assert.equal(detectFormat(fixture('doc.pdf'), 'doc.pdf').id, 'pdf');
  assert.equal(detectFormat(fixture('archive.zip'), 'archive.zip').id, 'zip');
});

test('detectFormat: медиа: tags.mp3/flac/ogg/mp4/mkv', () => {
  assert.equal(detectFormat(fixture('tags.mp3'), 'tags.mp3').id, 'mp3');
  assert.equal(detectFormat(fixture('tags.flac'), 'tags.flac').id, 'flac');
  assert.equal(detectFormat(fixture('tags.ogg'), 'tags.ogg').id, 'ogg');
  assert.equal(detectFormat(fixture('tags.opus'), 'tags.opus').id, 'ogg');
  assert.equal(detectFormat(fixture('tags.mp4'), 'tags.mp4').id, 'mp4');
  assert.equal(detectFormat(fixture('tags.mkv'), 'tags.mkv').id, 'mkv');
  assert.equal(detectFormat(fixture('tags.webm'), 'tags.webm').id, 'mkv');
});

test('detectFormat: сигнатура ASF → wma, но .wmv → unsupported', () => {
  const asfBytes = fixture('fake.wma');
  const wma = detectFormat(asfBytes, 'track.wma');
  assert.equal(wma.id, 'wma');
  assert.equal(wma.family, 'audio');
  assert.equal(wma.support, 'full');
  assert.match(wma.label, /WMA/i);
  const wmv = detectFormat(asfBytes, 'movie.wmv');
  assert.equal(wmv.id, 'unsupported');
  assert.equal(wmv.support, 'none');
  // синтетический целый WMA тоже определяется как wma
  assert.equal(detectFormat(makeWma(), 'track.wma').id, 'wma');
});

test("detectFormat: 'MAC ' → ape (Monkey's Audio), 'wvpk' → ape (WavPack)", () => {
  const mac = detectFormat(new Uint8Array(Buffer.from('MAC \x96\x0f\x00\x00', 'latin1')), 'track.ape');
  assert.equal(mac.id, 'ape');
  assert.equal(mac.support, 'full');
  assert.match(mac.label, /Monkey/);
  const wv = detectFormat(new Uint8Array(Buffer.from('wvpk\x00\x00\x00\x00', 'latin1')), 'track.wv');
  assert.equal(wv.id, 'ape');
  assert.match(wv.label, /WavPack/);
});

test('detectFormat: неподдерживаемые сигнатуры → unsupported, support:none', () => {
  for (const file of ['fake.7z', 'fake.rar', 'fake.heic', 'fake.avif', 'fake.psd', 'fake.exe', 'fake.iso', 'fake.ole.doc']) {
    const res = detectFormat(fixture(file), file);
    assert.equal(res.id, 'unsupported', `${file}: id`);
    assert.equal(res.support, 'none', `${file}: support`);
    assert.equal(res.family, 'unsupported', `${file}: family`);
    assert.ok(res.note.length > 0, `${file}: note`);
  }
});

test('detectFormat: текстовые файлы → text, support:none', () => {
  for (const file of ['notes.txt', 'data.json', 'page.html']) {
    const res = detectFormat(fixture(file), file);
    assert.equal(res.id, 'text', `${file}: id`);
    assert.equal(res.support, 'none', `${file}: support`);
  }
});

test('detectFormat: пустые байты и невалидный вход — без исключений', () => {
  const empty = detectFormat(new Uint8Array(0), 'x.bin');
  assert.equal(empty.id, 'generic');
  assert.equal(empty.support, 'partial');
  assert.match(empty.note, /пуст/i);
  for (const bad of [null, undefined, 'строка']) {
    const res = detectFormat(bad, 'x.bin');
    assert.deepEqual(Object.keys(res), ['id', 'label', 'family', 'support', 'note'], 'форма ответа сохраняется');
    assert.equal(res.id, 'generic');
  }
});

// ---------------------------------------------------------------------------
// 3. scanFile
// ---------------------------------------------------------------------------

test('scanFile: форма Report — все ключи и типы (photo.jpg)', () => {
  const bytes = fixture('photo.jpg');
  const rep = scanFile(bytes, 'photo.jpg');
  assertReportShape(rep, 'photo.jpg');
  assert.equal(rep.filename, 'photo.jpg');
  assert.equal(rep.size, bytes.length);
  assert.equal(rep.formatId, 'jpeg');
  assert.equal(rep.formatLabel, 'JPEG');
  assert.equal(rep.family, 'image');
  assert.equal(rep.support, 'full');
  assert.equal(rep.error, null);
  assert.ok(rep.fields.length > 0, 'должны найтись поля');
});

test('scanFile: у всех полей removable:true и допустимый риск (photo.jpg, doc.docx, tags.mp3)', () => {
  for (const file of ['photo.jpg', 'doc.docx', 'tags.mp3']) {
    const rep = scanFile(fixture(file), file);
    assert.ok(rep.fields.length > 0, `${file}: поля должны найтись`);
    for (const f of rep.fields) {
      assertFieldShape(f, `${file}/${f.name}`);
      assert.equal(f.removable, true, `${file}: removable`);
    }
  }
});

test('scanFile: поля находятся в характерных форматах', () => {
  const files = [
    'photo.jpg', 'photo.png', 'photo.webp', 'photo.gif', 'photo.tif',
    'doc.docx', 'book.xlsx', 'slides.pptx', 'doc.odt', 'doc.pdf',
    'icon.svg', 'archive.zip',
    'tags.mp3', 'tags.flac', 'tags.ogg', 'tags.opus', 'tags.m4a', 'tags.mp4', 'tags.mov',
    'tags.mkv', 'tags.webm', 'tags.wav', 'tags.aiff',
    'unknown.bin', 'unknown_id3.bin',
  ];
  for (const file of files) {
    const rep = scanFile(fixture(file), file);
    assert.equal(rep.error, null, `${file}: без ошибки`);
    assert.ok(rep.fields.length > 0, `${file}: ожидались поля, получено 0`);
  }
  // WMA-подобный файл (синтетика): Название и Автор
  const wma = scanFile(makeWma(), 'track.wma');
  assert.equal(wma.formatId, 'wma');
  assert.equal(wma.support, 'full');
  assert.equal(wma.error, null);
  const names = wma.fields.map((f) => f.name);
  assert.ok(names.includes('Название'), 'должно найтись Название');
  assert.ok(names.includes('Автор'), 'должен найтись Автор');
  assert.equal(wma.fields.find((f) => f.name === 'Автор').risk, 'high');
});

test('scanFile: битые файлы — error строкой, полей нет (truncated.jpg, broken.pdf)', () => {
  for (const file of ['truncated.jpg', 'broken.pdf']) {
    const bytes = fixture(file);
    const rep = scanFile(bytes, file);
    assertReportShape(rep, file);
    assert.equal(typeof rep.error, 'string', `${file}: error — строка`);
    assert.ok(rep.error.length > 0, `${file}: текст ошибки непустой`);
    assert.equal(rep.fields.length, 0, `${file}: полей нет`);
    assert.equal(rep.size, bytes.length, `${file}: size = длине массива`);
  }
  assert.match(scanFile(fixture('truncated.jpg'), 'truncated.jpg').error, /повреждён|обрезан/);
  assert.match(scanFile(fixture('broken.pdf'), 'broken.pdf').error, /повреждён|не PDF/);
});

test('scanFile: пустой файл — error «Файл пуст», size 0, generic/none', () => {
  const rep = scanFile(fixture('empty.bin'), 'empty.bin');
  assertReportShape(rep, 'empty.bin');
  assert.equal(rep.size, 0);
  assert.equal(rep.formatId, 'generic');
  assert.equal(rep.support, 'none');
  assert.equal(rep.error, 'Файл пуст');
  assert.equal(rep.fields.length, 0);
  assert.ok(rep.notes.some((n) => /пуст/i.test(n)), 'в notes должно быть про пустой файл');
});

test('scanFile: encrypted.pdf — заметка про пароль, без error (метаданные не читаются)', () => {
  const rep = scanFile(fixture('encrypted.pdf'), 'encrypted.pdf');
  assertReportShape(rep, 'encrypted.pdf');
  assert.equal(rep.error, null, 'error не выставляется');
  assert.equal(rep.fields.length, 0, 'полей нет — файл зашифрован');
  assert.ok(rep.notes.length > 0, 'должна быть заметка');
  assert.ok(rep.notes.some((n) => /парол/i.test(n)), 'заметка про пароль');
  assert.equal(rep.formatId, 'pdf');
  assert.equal(rep.support, 'full');
});

test('scanFile: size равен длине массива, filename и формат соответствуют (разные группы)', () => {
  const cases = [
    ['photo.png', 'png', 'full'],
    ['notes.txt', 'text', 'none'],
    ['data.json', 'text', 'none'],
    ['fake.7z', 'unsupported', 'none'],
    ['fake.ole.doc', 'unsupported', 'none'],
    ['unknown.bin', 'generic', 'partial'],
    ['garbage.bin', 'generic', 'partial'],
    ['tags.mkv', 'mkv', 'full'],
    ['doc.odt', 'odf', 'full'],
  ];
  for (const [file, formatId, support] of cases) {
    const bytes = fixture(file);
    const rep = scanFile(bytes, file);
    assert.equal(rep.filename, file, `${file}: filename`);
    assert.equal(rep.size, bytes.length, `${file}: size`);
    assert.equal(rep.formatId, formatId, `${file}: formatId`);
    assert.equal(rep.support, support, `${file}: support`);
  }
});

test('scanFile: неизвестный формат — заметка про эвристику, notes не пусты', () => {
  const rep = scanFile(fixture('unknown.bin'), 'unknown.bin');
  assert.equal(rep.formatId, 'generic');
  assert.ok(rep.notes.length > 0);
  assert.ok(rep.notes.some((n) => /эвристич/i.test(n)), 'заметка про эвристику');
  const clean = scanFile(fixture('unknown_clean.bin'), 'unknown_clean.bin');
  assert.equal(clean.fields.length, 0, 'в чистом неизвестном файле полей нет');
  assert.equal(clean.error, null);
  assert.ok(clean.notes.length > 0);
});

test('scanFile: неподдерживаемый формат — заметка с отказом, полей нет', () => {
  for (const file of ['fake.7z', 'fake.rar', 'fake.heic', 'fake.iso']) {
    const rep = scanFile(fixture(file), file);
    assert.equal(rep.support, 'none', `${file}: support`);
    assert.equal(rep.fields.length, 0, `${file}: полей нет`);
    assert.equal(rep.error, null, `${file}: error не выставляется`);
    assert.ok(rep.notes.length > 0 && rep.notes[0].length > 0, `${file}: заметка непустая`);
  }
});

test('scanFile: не мутирует переданный массив и не бросает на пустом/невалидном входе', () => {
  const bytes = fixture('doc.docx');
  const copy = snapshot(bytes);
  scanFile(bytes, 'doc.docx');
  assert.deepEqual(bytes, copy, 'вход не изменён');
  // пустой массив
  const empty = scanFile(new Uint8Array(0), 'empty.bin');
  assert.equal(empty.error, 'Файл пуст');
  assert.equal(empty.size, 0);
  // невалидный вход — отчёт с ошибкой, без исключения
  for (const bad of [null, undefined, 'строка', 42]) {
    const rep = scanFile(bad, 'x.bin');
    assertReportShape(rep, 'невалидный вход');
    assert.equal(typeof rep.error, 'string', 'ошибка строкой');
    assert.ok(rep.error.length > 0);
    assert.equal(rep.size, 0);
    assert.equal(rep.fields.length, 0);
  }
});

// ---------------------------------------------------------------------------
// 4. cleanFile — таблица статусов
// ---------------------------------------------------------------------------

test('cleanFile: cleaned — изображения (photo.jpg/png/webp/gif)', () => {
  for (const file of CLEANED_IMAGES) assertCleaned(file);
  // содержимое пикселей не перекодируется: результат меньше исходника
  for (const file of CLEANED_IMAGES) {
    const src = fixture(file);
    const res = cleanFile(src, file);
    assert.ok(res.bytes.length < src.length, `${file}: очищенный файл меньше исходного`);
  }
});

test('cleanFile: cleaned — TIFF (photo.tif, bigendian.tif, multi.tif, thumb.tif)', () => {
  for (const file of CLEANED_TIFF) assertCleaned(file);
});

test('cleanFile: cleaned — документы (doc.pdf, docx, doc_tracked.docx, xlsx, pptx, odt)', () => {
  for (const file of CLEANED_OFFICE) assertCleaned(file);
});

test('cleanFile: cleaned — SVG и ZIP (icon.svg, archive.zip)', () => {
  for (const file of CLEANED_OTHER) assertCleaned(file);
});

test('cleanFile: cleaned — аудио с тегами (mp3/flac/ogg/opus/m4a/wav/aiff)', () => {
  for (const file of CLEANED_AUDIO) assertCleaned(file);
});

test('cleanFile: cleaned — видео с тегами (mp4/mov/mkv/webm)', () => {
  for (const file of CLEANED_VIDEO) assertCleaned(file);
});

test('cleanFile: cleaned — «чистые» файлы ffmpeg со служебными тегами Lavf/ISFT', () => {
  for (const file of CLEANED_FF) assertCleaned(file);
});

test('cleanFile: cleaned — неизвестные форматы (unknown.bin, unknown_id3.bin)', () => {
  const bin = assertCleaned('unknown.bin');
  assert.equal(bin.reportBefore.formatId, 'generic');
  assert.match(bin.message, /блоков: 3 — XMP, EXIF, ID3v1/, 'сообщение перечисляет найденные блоки');
  assert.equal(bin.bytes.length, fixture('unknown.bin').length, 'размер файла не меняется');
  const id3 = assertCleaned('unknown_id3.bin');
  assert.equal(id3.reportBefore.formatId, 'mp3', 'ID3-заголовок определяет файл как mp3');
});

test('cleanFile: clean_noop — чистые изображения, аудио, SVG, icc_only.*, unknown_clean.bin, garbage.bin', () => {
  for (const file of NOOP_FILES) {
    const res = assertNoBytes(file, 'clean_noop');
    assert.match(res.message, /Метаданные не найдены/, `${file}: сообщение clean_noop`);
    assert.equal(res.reportBefore.fields.length, 0, `${file}: до очистки полей нет`);
  }
});

test('cleanFile: unsupported — текстовые и неподдерживаемые форматы', () => {
  for (const file of UNSUPPORTED_FILES) {
    const res = assertNoBytes(file, 'unsupported');
    assert.equal(res.reportBefore.support, 'none', `${file}: support:none`);
    assert.ok(res.reportBefore.notes.length > 0, `${file}: заметка о причине отказа`);
  }
  assert.match(
    assertNoBytes('notes.txt', 'unsupported').message,
    /В текстовых файлах метаданных нет/,
    'отдельное сообщение для текстовых файлов',
  );
});

test('cleanFile: skipped — encrypted.pdf', () => {
  const res = assertNoBytes('encrypted.pdf', 'skipped');
  assert.match(res.message, /парол/i, 'сообщение про пароль');
  assert.match(res.message, /не изменён/, 'файл не изменяется');
  assert.ok(res.reportBefore.notes.some((n) => /парол/i.test(n)), 'заметка в reportBefore');
});

test('cleanFile: error — битые файлы и fake.wma', () => {
  for (const file of ERROR_FILES) {
    const res = assertNoBytes(file, 'error');
    assert.ok(res.message.length > 0, `${file}: сообщение об ошибке непустое`);
    assert.ok(!/^Error|undefined|null/.test(res.message), `${file}: сообщение человекочитаемое`);
  }
  assert.equal(
    assertNoBytes('empty.bin', 'error').message,
    'Файл пуст — очищать нечего',
    'сообщение для пустого файла',
  );
  assert.match(assertNoBytes('fake.wma', 'error').message, /повреждён|не WMA\/ASF/, 'сообщение для битого WMA');
  assert.match(assertNoBytes('truncated.jpg', 'error').message, /повреждён|обрезан/, 'сообщение для обрезанного JPEG');
  assert.match(assertNoBytes('broken.pdf', 'error').message, /повреждён|не PDF/, 'сообщение для битого PDF');
});

test('cleanFile: WMA-подобный файл (синтетика) — cleaned, поля удалены, данные на месте', () => {
  const src = makeWma();
  const copy = snapshot(src);
  const res = cleanFile(src, 'track.wma');
  assert.deepEqual(Object.keys(res), RESULT_KEYS);
  assert.equal(res.status, 'cleaned', res.message);
  assert.ok(res.bytes instanceof Uint8Array);
  assert.equal(res.filename, 'track_clean.wma');
  assert.equal(res.reportBefore.formatId, 'wma');
  assert.ok(res.reportBefore.fields.length > 0);
  assert.equal(res.reportAfter.fields.length, 0);
  assert.equal(res.reportAfter.error, null);
  assert.match(res.message, /WMA\/ASF/);
  assert.ok(res.bytes.length < src.length, 'объект с метаданными удалён — файл стал меньше');
  assert.deepEqual(src, copy, 'исходный массив не мутирован');
  // повторная очистка — уже нечего чистить
  assert.equal(cleanFile(res.bytes, res.filename).status, 'clean_noop');
});

test('cleanFile: после успешной очистки повторный вызов даёт clean_noop (photo.jpg, tags.mp3, doc.docx)', () => {
  for (const file of ['photo.jpg', 'tags.mp3', 'doc.docx']) {
    const once = cleanFile(fixture(file), file);
    assert.equal(once.status, 'cleaned', `${file}: первый проход`);
    const twice = cleanFile(once.bytes, once.filename);
    assert.equal(twice.status, 'clean_noop', `${file}: второй проход — clean_noop (${twice.message})`);
    assert.equal(twice.bytes, null, `${file}: bytes null`);
    assert.equal(twice.reportAfter, null, `${file}: reportAfter null`);
  }
});

test('cleanFile: значения по умолчанию для options = {keepIcc:true, scrubUnknown:true}', () => {
  const withDefaults = cleanFile(fixture('photo.jpg'), 'photo.jpg');
  const withExplicit = cleanFile(fixture('photo.jpg'), 'photo.jpg', { keepIcc: true, scrubUnknown: true });
  assert.equal(withDefaults.status, 'cleaned');
  assert.equal(withExplicit.status, 'cleaned');
  assert.deepEqual(withDefaults.bytes, withExplicit.bytes, 'явные значения по умолчанию дают тот же результат');
  assert.ok(containsText(withDefaults.bytes, 'ICC_PROFILE'), 'ICC сохраняется по умолчанию');
});

// ---------------------------------------------------------------------------
// 5. keepIcc
// ---------------------------------------------------------------------------

test('keepIcc: icc_only.* — при keepIcc:true → clean_noop', () => {
  for (const file of ['icc_only.jpg', 'icc_only.png', 'icc_only.webp', 'icc_only.tif']) {
    const res = cleanFile(fixture(file), file, { keepIcc: true });
    assert.equal(res.status, 'clean_noop', `${file}: статус (${res.message})`);
    assert.equal(res.bytes, null, `${file}: bytes null`);
    assert.equal(res.reportAfter, null, `${file}: reportAfter null`);
  }
});

test('keepIcc: icc_only.* — при keepIcc:false профиль удаляется → cleaned', () => {
  for (const file of ['icc_only.jpg', 'icc_only.png', 'icc_only.webp', 'icc_only.tif']) {
    const src = fixture(file);
    const res = cleanFile(src, file, { keepIcc: false });
    assert.equal(res.status, 'cleaned', `${file}: статус (${res.message})`);
    assert.ok(res.bytes instanceof Uint8Array, `${file}: bytes`);
    assert.ok(res.bytes.length > 0, `${file}: результат непустой`);
    assert.equal(res.reportAfter.fields.length, 0, `${file}: полей после очистки нет`);
    assert.equal(res.reportAfter.error, null, `${file}: без ошибки`);
    if (file !== 'icc_only.tif') {
      // JPEG/PNG/WebP: блок ICC просто вырезается — файл становится меньше
      assert.ok(res.bytes.length < src.length, `${file}: файл стал меньше — блок ICC удалён`);
    }
  }
});

test('keepIcc: photo.jpg — маркер ICC_PROFILE в результате есть только при keepIcc:true', () => {
  const src = fixture('photo.jpg');
  assert.ok(containsText(src, 'ICC_PROFILE'), 'в исходнике ICC есть');
  const keep = cleanFile(src, 'photo.jpg', { keepIcc: true });
  const drop = cleanFile(src, 'photo.jpg', { keepIcc: false });
  assert.equal(keep.status, 'cleaned');
  assert.equal(drop.status, 'cleaned');
  assert.ok(containsText(keep.bytes, 'ICC_PROFILE'), 'keepIcc:true — профиль на месте');
  assert.ok(!containsText(drop.bytes, 'ICC_PROFILE'), 'keepIcc:false — профиль удалён');
  assert.ok(drop.bytes.length < keep.bytes.length, 'без ICC файл меньше');
  assert.equal(keep.reportAfter.fields.length, 0);
  assert.equal(drop.reportAfter.fields.length, 0);
});

test('keepIcc: photo.png — чанк iCCP есть только при keepIcc:true', () => {
  const src = fixture('photo.png');
  assert.ok(containsText(src, 'iCCP'), 'в исходнике iCCP есть');
  const keep = cleanFile(src, 'photo.png', { keepIcc: true });
  const drop = cleanFile(src, 'photo.png', { keepIcc: false });
  assert.equal(keep.status, 'cleaned');
  assert.equal(drop.status, 'cleaned');
  assert.ok(containsText(keep.bytes, 'iCCP'), 'keepIcc:true — iCCP на месте');
  assert.ok(!containsText(drop.bytes, 'iCCP'), 'keepIcc:false — iCCP удалён');
});

test('keepIcc: photo.webp — чанк ICCP есть только при keepIcc:true', () => {
  const src = fixture('photo.webp');
  assert.ok(containsText(src, 'ICCP'), 'в исходнике ICCP есть');
  const keep = cleanFile(src, 'photo.webp', { keepIcc: true });
  const drop = cleanFile(src, 'photo.webp', { keepIcc: false });
  assert.equal(keep.status, 'cleaned');
  assert.equal(drop.status, 'cleaned');
  assert.ok(containsText(keep.bytes, 'ICCP'), 'keepIcc:true — ICCP на месте');
  assert.ok(!containsText(drop.bytes, 'ICCP'), 'keepIcc:false — ICCP удалён');
});

// ---------------------------------------------------------------------------
// 6. scrubUnknown
// ---------------------------------------------------------------------------

test('scrubUnknown:false — unknown.bin и unknown_clean.bin не трогаются (clean_noop)', () => {
  for (const file of ['unknown.bin', 'unknown_clean.bin']) {
    const res = cleanFile(fixture(file), file, { scrubUnknown: false });
    assert.equal(res.status, 'clean_noop', `${file}: статус (${res.message})`);
    assert.equal(res.bytes, null, `${file}: bytes null`);
    assert.equal(res.reportAfter, null, `${file}: reportAfter null`);
    assert.match(res.message, /отключена в настройках/, `${file}: сообщение про настройки`);
  }
});

test('scrubUnknown:true — unknown.bin зачищается эвристически, размер не меняется', () => {
  const src = fixture('unknown.bin');
  const res = cleanFile(src, 'unknown.bin', { scrubUnknown: true });
  assert.equal(res.status, 'cleaned', res.message);
  assert.ok(res.bytes instanceof Uint8Array);
  assert.equal(res.bytes.length, src.length, 'размер файла не меняется (затирание на месте)');
  assert.notEqual(res.bytes, src, 'возвращается новый массив');
  assert.equal(res.reportAfter.fields.length, 0);
  assert.equal(res.reportAfter.error, null);
  assert.match(res.message, /блоков: 3 — XMP, EXIF, ID3v1/);
  assert.match(res.message, /Размер файла не изменён/);
});

test('scrubUnknown: если блоков нет — unknown_clean.bin остаётся clean_noop и при scrubUnknown:true', () => {
  const res = cleanFile(fixture('unknown_clean.bin'), 'unknown_clean.bin', { scrubUnknown: true });
  assert.equal(res.status, 'clean_noop', res.message);
  assert.equal(res.bytes, null);
  assert.equal(res.reportAfter, null);
  assert.equal(res.reportBefore.fields.length, 0);
  assert.equal(res.reportBefore.error, null);
});

// ---------------------------------------------------------------------------
// 7. Неизменность входа
// ---------------------------------------------------------------------------

test('cleanFile: не мутирует переданный Uint8Array (photo.jpg, tags.mp3, doc.docx)', () => {
  for (const file of ['photo.jpg', 'tags.mp3', 'doc.docx']) {
    const src = fixture(file);
    const copy = snapshot(src);
    const res = cleanFile(src, file, { keepIcc: true, scrubUnknown: true });
    assert.equal(res.status, 'cleaned', `${file}: статус`);
    assert.deepEqual(src, copy, `${file}: входной массив не изменён`);
    assert.notEqual(res.bytes, src, `${file}: результат — другой массив`);
    // повторный скан исходника даёт столько же полей, сколько до очистки
    assert.equal(scanFile(src, file).fields.length, res.reportBefore.fields.length, `${file}: вход пригоден для повтора`);
  }
});

test('cleanFile: не мутирует вход и в ветках clean_noop/unsupported', () => {
  for (const [file, expected] of [['garbage.bin', 'clean_noop'], ['notes.txt', 'unsupported'], ['fake.7z', 'unsupported']]) {
    const src = fixture(file);
    const copy = snapshot(src);
    const res = cleanFile(src, file);
    assert.equal(res.status, expected, `${file}: статус`);
    assert.deepEqual(src, copy, `${file}: вход не изменён`);
  }
});

// ---------------------------------------------------------------------------
// 8. cleanFileName и uniqueName
// ---------------------------------------------------------------------------

test('cleanFileName: все случаи из контракта', () => {
  const cases = [
    ['photo.jpg', 'photo_clean.jpg'],
    ['README', 'README_clean'],
    ['a.b.jpg', 'a.b_clean.jpg'],
    ['', 'file_clean'],
    ['x.tar.gz', 'x.tar_clean.gz'],
  ];
  for (const [input, expected] of cases) {
    assert.equal(cleanFileName(input), expected, `${JSON.stringify(input)}`);
  }
});

test('cleanFileName: путь отбрасывается, null/undefined и скрытые файлы — без исключений', () => {
  assert.equal(cleanFileName('dir/sub/photo.jpg'), 'photo_clean.jpg');
  assert.equal(cleanFileName('C:\\Users\\me\\photo.png'), 'photo_clean.png');
  assert.equal(cleanFileName(null), 'file_clean');
  assert.equal(cleanFileName(undefined), 'file_clean');
  assert.equal(cleanFileName('.hidden'), '.hidden_clean');
  assert.equal(cleanFileName('a.'), 'a_clean.');
  // имя результата всегда строка
  assert.equal(typeof cleanFileName('photo.jpg'), 'string');
});

test('uniqueName: свободное имя возвращается как есть, занятое — с суффиксом _2, _3…', () => {
  assert.equal(uniqueName('photo_clean.jpg', []), 'photo_clean.jpg');
  assert.equal(uniqueName('photo_clean.jpg'), 'photo_clean.jpg');
  assert.equal(uniqueName('photo_clean.jpg', ['photo_clean.jpg']), 'photo_clean_2.jpg');
  assert.equal(uniqueName('photo_clean.jpg', ['photo_clean.jpg', 'photo_clean_2.jpg']), 'photo_clean_3.jpg');
  assert.equal(uniqueName('README_clean', ['README_clean']), 'README_clean_2');
  assert.equal(uniqueName('README_clean', ['README_clean', 'README_clean_2']), 'README_clean_3');
  assert.equal(uniqueName('photo_clean.jpg', ['other.jpg']), 'photo_clean.jpg');
});

test('uniqueName: сравнение без учёта регистра, произвольные коллекции и «мусорный» taken', () => {
  assert.equal(uniqueName('photo_clean.jpg', ['PHOTO_CLEAN.JPG']), 'photo_clean_2.jpg');
  assert.equal(uniqueName('README_clean', ['readme_clean']), 'README_clean_2');
  assert.equal(uniqueName('a_clean', new Set(['A_CLEAN'])), 'a_clean_2');
  assert.equal(uniqueName('photo_clean.jpg', new Set(['photo_clean.jpg', 'PHOTO_CLEAN_2.JPG'])), 'photo_clean_3.jpg');
  // null / undefined / пустая строка вместо имени
  assert.equal(uniqueName('a_clean', null), 'a_clean');
  assert.equal(uniqueName('a_clean', undefined), 'a_clean');
  assert.equal(uniqueName(null, ['file_clean']), 'file_clean_2');
  assert.equal(uniqueName(null), 'file_clean');
  assert.equal(uniqueName('', []), 'file_clean');
});

// ---------------------------------------------------------------------------
// 9. cleanFile не бросает исключений наружу
// ---------------------------------------------------------------------------

test('cleanFile: не бросает на пустых байтах, мусоре и обрезанном файле', () => {
  const empty = cleanFile(new Uint8Array(0), 'x.bin');
  assert.equal(empty.status, 'error');
  assert.equal(empty.message, 'Файл пуст — очищать нечего');
  assert.equal(empty.bytes, null);
  assert.equal(empty.reportAfter, null);
  assert.ok(empty.reportBefore, 'reportBefore для пустого файла всё же отдаётся');
  assert.equal(empty.reportBefore.error, 'Файл пуст');

  for (const [file, expected] of [['garbage.bin', 'clean_noop'], ['truncated.jpg', 'error'], ['broken.pdf', 'error']]) {
    const src = fixture(file);
    const res = cleanFile(src, file);
    assert.equal(res.status, expected, `${file}: статус (${res.message})`);
    assert.ok(STATUSES.includes(res.status), `${file}: статус из контракта`);
  }
});

test('cleanFile: не бросает при null/undefined-имени и невалидных байтах', () => {
  const bytes = fixture('photo.jpg');
  for (const name of [null, undefined, '']) {
    const res = cleanFile(bytes, name);
    assert.equal(res.status, 'cleaned', `${JSON.stringify(name)}: статус`);
    assert.equal(res.filename, 'file_clean', `${JSON.stringify(name)}: имя результата`);
    assert.ok(res.bytes instanceof Uint8Array);
    assert.equal(res.reportAfter.fields.length, 0);
  }
  for (const bad of [null, undefined, 'строка', 42]) {
    const res = cleanFile(bad, 'x.bin');
    assert.equal(res.status, 'error', `${JSON.stringify(bad)}: статус error`);
    assert.equal(res.bytes, null);
    assert.equal(res.reportAfter, null);
    assert.ok(typeof res.message === 'string' && res.message.length > 0, 'сообщение об ошибке есть');
    assert.deepEqual(Object.keys(res), RESULT_KEYS, 'форма результата сохраняется');
  }
});

test('cleanFile: принимает ArrayBuffer и представления Uint8Array', () => {
  const bytes = fixture('photo.jpg');
  const fromBuffer = cleanFile(bytes.buffer.slice(0), 'photo.jpg');
  const fromBytes = cleanFile(bytes, 'photo.jpg');
  assert.equal(fromBuffer.status, 'cleaned');
  assert.equal(fromBytes.status, 'cleaned');
  assert.deepEqual(fromBuffer.bytes, fromBytes.bytes, 'ArrayBuffer и Uint8Array дают одинаковый результат');
});

// ---------------------------------------------------------------------------
// 10. Согласованность reportBefore и reportAfter
// ---------------------------------------------------------------------------

test('cleanFile: reportBefore по полям совпадает с scanFile того же файла', () => {
  const files = [
    'photo.jpg', 'photo.png', 'doc.docx', 'doc.pdf', 'tags.mp3', 'tags.flac', 'tags.ogg', 'tags.mkv',
    'unknown.bin', 'icon.svg', 'archive.zip', 'clean.jpg', 'icc_only.webp',
    'truncated.jpg', 'empty.bin', 'notes.txt', 'encrypted.pdf', 'fake.7z',
  ];
  for (const file of files) {
    const bytes = fixture(file);
    const scanned = scanFile(bytes, file);
    const res = cleanFile(bytes, file);
    assert.ok(res.reportBefore, `${file}: reportBefore есть`);
    assert.equal(res.reportBefore.fields.length, scanned.fields.length, `${file}: число полей`);
    assert.deepEqual(res.reportBefore.fields, scanned.fields, `${file}: поля совпадают`);
    assert.equal(res.reportBefore.formatId, scanned.formatId, `${file}: formatId`);
    assert.equal(res.reportBefore.support, scanned.support, `${file}: support`);
    assert.equal(res.reportBefore.size, scanned.size, `${file}: size`);
    assert.equal(res.reportBefore.error, scanned.error, `${file}: error`);
    assert.equal(res.reportBefore.filename, file, `${file}: filename`);
    assert.ok(STATUSES.includes(res.status), `${file}: статус из контракта`);
  }
  // синтетический WMA
  const wma = makeWma();
  const scanned = scanFile(wma, 'track.wma');
  const res = cleanFile(wma, 'track.wma');
  assert.equal(res.reportBefore.fields.length, scanned.fields.length, 'track.wma: число полей');
  assert.deepEqual(res.reportBefore.fields, scanned.fields, 'track.wma: поля совпадают');
});

test('cleanFile: у успешных результатов reportAfter без error и с пустыми полями', () => {
  const files = [
    'photo.jpg', 'photo.png', 'photo.webp', 'photo.gif', 'photo.tif', 'doc.docx', 'doc.pdf', 'doc.odt',
    'icon.svg', 'archive.zip', 'tags.mp3', 'tags.mkv', 'tags.mp4', 'tags.wav', 'unknown.bin', 'unknown_id3.bin',
  ];
  for (const file of files) {
    const res = cleanFile(fixture(file), file);
    assert.ok(['cleaned', 'partial'].includes(res.status), `${file}: успешный статус (${res.status})`);
    assert.ok(res.reportAfter, `${file}: reportAfter есть`);
    assertReportShape(res.reportAfter, `${file}: reportAfter`);
    assert.equal(res.reportAfter.error, null, `${file}: reportAfter.error отсутствует`);
    assert.equal(res.reportAfter.fields.length, 0, `${file}: reportAfter.fields пуст`);
    assert.equal(res.reportAfter.size, res.bytes.length, `${file}: size в reportAfter = длине результата`);
    for (const [label, report] of [['reportBefore', res.reportBefore], ['reportAfter', res.reportAfter]]) {
      for (const f of report.fields) assert.equal(f.removable, true, `${file}: ${label}/${f.name}: removable`);
    }
  }
});
