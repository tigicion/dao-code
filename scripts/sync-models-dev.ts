// 从 models.dev 生成安装包内置快照 src/data/models_dev_seed.ts(只在发版时由 prepublishOnly 调用;本地 bundle 不刷新,免得工作区被改脏)。
// 每次整体重新生成(不合并旧快照),models.dev 下架或标为 deprecated 的模型自然消失。
// 内容(套餐清单 + 模型属性)没变就不写,避免无谓改动;下载失败保留旧快照,不阻断构建。
import { readFileSync, writeFileSync } from "node:fs";
import { MODELS_DEV_URL, parseModelsDev, type ModelsDevSnapshot } from "../src/config/models_dev.js";

const file = new URL("../src/data/models_dev_seed.ts", import.meta.url);
const header = "// 由 scripts/sync-models-dev.ts 从 models.dev 生成,勿手改。发版时自动刷新。\n"
  + 'import type { ModelsDevSnapshot } from "../config/models_dev.js";\n\n';

function readSeed(): ModelsDevSnapshot | null {
  try {
    const literal = readFileSync(file, "utf8").match(/JSON\.parse\((".*")\)/s)?.[1];
    return literal ? JSON.parse(JSON.parse(literal)) : null;
  } catch {
    return null;
  }
}

const sameContent = (a: ModelsDevSnapshot | null, b: ModelsDevSnapshot) =>
  !!a && a.format === b.format && JSON.stringify([a.plans, a.models]) === JSON.stringify([b.plans, b.models]);

try {
  const res = await fetch(MODELS_DEV_URL, { signal: AbortSignal.timeout(60_000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const next = parseModelsDev(await res.json(), Date.now());
  if (sameContent(readSeed(), next)) {
    console.log("models_dev_seed.ts 内容未变");
  } else {
    writeFileSync(file, `${header}export const MODELS_DEV_SEED: ModelsDevSnapshot = JSON.parse(${JSON.stringify(JSON.stringify(next))});\n`);
    console.log(`models_dev_seed.ts ← ${Object.keys(next.models).length} 个模型、${Object.keys(next.plans).length} 个套餐(已刷新)`);
  }
} catch (error) {
  console.warn(`⚠ models.dev 拉取失败,沿用旧快照:${(error as Error).message}`);
}
