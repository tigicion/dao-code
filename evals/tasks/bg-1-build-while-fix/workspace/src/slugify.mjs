export function slugify(s) {
  return s.trim().replace(/[^A-Za-z0-9]+/g, "-");
}
