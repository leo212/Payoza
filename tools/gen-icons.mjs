// Generates icons/*.png (192, 512, apple-touch 180) from the wallet mark in
// index.html. Pure Node, no dependencies. Run by the deploy workflow before
// `firebase deploy`, so the PNGs themselves are not committed.
import { deflateSync } from 'node:zlib';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const outDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'icons');
mkdirSync(outDir, { recursive: true });

// Design space is the 64x64 viewBox of the SVG favicon.
const TEAL = [0x0f, 0xb5, 0xa6], WHITE = [0xff, 0xff, 0xff], BG = [0xed, 0xf1, 0xf7];
const inRoundRect = (x, y, rx, ry, w, h, r) => {
  const cx = Math.max(rx + r, Math.min(x, rx + w - r));
  const cy = Math.max(ry + r, Math.min(y, ry + h - r));
  return (x - cx) ** 2 + (y - cy) ** 2 <= r * r && x >= rx && x <= rx + w && y >= ry && y <= ry + h;
};
function pixel(x, y) { // x, y in 0..64
  // Full-bleed teal with slightly rounded corners over the page background.
  if (!inRoundRect(x, y, 0, 0, 64, 64, 14)) return BG;
  // Wallet outline: rect 14,20 36x26 rx6, stroke 5.
  const outer = inRoundRect(x, y, 11.5, 17.5, 41, 31, 8.5);
  const inner = inRoundRect(x, y, 16.5, 22.5, 31, 21, 3.5);
  if (outer && !inner) return WHITE;
  // Clasp dot.
  if ((x - 41) ** 2 + (y - 33) ** 2 <= 3.5 ** 2) return WHITE;
  return TEAL;
}

const crcTable = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
const crc32 = buf => {
  let c = 0xffffffff;
  for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}
function png(size) {
  const SS = 4; // supersampling for smooth edges
  const raw = Buffer.alloc(size * (1 + size * 3));
  for (let j = 0; j < size; j++) {
    let o = j * (1 + size * 3);
    raw[o++] = 0; // filter: none
    for (let i = 0; i < size; i++) {
      let r = 0, g = 0, b = 0;
      for (let sy = 0; sy < SS; sy++) for (let sx = 0; sx < SS; sx++) {
        const c = pixel(((i + (sx + 0.5) / SS) / size) * 64, ((j + (sy + 0.5) / SS) / size) * 64);
        r += c[0]; g += c[1]; b += c[2];
      }
      raw[o++] = Math.round(r / (SS * SS));
      raw[o++] = Math.round(g / (SS * SS));
      raw[o++] = Math.round(b / (SS * SS));
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; ihdr[9] = 2; // 8-bit RGB
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0)),
  ]);
}

for (const [name, size] of [['icon-192.png', 192], ['icon-512.png', 512], ['apple-touch-icon.png', 180]]) {
  writeFileSync(join(outDir, name), png(size));
  console.log('icons/' + name, size + 'x' + size);
}
