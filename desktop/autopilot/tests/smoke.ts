#!/usr/bin/env bun

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { GuestCommandReport, GuestPage } from "../../src/contracts/autopilot-channel";
import type { ComputerScreenshot } from "../../../src/domain/computer-control/types";
import { guestLaunchArguments } from "../recipe";
import { ChannelPeer } from "./channel-peer";

const IMAGE = process.argv[2] ?? "localhost/codebun-guest-autopilot";
const RUNTIME = process.env.AUTOPILOT_KRUN_RUNTIME ?? "krun";
const NAME = `codebun-guest-smoke-${process.pid}`;
const PROVIDED_VOLUME = process.env.AUTOPILOT_BROWSER_VOLUME;
const BROWSER_VOLUME = PROVIDED_VOLUME ?? `${NAME}-profile`;
const SECRET = "fictitious-guest-password-2026";
const PORTUGUESE = "Olá, ação e coração — 日本語 😀";
const WATCH_SAMPLE_MS = 2400;
const WATCH_FPS = 12;
const TAR_BLOCK_BYTES = 512;
const TEST_FILE_BYTES = 400 * 1024;
const HEARTBEAT_PATH = "/tmp/autopilot-heartbeat";
const COOKIE_HEADER = "autopilot_smoke=present";

const view = `<!doctype html>
<meta charset="utf-8">
<title>Autopiloto smoke</title>
<style>
body { margin: 0; font: 22px sans-serif; }
#report { width: 420px; height: 130px; }
#phrase { display: block; margin: 80px 0 32px 20px; width: 400px; height: 100px; font-size: 20px; }
#password { margin-left: 20px; width: 400px; height: 48px; }
#animation { position: absolute; right: 20px; top: 20px; width: 220px; height: 220px; }
</style>
<button id="report">Confirm text</button>
<input id="phrase" autocomplete="off">
<form><input id="password" type="password" autocomplete="off" value="placeholder"><button>Submit</button></form>
<div id="animation"></div>
<script>
  document.querySelector("#report").onclick = () => fetch("/phrase", {method:"POST", body:document.querySelector("#phrase").value});
  document.addEventListener("keydown", event => {
    if (event.ctrlKey && event.key === "Enter") {
      event.preventDefault();
      fetch("/cleared", {method:"POST", body:String(document.querySelector("#password").value === "")});
    }
  });
  document.querySelector("form").onsubmit = async event => {
    event.preventDefault();
    const bytes = new TextEncoder().encode(document.querySelector("#password").value);
    const digest = await crypto.subtle.digest("SHA-256", bytes);
    await fetch("/password", {method:"POST", body:digest});
    location.href = "/done";
  };
  if (location.search) {
    let hue = 0;
    setInterval(() => document.querySelector("#animation").style.background = "hsl(" + (hue += 17) + " 100% 48%)", 16);
  }
</script>`;

function startFixture() {
  const phrase = Promise.withResolvers<string>();
  const passwordMatched = Promise.withResolvers<boolean>();
  const passwordCleared = Promise.withResolvers<boolean>();
  const slowStarted = Promise.withResolvers<void>();
  const releaseSlow = Promise.withResolvers<void>();
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 30,
    async fetch(request) {
      switch (new URL(request.url).pathname) {
        case "/": return new Response(view, { headers: { "content-type": "text/html; charset=utf-8" } });
        case "/slow":
          return new Response(view.replace('if (location.search)', 'if (true)') + '<img src="/slow-resource">', {
            headers: { "content-type": "text/html; charset=utf-8" },
          });
        case "/slow-resource":
          slowStarted.resolve();
          await releaseSlow.promise;
          return new Response(null, { status: 204 });
        case "/cookie/write":
          return new Response("Saved", { headers: { "Set-Cookie": `${COOKIE_HEADER}; Max-Age=3600; Path=/; HttpOnly; SameSite=Lax` } });
        case "/cookie/read": {
          const hasCookie = request.headers.get("cookie")?.split("; ").includes(COOKIE_HEADER);
          return new Response(null, { status: 302, headers: {
            Location: hasCookie ? "/cookie/present" : "/cookie/missing", "Cache-Control": "no-store",
          } });
        }
        case "/cookie/present":
        case "/cookie/missing":
          return new Response("Cookie checked", { headers: { "Cache-Control": "no-store" } });
        case "/phrase":
          phrase.resolve(await request.text());
          return new Response(null, { status: 204 });
        case "/cleared":
          passwordCleared.resolve(await request.text() === "true");
          return new Response(null, { status: 204 });
        case "/password":
          const digest = new Bun.CryptoHasher("sha256").update(SECRET).digest();
          passwordMatched.resolve(Buffer.from(await request.arrayBuffer()).equals(digest));
          await Bun.sleep(900);
          return new Response(null, { status: 204 });
        case "/done": return new Response("Submitted");
        default: return new Response(null, { status: 404 });
      }
    },
  });
  return { server, phrase: phrase.promise, passwordMatched: passwordMatched.promise, passwordCleared: passwordCleared.promise,
    slowStarted: slowStarted.promise, releaseSlow: releaseSlow.resolve };
}

function startGuest() {
  return Bun.spawn([
    "podman", "--runtime", RUNTIME, "run", "-i", "--rm", "--timeout", "80", "--name", NAME,
    "--network", "none", ...guestLaunchArguments, "--annotation", "krun.ram_mib=2048", "--annotation", "krun.cpus=2",
    "--volume", `${BROWSER_VOLUME}:/home/browser/profile`,
    IMAGE,
  ], { stdin: "pipe", stdout: "pipe", stderr: "inherit" });
}

function reportMemory() {
  const inspect = Bun.spawnSync(["podman", "inspect", "--format", "{{.State.Pid}}", NAME]);
  assert.equal(inspect.exitCode, 0, inspect.stderr.toString());
  const pid = Number(inspect.stdout.toString().trim());
  assert.ok(pid > 0);
  const status = readFileSync(`/proc/${pid}/status`, "utf8");
  const rss = Number(status.match(/^VmRSS:\s+(\d+) kB/m)?.[1]);
  assert.ok(rss > 0);
  console.log(`host_rss_kib=${rss}`);
}

async function assertWithin<Value>(work: Promise<Value>, description: string, milliseconds = 5000) {
  const timeout = Promise.withResolvers<never>();
  const timer = setTimeout(() => timeout.reject(new Error(`Timed out waiting for ${description}`)), milliseconds);
  try {
    return await Promise.race([work, timeout.promise]);
  } finally {
    clearTimeout(timer);
  }
}

async function verifyDisplay(peer: ChannelPeer, origin: string, phrase: Promise<string>) {
  const started = await peer.request({ command: "start" });
  assert.deepEqual(started, { screens: [{ name: "Autopiloto", isPrimary: true, x: 0, y: 0, width: 1280, height: 800 }] });
  const proxy = await peer.request({
    command: "run", isBackground: false, timeoutMs: 6000,
    script: `curl --silent --show-error --max-time 5 ${origin}/done`,
  }) as GuestCommandReport;
  assert.equal(proxy.stdout, "Submitted", proxy.stderr);
  const direct = await peer.request({
    command: "run", isBackground: false, timeoutMs: 3000,
    script: `curl --silent --noproxy '*' --max-time 2 ${origin}/done`,
  }) as GuestCommandReport;
  assert.notEqual(direct.exitCode, 0, "guest bypassed the SOCKS proxy");
  const denied = await peer.request({
    command: "run", isBackground: false, timeoutMs: 3000,
    script: "curl --silent --show-error --max-time 2 http://denied.invalid/",
  }) as GuestCommandReport;
  assert.equal(denied.exitCode, 97);
  assert.match(denied.stderr, /\(2\)/);

  const opened = await peer.request({ command: "open", url: origin }) as GuestPage;
  assert.equal(opened.origin, origin);
  assert.deepEqual(opened.visibleOrigins, [origin]);
  reportMemory();

  const startedScreenshot = performance.now();
  const screenshot = await peer.request({ command: "screenshot", screen: 0 }) as ComputerScreenshot;
  console.log(`screenshot_ms=${(performance.now() - startedScreenshot).toFixed(1)}`);
  assert.equal(screenshot.width, 1280);
  assert.equal(screenshot.height, 800);
  assert.equal(Buffer.from(screenshot.jpeg, "base64").readUInt16BE(), 0xffd8);

  await peer.request({ command: "click", x: 130, y: 330, button: "left", count: 1, mustStayUnchanged: "target" });
  await peer.request({ command: "text", text: PORTUGUESE, mustStayUnchanged: "nothing" });
  await peer.request({ command: "click", x: 135, y: 152, button: "left", count: 1, mustStayUnchanged: "nothing" });
  assert.equal(await assertWithin(phrase, "the typed text"), PORTUGUESE);
}

async function verifyWatch(peer: ChannelPeer, origin: string) {
  await peer.request({ command: "watch", isEnabled: true, framesPerSecond: WATCH_FPS });
  await Bun.sleep(350);
  const still = peer.frames.length;
  await Bun.sleep(350);
  assert.equal(peer.frames.length, still, "unmodified screen emitted a watch frame");

  await peer.request({ command: "open", url: `${origin}/?animate=1` });
  await Bun.sleep(150);
  const changed = await peer.exchange({ command: "click", x: 1150, y: 170, button: "left", count: 1, mustStayUnchanged: "target" });
  assert.ok("error" in changed && changed.error === "screenChanged");
  const before = peer.frames.length;
  await Bun.sleep(WATCH_SAMPLE_MS);
  const count = peer.frames.length - before;
  const fps = count / (WATCH_SAMPLE_MS / 1000);
  console.log(`watch_fps=${fps.toFixed(2)} frames=${count}`);
  assert.ok(fps >= WATCH_FPS / 2 && fps <= WATCH_FPS + 1);
  await peer.request({ command: "watch", isEnabled: false, framesPerSecond: WATCH_FPS });
}

async function verifyNavigation(peer: ChannelPeer, origin: string, fixture: ReturnType<typeof startFixture>) {
  const refused = await peer.exchange({ command: "open", url: "http://denied.invalid/" });
  assert.ok("error" in refused && refused.error === "failed");
  assert.match(refused.detail ?? "", /^net::ERR_[A-Z0-9_]+$/);
  await peer.request({ command: "watch", isEnabled: true, framesPerSecond: WATCH_FPS });
  let hasOpened = false;
  const open = peer.request({ command: "open", url: `${origin}/slow` }).then((page) => {
    hasOpened = true;
    return page as GuestPage;
  });
  void open.catch(() => {});
  try {
    await assertWithin(fixture.slowStarted, "the slow page resource");
    const before = peer.frames.length;
    await Bun.sleep(500);
    assert.ok(peer.frames.length > before, "watch froze during open");
    assert.equal(hasOpened, false, "open returned before the page load deadline");
    const page = await open;
    assert.equal(page.url, `${origin}/slow`);
    assert.deepEqual(page.visibleOrigins, [origin]);
  } finally {
    fixture.releaseSlow();
  }
  await peer.request({ command: "watch", isEnabled: false, framesPerSecond: WATCH_FPS });
  await peer.request({ command: "open", url: origin });
}

async function verifyAgentWindow(peer: ChannelPeer) {
  const before = await peer.request({ command: "screenshot", screen: 0 }) as ComputerScreenshot;
  await peer.request({ command: "run", isBackground: true, timeoutMs: 100,
    script: `test "$(stat -c %a:%u "$XAUTHORITY")" = 600:1000 || exit 1
      echo $$ >/tmp/autopilot-xterm.pid
      exec xterm -geometry 55x15+120+140 -title 'Autopiloto agent window' -bg '#11ee22' \
        -e bash -c 'IFS= read -r entered; printf %s "$entered" >/tmp/autopilot-xterm-text; sleep 20'`,
  });
  const shown = await peer.request({ command: "run", isBackground: false, timeoutMs: 3500,
    script: "for attempt in $(seq 1 60); do xwininfo -name 'Autopiloto agent window' 2>/dev/null | grep -q IsViewable && exit 0; sleep .05; done; exit 1",
  }) as GuestCommandReport;
  assert.equal(shown.exitCode, 0, shown.stderr);
  const withWindow = await peer.request({ command: "screenshot", screen: 0 }) as ComputerScreenshot;
  assert.notEqual(withWindow.jpeg, before.jpeg);
  assert.equal((await peer.request({ command: "page" }) as GuestPage).visibleOrigins.length, 1);
  await peer.request({ command: "text", text: PORTUGUESE, mustStayUnchanged: "nothing" });
  await peer.request({ command: "key", keys: "Enter", mustStayUnchanged: "nothing" });
  const entered = await peer.request({ command: "run", isBackground: false, timeoutMs: 2500,
    script: "until test -s /tmp/autopilot-xterm-text; do sleep .05; done; cat /tmp/autopilot-xterm-text",
  }) as GuestCommandReport;
  assert.equal(entered.stdout, PORTUGUESE);

  const closed = await peer.request({ command: "run", isBackground: false, timeoutMs: 2500,
    script: `kill "$(cat /tmp/autopilot-xterm.pid)"; while xwininfo -name 'Autopiloto agent window' >/dev/null 2>&1; do sleep .05; done`,
  }) as GuestCommandReport;
  assert.equal(closed.exitCode, 0);
}

function tarArchive(name: string, bytes: Buffer, kind = "0") {
  const header = Buffer.alloc(TAR_BLOCK_BYTES);
  header.write(name);
  header.write("0000644\0", 100);
  header.write("0000000\0", 108);
  header.write("0000000\0", 116);
  header.write(`${bytes.length.toString(8).padStart(11, "0")}\0`, 124);
  header.write("00000000000\0", 136);
  header.fill(32, 148, 156);
  header.write(kind, 156);
  header.write("ustar\x0000", 257);
  const checksum = header.reduce((sum, byte) => sum + byte, 0);
  header.write(`${checksum.toString(8).padStart(6, "0")}\0 `, 148);
  const padding = (TAR_BLOCK_BYTES - bytes.length % TAR_BLOCK_BYTES) % TAR_BLOCK_BYTES;
  return Buffer.concat([header, bytes, Buffer.alloc(padding + TAR_BLOCK_BYTES * 2)]);
}

async function verifyFilesAndCommands(peer: ChannelPeer) {
  const file = Buffer.alloc(TEST_FILE_BYTES, "Autopiloto\n");
  await peer.importArchive(tarArchive("smoke.txt", file));
  const report = await peer.request({
    command: "run", isBackground: false, timeoutMs: 3000,
    script: "test ! -r /proc/1/fd/0 && test ! -r /home/browser/.Xauthority && printf '%s|%s|%s|' \"$(id -un)\" \"$DISPLAY\" \"$HTTPS_PROXY\" && pwd && ln -s /etc/passwd /tmp/codebun-outside",
  }) as GuestCommandReport;
  assert.equal(report.exitCode, 0);
  assert.equal(report.stdout, "agent|:99|socks5h://127.0.0.1:1080|/home/agent/project\n");
  assert.ok((await peer.exportFile("/home/agent/project/smoke.txt")).equals(file));
  await assert.rejects(() => peer.importArchive(tarArchive("../outside", Buffer.alloc(0))), /Invalid archive/);
  await assert.rejects(() => peer.importArchive(tarArchive("link", Buffer.alloc(0), "2")), /Invalid archive/);
  await assert.rejects(() => peer.exportFile("/tmp/codebun-outside"));
  const limited = await peer.request({
    command: "run", isBackground: false, timeoutMs: 3000,
    script: "head -c 70000 /dev/zero && head -c 70000 /dev/zero >&2",
  }) as GuestCommandReport;
  assert.equal(limited.stdout.length, 65536);
  assert.equal(limited.stderr.length, 65536);
  assert.ok(limited.isTruncated);
  const timed = await peer.request({ command: "run", script: "sleep 20 & wait", isBackground: false, timeoutMs: 100 }) as GuestCommandReport;
  assert.ok(timed.hasTimedOut);
  await Promise.all(Array.from({ length: 16 }, () =>
    peer.request({ command: "run", script: "sleep 5", isBackground: true, timeoutMs: 100 }),
  ));
  const started = performance.now();
  await peer.request({ command: "run", script: "sleep .4; touch /tmp/autopilot-after-deadline", isBackground: true, timeoutMs: 100 });
  assert.ok(performance.now() - started < 1000);
  const alive = await peer.request({ command: "run", isBackground: false, timeoutMs: 2500,
    script: "sleep .6; test -f /tmp/autopilot-after-deadline",
  }) as GuestCommandReport;
  assert.equal(alive.exitCode, 0, "background deadline stopped the process or prevented a foreground command");
}

async function verifySecret(peer: ChannelPeer, origin: string, fixture: ReturnType<typeof startFixture>) {
  const selector = "#password";
  const rejected = await peer.exchange({ command: "inspectField", origin: "https://outside.invalid", selector });
  assert.ok("error" in rejected && rejected.error === "invalidInput");
  const ambiguous = await peer.exchange({ command: "inspectField", origin, selector: "input" });
  assert.ok("error" in ambiguous && ambiguous.error === "invalidInput");
  await peer.request({ command: "inspectField", origin, selector });
  const noSubmit = await peer.exchange({ command: "fillSecret", origin, selector, secret: SECRET, submits: false });
  assert.ok("error" in noSubmit && noSubmit.error === "invalidInput");
  await peer.request({ command: "key", keys: "Ctrl+Enter", mustStayUnchanged: "nothing" });
  assert.ok(await assertWithin(fixture.passwordCleared, "cleared password"));

  await peer.request({ command: "run", isBackground: true, timeoutMs: 100,
    script: `while :; do date +%s%N >>${HEARTBEAT_PATH}; sleep .03; done`,
  });
  const heartbeatReady = await peer.request({ command: "run", isBackground: false, timeoutMs: 1500,
    script: `until test -s ${HEARTBEAT_PATH}; do sleep .05; done`,
  }) as GuestCommandReport;
  assert.equal(heartbeatReady.exitCode, 0);
  await peer.request({ command: "watch", isEnabled: true, framesPerSecond: WATCH_FPS });
  const fill = peer.request({ command: "fillSecret", origin, selector, secret: SECRET, submits: true });
  void fill.catch(() => {});
  assert.ok(await assertWithin(fixture.passwordMatched, "the submitted password"), "fixture received the wrong password");
  const stoppedHeartbeat = await peer.exportFile(HEARTBEAT_PATH);
  const before = peer.frames.length;
  let hasCaptured = false;
  const screenshot = peer.request({ command: "screenshot", screen: 0 }).then(() => { hasCaptured = true; });
  void screenshot.catch(() => {});
  await Bun.sleep(250);
  assert.equal(peer.frames.length, before, "watch emitted a frame during secret submission");
  assert.equal(hasCaptured, false, "screenshot completed during secret submission");
  assert.ok((await peer.exportFile(HEARTBEAT_PATH)).equals(stoppedHeartbeat), "agent ran during secret submission");
  await fill;
  await screenshot;
  await Bun.sleep(180);
  assert.ok((await peer.exportFile(HEARTBEAT_PATH)).length > stoppedHeartbeat.length, "agent stayed frozen after submission");
  assert.equal((await peer.request({ command: "page" }) as GuestPage).url, `${origin}/done`);
  assert.equal(peer.hasLeakedSecret, false);
}

type GuestProcess = ReturnType<typeof startGuest>;

function podmanCommand(args: string[]) {
  const command = Bun.spawnSync(["podman", ...args], { stdout: "pipe", stderr: "pipe" });
  assert.equal(command.exitCode, 0, command.stderr.toString());
  return command.stdout.toString().trim();
}

async function withGuest(fixturePort: number, verify: (peer: ChannelPeer, guest: GuestProcess) => Promise<void>) {
  const started = performance.now();
  const guest = startGuest();
  const peer = new ChannelPeer(guest.stdin, fixturePort, SECRET);
  const output = peer.readOutput(guest.stdout);
  void output.catch(() => {});
  try {
    await assertWithin(peer.ready.promise, "ready", 15_000);
    console.log(`ready_ms=${(performance.now() - started).toFixed(1)}`);
    await verify(peer, guest);
    await output;
  } finally {
    if (guest.exitCode === null) {
      Bun.spawnSync(["podman", "kill", NAME], { stdout: "ignore", stderr: "ignore" });
      await assertWithin(guest.exited, "guest cleanup");
    }
  }
}

async function shutDownGuest(peer: ChannelPeer, guest: GuestProcess) {
  assert.equal(await peer.request({ command: "shutdown" }), null);
  assert.equal(await assertWithin(guest.exited, "guest exit"), 0);
}

function assertProfileDirectory(profileDirectory: string, mode: string) {
  const permissions = podmanCommand(["unshare", "stat", "--format", "%u:%g:%a", "--", profileDirectory]);
  assert.equal(permissions, `1001:1001:${mode}`);
}

async function verifyPersistentCookie(fixturePort: number, origin: string, profileDirectory?: string) {
  if (profileDirectory) assertProfileDirectory(profileDirectory, "700");
  await withGuest(fixturePort, async (peer, guest) => {
    const page = await peer.request({ command: "open", url: `${origin}/cookie/read` }) as GuestPage;
    assert.equal(page.url, `${origin}/cookie/present`, "cookie missing after graceful shutdown");
    podmanCommand(["kill", NAME]);
    await assertWithin(guest.exited, "guest forced exit");
  });
  if (profileDirectory) {
    podmanCommand(["unshare", "chmod", "750", "--", profileDirectory]);
    assertProfileDirectory(profileDirectory, "750");
  }
  await withGuest(fixturePort, async (peer, guest) => {
    if (profileDirectory) assertProfileDirectory(profileDirectory, "700");
    const page = await peer.request({ command: "open", url: `${origin}/cookie/read` }) as GuestPage;
    assert.equal(page.url, `${origin}/cookie/present`, "Chromium did not recover its profile after a forced stop");
    await shutDownGuest(peer, guest);
  });
}

if (!PROVIDED_VOLUME) podmanCommand(["volume", "create", BROWSER_VOLUME]);
const fixture = startFixture();
try {
  const fixturePort = fixture.server.port!;
  const origin = `http://127.0.0.1:${fixturePort}`;
  await withGuest(fixturePort, async (peer, guest) => {
    await verifyDisplay(peer, origin, fixture.phrase);
    await verifyFilesAndCommands(peer);
    await verifyAgentWindow(peer);
    await verifyNavigation(peer, origin, fixture);
    await verifyWatch(peer, origin);
    await verifySecret(peer, origin, fixture);
    await peer.request({ command: "open", url: `${origin}/cookie/write` });
    await shutDownGuest(peer, guest);
  });
  const profileDirectory = PROVIDED_VOLUME
    ? undefined
    : podmanCommand(["volume", "inspect", "--format", "{{.Mountpoint}}", BROWSER_VOLUME]);
  await verifyPersistentCookie(fixturePort, origin, profileDirectory);
  console.log("Autopiloto smoke passed");
} finally {
  fixture.server.stop(true);
  if (!PROVIDED_VOLUME) podmanCommand(["volume", "rm", BROWSER_VOLUME]);
}
