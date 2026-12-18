import { Innertube, Utils, YTNodes } from "youtubei.js/cf-worker";
import { resolveChannelId, watchUrl, YouTubeFailure } from "./youtube.ts";

type Channel = Awaited<ReturnType<Innertube["getChannel"]>>;
type VideoNode = Channel["videos"][number];
interface Feed {
  videos: Channel["videos"];
  memo: Channel["memo"];
  has_continuation: boolean;
  getContinuation(): Promise<Feed>;
}
const videoId = /^[\w-]{11}$/;

export function videoEntries(nodes: readonly VideoNode[]) {
  return nodes.flatMap((node) => {
    if (node.is(YTNodes.LockupView)) {
      const id = node.content_id;
      if (!id || !videoId.test(id) || !["VIDEO", "SHORT"].includes(node.content_type)) return [];
      return [{ videoId: id, title: node.metadata?.title?.toString(), url: watchUrl(id),
        durationSeconds: node.duration.text ? node.duration.seconds : undefined }];
    }
    if (node.is(YTNodes.ShortsLockupView)) {
      const id: unknown = node.on_tap_endpoint.payload.videoId ?? node.inline_player_data?.payload.videoId;
      if (typeof id !== "string" || !videoId.test(id)) return [];
      return [{ videoId: id, title: node.overlay_metadata.primary_text?.toString(), url: watchUrl(id),
        durationSeconds: undefined }];
    }
    const id = "video_id" in node ? node.video_id : "id" in node ? node.id : undefined;
    if (!id || !videoId.test(id)) return [];
    const author = "author" in node ? node.author : undefined;
    return [{ videoId: id, title: node.title?.toString(), url: watchUrl(id),
      durationSeconds: "duration" in node && node.duration && "seconds" in node.duration
        ? node.duration.seconds : undefined,
      channel: typeof author === "string" ? author : author?.name }];
  });
}

async function collect<T, P extends { has_continuation: boolean; getContinuation(): Promise<P> }>(
  page: P, items: (page: P) => T[], limit: number,
) {
  const results = items(page);
  for (let pages = 1; page.has_continuation && results.length < limit && pages < 10; pages++) {
    page = await page.getContinuation();
    results.push(...items(page));
  }
  return { items: results.slice(0, limit), hasMore: results.length > limit || page.has_continuation };
}

export async function getChannelVideos(
  youtube: Innertube, channel: string, limit: number, tab: "videos" | "shorts" | "live", query?: string,
) {
  const channelId = await resolveChannelId(youtube, channel);
  const source = await youtube.getChannel(channelId);
  let feed: Feed;
  try {
    feed = query ? await source.search(query)
      : tab === "shorts" ? await source.getShorts()
        : tab === "live" ? await source.getLiveStreams() : await source.getVideos();
  } catch (error) {
    if (error instanceof Utils.InnertubeError && /(?:tab|search).*(?:not found|does not exist)/i.test(error.message)) {
      return { channelId, status: "unavailable", videos: [], hasMore: false };
    }
    throw error;
  }
  const result = await collect(feed, (page) => videoEntries(page.videos), limit);
  return { channelId, status: "available", videos: result.items, hasMore: result.hasMore };
}

export async function getCommunityPosts(youtube: Innertube, channel: string, limit: number) {
  const channelId = await resolveChannelId(youtube, channel);
  const source = await youtube.getChannel(channelId);
  let feed: Feed;
  try {
    feed = await source.getCommunity();
  } catch (error) {
    if (error instanceof Utils.InnertubeError && /tab.*(?:not found|does not exist)/i.test(error.message)) {
      return { channelId, status: "unavailable", posts: [], hasMore: false };
    }
    throw error;
  }
  const result = await collect(feed, (page) => page.memo.getType(YTNodes.BackstagePost, YTNodes.Post).map((post) => ({
    id: post.id,
    url: `https://www.youtube.com/post/${post.id}`,
    author: post.author?.name,
    text: post.content?.toString(),
    publishedTime: post.published?.toString(),
    attachmentType: post.attachment?.type,
  })), limit);
  return { channelId, status: "available", posts: result.items, hasMore: result.hasMore };
}

export function parsePlaylist(input: string): string | undefined {
  const pattern = /^[A-Za-z0-9_-]{2,150}$/;
  if (pattern.test(input)) return input;
  try {
    const url = new URL(input);
    if (!["https:", "http:"].includes(url.protocol) || url.username || url.password || url.port
      || !["youtube.com", "www.youtube.com", "m.youtube.com", "music.youtube.com", "youtu.be"].includes(url.hostname)) return;
    if (url.hostname !== "youtu.be" && !["/playlist", "/watch"].includes(url.pathname)) return;
    const id = url.searchParams.get("list");
    if (id && pattern.test(id)) return id;
  } catch {
    return undefined;
  }
}

export async function getPlaylist(youtube: Innertube, playlistId: string, limit: number) {
  const playlist = await youtube.getPlaylist(playlistId);
  const result = await collect(playlist, (page) => videoEntries(page.items), limit);
  return {
    playlistId,
    title: playlist.info.title,
    description: playlist.info.description,
    author: playlist.info.author?.name,
    channelId: playlist.info.author?.id,
    thumbnails: playlist.info.thumbnails,
    privacyStatus: playlist.info.privacy,
    totalItems: playlist.info.total_items,
    url: `https://www.youtube.com/playlist?list=${playlistId}`,
    videos: result.items.map((video, position) => ({ ...video, position })),
    hasMore: result.hasMore,
  };
}
