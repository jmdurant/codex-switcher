import { existsSync, readFileSync, realpathSync, mkdirSync, writeFileSync, renameSync, accessSync, constants, rmSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, delimiter, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";

const root = fileURLToPath(new URL("../", import.meta.url));
const editors = [
  { name: "VS Code", bundle: "Visual Studio Code.app", id: "com.microsoft.VSCode", cli: "code", winDirs: ["Microsoft VS Code"] },
  { name: "VS Code Insiders", bundle: "Visual Studio Code - Insiders.app", id: "com.microsoft.VSCodeInsiders", cli: "code-insiders", winDirs: ["Microsoft VS Code Insiders"] },
  { name: "Antigravity IDE", bundle: "Antigravity IDE.app", id: "com.google.antigravity-ide", cli: "antigravity-ide", winDirs: ["Antigravity IDE"] },
  // Older Antigravity releases were a VS Code-compatible editor. The newer
  // standalone app has no editor CLI, so it is naturally excluded below.
  { name: "Antigravity (legacy IDE)", bundle: "Antigravity.app", id: "com.google.antigravity", cli: "antigravity", winDirs: ["Antigravity"] },
];

export function enableTerminalOutputApi(argvPath) {
  const original = existsSync(argvPath) ? readFileSync(argvPath, "utf8") : "{}";
  // argv.json accepts comments and trailing commas. Preserve string contents
  // while removing JSONC syntax before parsing the existing preferences.
  const stringsAndComments = /"(?:\\.|[^"\\])*"|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//g;
  const json = original.replace(stringsAndComments, value => value.startsWith('"') ? value : " ")
    .replace(/"(?:\\.|[^"\\])*"|,\s*[}\]]/g, value => value.startsWith('"') ? value : value.replace(",", ""));
  const settings = JSON.parse(json);
  if (!settings || typeof settings !== "object" || Array.isArray(settings)) throw new Error(`Expected an object in ${argvPath}`);
  const enabled = settings["enable-proposed-api"] ?? [];
  if (!Array.isArray(enabled) || enabled.some(value => typeof value !== "string")) throw new Error(`Invalid enable-proposed-api in ${argvPath}`);
  const extension = "jmdurant.ai-account-switcher-resume";
  if (enabled.includes(extension)) return false;
  settings["enable-proposed-api"] = [...enabled, extension];
  mkdirSync(resolve(argvPath, ".."), { recursive: true });
  const backup = `${argvPath}.switcher-backup`;
  if (existsSync(argvPath) && !existsSync(backup)) writeFileSync(backup, original, { mode: 0o600 });
  const temporary = `${argvPath}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(settings, null, 2)}\n`, { mode: 0o600 });
  renameSync(temporary, argvPath);
  return true;
}

function editorArgvPath(cli) {
  const name = basename(cli).replace(/\.(?:cmd|bat|exe)$/i, "").toLowerCase();
  const directories = { code: ".vscode", "code-insiders": ".vscode-insiders", "antigravity-ide": ".antigravity-ide", antigravity: ".antigravity" };
  const directory = directories[name];
  if (!directory) throw new Error(`Unknown editor CLI ${name}`);
  return join(homedir(), directory, "argv.json");
}

export function discoverEditors(appRoots = ["/Applications", join(homedir(), "Applications")], searchSystem = true) {
  const found = [];
  const seen = new Set();
  for (const editor of editors) {
    const apps = appRoots.map((directory) => join(directory, editor.bundle));
    if (searchSystem) {
      try {
        apps.push(...execFileSync("/usr/bin/mdfind", [`kMDItemCFBundleIdentifier == "${editor.id}"`],
          { encoding: "utf8", timeout: 10_000 }).trim().split("\n").filter(Boolean));
      } catch { /* Standard app locations still work without Spotlight. */ }
    }
    for (const app of apps) {
      const cli = join(app, "Contents", "Resources", "app", "bin", editor.cli);
      if (!existsSync(cli)) continue;
      const canonical = realpathSync(cli);
      if (seen.has(canonical)) continue;
      seen.add(canonical);
      found.push({ name: editor.name, cli });
    }
  }
  return found;
}

// Some Linux installs symlink PATH to the Electron executable. Its sibling
// bin/ wrapper runs the editor CLI without opening another window.
export function discoverLinuxEditors(pathValue = process.env.PATH ?? "") {
  const found = [];
  for (const editor of editors.filter(item => item.cli !== "antigravity")) {
    for (const dir of pathValue.split(delimiter).filter(Boolean)) {
      const entry = join(dir, editor.cli);
      if (!existsSync(entry)) continue;
      const canonical = realpathSync(entry);
      const wrapper = join(dirname(canonical), "bin", editor.cli);
      const cli = existsSync(wrapper) ? wrapper : entry;
      try { accessSync(cli, constants.X_OK); } catch { continue; }
      found.push({ name: editor.name, cli });
      break;
    }
  }
  return found;
}

export function discoverWindowsEditors(
  pathValue = process.env.PATH ?? "",
  programRoots = [
    process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, "Programs") : "",
    process.env.ProgramFiles ?? "",
    process.env["ProgramFiles(x86)"] ?? "",
  ].filter(Boolean),
) {
  const found = [];
  const seen = new Set();
  const pathDirs = pathValue.split(delimiter).filter(Boolean);
  for (const editor of editors) {
    const candidates = [];
    for (const dir of pathDirs) {
      candidates.push(join(dir, `${editor.cli}.cmd`));
      if (editor.cli !== "antigravity") candidates.push(join(dir, `${editor.cli}.exe`));
    }
    for (const rootDir of programRoots) {
      for (const folder of editor.winDirs) {
        candidates.push(join(rootDir, folder, "bin", `${editor.cli}.cmd`));
      }
    }
    for (const candidate of candidates) {
      if (!existsSync(candidate)) continue;
      let canonical;
      try { canonical = realpathSync(candidate).toLowerCase(); } catch { canonical = resolve(candidate).toLowerCase(); }
      if (seen.has(canonical)) continue;
      seen.add(canonical);
      found.push({ name: editor.name, cli: candidate });
      break;
    }
  }
  return found;
}

function runEditorCli(cli, args, options) {
  if (process.platform === "win32" && /\.(?:cmd|bat)$/i.test(cli)) {
    const comspec = process.env.ComSpec || "cmd.exe";
    const quote = (value) => `"${String(value).replace(/"/g, '""')}"`;
    const commandLine = `${quote(cli)} ${args.map(quote).join(" ")}`;
    return execFileSync(comspec, ["/d", "/s", "/c", `"${commandLine}"`], {
      ...options,
      windowsVerbatimArguments: true,
    });
  }
  return execFileSync(cli, args, options);
}

const autoInstallFlag = join(root, "ide-extension", ".auto-install");
export function installAfterPackaging() {
  if (existsSync(autoInstallFlag)) installExtensions();
}

export function installExtensions(vsix = join(root, "ide-extension", "ai-account-switcher-resume.vsix")) {
  if (!["darwin", "linux", "win32"].includes(process.platform)) throw new Error("Automatic editor discovery supports Windows, Linux, and macOS.");
  if (!existsSync(vsix)) throw new Error(`VSIX not found: ${vsix}. Package the extension first.`);
  const manifest = JSON.parse(readFileSync(join(root, "ide-extension", "package.json"), "utf8"));
  const expected = `${manifest.publisher}.${manifest.name}@${manifest.version}`.toLowerCase();
  const found = process.platform === "linux"
    ? discoverLinuxEditors()
    : process.platform === "win32"
      ? discoverWindowsEditors()
      : discoverEditors();
  if (!found.some((editor) => editor.name.startsWith("VS Code"))) console.log("VS Code not found; skipped.");
  if (!found.some((editor) => editor.name.startsWith("Antigravity"))) console.log("Antigravity IDE not found; skipped.");
  const env = { ...process.env };
  // Install locally even when invoked inside an editor's integrated terminal.
  delete env.VSCODE_IPC_HOOK_CLI;
  const failures = [];
  for (const editor of found) {
    try {
      console.log(`Installing companion extension in ${editor.name}...`);
      runEditorCli(editor.cli, ["--install-extension", resolve(vsix), "--force"],
        { env, stdio: "inherit", timeout: 120_000 });
      const installed = runEditorCli(editor.cli, ["--list-extensions", "--show-versions"],
        { env, encoding: "utf8", timeout: 30_000 });
      if (!installed.toLowerCase().split(/\r?\n/).some((line) => line.trim() === expected)) {
        throw new Error(`Editor did not report ${expected} after installation.`);
      }
      console.log(`Verified ${expected} in ${editor.name}.`);
      if (enableTerminalOutputApi(editorArgvPath(editor.cli))) {
        console.log(`Enabled silent terminal output for this companion in ${editor.name}. Fully quit and reopen the editor to activate it.`);
      }
    } catch (error) {
      failures.push(`${editor.name}: ${error.message}`);
    }
  }
  if (failures.length) throw new Error(`Extension installation failed:\n${failures.join("\n")}`);
  if (found.length) console.log("Fully quit and reopen the editor to activate silent observation of restored terminals.");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    if (process.argv.includes("--disable-auto")) {
      rmSync(autoInstallFlag, { force: true });
    } else {
      installExtensions();
      if (process.argv.includes("--enable-auto")) writeFileSync(autoInstallFlag, "", { mode: 0o600 });
    }
  }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}
