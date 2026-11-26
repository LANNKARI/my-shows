import sharp from "sharp";
export type ImageFingerprint = {
  hashes: bigint[];
  color: number[];
  pixels: Uint8Array;
};
const side = 32;
const cosine = Array.from({ length: 8 }, (_, frequency) =>
  Array.from({ length: side }, (_, pixel) =>
    Math.cos(((2 * pixel + 1) * frequency * Math.PI) / (2 * side)),
  ),
);
/** Low-frequency visual hashes tolerate compression, small crops and overlaid titles. */
export async function imageFingerprint(
  bytes: Uint8Array,
): Promise<ImageFingerprint> {
  const { data } = await sharp(bytes, { limitInputPixels: 4000000 })
    .rotate()
    .removeAlpha()
    .toColourspace("srgb")
    .resize(96, 54, { fit: "fill" })
    .raw()
    .toBuffer({ resolveWithObject: true });
  const color = [0, 0, 0];
  for (let i = 0; i < data.length; i++) color[i % 3] += data[i] / (96 * 54);
  const hashes = [1, 0.9, 0.8].map((scale) => {
    const pixels = new Float64Array(side * side);
    for (let y = 0; y < side; y++)
      for (let x = 0; x < side; x++) {
        const px = Math.min(
          95,
          Math.floor((1 - scale) * 48 + ((x + 0.5) * scale * 96) / side),
        );
        const py = Math.min(
          53,
          Math.floor((1 - scale) * 27 + ((y + 0.5) * scale * 54) / side),
        );
        const i = (py * 96 + px) * 3;
        pixels[y * side + x] =
          data[i] * 0.299 + data[i + 1] * 0.587 + data[i + 2] * 0.114;
      }
    const coefficients: number[] = [];
    for (let v = 0; v < 8; v++)
      for (let u = 0; u < 8; u++) {
        if (!u && !v) continue;
        let value = 0;
        for (let y = 0; y < side; y++)
          for (let x = 0; x < side; x++)
            value += pixels[y * side + x] * cosine[u][x] * cosine[v][y];
        coefficients.push(value);
      }
    const median = [...coefficients].sort((a, b) => a - b)[31];
    return coefficients.reduce(
      (hash, value, index) =>
        value > median ? hash | (BigInt(1) << BigInt(index)) : hash,
      BigInt(0),
    );
  });
  return { hashes, color, pixels: data };
}
export function similarImages(a: ImageFingerprint, b: ImageFingerprint) {
  if (
    a.color.reduce((sum, value, i) => sum + Math.abs(value - b.color[i]), 0) /
      3 >
    38
  )
    return false;
  const hashMatch = a.hashes.some((left) =>
    b.hashes.some((right) => {
      let bits = left ^ right,
        count = 0;
      while (bits) {
        bits &= bits - BigInt(1);
        if (++count > 12) return false;
      }
      return true;
    }),
  );
  return hashMatch || alignedImageDistance(a, b) < 19;
}

/** Match small shifts/crops while ignoring a limited area of overlaid lettering. */
export function alignedImageDistance(a: ImageFingerprint, b: ImageFingerprint) {
  let best = 255;
  for (const scale of [0.7, 0.85, 1, 1.15, 1.35])
    for (const dx of [-0.25, -0.125, 0, 0.125, 0.25])
      for (const dy of [-0.125, 0, 0.125]) {
        const errors: { error: number; weight: number }[] = [];
        for (let y = 3; y < 52; y += 4)
          for (let x = 3; x < 94; x += 4) {
            const bx = Math.round((x - 48) * scale + 48 + dx * 96),
              by = Math.round((y - 27) * scale + 27 + dy * 54);
            if (bx < 1 || bx > 94 || by < 1 || by > 52) continue;
            const i = (y * 96 + x) * 3,
              j = (by * 96 + bx) * 3;
            const edge =
              Math.abs(a.pixels[i] - a.pixels[i + 3]) +
              Math.abs(a.pixels[i] - a.pixels[i + 288]);
            const weight = 0.3 + Math.min(edge / 25, 2);
            errors.push({
              error:
                (Math.abs(a.pixels[i] - b.pixels[j]) +
                  Math.abs(a.pixels[i + 1] - b.pixels[j + 1]) +
                  Math.abs(a.pixels[i + 2] - b.pixels[j + 2])) /
                3,
              weight,
            });
          }
        if (errors.length < 195) continue;
        errors.sort((x, y) => x.error - y.error);
        const retained = errors.slice(0, Math.ceil(errors.length * 0.85));
        const score =
          retained.reduce((sum, p) => sum + p.error * p.weight, 0) /
          retained.reduce((sum, p) => sum + p.weight, 0);
        best = Math.min(best, score);
        if (best < 19) return best;
      }
  return best;
}
