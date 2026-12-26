/**
 * Тесты обработчика WMA/ASF (`src/formats/asf.js`).
 * Фикстуры генерируются ffmpeg во временную папку; если ffmpeg/ffprobe нет —
 * соответствующие тесты пропускаются, а структурные проверки идут на синтетике.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

import { scan, clean } from '../src/formats/asf.js';

const TMP = path.join(os.tmpdir(), 'cleanmeta-audio', 'asf');

const GUID = {
  header: '3026b2758e66cf11a6d900aa0062ce6c',
  fileProperties: 'a1dcab8c47a9cf118ee400c00c205365',
  headerExtension: 'b503bf5f2ea9cf118ee300c00c205365',
  contentDescription: '3326b2758e66cf11a6d900aa0062ce6c',
  extendedContentDescription: '40a4d0d207e3d21197f000a0c95ea850',
  metadata: 'eacbf8c5af5b77488467aa8c44fa4cca',
  metadataLibrary: '941c23449894d149a1411d134e457054',
  data: '3626b2758e66cf11a6d900aa0062ce6c',
};

// ---------------------------------------------------------------------------
// Вспомогательные функции
// ---------------------------------------------------------------------------

function run(cmd, args) {
  const res = spawnSync(cmd, args, { encoding: 'utf8', windowsHide: true, maxBuffer: 16 * 1024 * 1024 });
  return { ok: !res.error && res.status === 0, stdout: res.stdout || '', stderr: res.stderr || '' };
}

function toolAvailable(cmd) {
  const r = run(cmd, ['-version']);
  return r.ok;
}

const HAS_FFMPEG = toolAvailable('ffmpeg');
const HAS_FFPROBE = toolAvailable('ffprobe');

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

function utf16z(s) {
  return Buffer.from(`${s}\u0000`, 'utf16le');
}

/** Объект ASF: GUID(16) + размер(8) + данные. */
function asfObject(guidHex, payload) {
  return Buffer.concat([Buffer.from(guidHex, 'hex'), u64(24 + payload.length), payload]);
}

/** Вспомогательный контейнер на основе ffmpeg-файла: подменить Header Extension. */
function replaceExtension(file, newExt) {
  const headerSize = Number(file.readBigUInt64LE(16));
  const numObjects = file.readUInt32LE(24);
  const objects = [];
  let p = 30;
  for (let i = 0; i < numObjects; i++) {
    const size = Number(file.readBigUInt64LE(p + 16));
    objects.push(Buffer.from(file.subarray(p, p + size)));
    p += size;
  }
  let found = false;
  const replaced = objects.map((o) => {
    if (o.subarray(0, 16).toString('hex') === GUID.headerExtension) {
      found = true;
      return Buffer.from(newExt);
    }
    return o;
  });
  if (!found) replaced.push(Buffer.from(newExt));
  const body = Buffer.concat(replaced);
  const header = Buffer.concat([Buffer.from(file.subarray(0, 30)), body]);
  header.writeUInt32LE(replaced.length, 24);
  header.writeUInt32LE(header.length % 0x100000000, 16);
  header.writeUInt32LE(Math.floor(header.length / 0x100000000), 20);
  const total = header.length + (file.length - headerSize);
  // File Size в File Properties Object
  let q = 30;
  for (const o of replaced) {
    if (o.subarray(0, 16).toString('hex') === GUID.fileProperties) {
      o.writeUInt32LE(total % 0x100000000, 40);
      o.writeUInt32LE(Math.floor(total / 0x100000000), 44);
    }
    q += o.length;
  }
  return Buffer.concat([header, file.subarray(headerSize)]);
}

/** Header Extension Object с вложенными объектами. */
function buildHeaderExtension(nested) {
  const data = Buffer.concat(nested);
  return asfObject(GUID.headerExtension, Buffer.concat([
    Buffer.from('abd3d211a9bacf118ee600c00c205365', 'hex'), // Reserved1
    u16(6), // Reserved2
    u32(data.length), // Extension Data Size
    data,
  ]));
}

/**
 * Metadata Object / Metadata Library Object.
 * @param {string} guidHex
 * @param {Array<{name:string, type:number, data:Buffer}>} records
 */
function buildMetadataObject(guidHex, records) {
  const parts = [];
  for (const r of records) {
    const name = utf16z(r.name);
    parts.push(Buffer.concat([u16(0), u16(0), u16(name.length), u16(r.type), u32(r.data.length), name, r.data]));
  }
  return asfObject(guidHex, Buffer.concat([u16(records.length), ...parts]));
}

/** Данные WM/Picture: тип(1) + размер(4) + MIME (UTF-16LE) + картинка. */
function wmPicture(image, mime = 'image/png') {
  const head = Buffer.alloc(5);
  head[0] = 3; // обложка спереди
  head.writeUInt32LE(image.length, 1);
  return Buffer.concat([head, utf16z(mime), image]);
}

/** Минимальный синтетический ASF: только Header + пустой Data Object. */
function buildMinimalAsf({ creationDate = 0 } = {}) {
  const fileProperties = asfObject(GUID.fileProperties, Buffer.concat([
    Buffer.alloc(16), // File ID
    u64(0), // File Size — заполним ниже
    u64(creationDate), // Creation Date
    u64(0), // Data Packets Count
    u64(0), // Play Duration
    u64(0), // Send Duration
    u64(0), // Preroll
    u32(2), // Flags
    u32(0), u32(0), u32(0), // Min/Max packet size, Max bitrate
  ]));
  const headerSize = 30 + fileProperties.length;
  const header = Buffer.concat([Buffer.from(GUID.header, 'hex'), u64(headerSize), u32(1), Buffer.from([1, 2]), fileProperties]);
  const data = asfObject(GUID.data, Buffer.concat([Buffer.alloc(16), u64(0), u16(0x0101)]));
  const total = header.length + data.length;
  // File Size в File Properties Object (объект идёт сразу после 30-байтовой шапки заголовка)
  header.writeUInt32LE(total % 0x100000000, 30 + 40);
  header.writeUInt32LE(Math.floor(total / 0x100000000), 30 + 44);
  return Buffer.concat([header, data]);
}

function toU8(buf) {
  return new Uint8Array(buf);
}

function findField(fields, name) {
  return fields.find((f) => f.name === name);
}

function probe(file) {
  const r = run('ffprobe', ['-v', 'error', '-show_format', '-show_streams', '-of', 'json', file]);
  if (!r.ok) return null;
  try {
    return JSON.parse(r.stdout);
  } catch {
    return null;
  }
}

function decodedMd5(file) {
  const r = run('ffmpeg', ['-v', 'error', '-i', file, '-f', 'md5', '-']);
  if (!r.ok) return null;
  const m = /MD5=([0-9a-f]+)/i.exec(r.stdout);
  return m ? m[1] : null;
}

/** Генерирует WMA-фикстуру; возвращает Buffer или null. */
function makeWma(file, extraArgs = []) {
  fs.mkdirSync(TMP, { recursive: true });
  if (fs.existsSync(file)) fs.rmSync(file);
  const r = run('ffmpeg', [
    '-y', '-loglevel', 'error',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=0.4',
    '-c:a', 'wmav2',
    ...extraArgs,
    file,
  ]);
  if (!r.ok || !fs.existsSync(file) || fs.statSync(file).size === 0) return null;
  return fs.readFileSync(file);
}

const TAG_ARGS = [
  '-metadata', 'title=Test Title',
  '-metadata', 'artist=Test Author',
  '-metadata', 'album=Test Album',
  '-metadata', 'comment=Test Comment',
  '-metadata', 'date=2020',
  '-metadata', 'genre=Test Genre',
];

/** Основная фикстура с тегами (генерируется один раз на файл тестов). */
let taggedCache;
function taggedWma() {
  if (taggedCache === undefined) taggedCache = makeWma(path.join(TMP, 'fixture-tagged.wma'), TAG_ARGS);
  return taggedCache;
}

/** Фикстура без тегов артиста/альбома — остаётся только ПО-кодировщик. */
let plainCache;
function plainWma() {
  if (plainCache === undefined) plainCache = makeWma(path.join(TMP, 'fixture-plain.wma'));
  return plainCache;
}

test.after(() => {
  try {
    fs.rmSync(TMP, { recursive: true, force: true });
  } catch {
    /* временные файлы не критичны */
  }
});

// ---------------------------------------------------------------------------
// Синтетика (не требует ffmpeg)
// ---------------------------------------------------------------------------

test('ASF: минимальный файл без метаданных — scan пуст, clean → clean_noop', () => {
  const bytes = toU8(buildMinimalAsf());
  assert.deepEqual(scan(bytes), []);
  const res = clean(bytes);
  assert.equal(res.status, 'clean_noop');
  assert.equal(res.bytes, null);
  assert.match(res.message, /не изменён/);
});

test('ASF: дата создания обнуляется, если других метаданных нет', () => {
  // 2020-01-01T00:00:00Z в FILETIME (100 нс от 1601-01-01)
  const fileTime = 132223104000000000n;
  const bytes = toU8(buildMinimalAsf({ creationDate: Number(fileTime) }));
  const fields = scan(bytes);
  assert.equal(fields.length, 1);
  assert.equal(fields[0].name, 'Дата создания');
  assert.equal(fields[0].risk, 'medium');
  assert.match(fields[0].value, /^2020-01-01 /);
  const res = clean(bytes);
  assert.equal(res.status, 'cleaned');
  assert.equal(res.bytes.length, bytes.length, 'размер файла не меняется');
  assert.deepEqual(scan(res.bytes), []);
  assert.equal(clean(res.bytes).status, 'clean_noop');
  // оригинал не мутирован
  assert.equal(scan(bytes).length, 1);
});

test('ASF: повреждённые данные — понятная ошибка, а не падение', () => {
  const good = buildMinimalAsf();
  const cases = [
    new Uint8Array(0),
    Uint8Array.from([1, 2, 3]),
    new Uint8Array(64),
    toU8(Buffer.from('not an asf file at all, just text', 'latin1')),
    toU8(good.subarray(0, 40)), // обрезанный заголовок
    (() => {
      const b = toU8(good);
      b[0] = 0x00; // испорчен GUID
      return b;
    })(),
    (() => {
      const b = toU8(good);
      b.fill(0xff, 16, 24); // размер заголовка «бесконечный»
      return b;
    })(),
    (() => {
      const b = toU8(good);
      b.fill(0xff, 30 + 16, 30 + 24); // размер объекта «бесконечный»
      return b;
    })(),
    (() => {
      const b = toU8(good);
      b[24] = 200; // число объектов больше, чем есть в файле
      return b;
    })(),
  ];
  for (const bytes of cases) {
    assert.throws(() => scan(bytes), /повреждён|не WMA\/ASF/, 'scan должен бросить понятную ошибку');
    assert.throws(() => clean(bytes), /повреждён|не WMA\/ASF/, 'clean должен бросить понятную ошибку');
  }
});

test('ASF: scan/clean требуют Uint8Array', () => {
  assert.throws(() => scan('строка'), TypeError);
  assert.throws(() => clean(null), TypeError);
});

// ---------------------------------------------------------------------------
// Реальные WMA-файлы (ffmpeg)
// ---------------------------------------------------------------------------

test('WMA: scan находит теги и дату создания', { skip: HAS_FFMPEG ? false : 'ffmpeg не найден в PATH' }, () => {
  const buf = taggedWma();
  assert.ok(buf, 'ffmpeg не смог создать WMA');
  const fields = scan(toU8(buf));
  const title = fields.filter((f) => f.name === 'Название');
  assert.equal(title.length, 1, 'дубли Content Description и Extended Content Description схлопываются');
  assert.equal(title[0].value, 'Test Title');
  assert.equal(title[0].risk, 'medium');
  const author = findField(fields, 'Автор');
  assert.ok(author);
  assert.equal(author.value, 'Test Author');
  assert.equal(author.risk, 'high');
  assert.equal(findField(fields, 'Альбом')?.value, 'Test Album');
  // ffmpeg пишет -metadata comment в дескриптор "Description" (и он же — описание)
  assert.ok(fields.some((f) => f.value === 'Test Comment'), 'комментарий/описание должно найтись');
  assert.equal(findField(fields, 'Год')?.value, '2020');
  assert.equal(findField(fields, 'Жанр')?.value, 'Test Genre');
  const enc = findField(fields, 'Программа кодирования');
  assert.ok(enc && /^Lavf/.test(enc.value), 'ПО-кодировщик должно попасть в отчёт');
  assert.equal(enc.risk, 'medium');
  const created = findField(fields, 'Дата создания');
  if (created) assert.equal(created.risk, 'medium');
  for (const f of fields) assert.ok(['high', 'medium', 'low'].includes(f.risk));
});

test('WMA: clean удаляет теги, scan(clean) пуст, размер уменьшается', { skip: HAS_FFMPEG ? false : 'ffmpeg не найден в PATH' }, () => {
  const buf = taggedWma();
  assert.ok(buf);
  const original = toU8(buf);
  const copy = Uint8Array.from(original);
  const before = scan(original);
  assert.ok(before.length > 0);
  const res = clean(original);
  assert.equal(res.status, 'cleaned');
  assert.ok(res.bytes instanceof Uint8Array);
  assert.match(res.message, /WMA\/ASF/);
  assert.ok(res.bytes.length < original.length);
  assert.deepEqual(scan(res.bytes), []);
  // оригинальный массив не мутирован
  assert.deepEqual(original, copy);
  assert.equal(scan(original).length, before.length);
});

test('WMA: после очистки файл играет, длительность и звук прежние (ffprobe/ffmpeg)', { skip: HAS_FFMPEG && HAS_FFPROBE ? false : 'нет ffmpeg/ffprobe в PATH' }, () => {
  const buf = taggedWma();
  assert.ok(buf);
  fs.mkdirSync(TMP, { recursive: true });
  const src = path.join(TMP, 'fixture-tagged.wma');
  const dst = path.join(TMP, 'fixture-tagged-clean.wma');
  const res = clean(toU8(buf));
  assert.equal(res.status, 'cleaned');
  fs.writeFileSync(dst, res.bytes);

  const before = probe(src);
  const after = probe(dst);
  assert.ok(before && after, 'ffprobe должен прочитать оба файла');
  assert.equal(after.format.format_name, 'asf');
  assert.equal(after.format.duration, before.format.duration);
  assert.equal(after.streams[0].codec_name, before.streams[0].codec_name);
  assert.equal(after.format.size, String(res.bytes.length));
  assert.deepEqual(after.format.tags || {}, {}, 'тегов в очищенном файле нет');

  const md5Before = decodedMd5(src);
  const md5After = decodedMd5(dst);
  assert.ok(md5Before && md5After);
  assert.equal(md5After, md5Before, 'декодированный звук совпадает байт-в-байт');
});

test('WMA: повторная очистка → clean_noop с bytes:null', { skip: HAS_FFMPEG ? false : 'ffmpeg не найден в PATH' }, () => {
  const buf = taggedWma();
  assert.ok(buf);
  const once = clean(toU8(buf));
  assert.equal(once.status, 'cleaned');
  const twice = clean(once.bytes);
  assert.equal(twice.status, 'clean_noop');
  assert.equal(twice.bytes, null);
  assert.deepEqual(scan(once.bytes), []);
});

test('WMA: файл без пользовательских тегов — только ПО-кодировщик', { skip: HAS_FFMPEG ? false : 'ffmpeg не найден в PATH' }, () => {
  const buf = plainWma() || taggedWma();
  assert.ok(buf);
  const fields = scan(toU8(buf));
  // в таком файле нет пользовательских тегов — только служебное ПО-кодировщик
  // (и, возможно, дата создания)
  for (const f of fields) {
    assert.ok(f.kind === 'software' || f.name === 'Дата создания', `лишнее поле: ${f.name}`);
  }
  assert.ok(fields.some((f) => f.kind === 'software'), 'ПО-кодировщик должно найтись');
  const res = clean(toU8(buf));
  assert.equal(res.status, 'cleaned');
  assert.deepEqual(scan(res.bytes), []);
});

// ---------------------------------------------------------------------------
// Metadata Object / Metadata Library Object внутри Header Extension и WM/Picture
// ---------------------------------------------------------------------------

test('WMA: WM/Picture и Metadata Object — обложка в scan, объекты удаляются, файл играет', { skip: HAS_FFMPEG && HAS_FFPROBE ? false : 'нет ffmpeg/ffprobe в PATH' }, () => {
  const base = taggedWma();
  assert.ok(base);
  const image = Buffer.alloc(4096, 0xab);
  image.write('FAKEPNG-MARKER', 0, 'latin1');
  const metadata = buildMetadataObject(GUID.metadata, [
    { name: 'WM/Picture', type: 1, data: wmPicture(image) },
    { name: 'WM/AlbumTitle', type: 0, data: utf16z('Test Album') },
  ]);
  const library = buildMetadataObject(GUID.metadataLibrary, [
    { name: 'WM/Year', type: 0, data: utf16z('2020') },
  ]);
  const withMeta = replaceExtension(base, buildHeaderExtension([metadata, library]));
  const bytes = toU8(withMeta);

  const fields = scan(bytes);
  const cover = fields.find((f) => f.kind === 'cover');
  assert.ok(cover, 'обложка должна попасть в отчёт');
  assert.equal(cover.name, 'Обложка (WM/Picture)');
  assert.equal(cover.value, 'обложка, 4 КБ');
  assert.equal(cover.risk, 'low');
  assert.equal(findField(fields, 'Год')?.value, '2020');
  assert.equal(findField(fields, 'Альбом')?.value, 'Test Album');

  const copy = Uint8Array.from(bytes);
  const res = clean(bytes);
  assert.equal(res.status, 'cleaned');
  assert.ok(res.bytes.length < bytes.length);
  assert.deepEqual(bytes, copy, 'исходный массив не мутирован');
  assert.deepEqual(scan(res.bytes), [], 'после очистки полей нет');
  // картинки в результате быть не должно
  assert.equal(Buffer.from(res.bytes).indexOf('FAKEPNG-MARKER'), -1);
  // Header Extension Object остался, но пустой: 46 байт
  const cleanedBuf = Buffer.from(res.bytes);
  const headerSize = Number(cleanedBuf.readBigUInt64LE(16));
  let p = 30;
  const guids = [];
  for (let i = 0; i < cleanedBuf.readUInt32LE(24); i++) {
    const size = Number(cleanedBuf.readBigUInt64LE(p + 16));
    guids.push({ guid: cleanedBuf.subarray(p, p + 16).toString('hex'), size });
    p += size;
  }
  assert.equal(p, headerSize, 'размер Header Object пересчитан точно');
  assert.ok(!guids.some((g) => g.guid === GUID.contentDescription), 'Content Description удалён');
  assert.ok(!guids.some((g) => g.guid === GUID.extendedContentDescription), 'Extended Content Description удалён');
  const ext = guids.find((g) => g.guid === GUID.headerExtension);
  assert.ok(ext, 'Header Extension Object на месте');
  assert.equal(ext.size, 46, 'пустой Header Extension — 46 байт');

  // файл всё ещё играет, звук тот же
  fs.mkdirSync(TMP, { recursive: true });
  const dst = path.join(TMP, 'fixture-meta-clean.wma');
  fs.writeFileSync(dst, res.bytes);
  const after = probe(dst);
  assert.ok(after, 'ffprobe должен прочитать очищенный файл');
  assert.equal(after.format.format_name, 'asf');
  assert.equal(after.streams[0].codec_name, 'wmav2');
  assert.equal(after.format.duration, '0.417000');
  assert.equal(decodedMd5(dst), decodedMd5(path.join(TMP, 'fixture-tagged.wma')));
  // и повторная очистка — noop
  assert.equal(clean(res.bytes).status, 'clean_noop');
});

test('WMA: битый Metadata Object внутри Header Extension — scan не падает, clean чистит', { skip: HAS_FFMPEG ? false : 'ffmpeg не найден в PATH' }, () => {
  const base = taggedWma();
  assert.ok(base);
  const broken = buildMetadataObject(GUID.metadata, [
    { name: 'WM/Picture', type: 1, data: wmPicture(Buffer.from('x')) },
  ]);
  // портим длину данных первого дескриптора
  broken.writeUInt32LE(0xffff, 26 + 8);
  const withMeta = replaceExtension(base, buildHeaderExtension([broken]));
  const bytes = toU8(withMeta);
  const fields = scan(bytes);
  assert.ok(Array.isArray(fields), 'scan возвращает массив даже с битым объектом метаданных');
  const res = clean(bytes);
  assert.equal(res.status, 'cleaned');
  assert.deepEqual(scan(res.bytes), []);
});
