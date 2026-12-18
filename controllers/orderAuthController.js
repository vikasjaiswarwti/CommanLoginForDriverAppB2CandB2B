// controllers/orderAuthController.js
//
// POST /get-auth-by-order-reference { orderReferenceNumber }
//
//   1. MMT  POST {MMT_BASE_URL}/0auth/Reservation/getBookingWithDriverAndVehicle
//           → data.vehicle.VehicleNumber
//   2. Auth record for that vehicle → current session token + wiseGcm
//
//   200 : { success, vehicleNumber, token, wiseGcm }
//   400 : orderReferenceNumber missing
//   404 : booking / vehicle not found, or no auth record for the vehicle
//   502 : MMT unreachable or answered with an error

const axios = require("axios");
const AuthModelForCommonDApp = require("../models/AuthModelForCommonDApp");
const time = require("../utils/time");
const { currentSessionToken, shorten } = require("../utils/sessionAuth");

const TIMEOUT_MS = 5000;
const TAG = "[ORDER-AUTH]";

// Same normalization as login: lower-case, spaces ignored
const normalize = (v) => String(v).toLowerCase().replace(/\s/g, "");

const fetchBookingWithDriverAndVehicle = async (orderReferenceNumber) => {
  const url = `${process.env.MMT_BASE_URL}/0auth/Reservation/getBookingWithDriverAndVehicle`;
  console.log(`${time.tds()} ${TAG} MMT getBookingWithDriverAndVehicle called for order=${orderReferenceNumber}`);

  const response = await axios.post(
    url,
    { orderReferenceNumber },
    {
      timeout: Number(process.env.MMT_TIMEOUT_MS) || TIMEOUT_MS,
      validateStatus: () => true,
    },
  );

  console.log(
    `${time.tds()} ${TAG} MMT getBookingWithDriverAndVehicle response for order=${orderReferenceNumber}: http ${response.status}, success=${response.data?.success}, msg=${response.data?.message}`,
  );
  return response;
};

const getAuthByOrderReference = async (req, res) => {
  const orderReferenceNumber = req.body?.orderReferenceNumber?.toString().trim();

  if (!orderReferenceNumber) {
    return res.status(400).json({
      success: false,
      message: "orderReferenceNumber is required",
    });
  }

  try {
    // ── 1. Booking → vehicle number ────────────────────────────────────────
    let mmt;
    try {
      mmt = await fetchBookingWithDriverAndVehicle(orderReferenceNumber);
    } catch (err) {
      console.error(
        `${time.tds()} ${TAG} MMT getBookingWithDriverAndVehicle FAILED for order=${orderReferenceNumber}: code=${err.code ?? "-"}, msg=${err.message}`,
      );
      return res.status(502).json({
        success: false,
        message: "Booking service unavailable",
      });
    }

    if (mmt.status === 404 || (mmt.status === 200 && !mmt.data?.success)) {
      return res.status(404).json({
        success: false,
        message: mmt.data?.message || "Booking not found",
      });
    }
    if (mmt.status !== 200) {
      return res.status(502).json({
        success: false,
        message: mmt.data?.message || "Booking service error",
      });
    }

    const rawVehicle = mmt.data?.data?.vehicle?.VehicleNumber;
    if (!rawVehicle) {
      return res.status(404).json({
        success: false,
        message: "No vehicle allocated to this booking",
      });
    }
    const vehicleNumber = normalize(rawVehicle);

    // ── 2. Vehicle number → token + wiseGcm ────────────────────────────────
    const authRecord = await AuthModelForCommonDApp.findOne({ vehicleNumber }).sort({
      createdAt: -1,
    });

    if (!authRecord) {
      console.warn(`${time.tds()} ${TAG} no auth record for vehicle=${vehicleNumber} (order=${orderReferenceNumber})`);
      return res.status(404).json({
        success: false,
        message: "Driver has not logged in on this vehicle",
        vehicleNumber,
      });
    }

    const token = currentSessionToken(authRecord);
    const wiseGcm = authRecord.wiseGcm || null;

    console.log(
      `${time.tds()} ${TAG} ← order=${orderReferenceNumber} vehicle=${vehicleNumber} token=${shorten(token)} wiseGcm=${shorten(wiseGcm)}`,
    );

    return res.status(200).json({
      success: true,
      message: token ? "Auth details fetched successfully" : "Driver has no active session",
      vehicleNumber,
      token,
      wiseGcm,
    });
  } catch (error) {
    console.error(`${time.tds()} ${TAG} getAuthByOrderReference Error:`, error.message);
    return res.status(500).json({
      success: false,
      message: "Internal Server Error",
    });
  }
};

module.exports = { getAuthByOrderReference };
