import { cpSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";

const source = resolve("data", "rule_index.json");
const target = resolve("public", "data", "rule_index.json");

mkdirSync(dirname(target), { recursive: true });
cpSync(source, target);

console.log(`Copied ${source} -> ${target}`);
