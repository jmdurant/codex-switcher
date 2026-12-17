import assert from "node:assert/strict";
import test from "node:test";
import { identifyAutomaticSession } from "../src/automaticSession.ts";
import { TerminalScreen, type TerminalSnapshot } from "../src/terminalScreen.ts";

const id = "01991234-1234-7123-8123-123456789abc";
const idle: TerminalSnapshot = {text:"idle",composer:"empty",statusRevision:0};
const typed: TerminalSnapshot = {text:"typed",composer:"other",statusRevision:0};
const slash: TerminalSnapshot = {text:"/status",composer:"status",statusRevision:0};
const status: TerminalSnapshot = {text:"response",composer:"empty",statusId:id,statusRevision:1};

test("automatically identifies a restored terminal through silent output and verified status", async () => {
  let state = idle;
  const sent: string[] = [];
  assert.equal(await identifyAutomaticSession({
    valid: () => true, read: async () => state,
    status: () => {sent.push("/status");state=slash;}, enter: () => {sent.push("enter");state=status;},
    verify: async value => value===id,wait:async()=>{},
  },true),id);
  assert.deepEqual(sent,["/status","enter"]);
});

test("typed input or missing output never receives automatic input", async () => {
  for(const state of [typed,undefined]) {
    let sent=false;
    await identifyAutomaticSession({valid:()=>true,read:async()=>state,status:()=>{sent=true;},enter:()=>{sent=true;},verify:async()=>true,wait:async()=>{}},true);
    assert.equal(sent,false);
  }
});

test("input changed before status submission cancels Enter",async()=>{
  let state=idle,entered=false;
  await identifyAutomaticSession({valid:()=>true,read:async()=>state,status:()=>{state=typed;},enter:()=>{entered=true;},verify:async()=>true,wait:async()=>{}},true);
  assert.equal(entered,false);
});

test("a live user-requested status links without sending another command",async()=>{
  let sent=false;
  assert.equal(await identifyAutomaticSession({valid:()=>true,read:async()=>status,status:()=>{sent=true;},enter:()=>{sent=true;},verify:async()=>true,wait:async()=>{}},true),id);
  assert.equal(sent,false);
});

test("workspace verification and terminal validity are required for every binding",async()=>{
  for(const change of ["foreign","replaced"]){
    let valid=true;
    assert.equal(await identifyAutomaticSession({valid:()=>valid,read:async()=>status,status:()=>{},enter:()=>{},verify:async()=>{if(change==='replaced')valid=false;return change!=='foreign';},wait:async()=>{}},true),undefined);
  }
});

test("live screen recognizes arbitrary dim placeholders using the cursor, not placeholder wording",async()=>{
  const screen=new TerminalScreen(100,24);
  try{
    for(const placeholder of ['Ask Codex to do anything','Improve documentation in @filename','Find and fix a bug in @filename']){
      screen.write(`\x1b[2J\x1b[1;1H› \x1b[2m${placeholder}\x1b[0m\x1b[1;3H`);
      assert.equal((await screen.snapshot()).composer,'empty',placeholder);
    }
    screen.write('\x1b[2J\x1b[1;1H› user input\x1b[1;3H');
    assert.equal((await screen.snapshot()).composer,'other');
    screen.write('\x1b[2J\x1b[1;1H› \x1b[2mAsk Codex to do anything\x1b[0m\x1b[1;3H\x1b]7501;state=working:app=codex\x1b\\');
    assert.equal((await screen.snapshot()).composer,'empty', 'read-only /status remains available during a running task with an empty composer');
    screen.write('\x1b]7501;state=idle:app=codex\x1b\\');
    assert.equal((await screen.snapshot()).composer,'empty');
  }finally{screen.dispose();}
});

test("a newly observed status with split ANSI output is read without editor UI",async()=>{
  const screen=new TerminalScreen();
  try{
    screen.write('\r\n\x1b[2m  Session:   \x1b[22m'+id.slice(0,12));
    screen.write(id.slice(12)+'\r\n');
    const result=await screen.snapshot();
    assert.equal(result.statusId,id);
    assert.equal(result.statusRevision,1);
  }finally{screen.dispose();}
});


test("changing agent output does not block /status while the composer is empty",async()=>{
  let reads=0,state=idle;
  assert.equal(await identifyAutomaticSession({valid:()=>true,read:async()=>{reads++;return state===idle ? {...idle,text:'agent output '+reads}:state;},status:()=>{state=slash;},enter:()=>{state=status;},verify:async()=>true,wait:async()=>{}},true),id);
});

test("alternate-screen cursor-positioned status rows identify the session", async () => {
  const screen = new TerminalScreen(120, 30);
  try {
    screen.write(`\x1b[?1049h\x1b[2J\x1b[4;3HCollaboration mode: Default\x1b[5;3HSession: ${id}\x1b[8;1H› \x1b[2mAsk Codex to do anything\x1b[0m\x1b[8;3H`);
    const result = await screen.snapshot();
    assert.equal(result.statusId, id);
    assert.equal(result.statusRevision, 1);
    assert.equal(result.composer, "empty");
    assert.equal((await screen.snapshot()).statusRevision, 1, "reading the same frame is not new evidence");
  } finally { screen.dispose(); }
});

test("Codex tabbed status reveals its session and closes only the panel opened by the probe", async () => {
  const screen = new TerminalScreen(120, 24);
  const sent: string[] = [];
  const tabs = ["Overview", "Configuration", "Session"] as const;
  let index = 0;
  function panel() {
    const labels = tabs.map((tab, n) => index === n ? "\x1b[1;4m" + tab + "\x1b[0m" : tab);
    screen.write("\x1b[2J\x1b[H>_ Session status\r\n" + labels.join("   ") +
      "\r\n" + (index === 2 ? "Session: " + id : "Server: Local") +
      "\r\n←/→ tabs · ↑/↓/j/k select · c copy all · esc close");
  }
  try {
    screen.write("\x1b[H› \x1b[2mAsk anything\x1b[0m\x1b[1;3H");
    const result = await identifyAutomaticSession({
      valid: () => true, read: () => screen.snapshot(), wait: async () => {},
      status: () => { sent.push("status"); screen.write("\x1b[2J\x1b[H› /status"); },
      enter: () => { sent.push("enter"); panel(); },
      nextTab: () => { sent.push("right"); index++; panel(); },
      closePanel: () => { sent.push("esc"); screen.write("\x1b[2J\x1b[H› \x1b[2mAsk anything\x1b[0m\x1b[1;3H"); },
      verify: async value => value === id,
    }, true);
    assert.equal(result, id);
    assert.deepEqual(sent, ["status", "enter", "right", "right", "esc"]);
    sent.length = 0;
    assert.equal(await identifyAutomaticSession({
      valid: () => true, read: () => screen.snapshot(), wait: async () => {},
      verify: async value => value === id,
      status: () => sent.push("status"), enter: () => sent.push("enter"),
      closePanel: () => sent.push("esc"),
    }), id);
    assert.deepEqual(sent, []);
  } finally { screen.dispose(); }
});

test("default discovery sends no keys even at a fresh empty prompt", async () => {
  const unexpected = () => assert.fail("passive discovery sent input");
  const terminal = { valid: () => true, status: unexpected, enter: unexpected,
    nextTab: unexpected, closePanel: unexpected, wait: async () => {}, verify: async (value: string) => value === id };
  assert.equal(await identifyAutomaticSession({...terminal, read: async () => idle}), undefined);
  assert.equal(await identifyAutomaticSession({...terminal, read: async () => status}), id);
});

test("only the live footer below the Codex composer identifies a thread", async () => {
  const screen = new TerminalScreen(120, 24);
  try {
    screen.write(`\x1b[H  ${id} · old output\r\n› ${id}\x1b[2;3H`);
    assert.equal((await screen.snapshot()).footerId, undefined);
    screen.write(`\x1b[4;1H  ${id} · model · cwd\x1b[2;3H`);
    assert.equal((await screen.snapshot()).footerId, id);
    screen.write("\x1b[2J\x1b[H› draft\r\nordinary output\r\n" + id + " · workspace\x1b[1;4H");
    assert.equal((await screen.snapshot()).footerId, undefined);
  } finally { screen.dispose(); }
});

 test("capture requires a new status response instead of reusing a cached identity", async () => {
  const newer = "01991234-1234-7123-8123-123456789def";
  let state = {...idle,statusId:id,statusRevision:1};
  let requests = 0;
  const result = await identifyAutomaticSession({valid:()=>true, read:async()=>state,
    status:()=>{requests++;state={...state,composer:"status"};},
    enter:()=>{state={...state,composer:"empty",statusId:newer,statusRevision:2};},
    verify:async()=>true,wait:async()=>{},
  }, true, true);
  assert.equal(requests,1);
  assert.equal(result,newer);
});

 test("a timed-out probe closes its status panel but never dismisses an unrelated dialog", async () => {
  for (const panel of [true, false]) {
    let state: TerminalSnapshot = idle;
    let closed = 0;
    const result = await identifyAutomaticSession({valid:()=>true,read:async()=>state,
      status:()=>{state=slash;},enter:()=>{state={...idle,composer:"other",statusPanel:panel};},
      closePanel:()=>closed++,verify:async()=>true,wait:async()=>{},
    }, true, true);
    assert.equal(result,undefined);
    assert.equal(closed,panel ? 1 : 0);
  }
});

test("a slow /status can still show a fresh Session ID after four seconds without a second command", async () => {
  let state = idle;
  let polls = 0;
  let submissions = 0;
  const result = await identifyAutomaticSession({
    valid: () => true, read: async () => state, retryMissedResponse: true,
    status: () => { state = slash; },
    enter: () => { submissions++; state = idle; },
    wait: async () => { if (submissions && ++polls === 28) state = status; },
    verify: async value => value === id,
  }, true, true);
  assert.equal(result, id);
  assert.equal(submissions, 1);
});

test("a timeout allows one retry only at a stable empty composer", async () => {
  for (const after of [idle, typed, {...idle, workspaceCreditsDialog:true}, {...idle, statusPanel:true}]) {
    let state = idle;
    let submissions = 0;
    const result = await identifyAutomaticSession({
      valid: () => true, read: async () => state, retryMissedResponse: true,
      status: () => { state = slash; },
      enter: () => { submissions++; state = after; },
      wait: async () => {}, verify: async () => true,
    }, true, true);
    assert.equal(result, undefined);
    assert.equal(submissions, after === idle ? 2 : 1);
  }
});

test("a credits dialog that stays open never receives /status or Enter", async () => {
  let declines = 0;
  const result = await identifyAutomaticSession({
    valid: () => true, read: async () => ({...idle, workspaceCreditsDialog:true}),
    dismissCredits: async () => { declines++; },
    status: () => assert.fail("typed into credits dialog"), enter: () => assert.fail("submitted credits dialog"),
    wait: async () => {}, verify: async () => true,
  }, true, true);
  assert.equal(declines, 1);
  assert.equal(result, undefined);
});

test("a queued /status gets its full panel timeout after Codex startup", async () => {
  const screen = new TerminalScreen(120, 24);
  try {
    screen.write("› /status\r\n  Waiting for startup  · esc cancel\x1b[1;10H");
    const queued = await screen.snapshot();
    assert.equal(queued.waitingForStartup, true);
    let state = idle;
    let polls = 0;
    let escapes = 0;
    const result = await identifyAutomaticSession({
      valid: () => true,
      read: async () => state,
      status: () => { state = slash; },
      enter: () => { state = queued; },
      wait: async () => {
        if (state === queued && ++polls === 35) {
          state = {...status, statusPanel: true, statusTab: "Session"};
        }
      },
      closePanel: () => { escapes++; state = idle; },
      verify: async value => value === id,
    }, true, true);
    assert.equal(result, id);
    assert.equal(escapes, 1);
    assert.equal(state, idle);
  } finally { screen.dispose(); }
});

test("Codex 0.178 status tabs use bold selection, dim neighbors and positioned Session values", async () => {
  const screen = new TerminalScreen(73, 43);
  const sent: string[] = [];
  const tabs = ["Overview", "Configuration", "Session"];
  let selected = 0;
  function panel() {
    const labels = tabs.map((name, i) => (i === selected ? "\x1b[1;38;5;231;48;5;239m" : "\x1b[2m") + name + "\x1b[0m");
    screen.write("\x1b[2J\x1b[32;3H>_ Session status  v0.178.0\x1b[34;4H" + labels.join("   ") +
      (selected === 2 ? "\x1b[36;3HCollaboration mode: Default\x1b[37;3H\x1b[2mSession:       \x1b[37;24H\x1b[22m" + id : "") +
      "\x1b[42;3H←/→ tabs · ↑/↓/j/k select · c copy all · esc close");
  }
  const prompt = "\x1b[2J\x1b[H› \x1b[2mAsk anything\x1b[0m\x1b[1;3H";
  try {
    screen.write(prompt);
    for (let probe = 0; probe < 2; probe++) {
      sent.length = 0;
      const actual = await identifyAutomaticSession({
        valid: () => true, read: () => screen.snapshot(), wait: async () => {},
        status: () => { sent.push("status"); screen.write("\x1b[2J\x1b[H› /status"); },
        enter: () => { sent.push("enter"); selected = 0; panel(); },
        nextTab: () => { sent.push("right"); selected++; panel(); },
        closePanel: () => { sent.push("esc"); screen.write(prompt); },
        verify: async value => value === id,
      }, true, true);
      assert.equal(actual, id);
      assert.deepEqual(sent, ["status", "enter", "right", "right", "esc"]);
    }
  } finally { screen.dispose(); }
});

test("a 56-column Session panel wraps the UUID across aligned value rows", async () => {
  const screen = new TerminalScreen(56, 43);
  try {
    const panel = "\x1b[2J\x1b[H>_ Session status\r\n\x1b[2mOverview   Configuration\x1b[0m   \x1b[1mSession\x1b[0m" +
      "\x1b[4;3HSession:\x1b[5;23H" + id.slice(0, 32);
    const footer = "\x1b[9;3H←/→ tabs · ↑/↓/j/k select · c copy all · esc close";
    for (const rest of ["", "\x1b[6;1H" + id.slice(32), "\x1b[6;23Hunrelated", "\x1b[7;23H" + id.slice(32)]) {
      screen.write(panel + rest + footer);
      assert.equal((await screen.snapshot()).statusId, undefined);
    }
    screen.write(panel + "\x1b[6;23H" + id.slice(32) + footer);
    assert.equal((await screen.snapshot()).statusId, id);
  } finally { screen.dispose(); }
});

test("only an exact continuation at the composer cursor can authorize Enter", async () => {
  const screen = new TerminalScreen(99, 43);
  try {
    for (const command of ["continue", "/goal resume"]) {
      screen.write("\x1b[2J\x1b[H› \x1b[38;5;231m" + command + "\x1b[0m");
      assert.equal((await screen.snapshot()).composer, command);
      for (const extra of [" writing", "\x1b[1D", "x\x1b[1D", "\r\n", "\r\n  extra\x1b[1;" + (command.length + 3) + "H"]) {
        screen.write("\x1b[2J\x1b[H› " + command + extra);
        assert.equal((await screen.snapshot()).composer, "other");
      }
    }
  } finally { screen.dispose(); }
});

test("ambiguous status tab styling and an ID outside the panel cannot authorize identification", async () => {
  const screen = new TerminalScreen(100, 24);
  try {
    for (const labels of [
      "Overview   Configuration   Session",
      "\x1b[1mOverview   Configuration\x1b[0m   \x1b[2mSession\x1b[0m",
      "\x1b[1mOverview\x1b[0m   Configuration   Session",
    ]) {
      screen.write("\x1b[2J\x1b[HSession: " + id + "\r\n>_ Session status\r\n" + labels + "\r\n←/→ tabs · esc close");
      const state = await screen.snapshot();
      assert.equal(state.statusPanel, true);
      assert.equal(state.statusTab, undefined);
      assert.equal(state.statusId, undefined);
    }
  } finally { screen.dispose(); }
});
