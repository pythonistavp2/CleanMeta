# CleanMeta Web — техническое задание (v1.0.0)

> **Исторический документ.** Это исходное ТЗ, по которому делался проект. Часть решений в ходе работы изменилась (PDF и ZIP/OOXML/ODF обрабатываются собственным кодом ядра, добавлены WMA/APE/WavPack, XMP читается в двух формах и т. д.). Актуальное состояние — в [README.md](../README.md) и [FORMATS.md](FORMATS.md).

## 1. Цель

Статический сайт **CleanMeta** для GitHub Pages: пользователь перетаскивает файл(ы) в окно браузера, видит, какие метаданные в них есть, и **скачивает очищенные копии**. Всё выполняется **локально в браузере** (JS/WASM, без бэкенда): файлы никуда не загружаются, нет аналитики, нет внешних запросов.

Репозиторий GitHub: `pythonistavp2/CleanMeta`, ветка `main`, GitHub Pages из корня → **https://pythonistavp2.github.io/CleanMeta/**

Локальная папка проекта: `cleanmeta-web/` (этот файл — `docs/TZ.md`).

## 2. Технологии и ограничения

- Без сборщика и без npm-зависимостей на рантайме: статические файлы, ES-модули (`<script type="module">`). Node 26 есть только для тестов (`node --test`).
- Сторонние библиотеки — **только вендоренные** в `vendor/` (файлы лежат в репозитории, без CDN): `jszip.min.js` (ZIP/OOXML/ODF) и `pdf-lib.min.js` (PDF). Рядом с ними — их лицензии. Всё остальное (JPEG/PNG/WebP/GIF/TIFF, MP3, FLAC, OGG, MP4/MOV, WAV, AIFF, MKV/WebM, SVG, generic) — свой код на чистом JS.
- Никаких сетевых запросов со страницы (шрифты системные, иконки — SVG/эмодзи, без CDN, без аналитики, без cookie).
- Все пути относительные (сайт открывается из подпапки `/CleanMeta/`). Добавить пустой `.nojekyll`.
- Совместимость: актуальные Chrome/Edge/Firefox/Safari (десктоп) + мобильные (drag&drop не обязателен на мобильных, но выбор файлов работает).
- Русский интерфейс, тёмная тема.

## 3. Структура репозитория

```text
cleanmeta-web/
├─ index.html                 # единственная страница (лендинг + приложение)
├─ .nojekyll
├─ assets/
│  ├─ css/style.css
│  └─ js/app.js               # UI-логика (импортирует ../src/index.js)
├─ src/                       # ядро (чистые ES-модули, без DOM)
│  ├─ index.js                # публичный API (см. §4)
│  ├─ detect.js               # определение формата по сигнатуре
│  ├─ util/                   # байтовые хелперы: чтение/запись u16/u32/u64, CRC32, hex, поиск подстрок, xml-хелперы
│  └─ formats/                # по модулю на семейство
│     ├─ jpeg.js  png.js  webp.js  gif.js  tiff.js
│     ├─ pdf.js   ooxml.js odf.js  svg.js  zip.js
│     ├─ mp3.js   flac.js  ogg.js  mp4.js  wav.js  aiff.js  mkv.js
│     └─ generic.js
├─ vendor/  jszip.min.js + LICENSE.jszip.txt, pdf-lib.min.js + LICENSE.pdf-lib.txt
├─ tests/                     # node --test, *.test.mjs
├─ tools/                     # make_fixtures.py (синтетические фикстуры), check_artifacts.py (проверка целостности), serve.py/локальный сервер
├─ docs/ TZ.md, FORMATS.md
├─ README.md  LICENSE (MIT, © pythonistavp2, 2026)  CHANGELOG.md  SECURITY.md  .gitignore
```

## 4. Контракт ядра (`src/index.js`) — стабильный, UI пишется под него

Все функции синхронные; работают с `Uint8Array`.

- `listFormats()` → `Array<{ id, label, family, support: 'full'|'partial'|'none', ext: string[], note: string }>`
- `detectFormat(bytes, filename)` → `{ id, label, family, support, note }`
- `scanFile(bytes, filename)` → `Report`:
  `{ filename, size, formatId, formatLabel, family, support, fields: Field[], notes: string[], error: string|null }`
  где `Field = { kind, name, value, risk: 'high'|'medium'|'low', removable: true }` (например `{kind:'gps', name:'GPS-координаты', value:'55.7558, 37.6173', risk:'high'}`)
- `cleanFile(bytes, filename, options?)` → `{ bytes: Uint8Array|null, filename: string /* имя результата, напр. photo_clean.jpg */, status, message, reportBefore: Report, reportAfter: Report|null }`
  `status`: `'cleaned' | 'clean_noop' | 'partial' | 'unsupported' | 'skipped' | 'error'`.
  `options = { keepIcc: true, scrubUnknown: true }`. Оригинальные байты не мутируются (возвращается новый массив; для `clean_noop`/`unsupported` `bytes = null`).
- `SUPPORTED_EXT_HINT` не нужен; детект — по сигнатурам, расширение только подсказка для SVG/текстовых форматов.

Правила: `scanFile` ничего не меняет; `cleanFile` после очистки сам вызывает `scanFile` для `reportAfter`; при любой внутренней ошибке — `status:'error'`, `message` на русском, исключение не вылетает наружу (обёртка try/catch).

## 5. Обработчики форматов (все — «фулл», насколько возможно честно)

| Семейство | Форматы | Что удаляется | Сохранность |
| --- | --- | --- | --- |
| Изображения | jpg/jpeg, png, webp, gif | JPEG: APP1 (EXIF, XMP), APP13 (IPTC/Photoshop), COM; PNG: tEXt, iTXt, zTXt, eXIf, tIME; WebP: EXIF- и XMP-чанки (+ правка флагов VP8X и размера RIFF); GIF: comment extension (0xFE) и XMP-app extension | **Байтово, без перекодирования** (сжатые данные пикселей не трогаются). ICC сохраняется при `keepIcc:true` (JPEG APP2, PNG iCCP, WebP ICCP). Поля для отчёта: камера (Make/Model), дата съёмки, GPS (широта/долгота), ПО, автор/копирайт, описание, комментарий, XMP-поля, IPTC |
| TIFF | tif/tiff | EXIF-теги IFD0 (Make, Model, Software, Artist, Copyright, DateTime, ImageDescription), саб-IFD Exif и GPS целиком | Пересборка IFD-структуры: новые IFD пишутся в конец файла, header → IFD0, цепочка страниц сохраняется, StripOffsets/StripByteCounts указывают на исходные данные (пиксели не перекодируются). Обязательный тест: пиксели до/после совпадают (проверка через Python/Pillow) |
| PDF | pdf | /Info (Author, Creator, Producer, Title, Subject, Keywords, даты), XMP-поток /Metadata в каталоге, XMP-метаданные страниц | pdf-lib: число страниц и содержимое не меняются, файл открывается. Зашифрованный PDF (`isEncrypted`) → `status:'skipped'`, «PDF защищён паролем» (не сохранять повреждённый файл) |
| Office OpenXML | docx, xlsx, pptx, dotx, xltx, potx | docProps/core.xml (creator, lastModifiedBy, title, subject, keywords, description, category, revision, created/modified), docProps/app.xml (Company, Manager, HyperlinkBase, Template), docProps/custom.xml (удалить + чистка `_rels/.rels` и `[Content_Types].xml`), авторы комментариев и правок (`w:author` → `Author`, `xl/comments*.xml`, `ppt/commentAuthors.xml` — удалить часть), zip-комментарии/extra-поля, даты записей → 1980-01-01 | Остальные части — байт-в-байт; документ открывается (jszip round-trip; тест: `word/document.xml` идентичен) |
| OpenDocument | odt, ods, odp | meta.xml (generator, creator, initial-creator, creation-date, date, editing-cycles, editing-duration, keyword, title, description, subject), `Thumbnails/thumbnail.png`, zip-метаданные | `mimetype` первым и без сжатия |
| SVG | svg | `<metadata>`, XML-комментарии, атрибуты/пространства имён inkscape/sodipodi | XML валиден, элементы рисунка на месте |
| ZIP | zip | комментарии архива/записей, extra-поля, даты → 1980-01-01 | Содержимое записей байт-в-байт |
| Аудио | mp3, flac, ogg/oga/opus, m4a, wav, aiff | mp3: ID3v2 (все версии, с учётом unsynchronisation/footer), ID3v1, APEv2, Lyrics3; flac: VORBIS_COMMENT, PICTURE, APPLICATION; ogg/opus: VorbisComment (перепаковка страниц с пересчётом CRC и sequence numbers) или, если перепаковка рискованна, — безопасная замена vendor/комментариев с паддингом и статус `partial`; wav: чанки `id3 `, `ID3 `, `LIST`→`INFO`; aiff: чанк ID3 | Файл открывается и играет; тест: длительность/поток не изменились (ffprobe/mutagen) |
| MP4/MOV | mp4, m4v, mov, 3gp | `udta`, `meta`, `ilst`-теги, XMP `uuid`-боксы, `©xyz`; обнуление `mvhd` creation/modification time — по возможности | Свой атом-парсер: пересборка дерева боксов, при сдвиге `mdat` — правка `stco`/`co64`; тест: файл читается ffprobe, длительность та же |
| MKV/WebM | mkv, webm | Segment→Tags (0x1254C367) целиком; в Info — Title, MuxingApp, WritingApp, DateUTC нулями; пересчёт EBML-размеров | Поток не тронут; тест: ffprobe читает, структура валидна |
| **Любой другой файл** (эвристика) | любой неизвестный | Встроенные блоки: XMP-пакеты (`<?xpacket begin … <?xpacket end…`), EXIF-блок (`Exif\0\0` + TIFF-заголовок), ID3v2 в начале, ID3v1 в конце — **затираются на месте** (нули/пробелы; размер и смещения файла не меняются) | Размер файла не меняется; в отчёте честно: «метаданные не найдены» или «зачищено эвристически (N блоков)». При `scrubUnknown:false` — не трогать |
| Честно не поддерживается | 7z, rar, heic/heif, avif, wma, asf, psd, exe/dll, iso и пр. | Не изменяются | `status:'unsupported'`, понятное сообщение, эвристика НЕ применяется (риск повредить) |

Детект формата — по сигнатурам: JPEG `FF D8 FF`, PNG, GIF87a/89a, RIFF→WEBP/WAVE/AVI, TIFF `II*\0`/`MM\0*`, PDF `%PDF-`, ZIP `PK\x03\x04` (далее различать: `[Content_Types].xml` + `word/`/`xl/`/`ppt/` → OOXML; `mimetype` → ODF; иначе ZIP), MP3 (`ID3` или фрейм-синк `FF Ex`), FLAC `fLaC`, OGG `OggS` (внутри `OpusHead`/`\x01vorbis`), MP4 `ftyp` (бренды `isom/mp42/qt /M4A /3gp`), MKV/WebM `1A 45 DF A3` (DocType matroska/webm), AIFF `FORM…AIFF`, SVG — по тексту `<svg` в первых КБ, 7z `7z¼¯'`, RAR `Rar!`, HEIC/AVIF `ftypheic/ftypavif`, WMA/ASF `30 26 B2 75 8E 66 CF 11`, PSD `8BPS`, PE `MZ`.

Текстовые форматы (txt, md, json, csv, html и т.п.) — `support:'none'` («в текстовых файлах метаданных нет»), не ломать их эвристикой.

## 6. UI (`index.html` + `assets/`)

Тёмная тема (глубокий графит + акцент, например бирюзовый/зелёный), системные шрифты, аккуратные карточки, скругления, адаптив (мобильный ≤ 480px). Структура страницы:

1. **Шапка**: логотип/название CleanMeta, якорные ссылки «Возможности», «Форматы», «Вопросы», ссылка на GitHub-репозиторий.
2. **Hero**: заголовок «Очистите метаданные из любого файла — прямо в браузере», подзаголовок «Файлы не загружаются на сервер: всё происходит на вашем устройстве», бейдж «100% локально · без регистрации · бесплатно».
3. **Приложение (главный блок)**:
   - зона drag&drop + кнопки «Выбрать файлы» и «Выбрать папку»? (достаточно файлов; папка — опционально), поддержка вставки из буфера (Ctrl+V, опционально);
   - список файлов: имя (обрезать длинные), формат, размер, найдено полей, статус-бейдж; клик по строке — раскрывает детали: найденные поля (название — значение, цвет по риску: high — красный, medium — жёлтый, low — серый), заметки, сообщение об ошибке;
   - кнопки: «Проверить», «Очистить и скачать», «Очистить все», «Скачать всё ZIP» (JSZip), «Очистить список»; на каждой карточке — своя кнопка «Скачать»;
   - опции: «Сохранять цветовой профиль (ICC)» (вкл), «Зачищать метаданные в неизвестных форматах (эвристика)» (вкл);
   - прогресс обработки, пустое состояние («Перетащите файлы сюда»), итоговая сводка («Обработано N файлов, очищено M, пропущено K»).
   - Обработка в Web Worker (`assets/js/worker.js` или inline-blob), чтобы UI не подвисал на больших файлах; если Worker недоступен — fallback в основном потоке.
   - Имя результата: `имя_clean.ext`; при совпадении имён в списке — `_clean_2`, `_clean_3`…
4. **«Что мы удаляем»**: краткие карточки-примеры (GPS-координаты и камера в фото, автор и правки в DOCX/XLSX/PPTX, ФИО/организация в PDF, теги и обложки в MP3, название и создатель в MP4, «кто менял» в ODT, метаданные в SVG).
5. **«Поддерживаемые форматы»**: таблица/сетка из `listFormats()` (или статичная, синхронная с ядром): формат → что удаляется → поддержка (полная/частичная/не поддерживается).
6. **«Как это работает»** — 3 шага + текст про приватность (файлы не покидают устройство, нет сети, можно отключить интернет после загрузки страницы).
7. **FAQ** (5–7 вопросов: что такое метаданные; точно ли файлы не уходят на сервер; почему 7z/RAR/HEIC не поддерживаются; что с EXIF в HEIC; можно ли вернуть метаданные; работает ли офлайн; на чём сделано).
8. **Футер**: © 2026 pythonistavp2, лицензия MIT, ссылка на GitHub, «версия 1.0.0», Telegram-ссылка автора @tgsk56 (других ссылок не выдумывать).

SEO/мета: `<title>CleanMeta — удалить метаданные из фото и файлов онлайн</title>`, `description`, `og:title/description/url`, favicon (`assets/favicon.svg` — простая иконка «щит/метла + CM», нарисовать SVG вручную), `theme-color`, язык `ru`.

Доступность: семантические теги, alt/aria, фокус-стили, работа с клавиатуры (кнопки — `<button>`), контраст текста. Без внешних картинок (иконки — inline SVG/эмодзи).

## 7. Отчёт и тексты

- Все сообщения пользователю — на русском, без технического жаргона. Ошибки вида «Файл повреждён или это не JPEG» — понятные.
- В отчёте поле `value` показывается как есть (файл — самого пользователя), но длинные значения обрезать до ~120 символов с «…».
- В UI — подпись: «Обработка идёт только на вашем устройстве. Мы не отправляем файлы в сеть».

## 8. Тесты и проверка

- `node --test tests/` — unit-тесты ядра. Фикстуры генерируются скриптом `tools/make_fixtures.py` (Python 3.14: Pillow, pypdf, mutagen, ffmpeg в PATH) в `tests/fixtures/` — **только синтетические данные** (автор «Test Author», нейтральные координаты, короткие тексты). Фикстуры можно закоммитить (они маленькие) либо генерировать заново — решить в README.
- Проверки: скан находит поля; после очистки повторный скан → 0 полей; содержимое сохранено (JPEG: байты сжатых данных идентичны; PNG: IDAT идентичны; PDF: число страниц/текст; OOXML: остальные части идентичны; MP4/MKV: читается ffprobe, длительность та же; MP3/FLAC: длительность та же); битые/пустые файлы → `error` без исключений; неизвестный формат с XMP → эвристика зачищает; 7z/RAR-сигнатура → `unsupported`; имена `_clean`, `_clean_2`.
- `tools/check_artifacts.py`: прогоняет собранные `cleanFile`-результаты через Pillow/pypdf/mutagen/ffprobe (если переданы файлы) — для сквозной проверки; описать в README.
- Цель: ≥ 50 node-тестов, все зелёные.

## 9. Документация

- `README.md` (RU): описание, скриншот-заглушка не нужна, таблица форматов, как открыть локально (`python -m http.server`), как прогнать тесты, структура, ограничения, лицензия, ссылка на сайт https://pythonistavp2.github.io/CleanMeta/ .
- `docs/FORMATS.md`: по каждому формату — что удаляется, что остаётся, почему.
- `SECURITY.md`, `CHANGELOG.md` (1.0.0 — первый релиз), `LICENSE` (MIT).

## 10. Критерии приёмки

1. Сайт открывается по `http://localhost` и с GitHub Pages, работает drag&drop и выбор файлов, очистка и скачивание.
2. Все заявленные форматы: находят, удаляют, сохраняют содержимое.
3. Неизвестный формат — эвристика + честный отчёт; 7z/RAR/HEIC — честный отказ.
4. Нет сетевых запросов при работе (проверить: в коде нет fetch/XHR/CDN, кроме ничего), нет трекеров.
5. Тесты зелёные; README/FORMATS заполнены; секретов и ПДн нет.
