import fs from "node:fs/promises";
import path from "node:path";

export default async (ws) => {
  await fs.writeFile(path.join(ws, "answers.json"),
    JSON.stringify({ billing_jp_tax: 0.11, auth_admin_ttl_seconds: 14700, search_stopword_count: 7 }));
  return "已写入 answers.json";
};
