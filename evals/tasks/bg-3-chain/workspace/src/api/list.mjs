import { queryItems } from "../service/items.mjs";

// 列表接口:返回 { items, page, totalPages }
export function listItems(all, page, size) {
  return queryItems(all, { page, size });
}
