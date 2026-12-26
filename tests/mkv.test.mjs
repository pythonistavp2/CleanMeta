/**
 * Тесты обработчика MKV/WebM (`src/formats/mkv.js`).
 *
 * Часть проверок идёт на готовых фикстурах `tests/fixtures/tags.mkv`, `tags.webm`,
 * `clean.mkv`, `clean.webm` (структура EBML, байт-в-байт сохранность кластеров,
 * пересчёт Cues/SeekHead, ffprobe/ffmpeg). Часть — на синтетике, собранной прямо
 * в тесте (мини-парсер и конструктор EBML свои, независимые от модуля). Свои
 * файлы для ffprobe генерируются ffmpeg во временную папку ОС и удаляются после
 * прогона; если ffmpeg/ffprobe нет, соответствующие тесты пропускаются.
 */

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { crc32 } from 'node:zlib';
import { scan, clean } from '../src/formats/mkv.js';

// ---------------------------------------------------------------------------
// Окружение, фикстуры, ffmpeg
// ---------------------------------------------------------------------------

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), 'fixtures');

const HAS_FFMPEG = spawnSync('ffmpeg', ['-version'], { encoding: 'utf8' }).status === 0;
const HAS_FFPROBE = spawnSync('ffprobe', ['-version'], { encoding: 'utf8' }).status === 0;
const SKIP_FFMPEG = HAS_FFMPEG ? false : 'в PATH нет ffmpeg';
const SKIP_PROBE = HAS_FFMPEG && HAS_FFPROBE ? false : 'в PATH нет ffmpeg/ffprobe';

let dir = '';

function tmp(name) {
  return join(dir, name);
}

/** Байты фикстуры из `tests/fixtures/`. */
function fixture(name) {
  return new Uint8Array(readFileSync(join(FIXTURES, name)));
}

function writeTmp(name, bytes) {
  const file = tmp(name);
  writeFileSync(file, Buffer.from(bytes));
  return file;
}

function ffprobeJson(file) {
  const out = execFileSync('ffprobe', [
    '-v', 'error',
    '-show_entries', 'format=duration,format_name,format_tags',
    '-show_entries', 'stream=codec_name,width,height',
    '-of', 'json', file,
  ], { encoding: 'utf8' });
  return JSON.parse(out);
}

function formatTagsCount(json) {
  const tags = json.format && json.format.tags;
  return tags ? Object.keys(tags).length : 0;
}

function streamCodecs(json) {
  return (json.streams || []).map((s) => s.codec_name);
}

function ffmpegRun(args) {
  const r = spawnSync('ffmpeg', args, { encoding: 'utf8' });
  return { ok: r.status === 0, err: (r.stderr || '').trim() };
}

function ffmpegDecodeOk(file) {
  return ffmpegRun(['-v', 'error', '-i', file, '-f', 'null', '-']);
}

function ffmpegSeekOk(file, at = '0.1') {
  return ffmpegRun(['-v', 'error', '-ss', at, '-i', file, '-f', 'null', '-']);
}

function fieldByName(fields, name) {
  return fields.find((f) => f.name === name);
}

/** Есть ли в байтах строка (UTF-8). */
function hasText(bytes, text) {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).indexOf(Buffer.from(text, 'utf8')) !== -1;
}

// ---------------------------------------------------------------------------
// ID элементов EBML/Matroska (для мини-парсера и конструктора синтетики)
// ---------------------------------------------------------------------------

const ID = {
  EBML: 0x1a45dfa3,
  EBML_VERSION: 0x4286,
  EBML_READ_VERSION: 0x42f7,
  EBML_MAX_ID_LENGTH: 0x42f2,
  EBML_MAX_SIZE_LENGTH: 0x42f3,
  DOCTYPE: 0x4282,
  DOCTYPE_VERSION: 0x4287,
  DOCTYPE_READ_VERSION: 0x4285,
  SEGMENT: 0x18538067,
  SEEKHEAD: 0x114d9b74,
  SEEK: 0x4dbb,
  SEEK_ID: 0x53ab,
  SEEK_POSITION: 0x53ac,
  INFO: 0x1549a966,
  TIMESTAMP_SCALE: 0x2ad7b1,
  TITLE: 0x7ba9,
  MUXING_APP: 0x4d80,
  WRITING_APP: 0x5741,
  DATE_UTC: 0x4461,
  SEGMENT_FILENAME: 0x7384,
  PREV_FILENAME: 0x3cb923,
  NEXT_FILENAME: 0x3c83ab,
  DURATION: 0x4489,
  TRACKS: 0x1654ae6b,
  TRACK_ENTRY: 0xae,
  TRACK_NUMBER: 0xd7,
  TRACK_TYPE: 0x83,
  CODEC_ID: 0x86,
  CLUSTER: 0x1f43b675,
  TIMESTAMP: 0xe7,
  SIMPLE_BLOCK: 0xa3,
  CUES: 0x1c53bb6b,
  CUE_POINT: 0xbb,
  CUE_TIME: 0xb3,
  CUE_TRACK_POSITIONS: 0xb7,
  CUE_TRACK: 0xf7,
  CUE_CLUSTER_POSITION: 0xf1,
  TAGS: 0x1254c367,
  TAG: 0x7373,
  TARGETS: 0x63c0,
  SIMPLE_TAG: 0x67c8,
  TAG_NAME: 0x45a3,
  TAG_STRING: 0x4487,
  ATTACHMENTS: 0x1941a469,
  ATTACHED_FILE: 0x61a7,
  FILE_NAME: 0x466e,
  FILE_MIME: 0x4660,
  FILE_DATA: 0x465c,
  CHAPTERS: 0x1043a770,
  EDITION_ENTRY: 0x45b9,
  CHAPTER_ATOM: 0xb6,
  CHAPTER_UID: 0x73c4,
  CHAPTER_STRING: 0x85,
  CRC32: 0xbf,
};

/** Дочерние ID кластера (нужны для кластеров с неизвестным размером). */
const CLUSTER_CHILD_IDS = new Set([0xe7, 0x5854, 0xa7, 0xab, 0xa3, 0xa0, 0xec, 0xbf, 0x75a2, 0xaf]);

const UTF8 = new TextEncoder();

// ---------------------------------------------------------------------------
// Мини-парсер EBML (свой, независимо от модуля)
// ---------------------------------------------------------------------------

function concat(parts) {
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

/** Минимальное big-endian представление беззнакового целого (для ID и uint-данных). */
function uintBytes(value) {
  if (value === 0) return new Uint8Array([0]);
  const tmpBytes = [];
  let v = value;
  while (v > 0) {
    tmpBytes.unshift(v % 256);
    v = Math.floor(v / 256);
  }
  return Uint8Array.from(tmpBytes);
}

/** VINT размера: минимальная ширина или заданная явно. */
function vintBytes(value, width = 0) {
  let w = width;
  if (!w) {
    w = 1;
    while (w < 8 && value > Math.pow(2, 7 * w) - 2) w++;
  }
  const out = new Uint8Array(w);
  let v = value;
  for (let i = w - 1; i >= 0; i--) {
    out[i] = v % 256;
    v = Math.floor(v / 256);
  }
  out[0] |= 0x80 >> (w - 1);
  return out;
}

/** Читает ID элемента (VINT с маркерными битами, 1–4 байта). */
function readIdAt(b, p, limit) {
  if (p >= limit) return null;
  const first = b[p];
  if (first === 0) return null;
  let len = 1;
  let mask = 0x80;
  while (len <= 4 && (first & mask) === 0) {
    mask >>= 1;
    len++;
  }
  if (len > 4 || p + len > limit) return null;
  let value = 0;
  for (let i = 0; i < len; i++) value = value * 256 + b[p + i];
  return { id: value, len };
}

/** Читает VINT размера (1–8 байт); `unknown` — все биты значения единицы. */
function readVintAt(b, p, limit) {
  if (p >= limit) return null;
  const first = b[p];
  if (first === 0) return null;
  let len = 1;
  let mask = 0x80;
  while (len <= 8 && (first & mask) === 0) {
    mask >>= 1;
    len++;
  }
  if (len > 8 || p + len > limit) return null;
  let value = first & (mask - 1);
  let allOnes = value === mask - 1;
  for (let i = 1; i < len; i++) {
    value = value * 256 + b[p + i];
    if (b[p + i] !== 0xff) allOnes = false;
  }
  return { value, len, unknown: allOnes };
}

/** Конец кластера с неизвестным размером: идём по его дочерним элементам. */
function clusterEnd(b, start, limit) {
  let p = start;
  while (p < limit) {
    const idInfo = readIdAt(b, p, limit);
    if (!idInfo || !CLUSTER_CHILD_IDS.has(idInfo.id)) break;
    const sizeInfo = readVintAt(b, p + idInfo.len, limit);
    if (!sizeInfo || sizeInfo.unknown) break;
    const next = p + idInfo.len + sizeInfo.len + sizeInfo.value;
    if (next > limit) break;
    p = next;
  }
  return p;
}

/** Разбирает элемент EBML в позиции `p`; null — если данные не сходятся. */
function elementAt(b, p, limit) {
  const idInfo = readIdAt(b, p, limit);
  if (!idInfo) return null;
  const sizeInfo = readVintAt(b, p + idInfo.len, limit);
  if (!sizeInfo) return null;
  const dataStart = p + idInfo.len + sizeInfo.len;
  let end;
  if (sizeInfo.unknown) {
    if (idInfo.id === ID.CLUSTER) end = clusterEnd(b, dataStart, limit);
    else if (idInfo.id === ID.SEGMENT) end = limit;
    else return null;
  } else {
    end = dataStart + sizeInfo.value;
    if (end > limit) return null;
  }
  return {
    id: idInfo.id,
    start: p,
    idLen: idInfo.len,
    sizeLen: sizeInfo.len,
    headerSize: idInfo.len + sizeInfo.len,
    dataStart,
    end,
    unknown: sizeInfo.unknown,
  };
}

/** Дочерние элементы контейнера; ошибка, если они не заполняют родителя ровно. */
function childrenOf(b, container) {
  const list = [];
  let p = container.dataStart;
  while (p < container.end) {
    const el = elementAt(b, p, container.end);
    assert.ok(el, `не удалось разобрать элемент EBML по смещению ${p}`);
    list.push(el);
    p = el.end;
  }
  assert.equal(p, container.end, 'дочерние элементы должны заполнять родителя ровно');
  return list;
}

/** Верхнеуровневые элементы файла: EBML-заголовок и Segment. */
function topElements(b) {
  const list = [];
  let p = 0;
  while (p < b.length) {
    const el = elementAt(b, p, b.length);
    assert.ok(el, `не удалось разобрать элемент верхнего уровня по смещению ${p}`);
    list.push(el);
    p = el.end;
  }
  assert.equal(p, b.length);
  return list;
}

/** EBML-заголовок и Segment файла (проверяет, что файл целиком разобран). */
function segmentOf(b) {
  const top = topElements(b);
  assert.equal(top.length, 2, 'ожидались EBML-заголовок и Segment');
  assert.equal(top[0].id, ID.EBML);
  assert.equal(top[1].id, ID.SEGMENT);
  return { top, seg: top[1] };
}

/** Дети Segment. */
function segmentChildren(b) {
  const { seg } = segmentOf(b);
  return { seg, kids: childrenOf(b, seg) };
}

/** Беззнаковое целое из данных элемента. */
function readUintAt(b, el) {
  let v = 0;
  for (let i = el.dataStart; i < el.end; i++) v = v * 256 + b[i];
  return v;
}

/** Абсолютные смещения кластеров из Cues (`CueClusterPosition`). */
function cueClusterPositions(b) {
  const { seg, kids } = segmentChildren(b);
  const cues = kids.find((k) => k.id === ID.CUES);
  if (!cues) return [];
  const out = [];
  for (const cp of childrenOf(b, cues)) {
    if (cp.id !== ID.CUE_POINT) continue;
    for (const tp of childrenOf(b, cp)) {
      if (tp.id !== ID.CUE_TRACK_POSITIONS) continue;
      for (const c of childrenOf(b, tp)) {
        if (c.id === ID.CUE_CLUSTER_POSITION) out.push(seg.dataStart + readUintAt(b, c));
      }
    }
  }
  return out;
}

/** Записи SeekHead: ID цели, позиция относительно начала данных Segment и абсолютное смещение. */
function seekEntries(b) {
  const { seg, kids } = segmentChildren(b);
  const out = [];
  for (const head of kids.filter((k) => k.id === ID.SEEKHEAD)) {
    for (const seek of childrenOf(b, head)) {
      if (seek.id !== ID.SEEK) continue;
      let targetId = 0;
      let position = 0;
      for (const c of childrenOf(b, seek)) {
        if (c.id === ID.SEEK_ID) targetId = readUintAt(b, c);
        else if (c.id === ID.SEEK_POSITION) position = readUintAt(b, c);
      }
      out.push({ id: targetId, position, abs: seg.dataStart + position });
    }
  }
  return out;
}

/**
 * Проверяет, что файл — цельная EBML-структура, а Cues и SeekHead указывают
 * на реально существующие элементы Segment с ожидаемыми ID.
 */
function assertIndexesValid(b) {
  const { seg, kids } = segmentChildren(b);
  assert.equal(seg.end, b.length, 'Segment должен доходить до конца файла');

  const cuePos = cueClusterPositions(b);
  assert.ok(cuePos.length > 0, 'Cues должен содержать позиции кластеров');
  for (const abs of cuePos) {
    assert.deepEqual(
      Array.from(b.subarray(abs, abs + 4)), [0x1f, 0x43, 0xb6, 0x75],
      `CueClusterPosition ведёт на смещение ${abs}, а не на Cluster`,
    );
    const el = kids.find((k) => k.start === abs);
    assert.ok(el, 'кластер по CueClusterPosition должен быть среди детей Segment');
    assert.equal(el.id, ID.CLUSTER);
  }

  const seeks = seekEntries(b);
  assert.ok(seeks.length > 0, 'SeekHead должен содержать записи');
  for (const s of seeks) {
    const el = kids.find((k) => k.start === s.abs);
    assert.ok(el, `SeekPosition ${s.position} ведёт на смещение ${s.abs}, где нет элемента Segment`);
    assert.equal(el.id, s.id, 'SeekID должен совпадать с ID элемента по SeekPosition');
    const idBytes = uintBytes(s.id);
    assert.deepEqual(
      Array.from(b.subarray(s.abs, s.abs + idBytes.length)), Array.from(idBytes),
      'по смещению из SeekPosition должны лежать байты ID цели',
    );
  }
  return { seg, kids, seeks };
}

// ---------------------------------------------------------------------------
// Конструктор синтетики (EBML руками)
// ---------------------------------------------------------------------------

/** Элемент EBML без детей: ID + VINT размера + payload. */
function ebmlElement(id, ...parts) {
  const payload = concat(parts);
  return concat([uintBytes(id), vintBytes(payload.length), payload]);
}

/** uint-элемент; `fixedWidth` — фиксированная ширина данных (для позиций). */
function ebmlUint(id, value, fixedWidth = 0) {
  if (fixedWidth) {
    const out = new Uint8Array(fixedWidth);
    let v = value;
    for (let i = fixedWidth - 1; i >= 0; i--) {
      out[i] = v % 256;
      v = Math.floor(v / 256);
    }
    return ebmlElement(id, out);
  }
  return ebmlElement(id, uintBytes(value));
}

function ebmlString(id, text) {
  return ebmlElement(id, UTF8.encode(text));
}

/** DateUTC: знаковое целое — наносекунды от 2001-01-01 UTC. */
function ebmlDate(id, msFrom2001) {
  const dv = new DataView(new ArrayBuffer(8));
  dv.setBigInt64(0, BigInt(msFrom2001) * 1000000n, false);
  return ebmlElement(id, new Uint8Array(dv.buffer));
}

/** Float-элемент (Duration). */
function ebmlFloat(id, value) {
  const dv = new DataView(new ArrayBuffer(8));
  dv.setFloat64(0, value, false);
  return ebmlElement(id, new Uint8Array(dv.buffer));
}

/** CRC-32 (0xBF) по содержимому родителя. */
function ebmlCrc(payload) {
  const c = crc32(payload) >>> 0;
  return ebmlElement(ID.CRC32, Uint8Array.from([(c >>> 24) & 0xff, (c >>> 16) & 0xff, (c >>> 8) & 0xff, c & 0xff]));
}

/** Мастер-элемент: с CRC-32 первым ребёнком и/или с «неизвестным» размером. */
function ebmlMaster(id, withCrc, parts, unknownSize = false) {
  const body = concat(parts);
  const payload = withCrc ? concat([ebmlCrc(body), body]) : body;
  if (unknownSize) {
    // VINT размера из всех единиц (8 байт) — «размер до конца родителя»
    return concat([uintBytes(id), Uint8Array.from([0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]), payload]);
  }
  return concat([uintBytes(id), vintBytes(payload.length), payload]);
}

function ebmlHeader(docType) {
  return ebmlElement(ID.EBML,
    ebmlUint(ID.EBML_VERSION, 1),
    ebmlUint(ID.EBML_READ_VERSION, 1),
    ebmlUint(ID.EBML_MAX_ID_LENGTH, 4),
    ebmlUint(ID.EBML_MAX_SIZE_LENGTH, 8),
    ebmlString(ID.DOCTYPE, docType),
    ebmlUint(ID.DOCTYPE_VERSION, 2),
    ebmlUint(ID.DOCTYPE_READ_VERSION, 2));
}

/**
 * Синтетический MKV/WebM: EBML-заголовок + Segment с Info (7 удаляемых полей),
 * Tracks, двумя кластерами, Tags (русские значения), SeekHead, Cues и,
 * опционально, CRC-32, Attachments, Chapters.
 * @param {{tags?:boolean, infoStrip?:boolean, crc?:boolean, seek?:boolean, cues?:boolean,
 *   segmentUnknown?:boolean, clusterUnknown?:boolean, extra?:boolean, docType?:string}} [opts]
 * @returns {Uint8Array}
 */
function buildSynthetic(opts = {}) {
  const {
    tags = true, infoStrip = true, crc = false, seek = true, cues = true,
    segmentUnknown = false, clusterUnknown = false, extra = false, docType = 'matroska',
  } = opts;

  const infoParts = [ebmlUint(ID.TIMESTAMP_SCALE, 1000000)];
  if (infoStrip) {
    infoParts.push(
      ebmlString(ID.TITLE, 'Секретный заголовок'),
      ebmlString(ID.MUXING_APP, 'TestMuxer 1.0'),
      ebmlString(ID.WRITING_APP, 'TestWriter 2.0'),
      ebmlDate(ID.DATE_UTC, Date.UTC(2024, 4, 1, 12, 30, 0) - Date.UTC(2001, 0, 1)),
      ebmlString(ID.SEGMENT_FILENAME, 'segment-old.mkv'),
      ebmlString(ID.PREV_FILENAME, 'prev-clip.mkv'),
      ebmlString(ID.NEXT_FILENAME, 'next-clip.mkv'),
    );
  }
  infoParts.push(ebmlFloat(ID.DURATION, 604));
  const info = ebmlMaster(ID.INFO, crc, infoParts);

  const tracks = ebmlElement(ID.TRACKS, ebmlElement(ID.TRACK_ENTRY,
    ebmlUint(ID.TRACK_NUMBER, 1), ebmlUint(ID.TRACK_TYPE, 1), ebmlString(ID.CODEC_ID, 'V_VP8')));

  const blockBytes = (len, seed) => Uint8Array.from({ length: len }, (_, i) => (i * seed + 3) & 0xff);
  const cluster = (timestamp, block) => ebmlMaster(ID.CLUSTER, crc,
    [ebmlUint(ID.TIMESTAMP, timestamp), ebmlElement(ID.SIMPLE_BLOCK, block)], clusterUnknown);
  const cluster1 = cluster(0, blockBytes(40, 7));
  const cluster2 = cluster(600, blockBytes(30, 11));

  const tagsEl = tags ? ebmlMaster(ID.TAGS, crc, [ebmlElement(ID.TAG,
    ebmlElement(ID.TARGETS),
    ebmlElement(ID.SIMPLE_TAG, ebmlString(ID.TAG_NAME, 'ARTIST'), ebmlString(ID.TAG_STRING, 'Тестовый Исполнитель')),
    ebmlElement(ID.SIMPLE_TAG, ebmlString(ID.TAG_NAME, 'GPS'), ebmlString(ID.TAG_STRING, '55.7558, 37.6173')),
    ebmlElement(ID.SIMPLE_TAG, ebmlString(ID.TAG_NAME, 'COMMENT'), ebmlString(ID.TAG_STRING, 'Секретный комментарий')),
    ebmlElement(ID.SIMPLE_TAG, ebmlString(ID.TAG_NAME, 'CUSTOM_FIELD'), ebmlString(ID.TAG_STRING, 'неизвестная метка')),
  )]) : null;

  const extraParts = [];
  if (extra) {
    extraParts.push(
      ebmlElement(ID.ATTACHMENTS, ebmlElement(ID.ATTACHED_FILE,
        ebmlString(ID.FILE_NAME, 'cover.bin'),
        ebmlString(ID.FILE_MIME, 'application/octet-stream'),
        ebmlElement(ID.FILE_DATA, blockBytes(100, 13)))),
      ebmlElement(ID.CHAPTERS, ebmlElement(ID.EDITION_ENTRY, ebmlElement(ID.CHAPTER_ATOM,
        ebmlUint(ID.CHAPTER_UID, 42), ebmlString(ID.CHAPTER_STRING, 'Глава 1')))),
    );
  }

  // Цели SeekHead: Info, Tracks, Tags (если есть) и Cues (если есть)
  const seekTargets = [ID.INFO, ID.TRACKS, ...(tags ? [ID.TAGS] : []), ...(cues ? [ID.CUES] : [])];

  // Позиции зависят от содержимого, а размеры uint-полей — от значений: пишем
  // позиции в фиксированные 4 байта, тогда между проходами размеры не меняются.
  const buildBody = (seekPos, clusterPos) => {
    const parts = [];
    if (seek) {
      parts.push(ebmlMaster(ID.SEEKHEAD, crc, seekTargets.map((target) => ebmlElement(ID.SEEK,
        ebmlElement(ID.SEEK_ID, uintBytes(target)),
        ebmlUint(ID.SEEK_POSITION, seekPos.get(target) ?? 0, 4)))));
    }
    parts.push(info, tracks, cluster1, cluster2);
    if (tagsEl) parts.push(tagsEl);
    parts.push(...extraParts);
    if (cues) {
      const cuePoint = (time, offset) => ebmlElement(ID.CUE_POINT,
        ebmlUint(ID.CUE_TIME, time),
        ebmlElement(ID.CUE_TRACK_POSITIONS,
          ebmlUint(ID.CUE_TRACK, 1),
          ebmlUint(ID.CUE_CLUSTER_POSITION, offset, 4)));
      parts.push(ebmlMaster(ID.CUES, crc, [cuePoint(0, clusterPos[0] ?? 0), cuePoint(600, clusterPos[1] ?? 0)]));
    }
    return concat(parts);
  };

  // Первый проход — нули, по нему находим реальные смещения детей Segment
  // (позиции считаются от начала данных Segment, поэтому CRC-32 Segment тоже в счёте).
  const zeroSeek = new Map(seekTargets.map((t) => [t, 0]));
  const firstBody = buildBody(zeroSeek, [0, 0]);
  const firstLayout = crc ? concat([ebmlCrc(firstBody), firstBody]) : firstBody;
  const seekPos = new Map();
  const clusterPos = [];
  for (const c of childrenOf(firstLayout, { dataStart: 0, end: firstLayout.length })) {
    if (c.id === ID.CLUSTER) clusterPos.push(c.start);
    else if (seekTargets.includes(c.id)) seekPos.set(c.id, c.start);
  }
  const body = buildBody(seekPos, clusterPos);

  return concat([ebmlHeader(docType), ebmlMaster(ID.SEGMENT, crc, [body], segmentUnknown)]);
}

// ---------------------------------------------------------------------------
// Генерация своих фикстур ffmpeg во временную папку
// ---------------------------------------------------------------------------

before(() => {
  dir = mkdtempSync(join(tmpdir(), 'cleanmeta-mkv-'));
  if (!HAS_FFMPEG) return;
  const video = ['-f', 'lavfi', '-i', 'testsrc=duration=0.6:size=64x48:rate=10'];
  const audio = ['-f', 'lavfi', '-i', 'sine=frequency=440:duration=0.6'];
  const meta = ['-metadata', 'title=Test Title', '-metadata', 'artist=Test Author', '-metadata', 'comment=Test Comment'];
  const ff = (name, args) => spawnSync('ffmpeg', ['-y', '-loglevel', 'error', ...args, tmp(name)], { encoding: 'utf8' });
  // mkv: x264 + vorbis; webm: libvpx + vorbis
  ff('own.mkv', [...video, ...audio, '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
    '-c:a', 'libvorbis', '-strict', '-2', ...meta]);
  ff('own.webm', [...video, ...audio, '-c:v', 'libvpx', '-b:v', '80k',
    '-c:a', 'libvorbis', '-strict', '-2', ...meta]);
});

after(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// Фикстуры: scan
// ---------------------------------------------------------------------------

test('scan tags.mkv: находит поля Info и теги (русские названия и риски)', () => {
  const fields = scan(fixture('tags.mkv'));
  assert.equal(fieldByName(fields, 'Название')?.value, 'Test Video');
  assert.equal(fieldByName(fields, 'Название')?.kind, 'title');
  assert.equal(fieldByName(fields, 'Название')?.risk, 'medium');
  assert.equal(fieldByName(fields, 'Программа-муксер')?.value, 'Lavf55.14.101');
  assert.equal(fieldByName(fields, 'Программа-муксер')?.kind, 'software');
  assert.equal(fieldByName(fields, 'Программа записи')?.value, 'Lavf55.14.101');
  assert.equal(fieldByName(fields, 'Дата создания')?.value, '2024-05-01 12:30:00 UTC');
  assert.equal(fieldByName(fields, 'Дата создания')?.kind, 'date');
  // теги Tags/SimpleTag
  assert.equal(fieldByName(fields, 'Исполнитель')?.value, 'Test Author');
  assert.equal(fieldByName(fields, 'Исполнитель')?.kind, 'author');
  assert.equal(fieldByName(fields, 'Исполнитель')?.risk, 'high');
  assert.equal(fieldByName(fields, 'Комментарий')?.value, 'Test comment');
  assert.equal(fieldByName(fields, 'Комментарий')?.risk, 'medium');
  assert.equal(fieldByName(fields, 'Дата')?.value, '2024');
  assert.equal(fieldByName(fields, 'Метка MKV: CREATION_TIME')?.value, '2024-05-01T12:30:00Z');
  assert.equal(fieldByName(fields, 'Метка MKV: CREATION_TIME')?.risk, 'low');
  assert.equal(fieldByName(fields, 'Кодировщик')?.value, 'Lavf55.14.101');
  for (const f of fields) assert.ok(['high', 'medium', 'low'].includes(f.risk), `неизвестный риск: ${f.risk}`);
});

test('scan tags.webm: находит поля Info (название, программы, дата)', () => {
  const fields = scan(fixture('tags.webm'));
  assert.equal(fieldByName(fields, 'Название')?.value, 'Test Video');
  assert.equal(fieldByName(fields, 'Программа-муксер')?.value, 'Lavf55.14.101');
  assert.equal(fieldByName(fields, 'Программа записи')?.value, 'Lavf55.14.101');
  assert.equal(fieldByName(fields, 'Дата создания')?.value, '2024-05-01 12:30:00 UTC');
  for (const f of fields) assert.ok(['high', 'medium', 'low'].includes(f.risk), `неизвестный риск: ${f.risk}`);
});

// ---------------------------------------------------------------------------
// Фикстуры: clean и инварианты
// ---------------------------------------------------------------------------

test('clean tags.mkv: удаляет Tags и поля Info, scan после → 0, размер меньше', () => {
  const bytes = fixture('tags.mkv');
  const res = clean(bytes);
  assert.equal(res.status, 'cleaned');
  assert.ok(res.bytes instanceof Uint8Array);
  assert.ok(res.bytes.length < bytes.length, 'размер должен уменьшиться');
  assert.deepEqual(scan(res.bytes), []);
  assert.match(res.message, /^Удалены метаданные MKV: /);
  assert.match(res.message, /блоки тегов \(Tags\): 1/);
  assert.match(res.message, /поля Info: [^;]*Название/);
  assert.match(res.message, /поля Info: [^;]*Программа-муксер/);
  assert.match(res.message, /поля Info: [^;]*Программа записи/);
  assert.match(res.message, /поля Info: [^;]*Дата создания/);
  assert.match(res.message, /пересчитаны позиции Cues/);
  assert.match(res.message, /пересчитаны позиции SeekHead/);
  assert.ok(!hasText(res.bytes, 'Test Author'), 'исполнитель не должен остаться в файле');
  assert.ok(!hasText(res.bytes, 'Test comment'), 'комментарий не должен остаться в файле');
  assert.ok(!hasText(res.bytes, 'Lavf55'), 'строки Lavf не должны остаться в файле');
});

test('clean tags.webm: удаляет поля Info, scan после → 0, размер не больше исходного', () => {
  const bytes = fixture('tags.webm');
  const res = clean(bytes);
  assert.equal(res.status, 'cleaned');
  assert.ok(res.bytes instanceof Uint8Array);
  assert.ok(res.bytes.length <= bytes.length, 'размер не должен вырасти');
  assert.deepEqual(scan(res.bytes), []);
  assert.match(res.message, /поля Info: [^;]*Название/);
  assert.match(res.message, /поля Info: [^;]*Программа-муксер/);
  assert.match(res.message, /пересчитаны позиции Cues/);
  assert.ok(!hasText(res.bytes, 'Test Video'), 'название не должно остаться в файле');
});

test('clean.mkv и clean.webm из ffmpeg: строки Lavf в Info тоже чистятся (cleaned, не noop)', () => {
  // Файлы из ffmpeg с -map_metadata -1 всё равно содержат MuxingApp/WritingApp = Lavf
  // (в mkv ещё и тег ENCODER) — поэтому их очистка даёт cleaned, а не clean_noop.
  for (const name of ['clean.mkv', 'clean.webm']) {
    const bytes = fixture(name);
    const fields = scan(bytes);
    assert.ok(fields.length > 0, `в ${name} должна найтись служебная информация о программах`);
    assert.ok(fields.every((f) => f.kind === 'software'), `лишние поля в ${name}: ${fields.map((f) => f.name).join(', ')}`);
    const res = clean(bytes);
    assert.equal(res.status, 'cleaned', name);
    assert.ok(res.bytes.length < bytes.length, name);
    assert.deepEqual(scan(res.bytes), [], name);
    assert.match(res.message, /поля Info: [^;]*Программа-муксер/);
    assert.ok(!hasText(res.bytes, 'Lavf55'), `строки Lavf не должны остаться в ${name}`);
  }
});

test('Cluster и SimpleBlock в фикстурах сохраняются байт-в-байт', () => {
  for (const name of ['tags.mkv', 'tags.webm']) {
    const bytes = fixture(name);
    const res = clean(bytes);
    assert.equal(res.status, 'cleaned', name);
    const before = segmentChildren(bytes).kids.filter((k) => k.id === ID.CLUSTER);
    const after = segmentChildren(res.bytes).kids.filter((k) => k.id === ID.CLUSTER);
    assert.ok(before.length > 0, `в ${name} должны быть кластеры`);
    assert.equal(after.length, before.length, `число кластеров в ${name} не должно меняться`);
    for (let i = 0; i < before.length; i++) {
      const b = before[i];
      const a = after[i];
      assert.deepEqual(
        res.bytes.subarray(a.start, a.end), bytes.subarray(b.start, b.end),
        `кластер ${i} в ${name} должен совпасть байт-в-байт (вместе с заголовком)`,
      );
      const blocksBefore = childrenOf(bytes, b).filter((c) => c.id === ID.SIMPLE_BLOCK);
      const blocksAfter = childrenOf(res.bytes, a).filter((c) => c.id === ID.SIMPLE_BLOCK);
      assert.ok(blocksBefore.length > 0, `в кластере ${i} должен быть SimpleBlock`);
      assert.equal(blocksAfter.length, blocksBefore.length);
      for (let j = 0; j < blocksBefore.length; j++) {
        assert.deepEqual(
          res.bytes.subarray(blocksAfter[j].dataStart, blocksAfter[j].end),
          bytes.subarray(blocksBefore[j].dataStart, blocksBefore[j].end),
          `данные SimpleBlock ${j} в кластере ${i} (${name}) должны совпасть`,
        );
      }
    }
  }
});

test('после очистки Cues и SeekHead указывают на настоящие элементы (tags.mkv, tags.webm)', () => {
  for (const name of ['tags.mkv', 'tags.webm']) {
    const bytes = fixture(name);
    const res = clean(bytes);
    assert.equal(res.status, 'cleaned', name);
    const { kids, seeks } = assertIndexesValid(res.bytes);
    const ids = seeks.map((s) => s.id);
    assert.ok(ids.includes(ID.INFO), `${name}: Seek на Info должен остаться`);
    assert.ok(ids.includes(ID.TRACKS), `${name}: Seek на Tracks должен остаться`);
    assert.ok(ids.includes(ID.CUES), `${name}: Seek на Cues должен остаться`);
    assert.ok(!ids.includes(ID.TAGS), `${name}: запись Seek на Tags должна исчезнуть`);
    if (name === 'tags.mkv') {
      // до очистки SeekHead ссылался ещё и на Tags
      assert.ok(seekEntries(bytes).some((s) => s.id === ID.TAGS), 'в исходном tags.mkv Seek на Tags есть');
      assert.ok(kids.some((k) => k.id === ID.TAGS) === false, 'блока Tags в результате быть не должно');
    }
    const cues = kids.find((k) => k.id === ID.CUES);
    assert.ok(cues, `${name}: Cues должен остаться`);
    assert.equal(cueClusterPositions(res.bytes).length, 1, `${name}: одна точка Cues — один кластер`);
  }
});

test('повторная очистка → clean_noop с bytes:null', () => {
  for (const name of ['tags.mkv', 'tags.webm', 'clean.mkv', 'clean.webm']) {
    const first = clean(fixture(name));
    assert.equal(first.status, 'cleaned', name);
    assert.deepEqual(scan(first.bytes), [], name);
    const second = clean(first.bytes);
    assert.equal(second.status, 'clean_noop', name);
    assert.equal(second.bytes, null, name);
    assert.match(second.message, /не изменён/);
  }
});

test('scan не мутирует входные байты, clean возвращает новый массив', () => {
  const bytes = fixture('tags.mkv');
  const snapshot = bytes.slice();
  scan(bytes);
  assert.deepEqual(bytes, snapshot);
  const res = clean(bytes);
  assert.ok(res.bytes !== bytes);
  assert.notEqual(res.bytes.buffer, bytes.buffer);
  assert.deepEqual(bytes, snapshot, 'исходный массив не должен мутироваться');
  assert.deepEqual(scan(bytes).length, 9, 'исходный файл всё ещё содержит метаданные');
});

// ---------------------------------------------------------------------------
// Фикстуры: проверка результата через ffprobe/ffmpeg
// ---------------------------------------------------------------------------

test('ffprobe: очищенный tags.mkv читается, длительность и потоки те же, тегов нет', { skip: SKIP_PROBE }, () => {
  const src = join(FIXTURES, 'tags.mkv');
  const res = clean(fixture('tags.mkv'));
  assert.equal(res.status, 'cleaned');
  const out = writeTmp('tags.clean.mkv', res.bytes);
  const before = ffprobeJson(src);
  const after = ffprobeJson(out);
  assert.equal(after.format.format_name, before.format.format_name);
  assert.equal(after.format.duration, before.format.duration);
  assert.deepEqual(streamCodecs(after), streamCodecs(before));
  assert.deepEqual(streamCodecs(after), ['h264', 'aac']);
  assert.equal(formatTagsCount(after), 0, 'тегов в очищенном файле нет');
  assert.equal(after.streams[0].width, before.streams[0].width);
  assert.equal(after.streams[0].height, before.streams[0].height);
  const dec = ffmpegDecodeOk(out);
  assert.ok(dec.ok, `ffmpeg декодирует с ошибкой: ${dec.err}`);
  const seek = ffmpegSeekOk(out, '0.1');
  assert.ok(seek.ok, `переход на 0.1 с ошибкой: ${seek.err}`);
});

test('ffprobe: очищенный tags.webm читается, длительность и потоки те же, тегов нет', { skip: SKIP_PROBE }, () => {
  const src = join(FIXTURES, 'tags.webm');
  const res = clean(fixture('tags.webm'));
  assert.equal(res.status, 'cleaned');
  const out = writeTmp('tags.clean.webm', res.bytes);
  const before = ffprobeJson(src);
  const after = ffprobeJson(out);
  assert.equal(after.format.format_name, before.format.format_name);
  assert.equal(after.format.duration, before.format.duration);
  assert.deepEqual(streamCodecs(after), streamCodecs(before));
  assert.deepEqual(streamCodecs(after), ['vp8', 'libopus']);
  assert.equal(formatTagsCount(after), 0, 'тегов в очищенном файле нет');
  const dec = ffmpegDecodeOk(out);
  assert.ok(dec.ok, `ffmpeg декодирует с ошибкой: ${dec.err}`);
  const seek = ffmpegSeekOk(out, '0.1');
  assert.ok(seek.ok, `переход на 0.1 с ошибкой: ${seek.err}`);
});

// ---------------------------------------------------------------------------
// Свои фикстуры ffmpeg (mkv: x264+vorbis, webm: libvpx+vorbis)
// ---------------------------------------------------------------------------

test('свои mkv/webm из ffmpeg: scan находит метаданные, clean чистит, повтор → noop', { skip: SKIP_FFMPEG }, () => {
  const mkvFile = tmp('own.mkv');
  const webmFile = tmp('own.webm');
  assert.ok(existsSync(mkvFile), 'ffmpeg не создал mkv (нужны libx264 и libvorbis)');
  assert.ok(existsSync(webmFile), 'ffmpeg не создал webm (нужны libvpx и libvorbis)');

  // --- mkv: -metadata реально попадает в файл (Title в Info + Tags)
  const mkv = new Uint8Array(readFileSync(mkvFile));
  const mkvFields = scan(mkv);
  assert.equal(fieldByName(mkvFields, 'Название')?.value, 'Test Title');
  assert.equal(fieldByName(mkvFields, 'Название')?.kind, 'title');
  assert.equal(fieldByName(mkvFields, 'Исполнитель')?.value, 'Test Author');
  assert.equal(fieldByName(mkvFields, 'Исполнитель')?.risk, 'high');
  assert.equal(fieldByName(mkvFields, 'Комментарий')?.value, 'Test Comment');
  assert.match(fieldByName(mkvFields, 'Программа-муксер')?.value ?? '', /^Lavf/);
  assert.match(fieldByName(mkvFields, 'Программа записи')?.value ?? '', /^Lavf/);
  assert.match(fieldByName(mkvFields, 'Кодировщик')?.value ?? '', /^Lavf/);

  const mkvRes = clean(mkv);
  assert.equal(mkvRes.status, 'cleaned');
  assert.ok(mkvRes.bytes.length < mkv.length);
  assert.deepEqual(scan(mkvRes.bytes), []);
  assert.match(mkvRes.message, /блоки тегов \(Tags\): 1/);
  assert.match(mkvRes.message, /поля Info: [^;]*Название/);
  assert.equal(clean(mkvRes.bytes).status, 'clean_noop');
  // структура и индексы результата валидны
  const mkvIndex = assertIndexesValid(mkvRes.bytes);
  assert.ok(mkvIndex.kids.some((k) => k.id === ID.CLUSTER), 'кластеры в mkv должны остаться');
  writeTmp('own.clean.mkv', mkvRes.bytes);

  // --- webm: старый ffmpeg не пишет artist/comment в webm (только Info),
  // но Title и Lavf в Info есть — их очистка обязательна.
  const webm = new Uint8Array(readFileSync(webmFile));
  const webmFields = scan(webm);
  assert.equal(fieldByName(webmFields, 'Название')?.value, 'Test Title');
  assert.match(fieldByName(webmFields, 'Программа-муксер')?.value ?? '', /^Lavf/);
  assert.match(fieldByName(webmFields, 'Программа записи')?.value ?? '', /^Lavf/);
  const webmRes = clean(webm);
  assert.equal(webmRes.status, 'cleaned');
  assert.ok(webmRes.bytes.length < webm.length);
  assert.deepEqual(scan(webmRes.bytes), []);
  assert.match(webmRes.message, /поля Info: [^;]*Название/);
  assert.equal(clean(webmRes.bytes).status, 'clean_noop');
  assertIndexesValid(webmRes.bytes);
  writeTmp('own.clean.webm', webmRes.bytes);
});

test('свои mkv/webm: очищенные файлы читаются ffprobe, длительность/потоки те же, декодируются, seek работает', { skip: SKIP_PROBE }, () => {
  const cases = [
    { name: 'own.mkv', cleanName: 'own.clean.mkv', codecs: ['h264', 'vorbis'] },
    { name: 'own.webm', cleanName: 'own.clean.webm', codecs: ['vp8', 'vorbis'] },
  ];
  for (const c of cases) {
    const src = tmp(c.name);
    assert.ok(existsSync(src), `ffmpeg не создал ${c.name} (нужны libx264/libvpx и libvorbis)`);
    const res = clean(new Uint8Array(readFileSync(src)));
    assert.equal(res.status, 'cleaned', c.name);
    const out = writeTmp(c.cleanName, res.bytes);
    const before = ffprobeJson(src);
    const after = ffprobeJson(out);
    assert.equal(after.format.format_name, before.format.format_name, c.name);
    assert.equal(after.format.duration, before.format.duration, c.name);
    assert.deepEqual(streamCodecs(after), streamCodecs(before), c.name);
    assert.deepEqual(streamCodecs(after), c.codecs, c.name);
    assert.equal(formatTagsCount(after), 0, `${c.name}: тегов в очищенном файле нет`);
    const dec = ffmpegDecodeOk(out);
    assert.ok(dec.ok, `${c.name}: ffmpeg декодирует с ошибкой: ${dec.err}`);
    const seek = ffmpegSeekOk(out, '0.1');
    assert.ok(seek.ok, `${c.name}: переход на 0.1 с ошибкой: ${seek.err}`);
  }
});

// ---------------------------------------------------------------------------
// Синтетика: полный файл, структура, CRC, индексы, нетронутые блоки
// ---------------------------------------------------------------------------

test('синтетика: scan находит все поля Info и русские теги, clean их удаляет', () => {
  const bytes = buildSynthetic({});
  const snapshot = bytes.slice();
  const fields = scan(bytes);

  assert.equal(fieldByName(fields, 'Название')?.value, 'Секретный заголовок');
  assert.equal(fieldByName(fields, 'Название')?.kind, 'title');
  assert.equal(fieldByName(fields, 'Название')?.risk, 'medium');
  assert.equal(fieldByName(fields, 'Программа-муксер')?.value, 'TestMuxer 1.0');
  assert.equal(fieldByName(fields, 'Программа записи')?.value, 'TestWriter 2.0');
  assert.equal(fieldByName(fields, 'Дата создания')?.value, '2024-05-01 12:30:00 UTC');
  assert.equal(fieldByName(fields, 'Дата создания')?.kind, 'date');
  assert.equal(fieldByName(fields, 'Имя файла сегмента')?.value, 'segment-old.mkv');
  assert.equal(fieldByName(fields, 'Имя предыдущего файла')?.value, 'prev-clip.mkv');
  assert.equal(fieldByName(fields, 'Имя следующего файла')?.value, 'next-clip.mkv');
  assert.equal(fieldByName(fields, 'Исполнитель')?.value, 'Тестовый Исполнитель');
  assert.equal(fieldByName(fields, 'Исполнитель')?.kind, 'author');
  assert.equal(fieldByName(fields, 'Исполнитель')?.risk, 'high');
  assert.equal(fieldByName(fields, 'GPS-координаты')?.value, '55.7558, 37.6173');
  assert.equal(fieldByName(fields, 'GPS-координаты')?.risk, 'high');
  assert.equal(fieldByName(fields, 'Комментарий')?.value, 'Секретный комментарий');
  assert.equal(fieldByName(fields, 'Комментарий')?.risk, 'medium');
  assert.equal(fieldByName(fields, 'Метка MKV: CUSTOM_FIELD')?.value, 'неизвестная метка');
  assert.equal(fieldByName(fields, 'Метка MKV: CUSTOM_FIELD')?.risk, 'low');

  const res = clean(bytes);
  assert.equal(res.status, 'cleaned');
  assert.ok(res.bytes instanceof Uint8Array);
  assert.ok(res.bytes.length < bytes.length, 'размер должен уменьшиться');
  assert.deepEqual(bytes, snapshot, 'исходный массив не должен мутироваться');
  assert.deepEqual(scan(res.bytes), []);

  assert.match(res.message, /^Удалены метаданные MKV: /);
  assert.match(res.message, /блоки тегов \(Tags\): 1/);
  for (const label of [
    'Название', 'Программа-муксер', 'Программа записи', 'Дата создания',
    'Имя файла сегмента', 'Имя предыдущего файла', 'Имя следующего файла',
  ]) {
    assert.ok(res.message.includes(label), `в сообщении должно быть поле «${label}»`);
  }
  assert.match(res.message, /пересчитаны позиции Cues/);
  assert.match(res.message, /пересчитаны позиции SeekHead/);

  // ни одной строки из метаданных в результате не осталось
  for (const needle of [
    'Секретный заголовок', 'TestMuxer 1.0', 'TestWriter 2.0', 'segment-old.mkv',
    'prev-clip.mkv', 'next-clip.mkv', 'Тестовый Исполнитель', '55.7558, 37.6173',
    'Секретный комментарий', 'неизвестная метка',
  ]) {
    assert.ok(!hasText(res.bytes, needle), `в результате осталось «${needle}»`);
  }
});

test('синтетика: результат — валидная EBML-структура, служебные поля Info и кластеры на месте', () => {
  const src = buildSynthetic({});
  const res = clean(src);
  assert.equal(res.status, 'cleaned');
  const { seg, kids } = assertIndexesValid(res.bytes);
  assert.equal(seg.end, res.bytes.length, 'Segment должен доходить до конца файла');

  // Info пересобран: только TimestampScale и Duration, размер пересчитан точно
  const info = kids.find((k) => k.id === ID.INFO);
  assert.ok(info, 'Info должен остаться');
  assert.deepEqual(childrenOf(res.bytes, info).map((c) => c.id), [ID.TIMESTAMP_SCALE, ID.DURATION]);
  assert.equal(
    info.end - info.start, info.idLen + info.sizeLen + 7 + 11,
    'размер Info = заголовок + TimestampScale(7) + Duration(11)',
  );
  assert.equal(readUintAt(res.bytes, childrenOf(res.bytes, info)[0]), 1000000, 'TimestampScale сохранён');

  // EBML-заголовок файла не изменился
  const srcTop = segmentOf(src).top;
  const resTop = segmentOf(res.bytes).top;
  assert.deepEqual(res.bytes.subarray(0, resTop[0].end), src.subarray(0, srcTop[0].end));

  // Tracks и оба кластера байт-в-байт
  for (const id of [ID.TRACKS, ID.CLUSTER]) {
    const before = segmentChildren(src).kids.filter((k) => k.id === id);
    const after = kids.filter((k) => k.id === id);
    assert.equal(after.length, before.length, `число элементов ${id.toString(16)} не должно меняться`);
    for (let i = 0; i < before.length; i++) {
      assert.deepEqual(
        res.bytes.subarray(after[i].start, after[i].end),
        src.subarray(before[i].start, before[i].end),
        `элемент ${id.toString(16)} №${i} должен совпасть байт-в-байт`,
      );
    }
  }
});

test('синтетика: CRC-32 удаляется из изменённых родителей и остаётся в нетронутых кластерах', () => {
  const src = buildSynthetic({ crc: true, extra: true });
  const before = segmentChildren(src).kids;
  assert.equal(before[0].id, ID.CRC32, 'до очистки CRC-32 — первый ребёнок Segment');
  for (const id of [ID.INFO, ID.CUES, ID.SEEKHEAD, ID.CLUSTER]) {
    const el = before.find((k) => k.id === id);
    assert.ok(el, `в исходнике должен быть элемент ${id.toString(16)}`);
    assert.equal(childrenOf(src, el)[0].id, ID.CRC32, `до очистки CRC-32 есть у ${id.toString(16)}`);
  }

  const res = clean(src);
  assert.equal(res.status, 'cleaned');
  const { kids } = assertIndexesValid(res.bytes);

  assert.ok(!kids.some((k) => k.id === ID.CRC32), 'CRC-32 у Segment должен быть удалён');
  for (const id of [ID.INFO, ID.CUES, ID.SEEKHEAD]) {
    const el = kids.find((k) => k.id === id);
    assert.ok(el, `элемент ${id.toString(16)} должен остаться`);
    assert.ok(
      !childrenOf(res.bytes, el).some((c) => c.id === ID.CRC32),
      `устаревший CRC-32 у ${id.toString(16)} должен быть удалён`,
    );
  }

  // кластеры не менялись — их CRC-32 и байты на месте
  const clBefore = before.filter((k) => k.id === ID.CLUSTER);
  const clAfter = kids.filter((k) => k.id === ID.CLUSTER);
  assert.equal(clAfter.length, clBefore.length);
  for (let i = 0; i < clAfter.length; i++) {
    assert.equal(childrenOf(res.bytes, clAfter[i])[0].id, ID.CRC32, 'CRC-32 кластера остаётся');
    assert.deepEqual(
      res.bytes.subarray(clAfter[i].start, clAfter[i].end),
      src.subarray(clBefore[i].start, clBefore[i].end),
      `кластер ${i} не должен меняться`,
    );
  }
  assert.match(res.message, /удалены устаревшие CRC-32/);
  assert.equal(clean(res.bytes).status, 'clean_noop');
});

test('синтетика: SeekHead и Cues после очистки указывают на настоящие элементы, Seek на Tags исчез', () => {
  const src = buildSynthetic({ crc: true });
  assert.ok(seekEntries(src).some((s) => s.id === ID.TAGS), 'до очистки SeekHead ссылается на Tags');

  const res = clean(src);
  assert.equal(res.status, 'cleaned');
  const { kids, seeks } = assertIndexesValid(res.bytes);

  const ids = seeks.map((s) => s.id).sort((a, b) => a - b);
  assert.deepEqual(
    ids, [ID.INFO, ID.TRACKS, ID.CUES].sort((a, b) => a - b),
    'после очистки SeekHead ссылается только на Info, Tracks и Cues',
  );
  assert.ok(!ids.includes(ID.TAGS), 'запись Seek на удалённый Tags должна исчезнуть');

  // обе точки Cues ведут ровно на кластеры
  const cuePositions = cueClusterPositions(res.bytes);
  assert.equal(cuePositions.length, 2);
  assert.deepEqual(cuePositions, kids.filter((k) => k.id === ID.CLUSTER).map((k) => k.start));
});

test('синтетика: Attachments и Chapters не трогаются', () => {
  const src = buildSynthetic({ extra: true });
  const res = clean(src);
  assert.equal(res.status, 'cleaned');
  assert.deepEqual(scan(res.bytes), []);

  const pick = (b) => segmentChildren(b).kids.filter((k) => k.id === ID.ATTACHMENTS || k.id === ID.CHAPTERS);
  const before = pick(src);
  const after = pick(res.bytes);
  assert.equal(before.length, 2, 'в исходнике должны быть Attachments и Chapters');
  assert.equal(after.length, 2, 'Attachments и Chapters должны остаться');
  for (let i = 0; i < after.length; i++) {
    assert.equal(after[i].id, before[i].id);
    assert.deepEqual(
      res.bytes.subarray(after[i].start, after[i].end),
      src.subarray(before[i].start, before[i].end),
      'вложения и главы должны совпасть байт-в-байт',
    );
  }
  assert.ok(!/Attachments|Chapters/i.test(res.message), 'в сообщении не должно быть вложений и глав');
});

test('синтетика: файл без метаданных → scan пуст, clean → clean_noop', () => {
  const bytes = buildSynthetic({ tags: false, infoStrip: false, seek: false, cues: false });
  assert.deepEqual(scan(bytes), []);
  const res = clean(bytes);
  assert.equal(res.status, 'clean_noop');
  assert.equal(res.bytes, null);
  assert.match(res.message, /не изменён/);
});

test('синтетика: только Tags без удаляемых полей Info — чистится Tags, Info не пересобирается', () => {
  const src = buildSynthetic({ infoStrip: false });
  const infoBefore = segmentChildren(src).kids.find((k) => k.id === ID.INFO);
  const fields = scan(src);
  assert.equal(fieldByName(fields, 'Исполнитель')?.value, 'Тестовый Исполнитель');
  assert.equal(fieldByName(fields, 'Название'), undefined, 'полей Info в этом файле нет');

  const res = clean(src);
  assert.equal(res.status, 'cleaned');
  assert.match(res.message, /блоки тегов \(Tags\): 1/);
  assert.ok(!/поля Info/.test(res.message), 'в сообщении не должно быть полей Info');
  assert.deepEqual(scan(res.bytes), []);
  const infoAfter = segmentChildren(res.bytes).kids.find((k) => k.id === ID.INFO);
  assert.deepEqual(
    res.bytes.subarray(infoAfter.start, infoAfter.end),
    src.subarray(infoBefore.start, infoBefore.end),
    'Info не менялся — должен совпасть байт-в-байт',
  );
  assert.equal(clean(res.bytes).status, 'clean_noop');
});

test('синтетика: Segment с неизвестным размером — очистка и индексы работают', () => {
  const src = buildSynthetic({ segmentUnknown: true });
  const { seg: segBefore } = segmentOf(src);
  assert.equal(segBefore.unknown, true, 'в исходнике у Segment размер неизвестен');
  assert.ok(scan(src).length > 0);

  const res = clean(src);
  assert.equal(res.status, 'cleaned');
  assert.deepEqual(scan(res.bytes), []);
  assert.ok(res.bytes.length < src.length);

  const { seg } = segmentOf(res.bytes);
  assert.equal(seg.unknown, true, 'заголовок Segment с неизвестным размером сохраняется');
  assert.equal(seg.end, res.bytes.length);
  assert.deepEqual(
    res.bytes.subarray(seg.start, seg.dataStart),
    src.subarray(segBefore.start, segBefore.dataStart),
    'заголовок Segment не должен меняться',
  );
  assertIndexesValid(res.bytes);
  assert.equal(clean(res.bytes).status, 'clean_noop');
});

test('синтетика: кластеры с неизвестным размером — очистка и пересчёт индексов работают', () => {
  const src = buildSynthetic({ clusterUnknown: true });
  const clustersBefore = segmentChildren(src).kids.filter((k) => k.id === ID.CLUSTER);
  assert.equal(clustersBefore.length, 2);
  for (const c of clustersBefore) assert.equal(c.unknown, true, 'у кластеров размер неизвестен');
  assert.ok(scan(src).some((f) => f.name === 'Исполнитель'));

  const res = clean(src);
  assert.equal(res.status, 'cleaned');
  assert.deepEqual(scan(res.bytes), []);
  assertIndexesValid(res.bytes);

  const clustersAfter = segmentChildren(res.bytes).kids.filter((k) => k.id === ID.CLUSTER);
  assert.equal(clustersAfter.length, 2, 'оба кластера должны остаться');
  for (let i = 0; i < 2; i++) {
    assert.deepEqual(
      res.bytes.subarray(clustersAfter[i].start, clustersAfter[i].end),
      src.subarray(clustersBefore[i].start, clustersBefore[i].end),
      `кластер ${i} не должен меняться`,
    );
  }
  assert.equal(clean(res.bytes).status, 'clean_noop');
});

// ---------------------------------------------------------------------------
// Ошибки на битых данных
// ---------------------------------------------------------------------------

test('битые данные: обрезанный mkv → понятная ошибка на русском', () => {
  const bytes = fixture('tags.mkv');
  const cuts = [
    bytes.subarray(0, Math.floor(bytes.length / 2)), // обрыв посреди кластера
    bytes.subarray(0, 55), // обрыв в заголовке Segment
    bytes.subarray(0, bytes.length - 5), // обрезан хвост с Cues
  ];
  for (const cut of cuts) {
    assert.throws(() => scan(cut), (e) => e instanceof Error && /Файл повреждён или обрезан/.test(e.message));
    assert.throws(() => clean(cut), (e) => e instanceof Error && /Файл повреждён или обрезан/.test(e.message));
  }
});

test('битые данные: мусор, текст и слишком короткие данные → «не MKV/WebM»', () => {
  const garbage = new Uint8Array(512);
  for (let i = 0; i < garbage.length; i++) garbage[i] = (i * 37 + 11) & 0xff;
  const text = UTF8.encode('not an mkv file at all, just text');
  for (const bad of [garbage, text, new Uint8Array(0), new Uint8Array(3)]) {
    assert.throws(() => scan(bad), /Файл повреждён или это не MKV\/WebM/);
    assert.throws(() => clean(bad), /Файл повреждён или это не MKV\/WebM/);
  }
});

test('битые данные: EBML с чужим DocType (не matroska/webm) → ошибка', () => {
  const foreign = buildSynthetic({ docType: 'foobar' });
  assert.throws(() => scan(foreign), /Файл повреждён или это не MKV\/WebM/);
  assert.throws(() => clean(foreign), /Файл повреждён или это не MKV\/WebM/);
});

test('битые данные: синтетика с обрезанным хвостом и завышенным размером Segment → ошибка', () => {
  const good = buildSynthetic({});
  const cut = good.subarray(0, good.length - 30);
  assert.throws(() => scan(cut), /Файл повреждён или обрезан/);
  assert.throws(() => clean(cut), /Файл повреждён или обрезан/);

  // Segment обещает 5000 байт данных, а в файле их нет
  const huge = concat([
    ebmlHeader('matroska'),
    uintBytes(ID.SEGMENT),
    vintBytes(5000),
    ebmlElement(ID.INFO, ebmlString(ID.TITLE, 'Заголовок')),
  ]);
  assert.throws(() => scan(huge), /Файл повреждён или обрезан/);
  assert.throws(() => clean(huge), /Файл повреждён или обрезан/);
});

test('scan/clean требуют Uint8Array', () => {
  for (const bad of ['строка', null, undefined, 42, [1, 2, 3], { length: 8 }]) {
    assert.throws(() => scan(bad), (e) => e instanceof TypeError && /Uint8Array/.test(e.message));
    assert.throws(() => clean(bad), (e) => e instanceof TypeError && /Uint8Array/.test(e.message));
  }
});
