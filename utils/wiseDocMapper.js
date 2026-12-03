// utils/wiseDocMapper.js
//
// Adapter for Wise  GET /api/chauffuer/GetCabChauffeurDoc?CabNo=<vehicle>
//
// Wise answers:
//   { ResultModel: { ErrorCode, Msg }, ChauffeurDocDetails: {...}, CabDocDetails: {...} }
//
// The profile API (/get-driver-vehicle-profile) must keep its response unchanged, so the
// controller calls this once and carries on with the mapped payload exactly as it did
// with the old Wise response. If Wise's shape changes again, only this file changes.

// ResultModel.ErrorCode === 1 means "Success"
const isWiseSuccess = (raw) => Number(raw?.ResultModel?.ErrorCode) === 1;

const wiseMessage = (raw) => raw?.ResultModel?.Msg || null;

// → flat payload: chauffeur fields + cab fields in one object (ResultModel is dropped).
// Chauffeur fields win on a clash (BranchID is the same in both).
const mapCabChauffeurDoc = (raw) => {
  if (!raw || typeof raw !== "object") return null;
  return {
    ...(raw.CabDocDetails || {}),
    ...(raw.ChauffeurDocDetails || {}),
  };
};

const str = (v) => (v == null ? "" : String(v));

// flat Wise payload → the common (MMT-shaped) view the profile API returns for both systems:
// { isDriverLinkedToVehicle, vehicle, driver: { profile, documents } }
// Expiry fields are named like MMT's (LicenseExpiryDate …) so documentExpiry picks them up.
const toCommonProfile = (flat) => {
  const f = flat || {};
  return {
    isDriverLinkedToVehicle: f.ChauffeurID != null && f.CabID != null,
    vehicle: {
      _id: str(f.CabID),
      VehicleNumber: f.CabNo ?? "",
      ModelType: f.CarType ?? "",
      documents: {
        RegistercertificateFrontLink: f.RCCopy ?? "",
        InsurancePhoto: f.InsuranceCopy ?? "",
        PermitCopy: f.PermitCopy ?? "",
        FitnessCertCopy: f.FitnessCertCopy ?? "",
        PucCopy: f.PucCopy ?? "",
        RoadTaxCopy: f.RoadTaxCopy ?? "",
      },
    },
    driver: {
      profile: {
        _id: str(f.ChauffeurID),
        DriverName: f.Name ?? "",
        MobileNumber: f.PrimContact ?? "",
        DoB: f.DOB ?? null,
        Driverphoto: f.PhotoCopy ?? "",
        LicenseIdNumber: f.DLNO ?? "",
        LicenseIssuedOn: f.DLIssuedOn ?? null,
        LicenseExpiryDate: f.DLExpiredOn ?? null,
        PoliceVerificationExpiry: f.PoliceVerificationExpiry ?? null,
        BGVExpiry: f.BGV_Expiry ?? null,
        PANNumber: f.PANNumber ?? "",
        IsActive: f.IsActive ?? null,
        IsBlackList: f.IsBlackList ?? null,
      },
      documents: {
        LicensePhotoFront: f.LicenseCopy ?? "",
        LicensePhotoBack: "",
        IdproofFrontPhoto: f.AadharCard ?? "",
        IdproofBackPhoto: "",
        pccPhoto: f.PoliceVerf ?? "",
        PANCardCopy: f.PANCardCopy ?? "",
        BadgeCopy: f.BadgeCopy ?? "",
      },
    },
  };
};

module.exports = { isWiseSuccess, wiseMessage, mapCabChauffeurDoc, toCommonProfile };
