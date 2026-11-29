import express from "express";
import protect from "../middleware/authMiddleware.js";
import requireFeature from "../middleware/requireFeature.js";
import {
  listCampaigns,
  getCampaign,
  createCampaign,
  updateCampaign,
  initiateCampaignPayment,
  verifyCampaignPayment,
  exportCampaignReport,
  cancelCampaign,
} from "../controllers/adCampaignController.js";

const router = express.Router();

router.get("/", protect, listCampaigns);
// Creating/editing/paying campaigns is switchable; list/get/export/verify/
// cancel stay open so existing campaigns and in-flight payments resolve.
router.post("/", protect, requireFeature("promotions"), createCampaign);
router.get("/:id", protect, getCampaign);
router.put("/:id", protect, requireFeature("promotions"), updateCampaign);
router.post(
  "/:id/pay",
  protect,
  requireFeature("promotions"),
  initiateCampaignPayment,
);
router.get("/:id/verify", protect, verifyCampaignPayment);
router.get("/:id/export", protect, exportCampaignReport);
router.delete("/:id", protect, cancelCampaign);

export default router;
