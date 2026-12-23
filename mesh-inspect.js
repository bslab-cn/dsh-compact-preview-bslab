import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, extname, resolve } from "node:path";

const MAX_MESH_FILE_BYTES = 64 * 1024 * 1024;
const MAX_TRIANGLES = 500_000;
const MAX_PREVIEW_TRIANGLES = 5000;
const UNZIP_TIMEOUT_MS = 15_000;

function isFinitePoint(p) {
  return Array.isArray(p) && p.length === 3 && Number.isFinite(p[0]) && Number.isFinite(p[1]) && Number.isFinite(p[2]);
}

function quantizeVertex(x, y, z) {
  return `${Math.round(x * 1000)},${Math.round(y * 1000)},${Math.round(z * 1000)}`;
}

function analyzeTriangles(triangles) {
  if (triangles.length > MAX_TRIANGLES) {
    throw new Error(`三角面数超过安全上限（${triangles.length} > ${MAX_TRIANGLES}），请先在建模软件中抽稀后再自检`);
  }

  let minX = Infinity, minY = Infinity, minZ = Infinity;
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  let degenerateTriangles = 0, duplicateTriangles = 0, invalidVerticesSkipped = 0;
  let signedVolume6 = 0;
  const validTriangles = [];
  const faces = new Set();
  const edgeCounts = new Map();

  const addEdge = (a, b) => {
    const key = a < b ? `${a}|${b}` : `${b}|${a}`;
    edgeCounts.set(key, (edgeCounts.get(key) || 0) + 1);
  };

  for (const triangle of triangles) {
    if (!isFinitePoint(triangle[0]) || !isFinitePoint(triangle[1]) || !isFinitePoint(triangle[2])) {
      invalidVerticesSkipped++;
      continue;
    }
    const keys = triangle.map((vertex) => quantizeVertex(...vertex));
    if (new Set(keys).size < 3) {
      degenerateTriangles++;
      continue;
    }

    const [a, b, c] = triangle;
    const ux = b[0] - a[0], uy = b[1] - a[1], uz = b[2] - a[2];
    const vx = c[0] - a[0], vy = c[1] - a[1], vz = c[2] - a[2];
    const crossX = uy * vz - uz * vy;
    const crossY = uz * vx - ux * vz;
    const crossZ = ux * vy - uy * vx;
    if (crossX * crossX + crossY * crossY + crossZ * crossZ < 1e-18) {
      degenerateTriangles++;
      continue;
    }

    const faceKey = [...keys].sort().join("|");
    if (faces.has(faceKey)) {
      duplicateTriangles++;
      continue;
    }
    faces.add(faceKey);
    validTriangles.push(triangle);
    signedVolume6 += a[0] * (b[1] * c[2] - b[2] * c[1])
      + a[1] * (b[2] * c[0] - b[0] * c[2])
      + a[2] * (b[0] * c[1] - b[1] * c[0]);

    for (const vertex of triangle) {
      minX = Math.min(minX, vertex[0]);
      minY = Math.min(minY, vertex[1]);
      minZ = Math.min(minZ, vertex[2]);
      maxX = Math.max(maxX, vertex[0]);
      maxY = Math.max(maxY, vertex[1]);
      maxZ = Math.max(maxZ, vertex[2]);
    }
    addEdge(keys[0], keys[1]);
    addEdge(keys[1], keys[2]);
    addEdge(keys[2], keys[0]);
  }

  let openBoundaryEdges = 0, nonManifoldEdges = 0;
  for (const count of edgeCounts.values()) {
    if (count === 1) openBoundaryEdges++;
    else if (count > 2) nonManifoldEdges++;
  }

  const hasGeometry = validTriangles.length > 0 && Number.isFinite(minX);
  const sizeX = hasGeometry ? Number((maxX - minX).toFixed(2)) : 0;
  const sizeY = hasGeometry ? Number((maxY - minY).toFixed(2)) : 0;
  const sizeZ = hasGeometry ? Number((maxZ - minZ).toFixed(2)) : 0;
  const center = hasGeometry
    ? [(minX + maxX) / 2, (minY + maxY) / 2, (minZ + maxZ) / 2]
    : [0, 0, 0];
  const printableSolid = validTriangles.length > 0
    && Math.abs(signedVolume6) > 1e-9
    && sizeX > 0 && sizeY > 0 && sizeZ > 0
    && openBoundaryEdges === 0 && nonManifoldEdges === 0;

  const step = validTriangles.length > MAX_PREVIEW_TRIANGLES
    ? Math.ceil(validTriangles.length / MAX_PREVIEW_TRIANGLES)
    : 1;
  const preview = [];
  for (let i = 0; i < validTriangles.length; i += step) {
    const triangle = validTriangles[i];
    preview.push(triangle.flatMap((vertex) => vertex.map((value, axis) => Number((value - center[axis]).toFixed(3)))));
  }

  return {
    triangles: validTriangles.length,
    degenerateTriangles,
    duplicateTriangles,
    invalidVerticesSkipped,
    bounds: { sizeX, sizeY, sizeZ },
    fitsBambuH2C: printableSolid && sizeX <= 325 && sizeY <= 320 && sizeZ <= 325,
    openBoundaryEdges,
    nonManifoldEdges,
    watertight: printableSolid,
    printableSolid,
    preview,
  };
}

export function parseStlBuffer(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 15) {
    throw new Error("STL 文件内容为空或损坏");
  }
  // Check binary STL exact byte length: 80-byte header + 4-byte count + count * 50
  if (buf.length >= 84) {
    const triCount = buf.readUInt32LE(80);
    const expected = 84 + triCount * 50;
    if (triCount > 0 && expected === buf.length) {
      if (triCount > MAX_TRIANGLES) {
        throw new Error(`二进制 STL 三角面数超过安全上限（${triCount} > ${MAX_TRIANGLES}）`);
      }
      const triangles = new Array(triCount);
      let off = 84;
      for (let i = 0; i < triCount; i++) {
        // skip 12-byte normal
        off += 12;
        const v0 = [buf.readFloatLE(off), buf.readFloatLE(off + 4), buf.readFloatLE(off + 8)];
        off += 12;
        const v1 = [buf.readFloatLE(off), buf.readFloatLE(off + 4), buf.readFloatLE(off + 8)];
        off += 12;
        const v2 = [buf.readFloatLE(off), buf.readFloatLE(off + 4), buf.readFloatLE(off + 8)];
        off += 14; // 12 bytes + 2-byte attribute count
        triangles[i] = [v0, v1, v2];
      }
      return { format: "stl-binary", ...analyzeTriangles(triangles) };
    }
  }
  // Fallback: ASCII STL
  const text = buf.toString("utf8");
  const vertexRe = /vertex\s+([-+]?\d*\.?\d+(?:[eE][-+]?\d+)?)\s+([-+]?\d*\.?\d+(?:[eE][-+]?\d+)?)\s+([-+]?\d*\.?\d+(?:[eE][-+]?\d+)?)/g;
  const verts = [];
  let m;
  while ((m = vertexRe.exec(text)) !== null) {
    verts.push([Number(m[1]), Number(m[2]), Number(m[3])]);
    if (verts.length > MAX_TRIANGLES * 3) {
      throw new Error(`ASCII STL 三角面数超过安全上限（> ${MAX_TRIANGLES}）`);
    }
  }
  const triangles = [];
  for (let i = 0; i + 2 < verts.length; i += 3) {
    triangles.push([verts[i], verts[i + 1], verts[i + 2]]);
  }
  if (triangles.length === 0) throw new Error("无法解析 STL 三角网格数据");
  return { format: "stl-ascii", ...analyzeTriangles(triangles) };
}

function parseXmlTagAttrs(attrText) {
  const out = {};
  const attrRe = /\b([a-zA-Z0-9_:-]+)\s*=\s*["']([^"']*)["']/g;
  let m;
  while ((m = attrRe.exec(attrText)) !== null) {
    out[m[1]] = m[2];
  }
  return out;
}

export function parse3mfModelXml(xml) {
  const modelAttrs = parseXmlTagAttrs((/<model\b([^>]*)>/i.exec(xml) || [])[1] || "");
  const unit = (modelAttrs.unit || "millimeter").toLowerCase();
  const unitToMillimeters = {
    micron: 0.001,
    millimeter: 1,
    centimeter: 10,
    meter: 1000,
    inch: 25.4,
    foot: 304.8,
  }[unit];
  if (!unitToMillimeters) throw new Error(`不支持的 3MF 模型单位：${unit}`);

  const objects = new Map();
  const objectPattern = /<object\b([^>]*)>([\s\S]*?)<\/object>/gi;
  let objectMatch;
  while ((objectMatch = objectPattern.exec(xml)) !== null) {
    const objectAttrs = parseXmlTagAttrs(objectMatch[1]);
    const objectId = objectAttrs.id;
    if (!objectId) continue;
    const body = objectMatch[2];
    let meshTriangles = null;
    const meshMatch = /<mesh\b[^>]*>([\s\S]*?)<\/mesh>/i.exec(body);
    if (meshMatch) {
      const vertices = [];
      const vertexPattern = /<vertex\b([^>]*?)\/?\s*>/gi;
      let vertexMatch;
      while ((vertexMatch = vertexPattern.exec(meshMatch[1])) !== null) {
        const attrs = parseXmlTagAttrs(vertexMatch[1]);
        if (attrs.x !== undefined && attrs.y !== undefined && attrs.z !== undefined) {
          vertices.push([
            Number(attrs.x) * unitToMillimeters,
            Number(attrs.y) * unitToMillimeters,
            Number(attrs.z) * unitToMillimeters,
          ]);
        }
      }

      meshTriangles = [];
      const trianglePattern = /<triangle\b([^>]*?)\/?\s*>/gi;
      let triangleMatch;
      while ((triangleMatch = trianglePattern.exec(meshMatch[1])) !== null) {
        const attrs = parseXmlTagAttrs(triangleMatch[1]);
        const triangle = [vertices[Number(attrs.v1)], vertices[Number(attrs.v2)], vertices[Number(attrs.v3)]];
        if (triangle.every(Boolean)) meshTriangles.push(triangle);
      }
    }

    const components = [];
    const componentPattern = /<component\b([^>]*?)\/?\s*>/gi;
    let componentMatch;
    while ((componentMatch = componentPattern.exec(body)) !== null) {
      const attrs = parseXmlTagAttrs(componentMatch[1]);
      if (attrs.objectid) components.push({ id: attrs.objectid, transform: attrs.transform || "" });
    }
    objects.set(objectId, { mesh: meshTriangles, components });
  }

  const buildMatch = /<build\b[^>]*>([\s\S]*?)<\/build>/i.exec(xml);
  const buildItems = [];
  if (buildMatch) {
    const itemPattern = /<item\b([^>]*?)\/?\s*>/gi;
    let itemMatch;
    while ((itemMatch = itemPattern.exec(buildMatch[1])) !== null) {
      const attrs = parseXmlTagAttrs(itemMatch[1]);
      if (attrs.objectid) buildItems.push({ id: attrs.objectid, transform: attrs.transform || "" });
    }
  }

  const triangles = [];
  const unresolvedIds = new Set();
  const transformPoint = (point, rawTransform) => {
    if (!rawTransform) return point;
    const matrix = rawTransform.trim().split(/[\s,]+/).map(Number);
    if (matrix.length !== 12 || matrix.some((value) => !Number.isFinite(value))) {
      throw new Error("3MF 包含无法识别的变换矩阵");
    }
    const [x, y, z] = point;
    return [
      matrix[0] * x + matrix[3] * y + matrix[6] * z + matrix[9],
      matrix[1] * x + matrix[4] * y + matrix[7] * z + matrix[10],
      matrix[2] * x + matrix[5] * y + matrix[8] * z + matrix[11],
    ];
  };
  const composeTransforms = (inner, outer) => {
    if (!inner) return outer;
    if (!outer) return inner;
    const basis = [[0, 0, 0], [1, 0, 0], [0, 1, 0], [0, 0, 1]]
      .map((point) => transformPoint(transformPoint(point, inner), outer));
    const [origin, xAxis, yAxis, zAxis] = basis;
    return [
      xAxis[0] - origin[0], xAxis[1] - origin[1], xAxis[2] - origin[2],
      yAxis[0] - origin[0], yAxis[1] - origin[1], yAxis[2] - origin[2],
      zAxis[0] - origin[0], zAxis[1] - origin[1], zAxis[2] - origin[2],
      origin[0], origin[1], origin[2],
    ].join(" ");
  };
  const visitObject = (id, parentTransform, ancestors) => {
    const object = objects.get(String(id));
    if (!object) {
      unresolvedIds.add(String(id));
      return;
    }
    if (ancestors.has(String(id))) throw new Error("3MF components 存在循环引用");
    const nextAncestors = new Set(ancestors);
    nextAncestors.add(String(id));
    for (const triangle of object.mesh || []) {
      triangles.push(triangle.map((point) => transformPoint(point, parentTransform)));
    }
    for (const component of object.components) {
      visitObject(component.id, composeTransforms(component.transform, parentTransform), nextAncestors);
    }
  };

  if (buildMatch) {
    for (const item of buildItems) visitObject(item.id, item.transform, new Set());
  } else {
    // 旧版对象片段不包含 build，只报告资源几何，调用方不能把结果当成实际打印配置。
    for (const object of objects.values()) if (object.mesh) triangles.push(...object.mesh);
  }
  if (triangles.length === 0) throw new Error("3MF 模型中未检测到有效构建网格");

  const geometry = analyzeTriangles(triangles);
  const fullySupported = unresolvedIds.size === 0;
  const warning = !fullySupported
    ? `存在未解析的跨文件或外部对象引用（${[...unresolvedIds].join(", ")}），尺寸与水密无法完整判断`
    : buildMatch ? "" : "该 .model 片段没有 build，结果只代表资源网格，不代表实际打印构建";
  return {
    format: "3mf",
    ...geometry,
    unit: "millimeter",
    sourceUnit: unit,
    scope: buildMatch ? "build" : "resources-only",
    fullySupported,
    warning,
    ...(fullySupported ? {} : { printableSolid: false, watertight: false, fitsBambuH2C: false }),
  };
}

export function detectLocal3dEngines() {
  const engines = ["builtin-canvas3d"];
  for (const [name, paths] of [
    ["blender", ["/Applications/Blender.app/Contents/MacOS/Blender", "/opt/homebrew/bin/blender"]],
    ["openscad", ["/Applications/OpenSCAD.app/Contents/MacOS/OpenSCAD", "/opt/homebrew/bin/openscad", "/usr/local/bin/openscad"]],
  ]) {
    if (paths.some((p) => existsSync(p))) engines.push(name);
  }
  return engines;
}

function isUnsafeMeshPath(targetPath) {
  if (typeof targetPath !== "string" || !targetPath || targetPath.includes("\0")) return true;
  const norm = resolve(targetPath).replace(/\\/g, "/");
  const lower = norm.toLowerCase();
  const home = homedir().replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  for (const prefix of [
    `${home}/.ssh`,
    `${home}/.aws`,
    `${home}/.gnupg`,
    `${home}/.kube`,
    `${home}/.dsh/agy-accounts`,
    `${home}/.dsh/auth`,
    `${home}/library/keychains`,
  ]) {
    if (lower === prefix || lower.startsWith(`${prefix}/`)) return true;
  }
  if (/\/(?:\.ssh|\.aws|\.gnupg|\.kube)(?:\/|$)/i.test(norm)) return true;
  if (/^\/(?:private\/)?etc\/(?:shadow|master\.passwd|sudoers|passwd)(?:\/|$)/i.test(norm)) return true;
  const base = basename(norm).toLowerCase();
  if (base === ".credentials.yaml" || base === ".credentials.yml") return true;
  return false;
}

function isSafe3mfEntryName(entry) {
  return (
    typeof entry === "string" &&
    entry.length > 0 &&
    !entry.startsWith("-") &&
    !entry.startsWith("/") &&
    !entry.includes("..") &&
    !/[\0*?[\]]/.test(entry) &&
    /\.model$/i.test(entry)
  );
}

export function inspectMeshFile(filePath) {
  if (typeof filePath !== "string" || !filePath || filePath.includes("\0") || filePath.startsWith("-")) {
    throw new Error("无效的 3D 模型路径");
  }
  if (isUnsafeMeshPath(filePath)) throw new Error("拒绝检查敏感路径");
  if (!existsSync(filePath)) throw new Error("文件不存在");
  let realPath = filePath;
  try {
    realPath = realpathSync(filePath);
  } catch {
    throw new Error("无法解析 3D 模型真实路径");
  }
  if (isUnsafeMeshPath(realPath)) throw new Error("拒绝通过符号链接检查敏感路径");
  const st = statSync(realPath);
  if (!st.isFile() || st.size > MAX_MESH_FILE_BYTES) {
    throw new Error("3D 模型文件过大（上限 64MB）或不是普通文件");
  }
  const ext = extname(realPath).toLowerCase();
  if (ext === ".stl") {
    return { ...parseStlBuffer(readFileSync(realPath)), engines: detectLocal3dEngines() };
  }
  if (ext === ".3mf") {
    // 兼容标准 3D/3dmodel.model 以及 Bambu Studio 多部件分拆在 3D/Objects/*.model 下的模型文件
    let entryList = [];
    try {
      const listing = execFileSync("unzip", ["-Z1", "--", realPath], {
        maxBuffer: 2 * 1024 * 1024,
        timeout: UNZIP_TIMEOUT_MS,
        encoding: "utf8",
      });
      entryList = listing
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter((s) => isSafe3mfEntryName(s));
    } catch {
      entryList = ["3D/3dmodel.model"];
    }
    const rootEntry = entryList.find((entry) => entry.toLowerCase() === "3d/3dmodel.model");
    if (!rootEntry) throw new Error("3MF 缺少标准主模型 3D/3dmodel.model，无法确定实际 build");
    const extraModelEntries = entryList.filter((entry) => entry !== rootEntry);
    const targetEntries = [rootEntry];
    const xmlParts = [];
    const totalDeadline = Date.now() + 20_000;
    let totalXmlBytes = 0;
    for (const entry of targetEntries) {
      if (!isSafe3mfEntryName(entry)) continue;
      const remainingMs = totalDeadline - Date.now();
      if (remainingMs <= 200) {
        throw new Error("3MF 多部件解压总耗时超过 20 秒安全上限，已中止以防阻塞主线程");
      }
      try {
        const part = execFileSync("unzip", ["-p", "--", realPath, entry], {
          maxBuffer: 48 * 1024 * 1024,
          timeout: Math.min(UNZIP_TIMEOUT_MS, remainingMs),
          encoding: "utf8",
        });
        if (part) {
          totalXmlBytes += Buffer.byteLength(part, "utf8");
          if (totalXmlBytes > MAX_MESH_FILE_BYTES) {
            throw new Error("3MF 解压后网格数据超过安全上限（64MB）");
          }
          if (part.includes("<triangle")) xmlParts.push(part);
        }
      } catch (err) {
        if (err instanceof Error && err.message.includes("安全上限")) throw err;
      }
    }
    if (xmlParts.length === 0) {
      throw new Error("3MF 压缩包内未找到可读的 .model 网格文件");
    }
    const parsed = parse3mfModelXml(xmlParts.join("\n"));
    if (extraModelEntries.length > 0) {
      parsed.fullySupported = false;
      parsed.printableSolid = false;
      parsed.watertight = false;
      parsed.fitsBambuH2C = false;
      parsed.warning = `压缩包含多个 .model 文件（${extraModelEntries.length + 1} 个），当前无法完整解析跨文件/多盘引用；尺寸仅按主模型 build 估算`;
    }
    return { ...parsed, engines: detectLocal3dEngines() };
  }
  throw new Error(`暂不支持的 3D 网格格式：${ext}`);
}
