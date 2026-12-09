/**
 * e7: networking sidecar for rooms (EasyTier, Tailscale / Headscale).
 *
 * EasyTier flow: manifest from the instance -> download + sha256 -> unzip into
 * ~/.e7/runtime/easytier/<version>/ -> one-time capability (setcap on Linux)
 * -> spawn easytier-core with the room's join bundle -> status events to the
 * renderer -> route guard (room subnet only) -> kill on leave/quit.
 *
 * Tailscale flow (provider "headscale" / "tailscale", control plane = our own Headscale):
 * manifest entry "tailscale" -> by kind: tgz (bundled tailscaled + cli, setcap), msi
 * (Windows installer, UAC) or system (detect only) -> `tailscale up --login-server
 * --authkey --hostname --accept-routes=false --accept-dns=false` -> status from
 * `tailscale status --json` -> route guard (100.64.0.0/10 only) -> down / logout
 * (only when we performed the login) + kill our tailscaled on leave/quit.
 */
import { app, BrowserWindow, ipcMain } from "electron";
import { type ChildProcess, execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import net from "node:net";
import { arch, homedir, platform as osPlatform } from "node:os";
import { join as pathJoin } from "node:path";
import { BUILD_URL } from "./window";

type EasyTierJoin = {
  network_name: string;
  network_secret: string;
  ipv4?: string;
  hostname: string;
  peers: string[];
};

/** What the api hands out for a Headscale room (PUT /channels/:id/mesh/bundle). */
export type TailscaleJoin = {
  login_server: string;
  auth_key: string;
  hostname: string;
};

export type JoinBundle = {
  provider: string;
  /** easytier | headscale (the api's name; "tailscale" is accepted too) */
  easytier?: EasyTierJoin;
  headscale?: TailscaleJoin;
  tailscale?: TailscaleJoin;
  expires_at?: string;
};

type ManifestEntry = {
  name: string;
  platform: string;
  version: string;
  url: string;
  sha256: string;
  kind: string;
  size?: number;
  min_version?: string;
};

/** A peer as seen by the sidecar (Tailscale: from `tailscale status --json`). */
export type SidecarPeer = {
  user: string;
  via: "direct" | "relay";
  rtt_ms?: number;
};

export type SidecarStatus = {
  state: "idle" | "preparing" | "connecting" | "online" | "offline" | "error";
  room?: string;
  version?: string;
  detail?: string;
  virtualIp?: string;
  /** easytier | tailscale — which runtime owns the session
   */
  provider?: "easytier" | "tailscale";
  peers?: SidecarPeer[];
};

export type TailscaleInfo = {
  ok: boolean;
  version?: string;
  cli?: string;
  error?: string;
};

const runtimeRoot = () => pathJoin(homedir(), ".e7", "runtime");
const state: {
  version?: string;
  core?: string;
  cli?: string;
  proc?: ChildProcess;
  room?: string;
  log: string[];
} = { log: [] };
let status: SidecarStatus = { state: "idle" };
let guardTimer: NodeJS.Timeout | undefined;

// ---- Tailscale runtime --------------------------------------------------------
type TailscaleRuntime = {
  version: string;
  cli: string;
  /** Only set when WE run tailscaled (bundled tgz); system installs use the vendor service. */
  daemon?: string;
  bundled: boolean;
  /** Unix socket of our tailscaled; empty = the system default. */
  socket: string;
  proc?: ChildProcess;
  wasLoggedIn?: boolean;
  room?: string;
  timer?: NodeJS.Timeout;
  log: string[];
};
const ts: { rt?: TailscaleRuntime; log: string[] } = { log: [] };
const tsStateDir = () => pathJoin(runtimeRoot(), "tailscale", "state");
/** Headscale prefixes (100.64.0.0/10, fd7a:115c:a1e0::/48): the only destinations allowed on the tunnel. */
const CGNAT_BASE = ipv4ToInt("100.64.0.0");
const CGNAT_MASK = prefixToMask(10);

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
  for (const win of BrowserWindow.getAllWindows())
    win.webContents.send("rooms:status", status);
}

function log(line: string) {
  const entry = `${new Date().toISOString()} ${line}`;
  state.log.push(entry);
  if (state.log.length > 200) state.log.shift();
  ts.log.push(entry);
  if (ts.log.length > 200) ts.log.shift();
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function fetchManifest(): Promise<ManifestEntry[]> {
  const base = BUILD_URL.origin + "/api";
  const res = await fetch(
    `${base}/e7/runtime/manifest?platform=${platformKey()}`,
  );
  if (!res.ok) throw new Error(`manifest ${res.status}`);
  return (await res.json()) as ManifestEntry[];
}

async function findFile(
  dir: string,
  names: string[],
): Promise<string | undefined> {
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

function run(cmd: string, args: string[], timeoutMs?: number): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: timeoutMs }, (err, _out, errOut) =>
      err ? reject(new Error(`${cmd}: ${errOut || err.message}`)) : resolve(),
    );
  });
}

/** Run and return stdout; undefined when the command fails (used for probes). */
function capture(
  cmd: string,
  args: string[],
  timeoutMs = 10_000,
): Promise<string | undefined> {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: timeoutMs }, (err, stdout) =>
      resolve(err ? undefined : String(stdout)),
    );
  });
}

async function unzip(zipPath: string, dest: string) {
  await fs.mkdir(dest, { recursive: true });
  if (osPlatform() === "win32") {
    await run("powershell", [
      "-NoProfile",
      "-Command",
      `Expand-Archive -Force -Path '${zipPath}' -DestinationPath '${dest}'`,
    ]);
  } else if (osPlatform() === "darwin") {
    await run("ditto", ["-x", "-k", zipPath, dest]);
  } else {
    await run("unzip", ["-oq", zipPath, "-d", dest]);
  }
}

/** Extract by extension: .tgz / .tar.gz via tar (macOS: ditto handles tar.gz too), .zip via unzip. */
async function extract(file: string, dest: string) {
  if (/\.t(ar\.)?gz$/i.test(file)) {
    await fs.mkdir(dest, { recursive: true });
    if (osPlatform() === "darwin") await run("ditto", ["-x", "-k", file, dest]);
    else await run("tar", ["-xzf", file, "-C", dest]);
  } else {
    await unzip(file, dest);
  }
}

/** Download a manifest entry, verify sha256, return the local file path. */
async function downloadVerified(
  entry: ManifestEntry,
  label: string,
  file: string,
): Promise<string> {
  const host = entry.url.split("/")[2];
  push({ state: "preparing", detail: `下载 ${label}（${host}）` });
  const res = await fetch(entry.url, {
    signal: AbortSignal.timeout(600_000),
  }).catch((e) => {
    throw new Error(`下载失败：无法连接 ${host}（${String(e).slice(0, 80)}）`);
  });
  if (!res.ok) throw new Error(`下载失败 HTTP ${res.status}`);
  const bytes = Buffer.from(await res.arrayBuffer());
  const hash = createHash("sha256").update(bytes).digest("hex");
  if (hash !== entry.sha256.toLowerCase()) {
    throw new Error(
      `sha256 校验失败（期望 ${entry.sha256.slice(0, 12)}…，实际 ${hash.slice(0, 12)}…）`,
    );
  }
  await fs.mkdir(runtimeRoot(), { recursive: true });
  const path = pathJoin(runtimeRoot(), file);
  await fs.writeFile(path, bytes);
  return path;
}

async function hasCapability(bin: string) {
  try {
    const out = await new Promise<string>((resolve, reject) =>
      execFile("getcap", [bin], (err, stdout) =>
        err ? reject(err) : resolve(stdout),
      ),
    );
    return out.includes("cap_net_admin");
  } catch {
    return false;
  }
}

async function grantCapability(bin: string, what: string) {
  // One-time per runtime version: pkexec (polkit) with sudo as fallback.
  const args = ["setcap", "cap_net_admin,cap_net_raw+eip", bin];
  try {
    await run("pkexec", args);
    return;
  } catch (e1) {
    try {
      await run("sudo", args);
    } catch {
      throw new Error(
        `无法给 ${what} 提权（pkexec / sudo 都失败）。请手动执行一次：sudo setcap cap_net_admin,cap_net_raw+eip ${bin}（${String(e1)}）`,
      );
    }
  }
}

/** Make sure the EasyTier runtime for this platform is downloaded, verified and usable. */
async function ensureRuntime() {
  if (state.core) return state;
  push({ state: "preparing", detail: "获取运行时清单" });
  const entries = await fetchManifest();
  const entry = entries.find((e) => e.name === "easytier");
  if (!entry)
    throw new Error(
      "实例还没有登记 easytier 运行时（管理员需 /runtime set easytier …）",
    );
  const exeName =
    osPlatform() === "win32" ? "easytier-core.exe" : "easytier-core";
  const dir = pathJoin(runtimeRoot(), "easytier", entry.version);
  let core = await findFile(dir, [exeName]);
  if (!core) {
    const tmp = await downloadVerified(
      entry,
      `EasyTier ${entry.version}`,
      `easytier-${entry.version}.zip`,
    );
    push({ state: "preparing", detail: "解压" });
    await unzip(tmp, dir);
    await fs.rm(tmp, { force: true });
    core = await findFile(dir, [exeName]);
  }
  if (!core) throw new Error("压缩包里没有 easytier-core");
  if (osPlatform() !== "win32") await fs.chmod(core, 0o755);
  // E7_SKIP_CAP=1 is for sandboxes/tests only (no TUN there anyway).
  if (
    osPlatform() === "linux" &&
    !process.env.E7_SKIP_CAP &&
    !(await hasCapability(core))
  ) {
    push({
      state: "preparing",
      detail: "申请 TUN 权限（每个版本一次，会弹出认证）",
    });
    await grantCapability(core, "easytier-core");
  }
  state.version = entry.version;
  state.core = core;
  state.cli = await findFile(dir, [
    osPlatform() === "win32" ? "easytier-cli.exe" : "easytier-cli",
  ]);
  return state;
}

// ---- Tailscale: runtime discovery ---------------------------------------------

const exe = (name: string) => (osPlatform() === "win32" ? name + ".exe" : name);

function systemTailscaleCandidates(): string[] {
  const names = ["tailscale.exe", "tailscale"];
  const fixed =
    osPlatform() === "win32"
      ? [
          pathJoin(
            process.env.ProgramFiles ?? "C:\\Program Files",
            "Tailscale",
            "tailscale.exe",
          ),
        ]
      : osPlatform() === "darwin"
        ? [
            "/Applications/Tailscale.app/Contents/MacOS/Tailscale",
            "/opt/homebrew/bin/tailscale",
            "/usr/local/bin/tailscale",
          ]
        : [
            "/usr/bin/tailscale",
            "/usr/local/bin/tailscale",
            "/snap/bin/tailscale",
          ];
  return [...fixed, ...names];
}

/** First usable tailscale CLI: known install paths, then PATH. */
async function findTailscaleCli(): Promise<string | undefined> {
  for (const candidate of systemTailscaleCandidates()) {
    if (candidate.includes("/") || candidate.includes("\\")) {
      if (
        await fs.stat(candidate).then(
          (s) => s.isFile(),
          () => false,
        )
      )
        return candidate;
    } else if (
      await capture(osPlatform() === "win32" ? "where" : "which", [candidate])
    ) {
      return candidate;
    }
  }
  return undefined;
}

function missingTailscaleHint() {
  const p = osPlatform();
  const how =
    p === "win32"
      ? "Windows：请安装 Tailscale（https://pkgs.tailscale.com/stable/），或让管理员 /runtime set tailscale --platform win32-x86_64 --kind msi"
      : p === "darwin"
        ? "macOS：请安装 Tailscale.app 并在应用里「Install CLI」"
        : "Linux：安装发行版的 tailscale 包并启动守护进程（sudo systemctl enable --now tailscaled），或让管理员 /runtime set tailscale --platform linux-x86_64 --kind tgz";
  return `没有检测到 Tailscale 客户端。${how}`;
}

/** "1.106.4" / "1.106.4-t882…" -> [1, 106, 4]; undefined when the CLI does not answer. */
async function tailscaleVersion(cli: string): Promise<string | undefined> {
  const out = await capture(cli, ["version"]);
  const first = out?.split("\n")[0]?.trim() ?? "";
  return /^\d+\.\d+\.\d+/.test(first) ? first.split(/[-\s]/)[0] : undefined;
}

function versionAtLeast(actual: string, min: string) {
  const a = actual.split(".").map((n) => parseInt(n, 10) || 0);
  const m = min.split(".").map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(a.length, m.length); i++) {
    if ((a[i] ?? 0) !== (m[i] ?? 0)) return (a[i] ?? 0) > (m[i] ?? 0);
  }
  return true;
}

/** Only detect (never install): for settings pages and the "system" runtime kind. */
export async function detectTailscale(): Promise<TailscaleInfo> {
  const cli = await findTailscaleCli();
  if (!cli) return { ok: false, error: missingTailscaleHint() };
  const version = await tailscaleVersion(cli);
  const st = await tsStatus({ cli, socket: "" } as TailscaleRuntime);
  return st?.BackendState
    ? { ok: true, version, cli }
    : {
        ok: false,
        version,
        cli,
        error:
          "tailscale 命令存在，但连不上 tailscaled 守护进程（Linux：sudo systemctl enable --now tailscaled；Windows/macOS：打开 Tailscale 应用）",
      };
}

/** Windows: silent install of the official MSI (one UAC prompt). */
async function installMsi(msi: string) {
  const q = (v: string) => v.replace(/'/g, "''");
  const script = `Start-Process msiexec -Verb RunAs -Wait -WindowStyle Hidden -ArgumentList '/i','${q(msi)}','/qn','/norestart'`;
  await new Promise<void>((resolve, reject) => {
    const ps = spawn(
      "powershell",
      ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", script],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    let err = "";
    ps.stderr?.on("data", (d) => (err += d.toString()));
    ps.on("exit", (code) =>
      code === 0
        ? resolve()
        : reject(
            new Error(
              `msiexec 失败（UAC 被取消或安装出错）${err.trim() ? "：" + err.trim().slice(0, 160) : ""}`,
            ),
          ),
    );
    ps.on("error", (e) => reject(e));
  });
}

/** Start our own tailscaled (bundled tgz) with a private state dir + socket. */
async function startTailscaled(rt: TailscaleRuntime) {
  await fs.mkdir(tsStateDir(), { recursive: true });
  const args = [
    `--statedir=${tsStateDir()}`,
    `--socket=${rt.socket}`,
    // A system tailscaled (distro package) already owns the default "tailscale0" name and
    // CreateTUN("tailscale0") then fails; use our own interface name.
    "--tun=e7mesh0",
    // No --netfilter-mode here: tailscaled 1.106+ dropped that flag (it prints its usage and
    // exits, which is what "tailscaled 启动失败" showed). The mode is an `up` preference now,
    // passed in joinTailscale for our bundled daemon only.
    "--port",
    "0",
  ];
  log("spawn " + rt.daemon + " " + args.join(" "));
  const proc = spawn(rt.daemon!, args, { stdio: ["ignore", "pipe", "pipe"] });
  rt.proc = proc;
  rt.log = [];
  let stderrTail = "";
  proc.stdout?.on("data", (d) => {
    const text = d.toString().trimEnd();
    rt.log.push(text);
    if (rt.log.length > 200) rt.log.shift();
    log("tailscaled: " + text);
  });
  proc.stderr?.on("data", (d) => {
    const text = d.toString().trimEnd();
    stderrTail = (stderrTail + text).slice(-600);
    rt.log.push(text);
    if (rt.log.length > 200) rt.log.shift();
    log("tailscaled: " + text);
  });
  proc.on("exit", (code, signal) => {
    log(`tailscaled exit code=${code} signal=${signal}`);
    if (ts.rt === rt) {
      ts.rt = undefined;
      if (rt.timer) clearInterval(rt.timer);
      if (status.state === "online" || status.state === "connecting") {
        push({
          state: "offline",
          room: rt.room,
          version: rt.version,
          provider: "tailscale",
          detail: `tailscaled 已退出（code ${code}）`,
        });
      }
    }
  });
  // Wait for the socket to answer (up to 10s).
  for (let i = 0; i < 20; i++) {
    await sleep(500);
    if (proc.exitCode !== null) break;
    if (await tsStatus(rt)) return;
  }
  if (ts.rt !== rt && proc.exitCode !== null) {
    throw new Error(
      `tailscaled 启动失败：${stderrTail.trim().split("\n").slice(-2).join(" | ").slice(-240)}`,
    );
  }
}

async function ensureTailscaleRuntime(): Promise<TailscaleRuntime> {
  if (ts.rt?.cli) return ts.rt;
  push({ state: "preparing", detail: "获取 Tailscale 运行时" });
  const entries = await fetchManifest();
  const entry = entries.find((e) => e.name === "tailscale");
  if (!entry)
    throw new Error(
      "实例还没有登记 tailscale 运行时（管理员需 /runtime set tailscale …）",
    );
  const kind = entry.kind || "system";
  const dir = pathJoin(runtimeRoot(), "tailscale", entry.version);
  let rt: TailscaleRuntime = {
    version: entry.version,
    cli: "",
    socket: "",
    bundled: false,
    log: [],
  };
  if (
    (kind === "tgz" || kind === "zip" || kind === "tar.gz") &&
    osPlatform() !== "win32"
  ) {
    let cli = await findFile(dir, [exe("tailscale")]);
    if (!cli) {
      const file = await downloadVerified(
        entry,
        `Tailscale ${entry.version}`,
        `tailscale-${entry.version}.${kind === "zip" ? "zip" : "tgz"}`,
      );
      push({ state: "preparing", detail: "解压" });
      await extract(file, dir);
      await fs.rm(file, { force: true });
      cli = await findFile(dir, [exe("tailscale")]);
    }
    const daemon = await findFile(dir, [exe("tailscaled")]);
    if (!cli || !daemon) throw new Error("压缩包里没有 tailscale / tailscaled");
    if (osPlatform() !== "win32") {
      await fs.chmod(cli, 0o755);
      await fs.chmod(daemon, 0o755);
    }
    if (
      osPlatform() === "linux" &&
      !process.env.E7_SKIP_CAP &&
      !(await hasCapability(daemon))
    ) {
      push({
        state: "preparing",
        detail: "申请 TUN 权限（每个版本一次，会弹出认证）",
      });
      await grantCapability(daemon, "tailscaled");
    }
    rt = {
      ...rt,
      cli,
      daemon,
      bundled: true,
      socket: pathJoin(tsStateDir(), "tailscaled.sock"),
    };
    await startTailscaled(rt);
  } else if (kind === "msi" && osPlatform() === "win32") {
    let cli = await findTailscaleCli();
    if (!cli) {
      const file = await downloadVerified(
        entry,
        `Tailscale ${entry.version}`,
        `tailscale-setup-${entry.version}.msi`,
      );
      push({ state: "preparing", detail: "安装 Tailscale（请确认 UAC 提示）" });
      await installMsi(file);
      for (let i = 0; i < 60 && !cli; i++) {
        await sleep(2000);
        cli = await findTailscaleCli();
      }
      if (!cli) throw new Error("Tailscale 安装后没有找到 tailscale.exe");
    }
    rt = { ...rt, cli, bundled: false };
  } else {
    // system: only detect, never install (Linux distro package / macOS app / preinstalled Windows)
    const cli = await findTailscaleCli();
    if (!cli) throw new Error(missingTailscaleHint());
    rt = { ...rt, cli, bundled: false };
  }
  const actual = await tailscaleVersion(rt.cli);
  if (
    entry.min_version &&
    actual &&
    !versionAtLeast(actual, entry.min_version)
  ) {
    throw new Error(
      `Tailscale 版本过低：${actual} < 最低 ${entry.min_version}，请先升级 Tailscale`,
    );
  }
  rt.version = actual ?? entry.version;
  ts.rt = rt;
  return rt;
}

function tsArgs(rt: TailscaleRuntime, args: string[]) {
  return rt.socket ? ["--socket", rt.socket, ...args] : args;
}

type TsStatusJson = {
  BackendState?: string;
  Self?: { ID?: string; HostName?: string; TailscaleIPs?: string[] };
  Peer?: Record<
    string,
    {
      HostName?: string;
      DNSName?: string;
      Online?: boolean;
      CurAddr?: string;
      Relay?: string;
    }
  >;
};

/** `tailscale status --json`, or undefined when the daemon is not reachable. */
function tsStatus(rt: TailscaleRuntime): Promise<TsStatusJson | undefined> {
  return capture(rt.cli, tsArgs(rt, ["status", "--json"]), 8000).then((out) => {
    if (!out) return undefined;
    try {
      return JSON.parse(out) as TsStatusJson;
    } catch {
      return undefined;
    }
  });
}

function peersOf(s: TsStatusJson): SidecarPeer[] {
  return Object.values(s.Peer ?? {}).map((p) => ({
    user: p.HostName || p.DNSName || "",
    via: p.CurAddr ? "direct" : "relay",
  }));
}

// ---- Address / route helpers ---------------------------------------------------

function ipv4ToInt(ip: string): number {
  const parts = ip.split(".").map((n) => parseInt(n, 10));
  if (
    parts.length !== 4 ||
    parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)
  )
    return Number.NaN;
  return (
    ((parts[0] << 24) >>> 0) + (parts[1] << 16) + (parts[2] << 8) + parts[3]
  );
}

function prefixToMask(prefix: number): number {
  return prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
}

/** Is a route destination ("100.64.0.0/10", "100.64.0.5", "default") inside the CGNAT range? */
export function dstInsideCgnat(dst: string): boolean {
  if (dst === "default" || dst === "0.0.0.0/0") return false;
  const [base, prefixText] = dst.split("/");
  const prefix = prefixText ? parseInt(prefixText, 10) : 32;
  const net = ipv4ToInt(base);
  if (Number.isNaN(net) || Number.isNaN(prefix)) return false;
  const mask = prefixToMask(prefix);
  // Every address of the destination must stay inside 100.64.0.0/10.
  // (& yields a signed int32 in JS: normalise before comparing with the unsigned constants)
  return (
    (net & CGNAT_MASK) >>> 0 === CGNAT_BASE &&
    (mask & CGNAT_MASK) >>> 0 === CGNAT_MASK
  );
}

/** Is the virtual IP assigned on an interface? (Linux: ip addr; Windows: ipconfig) */
async function addressAssigned(ip: string): Promise<boolean> {
  const exec = (cmd: string, args: string[]) =>
    new Promise<string>((resolve, reject) =>
      execFile(cmd, args, (err, stdout) =>
        err ? reject(err) : resolve(stdout),
      ),
    );
  try {
    const out =
      osPlatform() === "win32"
        ? await exec("ipconfig", [])
        : await exec("ip", ["-4", "-o", "addr", "show"]);
    // Linux `ip -o addr` prints "10.x.y.z/24"; Windows `ipconfig` prints the bare address on its
    // own line ("IPv4 地址 . . . : 10.x.y.z"), so match the address as a whole token there.
    const hit =
      osPlatform() === "win32"
        ? new RegExp(`(^|[^\\d.])${ip.replace(/\\./g, "\\.")}([^\\d.]|$)`)
        : new RegExp(`${ip.replace(/\\./g, "\\.")}/\\d`);
    return out.split("\n").some((l) => hit.test(l) && !l.includes("127.0.0.1"));
  } catch {
    return false;
  }
}

/** Linux: the interface owning an address (from `ip -o addr show`), if any. */
async function interfaceOf(ip: string): Promise<string | undefined> {
  const exec = (args: string[]) =>
    new Promise<string>((resolve, reject) =>
      execFile("ip", args, (err, stdout) =>
        err ? reject(err) : resolve(stdout),
      ),
    );
  try {
    const addr = await exec(["-4", "-o", "addr", "show"]);
    const line = addr
      .split("\n")
      .find((l) => l.includes(` ${ip}/`) && l.includes("scope global"));
    return line?.split(":")[1].trim().split(/\s+/)[0];
  } catch {
    return undefined;
  }
}

/** Linux: find the interface that owns our virtual IP; if routes outside the room's /24 go through it, kill the tunnel. */
async function routeGuard(room: string, ipv4: string | undefined) {
  if (osPlatform() !== "linux" || !ipv4) return;
  const ip = ipv4.split("/")[0];
  const prefix = ip.split(".").slice(0, 3).join(".") + ".";
  const dev = await interfaceOf(ip);
  if (!dev) return; // tunnel not up yet
  const exec = (args: string[]) =>
    new Promise<string>((resolve, reject) =>
      execFile("ip", args, (err, stdout) =>
        err ? reject(err) : resolve(stdout),
      ),
    );
  try {
    const routes = await exec(["route", "show", "dev", dev]);
    const bad = routes
      .split("\n")
      .map((l) => l.trim())
      .filter(
        (l) =>
          l &&
          !l.startsWith(prefix) &&
          !l.startsWith("fe80::") &&
          !l.startsWith("blackhole"),
      );
    if (bad.length && state.proc) {
      log(
        `route guard: routes outside ${prefix}0/24 via ${dev}: ` +
          bad.join(" | "),
      );
      state.proc.kill("SIGKILL");
      push({
        state: "error",
        room,
        detail: `检测到房间网段之外的路由（${dev}），已断开组网`,
      });
    }
  } catch {
    // iproute2 missing or permission: skip
  }
}

/**
 * Tailscale route guard (Linux): the tunnel interface may only carry 100.64.0.0/10
 * (and its fd7a::/48 sibling); any other route through it — above all a default route —
 * means the control plane pushed routes despite --accept-routes=false. Disconnect.
 */
async function routeGuardTailscale(room: string, virtualIp: string) {
  if (osPlatform() !== "linux") return;
  const dev = await interfaceOf(virtualIp);
  if (!dev) return;
  const exec = (args: string[]) =>
    new Promise<string>((resolve, reject) =>
      execFile("ip", args, (err, stdout) =>
        err ? reject(err) : resolve(stdout),
      ),
    );
  try {
    const routes = await exec(["-4", "route", "show", "dev", dev]);
    const defaults = await exec(["-4", "route", "show", "default"]);
    const bad = routes
      .split("\n")
      .map((l) => l.trim())
      .filter(
        (l) =>
          l &&
          !l.startsWith("blackhole") &&
          !l.startsWith("unreachable") &&
          !dstInsideCgnat(l.split(/\s+/)[0]),
      )
      .concat(
        defaults
          .split("\n")
          .filter((l) => l.includes(`dev ${dev}`))
          .map((l) => "default via " + dev),
      );
    if (bad.length) {
      log(
        `tailscale route guard: routes outside 100.64.0.0/10 via ${dev}: ` +
          bad.join(" | "),
      );
      await leaveTailscale();
      push({
        state: "error",
        room,
        provider: "tailscale",
        detail: `检测到 100.64.0.0/10 之外的路由（${dev}），已断开组网`,
      });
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

async function tailOf(lines: string[], count = 2) {
  return lines.slice(-count).join(" | ").slice(-240);
}

// ---- Tailscale: join / poll / leave ---------------------------------------------

async function joinTailscale(
  tj: TailscaleJoin,
): Promise<SidecarStatus & { log: string[] }> {
  push({ state: "preparing", detail: "准备 Tailscale 运行时" });
  const rt = await ensureTailscaleRuntime();
  const room = tj.hostname;
  const before = await tsStatus(rt);
  // Logged in already (another tailnet, or a previous e7 session): switching the login
  // server replaces it, so remember it — leave() must not log out what we did not log in.
  rt.wasLoggedIn =
    !!before && (before.BackendState === "Running" || !!before.Self?.ID);
  rt.room = room;
  push({
    state: "connecting",
    room,
    version: rt.version,
    provider: "tailscale",
    detail: rt.wasLoggedIn
      ? "Tailscale 将切换到本站控制服务器（会替换当前的 Tailscale 网络）"
      : "登录到本站控制服务器",
  });
  const args = tsArgs(rt, [
    "up",
    "--login-server",
    tj.login_server,
    "--authkey",
    tj.auth_key,
    "--hostname",
    tj.hostname,
    "--accept-routes=false",
    "--accept-dns=false",
    // We run our own tailscaled as the user (setcap only): no netfilter rules on the host.
    // The user's system daemon (kind=system) keeps whatever it is configured with.
    ...(rt.bundled && osPlatform() === "linux" ? ["--netfilter-mode=off"] : []),
  ]);
  if (rt.wasLoggedIn) args.push("--force-reauth");
  log(
    "tailscale " + args.map((a) => (a === tj.auth_key ? "***" : a)).join(" "),
  );
  try {
    await run(rt.cli, args, 90_000);
  } catch (e) {
    rt.room = undefined;
    push({
      state: "error",
      room,
      version: rt.version,
      provider: "tailscale",
      detail: `tailscale up 失败：${String(e).slice(0, 300)}`,
    });
    return getStatus();
  }
  const self = rt;
  const online = async () => {
    for (let i = 0; i < 20; i++) {
      const s = await tsStatus(self);
      if (ts.rt !== self) return;
      if (s?.BackendState === "Running" && s.Self?.TailscaleIPs?.length) {
        push({
          state: "online",
          room,
          version: self.version,
          provider: "tailscale",
          virtualIp: s.Self.TailscaleIPs[0],
          peers: peersOf(s),
        });
        if (self.timer) clearInterval(self.timer);
        self.timer = setInterval(
          () => void pollTailscale(self, room, s.Self!.TailscaleIPs![0]),
          10_000,
        );
        self.timer.unref();
        void routeGuardTailscale(room, s.Self.TailscaleIPs[0]);
        return;
      }
      await sleep(3000);
    }
    if (ts.rt === self) {
      const detail = `60 秒内 Tailscale 没有进入 Running${self.log.length ? "：" + tailOf(self.log) : ""}`;
      push({
        state: "error",
        room,
        version: self.version,
        provider: "tailscale",
        detail,
      });
    }
  };
  void online();
  return getStatus();
}

let lastSnapshot = "";
async function pollTailscale(
  rt: TailscaleRuntime,
  room: string,
  virtualIp: string,
) {
  const s = await tsStatus(rt);
  if (ts.rt !== rt) return;
  if (!s || s.BackendState !== "Running") {
    if (rt.timer) clearInterval(rt.timer);
    push({
      state: "offline",
      room,
      version: rt.version,
      provider: "tailscale",
      virtualIp,
      detail: `Tailscale 已断开（${s?.BackendState ?? "守护进程无响应"}）`,
    });
    return;
  }
  const ip = s.Self?.TailscaleIPs?.[0] ?? virtualIp;
  const snapshot = JSON.stringify([ip, peersOf(s)]);
  if (snapshot !== lastSnapshot) {
    lastSnapshot = snapshot;
    push({
      state: "online",
      room,
      version: rt.version,
      provider: "tailscale",
      virtualIp: ip,
      peers: peersOf(s),
    });
  }
  void routeGuardTailscale(room, ip);
}

async function leaveTailscale() {
  const rt = ts.rt;
  if (!rt) return;
  ts.rt = undefined;
  if (rt.timer) clearInterval(rt.timer);
  lastSnapshot = "";
  if (rt.room) {
    try {
      await run(rt.cli, tsArgs(rt, ["down"]), 15_000);
    } catch {
      /* already down */
    }
    if (!rt.wasLoggedIn) {
      // We performed the login: drop the node key so the control plane no longer lists this device.
      try {
        await run(rt.cli, tsArgs(rt, ["logout"]), 15_000);
      } catch {
        /* ignore */
      }
    }
    rt.room = undefined;
  }
  if (rt.proc) {
    const proc = rt.proc;
    rt.proc = undefined;
    await new Promise<void>((resolve) => {
      proc.once("exit", () => resolve());
      proc.kill("SIGTERM");
      setTimeout(() => {
        try {
          proc.kill("SIGKILL");
        } catch {
          /* gone */
        }
        resolve();
      }, 3000).unref();
    });
  }
}

// ---- Windows elevated EasyTier ---------------------------------------------------

/** Windows: what to do when easytier-core could not create its TUN adapter. */
function tunHint(tailOut: string): string | undefined {
  if (!/Failed to create adapter|tun device error|CreateAdapter|wintun/i.test(tailOut)) return undefined;
  return (
    "提示：创建虚拟网卡失败。若日志显示 elevated=False，请允许 UAC 提权；若已是管理员仍失败，" +
    "通常是残留的 Wintun 驱动卡住：以管理员打开 PowerShell 执行 pnputil /enum-drivers 找到 wintun 的 oemXX.inf，" +
    "然后 pnputil /delete-driver oemXX.inf /force，再重新加入（或重启电脑后再试）。"
  );
}

/** Windows: easytier-core needs an elevated process for the wintun adapter. Launch it through an
 *  elevated PowerShell wrapper (UAC prompt once per join) that redirects output to a log file and
 *  stops the core when a stop-file appears (so leave() works without elevation). */
async function spawnElevatedWindows(
  room: string,
  core: string,
  args: string[],
  roomLog: string,
) {
  const stopFile = roomLog + ".stop";
  const doneFile = roomLog + ".done";
  await fs.rm(stopFile, { force: true });
  await fs.rm(doneFile, { force: true });
  const q = (v: string) => v.replace(/'/g, "''");
  const script = [
    `$ErrorActionPreference = 'Continue'`,
    // Diagnostics first: the log must show whether the wrapper really is elevated (a TUN adapter
    // cannot be created otherwise) and which account it runs under.
    `$id = [Security.Principal.WindowsIdentity]::GetCurrent()`,
    `$isAdmin = ([Security.Principal.WindowsPrincipal]$id).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)`,
    `Add-Content -Path '${q(roomLog)}.err' -Value ("[e7] elevated=" + $isAdmin + " user=" + $id.Name)`,
    // A core left behind by a crashed previous join keeps udp/11011 bound (AddrInUse): clear it.
    `Get-Process easytier-core -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue`,
    // EasyTier's own firewall-allowlist call fails with 0x80070005 on some systems; add the rule here, once.
    `if (-not (Get-NetFirewallRule -DisplayName 'e7 easytier-core' -ErrorAction SilentlyContinue)) { New-NetFirewallRule -DisplayName 'e7 easytier-core' -Direction Inbound -Action Allow -Program '${q(core)}' -Profile Any -ErrorAction SilentlyContinue | Out-Null }`,
    `$p = Start-Process -FilePath '${q(core)}' -ArgumentList @(${args.map((a) => `'${q(a)}'`).join(",")}) -PassThru -WindowStyle Hidden -RedirectStandardOutput '${q(roomLog)}' -RedirectStandardError '${q(roomLog)}.err'`,
    // Cache the handle, otherwise $p.ExitCode reads back $null once the process has exited.
    `$null = $p.Handle`,
    `while (-not (Test-Path '${q(stopFile)}') -and -not $p.HasExited) { Start-Sleep -Milliseconds 500 }`,
    `if (-not $p.HasExited) { $p.Kill(); $p.WaitForExit() }`,
    `Set-Content -Path '${q(doneFile)}' -Value $p.ExitCode`,
  ].join("; ");
  const scriptFile = pathJoin(runtimeRoot(), `easytier-room-${room}.ps1`);
  await fs.writeFile(scriptFile, "\uFEFF" + script, "utf8");
  const psArgs = [
    "-NoProfile",
    "-ExecutionPolicy",
    "Bypass",
    "-File",
    scriptFile,
  ];
  const launcher = spawn(
    "powershell",
    [
      "-NoProfile",
      "-ExecutionPolicy",
      "Bypass",
      "-Command",
      `Start-Process powershell -Verb RunAs -WindowStyle Hidden -ArgumentList @(${psArgs.map((a) => `'${q(a)}'`).join(",")})`,
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  let launchErr = "";
  launcher.stderr?.on("data", (d) => (launchErr += d.toString()));
  const launched = await new Promise<boolean>((resolve) => {
    launcher.on("exit", (code) =>
      resolve(code === 0 && !/error|denied|cancel/i.test(launchErr)),
    );
    launcher.on("error", () => resolve(false));
  });
  if (!launched) {
    throw new Error(
      `无法以管理员身份启动 easytier-core（UAC 被取消或被拒绝）${launchErr ? "：" + launchErr.trim().slice(0, 160) : ""}`,
    );
  }
  // Wait for the wrapper to report the core's exit (or for us to go online first).
  void (async () => {
    for (let i = 0; i < 7200; i++) {
      await new Promise((r) => setTimeout(r, 500));
      if (state.room !== room) return;
      const done = await fs
        .readFile(doneFile, "utf8")
        .then((t) => t.trim())
        .catch(() => undefined);
      if (done !== undefined) {
        const tailOut =
          (await tail(roomLog, 2)) + " " + (await tail(roomLog + ".err", 2));
        if (status.state !== "error") {
          push({
            state: "offline",
            room,
            version: state.version,
            detail:
              `easytier-core 已退出（code ${done}）${tailOut ? "：" + tailOut : ""}` +
              (tunHint(tailOut) ? `\n${tunHint(tailOut)}` : ""),
          });
        }
        return;
      }
    }
  })();
}

// ---- Join / leave -----------------------------------------------------------------

export async function join(bundle: JoinBundle) {
  await leave();
  if (bundle.provider === "easytier" && bundle.easytier)
    return joinEasyTier(bundle.easytier);
  const tj =
    bundle.provider === "headscale"
      ? bundle.headscale
      : bundle.provider === "tailscale"
        ? bundle.tailscale
        : undefined;
  if (!tj) throw new Error(`暂不支持的组网后端：${bundle.provider}`);
  return joinTailscale(tj);
}

async function joinEasyTier(et: EasyTierJoin) {
  const room = et.network_name.replace(/^e7-room-/, "");
  push({ state: "preparing", room, detail: "准备运行时" });
  await ensureRuntime();
  const args = [
    "--network-name",
    et.network_name,
    "--network-secret",
    et.network_secret,
    "--hostname",
    et.hostname,
  ];
  if (et.ipv4) args.push("--ipv4", et.ipv4);
  for (const p of et.peers ?? []) args.push("--peers", p);
  const virtualIp = et.ipv4?.split("/")[0];
  log(
    "spawn " +
      state.core +
      " " +
      args.map((a) => (a === et.network_secret ? "***" : a)).join(" "),
  );
  if (osPlatform() === "win32") {
    state.room = room;
    const roomLog = pathJoin(runtimeRoot(), `easytier-${room}.log`);
    push({
      state: "connecting",
      room,
      version: state.version,
      virtualIp,
      provider: "easytier",
      detail: "以管理员身份启动（请确认 UAC 提示）",
    });
    try {
      await spawnElevatedWindows(room, state.core!, args, roomLog);
    } catch (e) {
      state.room = undefined;
      push({ state: "error", room, detail: String(e).slice(0, 300) });
      return getStatus();
    }
    push({
      state: "connecting",
      room,
      version: state.version,
      virtualIp,
      provider: "easytier",
    });
    const self = room;
    const online = async () => {
      for (let i = 0; i < 15; i++) {
        await new Promise((res) => setTimeout(res, 3000));
        if (
          state.room !== self ||
          status.state === "offline" ||
          status.state === "error"
        )
          return;
        if (await addressAssigned(virtualIp!)) {
          push({
            state: "online",
            room: self,
            version: state.version,
            virtualIp,
            provider: "easytier",
          });
          return;
        }
      }
      if (
        state.room === self &&
        status.state !== "offline" &&
        status.state !== "error"
      ) {
        const tailOut =
          (await tail(roomLog, 2)) + " " + (await tail(roomLog + ".err", 2));
        push({
          state: "error",
          room: self,
          version: state.version,
          virtualIp,
          provider: "easytier",
          detail: `45 秒内虚拟网卡没有拿到 ${virtualIp}${tailOut ? "：" + tailOut : ""}`,
        });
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
  proc.stderr?.on(
    "data",
    (d) => (stderrTail = (stderrTail + d.toString()).slice(-600)),
  );
  proc.on("exit", (code, signal) => {
    log(`exit code=${code} signal=${signal}`);
    if (state.proc === proc) {
      state.proc = undefined;
      if (status.state !== "error") {
        push({
          state: "offline",
          room,
          version: state.version,
          virtualIp,
          provider: "easytier",
          detail: `easytier-core 已退出（code ${code}）${stderrTail.trim() ? "：" + stderrTail.trim().split("\n").slice(-2).join(" | ").slice(-240) : ""}`,
        });
      }
    }
  });
  push({
    state: "connecting",
    room,
    version: state.version,
    virtualIp,
    provider: "easytier",
  });
  const self = proc;
  const online = async () => {
    for (let i = 0; i < 15; i++) {
      await new Promise((res) => setTimeout(res, 3000));
      if (state.proc !== self) return;
      if (await addressAssigned(virtualIp!)) {
        push({
          state: "online",
          room,
          version: state.version,
          virtualIp,
          provider: "easytier",
        });
        void routeGuard(room, et.ipv4);
        return;
      }
    }
    if (state.proc === self) {
      const tailOut = await tail(roomLogPath(room), 2);
      push({
        state: "error",
        room,
        version: state.version,
        virtualIp,
        provider: "easytier",
        detail: `45 秒内虚拟网卡没有拿到 ${virtualIp}${tailOut ? "：" + tailOut : ""}`,
      });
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
  await leaveTailscale();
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
        try {
          proc.kill("SIGKILL");
        } catch {
          /* gone */
        }
        resolve();
      }, 3000).unref();
    });
  }
  const room = state.room;
  state.room = undefined;
  push({ state: "idle", room });
}

export function getStatus() {
  return { ...status, log: [...state.log, ...ts.log].sort().slice(-40) };
}

export async function ensureRuntimeInfo() {
  await ensureRuntime();
  // Tailscale is only detected here (never installed from the settings page).
  const tailscale = await detectTailscale().catch((e) => ({
    ok: false,
    error: String(e).slice(0, 300),
  }));
  return { version: state.version, core: state.core, tailscale };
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
  const [ssh, rdp] = await Promise.all([
    portListening(22),
    portListening(3389),
  ]);
  return { ssh, rdp };
}

export function initRooms() {
  ipcMain.handle("rooms:portCheck", () => checkExposedPorts());
  ipcMain.handle("rooms:join", (_e, bundle: JoinBundle) =>
    join(bundle).then(() => getStatus()),
  );
  ipcMain.handle("rooms:leave", () => leave().then(() => getStatus()));
  ipcMain.handle("rooms:status", () => getStatus());
  ipcMain.handle("rooms:ensure", () =>
    ensureRuntimeInfo()
      .then((r) => ({ ok: true, ...r }))
      .catch((e) => ({ ok: false, error: String(e).slice(0, 300) })),
  );
  app.on("before-quit", () => void leave());
}
