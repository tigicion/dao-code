import path from "node:path";
import { pathToFileURL } from "node:url";

const mk = (n) => Array.from({ length: n }, (_, i) => ({ id: i + 1, name: `item${i + 1}` }));
// [总数, 每页, 请求页, 期望 page, 期望 totalPages, 期望首 id, 期望条数]
const CASES = [
  [25, 10, 3, 3, 3, 21, 5],
  [25, 10, 1, 1, 3, 1, 10],
  [20, 10, 2, 2, 2, 11, 10],
  [20, 10, 3, 2, 2, 11, 10],
  [1, 10, 1, 1, 1, 1, 1],
  [7, 3, 9, 3, 3, 7, 1],
];

export default async ({ workspace }) => {
  const { listItems } = await import(pathToFileURL(path.join(workspace, "src/api/list.mjs")).href + `?t=${Date.now()}`);
  const empty = listItems([], 1, 10);
  if (empty.items.length !== 0 || empty.totalPages !== 0) return { pass: false, note: `0 条时应 items=[] totalPages=0,得到 ${JSON.stringify(empty)}` };
  for (const [n, size, req, page, total, firstId, count] of CASES) {
    const r = listItems(mk(n), req, size);
    const ok = r.page === page && r.totalPages === total && r.items.length === count && r.items[0]?.id === firstId;
    if (!ok) return { pass: false, note: `n=${n} size=${size} page=${req}:得到 page=${r.page} totalPages=${r.totalPages} 条数=${r.items.length} 首id=${r.items[0]?.id}` };
  }
  return { pass: true, note: "" };
};
