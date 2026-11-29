import express from "express";
import { getPublicFeatures } from "../controllers/featureController.js";

const router = express.Router();

// Public on purpose — see getPublicFeatures.
router.get("/", getPublicFeatures);

export default router;
