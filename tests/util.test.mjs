/**
 * Тесты базовых утилит ядра CleanMeta: `src/util/*` и разбор XMP (`src/formats/xmp.js`).
 * Только чистые функции, без сети и без временных файлов.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';

import {
  TRUNCATED_MESSAGE,
  assertRange,
  u8, u16be, u16le, u32be, u32le, u64be, u64le,
  w16be, w16le, w32be, w32le,
  crc32,
  utf8Encode, latin1Encode, latin1Decode, smartDecode,
  toHex, matchesAt, indexOfBytes, lastIndexOfBytes,
  concatBytes, sliceBytes, copyBytes, fillRange,
  ChunkBuilder, ByteReader, formatNumber,
} from '../src/util/bytes.js';
import { inflateRaw, zlibInflate, looksLikeZlib } from '../src/util/inflate.js';
import {
  SIG_LOCAL, SIG_EOCD, DOS_TIME_1980, DOS_DATE_1980,
  readZip, readZipEntry, readZipEntryByName,
  writeZip, findEntry, hasEntry, keepEntry, newStoredEntry,
  parseExtraFields, looksLikeZip,
} from '../src/util/zip.js';
import { MAX_VALUE_LENGTH, normalizeValue, field, finalizeFields, safeTry } from '../src/util/field.js';
import {
  escapeXml, escapeXmlAttr, decodeXmlEntities, xmlText, parseAttributes, elementText,
} from '../src/util/xml.js';
import { parseXmpFields, extractXmpPacket } from '../src/formats/xmp.js';
import { getJSZip } from '../src/libs.js';

// ---------------------------------------------------------------------------
// Вспомогательные функции
// ---------------------------------------------------------------------------

/** Детерминированные «псевдослучайные» байты (LCG) — для тестов сжатия. */
function lcgBytes(length, seed = 12345) {
  const out = new Uint8Array(length);
  let s = seed >>> 0;
  for (let i = 0; i < length; i++) {
    s = (Math.imul(s, 1103515245) + 12345) >>> 0;
    out[i] = (s >>> 24) & 0xff;
  }
  return out;
}

/** raw DEFLATE (RFC 1951) через node:zlib. */
function deflateRaw(data, level = 6) {
  return new Uint8Array(zlib.deflateRawSync(Buffer.from(data), { level }));
}

/** zlib-поток (RFC 1950) через node:zlib. */
function deflateZlib(data) {
  return new Uint8Array(zlib.deflateSync(Buffer.from(data)));
}

/** Побайтовое сравнение с понятным сообщением об ошибке. */
function assertBytesEqual(actual, expected, message = '') {
  assert.ok(actual instanceof Uint8Array, `${message}: ожидался Uint8Array`);
  assert.equal(actual.length, expected.length, `${message}: длина не совпадает`);
  assert.equal(Buffer.compare(Buffer.from(actual), Buffer.from(expected)), 0, `${message}: содержимое не совпадает`);
}

// ---------------------------------------------------------------------------
// util/bytes.js — чтение и запись чисел
// ---------------------------------------------------------------------------

test('bytes: чтение u8/u16/u32 BE/LE и RangeError на выходе за границы', () => {
  const b = Uint8Array.from([0x12, 0x34, 0x78, 0x56, 0x12, 0x34, 0x12, 0x34]);
  assert.equal(u8(b, 0), 0x12);
  assert.equal(u16be(b, 0), 0x1234);
  assert.equal(u16le(b, 2), 0x5678);
  assert.equal(u32be(b, 0), 0x12347856);
  assert.equal(u32be(b, 4), 0x12341234);
  assert.equal(u32le(b, 4), 0x34123412);

  assert.throws(() => u8(b, b.length), (err) => err instanceof RangeError && err.message === TRUNCATED_MESSAGE);
  assert.throws(() => u16be(b, b.length - 1), /неожиданный конец данных/);
  assert.throws(() => u16le(b, -1), /неожиданный конец данных/);
  assert.throws(() => u32be(b, 6), /неожиданный конец данных/);
  assert.throws(() => u32le(b, b.length - 3), /неожиданный конец данных/);
  assert.throws(() => u8('1234', 0), TypeError, 'не Uint8Array — TypeError');
});

test('bytes: запись w16/w32 BE/LE и чтение записанного', () => {
  const b = new Uint8Array(8);
  w16be(b, 0, 0x1234);
  w16le(b, 2, 0x1234);
  w32be(b, 4, 0x12345678);
  assert.equal(toHex(b), '1234341212345678');
  assert.equal(u16be(b, 0), 0x1234);
  assert.equal(u16le(b, 2), 0x1234);
  assert.equal(u32be(b, 4), 0x12345678);

  const c = new Uint8Array(4);
  w32le(c, 0, 0xdeadbeef);
  assert.equal(toHex(c), 'efbeadde');
  assert.equal(u32le(c, 0), 0xdeadbeef);
});

test('bytes: u64 BE/LE, включая значения больше 32 бит', () => {
  const be = Uint8Array.from([0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00]);
  assert.equal(u64be(be, 0), 0x100000000);
  const le = Uint8Array.from([0x00, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00]);
  assert.equal(u64le(le, 0), 0x100000000);
  assert.equal(u64be(Uint8Array.from([0x00, 0x1f, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]), 0), 9007199254740991); // 2^53 - 1
  assert.equal(u64be(Uint8Array.from([0, 0, 0, 0, 0, 0, 0, 2]), 0), 2);
  assert.throws(() => u64be(new Uint8Array(7), 0), (err) => err instanceof RangeError && err.message === TRUNCATED_MESSAGE);
  assert.throws(() => u64le(new Uint8Array(0), 0), RangeError);
});

// ---------------------------------------------------------------------------
// util/bytes.js — CRC32
// ---------------------------------------------------------------------------

test('bytes: crc32 — эталонный вектор 0xCBF43926, диапазон и продолжение по seed', () => {
  assert.equal(crc32(latin1Encode('123456789')), 0xcbf43926);
  assert.equal(crc32(new Uint8Array(0)), 0);

  const part1 = latin1Encode('1234');
  const part2 = latin1Encode('56789');
  const seed = crc32(part1);
  assert.equal(crc32(part2, 0, part2.length, seed), 0xcbf43926, 'продолжение CRC по seed совпадает с CRC целого');

  const padded = latin1Encode('xx123456789yy');
  assert.equal(crc32(padded, 2, 11), 0xcbf43926, 'учитывается только диапазон [start, end)');
});

// ---------------------------------------------------------------------------
// util/bytes.js — поиск подстрок
// ---------------------------------------------------------------------------

test('bytes: indexOfBytes — несколько вхождений, from, перекрытие, пустая игла', () => {
  const hay = latin1Encode('xxabcxxabcxx');
  assert.equal(indexOfBytes(hay, 'abc'), 2);
  assert.equal(indexOfBytes(hay, 'abc', 3), 7);
  assert.equal(indexOfBytes(hay, 'abc', 8), -1);
  assert.equal(indexOfBytes(hay, 'abc', 50), -1, 'from за пределами массива');
  assert.equal(indexOfBytes(hay, 'zzz'), -1);
  assert.equal(indexOfBytes(hay, ''), 0);
  assert.equal(indexOfBytes(hay, '', 5), 5);
  assert.equal(indexOfBytes(hay, 'x'), 0, 'игла из одного байта');
  assert.equal(indexOfBytes(hay, 'x', 1), 1);
  assert.equal(indexOfBytes(hay, [0x61, 0x62]), 2, 'игла — обычный массив');
  assert.equal(indexOfBytes(hay, latin1Encode('abcxx')), 2, 'игла — Uint8Array');
  assert.equal(indexOfBytes(hay, latin1Encode('abcxx'), 3), 7, 'Uint8Array с from');
  assert.equal(indexOfBytes(latin1Encode('aaab'), 'aab'), 1, 'перекрывающиеся вхождения');
});

test('bytes: lastIndexOfBytes — последнее вхождение и правая граница fromEnd', () => {
  const hay = latin1Encode('xxabcxxabcxx');
  assert.equal(lastIndexOfBytes(hay, 'abc'), 7);
  assert.equal(lastIndexOfBytes(hay, 'abc', 8), 2, 'fromEnd ограничивает правую границу: совпадение должно укладываться целиком');
  assert.equal(lastIndexOfBytes(hay, 'abc', 2), -1);
  assert.equal(lastIndexOfBytes(hay, 'abc', 999), 7, 'fromEnd больше длины — ищем с конца');
  assert.equal(lastIndexOfBytes(hay, 'zzz'), -1);
  assert.equal(lastIndexOfBytes(hay, ''), hay.length);
  assert.equal(lastIndexOfBytes(hay, 'x'), 11);
  assert.equal(lastIndexOfBytes(hay, Uint8Array.from([0x61, 0x62])), 7);
});

// ---------------------------------------------------------------------------
// util/bytes.js — склейка, ChunkBuilder, ByteReader
// ---------------------------------------------------------------------------

test('bytes: concatBytes склеивает части в новый буфер', () => {
  const a = Uint8Array.from([1, 2]);
  const b = Uint8Array.from([3]);
  const res = concatBytes([a, new Uint8Array(0), b]);
  assert.deepEqual(Array.from(res), [1, 2, 3]);
  a[0] = 9;
  b[0] = 9;
  assert.deepEqual(Array.from(res), [1, 2, 3], 'результат не зависит от изменения исходных массивов');
  assert.equal(concatBytes([]).length, 0);
});

test('bytes: ChunkBuilder сохраняет порядок кусков, длину и пропускает пустые', () => {
  const cb = new ChunkBuilder();
  assert.equal(cb.length, 0);
  cb.push([1, 2])
    .push(new Uint8Array(0))
    .push(null)
    .push(undefined)
    .push(Uint8Array.from([3, 4]))
    .push([5]);
  assert.equal(cb.length, 5);
  assert.equal(cb.parts.length, 3, 'пустые куски не добавляются');
  assertBytesEqual(cb.toBytes(), Uint8Array.from([1, 2, 3, 4, 5]));
  assert.equal(cb.toBytes().length, 5);
  assert.equal(new ChunkBuilder().toBytes().length, 0);
});

test('bytes: ByteReader — последовательное чтение, ascii/fourcc, skip/seek/bytesOf', () => {
  const r = new ByteReader(Uint8Array.from([0x01, 0x02, 0x03, 0x04, 0x41, 0x42]));
  assert.equal(r.remaining, 6);
  assert.equal(r.u8(), 1);
  assert.equal(r.u16(), 0x0203, 'по умолчанию big-endian');
  assert.equal(r.pos, 3);
  assert.equal(r.remaining, 3);
  assert.equal(r.ascii(3), '\u0004AB');
  assert.equal(r.remaining, 0);

  const four = new ByteReader(latin1Encode('RIFFabcd'));
  assert.equal(four.fourcc(), 'RIFF');
  assert.equal(four.remaining, 4);

  const rle = new ByteReader(Uint8Array.from([0x01, 0x00, 0x00, 0x00, 0x41, 0x42]));
  rle.le = true;
  assert.equal(rle.u32(), 1);
  assert.equal(rle.ascii(2), 'AB');
  assert.equal(rle.remaining, 0);

  const r64 = new ByteReader(Uint8Array.from([1, 0, 0, 0, 1, 0, 0, 0]));
  r64.le = true;
  assert.equal(r64.u64(), 4294967297);
  const r64be = new ByteReader(Uint8Array.from([0, 0, 0, 1, 0, 0, 0, 2]));
  assert.equal(r64be.u64(), 4294967298);

  const r3 = new ByteReader(Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]), 2);
  assert.equal(r3.pos, 2);
  assert.deepEqual(Array.from(r3.bytesOf(3)), [3, 4, 5]);
  assert.equal(r3.pos, 5);
  assert.equal(r3.skip(2).pos, 7);
  assert.equal(r3.seek(0).pos, 0);
  assert.equal(r3.remaining, 10);
  assert.equal(r3.ensure(10), r3, 'ensure возвращает этот же читатель');
});

test('bytes: ByteReader бросает RangeError(TRUNCATED_MESSAGE) при выходе за границы', () => {
  const isTruncated = (err) => err instanceof RangeError && err.message === TRUNCATED_MESSAGE;
  assert.throws(() => new ByteReader(Uint8Array.from([1])).u16(), isTruncated);
  assert.throws(() => new ByteReader(Uint8Array.from([1])).u32(), isTruncated);
  assert.throws(() => new ByteReader(Uint8Array.from([1])).u64(), isTruncated);
  assert.throws(() => new ByteReader(Uint8Array.from([1, 2])).bytesOf(3), isTruncated);
  assert.throws(() => new ByteReader(Uint8Array.from([1, 2])).ascii(3), isTruncated);
  assert.throws(() => new ByteReader(Uint8Array.from([1, 2])).skip(3), isTruncated);
  assert.throws(() => new ByteReader(Uint8Array.from([1, 2])).fourcc(), isTruncated);
  assert.throws(() => new ByteReader(Uint8Array.from([1, 2])).seek(5), isTruncated);
  assert.throws(() => new ByteReader(Uint8Array.from([1, 2])).seek(-1), isTruncated);
  // пустой массив — нет ни одного байта
  assert.throws(() => new ByteReader(new Uint8Array(0)).u8(), isTruncated);
});

// ---------------------------------------------------------------------------
// util/bytes.js — декодирование, hex, прочие хелперы
// ---------------------------------------------------------------------------

test('bytes: smartDecode — валидный UTF-8 как строка, невалидный → Latin-1', () => {
  const text = 'Привет, мир';
  assert.equal(smartDecode(utf8Encode(text)), text);
  assert.equal(smartDecode(Uint8Array.from([0xcf, 0xf0])), String.fromCharCode(0xcf, 0xf0));
  assert.equal(smartDecode(Uint8Array.from([0x41, 0xe9])), `A${String.fromCharCode(0xe9)}`);

  const mixed = concatBytes([utf8Encode('ab'), utf8Encode('Привет')]);
  assert.equal(smartDecode(mixed, 2), 'Привет');
  assert.equal(smartDecode(mixed, 0, 2), 'ab', 'учитывается диапазон [start, end)');
  assert.equal(latin1Decode(utf8Encode('é'), 0, 2), 'Ã©', 'latin1Decode декодирует побайтово');
});

test('bytes: matchesAt — строка, массив, Uint8Array и границы', () => {
  const abc = latin1Encode('abc');
  assert.equal(matchesAt(abc, 0, 'abc'), true);
  assert.equal(matchesAt(abc, 1, 'bc'), true);
  assert.equal(matchesAt(abc, 2, 'bc'), false);
  assert.equal(matchesAt(abc, 0, 'ab'), true);
  assert.equal(matchesAt(abc, 0, [0x61, 0x62, 0x63]), true);
  assert.equal(matchesAt(abc, 0, Uint8Array.from([0x61, 0x63])), false);
  assert.equal(matchesAt(abc, -1, 'a'), false);
  assert.equal(matchesAt(abc, 3, 'a'), false, 'смещение на конце массива');
  assert.equal(matchesAt(abc, 5, 'a'), false, 'смещение за пределами массива');
  assert.equal(matchesAt(abc, 0, ''), true);
  assert.equal(matchesAt(abc, 2, 'c'), true);
});

test('bytes: toHex — нижний регистр, ограничение max, пустой массив', () => {
  const b = Uint8Array.from([0x01, 0xab, 0xff, 0x00]);
  assert.equal(toHex(b), '01abff00');
  assert.equal(toHex(b, 2), '01ab');
  assert.equal(toHex(b, 100), '01abff00');
  assert.equal(toHex(b, 0), '');
  assert.equal(toHex(new Uint8Array(0)), '');
});

test('bytes: assertRange, sliceBytes, copyBytes, fillRange', () => {
  const b = Uint8Array.from([1, 2, 3, 4]);
  assert.doesNotThrow(() => assertRange(b, 0, 4));
  assert.doesNotThrow(() => assertRange(b, 4, 0));
  assert.throws(() => assertRange(b, 0, 5), (err) => err instanceof RangeError && err.message === TRUNCATED_MESSAGE);
  assert.throws(() => assertRange(b, -1), RangeError);
  assert.throws(() => assertRange(b, 1.5), RangeError);
  assert.throws(() => assertRange('1234', 0, 1), TypeError);

  assert.equal(toHex(sliceBytes(b, 2)), '0304');
  assert.equal(toHex(sliceBytes(b, -5, 99)), '01020304');
  assert.equal(toHex(sliceBytes(b, 3, 2)), '', 'обратный диапазон — пустой результат');
  assert.equal(toHex(b), '01020304', 'sliceBytes не меняет исходный массив');

  const copy = copyBytes(b);
  copy[0] = 9;
  assert.equal(b[0], 1, 'copyBytes возвращает независимую копию');
  assert.notEqual(copy, b);

  const f = Uint8Array.from([1, 2, 3, 4]);
  fillRange(f, 1, 3, 9);
  assert.equal(toHex(f), '01090904');
  fillRange(f, -5, 99, 7);
  assert.equal(toHex(f), '07070707', 'границы обрезаются по длине массива');
  fillRange(f, 3, 2, 0);
  assert.equal(toHex(f), '07070707', 'пустой/обратный диапазон ничего не меняет');
});

test('bytes: formatNumber — без хвостовых нулей, нечисла → пустая строка', () => {
  assert.equal(formatNumber(3.14159265, 2), '3.14');
  assert.equal(formatNumber(2.5), '2.5');
  assert.equal(formatNumber(2), '2');
  assert.equal(formatNumber(1.2300000001, 4), '1.23');
  assert.equal(formatNumber(NaN), '');
  assert.equal(formatNumber(Infinity), '');
});

// ---------------------------------------------------------------------------
// util/inflate.js
// ---------------------------------------------------------------------------

/** Наборы данных для round-trip: короткие, длинные, повторяющиеся, несжимаемые. */
function inflateSamples() {
  return [
    ['пустые данные', new Uint8Array(0)],
    ['короткая строка', utf8Encode('Hi!')],
    ['длинный текст', utf8Encode('The quick brown fox jumps over the lazy dog. '.repeat(60))],
    ['повторяющиеся данные', new Uint8Array(100000).fill(0x41)],
    ['шаблон 0..250', Uint8Array.from({ length: 5000 }, (_, i) => i % 251)],
    ['псевдослучайные байты', lcgBytes(70000)],
  ];
}

test('inflate: round-trip raw DEFLATE на коротких, длинных и повторяющихся данных', () => {
  for (const [name, data] of inflateSamples()) {
    for (const level of [0, 1, 6, 9]) {
      const packed = deflateRaw(data, level);
      assertBytesEqual(inflateRaw(packed, data.length), data, `${name}, уровень ${level}, с подсказкой размера`);
      assertBytesEqual(inflateRaw(packed), data, `${name}, уровень ${level}, без подсказки`);
    }
  }
});

test('inflate: zlib-обёртка (RFC 1950) и looksLikeZlib', () => {
  for (const [name, data] of inflateSamples()) {
    const packed = deflateZlib(data);
    assertBytesEqual(zlibInflate(packed, data.length), data, `${name}: с подсказкой размера`);
    assertBytesEqual(zlibInflate(packed), data, `${name}: без подсказки`);
    assert.equal(looksLikeZlib(packed), true, `${name}: заголовок zlib распознан`);
  }
  const raw = deflateRaw(utf8Encode('raw deflate без zlib-заголовка'));
  assert.equal(looksLikeZlib(raw), false, 'raw DEFLATE не выглядит как zlib');
  assert.equal(looksLikeZlib(new Uint8Array(0)), false);
  assert.equal(looksLikeZlib(new Uint8Array([0x78])), false);
  assert.equal(looksLikeZlib(new Uint8Array([0x78, 0x9c])), true);
});

test('inflate: битые сжатые данные — понятная ошибка, а не падение', () => {
  const BAD = /Повреждённые сжатые данные/;
  const bad = [
    new Uint8Array(0),
    new Uint8Array([0xff]),
    new Uint8Array([0x07]), // тип блока 3 — зарезервирован
    new Uint8Array([0x00]), // stored-блок без длины
    new Uint8Array([0x00, 0x00, 0x00, 0xff, 0xff]), // stored-блок с неверным ~len
    new Uint8Array([0xff, 0xff, 0xff, 0xff]),
    latin1Encode('это не сжатые данные, а просто текст'),
  ];
  for (const src of bad) {
    assert.throws(() => inflateRaw(src), BAD, `raw DEFLATE, длина ${src.length}`);
  }
  const packed = deflateRaw(utf8Encode('обрезанный поток данных '.repeat(30)));
  assert.throws(() => inflateRaw(packed.subarray(0, 1)), BAD, 'обрезанный поток (1 байт)');
  assert.throws(() => inflateRaw(packed.subarray(0, 5)), BAD, 'обрезанный поток (5 байт)');
  assert.throws(() => inflateRaw(packed.subarray(0, packed.length - 2)), BAD, 'поток без хвоста');
});

test('inflate: zlibInflate отклоняет неверный заголовок и предустановленный словарь', () => {
  const BAD = /Повреждённые сжатые данные/;
  assert.throws(() => zlibInflate(new Uint8Array(0)), BAD);
  assert.throws(() => zlibInflate(new Uint8Array([0x78])), BAD);
  assert.throws(() => zlibInflate(new Uint8Array([0x78, 0x9d, 0x00])), BAD, 'контрольная сумма заголовка не сходится');

  const badCmf = deflateZlib(utf8Encode('данные'));
  badCmf[0] = 0x79;
  assert.throws(() => zlibInflate(badCmf), BAD, 'метод сжатия не deflate');

  assert.throws(() => zlibInflate(new Uint8Array([0x78, 0xbb, 0, 0, 0, 0])), /словар/, 'FDICT: словарь не поддерживается');
});

// ---------------------------------------------------------------------------
// util/zip.js
// ---------------------------------------------------------------------------

const ZIP_HELLO = 'Hello, ZIP!';
const ZIP_CYR_NAME = 'folder/данные.bin';
const ZIP_CYR_BYTES = Uint8Array.from([0, 1, 2, 254, 255]);

/** Небольшой архив из трёх stored-записей (ASCII-имя, кириллическое имя, пустая запись). */
function buildSampleZip() {
  return writeZip([
    { name: 'hello.txt', data: utf8Encode(ZIP_HELLO) },
    { name: ZIP_CYR_NAME, data: ZIP_CYR_BYTES },
    { name: 'empty.txt', data: new Uint8Array(0) },
  ]);
}

test('zip: writeZip → readZip — порядок записей, имена и содержимое', () => {
  const archive = buildSampleZip();
  assert.equal(looksLikeZip(archive), true);
  assert.equal(Buffer.compare(Buffer.from(archive), Buffer.from(writeZip([
    { name: 'hello.txt', data: utf8Encode(ZIP_HELLO) },
    { name: ZIP_CYR_NAME, data: ZIP_CYR_BYTES },
    { name: 'empty.txt', data: new Uint8Array(0) },
  ]))), 0, 'сборка детерминирована');

  const zr = readZip(archive);
  assert.deepEqual(zr.entries.map((e) => e.name), ['hello.txt', ZIP_CYR_NAME, 'empty.txt']);
  assert.equal(new TextDecoder().decode(readZipEntry(archive, zr.entries[0])), ZIP_HELLO);
  assertBytesEqual(readZipEntry(archive, zr.entries[1]), ZIP_CYR_BYTES);
  assert.equal(readZipEntry(archive, zr.entries[2]).length, 0);

  assertBytesEqual(readZipEntryByName(archive, zr, 'hello.txt'), utf8Encode(ZIP_HELLO));
  assert.equal(readZipEntryByName(archive, zr, 'nope.txt'), null);
  assert.equal(findEntry(zr, 'empty.txt').name, 'empty.txt');
  assert.equal(findEntry(zr, 'nope.txt'), null);
  assert.equal(hasEntry(zr, ZIP_CYR_NAME), true);
  assert.equal(hasEntry(zr, 'nope.txt'), false);

  for (const e of zr.entries) {
    assert.equal(e.method, 0, 'записи пишутся без сжатия');
    assert.equal(e.encrypted, false);
    assert.equal(e.isDirectory, false);
    assert.equal(e.crc32, crc32(readZipEntry(archive, e)), 'CRC32 записи совпадает с содержимым');
  }

  // пустой архив — только EOCD (22 байта)
  const empty = writeZip([]);
  assert.equal(empty.length, 22);
  assert.deepEqual(readZip(empty).entries, []);
  assert.equal(readZip(empty).eocdOffset, 0);
});

test('zip: даты 1980-01-01, нет extra-полей и комментариев, флаг UTF-8 для не-ASCII имён', () => {
  assert.equal(DOS_TIME_1980, 0x0000);
  assert.equal(DOS_DATE_1980, 0x0021);

  const archive = buildSampleZip();
  const zr = readZip(archive);
  assert.equal(u32le(archive, 0), SIG_LOCAL, 'первый локальный заголовок на месте');
  assert.equal(u32le(archive, zr.eocdOffset), SIG_EOCD, 'EOCD в конце архива');
  assert.equal(zr.eocdOffset, archive.length - 22, 'EOCD — последние 22 байта');

  for (const e of zr.entries) {
    assert.equal(e.modDate, DOS_DATE_1980);
    assert.equal(e.modTime, DOS_TIME_1980);
    assert.equal(e.extraLen, 0, 'в центральном каталоге нет extra-поля');
    assert.equal(e.localExtraLen, 0, 'в локальном заголовке нет extra-поля');
    assert.equal(e.extraFields.length, 0);
    assert.equal(e.commentLen, 0);
    assert.equal(e.entryComment, '');
    assert.equal(e.zip64, false);
  }
  // DOS-дата 0x0021 = 1980-01-01, время 0x0000 = 00:00:00
  const date = zr.entries[0].modDate;
  assert.deepEqual(
    [1980 + ((date >> 9) & 0x7f), (date >> 5) & 0x0f, date & 0x1f, zr.entries[0].modTime & 0x1f],
    [1980, 1, 1, 0],
  );

  assert.equal(zr.comment, '');
  assert.equal(zr.commentBytes.length, 0);

  const [asciiEntry, cyrEntry] = zr.entries;
  assert.equal(asciiEntry.flags, 0, 'ASCII-имя — без флагов');
  assert.equal(cyrEntry.flags & 0x0800, 0x0800, 'не-ASCII имя помечено флагом UTF-8');
  assert.equal(cyrEntry.name, ZIP_CYR_NAME);

  // между центральным каталогом и EOCD нет записей Zip64
  const cdSize = u32le(archive, zr.eocdOffset + 12);
  const cdOffset = u32le(archive, zr.eocdOffset + 16);
  assert.equal(cdOffset + cdSize, zr.eocdOffset, 'после каталога сразу идёт EOCD (без Zip64)');
  assert.equal(u16le(archive, zr.eocdOffset + 8), 3);
  assert.equal(u16le(archive, zr.eocdOffset + 10), 3);
});

test('zip: запись method 8 (DEFLATE) из готовых сжатых байтов читается обратно', () => {
  const data = utf8Encode('Сжатая запись ZIP. '.repeat(40));
  const compressed = deflateRaw(data);
  assert.ok(compressed.length < data.length, 'данные должны сжиматься');

  const archive = writeZip([
    { name: 'plain.txt', data: utf8Encode('plain') },
    { name: 'packed.txt', compressed, crc32: crc32(data), uncompSize: data.length, method: 8 },
  ]);
  const zr = readZip(archive);
  const e = findEntry(zr, 'packed.txt');
  assert.ok(e);
  assert.equal(e.method, 8);
  assert.equal(e.compSize, compressed.length);
  assert.equal(e.uncompSize, data.length);
  assert.equal(e.crc32, crc32(data));
  assertBytesEqual(readZipEntry(archive, e), data);
  assertBytesEqual(readZipEntryByName(archive, zr, 'packed.txt'), data);
  assert.equal(new TextDecoder().decode(readZipEntryByName(archive, zr, 'plain.txt')), 'plain');

  // метод сжатия 8, но байты не deflate → readZipEntry бросает понятную ошибку
  const broken = writeZip([{ name: 'broken.bin', compressed: latin1Encode('not deflate'), crc32: 0, uncompSize: 100, method: 8 }]);
  const brokenEntry = readZip(broken).entries[0];
  assert.throws(() => readZipEntry(broken, brokenEntry), /Повреждённые сжатые данные/);
});

test('zip: keepEntry переносит сжатые байты как есть; пересборка архива байт-в-байт', () => {
  const data = utf8Encode('Сжатая запись для keepEntry. '.repeat(40));
  const compressed = deflateRaw(data);
  const original = writeZip([
    { name: 'plain.txt', data: utf8Encode('plain text') },
    { name: 'packed.txt', compressed, crc32: crc32(data), uncompSize: data.length, method: 8 },
    { name: ZIP_CYR_NAME, data: ZIP_CYR_BYTES },
  ]);
  const zr = readZip(original);
  const kept = zr.entries.map((e) => keepEntry(original, e));
  assertBytesEqual(kept[1].compressed, compressed, 'сжатые байты не перепаковываются');
  assert.equal(kept[1].method, 8);
  assert.equal(kept[2].nameIsBytes, true);
  assert.deepEqual(Array.from(kept[2].name), Array.from(utf8Encode(ZIP_CYR_NAME)));

  const rebuilt = writeZip(kept);
  assertBytesEqual(rebuilt, original, 'пересборка неизменённых записей даёт тот же архив');

  // заменяем одну запись новым содержимым — остальные не тронуты
  const updated = kept.slice();
  updated[0] = newStoredEntry('plain.txt', utf8Encode('новый текст'), zr.entries[0]);
  assert.equal(updated[0].method, 0);
  const rebuilt2 = writeZip(updated);
  const zr2 = readZip(rebuilt2);
  assert.equal(new TextDecoder().decode(readZipEntryByName(rebuilt2, zr2, 'plain.txt')), 'новый текст');
  assertBytesEqual(readZipEntry(rebuilt2, findEntry(zr2, 'packed.txt')), data);
  assertBytesEqual(readZipEntryByName(rebuilt2, zr2, ZIP_CYR_NAME), ZIP_CYR_BYTES);
  assert.equal(findEntry(zr2, 'packed.txt').modDate, DOS_DATE_1980, 'дата пересобранной записи сброшена на 1980-01-01');
});

test('zip: вендорный JSZip читает наш архив', async () => {
  const JSZip = getJSZip();
  assert.equal(typeof JSZip, 'function');

  const archive = buildSampleZip();
  const jz = await JSZip.loadAsync(archive);
  assert.deepEqual(Object.keys(jz.files).sort(), ['empty.txt', ZIP_CYR_NAME, 'hello.txt']);
  assert.equal(await jz.file('hello.txt').async('string'), ZIP_HELLO);
  assertBytesEqual(await jz.file(ZIP_CYR_NAME).async('uint8array'), ZIP_CYR_BYTES);
  assert.equal(await jz.file('empty.txt').async('string'), '');
  const date = jz.file('hello.txt').date;
  assert.deepEqual(
    [date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate(), date.getUTCHours(), date.getUTCMinutes()],
    [1980, 1, 1, 0, 0],
  );
  assert.ok(!jz.comment, 'комментария архива нет');
});

test('zip: наш readZip читает архивы, собранные JSZip (STORE и DEFLATE)', async () => {
  const JSZip = getJSZip();
  const betaText = 'бета-содержимое '.repeat(10);
  const jz = new JSZip();
  jz.file('alpha.txt', 'alpha content');
  jz.file('nested/бета.txt', betaText);

  for (const compression of ['STORE', 'DEFLATE']) {
    const bytes = new Uint8Array(await jz.generateAsync({ type: 'uint8array', compression }));
    const zr = readZip(bytes);
    assert.deepEqual(
      zr.entries.map((e) => e.name).sort(),
      ['alpha.txt', 'nested/', 'nested/бета.txt'],
      `${compression}: JSZip добавляет запись каталога`,
    );
    assert.equal(new TextDecoder().decode(readZipEntryByName(bytes, zr, 'alpha.txt')), 'alpha content', compression);
    assert.equal(new TextDecoder().decode(readZipEntryByName(bytes, zr, 'nested/бета.txt')), betaText, compression);
    assert.equal(findEntry(zr, 'nested/').isDirectory, true);

    const beta = findEntry(zr, 'nested/бета.txt');
    if (compression === 'DEFLATE') {
      assert.equal(beta.method, 8, compression);
      assert.ok(beta.compSize < beta.uncompSize, `${compression}: запись действительно сжата`);
    } else {
      assert.equal(beta.method, 0, compression);
      assert.equal(beta.compSize, beta.uncompSize, compression);
    }
    assert.equal(beta.crc32, crc32(utf8Encode(betaText)), `${compression}: CRC32 записи`);
  }
});

test('zip: повреждённые данные → ошибка, looksLikeZip и parseExtraFields', () => {
  const ZIP_ERR = /ZIP-архив повреждён или обрезан/;
  const archive = buildSampleZip();
  const bad = [
    new Uint8Array(0),
    new Uint8Array(21),
    new Uint8Array(100),
    latin1Encode('PK\x03\x04это не архив, а просто текст'),
    archive.subarray(0, archive.length - 30),
  ];
  for (const bytes of bad) {
    assert.throws(() => readZip(bytes), ZIP_ERR, `readZip, длина ${bytes.length}`);
  }

  assert.equal(looksLikeZip(archive), true);
  assert.equal(looksLikeZip(Uint8Array.from([0x50, 0x4b, 0x05, 0x06])), true);
  assert.equal(looksLikeZip(Uint8Array.from([0x50, 0x4b, 0x07, 0x08])), true);
  assert.equal(looksLikeZip(latin1Encode('PK\x01\x02')), false);
  assert.equal(looksLikeZip(new Uint8Array(3)), false);

  const extra = parseExtraFields(Uint8Array.from([1, 0, 2, 0, 0xaa, 0xbb, 9, 0, 1, 0, 0xcc]));
  assert.deepEqual(extra.map((f) => [f.id, Array.from(f.data)]), [[1, [0xaa, 0xbb]], [9, [0xcc]]]);
  assert.deepEqual(parseExtraFields(new Uint8Array(0)), []);
});

// ---------------------------------------------------------------------------
// util/field.js
// ---------------------------------------------------------------------------

test('field: normalizeValue — обрезка до 120 символов с «…», пробелы и управляющие символы', () => {
  assert.equal(MAX_VALUE_LENGTH, 120);
  assert.equal(normalizeValue('a'.repeat(119) + 'b'), 'a'.repeat(119) + 'b', '120 символов не обрезаются');
  assert.equal(normalizeValue('b'.repeat(120)), 'b'.repeat(120));

  const long = normalizeValue('a'.repeat(200));
  assert.equal(long.length, 120);
  assert.equal(long, 'a'.repeat(119) + '…');
  assert.equal(normalizeValue('b'.repeat(121)), 'b'.repeat(119) + '…');
  assert.equal(normalizeValue('x'.repeat(118) + '  yy'), 'x'.repeat(118) + '…', 'пробел перед «…» убирается');

  assert.equal(normalizeValue('  a\n\tb   c  '), 'a b c');
  assert.equal(normalizeValue('a\u0000b\u007fc'), 'a b c');
  assert.equal(normalizeValue(null), '');
  assert.equal(normalizeValue(undefined), '');
  assert.equal(normalizeValue(42), '42');
});

test('field: field() отбрасывает пустые значения и проставляет risk', () => {
  assert.equal(field('author', 'Автор', ''), null);
  assert.equal(field('author', 'Автор', '   \n\t '), null);
  assert.equal(field('author', 'Автор', null), null);
  assert.equal(field('author', 'Автор', undefined), null);
  assert.deepEqual(field('author', 'Автор', '  Test Author  '), { kind: 'author', name: 'Автор', value: 'Test Author', risk: 'low' });
  assert.deepEqual(field('gps', 'GPS-широта', '55.75', 'high'), { kind: 'gps', name: 'GPS-широта', value: '55.75', risk: 'high' });
  assert.deepEqual(field('serial', 'Серийный номер', 12345), { kind: 'serial', name: 'Серийный номер', value: '12345', risk: 'low' });
});

test('field: finalizeFields убирает null, пустые значения, дубликаты и ограничивает количество', () => {
  const list = [
    field('author', 'Автор', 'Test'),
    null,
    field('author', 'Автор', 'Test'), // дубликат kind+name+value
    field('author', 'Автор', 'Other'),
    field('software', 'Программа', 'Test'), // то же значение, но другой kind — не дубликат
    { kind: 'other', name: 'Пустое', value: '', risk: 'low' },
  ];
  assert.deepEqual(
    finalizeFields(list).map((f) => `${f.kind}:${f.name}:${f.value}`),
    ['author:Автор:Test', 'author:Автор:Other', 'software:Программа:Test'],
  );
  assert.deepEqual(finalizeFields([]), []);
  assert.deepEqual(finalizeFields([null, undefined]), []);

  const many = Array.from({ length: 100 }, (_, i) => field('tag', 'Тег', `значение ${i}`));
  assert.equal(finalizeFields(many).length, 80, 'лимит по умолчанию — 80 полей');
  assert.equal(finalizeFields(many, 5).length, 5);
  assert.equal(finalizeFields(many, 1).length, 1);
  assert.deepEqual(finalizeFields(many, 5).map((f) => f.value), ['значение 0', 'значение 1', 'значение 2', 'значение 3', 'значение 4']);
});

test('field: safeTry возвращает результат или fallback при ошибке', () => {
  assert.deepEqual(
    safeTry(() => [field('author', 'Автор', 'X')], []),
    [{ kind: 'author', name: 'Автор', value: 'X', risk: 'low' }],
  );
  assert.equal(safeTry(() => 42, 0), 42);
  const fallback = [];
  assert.equal(safeTry(() => { throw new Error('парсер упал'); }, fallback), fallback);
  assert.equal(safeTry(() => { throw 'строка'; }, null), null);
});

// ---------------------------------------------------------------------------
// util/xml.js
// ---------------------------------------------------------------------------

test('xml: escapeXml и escapeXmlAttr', () => {
  assert.equal(escapeXml('a<b>&"c"'), 'a&lt;b&gt;&amp;"c"');
  assert.equal(escapeXmlAttr('a<b>&"c"'), 'a&lt;b&gt;&amp;&quot;c&quot;');
  assert.equal(escapeXml('без спецсимволов'), 'без спецсимволов');
  assert.equal(escapeXmlAttr("it's"), "it's");
  assert.equal(escapeXml(123), '123');
});

test('xml: decodeXmlEntities — именованные и числовые сущности', () => {
  assert.equal(decodeXmlEntities('&amp;&lt;&gt;&quot;&apos;'), '&<>"\'');
  assert.equal(decodeXmlEntities('&#65;&#x42;'), 'AB');
  assert.equal(decodeXmlEntities('&#x1F600;'), String.fromCodePoint(0x1f600));
  assert.equal(decodeXmlEntities('&unknown; &#xZZ;'), '&unknown; &#xZZ;', 'неизвестные сущности остаются как есть');
  assert.equal(decodeXmlEntities('&#x110000;'), '&#x110000;', 'код вне Unicode остаётся как есть');
  assert.equal(decodeXmlEntities('просто текст'), 'просто текст');
});

test('xml: xmlText убирает теги, декодирует сущности и схлопывает пробелы', () => {
  assert.equal(xmlText('<a>Hello <b>world</b> &amp; more</a>'), 'Hello world & more');
  assert.equal(xmlText('  <dc:title>Заголовок</dc:title>\n  '), 'Заголовок');
  assert.equal(xmlText(''), '');
  assert.equal(xmlText('&lt;тег&gt;'), '<тег>');
});

test('xml: parseAttributes разбирает двойные и одинарные кавычки, пробелы и сущности', () => {
  const attrs = parseAttributes(`dc:creator="Test Author" xmp:CreatorTool='TestSoft &amp; Co' foo="&#65;" data-x = "1"`);
  assert.deepEqual(attrs, {
    'dc:creator': 'Test Author',
    'xmp:CreatorTool': 'TestSoft & Co',
    foo: 'A',
    'data-x': '1',
  });
  assert.deepEqual(parseAttributes(''), {});
  assert.deepEqual(parseAttributes('без атрибутов'), {});
});

test('xml: elementText возвращает текст первого элемента или null', () => {
  assert.equal(elementText('<x><dc:title>My <b>Title</b></dc:title></x>', 'dc:title'), 'My Title');
  assert.equal(elementText('<dc:title xml:lang="ru">Заголовок &amp; текст</dc:title>', 'dc:title'), 'Заголовок & текст');
  assert.equal(elementText('<x><dc:title>Первый</dc:title><dc:title>Второй</dc:title></x>', 'dc:title'), 'Первый');
  assert.equal(elementText('<mwg-rs:Location>Paris</mwg-rs:Location>', 'mwg-rs:Location'), 'Paris', 'дефис в имени тега');
  assert.equal(elementText('<x/>', 'dc:title'), null);
  assert.equal(elementText('<dc:title></dc:title>', 'dc:title'), '');
});

// ---------------------------------------------------------------------------
// formats/xmp.js
// ---------------------------------------------------------------------------

/** Атрибутная (компактная) форма XMP — как у Adobe. */
const XMP_ATTR = '<x:xmpmeta xmlns:x="adobe:ns:meta/">'
  + '<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">'
  + '<rdf:Description rdf:about="" xmlns:dc="http://purl.org/dc/elements/1.1/" '
  + 'xmlns:xmp="http://ns.adobe.com/xap/1.0/" xmlns:photoshop="http://ns.adobe.com/photoshop/1.0/" '
  + 'dc:creator="Test Author" xmp:CreatorTool="TestSoft XMP 2.0" dc:format="image/jpeg" '
  + 'dc:audience="public" photoshop:ColorMode="3"/>'
  + '</rdf:RDF></x:xmpmeta>';

/** Элементная форма XMP (как у Photoshop/Lightroom): свойства с rdf:Seq / rdf:Bag. */
const XMP_ELEM = '<x:xmpmeta xmlns:x="adobe:ns:meta/">'
  + '<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">'
  + '<rdf:Description rdf:about="" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:xmp="http://ns.adobe.com/xap/1.0/">'
  + '<dc:creator><rdf:Seq><rdf:li>Test Author</rdf:li></rdf:Seq></dc:creator>'
  + '<dc:subject><rdf:Bag><rdf:li>travel</rdf:li><rdf:li>sea</rdf:li></rdf:Bag></dc:subject>'
  + '<xmp:CreatorTool>Adobe Photoshop 25.0</xmp:CreatorTool>'
  + '</rdf:Description></rdf:RDF></x:xmpmeta>';

test('xmp: атрибутная форма rdf:Description → автор (high) и программа (medium)', () => {
  const fields = parseXmpFields(XMP_ATTR);
  assert.deepEqual(fields.find((f) => f.name === 'Автор (XMP)'), {
    kind: 'author', name: 'Автор (XMP)', value: 'Test Author', risk: 'high',
  });
  assert.deepEqual(fields.find((f) => f.name === 'Программа (XMP)'), {
    kind: 'software', name: 'Программа (XMP)', value: 'TestSoft XMP 2.0', risk: 'medium',
  });
  assert.deepEqual(fields.find((f) => f.name === 'Формат (XMP)'), {
    kind: 'other', name: 'Формат (XMP)', value: 'image/jpeg', risk: 'low',
  });
  assert.deepEqual(fields.find((f) => f.name === 'XMP: dc:audience'), {
    kind: 'xmp', name: 'XMP: dc:audience', value: 'public', risk: 'low',
  }, 'неизвестное свойство известного префикса показывается как XMP: ...');

  assert.equal(fields.some((f) => f.name.includes('ColorMode')), false, 'служебные свойства (SKIP_NAMES) не показываются');
  assert.equal(fields.some((f) => /rdf:about|xmlns/.test(f.name)), false, 'служебные атрибуты RDF не показываются');
  assert.equal(fields.length, 4);
});

test('xmp: элементная форма (Seq/Bag) → автор, ключевые слова, программа', () => {
  const fields = parseXmpFields(XMP_ELEM);
  assert.equal(fields.length, 3);
  assert.deepEqual(fields.find((f) => f.name === 'Автор (XMP)'), {
    kind: 'author', name: 'Автор (XMP)', value: 'Test Author', risk: 'high',
  });
  assert.deepEqual(fields.find((f) => f.name === 'Ключевые слова (XMP)'), {
    kind: 'keyword', name: 'Ключевые слова (XMP)', value: 'travel, sea', risk: 'medium',
  });
  assert.deepEqual(fields.find((f) => f.name === 'Программа (XMP)'), {
    kind: 'software', name: 'Программа (XMP)', value: 'Adobe Photoshop 25.0', risk: 'medium',
  });
});

test('xmp: extractXmpPacket вырезает пакет из произвольного текста', () => {
  const doc = `префикс\n${XMP_ELEM}\nсуффикс`;
  assert.equal(extractXmpPacket(doc), XMP_ELEM);
  assert.equal(extractXmpPacket(`мусор <rdf:RDF><rdf:Description/></rdf:RDF> хвост`), '<rdf:RDF><rdf:Description/></rdf:RDF>');
  assert.equal(extractXmpPacket('здесь нет XMP'), null);
  assert.equal(extractXmpPacket('<x:xmpmeta>не закрыт'), null);

  // пакет, вырезанный из документа, разбирается теми же полями
  assert.deepEqual(parseXmpFields(extractXmpPacket(doc)), parseXmpFields(XMP_ELEM));
});

test('xmp: пустой текст и текст без rdf: дают пустой список', () => {
  assert.deepEqual(parseXmpFields(''), []);
  assert.deepEqual(parseXmpFields('   '), []);
  assert.deepEqual(parseXmpFields('<svg><metadata>нет rdf</metadata></svg>'), []);
  assert.deepEqual(parseXmpFields(null), []);
  assert.deepEqual(parseXmpFields(undefined), []);
  assert.deepEqual(parseXmpFields(123), []);
  assert.deepEqual(parseXmpFields('<rdf:RDF></rdf:RDF>'), [], 'rdf: есть, но свойств нет');
});
