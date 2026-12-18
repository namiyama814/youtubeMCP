import { Innertube, Utils, YTNodes, type APIResponseTypes } from "youtubei.js/cf-worker";
import { z } from "zod";

const videoIdPattern = /^[A-Za-z0-9_-]{11}$/;
const youtubeHosts = new Set(["youtube.com", "www.youtube.com", "m.youtube.com", "music.youtube.com"]);

export function parseVideoId(input: string): string | undefined {
  if (videoIdPattern.test(input)) return input;

  let url: URL;
  try {
    url = new URL(input);
  } catch {
    return undefined;
  }
  if (!["https:", "http:"].includes(url.protocol) || url.username || url.password || url.port) {
    return undefined;
  }

  let id: string | null | undefined;
  if (url.hostname === "youtu.be") {
    id = /^\/([^/]+)\/?$/.exec(url.pathname)?.[1];
  } else if (youtubeHosts.has(url.hostname)) {
    id = url.pathname === "/watch"
      ? url.searchParams.get("v")
      : /^\/shorts\/([^/]+)\/?$/.exec(url.pathname)?.[1];
  }

  return id && videoIdPattern.test(id) ? id : undefined;
}

export function watchUrl(videoId: string) {
  return `https://www.youtube.com/watch?v=${videoId}`;
}

export class YouTubeFailure extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

export async function withYouTube<T>(run: (youtube: Innertube) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new YouTubeFailure("timeout", "YouTube did not respond within 10 seconds."));
      controller.abort();
    }, 10_000);
  });

  async function execute() {
    const youtube = await Innertube.create({
      retrieve_player: false,
      generate_session_locally: true,
      lang: "en",
      fetch: async (input, init) => {
        const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
        const response = await fetch(input, {
          ...init,
          signal: signal ? AbortSignal.any([signal, controller.signal]) : controller.signal,
        });
        if (response.status === 403 || response.status === 429) {
          throw new YouTubeFailure("upstream_restricted", "YouTube restricted the request from this Worker.");
        }
        return response;
      },
    });
    return run(youtube);
  }

  try {
    return await Promise.race([execute(), timeout]);
  } catch (error) {
    if (error instanceof Utils.ParsingError) {
      throw new YouTubeFailure("upstream_response_changed", "YouTube returned an unexpected response format.");
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

export async function searchVideos(youtube: Innertube, query: string, limit: number) {
  let page = await youtube.search(query, { type: "video" });
  const videos = [];
  const seen = new Set<string>();
  for (let pages = 1; pages <= 5; pages++) {
    for (const video of page.videos.filterType(YTNodes.Video)) {
      if (seen.has(video.video_id)) continue;
      seen.add(video.video_id);
      videos.push({
        videoId: video.video_id, title: video.title.toString(), channel: video.author?.name,
        channelId: video.author?.id, url: watchUrl(video.video_id), durationSeconds: video.duration?.seconds,
      });
    }
    if (videos.length >= limit || !page.has_continuation || pages === 5) break;
    page = await page.getContinuation();
  }
  return { videos: videos.slice(0, limit), hasMore: videos.length > limit || page.has_continuation };
}

export async function getVideoInfo(youtube: Innertube, videoId: string, detailed = false) {
  const [info, technical] = await Promise.all([
    youtube.getInfo(videoId),
    detailed ? youtube.getBasicInfo(videoId, { client: "ANDROID" }).catch((error: unknown) => {
      if (error instanceof Utils.InnertubeError || error instanceof YouTubeFailure) return undefined;
      throw error;
    }) : undefined,
  ]);

  checkVideoAvailability(info);
  const video = info.basic_info;
  const streaming = technical?.streaming_data ?? info.streaming_data;
  const formats = [...(streaming?.formats ?? []), ...(streaming?.adaptive_formats ?? [])];
  const captions = technical?.captions?.caption_tracks ?? info.captions?.caption_tracks;
  return {
    videoId,
    title: video.title,
    description: video.short_description,
    channel: video.author,
    channelId: video.channel_id,
    durationSeconds: video.duration,
    viewCount: video.view_count,
    likeCount: video.like_count,
    commentCountDisplay: info.comments_entry_point_header?.comment_count?.toString(),
    thumbnails: video.thumbnail,
    uploadedAt: video.upload_date,
    tags: video.tags ?? video.keywords,
    category: video.category,
    privacyStatus: video.is_private ? "private" : video.is_unlisted ? "unlisted" : undefined,
    embeddable: video.embed ? true : undefined,
    hasCaptions: captions ? captions.length > 0 : technical?.playability_status?.status === "OK" ? false : undefined,
    qualities: [...new Set(formats.flatMap((format) => format.quality_label ? [format.quality_label] : []))],
    projectionTypes: [...new Set(formats.flatMap((format) => format.projection_type ? [format.projection_type] : []))],
    audioTracks: [...new Map(formats.flatMap(({ audio_track: track }) => track ? [[track.id, {
      id: track.id, name: track.display_name, isDefault: track.audio_is_default,
    }] as const] : [])).values()],
    liveStreamingDetails: {
      isLive: video.is_live, isLiveContent: video.is_live_content, isUpcoming: video.is_upcoming,
      startTime: video.start_timestamp, endTime: video.end_timestamp, isDvrEnabled: video.is_live_dvr_enabled,
    },
    publishedAt: video.publish_date,
    url: watchUrl(videoId),
  };
}

class YouTubePlaybackVerification extends YouTubeFailure {
  constructor() {
    super("upstream_restricted", "YouTube requested a verification step.");
  }
}

function checkVideoAvailability(info: Awaited<ReturnType<Innertube["getBasicInfo"]>>) {
  const status = info.playability_status;
  if (/confirm.*bot|unusual traffic/i.test(status?.reason ?? "")) {
    throw new YouTubePlaybackVerification();
  }
  if (!info.basic_info.title) {
    if (status?.status && status.status !== "OK") {
      throw new YouTubeFailure("video_unavailable", "YouTube did not provide public information for this video.");
    }
    throw new YouTubeFailure("upstream_response_changed", "YouTube returned no video metadata.");
  }
}

type CommentView = InstanceType<typeof YTNodes.CommentView>;
type CommentThread = InstanceType<typeof YTNodes.CommentThread>;
type ContinuationItem = InstanceType<typeof YTNodes.ContinuationItem>;

function commentItems(nodes: readonly (CommentView | CommentThread)[]) {
  return nodes.flatMap((node) => {
    const thread = "comment" in node ? node : undefined;
    const comment = "comment" in node ? node.comment : node;
    if (!comment?.content) return [];
    return [{
      id: comment.comment_id,
      text: comment.content.toString(),
      author: comment.author?.name,
      authorChannelId: comment.author?.id,
      authorUrl: comment.author?.url,
      authorAvatarUrl: comment.author?.best_thumbnail?.url,
      isPinned: comment.is_pinned,
      publishedTime: comment.published_time,
      likeCount: comment.like_count,
      replyCount: comment.reply_count,
      hasReplies: thread?.has_replies,
    }];
  });
}

export async function getVideoComments(
  youtube: Innertube,
  videoId: string,
  sort: "top" | "newest",
  limit: number,
  query?: string,
) {
  const sortBy = sort === "newest" ? "NEWEST_FIRST" : "TOP_COMMENTS";
  let page;
  try {
    page = await youtube.getComments(videoId, sortBy);
  } catch (error) {
    if (!(error instanceof Error) || error.message !== "The comments page did not have any content") {
      throw error;
    }
    const info = await youtube.getInfo(videoId);
    checkVideoAvailability(info);
    const teaser = info.comments_entry_point_header?.teaser_content?.toString();
    if (teaser && /^(?:comments are turned off|comments are disabled)\.?$/i.test(teaser)) {
      return { videoId, status: "disabled", comments: [], hasMore: false };
    }
    throw new YouTubeFailure("upstream_response_changed", "YouTube returned no recognizable comments page.");
  }
  return { videoId, status: "available", ...await collectComments(page, limit, query) };
}

export async function collectComments(page: Awaited<ReturnType<Innertube["getComments"]>>, limit: number, query?: string) {
  const normalize = (text: string) => text.normalize("NFKC").toLowerCase();
  const keyword = query === undefined ? undefined : normalize(query);
  const comments: ReturnType<typeof commentItems> = [];
  const seen = new Set<string>();
  let pagesScanned = 0;
  do {
    pagesScanned++;
    for (const comment of commentItems(page.contents)) {
      if (seen.has(comment.id)) continue;
      seen.add(comment.id);
      if (keyword === undefined || normalize(comment.text).includes(keyword)) comments.push(comment);
    }
    if (comments.length >= limit || !page.has_continuation || pagesScanned === 20) break;
    page = await page.getContinuation();
  } while (true);

  return {
    comments: comments.slice(0, limit),
    pagesScanned,
    hasMore: comments.length > limit || page.has_continuation,
  };
}

const channelIdPattern = /^UC[A-Za-z0-9_-]{22}$/;
const handlePattern = /^@[\p{L}\p{M}\p{N}_.・-]{1,100}$/u;

export function parseChannel(input: string): string | undefined {
  if (channelIdPattern.test(input) || handlePattern.test(input)) return input;
  try {
    const url = new URL(input);
    if (!["https:", "http:"].includes(url.protocol) || !youtubeHosts.has(url.hostname)
      || url.username || url.password || url.port) return undefined;
    const username = /^\/(?:user|c)\/([^/]+)\/?$/.exec(url.pathname)?.[1];
    if (username && /^[A-Za-z0-9_.-]{1,100}$/.test(username)) return `https://www.youtube.com${url.pathname}`;
    const id = /^\/channel\/([^/]+)\/?$/.exec(url.pathname)?.[1];
    if (id && channelIdPattern.test(id)) return id;
    const segment = /^\/(@[^/]+)\/?$/.exec(url.pathname)?.[1];
    const handle = segment && decodeURIComponent(segment);
    return handle && handlePattern.test(handle) ? handle : undefined;
  } catch {
    return undefined;
  }
}

export async function resolveChannelId(youtube: Innertube, channel: string): Promise<string> {
  let id: unknown = channel;
  if (channel.startsWith("@") || channel.startsWith("https://www.youtube.com/")) {
    const url = channel.startsWith("@") ? `https://www.youtube.com/@${encodeURIComponent(channel.slice(1))}` : channel;
    id = (await youtube.resolveURL(url)).payload.browseId;
  } else if (!channelIdPattern.test(channel)) {
    const result = await youtube.search(channel, { type: "channel" });
    const normalize = (name: string) => name.normalize("NFKC").toLowerCase();
    const exact = result.channels.filter((item) => normalize(item.author.name) === normalize(channel)
      && channelIdPattern.test(item.id));
    const verified = exact.filter(({ author }) => author.is_verified || author.is_verified_artist);
    const ids = [...new Set((verified.length ? verified : exact).map((item) => item.id))];
    if (ids.length !== 1) {
      throw new YouTubeFailure("channel_name_not_unique", "No unique exact channel name was found. Use a channel ID or @handle.");
    }
    id = ids[0];
  }
  if (typeof id !== "string" || !channelIdPattern.test(id)) {
    throw new YouTubeFailure("channel_unavailable", "YouTube did not resolve a public channel.");
  }
  return id;
}

export async function getChannelInfo(youtube: Innertube, channel: string) {
  const id = await resolveChannelId(youtube, channel);
  const source = await youtube.getChannel(id);
  const { metadata, header } = source;
  if (!metadata.title) {
    throw new YouTubeFailure("channel_unavailable", "YouTube returned no public channel metadata.");
  }
  const pageHeader = header?.is(YTNodes.PageHeader) ? header.content : undefined;
  const tabbedHeader = header?.is(YTNodes.C4TabbedHeader) ? header : undefined;
  const summaries = pageHeader?.metadata?.metadata_rows.flatMap(
    (row) => row.metadata_parts?.flatMap((part) => part.text ? [part.text.toString()] : []) ?? [],
  );
  const about = await source.getAbout().catch((error: unknown) => {
    if (error instanceof Utils.InnertubeError) return undefined;
    throw error;
  });
  const aboutMetadata = about?.is(YTNodes.AboutChannel) ? about.metadata : undefined;
  const legacyAbout = about?.is(YTNodes.ChannelAboutFullMetadata) ? about : undefined;
  return {
    channelId: id,
    title: metadata.title,
    createdAtDisplay: aboutMetadata?.joined_date?.toString() ?? legacyAbout?.joined_date?.toString(),
    country: aboutMetadata?.country ?? legacyAbout?.country?.toString(),
    viewCount: aboutMetadata?.view_count ?? legacyAbout?.view_count?.toString(),
    uploadsPlaylistId: `UU${id.slice(2)}`,
    banner: tabbedHeader?.banner ?? pageHeader?.banner?.image,
    description: metadata.description || aboutMetadata?.description || legacyAbout?.description?.toString() || pageHeader?.description?.description?.toString(),
    subscriberCount: tabbedHeader?.subscribers?.toString() ?? summaries?.find((s) => /\bsubscribers?$/i.test(s)),
    videoCount: tabbedHeader?.videos_count?.toString() ?? summaries?.find((s) => /\bvideos?$/i.test(s)),
    url: `https://www.youtube.com/channel/${id}`,
    handleUrl: metadata.vanity_channel_url,
    avatarUrl: metadata.avatar?.[0]?.url ?? metadata.thumbnail?.[0]?.url,
  };
}

const captionResponse = z.object({
  events: z.array(z.object({
    tStartMs: z.number().nonnegative(),
    dDurationMs: z.number().nonnegative().optional(),
    segs: z.array(z.object({ utf8: z.string() })).optional(),
  })),
});

const captionSegment = z.object({
  startMs: z.number().nonnegative(),
  endMs: z.number().nonnegative().optional(),
  text: z.string(),
});

export const suppliedTranscript = z.object({
  videoId: z.string().regex(videoIdPattern),
  language: z.string().trim().min(1).max(150).optional(),
  segments: z.array(captionSegment.extend({ text: z.string().min(1).max(10_000) })).min(1).max(500),
}).refine(({ segments }) => segments.reduce((total, segment) => total + segment.text.length, 0) <= 250_000,
  "Supply at most 250,000 characters of transcript text.");

async function loadVideoTranscript(youtube: Innertube, videoId: string, language: string | undefined) {
  const clients = ["ANDROID", "IOS", "ANDROID"] as const;
  for (let attempt = 0; ; attempt++) {
    try {
      return await loadCaptionTrack(youtube, videoId, language, clients[attempt]);
    } catch (error) {
      const canRetry = error instanceof YouTubePlaybackVerification
        || (error instanceof YouTubeFailure && error.code === "caption_fetch_failed");
      if (!canRetry || attempt === clients.length - 1) throw error;
    }
  }
}

async function loadCaptionTrack(
  youtube: Innertube,
  videoId: string,
  language: string | undefined,
  client: "ANDROID" | "IOS",
) {
  const info = await youtube.getBasicInfo(videoId, { client });
  checkVideoAvailability(info);
  const tracks = info.captions?.caption_tracks ?? [];
  const availableLanguages = tracks.map((track) => ({
    code: track.language_code,
    name: track.name.toString(),
    autoGenerated: track.kind === "asr",
  }));
  if (!tracks.length) {
    if (info.playability_status?.status && info.playability_status.status !== "OK") {
      throw new YouTubeFailure("video_unavailable", "YouTube did not provide caption tracks for this video.");
    }
    return { videoId, status: "unavailable", availableLanguages, segments: [] };
  }

  const preferred = tracks.find((track) => track.kind !== "asr") ?? tracks[0];
  const matching = language
    ? tracks.filter((track) => track.language_code.toLowerCase() === language.toLowerCase()
      || track.name.toString().toLowerCase() === language.toLowerCase())
    : [preferred];
  const track = matching.find((item) => item.kind !== "asr") ?? matching[0];
  if (!track) {
    return { videoId, status: "language_unavailable", availableLanguages, segments: [] };
  }

  const url = new URL(track.base_url);
  if (url.origin !== "https://www.youtube.com" || url.pathname !== "/api/timedtext" || url.username || url.password) {
    throw new YouTubeFailure("upstream_response_changed", "YouTube returned an unexpected caption URL.");
  }
  url.searchParams.set("fmt", "json3");
  const response = await youtube.session.http.fetch(url, { redirect: "manual" });
  const raw = await response.text();
  if (!raw.trim()) {
    throw new YouTubeFailure("caption_fetch_failed", "YouTube listed captions but returned no caption data.");
  }

  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    throw new YouTubeFailure("upstream_response_changed", "YouTube returned an unexpected caption format.");
  }
  const parsed = captionResponse.safeParse(data);
  if (!parsed.success) {
    throw new YouTubeFailure("upstream_response_changed", "YouTube returned an unexpected caption format.");
  }
  const segments = parsed.data.events.flatMap((event) => {
    const text = event.segs?.map((part) => part.utf8).join("").trim();
    return text ? [{
      startMs: event.tStartMs,
      endMs: event.dDurationMs === undefined ? undefined : event.tStartMs + event.dDurationMs,
      text,
    }] : [];
  });
  if (!segments.length) {
    throw new YouTubeFailure("caption_fetch_failed", "YouTube listed captions but returned no caption segments.");
  }
  return {
    videoId,
    status: "available",
    language: track.language_code,
    autoGenerated: track.kind === "asr",
    availableLanguages,
    segments,
  };
}

export interface TranscriptSearch { query: string; match?: "substring" | "word"; caseSensitive?: boolean; startMs?: number; endMs?: number; context?: number }

export async function getVideoTranscript(
  youtube: Innertube,
  videoId: string,
  language: string | undefined,
  offset: number,
  limit: number,
  search?: string | TranscriptSearch,
) {
  const { segments, ...metadata } = await loadVideoTranscript(youtube, videoId, language);
  return { ...metadata, ...selectTranscript(segments, videoId, offset, limit, search) };
}

export function searchSuppliedTranscript(
  videoId: string, language: string | undefined, offset: number, limit: number, search: TranscriptSearch,
  transcript: z.infer<typeof suppliedTranscript>,
) {
  if (videoId !== transcript.videoId) {
    throw new YouTubeFailure("invalid_transcript", "The supplied transcript belongs to a different video.");
  }
  if (language && transcript.language?.toLowerCase() !== language.toLowerCase()) {
    throw new YouTubeFailure("invalid_transcript", "Use the language code from the supplied transcript.");
  }
  return {
    videoId,
    language: transcript.language,
    status: "available",
    source: "supplied",
    ...selectTranscript(transcript.segments, videoId, offset, limit, search),
  };
}

function selectTranscript(
  segments: z.infer<typeof captionSegment>[],
  videoId: string,
  offset: number,
  limit: number,
  search?: string | TranscriptSearch,
) {
  const options = typeof search === "string" ? { query: search } : search;
  const normalize = (value: string) => {
    const normalized = value.normalize("NFKC");
    return options?.caseSensitive ? normalized : normalized.toLowerCase();
  };
  const segmenter = options?.match === "word" ? new Intl.Segmenter(undefined, { granularity: "word" }) : undefined;
  const wordTokens = (value: string) => [...segmenter!.segment(value)].filter((part) => part.isWordLike).map((part) => part.segment);
  const keyword = options && normalize(options.query);
  const words = options?.match === "word" && keyword ? wordTokens(keyword) : [];
  const withUrl = (segment: typeof segments[number]) => ({
    ...segment, url: `${watchUrl(videoId)}&t=${Math.floor(segment.startMs / 1000)}s`,
  });
  const matching = segments.flatMap((segment, index) => {
    if (options) {
      if (options.startMs !== undefined && (segment.endMs ?? segment.startMs) < options.startMs) return [];
      if (options.endMs !== undefined && segment.startMs > options.endMs) return [];
      const value = normalize(segment.text);
      if (options.match === "word") {
        const tokens = wordTokens(value);
        if (!words.length || !tokens.some((_, start) => words.every((word, i) => tokens[start + i] === word))) return [];
      } else if (!value.includes(keyword!)) return [];
    }
    const context = options?.context ?? 0;
    return [{
      ...withUrl(segment),
      before: context ? segments.slice(Math.max(0, index - context), index).map(withUrl) : undefined,
      after: context ? segments.slice(index + 1, index + context + 1).map(withUrl) : undefined,
    }];
  });
  const selected = matching.slice(offset, offset + limit);
  return {
    segments: selected,
    text: selected.map(({ text }) => text).join("\n"),
    nextOffset: offset + limit < matching.length ? offset + limit : null,
  };
}

export async function getCommentReplies(youtube: Innertube, videoId: string, commentId: string, limit: number) {
  const page = await youtube.getComments(videoId, "TOP_COMMENTS", commentId);
  const thread = page.contents.find(({ comment }) => comment?.comment_id === commentId);
  if (!thread) throw new YouTubeFailure("comment_unavailable", "YouTube did not return this comment for the video.");
  if (!thread.has_replies) return { videoId, commentId, replies: [], hasMore: false };

  const data = thread.comment_replies_data;
  const initial = [...(data?.contents ?? []), ...(data?.sub_threads ?? [])];
  const replies: ReturnType<typeof commentItems> = [];
  const seen = new Set<string>();
  let continuation: ContinuationItem | undefined;
  let nodes = initial;
  for (let pages = 0; pages < 20; pages++) {
    const batch = nodes.filter((node) => node.is(YTNodes.CommentView, YTNodes.CommentThread));
    for (const reply of commentItems(batch)) {
      if (seen.has(reply.id)) continue;
      seen.add(reply.id);
      replies.push(reply);
    }
    continuation = nodes.find((node): node is ContinuationItem => node.is(YTNodes.ContinuationItem));
    if (!continuation || replies.length >= limit || pages === 19) break;
    const endpoint = continuation.button?.endpoint ?? continuation.endpoint;
    const response: APIResponseTypes.INextResponse = await endpoint.call(youtube.actions, { parse: true });
    const items = response.on_response_received_endpoints?.firstOfType(YTNodes.AppendContinuationItemsAction)?.contents;
    if (!items) throw new YouTubeFailure("upstream_response_changed", "YouTube returned an unexpected replies page.");
    nodes = items.filterType(YTNodes.CommentView, YTNodes.CommentThread, YTNodes.ContinuationItem);
  }
  if (!replies.length && !continuation && !initial.length) {
    throw new YouTubeFailure("upstream_response_changed", "YouTube returned no recognizable reply data.");
  }
  return { videoId, commentId, replies: replies.slice(0, limit), hasMore: Boolean(continuation) || replies.length > limit };
}
