/**
 * Разбор XMP-пакетов (RDF/XML) для отчёта `scan`.
 * Облегчённый разбор без DOM: атрибуты rdf:Description + простые свойства-элементы.
 * @module formats/xmp
 */

import { field, finalizeFields } from '../util/field.js';
import { decodeXmlEntities, xmlText, parseAttributes } from '../util/xml.js';

/** Известные свойства XMP: qname → [kind, русское название, риск]. */
const KNOWN = {
  'dc:creator': ['author', 'Автор (XMP)', 'high'],
  'dc:contributor': ['author', 'Соавторы (XMP)', 'high'],
  'dc:publisher': ['author', 'Издатель (XMP)', 'medium'],
  'dc:title': ['title', 'Заголовок (XMP)', 'medium'],
  'dc:description': ['description', 'Описание (XMP)', 'medium'],
  'dc:subject': ['keyword', 'Ключевые слова (XMP)', 'medium'],
  'dc:rights': ['copyright', 'Авторские права (XMP)', 'high'],
  'dc:language': ['other', 'Язык (XMP)', 'low'],
  'dc:type': ['other', 'Тип (XMP)', 'low'],
  'dc:format': ['other', 'Формат (XMP)', 'low'],
  'xmp:CreatorTool': ['software', 'Программа (XMP)', 'medium'],
  'xmp:CreateDate': ['date', 'Дата создания (XMP)', 'medium'],
  'xmp:ModifyDate': ['date', 'Дата изменения (XMP)', 'medium'],
  'xmp:MetadataDate': ['date', 'Дата изменения метаданных (XMP)', 'medium'],
  'xmp:Label': ['other', 'Метка (XMP)', 'low'],
  'xmp:Rating': ['other', 'Рейтинг (XMP)', 'low'],
  'xmp:Nickname': ['author', 'Никнейм (XMP)', 'high'],
  'xmp:BaseURL': ['other', 'Базовый URL (XMP)', 'low'],
  'photoshop:AuthorsPosition': ['author', 'Должность автора (XMP)', 'high'],
  'photoshop:AuthorsPosition2': ['author', 'Должность автора (XMP)', 'high'],
  'photoshop:Credit': ['author', 'Источник (Credit, XMP)', 'medium'],
  'photoshop:Source': ['other', 'Первоисточник (XMP)', 'medium'],
  'photoshop:Headline': ['title', 'Заголовок (XMP)', 'medium'],
  'photoshop:City': ['other', 'Город (XMP)', 'high'],
  'photoshop:State': ['other', 'Регион (XMP)', 'high'],
  'photoshop:Country': ['other', 'Страна (XMP)', 'high'],
  'photoshop:DateCreated': ['date', 'Дата создания (XMP)', 'medium'],
  'photoshop:Instructions': ['comment', 'Инструкции (XMP)', 'medium'],
  'photoshop:Category': ['other', 'Категория (XMP)', 'low'],
  'photoshop:SupplementalCategories': ['keyword', 'Доп. категории (XMP)', 'low'],
  'photoshop:CaptionWriter': ['author', 'Автор подписи (XMP)', 'high'],
  'photoshop:TransmissionReference': ['other', 'Номер задания (XMP)', 'low'],
  'photoshop:DocumentAncestors': ['other', 'Связанные документы (XMP)', 'medium'],
  'photoshop:TextLayers': ['other', 'Текстовые слои (XMP)', 'medium'],
  'tiff:Make': ['camera', 'Камера (XMP)', 'medium'],
  'tiff:Model': ['camera', 'Модель камеры (XMP)', 'medium'],
  'tiff:Software': ['software', 'Программа (XMP)', 'medium'],
  'tiff:ImageDescription': ['description', 'Описание (XMP)', 'medium'],
  'tiff:Artist': ['author', 'Автор (XMP)', 'high'],
  'tiff:Copyright': ['copyright', 'Авторские права (XMP)', 'high'],
  'tiff:DateTime': ['date', 'Дата (XMP)', 'medium'],
  'exif:DateTimeOriginal': ['date', 'Дата съёмки (XMP)', 'medium'],
  'exif:DateTimeDigitized': ['date', 'Дата оцифровки (XMP)', 'medium'],
  'exif:GPSLatitude': ['gps', 'GPS-широта (XMP)', 'high'],
  'exif:GPSLongitude': ['gps', 'GPS-долгота (XMP)', 'high'],
  'exif:GPSAltitude': ['gps', 'GPS-высота (XMP)', 'high'],
  'exif:CameraOwnerName': ['author', 'Владелец камеры (XMP)', 'high'],
  'exif:BodySerialNumber': ['serial', 'Серийный номер камеры (XMP)', 'high'],
  'exif:LensSerialNumber': ['serial', 'Серийный номер объектива (XMP)', 'high'],
  'exif:LensModel': ['camera', 'Объектив (XMP)', 'medium'],
  'exif:ExposureTime': ['camera', 'Выдержка (XMP)', 'low'],
  'exif:FNumber': ['camera', 'Диафрагма (XMP)', 'low'],
  'exif:ISOSpeedRatings': ['camera', 'ISO (XMP)', 'low'],
  'exif:FocalLength': ['camera', 'Фокусное расстояние (XMP)', 'low'],
  'exif:UserComment': ['comment', 'Комментарий (XMP)', 'medium'],
  'xmpRights:WebStatement': ['copyright', 'Ссылка на права (XMP)', 'low'],
  'xmpRights:UsageTerms': ['copyright', 'Условия использования (XMP)', 'medium'],
  'xmpRights:Marked': ['copyright', 'Защищено авторским правом (XMP)', 'low'],
  'xmpMM:DocumentID': ['other', 'ID документа (XMP)', 'high'],
  'xmpMM:InstanceID': ['other', 'ID экземпляра (XMP)', 'high'],
  'xmpMM:OriginalDocumentID': ['other', 'Исходный ID документа (XMP)', 'high'],
  'xmpMM:DerivedFrom': ['other', 'Источник документа (XMP)', 'high'],
  'xmpMM:History': ['other', 'История изменений (XMP)', 'high'],
  'pdf:Author': ['author', 'Автор (XMP)', 'high'],
  'pdf:Producer': ['software', 'Программа (XMP)', 'medium'],
  'pdf:Creator': ['software', 'Программа-создатель (XMP)', 'medium'],
  'pdf:Title': ['title', 'Заголовок (XMP)', 'medium'],
  'pdf:Subject': ['description', 'Тема (XMP)', 'medium'],
  'pdf:Keywords': ['keyword', 'Ключевые слова (XMP)', 'medium'],
  'Iptc4xmpCore:Location': ['other', 'Место (XMP)', 'high'],
  'Iptc4xmpExt:LocationShown': ['other', 'Место съёмки (XMP)', 'high'],
  'mwg-rs:Location': ['gps', 'Место (XMP)', 'high'],
  'xmpTPg:NPages': ['other', 'Число страниц (XMP)', 'low'],
};

/** Префиксы, которые не являются пользовательскими свойствами. */
const STRUCTURAL_PREFIXES = new Set(['rdf', 'x', 'xpacket', 'xmpmeta', 'xml', 'xmlns']);

/** Служебные/технические свойства, которые не показываем как «неизвестные». */
const SKIP_NAMES = new Set([
  'photoshop:ColorMode', 'photoshop:ICCProfile', 'photoshop:LegacyIPTCDigest',
  'photoshop:EmbeddedXMPDigest', 'photoshop:DisplayedLayers', 'photoshop:LayerCount',
  'photoshop:ImageSource', 'photoshop:RawFileName', 'photoshop:DocumentAncestors',
  'xmpTPg:MaxPageSize', 'xmpTPg:Fonts', 'xmpTPg:Colorants', 'xmpTPg:PlateNames',
  'xmp:MetadataDate', 'xmpMM:Ingredients', 'xmpMM:Pantry', 'xmpBJ:JobRef',
  'stEvt:action', 'stEvt:instanceID', 'stEvt:parameters', 'stEvt:when', 'stEvt:softwareAgent',
  'stRef:documentID', 'stRef:instanceID', 'stRef:versionID', 'stRef:filePath',
]);

/** Префиксы, для которых показываем неизвестные свойства как «XMP: ...». */
const GENERIC_PREFIXES = new Set([
  'dc', 'xmp', 'xmpDM', 'xmpRights', 'xmpMM', 'photoshop', 'exif', 'exifEX', 'tiff', 'pdf',
  'Iptc4xmpCore', 'Iptc4xmpExt', 'mwg-rs', 'aux', 'crs', 'lr', 'plus',
]);

/**
 * Извлекает текстовое значение из внутреннего содержимого свойства XMP.
 * @param {string} inner
 */
function valueFromInner(inner) {
  if (inner.includes('<')) {
    const items = [];
    const re = /<rdf:li(?:\s[^>]*)?>([\s\S]*?)<\/rdf:li>/g;
    let m;
    while ((m = re.exec(inner))) {
      const t = xmlText(m[1]);
      if (t) items.push(t);
    }
    if (items.length) return items.join(', ');
    return xmlText(inner);
  }
  return decodeXmlEntities(inner).replace(/\s+/g, ' ').trim();
}

/**
 * Разбирает XMP-пакет и возвращает поля отчёта.
 * @param {string} xml — текст XMP (или документ, содержащий XMP)
 * @returns {Array<{kind:string,name:string,value:string,risk:string}>}
 */
export function parseXmpFields(xml) {
  if (!xml || typeof xml !== 'string' || xml.indexOf('rdf:') < 0) return [];
  const out = [];
  const seen = new Set();
  const push = (qname, value) => {
    const v = String(value || '').replace(/\s+/g, ' ').trim();
    if (!v) return;
    const key = `${qname}=${v}`;
    if (seen.has(key)) return;
    seen.add(key);
    const info = KNOWN[qname];
    if (info) {
      out.push(field(info[0], info[1], v, info[2]));
      return;
    }
    const prefix = qname.split(':')[0];
    if (SKIP_NAMES.has(qname) || !GENERIC_PREFIXES.has(prefix)) return;
    out.push(field('xmp', `XMP: ${qname}`, v, 'low'));
  };

  // 1) Атрибуты rdf:Description (компактная форма XMP)
  const descRe = /<rdf:Description\b([^>]*)>/g;
  let dm;
  while ((dm = descRe.exec(xml))) {
    const attrs = parseAttributes(dm[1]);
    for (const [name, value] of Object.entries(attrs)) {
      if (name.startsWith('xmlns') || name === 'rdf:about' || name.startsWith('xml:') || name.startsWith('rdf:')) continue;
      if (!name.includes(':')) continue;
      push(name, value);
    }
  }

  // 2) Свойства-элементы.
  // Сначала снимаем структурные обёртки <x:xmpmeta>, <rdf:RDF>, <rdf:Description>:
  // иначе разбор свойств «проглатывает» внешний элемент вместе со всем содержимым
  // (так выглядит элементная форма XMP от Adobe Lightroom/Photoshop).
  const flat = xml
    .replace(/<x:xmpmeta\b[^>]*>/gi, '').replace(/<\/x:xmpmeta>/gi, '')
    .replace(/<rdf:RDF\b[^>]*>/gi, '').replace(/<\/rdf:RDF>/gi, '')
    .replace(/<rdf:Description\b[^>]*>/gi, '').replace(/<\/rdf:Description>/gi, '');
  const propRe = /<([A-Za-z_][\w.-]*):([\w.-]+)(\s[^>]*)?>([\s\S]*?)<\/\1:\2>/g;
  let m;
  let genericCount = 0;
  while ((m = propRe.exec(flat))) {
    const qname = `${m[1]}:${m[2]}`;
    if (STRUCTURAL_PREFIXES.has(m[1])) continue;
    const inner = m[4];
    const value = valueFromInner(inner);
    if (!value) continue;
    const isKnown = Object.prototype.hasOwnProperty.call(KNOWN, qname);
    if (!isKnown) {
      if (genericCount >= 25) continue;
      genericCount++;
    }
    push(qname, value);
  }
  // 3) Самозакрывающиеся свойства с rdf:resource
  const resRe = /<([A-Za-z_][\w.-]*):([\w.-]+)(\s[^>]*)?\/>/g;
  while ((m = resRe.exec(flat))) {
    const qname = `${m[1]}:${m[2]}`;
    if (STRUCTURAL_PREFIXES.has(m[1])) continue;
    const attrs = parseAttributes(m[3] || '');
    if (attrs['rdf:resource']) push(qname, attrs['rdf:resource']);
  }

  return finalizeFields(out);
}

/**
 * Достаёт XMP-пакет из произвольного текста/документа (для SVG/PDF-подобных случаев).
 * @param {string} text
 * @returns {string|null}
 */
export function extractXmpPacket(text) {
  const start = text.indexOf('<x:xmpmeta');
  const alt = start < 0 ? text.indexOf('<rdf:RDF') : start;
  if (alt < 0) return null;
  const endTag = text.indexOf('</x:xmpmeta>', alt);
  if (endTag >= 0) return text.slice(alt, endTag + '</x:xmpmeta>'.length);
  const endRdf = text.indexOf('</rdf:RDF>', alt);
  if (endRdf >= 0) return text.slice(alt, endRdf + '</rdf:RDF>'.length);
  return null;
}
