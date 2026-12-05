/**
 * e7: networking sidecar for rooms (EasyTier).
 *
 * Flow: manifest from the instance -> download + sha256 -> unzip into
 * ~/.e7/runtime/easytier/<version>/ -> one-time capability (setcap on Linux)
 * -> spawn easytier-core with the room's join bundle -> status events to the
 * renderer -> route guard (room subnet only) -> kill on leave/quit.
 */
import { app, BrowserWindow, ipcMain } from "electron";
import { spawn, execFile, type ChildProcess } from "node:child_process";
import net from "node:net";
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import { homedir, platform as osPlatform, arch } from "node:os";
import { join as pathJoin } from "node:path";
import { BUILD_URL } from "./window";

type EasyTierJoin = {
  network_name: string;
  network_secret: string;
  ipv4?: string;
  hostname: string;
  peers: string[];
};
export type JoinBundle = { provider: string; easytier?: EasyTierJoin };
type ManifestEntry = { name: string; platform: string; version: string; url: string; sha256: string; kind: string };

export type SidecarStatus = {
  state: "idle" | "preparing" | "connecting" | "online" | "offline" | "error";
  room?: string;
  version?: string;
  detail?: string;
  virtualIp?: string;
};

const runtimeRoot = () => pathJoin(homedir(), ".e7", "runtime");
const state: { version?: string; core?: string; cli?: string; proc?: ChildProcess; room?: string; log: string[] } = { log: [] };
let status: SidecarStatus = { state: "idle" };
let guardTimer: NodeJS.Timeout | undefined;

function platformKey() {
  const p = osPlatform();
  const a = arch();
  if (p === "linux") return a === "arm64" ? "linux-aarch64" : "linux-x86_64";
  if (p === "win32") return "win32-x86_64";
  if (p === "darwin") return a === "arm64" ? "darwin-arm64" : "darwin-x86_64";
  return `${p}-${a}`;
}

function push(next: SidecarStatus) {
  status = next;
  for (const win of BrowserWindow.getAllWindows()) win.webContents.send("rooms:status", status);
}

function log(line: string) {
  state.log.push(`${new Date().toISOString()} ${line}`);
  if (state.log.length > 200) state.log.shift();
}

async function fetchManifest(): Promise<ManifestEntry[]> {
  const base = BUILD_URL.origin + "/api";
  const res = await fetch(`${base}/e7/runtime/manifest?platform=${platformKey()}`);
  if (!res.ok) throw new Error(`manifest ${res.status}`);
  return (await res.json()) as ManifestEntry[];
}

async function findFile(dir: string, names: string[]): Promise<string | undefined> {
  const stack = [dir];
  while (stack.length) {
    const cur = stack.pop()!;
    let entries;
    try {
      entries = await fs.readdir(cur, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      const p = pathJoin(cur, e.name);
      if (e.isDirectory()) stack.push(p);
      else if (names.includes(e.name)) return p;
    }
  }
  return undefined;
}

function run(cmd: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, (err, _out, errOut) => (err ? reject(new Error(`${cmd}: ${errOut || err.message}`)) : resolve()));
  });
}

async function unzip(zipPath: string, dest: string) {
  await fs.mkdir(dest, { recursive: true });
  if (osPlatform() === "win32") {
    await run("powershell", ["-NoProfile", "-Command", `Expand-Archive -Force -Path '${zipPath}' -DestinationPath '${dest}'`]);
  } else if (osPlatform() === "darwin") {
    await run("ditto", ["-x", "-k", zipPath, dest]);
  } else {
    await run("unzip", ["-oq", zipPath, "-d", dest]);
  }
}

async function hasCapability(core: string) {
  try {
    const out = await new Promise<string>((resolve, reject) =>
      execFile("getcap", [core], (err, stdout) => (err ? reject(err) : resolve(stdout))),
    );
    return out.includes("cap_net_admin");
  } catch {
    return false;
  }
}

async function grantCapability(core: string) {
  // One-time per runtime version: pkexec (polkit) with sudo as fallback.
  const args = ["setcap", "cap_net_admin,cap_net_raw+eip", core];
  try {
    await run("pkexec", args);
    return;
  } catch (e1) {
    try {
      await run("sudo", args);
    } catch {
      throw new Error(`无法给 easytier-core 提权（pkexec / sudo 都失败）。请手动执行一次：sudo setcap cap_net_admin,cap_net_raw+eip ${core}（${String(e1)}）`);
    }
  }
}

/** Make sure the EasyTier runtime for this platform is downloaded, verified and usable. */
async function ensureRuntime() {
  if (state.core) return state;
  push({ state: "preparing", detail: "获取运行时清单" });
  const entries = await fetchManifest();
  const entry = entries.find((e) => e.name === "easytier");
  if (!entry) throw new Error("实例还没有登记 easytier 运行时（管理员需 /runtime set easytier …）");
  const exeName = osPlatform() === "win32" ? "easytier-core.exe" : "easytier-core";
  const dir = pathJoin(runtimeRoot(), "easytier", entry.version);
  let core = await findFile(dir, [exeName]);
  if (!core) {
    push({ state: "preparing", detail: `下载 EasyTier ${entry.version}（${entry.url.split("/")[2]}）` });
    const res = await fetch(entry.url, { signal: AbortSignal.timeout(180_000) }).catch((e) => {
      throw new Error(`下载失败：无法连接 ${entry.url.split("/")[2]}（${String(e).slice(0, 80)}）`);
    });
    if (!res.ok) throw new Error(`下载失败 HTTP ${res.status}`);
    const bytes = Buffer.from(await res.arrayBuffer());
    const hash = createHash("sha256").update(bytes).digest("hex");
    if (hash !== entry.sha256.toLowerCase()) {
      throw new Error(`sha256 校验失败（期望 ${entry.sha256.slice(0, 12)}…，实际 ${hash.slice(0, 12)}…）`);
    }
    await fs.mkdir(runtimeRoot(), { recursive: true });
    const tmp = pathJoin(runtimeRoot(), `easytier-${entry.version}.zip`);
    await fs.writeFile(tmp, bytes);
    push({ state: "preparing", detail: "解压" });
    await unzip(tmp, dir);
    await fs.rm(tmp, { force: true });
    core = await findFile(dir, [exeName]);
  }
  if (!core) throw new Error("压缩包里没有 easytier-core");
  if (osPlatform() !== "win32") await fs.chmod(core, 0o755);
  // E7_SKIP_CAP=1 is for sandboxes/tests only (no TUN there anyway).
  if (osPlatform() === "linux" && !process.env.E7_SKIP_CAP && !(await hasCapability(core))) {
    push({ state: "preparing", detail: "申请 TUN 权限（每个版本一次，会弹出认证）" });
    await grantCapability(core);
  }
  state.version = entry.version;
  state.core = core;
  state.cli = await findFile(dir, [osPlatform() === "win32" ? "easytier-cli.exe" : "easytier-cli"]);
  return state;
}

/** Is the virtual IP assigned on an interface? (Linux: ip addr; Windows: ipconfig) */
async function addressAssigned(ip: string): Promise<boolean> {
  const exec = (cmd: string, args: string[]) =>
    new Promise<string>((resolve, reject) =>
      execFile(cmd, args, (err, stdout) => (err ? reject(err) : resolve(stdout))),
    );
  try {
    const out =
      osPlatform() === "win32"
        ? await exec("ipconfig", [])
        : await exec("ip", ["-4", "-o", "addr", "show"]);
    return out.split("\n").some((l) => l.includes(`${ip}/`) && !l.includes("127.0.0.1"));
  } catch {
    return false;
  }
}

/** Linux: find the interface that owns our virtual IP; if routes outside the room's /24 go through it, kill the tunnel. */
async function routeGuard(room: string, ipv4: string | undefined) {
  if (osPlatform() !== "linux" || !ipv4) return;
  const ip = ipv4.split("/")[0];
  const prefix = ip.split(".").slice(0, 3).join(".") + ".";
  const exec = (args: string[]) =>
    new Promise<string>((resolve, reject) =>
      execFile("ip", args, (err, stdout) => (err ? reject(err) : resolve(stdout))),
    );
  try {
    // "5: tun3: <LOOPBACK,UP> ... inet 10.127.4.2/24 brd ... scope global tun3"
    const addr = await exec(["-4", "-o", "addr", "show"]);
    const line = addr.split("\n").find((l) => l.includes(` ${ip}/`) && l.includes("scope global"));
    if (!line) return; // tunnel not up yet
    const dev = line.split(":")[1].trim().split(/\s+/)[0];
    const routes = await exec(["route", "show", "dev", dev]);
    const bad = routes
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith(prefix) && !l.startsWith("fe80::") && !l.startsWith("blackhole"));
    if (bad.length && state.proc) {
      log(`route guard: routes outside ${prefix}0/24 via ${dev}: ` + bad.join(" | "));
      state.proc.kill("SIGKILL");
      push({ state: "error", room, detail: `检测到房间网段之外的路由（${dev}），已断开组网` });
    }
  } catch {
    // iproute2 missing or permission: skip
  }
}

async function tail(file: string, lines = 3): Promise<string> {
  try {
    const text = await fs.readFile(file, "utf8");
    return text.trim().split("\n").slice(-lines).join(" | ").slice(-300);
  } catch {
    return "";
  }
}

/** Windows: easytier-core needs an elevated process for the wintun adapter. Launch it through an
 *  elevated PowerShell wrapper (UAC prompt once per join) that redirects output to a log file and
 *  stops the core when a stop-file appears (so leave() works without elevation). */
async function spawnElevatedWindows(room: string, core: string, args: string[], roomLog: string) {
  const stopFile = roomLog + ".stop";
  const doneFile = roomLog + ".done";
  await fs.rm(stopFile, { force: true });
  await fs.rm(doneFile, { force: true });
  const q = (v: string) => v.replace(/'/g, "''");
  const script = [
    `$ErrorActionPreference = 'Continue'`,
    `$p = Start-Process -FilePath '${q(core)}' -ArgumentList @(${args.map((a) => `'${q(a)}'`).join(",")}) -PassThru -WindowStyle Hidden -RedirectStandardOutput '${q(roomLog)}' -RedirectStandardError '${q(roomLog)}.err'`,
    `while (-not (Test-Path '${q(stopFile)}') -and -not $p.HasExited) { Start-Sleep -Milliseconds 500 }`,
    `if (-not $p.HasExited) { $p.Kill(); $p.WaitForExit() }`,
    `Set-Content -Path '${q(doneFile)}' -Value $p.ExitCode`,
  ].join("; ");
  const scriptFile = pathJoin(runtimeRoot(), `easytier-room-${room}.ps1`);
  await fs.writeFile(scriptFile, "\uFEFF" + script, "utf8");
  const psArgs = ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", scriptFile];
  const launcher = spawn(
    "powershell",
    ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", `Start-Process powershell -Verb RunAs -WindowStyle Hidden -ArgumentList @(${psArgs.map((a) => `'${q(a)}'`).join(",")})`],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  let launchErr = "";
  launcher.stderr?.on("data", (d) => (launchErr += d.toString()));
  const launched = await new Promise<boolean>((resolve) => {
    launcher.on("exit", (code) => resolve(code === 0 && !/error|denied|cancel/i.test(launchErr)));
    launcher.on("error", () => resolve(false));
  });
  if (!launched) {
    throw new Error(`无法以管理员身份启动 easytier-core（UAC 被取消或被拒绝）${launchErr ? "：" + launchErr.trim().slice(0, 160) : ""}`);
  }
  // Wait for the wrapper to report the core's exit (or for us to go online first).
  void (async () => {
    for (let i = 0; i < 7200; i++) {
      await new Promise((r) => setTimeout(r, 500));
      if (state.room !== room) return;
      const done = await fs.readFile(doneFile, "utf8").then((t) => t.trim()).catch(() => undefined);
      if (done !== undefined) {
        const tailOut = (await tail(roomLog, 2)) + " " + (await tail(roomLog + ".err", 2));
        if (status.state !== "error") {
          push({ state: "offline", room, version: state.version, detail: `easytier-core 已退出（code ${done}）${tailOut ? "：" + tailOut : ""}` });
        }
        return;
      }
    }
  })();
}

export async function join(bundle: JoinBundle) {
  await leave();
  if (bundle.provider !== "easytier" || !bundle.easytier) throw new Error(`暂不支持的组网后端：${bundle.provider}`);
  const et = bundle.easytier;
  const room = et.network_name.replace(/^e7-room-/, "");
  push({ state: "preparing", room, detail: "准备运行时" });
  await ensureRuntime();
  const args = ["--network-name", et.network_name, "--network-secret", et.network_secret, "--hostname", et.hostname];
  if (et.ipv4) args.push("--ipv4", et.ipv4);
  for (const p of et.peers ?? []) args.push("--peers", p);
  const virtualIp = et.ipv4?.split("/")[0];
  log("spawn " + state.core + " " + args.map((a) => (a === et.network_secret ? "***" : a)).join(" "));
  if (osPlatform() === "win32") {
    state.room = room;
    const roomLog = pathJoin(runtimeRoot(), `easytier-${room}.log`);
    push({ state: "connecting", room, version: state.version, virtualIp, detail: "以管理员身份启动（请确认 UAC 提示）" });
    try {
      await spawnElevatedWindows(room, state.core!, args, roomLog);
    } catch (e) {
      state.room = undefined;
      push({ state: "error", room, detail: String(e).slice(0, 300) });
      return getStatus();
    }
    push({ state: "connecting", room, version: state.version, virtualIp });
    const self = room;
    const online = async () => {
      for (let i = 0; i < 15; i++) {
        await new Promise((res) => setTimeout(res, 3000));
        if (state.room !== self || status.state === "offline" || status.state === "error") return;
        if (await addressAssigned(virtualIp!)) {
          push({ state: "online", room: self, version: state.version, virtualIp });
          return;
        }
      }
      if (state.room === self && status.state !== "offline" && status.state !== "error") {
        const tailOut = (await tail(roomLog, 2)) + " " + (await tail(roomLog + ".err", 2));
        push({ state: "error", room: self, version: state.version, virtualIp, detail: `45 秒内虚拟网卡没有拿到 ${virtualIp}${tailOut ? "：" + tailOut : ""}` });
      }
    };
    void online();
    return getStatus();
  }
  const proc = spawn(state.core!, args, { stdio: ["ignore", "pipe", "pipe"] });
  state.proc = proc;
  state.room = room;
  proc.stdout?.on("data", (d) => log(d.toString().trimEnd()));
  proc.stderr?.on("data", (d) => log(d.toString().trimEnd()));
  let stderrTail = "";
  proc.stderr?.on("data", (d) => (stderrTail = (stderrTail + d.toString()).slice(-600)));
  proc.on("exit", (code, signal) => {
    log(`exit code=${code} signal=${signal}`);
    if (state.proc === proc) {
      state.proc = undefined;
      if (status.state !== "error") {
        push({ state: "offline", room, version: state.version, virtualIp, detail: `easytier-core 已退出（code ${code}）${stderrTail.trim() ? "：" + stderrTail.trim().split("\n").slice(-2).join(" | ").slice(-240) : ""}` });
      }
    }
  });
  push({ state: "connecting", room, version: state.version, virtualIp });
  const self = proc;
  const online = async () => {
    for (let i = 0; i < 15; i++) {
      await new Promise((res) => setTimeout(res, 3000));
      if (state.proc !== self) return;
      if (await addressAssigned(virtualIp!)) {
        push({ state: "online", room, version: state.version, virtualIp });
        void routeGuard(room, et.ipv4);
        return;
      }
    }
    if (state.proc === self) {
      const tailOut = (await tail(roomLogPath(room), 2));
      push({ state: "error", room, version: state.version, virtualIp, detail: `45 秒内虚拟网卡没有拿到 ${virtualIp}${tailOut ? "：" + tailOut : ""}` });
    }
  };
  void online();
  if (guardTimer) clearInterval(guardTimer);
  guardTimer = setInterval(() => void routeGuard(room, et.ipv4), 30_000);
  guardTimer.unref();
  return getStatus();
}

function roomLogPath(room: string) {
  return pathJoin(runtimeRoot(), `easytier-${room}.log`);
}

export async function leave() {
  if (guardTimer) {
    clearInterval(guardTimer);
    guardTimer = undefined;
  }
  if (osPlatform() === "win32" && state.room) {
    const stopFile = roomLogPath(state.room) + ".stop";
    await fs.writeFile(stopFile, "stop").catch(() => {});
  }
  if (state.proc) {
    const proc = state.proc;
    state.proc = undefined;
    await new Promise<void>((resolve) => {
      proc.once("exit", () => resolve());
      proc.kill("SIGTERM");
      setTimeout(() => {
        try { proc.kill("SIGKILL"); } catch { /* gone */ }
        resolve();
      }, 3000).unref();
    });
  }
  const room = state.room;
  state.room = undefined;
  push({ state: "idle", room });
}

export function getStatus() {
  return { ...status, log: state.log.slice(-40) };
}

export async function ensureRuntimeInfo() {
  await ensureRuntime();
  return { version: state.version, core: state.core };
}

/** Is something listening on localhost:<port>? (TCP connect to 127.0.0.1, no external tools needed.) */
export function portListening(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host: "127.0.0.1", port });
    const done = (ok: boolean) => {
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(400);
    socket.once("connect", () => done(true));
    socket.once("timeout", () => done(false));
    socket.once("error", () => done(false));
  });
}

/** Ports that expose the machine to mesh peers; reported to the confirm dialog. */
export type PortCheck = { ssh: boolean; rdp: boolean };

export async function checkExposedPorts(): Promise<PortCheck> {
  const [ssh, rdp] = await Promise.all([portListening(22), portListening(3389)]);
  return { ssh, rdp };
}

export function initRooms() {
  ipcMain.handle("rooms:portCheck", () => checkExposedPorts());
  ipcMain.handle("rooms:join", (_e, bundle: JoinBundle) => join(bundle).then(() => getStatus()));
  ipcMain.handle("rooms:leave", () => leave().then(() => getStatus()));
  ipcMain.handle("rooms:status", () => getStatus());
  ipcMain.handle("rooms:ensure", () =>
    ensureRuntimeInfo()
      .then((r) => ({ ok: true, ...r }))
      .catch((e) => ({ ok: false, error: String(e).slice(0, 300) })));
  app.on("before-quit", () => void leave());
}