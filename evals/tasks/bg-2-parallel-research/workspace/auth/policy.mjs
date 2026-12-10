const base = { ttlHours: 12 };
export const POLICY = {
  default: base,
  admin: { ttlHours: base.ttlHours / 3 },
  service: { ttlHours: base.ttlHours * 2 },
};
