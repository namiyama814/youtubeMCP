import { z } from "zod";
import { watchUrl, YouTubeFailure } from "./youtube.ts";

const chartResponse = z.object({
  items: z.array(z.object({
    id: z.string(),
    snippet: z.object({
      title: z.string(),
      channelId: z.string(),
      channelTitle: z.string(),
      publishedAt: z.string(),
    }),
    statistics: z.object({
      viewCount: z.string().optional(),
      likeCount: z.string().optional(),
    }).optional(),
  })),
  nextPageToken: z.string().optional(),
});

export async function getTrendingVideos(
  apiKey: string | undefined, region: string, category: string | undefined, limit: number, pageToken?: string,
) {
  if (!apiKey) {
    throw new YouTubeFailure("api_key_required", "Configure YOUTUBE_DATA_API_KEY to enable YouTube's mostPopular chart.");
  }

  const url = new URL("https://www.googleapis.com/youtube/v3/videos");
  url.search = new URLSearchParams({
    part: "snippet,statistics", chart: "mostPopular", regionCode: region, maxResults: String(limit),
  }).toString();
  if (category) url.searchParams.set("videoCategoryId", category);
  if (pageToken) url.searchParams.set("pageToken", pageToken);
  const response = await fetch(url, {
    headers: { "x-goog-api-key": apiKey },
    redirect: "manual",
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) {
    throw new YouTubeFailure("chart_unavailable", `YouTube Data API returned HTTP ${response.status} for the requested chart.`);
  }
  const parsed = chartResponse.safeParse(await response.json());
  if (!parsed.success) {
    throw new YouTubeFailure("upstream_response_changed", "YouTube returned an unexpected chart response.");
  }
  return {
    chart: "mostPopular",
    region,
    category,
    nextPageToken: parsed.data.nextPageToken,
    videos: parsed.data.items.map(({ id, snippet, statistics }) => ({
      videoId: id,
      url: watchUrl(id),
      title: snippet.title,
      channel: snippet.channelTitle,
      channelId: snippet.channelId,
      publishedAt: snippet.publishedAt,
      viewCount: statistics?.viewCount,
      likeCount: statistics?.likeCount,
    })),
  };
}
