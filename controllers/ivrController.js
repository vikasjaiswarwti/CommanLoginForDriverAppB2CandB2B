// controllers/ivrController.js
//
// IVR number masking: the driver calls the customer through a masked number,
// so neither side sees the other's real mobile. Every attempt is stored in
// driver_ivr_call_logs (success or failure) for per-driver tracking.
//
// Masking service (from .env):
//   POST {IVR_MASKING_URL}   header X-Api-Key: {IVR_API_KEY}
//   { partyA, partyB, ttlMinutes, referenceId, tenantName, tripId }
//
// App endpoint
//   POST /ivr/create-masking-session
//     { userid, token, BookingID, BookingType: "B2B"|"B2C", customerMobile,
//       driverMobile?, ttlMinutes? }
//     partyA = driverMobile from the body when sent, else the auth record's number
//     Invalid / missing token → driver is logged out (Wise + MMT, same as
//     /logout-common-driver) and 401 { success:false, message, logout:true }
//
// Dashboard endpoints (x-api-key = DASHBOARD_API_KEY when that is set)
//   GET /ivr/call-logs?[vehicleNumber][&BookingID][&success=true|false][&from&to][&cursor]
//   GET /ivr/call-summary?[from=YYYY-MM-DD][&to=YYYY-MM-DD][&vehicleNumber]

const axios = require("axios");
const mongoose = require("mongoose");
const DriverIvrCallLog = require("../models/DriverIvrCallLog");
const time = require("../utils/time");
const {
  recordExternalCall,
  logLoginEvent,
  normalizeVehicle,
} = require("../utils/loginHistoryLogger");
const { UNAUTHORIZED_MESSAGE, verifyDriverSession } = require("../utils/sessionAuth");

const DEFAULT_TTL_MINUTES = Number(process.env.IVR_TTL_MINUTES) || 60;
const MAX_TTL_MINUTES = 24 * 60;
const IVR_TIMEOUT_MS = Number(process.env.IVR_TIMEOUT_MS) || 8000;
const LOGS_PAGE_SIZE = 20;
const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;

const bookingSystem = (type) => {
  const t = String(type ?? "").toLowerCase();
  if (t === "b2b" || t === "btob") return "b2b";
  if (t === "b2c" || t === "btoc") return "b2c";
  return null;
};

// "+91 98106-54125" / 919810654125 → "9810654125"; null if not a 10-digit Indian mobile
const toMobile = (v) => {
  const digits = String(v ?? "").replace(/\D/g, "");
  const ten = digits.length > 10 ? digits.slice(-10) : digits;
  return /^[6-9]\d{9}$/.test(ten) ? ten : null;
};

// Driver's mobile from the auth record (MMT contact, or Wise MobileNo)
const driverMobileOf = (authRecord) =>
  toMobile(authRecord?.driverContact) ||
  toMobile(authRecord?.driver?.contact) ||
  toMobile(authRecord?.wiseMobileNo);

const hasValidApiKey = (req) => {
  const apiKey = process.env.DASHBOARD_API_KEY;
  return !apiKey || req.headers?.["x-api-key"] === apiKey;
};

// "2026-12-11" (IST) → UTC Date at that day's IST midnight; null if invalid
const istDayStart = (dateStr) => {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dateStr ?? ""));
  if (!m) return null;
  const utc = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) - IST_OFFSET_MS;
  if (new Date(utc + IST_OFFSET_MS).getUTCDate() !== Number(m[3])) return null;
  return new Date(utc);
};
const todayIst = () => new Date(Date.now() + IST_OFFSET_MS).toISOString().slice(0, 10);

// from/to (IST dates, inclusive) → { $gte, $lt } on createdAt, or an error string
const dateRange = (from, to, defaultToToday) => {
  const f = from || (defaultToToday ? todayIst() : null);
  const t = to || f;
  if (!f) return { range: null };
  const start = istDayStart(f);
  const endDay = istDayStart(t);
  if (!start || !endDay) return { error: "from / to must be YYYY-MM-DD" };
  if (start > endDay) return { error: "from must not be after to" };
  return { range: { $gte: start, $lt: new Date(endDay.getTime() + 24 * 60 * 60 * 1000) } };
};

// ─────────────────────────────────────────────
// Forced logout on an invalid token — same steps as /logout-common-driver:
// Wise session closed via Wise's Logout API (values from the auth record
// only), MMT cleared locally, activeSession cleared, "logout" login-history
// entry written. → loggedOutFrom: ["wise", "mmt"] | [] if nothing was active.
// ─────────────────────────────────────────────
const forceLogout = async (req, authRecord, reason) => {
  const vehicle = authRecord.vehicleNumber;
  const wiseActive = !!(authRecord.b2b?.verified && authRecord.b2b?.token);
  const mmtActive = !!(authRecord.b2c?.verified && authRecord.b2c?.token);
  const loggedOutFrom = [];
  let wiseCallLog = null;

  if (!wiseActive && !mmtActive) return loggedOutFrom;

  if (wiseActive) {
    const url = `${process.env.WISE_BASE_URL}/api/Chauffuer/Logout`;
    const params = {
      token: authRecord.wiseToken || authRecord.b2b.token,
      userid: authRecord.wiseUserId || vehicle,
      AllocationID: authRecord.wiseAllocationId,
      Status: 0,
    };
    const sentAt = new Date();
    try {
      const response = await axios.get(url, { params, timeout: Number(process.env.WISE_TIMEOUT_MS) || 5000 });
      console.log(`${time.tds()} [IVR] WISE Logout response for vehicle=${vehicle}:`, response.data);
      wiseCallLog = recordExternalCall({ endpoint: "Logout", url, params, sentAt, response });
    } catch (err) {
      console.error(`${time.tds()} [IVR] WISE Logout FAILED for vehicle=${vehicle}:`, err.message);
      wiseCallLog = recordExternalCall({ endpoint: "Logout", url, params, sentAt, error: err });
    }
    authRecord.b2b.verified = false;
    authRecord.b2b.token = "";
    loggedOutFrom.push("wise");
  }

  if (mmtActive) {
    authRecord.b2c.verified = false;
    authRecord.b2c.token = "";
    loggedOutFrom.push("mmt");
  }

  authRecord.activeSession = null;
  await authRecord.save();

  await logLoginEvent(req, {
    vehicleNumber: vehicle,
    authRecordId: authRecord._id,
    action: "logout",
    status: "success",
    source: loggedOutFrom.length === 2 ? "both" : loggedOutFrom[0],
    httpStatus: 401,
    message: `forced logout from IVR: ${reason}`,
    externalCalls: [wiseCallLog],
  });

  return loggedOutFrom;
};

// ─────────────────────────────────────────────
// POST /ivr/create-masking-session
// ─────────────────────────────────────────────
const createMaskingSession = async (req, res) => {
  const startedAt = Date.now();
  const { userid, token, BookingID, BookingType, customerMobile, driverMobile, ttlMinutes } =
    req.body ?? {};
  const vehicleNumber = normalizeVehicle(userid) || "unknown";
  const system = bookingSystem(BookingType);
  const bookingId = String(BookingID ?? "").trim();

  // Everything about the attempt, filled in as we go and saved at the end
  const log = {
    vehicleNumber,
    authRecordId: null,
    bookingType: system,
    bookingId,
    externalCall: null,
  };

  const respond = async (status, body, errorCode = null) => {
    console[status >= 500 ? "error" : status >= 400 ? "warn" : "log"](
      `${time.tds()} [IVR] ← vehicle=${vehicleNumber} booking=${system ?? "-"}:${bookingId || "-"}` +
        ` http=${status}${errorCode ? ` error=${errorCode}` : ""} (${Date.now() - startedAt}ms)`,
    );
    // Only attempts with a valid booking are worth tracking (and pass schema validation)
    if (system && bookingId && vehicleNumber !== "unknown") {
      try {
        await DriverIvrCallLog.create({
          ...log,
          success: status === 200,
          errorCode,
          appResponse: { status, body },
        });
      } catch (err) {
        console.error(`${time.tds()} [IVR] Failed to write call log:`, err.message);
      }
    }
    return res.status(status).json(body);
  };
  const fail = (status, message, errorCode) =>
    respond(status, { success: false, message }, errorCode);

  console.log(
    `${time.tds()} [IVR] → vehicle=${vehicleNumber} BookingType=${BookingType ?? "-"} BookingID=${bookingId || "-"}`,
  );

  try {
    if (!userid) return fail(400, "userid (vehicle number) is required", "BAD_REQUEST");

    // Token first: an invalid token always means 401 + logout, whatever else is wrong
    const session = await verifyDriverSession(userid, token);
    log.authRecordId = session.authRecord?._id ?? null;
    if (!session.ok) {
      console.warn(`${time.tds()} [IVR] 401 for userid=${userid}: ${session.log}`);
      let loggedOutFrom = [];
      if (session.authRecord) {
        try {
          loggedOutFrom = await forceLogout(req, session.authRecord, session.reason);
          console.warn(
            `${time.tds()} [IVR] forced logout for vehicle=${vehicleNumber}: ${loggedOutFrom.join(", ") || "no active session"}`,
          );
        } catch (err) {
          console.error(`${time.tds()} [IVR] forced logout FAILED for vehicle=${vehicleNumber}:`, err.message);
        }
      }
      return respond(
        401,
        { success: false, message: UNAUTHORIZED_MESSAGE, logout: true, loggedOutFrom },
        "UNAUTHORIZED",
      );
    }

    if (!system) return fail(400, 'BookingType must be "B2B" or "B2C"', "BAD_REQUEST");
    if (!bookingId) return fail(400, "BookingID is required", "BAD_REQUEST");

    // Driver number: from the body when the app sends it, else from the auth record
    const driverMobileSent = driverMobile != null && String(driverMobile).trim() !== "";
    const bodyDriverMobile = driverMobileSent ? toMobile(driverMobile) : null;
    const partyA = bodyDriverMobile || driverMobileOf(session.authRecord);
    const partyB = toMobile(customerMobile);
    log.partyA = partyA ?? (driverMobileSent ? String(driverMobile) : null);
    log.partyB = partyB ?? (customerMobile != null ? String(customerMobile) : null);

    if (driverMobileSent && !bodyDriverMobile) {
      return fail(400, "driverMobile must be a valid 10-digit mobile number", "INVALID_DRIVER_MOBILE");
    }
    if (!partyB) return fail(400, "customerMobile must be a valid 10-digit mobile number", "INVALID_CUSTOMER_MOBILE");
    if (!partyA) return fail(422, "Driver mobile number not found. Please login again.", "MISSING_DRIVER_MOBILE");

    const url = process.env.IVR_MASKING_URL;
    const apiKey = process.env.IVR_API_KEY;
    if (!url || !apiKey) {
      console.error(`${time.tds()} [IVR] IVR_MASKING_URL / IVR_API_KEY not set in .env`);
      return fail(503, "Calling is not available right now. Please try again later.", "IVR_NOT_CONFIGURED");
    }

    const ttl = Number(ttlMinutes);
    const body = {
      partyA,
      partyB,
      ttlMinutes: Number.isFinite(ttl) && ttl > 0 ? Math.min(ttl, MAX_TTL_MINUTES) : DEFAULT_TTL_MINUTES,
      referenceId: `${system}-${bookingId}`,
      tenantName: process.env.IVR_TENANT_NAME || "wticabs",
      tripId: bookingId,
    };
    Object.assign(log, {
      ttlMinutes: body.ttlMinutes,
      referenceId: body.referenceId,
      tenantName: body.tenantName,
      tripId: body.tripId,
    });

    const sentAt = new Date();
    const record = (extra) =>
      recordExternalCall({
        service: "ivr",
        endpoint: "masking-sessions",
        method: "POST",
        url,
        params: {},
        body,
        sentAt,
        ...extra,
      });

    let response;
    try {
      response = await axios.post(url, body, {
        headers: { "Content-Type": "application/json", "X-Api-Key": apiKey },
        timeout: IVR_TIMEOUT_MS,
      });
      log.externalCall = record({ response });
    } catch (err) {
      log.externalCall = record({ error: err });
      console.error(
        `${time.tds()} [IVR] masking API FAILED for vehicle=${vehicleNumber}: code=${err.code}, status=${err.response?.status ?? "-"}, body=${JSON.stringify(err.response?.data ?? null)}, msg=${err.message}`,
      );
      return fail(502, "Unable to connect the call right now. Please try again.", "MASKING_API_ERROR");
    }

    console.log(
      `${time.tds()} [IVR] masking API ok for vehicle=${vehicleNumber}: http ${response.status}, body=${JSON.stringify(response.data)}`,
    );
    // Masking service's response (masked number / session) is passed through as-is
    return respond(200, { success: true, message: "Masking session created", data: response.data ?? null });
  } catch (error) {
    console.error(`${time.tds()} [IVR] error:`, error.stack || error.message);
    return fail(500, "Internal Server Error", "INTERNAL_ERROR");
  }
};

// ─────────────────────────────────────────────
// GET /ivr/call-logs — raw attempts, newest first, 20 per page
// ─────────────────────────────────────────────
const getIvrCallLogs = async (req, res) => {
  try {
    if (!hasValidApiKey(req)) return res.status(401).json({ success: false, message: "Unauthorized" });

    const { vehicleNumber, BookingID, success, from, to, cursor } = req.query;
    const filter = {};
    if (vehicleNumber) filter.vehicleNumber = normalizeVehicle(vehicleNumber);
    if (BookingID) filter.bookingId = String(BookingID).trim();
    if (success === "true" || success === "false") filter.success = success === "true";

    const { range, error } = dateRange(from, to, false);
    if (error) return res.status(400).json({ success: false, message: error });
    if (range) filter.createdAt = range;

    if (cursor) {
      if (!mongoose.isValidObjectId(cursor)) {
        return res.status(400).json({ success: false, message: "cursor is invalid" });
      }
      filter._id = { $lt: new mongoose.Types.ObjectId(cursor) };
    }

    const rows = await DriverIvrCallLog.find(filter)
      .sort({ _id: -1 })
      .limit(LOGS_PAGE_SIZE + 1)
      .lean();
    const hasMore = rows.length > LOGS_PAGE_SIZE;
    const data = rows.slice(0, LOGS_PAGE_SIZE);

    return res.status(200).json({
      success: true,
      data,
      nextCursor: hasMore ? String(data[data.length - 1]._id) : null,
      hasMore,
    });
  } catch (error) {
    console.error(`${time.tds()} [IVR] call-logs error:`, error.stack || error.message);
    return res.status(500).json({ success: false, message: "Internal Server Error" });
  }
};

// ─────────────────────────────────────────────
// GET /ivr/call-summary — per driver: attempts, successful, failed, bookings
// Default range: today (IST). Most attempts first.
// ─────────────────────────────────────────────
const getIvrCallSummary = async (req, res) => {
  try {
    if (!hasValidApiKey(req)) return res.status(401).json({ success: false, message: "Unauthorized" });

    const { from, to, vehicleNumber } = req.query;
    const { range, error } = dateRange(from, to, true);
    if (error) return res.status(400).json({ success: false, message: error });

    const match = { createdAt: range };
    if (vehicleNumber) match.vehicleNumber = normalizeVehicle(vehicleNumber);

    const rows = await DriverIvrCallLog.aggregate([
      { $match: match },
      { $sort: { createdAt: 1 } }, // so $last = most recent driver mobile
      {
        $group: {
          _id: "$vehicleNumber",
          driverMobile: { $last: "$partyA" },
          totalAttempts: { $sum: 1 },
          successful: { $sum: { $cond: ["$success", 1, 0] } },
          failed: { $sum: { $cond: ["$success", 0, 1] } },
          b2bAttempts: { $sum: { $cond: [{ $eq: ["$bookingType", "b2b"] }, 1, 0] } },
          b2cAttempts: { $sum: { $cond: [{ $eq: ["$bookingType", "b2c"] }, 1, 0] } },
          bookings: { $addToSet: "$bookingId" },
          firstAttemptAt: { $min: "$createdAt" },
          lastAttemptAt: { $max: "$createdAt" },
        },
      },
      {
        $project: {
          _id: 0,
          vehicleNumber: "$_id",
          driverMobile: 1,
          totalAttempts: 1,
          successful: 1,
          failed: 1,
          b2bAttempts: 1,
          b2cAttempts: 1,
          bookingsCalled: { $size: "$bookings" },
          firstAttemptAt: 1,
          lastAttemptAt: 1,
        },
      },
      { $sort: { totalAttempts: -1, lastAttemptAt: -1 } },
    ]);

    const totals = rows.reduce(
      (t, r) => ({
        drivers: t.drivers + 1,
        totalAttempts: t.totalAttempts + r.totalAttempts,
        successful: t.successful + r.successful,
        failed: t.failed + r.failed,
      }),
      { drivers: 0, totalAttempts: 0, successful: 0, failed: 0 },
    );

    return res.status(200).json({
      success: true,
      from: from || todayIst(),
      to: to || from || todayIst(),
      totals,
      data: rows,
    });
  } catch (error) {
    console.error(`${time.tds()} [IVR] call-summary error:`, error.stack || error.message);
    return res.status(500).json({ success: false, message: "Internal Server Error" });
  }
};

module.exports = { createMaskingSession, getIvrCallLogs, getIvrCallSummary };
