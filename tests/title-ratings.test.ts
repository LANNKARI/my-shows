import test from "node:test";
import assert from "node:assert/strict";
import { parseRatings } from "../src/lib/title-ratings";

test("keeps the original rating scales and IMDb vote count", () => {
  assert.deepEqual(parseRatings({
    imdbRating: "8.3", imdbVotes: "1,245,012", Metascore: "78",
    Ratings: [{ Source: "Rotten Tomatoes", Value: "92%" }],
  }), [
    { source: "IMDb", value: "8.3", votes: 1245012 },
    { source: "Rotten Tomatoes", value: "92%" },
    { source: "Metacritic", value: "78/100" },
  ]);
});

test("hides missing and invalid scores but preserves zero percent", () => {
  assert.deepEqual(parseRatings({
    imdbRating: "N/A", Metascore: "101",
    Ratings: [{ Source: "Rotten Tomatoes", Value: "0%" }],
  }), [{ source: "Rotten Tomatoes", value: "0%" }]);
  assert.deepEqual(parseRatings({}), []);
});
