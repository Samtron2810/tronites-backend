import { isFeatureEnabled } from "../services/featureFlagService.js";

// Server-side lock for a switchable feature. The UI hides disabled
// features, but this is the real enforcement. Gate only calls that START
// new money movement or manage a payment feature — leave "verify" routes
// and the Paystack webhook open so an in-flight payment still completes.
const requireFeature = (key) => async (req, res, next) => {
  if (await isFeatureEnabled(key)) return next();
  return res.status(403).json({
    message: "This feature is currently unavailable.",
    code: "FEATURE_DISABLED",
    feature: key,
  });
};

export default requireFeature;
