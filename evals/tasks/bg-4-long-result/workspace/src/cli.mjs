#!/usr/bin/env node
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

// 用法:digest <file> [--algo sha256|sha1|md5]
const [file, flag, algo = "sha256"] = process.argv.slice(2);
if (!file) { console.error("usage: digest <file> [--algo sha256|sha1|md5]"); process.exit(1); }
console.log(createHash(flag === "--algo" ? algo : "sha256").update(readFileSync(file)).digest("hex"));
