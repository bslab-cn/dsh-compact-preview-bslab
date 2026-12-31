import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import { homedir } from "node:os";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";

import { Readable } from "node:stream";
import {
  apply,
  buildLiveSessionSnapshot,
  checkDshConnectionRejection,
  cleanGeneratedTitle,
  computeWorkspacePinOperation,
  computeWorkspaceReconcileMoves,
  createSessionAutoPinController,
  executeWspinCommand,
  extractSessionDialogSnippet,
  fallbackSummarizeTitle,
  forwardCompactCommand,
  generateThreadTopicTitle,
  guardDshRouteHandler,
  handleAutoPinsRequest,
  handleComposerDiagRequest,
  handleOpenRequest,
  handleShareRequest,
  handleSiteMountRequest,
  handleViewRequest,
  handleWatchRequest,
  handleWorkspacePinsRequest,
  handleZipRequest,
  isBlockedSensitivePath,
  normalizeLocalPath,
  readAutoPinnedSessionsState,
  readPinnedWorkspaceIds,
  readWorkspacePinState,
  resolveExistingTarget,
  writeAutoPinnedSessionsState,
  writePinnedWorkspaceIds,
  writePluginLog,
  writeWorkspacePinState,
} from "./index.js";
import { createLocalSitePreviewServer } from "./site-server.js";
import {
  SHARE_MODES,
  WECHAT_SHARE_EXTENSION_ID,
  cleanupExpiredShareTempDirs,
  computeShareBinaryPath,
  createShareZipForDirectory,
  defaultRunShare,
  ensureMacShareBinary,
  ensureWeChatShareExtensionEnabled,
} from "./share-bridge.js";

test("预览命令与路由按宿主交接，卸载顺序和重复加载不影响其他宿主", async () => {
  const second = await import("./index.js?reload");
  function host() {
    const routes = new Map(), commands = new Map(), duplicates = [];
    const register = (table, key) => (def) => {
      const id = def[key];
      if (table.has(id)) duplicates.push(id);
      table.set(id, def);
      return () => table.delete(id);
    };
    const services = {
      webServer: { register: register(routes, "path") },
      commands: { register: register(commands, "name"), list: () => [...commands.values()] },
      connection: { requestRejection: () => 401 },
    };
    const mount = (install) => {
      const cleanups = [];
      install({
        ...services,
        get(name) { return services[name]; },
        effect(fn) { const off = fn(); if (typeof off === "function") cleanups.push(off); },
      });
      return () => { for (const off of cleanups.splice(0).reverse()) off(); };
    };
    const keys = () => [...routes.keys(), ...commands.keys()].sort();
    return { mount, keys, commands, duplicates };
  }
  const other = host(), stopOther = other.mount(second.apply);
  const expected = other.keys();
  assert.ok(expected.includes("title") && expected.includes("/plugins/finder-reveal/view"));
  for (const drop of [0, 1]) {
    const shared = host();
    const stops = [shared.mount(apply), shared.mount(second.apply)];
    const first = shared.commands.get("title");
    assert.deepEqual(shared.keys(), expected);
    stops[drop]();
    assert.deepEqual(shared.keys(), expected);
    assert.equal(shared.commands.get("title") === first, drop === 1);
    stops[1 - drop]();
    assert.deepEqual(shared.duplicates, []);
    assert.deepEqual(shared.keys(), []);
    assert.deepEqual(other.keys(), expected);
  }
  stopOther();
  assert.deepEqual(other.keys(), []);
});

test("normalizeLocalPath handles file:// URLs, encodings, tilde, and line suffixes", () => {
  assert.equal(
    normalizeLocalPath("file:///Users/demo/Documents/dsh%E8%B0%83%E4%BC%98/notes.md#L10-L20"),
    "/Users/demo/Documents/dsh调优/notes.md",
  );
  assert.equal(normalizeLocalPath("~/Documents/demo.txt:42:8"), join(homedir(), "Documents/demo.txt"));
  assert.equal(normalizeLocalPath("`/Users/demo/a.png`"), "/Users/demo/a.png");
  assert.equal(normalizeLocalPath("relative/path.txt"), "");
});

test("路径预览保留字面 #、?、%20，URL 解码一次并按真实文件优先", () => {
  const dir = mkdtempSync(join(tmpdir(), "dsh-preview-path-"));
  try {
    const paths = ["订单%201.html", "订单 1.html", "进度.html#2.html", "进度.html", "样本#1.html", "报价?确认.html"];
    const contents = new Map();
    const mockRes = () => ({ status: 0, headers: {}, body: "", writeHead(status, headers = {}) { this.status = status; this.headers = headers; }, end(body = "") { this.body = body; } });
    for (const [index, name] of paths.entries()) {
      const path = join(dir, name);
      const body = `file-${index}`;
      writeFileSync(path, body);
      contents.set(path, body);
    }
    assert.equal(normalizeLocalPath(join(dir, "订单%201.html")), join(dir, "订单%201.html"));
    assert.equal(normalizeLocalPath(`${join(dir, "进度.html")}#L12`), join(dir, "进度.html"));
    assert.equal(normalizeLocalPath(new URL(`file://${encodeURI(join(dir, "样本#1.html")).replaceAll("#", "%23")}`).href), join(dir, "样本#1.html"));
    for (const path of contents.keys()) {
      const res = mockRes();
      handleViewRequest({ method: "GET", url: `/plugins/finder-reveal/view?path=${encodeURIComponent(path)}`, headers: {} }, res, {
        exists: (candidate) => contents.has(candidate),
        stat: (candidate) => ({ isFile: () => true, size: contents.get(candidate)?.length ?? 0 }),
        readFile: (candidate) => Buffer.from(contents.get(candidate) ?? "wrong-file"),
      });
      assert.equal(res.status, 200, path);
      assert.equal(String(res.body), contents.get(path), path);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("resolveExistingTarget falls back to parent directory for reveal", () => {
  const existing = new Set(["/Users/demo/Documents"]);
  const res = resolveExistingTarget("/Users/demo/Documents/missing.pdf", {
    reveal: true,
    exists: (p) => existing.has(p),
  });
  assert.equal(res.ok, true);
  assert.equal(res.path, "/Users/demo/Documents");
  assert.equal(res.fallbackParent, true);
});

test("handleOpenRequest enforces POST, origin check, and invokes opener", async () => {
  let called = null;
  const mockRes = () => {
    let status = 0;
    let body = "";
    return {
      writeHead(code) {
        status = code;
      },
      end(chunk) {
        body = String(chunk || "");
      },
      get status() {
        return status;
      },
      get json() {
        return JSON.parse(body);
      },
    };
  };

  const r1 = mockRes();
  await handleOpenRequest({ method: "GET", url: "/plugins/finder-reveal/open?path=/tmp/a", headers: {} }, r1);
  assert.equal(r1.status, 405);

  const r2 = mockRes();
  await handleOpenRequest(
    {
      method: "POST",
      url: "/plugins/finder-reveal/open?path=%2FUsers%2Fdemo%2Fdemo.apk&reveal=1",
      headers: { origin: "http://127.0.0.1:3000" },
    },
    r2,
    {
      exists: () => true,
      runOpener: async (target, reveal) => {
        called = { target, reveal };
        return { ok: true };
      },
    },
  );
  assert.equal(r2.status, 200);
  assert.deepEqual(called, { target: "/Users/demo/demo.apk", reveal: true });
});

test("handleViewRequest only serves existing HTML files", () => {
  const mockRes = () => {
    let status = 0;
    let body = "";
    let headers = {};
    return {
      writeHead(code, h) {
        status = code;
        headers = h || {};
      },
      end(chunk) {
        body = String(chunk || "");
      },
      get status() {
        return status;
      },
      get headers() {
        return headers;
      },
      get body() {
        return body;
      },
    };
  };

  const r1 = mockRes();
  handleViewRequest({ method: "GET", url: "/plugins/finder-reveal/view?path=/Users/demo/secret.txt", headers: {} }, r1, {
    exists: () => true,
  });
  assert.equal(r1.status, 403);

  const r2 = mockRes();
  handleViewRequest({ method: "GET", url: "/plugins/finder-reveal/view?path=/Users/demo/demo.html", headers: {} }, r2, {
    exists: () => true,
    stat: () => ({ isFile: () => true, size: 24 }),
    readFile: () => Buffer.from("<h1>Hello HTML</h1>"),
  });
  assert.equal(r2.status, 200);
  assert.match(r2.headers["Content-Type"], /text\/html/);
  assert.equal(r2.body, "<h1>Hello HTML</h1>");

  let pipedRange = null;
  const r3 = {
    status: 0,
    headers: {},
    writeHead(code, h) {
      this.status = code;
      this.headers = h || {};
    },
    end() {},
    on() {},
    once() {},
    emit() {},
    write() {},
  };
  handleViewRequest(
    { method: "GET", url: "/plugins/finder-reveal/view?path=/Users/demo/clip.mp4", headers: { range: "bytes=0-99" } },
    r3,
    {
      exists: () => true,
      stat: () => ({ isFile: () => true, size: 1000 }),
      createStream: (_p, opts) => {
        pipedRange = opts;
        return { pipe() {} };
      },
    },
  );
  assert.equal(r3.status, 206);
  assert.equal(r3.headers["Content-Range"], "bytes 0-99/1000");
  assert.deepEqual(pipedRange, { start: 0, end: 99 });
});

test("handleZipRequest creates zip and reveals it in Finder", async () => {
  let zippedArgs = null;
  let revealedArgs = null;
  const res = {
    status: 0,
    body: "",
    writeHead(code) {
      this.status = code;
    },
    end(chunk) {
      this.body = String(chunk || "");
    },
  };
  await handleZipRequest(
    { method: "POST", url: "/plugins/finder-reveal/zip?path=/Users/demo/report.md", headers: {} },
    res,
    {
      exists: () => true,
      runZip: async (src, dst) => {
        zippedArgs = { src, dst };
        return { ok: true };
      },
      runOpener: async (target, reveal) => {
        revealedArgs = { target, reveal };
        return { ok: true };
      },
    },
  );
  assert.equal(res.status, 200);
  assert.deepEqual(zippedArgs, { src: "/Users/demo/report.md", dst: "/Users/demo/report.md.zip" });
  assert.deepEqual(revealedArgs, { target: "/Users/demo/report.md.zip", reveal: true });
});

test("handleZipRequest never overwrites an existing zip next to the source", async () => {
  const { mkdtempSync, mkdirSync, writeFileSync, readFileSync: readFs, rmSync, existsSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { execFileSync } = await import("node:child_process");
  const dir = mkdtempSync(join(tmpdir(), "dfr-zip-"));
  try {
    const src = join(dir, "报告");
    mkdirSync(src);
    writeFileSync(join(src, "a.txt"), "hi");
    writeFileSync(`${src}.zip`, "OLD-IMPORTANT");
    writeFileSync(`${src} 2.zip`, "OLD-2");
    const res = { status: 0, body: "", writeHead(c) { this.status = c; }, end(b) { this.body = String(b || ""); } };
    await handleZipRequest(
      { method: "POST", url: `/plugins/finder-reveal/zip?path=${encodeURIComponent(src)}`, headers: {} },
      res,
      { runOpener: async () => ({ ok: true }) },
    );
    assert.equal(res.status, 200);
    assert.equal(JSON.parse(res.body).zipPath, `${src} 3.zip`);
    assert.equal(readFs(`${src}.zip`, "utf8"), "OLD-IMPORTANT");
    assert.equal(readFs(`${src} 2.zip`, "utf8"), "OLD-2");
    assert.ok(existsSync(`${src} 3.zip`));
    if (process.platform === "darwin") {
      const listing = execFileSync("unzip", ["-Z1", `${src} 3.zip`], { encoding: "utf8" });
      assert.doesNotMatch(listing, /__MACOSX/);
      assert.match(listing, /a\.txt/);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("宿主已有 /title 时仍独立注册并清理 /pin 与 /autopin", () => {
  const entries = new Map([["title", { name: "title", source: "host" }]]);
  const cleanups = [];
  const ctx = {
    commands: {
      list: () => [...entries.values()],
      register(def) { entries.set(def.name, def); return () => entries.delete(def.name); }
    },
    effect(fn) { const off = fn(); if (typeof off === "function") cleanups.push(off); },
    get: (key) => key === "commands" ? ctx.commands : undefined
  };
  apply(ctx, { autoPinOnReply: false });
  assert.equal(entries.get("title").source, "host", "宿主原有 title 不应被替换");
  assert.ok(entries.has("pin"));
  assert.ok(entries.has("autopin"));
  for (const cleanup of cleanups) cleanup();
});

test("cleanGeneratedTitle and fallbackSummarizeTitle distill core topic without filler", () => {
  assert.equal(cleanGeneratedTitle("标题：「DSH 表格零横滑改造」。"), "DSH 表格零横滑改造");
  assert.equal(
    fallbackSummarizeTitle("麻烦帮我把表格排版改成手机端不要左右滑动", ""),
    "表格排版改成手机端不要左右滑动",
  );
  assert.equal(
    fallbackSummarizeTitle("看看这个", "### 修复多选卡片误判单选问题\n已经定位到根因。"),
    "修复多选卡片误判单选问题",
  );
});

test("generateThreadTopicTitle uses lightweight LLM stream and falls back safely", async () => {
  const llm = {
    async *stream(opts) {
      assert.equal(opts.purpose, undefined);
      assert.equal(opts.reasoningEffort, "low");
      assert.match(opts.sessionId, /^dsh-title-/);
      yield { type: "reasoning-delta", text: "思考过程不应混入标题" };
      yield { delta: "“DSH 双端自动起标题”" };
    },
  };
  const t1 = await generateThreadTopicTitle({
    llm,
    userText: "帮我加一个像 Codex 一样总结线程中心思想的标题功能",
    assistantText: "已规划双端同步自动起标题方案",
  });
  assert.equal(t1, "DSH 双端自动起标题");

  const brokenLlm = {
    async *stream() {
      throw new Error("quota exceeded");
    },
  };
  const t2 = await generateThreadTopicTitle({
    llm: brokenLlm,
    userText: "看看这个",
    assistantText: "### 修复输入框遮挡定位\n已改用原生插槽",
  });
  assert.equal(t2, "修复输入框遮挡定位");
});

test("extractSessionDialogSnippet parses DSH 0.2 snapshotEvents() and filters system messages", () => {
  const snippet = extractSessionDialogSnippet({
    snapshotEvents: () => [
      { type: "user/message", data: { source: { kind: "system" }, content: [{ type: "text", text: "System prompt" }] } },
      { type: "user/message", data: { source: { kind: "user" }, content: [{ type: "text", text: "你好" }] } },
      { type: "assistant/message", data: { content: [{ type: "text", text: "你好，有什么可以帮到你？" }] } },
      { type: "turn/end" },
    ],
  });
  assert.equal(snippet.turnCount, 1);
  assert.equal(snippet.firstUserIsGreeting, true);
  assert.equal(snippet.userText, "你好");
  assert.equal(snippet.assistantText, "你好，有什么可以帮到你？");
});

test("forwardCompactCommand bridges /compact to /acompact through DSH find(agent, name)", async () => {
  let calledWith = null;
  let lookedUpAgent = null;
  const agent = { session: "s1" };
  const mockSvc = {
    // Real DSH list() carries descriptors without handlers; it must not be relied on.
    list: () => [{ name: "acompact", description: "agy" }],
    find(a, name) {
      lookedUpAgent = a;
      if (name !== "acompact") return undefined;
      return {
        name: "acompact",
        handler: async (inv) => {
          calledWith = inv;
          return { kind: "success", text: "compacted via acompact" };
        },
      };
    },
  };
  const res = await forwardCompactCommand(mockSvc, Object.freeze({ agent, rawInput: " 保留配置 " }));
  assert.equal(res.kind, "success");
  assert.equal(lookedUpAgent, agent);
  assert.equal(calledWith.agent, agent);
  assert.equal(calledWith.rawInput, "保留配置");

  const none = await forwardCompactCommand({ list: () => [{ name: "acompact" }], find: () => undefined }, { agent });
  assert.equal(none.kind, "error");
});

test("buildLiveSessionSnapshot folds DSH events into live timeline, todos, goal, and file stats", () => {
  const base = 1_700_000_000_000;
  const events = [
    { type: "turn/start", seq: 1, time: base, data: {} },
    {
      type: "tool/call",
      seq: 2,
      time: base + 100,
      data: {
        callId: "c1",
        name: "create_goal",
        arguments: JSON.stringify({ objective: "重构 DSH 原生实时进度面板" }),
      },
    },
    { type: "tool/result", seq: 3, time: base + 180, data: { callId: "c1" } },
    {
      type: "tool/call",
      seq: 4,
      time: base + 200,
      data: {
        callId: "c2",
        name: "todo_write",
        arguments: JSON.stringify({
          todos: [
            { content: "后端事件流聚合", status: "completed" },
            { content: "前端原生主题重写", status: "in_progress" },
          ],
        }),
      },
    },
    { type: "tool/result", seq: 5, time: base + 250, data: { callId: "c2" } },
    {
      type: "tool/call",
      seq: 6,
      time: base + 300,
      data: {
        callId: "c3",
        name: "edit",
        arguments: JSON.stringify({ file_path: "/Users/demo/project/client.js" }),
      },
    },
  ];

  const liveSnap = buildLiveSessionSnapshot("sess-abc", events, { title: "插件重构" });
  assert.equal(liveSnap.status, "running");
  assert.equal(liveSnap.phaseLabel, "正在改代码");
  assert.equal(liveSnap.goal?.title, "重构 DSH 原生实时进度面板");
  assert.equal(liveSnap.todos.length, 2);
  assert.equal(liveSnap.todos[0].status, "done");
  assert.equal(liveSnap.todos[1].status, "in_progress");
  assert.equal(liveSnap.progress?.mode, "todos");
  assert.equal(liveSnap.progress?.total, 2);
  assert.equal(liveSnap.progress?.done, 1);
  assert.equal(liveSnap.progress?.remaining, 1);
  assert.equal(liveSnap.progress?.inProgress, 1);
  assert.equal(liveSnap.progress?.percent, 50);
  assert.equal(liveSnap.progress?.etaConfidence, "measured");
  assert.ok(liveSnap.progress?.estimatedRemainingMs >= 5000);
  assert.ok(liveSnap.progress?.etaTargetAt > base);
  assert.equal(liveSnap.stats.totalTools, 3);
  assert.equal(liveSnap.stats.runningTools, 1);
  assert.equal(liveSnap.stats.editedFiles, 1);
  assert.equal(liveSnap.steps[0].callId, "c3");
  assert.equal(liveSnap.steps[0].stepIndex, 3);
  assert.equal(liveSnap.steps[0].filePath, "/Users/demo/project/client.js");
  assert.equal(liveSnap.steps[0].status, "running");

  const settledSnap = buildLiveSessionSnapshot(
    "sess-abc",
    [
      ...events,
      { type: "tool/result", seq: 7, time: base + 900, data: { callId: "c3", isError: true } },
      { type: "turn/end", seq: 8, time: base + 1000, data: { reason: { kind: "completed" } } },
    ],
    { title: "插件重构" },
  );
  assert.equal(settledSnap.status, "idle");
  assert.equal(settledSnap.stats.runningTools, 0);
  assert.equal(settledSnap.stats.failedTools, 1);
  assert.equal(settledSnap.steps[0].status, "error");
  assert.equal(settledSnap.steps[0].durationMs, 600);
});

test("handleOpenRequest blocks directory when reveal=0&expectFile=1 and opens docx directly", async () => {
  const mkRes = () => {
    let status = 0;
    let body = "";
    return {
      writeHead(code) {
        status = code;
      },
      end(chunk = "") {
        body = String(chunk);
      },
      json() {
        return { status, body: JSON.parse(body || "{}") };
      },
    };
  };

  let opened = null;
  const rDir = mkRes();
  await handleOpenRequest(
    {
      method: "POST",
      url: "/plugins/finder-reveal/open?path=%2FUsers%2Fdemo%2Fdocs&reveal=0&expectFile=1",
      headers: { origin: "http://127.0.0.1:51673" },
    },
    rDir,
    {
      exists: () => true,
      stat: () => ({ isDirectory: () => true }),
      runOpener: async (p, rev) => {
        opened = { p, rev };
        return { ok: true };
      },
    },
  );
  assert.equal(rDir.json().status, 400);
  assert.equal(rDir.json().body.isDirectory, true);
  assert.equal(opened, null);

  const rDocx = mkRes();
  await handleOpenRequest(
    {
      method: "POST",
      url: "/plugins/finder-reveal/open?path=%2FUsers%2Fdemo%2Freport.docx&reveal=0&expectFile=1",
      headers: { origin: "http://127.0.0.1:51673" },
    },
    rDocx,
    {
      exists: () => true,
      stat: () => ({ isDirectory: () => false }),
      runOpener: async (p, rev) => {
        opened = { p, rev };
        return { ok: true };
      },
    },
  );
  assert.equal(rDocx.json().status, 200);
  assert.deepEqual(opened, { p: "/Users/demo/report.docx", rev: false });
});

test("buildLiveSessionSnapshot unwraps agy_tool calls and estimates stage countdown when no checklist exists", () => {
  const base = 1_700_000_000_000;
  // 1) agy_tool 包裹的 update_steps + edit_file
  const agyEvents = [
    { type: "turn/start", seq: 1, time: base, data: {} },
    {
      type: "tool/call",
      seq: 2,
      time: base + 10_000,
      data: {
        callId: "a1",
        name: "agy_tool",
        arguments: JSON.stringify({
          tool: "update_steps",
          input: {
            steps: [
              { title: "排查日志", status: "done" },
              { title: "修复接口", status: "in_progress" },
              { title: "运行测试", status: "pending" },
            ],
          },
        }),
      },
    },
    { type: "tool/result", seq: 3, time: base + 10_100, data: { callId: "a1" } },
    {
      type: "tool/call",
      seq: 4,
      time: base + 12_000,
      data: {
        callId: "a2",
        name: "agy_tool",
        arguments: JSON.stringify({
          tool: "edit_file",
          input: { Path: "/Users/demo/project/index.js" },
        }),
      },
    },
  ];
  const agySnap = buildLiveSessionSnapshot("sess-agy", agyEvents, { title: "反重力会话" });
  assert.equal(agySnap.todos.length, 3);
  assert.equal(agySnap.progress.mode, "todos");
  assert.equal(agySnap.progress.done, 1);
  assert.equal(agySnap.progress.remaining, 2);
  assert.equal(agySnap.progress.percent, 33);
  assert.equal(agySnap.progress.etaConfidence, "measured");
  assert.ok(agySnap.progress.estimatedRemainingMs >= 10_000);
  assert.equal(agySnap.stats.editedFiles, 1);
  assert.equal(agySnap.steps[0].actionLabel, "改代码");
  assert.equal(agySnap.steps[0].filePath, "/Users/demo/project/index.js");

  // 2) 无 update_steps 时自动生成智能阶段估步与倒计时
  const noTodoEvents = [
    { type: "turn/start", seq: 1, time: base, data: {} },
    {
      type: "tool/call",
      seq: 2,
      time: base + 5_000,
      data: { callId: "n1", name: "agy_tool", arguments: JSON.stringify({ tool: "read_file", input: { Path: "/Users/demo/a.js" } }) },
    },
    { type: "tool/result", seq: 3, time: base + 6_000, data: { callId: "n1" } },
    {
      type: "tool/call",
      seq: 4,
      time: base + 12_000,
      data: { callId: "n2", name: "agy_tool", arguments: JSON.stringify({ tool: "edit_file", input: { Path: "/Users/demo/a.js" } }) },
    },
  ];
  const estSnap = buildLiveSessionSnapshot("sess-est", noTodoEvents, { title: "无清单会话" });
  assert.equal(estSnap.progress.mode, "estimated");
  assert.equal(estSnap.progress.total, 4);
  assert.equal(estSnap.progress.done, 1);
  assert.equal(estSnap.progress.remaining, 3);
  assert.equal(estSnap.todos.length, 4);
  assert.ok(estSnap.progress.estimatedRemainingMs > 0);
  assert.ok(estSnap.progress.etaTargetAt > base + 12_000);
});

test("buildLiveSessionSnapshot isolates current turn steps and derives readable thread titles", () => {
  const base = 1_700_000_000_000;
  const events = [
    // 第 1 轮旧任务
    { type: "user/message", seq: 1, time: base, data: { text: "帮我修一下昨天的旧问题" } },
    { type: "turn/start", seq: 2, time: base + 100, data: {} },
    { type: "tool/call", seq: 3, time: base + 200, data: { callId: "old1", name: "read_file", arguments: JSON.stringify({ Path: "/tmp/old.js" }) } },
    { type: "tool/result", seq: 4, time: base + 400, data: { callId: "old1" } },
    { type: "turn/end", seq: 5, time: base + 500, data: { reason: { kind: "completed" } } },
    // 第 2 轮当前新任务
    { type: "user/message", seq: 6, time: base + 10_000, data: { text: "优化实时进度面板倒计时" } },
    { type: "turn/start", seq: 7, time: base + 10_100, data: {} },
    { type: "tool/call", seq: 8, time: base + 10_200, data: { callId: "new1", name: "edit_file", arguments: JSON.stringify({ Path: "/tmp/new.js" }) } },
  ];

  const snap = buildLiveSessionSnapshot("session-076e986a-3bb9-41e2-8518-7ce9e2ea0dc7", events, {
    title: "会话 session-",
    cwd: "/Users/demo/Documents/dsh调优",
  });
  assert.equal(snap.turnCount, 2);
  // 只统计本轮任务，不把第 1 轮的 old1 混进来
  assert.equal(snap.stats.totalTools, 1);
  assert.equal(snap.steps.length, 1);
  assert.equal(snap.steps[0].callId, "new1");
  assert.equal(snap.steps[0].stepIndex, 1);
  // 标题不再是“会话 session-”，而是本轮任务摘要
  assert.equal(snap.title, "优化实时进度面板倒计时");

  // 既无标题也无用户消息时，用项目目录名 + 去前缀短 ID
  const fallbackSnap = buildLiveSessionSnapshot("session-076e986a-3bb9-41e2-8518-7ce9e2ea0dc7", [], {
    cwd: "/Users/demo/Documents/dsh调优",
  });
  assert.equal(fallbackSnap.title, "dsh调优 · 076e98");
});

test("healStaleContextSurface clears leaked data-lc-surface without affecting visible context views", async () => {
  const { readFileSync } = await import("node:fs");
  const { runInNewContext } = await import("node:vm");
  const src = readFileSync(new URL("./client.js", import.meta.url), "utf8");
  let modMap = null;
  runInNewContext(src, {
    window: {
      __ModuleLoader__: {
        load: (m) => {
          modMap = m;
        },
      },
      getComputedStyle: (el) => el._style ?? { display: "block", visibility: "visible" },
    },
  });
  const mod = modMap.factory(() => null);
  assert.equal(typeof mod.healStaleContextSurface, "function");

  const makeScroller = (surfaces) => {
    const attrs = new Set(["data-lc-surface"]);
    return {
      attrs,
      removeAttribute: (name) => attrs.delete(name),
      querySelectorAll: () => surfaces,
    };
  };

  const activeSurfaceScroller = makeScroller([
    { hidden: false, _style: { display: "block", visibility: "visible" }, getBoundingClientRect: () => ({ width: 600, height: 400 }) },
  ]);
  const hiddenSurfaceScroller = makeScroller([
    { hidden: false, _style: { display: "none", visibility: "visible" }, getBoundingClientRect: () => ({ width: 0, height: 0 }) },
  ]);
  const staleEmptyScroller = makeScroller([]);

  const mockDoc = {
    querySelectorAll: (sel) => {
      assert.equal(sel, "[data-conversation-scroll][data-lc-surface]");
      return [activeSurfaceScroller, hiddenSurfaceScroller, staleEmptyScroller];
    },
  };

  const healed = mod.healStaleContextSurface(mockDoc);
  assert.equal(healed, 2);
  assert.equal(activeSurfaceScroller.attrs.has("data-lc-surface"), true);
  assert.equal(hiddenSurfaceScroller.attrs.has("data-lc-surface"), false);
  assert.equal(staleEmptyScroller.attrs.has("data-lc-surface"), false);
});

test("handleComposerDiagRequest persists blackbox snapshots and reads them back", async () => {
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const dir = mkdtempSync(join(tmpdir(), "dfr-diag-"));
  const logFile = join(dir, "composer-blackbox.ndjson");
  try {
    const makeRes = () => {
      let status = 0;
      let body = "";
      return {
        writeHead(code) {
          status = code;
        },
        end(chunk) {
          body = String(chunk || "");
        },
        result: () => ({ status, json: JSON.parse(body) }),
      };
    };

    const postReq = Readable.from([JSON.stringify({ event: "auto-detected-missing", snapshot: { missingReason: "seat-offscreen" } })]);
    postReq.method = "POST";
    postReq.headers = { origin: "dsh-app://app" };
    const postRes = makeRes();
    await handleComposerDiagRequest(postReq, postRes, { logFile });
    assert.equal(postRes.result().status, 200);
    assert.equal(postRes.result().json.ok, true);

    const getReq = Readable.from([]);
    getReq.method = "GET";
    getReq.headers = { origin: "dsh-app://app" };
    const getRes = makeRes();
    await handleComposerDiagRequest(getReq, getRes, { logFile });
    assert.equal(getRes.result().status, 200);
    assert.equal(getRes.result().json.count, 1);
    assert.equal(getRes.result().json.entries[0].event, "auto-detected-missing");
    assert.equal(getRes.result().json.entries[0].snapshot.missingReason, "seat-offscreen");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("inspectComposerHealth detects missing composer seat and skips when approval/context view is active", async () => {
  const { readFileSync } = await import("node:fs");
  const { runInNewContext } = await import("node:vm");
  const src = readFileSync(new URL("./client.js", import.meta.url), "utf8");
  let modMap = null;
  runInNewContext(src, {
    window: {
      innerWidth: 1440,
      innerHeight: 900,
      __ModuleLoader__: { load: (m) => { modMap = m; } },
      getComputedStyle: (el) => el._style ?? { display: "flex", visibility: "visible", opacity: "1", position: "sticky", bottom: "0px" },
    },
  });
  const mod = modMap.factory(() => null);

  const makeDoc = ({ seatEl = null, cardEl = null, slotError = null, approvalVisible = false } = {}) => {
    const scrollEl = {
      attributes: [{ name: "data-conversation-scroll", value: "" }],
      scrollTop: 0,
      scrollHeight: 2000,
      clientHeight: 800,
      querySelector: (sel) => (sel === "[data-composer-seat]" ? seatEl : null),
      querySelectorAll: () => [],
    };
    const contentEl = {
      getAttribute: (n) => (n === "data-content-phase" ? "active" : "sess-1"),
      closest: () => ({ getAttribute: () => "active" }),
    };
    return {
      querySelector: (sel) => {
        if (sel === "[data-conversation-content]") return contentEl;
        if (sel === "[data-conversation-scroll]") return scrollEl;
        if (sel === "[data-composer-card]") return cardEl;
        if (sel.includes("[data-approval-key]")) {
          return approvalVisible
            ? { hidden: false, _style: { display: "block", visibility: "visible" }, getBoundingClientRect: () => ({ width: 500, height: 120 }) }
            : null;
        }
        return null;
      },
      querySelectorAll: (sel) => {
        if (sel === "[data-slot-error]") return slotError ? [{ getAttribute: () => slotError }] : [];
        return [];
      },
    };
  };

  const absent = mod.inspectComposerHealth(makeDoc({ seatEl: null }));
  assert.equal(absent.missing, true);
  assert.equal(absent.missingReason, "seat-absent");

  const offscreenSeat = {
    attributes: [{ name: "data-composer-seat", value: "" }],
    _style: { display: "flex", visibility: "visible", opacity: "1", position: "static" },
    getBoundingClientRect: () => ({ top: 1200, bottom: 1320, left: 100, right: 900, width: 800, height: 120 }),
    querySelector: () => null,
    querySelectorAll: () => [],
    children: [],
  };
  const offscreen = mod.inspectComposerHealth(makeDoc({ seatEl: offscreenSeat }));
  assert.equal(offscreen.missing, true);
  assert.ok(offscreen.missingReason.startsWith("seat-offscreen:"));

  const withApproval = mod.inspectComposerHealth(makeDoc({ seatEl: null, approvalVisible: true }));
  assert.equal(withApproval.missing, false);
});

test("installComposerSlotGuard prevents permanent abdicate of composer bar and captures raw error stack", async () => {
  const { readFileSync } = await import("node:fs");
  const { runInNewContext } = await import("node:vm");
  const src = readFileSync(new URL("./client.js", import.meta.url), "utf8");
  let modMap = null;
  runInNewContext(src, {
    window: {
      __ModuleLoader__: { load: (m) => { modMap = m; } },
    },
  });
  const mod = modMap.factory(() => null);
  assert.equal(typeof mod.installComposerSlotGuard, "function");

  const calls = [];
  const origFn = function (key, entry, error, info) {
    calls.push({ key, info });
  };
  const mockSlots = { _core: { reportEntryError: origFn } };
  const reported = [];

  const dispose = mod.installComposerSlotGuard(mockSlots, (d) => reported.push(d));
  const boom = new TypeError("Cannot read properties of undefined (reading 'some')");
  mockSlots._core.reportEntryError("conversation.composer.bar", { id: "bar" }, boom, { abdicate: true });
  mockSlots._core.reportEntryError("sidebar.tab", { id: "tab" }, boom, { abdicate: true });

  assert.equal(calls.length, 2);
  assert.equal(calls[0].key, "conversation.composer.bar");
  assert.equal(calls[0].info.abdicate, false);
  assert.equal(calls[1].key, "sidebar.tab");
  assert.equal(calls[1].info.abdicate, true);
  assert.equal(reported.length, 1);
  assert.equal(reported[0].errorName, "TypeError");
  assert.ok(reported[0].errorMessage.includes("reading 'some'"));
  assert.ok(typeof reported[0].errorStack === "string" && reported[0].errorStack.length > 0);
  assert.equal(reported[0].originalAbdicate, true);

  dispose();
  assert.equal(mockSlots._core.reportEntryError, origFn);
});

test("extractSessionDialogSnippet strips leading slash command while keeping prompt body", async () => {
  const { extractSessionDialogSnippet } = await import("./index.js");

  const withSlashPrompt = extractSessionDialogSnippet({
    events: [
      { type: "user/message", data: { content: "/grill-me 向内止血：先把产品唯一真相底库立起来" } },
      { type: "turn/end" },
    ],
  });
  assert.equal(withSlashPrompt.userText, "向内止血：先把产品唯一真相底库立起来");

  const bareCmdOnly = extractSessionDialogSnippet({
    events: [
      { type: "user/message", data: { content: "/compact" } },
      { type: "user/message", data: { content: "/title 自定义标题" } },
      { type: "turn/end" },
    ],
  });
  assert.equal(bareCmdOnly.userText, "");
});

test("generateThreadTopicTitle respects configured titleProvider/titleModel and falls back locally without touching antigravity", async () => {
  const { generateThreadTopicTitle } = await import("./index.js");
  const called = [];
  const llm = {
    listModels: async () => [{ provider: "antigravity", id: "gemini-4-hydrogen" }],
    stream: async function* (opts) {
      called.push({ provider: opts.provider, model: opts.model });
      throw new Error("simulated deepseek timeout");
    },
  };
  const title = await generateThreadTopicTitle({
    llm,
    provider: "deepseek-official",
    model: "deepseek-flash",
    userText: "帮我修复桌面端插件日志膨胀问题",
    assistantText: "已为日志器补充 512KB 自动轮转上限。",
  });
  assert.deepEqual(called, [{ provider: "deepseek-official", model: "deepseek-flash" }]);
  assert.ok(title.length >= 3, "configured provider failure should degrade to local summary instead of calling antigravity");
});

test("HMR cleanup never removes React-managed #dsh-finder-reveal-dock DOM node", async () => {
  const { readFileSync } = await import("node:fs");
  const { runInNewContext } = await import("node:vm");
  const src = readFileSync(new URL("./client.js", import.meta.url), "utf8");
  let modMap = null;
  let dockRemoved = false;
  let styleRemoved = false;
  let slotDisposed = false;
  const mockElements = {
    "dsh-finder-reveal-dock": { remove: () => { dockRemoved = true; } },
    "dsh-finder-reveal-style": { remove: () => { styleRemoved = true; } },
  };
  const mockDoc = {
    head: { appendChild: () => {} },
    body: { appendChild: () => {} },
    createElement: () => ({ id: "", textContent: "" }),
    getElementById: (id) => mockElements[id] || null,
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  const mockWin = {
    __ModuleLoader__: { load: (m) => { modMap = m; } },
    addEventListener: () => {},
    removeEventListener: () => {},
    location: { origin: "http://127.0.0.1:62606", href: "http://127.0.0.1:62606/" },
  };
  runInNewContext(src, {
    window: mockWin,
    document: mockDoc,
    console,
    setTimeout,
    clearTimeout,
    setInterval: () => 1,
    clearInterval: () => {},
  });
  const mod = modMap.factory((id) => (id === "react" ? { createElement: () => null, useState: (v) => [v, () => {}], useEffect: () => {}, useCallback: (f) => f } : null));
  let cleanupFn = null;
  mod.apply({
    effect: (fn) => { cleanupFn = fn(); },
    slots: {
      inject: (_slot, cb) => { cb(); return () => { slotDisposed = true; }; },
      register: () => () => {},
      _core: { reportEntryError: () => {} },
    },
  });
  assert.equal(typeof cleanupFn, "function");
  cleanupFn();
  assert.equal(slotDisposed, true, "disposeDockSlot must run on HMR cleanup");
  assert.equal(dockRemoved, false, "React-managed #dsh-finder-reveal-dock must NEVER be manually removed");
  assert.equal(styleRemoved, true, "imperative style tag should still be cleaned up");
});

test("reviveComposerBarSlot clears abdicated composer bar entry and marks slot dirty", async () => {
  const { readFileSync } = await import("node:fs");
  const { runInNewContext } = await import("node:vm");
  const src = readFileSync(new URL("./client.js", import.meta.url), "utf8");
  let modMap = null;
  runInNewContext(src, {
    window: { __ModuleLoader__: { load: (m) => { modMap = m; } } },
    setTimeout,
    clearTimeout,
  });
  const mod = modMap.factory(() => null);
  const entry = { id: "official-input-bar" };
  const abdicated = new WeakSet([entry]);
  const rec = { entries: [entry], version: 1 };
  const dirtyCalls = [];
  const slots = {
    _core: {
      abdicated,
      records: new Map([["conversation.composer.bar", rec]]),
      markDirty: (key, r) => dirtyCalls.push({ key, r }),
    },
  };
  const count = mod.reviveComposerBarSlot(slots);
  assert.equal(count, 1);
  assert.equal(abdicated.has(entry), false);
  assert.equal(dirtyCalls.length, 1);
  assert.equal(dirtyCalls[0].key, "conversation.composer.bar");
});

test("HTTP routes enforce DSH connection admission (requestRejection / admit) and fail closed", () => {
  globalThis.__DSH_FINDER_ROUTES_MOUNTED__ = false;

  // 1) 无 connection 服务时绝不裸奔挂载
  const unguardedRoutes = [];
  apply({
    webServer: { register: (r) => { unguardedRoutes.push(r); return () => {}; } },
    effect: (fn) => fn(),
  });
  assert.equal(unguardedRoutes.length, 0);

  // 2) 通过 ctx.inject(["webServer", "connection"]) 挂载后，全部路由必须经过 requestRejection 门禁
  const mountedRoutes = [];
  let injectDeps = null;
  let currentRejection = 401;
  const disposers = [];
  apply({
    inject(deps, cb) {
      injectDeps = deps;
      cb({
        webServer: {
          register: (r) => {
            mountedRoutes.push(r);
            return () => {};
          },
        },
        connection: {
          requestRejection: () => currentRejection,
        },
        effect: (fn) => {
          const d = fn();
          if (typeof d === "function") disposers.push(d);
        },
      });
    },
    effect: (fn) => {
      const d = fn();
      if (typeof d === "function") disposers.push(d);
    },
  });

  assert.deepEqual(injectDeps, ["webServer", "connection"]);
  assert.ok(mountedRoutes.length >= 6);

  const invokeRoute = (route, req) => {
    let status = 0;
    let body = "";
    const res = {
      writeHead(code) { status = code; },
      end(chunk = "") { body += String(chunk); },
    };
    route.handler(req, res);
    return { status, body };
  };

  // 401 未认证拦截
  currentRejection = 401;
  for (const r of mountedRoutes) {
    const out = invokeRoute(r, { method: "GET", url: r.path, headers: {} });
    assert.equal(out.status, 401, `${r.path} must reject 401`);
    assert.equal(out.body, "unauthorized");
  }

  // 403 跨站拦截
  currentRejection = 403;
  const openRoute = mountedRoutes.find((r) => r.path === "/plugins/finder-reveal/open");
  const out403 = invokeRoute(openRoute, { method: "POST", url: "/plugins/finder-reveal/open", headers: {} });
  assert.equal(out403.status, 403);
  assert.equal(out403.body, "forbidden");

  // 3) 兼容仅提供 connection.admit 的宿主与正常放行
  assert.equal(checkDshConnectionRejection({ admit: () => ({ rejection: 403 }) }, {}), 403);
  assert.equal(checkDshConnectionRejection({ admit: () => ({ peer: {} }) }, {}), undefined);
  let called = false;
  const guarded = guardDshRouteHandler({ requestRejection: () => undefined }, () => { called = true; });
  guarded({}, { writeHead() {}, end() {} });
  assert.equal(called, true);

  for (const d of disposers) d();
});

test("readContextPercent ignores dge-quota-btn 100% badge and reads native ContextMeter accurately", async () => {
  const { readFileSync } = await import("node:fs");
  const { runInNewContext } = await import("node:vm");
  const src = readFileSync(new URL("./client.js", import.meta.url), "utf8");
  let modMap = null;
  runInNewContext(src, {
    window: { __ModuleLoader__: { load: (m) => { modMap = m; } } },
    setTimeout,
    clearTimeout,
  });
  const mod = modMap.factory(() => null);
  assert.equal(typeof mod.readContextPercent, "function");

  const makeEl = ({ tag = "button", className = "", id = "", attrs = {}, text = "", top = 860, width = 48, parent = null } = {}) => ({
    tagName: tag.toUpperCase(),
    className,
    id,
    textContent: text,
    parentElement: parent,
    getAttribute: (k) => (k in attrs ? attrs[k] : null),
    getBoundingClientRect: () => ({ top, width, height: 22 }),
  });

  const quotaBtn = makeEl({
    className: "dge-quota-btn",
    attrs: {
      "data-dge-quota-badge": "1",
      "data-metric-kind": "quota",
      "aria-label": "Google · 外环 5小时池 100% · 内环 周总额度 25%｜点击查看各模型池详情",
    },
    text: "100%",
  });
  const quotaSpan = makeEl({ tag: "span", text: "100%", parent: quotaBtn });
  const nativeZhMeter = makeEl({
    className: "X0HXfW_trigger",
    attrs: { "aria-haspopup": "dialog", "aria-label": "上下文已用 24%" },
    text: "24%",
  });
  const nativeEnMeter = makeEl({
    className: "X0HXfW_trigger",
    attrs: { "aria-haspopup": "dialog", "aria-label": "37% of context used" },
    text: "37%",
  });

  const fakeWin = { innerHeight: 900 };

  // 场景 1：quota 100% 排在原生 ContextMeter 之前，必须精准读到 24 而非 100
  const docWithBoth = {
    querySelectorAll: (sel) => {
      if (sel.includes('aria-haspopup="dialog"')) return [quotaBtn, nativeZhMeter];
      return [quotaBtn, quotaSpan, nativeZhMeter];
    },
  };
  assert.equal(mod.readContextPercent(docWithBoth, fakeWin), 24);

  // 场景 2：空会话尚未出现原生 ContextMeter，仅有 quota 100%，必须返回 null 而非 100
  const docQuotaOnly = {
    querySelectorAll: (sel) => {
      if (sel.includes('aria-haspopup="dialog"')) return [];
      return [quotaBtn, quotaSpan];
    },
  };
  assert.equal(mod.readContextPercent(docQuotaOnly, fakeWin), null);

  // 场景 3：英文界面原生 ContextMeter 同样精准识别
  const docEn = {
    querySelectorAll: (sel) => {
      if (sel.includes('aria-haspopup="dialog"')) return [nativeEnMeter];
      return [nativeEnMeter];
    },
  };
  assert.equal(mod.readContextPercent(docEn, fakeWin), 37);
});

test("createAutoCompactController prevents repeated /acompact loops until occupancy drops", async () => {
  const { readFileSync } = await import("node:fs");
  const { runInNewContext } = await import("node:vm");
  const src = readFileSync(new URL("./client.js", import.meta.url), "utf8");
  let modMap = null;
  runInNewContext(src, {
    window: { __ModuleLoader__: { load: (m) => { modMap = m; } } },
    setTimeout,
    clearTimeout,
  });
  const mod = modMap.factory(() => null);
  const ctrl = mod.createAutoCompactController({ sweetSpot: 65, resetPct: 60, cooldownMs: 90_000 });

  // 首次达到 68% 触发一次
  assert.equal(
    ctrl.evaluate({ sessionId: "s1", pct: 68, autoEnabled: true, backendManaged: false, busy: false, now: 100_000 }),
    true,
  );
  // 即使过了 10 分钟，由于 /acompact 后未发新消息 pct 仍停在 68%，绝不死循环重复触发
  assert.equal(
    ctrl.evaluate({ sessionId: "s1", pct: 68, autoEnabled: true, backendManaged: false, busy: false, now: 700_000 }),
    false,
  );
  // 切到另一会话 s2 若确实达到 70% 且已过冷却可独立触发
  assert.equal(
    ctrl.evaluate({ sessionId: "s2", pct: 70, autoEnabled: true, backendManaged: false, busy: false, now: 800_000 }),
    true,
  );
  // s1 收到新轮次上下文回落至 18% 后自动解锁，后续再次涨到 66% 才允许再次触发
  assert.equal(
    ctrl.evaluate({ sessionId: "s1", pct: 18, autoEnabled: true, backendManaged: false, busy: false, now: 850_000 }),
    false,
  );
  assert.equal(ctrl.isLocked("s1"), false);
  assert.equal(
    ctrl.evaluate({ sessionId: "s1", pct: 66, autoEnabled: true, backendManaged: false, busy: false, now: 950_000 }),
    true,
  );
  // 刷新页面后末尾已有 Session Compacted 时，直接锁定不重复压缩
  assert.equal(
    ctrl.evaluate({ sessionId: "s3", pct: 72, autoEnabled: true, backendManaged: false, busy: false, tailAlreadyCompacted: true, now: 1_200_000 }),
    false,
  );
  assert.equal(ctrl.isLocked("s3"), true);
});

test("auto-compact never fires while the composer holds an unsent draft", async () => {
  const { readFileSync } = await import("node:fs");
  const { runInNewContext } = await import("node:vm");
  const src = readFileSync(new URL("./client.js", import.meta.url), "utf8");
  let modMap = null;
  runInNewContext(src, {
    window: { __ModuleLoader__: { load: (m) => { modMap = m; } } },
    setTimeout,
    clearTimeout,
  });
  const mod = modMap.factory(() => null);

  assert.equal(mod.composerHasDraft(null), false);
  assert.equal(mod.composerHasDraft({ value: "" }), false);
  assert.equal(mod.composerHasDraft({ value: "  \n" }), false);
  assert.equal(mod.composerHasDraft({ value: "写到一半的话" }), true);
  assert.equal(mod.composerHasDraft({ innerText: "\u200b" }), false);
  assert.equal(mod.composerHasDraft({ innerText: "富文本草稿" }), true);
  assert.equal(mod.shouldSubmitComposerCommand({ connected: true, sameInput: true, sameSession: true, generationCurrent: true, attachmentsUnchanged: true, actualText: " /compact\n", expectedText: "/compact" }), true);
  for (const change of [{ sameInput: false }, { sameSession: false }, { generationCurrent: false }, { attachmentsUnchanged: false }, { connected: false }, { actualText: "用户恢复的草稿" }]) {
    assert.equal(mod.shouldSubmitComposerCommand({ connected: true, sameInput: true, sameSession: true, generationCurrent: true, attachmentsUnchanged: true, actualText: "/compact", expectedText: "/compact", ...change }), false);
  }

  const ctrl = mod.createAutoCompactController({ sweetSpot: 65, resetPct: 60, cooldownMs: 90_000 });
  const base = { sessionId: "s1", pct: 70, autoEnabled: true, backendManaged: false, busy: false };
  // 有草稿时不触发，也不锁会话
  assert.equal(ctrl.evaluate({ ...base, hasDraft: true, now: 100_000 }), false);
  assert.equal(ctrl.isLocked("s1"), false);
  // 草稿发出/清空后恢复正常触发
  assert.equal(ctrl.evaluate({ ...base, hasDraft: false, now: 102_500 }), true);
});

test("computeWorkspacePinOperation and reconcileMoves keep pinned workspaces on top accurately", () => {
  const applyMoves = (order, moves) => {
    const arr = [...order];
    for (const m of moves) {
      const without = arr.filter((x) => x !== m.id);
      const at = m.beforeId === undefined ? without.length : without.indexOf(m.beforeId);
      arr.splice(0, arr.length, ...without.slice(0, at), m.id, ...without.slice(at));
    }
    return arr;
  };

  // 1) 置顶 w3 -> 移至第 1 位
  const r1 = computeWorkspacePinOperation({ currentOrder: ["w1", "w2", "w3", "w4"], pinnedIds: [], targetId: "w3", action: "toggle" });
  assert.equal(r1.ok, true);
  assert.equal(r1.pinned, true);
  assert.deepEqual(r1.pinnedIds, ["w3"]);
  assert.deepEqual(applyMoves(["w1", "w2", "w3", "w4"], r1.moves), ["w3", "w1", "w2", "w4"]);

  // 2) 再置顶 w4 -> w4 成为第 1 位，w3 紧随其后第 2 位
  const r2 = computeWorkspacePinOperation({ currentOrder: ["w3", "w1", "w2", "w4"], pinnedIds: ["w3"], targetId: "w4", action: "toggle" });
  assert.deepEqual(r2.pinnedIds, ["w4", "w3"]);
  assert.deepEqual(applyMoves(["w3", "w1", "w2", "w4"], r2.moves), ["w4", "w3", "w1", "w2"]);

  // 3) 把置顶第 2 位的 w3 移到最顶 -> [w3, w4, w1, w2]
  const r3 = computeWorkspacePinOperation({ currentOrder: ["w4", "w3", "w1", "w2"], pinnedIds: ["w4", "w3"], targetId: "w3", action: "move-top" });
  assert.deepEqual(r3.pinnedIds, ["w3", "w4"]);
  assert.deepEqual(applyMoves(["w4", "w3", "w1", "w2"], r3.moves), ["w3", "w4", "w1", "w2"]);

  // 4) 取消置顶 w3 -> 留在剩余置顶 w4 之后的非置顶第 1 位 [w4, w3, w1, w2]
  const r4 = computeWorkspacePinOperation({ currentOrder: ["w3", "w4", "w1", "w2"], pinnedIds: ["w3", "w4"], targetId: "w3", action: "unpin" });
  assert.equal(r4.pinned, false);
  assert.deepEqual(r4.pinnedIds, ["w4"]);
  assert.deepEqual(applyMoves(["w3", "w4", "w1", "w2"], r4.moves), ["w4", "w3", "w1", "w2"]);

  // 5) 新建项目 wNew 被插到最前面时，reconcile 把已置顶项目拉回顶部且保持未置顶顺序
  const recMoves = computeWorkspaceReconcileMoves({ currentOrder: ["wNew", "w4", "w3", "w1", "w2"], pinnedIds: ["w4"] });
  assert.deepEqual(applyMoves(["wNew", "w4", "w3", "w1", "w2"], recMoves), ["w4", "wNew", "w3", "w1", "w2"]);

  // 6) 封板沉底：把普通项目 w1 直接落到最底 -> [w4, w3, w2, w1]
  const r5 = computeWorkspacePinOperation({ currentOrder: ["w4", "w3", "w1", "w2"], pinnedIds: ["w4"], archivedIds: [], targetId: "w1", action: "archive" });
  assert.equal(r5.ok, true);
  assert.equal(r5.pinned, false);
  assert.equal(r5.archived, true);
  assert.deepEqual(r5.pinnedIds, ["w4"]);
  assert.deepEqual(r5.archivedIds, ["w1"]);
  assert.deepEqual(applyMoves(["w4", "w3", "w1", "w2"], r5.moves), ["w4", "w3", "w2", "w1"]);

  // 7) 把正在置顶的 w4 直接封板沉底 -> 自动取消置顶并落到最后一位（已有封板 w1 之后）
  const r6 = computeWorkspacePinOperation({ currentOrder: ["w4", "w3", "w2", "w1"], pinnedIds: ["w4"], archivedIds: ["w1"], targetId: "w4", action: "toggle-archive" });
  assert.equal(r6.pinned, false);
  assert.equal(r6.archived, true);
  assert.deepEqual(r6.pinnedIds, []);
  assert.deepEqual(r6.archivedIds, ["w1", "w4"]);
  assert.deepEqual(applyMoves(["w4", "w3", "w2", "w1"], r6.moves), ["w3", "w2", "w1", "w4"]);

  // 8) 把已封板但不在最底的 w1 移到最底 -> [w3, w2, w4, w1]
  const r7 = computeWorkspacePinOperation({ currentOrder: ["w3", "w2", "w1", "w4"], pinnedIds: [], archivedIds: ["w1", "w4"], targetId: "w1", action: "move-bottom" });
  assert.deepEqual(r7.archivedIds, ["w4", "w1"]);
  assert.deepEqual(applyMoves(["w3", "w2", "w1", "w4"], r7.moves), ["w3", "w2", "w4", "w1"]);

  // 9) 取消封板 w1 -> 恢复到置顶区之后的普通区第 1 位，剩余封板 w4 仍稳居最底
  const r8 = computeWorkspacePinOperation({ currentOrder: ["w3", "w2", "w4", "w1"], pinnedIds: ["w3"], archivedIds: ["w4", "w1"], targetId: "w1", action: "unarchive" });
  assert.equal(r8.archived, false);
  assert.deepEqual(r8.archivedIds, ["w4"]);
  assert.deepEqual(applyMoves(["w3", "w2", "w4", "w1"], r8.moves), ["w3", "w1", "w2", "w4"]);

  // 10) 三段式 reconcile：新建项目或乱序时同时守护顶部置顶与底部封板，不打乱中间普通项目顺序
  const triMoves = computeWorkspaceReconcileMoves({
    currentOrder: ["wNew", "w4", "w3", "w2", "w1"],
    pinnedIds: ["w3"],
    archivedIds: ["w4", "w1"],
  });
  assert.deepEqual(applyMoves(["wNew", "w4", "w3", "w2", "w1"], triMoves), ["w3", "wNew", "w2", "w4", "w1"]);
});

test("handleWorkspacePinsRequest persists pins, calls workspaceRegistry.insertBefore, and guards origin", async () => {
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const tempDir = mkdtempSync(join(tmpdir(), "dfr-ws-pins-"));
  const storeFile = join(tempDir, "pinned-workspaces.json");
  try {
    let order = ["w1", "w2", "w3"];
    const titles = { w1: "项目一", w2: "项目二", w3: "项目三" };
    const fakeRegistry = {
      list: () => order.map((id) => ({ id, title: titles[id], path: `/tmp/${id}` })),
      insertBefore: async (id, beforeId) => {
        const without = order.filter((x) => x !== id);
        const at = beforeId === undefined ? without.length : without.indexOf(beforeId);
        order = [...without.slice(0, at), id, ...without.slice(at)];
        return order;
      },
    };
    const makeRes = () => {
      let status = 0;
      let body = "";
      return {
        writeHead(c) { status = c; },
        end(s = "") { body += String(s); },
        get status() { return status; },
        get json() { return JSON.parse(body); },
      };
    };

    // 跨站 403 拒绝
    const r403 = makeRes();
    await handleWorkspacePinsRequest({ method: "GET", headers: { origin: "https://evil.example" } }, r403, { workspaceRegistry: fakeRegistry, storeFile });
    assert.equal(r403.status, 403);

    // POST toggle 置顶 w3
    const reqPost = Readable.from([JSON.stringify({ workspaceId: "w3", action: "toggle" })]);
    reqPost.method = "POST";
    reqPost.headers = { origin: "http://127.0.0.1:54256" };
    const rPost = makeRes();
    await handleWorkspacePinsRequest(reqPost, rPost, { workspaceRegistry: fakeRegistry, storeFile });
    assert.equal(rPost.status, 200);
    assert.equal(rPost.json.ok, true);
    assert.equal(rPost.json.pinned, true);
    assert.deepEqual(rPost.json.pinnedIds, ["w3"]);
    assert.deepEqual(order, ["w3", "w1", "w2"]);
    assert.deepEqual(readPinnedWorkspaceIds(storeFile), ["w3"]);

    // GET 读取重启后依然持久存在
    const rGet = makeRes();
    await handleWorkspacePinsRequest({ method: "GET", headers: { origin: "http://127.0.0.1:54256" } }, rGet, { workspaceRegistry: fakeRegistry, storeFile });
    assert.equal(rGet.status, 200);
    assert.deepEqual(rGet.json.pinnedIds, ["w3"]);
    assert.deepEqual(rGet.json.archivedIds, []);

    // POST archive 封板沉底 w1 -> 移到最底并持久化
    const reqArch = Readable.from([JSON.stringify({ workspaceId: "w1", action: "archive" })]);
    reqArch.method = "POST";
    reqArch.headers = { origin: "http://127.0.0.1:54256" };
    const rArch = makeRes();
    await handleWorkspacePinsRequest(reqArch, rArch, { workspaceRegistry: fakeRegistry, storeFile });
    assert.equal(rArch.status, 200);
    assert.equal(rArch.json.ok, true);
    assert.equal(rArch.json.archived, true);
    assert.deepEqual(rArch.json.pinnedIds, ["w3"]);
    assert.deepEqual(rArch.json.archivedIds, ["w1"]);
    assert.deepEqual(order, ["w3", "w2", "w1"]);
    assert.deepEqual(readWorkspacePinState(storeFile), { pinnedIds: ["w3"], archivedIds: ["w1"] });
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("installWorkspacePinController registers native workspace context menu and marks pinned rows without mutating React children", async () => {
  const { readFileSync } = await import("node:fs");
  const { runInNewContext } = await import("node:vm");
  const src = readFileSync(new URL("./client.js", import.meta.url), "utf8");
  let modMap = null;
  runInNewContext(src, {
    window: { __ModuleLoader__: { load: (m) => { modMap = m; } } },
    setTimeout,
    clearTimeout,
  });
  const mod = modMap.factory(() => null);

  const makeRow = (wsId) => {
    const attrs = new Map([["data-row-key", `workspace:${wsId}`]]);
    return {
      children: [],
      getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null),
      setAttribute: (k, v) => attrs.set(k, String(v)),
      hasAttribute: (k) => attrs.has(k),
      removeAttribute: (k) => attrs.delete(k),
      getBoundingClientRect: () => ({ left: 8, right: 240, top: 60, height: 32, width: 232 }),
    };
  };
  const row1 = makeRow("w1");
  const row2 = makeRow("w2");
  const row3 = makeRow("w3");
  const row4 = makeRow("w4");
  const row5 = makeRow("w5");

  const bodyChildren = [];
  const fakeDoc = {
    body: { appendChild: (el) => bodyChildren.push(el) },
    createElement: (tag) => ({
      tagName: tag.toUpperCase(),
      style: {},
      setAttribute() {},
      addEventListener() {},
      appendChild() {},
      remove() {},
    }),
    getElementById: () => null,
    querySelectorAll: () => [row1, row2, row3, row4, row5],
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  const fakeWin = {
    location: { origin: "http://127.0.0.1:54256" },
    addEventListener: () => {},
    removeEventListener: () => {},
    localStorage: { getItem: () => null, setItem: () => {} },
  };

  let registeredMenu = null;
  const fakeCtx = {
    workspaces: {
      list: {
        getSnapshot: () => ({
          items: [
            { workspaceId: "w1", title: "项目一", path: "/tmp/w1" },
            { workspaceId: "w2", title: "项目二", path: "/tmp/w2" },
            { workspaceId: "w3", title: "项目三", path: "/tmp/w3" },
            { workspaceId: "w4", title: "项目四", path: "/tmp/w4" },
            { workspaceId: "w5", title: "项目五", path: "/tmp/w5" },
          ],
        }),
        subscribe: () => () => {},
      },
      insertBefore: async () => {},
    },
    contextMenus: {
      register: (def) => {
        registeredMenu = def;
        return () => {};
      },
    },
  };

  const fakeFetch = async (_url, init) => {
    if (!init || init.method === "GET") {
      return { ok: true, status: 200, json: async () => ({ ok: true, pinnedIds: ["w1", "w2"], archivedIds: ["w4", "w5"] }) };
    }
    return { ok: true, status: 200, json: async () => ({ ok: true, pinnedIds: ["w1", "w2"], archivedIds: ["w4", "w5"], pinned: true, archived: false, appliedOnHost: true }) };
  };

  const ctrl = mod.installWorkspacePinController(fakeCtx, {
    document: fakeDoc,
    window: fakeWin,
    fetch: fakeFetch,
    showToast: () => {},
    apiOrigin: "http://127.0.0.1:54256",
  });
  await new Promise((r) => setTimeout(r, 20));

  assert.equal(bodyChildren.length, 1, "should mount single floating action container on document.body");
  assert.equal(row1.getAttribute("data-dfr-ws-pinned"), "1");
  assert.equal(row1.hasAttribute("data-dfr-ws-pinned-last"), false);
  assert.equal(row2.getAttribute("data-dfr-ws-pinned"), "1");
  assert.equal(row2.getAttribute("data-dfr-ws-pinned-last"), "1");
  assert.equal(row3.hasAttribute("data-dfr-ws-pinned"), false);
  assert.equal(row3.hasAttribute("data-dfr-ws-archived"), false);
  assert.equal(row4.getAttribute("data-dfr-ws-archived"), "1");
  assert.equal(row4.getAttribute("data-dfr-ws-archived-first"), "1");
  assert.equal(row5.getAttribute("data-dfr-ws-archived"), "1");
  assert.equal(row5.hasAttribute("data-dfr-ws-archived-first"), false);
  assert.equal(row1.children.length, 0, "must never inject child DOM nodes inside React-managed workspace rows");

  assert.ok(registeredMenu && registeredMenu.target === "workspace");
  const w3Items = registeredMenu.resolve({ workspaceId: "w3", displayTitle: "项目三" });
  assert.deepEqual(Array.from(w3Items, (i) => i.label), ["置顶项目", "封板沉底"]);
  const w1Items = registeredMenu.resolve({ workspaceId: "w1", displayTitle: "项目一" });
  assert.deepEqual(Array.from(w1Items, (i) => i.label), ["取消置顶", "封板沉底"]);
  const w2Items = registeredMenu.resolve({ workspaceId: "w2", displayTitle: "项目二" });
  assert.deepEqual(Array.from(w2Items, (i) => i.label), ["移到最顶", "取消置顶", "封板沉底"]);
  const w4Items = registeredMenu.resolve({ workspaceId: "w4", displayTitle: "项目四" });
  assert.deepEqual(Array.from(w4Items, (i) => i.label), ["置顶项目", "移到最底", "取消封板"]);
  const w5Items = registeredMenu.resolve({ workspaceId: "w5", displayTitle: "项目五" });
  assert.deepEqual(Array.from(w5Items, (i) => i.label), ["置顶项目", "取消封板"]);

  ctrl.dispose();
  assert.equal(row4.hasAttribute("data-dfr-ws-archived"), false);
  assert.equal(row4.hasAttribute("data-dfr-ws-archived-first"), false);
});

test("createSessionAutoPinController AI回完与审批自动置顶、回复自动撤销，且绝不误撤手动置顶", async () => {
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const tmpDir = mkdtempSync(join(tmpdir(), "dfr-autopin-"));
  const storeFile = join(tmpDir, "auto-pinned-sessions.json");

  try {
    // 模拟官方 workspaceRegistry（含手动置顶 s-manual、已归档 s-archived、普通会话 s-normal）
    const pinnedList = ["s-manual"];
    const archivedSet = new Set(["s-archived"]);
    const pinCalls = [];
    const unpinCalls = [];
    const registry = {
      list: () => [
        { id: "w1", sessionIds: ["s-normal", "s-manual", "s-approval", "s-archived"] },
      ],
      get pinnedSessionIds() {
        return [...pinnedList];
      },
      get archivedSessionIds() {
        return [...archivedSet];
      },
      pinSession: async (sid) => {
        pinCalls.push(sid);
        const idx = pinnedList.indexOf(sid);
        if (idx >= 0) pinnedList.splice(idx, 1);
        pinnedList.unshift(sid);
      },
      unpinSession: async (sid) => {
        unpinCalls.push(sid);
        const idx = pinnedList.indexOf(sid);
        if (idx >= 0) pinnedList.splice(idx, 1);
      },
    };

    const listeners = new Map();
    const fakeCtx = {
      on: (eventName, fn) => {
        if (!listeners.has(eventName)) listeners.set(eventName, []);
        listeners.get(eventName).push(fn);
        return () => {
          const arr = listeners.get(eventName) || [];
          const i = arr.indexOf(fn);
          if (i >= 0) arr.splice(i, 1);
        };
      },
    };
    const emitSession = (sid, ev) => {
      for (const fn of listeners.get("session/event") || []) fn({ id: sid }, ev);
    };

    const ctrl = createSessionAutoPinController({
      getWorkspaceRegistry: () => registry,
      storeFile,
      defaultEnabled: true,
    });
    const detach = ctrl.attachEvents(fakeCtx);

    // 1. 普通会话 AI 回完 (turn/end) -> 自动置顶到最顶第 1 位
    emitSession("s-normal", { type: "turn/end", reason: { kind: "completed" } });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(pinnedList[0], "s-normal");
    assert.equal(ctrl.getSnapshot().items["s-normal"]?.autoPinned, true);
    assert.equal(ctrl.getSnapshot().items["s-normal"]?.reason, "turn_end");

    // 2. 用户在 s-normal 发送回复 (user/message) -> 自动撤销置顶还回去
    emitSession("s-normal", { type: "user/message" });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(pinnedList.includes("s-normal"), false);
    assert.equal(ctrl.getSnapshot().items["s-normal"], undefined);
    assert.deepEqual(unpinCalls, ["s-normal"]);

    // 3. 原本已手动置顶的 s-manual 回完 -> 不抢占置顶归属权，仅亮角标；用户回复后绝不误撤手动置顶
    emitSession("s-manual", { type: "turn/end", reason: { kind: "completed" } });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(ctrl.getSnapshot().items["s-manual"]?.autoPinned, false);
    emitSession("s-manual", { type: "user/message" });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(pinnedList.includes("s-manual"), true, "must never unpin user's manually pinned session");
    assert.equal(ctrl.getSnapshot().items["s-manual"], undefined);

    // 4. 审批瀑布流 approval/request -> 立刻旁路置顶，审批结果返回后自动撤销
    let resolveApproval;
    const approvalFn = listeners.get("approval/request")[0];
    const approvalResult = approvalFn(
      { agent: { session: { id: "s-approval" } } },
      () => new Promise((res) => { resolveApproval = res; }),
    );
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(pinnedList[0], "s-approval");
    assert.equal(ctrl.getSnapshot().items["s-approval"]?.reason, "approval");
    resolveApproval({ decision: "accept" });
    assert.deepEqual(await approvalResult, { decision: "accept" });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(pinnedList.includes("s-approval"), false);

    // 5. 内部临时会话、已归档会话、未知会话、用户主动取消回合均不瞎顶
    const beforePinCalls = pinCalls.length;
    emitSession("dsh-title-abc", { type: "turn/end", reason: { kind: "completed" } });
    emitSession("s-archived", { type: "turn/end", reason: { kind: "completed" } });
    emitSession("s-unknown-999", { type: "turn/end", reason: { kind: "completed" } });
    emitSession("s-normal", { type: "turn/end", reason: { kind: "cancelled" } });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(pinCalls.length, beforePinCalls);

    // 6. 提问卡 tool/call 置顶，tool/result 撤销
    emitSession("s-normal", { type: "tool/call", data: { name: "ask_user_question" } });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(pinnedList[0], "s-normal");
    assert.equal(ctrl.getSnapshot().items["s-normal"]?.reason, "question");
    emitSession("s-normal", { type: "tool/result", data: { name: "ask_user_question" } });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(pinnedList.includes("s-normal"), false);

    // 7. 用户在侧边栏手动取消某条自动置顶 -> reconcile 静默清理，不反复顶回
    emitSession("s-normal", { type: "turn/end", reason: { kind: "completed" } });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(pinnedList[0], "s-normal");
    pinnedList.splice(pinnedList.indexOf("s-normal"), 1);
    assert.equal(ctrl.reconcileWithRegistry(), true);
    assert.equal(ctrl.getSnapshot().items["s-normal"], undefined);

    detach();
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("handleAutoPinsRequest 路由鉴权与 toggle/clear 控制正常", async () => {
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const tmpDir = mkdtempSync(join(tmpdir(), "dfr-autopin-api-"));
  const storeFile = join(tmpDir, "auto-pinned-sessions.json");

  try {
    const pinned = [];
    const registry = {
      list: () => [{ id: "w1", sessionIds: ["s1"] }],
      get pinnedSessionIds() { return [...pinned]; },
      pinSession: async (sid) => { pinned.unshift(sid); },
      unpinSession: async (sid) => {
        const i = pinned.indexOf(sid);
        if (i >= 0) pinned.splice(i, 1);
      },
    };
    const ctrl = createSessionAutoPinController({ getWorkspaceRegistry: () => registry, storeFile });
    await ctrl.markNeedsAttention("s1", "turn_end");

    const callApi = async (method, body = null, origin = "http://127.0.0.1:62564") => {
      const req = Readable.from(body ? [JSON.stringify(body)] : []);
      req.method = method;
      req.headers = { host: "127.0.0.1:62564", ...(origin ? { origin } : {}) };
      let status = 0;
      let raw = "";
      const res = {
        writeHead: (code) => { status = code; },
        end: (txt) => { raw = String(txt || ""); },
      };
      await handleAutoPinsRequest(req, res, { controller: ctrl });
      return { status, json: JSON.parse(raw) };
    };

    const evil = await callApi("GET", null, "https://evil.example.com");
    assert.equal(evil.status, 403);

    const g1 = await callApi("GET");
    assert.equal(g1.status, 200);
    assert.equal(g1.json.enabled, true);
    assert.equal(g1.json.items.s1.reason, "turn_end");

    const cleared = await callApi("POST", { action: "clear" });
    assert.equal(cleared.status, 200);
    assert.equal(cleared.json.unpinnedCount, 1);
    assert.equal(pinned.length, 0);

    const toggled = await callApi("POST", { action: "disable" });
    assert.equal(toggled.json.enabled, false);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("installSessionAutoPinBadgeController 在对话行无侵入打上待回/审批角标并在撤销后清除", async () => {
  const { readFileSync } = await import("node:fs");
  const src = readFileSync(new URL("./client.js", import.meta.url), "utf8");
  let registered = null;
  const fakeWindow = {
    __ModuleLoader__: { load(spec) { registered = spec; } },
    __DSH_BOOT__: { apiOrigin: "http://127.0.0.1:62564" },
    location: { origin: "http://127.0.0.1:62564" },
  };
  new Function("window", "document", "console", src)(fakeWindow, undefined, console);
  const mod = registered.factory(() => ({}));

  const makeRow = (sid) => {
    const attrs = new Map([["data-row-key", `session:${sid}`]]);
    return {
      children: [],
      getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null),
      setAttribute: (k, v) => attrs.set(k, String(v)),
      hasAttribute: (k) => attrs.has(k),
      removeAttribute: (k) => attrs.delete(k),
    };
  };
  const r1 = makeRow("s1");
  const r2 = makeRow("s2");
  const r3 = makeRow("s3");

  let hostItems = {
    s1: { autoPinned: true, reason: "turn_end" },
    s2: { autoPinned: true, reason: "approval" },
  };
  let subCb = null;
  const fakeCtx = {
    workspaces: {
      list: {
        subscribe: (cb) => {
          subCb = cb;
          return () => {};
        },
      },
    },
  };
  const ctrl = mod.installSessionAutoPinBadgeController(fakeCtx, {
    document: {
      visibilityState: "visible",
      querySelectorAll: () => [r1, r2, r3],
      addEventListener: () => {},
      removeEventListener: () => {},
    },
    window: {
      location: { origin: "http://127.0.0.1:62564" },
      addEventListener: () => {},
      removeEventListener: () => {},
      localStorage: { getItem: () => null, setItem: () => {} },
    },
    fetch: async () => ({ ok: true, status: 200, json: async () => ({ ok: true, enabled: true, items: hostItems }) }),
    apiOrigin: "http://127.0.0.1:62564",
    pollIntervalMs: 0,
  });

  await new Promise((r) => setTimeout(r, 25));
  assert.equal(r1.getAttribute("data-dfr-autopin"), "turn_end");
  assert.equal(r1.getAttribute("data-dfr-autopin-label"), "待回");
  assert.equal(r2.getAttribute("data-dfr-autopin"), "approval");
  assert.equal(r2.getAttribute("data-dfr-autopin-label"), "审批");
  assert.equal(r3.hasAttribute("data-dfr-autopin"), false);
  assert.equal(r1.children.length, 0, "must never mutate React children inside session rows");

  // 模拟用户回复 s1 -> 后端撤销后 workspaces.list 推送触发刷新 -> 角标立刻摘除
  hostItems = { s2: { autoPinned: true, reason: "approval" } };
  subCb?.();
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(r1.hasAttribute("data-dfr-autopin"), false);
  assert.equal(r1.hasAttribute("data-dfr-autopin-label"), false);
  assert.equal(r2.getAttribute("data-dfr-autopin"), "approval");

  ctrl.dispose();
  assert.equal(r2.hasAttribute("data-dfr-autopin"), false, "dispose must clean up autopin badge attributes");
  assert.equal(r2.hasAttribute("data-dfr-autopin-label"), false);
});

test("hideDshBriefBlocks 严格豁免 <pre>/<code> 代码块、支持流式补全并在复用时恢复", async () => {
  const { readFileSync } = await import("node:fs");
  const src = readFileSync(new URL("./client.js", import.meta.url), "utf8");
  let registered = null;
  const fakeWindow = {
    __ModuleLoader__: { load(spec) { registered = spec; } },
  };
  new Function("window", "document", "console", src)(fakeWindow, undefined, console);
  const mod = registered.factory(() => ({}));

  const makeEl = (tag, text, { parent = null, ancestors = [], children = [] } = {}) => {
    const attrs = new Map();
    const el = {
      nodeType: 1,
      tagName: tag.toUpperCase(),
      textContent: text,
      style: { display: "" },
      dataset: {},
      isConnected: true,
      parentElement: parent,
      children,
      getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null),
      setAttribute: (k, v) => attrs.set(k, String(v)),
      hasAttribute: (k) => attrs.has(k),
      removeAttribute: (k) => attrs.delete(k),
      closest: (sel) => {
        const parts = sel.split(",").map((s) => s.trim().toUpperCase());
        for (const anc of [el, ...ancestors]) {
          if (parts.includes(anc.tagName)) return anc;
        }
        return null;
      },
      querySelector: (sel) => {
        const parts = sel.split(",").map((s) => s.trim().toUpperCase());
        return children.find((c) => parts.includes(c.tagName)) || null;
      },
      querySelectorAll: () => [],
    };
    return el;
  };

  // 1. Markdown 代码块与行内代码中的 dsh-brief 示例必须完整保留、禁止隐藏
  const preBlock = makeEl("pre", "");
  const codeInPre = makeEl("code", "<!-- dsh-brief\n- 代码示例\n-->", { parent: preBlock, ancestors: [preBlock] });
  const briefTagInPre = makeEl("dsh-brief", "示例", { parent: preBlock, ancestors: [preBlock] });
  const inlineCode = makeEl("code", "<dsh-brief>示例</dsh-brief>");
  const pWrappingCode = makeEl("p", "<dsh-brief>示例</dsh-brief>", { children: [inlineCode] });

  // 2. 真正的隐藏注释段落 & <dsh-brief> 标签应隐藏且保留原 textContent
  const realBriefTag = makeEl("dsh-brief", "- 真摘要");
  const streamingBriefP = makeEl("p", "<!-- dsh-brief\n- 流式半截");
  const normalP = makeEl("p", "正常回答正文");

  const docRoot = {
    isConnected: true,
    querySelectorAll: (sel) => {
      if (sel === "dsh-brief") return [briefTagInPre, realBriefTag];
      if (sel === "p") return [pWrappingCode, streamingBriefP, normalP];
      return [];
    },
  };

  mod.hideDshBriefBlocks([docRoot]);

  assert.equal(preBlock.style.display, "");
  assert.equal(codeInPre.style.display, "");
  assert.equal(briefTagInPre.style.display, "", "code/pre 内的 <dsh-brief> 不得被隐藏");
  assert.equal(pWrappingCode.style.display, "", "仅包裹 <code> 的 <p> 示例不得被隐藏");
  assert.equal(realBriefTag.style.display, "none");
  assert.equal(realBriefTag.getAttribute("aria-hidden"), "true");
  assert.equal(realBriefTag.textContent, "- 真摘要", "不得破坏原始拷贝文本");
  assert.equal(normalP.style.display, "");
  assert.equal(normalP.dataset.dshBriefDone, "1");

  // 3. 流式未闭合前缀暂不锁死，补全闭合标签后应立刻隐藏
  assert.equal(streamingBriefP.style.display, "");
  assert.equal(streamingBriefP.dataset.dshBriefDone, "0");
  streamingBriefP.textContent = "<!-- dsh-brief\n- 流式完成\n-->";
  mod.hideDshBriefBlocks([docRoot]);
  assert.equal(streamingBriefP.style.display, "none");
  assert.equal(streamingBriefP.getAttribute("data-dsh-brief-hidden"), "1");

  // 4. React DOM 复用该节点为普通正文时必须自动恢复显示
  streamingBriefP.textContent = "已复用的普通段落";
  mod.hideDshBriefBlocks([docRoot]);
  assert.equal(streamingBriefP.style.display, "");
  assert.equal(streamingBriefP.hasAttribute("data-dsh-brief-hidden"), false);
});

test("classifyMutationBatch 在流式输出时增量过滤，绝不因正文 token 或自有浮层触发全量扫描", async () => {
  const { readFileSync } = await import("node:fs");
  const src = readFileSync(new URL("./client.js", import.meta.url), "utf8");
  let registered = null;
  const fakeWindow = {
    __ModuleLoader__: { load(spec) { registered = spec; } },
  };
  new Function("window", "document", "console", src)(fakeWindow, undefined, console);
  const mod = registered.factory(() => ({}));

  const selHas = (sel, token) =>
    sel
      .split(",")
      .map((s) => s.trim())
      .includes(token);
  const mkNode = (tag, { matched = [], contained = [], ancestors = [] } = {}) => ({
    nodeType: 1,
    tagName: tag.toUpperCase(),
    closest: (sel) => {
      for (const anc of ancestors) {
        if (anc.matches?.(sel)) return anc;
      }
      return matched.some((m) => selHas(sel, m)) ? { tagName: tag.toUpperCase() } : null;
    },
    matches: (sel) => matched.some((m) => selHas(sel, m)),
    querySelector: (sel) => (contained.some((c) => selHas(sel, c)) ? { nodeType: 1 } : null),
  });

  // 1. 自有浮层（#dfr-live-drawer）和流式纯 <span> token 不得触发任何全量扫描或侧边栏重算
  const ownOverlayTarget = mkNode("div", { matched: ["#dfr-live-drawer"] });
  const streamingSpanTarget = mkNode("div", { matched: ["[data-conversation-content]"] });
  const streamingTokenSpan = mkNode("span");
  const codeTarget = mkNode("code", { ancestors: [mkNode("pre", { matched: ["pre"] })] });

  const batchIdle = mod.classifyMutationBatch([
    { type: "childList", target: ownOverlayTarget, addedNodes: [mkNode("div")], removedNodes: [] },
    { type: "childList", target: streamingSpanTarget, addedNodes: [streamingTokenSpan], removedNodes: [] },
    { type: "childList", target: codeTarget, addedNodes: [{ nodeType: 3 }], removedNodes: [] },
  ]);
  assert.equal(batchIdle.needTables, false);
  assert.equal(batchIdle.needHeal, false);
  assert.equal(batchIdle.needWsPins, false);
  assert.equal(batchIdle.tableRoots.size, 0);

  // 2. 新增表格或侧边栏行时仅精准点亮对应通道与脏子树
  const tableEl = mkNode("table", { matched: ["table"] });
  const sessionRow = mkNode("div", { matched: ['[data-row-key^="session:"]'] });
  const batchDirty = mod.classifyMutationBatch([
    { type: "childList", target: streamingSpanTarget, addedNodes: [tableEl], removedNodes: [] },
    { type: "childList", target: mkNode("div"), addedNodes: [sessionRow], removedNodes: [] },
  ]);
  assert.equal(batchDirty.needTables, true);
  assert.equal(batchDirty.tableRoots.has(tableEl), true);
  assert.equal(batchDirty.needWsPins, true);
  assert.equal(batchDirty.needHeal, false);
});

test("createSessionAutoPinController 并发竞态防护: question->result 串行清理且 inFlight 不被 reconcile 误删", async () => {
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const tmpDir = mkdtempSync(join(tmpdir(), "dfr-autopin-race-"));
  const storeFile = join(tmpDir, "auto-pinned-sessions.json");

  try {
    const pinnedList = [];
    let releasePin;
    const registry = {
      list: () => [{ id: "w1", sessionIds: ["s1"] }],
      get pinnedSessionIds() { return [...pinnedList]; },
      pinSession: async (sid) => {
        await new Promise((res) => { releasePin = res; });
        if (!pinnedList.includes(sid)) pinnedList.unshift(sid);
      },
      unpinSession: async (sid) => {
        const i = pinnedList.indexOf(sid);
        if (i >= 0) pinnedList.splice(i, 1);
      },
    };

    const listeners = new Map();
    const fakeCtx = {
      on: (eventName, fn) => {
        if (!listeners.has(eventName)) listeners.set(eventName, []);
        listeners.get(eventName).push(fn);
        return () => {};
      },
    };

    const ctrl = createSessionAutoPinController({
      getWorkspaceRegistry: () => registry,
      storeFile,
      defaultEnabled: true,
    });
    const detach = ctrl.attachEvents(fakeCtx);
    const emit = (ev) => {
      for (const fn of listeners.get("session/event") || []) fn({ id: "s1" }, ev);
    };

    // 1. 提问卡触发置顶，pinSession 正在异步执行中；立刻同步调用 reconcileWithRegistry() 不得破坏状态
    emit({ type: "tool/call", data: { name: "ask_user_question" } });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(ctrl.reconcileWithRegistry(), false, "inFlight 期间不得误删记录");

    // 2. 在 pinSession 尚未完成前，tool/result 紧接着到达 -> 必须排队在置顶完成后自动撤销，不能因旧状态未写入而漏清
    emit({ type: "tool/result", data: { name: "ask_user_question" } });
    releasePin();
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(pinnedList.includes("s1"), false, "question 结束后必须正确 unpin");
    assert.equal(ctrl.getSnapshot().items["s1"], undefined);

    // 3. 若 registry 未提供 pinnedSessionIds（为 undefined），reconcileWithRegistry 不得误删已跟踪的自动置顶
    const registryWithoutPinnedProp = {
      list: () => [{ id: "w1", sessionIds: ["s1"] }],
      pinSession: async (sid) => { pinnedList.unshift(sid); },
      unpinSession: async (sid) => {
        const i = pinnedList.indexOf(sid);
        if (i >= 0) pinnedList.splice(i, 1);
      },
    };
    const ctrl2 = createSessionAutoPinController({
      getWorkspaceRegistry: () => registryWithoutPinnedProp,
      storeFile,
    });
    await ctrl2.markNeedsAttention("s1", "turn_end");
    assert.equal(ctrl2.reconcileWithRegistry(), false);
    assert.equal(ctrl2.getSnapshot().items["s1"]?.reason, "turn_end");

    detach();
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("installSessionAutoPinBadgeController 并发刷新防丢更新且异步 inject 在卸载后不泄漏", async () => {
  const { readFileSync } = await import("node:fs");
  const src = readFileSync(new URL("./client.js", import.meta.url), "utf8");
  let registered = null;
  const fakeWindow = {
    __ModuleLoader__: { load(spec) { registered = spec; } },
    __DSH_BOOT__: { apiOrigin: "http://127.0.0.1:62564" },
    location: { origin: "http://127.0.0.1:62564" },
  };
  new Function("window", "document", "console", src)(fakeWindow, undefined, console);
  const mod = registered.factory(() => ({}));

  let fetchCount = 0;
  let releaseFirstFetch;
  let secondFetchItems = { s1: { autoPinned: true, reason: "approval" } };
  let injectCb = null;
  let subscribedCount = 0;

  const ctrl = mod.installSessionAutoPinBadgeController(
    {
      inject: (_deps, cb) => { injectCb = cb; },
    },
    {
      document: {
        visibilityState: "visible",
        querySelectorAll: () => [],
        addEventListener: () => {},
        removeEventListener: () => {},
      },
      window: {
        location: { origin: "http://127.0.0.1:62564" },
        addEventListener: () => {},
        removeEventListener: () => {},
        localStorage: { getItem: () => null, setItem: () => {} },
      },
      fetch: async () => {
        fetchCount += 1;
        if (fetchCount === 1) {
          await new Promise((r) => { releaseFirstFetch = r; });
          return { ok: true, status: 200, json: async () => ({ ok: true, items: {} }) };
        }
        return { ok: true, status: 200, json: async () => ({ ok: true, items: secondFetchItems }) };
      },
      pollIntervalMs: 0,
    },
  );

  // 第 1 次请求在途时触发第 2 次刷新 -> 完成后必须自动补拉第 2 次最新快照
  await new Promise((r) => setTimeout(r, 10));
  void ctrl.refresh();
  releaseFirstFetch();
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(fetchCount, 2);
  assert.equal(ctrl.getItems().s1?.reason, "approval");

  // 卸载后再触发延迟的 ctx.inject 回调 -> 绝不再订阅 workspaces.list
  ctrl.dispose();
  injectCb?.({
    workspaces: {
      list: {
        subscribe: () => {
          subscribedCount += 1;
          return () => {};
        },
      },
    },
  });
  assert.equal(subscribedCount, 0, "已卸载控制器不得再响应延迟的 ctx.inject");
});

test("handleViewRequest 支持常见位图预览与下载，前端同时覆盖专业图档与三维设计直开名单", () => {
  const mkRes = () => {
    let status = 0;
    let headers = {};
    let body = null;
    return {
      writeHead(code, h) {
        status = code;
        headers = h || {};
      },
      end(chunk) {
        body = chunk;
      },
      get status() { return status; },
      get headers() { return headers; },
      get body() { return body; },
    };
  };

  const cases = [
    [".png", "image/png"],
    [".jpg", "image/jpeg"],
    [".jpeg", "image/jpeg"],
    [".webp", "image/webp"],
    [".gif", "image/gif"],
    [".bmp", "image/bmp"],
    [".avif", "image/avif"],
    [".ico", "image/x-icon"],
  ];
  const fakePng = Buffer.from([0x89, 0x50, 0x4e, 0x47]);

  for (const [ext, expectedMime] of cases) {
    const res = mkRes();
    handleViewRequest(
      { method: "GET", url: `/plugins/finder-reveal/view?path=/Users/demo/sample${ext}`, headers: {} },
      res,
      {
        exists: () => true,
        stat: () => ({ isFile: () => true, size: fakePng.length }),
        readFile: () => fakePng,
      },
    );
    assert.equal(res.status, 200, `${ext} 应允许通过 /view 预览`);
    assert.equal(res.headers["Content-Type"], expectedMime);
    assert.equal(res.headers["X-Content-Type-Options"], "nosniff");
    assert.equal(Buffer.compare(res.body, fakePng), 0);
  }

  const dlRes = mkRes();
  handleViewRequest(
    { method: "GET", url: "/plugins/finder-reveal/view?path=/Users/demo/poster.png&download=1", headers: {} },
    dlRes,
    {
      exists: () => true,
      stat: () => ({ isFile: () => true, size: fakePng.length }),
      readFile: () => fakePng,
    },
  );
  assert.equal(dlRes.status, 200);
  assert.match(String(dlRes.headers["Content-Disposition"] || ""), /attachment; filename="poster\.png"/);

  const clientSrc = readFileSync(new URL("./client.js", import.meta.url), "utf8");
  const imgMatch = clientSrc.match(/const IMAGE_EXT_RE = (\/[^;]+\/[a-z]*);/);
  const extMatch = clientSrc.match(/const EXTERNAL_DOC_EXT_RE = (\/[^;]+\/[a-z]*);/);
  assert.ok(imgMatch, "client.js 应定义 IMAGE_EXT_RE");
  assert.ok(extMatch, "client.js 应定义 EXTERNAL_DOC_EXT_RE");

  const imgRe = eval(imgMatch[1]);
  const extRe = eval(extMatch[1]);
  for (const sample of ["a.png", "a.PNG", "a.jpg", "a.jpeg", "a.webp", "a.gif", "a.bmp", "a.avif", "a.ico"]) {
    assert.equal(imgRe.test(`/tmp/${sample}`), true, `${sample} 应命中内置看图弹窗`);
  }
  for (const sample of [
    "a.heic", "a.heif", "a.tif", "a.tiff", "a.psd", "a.ai", "a.eps",
    "a.3dm", "a.step", "a.stp", "a.obj", "a.glb", "a.blend", "a.csv", "a.pdf", "a.docx",
  ]) {
    assert.equal(extRe.test(`/tmp/${sample}`), true, `${sample} 应命中左键系统直开名单`);
  }
});

test("createSessionAutoPinController markViewed 与 handleAutoPinsRequest viewed 仅缩回已完成/异常自动置顶，保留审批/待选与手动置顶", async () => {
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const tmpDir = mkdtempSync(join(tmpdir(), "dfr-autopin-viewed-"));
  const storeFile = join(tmpDir, "auto-pinned-sessions.json");

  try {
    const pinnedList = ["s-manual"];
    const unpinCalls = [];
    const registry = {
      list: () => [
        { id: "w1", sessionIds: ["s-done", "s-err", "s-approval", "s-question", "s-manual"] },
      ],
      get pinnedSessionIds() { return [...pinnedList]; },
      pinSession: async (sid) => {
        const idx = pinnedList.indexOf(sid);
        if (idx >= 0) pinnedList.splice(idx, 1);
        pinnedList.unshift(sid);
      },
      unpinSession: async (sid) => {
        unpinCalls.push(sid);
        const idx = pinnedList.indexOf(sid);
        if (idx >= 0) pinnedList.splice(idx, 1);
      },
    };

    const ctrl = createSessionAutoPinController({ getWorkspaceRegistry: () => registry, storeFile });
    await ctrl.markNeedsAttention("s-done", "turn_end");
    await ctrl.markNeedsAttention("s-err", "error");
    await ctrl.markNeedsAttention("s-approval", "approval");
    await ctrl.markNeedsAttention("s-question", "question");
    await ctrl.markNeedsAttention("s-manual", "turn_end");

    // 1. 已完成(turn_end)和异常(error)会话点开看过 -> 自动缩回(unpin)
    const rDone = await ctrl.markViewed("s-done");
    assert.equal(rDone.ok, true);
    assert.equal(rDone.unpinned, true);
    assert.equal(pinnedList.includes("s-done"), false);

    // 2. 通过 HTTP POST action="viewed" 缩回异常会话
    const req = Readable.from([JSON.stringify({ action: "viewed", sessionId: "s-err" })]);
    req.method = "POST";
    req.headers = { host: "127.0.0.1:62564", origin: "http://127.0.0.1:62564" };
    let status = 0;
    let raw = "";
    const res = {
      writeHead: (code) => { status = code; },
      end: (txt) => { raw = String(txt || ""); },
    };
    await handleAutoPinsRequest(req, res, { controller: ctrl });
    assert.equal(status, 200);
    const body = JSON.parse(raw);
    assert.equal(body.ok, true);
    assert.equal(body.result.unpinned, true);
    assert.equal(pinnedList.includes("s-err"), false);

    // 3. 审批(approval)和待选(question)阻塞会话点开看过 -> 绝不缩回
    const rApp = await ctrl.markViewed("s-approval");
    assert.equal(rApp.ok, false);
    assert.equal(rApp.skipped, "reason_mismatch");
    assert.equal(pinnedList.includes("s-approval"), true);

    const rQ = await ctrl.markViewed("s-question");
    assert.equal(rQ.ok, false);
    assert.equal(rQ.skipped, "reason_mismatch");
    assert.equal(pinnedList.includes("s-question"), true);

    // 4. 手动置顶会话点开看过 -> 清角标但不取消手动置顶
    const rManual = await ctrl.markViewed("s-manual");
    assert.equal(rManual.ok, true);
    assert.equal(rManual.unpinned, false);
    assert.equal(pinnedList.includes("s-manual"), true);
    assert.equal(ctrl.getSnapshot().items["s-manual"], undefined);
    assert.deepEqual(unpinCalls, ["s-done", "s-err"]);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("client installSessionAutoPinBadgeController 点开/切离已完成自动置顶会话时自动发送 viewed，不误消审批会话", async () => {
  const clientSrc = readFileSync(new URL("./client.js", import.meta.url), "utf8");
  const start = clientSrc.indexOf("function installSessionAutoPinBadgeController(");
  const end = clientSrc.indexOf("const PLUGIN_OWNED_SELECTOR =", start);
  assert.ok(start > 0 && end > start, "应能定位 installSessionAutoPinBadgeController");

  const fnCode = `
    const AUTO_PIN_CACHE_KEY = "dfr_auto_pin_sessions_cache_v1";
    const runtimeBetterSidebar = null;
    const detectCurrentPageSessionId = () => "";
    const getApiOrigin = () => "http://127.0.0.1:62564";
    ${clientSrc.slice(start, end)}
    return installSessionAutoPinBadgeController;
  `;
  const installCtrl = new Function(fnCode)();

  const posted = [];
  let serverItems = {
    "s-done": { autoPinned: true, reason: "turn_end" },
    "s-approval": { autoPinned: true, reason: "approval" },
  };
  let activeSid = "s-done";

  const fakeFetch = async (url, init = {}) => {
    if ((init.method || "GET") === "POST") {
      const parsed = JSON.parse(init.body || "{}");
      posted.push(parsed);
      if (parsed.action === "viewed" && serverItems[parsed.sessionId]?.reason === "turn_end") {
        delete serverItems[parsed.sessionId];
      }
      return { ok: true, json: async () => ({ ok: true, items: { ...serverItems } }) };
    }
    return { ok: true, json: async () => ({ ok: true, items: { ...serverItems } }) };
  };

  const fakeWin = {
    localStorage: { getItem: () => null, setItem: () => {} },
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  const fakeDoc = {
    visibilityState: "visible",
    querySelectorAll: () => [],
    addEventListener: () => {},
    removeEventListener: () => {},
  };

  const ctrl = installCtrl({}, {
    document: fakeDoc,
    window: fakeWin,
    fetch: fakeFetch,
    pollIntervalMs: 0,
    viewDwellMs: 30,
    getActiveSessionId: () => activeSid,
  });

  await new Promise((r) => setTimeout(r, 80));
  assert.equal(posted.length, 1);
  assert.deepEqual(posted[0], { action: "viewed", sessionId: "s-done" });
  assert.equal(ctrl.getItems()["s-done"], undefined);

  // 切到审批会话并停留 -> 不应发送 viewed
  activeSid = "s-approval";
  ctrl.checkViewed();
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(posted.length, 1);
  assert.equal(ctrl.getItems()["s-approval"]?.reason, "approval");

  ctrl.dispose();
});

test("待回复与审批按 callId 集合清理，失败审批被捕获且取消置顶失败可重试", async () => {
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const tmp = mkdtempSync(join(tmpdir(), "dfr-pending-callids-"));
  const storeFile = join(tmp, "pins.json");
  const pinned = new Set();
  let failUnpin = false;
  const registry = {
    list: () => [{ id: "w", sessionIds: ["s"] }],
    get pinnedSessionIds() { return [...pinned]; },
    pinSession: async (sid) => pinned.add(sid),
    unpinSession: async (sid) => { if (failUnpin) { failUnpin = false; throw new Error("temporary"); } pinned.delete(sid); },
  };
  const listeners = new Map();
  const ctx = { on(name, fn) { listeners.set(name, fn); return () => listeners.delete(name); } };
  const ctrl = createSessionAutoPinController({ getWorkspaceRegistry: () => registry, storeFile });
  ctrl.attachEvents(ctx);
  const emit = (event) => listeners.get("session/event")({ id: "s" }, event);
  const wait = () => new Promise((resolve) => setTimeout(resolve, 20));
  try {
    emit({ type: "tool/call", data: { name: "ask_user_question", callId: "q1" } });
    emit({ type: "tool/call", data: { name: "ask_user_question", callId: "q2" } });
    await wait();
    emit({ type: "tool/result", data: { name: "ask_user_question" } });
    await wait();
    assert.deepEqual(ctrl.getSnapshot().items.s.pendingCallIds, ["q1", "q2"]);
    emit({ type: "tool/result", data: { callId: "q1" } });
    await wait();
    assert.equal(ctrl.getSnapshot().items.s.reason, "question");
    assert.deepEqual(ctrl.getSnapshot().items.s.pendingCallIds, ["q2"]);
    emit({ type: "turn/end", reason: { kind: "completed" } });
    await wait();
    assert.equal(ctrl.getSnapshot().items.s.reason, "question");
    emit({ type: "tool/result", data: { callId: "q2" } });
    await wait();
    assert.equal(ctrl.getSnapshot().items.s, undefined);

    let resolveOne, rejectTwo;
    const approval = listeners.get("approval/request");
    const one = approval({ id: "a1", sessionId: "s" }, () => new Promise((resolve) => { resolveOne = resolve; }));
    const two = approval({ id: "a2", sessionId: "s" }, () => new Promise((_resolve, reject) => { rejectTwo = reject; }));
    await wait();
    resolveOne("ok");
    await one;
    await wait();
    assert.deepEqual(ctrl.getSnapshot().items.s.pendingApprovalIds, ["a2"]);
    rejectTwo(new Error("denied"));
    await assert.rejects(two, /denied/);
    await wait();
    assert.equal(ctrl.getSnapshot().items.s, undefined);

    approval({ id: "sync", sessionId: "s" }, () => "done");
    await wait();
    assert.equal(ctrl.getSnapshot().items.s, undefined);
    assert.throws(() => approval({ id: "throw", sessionId: "s" }, () => { throw new Error("sync failure"); }), /sync failure/);
    await wait();
    assert.equal(ctrl.getSnapshot().items.s, undefined);

    await ctrl.markNeedsAttention("s", "turn_end");
    failUnpin = true;
    const failed = await ctrl.markViewed("s");
    assert.equal(failed.ok, false);
    assert.equal(failed.skipped, "unpin_failed");
    assert.equal(ctrl.getSnapshot().items.s.pendingUnpin, true);
    const retried = await ctrl.markViewed("s");
    assert.equal(retried.ok, true);
    assert.equal(pinned.has("s"), false);
  } finally { rmSync(tmp, { recursive: true, force: true }); }
});

test("handleShareRequest 校验方法、Origin、模式、存在性及敏感路径/软链逃逸拦截", async () => {
  const mockRes = () => {
    let status = 0;
    let body = "";
    return {
      writeHead(code) { status = code; },
      end(chunk) { body = String(chunk || ""); },
      get status() { return status; },
      get json() { return JSON.parse(body); },
    };
  };

  let called = 0;
  const runShare = async () => { called += 1; return { ok: true }; };

  const rMethod = mockRes();
  await handleShareRequest({ method: "GET", url: "/plugins/finder-reveal/share?path=/tmp/a.txt", headers: {} }, rMethod, { runShare });
  assert.equal(rMethod.status, 405);

  const rOrigin = mockRes();
  await handleShareRequest({ method: "POST", url: "/plugins/finder-reveal/share?path=/tmp/a.txt", headers: { origin: "https://evil.example" } }, rOrigin, { runShare });
  assert.equal(rOrigin.status, 403);

  const rNullOrigin = mockRes();
  await handleShareRequest({ method: "POST", url: "/plugins/finder-reveal/share?path=/tmp/a.txt", headers: { origin: "null" } }, rNullOrigin, { runShare });
  assert.equal(rNullOrigin.status, 403);

  const rMode = mockRes();
  await handleShareRequest({ method: "POST", url: "/plugins/finder-reveal/share?path=/tmp/a.txt&mode=unknown", headers: {} }, rMode, { runShare });
  assert.equal(rMode.status, 400);

  const rEmpty = mockRes();
  await handleShareRequest({ method: "POST", url: "/plugins/finder-reveal/share?mode=wechat", headers: {} }, rEmpty, { runShare });
  assert.equal(rEmpty.status, 400);

  const rMissing = mockRes();
  await handleShareRequest({ method: "POST", url: "/plugins/finder-reveal/share?path=/Users/demo/nope.txt&mode=wechat", headers: {} }, rMissing, {
    exists: () => false,
    runShare,
  });
  assert.equal(rMissing.status, 404);

  const rSecret = mockRes();
  const secretPath = join(homedir(), ".ssh", "id_ed25519");
  await handleShareRequest({ method: "POST", url: `/plugins/finder-reveal/share?path=${encodeURIComponent(secretPath)}&mode=wechat`, headers: {} }, rSecret, {
    exists: () => true,
    stat: () => ({ isDirectory: () => false }),
    runShare,
  });
  assert.equal(rSecret.status, 403);

  const rSymlink = mockRes();
  await handleShareRequest({ method: "POST", url: "/plugins/finder-reveal/share?path=%2FUsers%2Fdemo%2Fbenign.txt&mode=wechat", headers: {} }, rSymlink, {
    exists: () => true,
    stat: () => ({ isDirectory: () => false }),
    lstat: () => ({ isSymbolicLink: () => true }),
    realpath: () => secretPath,
    runShare,
  });
  assert.equal(rSymlink.status, 403);
  assert.equal(called, 0);
});

test("handleShareRequest 支持普通文件三种模式分发，且文件夹发微信自动打包至临时目录不污染源目录", async () => {
  const mockRes = () => {
    let status = 0;
    let body = "";
    return {
      writeHead(code) { status = code; },
      end(chunk) { body = String(chunk || ""); },
      get status() { return status; },
      get json() { return JSON.parse(body); },
    };
  };

  const calls = [];
  for (const mode of SHARE_MODES) {
    const res = mockRes();
    await handleShareRequest(
      { method: "POST", url: `/plugins/finder-reveal/share?path=%2FUsers%2Fdemo%2Freport.pdf&mode=${mode}`, headers: { origin: "http://127.0.0.1:3000" } },
      res,
      {
        exists: () => true,
        stat: () => ({ isDirectory: () => false }),
        runShare: async (p, m) => { calls.push({ p, m }); return { ok: true, mode: m }; },
      },
    );
    assert.equal(res.status, 200);
    assert.equal(res.json.ok, true);
    assert.equal(res.json.mode, mode);
    assert.equal(res.json.zipped, false);
    assert.equal(res.json.sharedPath, "/Users/demo/report.pdf");
  }
  assert.deepEqual(calls, [
    { p: "/Users/demo/report.pdf", m: "wechat" },
    { p: "/Users/demo/report.pdf", m: "system" },
    { p: "/Users/demo/report.pdf", m: "copy-file" },
  ]);

  const sandbox = mkdtempSync(join(tmpdir(), "dsh-share-test-"));
  try {
    const srcDir = join(sandbox, "项目文档");
    const tempBase = join(sandbox, "share-tmp");
    const staleDir = join(tempBase, "old-task");
    const { mkdirSync, readdirSync, existsSync, utimesSync } = await import("node:fs");
    mkdirSync(srcDir, { recursive: true });
    mkdirSync(staleDir, { recursive: true });
    utimesSync(staleDir, new Date(0), new Date(0));
    writeFileSync(join(srcDir, "说明.txt"), "hello", "utf8");

    const zipCalls = [];
    const shareCalls = [];
    const res = mockRes();
    await handleShareRequest(
      { method: "POST", url: `/plugins/finder-reveal/share?path=${encodeURIComponent(srcDir)}&mode=wechat`, headers: {} },
      res,
      {
        tempBaseDir: tempBase,
        now: 1700000000000,
        runZip: async (from, to) => {
          zipCalls.push({ from, to });
          writeFileSync(to, "PKmock");
          return { ok: true };
        },
        runShare: async (p, m) => {
          shareCalls.push({ p, m });
          return { ok: true, mode: m };
        },
      },
    );
    assert.equal(res.status, 200);
    assert.equal(res.json.ok, true);
    assert.equal(res.json.zipped, true);
    assert.equal(res.json.zipName, "项目文档.zip");
    assert.equal(zipCalls.length, 1);
    assert.ok(res.json.sharedPath.startsWith(tempBase));
    assert.ok(res.json.sharedPath.endsWith("项目文档.zip"));
    assert.deepEqual(shareCalls, [{ p: res.json.sharedPath, m: "wechat" }]);
    assert.deepEqual(readdirSync(srcDir), ["说明.txt"]);
    assert.equal(existsSync(staleDir), false);
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
});

test("mountFinderRoutes 将 /plugins/finder-reveal/share 挂入连接准入闸门", async () => {
  const routes = new Map();
  let admitted = false;
  const services = {
    webServer: { register: (def) => { routes.set(def.path, def); return () => routes.delete(def.path); } },
    commands: { register: () => () => {}, list: () => [] },
    connection: { requestRejection: () => (admitted ? undefined : 401) },
  };
  const cleanups = [];
  apply({
    ...services,
    get: (k) => services[k],
    effect: (fn) => { const off = fn(); if (typeof off === "function") cleanups.push(off); },
  });
  try {
    const shareRoute = routes.get("/plugins/finder-reveal/share");
    assert.ok(shareRoute, "share route should be registered");
    assert.equal(shareRoute.kind, "exact");
    let status = 0;
    const res = { writeHead: (c) => { status = c; }, end: () => {} };
    await shareRoute.handler({ method: "POST", url: "/plugins/finder-reveal/share?path=/tmp/x", headers: {} }, res);
    assert.equal(status, 401);
  } finally {
    for (const off of cleanups.reverse()) off();
  }
});

test("share-bridge 哈希缓存稳定性、过期临时目录清理与微信扩展检测 mock", async () => {
  const srcContent = Buffer.from("print(\"hello\")");
  const a = computeShareBinaryPath("/fake/macos-share.swift", "/tmp/cache-a", { readFile: () => srcContent });
  const b = computeShareBinaryPath("/fake/macos-share.swift", "/tmp/cache-a", { readFile: () => srcContent });
  const c = computeShareBinaryPath("/fake/macos-share.swift", "/tmp/cache-a", { readFile: () => Buffer.from("changed") });
  assert.equal(a.hash.length, 12);
  assert.equal(a.binPath, b.binPath);
  assert.notEqual(a.binPath, c.binPath);

  const built = [];
  const cached = await ensureMacShareBinary({
    swiftSourcePath: "/fake/macos-share.swift",
    cacheDir: "/tmp/cache-a",
    readFile: () => srcContent,
    exists: (p) => p === a.binPath,
    execFileFn: (...args) => { built.push(args); },
  });
  assert.equal(cached.ok, true);
  assert.equal(cached.cached, true);
  assert.equal(built.length, 0);

  let failBuildUnlinked = "";
  const failedBuild = await ensureMacShareBinary({
    swiftSourcePath: "/fake/macos-share.swift",
    cacheDir: "/tmp/cache-miss",
    readFile: () => srcContent,
    exists: () => false,
    mkdir: () => {},
    unlink: (p) => { failBuildUnlinked = p; },
    execFileFn: (_cmd, _args, _opts, cb) => cb(new Error("no swiftc"), "", "swiftc missing"),
  });
  assert.equal(failedBuild.ok, false);
  assert.equal(failedBuild.fallbackJxa, true);
  assert.ok(failBuildUnlinked.endsWith(".tmp"));

  const removed = [];
  const count = cleanupExpiredShareTempDirs("/tmp/share-base", {
    exists: () => true,
    readdir: () => ["expired", "fresh", "file.txt"],
    stat: (p) => ({
      isDirectory: () => !p.endsWith("file.txt"),
      mtimeMs: p.endsWith("expired") ? 0 : 10_000,
    }),
    rm: (p) => removed.push(p),
    maxAgeMs: 5_000,
    now: 10_500,
  });
  assert.equal(count, 1);
  assert.deepEqual(removed, ["/tmp/share-base/expired"]);

  const notInstalled = await ensureWeChatShareExtensionEnabled({ exists: () => false });
  assert.equal(notInstalled.ok, false);
  assert.ok(notInstalled.error.includes("WeChat.app"));

  const cmds = [];
  const enabledOk = await ensureWeChatShareExtensionEnabled({
    exists: () => true,
    execFileFn: (cmd, args, _opts, cb) => {
      cmds.push([cmd, ...args]);
      if (args[0] === "-m") cb(null, `-    ${WECHAT_SHARE_EXTENSION_ID}(1.0)\n`, "");
      else cb(null, "", "");
    },
  });
  assert.equal(enabledOk.ok, true);
  assert.equal(enabledOk.enabledNow, true);
  assert.deepEqual(cmds, [
    ["pluginkit", "-m", "-i", WECHAT_SHARE_EXTENSION_ID],
    ["pluginkit", "-e", "use", "-i", WECHAT_SHARE_EXTENSION_ID],
  ]);

  const already = await ensureWeChatShareExtensionEnabled({
    exists: () => true,
    execFileFn: (_cmd, _args, _opts, cb) => cb(null, `+    ${WECHAT_SHARE_EXTENSION_ID}(1.0)\n`, ""),
  });
  assert.equal(already.ok, true);
  assert.equal(already.alreadyEnabled, true);

  const nonDarwin = await defaultRunShare("/tmp/a.txt", "wechat", { platform: "linux" });
  assert.equal(nonDarwin.ok, false);
  assert.ok(nonDarwin.error.includes("macOS"));
});

test("createShareZipForDirectory 在独立临时目录生成干净 ZIP 名并在失败时回滚", async () => {
  const mkDirs = [];
  const removed = [];
  const okRes = await createShareZipForDirectory("/Users/demo/方案资料", {
    tempBaseDir: "/tmp/dfr-share",
    exists: () => false,
    mkdir: (p) => mkDirs.push(p),
    rm: (p) => removed.push(p),
    now: 42,
    runZip: async (_src, zipPath) => {
      assert.ok(zipPath.endsWith("/方案资料.zip"));
      return { ok: true };
    },
  });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.zipName, "方案资料.zip");
  assert.equal(mkDirs.length, 1);
  assert.equal(removed.length, 0);

  const failRes = await createShareZipForDirectory("/Users/demo/坏目录", {
    tempBaseDir: "/tmp/dfr-share",
    exists: () => false,
    mkdir: () => {},
    rm: (p) => removed.push(p),
    now: 43,
    runZip: async () => ({ ok: false, error: "disk full" }),
  });
  assert.equal(failRes.ok, false);
  assert.equal(removed.length, 1);
});

test("client.js 右键菜单与四类预览顶栏均挂载发微信/系统分享/复制文件入口", async () => {
  const src = readFileSync(new URL("./client.js", import.meta.url), "utf8");
  const vm = await import("node:vm");
  let loaded = null;
  const makeEl = (tag) => {
    const el = {
      tagName: tag.toUpperCase(),
      id: "",
      className: "",
      textContent: "",
      title: "",
      src: "",
      style: {},
      attributes: {},
      children: [],
      listeners: new Map(),
      classList: {
        set: new Set(),
        toggle(k, force) { if (force ?? !this.set.has(k)) this.set.add(k); else this.set.delete(k); },
      },
      appendChild(child) { this.children.push(child); return child; },
      setAttribute(k, v) { this.attributes[k] = v; },
      addEventListener(type, fn) {
        if (!this.listeners.has(type)) this.listeners.set(type, []);
        this.listeners.get(type).push(fn);
      },
      removeEventListener() {},
      remove() {
        const idx = bodyChildren.indexOf(this);
        if (idx >= 0) bodyChildren.splice(idx, 1);
      },
      getBoundingClientRect() { return { width: 220, height: 240 }; },
      getContext() { return null; },
      click() {
        for (const fn of this.listeners.get("click") || []) fn({ preventDefault() {}, stopPropagation() {} });
      },
    };
    return el;
  };
  const bodyChildren = [];
  const doc = {
    body: { appendChild(el) { bodyChildren.push(el); return el; } },
    createElement: makeEl,
    getElementById(id) { return bodyChildren.find((el) => el.id === id) || null; },
    head: { appendChild() {} },
    addEventListener() {},
    removeEventListener() {},
    querySelector() { return null; },
    querySelectorAll() { return []; },
  };
  const fetchCalls = [];
  const win = {
    innerWidth: 1280,
    innerHeight: 800,
    location: { origin: "http://127.0.0.1:4321" },
    addEventListener() {},
    removeEventListener() {},
    __ModuleLoader__: { load(m) { loaded = m; } },
    __dshBananaCanvasOpenImage: () => {},
  };
  const sandbox = {
    window: win,
    document: doc,
    navigator: { clipboard: { writeText: async () => {} } },
    location: win.location,
    URL,
    EventSource: undefined,
    AbortController,
    setTimeout: (fn) => { if (typeof fn === "function") return 1; return 1; },
    clearTimeout() {},
    fetch: async (url, opts) => {
      fetchCalls.push({ url, opts });
      return { ok: true, status: 200, json: async () => ({ ok: true, zipped: false }) };
    },
  };
  vm.runInNewContext(src, sandbox);
  const mod = loaded.factory(() => ({}));

  mod.showContextMenu(10, 20, "/Users/demo/图.png");
  const menu = doc.getElementById("dsh-finder-reveal-menu");
  assert.ok(menu);
  const menuLabels = menu.children.map((c) => c.textContent).filter(Boolean);
  assert.ok(menuLabels.some((t) => t.includes("Banana")));
  assert.ok(menuLabels.some((t) => t.includes("发送到微信")));
  assert.ok(menuLabels.some((t) => t.includes("系统分享")));
  assert.ok(menuLabels.some((t) => t.includes("复制文件")));
  assert.ok(menuLabels.some((t) => t.includes("在 Finder 中显示")));
  assert.ok(menuLabels.some((t) => t.includes("用默认应用打开")));
  assert.ok(menuLabels.some((t) => t.includes("打包为 ZIP")));
  assert.ok(menuLabels.some((t) => t.includes("复制完整路径")));
  assert.ok(menu.children.some((c) => c.className === "dfr-sep"));

  const wechatBtn = menu.children.find((c) => c.textContent.includes("发送到微信"));
  wechatBtn.click();
  await new Promise((r) => setTimeout(r, 10));
  assert.ok(fetchCalls.some((c) => c.url.includes("/plugins/finder-reveal/share?") && c.url.includes("mode=wechat") && c.opts?.method === "POST"));

  for (const path of ["/Users/demo/a.html", "/Users/demo/a.png", "/Users/demo/a.stl", "/Users/demo/a.mp4", "/Users/demo/a.mp3"]) {
    mod.showPreviewModal(path);
    const modal = doc.getElementById("dsh-finder-reveal-preview-modal");
    assert.ok(modal, path);
    const box = modal.children[0];
    const bar = box.children.find((c) => c.className === "dfr-modal-bar");
    assert.ok(bar, path);
    const barLabels = bar.children.map((c) => c.textContent);
    assert.ok(barLabels.includes("💬 发微信"), path);
    assert.ok(barLabels.includes("↗️ 分享"), path);
    assert.ok(barLabels.includes("📎 复制文件"), path);
  }
});

test("handleViewRequest .xhtml?live=1 使用 CDATA 与带值属性保持 XML 合法", () => {
  const xhtml = `<?xml version="1.0" encoding="UTF-8"?><html xmlns="http://www.w3.org/1999/xhtml"><head><title>X</title></head><body><p>ok</p></body></html>`;
  const mkRes = () => {
    let status = 0;
    let headers = {};
    let body = "";
    return {
      writeHead(code, h) { status = code; headers = h || {}; },
      end(chunk) { body = String(chunk || ""); },
      get status() { return status; },
      get headers() { return headers; },
      get body() { return body; },
    };
  };

  const rx = mkRes();
  handleViewRequest(
    { method: "GET", url: "/plugins/finder-reveal/view?path=/Users/demo/page.xhtml&live=1", headers: {} },
    rx,
    {
      exists: () => true,
      stat: () => ({ isFile: () => true, size: xhtml.length, mtimeMs: 1700000000123 }),
      readFile: () => Buffer.from(xhtml, "utf8"),
    },
  );
  assert.equal(rx.status, 200);
  assert.match(rx.headers["Content-Type"], /^(?:application\/xhtml\+xml|text\/html)/);
  assert.equal(rx.headers.ETag, `W/"${xhtml.length}-1700000000123-live"`);
  assert.match(rx.body, /<script data-dfr-error-bridge="1">\/\/<!\[CDATA\[/);
  assert.match(rx.body, /\/\/\]\]><\/script>/);
  const withoutCdata = rx.body.replace(/<!\[CDATA\[[\s\S]*?\]\]>/g, "");
  assert.equal(/&&/.test(withoutCdata), false, "CDATA 外不应出现裸 && 实体");
  assert.equal(/<script\s+data-dfr-error-bridge(?:\s|>)/.test(withoutCdata), false, "XHTML 属性必须带值");

  const rh = mkRes();
  handleViewRequest(
    { method: "GET", url: "/plugins/finder-reveal/view?path=/Users/demo/page.html&live=1", headers: {} },
    rh,
    {
      exists: () => true,
      stat: () => ({ isFile: () => true, size: 64, mtimeMs: 1700000000456 }),
      readFile: () => Buffer.from("<html><head></head><body>ok</body></html>", "utf8"),
    },
  );
  assert.equal(rh.status, 200);
  assert.match(rh.body, /<script data-dfr-error-bridge>\(function\(\)/);
  assert.equal(rh.body.includes("CDATA"), false);
});

test("handleViewRequest 支持 ETag 304 协商缓存与静态大文件流式传输", async () => {
  let readCalls = 0;
  let streamCalls = 0;
  let streamDestroyed = false;
  let closeHandler = null;
  const bodyChunks = [];
  const sampleBuf = Buffer.from("STATIC-STREAM-PAYLOAD");

  const mkRes = () => ({
    status: 0,
    headers: {},
    ended: false,
    writeHead(code, h) { this.status = code; this.headers = h || {}; },
    write(chunk) { bodyChunks.push(Buffer.from(chunk)); },
    end(chunk) {
      if (chunk) bodyChunks.push(Buffer.from(chunk));
      this.ended = true;
    },
    on(evt, fn) { if (evt === "close") closeHandler = fn; },
    once() {},
    emit() {},
  });

  // 1) 命中 ETag 直接返回 304，零磁盘读取
  const r304 = mkRes();
  const expectedEtag = `W/"${sampleBuf.length}-1700000001999"`;
  handleViewRequest(
    {
      method: "GET",
      url: "/plugins/finder-reveal/view?path=/Users/demo/report.html",
      headers: { "if-none-match": expectedEtag },
    },
    r304,
    {
      exists: () => true,
      stat: () => ({ isFile: () => true, size: sampleBuf.length, mtimeMs: 1700000001999.8 }),
      readFile: () => { readCalls += 1; return sampleBuf; },
      createStream: () => { streamCalls += 1; return Readable.from([sampleBuf]); },
    },
  );
  assert.equal(r304.status, 304);
  assert.equal(r304.headers.ETag, expectedEtag);
  assert.equal(readCalls, 0);
  assert.equal(streamCalls, 0);

  // 2) ?live=1 使用带 -live 的 ETag，不与普通 ETag 混用
  const rLiveMiss = mkRes();
  handleViewRequest(
    {
      method: "GET",
      url: "/plugins/finder-reveal/view?path=/Users/demo/page.html&live=1",
      headers: { "if-none-match": expectedEtag },
    },
    rLiveMiss,
    {
      exists: () => true,
      stat: () => ({ isFile: () => true, size: sampleBuf.length, mtimeMs: 1700000001999.8 }),
      readFile: () => { readCalls += 1; return Buffer.from("<head></head>"); },
    },
  );
  assert.equal(rLiveMiss.status, 200);
  assert.equal(rLiveMiss.headers.ETag, `W/"${sampleBuf.length}-1700000001999-live"`);
  assert.equal(readCalls, 1);

  // 3) 静态文件显式流式输出，携带 Content-Length 并在 close 时销毁流
  const rStream = mkRes();
  readCalls = 0;
  let piped = false;
  handleViewRequest(
    {
      method: "GET",
      url: "/plugins/finder-reveal/view?path=/Users/demo/report.html",
      headers: {},
    },
    rStream,
    {
      exists: () => true,
      stat: () => ({ isFile: () => true, size: sampleBuf.length, mtimeMs: 1700000001999.8 }),
      readFile: () => { readCalls += 1; return sampleBuf; },
      createStream: () => {
        streamCalls += 1;
        return {
          on() {},
          destroy() { streamDestroyed = true; },
          pipe(dest) { piped = true; dest.end(sampleBuf); },
        };
      },
    },
  );
  assert.equal(rStream.status, 200);
  assert.equal(rStream.headers["Content-Length"], String(sampleBuf.length));
  assert.equal(rStream.headers.ETag, expectedEtag);
  assert.equal(piped, true);
  assert.equal(streamCalls, 1);
  assert.equal(readCalls, 0);
  closeHandler?.();
  assert.equal(streamDestroyed, true);
});

test("handleWatchRequest 事件驱动防抖监听并随插件 dispose 统一回收", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dfr-watch-dispose-"));
  const filePath = join(dir, "index.html");
  writeFileSync(filePath, "<h1>v1</h1>", "utf8");
  const cleanups = [];
  const routes = new Map();
  let watcherCb = null;
  let watcherClosed = 0;

  const ctx = {
    effect(fn) {
      const cleanup = fn();
      if (typeof cleanup === "function") cleanups.push(cleanup);
    },
    get(key) {
      if (key === "webServer") {
        return {
          register(def) {
            routes.set(def.path, def.handler);
            return () => routes.delete(def.path);
          },
        };
      }
      if (key === "connection") {
        return {
          authorize: () => true,
          requestRejection: () => null,
        };
      }
      return null;
    },
  };

  try {
    apply(ctx, { autoTitle: false, autoPinOnReply: false });
    const watchSet = new Set();
    let ended = false;
    const chunks = [];
    let currentMtime = 1000;
    const fakeReq = {
      method: "GET",
      url: `/plugins/finder-reveal/watch?path=${encodeURIComponent(filePath)}`,
      headers: { host: "127.0.0.1:3000" },
      on() {},
    };
    const fakeRes = {
      writableEnded: false,
      destroyed: false,
      writeHead() {},
      write(chunk) { chunks.push(String(chunk)); },
      end() { ended = true; this.writableEnded = true; },
      on() {},
    };

    handleWatchRequest(fakeReq, fakeRes, {
      stat: () => ({ mtimeMs: currentMtime, size: 11 }),
      watch: (_p, _opts, cb) => {
        watcherCb = cb;
        return {
          on() {},
          close() { watcherClosed += 1; },
        };
      },
      debounceMs: 20,
      fallbackPollMs: 60_000,
      watchSet,
    });

    assert.equal(watchSet.size, 1);
    assert.ok(chunks.some((c) => c.includes("event: ready")));

    currentMtime = 2000;
    watcherCb?.("change");
    watcherCb?.("change");
    await new Promise((r) => setTimeout(r, 45));
    const reloadEvents = chunks.filter((c) => c.includes("event: reload"));
    assert.equal(reloadEvents.length, 1, "连续变更事件应防抖合并");

    // 模拟重命名原子替换会重挂 watcher
    watcherCb?.("rename");
    await new Promise((r) => setTimeout(r, 45));
    assert.ok(watcherClosed >= 1, "rename 后应关闭旧 watcher 并重挂");

    for (const close of [...watchSet]) close();
    assert.equal(ended, true);
    assert.equal(watchSet.size, 0);

    // 验证通过 apply 卸载链路触发清理，routes 被摘除
    assert.ok(routes.has("/plugins/finder-reveal/watch"));
    for (const fn of cleanups.splice(0).reverse()) fn();
    assert.equal(routes.has("/plugins/finder-reveal/watch"), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("writePluginLog 在单测模式下跳过默认 runtime.log，显式 logPath 仍可落盘", () => {
  const defaultLogPath = new URL("./runtime.log", import.meta.url);
  const before = readFileSync(defaultLogPath, "utf8");
  const marker = `dfr-test-log-guard-${Date.now()}`;
  writePluginLog(marker, { check: true });
  const after = readFileSync(defaultLogPath, "utf8");
  assert.equal(after.length, before.length, "单测默认不应写入仓库 runtime.log");
  assert.equal(after.includes(marker), false);

  const dir = mkdtempSync(join(tmpdir(), "dfr-log-custom-"));
  try {
    const customLog = join(dir, "custom.log");
    writePluginLog(marker, { custom: true }, { logPath: customLog });
    const text = readFileSync(customLog, "utf8");
    assert.match(text, new RegExp(marker));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("subscribeHistoryRouteChange 支持引用计数拦截 pushState/replaceState 并在全部释放后还原", async () => {
  const { runInNewContext } = await import("node:vm");
  const src = readFileSync(new URL("./client.js", import.meta.url), "utf8");
  let modMap = null;
  runInNewContext(src, {
    window: { __ModuleLoader__: { load: (m) => { modMap = m; } } },
    setTimeout,
    clearTimeout,
  });
  const mod = modMap.factory(() => null);

  const calls = [];
  const winListeners = new Map();
  const origPush = function (_state, _title, url) { calls.push(`push:${url}`); };
  const origReplace = function (_state, _title, url) { calls.push(`replace:${url}`); };
  const fakeWin = {
    history: { pushState: origPush, replaceState: origReplace },
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, new Set());
      winListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      winListeners.get(type)?.delete(fn);
    },
    emit(type) {
      for (const fn of [...(winListeners.get(type) || [])]) fn();
    },
  };

  let hitsA = 0;
  let hitsB = 0;
  const offA = mod.subscribeHistoryRouteChange(() => { hitsA += 1; }, fakeWin);
  const offB = mod.subscribeHistoryRouteChange(() => { hitsB += 1; }, fakeWin);

  assert.notEqual(fakeWin.history.pushState, origPush);
  assert.notEqual(fakeWin.history.replaceState, origReplace);

  fakeWin.history.pushState(null, "", "/session-a");
  assert.equal(hitsA, 1);
  assert.equal(hitsB, 1);
  fakeWin.history.replaceState(null, "", "/session-b");
  assert.equal(hitsA, 2);
  assert.equal(hitsB, 2);
  fakeWin.emit("popstate");
  fakeWin.emit("hashchange");
  assert.equal(hitsA, 4);
  assert.equal(hitsB, 4);

  // 释放一个订阅者时包装仍保留，且重复调用 offA 不会误减计数
  offA();
  offA();
  assert.notEqual(fakeWin.history.pushState, origPush);
  fakeWin.history.pushState(null, "", "/session-c");
  assert.equal(hitsA, 4);
  assert.equal(hitsB, 5);

  // 释放最后一个订阅者后干净还原原生 history 方法和事件监听
  offB();
  assert.equal(fakeWin.history.pushState, origPush);
  assert.equal(fakeWin.history.replaceState, origReplace);
  assert.equal(winListeners.get("popstate")?.size || 0, 0);
  assert.equal(winListeners.get("hashchange")?.size || 0, 0);
  fakeWin.history.pushState(null, "", "/session-d");
  assert.equal(hitsB, 5);
  assert.deepEqual(calls, ["push:/session-a", "replace:/session-b", "push:/session-c", "push:/session-d"]);
});

test("createAdaptiveWatchdog 健康连续 3 次退避至 6000ms，异常/唤醒切回 1200ms 且隐藏态休眠", async () => {
  const { runInNewContext } = await import("node:vm");
  const src = readFileSync(new URL("./client.js", import.meta.url), "utf8");
  let modMap = null;
  runInNewContext(src, {
    window: { __ModuleLoader__: { load: (m) => { modMap = m; } } },
    setTimeout,
    clearTimeout,
  });
  const mod = modMap.factory(() => null);

  let seq = 1;
  const scheduled = new Map();
  let lastDelay = null;
  let hidden = false;
  let nextHealthy = true;
  let tickCount = 0;

  const wd = mod.createAdaptiveWatchdog({
    tick: () => {
      tickCount += 1;
      return nextHealthy;
    },
    setTimer: (fn, delay) => {
      const id = seq++;
      lastDelay = delay;
      scheduled.set(id, { fn, delay });
      return id;
    },
    clearTimer: (id) => { scheduled.delete(id); },
    isHidden: () => hidden,
    fastMs: 1200,
    slowMs: 6000,
    healthyThreshold: 3,
  });

  const fireNext = () => {
    const entry = scheduled.entries().next().value;
    assert.ok(entry, "应存在待触发定时器");
    const [id, item] = entry;
    scheduled.delete(id);
    item.fn();
  };

  wd.start();
  assert.equal(lastDelay, 1200);

  fireNext(); // 第 1 次健康
  assert.equal(lastDelay, 1200);
  fireNext(); // 第 2 次健康
  assert.equal(lastDelay, 1200);
  fireNext(); // 第 3 次健康 -> 退避至 6000ms
  assert.equal(lastDelay, 6000);
  assert.equal(wd.getState().currentDelay, 6000);

  // 收到唤醒（如 needHeal 突变）立即缩短为 1200ms 快检
  wd.wake(false);
  assert.equal(lastDelay, 1200);
  assert.equal(wd.getState().healthyStreak, 0);

  // 检测异常时保持 1200ms
  nextHealthy = false;
  fireNext();
  assert.equal(lastDelay, 1200);
  assert.equal(wd.getState().healthyStreak, 0);

  // 页面隐藏完全休眠，清理定时器
  hidden = true;
  wd.onVisibilityChange();
  assert.equal(scheduled.size, 0);
  assert.equal(wd.getState().hasTimer, false);

  // 恢复可见自动重启快检
  hidden = false;
  wd.onVisibilityChange();
  assert.equal(scheduled.size, 1);
  assert.equal(lastDelay, 1200);

  const countBeforeDispose = tickCount;
  wd.dispose();
  assert.equal(scheduled.size, 0);
  wd.wake(true);
  assert.equal(scheduled.size, 0);
  assert.equal(tickCount, countBeforeDispose);
});

test("executeWspinCommand 支持 state 过滤与三段式置顶/普通/沉底操作及错误校验", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dfr-wspin-"));
  const storeFile = join(dir, "workspace-pins.json");
  try {
    let order = ["ws-a", "ws-b", "ws-c", "ws-d"];
    const meta = new Map([
      ["ws-a", { id: "ws-a", title: "项目A", path: "/work/a" }],
      ["ws-b", { id: "ws-b", title: "项目B", path: "/work/b" }],
      ["ws-c", { id: "ws-c", title: "项目C", path: "/work/c" }],
      ["ws-d", { id: "ws-d", title: "项目D", path: "/work/d" }],
    ]);
    const insertCalls = [];
    const workspaceRegistry = {
      list: () => order.map((id) => meta.get(id)),
      insertBefore: async (id, beforeId) => {
        insertCalls.push(beforeId === undefined ? { id } : { id, beforeId });
        const without = order.filter((x) => x !== id);
        const at = beforeId === undefined ? without.length : without.indexOf(beforeId);
        order = [...without.slice(0, at), id, ...without.slice(at)];
      },
    };

    // 预先写入含失效 ID 的状态，state 应过滤不存在的 workspaceId
    writeWorkspacePinState(
      { pinnedIds: ["ws-c", "ws-gone"], archivedIds: ["ws-b", "ws-deleted"] },
      storeFile,
    );
    const s0 = await executeWspinCommand("state", { workspaceRegistry, storeFile });
    assert.equal(s0.kind, "success");
    assert.deepEqual(JSON.parse(s0.text), {
      ok: true,
      pinnedIds: ["ws-c"],
      archivedIds: ["ws-b"],
    });

    // reconcile 应把置顶排到最顶、沉底排到最底、保留普通相对顺序
    insertCalls.length = 0;
    const rec = await executeWspinCommand("act reconcile", { workspaceRegistry, storeFile });
    assert.equal(rec.kind, "success");
    const recJson = JSON.parse(rec.text);
    assert.equal(recJson.ok, true);
    assert.deepEqual(recJson.pinnedIds, ["ws-c"]);
    assert.deepEqual(recJson.archivedIds, ["ws-b"]);
    assert.deepEqual(order, ["ws-c", "ws-a", "ws-d", "ws-b"]);
    assert.ok(insertCalls.length > 0);
    assert.deepEqual(recJson.moves, insertCalls);

    // act pin ws-d -> 置顶到最顶
    insertCalls.length = 0;
    const pinD = await executeWspinCommand("act pin ws-d", { workspaceRegistry, storeFile });
    assert.equal(pinD.kind, "success");
    const pinDJson = JSON.parse(pinD.text);
    assert.equal(pinDJson.pinned, true);
    assert.equal(pinDJson.archived, false);
    assert.deepEqual(pinDJson.pinnedIds, ["ws-d", "ws-c"]);
    assert.deepEqual(order, ["ws-d", "ws-c", "ws-a", "ws-b"]);
    assert.deepEqual(pinDJson.moves, insertCalls);

    // act move-top ws-c -> ws-c 移至置顶首位
    const topC = await executeWspinCommand("act move-top ws-c", { workspaceRegistry, storeFile });
    assert.equal(topC.kind, "success");
    assert.deepEqual(JSON.parse(topC.text).pinnedIds, ["ws-c", "ws-d"]);
    assert.deepEqual(order, ["ws-c", "ws-d", "ws-a", "ws-b"]);

    // act unpin ws-c -> 回到普通区顶部
    const unpinC = await executeWspinCommand("act unpin ws-c", { workspaceRegistry, storeFile });
    assert.equal(unpinC.kind, "success");
    const unpinCJson = JSON.parse(unpinC.text);
    assert.equal(unpinCJson.pinned, false);
    assert.equal(unpinCJson.archived, false);
    assert.deepEqual(unpinCJson.pinnedIds, ["ws-d"]);
    assert.deepEqual(order, ["ws-d", "ws-c", "ws-a", "ws-b"]);

    // act archive ws-a -> 沉底到 archived 尾部
    const archA = await executeWspinCommand("act archive ws-a", { workspaceRegistry, storeFile });
    assert.equal(archA.kind, "success");
    const archAJson = JSON.parse(archA.text);
    assert.equal(archAJson.pinned, false);
    assert.equal(archAJson.archived, true);
    assert.deepEqual(archAJson.archivedIds, ["ws-b", "ws-a"]);
    assert.deepEqual(order, ["ws-d", "ws-c", "ws-b", "ws-a"]);

    // act move-bottom ws-b -> ws-b 移到 archived 最底
    const botB = await executeWspinCommand("act move-bottom ws-b", { workspaceRegistry, storeFile });
    assert.equal(botB.kind, "success");
    assert.deepEqual(JSON.parse(botB.text).archivedIds, ["ws-a", "ws-b"]);
    assert.deepEqual(order, ["ws-d", "ws-c", "ws-a", "ws-b"]);

    // act unarchive ws-a -> 回到普通区顶部（紧跟置顶区 ws-d）
    const unarchA = await executeWspinCommand("act unarchive ws-a", { workspaceRegistry, storeFile });
    assert.equal(unarchA.kind, "success");
    const unarchAJson = JSON.parse(unarchA.text);
    assert.equal(unarchAJson.pinned, false);
    assert.equal(unarchAJson.archived, false);
    assert.deepEqual(unarchAJson.archivedIds, ["ws-b"]);
    assert.deepEqual(order, ["ws-d", "ws-a", "ws-c", "ws-b"]);

    // 缺 workspaceId 与未知子命令、未挂载服务、未知项目
    const missingId = await executeWspinCommand("act pin", { workspaceRegistry, storeFile });
    assert.equal(missingId.kind, "error");
    assert.equal(JSON.parse(missingId.text).ok, false);

    const unknownSub = await executeWspinCommand("bogus", { workspaceRegistry, storeFile });
    assert.equal(unknownSub.kind, "error");

    const noRegistry = await executeWspinCommand("act pin ws-a", { workspaceRegistry: null, storeFile });
    assert.equal(noRegistry.kind, "error");
    assert.equal(JSON.parse(noRegistry.text).ok, false);

    const notFound = await executeWspinCommand("act pin ws-missing", { workspaceRegistry, storeFile });
    assert.equal(notFound.kind, "error");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("apply 注册 /wspin 命令且保留 /pin 兼容", async () => {
  const entries = new Map();
  const cleanups = [];
  const ctx = {
    commands: {
      list: () => [...entries.values()],
      register(def) {
        entries.set(def.name, def);
        return () => entries.delete(def.name);
      },
    },
    effect(fn) {
      const off = fn();
      if (typeof off === "function") cleanups.push(off);
    },
    get: (key) => (key === "commands" ? ctx.commands : undefined),
  };
  apply(ctx, { autoPinOnReply: false });
  assert.ok(entries.has("pin"));
  assert.ok(entries.has("wspin"));
  assert.ok(entries.has("autopin"));

  const wspin = entries.get("wspin");
  const errMissing = await wspin.handler({ rawInput: "act pin" });
  assert.equal(errMissing.kind, "error");
  const errNoSvc = await wspin.handler({ rawInput: "act pin ws-a" });
  assert.equal(errNoSvc.kind, "error");
  const errSub = await wspin.handler({ rawInput: "unknown" });
  assert.equal(errSub.kind, "error");

  for (const cleanup of cleanups) cleanup();
  assert.equal(entries.has("wspin"), false);
});

test("createSessionAutoPinController 先落盘台账再 pinSession（防孤儿手动置顶），失败完整回滚且顺手清理陈旧残留", async () => {
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const tmpDir = mkdtempSync(join(tmpdir(), "dfr-autopin-durable-"));
  const storeFile = join(tmpDir, "auto-pinned-sessions.json");

  try {
    // 1. 预埋两条历史陈旧残留（已归档 s-old-arch、已被取消置顶的 s-old-unpinned）与一条正常自动置顶 s-keep
    writeAutoPinnedSessionsState(
      {
        enabled: true,
        entries: {
          "s-old-arch": { autoPinned: true, reason: "turn_end", pinnedAt: "2026-12-17T00:00:00.000Z", updatedAt: "2026-12-17T00:00:00.000Z" },
          "s-old-unpinned": { autoPinned: false, reason: "turn_end", pinnedAt: "2026-12-18T00:00:00.000Z", updatedAt: "2026-12-18T00:00:00.000Z" },
          "s-keep": { autoPinned: true, reason: "turn_end", pinnedAt: "2026-12-29T00:00:00.000Z", updatedAt: "2026-12-29T00:00:00.000Z" },
        },
      },
      storeFile,
    );

    const pinnedList = ["s-keep"];
    const archivedSet = new Set(["s-old-arch"]);
    let diskEntryDuringPin = null;
    let shouldFailPin = false;
    const registry = {
      list: () => [{ id: "w1", sessionIds: ["s-new", "s-fail", "s-keep", "s-old-unpinned", "s-old-arch"] }],
      get pinnedSessionIds() { return [...pinnedList]; },
      get archivedSessionIds() { return [...archivedSet]; },
      pinSession: async (sid) => {
        // 验证：进入 pinSession 时，磁盘台账已经先写入 autoPinned=true
        const onDisk = readAutoPinnedSessionsState(storeFile);
        diskEntryDuringPin = onDisk.entries[sid] || null;
        if (shouldFailPin) throw new Error("boom");
        if (!pinnedList.includes(sid)) pinnedList.unshift(sid);
      },
      unpinSession: async (sid) => {
        const i = pinnedList.indexOf(sid);
        if (i >= 0) pinnedList.splice(i, 1);
      },
    };

    const ctrl = createSessionAutoPinController({ getWorkspaceRegistry: () => registry, storeFile });

    // 2. 触发 s-new 自动置顶 -> pinSession 执行前磁盘已有 autoPinned=true，且旧残留顺手被清掉、s-keep 保留
    const resNew = await ctrl.markNeedsAttention("s-new", "turn_end");
    assert.equal(resNew.ok, true);
    assert.equal(resNew.autoPinned, true);
    assert.equal(diskEntryDuringPin?.autoPinned, true, "pinSession 前必须先落盘 autoPinned=true");
    const afterNewDisk = readAutoPinnedSessionsState(storeFile);
    assert.equal(afterNewDisk.entries["s-old-arch"], undefined, "已归档旧残留应顺手清理");
    assert.equal(afterNewDisk.entries["s-old-unpinned"], undefined, "已解顶旧残留应顺手清理");
    assert.equal(afterNewDisk.entries["s-keep"]?.autoPinned, true, "仍在置顶中的会话必须保留");
    assert.equal(afterNewDisk.entries["s-new"]?.autoPinned, true);

    // 3. 模拟在 pinSession 完成后进程重启 -> 新控制器读取磁盘台账，markViewed 必须能正常 unpin，不得误判为手动置顶
    const ctrlRestarted = createSessionAutoPinController({ getWorkspaceRegistry: () => registry, storeFile });
    assert.equal(ctrlRestarted.reconcileWithRegistry(), false);
    const viewedRes = await ctrlRestarted.markViewed("s-new");
    assert.equal(viewedRes.ok, true);
    assert.equal(viewedRes.unpinned, true);
    assert.equal(pinnedList.includes("s-new"), false);

    // 4. 模拟 pinSession 抛错失败 -> 必须回滚磁盘与内存台账，不留脏记录；且已有记录失败时完整复原
    shouldFailPin = true;
    const resFail = await ctrlRestarted.markNeedsAttention("s-fail", "turn_end");
    assert.equal(resFail.ok, false);
    assert.equal(resFail.skipped, "pin_failed");
    assert.equal(ctrlRestarted.getSnapshot().items["s-fail"], undefined);
    assert.equal(readAutoPinnedSessionsState(storeFile).entries["s-fail"], undefined);

    const resFailExisting = await ctrlRestarted.markNeedsAttention("s-keep", "error");
    assert.equal(resFailExisting.ok, false);
    assert.equal(resFailExisting.skipped, "pin_failed");
    assert.equal(ctrlRestarted.getSnapshot().items["s-keep"]?.reason, "turn_end", "已有记录失败时必须复原原状态");
    assert.equal(readAutoPinnedSessionsState(storeFile).entries["s-keep"]?.reason, "turn_end");

    // 5. 模拟进程在预写台账后、pinSession 完成前崩溃 -> 重启后 reconcileWithRegistry 自动清理未落地预写记录
    writeAutoPinnedSessionsState(
      {
        enabled: true,
        entries: {
          "s-crashed-before-pin": { autoPinned: true, reason: "turn_end", pinnedAt: "2026-12-29T05:00:00.000Z", updatedAt: "2026-12-29T05:00:00.000Z" },
        },
      },
      storeFile,
    );
    const ctrlAfterCrash = createSessionAutoPinController({ getWorkspaceRegistry: () => registry, storeFile });
    assert.equal(ctrlAfterCrash.reconcileWithRegistry(), true);
    assert.equal(ctrlAfterCrash.getSnapshot().items["s-crashed-before-pin"], undefined);
    assert.equal(readAutoPinnedSessionsState(storeFile).entries["s-crashed-before-pin"], undefined);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("createLocalSitePreviewServer 支持相对视频 Range 流、桥接注入、目录越界/隐藏文件/符号链接逃逸拦截与 handleSiteMountRequest", async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), "dfr-site-preview-"));
  const siteDir = join(tmpDir, "一家人的故事");
  const clipDir = join(siteDir, "片段");
  const outsideFile = join(tmpDir, "outside.mp4");
  mkdirSync(clipDir, { recursive: true });
  const htmlPath = join(siteDir, "叮当和阅阅的2026年.html");
  const clipVideo = join(clipDir, "001.mp4");
  const clipPoster = join(clipDir, "001.jpg");
  const hiddenEnv = join(siteDir, ".env");
  const escapeLink = join(clipDir, "escape.mp4");
  const videoBytes = Buffer.from("0123456789abcdefghijklmnopqrstuvwxyz");
  writeFileSync(htmlPath, "<!doctype html><html><head><title>选片</title></head><body><video src=\"片段/001.mp4\"></video></body></html>", "utf8");
  writeFileSync(clipVideo, videoBytes);
  writeFileSync(clipPoster, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
  writeFileSync(hiddenEnv, "SECRET=123", "utf8");
  writeFileSync(outsideFile, Buffer.from("OUTSIDE"));
  symlinkSync(outsideFile, escapeLink);

  const siteServer = createLocalSitePreviewServer({
    normalizeLocalPath,
    isBlockedSensitivePath,
  });

  try {
    // 1) handleSiteMountRequest 拒绝跨站来源与非 HTML 文件
    const mkRes = () => {
      let status = 0;
      let headers = {};
      let body = "";
      return {
        writeHead(code, h) { status = code; headers = h || {}; },
        end(chunk) { if (chunk) body += Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk); },
        get status() { return status; },
        get headers() { return headers; },
        get body() { return body; },
      };
    };

    const rCross = mkRes();
    await handleSiteMountRequest(
      { method: "GET", url: `/plugins/finder-reveal/site-mount?path=${encodeURIComponent(htmlPath)}`, headers: { origin: "https://evil.example" } },
      rCross,
      { siteServer },
    );
    assert.equal(rCross.status, 403);

    const rNonHtml = mkRes();
    await handleSiteMountRequest(
      { method: "GET", url: `/plugins/finder-reveal/site-mount?path=${encodeURIComponent(clipVideo)}`, headers: {} },
      rNonHtml,
      { siteServer },
    );
    assert.equal(rNonHtml.status, 403);

    // 2) 正常挂载 HTML 并复用同一 token
    const rMount1 = mkRes();
    await handleSiteMountRequest(
      { method: "GET", url: `/plugins/finder-reveal/site-mount?path=${encodeURIComponent(htmlPath)}`, headers: {} },
      rMount1,
      { siteServer },
    );
    assert.equal(rMount1.status, 200);
    const m1 = JSON.parse(rMount1.body);
    assert.equal(m1.ok, true);
    assert.match(m1.origin, /^http:\/\/127\.0\.0\.1:\d+$/);
    assert.match(m1.url, /\/site\/[a-f0-9]+\/.*\?live=1$/);

    const rMount2 = mkRes();
    await handleSiteMountRequest(
      { method: "GET", url: `/plugins/finder-reveal/site-mount?path=${encodeURIComponent(htmlPath)}`, headers: {} },
      rMount2,
      { siteServer },
    );
    const m2 = JSON.parse(rMount2.body);
    assert.equal(m2.token, m1.token, "同一 HTML 重复挂载应复用 token 保持 localStorage 与缓存稳定");

    // 3) 真实 HTTP 获取入口 HTML：带桥接脚本与 frame-ancestors，无 sandbox 头
    const htmlResp = await fetch(m1.url);
    assert.equal(htmlResp.status, 200);
    assert.match(htmlResp.headers.get("content-type") || "", /text\/html/);
    assert.match(htmlResp.headers.get("content-security-policy") || "", /frame-ancestors/);
    assert.doesNotMatch(htmlResp.headers.get("content-security-policy") || "", /\bsandbox\b/);
    const htmlBody = await htmlResp.text();
    assert.match(htmlBody, /dfr-html-error/);
    assert.match(htmlBody, /dfr-html-open-file/);

    // 4) 相对路径读取中文子目录封面图和 MP4 206 Range 流 + HEAD + 416
    const baseDirUrl = `${m1.origin}/site/${m1.token}/`;
    const posterResp = await fetch(`${baseDirUrl}${encodeURIComponent("片段")}/001.jpg`);
    assert.equal(posterResp.status, 200);
    assert.equal(posterResp.headers.get("content-type"), "image/jpeg");
    assert.equal((await posterResp.arrayBuffer()).byteLength, 4);

    const rangeResp = await fetch(`${baseDirUrl}${encodeURIComponent("片段")}/001.mp4`, {
      headers: { Range: "bytes=4-13" },
    });
    assert.equal(rangeResp.status, 206);
    assert.equal(rangeResp.headers.get("content-type"), "video/mp4");
    assert.equal(rangeResp.headers.get("accept-ranges"), "bytes");
    assert.equal(rangeResp.headers.get("content-range"), `bytes 4-13/${videoBytes.length}`);
    assert.equal(await rangeResp.text(), "456789abcd");

    const headResp = await fetch(`${baseDirUrl}${encodeURIComponent("片段")}/001.mp4`, { method: "HEAD" });
    assert.equal(headResp.status, 200);
    assert.equal(headResp.headers.get("content-length"), String(videoBytes.length));

    const badRangeResp = await fetch(`${baseDirUrl}${encodeURIComponent("片段")}/001.mp4`, {
      headers: { Range: "bytes=999-1000" },
    });
    assert.equal(badRangeResp.status, 416);

    // 5) 安全拦截：原始编码路径穿越、隐藏文件、符号链接逃逸、伪造 token
    const rawSlashTravStatus = await new Promise((resolveStatus, rejectErr) => {
      const req = http.request(
        { hostname: "127.0.0.1", port: siteServer.port, path: `/site/${m1.token}/%2e%2e%2foutside.mp4`, method: "GET" },
        (res) => {
          res.resume();
          resolveStatus(res.statusCode);
        },
      );
      req.on("error", rejectErr);
      req.end();
    });
    assert.equal(rawSlashTravStatus, 403);

    const rawNormalizedTravStatus = await new Promise((resolveStatus, rejectErr) => {
      const req = http.request(
        { hostname: "127.0.0.1", port: siteServer.port, path: `/site/${m1.token}/%2e%2e/outside.mp4`, method: "GET" },
        (res) => {
          res.resume();
          resolveStatus(res.statusCode);
        },
      );
      req.on("error", rejectErr);
      req.end();
    });
    assert.equal(rawNormalizedTravStatus, 404);

    const hiddenResp = await fetch(`${baseDirUrl}.env`);
    assert.equal(hiddenResp.status, 403);

    const symResp = await fetch(`${baseDirUrl}${encodeURIComponent("片段")}/escape.mp4`);
    assert.equal(symResp.status, 403);

    const badTokenResp = await fetch(`${m1.origin}/site/${"f".repeat(48)}/001.mp4`);
    assert.equal(badTokenResp.status, 404);
  } finally {
    await siteServer.dispose();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
