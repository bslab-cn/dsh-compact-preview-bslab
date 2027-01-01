# BSLab · DSH Compact, Preview & Sidebar Power-Pack (`dsh-compact-preview-bslab` v1.3.5)

[![npm version](https://img.shields.io/npm/v/dsh-compact-preview-bslab?style=flat-square&color=e5b869&label=npm)](https://www.npmjs.com/package/dsh-compact-preview-bslab)
[![npm downloads](https://img.shields.io/npm/dm/dsh-compact-preview-bslab?style=flat-square&color=34d399&label=downloads)](https://www.npmjs.com/package/dsh-compact-preview-bslab)
[![GitHub stars](https://img.shields.io/github/stars/bslab-cn/dsh-compact-preview-bslab?style=flat-square&color=60a5fa)](https://github.com/bslab-cn/dsh-compact-preview-bslab)
[![License: MIT](https://img.shields.io/badge/license-MIT-8b5cf6?style=flat-square)](./LICENSE)

> [简体中文](./README.md) | **English** | Website: [bslab.cn](https://bslab.cn)
>
> **v1.3.5 Highlights**: Adds native macOS WeChat Share, System Share Picker, and Copy File (`⌘V`) actions; wraps `.xhtml` live error-bridge scripts in CDATA and upgrades static previews to streaming + `ETag` `304` caching; switches file watching to `fs.watch`, replaces URL polling with History route hooks, and adds adaptive watchdog backoff.
>
> **All-in-one Workspace, Sidebar, Preview & Auto-Compact Power-Pack for DeepSeek Harness (DSH) & DSH Go** — zero core patches, survives official upgrades.

---

## Visual Showcase

| 65% Smart Compact · Auto-Pin Sidebar · HTML Live-Reload Canvas | Zero-Dep STL/3MF Manifold Check & One-Click WeChat Share |
| :---: | :---: |
| <img src="https://raw.githubusercontent.com/bslab-cn/dsh-compact-preview-bslab/main/docs/assets/preview-workbench.png" alt="65% smart auto-compact, sidebar auto-pin, and HTML live-reload error canvas workbench" width="440" /> | <img src="https://raw.githubusercontent.com/bslab-cn/dsh-compact-preview-bslab/main/docs/assets/mesh-3d-share.png" alt="Zero-dependency STL/3MF manifold inspection and one-click WeChat sharing" width="440" /> |
| Auto-compact at 65% · float finished threads · 16 Office formats direct open | Watertight/manifold check · build-plate fit · Send to WeChat / AirDrop / `⌘V` |

---

## Why Use It

| Module | What It Solves | Key Capabilities |
| :--- | :--- | :--- |
| **Sidebar Pin & AI Auto-Pin** | Hard to spot finished or approval-pending threads among dozens of chats | One-click pin (`/pin`), plus automatic float-to-top when an AI turn completes or waits for approval—returns automatically once you reply (`/autopin`) |
| **Live Task Progress Monitor** | Long agent runs feel like a black box | Native right sidebar & bottom drawer subscribing to DSH SSE events, step tracker, live ETA countdown, and clickable output paths |
| **Composer Auto `/compact` (65%)** | Context bloat slows models down and wastes tokens | One-tap `⚡ Compact`, smart 65% sweet-spot auto-compact (auto-yields when managed by `dsh-agy-link`), plus quick buttons for `/plan`, `/goal`, `/md` |
| **Live-Reload HTML Error Canvas** | Manual reloads and copy-pasting stack traces | Full-height live-reload HTML preview with automatic `window.onerror` / `unhandledrejection` capture and one-click send-stack-to-model fix |
| **Zero-Dependency 3D (STL / 3MF) Preview** | Finding mesh defects only after opening a slicer | Pure frontend binary/ASCII STL & 3MF inspector with watertight/manifold check, build-plate fit check, and interactive 360° / quad-view |
| **Finder Reveal, ZIP Export & Native Share** | Opening folders or external players for every artifact | Codex-style right-click menu (Send to WeChat, System Share, Copy File, Reveal in Finder, Open in Default App, ZIP export via `ditto`, Copy Path), auto-ZIP folders for WeChat in temp storage, Range-206 audio/video player, and 16 Office formats direct open |
| **Zero-Scroll Markdown Cards & Auto Titles** | Horizontal scrolling on wide tables and truncated thread titles | Auto-wraps tables, converts 4+ column tables into clean vertical cards, auto-summarizes thread titles (`/title`), and syncs with **DSH Go** via Native Plugin Protocol v1 |

---

## Installation

```bash
# Install via npm (Recommended)
dsh plugin add dsh-compact-preview-bslab

# Or install directly from GitHub
dsh plugin add github:bslab-cn/dsh-compact-preview-bslab
```

Restart DSH Desktop once after installation.

---

## Security & Testing

- **Host Connection Admission Gate**: All HTTP endpoints enforce DSH host `connection.requestRejection(req)` / `connection.admit(req)` authentication; unauthenticated or cross-site requests receive `401` / `403`.
- **Sandboxed Previews**: Preview `iframe` drops same-origin privileges with strict `postMessage` origin validation and SVG CSP isolation.
- **Run tests locally**:

```bash
npm test
```

## Changelog

### v1.3.5
- Added native macOS sharing bridge (`macos-share.swift` + `share-bridge.js`) supporting Send to WeChat, System Share Picker (WeChat/QQ/AirDrop), and Copy File (`⌘V` paste into WeChat) with `pluginkit` check and JXA fallback.
- Added quick share buttons to the context menu and all four preview modal toolbars (`web`, `image`, `model3d`, `video`/`audio`) with wrap-safe responsive layout.
- Automatically zips directories into an isolated temp directory (with 24h stale cleanup) when sharing folders to WeChat, and added the guarded `/plugins/finder-reveal/share` endpoint.
- Wrapped `.xhtml` live error-bridge scripts in CDATA for valid XML parsing, and upgraded static file previews to streaming responses with `ETag` `304` caching.
- Switched live file watching to event-driven `fs.watch` with unified unload cleanup, replaced URL polling with History route hooks, and added adaptive backoff and hidden-tab sleep to the composer watchdog.

### v1.3.4
- Merged the Banana Canvas open entry into the unified image context menu while excluding right-click conflicts inside the canvas.
- Refreshed bilingual documentation, marketplace description, search keywords, and dual icon metadata.

### v1.3.3
- Handed off preview commands and route groups per host with verified bidirectional unload.
- Fixed compact confirmation and mixed-install service handoff while protecting composer input and attachments.
- Refined 3D mesh inspection against built instances and rejected invalid entities.

### v1.3.2
- Updated default worker model candidates with backward compatibility, unified native `/compact` forwarding, protected composer drafts during auto-compact, and prevented ZIP exports from overwriting existing archives.

## License

MIT
