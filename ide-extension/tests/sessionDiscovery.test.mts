import assert from "node:assert/strict";
import test from "node:test";
import { registrationOwnsTerminal, matchNativeClaudeTerminal, ownerForTerminal, parseOwners, lsofNames, sessionFromOpenFiles } from "../src/sessionDiscovery.ts";

const a = "01991234-1234-7123-8123-123456789abc";
const b = "01991234-1234-7123-8123-123456789def";

test("macOS lsof preserves spaces and exact writer-lock IDs", () => {
  const files = lsofNames(`p123\nfcwd\nn/Users/test/Project With Spaces\nf4\nn/Users/test/.codex/thread-writer-locks/${a}.lock\n`);
  assert.equal(files[0], "/Users/test/Project With Spaces");
  assert.equal(sessionFromOpenFiles(files), a);
  assert.equal(sessionFromOpenFiles([...files, `/home/test/.codex/thread-writer-locks/${b}.lock`]), undefined);
  assert.equal(sessionFromOpenFiles([`/tmp/${a}.lock`]), undefined);
});

test("shared daemon ownership never binds an unrelated terminal", () => {
  assert.equal(ownerForTerminal([{sessionId:a,processId:99,ancestors:[]}],11), undefined);
});
test("two terminals in one directory map to their own process-owned conversations", () => {
  const rows = [{sessionId:a,processId:1,ancestors:[11,100]}, {sessionId:b,processId:2,ancestors:[22,100]}];
  assert.equal(ownerForTerminal(rows,11)?.sessionId,a);
  assert.equal(ownerForTerminal(rows,22)?.sessionId,b);
  assert.equal(ownerForTerminal(rows,33),undefined);
  assert.equal(ownerForTerminal(rows,100),undefined);
});
test("multiple conversations owned under one terminal remain ambiguous", () => {
  assert.equal(ownerForTerminal([{sessionId:a,processId:1,ancestors:[11]}, {sessionId:b,processId:1,ancestors:[11]}],11),undefined);
});
test("duplicate lock-owner rows do not make an exact match ambiguous", () => {
  const row = {sessionId:a,processId:1,ancestors:[11]};
  assert.equal(ownerForTerminal([row,row],11)?.sessionId,a);
});
test("invalid native discovery output cannot become a binding", () => {
  assert.throws(()=>parseOwners({}));
  assert.deepEqual(parseOwners([null,{sessionId:'bad',processId:1,ancestors:[11]}, {sessionId:a,processId:-1,ancestors:[11]}, {sessionId:a,processId:1,ancestors:['11']}]),[]);
});

test("native Claude registration must belong to the current PID lifetime and exact terminal", () => {
  const rows = new Map([[11, {pid:11,parent:1,born:1000}], [22, {pid:22,parent:11,born:2000}]]);
  assert.equal(registrationOwnsTerminal(rows, 22, 3100, 11, 1000), true);
  assert.equal(registrationOwnsTerminal(rows, 22, 2300, 11, 1000), false);
  assert.equal(registrationOwnsTerminal(rows, 22, 1900, 11, 1), false);
  assert.equal(registrationOwnsTerminal(rows, 22, 3100, 12, 1), false);
  rows.get(11)!.born = 4000;
  assert.equal(registrationOwnsTerminal(rows, 22, 3100, 11, 1), false);
});

test("Windows Claude terminal discovery matches unique descendant with command line", () => {
  const rows = new Map([
    [11, { pid: 11, parent: 1, born: 1000 }],
    [22, { pid: 22, parent: 11, born: 2000, commandLine: "claude.exe --model sonnet" }],
    [99, { pid: 99, parent: 1, born: 1000 }],
    [33, { pid: 33, parent: 99, born: 2000, commandLine: "claude.exe" }],
  ]);
  const records = [
    { pid: 22, cwd: "C:\\work", startedAt: 2500, sessionId: a },
    { pid: 33, cwd: "C:\\other", startedAt: 2500, sessionId: b },
  ];
  assert.deepEqual(matchNativeClaudeTerminal(rows, records, 11), {
    tool: "claude",
    pid: 22,
    cwd: "C:\\work",
    commandLine: "claude.exe --model sonnet",
    sessionId: a,
  });
  assert.equal(matchNativeClaudeTerminal(rows, records, 99)?.sessionId, b);
  assert.equal(matchNativeClaudeTerminal(rows, records, 44), undefined);
  assert.equal(matchNativeClaudeTerminal(rows, [...records, { pid: 22, cwd: "C:\\work", startedAt: 2600, sessionId: b }], 11), undefined);
});

test("a Claude registration for a sibling process cannot identify the foreground job", {
  skip: !["linux", "darwin"].includes(process.platform),
}, async () => {
  const { claudeSessionForTerminal } = await import("../src/sessionDiscovery.ts");
  const fs = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const root = await fs.mkdtemp(tmpdir() + "/claude-registration-");
  try {
    await fs.mkdir(root + "/sessions");
    const stat = process.platform === "linux" ? await fs.readFile("/proc/self/stat", "utf8") : "";
    const procStart = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
    await fs.writeFile(root + "/sessions/" + process.pid + ".json", JSON.stringify({
      pid: process.pid, sessionId: a, startedAt: Date.now(), procStart, cwd: root,
    }));
    assert.equal(await claudeSessionForTerminal(root, process.ppid, root, process.pid), a);
    assert.equal(await claudeSessionForTerminal(root, process.ppid, root, process.pid + 1), undefined);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
