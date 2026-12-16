import { PNG } from 'pngjs';

export function assertNonblankPng(bytes: Buffer) {
  if (
    !bytes
      .subarray(0, 8)
      .equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) ||
    bytes.length < 24 ||
    bytes.readUInt32BE(16) > 8192 ||
    bytes.readUInt32BE(20) > 8192 ||
    bytes.readUInt32BE(16) * bytes.readUInt32BE(20) > 16_000_000
  )
    throw new Error('STARCODE_SCREENSHOT_INVALID');
  let image: PNG;
  try {
    image = PNG.sync.read(bytes, { checkCRC: true });
  } catch {
    throw new Error('STARCODE_SCREENSHOT_INVALID');
  }
  if (image.width < 2 || image.height < 2)
    throw new Error('STARCODE_SCREENSHOT_BLANK');
  let varied = false;
  const first = [0, 1, 2].map((c) =>
    Math.round(
      ((image.data[c] ?? 0) * (image.data[3] ?? 0)) / 255 +
        255 -
        (image.data[3] ?? 0),
    ),
  );
  for (let i = 0; i < image.data.length; i += 4) {
    const alpha = (image.data[i + 3] ?? 0) / 255;
    for (let c = 0; c < 3; c++) {
      const v = Math.round(
        (image.data[i + c] ?? 0) * alpha + 255 * (1 - alpha),
      );
      if (Math.abs(v - (first[c] ?? 0)) >= 8) varied = true;
    }
  }
  if (!varied) throw new Error('STARCODE_SCREENSHOT_BLANK');
  return image;
}
