/**
 * OGG (Vorbis / Opus): удаление VorbisComment (теги, исполнитель, обложка, vendor).
 *
 * Основной режим — полная перепагинация заголовочных страниц:
 *   [страница BOS с заголовком идентификации] + [страница с пустым comment-заголовком]
 *   (+ для Vorbis страницы setup-заголовка), аудио-страницы не перепаковываются —
 *   у них только пересчитываются sequence numbers и CRC, если число заголовочных
 *   страниц изменилось. Полезная нагрузка аудио-страниц копируется байт-в-байт.
 *
 * Если заголовочный пакет делит страницу с аудио-пакетами (нестандартная
 * раскладка), используется безопасный режим: comment-пакет заменяется на месте
 * на такой же длины (с паддингом нулями), статус `partial`.
 *
 * CRC OGG — свой: полином 0x04C11DB7, без отражения, init 0, без финального XOR.
 * @module formats/ogg
 */

import {
  u32le, w32le, latin1Decode, latin1Encode, crc32, ChunkBuilder,
} from '../util/bytes.js';
import { field, finalizeFields } from '../util/field.js';
import { parseVorbisComment, vorbisCommentFields, buildEmptyVorbisComment, parseFlacPicture, flacPictureField } from './vorbis.js';

const NOT_OGG = 'Файл повреждён или это не OGG';

// ---------------------------------------------------------------------------
// OGG CRC (полином 0x04C11DB7, MSB-first, без отражения и финального XOR)
// ---------------------------------------------------------------------------

const OGG_CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let r = (i << 24) >>> 0;
    for (let k = 0; k < 8; k++) r = (r & 0x80000000) ? (((r << 1) ^ 0x04c11db7) >>> 0) : ((r << 1) >>> 0);
    t[i] = r >>> 0;
  }
  return t;
})();

/**
 * CRC страницы OGG (вычисляется с обнулённым полем CRC).
 * @param {Uint8Array} pageBytes
 * @param {number} [start]
 * @param {number} [end]
 * @returns {number}
 */
export function oggCrc(pageBytes, start = 0, end = pageBytes.length) {
  let crc = 0;
  for (let i = start; i < end; i++) crc = (OGG_CRC_TABLE[((crc >>> 24) & 0xff) ^ pageBytes[i]] ^ (crc << 8)) >>> 0;
  return crc >>> 0;
}

/** @param {Uint8Array} b @param {number} o @returns {bigint} */
function readU64(b, o) {
  let v = 0n;
  for (let i = 7; i >= 0; i--) v = (v << 8n) | BigInt(b[o + i]);
  return v;
}

/** @param {Uint8Array} b @param {number} o @param {bigint|number} v */
function writeU64(b, o, v) {
  let x = BigInt.asUintN(64, typeof v === 'bigint' ? v : BigInt(v));
  for (let i = 0; i < 8; i++) {
    b[o + i] = Number(x & 0xffn);
    x >>= 8n;
  }
}

// ---------------------------------------------------------------------------
// Разбор страниц и пакетов
// ---------------------------------------------------------------------------

/**
 * Разбирает OGG-страницы и собирает пакеты по логическим потокам.
 * @param {Uint8Array} bytes
 * @returns {{pages: Array<object>, streams: Map<number, object>}}
 */
export function parseOgg(bytes) {
  if (bytes.length < 27) throw new Error(NOT_OGG);
  const pages = [];
  /** @type {Map<number, object>} */
  const streams = new Map();
  let pos = 0;
  let guard = 0;
  while (pos + 27 <= bytes.length) {
    if (guard++ > 2000000) throw new Error(NOT_OGG);
    if (!(bytes[pos] === 0x4f && bytes[pos + 1] === 0x67 && bytes[pos + 2] === 0x67 && bytes[pos + 3] === 0x53)) {
      if (pages.length === 0) throw new Error(NOT_OGG);
      break;
    }
    const version = bytes[pos + 4];
    if (version !== 0) throw new Error('Файл повреждён: неподдерживаемая версия OGG');
    const headerType = bytes[pos + 5];
    const granule = readU64(bytes, pos + 6);
    const serial = u32le(bytes, pos + 14);
    const seq = u32le(bytes, pos + 18);
    const segCount = bytes[pos + 26];
    const headerSize = 27 + segCount;
    if (pos + headerSize > bytes.length) throw new Error('Файл повреждён или обрезан: неожиданный конец OGG');
    const lacing = bytes.subarray(pos + 27, pos + 27 + segCount);
    let payloadLen = 0;
    for (let i = 0; i < segCount; i++) payloadLen += lacing[i];
    const payloadStart = pos + headerSize;
    const payloadEnd = payloadStart + payloadLen;
    if (payloadEnd > bytes.length) throw new Error('Файл повреждён или обрезан: неожиданный конец OGG');
    const page = {
      index: pages.length, offset: pos, end: payloadEnd, headerType, granule, serial, seq,
      lacing, payloadStart, payloadEnd, headerSize,
    };
    pages.push(page);
    pos = payloadEnd;

    // Пакеты потока
    let stream = streams.get(serial);
    if (!stream) {
      stream = { serial, pages: [], packets: [], cur: null, kind: 'other' };
      streams.set(serial, stream);
    }
    stream.pages.push(page.index);
    if (!(headerType & 0x01) && stream.cur) {
      // Незавершённый пакет оборвался — отбрасываем
      stream.cur = null;
    }
    let p = payloadStart;
    for (let i = 0; i < segCount; i++) {
      const len = lacing[i];
      if (!stream.cur) stream.cur = { spans: [], parts: [], total: 0 };
      stream.cur.spans.push({ pageIdx: page.index, offset: p - payloadStart, length: len });
      stream.cur.parts.push(bytes.subarray(p, p + len));
      stream.cur.total += len;
      p += len;
      if (len < 255) {
        const parts = stream.cur.parts;
        const data = new Uint8Array(stream.cur.total);
        let o = 0;
        for (const part of parts) {
          data.set(part, o);
          o += part.length;
        }
        stream.packets.push({ spans: stream.cur.spans, data });
        stream.cur = null;
      }
    }
  }
  if (pages.length === 0) throw new Error(NOT_OGG);
  for (const stream of streams.values()) {
    stream.kind = classifyStream(stream.packets);
  }
  return { pages, streams };
}

/**
 * Тип логического потока по первому пакету.
 * @param {Array<{data:Uint8Array}>} packets
 * @returns {'vorbis'|'opus'|'other'}
 */
function classifyStream(packets) {
  if (!packets.length) return 'other';
  const d = packets[0].data;
  if (d.length >= 7 && d[0] === 0x01 && latin1Decode(d, 1, 7) === 'vorbis') return 'vorbis';
  if (d.length >= 8 && latin1Decode(d, 0, 8) === 'OpusHead') return 'opus';
  return 'other';
}

// ---------------------------------------------------------------------------
// Сканирование
// ---------------------------------------------------------------------------

/** Декодер base64 для обложек в METADATA_BLOCK_PICTURE. */
function base64Decode(text) {
  const clean = String(text).replace(/[^A-Za-z0-9+/=]/g, '');
  if (!clean) return new Uint8Array(0);
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  const lookup = new Int16Array(128).fill(-1);
  for (let i = 0; i < chars.length; i++) lookup[chars.charCodeAt(i)] = i;
  const out = [];
  let buffer = 0;
  let bits = 0;
  for (let i = 0; i < clean.length; i++) {
    const c = clean.charCodeAt(i);
    if (c === 61) break; // '='
    const v = lookup[c];
    if (v < 0) continue;
    buffer = (buffer << 6) | v;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out.push((buffer >> bits) & 0xff);
    }
  }
  return Uint8Array.from(out);
}

/**
 * Поля из comment-заголовка потока.
 * @param {'vorbis'|'opus'} kind
 * @param {Uint8Array} packet
 */
function commentFields(kind, packet) {
  const out = [];
  const prefixLen = kind === 'vorbis' ? 7 : 8;
  const vc = parseVorbisComment(packet, prefixLen, packet.length);
  if (!vc.ok) return out;
  const plain = [];
  for (const c of vc.comments) {
    const k = c.key.toLowerCase();
    if (k === 'metadata_block_picture') {
      try {
        const bin = base64Decode(c.value);
        const pic = parseFlacPicture(bin, 0, bin.length);
        if (pic) {
          const f = flacPictureField(pic);
          if (f) out.push(f);
        } else {
          out.push(field('cover', 'Обложка (METADATA_BLOCK_PICTURE)', `${bin.length} байт`, 'low'));
        }
      } catch {
        out.push(field('cover', 'Обложка (METADATA_BLOCK_PICTURE)', `${c.value.length} символов`, 'low'));
      }
    } else if (k === 'coverart') {
      out.push(field('cover', 'Обложка (COVERART)', `${c.value.length} символов base64`, 'low'));
    } else if (k === 'coverartmime') {
      // тип обложки — не отдельное ПДн, но тоже удаляется вместе с комментариями
      out.push(field('cover', 'Тип обложки (COVERARTMIME)', c.value, 'low'));
    } else {
      plain.push(c);
    }
  }
  out.push(...vorbisCommentFields(vc.vendor, plain));
  return out;
}

/**
 * Поля отчёта OGG.
 * @param {Uint8Array} bytes
 */
export function scan(bytes) {
  const { streams } = parseOgg(bytes);
  const out = [];
  for (const stream of streams.values()) {
    if (stream.kind === 'other') continue;
    if (stream.packets.length < 2) continue;
    try {
      out.push(...commentFields(stream.kind, stream.packets[1].data));
    } catch { /* битый comment-пакет — пропускаем */ }
  }
  return finalizeFields(out);
}

// ---------------------------------------------------------------------------
// Сборка страниц
// ---------------------------------------------------------------------------

/**
 * Собирает страницы из списка пакетов (заголовочные страницы).
 * @param {Uint8Array[]} packets
 * @param {number} serial
 * @param {number} seqStart
 * @returns {Array<object>}
 */
function pagesForPackets(packets, serial, seqStart) {
  const pages = [];
  let seq = seqStart;
  let firstPageOfStream = true;
  for (const pkt of packets) {
    const lacing = [];
    let remaining = pkt.length;
    while (remaining >= 255) {
      lacing.push(255);
      remaining -= 255;
    }
    lacing.push(remaining);
    let li = 0;
    let bytePos = 0;
    let firstChunk = true;
    while (li < lacing.length) {
      const segCount = Math.min(255, lacing.length - li);
      const segs = lacing.slice(li, li + segCount);
      const payloadLen = segs.reduce((a, b) => a + b, 0);
      const payload = pkt.subarray(bytePos, bytePos + payloadLen);
      let headerType = 0;
      if (firstPageOfStream) headerType |= 0x02;
      if (!firstChunk) headerType |= 0x01;
      const completes = li + segCount >= lacing.length;
      pages.push({
        serial, seq: seq >>> 0, headerType, granule: completes ? 0n : -1n, lacing: segs, payload,
      });
      seq = (seq + 1) >>> 0;
      li += segCount;
      bytePos += payloadLen;
      firstChunk = false;
      firstPageOfStream = false;
    }
  }
  return pages;
}

/**
 * Сериализует страницу с расчётом CRC.
 * @param {object} page
 * @returns {Uint8Array}
 */
function serializePage(page) {
  const out = new Uint8Array(27 + page.lacing.length + page.payload.length);
  out[0] = 0x4f;
  out[1] = 0x67;
  out[2] = 0x67;
  out[3] = 0x53;
  out[4] = 0;
  out[5] = page.headerType & 0xff;
  writeU64(out, 6, page.granule);
  w32le(out, 14, page.serial >>> 0);
  w32le(out, 18, page.seq >>> 0);
  w32le(out, 22, 0);
  out[26] = page.lacing.length;
  for (let i = 0; i < page.lacing.length; i++) out[27 + i] = page.lacing[i];
  out.set(page.payload, 27 + page.lacing.length);
  const crc = oggCrc(out);
  w32le(out, 22, crc);
  return out;
}

/**
 * Копия страницы с новым sequence number и пересчитанным CRC.
 * @param {Uint8Array} bytes
 * @param {object} page
 * @param {number} newSeq
 * @returns {Uint8Array}
 */
function rewritePageSeq(bytes, page, newSeq) {
  const copy = bytes.slice(page.offset, page.end);
  w32le(copy, 18, newSeq >>> 0);
  w32le(copy, 22, 0);
  const crc = oggCrc(copy);
  w32le(copy, 22, crc);
  return copy;
}

// ---------------------------------------------------------------------------
// Очистка
// ---------------------------------------------------------------------------

/**
 * План очистки одного потока.
 * @param {Uint8Array} bytes
 * @param {object} stream
 * @param {Array<object>} pages
 * @returns {object|null}
 */
function planStream(bytes, stream, pages) {
  const kind = stream.kind;
  if (kind !== 'vorbis' && kind !== 'opus') return null;
  const headerCount = kind === 'vorbis' ? 3 : 2;
  if (stream.packets.length < headerCount) return null;
  const oldComment = stream.packets[1].data;
  const prefixLen = kind === 'vorbis' ? 7 : 8;
  const existing = parseVorbisComment(oldComment, prefixLen, oldComment.length);
  const hasMeta = existing.ok && (existing.vendor !== '' || existing.comments.length > 0);
  if (!hasMeta) return null; // чистить нечего

  const prefix = kind === 'vorbis' ? new Uint8Array([0x03, 0x76, 0x6f, 0x72, 0x62, 0x69, 0x73]) : latin1Encode('OpusTags');
  const framing = kind === 'vorbis';

  const lastHeaderPkt = stream.packets[headerCount - 1];
  const lastSpan = lastHeaderPkt.spans[lastHeaderPkt.spans.length - 1];
  const lastHeaderPageIdx = lastSpan.pageIdx;
  const firstAudioPkt = stream.packets[headerCount];
  const firstAudioPageIdx = firstAudioPkt.spans[0].pageIdx;

  const streamPages = stream.pages;
  const headerPageCount = streamPages.indexOf(lastHeaderPageIdx) + 1;
  const fullOk = firstAudioPageIdx > lastHeaderPageIdx && headerPageCount > 0;

  if (fullOk) {
    const newComment = buildEmptyVorbisComment(prefix, framing);
    const newPackets = kind === 'vorbis'
      ? [stream.packets[0].data, newComment, stream.packets[2].data]
      : [stream.packets[0].data, newComment];
    const firstPage = pages[streamPages[0]];
    const newPages = pagesForPackets(newPackets, stream.serial, firstPage.seq);
    return {
      serial: stream.serial,
      mode: 'full',
      headerPages: new Set(streamPages.slice(0, headerPageCount)),
      firstHeaderPage: streamPages[0],
      newPages,
      seqShift: newPages.length - headerPageCount,
    };
  }

  // Безопасный режим: comment-пакет заменяется на месте, длина сохраняется
  const padded = buildEmptyVorbisComment(prefix, framing, oldComment.length);
  if (padded.length !== oldComment.length) return { serial: stream.serial, mode: 'uncleanable' };
  /** @type {Map<number, Uint8Array>} */
  const patchedPages = new Map();
  const commentPkt = stream.packets[1];
  let packetPos = 0;
  for (const span of commentPkt.spans) {
    const page = pages[span.pageIdx];
    let copy = patchedPages.get(span.pageIdx);
    if (!copy) copy = bytes.slice(page.offset, page.end);
    const payloadOffset = page.payloadStart - page.offset;
    copy.set(padded.subarray(packetPos, packetPos + span.length), payloadOffset + span.offset);
    patchedPages.set(span.pageIdx, copy);
    packetPos += span.length;
  }
  for (const [idx, copy] of patchedPages) {
    w32le(copy, 22, 0);
    const crc = oggCrc(copy);
    w32le(copy, 22, crc);
    void idx;
  }
  return { serial: stream.serial, mode: 'partial', patchedPages };
}

/**
 * Очистка OGG.
 * @param {Uint8Array} bytes
 * @returns {{bytes: Uint8Array|null, status: 'cleaned'|'clean_noop'|'partial', message: string}}
 */
export function clean(bytes) {
  const { pages, streams } = parseOgg(bytes);
  /** @type {Map<number, object>} */
  const plans = new Map();
  let uncleanable = 0;
  for (const stream of streams.values()) {
    let plan = null;
    try {
      plan = planStream(bytes, stream, pages);
    } catch {
      plan = { serial: stream.serial, mode: 'uncleanable' };
    }
    if (!plan) continue;
    if (plan.mode === 'uncleanable') uncleanable++;
    else plans.set(stream.serial, plan);
  }
  if (plans.size === 0) {
    if (uncleanable > 0) {
      return { bytes: null, status: 'partial', message: 'Комментарии этого OGG удалить безопасно не удалось — файл не изменён' };
    }
    return { bytes: null, status: 'clean_noop', message: 'Метаданные не найдены — файл не изменён' };
  }

  const out = new ChunkBuilder();
  let fullCount = 0;
  let partialCount = 0;
  for (const page of pages) {
    const plan = plans.get(page.serial);
    if (plan && plan.mode === 'full') {
      if (plan.headerPages.has(page.index)) {
        if (page.index === plan.firstHeaderPage) {
          for (const np of plan.newPages) out.push(serializePage(np));
        }
        continue;
      }
      const newSeq = (page.seq + plan.seqShift) >>> 0;
      if (plan.seqShift === 0) {
        out.push(bytes.subarray(page.offset, page.end));
      } else {
        out.push(rewritePageSeq(bytes, page, newSeq));
      }
      fullCount = 1;
    } else if (plan && plan.mode === 'partial') {
      const patched = plan.patchedPages.get(page.index);
      out.push(patched || bytes.subarray(page.offset, page.end));
      partialCount = 1;
    } else {
      out.push(bytes.subarray(page.offset, page.end));
    }
  }

  const status = partialCount > 0 || uncleanable > 0 ? 'partial' : 'cleaned';
  const parts = [];
  if (fullCount) parts.push('заголовочные страницы Vorbis/Opus перепакованы без комментариев');
  if (partialCount) parts.push('комментарии удалены на месте с сохранением длины пакета');
  if (uncleanable) parts.push('часть потоков очистить не удалось');
  return {
    bytes: out.toBytes(),
    status,
    message: `OGG: ${parts.join('; ')}. Аудиоданные не изменены`,
  };
}

export { crc32, latin1Decode };
