#!/usr/bin/env node
/**
 * Прогон `cleanFile` по всем фикстурам `tests/fixtures/` с сохранением результатов
 * на диск (для сквозной проверки независимыми инструментами — tools/check_artifacts.py).
 *
 * Запуск:
 *   node tools/run_clean.mjs            — основной режим (keepIcc:true, scrubUnknown:true)
 *                                         + дополнительно режим без ICC (out_noicc/)
 *   node tools/run_clean.mjs --no-icc   — только режим keepIcc:false
 *   node tools/run_clean.mjs --main     — только основной режим
 *   node tools/run_clean.mjs --out D    — другой каталог для результатов
 *
 * Результаты: tests/.tmp/out/ (+ tests/.tmp/out_noicc/) и manifest.json в каждом.
 * tests/.tmp/ — временная папка (не коммитить).
 */
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cleanFile } from '../src/index.js';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const FIXTURES = join(ROOT, 'tests', 'fixtures');
const TMP = join(ROOT, 'tests', '.tmp');

/**
 * Один прогон: читает все фикстуры, пишет очищенные файлы и манифест.
 * @param {{outDir: string, options: object, label: string}} cfg
 */
function runMode({ outDir, options, label }) {
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });

  const names = readdirSync(FIXTURES).filter((n) => !n.startsWith('.')).sort();
  const files = [];
  let cleaned = 0;
  let failed = 0;

  for (const name of names) {
    const input = new Uint8Array(readFileSync(join(FIXTURES, name)));
    const res = cleanFile(input, name, options);
    const entry = {
      file: name,
      outFile: null,
      filename: res.filename,
      status: res.status,
      sizeBefore: input.length,
      sizeAfter: res.bytes ? res.bytes.length : null,
      message: res.message,
    };
    if (res.bytes) {
      // Имя результата уникально для каждой фикстуры (photo.jpg → photo_clean.jpg)
      writeFileSync(join(outDir, res.filename), res.bytes);
      entry.outFile = res.filename;
      cleaned++;
    }
    if (res.status === 'error') failed++;
    files.push(entry);
  }

  const manifest = {
    label,
    options,
    fixturesDir: relative(ROOT, FIXTURES).replace(/\\/g, '/'),
    outDir: relative(ROOT, outDir).replace(/\\/g, '/'),
    total: files.length,
    cleaned,
    errors: failed,
    files,
  };
  writeFileSync(join(outDir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  console.log(`[${label}] фикстур: ${files.length}, очищено: ${cleaned}, ошибок: ${failed} → ${manifest.outDir}/`);
  return manifest;
}

function main() {
  const argv = process.argv.slice(2);
  const flag = (f) => argv.includes(f);
  const outIdx = argv.indexOf('--out');
  const outBase = outIdx >= 0 && argv[outIdx + 1] ? argv[outIdx + 1] : TMP;

  const onlyNoIcc = flag('--no-icc');
  const onlyMain = flag('--main');
  if (onlyNoIcc && onlyMain) {
    console.error('Нельзя одновременно --no-icc и --main');
    process.exit(2);
  }

  mkdirSync(outBase, { recursive: true });
  const mainOpts = { keepIcc: true, scrubUnknown: true };
  const noIccOpts = { keepIcc: false, scrubUnknown: true };

  if (!onlyNoIcc) {
    runMode({ outDir: join(outBase, 'out'), options: mainOpts, label: 'keepIcc:true,scrubUnknown:true' });
  }
  if (!onlyMain) {
    runMode({ outDir: join(outBase, 'out_noicc'), options: noIccOpts, label: 'keepIcc:false,scrubUnknown:true' });
  }
}

main();
