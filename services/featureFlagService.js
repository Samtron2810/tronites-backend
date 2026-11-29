import FeatureFlag from "../models/FeatureFlag.js";
import { deleteCacheKey, getOrSetCache } from "../utils/redis.js";

// Admin-controlled switches for every money-moving feature.
//
//   payments       master switch — when OFF, every flag below is OFF
//   tipping        tips to creators
//   subscriptions  creator subscription plans + subscribe + subscriber-only posts
//   badges         paid badge (business) application payments
//   promotions     paid post promotions + paid ad campaigns
//   payouts        creator earnings dashboard, bank details, withdrawals
//
// Free admin/moderator-granted promotions are NOT behind any flag.
export const MASTER_KEY = "payments";
export const FEATURE_KEYS = [
  "tipping",
  "subscriptions",
  "badges",
  "promotions",
  "payouts",
];
export const ALL_KEYS = [MASTER_KEY, ...FEATURE_KEYS];

export const FEATURE_META = {
  payments: {
    label: "All payments (master switch)",
    description: "Turn off to disable every payment feature at once.",
  },
  tipping: {
    label: "Tipping",
    description: "Let users send paid tips to creators.",
  },
  subscriptions: {
    label: "Creator subscriptions",
    description:
      "Subscription plans, subscribing, and new subscriber-only posts. Existing subscribers keep access until their period ends.",
  },
  badges: {
    label: "Paid badges",
    description:
      "Business badge application fee. Existing badges are kept and never expire while this is off.",
  },
  promotions: {
    label: "Paid promotions & ad campaigns",
    description:
      "Self-serve promoted posts and ad campaigns. Free admin-granted promotions always work.",
  },
  payouts: {
    label: "Creator earnings & payouts",
    description: "Earnings dashboard, bank details and withdrawal requests.",
  },
};

const CACHE_KEY = "feature-flags:v1";
const CACHE_TTL_SECONDS = 30;
const MEMO_TTL_MS = 3000;

let memo = null; // { at, raw }

const loadRaw = async () => {
  const rows = await FeatureFlag.find({ key: { $in: ALL_KEYS } })
    .select("key enabled updatedAt updatedBy")
    .lean();
  const raw = Object.fromEntries(
    ALL_KEYS.map((k) => [k, { enabled: false, updatedAt: null, updatedBy: null }]),
  );
  for (const row of rows) {
    raw[row.key] = {
      enabled: Boolean(row.enabled),
      updatedAt: row.updatedAt || null,
      updatedBy: row.updatedBy?._id ? row.updatedBy : null,
    };
  }
  return raw;
};

// Raw per-key state (what the admin toggled), before the master switch.
export const getRawFlags = async () => {
  if (memo && Date.now() - memo.at < MEMO_TTL_MS) return memo.raw;
  const raw = await getOrSetCache(CACHE_KEY, loadRaw, CACHE_TTL_SECONDS);
  memo = { at: Date.now(), raw };
  return raw;
};

export const computeEffective = (raw) => {
  const master = Boolean(raw[MASTER_KEY]?.enabled);
  return Object.fromEntries(
    FEATURE_KEYS.map((k) => [k, master && Boolean(raw[k]?.enabled)]),
  );
};

// What clients see: { tipping, subscriptions, badges, promotions, payouts }
export const getEffectiveFlags = async () => computeEffective(await getRawFlags());

export const isFeatureEnabled = async (key) => {
  if (!FEATURE_KEYS.includes(key)) return false;
  try {
    return Boolean((await getEffectiveFlags())[key]);
  } catch (err) {
    // Fail CLOSED: if the flag store is unreachable, never open a payment path.
    console.error(`[featureFlags] lookup failed for "${key}":`, err.message);
    return false;
  }
};

export const setFeatureFlag = async ({ key, enabled, actor }) => {
  const doc = await FeatureFlag.findOneAndUpdate(
    { key },
    {
      $set: {
        enabled: Boolean(enabled),
        updatedBy: {
          _id: actor._id,
          name: actor.name || "",
          username: actor.username || null,
        },
      },
    },
    { upsert: true, returnDocument: "after", setDefaultsOnInsert: true },
  ).lean();
  memo = null;
  await deleteCacheKey(CACHE_KEY);
  return doc;
};

export const invalidateFeatureFlagCache = async () => {
  memo = null;
  await deleteCacheKey(CACHE_KEY);
};
