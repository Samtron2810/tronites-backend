import express from "express";
import protect from "../middleware/authMiddleware.js";
import requireCreator from "../middleware/requireCreator.js";
import optionalProtect from "../middleware/optionalProtect.js";
import requireFeature from "../middleware/requireFeature.js";
import {
  // Tips
  initiateTip,
  verifyTip,
  getReceivedTips,
  // Plans & Subscriptions
  getCreatorPlan,
  upsertCreatorPlan,
  initiateSubscription,
  verifySubscription,
  cancelSubscription,
  getSubscriptionStatus,
  getSubscribers,
  // Subscriber post access check
  checkSubscriberAccess,
  // Earnings & Payouts
  getEarnings,
  upsertBankAccount,
  getBankAccount,
  getBanks,
  resolveBankAccount,
  requestPayout,
  getPayoutHistory,
  // Media Kit
  getMediaKit,
} from "../controllers/creatorMonetizationController.js";

const router = express.Router();

// ── Public (no auth required) ───────────────────────────────────────────────
// Media kit — visible to brands, viewers, anyone
router.get("/media-kit/:creatorId", getMediaKit);
// Creator's subscription plan — visible on their profile
// optionalProtect so "/plan/me" resolves req.user (it was undefined before).
router.get(
  "/plan/:creatorId",
  optionalProtect,
  requireFeature("subscriptions"),
  getCreatorPlan,
);

// ── Authenticated ───────────────────────────────────────────────────────────
router.use(protect);

// Tips
// Only INITIATION is gated; verify/cancel/status/can-view stay open so
// in-flight payments complete and existing subscribers keep access.
router.post("/tips/initiate", requireFeature("tipping"), initiateTip);
router.get("/tips/verify/:reference", verifyTip);
// Subscription initiation & verification (subscriber-side)
router.post(
  "/subscribe/initiate",
  requireFeature("subscriptions"),
  initiateSubscription,
);
router.get("/subscribe/verify/:reference", verifySubscription);
router.delete("/subscribe/:creatorId", cancelSubscription);
router.get("/subscribe/status/:creatorId", getSubscriptionStatus);
// Subscriber access check for locked posts
router.get("/can-view/:postId", checkSubscriberAccess);

// ── Creator-only routes ─────────────────────────────────────────────────────
router.use(requireCreator);

// Tips received by this creator
router.get("/tips/received", requireFeature("tipping"), getReceivedTips);
// Plan management
router.post("/plan", requireFeature("subscriptions"), upsertCreatorPlan);
// Subscriber list
router.get("/subscribers", requireFeature("subscriptions"), getSubscribers);
// Earnings dashboard
router.get("/earnings", requireFeature("payouts"), getEarnings);
// Bank account
router.get("/bank-account", requireFeature("payouts"), getBankAccount);
router.post("/bank-account", requireFeature("payouts"), upsertBankAccount);
router.get("/banks", requireFeature("payouts"), getBanks);
router.post(
  "/bank-account/resolve",
  requireFeature("payouts"),
  resolveBankAccount,
);
// Payouts
router.post("/payout/request", requireFeature("payouts"), requestPayout);
router.get("/payout/history", requireFeature("payouts"), getPayoutHistory);

export default router;
