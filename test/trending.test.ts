import assert from "node:assert/strict";
import test from "node:test";
import { getTrendingVideos } from "../src/trending.ts";
import { YouTubeFailure } from "../src/youtube.ts";

test("requires a YouTube Data API key for the official chart", async () => {
  await assert.rejects(getTrendingVideos(undefined, "JP", undefined, 5),
    (error) => error instanceof YouTubeFailure && error.code === "api_key_required");
});

test("sends chart filters and maps video statistics and continuation", async (context) => {
  context.mock.method(globalThis, "fetch", async (url: URL, init: RequestInit) => {
    assert.equal(url.origin, "https://www.googleapis.com");
    assert.equal(url.searchParams.get("chart"), "mostPopular");
    assert.equal(url.searchParams.get("regionCode"), "JP");
    assert.equal(url.searchParams.get("videoCategoryId"), "10");
    assert.equal(url.searchParams.get("pageToken"), "current");
    assert.equal(new Headers(init.headers).get("x-goog-api-key"), "test-key");
    return Response.json({
      items: [{
        id: "dQw4w9WgXcQ",
        snippet: { title: "Example", channelTitle: "Artist", channelId: "channel", publishedAt: "2026-01-01" },
        statistics: { viewCount: "1234", likeCount: "56" },
      }],
      nextPageToken: "next",
    });
  });
  const chart = await getTrendingVideos("test-key", "JP", "10", 5, "current");
  assert.equal(chart.videos[0].likeCount, "56");
  assert.equal(chart.videos[0].viewCount, "1234");
  assert.equal(chart.nextPageToken, "next");
});
