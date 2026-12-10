import { DEFAULTS } from "./config.mjs";
// 地区覆盖:未列出的字段沿用 DEFAULTS
export const REGIONS = {
  us: {},
  eu: { currency: "EUR", taxRate: 0.2 },
  jp: { currency: "JPY", taxRate: DEFAULTS.taxRate * 1.25 },
};
