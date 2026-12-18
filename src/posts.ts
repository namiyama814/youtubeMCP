import { Innertube, Utils, YTNodes, type APIResponseTypes } from "youtubei.js/cf-worker";
import { collectComments, watchUrl, YouTubeFailure } from "./youtube.ts";

const postIdPattern = /^Ug[A-Za-z0-9_-]{8,100}$/;

export function parsePost(input: string): string | undefined {
  if (postIdPattern.test(input)) return input;
  try {
    const url = new URL(input);
    if (!["https:", "http:"].includes(url.protocol) || url.username || url.password || url.port
      || !["youtube.com", "www.youtube.com", "m.youtube.com"].includes(url.hostname)) return;
    const id = /^\/post\/([^/]+)\/?$/.exec(url.pathname)?.[1] ?? url.searchParams.get("lb");
    if (id && postIdPattern.test(id)) return id;
  } catch {
    return undefined;
  }
}

function summarizePost(post: InstanceType<typeof YTNodes.BackstagePost> | InstanceType<typeof YTNodes.SharedPost>) {
  return {
    postId: post.id,
    url: `https://www.youtube.com/post/${post.id}`,
    text: post.content?.toString(),
    publishedTime: post.published?.toString(),
    author: post.author?.name,
    channelId: post.author?.id,
    authorAvatarUrl: post.author?.best_thumbnail?.url,
  };
}

export async function getPost(youtube: Innertube, postId: string, sort: "top" | "newest", limit: number) {
  const url = `https://www.youtube.com/post/${postId}`;
  const endpoint = await youtube.resolveURL(url);
  if (endpoint.payload.browseId !== "FEpost_detail") {
    throw new YouTubeFailure("post_unavailable", "YouTube did not resolve a public community post.");
  }
  const page: APIResponseTypes.IBrowseResponse = await endpoint.call(youtube.actions, { parse: true });
  const post = page.contents_memo?.getType(YTNodes.BackstagePost, YTNodes.Post, YTNodes.SharedPost)
    .find((candidate) => candidate.id === postId);
  if (!post) throw new YouTubeFailure("post_unavailable", "YouTube returned no public community post.");

  const shared = post.is(YTNodes.SharedPost);
  const attachment = shared ? post.original_post?.attachment : post.attachment;
  const imageGroups = attachment?.is(YTNodes.PostMultiImage)
    ? attachment.images.map(({ image }) => image)
    : attachment?.is(YTNodes.BackstageImage) ? [attachment.image] : undefined;
  const video = attachment?.is(YTNodes.Video, YTNodes.CompactVideo) ? {
    videoId: attachment.video_id, title: attachment.title.toString(), url: watchUrl(attachment.video_id),
  } : undefined;
  const poll = attachment?.is(YTNodes.Poll) ? {
    totalVotes: attachment.total_votes?.toString(),
    choices: attachment.choices.map((choice) => ({
      text: choice.text.toString(), image: choice.image,
      percentage: choice.vote_percentage_if_not_selected?.toString(),
    })),
  } : undefined;

  const likeButton = !shared ? post.action_buttons?.like_button : undefined;
  const result = {
    ...summarizePost(post),
    likeCount: likeButton?.like_count ?? likeButton?.short_like_count ?? likeButton?.text?.toString(),
    images: imageGroups,
    video,
    poll,
    sharedPost: shared && post.original_post ? summarizePost(post.original_post) : undefined,
  };
  if (limit === 0) return result;
  if (!post.author?.id) {
    throw new YouTubeFailure("upstream_response_changed", "YouTube did not disclose the channel ID needed for post comments.");
  }
  try {
    const comments = await youtube.getPostComments(postId, post.author.id, sort === "newest" ? "NEWEST_FIRST" : "TOP_COMMENTS");
    return { ...result, commentStatus: "available", ...await collectComments(comments, limit) };
  } catch (error) {
    if (error instanceof Utils.InnertubeError && error.message === "The comments page did not have any content") {
      return { ...result, commentStatus: "unavailable", comments: [], hasMore: false };
    }
    throw error;
  }
}
