import { POLICY } from "./policy.mjs";
import { HOUR } from "./units.mjs";

const GRACE_SECONDS = 300; // 所有角色额外 5 分钟宽限

export function sessionTtlSeconds(role) {
  const p = POLICY[role] ?? POLICY.default;
  return p.ttlHours * HOUR + GRACE_SECONDS;
}
