import { BASE_STOPWORDS } from "./stopwords.mjs";
import { EXTRA_STOPWORDS, ALLOWLIST } from "./config.mjs";

const STOP = new Set([...BASE_STOPWORDS, ...EXTRA_STOPWORDS].filter((w) => !ALLOWLIST.includes(w)));

export function tokenize(text) {
  return text.toLowerCase().split(/\W+/).filter((w) => w && !STOP.has(w));
}
