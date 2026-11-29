import Post from "../models/Post.js";
import { escapeRegex } from "../utils/userSearch.js";
import Repost from "../models/Repost.js";
import { getPromotedPostsForFeed } from "../controllers/promotedPostController.js";
import User from "../models/User.js";
import Comment from "../models/Comment.js";
import Notification from "../models/Notification.js";
import cloudinary from "../utils/cloudinary.js";
import { publicIdFromImageUrl } from "../utils/cloudinaryAsset.js";
import { io, emitToUser, emitToFollowersOf } from "../socket/socket.js";
import {
  getOrSetCache,
  invalidateCache,
  getFeedCacheKey,
  invalidateFeedCache,
} from "../utils/redis.js";
import { listFollowingIds } from "../services/followService.js";
import {
  canViewPost,
  isRepostable,
  PUBLIC_ONLY_FILTER,
  PUBLISHED_FILTER,
  feedVisibilityFilter,
  listActiveSubscribedCreatorIds,
  listActiveSubscriberIds,
  POST_PRIVACY,
} from "../services/postVisibilityService.js";
import { getMutedIds, hasMuted } from "../services/muteService.js";
import {
  getBlockedEitherWayIds,
  isBlockedEitherWay,
} from "../services/blockService.js";
import { getForYouCandidates } from "../services/forYouService.js";
import { runPreModeration } from "../services/preModerationService.js";
import { backfillAltText } from "../services/altTextService.js";
import {
  isExplicitlyFollowingHashtag,
  followHashtag,
  unfollowHashtag,
  listExplicitlyFollowedHashtags,
} from "../services/hashtagFollowService.js";
import { checkEngagementVelocity } from "../services/engagementVelocityService.js";
import {
  parseSearchFilters,
  dateRangeFilter,
  hasMediaFilter,
} from "../services/searchService.js";
import { extractHashtags, extractMentions } from "../utils/textParser.js";
import {
  getCharLimit,
  canSchedule,
  canPostSubscribersOnly,
  canEditPost,
  getEditWindowMs,
  POST_EDIT_COOLDOWN_MS,
} from "../utils/tierLimits.js";
import { isFeatureEnabled } from "../services/featureFlagService.js";
import {
  hasLiked,
  getLikedPostIds,
  createLikeEdge,
  removeLikeEdge,
  removeAllLikesForPost,
} from "../services/likeService.js";
import {
  getUserReaction,
  getReactionSummary,
  getReactionSummaries,
  getUserReactions,
  setReaction,
  removeReaction,
  removeAllReactionsForTarget,
  REACTION_EMOJIS,
} from "../services/reactionService.js";
import {
  getBookmarkedPostIds,
  createBookmarkEdge,
  removeBookmarkEdge,
  removeAllBookmarksForPost,
  listBookmarkedPosts,
} from "../services/bookmarkService.js";
import {
  hasReposted,
  getRepostedPostIds,
  getRepostCounts,
  createRepostEdge,
  removeRepostEdge,
  removeAllRepostsForPost,
} from "../services/repostService.js";

// ── normalizeImages ────────────────────────────────────────────────────────
// Legacy posts stored images as plain strings; the schema now expects
// { url, altText } subdocuments. Mongoose silently drops string elements
// when it tries to cast them into the subdocument shape, so we must
// normalize at serialization time (after spreading _doc) rather than
// relying on schema coercion. Safe to call on already-migrated arrays.
export const normalizeImages = (images) => {
  if (!Array.isArray(images)) return [];
  return images.map((img) =>
    typeof img === "string"
      ? { url: img, altText: "" }
      : { url: img?.url ?? "", altText: img?.altText ?? "" },
  );
};

// CREATE POST — images arrive as Cloudinary URLs from the signed browser
// upload flow (see createImageUploadSignature). The frontend uploads
// directly to Cloudinary and sends the resulting secure_urls here.
export const createPost = async (req, res) => {
  try {
    const { text, privacy, scheduledFor, commentsDisabled } = req.body;
    const bodyImages = Array.isArray(req.body.images) ? req.body.images : [];

    // Tier-based char limit — the zod schema only caps at the staff
    // ceiling; the user's real limit depends on their verification tier.
    const charLimit = getCharLimit(req.user);
    if (text && text.length > charLimit) {
      return res.status(400).json({
        message: `Your account tier allows posts up to ${charLimit} characters.`,
      });
    }

    // Subscribers-only posts are a creator-tier feature (same rule as
    // setPostPrivacy). The schema accepts the value; the tier is checked here.
    if (privacy === POST_PRIVACY.SUBSCRIBERS && !canPostSubscribersOnly(req.user)) {
      return res.status(403).json({
        message: "Subscribers-only posts require a creator account.",
        code: "SUBSCRIBERS_ONLY_UNAVAILABLE",
      });
    }

    // New subscriber-only posts are blocked while subscriptions are switched
    // off (existing ones stay readable by still-active subscribers).
    if (
      privacy === POST_PRIVACY.SUBSCRIBERS &&
      !(await isFeatureEnabled("subscriptions"))
    ) {
      return res.status(403).json({
        message: "Subscriber-only posts are currently unavailable.",
        code: "FEATURE_DISABLED",
        feature: "subscriptions",
      });
    }

    // Scheduling is a verified-tier feature.
    if (scheduledFor && !canSchedule(req.user)) {
      return res.status(403).json({
        message: "Scheduling posts requires a verified account.",
        code: "SCHEDULING_UNAVAILABLE",
      });
    }

    if (!text?.trim() && bodyImages.length === 0) {
      return res.status(400).json({
        message: "Post must contain text or image",
      });
    }

    if (bodyImages.length > 4) {
      return res.status(400).json({ message: "Max 4 images per post" });
    }

    let imageUrls = [];

    if (bodyImages.length > 0) {
      const cloudName = process.env.CLOUDINARY_CLOUD_NAME;
      const allowedPrefix = `https://res.cloudinary.com/${cloudName}/`;
      const POST_IMAGE_FOLDER = "tronites_posts";
      const valid = bodyImages.every(
        (item) =>
          item &&
          typeof item.url === "string" &&
          item.url.startsWith(allowedPrefix) &&
          typeof item.publicId === "string" &&
          item.publicId.startsWith(`${POST_IMAGE_FOLDER}/`),
      );
      if (!valid) {
        return res.status(400).json({ message: "Invalid image URL" });
      }
      imageUrls = bodyImages.map((item) => ({
        url: item.url,
        altText: (item.altText || "").trim().slice(0, 200),
      }));
    }

    const scheduledForDate = scheduledFor ? new Date(scheduledFor) : null;

    const post = await Post.create({
      user: req.user._id,
      text,
      privacy,
      images: imageUrls,
      commentsDisabled: commentsDisabled === true,
      hashtags: extractHashtags(text),
      ...(scheduledForDate ? { scheduledFor: scheduledForDate } : {}),
    });
    const populatedPost = await post.populate(
      "user",
      "name username profilePic verifications isVerified",
    );

    // Notify mentioned users (skip self-mentions, blocked relationships,
    // and anyone who's muted the poster). Best-effort — a failure here
    // shouldn't fail the post creation, which has already succeeded by
    // this point.
    try {
      const mentionedUsernames = extractMentions(text);
      if (mentionedUsernames.length) {
        const mentionedUsers = await User.find({
          username: { $in: mentionedUsernames },
          _id: { $ne: req.user._id },
        }).select("_id");

        const blockedIds = await getBlockedEitherWayIds(req.user._id);

        await Promise.all(
          mentionedUsers
            .filter(
              (mentionedUser) => !blockedIds.has(mentionedUser._id.toString()),
            )
            .map(async (mentionedUser) => {
              // A mute is one-directional and only affects the muter's
              // own feed/notifications, not the sender's ability to
              // notify — check from the recipient's side: has the
              // person being mentioned muted the poster?
              if (await hasMuted(mentionedUser._id, req.user._id)) return;

              // Don't notify someone who can't open the post (only-me,
              // followers-only to a non-follower, subscribers-only to a
              // non-subscriber) — the link would 404 and the notification
              // itself would reveal a private post exists.
              if (!(await canViewPost(mentionedUser._id, post))) return;

              const newNotif = await Notification.create({
                recipient: mentionedUser._id,
                sender: req.user._id,
                type: "mention",
                post: post._id,
              });
              const populatedNotif = await newNotif.populate(
                "sender",
                "name username profilePic verifications isVerified",
              );
              emitToUser(mentionedUser._id, "newNotification", populatedNotif);
            }),
        );
      }
    } catch (mentionError) {
      console.error("Mention notification error:", mentionError.message);
    }

    // Invalidate feed cache for author's followers
    // Scheduled posts are hidden until the cron publishes them — do not
    // invalidate caches or emit to followers yet. The response still
    // carries the full post so the frontend can show it on the
    // Scheduled Posts page immediately.
    if (!scheduledForDate) {
      invalidateFeedCache(req.user._id);
      invalidateCache(`profile-posts:${req.user._id}:*`);
      invalidateCache(`mediakit:${req.user._id}`);
    }

    // Phase 7 (roadmap 3.2) — fire-and-forget pre-moderation pass. Never
    // awaited: a slow or failed heuristics check must not delay the
    // response the post has already earned.
    runPreModeration({
      targetType: "post",
      target: post,
      author: req.user,
    }).catch((err) =>
      console.error("Pre-moderation dispatch failed:", err.message),
    );

    // Phase 7+ — auto alt-text (accessibility + SEO). Fire-and-forget,
    // same reasoning as pre-moderation above: a slow/down AI provider
    // must never delay the response. Only fills images the author left
    // blank (see services/altTextService.js).
    if (imageUrls.length > 0) {
      backfillAltText({ postId: post._id, images: imageUrls }).catch((err) =>
        console.error("Alt-text backfill dispatch failed:", err.message),
      );
    }

    // Send response FIRST before real-time socket emissions.
    // Wrap in { post } so the frontend can access postRes.data.post._id
    // for both scheduled and immediate posts consistently.
    res.status(201).json({ post: populatedPost });

    // Real-time post feed update for followers — skip entirely for
    // scheduled posts (they are not live yet).
    if (!scheduledForDate) {
      try {
        await emitNewPostToAudience(req.user._id, post.privacy, populatedPost);
      } catch (socketError) {
        console.error("Real-time feed emission error:", socketError);
      }
    }
  } catch (error) {
    console.error("CREATE POST ERROR NAME:", error.name);
    console.error("CREATE POST ERROR MSG:", error.message);
    console.error("CREATE POST ERROR FULL:", error);
    res.status(500).json({ message: error.message });
  }
};

// ─── Signed browser upload (Option B) ───────────────────────────────────────
// The frontend uploads media directly to Cloudinary (no Redis, no backend
// bandwidth). The backend only generates a signed upload request — the
// signature is an HMAC of the upload params + timestamp using the API
// secret, which never leaves the server. Cloudinary validates the
// signature before accepting the upload, so users can't upload to
// arbitrary folders or with arbitrary transformations.

const MAX_VIDEO_DURATION_SECONDS = 60; // keep in sync with tronites/src/services/videoUpload.js

// Generates signed upload params for a single image. The frontend calls
// this once per post (with the image count), then uploads each image
// directly to Cloudinary using the returned signature.
export const createImageUploadSignature = async (req, res) => {
  try {
    const timestamp = Math.round(Date.now() / 1000);
    const folder = "tronites_posts";
    const transformation = "w_1600,h_1600,c_limit,q_auto,f_auto";

    // Params that must be signed — Cloudinary rejects the upload if the
    // signature doesn't match these exact values.
    const paramsToSign = {
      timestamp,
      folder,
      transformation,
    };

    const signature = cloudinary.utils.api_sign_request(
      paramsToSign,
      process.env.CLOUDINARY_API_SECRET,
    );

    res.status(200).json({
      signature,
      timestamp,
      apiKey: process.env.CLOUDINARY_API_KEY,
      cloudName: process.env.CLOUDINARY_CLOUD_NAME,
      folder,
      transformation,
    });
  } catch (error) {
    console.error("CREATE IMAGE SIGNATURE ERROR:", error.message);
    res.status(500).json({ message: error.message });
  }
};

// Returns signed upload params for a direct browser video upload (the
// custom uploader replaces the old Cloudinary Upload Widget — see
// frontend/src/services/videoUpload.js). No post shell is created here:
// unlike the old webhook-driven flow, the frontend uploads first and
// only then calls POST /posts/video with the finished asset, so a post
// can never exist in a half-uploaded state. Eager is synchronous (no
// eager_async), so Cloudinary's upload response itself contains the
// trimmed/transformed MP4 URL — no webhook round-trip needed at all,
// which also removes the BACKEND_PUBLIC_URL requirement.
export const createVideoUploadSignature = async (req, res) => {
  try {
    const timestamp = Math.round(Date.now() / 1000);
    const folder = "tronites_videos";
    const eager = `so_0,du_${MAX_VIDEO_DURATION_SECONDS},f_mp4,vc_h264,q_auto`;

    // Params that must be signed — Cloudinary rejects the upload if the
    // signature doesn't match these exact values. The frontend must send
    // exactly these params (plus file/api_key/timestamp) and nothing else.
    const paramsToSign = { timestamp, folder, eager };

    const signature = cloudinary.utils.api_sign_request(
      paramsToSign,
      process.env.CLOUDINARY_API_SECRET,
    );

    res.status(200).json({
      signature,
      timestamp,
      apiKey: process.env.CLOUDINARY_API_KEY,
      cloudName: process.env.CLOUDINARY_CLOUD_NAME,
      folder,
      eager,
    });
  } catch (error) {
    console.error("CREATE VIDEO SIGNATURE ERROR:", error.message);
    res.status(500).json({ message: error.message });
  }
};

// CREATE VIDEO POST — called by the custom uploader AFTER the video has
// been uploaded directly to Cloudinary from the browser (signed via
// createVideoUploadSignature above). Because the upload response already
// contains the transformed asset (synchronous eager), the post is created
// fully "ready" in one shot — there is no processing state, no webhook,
// and therefore no way for a post to get stuck or be orphaned.
export const createVideoPost = async (req, res) => {
  try {
    const { text, video, privacy, scheduledFor, commentsDisabled } = req.body;
    const { publicId, url, durationSeconds } = video;

    // Tier-based char limit (see createPost).
    const charLimit = getCharLimit(req.user);
    if (text && text.length > charLimit) {
      return res.status(400).json({
        message: `Your account tier allows posts up to ${charLimit} characters.`,
      });
    }

    // Subscribers-only posts are a creator-tier feature (same rule as
    // setPostPrivacy). The schema accepts the value; the tier is checked here.
    if (privacy === POST_PRIVACY.SUBSCRIBERS && !canPostSubscribersOnly(req.user)) {
      return res.status(403).json({
        message: "Subscribers-only posts require a creator account.",
        code: "SUBSCRIBERS_ONLY_UNAVAILABLE",
      });
    }

    // New subscriber-only posts are blocked while subscriptions are switched
    // off (existing ones stay readable by still-active subscribers).
    if (
      privacy === POST_PRIVACY.SUBSCRIBERS &&
      !(await isFeatureEnabled("subscriptions"))
    ) {
      return res.status(403).json({
        message: "Subscriber-only posts are currently unavailable.",
        code: "FEATURE_DISABLED",
        feature: "subscriptions",
      });
    }

    // Scheduling is a verified-tier feature.
    if (scheduledFor && !canSchedule(req.user)) {
      return res.status(403).json({
        message: "Scheduling posts requires a verified account.",
        code: "SCHEDULING_UNAVAILABLE",
      });
    }

    // Validate the asset belongs to our Cloudinary account and folder —
    // same arbitrary-URL-injection defense as image posts in createPost.
    const cloudName = process.env.CLOUDINARY_CLOUD_NAME;
    const allowedPrefix = `https://res.cloudinary.com/${cloudName}/video/upload/`;
    if (
      typeof url !== "string" ||
      !url.startsWith(allowedPrefix) ||
      typeof publicId !== "string" ||
      !publicId.startsWith("tronites_videos/")
    ) {
      return res.status(400).json({ message: "Invalid video URL" });
    }

    // Idempotency: the client retries this call on timeouts/network drops, so
    // a first attempt may already have landed. Return that post instead of
    // creating a duplicate.
    const existing = await Post.findOne({
      user: req.user._id,
      "video.publicId": publicId,
    }).populate("user", "name username profilePic verifications isVerified");
    if (existing) return res.status(200).json({ post: existing });

    // Thumbnail derivation: Cloudinary can generate a jpg frame from any
    // timestamp via a delivery URL — this constructs one at the 1-second
    // mark without a second upload/job. The eager MP4 URL already carries
    // its transformation segment (/upload/so_0,du_60,f_mp4,...), so that
    // segment must be REPLACED with so_1,f_jpg — blindly inserting another
    // segment in front of it would chain f_jpg with f_mp4 and produce a
    // broken image.
    const eagerSegment = `/upload/${`so_0,du_${MAX_VIDEO_DURATION_SECONDS},f_mp4,vc_h264,q_auto`}/`;
    let thumbnailUrl = url.replace(eagerSegment, "/upload/so_1,f_jpg/");
    if (!thumbnailUrl.includes("so_1,f_jpg")) {
      // Fallback: raw (non-eager) secure_url — insert after /upload/.
      thumbnailUrl = url.replace("/upload/", "/upload/so_1,f_jpg/");
    }
    thumbnailUrl = thumbnailUrl.replace(/\.mp4$/, ".jpg");

    const scheduledForDate = scheduledFor ? new Date(scheduledFor) : null;

    const post = await Post.create({
      user: req.user._id,
      text,
      privacy,
      commentsDisabled: commentsDisabled === true,
      hashtags: extractHashtags(text),
      video: {
        publicId,
        url,
        thumbnailUrl,
        durationSeconds: durationSeconds || null,
        status: "ready",
      },
      ...(scheduledForDate ? { scheduledFor: scheduledForDate } : {}),
    });

    // Notify mentioned users (skip self-mentions, blocked relationships,
    // and anyone who's muted the poster). Best-effort — same as createPost.
    try {
      const mentionedUsernames = extractMentions(text);
      if (mentionedUsernames.length) {
        const mentionedUsers = await User.find({
          username: { $in: mentionedUsernames },
          _id: { $ne: req.user._id },
        }).select("_id");

        const blockedIds = await getBlockedEitherWayIds(req.user._id);

        await Promise.all(
          mentionedUsers
            .filter(
              (mentionedUser) => !blockedIds.has(mentionedUser._id.toString()),
            )
            .map(async (mentionedUser) => {
              if (await hasMuted(mentionedUser._id, req.user._id)) return;

              // Don't notify someone who can't open the post (only-me,
              // followers-only to a non-follower, subscribers-only to a
              // non-subscriber) — the link would 404 and the notification
              // itself would reveal a private post exists.
              if (!(await canViewPost(mentionedUser._id, post))) return;

              const newNotif = await Notification.create({
                recipient: mentionedUser._id,
                sender: req.user._id,
                type: "mention",
                post: post._id,
              });
              const populatedNotif = await newNotif.populate(
                "sender",
                "name username profilePic verifications isVerified",
              );
              emitToUser(mentionedUser._id, "newNotification", populatedNotif);
            }),
        );
      }
    } catch (mentionError) {
      console.error("Mention notification error:", mentionError.message);
    }

    // Scheduled posts are hidden until the cron publishes them — same
    // reasoning as createPost above.
    if (!scheduledForDate) {
      invalidateFeedCache(req.user._id);
      invalidateCache(`profile-posts:${req.user._id}:*`);
    }

    // Phase 7 (roadmap 3.2) — fire-and-forget pre-moderation pass, same
    // as createPost. Video posts were previously bypassing this entirely.
    runPreModeration({
      targetType: "post",
      target: post,
      author: req.user,
    }).catch((err) =>
      console.error("Pre-moderation dispatch failed:", err.message),
    );

    const populatedPost = await post.populate(
      "user",
      "name username profilePic verifications isVerified",
    );
    res.status(201).json({ post: populatedPost });

    // Real-time post feed update for followers. Skip for scheduled posts.
    if (!scheduledForDate)
      try {
        await emitNewPostToAudience(req.user._id, post.privacy, populatedPost);
      } catch (socketError) {
        console.error("Real-time feed emission error:", socketError);
      }
  } catch (error) {
    console.error("CREATE VIDEO POST ERROR:", error.message);
    res.status(500).json({ message: error.message });
  }
};

// EDIT POST (text-only — images are fixed after posting)
// Two tier-aware gates:
//   1. Editing is a VERIFIED-tier feature — unverified accounts can't edit
//      at all (canEditPost).
//   2. Each tier has an edit WINDOW measured from post creation (staff =
//      unlimited). On top of that, a flat 5-minute cooldown runs between
//      successive edits — editedAt starts null so the first edit of any
//      given post is never blocked by the cooldown.
export const editPost = async (req, res) => {
  try {
    const post = await Post.findById(req.params.id);

    if (!post) {
      return res.status(404).json({ message: "Post not found" });
    }

    if (post.user.toString() !== req.user._id.toString()) {
      return res.status(403).json({ message: "Not authorized" });
    }

    if (!canEditPost(req.user)) {
      return res.status(403).json({
        message: "Editing posts requires a verified account.",
        code: "EDITING_UNAVAILABLE",
      });
    }

    const editWindowMs = getEditWindowMs(req.user);
    if (
      editWindowMs !== Infinity &&
      Date.now() - post.createdAt.getTime() >= editWindowMs
    ) {
      return res.status(403).json({
        message: "The edit window for this post has closed.",
        code: "EDIT_WINDOW_CLOSED",
      });
    }

    if (post.editedAt) {
      const elapsed = Date.now() - post.editedAt.getTime();
      if (elapsed < POST_EDIT_COOLDOWN_MS) {
        const nextAllowed = new Date(
          post.editedAt.getTime() + POST_EDIT_COOLDOWN_MS,
        );
        return res.status(429).json({
          message: "You can only edit a post once every 5 minutes",
          nextAllowedAt: nextAllowed,
        });
      }
    }

    const { text } = req.body;

    // Real per-tier char limit on the edited text too.
    const charLimit = getCharLimit(req.user);
    if (text && text.length > charLimit) {
      return res.status(400).json({
        message: `Your account tier allows posts up to ${charLimit} characters.`,
      });
    }

    // images, video, and privacy are immutable after posting — reject
    // explicitly so the client knows the update did NOT take effect,
    // rather than silently succeeding with no change.
    if (
      req.body.images !== undefined ||
      req.body.video !== undefined ||
      req.body.privacy !== undefined
    ) {
      return res.status(400).json({
        message: "images, video, and privacy cannot be changed after posting",
      });
    }

    const hasImages = (post.images?.length || 0) > 0;

    if (!text?.trim() && !hasImages) {
      return res.status(400).json({
        message: "Post must contain text or image",
      });
    }

    const oldMentions = new Set(extractMentions(post.text));

    post.text = text;
    post.hashtags = extractHashtags(text);
    post.edited = true;
    post.editedAt = new Date();
    await post.save();

    // Phase 7 (roadmap 3.2) — re-run pre-moderation on the edited text.
    // Previously only createPost triggered this, so an edit that added
    // a slur/spam etc. after the fact never got flagged. The report
    // upsert is keyed on {system, targetType, targetId}, so this merges
    // into any existing open system report for the post instead of
    // duplicating it.
    runPreModeration({
      targetType: "post",
      target: post,
      author: req.user,
    }).catch((err) =>
      console.error("Pre-moderation dispatch failed:", err.message),
    );

    const populatedPost = await post.populate(
      "user",
      "name username profilePic verifications isVerified",
    );

    // Notify newly-added mentions only — re-notifying every mention on
    // every edit would spam anyone already mentioned pre-edit.
    try {
      const newMentions = extractMentions(text).filter(
        (username) => !oldMentions.has(username),
      );
      if (newMentions.length) {
        const mentionedUsers = await User.find({
          username: { $in: newMentions },
          _id: { $ne: req.user._id },
        }).select("_id");

        const blockedIds = await getBlockedEitherWayIds(req.user._id);

        await Promise.all(
          mentionedUsers
            .filter(
              (mentionedUser) => !blockedIds.has(mentionedUser._id.toString()),
            )
            .map(async (mentionedUser) => {
              if (await hasMuted(mentionedUser._id, req.user._id)) return;

              // Don't notify someone who can't open the post (only-me,
              // followers-only to a non-follower, subscribers-only to a
              // non-subscriber) — the link would 404 and the notification
              // itself would reveal a private post exists.
              if (!(await canViewPost(mentionedUser._id, post))) return;

              const newNotif = await Notification.create({
                recipient: mentionedUser._id,
                sender: req.user._id,
                type: "mention",
                post: post._id,
              });
              const populatedNotif = await newNotif.populate(
                "sender",
                "name username profilePic verifications isVerified",
              );
              emitToUser(mentionedUser._id, "newNotification", populatedNotif);
            }),
        );
      }
    } catch (mentionError) {
      console.error("Edit mention notification error:", mentionError.message);
    }

    invalidateFeedCache(req.user._id);
    invalidateCache(`profile-posts:${req.user._id}:*`);
    invalidateCache(`mediakit:${req.user._id}`);

    res.status(200).json(populatedPost);

    try {
      io.to(`post_${post._id}`).emit("postUpdated", {
        postId: post._id,
        text: post.text,
        hashtags: post.hashtags,
        edited: true,
        editedAt: post.editedAt,
      });
    } catch (socketError) {
      console.error("Edit post emission error:", socketError);
    }
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// Stuck-post cleanup: a video post can be left in "processing" forever
// if the Cloudinary webhook never fires (e.g. the notification_url was
// unreachable, or the eager transformation silently failed). This
// fire-and-forget sweep marks any post stuck in "processing" for more
// than STALE_PROCESSING_MS as "failed" so the feed shows a clear error
// state instead of an infinite spinner. Runs on each feed fetch (cheap:
// one indexed query) and never blocks the response.
const STALE_PROCESSING_MS = 10 * 60 * 1000; // 10 minutes

const markStaleProcessingVideosAsFailed = async () => {
  try {
    const cutoff = new Date(Date.now() - STALE_PROCESSING_MS);
    await Post.updateMany(
      {
        "video.status": "processing",
        updatedAt: { $lt: cutoff },
      },
      { $set: { "video.status": "failed" } },
    );
  } catch (err) {
    console.error("Stale video cleanup error:", err.message);
  }
};

// GET PERSONALIZED FEED POSTS
// GET PERSONALIZED FEED POSTS
//
// Cursor-based (keyset) pagination on _id, not offset/skip. With skip(),
// (a) skip() gets slow scanning past N discarded docs on large
// collections, and (b) a post created between two page fetches shifts
// every subsequent page by one, so page 2 duplicates page 1's last item.
// _id is ObjectId, which is monotonically increasing with createdAt for
// this app's insert pattern, so `_id < cursor` is equivalent to
// `createdAt < cursor's createdAt` but is a single indexed inequality
// instead of a skip — correct regardless of inserts happening mid-scroll.
//
// Feed items now come from TWO sources merged into one timeline:
//   1. Posts authored by feedUsers — ordinary text/image/video posts.
//   2. Repost edges BY feedUsers, of EITHER kind:
//        - plain repost (isQuote: false) -> rendered as the original
//          post with a "Reposted by X" header, no separate body.
//        - quote (isQuote: true) -> rendered as its own item with the
//          quoter's text/hashtags PLUS the embedded original
//          (`quoteOf`) below it. A quote is NOT a Post document (see
//          models/Repost.js) — it only has feed-item shape here, at
//          read time, by merging the Repost edge's own text with its
//          populated `post` reference.
// The merge cursor is a single ISO string (`before`) compared against
// each source's own timestamp field (Post.createdAt for source 1,
// Repost.createdAt for source 2) — not a compound cursor — because
// both sources sort on "when did this enter the feed", which for a
// repost/quote is the repost/quote time, not the original post's
// createdAt. This keeps a single-field keyset cursor intact while
// letting a stale repost of an old post surface at its own recency.
// Push a new post to exactly the people allowed to see it: followers for
// public/followers posts, active subscribers for subscribers-only posts, and
// nobody for only-me. A subscribers-only post's content is never sent to
// the followers room.
const emitNewPostToAudience = async (authorId, privacy, payload) => {
  if (privacy === POST_PRIVACY.ONLY_ME) return;
  if (privacy === POST_PRIVACY.SUBSCRIBERS) {
    const subscriberIds = await listActiveSubscriberIds(authorId);
    subscriberIds.forEach((id) => emitToUser(id, "newPost", payload));
    return;
  }
  emitToFollowersOf(authorId, "newPost", payload);
};

export const getFeedPosts = async (req, res) => {
  try {
    const limit = Math.min(Math.max(parseInt(req.query.limit) || 10, 1), 30);
    const cursor = req.query.before; // ISO timestamp from the previous page's last item

    // Fire-and-forget — don't block the feed response on cleanup.
    markStaleProcessingVideosAsFailed();

    const cacheKey = await getFeedCacheKey(
      req.user._id,
      cursor || "start",
      limit,
    );

    // `let` — may be reassigned below when promoted posts are injected.
    let result = await getOrSetCache(
      cacheKey,
      async () => {
        // Current logged in user
        const followingIds = await listFollowingIds(req.user._id);

        // Muting doesn't touch the follow edge (it's meant to be
        // silent and reversible without unfollowing) — so unlike a
        // block, a muted account's posts have to be filtered out here
        // explicitly rather than already being absent from
        // followingIds.
        const mutedIds = await getMutedIds(req.user._id);
        const visibleFollowingIds = followingIds.filter(
          (id) => !mutedIds.has(id),
        );

        // Users allowed in feed
        const feedUsers = [...visibleFollowingIds, req.user._id];

        const cursorDate = cursor ? new Date(cursor) : null;

        // ── Source 1: authored posts — ordinary posts AND quote posts
        // both live in the Post collection now (a quote is a real Post
        // with `quoteOf` set), so one query covers both; `quoteOf` is
        // populated below so a quote's embedded original renders
        // without a second round trip. Over-fetch by `limit` on BOTH
        // sources so the in-memory merge below still has enough of
        // each to fill a full page even when one source dominates.
        //
        // Subscribers-only posts from creators the viewer actively pays also
        // appear here, even if the viewer doesn't follow them. A block (either
        // way) or a mute still hides the creator, exactly like a followed one.
        const [subscribedIds, blockedIds] = await Promise.all([
          listActiveSubscribedCreatorIds(req.user._id),
          getBlockedEitherWayIds(req.user._id),
        ]);
        const paidCreatorIds = subscribedIds.filter(
          (id) => !mutedIds.has(id) && !blockedIds.has(id),
        );

        const postFilter = {
          removedAt: null, // moderator soft-takedown — see reportService
          ...PUBLISHED_FILTER, // exclude scheduled-but-not-yet-published posts
          ...(cursorDate ? { createdAt: { $lt: cursorDate } } : {}),
          $or: [
            // followed accounts + own posts (never other people's
            // subscribers-only / only-me posts)
            { user: { $in: feedUsers }, ...feedVisibilityFilter(req.user._id) },
            // paid-for posts
            ...(paidCreatorIds.length
              ? [
                  {
                    user: { $in: paidCreatorIds },
                    privacy: POST_PRIVACY.SUBSCRIBERS,
                  },
                ]
              : []),
          ],
        };
        const postCandidates = await Post.find(postFilter)
          .populate("user", "name username profilePic verifications isVerified")
          .populate({
            path: "quoteOf",
            populate: {
              path: "user",
              select: "name username profilePic verifications isVerified",
            },
          })
          .sort({ createdAt: -1 })
          .limit(limit + 1);

        // ── Source 2: repost edges by feedUsers — always a thin
        // pointer at a post (ordinary or quote), never carries its own
        // content anymore. Reposting your OWN post/quote is excluded
        // (a no-op action, nothing new to show); quoting your own post
        // is unaffected since a quote is a distinct authored Post
        // that already comes through Source 1. The pointed-at post
        // must still be public + not removed — a repost of a
        // since-privatized or moderator-removed post shouldn't
        // resurrect it into anyone's feed.
        const repostFilter = {
          user: { $in: feedUsers },
          ...(cursorDate ? { createdAt: { $lt: cursorDate } } : {}),
        };
        const repostCandidates = await Repost.find(repostFilter)
          .populate("user", "name username profilePic verifications isVerified")
          .populate({
            path: "post",
            match: {
              removedAt: null,
              ...PUBLISHED_FILTER,
              ...PUBLIC_ONLY_FILTER,
            },
            populate: [
              {
                path: "user",
                select: "name username profilePic verifications isVerified",
              },
              {
                path: "quoteOf",
                populate: {
                  path: "user",
                  select: "name username profilePic verifications isVerified",
                },
              },
            ],
          })
          .sort({ createdAt: -1 })
          .limit(limit + 1);

        // Drop edges whose target didn't survive the populate match
        // (removed/privatized since), and drop self-reposts.
        const validRepostEdges = repostCandidates.filter(
          (r) => r.post && r.post.user._id.toString() !== r.user._id.toString(),
        );

        // ── Merge: normalize both sources into one shape with a
        // common `sortAt` field, sort desc, slice to a page. Dedup
        // rule: if the SAME post appears more than once in this
        // window (e.g. reposted by two people you follow, or both
        // authored-and-reposted), keep only the most recent occurrence
        // by sortAt.
        const items = [
          ...postCandidates.map((post) => ({
            dedupeKey: post._id.toString(),
            sortAt: post.createdAt,
            reposter: null,
            post,
          })),
          ...validRepostEdges.map((r) => ({
            dedupeKey: r.post._id.toString(),
            sortAt: r.createdAt,
            reposter: r.user,
            post: r.post,
          })),
        ].sort((a, b) => b.sortAt - a.sortAt);

        const seenKeys = new Set();
        const deduped = [];
        for (const item of items) {
          if (seenKeys.has(item.dedupeKey)) continue;
          seenKeys.add(item.dedupeKey);
          deduped.push(item);
        }

        const hasMore = deduped.length > limit;
        const page = hasMore ? deduped.slice(0, limit) : deduped;

        // Bulk-check like/bookmark/repost state for every post shown
        // AND every embedded original (quoteOf) — one query each
        // instead of an in-memory scan per item. A quote and the post
        // it embeds are independent Post documents, each with their
        // own like/bookmark/repost state.
        const postIds = page.map((item) => item.post._id);
        const quoteOfIds = page
          .filter((item) => item.post.quoteOf)
          .map((item) => item.post.quoteOf._id);
        const allIds = [...postIds, ...quoteOfIds];
        const [
          likedPostIds,
          bookmarkedPostIds,
          repostedPostIds,
          reactionSummaries,
          myReactions,
        ] = await Promise.all([
          getLikedPostIds(req.user._id, allIds),
          getBookmarkedPostIds(req.user._id, allIds),
          getRepostedPostIds(req.user._id, allIds),
          getReactionSummaries("post", allIds),
          getUserReactions(req.user._id, "post", allIds),
        ]);

        const formatPost = (post) => ({
          ...post._doc,
          images: normalizeImages(post._doc.images),
          isLiked: likedPostIds.has(post._id.toString()),
          isBookmarked: bookmarkedPostIds.has(post._id.toString()),
          isReposted: repostedPostIds.has(post._id.toString()),
          isQuotePost: Boolean(post.quoteOf),
          quoteOf: post.quoteOf ? formatQuoteOf(post.quoteOf) : null,
          reactionSummary: reactionSummaries.get(post._id.toString()) || {},
          myReaction: myReactions.get(post._id.toString()) || null,
        });

        // The embedded original never itself carries a nested
        // quoteOf (one level of embedding only), so no recursion here.
        const formatQuoteOf = (quoteOfDoc) => ({
          ...quoteOfDoc._doc,
          images: normalizeImages(quoteOfDoc._doc.images),
          isLiked: likedPostIds.has(quoteOfDoc._id.toString()),
          isBookmarked: bookmarkedPostIds.has(quoteOfDoc._id.toString()),
          isReposted: repostedPostIds.has(quoteOfDoc._id.toString()),
          reactionSummary:
            reactionSummaries.get(quoteOfDoc._id.toString()) || {},
          myReaction: myReactions.get(quoteOfDoc._id.toString()) || null,
        });

        const formattedPosts = page.map((item) => ({
          ...formatPost(item.post),
          repostedBy: item.reposter
            ? {
                _id: item.reposter._id,
                name: item.reposter.name,
                username: item.reposter.username,
              }
            : null,
        }));

        return {
          posts: formattedPosts,
          hasMore,
          nextCursor: hasMore
            ? page[page.length - 1].sortAt.toISOString()
            : null,
        };
      },
      // Short TTL by design: likes/comments update live via socket for
      // anyone with a post open, but the feed list itself is cached, so
      // like/comment counts shown here can lag by up to this TTL for
      // users who are not actively viewing the post. A short window
      // keeps that staleness low without invalidating every follower's
      // cache on every like (which doesn't scale for popular posts).
      30,
    );

    // ── Promoted post injection ────────────────────────────────────────────
    // Inject up to 2 promoted posts into page 1 of the Following feed
    // (cursor === undefined means first page). Promoted posts are excluded
    // from the cache block above because: (a) promotedUntil is real-time
    // and can expire between requests, (b) they're viewer-independent so
    // they don't belong in a per-viewer cache entry. Each promoted post is
    // inserted at position 3 and position 8 so it sits naturally in the
    // scroll rather than pinned at the very top. Already-visible post ids
    // are passed to avoid surfacing a promoted post that also appears
    // organically in this viewer's feed.
    if (!cursor && result.posts.length > 0) {
      try {
        const organicIds = result.posts.map((p) => p._id.toString());
        // Pass viewer context so promoted posts respect privacy/block/mute.
        // blockedIds and mutedIds are already resolved inside the cache block
        // above but are not in scope here. Re-resolve them; they are fast
        // Set lookups backed by Redis so the extra await is cheap.
        const [promoBlockedIds, promoMutedIds] = await Promise.all([
          getBlockedEitherWayIds(req.user._id),
          getMutedIds(req.user._id),
        ]);
        const promoted = await getPromotedPostsForFeed(organicIds, {
          viewerId: req.user._id,
          blockedIds: promoBlockedIds,
          mutedIds: promoMutedIds,
          viewerLocation: req.user.location || "",
          viewerInterests: req.user.interests || [],
        });
        if (promoted.length > 0) {
          // Bulk-fetch like/bookmark/repost state for promoted posts —
          // same pattern as the organic posts above.
          const promotedIds = promoted.map((p) => p._id);
          const [
            pLikedIds,
            pBookmarkedIds,
            pRepostedIds,
            pReactionSummaries,
            pMyReactions,
          ] = await Promise.all([
            getLikedPostIds(req.user._id, promotedIds),
            getBookmarkedPostIds(req.user._id, promotedIds),
            getRepostedPostIds(req.user._id, promotedIds),
            getReactionSummaries("post", promotedIds),
            getUserReactions(req.user._id, "post", promotedIds),
          ]);

          const formattedPromoted = promoted.map((p) => ({
            ...p,
            isLiked: pLikedIds.has(p._id.toString()),
            isBookmarked: pBookmarkedIds.has(p._id.toString()),
            isReposted: pRepostedIds.has(p._id.toString()),
            isQuotePost: Boolean(p.quoteOf),
            reactionSummary: pReactionSummaries.get(p._id.toString()) || {},
            myReaction: pMyReactions.get(p._id.toString()) || null,
            repostedBy: null,
            // Signals to the frontend to render the "Sponsored" badge.
            isPromoted: true,
          }));

          // Insert at position 3 and 8 (0-indexed), clamped to list length.
          const withPromoted = [...result.posts];
          const insertPositions = [3, 8];
          let offset = 0;
          for (let i = 0; i < formattedPromoted.length; i++) {
            const pos = Math.min(
              insertPositions[i] + offset,
              withPromoted.length,
            );
            withPromoted.splice(pos, 0, formattedPromoted[i]);
            offset++;
          }
          result = { ...result, posts: withPromoted };
        }
      } catch (promoErr) {
        // Promoted post injection is best-effort — a failure here must
        // never break the feed response.
        console.error("Promoted post injection error:", promoErr.message);
      }
    }

    res.status(200).json(result);
  } catch (error) {
    res.status(500).json({
      message: error.message,
    });
  }
};

// GET FOR YOU FEED
//
// Ranked, personalized feed — replaces Trending as Home's second tab
// (see tab-architecture.html). Sources: followed + friends-of-follows +
// trending, blended by computeForYouScore (services/forYouService.js),
// which ranks on Bayesian-smoothed engagement RATE rather than raw
// volume so audience size stops being the deciding factor (see
// TRONITES_RANKING_FAIRNESS.md for the full worked proof). Following
// stays untouched as the strictly-chronological, unranked tab.
//
// Not cached like getFeedPosts — the per-viewer candidate assembly
// (2 extra population queries) is heavier, but affinity/exploration
// slot content is meant to shift between loads more than a plain
// following feed, so a 30s cache would mostly hide the personalization
// this endpoint exists to provide. Revisit if load becomes a problem —
// same getFeedCacheKey/getOrSetCache plumbing is right there if needed.
export const getForYouFeed = async (req, res) => {
  try {
    const limit = Math.min(Math.max(parseInt(req.query.limit) || 10, 1), 30);
    // Opaque cursor: comma-joined post ids already delivered, same
    // exclude-what-you've-seen approach Trending uses for the same
    // reason (a computed, unstored score can't back a DB cursor).
    const rawExcludeIds = String(req.query.excludeIds || "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const excludePostIds = rawExcludeIds.slice(0, 400);

    const [blockedIds, mutedIds] = await Promise.all([
      getBlockedEitherWayIds(req.user._id),
      getMutedIds(req.user._id),
    ]);
    const excludeUserIds = [...blockedIds, ...mutedIds];

    const { page, hasMore } = await getForYouCandidates({
      viewerId: req.user._id,
      excludeUserIds,
      excludePostIds,
      limit,
    });

    const postIds = page.map(({ post }) => post._id);
    const quoteOfIds = page
      .filter(({ post }) => post.quoteOf)
      .map(({ post }) => post.quoteOf._id);
    const allIds = [...postIds, ...quoteOfIds];
    const [
      likedPostIds,
      bookmarkedPostIds,
      repostedPostIds,
      reactionSummaries,
      myReactions,
    ] = await Promise.all([
      getLikedPostIds(req.user._id, allIds),
      getBookmarkedPostIds(req.user._id, allIds),
      getRepostedPostIds(req.user._id, allIds),
      getReactionSummaries("post", allIds),
      getUserReactions(req.user._id, "post", allIds),
    ]);

    const formatQuoteOf = (quoteOfDoc) => ({
      ...quoteOfDoc._doc,
      images: normalizeImages(quoteOfDoc._doc.images),
      isLiked: likedPostIds.has(quoteOfDoc._id.toString()),
      isBookmarked: bookmarkedPostIds.has(quoteOfDoc._id.toString()),
      isReposted: repostedPostIds.has(quoteOfDoc._id.toString()),
      reactionSummary: reactionSummaries.get(quoteOfDoc._id.toString()) || {},
      myReaction: myReactions.get(quoteOfDoc._id.toString()) || null,
    });

    const formattedPosts = page.map(({ post, source }) => ({
      ...post._doc,
      images: normalizeImages(post._doc.images),
      isLiked: likedPostIds.has(post._id.toString()),
      isBookmarked: bookmarkedPostIds.has(post._id.toString()),
      isReposted: repostedPostIds.has(post._id.toString()),
      isQuotePost: Boolean(post.quoteOf),
      quoteOf: post.quoteOf ? formatQuoteOf(post.quoteOf) : null,
      reactionSummary: reactionSummaries.get(post._id.toString()) || {},
      myReaction: myReactions.get(post._id.toString()) || null,
      // Lets the frontend render a subtle "why am I seeing this" badge
      // (e.g. "From a friend of someone you follow") without a second
      // lookup. Never shown for plain `followed` — that needs no
      // explanation.
      forYouSource: source,
    }));

    // ── Promoted post injection (For You, page 1 only) ────────────────────
    // Same pattern as getFeedPosts: inject on first page only (no prior
    // excludePostIds from the caller) so users don't see the same promoted
    // posts on every "load more". Already-visible organic ids are passed to
    // avoid duplicating a post that the For You ranking also surfaced.
    let finalPosts = formattedPosts;
    if (!excludePostIds.length && formattedPosts.length > 0) {
      try {
        const organicIds = formattedPosts.map((p) => p._id.toString());
        // blockedIds and mutedIds already resolved above for For You — reuse.
        const promoted = await getPromotedPostsForFeed(organicIds, {
          viewerId: req.user._id,
          blockedIds,
          mutedIds,
          viewerLocation: req.user.location || "",
          viewerInterests: req.user.interests || [],
        });
        if (promoted.length > 0) {
          const promotedIds = promoted.map((p) => p._id);
          const [
            pLikedIds,
            pBookmarkedIds,
            pRepostedIds,
            pReactionSummaries,
            pMyReactions,
          ] = await Promise.all([
            getLikedPostIds(req.user._id, promotedIds),
            getBookmarkedPostIds(req.user._id, promotedIds),
            getRepostedPostIds(req.user._id, promotedIds),
            getReactionSummaries("post", promotedIds),
            getUserReactions(req.user._id, "post", promotedIds),
          ]);

          const formattedPromoted = promoted.map((p) => ({
            ...p,
            isLiked: pLikedIds.has(p._id.toString()),
            isBookmarked: pBookmarkedIds.has(p._id.toString()),
            isReposted: pRepostedIds.has(p._id.toString()),
            isQuotePost: Boolean(p.quoteOf),
            reactionSummary: pReactionSummaries.get(p._id.toString()) || {},
            myReaction: pMyReactions.get(p._id.toString()) || null,
            repostedBy: null,
            forYouSource: undefined,
            isPromoted: true,
          }));

          const withPromoted = [...formattedPosts];
          const insertPositions = [3, 8];
          let offset = 0;
          for (let i = 0; i < formattedPromoted.length; i++) {
            const pos = Math.min(
              insertPositions[i] + offset,
              withPromoted.length,
            );
            withPromoted.splice(pos, 0, formattedPromoted[i]);
            offset++;
          }
          finalPosts = withPromoted;
        }
      } catch (promoErr) {
        console.error(
          "Promoted post injection error (ForYou):",
          promoErr.message,
        );
      }
    }

    res.status(200).json({
      posts: finalPosts,
      hasMore,
      nextCursor: hasMore
        ? [...excludePostIds, ...postIds.map((id) => id.toString())].join(",")
        : null,
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// GET TRENDING FEED POSTS
//
// Reddit "hot"-style ranking: score = (likes*2 + comments*3) decayed by
// post age, so a post's rank falls off over time instead of older
// high-engagement posts permanently dominating the top. Gravity of 1.8
// and the 2h origin offset are tuned so a fresh post with a handful of
// early likes can outrank a day-old post with dozens, without a brand
// new zero-engagement post always winning on recency alone.
//
// Score isn't stored on the Post doc — it's cheap to compute at read
// time from the two counters already denormalized there (likesCount,
// commentsCount), and keeping it uncomputed avoids a write-amplifying
// background job to keep a stored score fresh as engagement changes.
// Same reasoning as searchPosts: a $meta-projected/computed score can't
// be combined with $lt in the query stage, so pagination is a capped
// in-memory candidate window ranked and sliced by (score, _id), not a
// true DB-level cursor. Global (not follow-scoped) by design — trending
// surfaces content across the whole app, mirroring Twitter/Instagram's
// "Trending"/"Explore" rather than the chronological following feed.
const TRENDING_GRAVITY = 1.8;
const TRENDING_ORIGIN_HOURS = 2;
const MAX_TRENDING_CANDIDATES = 500;
// Only rank posts from the last N days — older posts are excluded
// outright rather than merely decayed near-zero, so the candidate scan
// stays bounded regardless of how large the total post collection grows.
const TRENDING_WINDOW_DAYS = 7;

// Exported (not just local to this file) so publicExploreController.js —
// the anonymous-visitor equivalent of this same ranking — can reuse the
// exact same formula and window rather than maintaining a second copy
// that would silently drift from this one over time.
export const computeTrendingScore = (post) => {
  const ageHours = (Date.now() - post.createdAt.getTime()) / (1000 * 60 * 60);
  const engagement = post.likesCount * 2 + post.commentsCount * 3;
  return (
    engagement / Math.pow(ageHours + TRENDING_ORIGIN_HOURS, TRENDING_GRAVITY)
  );
};
export { MAX_TRENDING_CANDIDATES, TRENDING_WINDOW_DAYS };


export const getTrendingPosts = async (req, res) => {
  try {
    const limit = Math.min(Math.max(parseInt(req.query.limit) || 10, 1), 30);
    const cursorScore =
      req.query.afterScore !== undefined
        ? parseFloat(req.query.afterScore)
        : null;
    const cursorId = req.query.afterId || null;
    const hasCursor =
      cursorScore !== null && cursorId && !Number.isNaN(cursorScore);

    // Post IDs the caller has already seen (delivered on earlier pages).
    // Trending scores decay with age between requests, so a post that was
    // on page 1 can drop below the page-1 cursor by the time page 2 is
    // fetched and get re-served. The client sends us the IDs it already
    // has; we hard-exclude them before slicing so nothing can ever be
    // delivered twice, regardless of how much the ranking shifts. Capped
    // defensively so a pathological client can't blow up the query.
    const rawExcludeIds = String(req.query.excludeIds || "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const excludeIds = new Set(
      rawExcludeIds.length <= 200 ? rawExcludeIds : rawExcludeIds.slice(0, 200),
    );

    // Same reasoning as searchPosts: block list changes which posts are
    // even eligible, so it's a query filter, not a post-hoc flag — not
    // cacheable/shareable across viewers as a result.
    const [blockedIds, mutedIds] = await Promise.all([
      getBlockedEitherWayIds(req.user._id),
      getMutedIds(req.user._id),
    ]);
    const excludedUserIds = new Set([...blockedIds, ...mutedIds]);

    const since = new Date(
      Date.now() - TRENDING_WINDOW_DAYS * 24 * 60 * 60 * 1000,
    );

    const filter = {
      removedAt: null, // moderator soft-takedown — see reportService
      ...PUBLISHED_FILTER, // exclude scheduled-but-not-yet-published posts
      createdAt: { $gte: since },
      // Trending is a global discovery surface — only public posts
      // qualify (the shared cache must stay viewer-independent).
      ...PUBLIC_ONLY_FILTER,
      // Fairness fix #2 — velocity-flagged posts (see
      // services/engagementVelocityService.js) are excluded from
      // Trending, same as For You's discovery sources. Trending is
      // exactly the kind of high-visibility surface a bought-engagement
      // push is trying to reach, so this is the highest-value place to
      // enforce the flag.
      velocityFlagged: { $ne: true },
      ...(excludedUserIds.size ? { user: { $nin: [...excludedUserIds] } } : {}),
    };

    const candidates = await Post.find(filter)
      .populate("user", "name username profilePic verifications isVerified")
      .populate({
        path: "quoteOf",
        populate: {
          path: "user",
          select: "name username profilePic verifications isVerified",
        },
      })
      .sort({ createdAt: -1 })
      .limit(MAX_TRENDING_CANDIDATES);

    const ranked = candidates
      .map((post) => ({ post, score: computeTrendingScore(post) }))
      .sort((a, b) => {
        if (b.score !== a.score) return b.score - a.score;
        return b.post._id.toString().localeCompare(a.post._id.toString());
      })
      .filter(({ post }) => !excludeIds.has(post._id.toString()));

    const filtered = hasCursor
      ? ranked.filter(({ post, score }) => {
          if (score < cursorScore) return true;
          if (score === cursorScore) return post._id.toString() < cursorId;
          return false;
        })
      : ranked;

    const hasMore = filtered.length > limit;
    const page = hasMore ? filtered.slice(0, limit) : filtered;

    const postIds = page.map(({ post }) => post._id);
    const quoteOfIds = page
      .filter(({ post }) => post.quoteOf)
      .map(({ post }) => post.quoteOf._id);
    const allIds = [...postIds, ...quoteOfIds];
    const [
      likedPostIds,
      bookmarkedPostIds,
      repostedPostIds,
      reactionSummaries,
      myReactions,
    ] = await Promise.all([
      getLikedPostIds(req.user._id, allIds),
      getBookmarkedPostIds(req.user._id, allIds),
      getRepostedPostIds(req.user._id, allIds),
      getReactionSummaries("post", allIds),
      getUserReactions(req.user._id, "post", allIds),
    ]);

    const formatQuoteOf = (quoteOfDoc) => ({
      ...quoteOfDoc._doc,
      images: normalizeImages(quoteOfDoc._doc.images),
      isLiked: likedPostIds.has(quoteOfDoc._id.toString()),
      isBookmarked: bookmarkedPostIds.has(quoteOfDoc._id.toString()),
      isReposted: repostedPostIds.has(quoteOfDoc._id.toString()),
      reactionSummary: reactionSummaries.get(quoteOfDoc._id.toString()) || {},
      myReaction: myReactions.get(quoteOfDoc._id.toString()) || null,
    });

    const formattedPosts = page.map(({ post }) => ({
      ...post._doc,
      images: normalizeImages(post._doc.images),
      isLiked: likedPostIds.has(post._id.toString()),
      isBookmarked: bookmarkedPostIds.has(post._id.toString()),
      isReposted: repostedPostIds.has(post._id.toString()),
      isQuotePost: Boolean(post.quoteOf),
      quoteOf: post.quoteOf ? formatQuoteOf(post.quoteOf) : null,
      reactionSummary: reactionSummaries.get(post._id.toString()) || {},
      myReaction: myReactions.get(post._id.toString()) || null,
    }));

    res.status(200).json({
      posts: formattedPosts,
      hasMore,
      nextCursor: hasMore
        ? {
            afterScore: page[page.length - 1].score,
            afterId: page[page.length - 1].post._id,
          }
        : null,
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// GET TRENDING HASHTAGS
//
// Aggregates over the last 24h, ranking tags by distinct-author count
// (not raw post count) — a single user spamming the same tag 50 times
// shouldn't out-rank a tag genuinely used by 10 different people. Only
// public posts count (same PUBLIC_ONLY_FILTER as trending posts/search
// — this is a shared, viewer-independent surface, so it can't leak
// followers/only-me content into a global ranking). Cached briefly in
// Redis since the aggregation re-scans the last 24h of posts on a miss.
const TRENDING_HASHTAGS_WINDOW_HOURS = 24;
const TRENDING_HASHTAGS_CACHE_TTL_SECONDS = 300; // 5 min

export const getTrendingHashtags = async (req, res) => {
  try {
    const limit = Math.min(Math.max(parseInt(req.query.limit) || 10, 1), 30);
    // Feature 4 — location-aware trending. When ?near=cityname, restrict to
    // users who have set that location. Falls back to global when absent.
    const near = (req.query.near || "").trim().toLowerCase();
    const cacheKey = `trending-hashtags:${limit}:${near || "global"}`;

    const result = await getOrSetCache(
      cacheKey,
      async () => {
        // Feature 4 — if location requested, get user ids from that location.
        // Resolved inside the cached callback (keyed by `near`) so the
        // unindexable substring scan runs once per cache window, not on
        // every request. Input is regex-escaped.
        let locationUserIds = null;
        if (near) {
          const locUsers = await User.find({
            location: { $regex: escapeRegex(near), $options: "i" },
            deletedAt: null,
          })
            .select("_id")
            .lean();
          locationUserIds = locUsers.map((u) => u._id);
        }

        const since = new Date(
          Date.now() - TRENDING_HASHTAGS_WINDOW_HOURS * 60 * 60 * 1000,
        );

        const rows = await Post.aggregate([
          {
            $match: {
              removedAt: null,
              ...PUBLISHED_FILTER,
              createdAt: { $gte: since },
              hashtags: { $exists: true, $ne: [] },
              ...PUBLIC_ONLY_FILTER,
              ...(locationUserIds ? { user: { $in: locationUserIds } } : {}),
            },
          },
          // One row per (post, tag) pair — a post using the same tag
          // isn't possible since extractHashtags dedupes at parse time,
          // but $unwind is what lets us count per-tag below regardless.
          { $unwind: "$hashtags" },
          {
            $group: {
              _id: { tag: "$hashtags", user: "$user" },
              postCount: { $sum: 1 },
            },
          },
          // Collapse to one row per tag: distinct authors is the group
          // count here (each _id.user contributes exactly one row from
          // the previous stage), postCount sums back to total posts.
          {
            $group: {
              _id: "$_id.tag",
              authorCount: { $sum: 1 },
              postCount: { $sum: "$postCount" },
            },
          },
          { $sort: { authorCount: -1, postCount: -1, _id: 1 } },
          { $limit: limit },
          {
            $project: {
              _id: 0,
              tag: "$_id",
              authorCount: 1,
              postCount: 1,
            },
          },
        ]);

        return rows;
      },
      TRENDING_HASHTAGS_CACHE_TTL_SECONDS,
    );

    res.status(200).json(result);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// GET POSTS BY HASHTAG
export const getPostsByHashtag = async (req, res) => {
  try {
    const tag = (req.params.tag || "").trim().toLowerCase();
    if (!tag) return res.status(400).json({ message: "Hashtag is required" });

    const limit = Math.min(Math.max(parseInt(req.query.limit) || 10, 1), 30);
    const cursor = req.query.before; // last post _id from the previous page

    const cacheKey = `hashtag:${tag}:${cursor || "start"}:${limit}`;

    // Shared across every viewer of this hashtag page (keyed only by
    // tag/cursor/limit) — same reasoning as profile-posts: isLiked/
    // isBookmarked are viewer-specific and must be computed per-request,
    // outside the cached fetchFn, not baked into the shared cache entry.
    const result = await getOrSetCache(
      cacheKey,
      async () => {
        const filter = {
          hashtags: tag,
          removedAt: null, // moderator soft-takedown — see reportService
          ...PUBLISHED_FILTER, // exclude scheduled-but-not-yet-published posts
          // Hashtag browsing is a global discovery surface — public
          // posts only (shared cache stays viewer-independent).
          ...PUBLIC_ONLY_FILTER,
          ...(cursor ? { _id: { $lt: cursor } } : {}),
        };

        const posts = await Post.find(filter)
          .populate("user", "name username profilePic verifications isVerified")
          .populate({
            path: "quoteOf",
            populate: {
              path: "user",
              select: "name username profilePic verifications isVerified",
            },
          })
          .sort({ _id: -1 })
          .limit(limit + 1);

        const hasMore = posts.length > limit;
        const page = hasMore ? posts.slice(0, limit) : posts;

        return {
          posts: page,
          hasMore,
          nextCursor: hasMore ? page[page.length - 1]._id : null,
        };
      },
      30,
    );

    const postIds = result.posts.map((p) => p._id);
    const quoteOfIds = result.posts
      .filter((p) => p.quoteOf)
      .map((p) => p.quoteOf._id);
    const allIds = [...postIds, ...quoteOfIds];
    const [
      likedPostIds,
      bookmarkedPostIds,
      repostedPostIds,
      reactionSummaries,
      myReactions,
    ] = await Promise.all([
      getLikedPostIds(req.user._id, allIds),
      getBookmarkedPostIds(req.user._id, allIds),
      getRepostedPostIds(req.user._id, allIds),
      getReactionSummaries("post", allIds),
      getUserReactions(req.user._id, "post", allIds),
    ]);

    const formatQuoteOf = (quoteOfDoc) => {
      const raw = quoteOfDoc._doc || quoteOfDoc;
      return {
        ...raw,
        images: normalizeImages(raw.images),
        isLiked: likedPostIds.has(quoteOfDoc._id.toString()),
        isBookmarked: bookmarkedPostIds.has(quoteOfDoc._id.toString()),
        isReposted: repostedPostIds.has(quoteOfDoc._id.toString()),
        reactionSummary: reactionSummaries.get(quoteOfDoc._id.toString()) || {},
        myReaction: myReactions.get(quoteOfDoc._id.toString()) || null,
      };
    };

    const formattedPosts = result.posts.map((post) => {
      const raw = post._doc || post;
      return {
        ...raw,
        images: normalizeImages(raw.images),
        isLiked: likedPostIds.has(post._id.toString()),
        isBookmarked: bookmarkedPostIds.has(post._id.toString()),
        isReposted: repostedPostIds.has(post._id.toString()),
        isQuotePost: Boolean(post.quoteOf),
        quoteOf: post.quoteOf ? formatQuoteOf(post.quoteOf) : null,
        reactionSummary: reactionSummaries.get(post._id.toString()) || {},
        myReaction: myReactions.get(post._id.toString()) || null,
      };
    });

    res.status(200).json({ ...result, posts: formattedPosts });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// 2.3 — FOLLOW / UNFOLLOW HASHTAG
//
// Toggle endpoints (mirrors the like/bookmark/repost PUT-toggle pattern
// elsewhere in this controller) rather than separate follow/unfollow
// routes — one route, body-less, idempotent either direction. Tag is
// normalized (trim/lowercase) the same way Post.hashtags are parsed, so
// "#AfroBeats" and "afrobeats" resolve to the same edge.
//
// Keys off EXPLICIT follow state, not "any edge exists" — a tag the
// nightly job auto-followed for this user (see
// jobs/computeForYouSignals.js's recomputeImplicitHashtagFollows) must
// still show as "Follow" to them and, when tapped, upgrade that
// implicit edge to explicit (handled inside followHashtag) rather than
// deleting it. Toggling off an explicit follow the user is unaware they
// implicitly had would be a confusing, unrequested unfollow.
export const toggleHashtagFollow = async (req, res) => {
  try {
    const tag = String(req.params.tag || "")
      .trim()
      .toLowerCase();
    if (!tag) return res.status(400).json({ message: "Hashtag is required" });

    const alreadyFollowing = await isExplicitlyFollowingHashtag(
      req.user._id,
      tag,
    );
    if (alreadyFollowing) {
      await unfollowHashtag(req.user._id, tag);
      return res.status(200).json({ following: false, tag });
    }
    await followHashtag(req.user._id, tag);
    return res.status(200).json({ following: true, tag });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// List the tags the current user EXPLICITLY follows — settings/
// hashtags page. Implicit (auto-derived) follows are intentionally
// excluded here: they still feed For You's interest source (see
// forYouService.js, which reads ALL edges via listFollowedHashtags),
// but showing them on a page titled "hashtags you follow" would
// surprise a user who never chose them.
export const getFollowedHashtags = async (req, res) => {
  try {
    const tags = await listExplicitlyFollowedHashtags(req.user._id);
    res.status(200).json({ tags });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// SEARCH POSTS (content search — matches caption text via MongoDB $text)
//
// Sort is (textScore desc, _id desc) — relevance first, recency as a
// tiebreaker among equally-relevant posts. skip()-based pagination has
// the same problems here as feed/hashtag, but the cursor can't be a bare
// _id like those use, since ordering isn't purely chronological: a page-2
// request needs "give me results ranked below the last one I saw", i.e.
// (score < lastScore) OR (score == lastScore AND _id < lastId). That
// compound condition is what keeps relevance ordering correct while
// still avoiding skip().
export const searchPosts = async (req, res) => {
  try {
    const query = String(req.query.q || "").trim();
    const limit = Math.min(
      Math.max(parseInt(req.query.limit, 10) || 10, 1),
      30,
    );
    // Cursor from the previous page's last result: its score + _id.
    const cursorScore =
      req.query.afterScore !== undefined
        ? parseFloat(req.query.afterScore)
        : null;
    const cursorId = req.query.afterId || null;
    const hasCursor =
      cursorScore !== null && cursorId && !Number.isNaN(cursorScore);

    // Filters (from user / date range / has-media / min-likes) can
    // stand alone or combine with a text query — an empty query with at
    // least one filter is still a valid search ("just show me @sam's
    // posts with media"), so only bail out when there's truly nothing
    // to search on.
    const { fromUserId, startDate, endDate, hasMedia, minLikes } =
      await parseSearchFilters(req.query);
    const hasFilters =
      fromUserId ||
      startDate ||
      endDate ||
      hasMedia !== null ||
      minLikes !== null;

    if (query.length > 0 && query.length < 2) {
      return res.status(200).json({ posts: [], hasMore: false });
    }
    if (query.length === 0 && !hasFilters) {
      return res.status(200).json({ posts: [], hasMore: false });
    }

    // Block list changes which posts are even eligible to appear, so
    // it's part of the query filter (not a post-hoc per-row flag like
    // isLiked/isBookmarked below) — every viewer with a different block
    // list needs a genuinely different result set, so this can't be
    // shared across viewers regardless of cache key design. Not cached,
    // same as getFeedPosts's per-viewer nature but simpler since search
    // results are inherently low-traffic per unique query.
    const blockedIds = await getBlockedEitherWayIds(req.user._id);
    // `user` gets built separately rather than spread twice: a plain
    // block-exclusion ($nin) and an exact from-user match ($eq via a
    // bare ObjectId) both target the same `user` key, so the later
    // spread would otherwise silently clobber the earlier one instead
    // of combining them. Explicit "user searched for X and X isn't
    // blocked" -> impossible-id filter, same as the unknown-username
    // case in parseSearchFilters, so it correctly returns zero results
    // rather than falling back to "any non-blocked user".
    const userFilter = fromUserId
      ? blockedIds.has(fromUserId.toString?.() ?? fromUserId)
        ? { user: "000000000000000000000000" }
        : { user: fromUserId }
      : blockedIds.size
        ? { user: { $nin: [...blockedIds] } }
        : {};
    const filter = {
      ...(query.length >= 2 ? { $text: { $search: query } } : {}),
      removedAt: null, // moderator soft-takedown — see reportService
      ...PUBLISHED_FILTER, // exclude scheduled-but-not-yet-published posts
      // Content search is a global discovery surface — public posts
      // only (and results can't vary by the searcher's follow graph).
      ...PUBLIC_ONLY_FILTER,
      ...userFilter,
      ...dateRangeFilter(startDate, endDate),
      ...hasMediaFilter(hasMedia),
      ...(minLikes !== null ? { likesCount: { $gte: minLikes } } : {}),
    };

    // Mongo can't apply a $lt/$or filter against the $meta-projected
    // score inside the same find() (meta projection is evaluated after
    // the query stage runs), so the compound (score, _id) cursor is
    // applied in-memory against a capped candidate set instead. $text +
    // the block filter already narrows results sharply for real queries,
    // so MAX_SEARCH_CANDIDATES bounds worst-case work without a second
    // round-trip; if it's ever hit, the result silently truncates rather
    // than paginating past it — acceptable since search result sets this
    // deep are not a realistic user journey.
    const MAX_SEARCH_CANDIDATES = 500;
    // Filters-only search (no $text) has no textScore to sort/project
    // by — falls back to newest-first, same convention as every other
    // non-ranked listing (feed/hashtag/bookmarks).
    const hasTextQuery = query.length >= 2;
    const candidates = await Post.find(
      filter,
      hasTextQuery ? { score: { $meta: "textScore" } } : {},
    )
      .populate("user", "name username profilePic verifications isVerified")
      .populate({
        path: "quoteOf",
        populate: {
          path: "user",
          select: "name username profilePic verifications isVerified",
        },
      })
      .sort(
        hasTextQuery
          ? { score: { $meta: "textScore" }, _id: -1 }
          : { createdAt: -1, _id: -1 },
      )
      .limit(MAX_SEARCH_CANDIDATES);

    // Filters-only pagination cursors on (createdAt, _id) instead of
    // (score, _id) — mirrors getFeedPosts/getPostsByHashtag's plain
    // time cursor since there's no textScore to rank by here.
    const filtered = hasCursor
      ? candidates.filter((p) => {
          if (hasTextQuery) {
            const s = p._doc.score;
            if (s < cursorScore) return true;
            if (s === cursorScore) return p._id.toString() < cursorId;
            return false;
          }
          const t = p.createdAt.getTime();
          if (t < cursorScore) return true;
          if (t === cursorScore) return p._id.toString() < cursorId;
          return false;
        })
      : candidates;

    const hasMore = filtered.length > limit;
    const posts = hasMore ? filtered.slice(0, limit) : filtered;

    const postIds = posts.map((p) => p._id);
    const quoteOfIds = posts.filter((p) => p.quoteOf).map((p) => p.quoteOf._id);
    const allIds = [...postIds, ...quoteOfIds];
    const [
      likedPostIds,
      bookmarkedPostIds,
      repostedPostIds,
      reactionSummaries,
      myReactions,
    ] = await Promise.all([
      getLikedPostIds(req.user._id, allIds),
      getBookmarkedPostIds(req.user._id, allIds),
      getRepostedPostIds(req.user._id, allIds),
      getReactionSummaries("post", allIds),
      getUserReactions(req.user._id, "post", allIds),
    ]);

    const formatQuoteOf = (quoteOfDoc) => ({
      ...quoteOfDoc._doc,
      images: normalizeImages(quoteOfDoc._doc.images),
      isLiked: likedPostIds.has(quoteOfDoc._id.toString()),
      isBookmarked: bookmarkedPostIds.has(quoteOfDoc._id.toString()),
      isReposted: repostedPostIds.has(quoteOfDoc._id.toString()),
      reactionSummary: reactionSummaries.get(quoteOfDoc._id.toString()) || {},
      myReaction: myReactions.get(quoteOfDoc._id.toString()) || null,
    });

    const formattedPosts = posts.map((post) => ({
      ...post._doc,
      images: normalizeImages(post._doc.images),
      isLiked: likedPostIds.has(post._id.toString()),
      isBookmarked: bookmarkedPostIds.has(post._id.toString()),
      isReposted: repostedPostIds.has(post._id.toString()),
      isQuotePost: Boolean(post.quoteOf),
      quoteOf: post.quoteOf ? formatQuoteOf(post.quoteOf) : null,
      reactionSummary: reactionSummaries.get(post._id.toString()) || {},
      myReaction: myReactions.get(post._id.toString()) || null,
    }));

    res.status(200).json({
      posts: formattedPosts,
      hasMore,
      nextCursor: hasMore
        ? {
            afterScore: hasTextQuery
              ? posts[posts.length - 1]._doc.score
              : posts[posts.length - 1].createdAt.getTime(),
            afterId: posts[posts.length - 1]._id,
          }
        : null,
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// LIKE/UNLIKE POST
export const likePost = async (req, res) => {
  try {
    const post = await Post.findById(req.params.id);

    if (!post) {
      return res.status(404).json({
        message: "Post not found",
      });
    }

    const userId = req.user._id;

    // Direct-ID access can reach a post even when it's absent from feed
    // /profile views (e.g. an old link, a cached client). Block still
    // applies — enforced here rather than relying on the post simply
    // being unreachable through normal browsing.
    if (
      post.user.toString() !== userId.toString() &&
      (await isBlockedEitherWay(userId, post.user))
    ) {
      return res
        .status(403)
        .json({ message: "You can't interact with this post." });
    }

    // Privacy gate — a hidden post (only-me, or followers-only to a
    // non-follower) is indistinguishable from a missing one at this layer,
    // so direct-ID access can't probe for private posts.
    if (!(await canViewPost(userId, post))) {
      return res.status(404).json({ message: "Post not found" });
    }

    // Read-then-act, same as the follow/unfollow toggle — but the actual
    // race safety comes from the Like collection's unique {user, post}
    // index (see createLikeEdge/removeLikeEdge), not from this read. Two
    // concurrent "like" clicks can both see `alreadyLiked: false`; only
    // one of them will succeed in creating the edge, and the other's
    // createLikeEdge call becomes a no-op via the E11000 branch — so the
    // counter below never double-increments even under a race.
    const alreadyLiked = await hasLiked(userId, post._id);
    let liked;

    if (alreadyLiked) {
      // Unlike
      const removed = await removeLikeEdge(userId, post._id);
      liked = false;
      if (removed) {
        post.likesCount = Math.max(0, post.likesCount - 1);
        await post.updateOne({ $inc: { likesCount: -1 } });

        // Remove like notification
        await Notification.deleteOne({
          recipient: post.user,
          sender: userId,
          type: "like",
          post: post._id,
        });
      }
    } else {
      // Like
      const created = await createLikeEdge(userId, post._id);
      liked = true;
      if (created) {
        post.likesCount += 1;
        await post.updateOne({ $inc: { likesCount: 1 } });

        // Create like notification (don't notify yourself, or a poster
        // who's muted this liker)
        if (
          post.user.toString() !== userId.toString() &&
          !(await hasMuted(post.user, userId))
        ) {
          // Prevent duplicate like notifications
          const existingNotification = await Notification.findOne({
            recipient: post.user,
            sender: userId,
            type: "like",
            post: post._id,
          });

          if (!existingNotification) {
            const newNotif = await Notification.create({
              recipient: post.user,
              sender: userId,
              type: "like",
              post: post._id,
            });

            // Emit "newNotification" to post owner's connected socket IDs
            try {
              const populatedNotif = await newNotif.populate(
                "sender",
                "name profilePic",
              );
              emitToUser(post.user, "newNotification", populatedNotif);
            } catch (socketError) {
              console.error("Like notification real-time error:", socketError);
            }
          }
        }
      }
    }

    // Invalidate feed caches for both users
    invalidateFeedCache(req.user._id);
    invalidateFeedCache(post.user);

    // Emit "likeUpdate" to the post's specific room. Sends only the count
    // and the acting user's own like state — not the full liker list,
    // which used to leak every liker's identity to every room member on
    // every single like (O(N) payload growing with popularity). Clients
    // that need "who liked this" fetch it via a dedicated paginated
    // endpoint instead (listLikers in likeService).
    try {
      io.to(`post_${post._id}`).emit("likeUpdate", {
        postId: post._id,
        likesCount: post.likesCount,
        userId: userId.toString(),
        liked,
      });
    } catch (socketError) {
      console.error("Like count emission error:", socketError);
    }

    res.status(200).json({
      likes: post.likesCount,
      liked,
    });

    // Fairness fix #2 — fire-and-forget, after the response so it never
    // adds latency to the like action itself. Only checked on the
    // "like" branch (liked === true): an unlike can only reduce
    // engagement, never trigger the implausible-velocity pattern this
    // guards against. See services/engagementVelocityService.js.
    if (liked) {
      checkEngagementVelocity(post).catch((err) =>
        console.error("Velocity check error:", err),
      );
    }
  } catch (error) {
    res.status(500).json({
      message: error.message,
    });
  }
};

// REACT TO POST — set/change/remove an emoji reaction. Separate from
// likePost (kept as-is, since a "like" is still the fast single-tap
// action) — this is the long-press/hover reaction bar. Sending the same
// emoji the user already has toggles it off; sending a different emoji
// switches it; body.emoji omitted/null removes it outright.
export const reactToPost = async (req, res) => {
  try {
    const post = await Post.findById(req.params.id);
    if (!post) {
      return res.status(404).json({ message: "Post not found" });
    }

    const userId = req.user._id;
    const { emoji } = req.body;

    if (
      post.user.toString() !== userId.toString() &&
      (await isBlockedEitherWay(userId, post.user))
    ) {
      return res
        .status(403)
        .json({ message: "You can't interact with this post." });
    }

    if (!(await canViewPost(userId, post))) {
      return res.status(404).json({ message: "Post not found" });
    }

    if (emoji && !REACTION_EMOJIS.includes(emoji)) {
      return res.status(400).json({ message: "Invalid reaction emoji" });
    }

    const current = await getUserReaction(userId, "post", post._id);
    let myReaction;

    if (!emoji || current === emoji) {
      // Same emoji tapped again, or an explicit clear -> remove.
      await removeReaction(userId, "post", post._id);
      myReaction = null;
    } else {
      await setReaction(userId, "post", post._id, emoji);
      myReaction = emoji;

      // Notify only on a genuinely new reaction (not a switch from one
      // emoji to another) — mirrors likePost's "don't notify yourself /
      // a muted-you author" gate, but only fires when there was no
      // previous reaction to avoid re-notifying on every emoji change.
      if (
        !current &&
        post.user.toString() !== userId.toString() &&
        !(await hasMuted(post.user, userId))
      ) {
        try {
          const newNotif = await Notification.create({
            recipient: post.user,
            sender: userId,
            type: "reaction",
            post: post._id,
            message: emoji,
          });
          const populatedNotif = await newNotif.populate(
            "sender",
            "name profilePic",
          );
          emitToUser(post.user, "newNotification", populatedNotif);
        } catch (socketError) {
          console.error("Reaction notification error:", socketError);
        }
      }
    }

    const summary = await getReactionSummary("post", post._id);

    try {
      io.to(`post_${post._id}`).emit("reactionUpdate", {
        postId: post._id,
        summary,
        userId: userId.toString(),
        emoji: myReaction,
      });
    } catch (socketError) {
      console.error("Reaction emission error:", socketError);
    }

    res.status(200).json({ summary, myReaction });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// TOGGLE BOOKMARK (save/unsave)
export const toggleBookmark = async (req, res) => {
  try {
    const post = await Post.findById(req.params.id).select("_id user privacy");
    if (!post) {
      return res.status(404).json({ message: "Post not found" });
    }

    const userId = req.user._id;

    if (
      post.user.toString() !== userId.toString() &&
      (await isBlockedEitherWay(userId, post.user))
    ) {
      return res
        .status(403)
        .json({ message: "You can't interact with this post." });
    }

    // Privacy gate — same rationale as likePost: hidden posts look
    // missing to outsiders.
    if (!(await canViewPost(userId, post))) {
      return res.status(404).json({ message: "Post not found" });
    }

    // Read-then-act, race safety comes from the unique {user, post}
    // index (see likePost's comment — same pattern).
    const existing = await removeBookmarkEdge(userId, post._id);
    let bookmarked;
    if (existing) {
      bookmarked = false;
    } else {
      await createBookmarkEdge(userId, post._id);
      bookmarked = true;
    }

    res.status(200).json({ bookmarked });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// GET MY BOOKMARKED POSTS (paginated)
export const getBookmarkedPosts = async (req, res) => {
  try {
    const page = parseInt(req.query.page) || 1;
    const limit = parseInt(req.query.limit) || 12;
    const skip = (page - 1) * limit;

    const { posts: savedPosts, totalBookmarks } = await listBookmarkedPosts(
      req.user._id,
      { skip, limit },
    );

    // A post can be narrowed to followers/subscribers/only-me after it was
    // saved — hide those from the saved list instead of leaking them.
    const visibility = await Promise.all(
      savedPosts.map((p) => canViewPost(req.user._id, p)),
    );
    const posts = savedPosts.filter((_, i) => visibility[i]);

    const quoteOfIds = posts.filter((p) => p.quoteOf).map((p) => p.quoteOf._id);
    const allIds = [...posts.map((p) => p._id), ...quoteOfIds];

    const [
      likedPostIds,
      bookmarkedPostIds,
      repostedPostIds,
      reactionSummaries,
      myReactions,
    ] = await Promise.all([
      getLikedPostIds(req.user._id, allIds),
      getBookmarkedPostIds(req.user._id, allIds),
      getRepostedPostIds(req.user._id, allIds),
      getReactionSummaries("post", allIds),
      getUserReactions(req.user._id, "post", allIds),
    ]);

    const formatQuoteOf = (quoteOfDoc) => ({
      ...quoteOfDoc._doc,
      images: normalizeImages(quoteOfDoc._doc.images),
      isLiked: likedPostIds.has(quoteOfDoc._id.toString()),
      isBookmarked: bookmarkedPostIds.has(quoteOfDoc._id.toString()),
      isReposted: repostedPostIds.has(quoteOfDoc._id.toString()),
      reactionSummary: reactionSummaries.get(quoteOfDoc._id.toString()) || {},
      myReaction: myReactions.get(quoteOfDoc._id.toString()) || null,
    });

    const formattedPosts = posts.map((post) => ({
      ...post._doc,
      images: normalizeImages(post._doc.images),
      isLiked: likedPostIds.has(post._id.toString()),
      isBookmarked: true,
      isReposted: repostedPostIds.has(post._id.toString()),
      isQuotePost: Boolean(post.quoteOf),
      quoteOf: post.quoteOf ? formatQuoteOf(post.quoteOf) : null,
      reactionSummary: reactionSummaries.get(post._id.toString()) || {},
      myReaction: myReactions.get(post._id.toString()) || null,
    }));

    res.status(200).json({
      posts: formattedPosts,
      totalBookmarks,
      currentPage: page,
      totalPages: Math.ceil(totalBookmarks / limit),
      hasMore: skip + posts.length < totalBookmarks,
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// TOGGLE REPOST (plain repost — no added text)
//
// Mirrors likePost's shape (read-then-act, race safety from the
// Repost collection's unique {user, post} index) but with an extra
// gate: only PUBLIC posts are repostable at all (see isRepostable's
// comment) — reposting a followers-only/only-me post would leak it to
// an audience the original author never granted visibility to. Works
// identically whether `post` is an ordinary post or a quote post
// (quotes are real Posts and are always public — see createQuotePost)
// — reposting a quote reposts the quote itself, not the post it
// embeds.
export const toggleRepost = async (req, res) => {
  try {
    const post = await Post.findById(req.params.id);
    if (!post) {
      return res.status(404).json({ message: "Post not found" });
    }

    const userId = req.user._id;

    if (
      post.user.toString() !== userId.toString() &&
      (await isBlockedEitherWay(userId, post.user))
    ) {
      return res
        .status(403)
        .json({ message: "You can't interact with this post." });
    }

    if (!(await canViewPost(userId, post))) {
      return res.status(404).json({ message: "Post not found" });
    }

    const alreadyReposted = await hasReposted(userId, post._id);
    let reposted;

    if (alreadyReposted) {
      const removed = await removeRepostEdge(userId, post._id);
      reposted = false;
      if (removed) {
        post.repostsCount = Math.max(0, post.repostsCount - 1);
        await post.updateOne({ $inc: { repostsCount: -1 } });
        await Notification.deleteOne({
          recipient: post.user,
          sender: userId,
          type: "repost",
          post: post._id,
        });
      }
    } else {
      // Reposting is inherently a fan-out-to-my-followers action, so
      // (unlike liking) it's gated on the post's audience, not just
      // whether THIS viewer can currently see it — a follower of the
      // author reposting a followers-only post could otherwise leak it
      // to their own followers who never had access.
      if (!isRepostable(post)) {
        return res
          .status(403)
          .json({ message: "This post can't be reposted." });
      }

      const created = await createRepostEdge(userId, post._id);
      reposted = true;
      if (created) {
        post.repostsCount += 1;
        await post.updateOne({ $inc: { repostsCount: 1 } });

        if (
          post.user.toString() !== userId.toString() &&
          !(await hasMuted(post.user, userId))
        ) {
          const newNotif = await Notification.create({
            recipient: post.user,
            sender: userId,
            type: "repost",
            post: post._id,
          });
          try {
            const populatedNotif = await newNotif.populate(
              "sender",
              "name username profilePic verifications isVerified",
            );
            emitToUser(post.user, "newNotification", populatedNotif);
          } catch (socketError) {
            console.error("Repost notification real-time error:", socketError);
          }
        }
      }
    }

    // Reposting changes what shows up in the reposter's followers'
    // feeds, so their caches need invalidating too — not just the
    // reposter's own (mirrors createPost's invalidateFeedCache call).
    invalidateFeedCache(userId);
    invalidateCache(`profile-posts:${userId}:*`);

    try {
      io.to(`post_${post._id}`).emit("repostUpdate", {
        postId: post._id,
        repostsCount: post.repostsCount,
        userId: userId.toString(),
        reposted,
      });
    } catch (socketError) {
      console.error("Repost count emission error:", socketError);
    }

    res.status(200).json({
      reposts: post.repostsCount,
      reposted,
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// CREATE QUOTE POST — a real, independently-authored Post that embeds
// the original via `quoteOf`. A quote is a genuine Post document (not
// a synthetic Repost edge), so it automatically gets its own likes,
// comments, bookmarks, and reposts through every existing post-scoped
// route — no special-casing needed anywhere else. Quoting a quote is
// rejected: only one level of embedding is allowed, so the embed
// target is always a "real" original, never another quote wrapper.
export const createQuotePost = async (req, res) => {
  try {
    const original = await Post.findById(req.params.id);
    if (!original) {
      return res.status(404).json({ message: "Post not found" });
    }

    const userId = req.user._id;

    if (
      original.user.toString() !== userId.toString() &&
      (await isBlockedEitherWay(userId, original.user))
    ) {
      return res
        .status(403)
        .json({ message: "You can't interact with this post." });
    }

    if (!(await canViewPost(userId, original))) {
      return res.status(404).json({ message: "Post not found" });
    }

    if (!isRepostable(original)) {
      return res.status(403).json({ message: "This post can't be quoted." });
    }

    // One level of embedding only — quoting a quote isn't allowed.
    if (original.quoteOf) {
      return res
        .status(403)
        .json({
          message: "You can't quote a quote. Quote the original post instead.",
        });
    }

    const { text } = req.body;

    // Quotes are authored posts too — the quoter's own tier limit applies.
    const charLimit = getCharLimit(req.user);
    if (text && text.length > charLimit) {
      return res.status(400).json({
        message: `Your account tier allows posts up to ${charLimit} characters.`,
      });
    }

    const hashtags = extractHashtags(text);

    const quotePost = await Post.create({
      user: userId,
      text,
      hashtags,
      privacy: POST_PRIVACY.PUBLIC, // a quote is always public — see createQuoteSchema
      quoteOf: original._id,
    });

    original.repostsCount += 1;
    await original.updateOne({ $inc: { repostsCount: 1 } });

    const populatedQuote = await quotePost.populate(
      "user",
      "name username profilePic verifications isVerified",
    );
    const populatedOriginal = await original.populate(
      "user",
      "name username profilePic verifications isVerified",
    );

    // Notify the original author (skip self-quotes, blocked, muted —
    // same guards as every other notification path here).
    try {
      if (
        original.user.toString() !== userId.toString() &&
        !(await hasMuted(original.user, userId))
      ) {
        const newNotif = await Notification.create({
          recipient: original.user,
          sender: userId,
          // A quote is its own thing, not a repost — the recipient's
          // notifications page renders "X quoted your post" from this.
          type: "quote",
          post: original._id,
        });
        const populatedNotif = await newNotif.populate(
          "sender",
          "name username profilePic verifications isVerified",
        );
        emitToUser(original.user, "newNotification", populatedNotif);
      }
    } catch (notifError) {
      console.error("Quote notification error:", notifError.message);
    }

    // Notify mentioned users in the quote's own text — same pattern as
    // createPost.
    try {
      const mentionedUsernames = extractMentions(text);
      if (mentionedUsernames.length) {
        const mentionedUsers = await User.find({
          username: { $in: mentionedUsernames },
          _id: { $ne: userId },
        }).select("_id");
        const blockedIds = await getBlockedEitherWayIds(userId);
        await Promise.all(
          mentionedUsers
            .filter((u) => !blockedIds.has(u._id.toString()))
            .map(async (mentionedUser) => {
              if (await hasMuted(mentionedUser._id, userId)) return;
              const newNotif = await Notification.create({
                recipient: mentionedUser._id,
                sender: userId,
                type: "mention",
                post: quotePost._id,
              });
              const populatedNotif = await newNotif.populate(
                "sender",
                "name username profilePic verifications isVerified",
              );
              emitToUser(mentionedUser._id, "newNotification", populatedNotif);
            }),
        );
      }
    } catch (mentionError) {
      console.error("Quote mention notification error:", mentionError.message);
    }

    invalidateFeedCache(userId);
    invalidateCache(`profile-posts:${userId}:*`);

    const responseBody = {
      ...populatedQuote._doc,
      images: normalizeImages(populatedQuote._doc.images),
      isQuotePost: true,
      isLiked: false,
      isBookmarked: false,
      isReposted: false,
      quoteOf: {
        ...populatedOriginal._doc,
        images: normalizeImages(populatedOriginal._doc.images),
        isLiked: false,
        isBookmarked: false,
        isReposted: false,
      },
      repostedBy: null,
    };

    res.status(201).json(responseBody);

    try {
      if (original.privacy !== POST_PRIVACY.ONLY_ME) {
        emitToFollowersOf(userId, "newPost", responseBody);
      }
    } catch (socketError) {
      console.error("Quote real-time feed emission error:", socketError);
    }
  } catch (error) {
    console.error("CREATE QUOTE POST ERROR:", error.message);
    res.status(500).json({ message: error.message });
  }
};

// GET SINGLE POST BY ID — used by the frontend to open a post's own
// detail modal from an indirect reference (currently: clicking the
// embedded original inside a quote card/modal, where the quote only
// carries a possibly-stale snapshot of the original at quote time).
// Same visibility rules as every other direct-ID route: block check +
// canViewPost, so this can't be used to probe for hidden posts.
export const getPostById = async (req, res) => {
  try {
    const post = await Post.findOne({
      _id: req.params.id,
      removedAt: null,
    })
      .populate("user", "name username profilePic verifications isVerified")
      .populate({
        path: "quoteOf",
        populate: {
          path: "user",
          select: "name username profilePic verifications isVerified",
        },
      });

    if (!post) {
      return res.status(404).json({ message: "Post not found" });
    }

    const userId = req.user._id;

    if (
      post.user._id.toString() !== userId.toString() &&
      (await isBlockedEitherWay(userId, post.user._id))
    ) {
      return res.status(404).json({ message: "Post not found" });
    }

    if (!(await canViewPost(userId, post))) {
      return res.status(404).json({ message: "Post not found" });
    }

    const idsToCheck = [post._id, ...(post.quoteOf ? [post.quoteOf._id] : [])];
    const [
      likedPostIds,
      bookmarkedPostIds,
      repostedPostIds,
      reactionSummaries,
      myReactions,
    ] = await Promise.all([
      getLikedPostIds(userId, idsToCheck),
      getBookmarkedPostIds(userId, idsToCheck),
      getRepostedPostIds(userId, idsToCheck),
      getReactionSummaries("post", idsToCheck),
      getUserReactions(userId, "post", idsToCheck),
    ]);

    const formatted = {
      ...post._doc,
      images: normalizeImages(post._doc.images),
      isLiked: likedPostIds.has(post._id.toString()),
      isBookmarked: bookmarkedPostIds.has(post._id.toString()),
      isReposted: repostedPostIds.has(post._id.toString()),
      isQuotePost: Boolean(post.quoteOf),
      reactionSummary: reactionSummaries.get(post._id.toString()) || {},
      myReaction: myReactions.get(post._id.toString()) || null,
      quoteOf: post.quoteOf
        ? {
            ...post.quoteOf._doc,
            images: normalizeImages(post.quoteOf._doc.images),
            isLiked: likedPostIds.has(post.quoteOf._id.toString()),
            isBookmarked: bookmarkedPostIds.has(post.quoteOf._id.toString()),
            isReposted: repostedPostIds.has(post.quoteOf._id.toString()),
            reactionSummary:
              reactionSummaries.get(post.quoteOf._id.toString()) || {},
            myReaction: myReactions.get(post.quoteOf._id.toString()) || null,
          }
        : null,
    };

    res.status(200).json(formatted);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// CHANGE AUDIENCE — owner-only, PUT-as-set-state (idempotent).
// Invariants this protects:
//  - Reposts/quotes only ever point at PUBLIC posts (see isRepostable), so
//    moving a post OFF public removes its Repost edges and detaches quotes
//    (the quote keeps its own caption; its embed then renders "no longer
//    available", exactly as when an original is deleted).
//  - A currently-promoted post must stay public (promotion feeds filter on it).
//  - "subscribers" needs the creator tier, same as at creation time.
//  - A post that was only-me was never pushed to followers; widening it
//    announces it the way createPost would (published posts only).
export const setPostPrivacy = async (req, res) => {
  try {
    const { privacy } = req.body;

    const post = await Post.findOne({ _id: req.params.id, removedAt: null });
    if (!post) {
      return res.status(404).json({ message: "Post not found" });
    }
    if (post.user.toString() !== req.user._id.toString()) {
      return res.status(403).json({ message: "Not authorized" });
    }

    const previous = post.privacy || POST_PRIVACY.PUBLIC;
    if (previous === privacy) {
      return res.status(200).json({ postId: post._id, privacy, repostsCount: post.repostsCount });
    }

    // A quote is always public by construction (createQuotePost) — its
    // audience isn't a user choice.
    if (post.quoteOf) {
      return res.status(400).json({ message: "A quote post's audience can't be changed." });
    }

    if (privacy === POST_PRIVACY.SUBSCRIBERS && !canPostSubscribersOnly(req.user)) {
      return res.status(403).json({
        message: "Subscribers-only posts require a creator account.",
        code: "SUBSCRIBERS_ONLY_UNAVAILABLE",
      });
    }

    // New subscriber-only posts are blocked while subscriptions are switched
    // off (existing ones stay readable by still-active subscribers).
    if (
      privacy === POST_PRIVACY.SUBSCRIBERS &&
      !(await isFeatureEnabled("subscriptions"))
    ) {
      return res.status(403).json({
        message: "Subscriber-only posts are currently unavailable.",
        code: "FEATURE_DISABLED",
        feature: "subscriptions",
      });
    }

    if (
      privacy !== POST_PRIVACY.PUBLIC &&
      post.promotedUntil &&
      post.promotedUntil > new Date()
    ) {
      return res.status(409).json({
        message: "This post is currently promoted and must stay public.",
        code: "POST_PROMOTED",
      });
    }

    const update = { privacy };
    let repostsRemoved = 0;
    let quotesDetached = 0;

    if (previous === POST_PRIVACY.PUBLIC && privacy !== POST_PRIVACY.PUBLIC) {
      const edges = await removeAllRepostsForPost(post._id);
      repostsRemoved = edges?.deletedCount || 0;
      const quotes = await Post.updateMany(
        { quoteOf: post._id },
        { $set: { quoteOf: null } },
      );
      quotesDetached = quotes?.modifiedCount || 0;
      update.repostsCount = 0;
    }

    await Post.updateOne({ _id: post._id }, { $set: update });

    invalidateFeedCache(req.user._id);
    invalidateCache(`profile-posts:${req.user._id}:*`);
    invalidateCache(`mediakit:${req.user._id}`);
    invalidateCache(`public-post:${post._id}`);
    invalidateCache(`comments:${post._id}`);

    if (previous === POST_PRIVACY.ONLY_ME && !post.scheduledFor) {
      try {
        const fresh = await Post.findById(post._id).populate(
          "user",
          "name username profilePic verifications isVerified",
        );
        await emitNewPostToAudience(req.user._id, privacy, fresh);
      } catch (socketError) {
        console.error("Real-time feed emission error:", socketError);
      }
    }

    res.status(200).json({
      postId: post._id,
      privacy,
      repostsCount: update.repostsCount ?? post.repostsCount,
      repostsRemoved,
      quotesDetached,
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// TOGGLE COMMENTS — owner-only. PUT-as-set-state (same convention as
// like/bookmark): body carries the desired state, so repeated requests are
// idempotent. Existing comments are untouched; only new ones are blocked.
export const setPostComments = async (req, res) => {
  try {
    const { commentsDisabled } = req.body;

    const post = await Post.findOne({ _id: req.params.id, removedAt: null });
    if (!post) {
      return res.status(404).json({ message: "Post not found" });
    }
    if (post.user.toString() !== req.user._id.toString()) {
      return res.status(403).json({ message: "Not authorized" });
    }

    if (post.commentsDisabled !== commentsDisabled) {
      await Post.updateOne({ _id: post._id }, { $set: { commentsDisabled } });

      invalidateFeedCache(req.user._id);
      invalidateCache(`profile-posts:${req.user._id}:*`);
      invalidateCache(`public-post:${post._id}`);
      invalidateCache(`comments:${post._id}`);
    }

    res.status(200).json({ postId: post._id, commentsDisabled });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// DELETE POST
export const deletePost = async (req, res) => {
  try {
    const post = await Post.findById(req.params.id);

    if (!post) {
      return res.status(404).json({ message: "Post not found" });
    }

    if (post.user.toString() !== req.user._id.toString()) {
      return res.status(403).json({ message: "Not authorized" });
    }

    // Delete Cloudinary image(s) safely — deleted in parallel and
    // independently so one failure doesn't block the others. Each entry is
    // a { url, altText } subdocument, and legacy posts may still hold plain
    // URL strings, so the public ID comes from the shared extractor rather
    // than from splitting the entry itself (which used to throw
    // "url.split is not a function" on subdocuments and skip every delete).
    const urlsToDelete = post.images || [];
    await Promise.all(
      urlsToDelete.map(async (image) => {
        const publicId = publicIdFromImageUrl(image);
        if (!publicId) return;
        try {
          await cloudinary.uploader.destroy(`tronites_posts/${publicId}`);
        } catch (err) {
          console.log("Cloudinary delete failed:", err.message);
        }
      }),
    );

    // Delete Cloudinary video, if any — uses the stored publicId
    // directly (recorded at upload time in videoUploadWorker.js) rather
    // than parsing it back out of a URL like the images above do, and
    // needs resource_type: "video" since Cloudinary namespaces
    // image/video destroy calls separately.
    if (post.video?.publicId) {
      try {
        await cloudinary.uploader.destroy(post.video.publicId, {
          resource_type: "video",
        });
      } catch (err) {
        console.log("Cloudinary video delete failed:", err.message);
      }
    }

    // Delete related comments
    await Comment.deleteMany({ post: post._id });

    // Delete related likes/bookmarks/reposts for THIS post — otherwise
    // these edges would stay orphaned, referencing a post that no
    // longer exists.
    await removeAllLikesForPost(post._id);
    await removeAllBookmarksForPost(post._id);
    await removeAllRepostsForPost(post._id);
    await removeAllReactionsForTarget("post", post._id);

    // Quotes of this post are NOT cascade-deleted — a quote is a real,
    // independently-authored Post with its own likes/comments/
    // bookmarks/reposts (see models/Post.js's quoteOf), so it has
    // meaning independent of the original the same way a reply keeps
    // meaning after its parent is gone. Any quote's `quoteOf` populate
    // will simply come back empty once this post is gone;
    // QuotedPostPreview already renders that as "This post is no
    // longer available." — no cascade needed here.

    // If this post IS a quote, decrement the original's repostsCount —
    // createQuotePost incremented it, so deletion must balance it.
    // Best-effort: a missing original (already deleted) is not an error.
    if (post.quoteOf) {
      try {
        await Post.updateOne(
          { _id: post.quoteOf },
          { $inc: { repostsCount: -1 } },
        );
      } catch (err) {
        console.error("Quote repostsCount decrement failed:", err.message);
      }
    }

    // If this post was pinned, clear it from every pinners' pinnedPosts
    // array so their profiles never reference a deleted post. $pull leaves
    // the pinner's OTHER pins intact (pins are now a tier-limited array).
    await User.updateMany(
      { pinnedPosts: post._id },
      { $pull: { pinnedPosts: post._id } },
    );

    await post.deleteOne();

    // Invalidate feed cache
    invalidateFeedCache(req.user._id);
    invalidateCache(`profile-posts:${req.user._id}:*`);
    // The user DTO (which carries the pinnedPost id) is cached under
    // `profile:<ownerId>:*` too — drop it as well, in case the deleted
    // post was the pinned one. Otherwise the stale pinnedPost id lingers
    // for the full cache TTL.
    invalidateCache(`profile:${req.user._id}:*`);
    invalidateCache(`mediakit:${req.user._id}`);

    res.status(200).json({ message: "Post deleted" });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};
