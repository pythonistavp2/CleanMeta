/**
 * Тесты определения формата (`src/detect.js`): таблица `FORMATS`, `detectFormat`, `listFormats`.
 * Фикстуры — статические файлы из `tests/fixtures/`; сигнатуры без фикстур собираются прямо в тесте.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { detectFormat, listFormats } from '../src/detect.js';

const FIXTURES_DIR = join(dirname(fileURLToPath(import.meta.url)), 'fixtures');

// ---------------------------------------------------------------------------
// Вспомогательные функции
// ---------------------------------------------------------------------------

/** Читает фикстуру как Uint8Array. */
function fixture(name) {
  return new Uint8Array(readFileSync(join(FIXTURES_DIR, name)));
}

/** Определяет формат фикстуры (имя файла передаётся — как в реальном сценарии). */
function detectFixture(name) {
  return detectFormat(fixture(name), name);
}

/** Строка Latin-1 → байты. */
function latin1(text) {
  const out = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) out[i] = text.charCodeAt(i) & 0xff;
  return out;
}

/** N нулевых байт. */
function zeros(n) {
  return new Uint8Array(n);
}

/** Склейка байтовых частей. */
function concat(...parts) {
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let pos = 0;
  for (const p of parts) {
    out.set(p, pos);
    pos += p.length;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Фикстуры: поддерживаемые форматы
// ---------------------------------------------------------------------------

test('detect: изображения JPEG / PNG / WebP / GIF по фикстурам', () => {
  for (const name of ['photo.jpg', 'clean.jpg', 'truncated.jpg', 'icc_only.jpg']) {
    const r = detectFixture(name);
    assert.equal(r.id, 'jpeg', name);
    assert.equal(r.family, 'image', name);
    assert.equal(r.support, 'full', name);
  }
  for (const name of ['photo.png', 'clean.png', 'icc_only.png']) {
    const r = detectFixture(name);
    assert.equal(r.id, 'png', name);
    assert.equal(r.support, 'full', name);
  }
  for (const name of ['photo.webp', 'clean.webp', 'icc_only.webp']) {
    const r = detectFixture(name);
    assert.equal(r.id, 'webp', name);
    assert.equal(r.support, 'full', name);
  }
  for (const name of ['photo.gif', 'clean.gif']) {
    const r = detectFixture(name);
    assert.equal(r.id, 'gif', name);
    assert.equal(r.support, 'full', name);
  }
});

test('detect: TIFF — обычный, big-endian, multi-page, миниатюра, только ICC', () => {
  for (const name of ['photo.tif', 'clean.tif', 'bigendian.tif', 'multi.tif', 'thumb.tif', 'icc_only.tif']) {
    const r = detectFixture(name);
    assert.equal(r.id, 'tiff', name);
    assert.equal(r.family, 'tiff', name);
    assert.equal(r.support, 'full', name);
  }
});

test('detect: PDF — обычный, повреждённый и зашифрованный', () => {
  for (const name of ['doc.pdf', 'broken.pdf', 'encrypted.pdf']) {
    const r = detectFixture(name);
    assert.equal(r.id, 'pdf', name);
    assert.equal(r.family, 'pdf', name);
    assert.equal(r.support, 'full', name);
  }
});

test('detect: OOXML (docx/xlsx/pptx), ODF и обычный ZIP', () => {
  for (const name of ['doc.docx', 'book.xlsx', 'slides.pptx', 'doc_tracked.docx']) {
    const r = detectFixture(name);
    assert.equal(r.id, 'ooxml', name);
    assert.equal(r.family, 'ooxml', name);
    assert.equal(r.support, 'full', name);
  }
  const odt = detectFixture('doc.odt');
  assert.equal(odt.id, 'odf');
  assert.equal(odt.family, 'odf');
  assert.equal(odt.support, 'full');

  const zip = detectFixture('archive.zip');
  assert.equal(zip.id, 'zip');
  assert.equal(zip.family, 'zip');
  assert.equal(zip.support, 'full');
});

test('detect: SVG — по содержимому, содержимое важнее расширения', () => {
  for (const name of ['icon.svg', 'clean.svg']) {
    const r = detectFixture(name);
    assert.equal(r.id, 'svg', name);
    assert.equal(r.family, 'svg', name);
    assert.equal(r.support, 'full', name);
  }
  assert.equal(detectFormat(fixture('icon.svg'), 'icon.txt').id, 'svg', 'SVG с именем .txt всё равно SVG');
  assert.notEqual(detectFormat(fixture('notes.txt'), 'notes.svg').id, 'svg', '.svg с текстом — не SVG');
});

test('detect: аудио и видео-контейнеры по фикстурам (mp3, flac, ogg, mp4, wav, aiff, wma)', () => {
  for (const name of ['tags.mp3', 'clean.mp3']) {
    const r = detectFixture(name);
    assert.equal(r.id, 'mp3', name);
    assert.equal(r.family, 'audio', name);
    assert.equal(r.support, 'full', name);
  }
  for (const name of ['tags.flac', 'clean.flac']) {
    const r = detectFixture(name);
    assert.equal(r.id, 'flac', name);
    assert.equal(r.family, 'audio', name);
    assert.equal(r.support, 'full', name);
  }
  for (const name of ['tags.ogg', 'clean.ogg', 'tags.opus', 'clean.opus']) {
    const r = detectFixture(name);
    assert.equal(r.id, 'ogg', name);
    assert.equal(r.family, 'audio', name);
    assert.equal(r.support, 'full', name);
  }
  for (const name of ['tags.mp4', 'tags.mov', 'tags.m4a', 'clean.mp4', 'clean.m4a']) {
    const r = detectFixture(name);
    assert.equal(r.id, 'mp4', name);
    assert.equal(r.family, 'mp4', name);
    assert.equal(r.support, 'full', name);
  }
  for (const name of ['tags.wav', 'clean.wav']) {
    const r = detectFixture(name);
    assert.equal(r.id, 'wav', name);
    assert.equal(r.family, 'audio', name);
    assert.equal(r.support, 'full', name);
  }
  for (const name of ['tags.aiff', 'clean.aiff']) {
    const r = detectFixture(name);
    assert.equal(r.id, 'aiff', name);
    assert.equal(r.family, 'audio', name);
    assert.equal(r.support, 'full', name);
  }
  const wma = detectFixture('fake.wma');
  assert.equal(wma.id, 'wma');
  assert.equal(wma.family, 'audio');
  assert.equal(wma.support, 'full');
});

test('detect: MKV и WebM по фикстурам (разные label)', () => {
  for (const name of ['tags.mkv', 'clean.mkv']) {
    const r = detectFixture(name);
    assert.equal(r.id, 'mkv', name);
    assert.equal(r.label, 'MKV, WebM', name);
    assert.equal(r.family, 'mkv', name);
    assert.equal(r.support, 'full', name);
  }
  for (const name of ['tags.webm', 'clean.webm']) {
    const r = detectFixture(name);
    assert.equal(r.id, 'mkv', name);
    assert.equal(r.label, 'WebM', name);
    assert.equal(r.family, 'mkv', name);
    assert.equal(r.support, 'full', name);
  }
});

test('detect: текстовые файлы по расширению — support none', () => {
  for (const [name, ext] of [['notes.txt', 'txt'], ['data.json', 'json'], ['page.html', 'html']]) {
    const r = detectFixture(name);
    assert.equal(r.id, 'text', name);
    assert.equal(r.family, 'text', name);
    assert.equal(r.support, 'none', name);
    assert.match(r.label, new RegExp(`\\(\\.${ext}\\)$`), name);
  }
  // расширение .txt сильнее эвристики: нулевые байты в текстовом файле → text
  assert.equal(detectFormat(Uint8Array.from([0x00, 0x01, 0x02]), 'readme.txt').id, 'text');
  // но сигнатура формата сильнее расширения: JPEG с именем .txt — всё равно JPEG
  assert.equal(detectFormat(Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0x00]), 'photo.txt').id, 'jpeg');
});

// ---------------------------------------------------------------------------
// Фикстуры: неподдерживаемые и generic
// ---------------------------------------------------------------------------

test('detect: неподдерживаемые форматы из фикстур — support none', () => {
  const cases = [
    ['fake.7z', /7z/],
    ['fake.rar', /RAR/],
    ['fake.heic', /HEIC|HEIF/],
    ['fake.avif', /AVIF/],
    ['fake.psd', /PSD/],
    ['fake.exe', /EXE|исполняем/i],
    ['fake.iso', /ISO/],
    ['fake.ole.doc', /Office|OLE2/i],
  ];
  for (const [name, labelRe] of cases) {
    const r = detectFixture(name);
    assert.equal(r.id, 'unsupported', name);
    assert.equal(r.family, 'unsupported', name);
    assert.equal(r.support, 'none', name);
    assert.match(r.label, labelRe, name);
  }
});

test('detect: generic — пустой файл и бинарь без сигнатур (support partial)', () => {
  const empty = detectFixture('empty.bin');
  assert.equal(empty.id, 'generic');
  assert.equal(empty.family, 'generic');
  assert.equal(empty.support, 'partial');
  assert.equal(empty.label, 'Пустой файл');
  assert.equal(empty.note, 'Файл пуст');

  // unknown.bin: случайные байты + встроенные XMP/EXIF/ID3v1 — сигнатур форматов нет,
  // поэтому файл уходит в generic-эвристику
  for (const name of ['unknown.bin', 'unknown_clean.bin']) {
    const r = detectFixture(name);
    assert.equal(r.id, 'generic', name);
    assert.equal(r.family, 'generic', name);
    assert.equal(r.support, 'partial', name);
    assert.equal(r.label, 'Неизвестные форматы', name);
  }
});

test('detect: garbage.bin (300 случайных байт) — generic, а не text', () => {
  // В файле много нулевых/управляющих байт: доля «плохих» байт намного выше порога 2%,
  // поэтому текстовой эвристикой (isTextLike) файл не считается и попадает в generic.
  const garbage = fixture('garbage.bin');
  assert.equal(garbage.length, 300);
  const r = detectFixture('garbage.bin');
  assert.equal(r.id, 'generic');
  assert.equal(r.support, 'partial');
  // с расширением .txt то же содержимое становится текстом: расширение из TEXT_EXTS сильнее эвристики
  assert.equal(detectFormat(garbage, 'garbage.txt').id, 'text');
});

test('detect: unknown_id3.bin (бинарь с ID3v2-заголовком) определяется как mp3', () => {
  const r = detectFixture('unknown_id3.bin');
  assert.equal(r.id, 'mp3');
  assert.equal(r.family, 'audio');
  assert.equal(r.support, 'full');
});

// ---------------------------------------------------------------------------
// Синтетические сигнатуры
// ---------------------------------------------------------------------------

const ASF_HEADER = [0x30, 0x26, 0xb2, 0x75, 0x8e, 0x66, 0xcf, 0x11];

test('detect: WMA (ASF) — аудио поддерживается, видео .wmv — нет', () => {
  const bytes = concat(Uint8Array.from(ASF_HEADER), zeros(200));

  const wma = detectFormat(bytes, 'track.wma');
  assert.equal(wma.id, 'wma');
  assert.equal(wma.family, 'audio');
  assert.equal(wma.support, 'full');
  assert.equal(wma.label, 'WMA (ASF)');
  assert.equal(detectFormat(bytes, 'track.asf').id, 'wma', '.asf — тоже WMA-аудио');
  assert.equal(detectFormat(bytes).id, 'wma', 'расширение не обязательно');

  const wmv = detectFormat(bytes, 'movie.wmv');
  assert.equal(wmv.id, 'unsupported');
  assert.equal(wmv.support, 'none');
  assert.match(wmv.label, /WMV/);
});

test('detect: Monkey\'s Audio и WavPack определяются как ape', () => {
  const mac = detectFormat(concat(latin1('MAC '), zeros(200)), 'track.ape');
  assert.equal(mac.id, 'ape');
  assert.equal(mac.family, 'audio');
  assert.equal(mac.support, 'full');
  assert.equal(mac.label, 'Monkey\'s Audio (APE)');

  const wv = detectFormat(concat(latin1('wvpk'), zeros(200)), 'track.wv');
  assert.equal(wv.id, 'ape');
  assert.equal(wv.family, 'audio');
  assert.equal(wv.support, 'full');
  assert.equal(wv.label, 'WavPack');
});

test('detect: ID3v2-заголовок → mp3; ID3 + wvpk/MAC/fLaC → ape/flac', () => {
  const id3 = latin1('ID3\x03\x00\x00\x00\x00\x00\x00'); // ID3v2.3, размер тега 0
  assert.equal(id3.length, 10);

  const mp3 = detectFormat(concat(id3, zeros(64)), 'track.mp3');
  assert.equal(mp3.id, 'mp3');
  assert.equal(mp3.family, 'audio');
  assert.equal(mp3.support, 'full');

  const wvpk = detectFormat(concat(id3, latin1('wvpk'), zeros(64)), 'track.mp3');
  assert.equal(wvpk.id, 'ape');
  assert.equal(wvpk.label, 'WavPack');

  const mac = detectFormat(concat(id3, latin1('MAC '), zeros(64)), 'track.mp3');
  assert.equal(mac.id, 'ape');
  assert.equal(mac.label, 'Monkey\'s Audio (APE)');

  const flac = detectFormat(concat(id3, latin1('fLaC'), zeros(64)), 'track.mp3');
  assert.equal(flac.id, 'flac');
  assert.equal(flac.support, 'full');
});

test('detect: PDF по сигнатуре в первых 1 КБ, в том числе с мусором в начале', () => {
  assert.equal(detectFormat(latin1('%PDF-1.7\n'), 'document.bin').id, 'pdf');
  assert.equal(detectFormat(concat(latin1('%PDF-1.4'), zeros(32)), 'document').id, 'pdf');
  const withPrefix = concat(latin1('мусор-в-начале '), latin1('%PDF-1.5'), latin1('\n%%EOF'));
  assert.equal(detectFormat(withPrefix, 'document.bin').id, 'pdf');
});

test('detect: ftyp-бренды — isom → mp4, heic/mif1/avif/crx → unsupported', () => {
  const ftyp = (brand) => concat(zeros(4), latin1(`ftyp${brand}`), zeros(20));

  const mp4 = detectFormat(ftyp('isom'), 'video.mp4');
  assert.equal(mp4.id, 'mp4');
  assert.equal(mp4.family, 'mp4');
  assert.equal(mp4.support, 'full');
  assert.equal(detectFormat(ftyp('mp42'), 'video.bin').id, 'mp4');
  assert.equal(detectFormat(ftyp('qt  '), 'video.mov').id, 'mp4');

  for (const brand of ['heic', 'mif1']) {
    const r = detectFormat(ftyp(brand), 'photo.heic');
    assert.equal(r.id, 'unsupported', brand);
    assert.equal(r.support, 'none', brand);
    assert.match(r.label, /HEIC|HEIF/, brand);
  }
  const avif = detectFormat(ftyp('avif'), 'photo.avif');
  assert.equal(avif.id, 'unsupported');
  assert.equal(avif.support, 'none');
  assert.match(avif.label, /AVIF/);

  const crx = detectFormat(ftyp('crx '), 'photo.cr3');
  assert.equal(crx.id, 'unsupported');
  assert.equal(crx.support, 'none');
  assert.match(crx.label, /CR3|Canon RAW/);
});

test('detect: EBML — webm → mkv (WebM), matroska → mkv, неизвестный EBML → unsupported', () => {
  const ebml = Uint8Array.from([0x1a, 0x45, 0xdf, 0xa3]);

  const webm = detectFormat(concat(ebml, zeros(4), latin1('webm'), zeros(64)), 'clip.webm');
  assert.equal(webm.id, 'mkv');
  assert.equal(webm.family, 'mkv');
  assert.equal(webm.support, 'full');
  assert.equal(webm.label, 'WebM');

  const mkv = detectFormat(concat(ebml, zeros(4), latin1('matroska'), zeros(64)), 'clip.mkv');
  assert.equal(mkv.id, 'mkv');
  assert.equal(mkv.support, 'full');
  assert.equal(mkv.label, 'MKV, WebM');

  const unknownEbml = detectFormat(concat(ebml, zeros(64)), 'clip.mkv');
  assert.equal(unknownEbml.id, 'unsupported', 'EBML без webm/matroska в первых 128 байтах не поддерживается');
  assert.equal(unknownEbml.support, 'none');
});

test('detect: архивы RAR и 7z — unsupported', () => {
  const rar = detectFormat(concat(Uint8Array.from([0x52, 0x61, 0x72, 0x21, 0x1a, 0x07, 0x00]), zeros(64)), 'archive.rar');
  assert.equal(rar.id, 'unsupported');
  assert.equal(rar.support, 'none');
  assert.match(rar.label, /RAR/);

  const sevenZip = detectFormat(concat(Uint8Array.from([0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c]), zeros(64)), 'archive.7z');
  assert.equal(sevenZip.id, 'unsupported');
  assert.equal(sevenZip.support, 'none');
  assert.match(sevenZip.label, /7z/);
});

test('detect: контейнеры FORM (AIFF) и RIFF (WAVE, AVI)', () => {
  const aiff = detectFormat(concat(latin1('FORM'), zeros(4), latin1('AIFF'), zeros(64)), 'track.aiff');
  assert.equal(aiff.id, 'aiff');
  assert.equal(aiff.family, 'audio');
  assert.equal(aiff.support, 'full');

  const aifc = detectFormat(concat(latin1('FORM'), zeros(4), latin1('AIFC'), zeros(64)), 'track.aifc');
  assert.equal(aifc.id, 'aiff');

  const wav = detectFormat(concat(latin1('RIFF'), zeros(4), latin1('WAVE'), zeros(64)), 'track.wav');
  assert.equal(wav.id, 'wav');
  assert.equal(wav.family, 'audio');
  assert.equal(wav.support, 'full');

  const avi = detectFormat(concat(latin1('RIFF'), zeros(4), latin1('AVI '), zeros(64)), 'clip.avi');
  assert.equal(avi.id, 'unsupported');
  assert.equal(avi.support, 'none');
  assert.match(avi.label, /AVI/);
});

test('detect: OggS → ogg; SQLite → unsupported; MZ + валидный PE → unsupported', () => {
  const ogg = detectFormat(concat(latin1('OggS'), zeros(64)), 'track.ogg');
  assert.equal(ogg.id, 'ogg');
  assert.equal(ogg.family, 'audio');
  assert.equal(ogg.support, 'full');

  const sqlite = detectFormat(concat(latin1('SQLite format 3\x00'), zeros(64)), 'data.sqlite');
  assert.equal(sqlite.id, 'unsupported');
  assert.equal(sqlite.support, 'none');
  assert.match(sqlite.label, /SQLite/);

  // MZ + e_lfanew = 0x40 → 'PE\0\0' на смещении 0x40 (валидный PE-заголовок)
  const pe = zeros(0x80);
  pe[0] = 0x4d;
  pe[1] = 0x5a;
  pe[0x3c] = 0x40;
  pe[0x40] = 0x50;
  pe[0x41] = 0x45;
  const exe = detectFormat(pe, 'program.bin');
  assert.equal(exe.id, 'unsupported');
  assert.equal(exe.support, 'none');
  assert.match(exe.label, /EXE|исполняем/i);

  // MZ без PE-заголовка — не исполняемый файл
  const mzOnly = zeros(0x80);
  mzOnly[0] = 0x4d;
  mzOnly[1] = 0x5a;
  assert.notEqual(detectFormat(mzOnly, 'program.bin').id, 'unsupported');
  assert.equal(detectFormat(mzOnly, 'program.bin').id, 'generic');
});

// ---------------------------------------------------------------------------
// listFormats()
// ---------------------------------------------------------------------------

const REQUIRED_IDS = [
  'jpeg', 'png', 'webp', 'gif', 'tiff', 'pdf', 'ooxml', 'odf', 'svg', 'zip',
  'mp3', 'flac', 'ogg', 'mp4', 'wav', 'aiff', 'wma', 'ape', 'mkv',
  'generic', 'unsupported', 'text',
];

test('listFormats: массив записей с ключами id/label/family/support/ext/note и без handler', () => {
  const formats = listFormats();
  assert.ok(Array.isArray(formats));
  assert.ok(formats.length >= REQUIRED_IDS.length);
  for (const f of formats) {
    assert.deepEqual(Object.keys(f).sort(), ['ext', 'family', 'id', 'label', 'note', 'support'], `ключи записи: ${f.id}`);
    assert.equal('handler' in f, false, `handler не должен отдаваться наружу: ${f.id}`);
    assert.equal(typeof f.id, 'string');
    assert.equal(typeof f.label, 'string');
    assert.equal(typeof f.family, 'string');
    assert.equal(typeof f.note, 'string');
    assert.ok(f.label.length > 0, `label: ${f.id}`);
    assert.ok(f.note.length > 0, `note: ${f.id}`);
    assert.ok(Array.isArray(f.ext), `ext — массив: ${f.id}`);
    for (const ext of f.ext) assert.equal(typeof ext, 'string', `расширение в ext: ${f.id}`);
  }
  const ids = formats.map((f) => f.id);
  assert.equal(new Set(ids).size, ids.length, 'id форматов уникальны');
  for (const id of REQUIRED_IDS) assert.ok(ids.includes(id), `в списке есть формат ${id}`);
});

test('listFormats: поддержка — generic partial, unsupported и text none, остальные full', () => {
  const byId = new Map(listFormats().map((f) => [f.id, f]));
  assert.equal(byId.get('generic').support, 'partial');
  assert.equal(byId.get('generic').family, 'generic');
  assert.equal(byId.get('generic').label, 'Неизвестные форматы');
  assert.equal(byId.get('unsupported').support, 'none');
  assert.equal(byId.get('text').support, 'none');

  for (const id of REQUIRED_IDS) {
    if (id === 'generic' || id === 'unsupported' || id === 'text') continue;
    assert.equal(byId.get(id).support, 'full', id);
  }
  for (const f of listFormats()) assert.ok(['full', 'partial', 'none'].includes(f.support), `support: ${f.id}`);

  assert.deepEqual(byId.get('wma').ext, ['wma', 'asf']);
  assert.deepEqual(byId.get('ape').ext, ['ape', 'wv']);
  assert.deepEqual(byId.get('mkv').ext, ['mkv', 'webm', 'mka']);
  assert.deepEqual(byId.get('generic').ext, [], 'у generic нет расширений');
  assert.equal(byId.get('unsupported').family, 'unsupported');
  assert.equal(byId.get('text').family, 'text');
});

test('listFormats: изменение возвращённых объектов не влияет на следующий вызов', () => {
  const first = listFormats();
  const jpeg = first.find((f) => f.id === 'jpeg');
  const generic = first.find((f) => f.id === 'generic');
  const originalLabel = jpeg.label;
  const originalExt = jpeg.ext.slice();

  jpeg.label = 'Испорчено';
  jpeg.ext.push('zzz');
  generic.support = 'full';
  first.pop();
  first.length = 0;

  const second = listFormats();
  assert.notEqual(second, first, 'каждый вызов возвращает новый массив');
  assert.ok(second.length >= REQUIRED_IDS.length);
  const jpeg2 = second.find((f) => f.id === 'jpeg');
  assert.equal(jpeg2.label, originalLabel);
  assert.deepEqual(jpeg2.ext, originalExt);
  assert.equal(second.find((f) => f.id === 'generic').support, 'partial');
  assert.equal(second.find((f) => f.id === 'text').support, 'none');
});

// ---------------------------------------------------------------------------
// detectFormat(): форма результата и граничные входы
// ---------------------------------------------------------------------------

test('detectFormat: возвращает {id,label,family,support,note} без handler', () => {
  const r = detectFormat(fixture('photo.jpg'), 'photo.jpg');
  assert.deepEqual(Object.keys(r).sort(), ['family', 'id', 'label', 'note', 'support']);
  assert.equal('handler' in r, false);
  assert.equal(r.id, 'jpeg');
  assert.equal(typeof r.label, 'string');
  assert.equal(typeof r.note, 'string');
  assert.ok(r.note.length > 0);
});

test('detectFormat: не бросает на пустом массиве, null и undefined', () => {
  for (const input of [new Uint8Array(0), null, undefined]) {
    let r;
    assert.doesNotThrow(() => { r = detectFormat(input); });
    assert.equal(r.id, 'generic');
    assert.equal(r.family, 'generic');
    assert.equal(r.support, 'partial');
    assert.equal(r.label, 'Пустой файл');
  }
  // пустой файл с текстовым расширением — всё равно «Пустой файл» (пустой массив проверяется раньше расширения)
  assert.equal(detectFormat(new Uint8Array(0), 'notes.txt').label, 'Пустой файл');
});
