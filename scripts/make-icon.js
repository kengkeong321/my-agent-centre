// Draws build/icon.png (512x512 robot head) with a tiny PNG encoder, so no image tools are needed.
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const N = 512;
const px = new Float32Array(N * N * 4);

// Signed distance helpers, in pixel units of a 120-wide design box scaled to N.
const K = N / 120;
function sdRoundRect(x, y, rx, ry, w, h, r) {
  const cx = rx + w / 2, cy = ry + h / 2;
  const qx = Math.abs(x - cx) - (w / 2 - r), qy = Math.abs(y - cy) - (h / 2 - r);
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r;
}
const sdCircle = (x, y, cx, cy, r) => Math.hypot(x - cx, y - cy) - r;
function sdSegment(x, y, ax, ay, bx, by, r) {
  const pax = x - ax, pay = y - ay, bax = bx - ax, bay = by - ay;
  const h = Math.max(0, Math.min(1, (pax * bax + pay * bay) / (bax * bax + bay * bay)));
  return Math.hypot(pax - bax * h, pay - bay * h) - r;
}
const hex = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16) / 255);

const shapes = [
  [(x, y) => sdRoundRect(x, y, 4, 4, 112, 112, 26), hex('#eef2ff')],
  [(x, y) => sdSegment(x, y, 60, 14, 60, 28, 2.4), hex('#5c7cfa')],
  [(x, y) => sdCircle(x, y, 60, 13, 6), hex('#f59f00')],
  [(x, y) => sdRoundRect(x, y, 30, 78, 60, 34, 14), hex('#4c6ef5')],
  [(x, y) => sdRoundRect(x, y, 16, 26, 88, 58, 22), hex('#5c7cfa')],
  [(x, y) => sdRoundRect(x, y, 27, 36, 66, 38, 13), hex('#1c2230')],
  [(x, y) => sdCircle(x, y, 46, 54, 6.5), hex('#7ce0ff')],
  [(x, y) => sdCircle(x, y, 74, 54, 6.5), hex('#7ce0ff')],
  [(x, y) => sdRoundRect(x, y, 48, 88, 24, 14, 6), hex('#f59f00')],
];

for (let j = 0; j < N; j++) {
  for (let i = 0; i < N; i++) {
    const x = (i + 0.5) / K, y = (j + 0.5) / K;
    let r = 0, g = 0, b = 0, a = 0;
    for (const [sd, c] of shapes) {
      const cov = Math.max(0, Math.min(1, 0.5 - sd(x, y) * K));
      if (!cov) continue;
      r = c[0] * cov + r * (1 - cov); g = c[1] * cov + g * (1 - cov); b = c[2] * cov + b * (1 - cov);
      a = cov + a * (1 - cov);
    }
    const o = (j * N + i) * 4;
    px[o] = r; px[o + 1] = g; px[o + 2] = b; px[o + 3] = a;
  }
}

const raw = Buffer.alloc(N * (N * 4 + 1));
for (let j = 0; j < N; j++) {
  raw[j * (N * 4 + 1)] = 0;
  for (let i = 0; i < N * 4; i++) {
    const o = (j * N) * 4 + i;
    const ch = i % 4;
    const a = px[o - ch + 3];
    const v = ch === 3 ? a : (a ? px[o] / a : 0);
    raw[j * (N * 4 + 1) + 1 + i] = Math.round(Math.max(0, Math.min(1, v)) * 255);
  }
}

const crcTable = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
const crc = (buf) => { let c = 0xffffffff; for (const x of buf) c = crcTable[(c ^ x) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type), data]);
  const c = Buffer.alloc(4); c.writeUInt32BE(crc(td));
  return Buffer.concat([len, td, c]);
}
const ihdr = Buffer.alloc(13);
ihdr.writeUInt32BE(N, 0); ihdr.writeUInt32BE(N, 4); ihdr[8] = 8; ihdr[9] = 6;
const png = Buffer.concat([
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
  chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0)),
]);
const out = path.join(__dirname, '..', 'build', 'icon.png');
fs.writeFileSync(out, png);
console.log('wrote', out, png.length, 'bytes');
