import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function run(label, command, args) {
  console.log(`\n▶ ${label}`);
  const result = spawnSync(command, args, { cwd: root, stdio: "inherit" });
  if (result.status !== 0) {
    process.exit(result.status ?? 1);
  }
}

function python() {
  const venv = join(root, ".venv", "bin", "python");
  return existsSync(venv) ? venv : "python3";
}

run("Formula API tests", process.execPath, ["--test", "tests/formula.test.mjs"]);
run("UI tests", "nsh", ["test"]);
run("Recognition API tests", python(), [
  "-m",
  "unittest",
  "discover",
  "-s",
  "tests",
  "-p",
  "test_*.py",
]);
console.log("\nAll tests passed.");
