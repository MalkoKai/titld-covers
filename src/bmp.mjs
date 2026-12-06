// sharp (libvips) reads no BMP, and a few Metron covers are BMP files. This
// decodes the plain kinds (uncompressed 24- or 32-bit, BI_RGB or BI_BITFIELDS
// with the usual BGRA masks) to raw RGBA for sharp; anything else throws.

/** Whether [buf] starts like a BMP file. */
export const isBmp = (buf) => buf.length > 54 && buf[0] === 0x42 && buf[1] === 0x4d;

/**
 * [buf] as `{ data, width, height }`, data being RGBA rows top to bottom.
 * The alpha channel is ignored (covers are opaque; many 32-bit BMPs leave it 0).
 */
export function decodeBmp(buf) {
  if (!isBmp(buf)) throw new Error('not a BMP');
  const offset = buf.readUInt32LE(10);
  const header = buf.readUInt32LE(14);
  if (header < 40) throw new Error('unsupported BMP header');
  const width = buf.readInt32LE(18);
  const rawHeight = buf.readInt32LE(22);
  const bpp = buf.readUInt16LE(28);
  const compression = buf.readUInt32LE(30);
  const height = Math.abs(rawHeight);
  const topDown = rawHeight < 0;
  if (width <= 0 || height === 0 || width * height > 100_000_000) throw new Error('unsupported BMP size');
  if (!((bpp === 24 && compression === 0) || (bpp === 32 && (compression === 0 || compression === 3)))) {
    throw new Error(`unsupported BMP (${bpp}-bit, compression ${compression})`);
  }
  const step = bpp / 8;
  const row = Math.ceil((bpp * width) / 32) * 4;
  if (offset + row * height > buf.length) throw new Error('truncated BMP');
  const data = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y++) {
    const from = offset + (topDown ? y : height - 1 - y) * row;
    for (let x = 0; x < width; x++) {
      const s = from + x * step;
      const d = (y * width + x) * 4;
      data[d] = buf[s + 2];
      data[d + 1] = buf[s + 1];
      data[d + 2] = buf[s];
      data[d + 3] = 255;
    }
  }
  return { data, width, height };
}
