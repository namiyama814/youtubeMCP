import assert from "node:assert/strict";
import test from "node:test";
import type { Innertube } from "youtubei.js/cf-worker";
import { getVideoComments, getVideoTranscript, parseChannel, parseVideoId, searchSuppliedTranscript, YouTubeFailure } from "../src/youtube.ts";

const videoId = "dQw4w9WgXcQ";

test("accepts video IDs and supported YouTube URLs", () => {
  for (const input of [
    videoId,
    `https://www.youtube.com/watch?v=${videoId}&t=8`,
    `https://youtu.be/${videoId}?t=8`,
    `https://www.youtube.com/shorts/${videoId}`,
  ]) {
    assert.equal(parseVideoId(input), videoId);
  }
});

test("rejects unexpected hosts, paths, credentials, and invalid IDs", () => {
  for (const input of [
    `https://www.youtube.com.example.com/watch?v=${videoId}`,
    `https://youtube.com@untrusted.example/watch?v=${videoId}`,
    `https://youtu.be/${videoId}/extra`,
    `ftp://youtu.be/${videoId}`,
    "https://youtube.com/watch?v=invalid",
  ]) {
    assert.equal(parseVideoId(input), undefined);
  }
});

test("stops requesting pages once the comment limit is met", async () => {
  const comment = (id: string) => ({ comment: { comment_id: id, content: id } });
  const youtube = {
    async getComments(id: string, sort: string) {
      assert.equal(id, videoId);
      assert.equal(sort, "NEWEST_FIRST");
      return {
        contents: [comment("first")],
        has_continuation: true,
        async getContinuation() {
          return { contents: [comment("second"), comment("third")], has_continuation: true };
        },
      };
    },
  } as unknown as Innertube;
  const result = await getVideoComments(youtube, videoId, "newest", 2);
  assert.deepEqual(result.comments.map(({ id }) => id), ["first", "second"]);
  assert.equal(result.hasMore, true);
});

test("distinguishes disabled comments from an unknown YouTube response", async () => {
  let teaser = "Comments are turned off.";
  const youtube = {
    async getComments() {
      throw new Error("The comments page did not have any content");
    },
    async getInfo() {
      return {
        playability_status: { status: "OK" },
        basic_info: { title: "Example video" },
        comments_entry_point_header: { teaser_content: teaser },
      };
    },
  } as unknown as Innertube;
  const result = await getVideoComments(youtube, videoId, "top", 20);
  assert.equal(result.status, "disabled");
  assert.equal(result.hasMore, false);
  teaser = "Unexpected content";
  await assert.rejects(getVideoComments(youtube, videoId, "top", 20),
    (error) => error instanceof YouTubeFailure && error.code === "upstream_response_changed");
});

test("searches across comment pages, matching case and width and ignoring duplicate IDs", async () => {
  const thread = (id: string, content: string) => ({ comment: { comment_id: id, content } });
  const last = { contents: [thread("first", "猫"), thread("third", "Cat")], has_continuation: false };
  const second = {
    contents: [thread("first", "猫"), thread("second", "ＣＡＴ video")],
    has_continuation: true,
    getContinuation: async () => last,
  };
  const youtube = {
    getComments: async () => ({
      contents: [thread("first", "猫")], has_continuation: true, getContinuation: async () => second,
    }),
  } as unknown as Innertube;

  const result = await getVideoComments(youtube, videoId, "top", 5, "cat");
  assert.deepEqual(result.comments.map(({ id }) => id), ["second", "third"]);
  assert.equal(result.pagesScanned, 3);
  assert.equal(result.hasMore, false);
});

test("accepts channel handles and IDs only from supported YouTube URLs", () => {
  const id = "UCuAXFkgsw1L7xaCfnd5JJOw";
  assert.equal(parseChannel(`https://www.youtube.com/channel/${id}`), id);
  assert.equal(parseChannel("https://youtube.com/@%E5%AD%97%E5%B9%95"), "@字幕");
  assert.equal(parseChannel("https://youtube.com.example.com/@handle"), undefined);
  assert.equal(parseChannel("https://youtube.com/@%2Fwatch"), undefined);
});

test("returns timestamped caption segments with a continuation offset", async () => {
  const youtube = {
    getBasicInfo: async () => ({
      basic_info: { title: "Example" },
      captions: { caption_tracks: [{
        language_code: "en", name: "English", kind: "asr",
        base_url: "https://www.youtube.com/api/timedtext?v=example",
      }] },
    }),
    session: { http: { async fetch(url: URL, options: RequestInit) {
      assert.equal(url.searchParams.get("fmt"), "json3");
      assert.equal(options.redirect, "manual");
      return Response.json({ events: [
        { tStartMs: 0, dDurationMs: 1000, segs: [{ utf8: "First" }] },
        { tStartMs: 1000 },
        { tStartMs: 2000, dDurationMs: 100, segs: [{ utf8: "Second" }] },
      ] });
    } } },
  } as unknown as Innertube;
  const first = await getVideoTranscript(youtube, videoId, "en", 0, 1);
  assert.deepEqual(first.segments, [{ startMs: 0, endMs: 1000, text: "First", url: `https://www.youtube.com/watch?v=${videoId}&t=0s`, before: undefined, after: undefined }]);
  assert.equal(first.nextOffset, 1);
  const second = await getVideoTranscript(youtube, videoId, "English", 1, 1);
  assert.deepEqual(second.segments, [{ startMs: 2000, endMs: 2100, text: "Second", url: `https://www.youtube.com/watch?v=${videoId}&t=2s`, before: undefined, after: undefined }]);
  assert.equal(second.nextOffset, null);
  assert.equal(first.text, "First");
  const match = await getVideoTranscript(youtube, videoId, "en", 0, 5, {
    query: "Second", match: "word", caseSensitive: true, startMs: 1500, context: 1,
  });
  assert.equal(match.segments[0]?.before?.[0]?.text, "First");
  const noMatch = await getVideoTranscript(youtube, videoId, "en", 0, 5, { query: "second", caseSensitive: true });
  assert.equal(noMatch.segments.length, 0);
  const missing = await getVideoTranscript(youtube, videoId, "ja", 0, 1);
  assert.equal(missing.status, "language_unavailable");
});

test("checks iOS caption availability when the Android player requests verification", async () => {
  const clients: string[] = [];
  const youtube = {
    async getBasicInfo(_id: string, { client }: { client: string }) {
      clients.push(client);
      return client === "ANDROID"
        ? { playability_status: { reason: "Sign in to confirm you are not a bot" } }
        : { basic_info: { title: "Example" }, playability_status: { status: "OK" } };
    },
  } as unknown as Innertube;
  const result = await getVideoTranscript(youtube, videoId, "en", 0, 1);
  assert.equal(result.status, "unavailable");
  assert.deepEqual(clients, ["ANDROID", "IOS"]);
});

test("searches a supplied transcript page and rejects a different video or language", () => {
  const transcript = { videoId, language: "en", segments: [
    { startMs: 5300, endMs: 7200, text: "First segment" },
    { startMs: 7400, endMs: 10400, text: "Welcome to Stanford." },
  ] };
  const query = { query: "Stanford", match: "word" as const, context: 1 };
  const result = searchSuppliedTranscript(videoId, "en", 0, 10, query, transcript);
  assert.equal(result.source, "supplied");
  assert.equal(result.segments[0].startMs, 7400);
  assert.equal(result.segments[0].before?.[0].text, "First segment");
  assert.throws(() => searchSuppliedTranscript("UF8uR6Z6KLc", "en", 0, 10, query, transcript), /different video/);
  assert.throws(() => searchSuppliedTranscript(videoId, "ja", 0, 10, query, transcript), /language code/);
});

test("uses a bounded retry after two transient player verification responses", async () => {
  const clients: string[] = [];
  const youtube = {
    async getBasicInfo(_id: string, { client }: { client: string }) {
      clients.push(client);
      if (clients.length <= 2) return { playability_status: { reason: "Sign in to confirm you are not a bot" } };
      return { basic_info: { title: "Example" }, playability_status: { status: "OK" } };
    },
  } as unknown as Innertube;
  const result = await getVideoTranscript(youtube, videoId, "en", 0, 1);
  assert.equal(result.status, "unavailable");
  assert.deepEqual(clients, ["ANDROID", "IOS", "ANDROID"]);
});

test("does not retry explicit request restrictions", async () => {
  let attempts = 0;
  const restriction = new YouTubeFailure("upstream_restricted", "YouTube restricted the request from this Worker.");
  const youtube = {
    async getBasicInfo() {
      attempts++;
      throw restriction;
    },
  } as unknown as Innertube;
  await assert.rejects(getVideoTranscript(youtube, videoId, "en", 0, 1), (error) => error === restriction);
  assert.equal(attempts, 1);
});
