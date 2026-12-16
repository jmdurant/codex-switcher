import { execFile } from "node:child_process";
import * as path from "node:path";
import { promisify } from "node:util";
import * as fs from "node:fs/promises";
import { SESSION_ID } from "./goal.ts";

export interface SessionOwner { sessionId: string; processId: number; ancestors: number[]; commandLine?: string }
export interface UnixCodexProcess { processId: number; ancestors: number[]; cwd: string; sessionId?: string; commandLine: string; argv?: string[] }
export function parseOwners(value: unknown): SessionOwner[] {
  if (!Array.isArray(value)) throw new Error("Invalid session discovery response.");
  return value.filter((row): row is SessionOwner => Boolean(row && SESSION_ID.test(row.sessionId) &&
    Number.isSafeInteger(row.processId) && row.processId > 0 && Array.isArray(row.ancestors) &&
    row.ancestors.every((pid: unknown) => Number.isSafeInteger(pid) && Number(pid) > 0)));
}
/** Match ancestry, never timestamps or the latest conversation in a directory. */
export function ownerForTerminal(owners: SessionOwner[], terminalPid: number): SessionOwner | undefined {
  const matches = owners.filter(owner => owner.ancestors.includes(terminalPid));
  // Nested Codex instances and multiple thread locks are ambiguous: fail closed.
  const unique = new Map(matches.map(owner => [`${owner.processId}:${owner.sessionId}`, owner]));
  return unique.size === 1 ? [...unique.values()][0] : undefined;
}
export async function discoverSessions(scriptPath: string): Promise<SessionOwner[]> {
  if (process.platform !== "win32") return [];
  const executable = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const { stdout } = await promisify(execFile)(executable, ["-NoProfile", "-NonInteractive", "-File", scriptPath], {
    windowsHide: true, timeout: 8000, maxBuffer: 1024 * 1024,
  });
  return parseOwners(JSON.parse(stdout.replace(/^\uFEFF/, "")));
}

interface NativeProcess { pid: number; parent: number; born: number; commandLine?: string }
export interface NativeClaudeSession { tool: "claude"; pid: number; cwd: string; commandLine?: string; sessionId: string }

// Only accept a registration created during this process lifetime. macOS ps
// rounds birth times down to whole seconds, so use the upper bound there.
export function registrationOwnsTerminal(rows: ReadonlyMap<number, NativeProcess>, pid: number,
  registeredAt: number, terminalPid: number, precisionMs: number): boolean {
  let child = rows.get(pid);
  if (!child || !Number.isFinite(registeredAt) || !Number.isFinite(child.born) ||
      registeredAt < child.born + precisionMs || registeredAt > Date.now()) return false;
  const visited = new Set<number>();
  while (child && !visited.has(child.pid)) {
    visited.add(child.pid);
    const parent = rows.get(child.parent);
    if (!parent || !Number.isFinite(parent.born) || parent.born > child.born) return false;
    if (parent.pid === terminalPid) return true;
    child = parent;
  }
  return false;
}

export async function discoverNativeClaudeSessions(config: string): Promise<{
  forTerminal: (terminalPid: number) => NativeClaudeSession | undefined;
}> {
  const empty = { forTerminal: () => undefined };
  if (process.platform !== "win32" && process.platform !== "darwin") return empty;
  const folder = path.join(config, "sessions");
  const entries = (await fs.readdir(folder).catch(() => [] as string[])).filter(name => /^\d+\.json$/.test(name));
  if (!entries.length) return empty;
  const records = (await Promise.all(entries.map(async name => {
    try {
      const record = JSON.parse(await fs.readFile(path.join(folder, name), "utf8"));
      if (`${record.pid}.json` !== name || !SESSION_ID.test(record.sessionId) || typeof record.cwd !== "string") return undefined;
      return { pid: Number(record.pid), cwd: record.cwd, startedAt: Number(record.startedAt), sessionId: String(record.sessionId).toLowerCase() };
    } catch { return undefined; }
  }))).filter((r): r is { pid: number; cwd: string; startedAt: number; sessionId: string } => r !== undefined);

  if (!records.length) return empty;
  const rows = await nativeProcessTimes().catch(() => new Map<number, NativeProcess>());
  // macOS ps truncates to seconds. Same-second registrations are candidates
  // only. Before closing the process the switcher checks proc_pidinfo.
  const candidates = records.map(r => r.pid).filter(pid => Number.isSafeInteger(pid) && pid > 1 && rows.has(pid));
  if (!candidates.length) return empty;
  // Request arguments only for registered live Claude processes.
  if (process.platform === "darwin") {
    const { stdout } = await promisify(execFile)("/bin/ps", ["-ww", "-p", candidates.join(","), "-o", "pid=,pgid=,tpgid=,comm="],
      { timeout: 3000 }).catch(() => ({ stdout: "" }));
    const foreground = new Set<number>();
    for (const line of stdout.split("\n")) {
      const m = line.trim().match(/^(\d+)\s+(\d+)\s+(\d+)\s+(.+)$/);
      if (!m || m[2] !== m[3] || Number(m[2]) <= 1) continue;
      const row = rows.get(Number(m[1]));
      if (row && (/(?:^|\/)claude(?:-code)?$/.test(m[4]) || m[4].includes("/claude/versions/") ||
          /(?:^|\/)(?:node|bun)$/.test(m[4]))) foreground.add(row.pid);
    }
    if (!foreground.size) return empty;
    const args = await promisify(execFile)("/bin/ps", ["-ww", "-p", [...foreground].join(","), "-o", "pid=,args="],
      { timeout: 3000 }).catch(() => ({ stdout: "" }));
    for (const line of args.stdout.split("\n")) {
      const m = line.trim().match(/^(\d+)\s+(.+)$/);
      if (!m) continue;
      const row = rows.get(Number(m[1]));
      if (row && foreground.has(row.pid)) row.commandLine = m[2];
    }
    for (const pid of candidates) if (!rows.get(pid)?.commandLine) rows.delete(pid);
  } else {
    const ps = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    const filter = candidates.map(pid => "ProcessId=" + pid).join(" OR ");
    const script = `$ErrorActionPreference='Stop'; Get-CimInstance Win32_Process -Filter '${filter}' -Property ProcessId,CreationDate,CommandLine | ForEach-Object { '{0} {1} {2}' -f $_.ProcessId,([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds(),$_.CommandLine }`;
    const { stdout } = await promisify(execFile)(ps, ["-NoProfile", "-NonInteractive", "-Command", script],
      { windowsHide: true, timeout: 8000 }).catch(() => ({ stdout: "" }));
    for (const line of stdout.split(/\r?\n/)) {
      const m = line.match(/^(\d+) (\d+) (.+)$/);
      if (!m) continue;
      const row = rows.get(Number(m[1]));
      if (row && row.born === Number(m[2])) row.commandLine = m[3];
    }
    for (const pid of candidates) if (!rows.get(pid)?.commandLine) rows.delete(pid);
  }
  return {
    forTerminal: (terminalPid: number) => matchNativeClaudeTerminal(rows, records, terminalPid),
  };
}

export function matchNativeClaudeTerminal(
  rows: ReadonlyMap<number, NativeProcess>,
  records: ReadonlyArray<{ pid: number; cwd: string; startedAt: number; sessionId: string }>,
  terminalPid: number,
): NativeClaudeSession | undefined {
  const matches = records.filter(record => registrationOwnsTerminal(rows, record.pid, record.startedAt, terminalPid, 1));
  if (matches.length !== 1) return undefined;
  const match = matches[0];
  return {
    tool: "claude",
    pid: match.pid,
    cwd: match.cwd,
    commandLine: rows.get(match.pid)?.commandLine,
    sessionId: match.sessionId,
  };
}

async function nativeProcessTimes(): Promise<Map<number, NativeProcess>> {
  let rows: NativeProcess[];
  if (process.platform === "win32") {
    const ps = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    const script = `$ErrorActionPreference='Stop'; Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,CreationDate | Where-Object CreationDate | ForEach-Object { '{0} {1} {2}' -f $_.ProcessId,$_.ParentProcessId,([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds() }`;
    const {stdout} = await promisify(execFile)(ps, ["-NoProfile", "-NonInteractive", "-Command", script], {windowsHide:true, timeout:8000});
    rows = stdout.trim().split(/\r?\n/).map(line => {
      const [pid, parent, born] = line.trim().split(/\s+/).map(Number);
      return {pid, parent, born};
    });
  } else {
    const {stdout} = await promisify(execFile)("/bin/ps", ["-axo","pid=,ppid=,lstart="], {env:{...process.env, LC_ALL:"C", TZ:"UTC"}, timeout:3000});
    rows = stdout.split("\n").flatMap(line => {
      const m = line.trim().match(/^(\d+)\s+(\d+)\s+(.+)$/);
      return m ? [{pid:Number(m[1]),parent:Number(m[2]),born:Date.parse(m[3] + " UTC")}] : [];
    });
  }
  return new Map(rows.map(row => [row.pid, row]));
}

export async function claudeSessionForTerminal(config: string, terminalPid: number, cwd: string, expectedPid?: number): Promise<string | undefined> {
  if (!["linux", "darwin", "win32"].includes(process.platform)) return undefined;
  const folder = path.join(config, "sessions");
  const entries = await fs.readdir(folder).catch(() => [] as string[]);
  if (!entries.length) return undefined;
  const native = process.platform === "linux" ? undefined : await nativeProcessTimes().catch(() => new Map<number, NativeProcess>());
  const canonical = (value: string) => process.platform === "win32" ? path.normalize(value).toLowerCase() : path.normalize(value);
  const owners = await Promise.all(entries.filter(name => /^\d+\.json$/.test(name)).map(async name => {
    try {
      const record = JSON.parse(await fs.readFile(path.join(folder, name), "utf8"));
      if (`${record.pid}.json` !== name || !SESSION_ID.test(record.sessionId) || typeof record.cwd !== "string" || canonical(record.cwd) !== canonical(cwd)) return undefined;
      let pid = Number(record.pid);
      if (expectedPid !== undefined && pid !== expectedPid) return undefined;
      if (native) {
        return registrationOwnsTerminal(native, pid, record.startedAt, terminalPid, process.platform === "darwin" && !expectedPid ? 1000 : 1)
          ? String(record.sessionId).toLowerCase() : undefined;
      }
      for (let depth = 0; depth < 32 && pid > 1; depth++) {
        const stat = await fs.readFile(`/proc/${pid}/stat`, "utf8");
        const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
        if (depth === 0 && (fields[0] === "Z" || fields[19] !== String(record.procStart))) return undefined;
        pid = Number(fields[1]);
        if (pid === terminalPid) return String(record.sessionId).toLowerCase();
      }
    } catch { /* The process or its session file may have disappeared. */ }
    return undefined;
  }));
  const exact = owners.filter(id => id !== undefined);
  return exact.length === 1 ? exact[0] : undefined;
}

/** Parse lsof's machine-readable names, shared by macOS and other Unix hosts. */
export function lsofNames(output: string): string[] {
  return output.split(/[\n\0]/).filter(line => line.startsWith("n")).map(line => line.slice(1));
}
export function sessionFromOpenFiles(files: string[]): string | undefined {
  const ids = new Set(files.flatMap(file => {
    const match = file.match(/(?:^|\/)thread-writer-locks\/([^/]+)\.lock$/);
    return match && SESSION_ID.test(match[1]) ? [match[1].toLowerCase()] : [];
  }));
  return ids.size === 1 ? [...ids][0] : undefined;
}

/** Discover terminal descendants and their own writer locks; shared daemon
 * locks cannot prove which conversation is attached to a terminal. */
export async function discoverUnixCodexProcesses(
  diagnostic?: (pid: number, outcome: string) => void,
): Promise<UnixCodexProcess[]> {
  if (process.platform === "win32") return [];
  const { stdout } = await promisify(execFile)("ps", ["-ww", "-eo", "pid=,ppid=,args="], { timeout: 8000, maxBuffer: 16 * 1024 * 1024 });
  const rows = new Map<number, { ppid: number; args: string }>();
  for (const line of stdout.split("\n")) {
    const match = line.trim().match(/^(\d+)\s+(\d+)\s+(.+)$/);
    if (match) rows.set(Number(match[1]), { ppid: Number(match[2]), args: match[3] });
  }
  const result: UnixCodexProcess[] = [];
  for (const [pid, row] of rows) {
    if (!/(^|\/)codex(?:\s|$)/.test(row.args) || /app-server|codex-switcher/.test(row.args)) continue;
    diagnostic?.(pid, "candidate");
    const ancestors: number[] = [pid];
    let parent = row.ppid;
    for (let i = 0; i < 32 && parent > 1; i++) {
      ancestors.push(parent);
      const next = rows.get(parent)?.ppid;
      if (!next || next === parent) break;
      parent = next;
    }
    try {
      let cwd: string | undefined, files: string[], argv: string[] | undefined;
      if (process.platform === "linux") {
        cwd = await fs.readlink(`/proc/${pid}/cwd`);
        argv = (await fs.readFile(`/proc/${pid}/cmdline`, "utf8")).split("\0").filter(Boolean);
        const descriptors = await fs.readdir(`/proc/${pid}/fd`);
        files = (await Promise.all(descriptors.map(fd => fs.readlink(`/proc/${pid}/fd/${fd}`).catch(() => ""))));
      } else {
        const options = { timeout: 1500, maxBuffer: 2 * 1024 * 1024 };
        const [directory, open] = await Promise.all([
          promisify(execFile)("lsof", ["-a", "-p", String(pid), "-d", "cwd", "-Fn"], options),
          promisify(execFile)("lsof", ["-p", String(pid), "-Fn"], options),
        ]);
        cwd = lsofNames(directory.stdout)[0];
        files = lsofNames(open.stdout);
      }
      if (cwd?.startsWith("/")) {
        const sessionId = sessionFromOpenFiles(files);
        result.push({ processId: pid, ancestors, cwd: path.normalize(cwd), sessionId, commandLine: row.args, argv });
        diagnostic?.(pid, sessionId ? "exact_writer_lock" : "no_unique_writer_lock");
      } else diagnostic?.(pid, "cwd_unavailable");
    } catch (error) {
      // Process exits and access errors are expected during a snapshot. Report
      // only the error category, never process arguments or file contents.
      diagnostic?.(pid, `inspection_failed:${(error as NodeJS.ErrnoException).code ?? "unknown"}`);
    }
  }
  return result;
}

async function linuxStat(pid: number) {
  const stat = await fs.readFile(`/proc/${pid}/stat`, "utf8");
  const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  return { parent: Number(fields[1]), group: Number(fields[2]), tty: Number(fields[4]),
    foreground: Number(fields[5]), start: fields[19] };
}

async function agyLockedConversation(pid: number): Promise<string | undefined> {
  const proc = `/proc/${pid}`;
  const ids = new Set<string>();
  for (const fd of await fs.readdir(path.join(proc, "fd"))) {
    const file = await fs.readlink(path.join(proc, "fd", fd)).catch(() => "");
    if (path.basename(path.dirname(file)) !== "presence" || !file.endsWith(".lock")) continue;
    const id = path.basename(file, ".lock");
    if (!SESSION_ID.test(id)) continue;
    const info = await fs.readFile(path.join(proc, "fdinfo", fd), "utf8").catch(() => "");
    if (!info.split("\n").some(line => line.startsWith("lock:") && line.trim().split(/\s+/)[5] === String(pid))) continue;
    const db = path.join(path.dirname(path.dirname(file)), "conversations", id + ".db");
    if ((await fs.stat(db).catch(() => undefined))?.isFile()) ids.add(id.toLowerCase());
  }
  return ids.size === 1 ? [...ids][0] : undefined;
}

/** Read the foreground job directly from the terminal's controlling tty. */
export async function linuxProviderForTerminal(terminalPid: number, claudeConfig: string) {
  if (process.platform !== "linux") return undefined;
  try {
    const shell = await linuxStat(terminalPid);
    const pid = shell.foreground;
    if (!shell.tty || pid <= 1) return undefined;
    const job = await linuxStat(pid);
    if (job.tty !== shell.tty || job.group !== pid || job.foreground !== pid) return undefined;
    let ancestor = pid;
    for (let depth = 0; ancestor !== terminalPid && ancestor > 1 && depth < 32; depth++) {
      ancestor = (await linuxStat(ancestor)).parent;
    }
    if (ancestor !== terminalPid) return undefined;
    const proc = `/proc/${pid}`;
    const tool = (await fs.readFile(path.join(proc, "comm"), "utf8")).trim();
    if (tool !== "agy" && tool !== "claude") return undefined;
    const cwd = await fs.readlink(path.join(proc, "cwd"));
    const argv = (await fs.readFile(path.join(proc, "cmdline"), "utf8")).split("\0");
    argv.pop(); // Linux terminates the last argument with NUL.
    if (path.basename(argv[0]) !== tool) return undefined;
    const sessionId = tool === "agy" ? await agyLockedConversation(pid)
      : await claudeSessionForTerminal(claudeConfig, terminalPid, cwd, pid);
    if ((await linuxStat(pid)).start !== job.start || (await linuxStat(terminalPid)).foreground !== pid) return undefined;
    return { tool, pid, cwd, argv, sessionId } as const;
  } catch { return undefined; } // A process or terminal may have just closed.
}
