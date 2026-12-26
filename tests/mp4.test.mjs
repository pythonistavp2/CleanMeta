/**
 * Тесты формата MP4/MOV/M4A/3GP (src/formats/mp4.js).
 * Фикстуры генерируются ffmpeg во временную папку ОС и удаляются после прогона.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { scan, clean } from '../src/formats/mp4.js';

// ---------------------------------------------------------------------------
// Вспомогательные функции для тестовых фикстур (свои, не из модуля)
// ---------------------------------------------------------------------------

const HAS_FFMPEG = spawnSync('ffmpeg', ['-version'], { encoding: 'utf8' }).status === 0;
const SKIP_FFMPEG = HAS_FFMPEG ? false : 'в PATH нет ffmpeg';
const HAS_FFPROBE = spawnSync('ffprobe', ['-version'], { encoding: 'utf8' }).status === 0;

let dir = '';

function path(name) {
  return join(dir, name);
}

function ascii(s) {
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i) & 0xff;
  return out;
}

function u32(b, o) {
  return (((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0);
}

function w32(b, o, v) {
  b[o] = (v >>> 24) & 0xff;
  b[o + 1] = (v >>> 16) & 0xff;
  b[o + 2] = (v >>> 8) & 0xff;
  b[o + 3] = v & 0xff;
}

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

function str4(b, o) {
  let s = '';
  for (let i = 0; i < 4; i++) s += String.fromCharCode(b[o + i]);
  return s;
}

/** Собирает mp4-бокс. */
function box(type, ...parts) {
  const payload = parts.length ? concat(parts) : new Uint8Array(0);
  const out = new Uint8Array(8 + payload.length);
  w32(out, 0, out.length);
  out.set(ascii(type), 4);
  out.set(payload, 8);
  return out;
}

function bytesEqual(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/** Верхнеуровневые боксы файла. */
function topBoxes(bytes) {
  const list = [];
  let p = 0;
  while (p + 8 <= bytes.length) {
    let size = u32(bytes, p);
    let hs = 8;
    if (size === 1) {
      hs = 16;
      size = u32(bytes, p + 8) * 0x100000000 + u32(bytes, p + 12);
    } else if (size === 0) {
      size = bytes.length - p;
    }
    if (size < hs) break;
    list.push({ type: str4(bytes, p + 4), start: p, size, headerSize: hs, dataStart: p + hs, end: p + size });
    p += size;
  }
  return list;
}

function topBox(bytes, type) {
  return topBoxes(bytes).find((b) => b.type === type) || null;
}

/** Содержимое mdat (данные потоков). */
function mdatPayload(bytes) {
  const b = topBox(bytes, 'mdat');
  assert.ok(b, 'в файле должен быть mdat');
  return bytes.subarray(b.dataStart, b.end);
}

/** Ищет путь контейнеров до бокса заданного типа. */
function findPath(bytes, type, start = 0, end = bytes.length, chain = []) {
  let p = start;
  while (p + 8 <= end) {
    let size = u32(bytes, p);
    let hs = 8;
    if (size === 1) {
      hs = 16;
      size = u32(bytes, p + 8) * 0x100000000 + u32(bytes, p + 12);
    } else if (size === 0) {
      size = end - p;
    }
    if (size < hs) break;
    const t = str4(bytes, p + 4);
    const node = { type: t, start: p, size, headerSize: hs, dataStart: p + hs, end: p + size };
    if (t === type) return [...chain, node];
    let childStart = -1;
    if (['moov', 'trak', 'mdia', 'minf', 'stbl', 'udta'].includes(t)) childStart = node.dataStart;
    else if (t === 'meta') {
      const fullBox = bytes[node.dataStart] === 0 && bytes[node.dataStart + 1] === 0 && bytes[node.dataStart + 2] === 0 && bytes[node.dataStart + 3] === 0;
      childStart = fullBox ? node.dataStart + 4 : node.dataStart;
    }
    if (childStart >= 0) {
      const r = findPath(bytes, type, childStart, node.end, [...chain, node]);
      if (r) return r;
    }
    p = node.end;
  }
  return null;
}

function insertAt(bytes, pos, insert) {
  const out = new Uint8Array(bytes.length + insert.length);
  out.set(bytes.subarray(0, pos), 0);
  out.set(insert, pos);
  out.set(bytes.subarray(pos), pos + insert.length);
  return out;
}

/** Вставляет дочерний бокс в конец контейнера и увеличивает размеры всех родителей. */
function insertIntoContainer(bytes, containerType, child) {
  const chain = findPath(bytes, containerType);
  assert.ok(chain, `не найден контейнер ${containerType}`);
  const target = chain[chain.length - 1];
  const out = insertAt(bytes, target.end, child);
  for (const b of chain) w32(out, b.start, u32(out, b.start) + child.length);
  for (const b of chain) {
    if (b.type === 'meta') {
      // meta — FullBox: 4 байта version/flags не входят в размер, всё в порядке
      assert.equal(u32(out, b.start), u32(bytes, b.start) + child.length);
    }
  }
  return out;
}

/** Элемент ilst с текстовым/бинарным значением (data type 1 = UTF-8). */
function ilstTextItem(type, text) {
  const textBytes = new TextEncoder().encode(text);
  const dataPayload = new Uint8Array(8 + textBytes.length);
  w32(dataPayload, 0, 1); // тип значения: UTF-8
  w32(dataPayload, 4, 0); // локаль
  dataPayload.set(textBytes, 8);
  return box(type, box('data', dataPayload));
}

/** Вставляет элемент ©xyz (GPS-координаты ISO 6709) в ilst. */
function insertLocationItem(bytes, iso6709) {
  return insertIntoContainer(bytes, 'ilst', ilstTextItem('\u00a9xyz', iso6709));
}

/** Вставляет главы (chpl) в udta (QuickTime-вариант). */
function insertChapters(bytes, titles) {
  const parts = [new Uint8Array([0, 0, 0, 0, titles.length])];
  for (const t of titles) {
    const tb = ascii(t);
    const entry = new Uint8Array(8 + 1 + tb.length);
    entry[8] = tb.length;
    entry.set(tb, 9);
    parts.push(entry);
  }
  const chpl = box('chpl', concat(parts));
  return insertIntoContainer(bytes, 'udta', chpl);
}

/** Секунды от 1904-01-01 (эпоха Mac) для даты UTC. */
function macTime(year, month, day, hours = 0, minutes = 0, seconds = 0) {
  return Date.UTC(year, month - 1, day, hours, minutes, seconds) / 1000 + 2082844800;
}

/** Обнуляет/задаёт даты в mvhd (version 0). */
function patchMvhdDates(bytes, creation, modification) {
  const chain = findPath(bytes, 'mvhd');
  assert.ok(chain, 'не найден mvhd');
  const mvhd = chain[chain.length - 1];
  assert.equal(bytes[mvhd.dataStart], 0, 'ожидался mvhd version 0');
  const out = bytes.slice();
  w32(out, mvhd.dataStart + 4, creation);
  w32(out, mvhd.dataStart + 8, modification);
  return out;
}

/** XMP uuid-бокс. */
function xmpUuidBox(xmpText) {
  const xml = new TextEncoder().encode(xmpText);
  const out = new Uint8Array(24 + xml.length);
  w32(out, 0, out.length);
  out.set(ascii('uuid'), 4);
  out.set([0xbe, 0x7a, 0xcf, 0xcb, 0x97, 0xa9, 0x42, 0xe8, 0x9c, 0x71, 0x99, 0x94, 0x91, 0xe3, 0xaf, 0xac], 8);
  out.set(xml, 24);
  return out;
}

/** Сдвигает все stco-смещения на delta (для корректной вставки байтов перед mdat). */
function shiftStco(bytes, start, end, delta) {
  let p = start;
  while (p + 8 <= end) {
    let size = u32(bytes, p);
    const type = str4(bytes, p + 4);
    let hs = 8;
    if (size === 1) {
      hs = 16;
      size = u32(bytes, p + 8) * 0x100000000 + u32(bytes, p + 12);
    } else if (size === 0) size = end - p;
    if (size < hs) break;
    if (type === 'stco') {
      const count = u32(bytes, p + 12);
      for (let i = 0; i < count; i++) {
        const o = p + 16 + i * 4;
        w32(bytes, o, u32(bytes, o) + delta);
      }
    } else if (['moov', 'trak', 'mdia', 'minf', 'stbl'].includes(type)) {
      shiftStco(bytes, p + hs, p + size, delta);
    }
    p += size;
  }
}

const XMP_ELEMENT_FORM = '<?xpacket begin="\uFEFF" id="W5M0MpCehiHzreSzNTczkc9d"?>'
  + '<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">'
  + '<rdf:Description rdf:about="" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:xmp="http://ns.adobe.com/xap/1.0/">'
  + '<dc:creator>Xmp Author</dc:creator><xmp:CreatorTool>XmpTool</xmp:CreatorTool>'
  + '</rdf:Description></rdf:RDF></x:xmpmeta><?xpacket end="w"?>';

const XMP_ATTR_FORM = '<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">'
  + '<rdf:Description rdf:about="" xmlns:xmp="http://ns.adobe.com/xap/1.0/" xmp:CreatorTool="AttrTool" xmp:Label="AttrLabel"/>'
  + '</rdf:RDF></x:xmpmeta>';

function ffprobeJson(file) {
  const out = execFileSync('ffprobe', [
    '-v', 'error',
    '-show_entries', 'format=duration,format_tags',
    '-show_entries', 'stream=codec_name,width,height',
    '-of', 'json', file,
  ], { encoding: 'utf8' });
  return JSON.parse(out);
}

function ffmpegDecodeOk(file) {
  const r = spawnSync('ffmpeg', ['-v', 'error', '-i', file, '-f', 'null', '-'], { encoding: 'utf8' });
  return { ok: r.status === 0, err: (r.stderr || '').trim() };
}

function formatTagsCount(json) {
  const tags = json.format && json.format.tags;
  return tags ? Object.keys(tags).length : 0;
}

function streamCodecs(json) {
  return (json.streams || []).map((s) => s.codec_name);
}

function writeTmp(name, bytes) {
  writeFileSync(path(name), Buffer.from(bytes));
  return path(name);
}

// ---------------------------------------------------------------------------
// Генерация фикстур ffmpeg
// ---------------------------------------------------------------------------

before(() => {
  dir = mkdtempSync(join(tmpdir(), 'cleanmeta-mp4-'));
  if (!HAS_FFMPEG) return;
  const ff = (args) => execFileSync('ffmpeg', ['-y', '-loglevel', 'error', ...args], { encoding: 'utf8' });
  // mp4 с видео, аудио и метаданными
  ff(['-f', 'lavfi', '-i', 'testsrc=duration=0.4:size=160x120:rate=15', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=0.4',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-strict', '-2',
    '-metadata', 'title=Test Title', '-metadata', 'artist=Test Author', '-metadata', 'comment=Test Comment',
    '-metadata', 'location=+55.7558+037.6173/', path('meta.mp4')]);
  // только видео (как основа для фрагментированного mp4)
  ff(['-f', 'lavfi', '-i', 'testsrc=duration=0.4:size=160x120:rate=15',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', path('video_only.mp4')]);
  // mov с QuickTime-тегами в udta
  ff(['-f', 'lavfi', '-i', 'testsrc=duration=0.4:size=160x120:rate=15',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
    '-metadata', 'title=Test Title', '-metadata', 'artist=Test Author', '-metadata', 'comment=Test Comment',
    path('meta.mov')]);
  // m4a (только аудио)
  ff(['-f', 'lavfi', '-i', 'sine=frequency=440:duration=0.4', '-c:a', 'aac', '-strict', '-2',
    '-metadata', 'title=Test Title', '-metadata', 'artist=Test Author', path('meta.m4a')]);
  // фрагментированный mp4 (moov → moof → mdat → mfra)
  ff(['-i', path('video_only.mp4'), '-c', 'copy', '-movflags', 'frag_keyframe+empty_moov', path('frag.mp4')]);
});

after(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// scan
// ---------------------------------------------------------------------------

test('scan: находит поля тегов mp4 с русскими названиями и рисками', { skip: SKIP_FFMPEG }, () => {
  const bytes = new Uint8Array(readFileSync(path('meta.mp4')));
  const fields = scan(bytes);
  const byName = new Map(fields.map((f) => [f.name, f]));
  assert.equal(byName.get('Название')?.value, 'Test Title');
  assert.equal(byName.get('Название')?.kind, 'title');
  assert.equal(byName.get('Название')?.risk, 'medium');
  assert.equal(byName.get('Исполнитель')?.value, 'Test Author');
  assert.equal(byName.get('Исполнитель')?.kind, 'author');
  assert.equal(byName.get('Исполнитель')?.risk, 'high');
  assert.equal(byName.get('Комментарий')?.value, 'Test Comment');
  assert.equal(byName.get('Комментарий')?.risk, 'medium');
  assert.equal(byName.get('Программа (кодировщик)')?.value, 'Lavf55.14.101');
  assert.equal(byName.get('Программа (кодировщик)')?.risk, 'medium');
});

test('scan: находит QuickTime-теги mov (udta без meta)', { skip: SKIP_FFMPEG }, () => {
  const bytes = new Uint8Array(readFileSync(path('meta.mov')));
  const fields = scan(bytes);
  const byName = new Map(fields.map((f) => [f.name, f]));
  assert.equal(byName.get('Название')?.value, 'Test Title');
  assert.equal(byName.get('Исполнитель')?.value, 'Test Author');
  assert.equal(byName.get('Исполнитель')?.risk, 'high');
  assert.equal(byName.get('Описание')?.value, 'Test Comment');
  assert.equal(byName.get('Комментарий')?.value, 'Test Comment');
  assert.equal(byName.get('Программа')?.value, 'Lavf55.14.101');
});

test('scan: находит поля m4a', { skip: SKIP_FFMPEG }, () => {
  const bytes = new Uint8Array(readFileSync(path('meta.m4a')));
  const names = scan(bytes).map((f) => f.name);
  assert.ok(names.includes('Название'));
  assert.ok(names.includes('Исполнитель'));
  assert.ok(names.includes('Программа (кодировщик)'));
});

test('scan: ©xyz в ilst даёт GPS-координаты (high)', { skip: SKIP_FFMPEG }, () => {
  const base = new Uint8Array(readFileSync(path('meta.mp4')));
  const withGps = insertLocationItem(base, '+55.7558+037.6173/');
  const fields = scan(withGps);
  const gps = fields.find((f) => f.kind === 'gps');
  assert.ok(gps, 'должно быть GPS-поле');
  assert.equal(gps.name, 'GPS-координаты');
  assert.equal(gps.value, '55.7558, 37.6173');
  assert.equal(gps.risk, 'high');
});

test('scan: XMP uuid-бокс (элементная форма) даёт XMP-поля', { skip: SKIP_FFMPEG }, () => {
  const base = new Uint8Array(readFileSync(path('meta.mp4')));
  const withXmp = concat([base, xmpUuidBox(XMP_ELEMENT_FORM)]);
  const fields = scan(withXmp);
  const author = fields.find((f) => f.name === 'Автор (XMP)');
  assert.ok(author);
  assert.equal(author.value, 'Xmp Author');
  assert.equal(author.risk, 'high');
  const tool = fields.find((f) => f.name === 'Программа (XMP)');
  assert.ok(tool);
  assert.equal(tool.value, 'XmpTool');
});

test('scan: XMP uuid-бокс (форма атрибутов rdf:Description)', { skip: SKIP_FFMPEG }, () => {
  const base = new Uint8Array(readFileSync(path('meta.mp4')));
  const withXmp = concat([base, xmpUuidBox(XMP_ATTR_FORM)]);
  const fields = scan(withXmp);
  assert.equal(fields.find((f) => f.name === 'Программа (XMP)')?.value, 'AttrTool');
  assert.equal(fields.find((f) => f.name === 'Метка (XMP)')?.value, 'AttrLabel');
});

test('scan: даты mvhd показываются как «Дата создания»/«Дата изменения» (medium)', { skip: SKIP_FFMPEG }, () => {
  const base = new Uint8Array(readFileSync(path('meta.mp4')));
  const withDates = patchMvhdDates(base, macTime(2023, 11, 15, 12, 0, 0), macTime(2024, 1, 2, 3, 4, 5));
  const fields = scan(withDates);
  const created = fields.find((f) => f.name === 'Дата создания');
  assert.ok(created, 'должна быть дата создания');
  assert.equal(created.kind, 'date');
  assert.equal(created.risk, 'medium');
  assert.equal(created.value, '2023-11-15 12:00:00 UTC');
  const modified = fields.find((f) => f.name === 'Дата изменения');
  assert.ok(modified);
  assert.equal(modified.value, '2024-01-02 03:04:05 UTC');
});

test('scan: главы chpl в udta отражаются в отчёте', { skip: SKIP_FFMPEG }, () => {
  const base = new Uint8Array(readFileSync(path('meta.mov')));
  const withChapters = insertChapters(base, ['Chapter One', 'Chapter Two']);
  const fields = scan(withChapters);
  const ch = fields.find((f) => f.name === 'Главы (chpl)');
  assert.ok(ch);
  assert.equal(ch.value, '2 глав');
});

// ---------------------------------------------------------------------------
// clean: инварианты
// ---------------------------------------------------------------------------

test('clean mp4: удаляет метаданные, mdat байт-в-байт, scan после → 0', { skip: SKIP_FFMPEG }, () => {
  const bytes = new Uint8Array(readFileSync(path('meta.mp4')));
  const snapshot = bytes.slice();
  const res = clean(bytes);
  assert.equal(res.status, 'cleaned');
  assert.ok(res.bytes instanceof Uint8Array);
  assert.ok(res.bytes.length < bytes.length, 'размер должен уменьшиться');
  assert.ok(bytesEqual(bytes, snapshot), 'исходный массив не должен мутироваться');
  assert.equal(scan(res.bytes).length, 0);
  assert.ok(bytesEqual(mdatPayload(res.bytes), mdatPayload(bytes)), 'mdat должен совпадать байт-в-байт');
  assert.match(res.message, /Удалено блоков метаданных/);
  assert.match(res.message, /udta/);
});

test('clean mov: удаляет QuickTime-теги udta, mdat на месте', { skip: SKIP_FFMPEG }, () => {
  const bytes = new Uint8Array(readFileSync(path('meta.mov')));
  const res = clean(bytes);
  assert.equal(res.status, 'cleaned');
  assert.ok(res.bytes.length < bytes.length);
  assert.equal(scan(res.bytes).length, 0);
  assert.ok(bytesEqual(mdatPayload(res.bytes), mdatPayload(bytes)));
  const json = ffprobeJson(writeTmp('mov.clean.mov', res.bytes));
  assert.equal(formatTagsCount(json), 0);
  assert.deepEqual(streamCodecs(json), ['h264']);
  assert.equal(json.format.duration, '0.400000');
});

test('clean m4a: удаляет теги, длительность и поток сохраняются', { skip: SKIP_FFMPEG || !HAS_FFPROBE }, () => {
  const bytes = new Uint8Array(readFileSync(path('meta.m4a')));
  const res = clean(bytes);
  assert.equal(res.status, 'cleaned');
  assert.equal(scan(res.bytes).length, 0);
  assert.ok(bytesEqual(mdatPayload(res.bytes), mdatPayload(bytes)));
  const before = ffprobeJson(path('meta.m4a'));
  const after = ffprobeJson(writeTmp('m4a.clean.m4a', res.bytes));
  assert.equal(after.format.duration, before.format.duration);
  assert.deepEqual(streamCodecs(after), streamCodecs(before));
  assert.equal(formatTagsCount(after), 0);
});

test('clean mp4: ffprobe читает результат, длительность и потоки те же, тегов нет', { skip: SKIP_FFMPEG || !HAS_FFPROBE }, () => {
  const bytes = new Uint8Array(readFileSync(path('meta.mp4')));
  const before = ffprobeJson(path('meta.mp4'));
  const res = clean(bytes);
  const out = writeTmp('mp4.clean.mp4', res.bytes);
  const after = ffprobeJson(out);
  assert.equal(after.format.duration, before.format.duration);
  assert.deepEqual(streamCodecs(after), streamCodecs(before));
  assert.equal(after.streams[0].width, before.streams[0].width);
  assert.equal(after.streams[0].height, before.streams[0].height);
  assert.equal(formatTagsCount(after), 0);
  const dec = ffmpegDecodeOk(out);
  assert.ok(dec.ok, `ffmpeg декодирует с ошибкой: ${dec.err}`);
});

test('clean mp4: повторная очистка → clean_noop, bytes === null', { skip: SKIP_FFMPEG }, () => {
  const bytes = new Uint8Array(readFileSync(path('meta.mp4')));
  const first = clean(bytes);
  const second = clean(first.bytes);
  assert.equal(second.status, 'clean_noop');
  assert.equal(second.bytes, null);
  assert.match(second.message, /не изменён/);
});

test('clean_noop: синтетический mp4 без метаданных', () => {
  const ftyp = box('ftyp', ascii('isom'), new Uint8Array([0, 0, 2, 0]), ascii('isom'), ascii('mp41'));
  const mvhd = box('mvhd', new Uint8Array(100));
  const moov = box('moov', mvhd);
  const mdat = box('mdat', new Uint8Array([1, 2, 3, 4]));
  const bytes = concat([ftyp, moov, mdat]);
  assert.equal(scan(bytes).length, 0);
  const res = clean(bytes);
  assert.equal(res.status, 'clean_noop');
  assert.equal(res.bytes, null);
});

test('clean: ©xyz (GPS) удаляется, файл остаётся читаемым', { skip: SKIP_FFMPEG || !HAS_FFPROBE }, () => {
  const base = new Uint8Array(readFileSync(path('meta.mp4')));
  const withGps = insertLocationItem(base, '+55.7558+037.6173/');
  const res = clean(withGps);
  assert.equal(res.status, 'cleaned');
  assert.equal(scan(res.bytes).length, 0);
  assert.ok(bytesEqual(mdatPayload(res.bytes), mdatPayload(base)));
  // udta удалён целиком, поэтому результат совпадает с очисткой исходного файла
  assert.ok(bytesEqual(res.bytes, clean(base).bytes), '©xyz должен исчезнуть вместе с udta');
  const out = writeTmp('gps.clean.mp4', res.bytes);
  const json = ffprobeJson(out);
  assert.equal(formatTagsCount(json), 0);
  assert.ok(ffmpegDecodeOk(out).ok);
});

test('clean: XMP uuid в конце файла удаляется, mdat не тронут', { skip: SKIP_FFMPEG }, () => {
  const base = new Uint8Array(readFileSync(path('meta.mp4')));
  const withXmp = concat([base, xmpUuidBox(XMP_ELEMENT_FORM)]);
  assert.ok(scan(withXmp).some((f) => f.name === 'Автор (XMP)'));
  const res = clean(withXmp);
  assert.equal(res.status, 'cleaned');
  assert.match(res.message, /uuid \(XMP\)/);
  assert.equal(scan(res.bytes).length, 0);
  assert.ok(bytesEqual(mdatPayload(res.bytes), mdatPayload(base)));
  assert.ok(bytesEqual(res.bytes, clean(base).bytes));
});

test('clean: XMP uuid перед mdat — stco корректируется, результат совпадает с очисткой исходного', { skip: SKIP_FFMPEG || !HAS_FFPROBE }, () => {
  const base = new Uint8Array(readFileSync(path('meta.mp4')));
  const uuid = xmpUuidBox(XMP_ELEMENT_FORM);
  const ftypSize = u32(base, 0);
  const shiftedCopy = base.slice();
  shiftStco(shiftedCopy, 0, shiftedCopy.length, uuid.length);
  const shifted = concat([shiftedCopy.subarray(0, ftypSize), uuid, shiftedCopy.subarray(ftypSize)]);
  assert.ok(scan(shifted).some((f) => f.name === 'Автор (XMP)'), 'XMP должен находиться и после сдвига');
  const res = clean(shifted);
  assert.equal(res.status, 'cleaned');
  assert.equal(scan(res.bytes).length, 0);
  assert.ok(bytesEqual(res.bytes, clean(base).bytes), 'stco должен вернуться к исходным значениям');
  const out = writeTmp('xmp-shift.clean.mp4', res.bytes);
  const json = ffprobeJson(out);
  assert.equal(formatTagsCount(json), 0);
  assert.ok(ffmpegDecodeOk(out).ok);
});

test('clean: даты mvhd/tkhd/mdhd обнуляются, scan после → 0', { skip: SKIP_FFMPEG || !HAS_FFPROBE }, () => {
  const base = new Uint8Array(readFileSync(path('meta.mp4')));
  const withDates = patchMvhdDates(base, macTime(2023, 11, 15, 12, 0, 0), macTime(2024, 1, 2, 3, 4, 5));
  assert.ok(scan(withDates).some((f) => f.name === 'Дата создания'));
  const res = clean(withDates);
  assert.equal(res.status, 'cleaned');
  assert.match(res.message, /обнулены даты/);
  assert.equal(scan(res.bytes).length, 0);
  const chain = findPath(res.bytes, 'mvhd');
  const mvhd = chain[chain.length - 1];
  assert.equal(u32(res.bytes, mvhd.dataStart + 4), 0);
  assert.equal(u32(res.bytes, mvhd.dataStart + 8), 0);
  assert.ok(bytesEqual(mdatPayload(res.bytes), mdatPayload(base)));
  const out = writeTmp('dates.clean.mp4', res.bytes);
  const json = ffprobeJson(out);
  assert.equal(formatTagsCount(json), 0);
  assert.ok(ffmpegDecodeOk(out).ok);
});

test('clean: даты без тегов — единственное изменение, чистится', { skip: SKIP_FFMPEG }, () => {
  const base = new Uint8Array(readFileSync(path('video_only.mp4')));
  const cleanedTags = clean(base).bytes;
  const withDates = patchMvhdDates(cleanedTags, macTime(2023, 11, 15, 12, 0, 0), 0);
  const res = clean(withDates);
  assert.equal(res.status, 'cleaned');
  assert.equal(res.bytes.length, withDates.length, 'обнуление дат не меняет размер');
  assert.equal(scan(res.bytes).length, 0);
  assert.equal(clean(res.bytes).status, 'clean_noop');
});

test('clean: главы (chpl) удаляются вместе с udta, в сообщении указано число глав', { skip: SKIP_FFMPEG }, () => {
  const base = new Uint8Array(readFileSync(path('meta.mov')));
  const withChapters = insertChapters(base, ['Chapter One', 'Chapter Two']);
  const res = clean(withChapters);
  assert.equal(res.status, 'cleaned');
  assert.match(res.message, /удалены главы: 2/);
  assert.equal(scan(res.bytes).length, 0);
  assert.ok(bytesEqual(mdatPayload(res.bytes), mdatPayload(base)));
});

test('clean: фрагментированный mp4 с mfra — free-блоки, размер не меняется, читается', { skip: SKIP_FFMPEG || !HAS_FFPROBE }, () => {
  const bytes = new Uint8Array(readFileSync(path('frag.mp4')));
  assert.ok(topBox(bytes, 'mfra'), 'в фикстуре должен быть mfra');
  assert.ok(scan(bytes).length > 0);
  const res = clean(bytes);
  assert.equal(res.status, 'cleaned');
  assert.equal(res.bytes.length, bytes.length, 'размер должен сохраниться');
  assert.match(res.message, /free-блоки/);
  assert.equal(scan(res.bytes).length, 0);
  assert.ok(bytesEqual(mdatPayload(res.bytes), mdatPayload(bytes)));
  const out = writeTmp('frag.pad.clean.mp4', res.bytes);
  const json = ffprobeJson(out);
  assert.equal(formatTagsCount(json), 0);
  assert.ok(ffmpegDecodeOk(out).ok);
  assert.equal(clean(res.bytes).status, 'clean_noop');
});

test('clean: фрагментированный mp4 без mfra — сдвиг moof, tfhd base_data_offset обновлён', { skip: SKIP_FFMPEG || !HAS_FFPROBE }, () => {
  const bytes = new Uint8Array(readFileSync(path('frag.mp4')));
  const mfra = topBox(bytes, 'mfra');
  const cut = bytes.subarray(0, mfra.start);
  const res = clean(cut);
  assert.equal(res.status, 'cleaned');
  assert.ok(res.bytes.length < cut.length);
  assert.equal(scan(res.bytes).length, 0);
  assert.ok(bytesEqual(mdatPayload(res.bytes), mdatPayload(cut)));
  const out = writeTmp('frag.shrink.clean.mp4', res.bytes);
  const json = ffprobeJson(out);
  assert.equal(formatTagsCount(json), 0);
  assert.ok(streamCodecs(json).includes('h264'));
  const dec = ffmpegDecodeOk(out);
  assert.ok(dec.ok, `ffmpeg декодирует с ошибкой: ${dec.err}`);
  assert.equal(clean(res.bytes).status, 'clean_noop');
});

test('clean: нестандартный верхнеуровневый sidx включает режим с сохранением размера', { skip: SKIP_FFMPEG }, () => {
  const base = new Uint8Array(readFileSync(path('meta.mp4')));
  const withSidx = concat([base, box('sidx', new Uint8Array(16))]);
  const res = clean(withSidx);
  assert.equal(res.status, 'cleaned');
  assert.equal(res.bytes.length, withSidx.length);
  assert.match(res.message, /free-блоки/);
  assert.equal(scan(res.bytes).length, 0);
  assert.ok(bytesEqual(mdatPayload(res.bytes), mdatPayload(base)));
  assert.ok(bytesEqual(res.bytes.subarray(0, topBox(base, 'mdat').end), withSidx.subarray(0, topBox(base, 'mdat').end)));
  assert.equal(clean(res.bytes).status, 'clean_noop');
});

// ---------------------------------------------------------------------------
// Ошибки на битых данных
// ---------------------------------------------------------------------------

test('битые данные: обрезанный mp4 → понятная ошибка на русском', { skip: SKIP_FFMPEG }, () => {
  const bytes = new Uint8Array(readFileSync(path('meta.mp4')));
  const truncated = bytes.subarray(0, Math.floor(bytes.length / 2));
  assert.throws(() => scan(truncated), (e) => e instanceof Error && /Файл повреждён|Файл повреждён или обрезан/.test(e.message));
  assert.throws(() => clean(truncated), (e) => e instanceof Error && /Файл повреждён/.test(e.message));
});

test('битые данные: случайные байты и пустой массив → ошибка', () => {
  const garbage = new Uint8Array(512);
  for (let i = 0; i < garbage.length; i++) garbage[i] = (i * 37 + 11) & 0xff;
  assert.throws(() => scan(garbage), /Файл повреждён или это не MP4/);
  assert.throws(() => clean(garbage), /Файл повреждён или это не MP4/);
  assert.throws(() => scan(new Uint8Array(0)), /Файл повреждён или это не MP4/);
  assert.throws(() => clean(new Uint8Array(3)), /Файл повреждён или это не MP4/);
});

test('битые данные: бокс с невозможным размером → ошибка', () => {
  // ftyp с размером 4 (меньше заголовка)
  const bad = new Uint8Array(16);
  w32(bad, 0, 4);
  bad.set(ascii('ftyp'), 4);
  assert.throws(() => scan(bad), (e) => e instanceof Error && /Файл повреждён/.test(e.message));
  // ftyp, за которым бокс с размером больше файла
  const ftyp = box('ftyp', ascii('isom'), new Uint8Array([0, 0, 2, 0]), ascii('isom'));
  const bad2 = concat([ftyp, new Uint8Array([0, 0, 1, 0, 0x6d, 0x64, 0x61, 0x74])]);
  assert.throws(() => scan(bad2), /Файл повреждён или обрезан/);
});

test('scan не мутирует входные байты, clean возвращает новый массив', { skip: SKIP_FFMPEG }, () => {
  const bytes = new Uint8Array(readFileSync(path('meta.mp4')));
  const snapshot = bytes.slice();
  scan(bytes);
  const res = clean(bytes);
  assert.ok(res.bytes !== bytes);
  assert.notEqual(res.bytes.buffer, bytes.buffer);
  assert.ok(bytesEqual(bytes, snapshot));
});
