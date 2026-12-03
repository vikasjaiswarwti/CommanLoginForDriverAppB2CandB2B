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

module.exports = { isWiseSuccess, wiseMessage, mapCabChauffeurDoc };
