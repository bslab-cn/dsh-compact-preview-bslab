import { execFile, spawn } from "node:child_process";
import crypto from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const __pluginDir = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_SWIFT_SOURCE_PATH = join(__pluginDir, "macos-share.swift");
export const DEFAULT_SHARE_CACHE_DIR = join(homedir(), ".dsh", "cache", "dsh-finder-reveal");
export const DEFAULT_SHARE_TEMP_DIR = join(tmpdir(), "dsh-finder-reveal-share");
export const SHARE_MODES = new Set(["wechat", "system", "copy-file"]);
export const WECHAT_SHARE_EXTENSION_ID = "com.tencent.xinWeChat.WeChatMacShare";
export const WECHAT_SHARE_APPEX_PATHS = [
  "/Applications/WeChat.app/Contents/PlugIns/WeChatMacShare.appex",
  join(homedir(), "Applications", "WeChat.app", "Contents", "PlugIns", "WeChatMacShare.appex"),
];
export const MAC_SHARE_READY_TOKEN = "DSH_SHARE_READY";
const SHARE_TEMP_MAX_AGE_MS = 24 * 60 * 60 * 1000;

const inFlightBuilds = new Map();
let weChatExtensionVerified = false;

function execFilePromise(execFileFn, cmd, args, options = {}) {
  return new Promise((resolvePromise) => {
    try {
      execFileFn(cmd, args, options, (err, stdout = "", stderr = "") => {
        resolvePromise({
          ok: !err,
          err,
          stdout: String(stdout || ""),
          stderr: String(stderr || ""),
        });
      });
    } catch (err) {
      resolvePromise({ ok: false, err, stdout: "", stderr: "" });
    }
  });
}

export function computeShareBinaryPath(
  swiftSourcePath = DEFAULT_SWIFT_SOURCE_PATH,
  cacheDir = DEFAULT_SHARE_CACHE_DIR,
  { readFile = readFileSync } = {},
) {
  const source = readFile(swiftSourcePath);
  const hash = crypto.createHash("sha256").update(source).digest("hex").slice(0, 12);
  return { hash, binPath: join(cacheDir, `macos-share-${hash}`) };
}

export async function ensureMacShareBinary({
  swiftSourcePath = DEFAULT_SWIFT_SOURCE_PATH,
  cacheDir = DEFAULT_SHARE_CACHE_DIR,
  exists = existsSync,
  readFile = readFileSync,
  mkdir = mkdirSync,
  rename = renameSync,
  unlink = unlinkSync,
  execFileFn = execFile,
} = {}) {
  let binPath;
  try {
    ({ binPath } = computeShareBinaryPath(swiftSourcePath, cacheDir, { readFile }));
  } catch (err) {
    return {
      ok: false,
      fallbackJxa: true,
      error: err instanceof Error ? err.message : "读取原生分享源码失败",
    };
  }

  if (exists(binPath)) {
    return { ok: true, binPath, cached: true };
  }

  const pending = inFlightBuilds.get(binPath);
  if (pending) return pending;

  const buildPromise = (async () => {
    try {
      mkdir(cacheDir, { recursive: true });
    } catch (err) {
      return {
        ok: false,
        fallbackJxa: true,
        error: err instanceof Error ? err.message : "创建原生分享缓存目录失败",
      };
    }

    const tmpBin = `${binPath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
    const compiled = await execFilePromise(
      execFileFn,
      "swiftc",
      ["-O", "-framework", "AppKit", swiftSourcePath, "-o", tmpBin],
      { timeout: 60_000 },
    );

    if (!compiled.ok) {
      try { unlink(tmpBin); } catch {}
      const detail = compiled.stderr.trim() || compiled.err?.message || "swiftc 编译失败";
      return { ok: false, fallbackJxa: true, error: detail };
    }

    try {
      rename(tmpBin, binPath);
    } catch (err) {
      try { unlink(tmpBin); } catch {}
      if (exists(binPath)) {
        return { ok: true, binPath, cached: true };
      }
      return {
        ok: false,
        fallbackJxa: true,
        error: err instanceof Error ? err.message : "写入原生分享缓存失败",
      };
    }

    return { ok: true, binPath, cached: false };
  })().finally(() => {
    inFlightBuilds.delete(binPath);
  });

  inFlightBuilds.set(binPath, buildPromise);
  return buildPromise;
}

export async function ensureWeChatShareExtensionEnabled({
  exists = existsSync,
  execFileFn = execFile,
  appexPaths = WECHAT_SHARE_APPEX_PATHS,
} = {}) {
  const installed = Array.isArray(appexPaths) && appexPaths.some((p) => exists(p));
  if (!installed) {
    return {
      ok: false,
      error: "未检测到 macOS 微信（WeChat.app）或其共享扩展，可改用「复制文件」后在微信粘贴",
    };
  }

  const queried = await execFilePromise(
    execFileFn,
    "pluginkit",
    ["-m", "-i", WECHAT_SHARE_EXTENSION_ID],
    { timeout: 5_000 },
  );
  const alreadyEnabled = queried.stdout
    .split(/\r?\n/)
    .some((line) => /^\s*\+/.test(line) && line.includes(WECHAT_SHARE_EXTENSION_ID));
  if (alreadyEnabled) {
    return { ok: true, alreadyEnabled: true };
  }

  const enabled = await execFilePromise(
    execFileFn,
    "pluginkit",
    ["-e", "use", "-i", WECHAT_SHARE_EXTENSION_ID],
    { timeout: 5_000 },
  );
  if (!enabled.ok) {
    const detail = enabled.stderr.trim() || enabled.err?.message || "启用微信共享扩展失败";
    return {
      ok: false,
      error: `无法自动启用微信共享扩展（${detail}），请在系统设置 → 扩展 → 共享中勾选微信，或改用「复制文件」`,
    };
  }
  return { ok: true, enabledNow: true };
}

export function sanitizeZipBaseName(rawName) {
  const cleaned = String(rawName || "")
    .replace(/[/\\:*?"<>|\0]/g, "_")
    .replace(/^\.+$/, "")
    .trim();
  return cleaned || "shared-folder";
}

export function cleanupExpiredShareTempDirs(
  tempBaseDir = DEFAULT_SHARE_TEMP_DIR,
  {
    exists = existsSync,
    readdir = readdirSync,
    stat = statSync,
    rm = rmSync,
    maxAgeMs = SHARE_TEMP_MAX_AGE_MS,
    now = Date.now(),
  } = {},
) {
  let removed = 0;
  try {
    if (!exists(tempBaseDir)) return 0;
    const entries = readdir(tempBaseDir);
    for (const entry of entries) {
      const fullPath = join(tempBaseDir, String(entry));
      try {
        const info = stat(fullPath);
        if (info?.isDirectory?.() && Number.isFinite(info.mtimeMs) && now - info.mtimeMs > maxAgeMs) {
          rm(fullPath, { recursive: true, force: true });
          removed += 1;
        }
      } catch {}
    }
  } catch {}
  return removed;
}

function defaultRunDittoZip(sourcePath, zipPath) {
  return new Promise((resolvePromise) => {
    if (
      typeof sourcePath !== "string" ||
      typeof zipPath !== "string" ||
      !sourcePath ||
      !zipPath ||
      sourcePath.includes("\0") ||
      zipPath.includes("\0") ||
      sourcePath.startsWith("-") ||
      zipPath.startsWith("-")
    ) {
      resolvePromise({ ok: false, error: "非法打包路径" });
      return;
    }
    if (process.platform === "darwin") {
      execFile(
        "ditto",
        ["-c", "-k", "--norsrc", "--noextattr", "--noqtn", "--keepParent", "--", sourcePath, zipPath],
        { timeout: 60_000 },
        (err) => {
          if (err) resolvePromise({ ok: false, error: err.message || "压缩失败" });
          else resolvePromise({ ok: true });
        },
      );
    } else {
      execFile("zip", ["-r", "-q", "-y", zipPath, "--", sourcePath], { timeout: 60_000 }, (err) => {
        if (err) resolvePromise({ ok: false, error: err.message || "压缩失败" });
        else resolvePromise({ ok: true });
      });
    }
  });
}

export async function createShareZipForDirectory(
  dirPath,
  {
    runZip = defaultRunDittoZip,
    tempBaseDir = DEFAULT_SHARE_TEMP_DIR,
    exists = existsSync,
    mkdir = mkdirSync,
    readdir = readdirSync,
    stat = statSync,
    rm = rmSync,
    now = Date.now(),
  } = {},
) {
  cleanupExpiredShareTempDirs(tempBaseDir, { exists, readdir, stat, rm, now });

  const subDir = join(tempBaseDir, `${now}-${crypto.randomBytes(4).toString("hex")}`);
  const safeDirName = sanitizeZipBaseName(basename(dirPath));
  const zipName = `${safeDirName}.zip`;
  const zipPath = join(subDir, zipName);

  try {
    mkdir(subDir, { recursive: true });
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : "创建临时打包目录失败",
    };
  }

  const zipped = await runZip(dirPath, zipPath);
  if (!zipped?.ok) {
    try { rm(subDir, { recursive: true, force: true }); } catch {}
    return { ok: false, error: zipped?.error || "文件夹打包失败" };
  }

  return { ok: true, zipPath, zipName, tempDir: subDir };
}

export async function runJxaFallback(filePath, mode, { execFileFn = execFile } = {}) {
  if (!SHARE_MODES.has(mode)) {
    return { ok: false, error: "不支持的分享模式" };
  }
  if (typeof filePath !== "string" || !filePath || filePath.includes("\0")) {
    return { ok: false, error: "无效的文件路径" };
  }

  if (mode === "copy-file") {
    const script = [
      'ObjC.import("AppKit");',
      "function run(argv) {",
      "  var url = $.NSURL.fileURLWithPath(argv[0]);",
      "  var pb = $.NSPasteboard.generalPasteboard;",
      "  pb.clearContents;",
      "  var ok = pb.writeObjects($([url]));",
      '  if (!ok) throw new Error("写入系统剪贴板失败");',
      '  return "ok";',
      "}",
    ].join("\n");
    const res = await execFilePromise(
      execFileFn,
      "osascript",
      ["-l", "JavaScript", "-e", script, "--", filePath],
      { timeout: 8_000 },
    );
    if (!res.ok) {
      return { ok: false, error: res.stderr.trim() || res.err?.message || "复制文件失败" };
    }
    return { ok: true, mode, fallback: "jxa" };
  }

  if (mode === "wechat") {
    const script = [
      'ObjC.import("AppKit");',
      "function run(argv) {",
      "  var url = $.NSURL.fileURLWithPath(argv[0]);",
      `  var svc = $.NSSharingService.sharingServiceNamed("${WECHAT_SHARE_EXTENSION_ID}");`,
      '  if (!svc || svc.isNil()) throw new Error("未找到微信共享扩展");',
      "  if (!svc.canPerformWithItems($([url]))) throw new Error(\"微信当前无法分享该文件\");",
      "  svc.performWithItems($([url]));",
      '  return "ok";',
      "}",
    ].join("\n");
    const res = await execFilePromise(
      execFileFn,
      "osascript",
      ["-l", "JavaScript", "-e", script, "--", filePath],
      { timeout: 10_000 },
    );
    if (!res.ok) {
      return {
        ok: false,
        error: res.stderr.trim() || res.err?.message || "调起微信转发失败，可改用「复制文件」后在微信粘贴",
      };
    }
    return { ok: true, mode, fallback: "jxa" };
  }

  return {
    ok: false,
    error: "当前环境缺少 swiftc 编译工具，无法弹出系统分享面板；可先安装 Xcode 命令行工具或改用「复制文件」",
  };
}

function runNativeBinary(binPath, mode, filePath, { spawnFn = spawn } = {}) {
  return new Promise((resolvePromise) => {
    let settled = false;
    let stdoutBuf = "";
    let stderrBuf = "";
    let child;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolvePromise(result);
    };

    const isCopy = mode === "copy-file";
    const timeoutMs = isCopy ? 5_000 : 8_000;
    const timer = setTimeout(() => {
      try { child?.kill?.(); } catch {}
      finish({ ok: false, error: isCopy ? "复制文件超时，请重试" : "调起系统分享超时，请重试" });
    }, timeoutMs);
    timer.unref?.();

    try {
      child = spawnFn(binPath, [mode, filePath], {
        detached: !isCopy,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (err) {
      finish({ ok: false, error: err instanceof Error ? err.message : "无法启动原生分享组件" });
      return;
    }

    child.stdout?.on?.("data", (chunk) => {
      stdoutBuf += String(chunk || "");
      if (!isCopy && stdoutBuf.includes(MAC_SHARE_READY_TOKEN)) {
        try { child.stdout?.removeAllListeners?.("data"); } catch {}
        try { child.stderr?.removeAllListeners?.("data"); } catch {}
        try { child.stdout?.destroy?.(); } catch {}
        try { child.stderr?.destroy?.(); } catch {}
        try { child.unref?.(); } catch {}
        finish({ ok: true, mode });
      }
    });

    child.stderr?.on?.("data", (chunk) => {
      stderrBuf += String(chunk || "");
    });

    child.on?.("error", (err) => {
      finish({ ok: false, error: err instanceof Error ? err.message : "启动原生分享组件失败" });
    });

    child.on?.("close", (code) => {
      if (code === 0) {
        finish({ ok: true, mode });
      } else {
        const msg = stderrBuf.trim() || (isCopy ? "复制文件失败" : "调起系统分享失败");
        finish({ ok: false, error: msg });
      }
    });
  });
}

export async function defaultRunShare(filePath, mode = "wechat", opts = {}) {
  if (!SHARE_MODES.has(mode)) {
    return { ok: false, error: `不支持的分享模式：${String(mode)}` };
  }
  const platform = opts.platform || process.platform;
  if (platform !== "darwin") {
    return { ok: false, error: "当前仅支持 macOS 桌面端系统分享与微信转发" };
  }
  if (typeof filePath !== "string" || !filePath || filePath.includes("\0") || filePath.startsWith("-")) {
    return { ok: false, error: "目标路径包含非法参数" };
  }

  let usedCachedWeChat = false;
  if (mode === "wechat") {
    if (weChatExtensionVerified && !opts.forceCheckExtension) {
      usedCachedWeChat = true;
    } else {
      const ext = await ensureWeChatShareExtensionEnabled(opts);
      if (!ext.ok) return { ok: false, error: ext.error };
      weChatExtensionVerified = true;
    }
  }

  const bin = await ensureMacShareBinary(opts);
  if (!bin.ok) {
    if (bin.fallbackJxa) {
      return runJxaFallback(filePath, mode, opts);
    }
    return { ok: false, error: bin.error };
  }

  const result = await runNativeBinary(bin.binPath, mode, filePath, opts);
  if (!result.ok && mode === "wechat" && usedCachedWeChat) {
    weChatExtensionVerified = false;
    const ext = await ensureWeChatShareExtensionEnabled(opts);
    if (!ext.ok) return { ok: false, error: ext.error };
    weChatExtensionVerified = true;
    return runNativeBinary(bin.binPath, mode, filePath, opts);
  }
  return result;
}
