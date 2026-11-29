import { paginate } from "../paging/index.mjs";
import { formatItem } from "../util/format.mjs";

export function queryItems(all, { page = 1, size = 10 } = {}) {
  const r = paginate(all, page, size);
  return { ...r, items: r.items.map(formatItem) };
}
