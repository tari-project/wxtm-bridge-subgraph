import { hash } from "node:crypto";
import { readFileSync, readdirSync, mkdirSync, mkdtempSync, cpSync, symlinkSync, rmSync, writeFileSync } from "node:fs";
import { resolve, join, basename } from "node:path";
import { spawnSync } from "node:child_process";

// Matchstick 0.6.0 binary-linux-22, from the upstream GitHub release.
const expected = "e11131536716f2a6daaa242beb7c3f89784017ba2a73128fcf80027296e80c85";
const binary = resolve(process.env.MATCHSTICK_BINARY || "node_modules/.cache/matchstick/0.6.0/binary-linux-22");
let bytes;
try {
  bytes = readFileSync(binary);
} catch {
  console.error(`Matchstick binary unavailable: ${binary}. See README.md for prefetch instructions.`);
  process.exit(1);
}
if (hash("sha256", bytes) !== expected) {
  console.error(`Matchstick SHA-256 mismatch: ${binary}`);
  process.exit(1);
}
// Keep compilation outputs and failure artifacts out of the source checkout.
const root = resolve(import.meta.dirname, "..");
const cache = join(root, "node_modules/.cache");
mkdirSync(cache, { recursive: true });
const workspace = mkdtempSync(join(cache, "matchstick-run-"));
try {
  const executable = join(workspace, ".matchstick");
  writeFileSync(executable, bytes, { flag: "wx", mode: 0o700 });
  cpSync(join(root, "tests"), join(workspace, "tests"), {
    recursive: true, filter: source => basename(source) !== ".bin",
  });
  for (const entry of readdirSync(root)) {
    if (entry !== "tests") symlinkSync(join(root, entry), join(workspace, entry));
  }
  const result = spawnSync(executable, ["--recompile", ...process.argv.slice(2)], { cwd: workspace, stdio: "inherit" });
  if (result.error) console.error(`Cannot execute Matchstick: ${result.error.message}`);
  process.exitCode = result.status ?? 1;
} finally {
  rmSync(workspace, { recursive: true, force: true });
}
