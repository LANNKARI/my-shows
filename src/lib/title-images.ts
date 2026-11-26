import {
  imageFingerprint,
  similarImages,
  type ImageFingerprint,
} from "./image-similarity";
export type TitleImage = {
  thumbnail: string;
  original: string;
  width: number;
  height: number;
};
const imagePath = /^\/[a-zA-Z0-9_-]+\.(?:jpg|jpeg|png|webp)$/;
export async function titleImages(
  id: number,
  kind: string,
  options: {
    apiKey?: string;
    fetcher?: typeof fetch;
    imageFetcher?: typeof fetch;
  } = {},
): Promise<TitleImage[]> {
  const key =
    options.apiKey ??
    (process.env.TMDB_API_KEY ||
      process.env.TMDB_READ_ACCESS_TOKEN ||
      process.env.NEXT_PUBLIC_TMDB_API_KEY);
  if (!key) throw Error("TMDB unavailable");
  const url = new URL(
    `https://api.themoviedb.org/3/${kind === "movie" ? "movie" : "tv"}/${id}/images`,
  );
  url.searchParams.set("include_image_language", "ru,en,null");
  if (!key.startsWith("eyJ")) url.searchParams.set("api_key", key);
  const response = await (options.fetcher || fetch)(url, {
    headers: key.startsWith("eyJ") ? { Authorization: `Bearer ${key}` } : {},
    next: { revalidate: 21600 },
    signal: AbortSignal.timeout(7000),
  });
  if (!response.ok) throw Error("TMDB unavailable");
  const data = await response.json();
  if (!Array.isArray(data.backdrops)) throw Error("Invalid images");
  const seen = new Set<string>();
  type Backdrop = {
    file_path: string;
    width?: number;
    height?: number;
    iso_639_1?: string | null;
  };
  // Text-free originals first, then the largest variant of each composition.
  const candidates: Backdrop[] = data.backdrops.filter(
    (item: Backdrop) =>
      typeof item.file_path === "string" &&
      imagePath.test(item.file_path) &&
      !seen.has(item.file_path) &&
      !!seen.add(item.file_path),
  );
  candidates.sort(
    (a, b) =>
      Number(a.iso_639_1 != null) - Number(b.iso_639_1 != null) ||
      (b.width || 0) * (b.height || 0) - (a.width || 0) * (a.height || 0),
  );
  const textFree = candidates.filter((item) => item.iso_639_1 === null);
  const bounded = (textFree.length ? textFree : candidates).slice(0, 36);
  const fingerprints: (ImageFingerprint | null)[] = Array(bounded.length).fill(
    null,
  );
  const budget = AbortSignal.timeout(12000);
  let cursor = 0;
  await Promise.all(
    Array.from({ length: Math.min(6, bounded.length) }, async () => {
      while (cursor < bounded.length && !budget.aborted) {
        const index = cursor++;
        try {
          const image = await (
            options.imageFetcher ||
            options.fetcher ||
            fetch
          )(`https://image.tmdb.org/t/p/w300${bounded[index].file_path}`, {
            next: { revalidate: 21600 },
            signal: AbortSignal.any([budget, AbortSignal.timeout(3500)]),
          });
          if (
            !image.ok ||
            Number(image.headers.get("content-length")) > 1048576
          )
            continue;
          const bytes = new Uint8Array(await image.arrayBuffer());
          if (bytes.length > 1048576) continue;
          fingerprints[index] = await imageFingerprint(bytes);
        } catch {
          /* Keep unverified frames rather than losing the gallery during a CDN outage. */
        }
      }
    }),
  );
  const groups: number[][] = [];
  for (let i = 0; i < bounded.length; i++) {
    const fingerprint = fingerprints[i];
    const matching = groups.filter(
      (group) =>
        fingerprint &&
        group.some(
          (index) =>
            fingerprints[index] &&
            similarImages(fingerprints[index]!, fingerprint),
        ),
    );
    if (!matching.length) {
      groups.push([i]);
      continue;
    }
    const combined = [...matching.flat(), i].sort((a, b) => a - b);
    for (const group of matching) groups.splice(groups.indexOf(group), 1);
    groups.push(combined);
  }
  const selected = groups
    .sort((a, b) => a[0] - b[0])
    .slice(0, 24)
    .map((group) => bounded[group[0]]);
  return selected.map((item) => ({
    thumbnail: `https://image.tmdb.org/t/p/w780${item.file_path}`,
    original: `https://image.tmdb.org/t/p/original${item.file_path}`,
    width: Number.isFinite(item.width) ? item.width! : 0,
    height: Number.isFinite(item.height) ? item.height! : 0,
  }));
}
