/**
 * Структурные тесты обработчиков форматов CleanMeta Web.
 *
 * Проверяется не только «scan → 0 полей», но и сохранность полезного содержимого:
 * сжатые данные пикселей/аудио, части OOXML/ODF, записи ZIP, кадры GIF,
 * потоки страниц PDF — байт-в-байт. Всё идёт через публичный API
 * (`scanFile`/`cleanFile` из `src/index.js`), а результат разбирается
 * собственными минимальными парсерами (ниже) и независимыми инструментами:
 * Pillow/pypdf/Python (если есть) и ffprobe/ffmpeg (если есть в PATH).
 *
 * Особенности фикстур и текущего поведения, которые учтены в тестах:
 *  - TIFF дописывает новые IFD в конец файла, а старые структуры затирает нулями
 *    (ТЗ §5), поэтому результат немного больше исходного;
 *  - OOXML изменённые части пишутся без сжатия (stored), поэтому результат тоже
 *    может быть больше исходного (неизменённые части копируются как есть);
 *  - `unknown.bin` затирается на месте: размер результата равен исходному.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { scanFile, cleanFile } from '../src/index.js';
import { crc32 } from '../src/util/bytes.js';
import { readZip, readZipEntry, findEntry, DOS_DATE_1980, DOS_TIME_1980 } from '../src/util/zip.js';
import { getJSZip, getPDFLib } from '../src/libs.js';

// ---------------------------------------------------------------------------
// Окружение: фикстуры, временная папка, внешние инструменты
// ---------------------------------------------------------------------------

const FIXTURES = fileURLToPath(new URL('./fixtures/', import.meta.url));

/** Свежая копия фикстуры (мутация входных байт в тесте не влияет на другие тесты). */
function fixture(name) {
  return new Uint8Array(readFileSync(join(FIXTURES, name)));
}

let tmpDir = '';

before(() => {
  tmpDir = mkdtempSync(join(tmpdir(), 'cleanmeta-formats-'));
});

after(() => {
  if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
});

/** Записывает байты во временный файл (только системный temp, не проект). */
function tmpFile(name, bytes) {
  const p = join(tmpDir, name);
  writeFileSync(p, bytes);
  return p;
}

const HAS_FFMPEG = spawnSync('ffmpeg', ['-version'], { encoding: 'utf8' }).status === 0;
const HAS_FFPROBE = spawnSync('ffprobe', ['-version'], { encoding: 'utf8' }).status === 0;
const SKIP_FFPROBE = HAS_FFPROBE ? false : 'в PATH нет ffprobe';

function findPython() {
  for (const cmd of ['python', 'python3']) {
    const r = spawnSync(cmd, ['-c', 'import sys; sys.exit(0 if sys.version_info[0] >= 3 else 1)'], { encoding: 'utf8' });
    if (r.status === 0) return cmd;
  }
  return null;
}

const PYTHON = findPython();
const HAS_PIL = PYTHON ? spawnSync(PYTHON, ['-c', 'from PIL import Image'], { encoding: 'utf8' }).status === 0 : false;
const HAS_PYPDF = PYTHON ? spawnSync(PYTHON, ['-c', 'from pypdf import PdfReader'], { encoding: 'utf8' }).status === 0 : false;
const HAS_XML = PYTHON ? spawnSync(PYTHON, ['-c', 'import xml.etree.ElementTree'], { encoding: 'utf8' }).status === 0 : false;
const SKIP_PIL = HAS_PIL ? false : 'нужен Python с Pillow';
const SKIP_PYPDF = HAS_PYPDF ? false : 'нужен Python с pypdf';
const SKIP_XML = HAS_XML ? false : 'нужен Python (xml.etree)';

/** Запуск Python-скрипта (только ASCII-пути из temp). Возвращает разобранный JSON. */
function runPython(script, paths) {
  const r = spawnSync(PYTHON, ['-c', script, ...paths], { encoding: 'utf8' });
  assert.equal(r.status, 0, `Python завершился с ошибкой (status=${r.status}): ${(r.stderr || r.stdout || '').trim()}`);
  return JSON.parse(r.stdout);
}

/** Информация о файле от ffprobe: длительность, формат, кодеки потоков. */
function ffprobeInfo(file) {
  const r = spawnSync('ffprobe', [
    '-v', 'error',
    '-show_entries', 'format=duration,format_name',
    '-show_entries', 'stream=codec_name',
    '-of', 'json', file,
  ], { encoding: 'utf8' });
  assert.equal(r.status, 0, `ffprobe не прочитал ${file}: ${(r.stderr || '').trim()}`);
  const data = JSON.parse(r.stdout);
  return {
    duration: data.format && data.format.duration,
    formatName: data.format && data.format.format_name,
    codecs: (data.streams || []).map((s) => s.codec_name),
  };
}

/** ffmpeg декодирует файл без ошибок (файл действительно «играется»). */
function assertDecodes(file, label) {
  const r = spawnSync('ffmpeg', ['-v', 'error', '-i', file, '-f', 'null', '-'], { encoding: 'utf8' });
  assert.equal(r.status, 0, `${label}: ffmpeg не декодирует результат: ${(r.stderr || '').trim()}`);
}

function extOf(name) {
  return name.slice(name.lastIndexOf('.'));
}

// ---------------------------------------------------------------------------
// Байтовые хелперы
// ---------------------------------------------------------------------------

function u16le(b, o) {
  return (b[o] | (b[o + 1] << 8)) >>> 0;
}

function u32le(b, o) {
  return ((b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0);
}

function u32be(b, o) {
  return (((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0);
}

function bytesEqual(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function concatBytes(parts) {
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

/** Latin-1 (байт → символ 1:1), без перекодировки. */
function latin1(bytes, start = 0, end = bytes.length) {
  let s = '';
  for (let i = start; i < end; i++) s += String.fromCharCode(bytes[i]);
  return s;
}

const UTF8_DECODER = new TextDecoder('utf-8');
function utf8(bytes) {
  return UTF8_DECODER.decode(bytes);
}

/** Поиск подстроки/последовательности байт. */
function findBytes(hay, needle, from = 0) {
  const pat = typeof needle === 'string'
    ? Uint8Array.from(needle, (ch) => ch.charCodeAt(0) & 0xff)
    : needle;
  const n = pat.length;
  if (n === 0) return Math.max(0, from);
  outer: for (let i = Math.max(0, from); i + n <= hay.length; i++) {
    for (let k = 0; k < n; k++) if (hay[i + k] !== pat[k]) continue outer;
    return i;
  }
  return -1;
}

// ---------------------------------------------------------------------------
// Общий инвариант очистки (ТЗ §4/§8)
// ---------------------------------------------------------------------------

/**
 * scan до → >0 полей; cleanFile → `cleaned`; reportAfter без полей;
 * вход не мутирован; размер результата по правилу `size`:
 *   'shrink' — не больше исходного (обычный случай);
 *   'same'   — равен исходному (эвристика unknown);
 *   'grow'   — допускается небольшой рост (TIFF: новые IFD в конец; OOXML: изменённые части без сжатия).
 */
function cleanOk(name, { options, formatId, size = 'shrink' } = {}) {
  const input = fixture(name);
  const snapshot = input.slice();
  const before = scanFile(input, name);
  assert.equal(before.error, null, `${name}: scan вернул ошибку: ${before.error}`);
  assert.ok(before.fields.length > 0, `${name}: scan до очистки должен найти поля`);
  if (formatId) assert.equal(before.formatId, formatId, `${name}: формат определён неверно`);

  const res = cleanFile(input, name, options);
  assert.equal(res.status, 'cleaned', `${name}: неожиданный статус ${res.status} (${res.message})`);
  assert.ok(res.bytes instanceof Uint8Array, `${name}: результат должен быть Uint8Array`);
  assert.ok(res.bytes !== input, `${name}: результат не должен быть тем же массивом`);
  assert.ok(res.reportAfter, `${name}: нет reportAfter`);
  assert.equal(res.reportAfter.error, null, `${name}: reportAfter.error = ${res.reportAfter.error}`);
  assert.equal(
    res.reportAfter.fields.length,
    0,
    `${name}: после очистки остались поля: ${res.reportAfter.fields.map((f) => f.name).join(', ')}`,
  );
  assert.equal(res.reportAfter.formatId, before.formatId, `${name}: формат результата изменился`);
  assert.ok(bytesEqual(input, snapshot), `${name}: входные байты мутированы`);

  if (size === 'shrink') {
    assert.ok(res.bytes.length <= input.length, `${name}: результат больше исходного (${res.bytes.length} > ${input.length})`);
  } else if (size === 'same') {
    assert.equal(res.bytes.length, input.length, `${name}: размер результата должен совпадать с исходным`);
  } else if (size === 'grow') {
    assert.ok(res.bytes.length <= input.length + 1024, `${name}: результат вырос слишком сильно (${res.bytes.length} против ${input.length})`);
  } else {
    assert.fail(`неизвестный режим размера: ${size}`);
  }
  return { input, before, res, out: res.bytes };
}

// ---------------------------------------------------------------------------
// Собственные парсеры контейнеров (независимые от src/formats/*)
// ---------------------------------------------------------------------------

// --- JPEG ---

/** Конец энтропийных данных: позиция 0xFF следующего за ними маркера. */
function jpegEntropyEnd(bytes, from) {
  let p = from;
  while (p < bytes.length) {
    if (bytes[p] !== 0xff) { p++; continue; }
    let q = p + 1;
    while (q < bytes.length && bytes[q] === 0xff) q++;
    if (q >= bytes.length) break;
    const m = bytes[q];
    if (m === 0x00 || (m >= 0xd0 && m <= 0xd7)) { p = q + 1; continue; }
    return p;
  }
  return -1;
}

/** Сегменты JPEG до EOI: {marker, start, end, payloadStart, payloadEnd, entropyEnd?}. */
function jpegSegments(bytes) {
  assert.ok(bytes.length > 4 && bytes[0] === 0xff && bytes[1] === 0xd8, 'JPEG: нет сигнатуры SOI');
  const segments = [];
  let p = 2;
  let guard = 0;
  while (p < bytes.length) {
    assert.ok(guard++ < 10000, 'JPEG: слишком много сегментов');
    assert.equal(bytes[p], 0xff, `JPEG: ожидался маркер по смещению ${p}`);
    let q = p;
    while (q < bytes.length && bytes[q] === 0xff) q++;
    const marker = bytes[q];
    const start = p;
    const afterMarker = q + 1;
    if (marker === 0xd9) {
      segments.push({ marker, start, end: afterMarker });
      return { segments, eoiEnd: afterMarker, trailingStart: afterMarker };
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      segments.push({ marker, start, end: afterMarker });
      p = afterMarker;
      continue;
    }
    const len = (bytes[afterMarker] << 8) | bytes[afterMarker + 1];
    assert.ok(len >= 2, 'JPEG: некорректная длина сегмента');
    const payloadStart = afterMarker + 2;
    const payloadEnd = afterMarker + len;
    assert.ok(payloadEnd <= bytes.length, 'JPEG: сегмент выходит за конец файла');
    if (marker === 0xda) {
      const entropyEnd = jpegEntropyEnd(bytes, payloadEnd);
      assert.ok(entropyEnd > 0, 'JPEG: не найден конец энтропийных данных');
      segments.push({ marker, start, end: payloadEnd, payloadStart, payloadEnd, entropyEnd });
      p = entropyEnd;
      continue;
    }
    segments.push({ marker, start, end: payloadEnd, payloadStart, payloadEnd });
    p = payloadEnd;
  }
  throw new Error('JPEG: не найден маркер EOI');
}

/** Сегменты, которые обработчик обязан оставить (APP0/APP14, ICC при keepIcc, таблицы, кадр, SOS, EOI). */
function jpegExpectedKept(seg, bytes, keepIcc) {
  const m = seg.marker;
  if (m === 0xe1 || m === 0xfe) return false; // APP1 (EXIF/XMP), COM
  if (m === 0xe2) return keepIcc && latin1(bytes, seg.payloadStart, seg.payloadStart + 12) === 'ICC_PROFILE\u0000';
  if (m >= 0xe3 && m <= 0xef) return false; // APP3..APP15, включая APP13 (IPTC/Photoshop)
  return true;
}

// --- PNG ---

function pngChunks(bytes) {
  assert.deepEqual(Array.from(bytes.subarray(0, 8)), [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 'PNG: нет сигнатуры');
  const out = [];
  let p = 8;
  while (p + 12 <= bytes.length) {
    const length = u32be(bytes, p);
    const type = latin1(bytes, p + 4, p + 8);
    const dataStart = p + 8;
    const dataEnd = dataStart + length;
    assert.ok(dataEnd + 4 <= bytes.length, `PNG: чанк ${type} выходит за конец файла`);
    out.push({
      type,
      start: p,
      dataStart,
      dataEnd,
      data: bytes.subarray(dataStart, dataEnd),
      crc: u32be(bytes, dataEnd),
      end: dataEnd + 4,
    });
    p = dataEnd + 4;
    if (type === 'IEND') break;
  }
  return out;
}

// --- WebP ---

function webpChunks(bytes) {
  assert.equal(latin1(bytes, 0, 4), 'RIFF', 'WebP: нет RIFF');
  assert.equal(latin1(bytes, 8, 12), 'WEBP', 'WebP: нет WEBP');
  const out = [];
  let p = 12;
  while (p + 8 <= bytes.length) {
    const fourcc = latin1(bytes, p, p + 4);
    const size = u32le(bytes, p + 4);
    const dataStart = p + 8;
    const dataEnd = dataStart + size;
    assert.ok(dataEnd <= bytes.length, `WebP: чанк ${fourcc} выходит за конец файла`);
    out.push({ fourcc, start: p, dataStart, dataEnd, end: dataEnd + (size & 1) });
    p = dataEnd + (size & 1);
  }
  return out;
}

// --- GIF ---

/** Трейлер XMP-блока GIF: 0x01, 0xFF…0x01, 0x00 (257 байт). */
const GIF_XMP_TRAILER = (() => {
  const t = new Uint8Array(257);
  t[0] = 0x01;
  for (let i = 0; i < 255; i++) t[1 + i] = 0xff - i;
  t[256] = 0x00;
  return t;
})();

/** Блоки GIF: {headerEnd, blocks:[{kind:'image'|'comment'|'xmp'|'app'|'gce'|'ext'|'trailer', start, end}]}. */
function gifBlocks(bytes) {
  assert.ok(/^GIF8[79]a$/.test(latin1(bytes, 0, 6)), 'GIF: неверная сигнатура');
  const packed = bytes[10];
  const headerEnd = 13 + ((packed & 0x80) ? 3 * (1 << ((packed & 0x07) + 1)) : 0);
  const blocks = [];
  const skipSubBlocks = (pos) => {
    let q = pos;
    while (q < bytes.length) {
      const size = bytes[q];
      q += 1;
      if (size === 0) return q;
      q += size;
      assert.ok(q <= bytes.length, 'GIF: подблок выходит за конец файла');
    }
    throw new Error('GIF: не найден терминатор подблоков');
  };
  let p = headerEnd;
  while (p < bytes.length) {
    const start = p;
    const introducer = bytes[p];
    if (introducer === 0x3b) {
      blocks.push({ kind: 'trailer', start, end: p + 1 });
      p += 1;
      break;
    }
    if (introducer === 0x2c) {
      // Дескриптор изображения + локальная палитра (если есть) + LZW min code + подблоки
      const imgPacked = bytes[p + 9];
      let q = p + 10;
      if (imgPacked & 0x80) q += 3 * (1 << ((imgPacked & 0x07) + 1));
      q += 1; // LZW minimum code size
      q = skipSubBlocks(q);
      blocks.push({ kind: 'image', start, end: q });
      p = q;
      continue;
    }
    assert.equal(introducer, 0x21, `GIF: неизвестный блок 0x${introducer.toString(16)} по смещению ${p}`);
    const label = bytes[p + 1];
    if (label === 0xfe) {
      const q = skipSubBlocks(p + 2);
      blocks.push({ kind: 'comment', start, end: q });
      p = q;
      continue;
    }
    if (label === 0xf9) {
      const q = skipSubBlocks(p + 2);
      blocks.push({ kind: 'gce', start, end: q });
      p = q;
      continue;
    }
    if (label === 0xff) {
      const appId = latin1(bytes, p + 3, p + 14);
      if (appId === 'XMP DataXMP') {
        const t = findBytes(bytes, GIF_XMP_TRAILER, p + 14);
        assert.ok(t > 0, 'GIF: не найден трейлер XMP-блока');
        const q = t + GIF_XMP_TRAILER.length;
        blocks.push({ kind: 'xmp', appId, start, end: q });
        p = q;
        continue;
      }
      const q = skipSubBlocks(p + 3 + 11);
      blocks.push({ kind: 'app', appId, start, end: q });
      p = q;
      continue;
    }
    const q = skipSubBlocks(p + 2);
    blocks.push({ kind: 'ext', label, start, end: q });
    p = q;
  }
  return { headerEnd, blocks };
}

// --- RIFF/WAVE, FORM/AIFF ---

function riffChunks(bytes) {
  assert.equal(latin1(bytes, 0, 4), 'RIFF', 'RIFF: нет сигнатуры');
  const formType = latin1(bytes, 8, 12);
  const chunks = [];
  let p = 12;
  while (p + 8 <= bytes.length) {
    const id = latin1(bytes, p, p + 4);
    const size = u32le(bytes, p + 4);
    const dataStart = p + 8;
    const dataEnd = dataStart + size;
    assert.ok(dataEnd <= bytes.length, `RIFF: чанк ${id} выходит за конец файла`);
    chunks.push({ id, start: p, dataStart, dataEnd, end: dataEnd + (size & 1), data: bytes.subarray(dataStart, dataEnd) });
    p = dataEnd + (size & 1);
  }
  return { formType, declaredSize: u32le(bytes, 4), chunks };
}

function formChunks(bytes) {
  assert.equal(latin1(bytes, 0, 4), 'FORM', 'AIFF: нет FORM');
  const formType = latin1(bytes, 8, 12);
  assert.ok(formType === 'AIFF' || formType === 'AIFC', 'AIFF: неверный тип формы');
  const chunks = [];
  let p = 12;
  while (p + 8 <= bytes.length) {
    const id = latin1(bytes, p, p + 4);
    const size = u32be(bytes, p + 4);
    const dataStart = p + 8;
    const dataEnd = dataStart + size;
    assert.ok(dataEnd <= bytes.length, `AIFF: чанк ${JSON.stringify(id)} выходит за конец файла`);
    chunks.push({ id, start: p, dataStart, dataEnd, end: dataEnd + (size & 1), data: bytes.subarray(dataStart, dataEnd) });
    p = dataEnd + (size & 1);
  }
  return { formType, declaredSize: u32be(bytes, 4), chunks };
}

// --- FLAC ---

function flacBlocks(bytes) {
  assert.equal(latin1(bytes, 0, 4), 'fLaC', 'FLAC: нет сигнатуры fLaC');
  const blocks = [];
  let p = 4;
  while (p + 4 <= bytes.length) {
    const header = bytes[p];
    const isLast = (header & 0x80) !== 0;
    const type = header & 0x7f;
    const length = (bytes[p + 1] << 16) | (bytes[p + 2] << 8) | bytes[p + 3];
    const dataStart = p + 4;
    const dataEnd = dataStart + length;
    assert.ok(dataEnd <= bytes.length, 'FLAC: блок выходит за конец файла');
    blocks.push({ type, isLast, start: p, dataStart, dataEnd });
    p = dataEnd;
    if (isLast) break;
  }
  return { blocks, audioStart: p };
}

// --- OGG (свой CRC: полином 0x04C11DB7, MSB-first, init 0, без финального XOR) ---

const OGG_CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let r = (i << 24) >>> 0;
    for (let k = 0; k < 8; k++) r = (r & 0x80000000) ? (((r << 1) ^ 0x04c11db7) >>> 0) : ((r << 1) >>> 0);
    t[i] = r >>> 0;
  }
  return t;
})();

function oggCrc(bytes) {
  let crc = 0;
  for (let i = 0; i < bytes.length; i++) {
    crc = ((crc << 8) ^ OGG_CRC_TABLE[((crc >>> 24) & 0xff) ^ bytes[i]]) >>> 0;
  }
  return crc >>> 0;
}

/** Страницы OGG: {offset, end, headerType, granule (BigInt), serial, seq, storedCrc, payloadStart, payloadEnd}. */
function oggPages(bytes) {
  const pages = [];
  let p = 0;
  while (p + 27 <= bytes.length) {
    if (latin1(bytes, p, p + 4) !== 'OggS') break;
    assert.equal(bytes[p + 4], 0, 'OGG: неожиданная версия страницы');
    const headerType = bytes[p + 5];
    let granule = 0n;
    for (let i = 7; i >= 0; i--) granule = (granule << 8n) | BigInt(bytes[p + 6 + i]);
    const serial = u32le(bytes, p + 14);
    const seq = u32le(bytes, p + 18);
    const storedCrc = u32le(bytes, p + 22);
    const nSeg = bytes[p + 26];
    let dataLen = 0;
    for (let i = 0; i < nSeg; i++) dataLen += bytes[p + 27 + i];
    const payloadStart = p + 27 + nSeg;
    const end = payloadStart + dataLen;
    assert.ok(end <= bytes.length, 'OGG: страница выходит за конец файла');
    pages.push({ offset: p, end, headerType, granule, serial, seq, storedCrc, payloadStart, payloadEnd: end });
    p = end;
  }
  return pages;
}

/** CRC страницы OGG (поле CRC обнуляется перед подсчётом; хранится little-endian). */
function oggPageCrcOk(bytes, page) {
  const copy = bytes.slice(page.offset, page.end);
  copy[22] = 0;
  copy[23] = 0;
  copy[24] = 0;
  copy[25] = 0;
  return oggCrc(copy) === page.storedCrc;
}

// --- MP3 ---

/** Полный размер ID3v2 в начале файла (заголовок + тело + футер при флаге 0x10). */
function id3v2TotalSize(bytes) {
  if (bytes.length < 10 || latin1(bytes, 0, 3) !== 'ID3') return 0;
  const flags = bytes[5];
  const size = ((bytes[6] & 0x7f) << 21) | ((bytes[7] & 0x7f) << 14) | ((bytes[8] & 0x7f) << 7) | (bytes[9] & 0x7f);
  return 10 + size + ((flags & 0x10) ? 10 : 0);
}

/** Первый фрейм-синк MPEG (`FF Ex`) начиная с позиции from. */
function findFrameSync(bytes, from) {
  for (let i = from; i + 1 < bytes.length; i++) {
    if (bytes[i] === 0xff && (bytes[i + 1] & 0xe0) === 0xe0) return i;
  }
  return -1;
}

// --- SVG ---

function countTags(text, tag) {
  return (text.match(new RegExp(`<${tag}[\\s>/]`, 'g')) || []).length;
}

// ---------------------------------------------------------------------------
// Python-скрипты независимой проверки (только ASCII, без двойных кавычек)
// ---------------------------------------------------------------------------

const PY_IMAGES = `
import sys, json, hashlib
from PIL import Image

def describe(p):
    im = Image.open(p)
    d = {'size': list(im.size), 'mode': im.mode}
    try:
        d['exif_keys'] = sorted(int(k) for k in im.getexif().keys())
    except Exception:
        d['exif_keys'] = None
    try:
        n = im.n_frames
    except Exception:
        n = 1
    d['n_frames'] = n
    frames = []
    for i in range(n):
        im.seek(i)
        frames.append(hashlib.sha256(im.tobytes()).hexdigest())
    d['frames'] = frames
    return d

print(json.dumps({p: describe(p) for p in sys.argv[1:]}))
`;

const PY_GIF = `
import sys, json, hashlib
from PIL import Image
out = {}
for p in sys.argv[1:]:
    im = Image.open(p)
    frames = []
    for i in range(im.n_frames):
        im.seek(i)
        frames.append(hashlib.sha256(im.tobytes()).hexdigest())
    out[p] = {'n_frames': im.n_frames, 'size': list(im.size), 'mode': im.mode, 'frames': frames}
print(json.dumps(out))
`;

const PY_PDF = `
import sys, json
from pypdf import PdfReader
out = {}
for p in sys.argv[1:]:
    r = PdfReader(p)
    info = {
        'pages': len(r.pages),
        'metadata': dict(r.metadata) if r.metadata else None,
        'root_keys': sorted(str(k) for k in r.trailer['/Root'].keys()),
        'trailer_keys': sorted(str(k) for k in r.trailer.keys()),
        'texts': [],
        'mediaboxes': [],
    }
    for pg in r.pages:
        info['texts'].append(pg.extract_text() or '')
        info['mediaboxes'].append([float(x) for x in pg.mediabox])
    out[p] = info
print(json.dumps(out, default=str))
`;

const PY_XML = `
import sys, json, xml.etree.ElementTree as ET
out = {}
for p in sys.argv[1:]:
    try:
        root = ET.parse(p).getroot()
        ns = '{http://www.w3.org/2000/svg}'
        counts = {}
        for tag in ['rect', 'circle', 'path', 'text', 'g']:
            counts[tag] = len(root.findall('.//' + ns + tag))
        out[p] = {'ok': True, 'tag': root.tag, 'counts': counts}
    except Exception as e:
        out[p] = {'ok': False, 'error': type(e).__name__ + ': ' + str(e)}
print(json.dumps(out))
`;

/** Пишет файлы во временную папку и отдаёт разбор Pillow по каждому. */
function inspectImages(items) {
  const paths = items.map((it) => tmpFile(it.name, it.bytes));
  const info = runPython(PY_IMAGES, paths);
  return paths.map((p) => info[p]);
}

// ===========================================================================
// 1. JPEG
// ===========================================================================

test('JPEG (photo.jpg): сжатые данные (SOS → EOI) и сохранённые сегменты байт-в-байт', () => {
  const { input, out } = cleanOk('photo.jpg', { formatId: 'jpeg' });
  const j0 = jpegSegments(input);
  const j1 = jpegSegments(out);

  const sos0 = j0.segments.find((s) => s.marker === 0xda);
  const sos1 = j1.segments.find((s) => s.marker === 0xda);
  const eoi0 = j0.segments.find((s) => s.marker === 0xd9);
  const eoi1 = j1.segments.find((s) => s.marker === 0xd9);
  assert.ok(sos0 && sos1 && eoi0 && eoi1, 'в обоих файлах должны быть SOS и EOI');

  // Энтропийный поток + маркер EOI
  const scan0 = input.subarray(sos0.payloadEnd, eoi0.end);
  const scan1 = out.subarray(sos1.payloadEnd, eoi1.end);
  assert.ok(scan0.length > 500, 'в фикстуре должны быть реальные сжатые данные');
  assert.ok(scan1.length === scan0.length, `длина сжатых данных изменилась: ${scan1.length} против ${scan0.length}`);
  assert.ok(bytesEqual(scan0, scan1), 'сжатые данные изображения должны совпадать байт-в-байт');

  // Все сегменты, которые обработчик обязан сохранить, совпадают по байтам и порядку
  const kept0 = j0.segments.filter((s) => jpegExpectedKept(s, input, true));
  assert.equal(j1.segments.length, kept0.length, 'в результате должны остаться только разрешённые сегменты');
  for (let i = 0; i < kept0.length; i++) {
    const a = kept0[i];
    const b = j1.segments[i];
    assert.equal(b.marker, a.marker, `порядок сегментов изменён на позиции ${i}`);
    assert.ok(
      bytesEqual(input.subarray(a.start, a.end), out.subarray(b.start, b.end)),
      `сегмент 0x${a.marker.toString(16)} должен совпадать байт-в-байт`,
    );
  }
  assert.ok(kept0.some((s) => s.marker === 0xc4), 'таблицы Хаффмана (DHT) на месте');
  assert.ok(kept0.some((s) => s.marker === 0xc0), 'заголовок кадра (SOF0) на месте');
});

test('JPEG (photo.jpg): APP1/APP13/COM удалены, APP2 ICC_PROFILE сохранён при keepIcc:true', () => {
  const { input, out } = cleanOk('photo.jpg', { formatId: 'jpeg' });
  const j0 = jpegSegments(input);
  const j1 = jpegSegments(out);

  // В исходнике метаданные-сегменты есть
  assert.ok(j0.segments.some((s) => s.marker === 0xe1), 'в фикстуре должен быть APP1 (EXIF/XMP)');
  assert.ok(j0.segments.some((s) => s.marker === 0xfe), 'в фикстуре должен быть COM');

  for (const seg of j1.segments) {
    assert.notEqual(seg.marker, 0xe1, 'APP1 (EXIF/XMP) остался');
    assert.notEqual(seg.marker, 0xed, 'APP13 (IPTC/Photoshop) остался');
    assert.notEqual(seg.marker, 0xfe, 'COM остался');
    assert.ok(!(seg.marker >= 0xe3 && seg.marker <= 0xef), `APP-сегмент 0x${seg.marker.toString(16)} остался`);
  }
  const icc0 = j0.segments.find((s) => s.marker === 0xe2
    && latin1(input, s.payloadStart, s.payloadStart + 12) === 'ICC_PROFILE\u0000');
  const icc1 = j1.segments.find((s) => s.marker === 0xe2
    && latin1(out, s.payloadStart, s.payloadStart + 12) === 'ICC_PROFILE\u0000');
  assert.ok(icc0, 'в исходнике должен быть APP2 ICC_PROFILE');
  assert.ok(icc1, 'ICC (APP2 ICC_PROFILE) должен сохраниться при keepIcc:true');
  assert.ok(
    bytesEqual(input.subarray(icc0.start, icc0.end), out.subarray(icc1.start, icc1.end)),
    'ICC-профиль должен совпадать байт-в-байт',
  );

  const text = latin1(out);
  for (const needle of ['Test Author', '<?xpacket', 'Exif\u0000\u0000', 'http://ns.adobe.com/xap']) {
    assert.ok(!text.includes(needle), `в результате осталось «${needle}»`);
  }
});

test('JPEG (photo.jpg) keepIcc:false: ICC удалён, результат совпадает с эталоном clean.jpg', () => {
  const { input, out } = cleanOk('photo.jpg', { formatId: 'jpeg', options: { keepIcc: false } });
  const withIcc = cleanOk('photo.jpg', { formatId: 'jpeg' });
  const j0 = jpegSegments(input);
  const j1 = jpegSegments(out);

  assert.ok(!j1.segments.some((s) => s.marker === 0xe2), 'APP2 (ICC) должен быть удалён при keepIcc:false');
  assert.ok(out.length < withIcc.out.length, 'без ICC результат должен быть меньше');

  // Сжатые данные по-прежнему байт-в-байт
  const sos0 = j0.segments.find((s) => s.marker === 0xda);
  const sos1 = j1.segments.find((s) => s.marker === 0xda);
  const eoi0 = j0.segments.find((s) => s.marker === 0xd9);
  const eoi1 = j1.segments.find((s) => s.marker === 0xd9);
  assert.ok(bytesEqual(input.subarray(sos0.payloadEnd, eoi0.end), out.subarray(sos1.payloadEnd, eoi1.end)));

  // Остальные сохранённые сегменты — как и ожидалось (без ICC)
  const kept0 = j0.segments.filter((s) => jpegExpectedKept(s, input, false));
  assert.equal(j1.segments.length, kept0.length);
  for (let i = 0; i < kept0.length; i++) {
    assert.equal(j1.segments[i].marker, kept0[i].marker);
    assert.ok(bytesEqual(input.subarray(kept0[i].start, kept0[i].end), out.subarray(j1.segments[i].start, j1.segments[i].end)));
  }
  assert.ok(bytesEqual(out, fixture('clean.jpg')), 'результат должен совпадать с эталоном clean.jpg');
});

// ===========================================================================
// 2. PNG
// ===========================================================================

test('PNG (photo.png): IDAT и IHDR байт-в-байт, CRC всех чанков результата корректен', () => {
  const { input, out } = cleanOk('photo.png', { formatId: 'png' });
  const c0 = pngChunks(input);
  const c1 = pngChunks(out);

  const idat0 = c0.filter((c) => c.type === 'IDAT');
  const idat1 = c1.filter((c) => c.type === 'IDAT');
  assert.ok(idat0.length > 0, 'в исходнике должен быть IDAT');
  assert.equal(idat1.length, idat0.length, 'число чанков IDAT изменилось');
  for (let i = 0; i < idat0.length; i++) {
    assert.ok(bytesEqual(idat0[i].data, idat1[i].data), `IDAT #${i} должен совпадать байт-в-байт`);
  }
  const ihdr0 = c0.find((c) => c.type === 'IHDR');
  const ihdr1 = c1.find((c) => c.type === 'IHDR');
  assert.ok(ihdr0 && ihdr1);
  assert.ok(bytesEqual(ihdr0.data, ihdr1.data), 'IHDR не должен изменяться');
  assert.equal(c1[0].type, 'IHDR');
  assert.equal(c1[c1.length - 1].type, 'IEND');

  for (const ch of c1) {
    assert.equal(crc32(out, ch.start + 4, ch.dataEnd), ch.crc, `неверный CRC чанка ${ch.type}`);
  }
});

test('PNG (photo.png): tEXt/iTXt/zTXt/eXIf/tIME удалены, iCCP сохранён при keepIcc:true', () => {
  const { input, out } = cleanOk('photo.png', { formatId: 'png' });
  const c0 = pngChunks(input);
  const c1 = pngChunks(out);

  assert.ok(c0.some((c) => c.type === 'tEXt'), 'в фикстуре должен быть tEXt');
  assert.ok(c0.some((c) => c.type === 'iCCP'), 'в фикстуре должен быть iCCP');
  for (const banned of ['tEXt', 'iTXt', 'zTXt', 'eXIf', 'tIME']) {
    assert.ok(!c1.some((c) => c.type === banned), `чанк ${banned} остался`);
  }
  const icc0 = c0.find((c) => c.type === 'iCCP');
  const icc1 = c1.find((c) => c.type === 'iCCP');
  assert.ok(icc1, 'iCCP должен сохраниться при keepIcc:true');
  assert.ok(bytesEqual(icc0.data, icc1.data), 'iCCP должен совпадать байт-в-байт');
});

test('PNG (photo.png): keepIcc:false удаляет iCCP; результаты совпадают с эталонами', () => {
  const def = cleanOk('photo.png', { formatId: 'png' });
  const noIcc = cleanOk('photo.png', { formatId: 'png', options: { keepIcc: false } });

  assert.ok(!pngChunks(noIcc.out).some((c) => c.type === 'iCCP'), 'iCCP должен быть удалён');
  assert.ok(noIcc.out.length < def.out.length, 'без ICC результат должен быть меньше');

  // Эталоны из fixtures: icc_only.png — та же картинка с ICC, clean.png — без ICC
  assert.ok(bytesEqual(def.out, fixture('icc_only.png')), 'keepIcc:true → эталон icc_only.png');
  assert.ok(bytesEqual(noIcc.out, fixture('clean.png')), 'keepIcc:false → эталон clean.png');
});

// ===========================================================================
// 3. WebP
// ===========================================================================

test('WebP (photo.webp): VP8 байт-в-байт, размер RIFF = длина − 8, ICCP сохранён', () => {
  const { input, out } = cleanOk('photo.webp', { formatId: 'webp' });
  assert.equal(latin1(out, 0, 4), 'RIFF');
  assert.equal(latin1(out, 8, 12), 'WEBP');
  assert.equal(u32le(out, 4), out.length - 8, 'размер RIFF должен равняться длине файла − 8');

  const c0 = webpChunks(input);
  const c1 = webpChunks(out);
  const vp0 = c0.find((c) => c.fourcc === 'VP8 ');
  const vp1 = c1.find((c) => c.fourcc === 'VP8 ');
  assert.ok(vp0 && vp1, 'в обоих файлах должен быть VP8 ');
  assert.ok(
    bytesEqual(input.subarray(vp0.start, vp0.end), out.subarray(vp1.start, vp1.end)),
    'сжатые данные VP8 должны совпадать байт-в-байт',
  );

  const icc0 = c0.find((c) => c.fourcc === 'ICCP');
  const icc1 = c1.find((c) => c.fourcc === 'ICCP');
  assert.ok(icc1, 'ICCP должен сохраниться при keepIcc:true');
  assert.ok(bytesEqual(input.subarray(icc0.start, icc0.end), out.subarray(icc1.start, icc1.end)), 'ICCP байт-в-байт');
  assert.equal(c1[c1.length - 1].end, out.length, 'чанки должны покрывать файл целиком');
});

test('WebP (photo.webp): флаги VP8X без EXIF/XMP, флаг ICC по keepIcc; EXIF/XMP-чанков нет', () => {
  const { input, out } = cleanOk('photo.webp', { formatId: 'webp' });
  const c0 = webpChunks(input);
  const c1 = webpChunks(out);
  const x0 = c0.find((c) => c.fourcc === 'VP8X');
  const x1 = c1.find((c) => c.fourcc === 'VP8X');
  assert.ok(x0 && x1, 'в обоих файлах должен быть VP8X');

  const flags0 = input[x0.dataStart];
  const flags1 = out[x1.dataStart];
  assert.equal(flags0 & 0x0c, 0x0c, 'в исходнике установлены флаги EXIF (0x08) и XMP (0x04)');
  assert.equal(flags1 & 0x08, 0, 'флаг EXIF должен быть сброшен');
  assert.equal(flags1 & 0x04, 0, 'флаг XMP должен быть сброшен');
  assert.equal(flags1, 0x20, 'при keepIcc:true остаётся только флаг ICC (0x20)');

  assert.ok(!c1.some((c) => c.fourcc === 'EXIF' || c.fourcc === 'XMP '), 'чанки EXIF/XMP должны быть удалены');
  assert.ok(c1.some((c) => c.fourcc === 'ICCP'), 'ICCP на месте');
  // Прочие байты VP8X (размер холста) не изменились
  assert.ok(
    bytesEqual(input.subarray(x0.dataStart + 1, x0.end), out.subarray(x1.dataStart + 1, x1.end)),
    'размер холста в VP8X не должен меняться',
  );
  assert.ok(bytesEqual(out, fixture('icc_only.webp')), 'результат должен совпадать с эталоном icc_only.webp');
});

test('WebP (photo.webp) keepIcc:false: флаги VP8X = 0x00, ICCP удалён, VP8 не изменён', () => {
  const { input, out } = cleanOk('photo.webp', { formatId: 'webp', options: { keepIcc: false } });
  const c0 = webpChunks(input);
  const c1 = webpChunks(out);
  const x1 = c1.find((c) => c.fourcc === 'VP8X');
  assert.ok(x1);
  assert.equal(out[x1.dataStart], 0x00, 'все флаги VP8X должны быть сброшены');
  assert.deepEqual(c1.map((c) => c.fourcc), ['VP8X', 'VP8 '], 'остаются только VP8X и VP8 ');
  const vp0 = c0.find((c) => c.fourcc === 'VP8 ');
  const vp1 = c1.find((c) => c.fourcc === 'VP8 ');
  assert.ok(bytesEqual(input.subarray(vp0.start, vp0.end), out.subarray(vp1.start, vp1.end)), 'VP8 байт-в-байт');
  assert.equal(u32le(out, 4), out.length - 8, 'размер RIFF = длина − 8');
});

// ===========================================================================
// 4. GIF
// ===========================================================================

test('GIF (photo.gif): кадры байт-в-байт, comment/XMP удалены, результат = clean.gif', () => {
  const { input, out } = cleanOk('photo.gif', { formatId: 'gif' });
  const g0 = gifBlocks(input);
  const g1 = gifBlocks(out);

  assert.ok(g0.blocks.some((b) => b.kind === 'comment'), 'в исходнике должен быть comment extension');
  assert.ok(g0.blocks.some((b) => b.kind === 'xmp'), 'в исходнике должен быть XMP app extension');
  assert.ok(!g1.blocks.some((b) => b.kind === 'comment'), 'comment extension остался');
  assert.ok(!g1.blocks.some((b) => b.kind === 'xmp'), 'XMP app extension остался');

  // Заголовок + логический экран + глобальная палитра
  assert.equal(g1.headerEnd, g0.headerEnd);
  assert.ok(bytesEqual(input.subarray(0, g0.headerEnd), out.subarray(0, g1.headerEnd)), 'заголовок GIF не изменён');

  // Кадры (дескриптор + LZW-данные) — байт-в-байт
  const images0 = g0.blocks.filter((b) => b.kind === 'image');
  const images1 = g1.blocks.filter((b) => b.kind === 'image');
  assert.ok(images0.length >= 2, 'в фикстуре должно быть 2 кадра');
  assert.equal(images1.length, images0.length, 'число кадров изменилось');
  for (let i = 0; i < images0.length; i++) {
    assert.ok(
      bytesEqual(input.subarray(images0[i].start, images0[i].end), out.subarray(images1[i].start, images1[i].end)),
      `кадр #${i} должен совпадать байт-в-байт`,
    );
  }

  // Все оставленные блоки (кадры, GCE, app) совпадают по байтам и порядку
  const kept0 = g0.blocks.filter((b) => b.kind !== 'comment' && b.kind !== 'xmp' && b.kind !== 'trailer');
  const kept1 = g1.blocks.filter((b) => b.kind !== 'trailer');
  assert.deepEqual(kept1.map((b) => b.kind), kept0.map((b) => b.kind));
  for (let i = 0; i < kept0.length; i++) {
    assert.ok(
      bytesEqual(input.subarray(kept0[i].start, kept0[i].end), out.subarray(kept1[i].start, kept1[i].end)),
      `блок ${kept0[i].kind} #${i} должен совпадать байт-в-байт`,
    );
  }

  // Результат в точности равен эталону clean.gif и заканчивается трейлером 0x3B
  assert.ok(bytesEqual(out, fixture('clean.gif')), 'результат должен совпадать с эталоном clean.gif');
  assert.equal(out[out.length - 1], 0x3b, 'файл должен заканчиваться трейлером GIF');
  assert.ok(!latin1(out).includes('Test Author'), 'XMP/комментарий не должен остаться');
});

test('GIF (photo.gif): результат открывается Pillow, 2 кадра, пиксели как у clean.gif', { skip: SKIP_PIL }, () => {
  const { out } = cleanOk('photo.gif', { formatId: 'gif' });
  const p0 = tmpFile('gif_ref_clean.gif', fixture('clean.gif'));
  const p1 = tmpFile('gif_result.gif', out);
  const info = runPython(PY_GIF, [p0, p1]);
  const ref = info[p0];
  const res = info[p1];
  assert.equal(res.n_frames, 2, 'должно быть 2 кадра');
  assert.deepEqual(res.size, ref.size);
  assert.equal(res.mode, ref.mode);
  assert.deepEqual(res.frames, ref.frames, 'пиксели кадров должны совпадать с эталоном clean.gif');
});

// ===========================================================================
// 5. TIFF
// ===========================================================================

/** Теги, которых не должно остаться в TIFF после очистки (EXIF/GPS/авторы/ПО/даты/встроенные блоки). */
const TIFF_FORBIDDEN_TAGS = [
  270, 271, 272, 305, 306, 315, 33432, // ImageDescription, Make, Model, Software, DateTime, Artist, Copyright
  34665, 34853, 40965, // ExifIFD, GPSIFD, InteropIFD
  700, 33723, 34377, 37724, // XMP, IPTC, Photoshop, Photoshop-блок
  18246, 18249, 40093, 40094, 40095, 40096, // рейтинги/Windows-теги
  36867, 36868, 36880, 36881, 36882, 37510, // даты/комментарии Exif
];

test('TIFF photo.tif: Pillow открывает, пиксели совпадают, EXIF/GPS-теги удалены, ICC сохранён', { skip: SKIP_PIL }, () => {
  const { input, out } = cleanOk('photo.tif', { formatId: 'tiff', size: 'grow' });
  const [orig, clean] = inspectImages([
    { name: 'tif_photo_orig.tif', bytes: input },
    { name: 'tif_photo_clean.tif', bytes: out },
  ]);

  assert.deepEqual(clean.size, orig.size, 'размер изображения изменился');
  assert.equal(clean.mode, orig.mode, 'цветовой режим изменился');
  assert.equal(clean.n_frames, 1, 'должен остаться 1 кадр');
  assert.deepEqual(clean.frames, orig.frames, 'пиксели до/после должны совпадать');

  assert.ok(orig.exif_keys.includes(34853), 'в исходнике должен быть GPS-IFD');
  assert.ok(orig.exif_keys.includes(34665), 'в исходнике должен быть Exif-IFD');
  assert.ok(orig.exif_keys.includes(34675), 'в исходнике должен быть ICC-тег');
  for (const tag of TIFF_FORBIDDEN_TAGS) {
    assert.ok(!clean.exif_keys.includes(tag), `тег ${tag} остался в результате`);
  }
  assert.ok(clean.exif_keys.includes(34675), 'ICC-тег (34675) должен сохраниться при keepIcc:true');
});

test('TIFF bigendian.tif (MM): открывается, пиксели совпадают, EXIF-теги удалены', { skip: SKIP_PIL }, () => {
  const { input, out } = cleanOk('bigendian.tif', { formatId: 'tiff', size: 'grow' });
  assert.equal(latin1(input, 0, 4), 'MM\u0000*', 'фикстура должна быть big-endian TIFF');
  const [orig, clean] = inspectImages([
    { name: 'tif_be_orig.tif', bytes: input },
    { name: 'tif_be_clean.tif', bytes: out },
  ]);

  assert.deepEqual(clean.size, orig.size);
  assert.equal(clean.n_frames, 1);
  assert.deepEqual(clean.frames, orig.frames, 'пиксели до/после должны совпадать');
  assert.ok(orig.exif_keys.includes(271) && orig.exif_keys.includes(272), 'в исходнике должны быть Make/Model');
  for (const tag of TIFF_FORBIDDEN_TAGS) {
    assert.ok(!clean.exif_keys.includes(tag), `тег ${tag} остался в результате`);
  }
});

test('TIFF multi.tif: после очистки Pillow видит 2 кадра, пиксели обоих совпадают', { skip: SKIP_PIL }, () => {
  const { input, out } = cleanOk('multi.tif', { formatId: 'tiff', size: 'grow' });
  const [orig, clean] = inspectImages([
    { name: 'tif_multi_orig.tif', bytes: input },
    { name: 'tif_multi_clean.tif', bytes: out },
  ]);

  assert.equal(orig.n_frames, 2, 'в исходнике 2 кадра');
  assert.equal(clean.n_frames, 2, 'после очистки должно остаться 2 кадра');
  assert.equal(clean.frames.length, 2);
  assert.deepEqual(clean.frames, orig.frames, 'пиксели обоих кадров должны совпадать');
  assert.deepEqual(clean.size, orig.size);
  for (const tag of TIFF_FORBIDDEN_TAGS) {
    assert.ok(!clean.exif_keys.includes(tag), `тег ${tag} остался в результате`);
  }
});

test('TIFF thumb.tif: превью-IFD удалён (Pillow видит 1 кадр), пиксели первого кадра совпадают', { skip: SKIP_PIL }, () => {
  const { input, out } = cleanOk('thumb.tif', { formatId: 'tiff', size: 'grow' });
  const [orig, clean] = inspectImages([
    { name: 'tif_thumb_orig.tif', bytes: input },
    { name: 'tif_thumb_clean.tif', bytes: out },
  ]);

  // У исходного thumb.tif n_frames падает (битый/нестандартный IFD превью) — скрипт берёт только кадр 0
  assert.equal(orig.frames.length, 1);
  assert.equal(clean.n_frames, 1, 'после очистки должен остаться 1 кадр (превью удалено)');
  assert.deepEqual(clean.frames, orig.frames, 'пиксели первого кадра должны совпадать');
  assert.deepEqual(clean.size, orig.size);
  for (const tag of TIFF_FORBIDDEN_TAGS) {
    assert.ok(!clean.exif_keys.includes(tag), `тег ${tag} остался в результате`);
  }
});

test('TIFF: строки метаданных в исходной области затёрты (нет Test Author/TestCam/TestSoft/дат)', () => {
  for (const name of ['photo.tif', 'bigendian.tif', 'multi.tif', 'thumb.tif']) {
    const { input, out } = cleanOk(name, { formatId: 'tiff', size: 'grow' });
    const before = latin1(input);
    const after = latin1(out);
    assert.ok(before.includes('Test Author'), `${name}: в исходнике должна быть строка Test Author`);
    for (const needle of ['Test Author', 'TestCam', 'TC-100', 'TestSoft', 'Test description', '2024:05:01']) {
      assert.ok(!after.includes(needle), `${name}: в результате осталось «${needle}»`);
    }
    // Текущее поведение: новые IFD дописываются в конец файла, старые структуры затираются нулями
    assert.ok(out.length > input.length, `${name}: файл должен немного вырасти (${out.length} против ${input.length})`);
    assert.equal(cleanFile(out, name.replace('.tif', '_clean.tif')).status, 'clean_noop', `${name}: повторная очистка должна быть noop`);
  }
});

test('TIFF keepIcc:false: ICC-тег (34675) удаляется, пиксели те же', { skip: SKIP_PIL }, () => {
  const def = cleanOk('photo.tif', { formatId: 'tiff', size: 'grow' });
  const noIcc = cleanOk('photo.tif', { formatId: 'tiff', size: 'grow', options: { keepIcc: false } });
  const [orig, cleanDef, cleanNoIcc] = inspectImages([
    { name: 'tif_icc_orig.tif', bytes: def.input },
    { name: 'tif_icc_keep.tif', bytes: def.out },
    { name: 'tif_icc_drop.tif', bytes: noIcc.out },
  ]);

  assert.ok(cleanDef.exif_keys.includes(34675), 'при keepIcc:true ICC-тег на месте');
  assert.ok(!cleanNoIcc.exif_keys.includes(34675), 'при keepIcc:false ICC-тег должен быть удалён');
  for (const tag of TIFF_FORBIDDEN_TAGS) {
    assert.ok(!cleanNoIcc.exif_keys.includes(tag), `тег ${tag} остался в результате`);
  }
  assert.deepEqual(cleanNoIcc.frames, orig.frames, 'пиксели должны совпадать');
  assert.ok(noIcc.out.length < def.out.length, 'без ICC результат должен быть меньше');
});

// ===========================================================================
// 6. PDF
// ===========================================================================

test('PDF (doc.pdf): pdf-lib открывает результат, 2 страницы, размеры страниц те же', async () => {
  const { input, out } = cleanOk('doc.pdf', { formatId: 'pdf' });
  const { PDFDocument } = getPDFLib();
  const doc0 = await PDFDocument.load(input);
  const doc1 = await PDFDocument.load(out);

  assert.equal(doc0.getPageCount(), 2);
  assert.equal(doc1.getPageCount(), 2, 'число страниц должно сохраниться');
  for (let i = 0; i < 2; i++) {
    assert.deepEqual(doc1.getPage(i).getSize(), doc0.getPage(i).getSize(), `размер страницы ${i} изменился`);
  }
  // pdf-lib для отсутствующих Producer/Creator подставляет свои значения по умолчанию,
  // поэтому проверяем только пользовательские поля (сырые байты — в отдельном тесте ниже)
  assert.equal(doc1.getTitle(), undefined, 'Title не должен вернуться');
  assert.equal(doc1.getAuthor(), undefined, 'Author не должен вернуться');
  assert.equal(doc1.getSubject(), undefined, 'Subject не должен вернуться');
  assert.equal(doc1.getKeywords(), undefined, 'Keywords не должен вернуться');
});

test('PDF (doc.pdf): pypdf — метаданных нет, /Metadata удалён, страницы и тексты те же', { skip: SKIP_PYPDF }, () => {
  const { input, out } = cleanOk('doc.pdf', { formatId: 'pdf' });
  const p0 = tmpFile('pdf_orig.pdf', input);
  const p1 = tmpFile('pdf_clean.pdf', out);
  const info = runPython(PY_PDF, [p0, p1]);
  const orig = info[p0];
  const clean = info[p1];

  assert.equal(orig.pages, 2);
  assert.equal(clean.pages, 2, 'число страниц изменилось');
  assert.ok(orig.metadata && orig.metadata['/Author'] === 'Test Author', 'в исходнике должен быть /Author');
  assert.equal(clean.metadata, null, 'метаданные (/Info) должны отсутствовать');
  assert.ok(orig.root_keys.includes('/Metadata'), 'в исходнике /Metadata есть');
  assert.ok(!clean.root_keys.includes('/Metadata'), '/Metadata должен быть удалён из каталога');
  assert.ok(!clean.trailer_keys.includes('/Info'), '/Info должен быть удалён из trailer');
  assert.deepEqual(clean.mediaboxes, orig.mediaboxes, 'размеры страниц изменились');
  assert.deepEqual(clean.texts, orig.texts, 'текст страниц изменился');
  assert.equal(clean.texts.join('').trim(), '', 'в этой фикстуре текстовых потоков нет');
});

test('PDF (doc.pdf): в результате нет /Info, /Metadata, XMP и строк Test Author/TestProducer', () => {
  const { input, out } = cleanOk('doc.pdf', { formatId: 'pdf' });
  const text = latin1(out);
  for (const needle of ['/Info', '/Metadata', '<?xpacket', 'Test Author', 'TestProducer', 'TestCreator', 'Test Title', 'CustomKey']) {
    assert.ok(!text.includes(needle), `в результате осталось «${needle}»`);
  }
  assert.ok(text.startsWith('%PDF-'), 'заголовок PDF на месте');
  assert.ok(text.includes('%%EOF'), 'маркер конца файла на месте');
  assert.ok(text.includes('/Type /Catalog') && text.includes('/Type /Pages'), 'структура каталога на месте');
  assert.equal((text.match(/\/Type \/Page\b/g) || []).length, 2, 'должно остаться ровно 2 объекта Page');

  const origText = latin1(input);
  assert.ok(origText.includes('/Info') && origText.includes('Test Author') && origText.includes('<?xpacket'));
});

// ===========================================================================
// 7. OOXML (docx/xlsx/pptx)
// ===========================================================================

test('OOXML DOCX: word/document.xml байт-в-байт, custom.xml удалён, core.xml пуст, app.xml без Company', async () => {
  const { input, out } = cleanOk('doc.docx', { formatId: 'ooxml', size: 'grow' });
  const JSZip = getJSZip();
  const z0 = await JSZip.loadAsync(input);
  const z1 = await JSZip.loadAsync(out);

  const doc0 = await z0.file('word/document.xml').async('uint8array');
  const doc1 = await z1.file('word/document.xml').async('uint8array');
  assert.ok(bytesEqual(doc0, doc1), 'word/document.xml должен совпадать байт-в-байт');

  // Сжатые байты неизменённой части скопированы как есть (без перепаковки)
  const rz0 = readZip(input);
  const rz1 = readZip(out);
  const e0 = findEntry(rz0, 'word/document.xml');
  const e1 = findEntry(rz1, 'word/document.xml');
  assert.equal(e1.compSize, e0.compSize, 'сжатый размер document.xml изменился');
  assert.ok(
    bytesEqual(input.subarray(e0.dataOffset, e0.dataOffset + e0.compSize), out.subarray(e1.dataOffset, e1.dataOffset + e1.compSize)),
    'сжатые байты document.xml должны быть скопированы без перепаковки',
  );

  assert.ok(!Object.keys(z1.files).includes('docProps/custom.xml'), 'docProps/custom.xml должен быть удалён');
  assert.equal(z1.file('docProps/custom.xml'), null);

  const core = await z1.file('docProps/core.xml').async('string');
  for (const tag of ['dc:title', 'dc:subject', 'dc:creator', 'cp:keywords', 'dc:description', 'cp:lastModifiedBy', 'cp:revision', 'dcterms:created', 'dcterms:modified', 'cp:category']) {
    assert.ok(!core.includes(`<${tag}`), `в core.xml остался элемент ${tag}`);
  }
  assert.ok(core.includes('cp:coreProperties'), 'каркас core.xml на месте');

  const app = await z1.file('docProps/app.xml').async('string');
  assert.ok(app.includes('<Application>TestOffice</Application>'), 'Application — не персональные данные, остаётся');
  assert.ok(app.includes('<Pages>1</Pages>'), 'остальные поля app.xml на месте');
  for (const tag of ['Company', 'Manager', 'HyperlinkBase', 'Template']) {
    assert.ok(!app.includes(`<${tag}>`), `в app.xml остался элемент ${tag}`);
  }

  const comments = await z1.file('word/comments.xml').async('string');
  assert.ok(comments.includes('Comment text'), 'текст комментария должен сохраниться');
  assert.ok(comments.includes('w:author="Author"'));
});

test('OOXML DOCX: нет упоминаний custom.xml; во всех частях нет Test Author/Test Editor/Test Company', async () => {
  const { out } = cleanOk('doc.docx', { formatId: 'ooxml', size: 'grow' });
  const JSZip = getJSZip();
  const z = await JSZip.loadAsync(out);

  const ct = await z.file('[Content_Types].xml').async('string');
  const rels = await z.file('_rels/.rels').async('string');
  assert.ok(!ct.includes('custom.xml'), '[Content_Types].xml всё ещё упоминает custom.xml');
  assert.ok(!/custom-properties/i.test(ct), 'в [Content_Types].xml остался тип custom-properties');
  assert.ok(!rels.includes('custom.xml'), '_rels/.rels всё ещё ссылается на custom.xml');
  assert.ok(!/custom-properties/i.test(rels), 'в _rels/.rels осталась связь custom-properties');
  // Остальные связи и типы на месте
  assert.ok(ct.includes('/word/document.xml') && ct.includes('/docProps/core.xml') && ct.includes('/docProps/app.xml'));
  assert.ok(rels.includes('word/document.xml') && rels.includes('docProps/core.xml') && rels.includes('docProps/app.xml'));

  for (const name of Object.keys(z.files)) {
    if (z.files[name].dir) continue;
    const text = await z.file(name).async('string');
    for (const needle of ['Test Author', 'Test Editor', 'Test Company', 'Test Manager', 'TestTemplate']) {
      assert.ok(!text.includes(needle), `${name}: осталась строка «${needle}»`);
    }
  }
});

test('OOXML DOCX: даты записей ZIP = 1980-01-01, нет комментариев и extra-полей', async () => {
  const { out } = cleanOk('doc.docx', { formatId: 'ooxml', size: 'grow' });
  const z = readZip(out);
  assert.equal(z.comment, '', 'комментарий архива должен быть удалён');
  assert.equal(z.commentBytes.length, 0);
  for (const e of z.entries) {
    assert.equal(e.modDate, DOS_DATE_1980, `${e.name}: дата должна быть 1980-01-01`);
    assert.equal(e.modTime, DOS_TIME_1980, `${e.name}: время должно быть 00:00:00`);
    assert.equal(e.entryComment, '', `${e.name}: комментарий записи должен быть удалён`);
    assert.equal(e.extraLen, 0, `${e.name}: extra-поле в каталоге должно отсутствовать`);
    assert.equal(e.localExtraLen, 0, `${e.name}: extra-поле в локальном заголовке должно отсутствовать`);
  }
  // То же через вендорный JSZip (дата из DOS-полей строится как UTC): 1980-01-01T00:00:00Z
  const zip = await getJSZip().loadAsync(out);
  for (const name of Object.keys(zip.files)) {
    const d = zip.files[name].date;
    assert.equal(d.getUTCFullYear(), 1980, `${name}: год даты записи`);
    assert.equal(d.getUTCMonth(), 0, `${name}: месяц даты записи`);
    assert.equal(d.getUTCDate(), 1, `${name}: день даты записи`);
    assert.equal(d.getUTCHours(), 0, `${name}: часы даты записи`);
    assert.equal(d.getUTCMinutes(), 0, `${name}: минуты даты записи`);
  }
});

test('OOXML DOCX с правками (doc_tracked.docx): document.xml обезличен (автор → Author, дат 2024 нет)', async () => {
  const { input, out } = cleanOk('doc_tracked.docx', { formatId: 'ooxml', size: 'grow' });
  const JSZip = getJSZip();
  const z0 = await JSZip.loadAsync(input);
  const z1 = await JSZip.loadAsync(out);

  const d0 = await z0.file('word/document.xml').async('uint8array');
  const d1 = await z1.file('word/document.xml').async('uint8array');
  assert.ok(!bytesEqual(d0, d1), 'часть с правками должна измениться (авторы и даты)');
  const t0 = utf8(d0);
  const t1 = utf8(d1);

  assert.ok(t0.includes('w:author="Test Author"'), 'в исходнике автор правок — Test Author');
  assert.ok(!t1.includes('Test Author'), 'автор правок остался');
  assert.ok(!t1.includes('2024-05-01'), 'даты правок остались');
  const authors = t1.match(/\bw:author="[^"]*"/g) || [];
  assert.ok(authors.length >= 2, 'в документе две правки (w:ins и w:del)');
  for (const a of authors) assert.equal(a, 'w:author="Author"', 'все w:author должны стать Author');
  assert.ok(t1.includes('w:date="1980-01-01T00:00:00Z"'), 'даты правок обнулены на 1980-01-01');
  assert.ok(!/w:initials="(?!A")/.test(t1), 'инициалы должны стать A');

  // Содержимое правок (текст) не пострадало
  assert.ok(t1.includes('Hello ') && t1.includes('inserted') && t1.includes('deleted'), 'текст документа и правок на месте');
  assert.ok(t1.includes('<w:ins') && t1.includes('<w:del'), 'структура правок сохранена');

  // Во всех частях нет персональных строк
  for (const name of Object.keys(z1.files)) {
    if (z1.files[name].dir) continue;
    const text = await z1.file(name).async('string');
    for (const needle of ['Test Author', 'Test Editor', 'Test Company']) {
      assert.ok(!text.includes(needle), `${name}: осталась строка «${needle}»`);
    }
  }
});

test('OOXML XLSX (book.xlsx): xl/workbook.xml байт-в-байт, авторы комментариев → Author, PII нет', async () => {
  const { input, out } = cleanOk('book.xlsx', { formatId: 'ooxml', size: 'grow' });
  const JSZip = getJSZip();
  const z0 = await JSZip.loadAsync(input);
  const z1 = await JSZip.loadAsync(out);

  const wb0 = await z0.file('xl/workbook.xml').async('uint8array');
  const wb1 = await z1.file('xl/workbook.xml').async('uint8array');
  assert.ok(bytesEqual(wb0, wb1), 'xl/workbook.xml должен совпадать байт-в-байт');
  const sheet0 = await z0.file('xl/worksheets/sheet1.xml').async('uint8array');
  const sheet1 = await z1.file('xl/worksheets/sheet1.xml').async('uint8array');
  assert.ok(bytesEqual(sheet0, sheet1), 'лист книги должен совпадать байт-в-байт');

  assert.ok(!Object.keys(z1.files).includes('docProps/custom.xml'), 'docProps/custom.xml должен быть удалён');
  const comments = await z1.file('xl/comments1.xml').async('string');
  assert.ok(comments.includes('<author>Author</author>'), 'автор комментария должен стать Author');
  assert.ok(!comments.includes('Test Author'), 'автор комментария остался');
  assert.ok(comments.includes('Test note'), 'текст заметки не должен меняться');
  assert.ok(comments.includes('<comment ref="A1"'), 'структура комментария на месте');

  const core = await z1.file('docProps/core.xml').async('string');
  assert.ok(!core.includes('<dc:creator') && !core.includes('<cp:lastModifiedBy'), 'core.xml должен быть пуст');

  for (const name of Object.keys(z1.files)) {
    if (z1.files[name].dir) continue;
    const text = await z1.file(name).async('string');
    for (const needle of ['Test Author', 'Test Editor', 'Test Company']) {
      assert.ok(!text.includes(needle), `${name}: осталась строка «${needle}»`);
    }
  }
});

test('OOXML PPTX (slides.pptx): ppt/presentation.xml байт-в-байт, commentAuthors → Author, PII нет', async () => {
  const { input, out } = cleanOk('slides.pptx', { formatId: 'ooxml', size: 'grow' });
  const JSZip = getJSZip();
  const z0 = await JSZip.loadAsync(input);
  const z1 = await JSZip.loadAsync(out);

  const pr0 = await z0.file('ppt/presentation.xml').async('uint8array');
  const pr1 = await z1.file('ppt/presentation.xml').async('uint8array');
  assert.ok(bytesEqual(pr0, pr1), 'ppt/presentation.xml должен совпадать байт-в-байт');
  const sl0 = await z0.file('ppt/slides/slide1.xml').async('uint8array');
  const sl1 = await z1.file('ppt/slides/slide1.xml').async('uint8array');
  assert.ok(bytesEqual(sl0, sl1), 'слайд должен совпадать байт-в-байт');

  assert.ok(!Object.keys(z1.files).includes('docProps/custom.xml'), 'docProps/custom.xml должен быть удалён');
  const authors = await z1.file('ppt/commentAuthors.xml').async('string');
  assert.ok(authors.includes('name="Author"'), 'имя автора комментариев должно стать Author');
  assert.ok(!authors.includes('Test Author'), 'имя автора комментариев осталось');
  assert.ok(!authors.includes('initials="TA"'), 'инициалы автора комментариев остались');
  assert.ok(authors.includes('initials="A"'), 'инициалы должны стать A');
  assert.ok(authors.includes('<p:cmAuthor'), 'структура commentAuthors.xml на месте');

  for (const name of Object.keys(z1.files)) {
    if (z1.files[name].dir) continue;
    const text = await z1.file(name).async('string');
    for (const needle of ['Test Author', 'Test Editor', 'Test Company']) {
      assert.ok(!text.includes(needle), `${name}: осталась строка «${needle}»`);
    }
  }
});

// ===========================================================================
// 8. ODF (doc.odt)
// ===========================================================================

test('ODT (doc.odt): mimetype первым и без сжатия, корректное содержимое, записи читаются', () => {
  const { input, out } = cleanOk('doc.odt', { formatId: 'odf' });
  const z0 = readZip(input);
  const z1 = readZip(out);

  const first = z1.entries[0];
  assert.ok(first, 'в архиве должны быть записи');
  assert.equal(first.name, 'mimetype', 'первая запись должна быть mimetype');
  assert.equal(first.localOffset, 0, 'mimetype должен лежать в самом начале файла');
  assert.equal(first.method, 0, 'mimetype должен быть без сжатия (stored)');
  assert.equal(first.compSize, first.uncompSize, 'размер сжатого и исходного mimetype должен совпадать');
  assert.equal(first.extraLen, 0, 'extra-поле у mimetype должно отсутствовать');
  assert.equal(first.localExtraLen, 0);
  assert.equal(first.modDate, DOS_DATE_1980);
  assert.equal(first.modTime, DOS_TIME_1980);
  assert.equal(u32le(out, 0), 0x04034b50, 'в начале файла должен быть локальный заголовок PK\\x03\\x04');
  assert.equal(latin1(out, 30, 38), 'mimetype');
  assert.equal(
    latin1(out, first.dataOffset, first.dataOffset + first.compSize),
    'application/vnd.oasis.opendocument.text',
    'содержимое mimetype изменено',
  );
  // Все записи распаковываются, CRC32 совпадает с заявленным
  for (const e of z1.entries) {
    const data = readZipEntry(out, e);
    assert.equal(crc32(data), e.crc32, `CRC записи ${e.name}`);
    assert.equal(data.length, e.uncompSize, `размер записи ${e.name}`);
  }
  // Исходный порядок остальных частей сохранён
  assert.deepEqual(
    z1.entries.slice(1).map((e) => e.name),
    z0.entries.slice(1).map((e) => e.name).filter((n) => n !== 'Thumbnails/thumbnail.png'),
    'порядок частей ODT изменился',
  );
});

test('ODT (doc.odt): миниатюра удалена (и из manifest), meta.xml пуст, content.xml/styles.xml байт-в-байт', () => {
  const { input, out } = cleanOk('doc.odt', { formatId: 'odf' });
  const z0 = readZip(input);
  const z1 = readZip(out);

  assert.ok(findEntry(z0, 'Thumbnails/thumbnail.png'), 'в исходнике должна быть миниатюра');
  assert.ok(!findEntry(z1, 'Thumbnails/thumbnail.png'), 'миниатюра должна быть удалена');

  for (const name of ['content.xml', 'styles.xml', 'settings.xml']) {
    const d0 = readZipEntry(input, findEntry(z0, name));
    const d1 = readZipEntry(out, findEntry(z1, name));
    assert.ok(bytesEqual(d0, d1), `${name} должен совпадать байт-в-байт`);
  }

  const meta = utf8(readZipEntry(out, findEntry(z1, 'meta.xml')));
  assert.ok(meta.includes('<office:meta/>'), 'meta.xml должен быть пустым каркасом');
  for (const needle of ['Test Author', 'Test Editor', 'TestOffice', 'Test ODT', '2024-05-01', 'alpha', 'beta']) {
    assert.ok(!meta.includes(needle), `в meta.xml осталось «${needle}»`);
  }
  assert.ok(/<office:document-meta\b/.test(meta), 'корневой элемент meta.xml на месте');

  const manifest = utf8(readZipEntry(out, findEntry(z1, 'META-INF/manifest.xml')));
  assert.ok(!/thumbnail/i.test(manifest), 'manifest.xml всё ещё упоминает миниатюру');
  for (const name of ['content.xml', 'styles.xml', 'meta.xml', 'settings.xml']) {
    assert.ok(manifest.includes(name), `manifest.xml потерял запись ${name}`);
  }
});

test('ODT (doc.odt): даты ZIP = 1980-01-01, нет комментариев/extra; повторная очистка → clean_noop', () => {
  const { out } = cleanOk('doc.odt', { formatId: 'odf' });
  const z = readZip(out);
  assert.equal(z.comment, '', 'комментарий архива должен быть удалён');
  for (const e of z.entries) {
    assert.equal(e.modDate, DOS_DATE_1980, `${e.name}: дата 1980-01-01`);
    assert.equal(e.modTime, DOS_TIME_1980, `${e.name}: время 00:00:00`);
    assert.equal(e.entryComment, '', `${e.name}: комментарий записи`);
    assert.equal(e.extraFields.length, 0, `${e.name}: extra-поля в каталоге`);
    assert.equal(e.localExtraLen, 0, `${e.name}: extra-поля в локальном заголовке`);
  }
  const again = cleanFile(out, 'doc_clean.odt');
  assert.equal(again.status, 'clean_noop', `повторная очистка: ${again.status} (${again.message})`);
  assert.equal(again.bytes, null);
});

// ===========================================================================
// 9. SVG
// ===========================================================================

test('SVG (icon.svg): нет <metadata>, inkscape:/sodipodi: и комментариев; рисунок на месте', () => {
  const { input, out } = cleanOk('icon.svg', { formatId: 'svg' });
  const text0 = utf8(input);
  const text1 = utf8(out);

  assert.ok(text1.includes('<svg'), '<svg должен остаться');
  assert.ok(!text1.includes('<metadata'), '<metadata> остался');
  assert.ok(!text1.includes('inkscape:'), 'inkscape:* остался');
  assert.ok(!text1.includes('sodipodi:'), 'sodipodi:* остался');
  assert.ok(!text1.includes('<!--'), 'XML-комментарии остались');
  assert.ok(!text1.includes('Test Author'), 'метаданные (Test Author) остались');
  assert.ok(!text1.includes('SVG Test Title'), 'метаданные (заголовок XMP) остались');
  assert.ok(text0.includes('<metadata') && text0.includes('inkscape:') && text0.includes('<!--'), 'в исходнике всё это было');

  // Обычный <title> (не метаданные, доступность) должен остаться
  assert.ok(text1.includes('<title>Accessible title (should stay)</title>'), '<title> рисунка удалён');

  for (const tag of ['rect', 'circle', 'path', 'text', 'g']) {
    const n0 = countTags(text0, tag);
    const n1 = countTags(text1, tag);
    assert.ok(n1 >= n0, `элементов <${tag}> стало меньше: ${n1} против ${n0}`);
  }
  assert.ok(out.length < input.length, 'результат должен быть меньше исходного');
});

test('SVG (icon.svg): результат — валидный XML, парсер видит те же элементы рисунка', { skip: SKIP_XML }, () => {
  const { input, out } = cleanOk('icon.svg', { formatId: 'svg' });
  const p0 = tmpFile('svg_orig.svg', input);
  const p1 = tmpFile('svg_clean.svg', out);
  const info = runPython(PY_XML, [p0, p1]);
  const orig = info[p0];
  const clean = info[p1];

  assert.ok(orig.ok, `исходный SVG должен быть валиден: ${orig.error || ''}`);
  assert.ok(clean.ok, `результат должен быть валиден как XML: ${clean.error || ''}`);
  assert.equal(clean.tag, orig.tag, 'корневой элемент изменился');
  assert.equal(clean.tag, '{http://www.w3.org/2000/svg}svg');
  for (const tag of ['rect', 'circle', 'path', 'text', 'g']) {
    assert.ok(
      clean.counts[tag] >= orig.counts[tag],
      `элементов <${tag}> стало меньше: ${clean.counts[tag]} против ${orig.counts[tag]}`,
    );
  }
});

// ===========================================================================
// 10. ZIP
// ===========================================================================

test('ZIP (archive.zip): записи те же, содержимое байт-в-байт, сжатые данные не перепакованы', () => {
  const { input, out } = cleanOk('archive.zip', { formatId: 'zip' });
  const z0 = readZip(input);
  const z1 = readZip(out);

  assert.deepEqual(z1.entries.map((e) => e.name), z0.entries.map((e) => e.name), 'состав/порядок записей изменился');
  for (const e of z1.entries) {
    const e0 = findEntry(z0, e.name);
    const d0 = readZipEntry(input, e0);
    const d1 = readZipEntry(out, e);
    assert.ok(bytesEqual(d0, d1), `содержимое записи ${e.name} изменилось`);
    assert.equal(crc32(d1), e.crc32, `CRC записи ${e.name}`);
    assert.equal(d1.length, e.uncompSize, `размер записи ${e.name}`);
    assert.equal(e.method, e0.method, `метод сжатия записи ${e.name} изменился`);
    assert.equal(e.compSize, e0.compSize, `сжатый размер записи ${e.name} изменился`);
    assert.ok(
      bytesEqual(
        input.subarray(e0.dataOffset, e0.dataOffset + e0.compSize),
        out.subarray(e.dataOffset, e.dataOffset + e.compSize),
      ),
      `сжатые байты записи ${e.name} должны быть скопированы как есть`,
    );
  }
});

test('ZIP (archive.zip): комментариев и extra-полей нет, даты 1980-01-01; повторная очистка → clean_noop', () => {
  const { input, out } = cleanOk('archive.zip', { formatId: 'zip' });
  const z0 = readZip(input);
  assert.ok(z0.comment.length > 0, 'в исходнике должен быть комментарий архива');
  const z = readZip(out);
  assert.equal(z.comment, '', 'комментарий архива должен быть удалён');
  assert.equal(z.commentBytes.length, 0);
  for (const e of z.entries) {
    assert.equal(e.entryComment, '', `${e.name}: комментарий записи должен быть удалён`);
    assert.equal(e.extraFields.length, 0, `${e.name}: extra-поля должны быть удалены`);
    assert.equal(e.extraLen, 0, `${e.name}: extraLen в каталоге`);
    assert.equal(e.localExtraLen, 0, `${e.name}: extraLen в локальном заголовке`);
    assert.equal(e.modDate, DOS_DATE_1980, `${e.name}: дата должна быть 1980-01-01`);
    assert.equal(e.modTime, DOS_TIME_1980, `${e.name}: время должно быть 00:00:00`);
  }
  const again = cleanFile(out, 'archive_clean.zip');
  assert.equal(again.status, 'clean_noop');
  assert.equal(again.bytes, null);
});

// ===========================================================================
// 11. MP3
// ===========================================================================

test('MP3 (tags.mp3): аудио от первого фрейм-синка байт-в-байт; нет ID3, TAG, APETAGEX', () => {
  const { input, out } = cleanOk('tags.mp3', { formatId: 'mp3' });

  // В исходнике: ID3v2 в начале, затем аудиокадры, в хвосте ID3v1 + APEv2
  assert.equal(latin1(input, 0, 3), 'ID3', 'в исходнике должен быть ID3v2');
  const id3 = id3v2TotalSize(input);
  assert.ok(id3 > 0 && id3 < input.length, 'некорректный размер ID3v2');
  const audioStart = findFrameSync(input, id3);
  assert.equal(audioStart, id3, 'сразу после ID3v2 должен начинаться фрейм-синк');
  assert.equal(input[audioStart], 0xff);
  assert.equal(input[audioStart + 1] & 0xe0, 0xe0, 'ожидался фрейм-синк MPEG (FF Ex)');

  // Результат начинается с фрейм-синка и совпадает с аудиоданными исходника
  assert.equal(latin1(out, 0, 3) === 'ID3', false, 'ID3v2 в начале результата остался');
  assert.equal(out[0], 0xff, 'результат должен начинаться с фрейм-синка');
  assert.equal(out[1] & 0xe0, 0xe0, 'первый байт после FF должен давать фрейм-синк');
  assert.equal(findFrameSync(out, 0), 0, 'первый фрейм-синк должен быть в самом начале');
  assert.ok(
    bytesEqual(out, input.subarray(audioStart, audioStart + out.length)),
    'аудиоданные должны совпадать байт-в-байт',
  );

  // Хвост исходника (ID3v1 + APEv2) отрезан целиком: результат заканчивается там, где начинается ID3v1
  const id3v1Start = findBytes(input, 'TAG');
  assert.ok(id3v1Start > audioStart, 'ID3v1 должен быть в хвосте исходника');
  assert.equal(audioStart + out.length, id3v1Start, 'аудиоданные должны быть отрезаны ровно перед ID3v1');
  assert.ok(findBytes(input, 'APETAGEX') > audioStart, 'APEv2 должен быть в хвосте исходника');

  // В результате нет ни одного тега
  const text = latin1(out);
  assert.equal(findBytes(out, 'ID3'), -1, 'строка ID3 осталась в результате');
  assert.equal(findBytes(out, 'APETAGEX'), -1, 'APEv2 остался');
  assert.equal(findBytes(out, 'TAG'), -1, 'ID3v1 остался');
  assert.ok(!text.startsWith('TAG'), 'ID3v1 в начале?');
  assert.ok(out.length < input.length, 'результат должен быть меньше исходного');
});

test('MP3 (tags.mp3): результат совпадает с эталоном clean.mp3', () => {
  const { out } = cleanOk('tags.mp3', { formatId: 'mp3' });
  assert.ok(bytesEqual(out, fixture('clean.mp3')), 'результат должен совпадать с эталоном clean.mp3');
});

test('MP3 (tags.mp3): ffprobe — тот же аудиокодек и длительность, обложка удалена', { skip: SKIP_FFPROBE }, () => {
  const { input, out } = cleanOk('tags.mp3', { formatId: 'mp3' });
  const p0 = tmpFile('mp3_orig.mp3', input);
  const p1 = tmpFile('mp3_clean.mp3', out);
  const a = ffprobeInfo(p0);
  const b = ffprobeInfo(p1);
  assert.equal(a.codecs[0], 'mp3');
  assert.equal(b.codecs[0], a.codecs[0], 'аудиокодек изменился');
  assert.equal(b.formatName, a.formatName, 'формат контейнера изменился');
  assert.equal(b.duration, a.duration, `длительность изменилась: ${b.duration} против ${a.duration}`);
  assert.ok(!b.codecs.includes('png'), 'поток обложки (PNG) должен исчезнуть');
  if (HAS_FFMPEG) assertDecodes(p1, 'MP3');
});

// ===========================================================================
// 12. FLAC
// ===========================================================================

test('FLAC (tags.flac): только STREAMINFO/PADDING; STREAMINFO и аудиофреймы байт-в-байт', () => {
  const { input, out } = cleanOk('tags.flac', { formatId: 'flac' });
  assert.equal(latin1(out, 0, 4), 'fLaC', 'сигнатура fLaC должна остаться в начале');
  const f0 = flacBlocks(input);
  const f1 = flacBlocks(out);

  const types0 = f0.blocks.map((b) => b.type);
  const types1 = f1.blocks.map((b) => b.type);
  assert.ok(types0.includes(4), 'в исходнике должен быть VORBIS_COMMENT');
  assert.ok(types0.includes(6), 'в исходнике должен быть PICTURE');
  assert.ok(types0.includes(2), 'в исходнике должен быть APPLICATION');
  assert.deepEqual(types1, [0, 1], 'после очистки должны остаться только STREAMINFO и PADDING');
  assert.ok(!types1.includes(2) && !types1.includes(4) && !types1.includes(6));
  assert.equal(f1.blocks[f1.blocks.length - 1].isLast, true, 'последний блок должен иметь флаг last');

  const si0 = input.subarray(f0.blocks[0].dataStart, f0.blocks[0].dataEnd);
  const si1 = out.subarray(f1.blocks[0].dataStart, f1.blocks[0].dataEnd);
  assert.ok(bytesEqual(si0, si1), 'STREAMINFO должен совпадать байт-в-байт');

  const audio0 = input.subarray(f0.audioStart);
  const audio1 = out.subarray(f1.audioStart);
  assert.ok(audio0.length > 1000, 'в фикстуре должны быть аудиофреймы');
  assert.ok(bytesEqual(audio0, audio1), 'аудиофреймы должны совпадать байт-в-байт');
  assert.equal(f1.audioStart, out.length - audio0.length, 'аудио начинается сразу после метаданных');

  const text = latin1(out);
  for (const needle of ['Test Author', 'Test Song', 'Test Album', 'Test comment', 'Lavf']) {
    assert.ok(!text.includes(needle), `в результате осталось «${needle}»`);
  }
});

test('FLAC (tags.flac): ffprobe — flac, длительность та же, обложка удалена', { skip: SKIP_FFPROBE }, () => {
  const { input, out } = cleanOk('tags.flac', { formatId: 'flac' });
  const p0 = tmpFile('flac_orig.flac', input);
  const p1 = tmpFile('flac_clean.flac', out);
  const a = ffprobeInfo(p0);
  const b = ffprobeInfo(p1);
  assert.equal(a.codecs[0], 'flac');
  assert.equal(b.codecs[0], 'flac');
  assert.equal(b.formatName, a.formatName);
  assert.equal(b.duration, a.duration, `длительность изменилась: ${b.duration} против ${a.duration}`);
  assert.ok(!b.codecs.includes('png'), 'поток обложки (PNG) должен исчезнуть');
  if (HAS_FFMPEG) assertDecodes(p1, 'FLAC');
});

// ===========================================================================
// 13. OGG / OPUS
// ===========================================================================

/**
 * Общая проверка OGG-результата: OggS, CRC всех страниц, seq подряд,
 * один поток, BOS/EOS, заголовок идентификации и аудиостраница байт-в-байт.
 */
function assertOggIntact(input, out, label) {
  assert.equal(latin1(out, 0, 4), 'OggS', `${label}: файл должен начинаться с OggS`);
  const pages0 = oggPages(input);
  const pages1 = oggPages(out);
  assert.ok(pages1.length > 0, `${label}: страницы не найдены`);
  assert.equal(pages1[pages1.length - 1].end, out.length, `${label}: страницы должны покрывать файл до конца`);

  pages1.forEach((p) => assert.ok(oggPageCrcOk(out, p), `${label}: неверный CRC страницы #${p.seq}`));
  const serials = new Set(pages1.map((p) => p.serial));
  assert.equal(serials.size, 1, `${label}: должен быть один логический поток`);
  assert.equal([...serials][0], pages0[0].serial, `${label}: serial изменился`);
  assert.deepEqual(pages1.map((p) => p.seq), pages1.map((_, i) => i), `${label}: sequence numbers должны идти подряд`);
  assert.equal(pages1[0].headerType & 0x02, 0x02, `${label}: первая страница должна быть BOS`);
  assert.equal(pages1[pages1.length - 1].headerType & 0x04, 0x04, `${label}: последняя страница должна быть EOS`);

  // Идентификационный заголовок (первая страница) не изменён
  const h0 = pages0[0];
  const h1 = pages1[0];
  assert.ok(
    bytesEqual(input.subarray(h0.payloadStart, h0.payloadEnd), out.subarray(h1.payloadStart, h1.payloadEnd)),
    `${label}: пакет идентификации должен совпадать байт-в-байт`,
  );

  // Последняя (аудио-) страница: payload байт-в-байт, granule (длительность) тот же
  const a0 = pages0[pages0.length - 1];
  const a1 = pages1[pages1.length - 1];
  assert.equal(a1.granule, a0.granule, `${label}: granule последней страницы изменился`);
  assert.equal(a1.headerType & 0x04, 0x04);
  assert.ok(
    bytesEqual(input.subarray(a0.payloadStart, a0.payloadEnd), out.subarray(a1.payloadStart, a1.payloadEnd)),
    `${label}: полезная нагрузка аудиостраницы должна совпадать байт-в-байт`,
  );

  // Теги VorbisComment удалены
  const text = latin1(out);
  for (const needle of ['Test Author', 'Test Song', 'Test Album', 'Test comment', 'Lavf']) {
    assert.ok(!text.includes(needle), `${label}: в результате осталось «${needle}»`);
  }
  return { pages0, pages1 };
}

test('OGG Vorbis (tags.ogg): страницы читаются, CRC/seq корректны, аудио и заголовок не изменены', () => {
  const { input, out } = cleanOk('tags.ogg', { formatId: 'ogg' });
  const { pages0, pages1 } = assertOggIntact(input, out, 'tags.ogg');
  // В исходнике comment-пакет делил страницу с setup-заголовком — после очистки страниц стало больше
  assert.ok(pages1.length >= pages0.length, 'число страниц не должно уменьшаться');
  assert.ok(pages1.length === 4, 'ожидалось 4 страницы: BOS, пустой comment, setup, аудио');
});

test('OGG Opus (tags.opus): страницы читаются, CRC/seq корректны, аудио и заголовок не изменены', () => {
  const { input, out } = cleanOk('tags.opus', { formatId: 'ogg' });
  const { pages0, pages1 } = assertOggIntact(input, out, 'tags.opus');
  assert.equal(pages1.length, pages0.length, 'число страниц не должно меняться');
  assert.equal(pages1.length, 3, 'ожидалось 3 страницы: BOS, пустой comment, аудио');
});

test('OGG/Opus: ffprobe читает результат, аудиокодек и длительность те же, обложка удалена', { skip: SKIP_FFPROBE }, () => {
  for (const name of ['tags.ogg', 'tags.opus']) {
    const { input, out } = cleanOk(name, { formatId: 'ogg' });
    const ext = extOf(name);
    const p0 = tmpFile(`${name.replace('.', '_')}_orig${ext}`, input);
    const p1 = tmpFile(`${name.replace('.', '_')}_clean${ext}`, out);
    const a = ffprobeInfo(p0);
    const b = ffprobeInfo(p1);
    assert.ok(['vorbis', 'libopus', 'opus'].includes(a.codecs[0]), `${name}: неожиданный кодек исходника ${a.codecs[0]}`);
    assert.equal(b.codecs[0], a.codecs[0], `${name}: аудиокодек изменился`);
    assert.equal(b.formatName, a.formatName, `${name}: формат контейнера изменился`);
    assert.equal(b.duration, a.duration, `${name}: длительность изменилась (${b.duration} против ${a.duration})`);
    assert.ok(!b.codecs.includes('png'), `${name}: поток обложки (PNG) должен исчезнуть`);
    if (HAS_FFMPEG) assertDecodes(p1, name);
  }
});

// ===========================================================================
// 14. WAV
// ===========================================================================

test('WAV (tags.wav): RIFF-размер = длина − 8, метаданные-чанки удалены, data и fmt байт-в-байт', () => {
  const { input, out } = cleanOk('tags.wav', { formatId: 'wav' });
  const w0 = riffChunks(input);
  const w1 = riffChunks(out);

  assert.equal(w1.formType, 'WAVE');
  assert.equal(u32le(out, 4), out.length - 8, 'размер RIFF должен равняться длине файла − 8');
  assert.equal(w1.declaredSize, out.length - 8, 'поле размера RIFF не пересчитано');
  assert.equal(w0.chunks[w0.chunks.length - 1].end <= input.length, true);

  const ids0 = w0.chunks.map((c) => c.id);
  assert.ok(ids0.includes('LIST'), 'в исходнике должен быть LIST');
  assert.ok(ids0.includes('id3 '), 'в исходнике должен быть id3 ');
  assert.ok(ids0.includes('bext'), 'в исходнике должен быть bext');

  const ids1 = w1.chunks.map((c) => c.id);
  for (const bad of ['LIST', 'id3 ', 'ID3 ', 'bext', 'iXML', 'XMP ', '_PMX', 'axml']) {
    assert.ok(!ids1.includes(bad), `чанк ${bad} остался`);
  }
  assert.deepEqual(ids1, ['fmt ', 'data'], 'после очистки должны остаться только fmt и data');

  const data0 = w0.chunks.find((c) => c.id === 'data');
  const data1 = w1.chunks.find((c) => c.id === 'data');
  assert.ok(data0 && data1);
  assert.ok(bytesEqual(data0.data, data1.data), 'звуковые данные (чанк data) должны совпадать байт-в-байт');
  const fmt0 = w0.chunks.find((c) => c.id === 'fmt ');
  const fmt1 = w1.chunks.find((c) => c.id === 'fmt ');
  assert.ok(bytesEqual(fmt0.data, fmt1.data), 'чанк fmt должен совпадать байт-в-байт');

  const text = latin1(out);
  for (const needle of ['Test Author', 'Test comment', 'Test WAV', 'Lavf']) {
    assert.ok(!text.includes(needle), `в результате осталось «${needle}»`);
  }
});

test('WAV (tags.wav): ffprobe — pcm_s16le, длительность та же', { skip: SKIP_FFPROBE }, () => {
  const { input, out } = cleanOk('tags.wav', { formatId: 'wav' });
  const p0 = tmpFile('wav_orig.wav', input);
  const p1 = tmpFile('wav_clean.wav', out);
  const a = ffprobeInfo(p0);
  const b = ffprobeInfo(p1);
  assert.equal(a.codecs[0], 'pcm_s16le');
  assert.deepEqual(b.codecs, ['pcm_s16le'], 'потоки результата');
  assert.equal(b.formatName, a.formatName);
  assert.equal(b.duration, a.duration, `длительность изменилась: ${b.duration} против ${a.duration}`);
  if (HAS_FFMPEG) assertDecodes(p1, 'WAV');
});

// ===========================================================================
// 15. AIFF
// ===========================================================================

test('AIFF (tags.aiff): FORM-размер = длина − 8, лишние чанки удалены, SSND байт-в-байт, результат = clean.aiff', () => {
  const { input, out } = cleanOk('tags.aiff', { formatId: 'aiff' });
  const a0 = formChunks(input);
  const a1 = formChunks(out);

  assert.equal(u32be(out, 4), out.length - 8, 'размер FORM должен равняться длине файла − 8');
  assert.equal(a1.declaredSize, out.length - 8, 'поле размера FORM не пересчитано');

  const ids0 = a0.chunks.map((c) => c.id);
  assert.ok(ids0.includes('ID3 '), 'в исходнике должен быть ID3 ');
  assert.ok(ids0.includes('AUTH'), 'в исходнике должен быть AUTH');
  const ids1 = a1.chunks.map((c) => c.id);
  assert.deepEqual(ids1, ['COMM', 'SSND'], 'после очистки должны остаться только COMM и SSND');
  for (const bad of ['ID3 ', 'id3 ', 'NAME', 'AUTH', 'ANNO', 'COMT', '(c) ']) {
    assert.ok(!ids1.includes(bad), `чанк ${bad} остался`);
  }

  const ssnd0 = a0.chunks.find((c) => c.id === 'SSND');
  const ssnd1 = a1.chunks.find((c) => c.id === 'SSND');
  assert.ok(ssnd0 && ssnd1);
  assert.ok(bytesEqual(ssnd0.data, ssnd1.data), 'звуковые данные (SSND) должны совпадать байт-в-байт');
  const comm0 = a0.chunks.find((c) => c.id === 'COMM');
  const comm1 = a1.chunks.find((c) => c.id === 'COMM');
  assert.ok(bytesEqual(comm0.data, comm1.data), 'чанк COMM должен совпадать байт-в-байт');

  const text = latin1(out);
  for (const needle of ['Test Author', 'Test comment', 'Test AIFF', 'Test annotation', 'Test COMT']) {
    assert.ok(!text.includes(needle), `в результате осталось «${needle}»`);
  }
  assert.ok(bytesEqual(out, fixture('clean.aiff')), 'результат должен совпадать с эталоном clean.aiff');
});

test('AIFF (tags.aiff): ffprobe — pcm_s16be, длительность та же', { skip: SKIP_FFPROBE }, () => {
  const { input, out } = cleanOk('tags.aiff', { formatId: 'aiff' });
  const p0 = tmpFile('aiff_orig.aiff', input);
  const p1 = tmpFile('aiff_clean.aiff', out);
  const a = ffprobeInfo(p0);
  const b = ffprobeInfo(p1);
  assert.equal(a.codecs[0], 'pcm_s16be');
  assert.deepEqual(b.codecs, ['pcm_s16be'], 'потоки результата');
  assert.equal(b.formatName, a.formatName);
  assert.equal(b.duration, a.duration, `длительность изменилась: ${b.duration} против ${a.duration}`);
  if (HAS_FFMPEG) assertDecodes(p1, 'AIFF');
});

// ===========================================================================
// 16. Эвристика для неизвестных файлов (generic)
// ===========================================================================

test('unknown.bin: размер равен исходному; XMP/EXIF/ID3v1 затёрты на месте, прочие байты не изменены', () => {
  const { input, out } = cleanOk('unknown.bin', { formatId: 'generic', size: 'same' });
  assert.equal(out.length, input.length, 'размер файла не должен меняться');

  // В исходнике есть XMP-пакет, EXIF-блок и ID3v1 в конце
  const xmpStart = findBytes(input, '<?xpacket begin');
  const xmpEndTag = findBytes(input, '<?xpacket end');
  assert.ok(xmpStart >= 0 && xmpEndTag > xmpStart, 'в исходнике должен быть XMP-пакет');
  const exifStart = findBytes(input, 'Exif\u0000\u0000');
  assert.ok(exifStart >= 0, 'в исходнике должен быть EXIF-блок');
  assert.equal(latin1(input, input.length - 128, input.length - 125), 'TAG', 'в исходнике должен быть ID3v1 в конце');

  // В результате блоков нет
  assert.equal(findBytes(out, '<?xpacket'), -1, 'XMP-пакет остался');
  assert.equal(findBytes(out, '<x:xmpmeta'), -1, 'XMP-пакет остался');
  assert.equal(findBytes(out, 'Exif\u0000\u0000'), -1, 'EXIF-блок остался');
  assert.equal(findBytes(out, 'ID3'), -1, 'строка ID3 осталась');
  assert.equal(findBytes(out, 'APETAGEX'), -1, 'APEv2 остался');
  assert.notEqual(latin1(out, out.length - 128, out.length - 125), 'TAG', 'ID3v1 в конце остался');

  // XMP-диапазон и ID3v1 забиты пробелами, EXIF — нулями
  const xmpEnd = findBytes(input, '?>', xmpEndTag) + 2;
  assert.ok(out.subarray(xmpStart, xmpEnd).every((v) => v === 0x20), 'XMP-диапазон должен быть забит пробелами');
  assert.ok(out.subarray(input.length - 128, input.length).every((v) => v === 0x20), 'ID3v1 должен быть забит пробелами');
  assert.equal(out[exifStart], 0x00, 'EXIF-блок должен начинаться с нуля');
  assert.equal(out[exifStart + 1], 0x00);

  // За пределами затёртых диапазонов байты не изменились: меняются только на 0x00/0x20
  let changed = 0;
  for (let i = 0; i < input.length; i++) {
    if (out[i] === input[i]) continue;
    changed++;
    assert.ok(
      out[i] === 0x00 || out[i] === 0x20,
      `байт ${i} изменён на 0x${out[i].toString(16)} (ожидались только 0x00/0x20)`,
    );
  }
  assert.ok(changed > 500, 'должен быть затёрт хотя бы XMP-блок и EXIF');
});

test('unknown.bin: scrubUnknown:false → clean_noop, bytes = null, вход не изменён', () => {
  const input = fixture('unknown.bin');
  const snapshot = input.slice();
  assert.ok(scanFile(input, 'unknown.bin').fields.length > 0, 'scan должен находить поля');
  const res = cleanFile(input, 'unknown.bin', { scrubUnknown: false });
  assert.equal(res.status, 'clean_noop', `ожидался clean_noop, получен ${res.status} (${res.message})`);
  assert.equal(res.bytes, null, 'bytes должен быть null');
  assert.ok(bytesEqual(input, snapshot), 'входные байты не должны мутироваться');
  assert.match(res.message, /неизмен|не изменён/i);
});

// ===========================================================================
// 17. Уже чистые файлы и файлы без метаданных → clean_noop
// ===========================================================================

test('Чистые фикстуры (icc_only.*, unknown_clean.bin, garbage.bin) → clean_noop, bytes = null', () => {
  for (const name of ['icc_only.jpg', 'icc_only.png', 'icc_only.webp', 'icc_only.tif', 'unknown_clean.bin', 'garbage.bin']) {
    const input = fixture(name);
    const snapshot = input.slice();
    const before = scanFile(input, name);
    assert.equal(before.error, null, `${name}: scan вернул ошибку ${before.error}`);
    assert.equal(before.fields.length, 0, `${name}: полей быть не должно (найдены: ${before.fields.map((f) => f.name).join(', ')})`);
    const res = cleanFile(input, name);
    assert.equal(res.status, 'clean_noop', `${name}: ожидался clean_noop, получен ${res.status} (${res.message})`);
    assert.equal(res.bytes, null, `${name}: bytes должен быть null`);
    assert.ok(bytesEqual(input, snapshot), `${name}: входные байты мутированы`);
  }
});

// ===========================================================================
// 18. Интеграционный smoke через index.js для MKV/WebM/MP4/MOV/M4A
//     (подробные тесты этих форматов — в mkv.test.mjs и mp4.test.mjs)
// ===========================================================================

test('smoke: tags.mkv/webm/mp4/mov/m4a через index.js — cleaned, reportAfter без полей, размер не вырос', () => {
  for (const [name, formatId] of [
    ['tags.mkv', 'mkv'],
    ['tags.webm', 'mkv'],
    ['tags.mp4', 'mp4'],
    ['tags.mov', 'mp4'],
    ['tags.m4a', 'mp4'],
  ]) {
    const { input, res, out } = cleanOk(name, { formatId });
    assert.ok(out.length <= input.length, `${name}: результат не должен быть больше исходного`);
    assert.equal(res.reportAfter.fields.length, 0);
  }
});
