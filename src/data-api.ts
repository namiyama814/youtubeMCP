import { z } from "zod";
import { watchUrl, YouTubeFailure } from "./youtube.ts";

const object = z.record(z.string(), z.unknown());
const resource = z.object({
  id: z.union([z.string(), object]).optional(),
  snippet: object.optional(),
  statistics: object.optional(),
  contentDetails: object.optional(),
  status: object.optional(),
  liveStreamingDetails: object.optional(),
  brandingSettings: object.optional(),
});
const page = z.object({ items: z.array(resource), nextPageToken: z.string().optional() });

type Resource = z.infer<typeof resource>;

function record(value: unknown) {
  return object.safeParse(value).data ?? {};
}

async function list(key: string | undefined, resourceName: string, params: Record<string, string | undefined>) {
  if (!key) throw new YouTubeFailure("api_key_required", "Configure YOUTUBE_DATA_API_KEY for this operation.");
  const url = new URL(`https://www.googleapis.com/youtube/v3/${resourceName}`);
  for (const [name, value] of Object.entries(params)) {
    if (value !== undefined) url.searchParams.set(name, value);
  }
  const response = await fetch(url, {
    headers: { "x-goog-api-key": key },
    redirect: "manual",
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) {
    if (resourceName === "commentThreads" && response.status === 403) {
      const body = record(await response.json().catch(() => undefined));
      const errors = record(body.error).errors;
      if (Array.isArray(errors) && errors.some((error) => record(error).reason === "commentsDisabled")) {
        throw new YouTubeFailure("comments_disabled", "Comments are disabled for this video.");
      }
    }
    throw new YouTubeFailure("data_api_error", `YouTube Data API returned HTTP ${response.status} for ${resourceName}.`);
  }
  const result = page.safeParse(await response.json());
  if (!result.success) throw new YouTubeFailure("upstream_response_changed", "Invalid YouTube Data API response.");
  return result.data;
}

function durationSeconds(value: unknown) {
  if (typeof value !== "string") return undefined;
  const match = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?)?$/.exec(value);
  if (!match || !match.slice(1).some(Boolean)) return undefined;
  const [, days = "0", hours = "0", minutes = "0", seconds = "0"] = match;
  return Number(days) * 86400 + Number(hours) * 3600 + Number(minutes) * 60 + Number(seconds);
}

function videoFields({ snippet = {}, statistics = {}, contentDetails = {}, status = {}, liveStreamingDetails }: Resource) {
  return {
    title: snippet.title, description: snippet.description, channel: snippet.channelTitle, channelId: snippet.channelId,
    publishedAt: snippet.publishedAt,
    thumbnails: snippet.thumbnails,
    tags: snippet.tags,
    categoryId: snippet.categoryId,
    language: snippet.defaultLanguage,
    audioLanguage: snippet.defaultAudioLanguage,
    duration: contentDetails.duration,
    durationSeconds: durationSeconds(contentDetails.duration),
    definition: contentDetails.definition,
    dimension: contentDetails.dimension,
    hasCaptions: typeof contentDetails.caption === "string" ? contentDetails.caption === "true" : undefined,
    license: status.license,
    privacyStatus: status.privacyStatus,
    embeddable: status.embeddable,
    madeForKids: status.madeForKids,
    viewCount: statistics.viewCount,
    likeCount: statistics.likeCount,
    commentCount: statistics.commentCount,
    liveBroadcastContent: snippet.liveBroadcastContent,
    liveStreamingDetails,
  };
}

export async function getOfficialVideo(key: string, id: string) {
  const { items } = await list(key, "videos", { id, part: "snippet,statistics,contentDetails,status,liveStreamingDetails" });
  return items[0] ? videoFields(items[0]) : {};
}

export interface VideoSearchOptions {
  query: string;
  channelId?: string;
  publishedAfter?: string;
  publishedBefore?: string;
  regionCode?: string;
  relevanceLanguage?: string;
  videoDuration?: "any" | "short" | "medium" | "long";
  safeSearch?: "none" | "moderate" | "strict";
  order?: "relevance" | "date" | "viewCount" | "rating" | "title" | "videoCount";
  matchField?: "title" | "description" | "either";
  pageToken?: string;
  limit: number;
}

export async function searchOfficialVideos(key: string | undefined, options: VideoSearchOptions) {
  const { query, limit, matchField, ...filters } = options;
  const { items, nextPageToken } = await list(key, "search", {
    part: "snippet", type: "video", q: query, maxResults: String(limit), ...filters,
  });
  const keyword = query.normalize("NFKC").toLowerCase();
  const matches = (value: unknown) => typeof value === "string" && value.normalize("NFKC").toLowerCase().includes(keyword);
  const entries = items.flatMap(({ id, snippet }) => {
    const videoId = record(id).videoId;
    if (typeof videoId !== "string" || !snippet) return [];
    if (matchField && !((matchField !== "description" && matches(snippet.title))
      || (matchField !== "title" && matches(snippet.description)))) return [];
    return [{
      videoId, url: watchUrl(videoId), title: snippet.title, description: snippet.description,
      channel: snippet.channelTitle, channelId: snippet.channelId, publishedAt: snippet.publishedAt,
    }];
  });
  const stats = entries.length ? (await list(key, "videos", {
    id: entries.map(({ videoId }) => videoId).join(","),
    part: "contentDetails,statistics",
  })).items : [];
  const byId = new Map(stats.map((item) => [item.id, item]));
  return {
    videos: entries.map((entry) => {
      const item = byId.get(entry.videoId);
      return item ? { ...videoFields(item), ...entry } : entry;
    }),
    nextPageToken,
  };
}

export async function getOfficialChannel(key: string, id: string) {
  const { items } = await list(key, "channels", { id, part: "snippet,brandingSettings,statistics,contentDetails" });
  const item = items[0];
  if (!item) return {};
  return {
    createdAt: item.snippet?.publishedAt,
    country: item.snippet?.country,
    language: item.snippet?.defaultLanguage,
    thumbnails: item.snippet?.thumbnails,
    branding: item.brandingSettings,
    bannerUrl: record(item.brandingSettings?.image).bannerExternalUrl,
    subscriberCount: item.statistics?.subscriberCount,
    hiddenSubscriberCount: item.statistics?.hiddenSubscriberCount,
    videoCount: item.statistics?.videoCount,
    viewCount: item.statistics?.viewCount,
    uploadsPlaylistId: record(item.contentDetails?.relatedPlaylists).uploads,
  };
}

export async function getOfficialPlaylist(key: string, playlistId: string, limit: number, pageToken?: string) {
  const [metadata, entries] = await Promise.all([
    list(key, "playlists", { id: playlistId, part: "snippet,status,contentDetails" }),
    list(key, "playlistItems", { playlistId, part: "snippet,contentDetails,status", maxResults: String(limit), pageToken }),
  ]);
  const item = metadata.items[0];
  if (!item) throw new YouTubeFailure("playlist_unavailable", "YouTube returned no public playlist.");
  return {
    playlistId,
    title: item.snippet?.title,
    description: item.snippet?.description,
    author: item.snippet?.channelTitle,
    channelId: item.snippet?.channelId,
    createdAt: item.snippet?.publishedAt,
    thumbnails: item.snippet?.thumbnails,
    privacyStatus: item.status?.privacyStatus,
    totalItems: item.contentDetails?.itemCount,
    url: `https://www.youtube.com/playlist?list=${playlistId}`,
    videos: entries.items.map(({ snippet, contentDetails, status }) => {
      const videoId = contentDetails?.videoId;
      return {
        videoId, title: snippet?.title, channel: snippet?.videoOwnerChannelTitle, channelId: snippet?.videoOwnerChannelId,
        position: snippet?.position, addedAt: snippet?.publishedAt, publishedAt: contentDetails?.videoPublishedAt,
        thumbnails: snippet?.thumbnails, privacyStatus: status?.privacyStatus,
        url: typeof videoId === "string" ? watchUrl(videoId) : undefined,
      };
    }),
    nextPageToken: entries.nextPageToken,
    hasMore: Boolean(entries.nextPageToken),
  };
}

function officialComment(id: unknown, snippet: Record<string, unknown>, replyCount?: unknown) {
  return {
    id, text: snippet.textOriginal ?? snippet.textDisplay, author: snippet.authorDisplayName,
    authorChannelId: record(snippet.authorChannelId).value, authorUrl: snippet.authorChannelUrl,
    authorAvatarUrl: snippet.authorProfileImageUrl, likeCount: snippet.likeCount,
    publishedAt: snippet.publishedAt, updatedAt: snippet.updatedAt, replyCount,
  };
}

export async function getOfficialComments(
  key: string, videoId: string, order: "top" | "newest", limit: number, parentId?: string,
) {
  if (parentId) {
    const { items } = await list(key, "commentThreads", { part: "snippet", id: parentId });
    const thread = items.find((item) => item.snippet?.videoId === videoId
      && record(item.snippet.topLevelComment).id === parentId);
    if (!thread) throw new YouTubeFailure("comment_unavailable", "YouTube did not return this comment for the video.");
  }
  const results = [];
  let nextPageToken: string | undefined;
  do {
    const result: z.infer<typeof page> | undefined = await list(key, parentId ? "comments" : "commentThreads", {
      part: "snippet", textFormat: "plainText", maxResults: String(Math.min(100, limit - results.length)),
      videoId: parentId ? undefined : videoId,
      parentId,
      order: parentId ? undefined : order === "top" ? "relevance" : "time",
      pageToken: nextPageToken,
    }).catch((error: unknown) => {
      if (error instanceof YouTubeFailure && error.code === "comments_disabled") return undefined;
      throw error;
    });
    if (!result) return { videoId, status: "disabled", comments: [], hasMore: false };
    for (const { id, snippet = {} } of result.items) {
      if (parentId) {
        if (snippet.parentId === parentId) results.push(officialComment(id, snippet));
      } else {
        const top = record(snippet.topLevelComment);
        results.push(officialComment(top.id, record(top.snippet), snippet.totalReplyCount));
      }
    }
    nextPageToken = result.nextPageToken;
    if (!result.items.length || (parentId && !results.length)) break;
  } while (nextPageToken && results.length < limit);
  return parentId
    ? { videoId, commentId: parentId, replies: results, hasMore: Boolean(nextPageToken) }
    : { videoId, status: "available", comments: results, hasMore: Boolean(nextPageToken) };
}
