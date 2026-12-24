import { unstable_cache } from "next/cache";

export type ExternalRating = {
  source: "IMDb" | "Rotten Tomatoes" | "Metacritic";
  value: string;
  votes?: number;
};

export function parseRatings(data: Record<string, unknown>): ExternalRating[] {
  const values = new Map<string, string>();
  if (Array.isArray(data.Ratings)) {
    for (const entry of data.Ratings) {
      if (typeof entry?.Value === "string") values.set(entry.Source, entry.Value);
    }
  }
  const ratings: ExternalRating[] = [];
  const imdb = String(data.imdbRating ?? values.get("Internet Movie Database")?.replace(/\/10$/, ""));
  if (/^(?:[0-9](?:\.\d)?|10(?:\.0)?)$/.test(imdb) && Number(imdb) > 0) {
    const votes = Number(String(data.imdbVotes).replaceAll(",", ""));
    ratings.push({
      source: "IMDb", value: Number(imdb).toFixed(1),
      ...(Number.isSafeInteger(votes) && votes > 0 ? { votes } : {}),
    });
  }
  const tomatoes = values.get("Rotten Tomatoes");
  if (tomatoes && /^(?:100|\d{1,2})%$/.test(tomatoes))
    ratings.push({ source: "Rotten Tomatoes", value: tomatoes });
  const meta = String(data.Metascore ?? values.get("Metacritic")?.replace(/\/100$/, ""));
  if (/^(?:100|\d{1,2})$/.test(meta))
    ratings.push({ source: "Metacritic", value: meta + "/100" });
  return ratings;
}

// Cache only normalized results. Upstream failures must not replace good scores.
export const titleRatings = unstable_cache(async (tmdbId: number, kind: string) => {
  const tmdb = process.env.TMDB_API_KEY?.trim();
  const omdb = process.env.OMDB_API_KEY?.trim();
  if (!tmdb || !omdb) throw new Error("Missing ratings configuration");
  const type = kind === "series" ? "tv" : "movie";
  const url = new URL(`https://api.themoviedb.org/3/${type}/${tmdbId}/external_ids`);
  const headers = new Headers();
  if (tmdb.startsWith("eyJ")) headers.set("Authorization", "Bearer " + tmdb);
  else url.searchParams.set("api_key", tmdb);
  const signal = AbortSignal.timeout(6000);
  const ids = await fetch(url, { headers, signal, cache: "no-store" });
  if (!ids.ok) throw new Error("TMDB unavailable");
  const { imdb_id: id } = await ids.json();
  if (typeof id !== "string" || !/^tt\d+$/.test(id)) return [];
  const query = new URLSearchParams({ i: id, apikey: omdb });
  const response = await fetch("https://www.omdbapi.com/?" + query, {
    signal, cache: "no-store",
  });
  if (!response.ok) throw new Error("OMDb unavailable");
  const data = await response.json();
  if (data.Response === "False" && data.Error === "Movie not found!") return [];
  if (data.Response !== "True" || data.imdbID !== id) throw new Error("Invalid OMDb response");
  return parseRatings(data);
}, ["title-ratings-v1"], { revalidate: 7 * 86400 });
