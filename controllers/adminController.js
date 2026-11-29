import mongoose from "mongoose";
import User, { DEFAULT_MODERATOR_PERMISSIONS } from "../models/User.js";
import Report from "../models/Report.js";
import Notification from "../models/Notification.js";
import AuditLog, { AUDIT_ACTIONS } from "../models/AuditLog.js";
import { toAdminUserDTO } from "../dtos/userDTO.js";
import { emitToUser, disconnectUser } from "../socket/socket.js";
import { revokeAllSessions } from "../utils/tokens.js";
import { invalidateCache, invalidateFeedCache } from "../utils/redis.js";
import { logAudit } from "../utils/auditLogger.js";
import {
  grantVerificationToUser,
  revokeVerificationFromUser,
} from "../services/verificationService.js";

// LIST/SEARCH USERS (admin only) — paginated, optional name/username/
// email search and role filter, for the admin panel's user picker.
export const listUsersForAdmin = async (req, res) => {
  try {
    // Phase 6 -- sortBy=reportCount and/or minReportCount=N switch to an
    // aggregation that joins per-owner report totals (Report's
    // {targetOwner:1} index keeps the lookup cheap) so the panel can
    // surface "most reported" accounts. Plain requests keep the fast
    // find() path -- whose select now also carries strikes/permissions
    // so strike badges and the permission editor reflect reality.
    const query = String(req.query.q || "").trim();
    const roleFilter = req.query.role; // "user" | "moderator" | "admin" | undefined
    const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 20, 1), 50);
    const skip = (page - 1) * limit;

    const sortByReportCount = req.query.sortBy === "reportCount";
    const minReportCount = parseInt(req.query.minReportCount, 10) || 0;
    const needsReportsJoin = sortByReportCount || minReportCount > 0;

    const filter = {};
    if (query.length >= 2) {
      filter.$or = [
        { name: { $regex: query, $options: "i" } },
        { username: { $regex: query, $options: "i" } },
        { email: { $regex: query, $options: "i" } },
      ];
    }
    if (["user", "moderator", "admin"].includes(roleFilter)) {
      filter.role = roleFilter;
    }

    if (!needsReportsJoin) {
      const [users, totalUsers] = await Promise.all([
        User.find(filter)
          .select(
            "_id name username email profilePic role createdAt banned suspendedUntil restrictionReason strikes permissions verifications isVerified shadowRanked shadowRankedAt shadowRankedReason",
          )
          .sort({ createdAt: -1 })
          .skip(skip)
          .limit(limit)
          .lean(),
        User.countDocuments(filter),
      ]);

      return res.status(200).json({
        users: users.map(toAdminUserDTO),
        currentPage: page,
        totalPages: Math.ceil(totalUsers / limit),
        hasMore: skip + users.length < totalUsers,
      });
    }

    // Aggregation path -- $lookup attaches every candidate's report
    // total; minReportCount filters AFTER the join so pages are filled
    // with qualifying accounts instead of trimmed to nothing. $facet
    // gets filtered total + page in one round trip.
    const reportCountFilter =
      minReportCount > 0
        ? [{ $match: { reportCount: { $gte: minReportCount } } }]
        : [];
    const sortStage = sortByReportCount
      ? { reportCount: -1, createdAt: -1 }
      : { createdAt: -1 };

    const [agg] = await User.aggregate([
      { $match: filter },
      {
        $lookup: {
          from: "reports",
          localField: "_id",
          foreignField: "targetOwner",
          as: "_reports",
        },
      },
      { $addFields: { reportCount: { $size: "$_reports" } } },
      { $project: { _reports: 0 } },
      {
        $facet: {
          data: [
            ...reportCountFilter,
            { $sort: sortStage },
            { $skip: skip },
            { $limit: limit },
          ],
          total: [...reportCountFilter, { $count: "value" }],
        },
      },
    ]);

    const docs = agg?.data ?? [];
    const totalUsers = agg?.total?.[0]?.value ?? 0;

    res.status(200).json({
      users: docs.map(toAdminUserDTO),
      currentPage: page,
      totalPages: Math.ceil(totalUsers / limit),
      hasMore: skip + docs.length < totalUsers,
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// UPDATE A USER'S ROLE (admin only)
export const updateUserRole = async (req, res) => {
  try {
    const { role } = req.body;
    const targetId = req.params.id;

    // Prevent an admin from demoting themselves out of the only admin
    // account — a self-lockout with no remaining way to grant admin
    // back (per the model comment: role is otherwise only set directly
    // in the database).
    if (targetId === req.user._id.toString() && role !== "admin") {
      const otherAdmins = await User.countDocuments({
        role: "admin",
        _id: { $ne: req.user._id },
      });
      if (otherAdmins === 0) {
        return res.status(400).json({
          message: "You're the only admin — promote another admin before changing your own role.",
        });
      }
    }

    // Phase 5 -- keep permissions coherent across role transitions:
    // promoting to moderator seeds the default set ONLY when no explicit
    // array exists yet (re-granting must not clobber an admin-curated
    // set); demoting to a plain user clears it entirely. Admin targets
    // keep whatever is stored -- their gate short-circuits anyway.
    const preUpdate = await User.findById(targetId).select("permissions verifications");
    if (!preUpdate) {
      return res.status(404).json({ message: "User not found." });
    }

    const updateOps = { role };
    if (
      role === "moderator" &&
      !(preUpdate.permissions && preUpdate.permissions.length)
    ) {
      updateOps.$set = { permissions: [...DEFAULT_MODERATOR_PERMISSIONS] };
    }
    if (role === "user") {
      updateOps.$set = { permissions: [] };
    }

    // Staff badge auto-syncs with role — "role → badge, never badge → role"
    // (see verificationService comment). Promoting to mod/admin adds the
    // staff badge if not already present; demoting to user strips it.
    const hasStaffBadge = (preUpdate.verifications || []).some(
      (v) => v.type === "staff",
    );
    const isStaffRole = role === "moderator" || role === "admin";

    if (isStaffRole && !hasStaffBadge) {
      updateOps.$push = {
        verifications: {
          type: "staff",
          verifiedAt: new Date(),
          expiresAt: null,
          method: "manual",
          reviewedBy: req.user._id,
        },
      };
      updateOps.$set = { ...(updateOps.$set || {}), isVerified: true };
    } else if (!isStaffRole && hasStaffBadge) {
      updateOps.$pull = { verifications: { type: "staff" } };
      // Recompute isVerified — user may still hold other badges
      const remainingBadges = (preUpdate.verifications || []).filter(
        (v) => v.type !== "staff" && (!v.expiresAt || new Date(v.expiresAt) > new Date()),
      );
      if (!remainingBadges.length) {
        updateOps.$set = { ...(updateOps.$set || {}), isVerified: false };
      }
    }

    const user = await User.findByIdAndUpdate(targetId, updateOps, {
      returnDocument: "after",
      runValidators: true,
    }).select("name username email profilePic role createdAt permissions verifications isVerified");

    if (!user) {
      return res.status(404).json({ message: "User not found." });
    }

    // Phase 3 — role changes are exactly what an audit trail exists for.
    logAudit({
      action: "user_role_changed",
      actor: req.user,
      req,
      target: {
        type: "user",
        ref: user._id,
        snapshot: { name: user.name, username: user.username, role: user.role },
      },
      detail: { toRole: role },
    });

    // Force the affected client to re-fetch /auth/me immediately so
    // the new role/permissions are reflected in their UI without waiting
    // for the 15-minute JWT expiry. Best-effort — no error if offline.
    try {
      emitToUser(user._id, "permissionsChanged", { role: user.role });
    } catch (socketError) {
      console.error("permissionsChanged emit error:", socketError.message);
    }

    res.status(200).json({ user: toAdminUserDTO(user) });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// ─── Account restrictions (Phase 2) ─────────────────────────────────────────
//
// suspend / ban / unrestrict. The restriction itself is just three fields
// on User — the real work is the enforcement web around it:
//   authMiddleware     → rejects every API call mid-session
//   loginUser          → rejects new logins with the same codes
//   refreshAccessToken → stops refresh-token rotation for dead accounts
//   revokeAllSessions  → deletes live refresh tokens immediately
//   disconnectUser     → force-drops open sockets (after a warning emit)
// Expired suspensions self-heal: every check compares against now(), so
// access simply resumes with no cleanup job.

const RESTRICTION_TARGET_SELECT =
  "_id name username email profilePic role createdAt banned suspendedUntil restrictionReason verifications isVerified shadowRanked shadowRankedAt shadowRankedReason";

// Auto-escalation thresholds for repeated warnings (see warnUser). At
// AUTO_SUSPEND_STRIKES the account is automatically suspended for
// AUTO_SUSPEND_MS; at AUTO_BAN_STRIKES it's permanently banned. The
// moderator can still override afterwards via the manual suspend/ban/
// unrestrict endpoints.
const AUTO_SUSPEND_STRIKES = 3;
const AUTO_BAN_STRIKES = 5;
const AUTO_SUSPEND_MS = 7 * 24 * 60 * 60 * 1000;

// Backwards-compatible alias for any callers still reading the old name.
const STRIKE_THRESHOLD = AUTO_SUSPEND_STRIKES;

// Shared target guards. Returns an error message string, or null if the
// action may proceed.
const restrictionGuardError = (requester, target) => {
  // Nobody restricts themselves — a moderator locking their own account
  // out mid-action has no undo path except another admin's intervention.
  if (target._id.toString() === requester._id.toString()) {
    return "You can't restrict your own account.";
  }
  // Admins are never restrictable via the API — same self-lockout
  // philosophy as updateUserRole's last-admin guard: privilege disputes
  // between admins are resolved out-of-band, not through these endpoints.
  if (target.role === "admin") {
    return "Admin accounts can't be restricted.";
  }
  // Moderators work bottom-rung only; restricting fellow moderators is an
  // escalation decision reserved for admins (who use these same routes).
  if (requester.role !== "admin" && target.role === "moderator") {
    return "Moderators can't restrict other moderators.";
  }
  return null;
};

// Best-effort enforcement fan-out after a successful DB update. Never
// blocks or fails the response — each piece mirrors existing
// fire-and-forget patterns used elsewhere in the codebase.
const applyRestrictionSideEffects = (userId, payload) => {
  try {
    // Warn first; disconnectUser's built-in delay gives this frame time
    // to flush before the socket dies.
    emitToUser(userId, "accountRestricted", payload);
  } catch (socketError) {
    console.error("accountRestricted emit failed:", socketError.message);
  }
  disconnectUser(userId);
  revokeAllSessions(userId).catch((err) =>
    console.error("revokeAllSessions failed:", err.message),
  );
  invalidateFeedCache(userId);
  invalidateCache(`profile-posts:${userId}:*`);
};

// PUT /admin/users/:id/suspend — requireModerator (mods included).
export const suspendUser = async (req, res) => {
  try {
    const target = await User.findById(req.params.id).select(
      RESTRICTION_TARGET_SELECT,
    );
    if (!target) {
      return res.status(404).json({ message: "User not found." });
    }

    const guardError = restrictionGuardError(req.user, target);
    if (guardError) {
      return res.status(403).json({ message: guardError });
    }
    if (target.banned) {
      return res
        .status(400)
        .json({ message: "This account is permanently banned already." });
    }

    const until = req.body.until;
    if (!(until instanceof Date) || !(until > new Date())) {
      return res
        .status(400)
        .json({ message: "Suspension end must be a date in the future." });
    }

    const updated = await User.findByIdAndUpdate(
      req.params.id,
      {
        $set: {
          suspendedUntil: until,
          restrictionReason: req.body.reason || "",
        },
      },
      { returnDocument: "after", runValidators: true },
    ).select(RESTRICTION_TARGET_SELECT);

    applyRestrictionSideEffects(target._id, {
      code: "ACCOUNT_SUSPENDED",
      reason: req.body.reason || "",
      suspendedUntil: until,
      message: `Your account is suspended until ${until.toLocaleString()}.`,
    });

    logAudit({
      action: "user_suspended",
      actor: req.user,
      req,
      target: {
        type: "user",
        ref: target._id,
        snapshot: { name: target.name, username: target.username, role: target.role },
      },
      detail: { reason: req.body.reason || "", suspendedUntil: until },
    });

    res.status(200).json({ user: toAdminUserDTO(updated) });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// PUT /admin/users/:id/ban — requireAdmin only (higher stakes, and
// structurally unavailable to moderators regardless of client UI).
export const banUser = async (req, res) => {
  try {
    const target = await User.findById(req.params.id).select(
      RESTRICTION_TARGET_SELECT,
    );
    if (!target) {
      return res.status(404).json({ message: "User not found." });
    }

    const guardError = restrictionGuardError(req.user, target);
    if (guardError) {
      return res.status(403).json({ message: guardError });
    }
    if (target.banned) {
      return res
        .status(400)
        .json({ message: "This account is already permanently banned." });
    }

    const updated = await User.findByIdAndUpdate(
      req.params.id,
      {
        // A ban supersedes any active suspension — leaving a stale
        // suspendedUntil would make "unrestrict" ambiguous about which
        // restriction was being lifted.
        $set: {
          banned: true,
          suspendedUntil: null,
          restrictionReason: req.body.reason || "",
        },
      },
      { returnDocument: "after", runValidators: true },
    ).select(RESTRICTION_TARGET_SELECT);

    applyRestrictionSideEffects(target._id, {
      code: "ACCOUNT_BANNED",
      reason: req.body.reason || "",
      suspendedUntil: null,
      message: "Your account has been banned.",
    });

    logAudit({
      action: "user_banned",
      actor: req.user,
      req,
      target: {
        type: "user",
        ref: target._id,
        snapshot: { name: target.name, username: target.username, role: target.role },
      },
      detail: { reason: req.body.reason || "" },
    });

    res.status(200).json({ user: toAdminUserDTO(updated) });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// PUT /admin/users/:id/unrestrict — requireModerator. Clears all three
// fields in one shot; idempotent by construction (clearing an already-
// clear account is a no-op write). No session/socket killing here —
// restoring access means letting the user sign back in normally.
export const unrestrictUser = async (req, res) => {
  try {
    const target = await User.findById(req.params.id).select(
      RESTRICTION_TARGET_SELECT,
    );
    if (!target) {
      return res.status(404).json({ message: "User not found." });
    }

    const guardError = restrictionGuardError(req.user, target);
    if (guardError) {
      return res.status(403).json({ message: guardError });
    }

    const updated = await User.findByIdAndUpdate(
      req.params.id,
      {
        $set: { banned: false, suspendedUntil: null, restrictionReason: "" },
      },
      { returnDocument: "after", runValidators: true },
    ).select(RESTRICTION_TARGET_SELECT);

    // Record WHAT was lifted — reviewing reversals later needs to know
    // whether it was an early suspension end, an unban, or both.
    logAudit({
      action: "user_unrestricted",
      actor: req.user,
      req,
      target: {
        type: "user",
        ref: target._id,
        snapshot: { name: target.name, username: target.username, role: target.role },
      },
      detail: {
        clearedBan: !!target.banned,
        clearedSuspensionUntil: target.suspendedUntil || null,
      },
    });

    res.status(200).json({ user: toAdminUserDTO(updated) });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// --- Audit log (Phase 3) -----------------------------------------------------

// Target types the trail can point at. Mirrors AUDIT_TARGET_TYPES in
// models/AuditLog.js; kept as a local list here so an unknown ?targetType=
// value is ignored rather than silently matching nothing.
const AUDIT_TARGET_TYPES = ["user", "post", "comment", "message", "report", "campaign", "setting"];

// YYYY-MM-DD (what <input type="date"> submits) -> a UTC instant. "from"
// opens at 00:00:00.000Z and "to" closes at 23:59:59.999Z, so a single-day
// filter covers that whole day instead of an empty half-open range.
// Anything not matching the pattern returns null and is ignored, rather
// than becoming an Invalid Date that would poison the query.
const parseAuditDay = (value, endOfDay) => {
  const raw = String(value || "").trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) return null;
  const parsed = new Date(`${raw}T${endOfDay ? "23:59:59.999" : "00:00:00.000"}Z`);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
};

// One filter builder shared by the list, the CSV export, so a downloaded
// file can never disagree with the table it was exported from.
const buildAuditFilter = (query = {}) => {
  const filter = {};

  if (query.action) {
    const actions = String(query.action)
      .split(",")
      .map((a) => a.trim())
      .filter((a) => AUDIT_ACTIONS.includes(a));
    if (actions.length) filter.action = { $in: actions };
  }

  if (AUDIT_TARGET_TYPES.includes(query.targetType)) {
    filter["target.type"] = query.targetType;
  }

  if (query.actor && mongoose.isValidObjectId(query.actor)) {
    filter["actor._id"] = new mongoose.Types.ObjectId(query.actor);
  }

  const from = parseAuditDay(query.from, false);
  const to = parseAuditDay(query.to, true);
  if (from || to) {
    filter.createdAt = {};
    if (from) filter.createdAt.$gte = from;
    if (to) filter.createdAt.$lte = to;
  }

  return filter;
};

// CSV cell: always quoted, inner quotes doubled (RFC 4180). Audit reasons
// and note bodies are free text, so a bare comma or newline would
// otherwise shift every later column.
const csvCell = (value) => {
  if (value === null || value === undefined) return '""';
  return `"${String(value).replace(/"/g, '""')}"`;
};

// GET /admin/audit -- requirePermission("view_audit_log"). Paginated,
// filterable read over the append-only AuditLog collection.
// Query params:
//   page=1   limit=50 (1..100)   offset=0 (wins over page when supplied)
//   sort=-createdAt|createdAt
//   action=user_suspended,user_banned   (CSV; unknown values ignored)
//   targetType=user|post|comment|message|report
//   actor=<userId>
//   from=YYYY-MM-DD  to=YYYY-MM-DD      (UTC day boundaries, inclusive)
export const listAuditLogs = async (req, res) => {
  try {
    const limit = Math.min(
      Math.max(parseInt(req.query.limit, 10) || 50, 1),
      100,
    );
    const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
    // offset stays supported (it is what the pre-page-number UI sent);
    // page is simply the default way to express it now.
    const requestedOffset = parseInt(req.query.offset, 10);
    const offset = Number.isNaN(requestedOffset)
      ? (page - 1) * limit
      : Math.max(requestedOffset, 0);

    const filter = buildAuditFilter(req.query);
    const sortDirection = req.query.sort === "createdAt" ? 1 : -1;

    const [logs, total] = await Promise.all([
      AuditLog.find(filter)
        .sort({ createdAt: sortDirection })
        .skip(offset)
        .limit(limit)
        .lean(),
      AuditLog.countDocuments(filter),
    ]);

    res.status(200).json({
      logs,
      total,
      limit,
      offset,
      currentPage: Math.floor(offset / limit) + 1,
      totalPages: Math.ceil(total / limit),
      hasMore: offset + logs.length < total,
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// GET /admin/audit/export -- same filters as listAuditLogs, the WHOLE
// matching set as CSV (no pagination cap: an export that silently stopped
// at the first page would be worse than useless). Mirrors the attachment
// pattern already used by adCampaignController.exportCampaignReport.
export const exportAuditLogs = async (req, res) => {
  try {
    const filter = buildAuditFilter(req.query);
    const sortDirection = req.query.sort === "createdAt" ? 1 : -1;

    const logs = await AuditLog.find(filter)
      .sort({ createdAt: sortDirection })
      .lean();

    const header = [
      "When (UTC)",
      "Action",
      "Actor name",
      "Actor username",
      "Actor role",
      "Actor ID",
      "Target type",
      "Target ref",
      "Target snapshot",
      "Detail",
      "IP",
      "User agent",
    ];

    const rows = logs.map((log) => [
      log.createdAt ? new Date(log.createdAt).toISOString() : "",
      log.action,
      log.actor?.name || "",
      log.actor?.username || "",
      log.actor?.role || "",
      log.actor?._id ? String(log.actor._id) : "",
      log.target?.type || "",
      log.target?.ref ? String(log.target.ref) : "",
      JSON.stringify(log.target?.snapshot || {}),
      JSON.stringify(log.detail || {}),
      log.ip || "",
      log.userAgent || "",
    ]);

    const csv = [header, ...rows]
      .map((row) => row.map(csvCell).join(","))
      .join("\r\n");

    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader(
      "Content-Disposition",
      `attachment; filename="moderation-audit-log-${new Date().toISOString().slice(0, 10)}.csv"`,
    );
    res.status(200).send(csv);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// GET /admin/audit/pre-audit-resolutions -- requirePermission("view_audit_log").
// The AuditLog collection only starts at Phase 3; resolutions performed
// before then survive solely on the Report rows themselves
// (status/resolvedBy/resolvedAt/resolutionNote). This reads those rows and
// flags which have NO corresponding report_resolved audit entry, so the gap
// is visible instead of silent. Read-only: nothing is inserted.
export const listPreAuditResolutions = async (req, res) => {
  try {
    const limit = Math.min(
      Math.max(parseInt(req.query.limit, 10) || 50, 1),
      100,
    );
    const offset = Math.max(parseInt(req.query.offset, 10) || 0, 0);

    const filter = { resolvedAt: { $ne: null } };

    const [reports, total] = await Promise.all([
      Report.find(filter)
        .sort({ resolvedAt: -1 })
        .skip(offset)
        .limit(limit)
        .populate("resolvedBy", "name username role")
        .lean(),
      Report.countDocuments(filter),
    ]);

    // One extra query instead of N -- { "target.type": 1, "target.ref": 1 }
    // is already indexed on AuditLog (see models/AuditLog.js).
    const loggedRows = reports.length
      ? await AuditLog.find({
          action: "report_resolved",
          "target.type": "report",
          "target.ref": { $in: reports.map((r) => r._id) },
        })
          .select("target.ref")
          .lean()
      : [];
    const logged = new Set(loggedRows.map((row) => String(row.target.ref)));

    res.status(200).json({
      reports: reports.map((r) => ({
        ...r,
        loggedInAuditTrail: logged.has(String(r._id)),
      })),
      total,
      limit,
      offset,
      hasMore: offset + reports.length < total,
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// GET /admin/audit/gaps -- requirePermission("view_audit_log"). The inverse
// of the trail: restriction state that exists on User rows but has NO
// covering audit entry of any kind. This is the honest answer for the
// pre-Phase-3 suspensions -- their actor and application time were never
// stored anywhere, and every audit row requires a real actor (actor._id is
// required), so nothing can reconstruct them. What CAN be done is to stop
// the silence from being invisible. Read-only.
export const listAuditGaps = async (req, res) => {
  try {
    const restricted = await User.find({
      $or: [
        { banned: true },
        { suspendedUntil: { $ne: null } },
        { shadowRanked: true },
      ],
    })
      .select(
        "_id name username role banned suspendedUntil restrictionReason shadowRanked strikes",
      )
      .lean();

    const ids = restricted.map((u) => u._id);
    const coveredRows = ids.length
      ? await AuditLog.find({
          "target.type": "user",
          "target.ref": { $in: ids },
          action: {
            $in: [
              "user_suspended",
              "user_auto_suspended",
              "user_banned",
              "user_auto_banned",
              "user_shadow_ranked",
              "user_shadow_rank_lifted",
            ],
          },
        })
          .select("target.ref action")
          .lean()
      : [];

    const covered = new Map();
    for (const row of coveredRows) {
      const key = String(row.target.ref);
      if (!covered.has(key)) covered.set(key, new Set());
      covered.get(key).add(row.action);
    }

    const gaps = restricted
      .map((u) => {
        const actions = covered.get(String(u._id)) || new Set();
        // A shadow-rank entry must not mask an unlogged ban, so each
        // restriction is matched against its own action family.
        const expected = [];
        if (u.banned) expected.push("user_banned", "user_auto_banned");
        if (u.suspendedUntil) {
          expected.push("user_suspended", "user_auto_suspended");
        }
        if (u.shadowRanked) expected.push("user_shadow_ranked");

        const missing = expected.filter((a) => !actions.has(a));
        return {
          user: {
            _id: u._id,
            name: u.name,
            username: u.username,
            role: u.role,
            banned: !!u.banned,
            suspendedUntil: u.suspendedUntil || null,
            restrictionReason: u.restrictionReason || "",
            shadowRanked: !!u.shadowRanked,
            strikeCount: (u.strikes || []).length,
          },
          missing,
          attributable: false,
          note:
            "No actor or application time was recorded for this state, and none is recoverable -- it predates the audit trail. Shown so the gap is visible; nothing has been invented.",
        };
      })
      .filter((g) => g.missing.length > 0)
      // Oldest restriction first: a long-standing unlogged suspension is
      // the more interesting one.
      .sort((a, b) => {
        const at = a.user.suspendedUntil
          ? new Date(a.user.suspendedUntil).getTime()
          : 0;
        const bt = b.user.suspendedUntil
          ? new Date(b.user.suspendedUntil).getTime()
          : 0;
        return at - bt;
      });

    res.status(200).json({ gaps, total: gaps.length });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// Phase 4 -- formal warnings/strikes. POST /admin/users/:id/warn --
// requireModerator. Appends a strike, notifies the user in-app (reason
// included; neither the reporter NOR the issuing moderator is identified
// in what the user sees), writes user_warned to the Phase 3 audit trail.
// Crossing AUTO_SUSPEND_STRIKES auto-suspends for 7 days; reaching
// AUTO_BAN_STRIKES auto-bans permanently.
export const warnUser = async (req, res) => {
  try {
    const target = await User.findById(req.params.id).select(
      "_id name username role strikes banned deletedAt"
    );
    if (!target) {
      return res.status(404).json({ message: "User not found." });
    }

    // Same rulebook as suspend/ban/unrestrict: nobody warns themselves,
    // admins are never warnable, moderators can't warn other moderators.
    // Warning-specific states on top: already-banned and pending-deletion
    // accounts can't meaningfully receive warnings.
    if (target._id.toString() === req.user._id.toString()) {
      return res.status(403).json({ message: "You can't warn your own account." });
    }
    if (target.role === "admin") {
      return res.status(403).json({ message: "Admin accounts can't be warned." });
    }
    if (req.user.role !== "admin" && target.role === "moderator") {
      return res.status(403).json({ message: "Moderators can't warn other moderators." });
    }
    if (target.banned) {
      return res.status(400).json({ message: "This account is already permanently banned." });
    }
    if (target.deletedAt) {
      return res.status(400).json({ message: "This account is pending deletion." });
    }

    const reportId =
      req.body.reportId && mongoose.isValidObjectId(req.body.reportId)
        ? new mongoose.Types.ObjectId(req.body.reportId)
        : null;

    const updated = await User.findByIdAndUpdate(
      req.params.id,
      {
        $push: {
          strikes: {
            reason: req.body.reason,
            moderator: req.user._id,
            ...(reportId ? { reportId } : {}),
            createdAt: new Date(),
          },
        },
      },
      { returnDocument: "after", runValidators: true }
    ).select(RESTRICTION_TARGET_SELECT + " strikes");

    const strikeCount = updated.strikes.length;

    // Auto-escalation: crossings apply automatically instead of prompting
    // the moderator. ban (5) takes precedence over suspend (3) so the 5th
    // strike always bans rather than re-suspending.
    let autoRestriction = null;
    let autoSuspendUntil = null;
    let autoBanned = false;

    if (strikeCount >= AUTO_BAN_STRIKES) {
      autoRestriction = "banned";
      autoBanned = true;
    } else if (strikeCount >= AUTO_SUSPEND_STRIKES) {
      autoRestriction = "suspended";
      autoSuspendUntil = new Date(Date.now() + AUTO_SUSPEND_MS);
    }

    if (autoRestriction) {
      if (autoBanned) {
        updated.set("banned", true);
      } else {
        updated.set("suspendedUntil", autoSuspendUntil);
      }
      updated.set("restrictionReason", req.body.reason || "");
      await updated.save();

      applyRestrictionSideEffects(target._id, {
        code: autoBanned ? "ACCOUNT_BANNED" : "ACCOUNT_SUSPENDED",
        reason: req.body.reason || "",
        ...(autoSuspendUntil ? { suspendedUntil: autoSuspendUntil } : {}),
        message: autoBanned
          ? "Your account has been banned after repeated warnings."
          : "Your account has been auto-suspended for 7 days after repeated warnings.",
      });

      logAudit({
        action: autoBanned ? "user_auto_banned" : "user_auto_suspended",
        actor: req.user,
        req,
        target: {
          type: "user",
          ref: target._id,
          snapshot: {
            name: target.name,
            username: target.username,
            role: target.role,
          },
        },
        detail: {
          reason: req.body.reason,
          reportId: reportId || null,
          strikeCount,
          ...(autoSuspendUntil ? { suspendedUntil: autoSuspendUntil } : {}),
        },
      });
    }

    logAudit({
      action: "user_warned",
      actor: req.user,
      req,
      target: {
        type: "user",
        ref: target._id,
        snapshot: { name: target.name, username: target.username, role: target.role },
      },
      detail: { reason: req.body.reason, reportId: reportId || null, strikeCount },
    });

    // In-app notification, best effort. sender stays set (the schema
    // requires it) but the notifications page never renders it for
    // moderator_warning -- the user sees "Moderation team" plus the
    // reason, nothing more.
    try {
      const newNotif = await Notification.create({
        recipient: target._id,
        sender: req.user._id,
        type: "moderator_warning",
        message: req.body.reason,
      });
      const populatedNotif = await newNotif.populate(
        "sender",
        "name username profilePic verifications isVerified"
      );
      emitToUser(target._id, "newNotification", populatedNotif);
    } catch (notifError) {
      console.error("Warning notification failed:", notifError.message);
    }

    res.status(200).json({
      strikeCount,
      autoRestriction,
      banned: autoBanned,
      suspendedUntil: autoSuspendUntil,
      user: toAdminUserDTO(updated),
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// ─── Granular permissions (Phase 5) ──────────────────────────────────────────

// PUT /admin/users/:id/permissions -- requireAdmin. Whole-array
// replacement of a MODERATOR's explicit permission set (see
// middleware/requirePermission.js for resolution semantics: non-empty
// array is authoritative; empty falls back to defaults). Admins are
// rejected -- their access is implicit and cannot be tuned; plain users
// are rejected too -- grant capabilities by promoting first, never by
// handing permissions to an account every route already rejects.
export const updateUserPermissions = async (req, res) => {
  try {
    const target = await User.findById(req.params.id).select(
      "_id name username email profilePic role permissions createdAt"
    );
    if (!target) {
      return res.status(404).json({ message: "User not found." });
    }
    if (target.role !== "moderator") {
      return res.status(400).json({
        message:
          target.role === "admin"
            ? "Admins hold every permission implicitly."
            : "Permissions apply to moderators -- promote this account first.",
      });
    }

    const previousPermissions = Array.isArray(target.permissions)
      ? target.permissions
      : [];

    const updated = await User.findByIdAndUpdate(
      req.params.id,
      { $set: { permissions: req.body.permissions } },
      { returnDocument: "after", runValidators: true },
    ).select("name username email profilePic role createdAt permissions banned suspendedUntil restrictionReason strikes");

    logAudit({
      action: "user_permissions_changed",
      actor: req.user,
      req,
      target: {
        type: "user",
        ref: target._id,
        snapshot: {
          name: target.name,
          username: target.username,
          role: target.role,
        },
      },
      detail: {
        permissions: req.body.permissions,
        previousPermissions,
      },
    });

    // Force client re-fetch of /auth/me so new permissions apply immediately.
    try {
      emitToUser(updated._id, "permissionsChanged", {
        permissions: updated.permissions,
      });
    } catch (socketError) {
      console.error("permissionsChanged emit error:", socketError.message);
    }

    res.status(200).json({ user: toAdminUserDTO(updated) });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// POST /admin/users/bulk -- requireAdmin. Applies one restriction action
// across up to 100 accounts, mirroring the exact guard/update/side-effect/
// audit sequence of the single-user endpoints. Partial-success semantics:
// each id gets its own result row and HTTP stays 200 even when some fail
// (self/admin targets, already-banned accounts), while every successful
// write logs its own audit entry -- the trail answers "who restricted
// THIS account" per user, never as one batched blob. Deliberately omits
// the plan doc's bulk "role" action: mass role changes are a privilege-
// escalation foot-gun with no consumer.
export const bulkUpdateUsers = async (req, res) => {
  const { userIds, action, until, reason } = req.body;

  // Dedupe preserving order; invalid ObjectIds are dropped here so one
  // garbage id cannot poison the batch (zod already capped size).
  const seen = new Set();
  const ids = [];
  for (const raw of userIds) {
    if (!mongoose.isValidObjectId(raw)) continue;
    const key = new mongoose.Types.ObjectId(raw).toString();
    if (!seen.has(key)) {
      seen.add(key);
      ids.push(key);
    }
  }
  if (!ids.length) {
    return res.status(400).json({ message: "No valid user ids supplied." });
  }

  const results = [];
  let succeeded = 0;

  for (const id of ids) {
    try {
      const target = await User.findById(id).select(
        "_id name username role banned suspendedUntil deletedAt"
      );
      if (!target) {
        results.push({ userId: id, ok: false, error: "User not found." });
        continue;
      }

      const guardError = restrictionGuardError(req.user, target);
      if (guardError) {
        results.push({ userId: id, ok: false, error: guardError });
        continue;
      }
      // Parity with banUser's early-out; suspend/unrestrict stay
      // idempotent by design, exactly like their single-user versions.
      if (action === "ban" && target.banned) {
        results.push({
          userId: id,
          ok: false,
          error: "Already permanently banned.",
        });
        continue;
      }

      let setOps;
      let sideEffects = null;
      let auditAction;
      if (action === "suspend") {
        setOps = { suspendedUntil: until, restrictionReason: reason || "" };
        sideEffects = {
          code: "ACCOUNT_SUSPENDED",
          reason: reason || "",
          suspendedUntil: until,
          message: `Your account is suspended until ${until.toLocaleString()}.`,
        };
        auditAction = "user_suspended";
      } else if (action === "ban") {
        setOps = {
          banned: true,
          suspendedUntil: null,
          restrictionReason: reason || "",
        };
        sideEffects = {
          code: "ACCOUNT_BANNED",
          reason: reason || "",
          suspendedUntil: null,
          message: "Your account has been banned.",
        };
        auditAction = "user_banned";
      } else {
        setOps = { banned: false, suspendedUntil: null, restrictionReason: "" };
        auditAction = "user_unrestricted";
      }

      const updated = await User.findByIdAndUpdate(
        id,
        { $set: setOps },
        { returnDocument: "after", runValidators: true },
      ).select(RESTRICTION_TARGET_SELECT);

      if (sideEffects) applyRestrictionSideEffects(target._id, sideEffects);

      logAudit({
        action: auditAction,
        actor: req.user,
        req,
        target: {
          type: "user",
          ref: target._id,
          snapshot: {
            name: target.name,
            username: target.username,
            role: target.role,
          },
        },
        detail:
          action === "suspend"
            ? { reason: reason || "", suspendedUntil: until, bulk: true }
            : action === "ban"
              ? { reason: reason || "", bulk: true }
              : {
                  clearedBan: !!target.banned,
                  clearedSuspensionUntil: target.suspendedUntil || null,
                  bulk: true,
                },
      });

      succeeded += 1;
      results.push({ userId: id, ok: true });
    } catch (e) {
      results.push({ userId: id, ok: false, error: e.message });
    }
  }

  res.status(200).json({
    results,
    succeeded,
    failed: results.length - succeeded,
  });
};

// ─── Verification badges (Phase 1 — manual grant/revoke only) ─────────────
//
// CLAIM model, not status: each badge asserts one specific, falsifiable
// thing. "staff" is never independently grantable through this endpoint —
// it derives from `role` in one direction only (role → badge). Everything
// else requires manage_verification, kept separate from manage_users so
// "can suspend accounts" and "can attest identity" stay different blast
// radii (see PERMISSIONS comment in models/User.js).

// POST /admin/users/:id/verification -- requirePermission("manage_verification").
// Grants one badge type. Idempotent per-type: re-granting an existing,
// non-expired badge just refreshes verifiedAt/entityName/expiresAt rather
// than duplicating the subdocument.
export const grantVerification = async (req, res) => {
  try {
    const { type, entityName, expiresAt } = req.body;

    const target = await grantVerificationToUser({
      userId: req.params.id,
      type,
      entityName,
      expiresAt,
      reviewedBy: req.user._id,
    });

    logAudit({
      action: "user_verification_granted",
      actor: req.user,
      req,
      target: {
        type: "user",
        ref: target._id,
        snapshot: {
          name: target.name,
          username: target.username,
          role: target.role,
        },
      },
      detail: { verificationType: type, entityName: entityName || "", expiresAt: expiresAt || null },
    });

    res.status(200).json({ user: toAdminUserDTO(target) });
  } catch (error) {
    res.status(error.statusCode || 500).json({ message: error.message });
  }
};

// DELETE /admin/users/:id/verification/:type -- requirePermission("manage_verification").
// Drops one badge type. Staff badges can be revoked here (e.g. offboarding
// edge case) even though they can't be *granted* here — the asymmetry is
// intentional: taking a badge away is always safe, handing one out bypassing
// the role-derivation rule is not.
export const revokeVerification = async (req, res) => {
  try {
    const { type } = req.params;
    const { reason } = req.body;

    const target = await revokeVerificationFromUser({
      userId: req.params.id,
      type,
    });

    logAudit({
      action: "user_verification_revoked",
      actor: req.user,
      req,
      target: {
        type: "user",
        ref: target._id,
        snapshot: {
          name: target.name,
          username: target.username,
          role: target.role,
        },
      },
      detail: { verificationType: type, reason: reason || "" },
    });

    res.status(200).json({ user: toAdminUserDTO(target) });
  } catch (error) {
    res.status(error.statusCode || 500).json({ message: error.message });
  }
};

// ── Feature 9: Shadow-rank throttle ─────────────────────────────────────────
// PUT /admin/users/:id/shadow-rank { shadowRanked: boolean, reason: string }
// Reduces algorithmic reach for flagged accounts without suspending them.
// Posts still appear in Following feed (chronological) — only For You /
// Trending discovery is throttled (0.05× score multiplier in forYouService).
export const setShadowRank = async (req, res) => {
  try {
    const { shadowRanked, reason } = req.body;
    const target = await User.findById(req.params.id).select(
      "_id name username role banned deletedAt"
    );
    if (!target) return res.status(404).json({ message: "User not found." });
    if (target.role === "admin") {
      return res.status(403).json({ message: "Admin accounts can't be shadow-ranked." });
    }
    if (target.deletedAt) {
      return res.status(400).json({ message: "This account is pending deletion." });
    }

    const update = shadowRanked
      ? { shadowRanked: true, shadowRankedAt: new Date(), shadowRankedReason: reason || "" }
      : { shadowRanked: false, shadowRankedAt: null, shadowRankedReason: "" };

    const updated = await User.findByIdAndUpdate(
      req.params.id,
      { $set: update },
      { returnDocument: "after" }
    ).select(RESTRICTION_TARGET_SELECT + " shadowRanked shadowRankedAt shadowRankedReason");

    logAudit({
      action: shadowRanked ? "user_shadow_ranked" : "user_shadow_rank_lifted",
      actor: req.user,
      req,
      target: {
        type: "user",
        ref: target._id,
        snapshot: { name: target.name, username: target.username },
      },
      detail: { reason: reason || "", shadowRanked },
    });

    // Invalidate feed caches so the change takes effect immediately
    invalidateFeedCache(target._id);

    res.status(200).json({ user: toAdminUserDTO(updated), shadowRanked });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};
