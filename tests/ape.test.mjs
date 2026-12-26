/**
 * Тесты обработчика Monkey's Audio (.ape) и WavPack (.wv) — `src/formats/ape.js`.
 * Структурные проверки идут на синтетике (сигнатура контейнера + APEv2/APEv1/ID3v1/ID3v2),
 * реальный WavPack генерируется ffmpeg (энкодера Monkey's Audio в ffmpeg нет).
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

import { scan, clean } from '../src/formats/ape.js';

const TMP = path.join(os.tmpdir(), 'cleanmeta-audio', 'ape');

// ---------------------------------------------------------------------------
// Вспомогательные функции
// ---------------------------------------------------------------------------

function run(cmd, args) {
  const res = spawnSync(cmd, args, { encoding: 'utf8', windowsHide: true, maxBuffer: 16 * 1024 * 1024 });
  return { ok: !res.error && res.status === 0, stdout: res.stdout || '', stderr: res.stderr || '' };
}

function toolAvailable(cmd) {
  return run(cmd, ['-version']).ok;
}

const HAS_FFMPEG = toolAvailable('ffmpeg');
const HAS_FFPROBE = toolAvailable('ffprobe');

function u32(v) {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(v >>> 0, 0);
  return b;
}

/** 32-байтовый заголовок/футер APE-тега. */
function apeBlock(size, count, flags) {
  const b = Buffer.alloc(32);
  b.write('APETAGEX', 0, 'latin1');
  b.writeUInt32LE(2000, 8); // версия 2000 = APEv2
  b.writeUInt32LE(size, 12); // элементы + футер (без заголовка)
  b.writeUInt32LE(count, 16);
  b.writeUInt32LE(flags >>> 0, 20);
  return b;
}

/**
 * Собирает APEv2-тег.
 * @param {Array<{key:string, value:string|Buffer, type?:number}>} items
 * @param {{header?:boolean, version?:number}} [opts]
 */
function buildApev2(items, opts = {}) {
  const header = opts.header !== false;
  const version = opts.version ?? 2000;
  const chunks = [];
  for (const it of items) {
    const key = Buffer.from(`${it.key}\u0000`, 'latin1');
    const value = Buffer.isBuffer(it.value) ? it.value : Buffer.from(it.value, 'utf8');
    chunks.push(u32(value.length), u32(((it.type ?? 0) << 1) >>> 0), key, value);
  }
  const body = Buffer.concat(chunks);
  const size = body.length + 32;
  const head = apeBlock(size, items.length, 0xa0000000);
  head.writeUInt32LE(version, 8);
  const foot = apeBlock(size, items.length, header ? 0x80000000 : 0);
  foot.writeUInt32LE(version, 8);
  return header ? Buffer.concat([head, body, foot]) : Buffer.concat([body, foot]);
}

/** ID3v1 (128 байт). */
function buildId3v1(fields = {}) {
  const b = Buffer.alloc(128, 0);
  b.write('TAG', 0, 'latin1');
  b.write(fields.title ?? 'V1 Title', 3, 30, 'latin1');
  b.write(fields.artist ?? 'V1 Artist', 33, 30, 'latin1');
  b.write(fields.album ?? 'V1 Album', 63, 30, 'latin1');
  b.write(fields.year ?? '1999', 93, 4, 'latin1');
  b.write(fields.comment ?? 'V1 Comment', 97, 30, 'latin1');
  b[127] = 12;
  return b;
}

/** ID3v2.3 с кадрами TIT2 и TPE1 (UTF-8). */
function buildId3v2() {
  const frame = (id, text) => {
    const data = Buffer.concat([Buffer.from([3]), Buffer.from(text, 'utf8')]);
    const h = Buffer.alloc(10);
    h.write(id, 0, 'latin1');
    h.writeUInt32BE(data.length, 4);
    return Buffer.concat([h, data]);
  };
  const body = Buffer.concat([frame('TIT2', 'V2 Title'), frame('TPE1', 'V2 Artist')]);
  const h = Buffer.alloc(10);
  h.write('ID3', 0, 'latin1');
  h[3] = 3;
  h[4] = 0;
  h[5] = 0;
  h[6] = (body.length >> 21) & 0x7f;
  h[7] = (body.length >> 14) & 0x7f;
  h[8] = (body.length >> 7) & 0x7f;
  h[9] = body.length & 0x7f;
  return Buffer.concat([h, body]);
}

/** Синтетические «аудиоданные» Monkey's Audio: сигнатура «MAC » + версия + шум. */
function buildApeAudio(bytes = 1500) {
  const head = Buffer.alloc(8);
  head.write('MAC ', 0, 'latin1');
  head.writeUInt16LE(3990, 4);
  const data = Buffer.alloc(bytes);
  for (let i = 0; i < bytes; i++) data[i] = (i * 31 + 7) & 0xff;
  return Buffer.concat([head, data]);
}

/** Синтетические блоки WavPack `wvpk`. */
function buildWavpackAudio(blocks = 2) {
  const parts = [];
  for (let i = 0; i < blocks; i++) {
    const payload = Buffer.alloc(64 + i * 8);
    for (let k = 0; k < payload.length; k++) payload[k] = (k * 7 + i * 13) & 0xff;
    const b = Buffer.alloc(32 + payload.length);
    b.write('wvpk', 0, 'latin1');
    b.writeUInt32LE(24 + payload.length, 4); // размер блока без 8 байт (сигнатура + размер)
    b.writeUInt16LE(1040, 8);
    payload.copy(b, 32);
    parts.push(b);
  }
  return Buffer.concat(parts);
}

/** APEv2 с полным набором тегов (как у обычного музыкального файла). */
function fullApeTag(opts = {}) {
  const image = Buffer.alloc(3000, 0xcd);
  image.write('COVERDATA', 0, 'latin1');
  return buildApev2([
    { key: 'Title', value: 'Test Title' },
    { key: 'Artist', value: 'Test Author' },
    { key: 'Album', value: 'Test Album' },
    { key: 'Comment', value: 'Test Comment' },
    { key: 'Year', value: '2020' },
    { key: 'Genre', value: 'Test Genre' },
    { key: 'Track', value: '3' },
    { key: 'Cover Art (Front)', value: Buffer.concat([Buffer.from('cover.png\u0000', 'latin1'), image]), type: 1 },
  ], opts);
}

function toU8(buf) {
  return new Uint8Array(buf);
}

function bufOf(bytes) {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

/** Вырезает хвостовой APEv2 из реального файла (для фикстуры «без тегов»). */
function stripTrailingApe(buf) {
  const footerPos = buf.lastIndexOf(Buffer.from('APETAGEX', 'latin1'));
  if (footerPos < 0 || footerPos + 32 !== buf.length) return buf;
  const size = buf.readUInt32LE(footerPos + 12);
  const flags = buf.readUInt32LE(footerPos + 20);
  const total = size + ((flags & 0x80000000) !== 0 ? 32 : 0);
  return buf.subarray(0, buf.length - total);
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

const TAG_ARGS = [
  '-metadata', 'title=Test Title',
  '-metadata', 'artist=Test Author',
  '-metadata', 'album=Test Album',
  '-metadata', 'comment=Test Comment',
  '-metadata', 'date=2020',
  '-metadata', 'genre=Test Genre',
];

function makeWavpack(file, extraArgs = TAG_ARGS) {
  fs.mkdirSync(TMP, { recursive: true });
  if (fs.existsSync(file)) fs.rmSync(file);
  const r = run('ffmpeg', [
    '-y', '-loglevel', 'error',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=0.4',
    '-c:a', 'wavpack',
    ...extraArgs,
    file,
  ]);
  if (!r.ok || !fs.existsSync(file) || fs.statSync(file).size === 0) return null;
  return fs.readFileSync(file);
}

let wvCache;
function taggedWv() {
  if (wvCache === undefined) wvCache = makeWavpack(path.join(TMP, 'fixture-tagged.wv'));
  return wvCache;
}

test.after(() => {
  try {
    fs.rmSync(TMP, { recursive: true, force: true });
  } catch {
    /* временные файлы не критичны */
  }
});

// ---------------------------------------------------------------------------
// Синтетика: .ape
// ---------------------------------------------------------------------------

test('.ape: APEv2 с заголовком — scan находит поля, clean вырезает тег ровно до аудиоданных', () => {
  const audio = buildApeAudio();
  const bytes = toU8(Buffer.concat([audio, fullApeTag()]));
  const fields = scan(bytes);

  const byName = (n) => fields.find((f) => f.name === n);
  assert.equal(byName('Название (APEv2)')?.value, 'Test Title');
  assert.equal(byName('Название (APEv2)')?.risk, 'medium');
  assert.equal(byName('Исполнитель (APEv2)')?.value, 'Test Author');
  assert.equal(byName('Исполнитель (APEv2)')?.risk, 'high');
  assert.equal(byName('Альбом (APEv2)')?.value, 'Test Album');
  assert.equal(byName('Комментарий (APEv2)')?.value, 'Test Comment');
  assert.equal(byName('Год (APEv2)')?.value, '2020');
  assert.equal(byName('Жанр (APEv2)')?.value, 'Test Genre');
  assert.equal(byName('Номер трека (APEv2)')?.value, '3');
  const cover = byName('Обложка (APEv2)');
  assert.ok(cover, 'обложка должна попасть в отчёт');
  assert.equal(cover.kind, 'cover');
  assert.equal(cover.risk, 'low');
  assert.match(cover.value, /изображение, \d+ байт/);

  const copy = Uint8Array.from(bytes);
  const res = clean(bytes);
  assert.equal(res.status, 'cleaned');
  assert.match(res.message, /APEv2/);
  assert.deepEqual(bufOf(res.bytes), audio, 'результат — ровно аудиоданные, байт-в-байт');
  assert.deepEqual(bytes, copy, 'исходный массив не мутирован');
  assert.deepEqual(scan(res.bytes), []);
  assert.equal(clean(res.bytes).status, 'clean_noop');
});

test('.ape: APEv2 без заголовка (только футер) — тоже удаляется', () => {
  const audio = buildApeAudio();
  const tag = buildApev2([{ key: 'Title', value: 'Test Title' }, { key: 'Artist', value: 'Test Author' }], { header: false });
  const bytes = toU8(Buffer.concat([audio, tag]));
  const fields = scan(bytes);
  assert.equal(fields.find((f) => f.name === 'Название (APEv2)')?.value, 'Test Title');
  assert.equal(fields.find((f) => f.name === 'Исполнитель (APEv2)')?.risk, 'high');
  const res = clean(bytes);
  assert.equal(res.status, 'cleaned');
  assert.deepEqual(bufOf(res.bytes), audio);
  assert.deepEqual(scan(res.bytes), []);
});

test('.ape: APEv2 + ID3v1 — удаляются оба тега', () => {
  const audio = buildApeAudio();
  const bytes = toU8(Buffer.concat([audio, fullApeTag(), buildId3v1()]));
  const fields = scan(bytes);
  assert.ok(fields.some((f) => f.name === 'Название (APEv2)'));
  assert.ok(fields.some((f) => f.name === 'Название (ID3v1)'), 'ID3v1 тоже должен попасть в отчёт');
  assert.equal(fields.find((f) => f.name === 'Исполнитель (ID3v1)')?.risk, 'high');
  const res = clean(bytes);
  assert.equal(res.status, 'cleaned');
  assert.match(res.message, /APEv2/);
  assert.match(res.message, /ID3v1/);
  assert.deepEqual(bufOf(res.bytes), audio);
  assert.deepEqual(scan(res.bytes), []);
});

test('.ape: только ID3v1 (без APE) — удаляется', () => {
  const audio = buildApeAudio();
  const bytes = toU8(Buffer.concat([audio, buildId3v1({ title: 'Only V1', artist: 'V1 Artist' })]));
  const fields = scan(bytes);
  assert.equal(fields.find((f) => f.name === 'Название (ID3v1)')?.value, 'Only V1');
  const res = clean(bytes);
  assert.equal(res.status, 'cleaned');
  assert.deepEqual(bufOf(res.bytes), audio);
  assert.deepEqual(scan(res.bytes), []);
});

test('.ape: ведущий ID3v2 + APEv2 — удаляются оба', () => {
  const audio = buildApeAudio();
  const bytes = toU8(Buffer.concat([buildId3v2(), audio, fullApeTag()]));
  const fields = scan(bytes);
  assert.ok(fields.some((f) => f.name === 'Исполнитель' && f.value === 'V2 Artist'), 'ID3v2 в начале должен попасть в отчёт');
  assert.ok(fields.some((f) => f.name === 'Название (APEv2)' && f.value === 'Test Title'));
  const res = clean(bytes);
  assert.equal(res.status, 'cleaned');
  assert.match(res.message, /ID3v2/);
  assert.deepEqual(bufOf(res.bytes), audio, 'остались только аудиоданные, начиная с «MAC »');
  assert.deepEqual(scan(res.bytes), []);
});

test('.ape: без тегов — scan пуст, clean → clean_noop', () => {
  const audio = buildApeAudio();
  const bytes = toU8(audio);
  assert.deepEqual(scan(bytes), []);
  const res = clean(bytes);
  assert.equal(res.status, 'clean_noop');
  assert.equal(res.bytes, null);
});

test('.ape: APEv1 (версия 1000) — попадает в отчёт и удаляется', () => {
  const audio = buildApeAudio();
  const tag = buildApev2([{ key: 'Title', value: 'Old Tag' }], { header: false, version: 1000 });
  const bytes = toU8(Buffer.concat([audio, tag]));
  const fields = scan(bytes);
  assert.equal(fields.length, 1);
  assert.equal(fields[0].name, 'Тег APEv1');
  assert.equal(fields[0].risk, 'medium');
  const res = clean(bytes);
  assert.equal(res.status, 'cleaned');
  assert.match(res.message, /APEv1/);
  assert.deepEqual(bufOf(res.bytes), audio);
  assert.deepEqual(scan(res.bytes), []);
});

// ---------------------------------------------------------------------------
// Синтетика: WavPack и ошибки
// ---------------------------------------------------------------------------

test('WavPack (синтетика): APEv2 удаляется, блоки звука байт-в-байт', () => {
  const audio = buildWavpackAudio(3);
  const bytes = toU8(Buffer.concat([audio, fullApeTag()]));
  const fields = scan(bytes);
  assert.equal(fields.find((f) => f.name === 'Исполнитель (APEv2)')?.risk, 'high');
  const res = clean(bytes);
  assert.equal(res.status, 'cleaned');
  assert.deepEqual(bufOf(res.bytes), audio);
  assert.deepEqual(scan(res.bytes), []);
});

test('WavPack: тег, залезающий на аудиоблоки, — ошибка clean (файл не портится)', () => {
  const audio = buildWavpackAudio(1); // 32 + 64 = 96 байт
  assert.equal(audio.length, 96);
  // футер врёт, что тег начинается на 46-м байте — внутри аудиоблока
  const fakeFooter = apeBlock(82, 1, 0);
  const bytes = toU8(Buffer.concat([audio, fakeFooter]));
  assert.throws(() => clean(bytes), /пересекается с аудиоданными/, 'clean должен отказаться резать звук');
  // и ничего не вернуть наружу
  let thrown = false;
  try {
    clean(bytes);
  } catch (e) {
    thrown = true;
    assert.match(e.message, /WavPack/);
  }
  assert.ok(thrown);
});

test('APEv2: обрезанный/битый футер — понятная ошибка в scan и clean', () => {
  const audio = buildApeAudio();
  const good = Buffer.concat([audio, buildApev2([{ key: 'Title', value: 'Test Title' }])]);

  const badSize = Buffer.from(good);
  badSize.writeUInt32LE(0xfffffff0, badSize.length - 32 + 12); // размер тега больше файла
  assert.throws(() => scan(toU8(badSize)), /повреждён/);
  assert.throws(() => clean(toU8(badSize)), /повреждён/);

  const badVersion = Buffer.from(good);
  badVersion.writeUInt32LE(999, badVersion.length - 32 + 8); // неизвестная версия APE
  assert.throws(() => scan(toU8(badVersion)), /повреждён/);
  assert.throws(() => clean(toU8(badVersion)), /повреждён/);

  // то же, но с ID3v1 в конце — футер APE всё равно проверяется
  const withV1 = Buffer.concat([good, buildId3v1()]);
  withV1.writeUInt32LE(0xfffffff0, withV1.length - 128 - 32 + 12);
  assert.throws(() => scan(toU8(withV1)), /повреждён/);
  assert.throws(() => clean(toU8(withV1)), /повреждён/);
});

test('APEv2: размер в футере меньше 32 байт — ошибка', () => {
  const audio = buildApeAudio();
  const tag = buildApev2([{ key: 'Title', value: 'Test Title' }]);
  tag.writeUInt32LE(16, tag.length - 32 + 12);
  assert.throws(() => clean(toU8(Buffer.concat([audio, tag]))), /повреждён/);
});

test('ape/wv: чужие данные — понятная ошибка, а не падение', () => {
  const cases = [
    new Uint8Array(0),
    Uint8Array.from([1, 2, 3, 4, 5]),
    new Uint8Array(200),
    toU8(Buffer.from('just a plain text file, not audio at all', 'latin1')),
    toU8(Buffer.from('MAC\u0000' + 'x'.repeat(100), 'latin1')), // нет пробела в сигнатуре
    Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46]), // JPEG
  ];
  for (const bytes of cases) {
    assert.throws(() => scan(bytes), /не Monkey's Audio \/ WavPack/);
    assert.throws(() => clean(bytes), /не Monkey's Audio \/ WavPack/);
  }
});

test('ape/wv: scan/clean требуют Uint8Array', () => {
  assert.throws(() => scan('строка'), TypeError);
  assert.throws(() => clean(undefined), TypeError);
});

test('ape/wv: файл только из ведущего ID3v2 и «MAC »-заголовка не превращается в мусор', () => {
  // после ID3v2 идёт всего 8 байт «MAC »-заголовка — аудиоданных нет,
  // но теги вырезаются корректно, а не «в минус»
  const audio = buildApeAudio(0);
  const bytes = toU8(Buffer.concat([buildId3v2(), audio, buildId3v1()]));
  const res = clean(bytes);
  assert.equal(res.status, 'cleaned');
  assert.deepEqual(bufOf(res.bytes), audio);
  assert.deepEqual(scan(res.bytes), []);
});

// ---------------------------------------------------------------------------
// Реальный WavPack (ffmpeg)
// ---------------------------------------------------------------------------

test('.wv (ffmpeg): scan находит APEv2-теги', { skip: HAS_FFMPEG ? false : 'ffmpeg не найден в PATH' }, () => {
  const buf = taggedWv();
  assert.ok(buf, 'ffmpeg не смог создать WavPack');
  assert.equal(buf.subarray(0, 4).toString('latin1'), 'wvpk', 'сигнатура WavPack');
  const fields = scan(toU8(buf));
  const byName = (n) => fields.find((f) => f.name === n);
  assert.equal(byName('Название (APEv2)')?.value, 'Test Title');
  assert.equal(byName('Название (APEv2)')?.risk, 'medium');
  assert.equal(byName('Исполнитель (APEv2)')?.value, 'Test Author');
  assert.equal(byName('Исполнитель (APEv2)')?.risk, 'high');
  assert.equal(byName('Альбом (APEv2)')?.value, 'Test Album');
  assert.equal(byName('Комментарий (APEv2)')?.value, 'Test Comment');
  assert.equal(byName('Год (APEv2)')?.value, '2020', 'ffmpeg пишет год как date — поле должно называться по-русски');
  assert.equal(byName('Жанр (APEv2)')?.value, 'Test Genre');
  const enc = byName('Программа кодирования (APEv2)');
  assert.ok(enc && /^Lavf/.test(enc.value));
  assert.equal(enc.risk, 'medium');
  for (const f of fields) assert.ok(['high', 'medium', 'low'].includes(f.risk));
});

test('.wv (ffmpeg): clean вырезает тег, звук и длительность прежние (ffprobe/ffmpeg)', { skip: HAS_FFMPEG && HAS_FFPROBE ? false : 'нет ffmpeg/ffprobe в PATH' }, () => {
  const buf = taggedWv();
  assert.ok(buf);
  const src = path.join(TMP, 'fixture-tagged.wv');
  const dst = path.join(TMP, 'fixture-tagged-clean.wv');
  const original = toU8(buf);
  const copy = Uint8Array.from(original);

  const res = clean(original);
  assert.equal(res.status, 'cleaned');
  assert.match(res.message, /APEv2/);
  assert.ok(res.bytes.length < original.length);
  assert.deepEqual(original, copy, 'исходный массив не мутирован');
  assert.deepEqual(scan(res.bytes), [], 'после очистки полей нет');
  fs.writeFileSync(dst, res.bytes);

  const before = probe(src);
  const after = probe(dst);
  assert.ok(before && after, 'ffprobe должен прочитать оба файла');
  assert.equal(after.format.format_name, 'wv');
  assert.equal(after.streams[0].codec_name, 'wavpack');
  assert.equal(after.format.duration, before.format.duration);
  assert.deepEqual(after.format.tags || {}, {}, 'в очищенном файле тегов нет');
  assert.equal(decodedMd5(dst), decodedMd5(src), 'декодированный звук совпадает байт-в-байт');
  // очищенный файл — ровно блоки wvpk без хвоста
  assert.equal(res.bytes.length, stripTrailingApe(buf).length);
  assert.deepEqual(bufOf(res.bytes), stripTrailingApe(buf));

  assert.equal(clean(res.bytes).status, 'clean_noop');
});

test('.wv (ffmpeg): файл без тегов — scan пуст, clean → clean_noop', { skip: HAS_FFMPEG ? false : 'ffmpeg не найден в PATH' }, () => {
  const buf = taggedWv();
  assert.ok(buf);
  const noTags = toU8(stripTrailingApe(buf));
  assert.deepEqual(scan(noTags), []);
  const res = clean(noTags);
  assert.equal(res.status, 'clean_noop');
  assert.equal(res.bytes, null);
});

test('.wv (ffmpeg): APEv2 + ID3v1 — удаляются оба, звук на месте', { skip: HAS_FFMPEG && HAS_FFPROBE ? false : 'нет ffmpeg/ffprobe в PATH' }, () => {
  const buf = taggedWv();
  assert.ok(buf);
  const audio = stripTrailingApe(buf);
  const bytes = toU8(Buffer.concat([audio, buildId3v1({ title: 'V1 Title' })]));
  const fields = scan(bytes);
  assert.ok(fields.some((f) => f.name === 'Название (ID3v1)'));
  const res = clean(bytes);
  assert.equal(res.status, 'cleaned');
  assert.match(res.message, /ID3v1/);
  assert.deepEqual(bufOf(res.bytes), audio);
  assert.deepEqual(scan(res.bytes), []);

  fs.mkdirSync(TMP, { recursive: true });
  const dst = path.join(TMP, 'fixture-id3v1-clean.wv');
  fs.writeFileSync(dst, res.bytes);
  const after = probe(dst);
  assert.ok(after, 'ffprobe должен прочитать очищенный файл');
  assert.equal(after.format.format_name, 'wv');
  assert.equal(decodedMd5(dst), decodedMd5(path.join(TMP, 'fixture-tagged.wv')));
});

test('.wv (ffmpeg): ведущий ID3v2 перед wvpk — удаляется, файл остаётся играбельным', { skip: HAS_FFMPEG && HAS_FFPROBE ? false : 'нет ffmpeg/ffprobe в PATH' }, () => {
  const buf = taggedWv();
  assert.ok(buf);
  const bytes = toU8(Buffer.concat([buildId3v2(), buf]));
  const fields = scan(bytes);
  assert.ok(fields.some((f) => f.name === 'Название' && f.value === 'V2 Title'));
  assert.ok(fields.some((f) => f.name === 'Название (APEv2)'));
  const res = clean(bytes);
  assert.equal(res.status, 'cleaned');
  assert.deepEqual(bufOf(res.bytes), stripTrailingApe(buf));
  assert.deepEqual(scan(res.bytes), []);

  fs.mkdirSync(TMP, { recursive: true });
  const dst = path.join(TMP, 'fixture-id3v2-clean.wv');
  fs.writeFileSync(dst, res.bytes);
  const after = probe(dst);
  assert.ok(after);
  assert.equal(after.format.format_name, 'wv');
  assert.equal(after.format.duration, '0.400000');
  assert.equal(decodedMd5(dst), decodedMd5(path.join(TMP, 'fixture-tagged.wv')));
});
