import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

await new Promise((r) => setTimeout(r, 90_000));
let h = readFileSync(new URL("../data/seed.txt", import.meta.url));
for (let i = 0; i < 200_000; i++) h = createHash("sha256").update(h).digest();
console.log(h.toString("hex").slice(0, 12));
