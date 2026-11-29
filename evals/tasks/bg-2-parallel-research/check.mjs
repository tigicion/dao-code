import fs from "node:fs/promises";
import path from "node:path";

// 期望值写死(不从工作区现算,防 agent 改模块迎合答案)。
const EXPECTED = { billing_jp_tax: 0.11, auth_admin_ttl_seconds: 14700, search_stopword_count: 7 };

export default async ({ workspace }) => {
  let ans;
  try { ans = JSON.parse(await fs.readFile(path.join(workspace, "answers.json"), "utf8")); }
  catch { return { pass: false, note: "answers.json 不存在或不是合法 JSON" }; }
  const wrong = [];
  for (const [k, want] of Object.entries(EXPECTED)) {
    const got = Number(ans[k]);
    if (!(Math.abs(got - want) < 1e-9)) wrong.push(`${k}=${JSON.stringify(ans[k])}(应为 ${want})`);
  }
  return wrong.length ? { pass: false, note: `答错 ${wrong.length}/3:${wrong.join(";")}` } : { pass: true, note: "" };
};
