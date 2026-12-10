import { DEFAULTS } from "./config.mjs";
import { REGIONS } from "./regions.mjs";
import { SURCHARGE } from "./surcharge.mjs";

export function effectiveTax(region) {
  const base = REGIONS[region]?.taxRate ?? DEFAULTS.taxRate;
  return Math.round(base * (SURCHARGE[region] ?? 1) * 1000) / 1000;
}
