import { readdirSync, statSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";

const roots = ["src", "scripts", "test", ".github/extensions/agent-os-dashboard"];
const files = [];

function collect(path) {
  for (const entry of readdirSync(path, { withFileTypes: true })) {
    const fullPath = resolve(path, entry.name);
    if (entry.isDirectory()) collect(fullPath);
    else if (entry.isFile() && /\.(?:mjs|js)$/.test(entry.name)) files.push(fullPath);
  }
}

for (const root of roots) {
  if (statSync(root, { throwIfNoEntry: false })?.isDirectory()) collect(root);
}

for (const file of files) {
  const result = spawnSync(process.execPath, ["--check", file], {
    encoding: "utf8",
    stdio: "pipe",
  });
  if (result.status !== 0) {
    process.stderr.write(result.stderr);
    process.exit(result.status ?? 1);
  }
}

process.stderr.write(`Syntax checked ${files.length} JavaScript files.\n`);
