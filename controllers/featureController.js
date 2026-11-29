import { io } from "../socket/socket.js";
import { logAudit } from "../utils/auditLogger.js";
import {
  ALL_KEYS,
  FEATURE_META,
  computeEffective,
  getEffectiveFlags,
  getRawFlags,
  setFeatureFlag,
} from "../services/featureFlagService.js";

// PUBLIC — GET /api/features. No auth: the client needs it before login
// (landing, tiers, public profiles). Returns effective flags only.
export const getPublicFeatures = async (_req, res) => {
  try {
    res.set("Cache-Control", "no-store");
    res.status(200).json({ features: await getEffectiveFlags() });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// ADMIN — GET /api/admin/features. Raw toggle state + metadata for the panel.
export const getAdminFeatures = async (_req, res) => {
  try {
    const raw = await getRawFlags();
    res.status(200).json({
      features: ALL_KEYS.map((key) => ({
        key,
        ...FEATURE_META[key],
        isMaster: key === "payments",
        enabled: raw[key].enabled,
        updatedAt: raw[key].updatedAt,
        updatedBy: raw[key].updatedBy,
      })),
      effective: computeEffective(raw),
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// ADMIN — PUT /api/admin/features/:key  { enabled: boolean }
export const updateFeature = async (req, res) => {
  try {
    const { key } = req.params;
    const { enabled } = req.body;
    if (!ALL_KEYS.includes(key)) {
      return res.status(404).json({ message: "Unknown feature." });
    }

    const before = (await getRawFlags())[key]?.enabled ?? false;
    if (before === enabled) {
      return res.status(200).json({ key, enabled, unchanged: true });
    }

    const doc = await setFeatureFlag({ key, enabled, actor: req.user });
    const effective = await getEffectiveFlags();

    // Push to every connected client so toggles apply live.
    io.emit("features:updated", effective);

    logAudit({
      action: "feature_flag_changed",
      actor: req.user,
      target: {
        type: "setting",
        ref: doc._id,
        snapshot: { key, label: FEATURE_META[key].label },
      },
      detail: { key, from: before, to: enabled },
      req,
    });

    res.status(200).json({ key, enabled: doc.enabled, effective });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

