import { pageCount, sliceBounds } from "./range.mjs";
import { clamp } from "../util/clamp.mjs";

export function paginate(all, page, size) {
  const totalPages = pageCount(all.length, size);
  if (totalPages === 0) return { items: [], page: 1, totalPages: 0 };
  const p = clamp(page, 1, totalPages);
  const [start, end] = sliceBounds(p, size);
  return { items: all.slice(start, end), page: p, totalPages };
}
