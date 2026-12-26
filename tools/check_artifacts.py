#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Сквозная проверка целостности очищенных файлов независимыми инструментами.

Читает `manifest.json` из каталога с результатами `tools/run_clean.mjs`
(по умолчанию `tests/.tmp/out`) и для каждого файла со статусом `cleaned`
выполняет проверки внешними инструментами и Python-модулями:
Pillow, pypdf, mutagen, ffprobe/ffmpeg, zipfile, xml.etree.ElementTree.

Проверки НЕ используют JS-код ядра (`src/`) — только независимые средства.

Запуск (из корня проекта или откуда угодно):
    python tools/check_artifacts.py
    python tools/check_artifacts.py --dir tests/.tmp/out_noicc
    python tools/check_artifacts.py --all

Код возврата: 0 — FAIL нет, 1 — есть FAIL (или не найден manifest.json).
Отсутствие Pillow/pypdf/mutagen/ffprobe/ffmpeg не роняет скрипт: такие
проверки помечаются SKIP.
"""
from __future__ import annotations

import argparse
import json
import shutil
import subprocess
import sys
import xml.etree.ElementTree as ET
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
FIXTURES = ROOT / 'tests' / 'fixtures'
DEFAULT_DIRS = ('tests/.tmp/out',)
ALL_DIRS = ('tests/.tmp/out', 'tests/.tmp/out_noicc')

DURATION_TOL = 0.05          # допуск сравнения длительности, с
ZIP_EPOCH = (1980, 1, 1, 0, 0, 0)
FORBIDDEN_AUTHORS = ('Test Author', 'Test Editor', 'Test Company', 'Test Manager')

# --- необязательные зависимости -------------------------------------------------
try:
    from PIL import Image as _PILImage
except Exception:  # pragma: no cover - зависит от окружения
    _PILImage = None

try:
    from pypdf import PdfReader
except Exception:  # pragma: no cover
    PdfReader = None

try:
    from mutagen.mp3 import MP3 as _MP3
    from mutagen.flac import FLAC as _FLAC
    from mutagen.oggvorbis import OggVorbis as _OggVorbis
    from mutagen.oggopus import OggOpus as _OggOpus
    from mutagen.mp4 import MP4 as _MP4
    from mutagen.wave import WAVE as _WAVE
    from mutagen.aiff import AIFF as _AIFF

    MUTAGEN_CLASSES = {
        '.mp3': _MP3,
        '.flac': _FLAC,
        '.ogg': _OggVorbis,
        '.opus': _OggOpus,
        '.m4a': _MP4,
        '.wav': _WAVE,
        '.aiff': _AIFF,
        '.aif': _AIFF,
    }
except Exception:  # pragma: no cover
    MUTAGEN_CLASSES = {}

FFPROBE = shutil.which('ffprobe')
FFMPEG = shutil.which('ffmpeg')

# --- таблицы форматов -----------------------------------------------------------
IMAGE_EXTS = {'.jpg', '.jpeg', '.png', '.webp', '.gif', '.tif', '.tiff'}
OOXML_EXTS = {'.docx', '.xlsx', '.pptx'}
OOXML_KEY_PART = {
    '.docx': 'word/document.xml',
    '.xlsx': 'xl/workbook.xml',
    '.pptx': 'ppt/presentation.xml',
}
FFPROBE_EXTS = {'.mp4', '.mov', '.m4a', '.mkv', '.webm'}
# Технические поля format.tags контейнеров MP4/MOV/M4A — это не пользовательские метаданные.
ALLOWED_FORMAT_TAG_KEYS = {'major_brand', 'minor_version', 'compatible_brands'}

ALLOWED_INFO_KEYS = {
    '.jpg': {'jfif', 'jfif_version', 'jfif_unit', 'jfif_density', 'dpi', 'icc_profile'},
    '.jpeg': {'jfif', 'jfif_version', 'jfif_unit', 'jfif_density', 'dpi', 'icc_profile'},
    '.png': {'icc_profile', 'dpi'},
    # timestamp/duration Pillow добавляет сам при load() WebP (тайминги анимации, не метаданные)
    '.webp': {'loop', 'background', 'icc_profile', 'duration', 'timestamp', 'transparency'},
    '.gif': {'version', 'background', 'loop', 'duration', 'extension', 'transparency'},
    '.tif': {'compression', 'dpi', 'icc_profile'},
    '.tiff': {'compression', 'dpi', 'icc_profile'},
}
FORBIDDEN_INFO_KEYS = {'exif', 'xmp', 'comment', 'XML:com.adobe.xmp', 'photoshop', 'adobe', 'photoshop3'}

# EXIF/IPTC/XMP-теги TIFF (базовые геометрические теги вроде 256/257/273 остаются легитимно)
FORBIDDEN_TIFF_TAGS = {
    270,    # ImageDescription
    271,    # Make
    272,    # Model
    305,    # Software
    306,    # DateTime
    315,    # Artist
    700,    # XMP
    33432,  # Copyright
    33723,  # IPTC
    34377,  # Photoshop
    34665,  # ExifIFD
    34853,  # GPS IFD
    40965,  # Interoperability IFD
}
TIFF_ICC_TAG = 34675

FORBIDDEN_PNG_CHUNKS = {'tEXt', 'zTXt', 'iTXt', 'eXIf', 'tIME', 'dSIG'}
SVG_GRAPHIC_TAGS = {'path', 'rect', 'circle', 'line', 'polygon', 'polyline', 'ellipse'}


class SkipCheck(Exception):
    """Проверку выполнить невозможно (нет модуля/инструмента, формат не поддержан)."""

    def __init__(self, reason: str):
        super().__init__(reason)
        self.reason = reason


class Problems:
    """Копилка нарушений для одного файла."""

    def __init__(self) -> None:
        self.items: list[str] = []

    def check(self, cond: bool, msg: str) -> bool:
        if not cond:
            self.items.append(msg)
        return cond


def _configure_stdout() -> None:
    """UTF-8 в Windows-консоли, чтобы русский вывод не ломался."""
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding='utf-8', errors='replace')  # type: ignore[attr-defined]
        except Exception:
            pass


# ==============================================================================
# Изображения (Pillow + разбор контейнеров)
# ==============================================================================

def _frame_count(im) -> int:
    """Число кадров; у битого thumb.tif .n_frames падает — считаем 1 кадр."""
    try:
        return int(im.n_frames)
    except Exception:
        return 1


def _compare_frames(src_im, dst_im, p: Problems) -> None:
    n_src, n_dst = _frame_count(src_im), _frame_count(dst_im)
    p.check(n_dst == n_src, f'кадров: {n_dst}, ожидалось {n_src}')
    for i in range(min(n_src, n_dst)):
        src_im.seek(i)
        dst_im.seek(i)
        if src_im.size != dst_im.size or src_im.mode != dst_im.mode:
            p.check(False, f'кадр {i}: {dst_im.size}/{dst_im.mode} != {src_im.size}/{src_im.mode}')
            continue
        p.check(src_im.tobytes() == dst_im.tobytes(), f'кадр {i}: пиксели не совпадают с исходником')


def _jpeg_segments(data: bytes) -> list[tuple[int, bytes]]:
    if data[:2] != b'\xff\xd8':
        raise ValueError('нет маркера SOI (FFD8)')
    n = len(data)
    i = 2
    segs: list[tuple[int, bytes]] = []
    while i + 1 < n:
        if data[i] != 0xFF:
            raise ValueError(f'ожидался 0xFF по смещению {i}')
        while i < n and data[i] == 0xFF:
            i += 1
        if i >= n:
            break
        marker = data[i]
        i += 1
        if marker == 0xD9:  # EOI
            break
        if marker == 0x01 or 0xD0 <= marker <= 0xD7:  # RSTn/TEM — без длины
            continue
        if i + 2 > n:
            raise ValueError('обрыв сегмента')
        ln = int.from_bytes(data[i:i + 2], 'big')
        if ln < 2 or i + ln > n:
            raise ValueError(f'некорректная длина сегмента {ln}')
        segs.append((marker, data[i + 2:i + ln]))
        i += ln
        if marker == 0xDA:  # SOS — дальше энтропийные данные
            break
    return segs


def _check_jpeg_raw(data: bytes, expect_icc: bool, p: Problems) -> None:
    try:
        segs = _jpeg_segments(data)
    except ValueError as e:
        p.check(False, f'структура JPEG повреждена: {e}')
        return
    icc = 0
    for marker, payload in segs:
        if marker == 0xE1:
            p.check(False, 'остался сегмент APP1 (Exif/XMP)')
        elif marker == 0xED:
            p.check(False, 'остался сегмент APP13 (Photoshop/IPTC)')
        elif marker == 0xFE:
            p.check(False, 'остался COM-комментарий')
        elif marker == 0xE2:
            if payload.startswith(b'ICC_PROFILE\x00'):
                icc += 1
            else:
                p.check(False, 'остался APP2 неизвестного типа')
        elif 0xE0 <= marker <= 0xEF and marker != 0xE0:
            p.check(False, f'остался сегмент APP{marker - 0xE0}')
    p.check((icc > 0) == expect_icc,
            f'ICC-сегментов APP2: {icc}, ожидалось {"есть" if expect_icc else "нет"}')


def _png_chunks(data: bytes) -> list[tuple[str, bytes]]:
    if data[:8] != b'\x89PNG\r\n\x1a\n':
        raise ValueError('нет сигнатуры PNG')
    i = 8
    out: list[tuple[str, bytes]] = []
    while i + 8 <= len(data):
        ln = int.from_bytes(data[i:i + 4], 'big')
        typ = data[i + 4:i + 8].decode('latin1')
        if i + 12 + ln > len(data):
            raise ValueError(f'обрыв чанка {typ}')
        out.append((typ, data[i + 8:i + 8 + ln]))
        i += 12 + ln
    if not out or out[-1][0] != 'IEND':
        raise ValueError('нет завершающего чанка IEND')
    return out


def _check_png_raw(data: bytes, expect_icc: bool, p: Problems) -> None:
    try:
        chunks = _png_chunks(data)
    except ValueError as e:
        p.check(False, f'структура PNG повреждена: {e}')
        return
    types = [t for t, _ in chunks]
    bad = sorted(set(types) & FORBIDDEN_PNG_CHUNKS)
    p.check(not bad, f'остались метаданные-чанки PNG: {bad}')
    has_iccp = 'iCCP' in types
    p.check(has_iccp == expect_icc,
            f'чанк iCCP: {"есть" if has_iccp else "нет"}, ожидалось {"есть" if expect_icc else "нет"}')


def _webp_chunks(data: bytes) -> list[tuple[str, bytes]]:
    if data[:4] != b'RIFF' or data[8:12] != b'WEBP':
        raise ValueError('нет контейнера RIFF/WEBP')
    i = 12
    out: list[tuple[str, bytes]] = []
    while i + 8 <= len(data):
        typ = data[i:i + 4].decode('latin1')
        ln = int.from_bytes(data[i + 4:i + 8], 'little')
        if i + 8 + ln > len(data):
            raise ValueError(f'обрыв чанка {typ}')
        out.append((typ, data[i + 8:i + 8 + ln]))
        i += 8 + ln + (ln & 1)
    return out


def _check_webp_raw(data: bytes, expect_icc: bool, p: Problems) -> None:
    try:
        chunks = _webp_chunks(data)
    except ValueError as e:
        p.check(False, f'структура WebP повреждена: {e}')
        return
    types = [t for t, _ in chunks]
    for bad in ('EXIF', 'XMP '):
        p.check(bad not in types, f'остался чанк {bad.strip()}')
    has_iccp = 'ICCP' in types
    p.check(has_iccp == expect_icc,
            f'чанк ICCP: {"есть" if has_iccp else "нет"}, ожидалось {"есть" if expect_icc else "нет"}')
    for typ, payload in chunks:
        if typ == 'VP8X' and payload:
            flags = payload[0]
            p.check(bool(flags & 0x20) == expect_icc, f'VP8X: флаг ICC (0x20) = {bool(flags & 0x20)}, ожидался {expect_icc}')
            p.check(not (flags & 0x08), 'VP8X: флаг EXIF (0x08) не снят')
            p.check(not (flags & 0x04), 'VP8X: флаг XMP (0x04) не снят')


def _check_gif(src: Path, dst: Path, p: Problems, notes: list[str]) -> None:
    dst_bytes = dst.read_bytes()
    src_im = None
    try:
        src_im = _PILImage.open(src)
        src_im.load()
    except Exception as e:
        src_im = None
        notes.append(f'исходник Pillow не открывает ({type(e).__name__})')

    dst_im = _PILImage.open(dst)
    dst_im.load()
    p.check(_frame_count(dst_im) == 2, f'кадров: {_frame_count(dst_im)}, ожидалось 2')
    leftover = sorted(FORBIDDEN_INFO_KEYS & set(dst_im.info))
    p.check(not leftover, f'в info остались ключи метаданных: {leftover}')
    extra = sorted(set(dst_im.info) - ALLOWED_INFO_KEYS['.gif'])
    p.check(not extra, f'неожиданные ключи info: {extra}')

    for marker in (b'XMP DataXMP', b'Exif\x00\x00', b'Test Author'):
        p.check(marker not in dst_bytes, f'в GIF остался маркер {marker!r}')

    ref = FIXTURES / 'clean.gif'
    if ref.is_file():
        p.check(dst_bytes == ref.read_bytes(), 'результат не совпадает байт-в-байт с эталоном tests/fixtures/clean.gif')
        notes.append('байт-в-байт = clean.gif')
    else:
        notes.append('эталон clean.gif не найден — байтовое сравнение пропущено')

    if src_im is not None:
        p.check(dst_im.size == src_im.size, f'размер: {dst_im.size}, ожидался {src_im.size}')
        p.check(dst_im.mode == src_im.mode, f'режим: {dst_im.mode}, ожидался {src_im.mode}')
        p.check(dst_im.tobytes() == src_im.tobytes(), 'пиксели отличаются от исходника')

    notes.insert(0, f'GIF {dst_im.size[0]}×{dst_im.size[1]}, кадров {_frame_count(dst_im)}')


def check_image(entry, src: Path, dst: Path, keep_icc: bool, p: Problems, notes: list[str]) -> None:
    if _PILImage is None:
        raise SkipCheck('Pillow не установлен')
    ext = src.suffix.lower()
    if ext == '.gif':
        _check_gif(src, dst, p, notes)
        return

    is_tiff = ext in ('.tif', '.tiff')
    src_im = _PILImage.open(src)
    src_im.load()
    dst_im = _PILImage.open(dst)
    dst_im.load()

    p.check(dst_im.format == src_im.format, f'формат: {dst_im.format}, ожидался {src_im.format}')
    p.check(dst_im.size == src_im.size, f'размер: {dst_im.size}, ожидался {src_im.size}')
    p.check(dst_im.mode == src_im.mode, f'режим: {dst_im.mode}, ожидался {src_im.mode}')
    _compare_frames(src_im, dst_im, p)

    # info: никаких метаданных-ключей
    info = dst_im.info
    leftover = sorted(FORBIDDEN_INFO_KEYS & set(info))
    p.check(not leftover, f'в info остались ключи метаданных: {leftover}')
    extra = sorted(set(info) - ALLOWED_INFO_KEYS.get(ext, set()))
    p.check(not extra, f'неожиданные ключи info: {extra}')

    # EXIF
    if is_tiff:
        exif = dst_im.getexif()
        bad = sorted(set(exif.keys()) & FORBIDDEN_TIFF_TAGS)
        p.check(not bad, f'в TIFF остались метаданные-теги: {bad}')
        has_icc_tag = TIFF_ICC_TAG in exif
        expect_icc_tag = keep_icc and src_im.info.get('icc_profile') is not None
        p.check(has_icc_tag == expect_icc_tag,
                f'тег ICC (34675): {"есть" if has_icc_tag else "нет"}, ожидалось {"есть" if expect_icc_tag else "нет"}')
    else:
        exif = dst_im.getexif()
        p.check(len(exif) == 0, f'EXIF не пуст: теги {sorted(exif.keys())}')

    # ICC: сохраняется при keepIcc:true (если был в исходнике), удаляется при false
    src_icc = src_im.info.get('icc_profile')
    dst_icc = dst_im.info.get('icc_profile')
    if keep_icc:
        if src_icc is None:
            p.check(dst_icc is None, 'ICC появился, хотя в исходнике его не было')
        else:
            p.check(dst_icc == src_icc,
                    f'ICC не совпадает с исходником ({len(dst_icc) if dst_icc else 0} Б вместо {len(src_icc)} Б)')
    else:
        p.check(dst_icc is None, f'ICC остался при keepIcc:false ({len(dst_icc) if dst_icc else 0} Б)')
    expect_icc = keep_icc and src_icc is not None

    # сырой контейнер
    data = dst.read_bytes()
    if ext in ('.jpg', '.jpeg'):
        _check_jpeg_raw(data, expect_icc, p)
    elif ext == '.png':
        _check_png_raw(data, expect_icc, p)
    elif ext == '.webp':
        _check_webp_raw(data, expect_icc, p)
    elif is_tiff:
        pass  # тег 34675 проверен выше через getexif()
    for bad in (b'Test Author', b'TestCam', b'TestSoft'):
        p.check(bad not in data, f'в файле осталась строка {bad.decode()!r}')

    frames = _frame_count(dst_im)
    notes.insert(0, f'Pillow: {dst_im.format} {dst_im.size[0]}×{dst_im.size[1]} {dst_im.mode}'
                    + (f', кадров {frames}' if frames > 1 else '') + ', пиксели совпадают')
    notes.append('ICC сохранён и совпадает' if expect_icc else ('ICC удалён' if not keep_icc else 'ICC не было в исходнике'))


# ==============================================================================
# PDF (pypdf)
# ==============================================================================

def check_pdf(entry, src: Path, dst: Path, keep_icc: bool, p: Problems, notes: list[str]) -> None:
    if PdfReader is None:
        raise SkipCheck('pypdf не установлен')
    rd_src = PdfReader(str(src))
    rd_dst = PdfReader(str(dst))
    p.check(len(rd_dst.pages) == len(rd_src.pages),
            f'страниц: {len(rd_dst.pages)}, ожидалось {len(rd_src.pages)}')
    meta = rd_dst.metadata
    p.check(not meta, f'metadata не пуст: {dict(meta) if meta else None}')
    root = rd_dst.trailer.get('/Root')
    p.check(root is not None, 'нет /Root в трейлере')
    if root is not None:
        p.check('/Metadata' not in root, 'в /Root остался /Metadata')
    p.check('/Info' not in rd_dst.trailer, 'в трейлере остался /Info')

    for i, (ps, pd) in enumerate(zip(rd_src.pages, rd_dst.pages)):
        cs, cd = ps.get_contents(), pd.get_contents()
        ds = cs.get_data() if cs is not None else None
        dd = cd.get_data() if cd is not None else None
        p.check(ds == dd, f'страница {i}: поток содержимого отличается')
        p.check([float(x) for x in ps.mediabox] == [float(x) for x in pd.mediabox],
                f'страница {i}: MediaBox отличается')
        p.check(ps.extract_text() == pd.extract_text(), f'страница {i}: текст отличается')

    data = dst.read_bytes()
    for pat in (b'/Metadata', b'/Info', b'<?xpacket', b'<x:xmpmeta',
                b'Test Author', b'TestProducer', b'TestCreator'):
        p.check(pat not in data, f'в PDF осталось {pat!r}')

    notes.append(f'pypdf: страниц {len(rd_dst.pages)}, /Info и /Metadata удалены, страницы и потоки совпадают'
                 + (', текста на страницах нет' if not any(pg.extract_text() for pg in rd_dst.pages) else ''))


# ==============================================================================
# ZIP-контейнеры (OOXML, ODT, ZIP)
# ==============================================================================

def _check_zip_container(z: zipfile.ZipFile, p: Problems, label: str = '') -> None:
    p.check(z.comment == b'', f'{label}комментарий архива не пуст: {z.comment[:40]!r}')
    infos = z.infolist()
    bad_dates = [i.filename for i in infos if i.date_time != ZIP_EPOCH]
    p.check(not bad_dates, f'{label}даты записей не 1980-01-01: {bad_dates[:5]}')
    bad_extra = [i.filename for i in infos if i.extra]
    p.check(not bad_extra, f'{label}extra-поля записей не удалены: {bad_extra[:5]}')
    bad_comment = [i.filename for i in infos if i.comment]
    p.check(not bad_comment, f'{label}комментарии записей не удалены: {bad_comment[:5]}')
    p.check(z.testzip() is None, f'{label}повреждённая запись в ZIP')


W_NS = '{http://schemas.openxmlformats.org/wordprocessingml/2006/main}'
W_IGNORED_ATTRS = {W_NS + 'author', W_NS + 'date', W_NS + 'initials'}


def _xml_struct_equal(a: ET.Element, b: ET.Element, ignored: set[str] = W_IGNORED_ATTRS) -> bool:
    """Сравнение XML-деревьев с игнорированием атрибутов авторства/даты w:*."""
    if a.tag != b.tag:
        return False
    aa = {k: v for k, v in a.attrib.items() if k not in ignored}
    bb = {k: v for k, v in b.attrib.items() if k not in ignored}
    if aa != bb:
        return False
    if (a.text or '') != (b.text or ''):
        return False
    if (a.tail or '') != (b.tail or ''):
        return False
    if len(a) != len(b):
        return False
    return all(_xml_struct_equal(x, y, ignored) for x, y in zip(a, b))


def check_ooxml(entry, src: Path, dst: Path, keep_icc: bool, p: Problems, notes: list[str]) -> None:
    ext = src.suffix.lower()
    key_part = OOXML_KEY_PART[ext]
    with zipfile.ZipFile(src) as zs, zipfile.ZipFile(dst) as zo:
        src_names, dst_names = zs.namelist(), zo.namelist()
        _check_zip_container(zo, p)

        p.check('docProps/custom.xml' not in dst_names, 'docProps/custom.xml не удалён')
        missing = [n for n in src_names if n not in dst_names]
        unexpected_missing = [n for n in missing if n != 'docProps/custom.xml']
        p.check(not unexpected_missing, f'пропали части документа: {unexpected_missing}')
        extra = [n for n in dst_names if n not in src_names]
        p.check(not extra, f'появились лишние части: {extra}')

        for n in dst_names:
            data = zo.read(n)
            if n.endswith(('.xml', '.rels')):
                try:
                    ET.fromstring(data)
                except ET.ParseError as e:
                    p.check(False, f'{n}: XML не парсится: {e}')
            text = data.decode('utf-8', 'replace')
            for bad in FORBIDDEN_AUTHORS:
                p.check(bad not in text, f'{n}: осталась строка «{bad}»')

        p.check(key_part in dst_names, f'нет ключевой части {key_part}')
        if key_part in dst_names and key_part in src_names:
            a_bytes, b_bytes = zs.read(key_part), zo.read(key_part)
            if a_bytes == b_bytes:
                notes.append(f'{key_part} байт-в-байт')
            elif ext == '.docx':
                # doc_tracked: легитимно меняются только атрибуты w:author/w:date/w:initials
                try:
                    ta, tb = ET.fromstring(a_bytes), ET.fromstring(b_bytes)
                    p.check(_xml_struct_equal(ta, tb),
                            f'{key_part}: структура/текст отличаются от исходника '
                            '(допустимы только изменения w:author/w:date/w:initials)')
                    notes.append(f'{key_part}: изменены только w:author/w:date/w:initials')
                except ET.ParseError as e:
                    p.check(False, f'{key_part}: XML не парсится: {e}')
            else:
                p.check(False, f'{key_part} отличается от исходника')

        notes.insert(0, f'ZIP: {len(dst_names)} частей, даты 1980-01-01, extra/комментариев нет')


def check_odt(entry, src: Path, dst: Path, keep_icc: bool, p: Problems, notes: list[str]) -> None:
    with zipfile.ZipFile(src) as zs, zipfile.ZipFile(dst) as zo:
        infos = zo.infolist()
        p.check(bool(infos), 'ZIP пуст')
        if infos:
            first = infos[0]
            p.check(first.filename == 'mimetype', f'первая запись: {first.filename}, ожидалась mimetype')
            p.check(first.compress_type == zipfile.ZIP_STORED,
                    f'mimetype сжат (compress_type={first.compress_type}), нужен ZIP_STORED')
            if first.filename == 'mimetype':
                mt = zo.read('mimetype')
                p.check(mt == b'application/vnd.oasis.opendocument.text', f'mimetype: {mt!r}')

        _check_zip_container(zo, p)
        names = zo.namelist()
        p.check('Thumbnails/thumbnail.png' not in names, 'осталась миниатюра Thumbnails/thumbnail.png')

        for n in names:
            data = zo.read(n)
            if n.endswith('.xml'):
                try:
                    ET.fromstring(data)
                except ET.ParseError as e:
                    p.check(False, f'{n}: XML не парсится: {e}')
            text = data.decode('utf-8', 'replace')
            for bad in FORBIDDEN_AUTHORS:
                p.check(bad not in text, f'{n}: осталась строка «{bad}»')

        p.check('meta.xml' in names, 'нет meta.xml')
        if 'meta.xml' in names:
            try:
                meta_root = ET.fromstring(zo.read('meta.xml'))
                meta_text = ''.join(meta_root.itertext()).strip()
                p.check(meta_text == '', f'meta.xml не пуст: {meta_text[:80]!r}')
            except ET.ParseError as e:
                p.check(False, f'meta.xml не парсится: {e}')

        # содержимое документа не изменилось
        for n in ('mimetype', 'content.xml', 'styles.xml', 'settings.xml'):
            if n in names and n in zs.namelist():
                p.check(zo.read(n) == zs.read(n), f'{n} отличается от исходника')

        notes.append(f'ODT: mimetype — первая запись без сжатия; частей {len(names)}; '
                     'миниатюра удалена, meta.xml пуст, content/styles совпадают')


def check_zip(entry, src: Path, dst: Path, keep_icc: bool, p: Problems, notes: list[str]) -> None:
    with zipfile.ZipFile(src) as zs, zipfile.ZipFile(dst) as zo:
        _check_zip_container(zo, p)
        p.check(zo.namelist() == zs.namelist(),
                f'набор/порядок имён отличается: {zo.namelist()} != {zs.namelist()}')
        for n in zs.namelist():
            if n in zo.namelist():
                p.check(zo.read(n) == zs.read(n), f'{n}: содержимое не совпадает с исходником')
        notes.append(f'ZIP: {len(zo.namelist())} записей, содержимое байт-в-байт, даты 1980-01-01, комментариев нет')


# ==============================================================================
# Аудио (mutagen + разбор чанков)
# ==============================================================================

def _riff_chunks(data: bytes, form: bytes) -> list[tuple[str, int]]:
    if data[:4] != b'RIFF' or data[8:12] != form:
        raise ValueError(f'нет контейнера RIFF/{form.decode()}')
    i = 12
    out: list[tuple[str, int]] = []
    while i + 8 <= len(data):
        typ = data[i:i + 4].decode('latin1')
        ln = int.from_bytes(data[i + 4:i + 8], 'little')
        if i + 8 + ln > len(data):
            raise ValueError(f'обрыв чанка {typ}')
        out.append((typ, ln))
        i += 8 + ln + (ln & 1)
    return out


def _aiff_chunks(data: bytes) -> list[tuple[str, int]]:
    if data[:4] != b'FORM' or data[8:12] not in (b'AIFF', b'AIFC'):
        raise ValueError('нет контейнера FORM/AIFF')
    i = 12
    out: list[tuple[str, int]] = []
    while i + 8 <= len(data):
        typ = data[i:i + 4].decode('latin1')
        ln = int.from_bytes(data[i + 4:i + 8], 'big')
        if i + 8 + ln > len(data):
            raise ValueError(f'обрыв чанка {typ}')
        out.append((typ, ln))
        i += 8 + ln + (ln & 1)
    return out


def check_mutagen(src: Path, dst: Path, p: Problems, notes: list[str]) -> None:
    ext = src.suffix.lower()
    if not MUTAGEN_CLASSES:
        raise SkipCheck('mutagen не установлен')
    cls = MUTAGEN_CLASSES.get(ext)
    if cls is None:
        raise SkipCheck(f'mutagen: формат {ext} не поддержан')
    try:
        f_src = cls(str(src))
    except Exception as e:
        raise SkipCheck(f'mutagen не открывает исходник: {type(e).__name__}: {e}')
    try:
        f_dst = cls(str(dst))
    except Exception as e:
        p.check(False, f'mutagen не открывает результат: {type(e).__name__}: {e}')
        return

    ls = getattr(f_src.info, 'length', None)
    ld = getattr(f_dst.info, 'length', None)
    if ls is None or ld is None:
        p.check(False, f'mutagen не определил длительность (исходник {ls}, результат {ld})')
    else:
        p.check(abs(ld - ls) <= DURATION_TOL, f'длительность: {ld:.3f} с, у исходника {ls:.3f} с')
        notes.append(f'mutagen {cls.__name__}: {ld:.3f} с')

    tags = f_dst.tags
    if tags is not None and len(tags) > 0:
        p.check(False, f'остались теги: {list(tags.keys())[:8]}')
    else:
        notes.append('тегов нет')

    data = dst.read_bytes()
    if ext == '.mp3':
        p.check(not data.startswith(b'ID3'), 'остался ID3v2 в начале файла')
        p.check(b'APETAGEX' not in data, 'остался APEv2-тег')
        p.check(data[-128:-125] != b'TAG', 'остался ID3v1-тег (TAG в последних 128 байтах)')
    elif ext == '.flac':
        p.check(data[:4] == b'fLaC', 'нет сигнатуры fLaC')
        p.check(b'VORBIS_COMMENT' not in data, 'остался блок VORBIS_COMMENT')
    elif ext == '.wav':
        try:
            ids = [t for t, _ in _riff_chunks(data, b'WAVE')]
            bad = sorted(set(ids) - {'fmt ', 'data'})
            p.check(not bad, f'остались лишние RIFF-чанки WAV: {bad}')
        except ValueError as e:
            p.check(False, f'структура WAV повреждена: {e}')
    elif ext in ('.aiff', '.aif'):
        try:
            ids = [t for t, _ in _aiff_chunks(data)]
            bad = sorted(set(ids) - {'COMM', 'SSND'})
            p.check(not bad, f'остались лишние чанки AIFF: {bad}')
        except ValueError as e:
            p.check(False, f'структура AIFF повреждена: {e}')
    p.check(b'Test Author' not in data, 'осталась строка Test Author')


# ==============================================================================
# Видео/контейнеры (ffprobe + ffmpeg)
# ==============================================================================

def _ffprobe(path: Path) -> tuple[dict | None, str]:
    r = subprocess.run(
        [FFPROBE, '-v', 'error', '-show_entries',
         'format=duration:format_tags:stream=codec_type,codec_name,width,height',
         '-of', 'json', str(path)],
        capture_output=True,
    )
    if r.returncode != 0:
        return None, (r.stderr or b'').decode('utf-8', 'replace').strip()[:200]
    try:
        return json.loads(r.stdout.decode('utf-8', 'replace')), ''
    except json.JSONDecodeError as e:
        return None, f'невалидный JSON: {e}'


def _stream_sig(j: dict) -> list[tuple]:
    return [(s.get('codec_type'), s.get('codec_name'), s.get('width'), s.get('height'))
            for s in j.get('streams', [])]


def check_ffprobe_media(src: Path, dst: Path, p: Problems, notes: list[str]) -> None:
    if not FFPROBE or not FFMPEG:
        raise SkipCheck('ffprobe/ffmpeg не найдены в PATH')
    js, err = _ffprobe(src)
    if js is None:
        raise SkipCheck(f'ffprobe не читает исходник: {err}')
    jd, err = _ffprobe(dst)
    if jd is None:
        p.check(False, f'ffprobe не читает результат: {err}')
        return

    fs, fd = js.get('format', {}), jd.get('format', {})
    try:
        ds, dd = float(fs['duration']), float(fd['duration'])
        p.check(abs(ds - dd) <= DURATION_TOL, f'длительность ffprobe: {dd:.3f} с, у исходника {ds:.3f} с')
        notes.append(f'ffprobe: {dd:.3f} с')
    except (KeyError, TypeError, ValueError):
        p.check(False, f'ffprobe не вернул duration: {fs.get("duration")!r} / {fd.get("duration")!r}')

    ss, sd = _stream_sig(js), _stream_sig(jd)
    p.check(sd == ss, f'потоки отличаются: {sd} != {ss}')

    tags = fd.get('tags') or {}
    extra = sorted(set(tags) - ALLOWED_FORMAT_TAG_KEYS)
    p.check(not extra, f'остались пользовательские теги format.tags: {extra}')
    bad_vals = [k for k, v in tags.items() if 'Test' in str(v)]
    p.check(not bad_vals, f'в format.tags остались Test*-значения: {bad_vals}')
    notes.append('format.tags пуст' if not tags else f'format.tags: только технические поля {sorted(tags)}')

    r = subprocess.run([FFMPEG, '-v', 'error', '-i', str(dst), '-f', 'null', '-'], capture_output=True)
    stderr = (r.stderr or b'').decode('utf-8', 'replace').strip()
    p.check(r.returncode == 0, f'ffmpeg decode: код возврата {r.returncode}, stderr: {stderr[:200]}')
    p.check(not stderr, f'ffmpeg сообщил об ошибках декодирования: {stderr[:200]}')
    notes.append('ffmpeg декодирует без ошибок')
    p.check(b'Test Author' not in dst.read_bytes(), 'в файле осталась строка Test Author')


# ==============================================================================
# SVG
# ==============================================================================

def _local_name(tag: str) -> str:
    return tag.rsplit('}', 1)[-1]


def check_svg(entry, src: Path, dst: Path, keep_icc: bool, p: Problems, notes: list[str]) -> None:
    raw = dst.read_bytes().decode('utf-8', 'replace')
    try:
        root = ET.fromstring(raw)
    except ET.ParseError as e:
        p.check(False, f'SVG не парсится как XML: {e}')
        return
    p.check(_local_name(root.tag) == 'svg', f'корневой элемент: {root.tag}')
    for pat in ('<metadata', 'inkscape:', 'sodipodi:', '<!--'):
        p.check(pat not in raw, f'в SVG осталось {pat!r}')
    for bad in FORBIDDEN_AUTHORS:
        p.check(bad not in raw, f'в SVG осталась строка «{bad}»')

    try:
        src_root = ET.fromstring(src.read_bytes().decode('utf-8', 'replace'))
    except ET.ParseError as e:
        raise SkipCheck(f'исходный SVG не парсится: {e}')

    def count_graphics(r: ET.Element) -> int:
        return sum(1 for el in r.iter() if _local_name(el.tag) in SVG_GRAPHIC_TAGS)

    cs, cd = count_graphics(src_root), count_graphics(root)
    p.check(cd >= cs, f'графических элементов: {cd}, в исходнике {cs}')
    notes.append(f'SVG: XML валиден, элементов {cd} (в исходнике {cs}), '
                 'metadata/комментариев/inkscape/sodipodi нет')


# ==============================================================================
# Неизвестные бинарные файлы (scrubUnknown)
# ==============================================================================

def _synchsafe(raw: bytes) -> int:
    return ((raw[0] & 0x7F) << 21) | ((raw[1] & 0x7F) << 14) | ((raw[2] & 0x7F) << 7) | (raw[3] & 0x7F)


def check_generic(entry, src: Path, dst: Path, keep_icc: bool, p: Problems, notes: list[str]) -> None:
    a = src.read_bytes()
    b = dst.read_bytes()

    for marker in (b'<?xpacket', b'<x:xmpmeta', b'Exif\x00\x00', b'http://ns.adobe.com/xap/1.0/\x00'):
        p.check(marker not in b, f'остался маркер {marker!r}')
    p.check(not b.startswith(b'ID3'), 'остался ID3v2-заголовок в начале файла')
    p.check(b'APETAGEX' not in b, 'остался APEv2-тег')
    p.check(b[-128:-125] != b'TAG', 'остался ID3v1-тег (TAG в последних 128 байтах)')

    if len(b) == len(a):
        bad = [i for i in range(len(a)) if a[i] != b[i] and b[i] not in (0x00, 0x20)]
        p.check(not bad, f'изменены байты вне маскируемых областей (0x00/0x20): '
                         f'{len(bad)} шт., первый по смещению {bad[0] if bad else "-"}')
        scrubbed = sum(1 for i in range(len(a)) if a[i] != b[i])
        if a[-128:-125] == b'TAG':
            p.check(all(x == 0x20 for x in b[-128:]), 'ID3v1-блок (последние 128 байт) затёрт не пробелами')
        notes.append(f'размер сохранён ({len(b)} Б), затёрто байт: {scrubbed}')
    else:
        p.check(len(b) < len(a), f'результат больше исходника: {len(b)} > {len(a)}')
        if a[:3] == b'ID3' and len(a) >= 10:
            tag_size = 10 + _synchsafe(a[6:10])
            p.check(len(a) - len(b) == tag_size,
                    f'удалено {len(a) - len(b)} Б, но ID3v2-заголовок занимает {tag_size} Б')
            if len(a) - len(b) == tag_size:
                p.check(a[tag_size:] == b, 'данные после ID3v2-тега изменены')
            notes.append(f'удалён ID3v2 ({tag_size} Б), данные после тега байт-в-байт')
        else:
            p.check(False, f'размер изменился ({len(a)} → {len(b)}) без ID3v2 в исходнике')


# ==============================================================================
# Диспетчер
# ==============================================================================

def _media_handler(audio: bool, ffp: bool):
    def handler(entry, src: Path, dst: Path, keep_icc: bool, p: Problems, notes: list[str]) -> None:
        if audio:
            check_mutagen(src, dst, p, notes)
        if ffp:
            check_ffprobe_media(src, dst, p, notes)
    return handler


def pick_handler(ext: str):
    if ext in IMAGE_EXTS:
        return check_image
    if ext == '.pdf':
        return check_pdf
    if ext in OOXML_EXTS:
        return check_ooxml
    if ext == '.odt':
        return check_odt
    if ext == '.zip':
        return check_zip
    if ext == '.svg':
        return check_svg
    audio = ext in MUTAGEN_CLASSES
    ffp = ext in FFPROBE_EXTS
    if audio or ffp:
        return _media_handler(audio, ffp)
    return check_generic


def check_entry(entry: dict, out_dir: Path, fx_dir: Path, keep_icc: bool) -> tuple[str, str]:
    name = entry.get('file', '?')
    status = entry.get('status', '?')
    message = entry.get('message') or ''
    shown = entry.get('outFile') or name

    if status != 'cleaned':
        reason = f'{status}: {message}' if message else f'{status}'
        return 'SKIP', reason

    out_name = entry.get('outFile')
    if not out_name:
        return 'FAIL', 'статус cleaned, но в манифесте нет outFile'
    dst = out_dir / out_name
    if not dst.is_file():
        return 'FAIL', f'результат не найден: {out_name}'
    src = fx_dir / name
    if not src.is_file():
        return 'SKIP', f'исходник не найден: {name} (ожидался в {fx_dir})'

    handler = pick_handler(src.suffix.lower())
    p = Problems()
    notes: list[str] = []
    try:
        handler(entry, src, dst, keep_icc, p, notes)
    except SkipCheck as e:
        return 'SKIP', e.reason
    except Exception as e:  # неожиданная ошибка проверки — это FAIL, а не падение скрипта
        p.items.append(f'исключение проверки: {type(e).__name__}: {e}')

    if p.items:
        return 'FAIL', '; '.join(p.items)
    return 'PASS', '; '.join(notes) if notes else 'проверено'


def check_dir(out_dir: Path) -> dict[str, int]:
    counts = {'PASS': 0, 'FAIL': 0, 'SKIP': 0}
    try:
        rel = out_dir.resolve().relative_to(ROOT).as_posix()
    except Exception:
        rel = str(out_dir)
    mf = out_dir / 'manifest.json'
    if not mf.is_file():
        print(f'\n=== {rel} ===')
        print(f'FAIL  manifest.json — не найден в {out_dir}')
        counts['FAIL'] += 1
        return counts

    manifest = json.loads(mf.read_text(encoding='utf-8'))
    keep_icc = bool((manifest.get('options') or {}).get('keepIcc', True))
    fx_dir = ROOT / (manifest.get('fixturesDir') or 'tests/fixtures')
    label = manifest.get('label', '')

    print(f'\n=== {rel} ({label}; keepIcc={str(keep_icc).lower()}) ===')
    for entry in manifest.get('files', []):
        shown = entry.get('outFile') or entry.get('file', '?')
        status, detail = check_entry(entry, out_dir, fx_dir, keep_icc)
        counts[status] += 1
        print(f'{status:<4} {shown:<26} — {detail}')

    total = sum(counts.values())
    print(f'Итого [{rel}]: файлов {total} — PASS={counts["PASS"]}, FAIL={counts["FAIL"]}, SKIP={counts["SKIP"]}')
    return counts


def main(argv: list[str] | None = None) -> int:
    _configure_stdout()
    ap = argparse.ArgumentParser(
        description='Сквозная проверка очищенных файлов независимыми инструментами (читает manifest.json).',
    )
    ap.add_argument('--dir', action='append', metavar='DIR',
                    help='каталог с результатами и manifest.json (относительно корня проекта); '
                         'можно указывать несколько раз. По умолчанию: tests/.tmp/out')
    ap.add_argument('--all', action='store_true',
                    help='проверить оба каталога: tests/.tmp/out и tests/.tmp/out_noicc')
    args = ap.parse_args(argv)

    if args.dir:
        dirs = args.dir
    elif args.all:
        dirs = list(ALL_DIRS)
    else:
        dirs = list(DEFAULT_DIRS)

    total = {'PASS': 0, 'FAIL': 0, 'SKIP': 0}
    for d in dirs:
        p = Path(d)
        if not p.is_absolute():
            p = ROOT / p
        c = check_dir(p)
        for k in total:
            total[k] += c[k]

    if len(dirs) > 1:
        print(f'\nВсего: PASS={total["PASS"]}, FAIL={total["FAIL"]}, SKIP={total["SKIP"]}')
    return 1 if total['FAIL'] else 0


if __name__ == '__main__':
    sys.exit(main())
