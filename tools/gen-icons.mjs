// Generates the app icons and notification badge from the wallet mark in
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
const BADGE_WHITE = [...WHITE, 255], BADGE_TRANSPARENT = [...WHITE, 0];
const inRoundRect = (x, y, rx, ry, w, h, r) => {
  const cx = Math.max(rx + r, Math.min(x, rx + w - r));
  const cy = Math.max(ry + r, Math.min(y, ry + h - r));
  return (x - cx) ** 2 + (y - cy) ** 2 <= r * r && x >= rx && x <= rx + w && y >= ry && y <= ry + h;
};
function isWalletMark(x, y) {
  // Wallet outline: rect 14,20 36x26 rx6, stroke 5.
  const outer = inRoundRect(x, y, 11.5, 17.5, 41, 31, 8.5);
  const inner = inRoundRect(x, y, 16.5, 22.5, 31, 21, 3.5);
  // Clasp dot.
  return (outer && !inner) || (x - 41) ** 2 + (y - 33) ** 2 <= 3.5 ** 2;
}
function appPixel(x, y) {
  // Full-bleed teal with slightly rounded corners over the page background.
  if (!inRoundRect(x, y, 0, 0, 64, 64, 14)) return BG;
  return isWalletMark(x, y) ? WHITE : TEAL;
}
function badgePixel(x, y) {
  // Android uses the alpha channel to mask the notification badge.
  return isWalletMark(x, y) ? BADGE_WHITE : BADGE_TRANSPARENT;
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
function png(size, samplePixel, channels) {
  const SS = 4; // supersampling for smooth edges
  const stride = 1 + size * channels;
  const raw = Buffer.alloc(size * stride);
  const totals = new Array(channels).fill(0);
  for (let j = 0; j < size; j++) {
    let o = j * stride;
    raw[o++] = 0; // filter: none
    for (let i = 0; i < size; i++) {
      totals.fill(0);
      for (let sy = 0; sy < SS; sy++) for (let sx = 0; sx < SS; sx++) {
        const color = samplePixel(((i + (sx + 0.5) / SS) / size) * 64, ((j + (sy + 0.5) / SS) / size) * 64);
        for (let channel = 0; channel < channels; channel++) totals[channel] += color[channel];
      }
      for (const total of totals) raw[o++] = Math.round(total / (SS * SS));
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;
  ihdr[9] = channels === 4 ? 6 : 2; // RGBA or RGB
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0)),
  ]);
}

const icons = [
  ['icon-192.png', 192, appPixel, 3],
  ['icon-512.png', 512, appPixel, 3],
  ['apple-touch-icon.png', 180, appPixel, 3],
  ['badge-96.png', 96, badgePixel, 4],
];
for (const [name, size, samplePixel, channels] of icons) {
  writeFileSync(join(outDir, name), png(size, samplePixel, channels));
  console.log('icons/' + name, size + 'x' + size);
}
