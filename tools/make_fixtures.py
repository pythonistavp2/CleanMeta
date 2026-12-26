#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Генератор синтетических фикстур для тестов CleanMeta Web.

Все данные вымышленные: автор «Test Author», координаты 55.7558 / 37.6173
(нейтральная точка, не привязанная к человеку), тексты короткие.
Никаких реальных персональных данных, токенов и ключей здесь нет.

Зависимости: Pillow, pypdf, mutagen, ffmpeg в PATH.
Запуск:  python tools/make_fixtures.py
Результат: tests/fixtures/*  (суммарно меньше 2 МБ).
"""
from __future__ import annotations

import base64
import io
import random
import shutil
import struct
import subprocess
import sys
import zlib
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
FIX = ROOT / "tests" / "fixtures"

try:
    from PIL import Image, ImageCms, TiffImagePlugin
except ImportError:  # pragma: no cover
    sys.exit("Нужен Pillow: python -m pip install Pillow")
try:
    import pypdf
    from pypdf import PdfReader, PdfWriter
    from pypdf.generic import NameObject, DecodedStreamObject
except ImportError:  # pragma: no cover
    sys.exit("Нужен pypdf: python -m pip install pypdf")
try:
    import mutagen
    from mutagen.id3 import ID3, TIT2, TPE1, TALB, TDRC, TCON, COMM, APIC, TSSE, TXXX
    from mutagen.apev2 import APEv2
    from mutagen.flac import FLAC, Picture
    from mutagen.oggvorbis import OggVorbis
    from mutagen.wave import WAVE
    from mutagen.aiff import AIFF
except ImportError:  # pragma: no cover
    sys.exit("Нужен mutagen: python -m pip install mutagen")

FFMPEG = shutil.which("ffmpeg")
if not FFMPEG:
    sys.exit("ffmpeg не найден в PATH")

TEST_DATE = "2024:05:01 12:30:00"
TEST_ISO_DATE = "2024-05-01T12:30:00Z"
XMP_XML = (
    '<x:xmpmeta xmlns:x="adobe:ns:meta/">'
    '<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">'
    '<rdf:Description rdf:about="" '
    'xmlns:dc="http://purl.org/dc/elements/1.1/" '
    'xmlns:xmp="http://ns.adobe.com/xap/1.0/" '
    'xmlns:photoshop="http://ns.adobe.com/photoshop/1.0/" '
    'xmlns:exif="http://ns.adobe.com/exif/1.0/" '
    'xmp:CreatorTool="TestSoft XMP 2.0" xmp:CreateDate="2024-05-01T12:30:00Z">'
    '<dc:creator>Test Author (XMP)</dc:creator>'
    '<dc:title>XMP Test Title</dc:title>'
    '<dc:description>XMP test description</dc:description>'
    '<dc:rights>(c) Test Author (XMP)</dc:rights>'
    '<photoshop:City>Test City</photoshop:City>'
    '<exif:GPSLatitude>55,45.35N</exif:GPSLatitude>'
    '</rdf:Description></rdf:RDF></x:xmpmeta>'
)
XMP_PACKET = (
    '<?xpacket begin="\ufeff" id="W5M0MpCehiHzreSzNTczkc9d"?>' + XMP_XML + '<?xpacket end="w"?>'
)


# ---------------------------------------------------------------------------
# Общие хелперы
# ---------------------------------------------------------------------------

def gradient(w: int, h: int, seed: int = 1, bpp: int = 3) -> bytes:
    """Детерминированная «картинка» из байтов."""
    out = bytearray()
    for y in range(h):
        for x in range(w):
            out += bytes([(x * 5 + seed) % 256, (y * 7 + seed * 3) % 256, ((x + y) * 11 + seed * 5) % 256][:bpp])
    return bytes(out)


def exif_bytes() -> bytes:
    """Полный EXIF-блок (Exif\\0\\0 + TIFF) с камерой, датами, GPS, серийником."""
    ex = Image.Exif()
    ex[270] = "Test description"
    ex[271] = "TestCam"
    ex[272] = "TC-100"
    ex[305] = "TestSoft 1.0"
    ex[306] = TEST_DATE
    ex[315] = "Test Author"
    ex[33432] = "(c) Test Author"
    exif_ifd = ex.get_ifd(0x8769)
    exif_ifd[36867] = TEST_DATE
    exif_ifd[36868] = TEST_DATE
    exif_ifd[37510] = b"ASCII\x00\x00\x00Test comment"
    exif_ifd[42032] = "Test Owner"
    exif_ifd[42033] = "SN-123456"
    exif_ifd[42036] = "TestLens 50mm"
    exif_ifd[33434] = 0.01
    exif_ifd[33437] = 2.8
    exif_ifd[34855] = 200
    exif_ifd[37386] = 50.0
    gps = ex.get_ifd(0x8825)
    gps[1] = "N"
    gps[2] = (55.0, 45.0, 20.88)
    gps[3] = "E"
    gps[4] = (37.0, 37.0, 2.28)
    gps[5] = 0
    gps[6] = 150.0
    gps[29] = "2024:05:01"
    data = ex.tobytes()
    if not data.startswith(b"Exif\x00\x00"):
        data = b"Exif\x00\x00" + data
    return data


def icc_bytes() -> bytes:
    """sRGB ICC-профиль (или синтетический каркас, если ImageCms недоступен)."""
    try:
        return ImageCms.ImageCmsProfile(ImageCms.createProfile("sRGB")).tobytes()
    except Exception:
        hdr = bytearray(132)
        struct.pack_into(">I", hdr, 0, 132)
        hdr[4:8] = b"TEST"
        hdr[12:16] = b"mntr"
        hdr[16:20] = b"RGB "
        hdr[20:24] = b"XYZ "
        hdr[36:40] = b"acsp"
        return bytes(hdr)


def icon_png(size: int = 16) -> bytes:
    """Маленькая PNG-картинка (для обложек и миниатюр)."""
    img = Image.new("RGB", (size, size), (120, 40, 200))
    buf = io.BytesIO()
    img.save(buf, "PNG")
    return buf.getvalue()


def tiny_jpeg(w: int = 16, h: int = 16) -> bytes:
    img = Image.new("RGB", (w, h), (30, 140, 90))
    buf = io.BytesIO()
    img.save(buf, "JPEG", quality=80)
    return buf.getvalue()


# ---------------------------------------------------------------------------
# JPEG
# ---------------------------------------------------------------------------

def jpeg_seg(marker: int, payload: bytes) -> bytes:
    return b"\xff" + bytes([marker]) + struct.pack(">H", len(payload) + 2) + payload


def make_jpeg() -> None:
    img = Image.open(io.BytesIO(encode_jpeg(with_meta=False))).convert("RGB")
    icc = icc_bytes()
    exif = exif_bytes()
    # photo.jpg: EXIF + ICC + XMP + COM
    data = encode_jpeg(with_meta=True, icc=icc, exif=exif)
    extra = (
        jpeg_seg(0xE1, b"http://ns.adobe.com/xap/1.0/\x00" + XMP_PACKET.encode("utf-8"))
        + jpeg_seg(0xFE, b"Test comment from camera")
    )
    data = data[:2] + extra + data[2:]
    (FIX / "photo.jpg").write_bytes(data)

    # clean.jpg: без метаданных (только JFIF APP0)
    (FIX / "clean.jpg").write_bytes(encode_jpeg(with_meta=False))

    # truncated.jpg: обрезанный photo.jpg
    (FIX / "truncated.jpg").write_bytes(data[:300])

    # icc_only.jpg: ICC без EXIF — для теста keepIcc
    (FIX / "icc_only.jpg").write_bytes(encode_jpeg(with_meta=False, icc=icc))
    void_img = img


def encode_jpeg(with_meta: bool = False, icc: bytes | None = None, exif: bytes | None = None) -> bytes:
    img = Image.new("RGB", (64, 48))
    img.frombytes(gradient(64, 48, seed=1))
    buf = io.BytesIO()
    kwargs = {"quality": 85}
    if icc:
        kwargs["icc_profile"] = icc
    if exif:
        kwargs["exif"] = exif
    img.save(buf, "JPEG", **kwargs)
    return buf.getvalue()


# ---------------------------------------------------------------------------
# PNG
# ---------------------------------------------------------------------------

def png_chunk(ctype: bytes, data: bytes) -> bytes:
    return struct.pack(">I", len(data)) + ctype + data + struct.pack(">I", zlib.crc32(ctype + data) & 0xFFFFFFFF)


def png_insert_before_iend(data: bytes, chunks: bytes) -> bytes:
    iend = data.rfind(b"\x00\x00\x00\x00IEND\xaeB`\x82")
    if iend < 0:
        raise RuntimeError("IEND не найден в PNG")
    return data[:iend] + chunks + data[iend:]


def make_png() -> None:
    img = Image.new("RGB", (64, 48))
    img.frombytes(gradient(64, 48, seed=2))
    icc = icc_bytes()

    # photo.png: tEXt + iTXt(XMP) + eXIf + ICC + tIME + zTXt
    buf = io.BytesIO()
    img.save(buf, "PNG", icc_profile=icc, exif=exif_bytes())
    data = buf.getvalue()
    extra = (
        png_chunk(b"tEXt", b"Author\x00Test Author")
        + png_chunk(b"tEXt", b"Description\x00Test PNG description")
        + png_chunk(b"tEXt", b"Software\x00TestSoft PNG")
        + png_chunk(b"tEXt", b"Comment\x00Plain text comment")
        + png_chunk(b"iTXt", b"XML:com.adobe.xmp\x00\x00\x00\x00\x00" + XMP_PACKET.encode("utf-8"))
        + png_chunk(b"zTXt", b"Warning\x00\x00" + zlib.compress(b"Compressed warning text"))
        + png_chunk(b"tIME", struct.pack(">HBBBBB", 2024, 5, 1, 12, 30, 0))
        + png_chunk(b"tEXt", b"CustomKey\x00Custom value")
    )
    (FIX / "photo.png").write_bytes(png_insert_before_iend(data, extra))

    # clean.png: без метаданных
    buf = io.BytesIO()
    img.save(buf, "PNG")
    (FIX / "clean.png").write_bytes(buf.getvalue())

    # icc_only.png: только ICC (без текстовых чанков) — для keepIcc
    buf = io.BytesIO()
    img.save(buf, "PNG", icc_profile=icc)
    (FIX / "icc_only.png").write_bytes(buf.getvalue())


# ---------------------------------------------------------------------------
# WebP
# ---------------------------------------------------------------------------

def make_webp() -> None:
    img = Image.new("RGB", (64, 48))
    img.frombytes(gradient(64, 48, seed=3))
    icc = icc_bytes()
    # photo.webp: EXIF + XMP + ICC
    buf = io.BytesIO()
    img.save(buf, "WEBP", exif=exif_bytes(), icc_profile=icc, xmp=XMP_PACKET.encode("utf-8"), quality=80)
    (FIX / "photo.webp").write_bytes(buf.getvalue())
    # clean.webp
    buf = io.BytesIO()
    img.save(buf, "WEBP", quality=80)
    (FIX / "clean.webp").write_bytes(buf.getvalue())
    # icc_only.webp: только ICC
    buf = io.BytesIO()
    img.save(buf, "WEBP", icc_profile=icc, quality=80)
    (FIX / "icc_only.webp").write_bytes(buf.getvalue())


# ---------------------------------------------------------------------------
# GIF
# ---------------------------------------------------------------------------

def gif_comment(text: str) -> bytes:
    body = text.encode("latin-1")
    out = bytearray(b"\x21\xfe")
    for i in range(0, len(body), 200):
        part = body[i:i + 200]
        out += bytes([len(part)]) + part
    out.append(0)
    return bytes(out)


def gif_xmp_app(xmp: str) -> bytes:
    payload = xmp.encode("utf-8")
    trailer = bytes([0x01]) + bytes(range(0xFF, 0x00, -1)) + bytes([0x00])
    return b"\x21\xff\x0bXMP DataXMP" + payload + trailer


def gif_insert_after_header(data: bytes, blocks: bytes) -> bytes:
    packed = data[10]
    pos = 13
    if packed & 0x80:
        pos += 3 * (1 << ((packed & 0x07) + 1))
    return data[:pos] + blocks + data[pos:]


def make_gif() -> None:
    frames = []
    for i, color in enumerate([(200, 60, 60), (60, 120, 200)]):
        im = Image.new("P", (32, 32), 0)
        pal = [color[0], color[1], color[2], 255, 255, 255] + [0] * (256 * 3 - 6)
        im.putpalette(pal)
        frames.append(im)
    buf = io.BytesIO()
    frames[0].save(buf, "GIF", save_all=True, append_images=frames[1:], duration=100, loop=0, comment=b"Test GIF comment")
    base = buf.getvalue()
    # Pillow не умеет писать comment в GIF — вставим вручную + XMP
    clean = strip_gif_blocks(base)
    (FIX / "clean.gif").write_bytes(clean)
    meta = gif_insert_after_header(clean, gif_comment("Test GIF comment") + gif_xmp_app(XMP_PACKET))
    (FIX / "photo.gif").write_bytes(meta)


def strip_gif_blocks(data: bytes) -> bytes:
    """Убирает из GIF comment/XMP-блоки (чтобы получить эталонный чистый файл)."""
    out = bytearray(data[:13])
    packed = data[10]
    pos = 13
    if packed & 0x80:
        gct = 3 * (1 << ((packed & 0x07) + 1))
        out += data[13:13 + gct]
        pos = 13 + gct
    n = len(data)
    while pos < n:
        b = data[pos]
        if b == 0x3B:
            out += b"\x3b"
            break
        if b == 0x21:
            label = data[pos + 1]
            if label == 0xFE:
                p = pos + 2
                while data[p] != 0:
                    p += 1 + data[p]
                pos = p + 1
                continue
            if label == 0xFF and data[pos + 3:pos + 3 + 11] == b"XMP DataXMP":
                p = pos + 14
                idx = data.find(b"\x01\xff\xfe", p)
                if idx < 0:
                    raise RuntimeError("XMP-трейлер GIF не найден")
                pos = idx + 257
                continue
            # прочие расширения пропускаем как есть
            p = pos + 2
            if label == 0xF9:
                p = pos + 2 + 1 + data[pos + 2] + 1
            elif label == 0xFF:
                p = skip_gif_subblocks(data, pos + 2 + 1 + data[pos + 2])
            else:
                p = skip_gif_subblocks(data, pos + 2)
            out += data[pos:p]
            pos = p
            continue
        if b == 0x2C:
            img_packed = data[pos + 9]
            p = pos + 10
            if img_packed & 0x80:
                p += 3 * (1 << ((img_packed & 0x07) + 1))
            p += 1
            p = skip_gif_subblocks(data, p)
            out += data[pos:p]
            pos = p
            continue
        raise RuntimeError(f"Неожиданный байт в GIF: {b:#x} по смещению {pos}")
    return bytes(out)


def skip_gif_subblocks(data: bytes, pos: int) -> int:
    p = pos
    while data[p] != 0:
        p += 1 + data[p]
    return p + 1


# ---------------------------------------------------------------------------
# TIFF (собственный сборщик: полный контроль над IFD0/Exif/GPS/страницами)
# ---------------------------------------------------------------------------

def _enc(e: str, typ: int, value):
    """(type, count, bytes) для значения тега TIFF."""
    if typ == 2:  # ASCII
        b = value.encode("latin-1") + b"\x00"
        return typ, len(b), b
    if typ in (1, 7):  # BYTE / UNDEFINED
        b = bytes(value)
        return typ, len(b), b
    if typ == 3:  # SHORT
        vals = value if isinstance(value, (list, tuple)) else [value]
        return typ, len(vals), struct.pack(e + "H" * len(vals), *vals)
    if typ == 4:  # LONG
        vals = value if isinstance(value, (list, tuple)) else [value]
        return typ, len(vals), struct.pack(e + "I" * len(vals), *vals)
    if typ == 5:  # RATIONAL
        vals = value if isinstance(value, list) else [value]
        return typ, len(vals), b"".join(struct.pack(e + "II", a, b) for a, b in vals)
    raise ValueError(typ)


def append_ifd(out: bytearray, e: str, entries: list) -> int:
    """Дописывает IFD в конец out. entries: [(tag, (type,count,data))]. Возвращает смещение IFD."""
    entries = sorted(entries, key=lambda x: x[0])
    ifd_offset = len(out)
    n = len(entries)
    table_size = 2 + 12 * n + 4
    values_offset = ifd_offset + table_size
    table = bytearray(struct.pack(e + "H", n))
    values = bytearray()
    for tag, (typ, count, data) in entries:
        if len(data) <= 4:
            field = data + b"\x00" * (4 - len(data))
        else:
            if len(values) % 2:
                values += b"\x00"
            field = struct.pack(e + "I", values_offset + len(values))
            values += data
        table += struct.pack(e + "HHI", tag, typ, count) + field
    table += struct.pack(e + "I", 0)  # next IFD — заполним позже
    out += table + values
    return ifd_offset


def patch_u32(out: bytearray, e: str, pos: int, value: int) -> None:
    struct.pack_into(e + "I", out, pos, value)


def patch_ifd_entry(out: bytearray, e: str, ifd_offset: int, tag: int, value: int) -> None:
    n = struct.unpack_from(e + "H", out, ifd_offset)[0]
    for i in range(n):
        entry_pos = ifd_offset + 2 + 12 * i
        t = struct.unpack_from(e + "H", out, entry_pos)[0]
        if t == tag:
            struct.pack_into(e + "I", out, entry_pos + 8, value)
            return
    raise KeyError(f"Тег {tag} не найден в IFD по смещению {ifd_offset}")


def build_tiff(pages: list, le: bool = True) -> bytes:
    """Собирает TIFF.

    pages: список словарей:
      width, height, pixels (RGB bytes), tags {tag: (type, value)}, exif {tag: (type, value)},
      gps {tag: (type, value)}, icc (bytes|None), thumbnail (bytes|None — JPEG-миниатюра для IFD1)
    """
    e = "<" if le else ">"
    out = bytearray(b"II*\x00" if le else b"MM\x00*")
    out += struct.pack(e + "I", 0)  # ifd0 offset — заполним
    prev_ifd = None
    first_ifd = None
    for page in pages:
        w, h, pixels = page["width"], page["height"], page["pixels"]
        pixels_off = len(out)
        out += pixels
        if len(out) % 2:
            out += b"\x00"
        entries = [
            (256, _enc(e, 4, w)),
            (257, _enc(e, 4, h)),
            (258, _enc(e, 3, [8, 8, 8])),
            (259, _enc(e, 3, 1)),
            (262, _enc(e, 3, 2)),
            (273, _enc(e, 4, pixels_off)),
            (277, _enc(e, 3, 3)),
            (278, _enc(e, 4, h)),
            (279, _enc(e, 4, len(pixels))),
            (282, _enc(e, 5, (72, 1))),
            (283, _enc(e, 5, (72, 1))),
            (284, _enc(e, 3, 1)),
            (296, _enc(e, 3, 2)),
        ]
        for tag, (typ, val) in page.get("tags", {}).items():
            entries.append((tag, _enc(e, typ, val)))
        if page.get("exif"):
            entries.append((34665, _enc(e, 4, 0)))
        if page.get("gps"):
            entries.append((34853, _enc(e, 4, 0)))
        ifd_off = append_ifd(out, e, entries)
        if first_ifd is None:
            first_ifd = ifd_off
            patch_u32(out, e, 4, ifd_off)
        if prev_ifd is not None:
            # next предыдущего IFD → текущий
            prev_n = struct.unpack_from(e + "H", out, prev_ifd)[0]
            struct.pack_into(e + "I", out, prev_ifd + 2 + 12 * prev_n, ifd_off)
        prev_ifd = ifd_off

        if page.get("exif"):
            exif_entries = [(tag, _enc(e, typ, val)) for tag, (typ, val) in page["exif"].items()]
            exif_off = append_ifd(out, e, exif_entries)
            patch_ifd_entry(out, e, ifd_off, 34665, exif_off)
        if page.get("gps"):
            gps_entries = [(tag, _enc(e, typ, val)) for tag, (typ, val) in page["gps"].items()]
            gps_off = append_ifd(out, e, gps_entries)
            patch_ifd_entry(out, e, ifd_off, 34853, gps_off)
        if page.get("icc"):
            # ICC-тег должен быть в IFD0: допишем отдельный IFD нельзя — перестраиваем через entry
            pass
        if page.get("thumbnail"):
            thumb = page["thumbnail"]
            thumb_off = len(out)
            out += thumb
            if len(out) % 2:
                out += b"\x00"
            t_entries = [
                (254, _enc(e, 4, 1)),
                (256, _enc(e, 3, 16)),
                (257, _enc(e, 3, 16)),
                (259, _enc(e, 3, 6)),
                (262, _enc(e, 3, 6)),
                (513, _enc(e, 4, thumb_off)),
                (514, _enc(e, 4, len(thumb))),
            ]
            t_off = append_ifd(out, e, t_entries)
            prev_n = struct.unpack_from(e + "H", out, ifd_off)[0]
            struct.pack_into(e + "I", out, ifd_off + 2 + 12 * prev_n, t_off)
            prev_ifd = t_off
    # ICC-тег 34675 должен быть в IFD0 — вставим в конец IFD0 нельзя без перестройки,
    # поэтому для ICC используем отдельную ветку: пишем тег в IFD0 сразу (см. build_tiff_icc).
    return bytes(out)


def build_tiff_with_icc(base_pages: list, icc: bytes) -> bytes:
    """TIFF с ICC-тегом 34675 в IFD0 (пересборка через копию IFD0)."""
    # Простой путь: собираем обычный TIFF, затем пересобираем IFD0 с добавленным тегом.
    # Чтобы не усложнять код, строим TIFF вручную заново с тегом ICC.
    e = "<"
    out = bytearray(b"II*\x00" + struct.pack("<I", 0))
    page = base_pages[0]
    w, h, pixels = page["width"], page["height"], page["pixels"]
    pixels_off = len(out)
    out += pixels
    if len(out) % 2:
        out += b"\x00"
    entries = [
        (256, _enc(e, 4, w)), (257, _enc(e, 4, h)), (258, _enc(e, 3, [8, 8, 8])),
        (259, _enc(e, 3, 1)), (262, _enc(e, 3, 2)), (273, _enc(e, 4, pixels_off)),
        (277, _enc(e, 3, 3)), (278, _enc(e, 4, h)), (279, _enc(e, 4, len(pixels))),
        (282, _enc(e, 5, (72, 1))), (283, _enc(e, 5, (72, 1))), (284, _enc(e, 3, 1)),
        (296, _enc(e, 3, 2)), (34675, _enc(e, 7, icc)),
    ]
    for tag, (typ, val) in page.get("tags", {}).items():
        entries.append((tag, _enc(e, typ, val)))
    if page.get("exif"):
        entries.append((34665, _enc(e, 4, 0)))
    if page.get("gps"):
        entries.append((34853, _enc(e, 4, 0)))
    ifd_off = append_ifd(out, e, entries)
    patch_u32(out, e, 4, ifd_off)
    if page.get("exif"):
        exif_off = append_ifd(out, e, [(t, _enc(e, typ, val)) for t, (typ, val) in page["exif"].items()])
        patch_ifd_entry(out, e, ifd_off, 34665, exif_off)
    if page.get("gps"):
        gps_off = append_ifd(out, e, [(t, _enc(e, typ, val)) for t, (typ, val) in page["gps"].items()])
        patch_ifd_entry(out, e, ifd_off, 34853, gps_off)
    return bytes(out)


def make_tiff() -> None:
    w, h = 64, 48
    pixels = gradient(w, h, seed=4)
    meta_tags = {
        270: (2, "Test description"),
        271: (2, "TestCam"),
        272: (2, "TC-100"),
        305: (2, "TestSoft 1.0"),
        306: (2, TEST_DATE),
        315: (2, "Test Author"),
        33432: (2, "(c) Test Author"),
    }
    exif = {
        36867: (2, TEST_DATE),
        37510: (7, b"ASCII\x00\x00\x00Test comment"),
        42033: (2, "SN-123456"),
        42036: (2, "TestLens 50mm"),
        33434: (5, (1, 100)),
        33437: (5, (28, 10)),
        34855: (3, 200),
        37386: (5, (50, 1)),
    }
    gps = {
        1: (2, "N"),
        2: (5, [(55, 1), (45, 1), (2088, 100)]),
        3: (2, "E"),
        4: (5, [(37, 1), (37, 1), (228, 100)]),
        5: (1, [0]),
        6: (5, (150, 1)),
        29: (2, "2024:05:01"),
    }
    icc = icc_bytes()

    # photo.tif: IFD0 + Exif + GPS + ICC
    page = {"width": w, "height": h, "pixels": pixels, "tags": meta_tags, "exif": exif, "gps": gps}
    (FIX / "photo.tif").write_bytes(build_tiff_with_icc([page], icc))

    # bigendian.tif: тот же набор в big-endian
    page_be = {"width": w, "height": h, "pixels": pixels, "tags": meta_tags}
    (FIX / "bigendian.tif").write_bytes(build_tiff([page_be], le=False))

    # icc_only.tif: только ICC
    page_icc = {"width": w, "height": h, "pixels": pixels}
    (FIX / "icc_only.tif").write_bytes(build_tiff_with_icc([page_icc], icc))

    # multi.tif: 2 страницы
    p1 = {"width": w, "height": h, "pixels": gradient(w, h, seed=4), "tags": meta_tags}
    p2 = {"width": 32, "height": 24, "pixels": gradient(32, 24, seed=9)}
    (FIX / "multi.tif").write_bytes(build_tiff([p1, p2]))

    # thumb.tif: страница + IFD1-превью (JPEG с EXIF внутри)
    thumb = tiny_jpeg()
    p_thumb = {"width": w, "height": h, "pixels": pixels, "tags": meta_tags, "thumbnail": thumb}
    (FIX / "thumb.tif").write_bytes(build_tiff([p_thumb]))

    # clean.tif: без метаданных
    p_clean = {"width": w, "height": h, "pixels": pixels}
    (FIX / "clean.tif").write_bytes(build_tiff([p_clean]))


# ---------------------------------------------------------------------------
# PDF (pypdf)
# ---------------------------------------------------------------------------

def make_pdf() -> None:
    w = PdfWriter()
    w.add_blank_page(width=200, height=200)
    w.add_blank_page(width=200, height=200)
    w.add_metadata({
        "/Author": "Test Author",
        "/Creator": "TestCreator 1.0",
        "/Producer": "TestProducer 2.0",
        "/Title": "Test Title",
        "/Subject": "Test Subject",
        "/Keywords": "alpha, beta",
        "/CustomKey": "Custom PDF value",
    })
    xmp_bytes = XMP_PACKET.encode("utf-8")
    stream = DecodedStreamObject()
    stream.set_data(xmp_bytes)
    stream[NameObject("/Type")] = NameObject("/Metadata")
    stream[NameObject("/Subtype")] = NameObject("/XML")
    ref = w._add_object(stream)
    w._root_object[NameObject("/Metadata")] = ref
    # Метаданные страницы (XMP на странице)
    stream2 = DecodedStreamObject()
    stream2.set_data(xmp_bytes)
    stream2[NameObject("/Type")] = NameObject("/Metadata")
    stream2[NameObject("/Subtype")] = NameObject("/XML")
    ref2 = w._add_object(stream2)
    w.pages[1][NameObject("/Metadata")] = ref2
    buf = io.BytesIO()
    w.write(buf)
    (FIX / "doc.pdf").write_bytes(buf.getvalue())

    # encrypted.pdf: под паролем
    w2 = PdfWriter()
    w2.add_blank_page(width=100, height=100)
    w2.add_metadata({"/Author": "Secret Author"})
    w2.encrypt("secret")
    buf = io.BytesIO()
    w2.write(buf)
    (FIX / "encrypted.pdf").write_bytes(buf.getvalue())

    # broken.pdf: заголовок PDF без структуры
    (FIX / "broken.pdf").write_bytes(b"%PDF-1.4\n<< /Author (Broken) >>\nnot a real pdf body\n")


# ---------------------------------------------------------------------------
# OOXML
# ---------------------------------------------------------------------------

CORE_XML = (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
    '<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" '
    'xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" '
    'xmlns:dcmitype="http://purl.org/dc/dcmitype/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">'
    '<dc:title>Test Title</dc:title><dc:subject>Test Subject</dc:subject>'
    '<dc:creator>Test Author</dc:creator><cp:keywords>alpha, beta</cp:keywords>'
    '<dc:description>Test Description</dc:description><cp:lastModifiedBy>Test Editor</cp:lastModifiedBy>'
    '<cp:revision>3</cp:revision>'
    '<dcterms:created xsi:type="dcterms:W3CDTF">2024-05-01T10:00:00Z</dcterms:created>'
    '<dcterms:modified xsi:type="dcterms:W3CDTF">2024-05-02T11:30:00Z</dcterms:modified>'
    '<cp:category>TestCategory</cp:category></cp:coreProperties>'
)
APP_XML = (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
    '<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties" '
    'xmlns:vt="http://schemas.openxmlformats.org/officeDocument/2006/docPropsVTypes">'
    '<Application>TestOffice</Application><Company>Test Company</Company><Manager>Test Manager</Manager>'
    '<HyperlinkBase>https://example.invalid/</HyperlinkBase><Template>TestTemplate.dotx</Template>'
    '<Pages>1</Pages></Properties>'
)
CUSTOM_XML = (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
    '<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/custom-properties" '
    'xmlns:vt="http://schemas.openxmlformats.org/officeDocument/2006/docPropsVTypes">'
    '<property fmtid="{D5CDD505-2E9C-101B-9397-08002B2CF9AE}" pid="2" name="Project"><vt:lpwstr>Test Project</vt:lpwstr></property>'
    '<property fmtid="{D5CDD505-2E9C-101B-9397-08002B2CF9AE}" pid="3" name="Client"><vt:lpwstr>Test Client</vt:lpwstr></property>'
    '</Properties>'
)
RELS_REL_TYPES = (
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="{main}"/>'
    '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>'
    '<Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/extended-properties" Target="docProps/app.xml"/>'
    '<Relationship Id="rId4" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/custom-properties" Target="docProps/custom.xml"/>'
)
W_NS = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"'

DOCX_DOCUMENT = (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
    f'<w:document {W_NS}><w:body><w:p><w:r><w:t>Hello CleanMeta</w:t></w:r></w:p>'
    '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/></w:sectPr></w:body></w:document>'
)
DOCX_DOCUMENT_TRACKED = (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
    f'<w:document {W_NS}><w:body><w:p>'
    '<w:r><w:t>Hello </w:t></w:r>'
    '<w:ins w:id="1" w:author="Test Author" w:date="2024-05-01T10:00:00Z">'
    '<w:r><w:t>inserted</w:t></w:r></w:ins>'
    '<w:del w:id="2" w:author="Test Author" w:date="2024-05-01T10:05:00Z" w:initials="TA">'
    '<w:r><w:delText>deleted</w:delText></w:r></w:del>'
    '</w:p></w:body></w:document>'
)
DOCX_COMMENTS = (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
    f'<w:comments {W_NS}><w:comment w:id="0" w:author="Test Author" w:date="2024-05-01T10:00:00Z" w:initials="TA">'
    '<w:p><w:r><w:t>Comment text</w:t></w:r></w:p></w:comment></w:comments>'
)
XLSX_WORKBOOK = (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
    '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" '
    'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">'
    '<sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets></workbook>'
)
XLSX_SHEET = (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
    '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
    '<sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Hello CleanMeta</t></is></c></row></sheetData></worksheet>'
)
XLSX_COMMENTS = (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
    '<comments xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
    '<authors><author>Test Author</author></authors>'
    '<commentList><comment ref="A1" authorId="0"><text><t>Test note</t></text></comment></commentList></comments>'
)
PPTX_PRESENTATION = (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
    '<p:presentation xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" '
    'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" '
    'xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">'
    '<p:sldIdLst><p:sldId id="256" r:id="rId2"/></p:sldIdLst><p:sldSz cx="9144000" cy="6858000"/></p:presentation>'
)
PPTX_SLIDE = (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
    '<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" '
    'xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">'
    '<p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/></p:spTree></p:cSld></p:sld>'
)
PPTX_COMMENT_AUTHORS = (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
    '<p:cmAuthorLst xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">'
    '<p:cmAuthor id="0" name="Test Author" initials="TA" lastIdx="1" clrIdx="0"/></p:cmAuthorLst>'
)
PPTX_COMMENT = (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
    '<p:cmLst xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">'
    '<p:cm authorId="0" dt="2024-05-01T10:00:00.000" idx="1"><p:pos x="100" y="100"/>'
    '<p:text>Test comment</p:text></p:cm></p:cmLst>'
)
CT_HEAD = (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
    '<Default Extension="xml" ContentType="application/xml"/>'
)
CT_TAIL_COMMON = (
    '<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>'
    '<Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/>'
    '<Override PartName="/docProps/custom.xml" ContentType="application/vnd.openxmlformats-officedocument.custom-properties+xml"/>'
    '</Types>'
)


def write_zip(path: Path, entries: list, comment: bytes = b"", add_extra: bool = False,
              date=(2024, 5, 1, 12, 30, 0)) -> None:
    """entries: [(name, bytes|str, ('stored'|'deflate')?)]."""
    import zipfile
    with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED) as z:
        z.comment = comment
        for item in entries:
            name, data = item[0], item[1]
            stored = len(item) > 2 and item[2] == "stored"
            if isinstance(data, str):
                data = data.encode("utf-8")
            zi = zipfile.ZipInfo(name, date_time=date)
            zi.compress_type = zipfile.ZIP_STORED if stored else zipfile.ZIP_DEFLATED
            if add_extra:
                zi.comment = b"entry comment"
                zi.extra = struct.pack("<HHBI", 0x5455, 5, 3, 1700000000)
            zi.external_attr = 0o600 << 16
            z.writestr(zi, data)


def make_ooxml() -> None:
    common = [("docProps/core.xml", CORE_XML), ("docProps/app.xml", APP_XML), ("docProps/custom.xml", CUSTOM_XML)]

    # doc.docx
    ct = CT_HEAD + (
        '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>'
        '<Override PartName="/word/comments.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.comments+xml"/>'
        + CT_TAIL_COMMON
    )
    rels = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
        + RELS_REL_TYPES.format(main="word/document.xml") + '</Relationships>'
    )
    write_zip(FIX / "doc.docx", [
        ("[Content_Types].xml", ct), ("_rels/.rels", rels),
        ("word/document.xml", DOCX_DOCUMENT), ("word/comments.xml", DOCX_COMMENTS),
    ] + common, comment=b"Test archive comment", add_extra=True)

    # doc_tracked.docx: правки с автором прямо в document.xml
    ct2 = CT_HEAD + (
        '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>'
        + CT_TAIL_COMMON
    )
    write_zip(FIX / "doc_tracked.docx", [
        ("[Content_Types].xml", ct2), ("_rels/.rels", rels),
        ("word/document.xml", DOCX_DOCUMENT_TRACKED),
    ] + common)

    # book.xlsx
    ct_x = CT_HEAD + (
        '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>'
        '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>'
        '<Override PartName="/xl/comments1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.comments+xml"/>'
        + CT_TAIL_COMMON
    )
    rels_x = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
        + RELS_REL_TYPES.format(main="xl/workbook.xml") + '</Relationships>'
    )
    write_zip(FIX / "book.xlsx", [
        ("[Content_Types].xml", ct_x), ("_rels/.rels", rels_x),
        ("xl/workbook.xml", XLSX_WORKBOOK), ("xl/worksheets/sheet1.xml", XLSX_SHEET),
        ("xl/comments1.xml", XLSX_COMMENTS),
    ] + common, comment=b"Test archive comment", add_extra=True)

    # slides.pptx
    ct_p = CT_HEAD + (
        '<Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>'
        '<Override PartName="/ppt/slides/slide1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>'
        '<Override PartName="/ppt/commentAuthors.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.commentAuthors+xml"/>'
        '<Override PartName="/ppt/comments/comment1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.comments+xml"/>'
        + CT_TAIL_COMMON
    )
    rels_p = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
        + RELS_REL_TYPES.format(main="ppt/presentation.xml") + '</Relationships>'
    )
    write_zip(FIX / "slides.pptx", [
        ("[Content_Types].xml", ct_p), ("_rels/.rels", rels_p),
        ("ppt/presentation.xml", PPTX_PRESENTATION), ("ppt/slides/slide1.xml", PPTX_SLIDE),
        ("ppt/commentAuthors.xml", PPTX_COMMENT_AUTHORS), ("ppt/comments/comment1.xml", PPTX_COMMENT),
    ] + common, comment=b"Test archive comment", add_extra=True)


# ---------------------------------------------------------------------------
# ODF
# ---------------------------------------------------------------------------

def make_odf() -> None:
    content = (
        '<?xml version="1.0" encoding="UTF-8"?>\n'
        '<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" '
        'xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" office:version="1.2">'
        '<office:body><office:text><text:p>Hello CleanMeta</text:p></office:text></office:body>'
        '</office:document-content>'
    )
    meta = (
        '<?xml version="1.0" encoding="UTF-8"?>\n'
        '<office:document-meta xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" '
        'xmlns:meta="urn:oasis:names:tc:opendocument:xmlns:meta:1.0" '
        'xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:xlink="http://www.w3.org/1999/xlink" '
        'xmlns:ooo="http://openoffice.org/2004/office" office:version="1.2">'
        '<office:meta><meta:generator>TestOffice/1.0</meta:generator>'
        '<meta:initial-creator>Test Author</meta:initial-creator>'
        '<dc:creator>Test Editor</dc:creator>'
        '<meta:creation-date>2024-05-01T10:00:00</meta:creation-date>'
        '<dc:date>2024-05-02T11:30:00</dc:date>'
        '<meta:editing-cycles>4</meta:editing-cycles>'
        '<meta:editing-duration>PT1H2M3S</meta:editing-duration>'
        '<dc:title>Test ODT Title</dc:title><dc:description>Test ODT description</dc:description>'
        '<dc:subject>Test ODT subject</dc:subject><meta:keyword>alpha</meta:keyword>'
        '<meta:keyword>beta</meta:keyword>'
        '<meta:user-defined meta:name="Project">Test Project</meta:user-defined>'
        '</office:meta></office:document-meta>'
    )
    styles = (
        '<?xml version="1.0" encoding="UTF-8"?>\n'
        '<office:document-styles xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" '
        'xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0" office:version="1.2">'
        '<office:styles/></office:document-styles>'
    )
    settings = (
        '<?xml version="1.0" encoding="UTF-8"?>\n'
        '<office:document-settings xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" '
        'xmlns:config="urn:oasis:names:tc:opendocument:xmlns:config:1.0" office:version="1.2">'
        '<office:settings/></office:document-settings>'
    )
    manifest = (
        '<?xml version="1.0" encoding="UTF-8"?>\n'
        '<manifest:manifest xmlns:manifest="urn:oasis:names:tc:opendocument:xmlns:manifest:1.0" manifest:version="1.2">'
        '<manifest:file-entry manifest:full-path="/" manifest:version="1.2" manifest:media-type="application/vnd.oasis.opendocument.text"/>'
        '<manifest:file-entry manifest:full-path="content.xml" manifest:media-type="text/xml"/>'
        '<manifest:file-entry manifest:full-path="styles.xml" manifest:media-type="text/xml"/>'
        '<manifest:file-entry manifest:full-path="meta.xml" manifest:media-type="text/xml"/>'
        '<manifest:file-entry manifest:full-path="settings.xml" manifest:media-type="text/xml"/>'
        '<manifest:file-entry manifest:full-path="Thumbnails/thumbnail.png" manifest:media-type="image/png"/>'
        '</manifest:manifest>'
    )
    write_zip(FIX / "doc.odt", [
        ("mimetype", "application/vnd.oasis.opendocument.text", "stored"),
        ("content.xml", content), ("styles.xml", styles), ("meta.xml", meta), ("settings.xml", settings),
        ("Thumbnails/thumbnail.png", icon_png(32)),
        ("META-INF/manifest.xml", manifest),
    ], comment=b"Test archive comment", add_extra=True)


# ---------------------------------------------------------------------------
# SVG, ZIP
# ---------------------------------------------------------------------------

def make_svg() -> None:
    svg = (
        '<?xml version="1.0" encoding="UTF-8"?>\n'
        '<!-- Test comment: drawn by Test Author -->\n'
        '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" '
        'xmlns:inkscape="http://www.inkscape.org/namespaces/inkscape" '
        'xmlns:sodipodi="http://sodipodi.sourceforge.net/DTD/sodipodi-0.dtd" '
        'xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" '
        'xmlns:dc="http://purl.org/dc/elements/1.1/" '
        'xmlns:cc="http://creativecommons.org/ns#" '
        'width="64" height="48" viewBox="0 0 64 48" '
        'inkscape:version="1.2.2 (test)" sodipodi:docname="icon.svg">\n'
        '  <sodipodi:namedview id="namedview1" pagecolor="#ffffff" bordercolor="#666666" '
        'inkscape:zoom="2.5" inkscape:cx="32" inkscape:cy="24"/>\n'
        '  <metadata id="metadata1">\n'
        '    <rdf:RDF><cc:Work rdf:about=""><dc:format>image/svg+xml</dc:format>'
        '<dc:type rdf:resource="http://purl.org/dc/dcmitype/StillImage"/>'
        '<dc:title>SVG Test Title</dc:title>'
        '<dc:creator>Test Author (SVG)</dc:creator>'
        '<dc:description>SVG test description</dc:description>'
        '<dc:rights>(c) Test Author (SVG)</dc:rights>'
        '<dc:date>2024-05-01</dc:date></cc:Work></rdf:RDF>\n'
        '  </metadata>\n'
        '  <title>Accessible title (should stay)</title>\n'
        '  <g id="layer1" inkscape:label="Layer 1">\n'
        '    <rect x="0" y="0" width="64" height="48" fill="#224466"/>\n'
        '    <circle cx="32" cy="24" r="10" fill="#66ccaa"/>\n'
        '  </g>\n'
        '  <text x="4" y="44" font-size="6" fill="#ffffff">CleanMeta</text>\n'
        '</svg>\n'
    )
    (FIX / "icon.svg").write_text(svg, encoding="utf-8")

    clean = (
        '<?xml version="1.0" encoding="UTF-8"?>\n'
        '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="48" viewBox="0 0 64 48">\n'
        '  <title>Accessible title (should stay)</title>\n'
        '  <rect x="0" y="0" width="64" height="48" fill="#224466"/>\n'
        '  <circle cx="32" cy="24" r="10" fill="#66ccaa"/>\n'
        '  <text x="4" y="44" font-size="6" fill="#ffffff">CleanMeta</text>\n'
        '</svg>\n'
    )
    (FIX / "clean.svg").write_text(clean, encoding="utf-8")


def make_zip() -> None:
    write_zip(FIX / "archive.zip", [
        ("hello.txt", b"Hello CleanMeta\n"),
        ("docs/readme.md", b"# Test archive\n\nSynthetic content.\n" * 3),
        ("data/numbers.bin", bytes(range(256))),
    ], comment=b"Test archive comment", add_extra=True)


# ---------------------------------------------------------------------------
# Аудио (ffmpeg + mutagen)
# ---------------------------------------------------------------------------

def ffmpeg(args: list[str]) -> None:
    cmd = [FFMPEG, "-y", "-loglevel", "error"] + args
    res = subprocess.run(cmd, capture_output=True, text=True)
    if res.returncode != 0:
        raise RuntimeError("ffmpeg: " + (res.stderr or res.stdout).strip()[-800:])


def strip_trailing_id3v1(path: Path) -> None:
    data = path.read_bytes()
    if len(data) >= 128 and data[-128:-125] == b"TAG":
        path.write_bytes(data[:-128])


def make_audio() -> None:
    png_bytes = icon_png(16)

    # --- MP3 ---
    base_mp3 = FIX / "base_tmp.mp3"
    ffmpeg(["-f", "lavfi", "-i", "sine=frequency=440:duration=0.6", "-c:a", "libmp3lame", "-b:a", "64k",
            "-map_metadata", "-1", "-write_id3v1", "0", str(base_mp3)])
    try:
        ID3(str(base_mp3)).delete()
    except Exception:
        pass
    strip_trailing_id3v1(base_mp3)
    data = base_mp3.read_bytes()
    # clean.mp3 — без тегов
    (FIX / "clean.mp3").write_bytes(data)
    # tags.mp3: ID3v2.3 + ID3v1 + APEv2
    tags_path = FIX / "tags.mp3"
    tags_path.write_bytes(data)
    tag = ID3()
    tag.add(TIT2(encoding=3, text="Test Song"))
    tag.add(TPE1(encoding=3, text="Test Author"))
    tag.add(TALB(encoding=3, text="Test Album"))
    tag.add(TDRC(encoding=3, text="2024"))
    tag.add(TCON(encoding=3, text="Test Genre"))
    tag.add(COMM(encoding=3, lang="eng", desc="", text="Test comment"))
    tag.add(TSSE(encoding=3, text="TestEncoder 1.0"))
    tag.add(TXXX(encoding=3, desc="CustomTag", text="custom value"))
    tag.add(APIC(encoding=3, mime="image/png", type=3, desc="Cover", data=png_bytes))
    tag.save(str(tags_path), v2_version=3, v1=2)
    ape = APEv2()
    ape["Title"] = "APE Title"
    ape["Artist"] = "Test Author APE"
    ape["Album"] = "APE Album"
    ape.save(str(tags_path))
    base_mp3.unlink()

    # --- FLAC ---
    base_flac = FIX / "base_tmp.flac"
    ffmpeg(["-f", "lavfi", "-i", "sine=frequency=440:duration=0.6", "-c:a", "flac", "-map_metadata", "-1", str(base_flac)])
    (FIX / "clean.flac").write_bytes(base_flac.read_bytes())
    tags_flac = FIX / "tags.flac"
    tags_flac.write_bytes(base_flac.read_bytes())
    fl = FLAC(str(tags_flac))
    fl["title"] = "Test Song"
    fl["artist"] = "Test Author"
    fl["album"] = "Test Album"
    fl["date"] = "2024"
    fl["comment"] = "Test comment"
    fl["encoder"] = "TestEncoder 1.0"
    pic = Picture()
    pic.type = 3
    pic.mime = "image/png"
    pic.desc = "Cover"
    pic.width = 16
    pic.height = 16
    pic.depth = 24
    pic.data = png_bytes
    fl.add_picture(pic)
    fl.save()
    base_flac.unlink()
    # APPLICATION-блок: вставляем вручную после STREAMINFO (fLaC + 4 + 34 байта)
    raw = bytearray(tags_flac.read_bytes())
    app_block = bytes([0x02]) + len(b"TEST\x01\x02\x03\x04").to_bytes(3, "big") + b"TEST\x01\x02\x03\x04"
    raw[42:42] = app_block
    tags_flac.write_bytes(bytes(raw))

    # --- OGG Vorbis ---
    ffmpeg(["-f", "lavfi", "-i", "sine=frequency=440:duration=0.6", "-c:a", "libvorbis", "-q:a", "1",
            "-map_metadata", "-1", str(FIX / "clean.ogg")])
    ffmpeg(["-f", "lavfi", "-i", "sine=frequency=440:duration=0.6", "-c:a", "libvorbis", "-q:a", "1",
            "-metadata", "title=Test Song", "-metadata", "artist=Test Author", "-metadata", "album=Test Album",
            "-metadata", "comment=Test comment", "-metadata", "date=2024", str(FIX / "tags.ogg")])
    try:
        og = OggVorbis(str(FIX / "tags.ogg"))
        pic2 = Picture()
        pic2.type = 3
        pic2.mime = "image/png"
        pic2.desc = "Cover"
        pic2.width = 16
        pic2.height = 16
        pic2.depth = 24
        pic2.data = png_bytes
        og["metadata_block_picture"] = [base64.b64encode(pic2.write()).decode("ascii")]
        og.save()
    except Exception as exc:  # pragma: no cover
        print("  (обложка в OGG не добавлена:", exc, ")")

    # --- OGG Opus ---
    ffmpeg(["-f", "lavfi", "-i", "sine=frequency=440:duration=0.6", "-c:a", "libopus", "-b:a", "32k",
            "-map_metadata", "-1", str(FIX / "clean.opus")])
    ffmpeg(["-f", "lavfi", "-i", "sine=frequency=440:duration=0.6", "-c:a", "libopus", "-b:a", "32k",
            "-metadata", "title=Test Opus", "-metadata", "artist=Test Author", "-metadata", "comment=Test comment",
            str(FIX / "tags.opus")])

    # --- WAV ---
    ffmpeg(["-f", "lavfi", "-i", "sine=frequency=440:duration=0.5", "-c:a", "pcm_s16le", "-map_metadata", "-1",
            str(FIX / "clean.wav")])
    tags_wav = FIX / "tags.wav"
    ffmpeg(["-f", "lavfi", "-i", "sine=frequency=440:duration=0.5", "-c:a", "pcm_s16le",
            "-metadata", "title=Test WAV", "-metadata", "artist=Test Author", "-metadata", "comment=Test comment",
            "-metadata", "date=2024", "-metadata", "genre=Test", str(tags_wav)])
    try:
        wv = WAVE(str(tags_wav))
        if wv.tags is None:
            wv.add_tags()
        wv.tags.add(TIT2(encoding=3, text="Test WAV ID3"))
        wv.tags.add(TPE1(encoding=3, text="Test Author ID3"))
        wv.save()
    except Exception as exc:  # pragma: no cover
        print("  (ID3 в WAV не добавлен:", exc, ")")
    # bext-чанк вручную в конец RIFF
    raw = bytearray(tags_wav.read_bytes())
    desc = b"Test BWF description".ljust(256, b"\x00")
    orig = b"Test Author".ljust(32, b"\x00")
    ref = b"REF-123456".ljust(32, b"\x00")
    date = b"2024-05-01".ljust(10, b"\x00")
    time = b"12:30:00".ljust(8, b"\x00")
    timeref = struct.pack("<Q", 0)
    version = struct.pack("<H", 1)
    umid = bytes(range(64))
    loud = struct.pack("<hHhHh", 0, 0, 0, 0, 0)
    reserved = bytes(180)
    history = b"A=PCM,F=48000,W=16,M=mono,T=TestRecorder\r\n"
    bext = desc + orig + ref + date + time + timeref + version + umid + loud + reserved + history
    chunk = b"bext" + struct.pack("<I", len(bext)) + bext
    raw += chunk
    struct.pack_into("<I", raw, 4, len(raw) - 8)
    tags_wav.write_bytes(bytes(raw))

    # --- AIFF ---
    ffmpeg(["-f", "lavfi", "-i", "sine=frequency=440:duration=0.5", "-c:a", "pcm_s16be", "-f", "aiff",
            "-map_metadata", "-1", str(FIX / "clean.aiff")])
    tags_aiff = FIX / "tags.aiff"
    ffmpeg(["-f", "lavfi", "-i", "sine=frequency=440:duration=0.5", "-c:a", "pcm_s16be", "-f", "aiff",
            "-metadata", "title=Test AIFF", "-metadata", "artist=Test Author", str(tags_aiff)])
    try:
        ai = AIFF(str(tags_aiff))
        if ai.tags is None:
            ai.add_tags()
        ai.tags.add(TIT2(encoding=3, text="Test AIFF ID3"))
        ai.tags.add(TPE1(encoding=3, text="Test Author ID3"))
        ai.save()
    except Exception as exc:  # pragma: no cover
        print("  (ID3 в AIFF не добавлен:", exc, ")")
    raw = bytearray(tags_aiff.read_bytes())
    for cid, body in [
        (b"NAME", b"Test AIFF name"),
        (b"AUTH", b"Test Author"),
        (b"(c) ", b"(c) Test Author"),
        (b"ANNO", b"Test annotation"),
        (b"COMT", struct.pack(">H", 1) + struct.pack(">IHH", 0, 0, len(b"Test COMT comment")) + b"Test COMT comment"),
    ]:
        padding = b"\x00" if len(body) % 2 else b""
        raw += cid + struct.pack(">I", len(body)) + body + padding
    struct.pack_into(">I", raw, 4, len(raw) - 8)
    tags_aiff.write_bytes(bytes(raw))


# ---------------------------------------------------------------------------
# Видео и M4A (ffmpeg)
# ---------------------------------------------------------------------------

def make_video() -> None:
    video_src = ["-f", "lavfi", "-i", "testsrc=size=64x48:rate=10:duration=0.6"]
    audio_src = ["-f", "lavfi", "-i", "sine=frequency=440:duration=0.6"]
    meta = ["-metadata", "title=Test Video", "-metadata", "artist=Test Author",
            "-metadata", "comment=Test comment", "-metadata", "date=2024",
            "-metadata", "creation_time=2024-05-01T12:30:00Z"]

    # MP4 (moov перед mdat — проверка правки stco)
    ffmpeg(video_src + audio_src + ["-c:v", "mpeg4", "-qscale:v", "8", "-c:a", "aac", "-strict", "-2", "-b:a", "32k",
                                   "-movflags", "+faststart"] + meta + [str(FIX / "tags.mp4")])
    ffmpeg(video_src + audio_src + ["-c:v", "mpeg4", "-qscale:v", "8", "-c:a", "aac", "-strict", "-2", "-b:a", "32k",
                                   "-map_metadata", "-1", "-movflags", "+faststart", str(FIX / "clean.mp4")])

    # MOV
    ffmpeg(video_src + audio_src + ["-c:v", "mpeg4", "-qscale:v", "8", "-c:a", "aac", "-strict", "-2", "-b:a", "32k", "-f", "mov"]
           + meta + [str(FIX / "tags.mov")])

    # M4A (только аудио)
    ffmpeg(audio_src + ["-c:a", "aac", "-strict", "-2", "-b:a", "32k", "-f", "ipod"] + meta + [str(FIX / "tags.m4a")])
    ffmpeg(audio_src + ["-c:a", "aac", "-strict", "-2", "-b:a", "32k", "-f", "ipod", "-map_metadata", "-1", str(FIX / "clean.m4a")])

    # MKV
    ffmpeg(video_src + audio_src + ["-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
                                   "-c:a", "aac", "-strict", "-2", "-b:a", "32k", "-f", "matroska"] + meta + [str(FIX / "tags.mkv")])
    ffmpeg(video_src + audio_src + ["-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
                                   "-c:a", "aac", "-strict", "-2", "-b:a", "32k", "-f", "matroska", "-map_metadata", "-1",
                                   str(FIX / "clean.mkv")])

    # WebM
    ffmpeg(video_src + audio_src + ["-c:v", "libvpx", "-b:v", "80k", "-c:a", "libopus", "-strict", "-2",
                                   "-b:a", "24k", "-f", "webm"] + meta + [str(FIX / "tags.webm")])
    ffmpeg(video_src + audio_src + ["-c:v", "libvpx", "-b:v", "80k", "-c:a", "libopus", "-strict", "-2",
                                   "-b:a", "24k", "-f", "webm", "-map_metadata", "-1", str(FIX / "clean.webm")])


# ---------------------------------------------------------------------------
# Generic, неподдерживаемые, текст
# ---------------------------------------------------------------------------

def id3v2_simple() -> bytes:
    def frame(fid: bytes, text: str) -> bytes:
        data = b"\x00" + text.encode("latin-1")
        return fid + struct.pack(">I", len(data)) + b"\x00\x00" + data
    frames = frame(b"TIT2", "Tag Title") + frame(b"TPE1", "Test Author") + frame(b"TALB", "Tag Album")
    size = len(frames)
    sync = bytes([(size >> 21) & 0x7F, (size >> 14) & 0x7F, (size >> 7) & 0x7F, size & 0x7F])
    return b"ID3\x03\x00\x00" + sync + frames


def id3v1_simple() -> bytes:
    def pad(s: str, n: int) -> bytes:
        return s.encode("latin-1")[:n].ljust(n, b"\x00")
    return (b"TAG" + pad("V1 Title", 30) + pad("Test Author V1", 30) + pad("V1 Album", 30) + pad("2024", 4)
            + pad("V1 comment", 30) + bytes([255]))


def make_generic_and_unsupported() -> None:
    rnd = random.Random(1234)

    # unknown.bin: случайные байты + XMP + EXIF + ID3v2 + ID3v1
    buf = bytearray(rnd.randbytes(4096))
    xmp = XMP_PACKET.encode("utf-8")
    buf[512:512 + len(xmp)] = xmp
    exif = exif_bytes()
    buf[1500:1500 + len(exif)] = exif
    v1 = id3v1_simple()
    buf += v1
    # Ведущий ID3v2 сюда не добавляем: файл с «ID3» в начале по сигнатуре
    # определяется как MP3. Эвристика для ID3v2 в начале проверяется
    # отдельным тестом generic-обработчика напрямую.
    (FIX / "unknown.bin").write_bytes(bytes(buf))

    # unknown_id3.bin: то же, но с ведущим ID3v2 — попадёт в MP3-обработчик
    buf_id3 = bytearray(id3v2_simple() + rnd.randbytes(1024))
    (FIX / "unknown_id3.bin").write_bytes(bytes(buf_id3))

    # unknown_clean.bin: без метаданных
    (FIX / "unknown_clean.bin").write_bytes(rnd.randbytes(2048))

    # garbage.bin: короткий мусор
    (FIX / "garbage.bin").write_bytes(rnd.randbytes(300))

    # empty.bin
    (FIX / "empty.bin").write_bytes(b"")

    # Честно неподдерживаемые
    (FIX / "fake.7z").write_bytes(b"7z\xbc\xaf\x27\x1c\x00\x04" + bytes(100))
    (FIX / "fake.rar").write_bytes(b"Rar!\x1a\x07\x00" + bytes(100))
    (FIX / "fake.heic").write_bytes(struct.pack(">I", 24) + b"ftypheic" + bytes(8) + struct.pack(">I", 200) + b"mdat" + bytes(200))
    (FIX / "fake.avif").write_bytes(struct.pack(">I", 24) + b"ftypavif" + bytes(8) + struct.pack(">I", 200) + b"mdat" + bytes(200))
    (FIX / "fake.wma").write_bytes(bytes([0x30, 0x26, 0xB2, 0x75, 0x8E, 0x66, 0xCF, 0x11]) + bytes(200))
    (FIX / "fake.psd").write_bytes(b"8BPS\x00\x01" + bytes(200))
    exe = bytearray(256)
    exe[0:2] = b"MZ"
    struct.pack_into("<I", exe, 0x3C, 128)
    exe[128:132] = b"PE\x00\x00"
    (FIX / "fake.exe").write_bytes(bytes(exe))
    iso = bytearray(0x8006 + 32)
    iso[0x8001:0x8006] = b"CD001"
    (FIX / "fake.iso").write_bytes(bytes(iso))
    (FIX / "fake.ole.doc").write_bytes(bytes([0xD0, 0xCF, 0x11, 0xE0, 0xA1, 0xB1, 0x1A, 0xE1]) + bytes(500))

    # Текстовые файлы
    (FIX / "notes.txt").write_text("Заметка для теста.\nAuthor: Test Author\n", encoding="utf-8")
    (FIX / "data.json").write_text('{"name": "test", "value": 1}\n', encoding="utf-8")
    (FIX / "page.html").write_text(
        "<!DOCTYPE html><html><head><title>Test</title></head><body><svg width='10' height='10'>"
        "<rect width='10' height='10'/></svg><p>Hello</p></body></html>\n", encoding="utf-8")


# ---------------------------------------------------------------------------
# main
# ---------------------------------------------------------------------------

def main() -> None:
    FIX.mkdir(parents=True, exist_ok=True)
    # Чистим только свои файлы (не удаляем чужие)
    steps = [
        ("JPEG", make_jpeg), ("PNG", make_png), ("WebP", make_webp), ("GIF", make_gif),
        ("TIFF", make_tiff), ("PDF", make_pdf), ("OOXML", make_ooxml), ("ODF", make_odf),
        ("SVG", make_svg), ("ZIP", make_zip), ("Аудио", make_audio), ("Видео", make_video),
        ("Generic/неподдерживаемые", make_generic_and_unsupported),
    ]
    for title, fn in steps:
        print(f"— {title} ...")
        fn()
    files = sorted(p for p in FIX.iterdir() if p.is_file())
    total = sum(p.stat().st_size for p in files)
    print("\nГотово. Файлов:", len(files), " суммарно:", f"{total / 1024:.1f} КБ")
    for p in files:
        print(f"  {p.name:<24} {p.stat().st_size:>8} байт")
    if total > 2 * 1024 * 1024:
        sys.exit("ОШИБКА: фикстуры превышают 2 МБ")


if __name__ == "__main__":
    main()
