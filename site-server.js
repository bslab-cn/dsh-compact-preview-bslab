import crypto from "node:crypto";
import { createReadStream, existsSync, lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import http from "node:http";
import { basename, dirname, extname, resolve, sep } from "node:path";

export const SITE_ASSET_MIME = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".xhtml": "text/html; charset=utf-8",
  ".svg": "image/svg+xml; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
  ".vtt": "text/vtt; charset=utf-8",
  ".srt": "text/plain; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".bmp": "image/bmp",
  ".avif": "image/avif",
  ".ico": "image/x-icon",
  ".mp4": "video/mp4",
  ".m4v": "video/mp4",
  ".mov": "video/quicktime",
  ".webm": "video/webm",
  ".mkv": "video/x-matroska",
  ".ogv": "video/ogg",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".m4a": "audio/mp4",
  ".aac": "audio/aac",
  ".ogg": "audio/ogg",
  ".flac": "audio/flac",
  ".opus": "audio/opus",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".eot": "application/vnd.ms-fontobject",
  ".wasm": "application/wasm",
  ".glb": "model/gltf-binary",
  ".gltf": "model/gltf+json",
  ".obj": "text/plain; charset=utf-8",
  ".stl": "application/octet-stream",
  ".3mf": "application/vnd.ms-package.3dmanufacturing-3dmodel+xml",
};

const SITE_HTML_EXTS = new Set([".html", ".htm", ".xhtml"]);
const MAX_SITE_HTML_BYTES = 32 * 1024 * 1024;
const MAX_SITE_STATIC_BYTES = 128 * 1024 * 1024;
const MAX_SITE_MEDIA_BYTES = 4 * 1024 * 1024 * 1024; // 4 GiB
const DEFAULT_MAX_MOUNTS = 64;
const DEFAULT_MOUNT_TTL_MS = 12 * 60 * 60 * 1000;

export function buildHtmlBridgeScript(ext = ".html") {
  const bridgeInner = `(function(){if(window.__dfrErrBridge)return;window.__dfrErrBridge=1;var winStart=0,winCnt=0,lastKey="";var post=function(p){try{var now=Date.now();if(now-winStart>1000){winStart=now;winCnt=0;}var key=String(p.message||"")+"@"+String(p.line||0);if(key===lastKey&&winCnt>=2)return;if(winCnt>=5)return;winCnt++;lastKey=key;window.parent&&window.parent.postMessage(p,"*");}catch(e){}};window.addEventListener("error",function(e){post({type:"dfr-html-error",message:String(e.message||"Runtime error"),source:String(e.filename||""),line:Number(e.lineno||0),col:Number(e.colno||0),stack:String((e.error&&e.error.stack)||"")});});window.addEventListener("unhandledrejection",function(e){var r=e.reason;post({type:"dfr-html-error",message:String((r&&r.message)||r||"Unhandled promise rejection"),source:"",line:0,col:0,stack:String((r&&r.stack)||"")});});document.addEventListener("click",function(e){try{var t=e.target&&e.target.closest?e.target.closest("a[href]"):null;if(!t)return;var href=t.getAttribute("href")||"";if(!/^file:\\/\\//i.test(href))return;e.preventDefault();e.stopPropagation();window.parent&&window.parent.postMessage({type:"dfr-html-open-file",href:href,text:String(t.textContent||"").trim().slice(0,120)},"*");}catch(err){}},true);})();`;
  return ext === ".xhtml"
    ? `<script data-dfr-error-bridge="1">//<![CDATA[\n${bridgeInner}\n//]]></script>`
    : `<script data-dfr-error-bridge>${bridgeInner}</script>`;
}

export function injectHtmlBridge(content, ext = ".html") {
  const bridgeScript = buildHtmlBridgeScript(ext);
  const htmlStr = Buffer.isBuffer(content) ? content.toString("utf8") : String(content);
  return /<head[^>]*>/i.test(htmlStr)
    ? htmlStr.replace(/<head[^>]*>/i, (m) => `${m}\n${bridgeScript}`)
    : `${bridgeScript}\n${htmlStr}`;
}

function isWithinRootDir(candidate, rootDir) {
  if (!candidate || !rootDir) return false;
  if (candidate === rootDir) return false;
  const prefix = rootDir.endsWith(sep) ? rootDir : `${rootDir}${sep}`;
  return candidate.startsWith(prefix);
}

function buildWeakEtag(size, mtimeMs, suffix = "") {
  const safeSize = Number.isFinite(size) ? Math.max(0, Math.floor(size)) : 0;
  const safeMtime = Number.isFinite(mtimeMs) ? Math.floor(mtimeMs) : 0;
  return `W/"${safeSize}-${safeMtime}${suffix}"`;
}

function matchesIfNoneMatch(headerVal, etag) {
  if (typeof headerVal !== "string" || !headerVal.trim()) return false;
  const target = etag.trim();
  const targetOpaque = target.startsWith("W/") ? target.slice(2) : target;
  return headerVal.split(",").some((part) => {
    const token = part.trim();
    if (!token) return false;
    if (token === "*" || token === target) return true;
    const opaque = token.startsWith("W/") ? token.slice(2) : token;
    return opaque === targetOpaque;
  });
}

function decodeSafeRelativeSegments(rawRelPath) {
  if (typeof rawRelPath !== "string" || !rawRelPath) return null;
  const parts = rawRelPath.split("/");
  const segments = [];
  for (const part of parts) {
    if (!part) return null;
    let decoded;
    try {
      decoded = decodeURIComponent(part);
    } catch {
      return null;
    }
    if (
      !decoded ||
      decoded === "." ||
      decoded === ".." ||
      decoded.startsWith(".") ||
      decoded.includes("/") ||
      decoded.includes("\\") ||
      decoded.includes("\0")
    ) {
      return null;
    }
    segments.push(decoded);
  }
  return segments.length > 0 ? segments : null;
}

export function createLocalSitePreviewServer({
  normalizeLocalPath,
  isBlockedSensitivePath,
  writePluginLog = () => {},
  exists = existsSync,
  stat = statSync,
  lstat = lstatSync,
  realpath = realpathSync,
  readFile = readFileSync,
  createStream = createReadStream,
  maxMounts = DEFAULT_MAX_MOUNTS,
  mountTtlMs = DEFAULT_MOUNT_TTL_MS,
  now = () => Date.now(),
} = {}) {
  if (typeof normalizeLocalPath !== "function" || typeof isBlockedSensitivePath !== "function") {
    throw new TypeError("createLocalSitePreviewServer requires normalizeLocalPath and isBlockedSensitivePath");
  }

  const mountsByToken = new Map();
  const tokenByEntryRealPath = new Map();
  let server = null;
  let listenPort = 0;
  let startPromise = null;
  let disposed = false;

  const pruneMounts = () => {
    const ts = now();
    for (const [token, entry] of mountsByToken.entries()) {
      if (ts - entry.lastAccessAt > mountTtlMs) {
        mountsByToken.delete(token);
        if (tokenByEntryRealPath.get(entry.entryRealPath) === token) {
          tokenByEntryRealPath.delete(entry.entryRealPath);
        }
      }
    }
    while (mountsByToken.size > maxMounts) {
      const oldestToken = mountsByToken.keys().next().value;
      if (!oldestToken) break;
      const entry = mountsByToken.get(oldestToken);
      mountsByToken.delete(oldestToken);
      if (entry && tokenByEntryRealPath.get(entry.entryRealPath) === oldestToken) {
        tokenByEntryRealPath.delete(entry.entryRealPath);
      }
    }
  };

  const touchMount = (token) => {
    const entry = mountsByToken.get(token);
    if (!entry) return null;
    const ts = now();
    if (ts - entry.lastAccessAt > mountTtlMs) {
      mountsByToken.delete(token);
      if (tokenByEntryRealPath.get(entry.entryRealPath) === token) {
        tokenByEntryRealPath.delete(entry.entryRealPath);
      }
      return null;
    }
    entry.lastAccessAt = ts;
    mountsByToken.delete(token);
    mountsByToken.set(token, entry);
    return entry;
  };

  const sendText = (res, status, text) => {
    res.writeHead(status, {
      "Content-Type": "text/plain; charset=utf-8",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      "Cache-Control": "no-store",
    });
    res.end(text);
  };

  const handleHttpRequest = (req, res) => {
    const method = String(req.method || "GET").toUpperCase();
    if (method !== "GET" && method !== "HEAD") {
      return sendText(res, 405, "仅支持 GET/HEAD 请求");
    }

    let parsedUrl;
    try {
      parsedUrl = new URL(req.url || "/", "http://127.0.0.1");
    } catch {
      return sendText(res, 400, "请求地址无效");
    }

    const match = /^\/site\/([a-f0-9]{24,96})\/(.+)$/.exec(parsedUrl.pathname);
    if (!match) {
      return sendText(res, 404, "未找到预览站点");
    }

    const [, token, rawRelPath] = match;
    const mount = touchMount(token);
    if (!mount) {
      return sendText(res, 404, "预览会话已过期或不存在");
    }

    const segments = decodeSafeRelativeSegments(rawRelPath);
    if (!segments) {
      return sendText(res, 403, "非法相对路径");
    }

    const candidatePath = resolve(mount.rootDir, ...segments);
    if (!isWithinRootDir(candidatePath, mount.rootDir)) {
      return sendText(res, 403, "禁止越界访问目录外文件");
    }
    if (isBlockedSensitivePath(candidatePath)) {
      return sendText(res, 403, "拒绝访问敏感路径");
    }
    if (!exists(candidatePath)) {
      return sendText(res, 404, "文件不存在");
    }

    let realTarget = candidatePath;
    try {
      realTarget = realpath(candidatePath);
    } catch {
      return sendText(res, 404, "文件不存在");
    }
    if (!isWithinRootDir(realTarget, mount.rootDir)) {
      return sendText(res, 403, "拒绝通过符号链接越界访问目录外文件");
    }
    if (isBlockedSensitivePath(realTarget)) {
      return sendText(res, 403, "拒绝访问敏感路径");
    }

    const ext = extname(realTarget).toLowerCase();
    const mime = SITE_ASSET_MIME[ext];
    if (!mime) {
      return sendText(res, 403, "暂不支持该类型资源的站点预览");
    }

    let info;
    try {
      info = stat(realTarget);
    } catch {
      return sendText(res, 404, "文件不存在");
    }
    if (!info || !info.isFile()) {
      return sendText(res, 403, "目标不是普通文件");
    }

    const isMedia = mime.startsWith("video/") || mime.startsWith("audio/");
    const isHtmlDoc = SITE_HTML_EXTS.has(ext);
    const maxBytes = isMedia ? MAX_SITE_MEDIA_BYTES : isHtmlDoc ? MAX_SITE_HTML_BYTES : MAX_SITE_STATIC_BYTES;
    if (info.size > maxBytes) {
      return sendText(res, 413, "文件过大");
    }

    const isHead = method === "HEAD";
    if (isMedia) {
      const total = info.size;
      const rangeHeader = req.headers?.range;
      if (typeof rangeHeader === "string" && rangeHeader.startsWith("bytes=")) {
        const range = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
        let start;
        let end;
        if (range && total > 0) {
          if (range[1] === "" && range[2] !== "") {
            const suffix = Number.parseInt(range[2], 10);
            start = suffix > 0 ? Math.max(0, total - suffix) : total;
            end = total - 1;
          } else {
            start = Number.parseInt(range[1], 10);
            end = range[2] === "" ? total - 1 : Math.min(Number.parseInt(range[2], 10), total - 1);
          }
        }
        if (!range || !Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start >= total || end < start) {
          res.writeHead(416, {
            "Content-Range": `bytes */${total}`,
            "X-Content-Type-Options": "nosniff",
            "Referrer-Policy": "no-referrer",
          });
          res.end();
          return;
        }
        res.writeHead(206, {
          "Content-Type": mime,
          "X-Content-Type-Options": "nosniff",
          "Referrer-Policy": "no-referrer",
          "Content-Range": `bytes ${start}-${end}/${total}`,
          "Accept-Ranges": "bytes",
          "Content-Length": String(end - start + 1),
          "Cache-Control": "no-store",
        });
        if (isHead) {
          res.end();
          return;
        }
        const rangeStream = createStream(realTarget, { start, end });
        res.on?.("close", () => { try { rangeStream.destroy?.(); } catch {} });
        rangeStream.on?.("error", () => { try { rangeStream.destroy?.(); res.end?.(); } catch {} });
        rangeStream.pipe(res);
        return;
      }

      res.writeHead(200, {
        "Content-Type": mime,
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "no-referrer",
        "Accept-Ranges": "bytes",
        "Content-Length": String(total),
        "Cache-Control": "no-store",
      });
      if (isHead) {
        res.end();
        return;
      }
      const fullStream = createStream(realTarget);
      res.on?.("close", () => { try { fullStream.destroy?.(); } catch {} });
      fullStream.on?.("error", () => { try { fullStream.destroy?.(); res.end?.(); } catch {} });
      fullStream.pipe(res);
      return;
    }

    const wantsLiveBridge = parsedUrl.searchParams.get("live") === "1" && isHtmlDoc;
    const etag = buildWeakEtag(info.size, info.mtimeMs, wantsLiveBridge ? "-site-live" : "-site");
    const ifNoneMatch = req.headers?.["if-none-match"] ?? req.headers?.["If-None-Match"];
    if (matchesIfNoneMatch(ifNoneMatch, etag)) {
      res.writeHead(304, {
        ETag: etag,
        "Cache-Control": "no-cache",
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "no-referrer",
      });
      res.end();
      return;
    }

    const headers = {
      "Content-Type": mime,
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      ETag: etag,
      "Cache-Control": "no-cache",
      ...(isHtmlDoc
        ? {
            "Content-Security-Policy":
              "frame-ancestors 'self' http://127.0.0.1:* http://localhost:* http://[::1]:* dsh-app:",
          }
        : {}),
    };

    if (wantsLiveBridge) {
      try {
        const raw = readFile(realTarget);
        const body = injectHtmlBridge(raw, ext);
        const buf = Buffer.from(body, "utf8");
        headers["Content-Length"] = String(buf.length);
        res.writeHead(200, headers);
        if (isHead) res.end();
        else res.end(buf);
      } catch (err) {
        writePluginLog("site-server read html error", { error: err instanceof Error ? err.message : String(err) });
        sendText(res, 500, "读取页面失败");
      }
      return;
    }

    headers["Content-Length"] = String(info.size);
    res.writeHead(200, headers);
    if (isHead) {
      res.end();
      return;
    }
    const fileStream = createStream(realTarget);
    res.on?.("close", () => { try { fileStream.destroy?.(); } catch {} });
    fileStream.on?.("error", () => { try { fileStream.destroy?.(); res.end?.(); } catch {} });
    fileStream.pipe(res);
  };

  const ensureStarted = async () => {
    if (disposed) throw new Error("预览站点服务已关闭");
    if (server && listenPort > 0) return listenPort;
    if (startPromise) return startPromise;

    startPromise = new Promise((resolveStart, rejectStart) => {
      const srv = http.createServer(handleHttpRequest);
      srv.on("error", (err) => {
        if (!listenPort) {
          startPromise = null;
          rejectStart(err);
        } else {
          writePluginLog("site-server runtime error", { error: err instanceof Error ? err.message : String(err) });
        }
      });
      srv.listen(0, "127.0.0.1", () => {
        if (disposed) {
          try { srv.close(); } catch {}
          startPromise = null;
          rejectStart(new Error("预览站点服务已关闭"));
          return;
        }
        const addr = srv.address();
        if (!addr || typeof addr !== "object" || !addr.port) {
          try { srv.close(); } catch {}
          startPromise = null;
          rejectStart(new Error("无法绑定本机预览端口"));
          return;
        }
        server = srv;
        listenPort = addr.port;
        try { srv.unref?.(); } catch {}
        writePluginLog("site-server started", { port: listenPort });
        resolveStart(listenPort);
      });
    });

    return startPromise;
  };

  const mountHtmlFile = async (rawPath, { startServer = true } = {}) => {
    if (disposed) return { ok: false, status: 503, error: "预览站点服务已关闭" };
    const normalized = normalizeLocalPath(rawPath, { exists });
    if (!normalized) return { ok: false, status: 400, error: "无效的本地路径" };
    if (isBlockedSensitivePath(normalized)) return { ok: false, status: 403, error: "拒绝访问敏感路径或凭据文件" };

    const ext = extname(normalized).toLowerCase();
    if (!SITE_HTML_EXTS.has(ext)) {
      return { ok: false, status: 403, error: "站点预览仅支持 HTML/XHTML 文档" };
    }
    if (!exists(normalized)) return { ok: false, status: 404, error: "文件不存在" };

    let realHtmlPath = normalized;
    try {
      const isSym = Boolean(lstat(normalized)?.isSymbolicLink?.());
      realHtmlPath = realpath(normalized);
      if (isSym && !SITE_HTML_EXTS.has(extname(realHtmlPath).toLowerCase())) {
        return { ok: false, status: 403, error: "符号链接目标不是 HTML 文档" };
      }
    } catch {
      return { ok: false, status: 404, error: "文件不存在" };
    }

    if (isBlockedSensitivePath(realHtmlPath)) {
      return { ok: false, status: 403, error: "拒绝通过符号链接访问敏感路径" };
    }

    let info;
    try {
      info = stat(realHtmlPath);
    } catch {
      return { ok: false, status: 404, error: "文件不存在" };
    }
    if (!info || !info.isFile() || info.size > MAX_SITE_HTML_BYTES) {
      return { ok: false, status: 413, error: "HTML 文件过大或不是普通文件" };
    }

    const rootDir = dirname(realHtmlPath);
    const entryName = basename(realHtmlPath);
    if (!rootDir || rootDir === sep || isBlockedSensitivePath(rootDir)) {
      return { ok: false, status: 403, error: "拒绝将此目录作为预览站点根目录" };
    }
    if (entryName.startsWith(".")) {
      return { ok: false, status: 403, error: "拒绝预览隐藏文件" };
    }

    pruneMounts();
    let token = tokenByEntryRealPath.get(realHtmlPath);
    if (token && mountsByToken.has(token)) {
      touchMount(token);
    } else {
      token = crypto.randomBytes(24).toString("hex");
      const ts = now();
      mountsByToken.set(token, {
        token,
        rootDir,
        entryName,
        entryRealPath: realHtmlPath,
        createdAt: ts,
        lastAccessAt: ts,
      });
      tokenByEntryRealPath.set(realHtmlPath, token);
      pruneMounts();
    }

    let port = listenPort;
    if (startServer) {
      try {
        port = await ensureStarted();
      } catch (err) {
        return { ok: false, status: 500, error: err instanceof Error ? err.message : "启动本机预览服务失败" };
      }
    }

    const origin = port > 0 ? `http://127.0.0.1:${port}` : "";
    const pathname = `/site/${token}/${encodeURIComponent(entryName)}`;
    return {
      ok: true,
      token,
      port,
      origin,
      pathname,
      entryName,
      rootDir,
      url: origin ? `${origin}${pathname}?live=1` : `${pathname}?live=1`,
    };
  };

  const dispose = async () => {
    disposed = true;
    mountsByToken.clear();
    tokenByEntryRealPath.clear();
    const srv = server;
    server = null;
    listenPort = 0;
    startPromise = null;
    if (!srv) return;
    await new Promise((resolveClose) => {
      try {
        srv.close(() => resolveClose());
      } catch {
        resolveClose();
      }
    });
  };

  return {
    mountHtmlFile,
    handleHttpRequest,
    ensureStarted,
    dispose,
    get port() {
      return listenPort;
    },
    get mountCount() {
      return mountsByToken.size;
    },
  };
}
