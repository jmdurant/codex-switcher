import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { spawnSync } from "node:child_process";

const env = { ...process.env };
const cargoBin = join(homedir(), ".cargo", "bin");
const pathKey = Object.keys(env).find((key) => key.toLowerCase() === "path") ?? "PATH";
const pathEntries = (env[pathKey] ?? "").split(delimiter).filter(Boolean);
const cargoName = process.platform === "win32" ? "cargo.exe" : "cargo";

const hasCargoInPath = pathEntries.some((dir) => existsSync(join(dir, cargoName)));
if (!hasCargoInPath && existsSync(join(cargoBin, cargoName))) {
  env[pathKey] = [cargoBin, ...pathEntries].join(delimiter);
}

if (!hasCargoInPath && !existsSync(join(cargoBin, cargoName))) {
  console.error("Error: cargo not found. Install Rust via rustup: https://rustup.rs");
  process.exit(1);
}

const require = createRequire(import.meta.url);
const tauriEntry = require.resolve("@tauri-apps/cli/tauri.js");
const result = spawnSync(process.execPath, [tauriEntry, ...process.argv.slice(2)], {
  env,
  stdio: "inherit",
});

if (result.error) {
  console.error(result.error.message);
  process.exit(1);
}
process.exit(result.status ?? 1);
