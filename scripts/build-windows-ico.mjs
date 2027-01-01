import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { decodeRgbaPng } from './macos-icon-utils.mjs';
import {
  buildIco,
  encodeRgbaPng,
  padRgbaImage,
  resizeRgbaImage,
  WINDOWS_ICON_SIZES,
  WINDOWS_ICON_TILES,
} from './windows-icon-utils.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sources = path.join(root, 'assets', 'icon-composer');
const windowsDirectory = path.join(root, 'assets', 'windows');
const windowsIconset = path.join(windowsDirectory, 'mongog-icon.iconset');
const output = path.join(windowsDirectory, 'mongog-icon.ico');

function writeAtomically(filePath, data) {
  const temporary = `${filePath}.part`;
  writeFileSync(temporary, data);
  renameSync(temporary, filePath);
}

mkdirSync(windowsIconset, { recursive: true });
function readMaster(filename) {
  const image = decodeRgbaPng(readFileSync(path.join(sources, filename)), filename);
  if (image.width !== 1024 || image.height !== 1024) {
    throw new Error(`${filename} must be a 1024x1024 RGBA PNG`);
  }
  return image;
}

// The smallest sizes use a bolder glyph, because the default one blurs there.
const master = readMaster('fallback-source-default.png');
const smallMaster = readMaster('fallback-source-small.png');

// Resize the full-canvas masters straight to each tile, so no size is resampled twice.
const entries = WINDOWS_ICON_SIZES.map((size) => {
  const source = size <= 32 ? smallMaster : master;
  const image = padRgbaImage(resizeRgbaImage(source, WINDOWS_ICON_TILES[size]), size);
  const data = encodeRgbaPng(image);
  writeAtomically(path.join(windowsIconset, `${size}x${size}.png`), data);
  return { size, data };
});

writeAtomically(output, buildIco(entries));
console.log('MongoG Windows ICO built from nine DPI-specific PNG representations.');
