import { copyFileSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

if (process.platform !== "darwin") process.exit(0);

const cache = resolve(".build", "module-cache");
mkdirSync(cache, { recursive: true });
const args = ["build", "--disable-sandbox", "--manifest-cache", "local", "-c", "release", "-debug-info-format", "none"];
const options = {
  env: {
    ...process.env,
    CLANG_MODULE_CACHE_PATH: cache,
    SWIFTPM_MODULECACHE_OVERRIDE: cache,
  },
};
const build = spawnSync("swift", args, { ...options, stdio: "inherit" });
if (build.error) throw build.error;
if (build.status !== 0) process.exit(build.status ?? 1);
const location = spawnSync("swift", [...args, "--show-bin-path"], { ...options, encoding: "utf8" });
if (location.status !== 0) throw new Error(location.stderr || "Swift did not report its output path.");
mkdirSync("build", { recursive: true });
copyFileSync(join(location.stdout.trim(), "ResonanceAudio"), "build/ResonanceAudio");
