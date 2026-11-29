import mongoose from "mongoose";

// One row per switchable feature. A missing row means "disabled" — the
// service layer (services/featureFlagService.js) owns the defaults, so a
// fresh database ships with every payment feature OFF without a seed step.
const featureFlagSchema = new mongoose.Schema(
  {
    key: { type: String, required: true, unique: true, trim: true },
    enabled: { type: Boolean, default: false },
    // Snapshot of the admin who last flipped it (no populate needed).
    updatedBy: {
      _id: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
      name: { type: String, default: "" },
      username: { type: String, default: null },
    },
  },
  { timestamps: true },
);

const FeatureFlag = mongoose.model("FeatureFlag", featureFlagSchema);

export default FeatureFlag;
