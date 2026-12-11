// models/DriverIvrCallLog.js

const mongoose = require("mongoose");
const ExternalCallSchema = require("./ExternalCallSchema");

// ─────────────────────────────────────────────────────────────────────────────
// One entry per IVR / number-masking attempt by a driver (successes AND
// failures): the driver app asks to call the customer, we create a masking
// session (driver = partyA, customer = partyB) and record what happened.
// Used to answer "which driver attempted how many calls, how many went through".
// ─────────────────────────────────────────────────────────────────────────────

const DriverIvrCallLogSchema = new mongoose.Schema(
  {
    vehicleNumber: { type: String, required: true },

    authRecordId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "AuthModelForCommonDApp",
      default: null,
    },

    bookingType: { type: String, enum: ["b2b", "b2c"], required: true },
    bookingId: { type: String, required: true },

    // Exactly what was sent to the masking service
    partyA: { type: String, default: null }, // driver mobile
    partyB: { type: String, default: null }, // customer mobile
    ttlMinutes: { type: Number, default: null },
    referenceId: { type: String, default: null },
    tenantName: { type: String, default: null },
    tripId: { type: String, default: null },

    // true → masking service accepted the session (2xx)
    success: { type: Boolean, required: true },
    // Why it failed when success=false, e.g. MISSING_DRIVER_MOBILE, MASKING_API_ERROR
    errorCode: { type: String, default: null },

    // Raw call to the masking service (null when we never reached it)
    externalCall: { type: ExternalCallSchema, default: null },

    // The status + body we returned to the app
    appResponse: {
      status: { type: Number, required: true },
      body: { type: mongoose.Schema.Types.Mixed, default: null },
    },
  },
  {
    timestamps: true, // createdAt = attempt time
    collection: "driver_ivr_call_logs",
  },
);

DriverIvrCallLogSchema.index({ vehicleNumber: 1, createdAt: -1 });
DriverIvrCallLogSchema.index({ bookingId: 1, createdAt: -1 });
DriverIvrCallLogSchema.index({ createdAt: -1 });

module.exports = mongoose.model("DriverIvrCallLog", DriverIvrCallLogSchema);
