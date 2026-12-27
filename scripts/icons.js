/** Draws the extension's icons: two overlapping jars. Run: node scripts/icons.js */
import { writeFileSync } from "node:fs";
import { deflateSync, crc32 } from "node:zlib";

const TEAL = [0, 118, 108];
const PLUM = [122, 79, 176];
const PAPER = [251, 250, 247];
const SAMPLES = 6;

function colorAt(x, y) {
  const inA = Math.hypot(x - 0.36, y - 0.5) < 0.31;
  const inB = Math.hypot(x - 0.64, y - 0.5) < 0.31;
  if (inA && inB) return PAPER;
  return inA ? TEAL : inB ? PLUM : null;
}

function chunk(type, data) {
  const body = Buffer.concat([Buffer.from(type), data]);
  const out = Buffer.alloc(body.length + 8);
  out.writeUInt32BE(data.length, 0);
  body.copy(out, 4);
  out.writeUInt32BE(crc32(body), body.length + 4);
  return out;
}

function png(size) {
  const rows = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const sum = [0, 0, 0];
      let hits = 0;
      for (let i = 0; i < SAMPLES * SAMPLES; i++) {
        const dx = ((i % SAMPLES) + 0.5) / SAMPLES;
        const dy = (Math.floor(i / SAMPLES) + 0.5) / SAMPLES;
        const color = colorAt((x + dx) / size, (y + dy) / size);
        if (!color) continue;
        hits++;
        color.forEach((value, c) => (sum[c] += value));
      }
      const at = y * (size * 4 + 1) + 1 + x * 4;
      sum.forEach((value, c) => (rows[at + c] = hits ? value / hits : 0));
      rows[at + 3] = (hits / SAMPLES ** 2) * 255;
    }
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header.set([8, 6, 0, 0, 0], 8);
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(rows, { level: 9 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

for (const size of [16, 32, 48, 128]) {
  const file = new URL(`../extension/icons/${size}.png`, import.meta.url);
  writeFileSync(file, png(size));
}
