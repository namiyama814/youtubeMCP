import assert from "node:assert/strict";
import test from "node:test";
import { getOfficialComments, searchOfficialVideos } from "../src/data-api.ts";
import { parsePost } from "../src/posts.ts";

test("advanced search forwards filters and enriches matching video IDs", async (context) => {
  context.mock.method(globalThis, "fetch", async (url: URL) => {
    if (url.pathname.endsWith("/search")) {
      assert.equal(url.searchParams.get("type"), "video");
      assert.equal(url.searchParams.get("regionCode"), "JP");
      assert.equal(url.searchParams.get("order"), "date");
      assert.equal(url.searchParams.get("channelId"), "example");
      assert.equal(url.searchParams.get("videoDuration"), "medium");
      assert.equal(url.searchParams.get("matchField"), null);
      return Response.json({ nextPageToken: "next", items: [
        { id: { videoId: "first" }, snippet: { title: "Example", description: "Matched" } },
        { id: { videoId: "second" }, snippet: { title: "Matched", description: "Unrelated" } },
      ] });
    }
    assert.equal(url.searchParams.get("id"), "first");
    return Response.json({ items: [{ id: "first", statistics: { commentCount: "5", likeCount: "0" },
      contentDetails: { duration: "PT1H2M3S" } }] });
  });
  const result = await searchOfficialVideos("test", {
    query: "matched", channelId: "example", regionCode: "JP", order: "date", videoDuration: "medium",
    matchField: "description", limit: 5,
  });
  assert.equal(result.videos.length, 1);
  assert.equal(result.nextPageToken, "next");
  assert.equal(result.videos[0].durationSeconds, 3723);
  assert.equal(result.videos[0].commentCount, "5");
  assert.equal(result.videos[0].likeCount, "0");
});

test("reads exact published and updated timestamps for public comments", async (context) => {
  context.mock.method(globalThis, "fetch", async (url: URL) => {
    assert.equal(url.searchParams.get("order"), "time");
    return Response.json({ items: [{ id: "thread", snippet: {
      totalReplyCount: 3,
      topLevelComment: { id: "comment", snippet: {
        publishedAt: "2026-01-02T00:00:00Z", updatedAt: "2026-01-03T00:00:00Z", textDisplay: "Hello",
      } },
    } }] });
  });
  const result = await getOfficialComments("test", "video", "newest", 1);
  assert.equal(result.comments?.[0].updatedAt, "2026-01-03T00:00:00Z");
  assert.equal(result.comments?.[0].replyCount, 3);
});

test("parses standalone post identifiers and public YouTube post URLs", () => {
  const id = "UgkxgTANpGPAkz4aLNRrYPy0pegcNevj7t6p";
  assert.equal(parsePost(id), id);
  assert.equal(parsePost(`https://www.youtube.com/post/${id}`), id);
  assert.equal(parsePost(`https://youtube.com.example.org/post/${id}`), undefined);
});

test("validates the parent video before accepting replies that omit videoId", async (context) => {
  const requests: string[] = [];
  context.mock.method(globalThis, "fetch", async (url: URL) => {
    requests.push(url.pathname);
    if (url.pathname.endsWith("/commentThreads")) {
      assert.equal(url.searchParams.get("id"), "parent");
      return Response.json({ items: [{ id: "parent", snippet: {
        videoId: "video", topLevelComment: { id: "parent" },
      } }] });
    }
    assert.equal(url.searchParams.get("parentId"), "parent");
    return Response.json({ items: [{ id: "reply", snippet: {
      parentId: "parent", textOriginal: "Reply", updatedAt: "2026-01-03T00:00:00Z",
    } }] });
  });
  const result = await getOfficialComments("test", "video", "top", 1, "parent");
  assert.equal(result.replies?.[0].id, "reply");
  assert.equal(result.replies?.[0].updatedAt, "2026-01-03T00:00:00Z");
  await assert.rejects(getOfficialComments("test", "other-video", "top", 1, "parent"), /did not return/);
  assert.deepEqual(requests, ["/youtube/v3/commentThreads", "/youtube/v3/comments", "/youtube/v3/commentThreads"]);
});
