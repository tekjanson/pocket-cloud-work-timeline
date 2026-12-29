"use strict";

const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");

const { loadShared } = require("./lib/shared-loader");
const appKit = loadShared("app-kit");
const eventBus = loadShared("event-bus");
const { buildWorkTimelineData } = require("./lib/repo-scanner");
const {
  loadKnowledgeGraph,
  stitchTimelineToGraph,
  getEventDetail,
  getKgNodeTimeline,
  auditKnowledgeGraphStorage,
} = require("./lib/kg-stitcher");

const PUBLIC_DIR = path.join(__dirname, "public");
const PKG_VERSION = (() => {
  try {
    return JSON.parse(fs.readFileSync(path.join(__dirname, "package.json"), "utf8")).version || "1.0.0";
  } catch {
    return "1.0.0";
  }
})();

function filterTimelineEvents(events, params) {
  const repo = params.get("repo") || "";
  const kind = params.get("kind") || "";
  const kgNode = params.get("kgNode") || "";
  const day = params.get("day") || "";
  const q = (params.get("q") || "").trim().toLowerCase();
  const incRaw = (params.get("includeAutoSave") || "").toLowerCase();
  const includeAutoSave = incRaw === "1" || incRaw === "true";

  let autoSavesHidden = 0;
  const matched = [];
  for (const ev of events) {
    if (!includeAutoSave && ev.isAutoSave) {
      autoSavesHidden += 1;
      continue;
    }
    if (repo && ev.repo !== repo) continue;
    if (kind && ev.kind !== kind) continue;
    if (day && ev.day !== day) continue;
    if (kgNode && !(ev.kgLinks || []).some((l) => l.id === kgNode)) continue;
    if (q) {
      const hay = [
        ev.title,
        ev.author,
        ev.repoLabel,
        ev.scope,
        ev.shortSha,
        ...(ev.files || []),
        ...(ev.kgLinks || []).map((l) => `${l.id} ${l.label}`),
      ]
        .filter(Boolean)
        .join(" ")
        .toLowerCase();
      if (!hay.includes(q)) continue;
    }
    matched.push(ev);
  }
  return { matched, autoSavesHidden };
}

function buildDailyBuckets(events, days = 28) {
  const map = new Map();
  for (const ev of events) {
    if (!ev.day) continue;
    let bucket = map.get(ev.day);
    if (!bucket) {
      bucket = { day: ev.day, total: 0, releases: 0, feats: 0, fixes: 0 };
      map.set(ev.day, bucket);
    }
    bucket.total += 1;
    if (ev.kind === "release") bucket.releases += 1;
    else if (ev.kind === "feat") bucket.feats += 1;
    else if (ev.kind === "fix") bucket.fixes += 1;
  }
  return Array.from(map.values())
    .sort((a, b) => a.day.localeCompare(b.day))
    .slice(-days);
}

function computeTimelineStats(matched, autoSavesHidden) {
  const uniqueKg = new Set();
  let releases = 0;
  let features = 0;
  let fixes = 0;
  let stitchedEvents = 0;

  for (const ev of matched) {
    if (ev.kind === "release") releases += 1;
    else if (ev.kind === "feat") features += 1;
    else if (ev.kind === "fix") fixes += 1;
    if (ev.kgLinks && ev.kgLinks.length > 0) {
      stitchedEvents += 1;
      for (const l of ev.kgLinks) uniqueKg.add(l.id);
    }
  }

  return {
    total: matched.length,
    releases,
    features,
    fixes,
    autoSavesHidden,
    stitchedEvents,
    uniqueKgNodes: uniqueKg.size,
    dailyBuckets: buildDailyBuckets(matched, 28),
  };
}

function createWorkTimelineApp(opts = {}) {
  const port = opts.port !== undefined ? opts.port : parseInt(process.env.PORT || "4500", 10) || 4500;
  const basePath = appKit.normalizeBasePath(
    opts.basePath !== undefined ? opts.basePath : process.env.BASE_PATH || "/work-timeline"
  );
  const nodeId = opts.nodeId || process.env.NODE_ID || os.hostname().replace(/\.local$/i, "");
  const repoRoot = opts.repoRoot ? path.resolve(opts.repoRoot) : path.resolve(__dirname, "..", "..");
  const cacheTtlMs = opts.cacheTtlMs !== undefined ? opts.cacheTtlMs : 60000;

  const disableMqtt = Boolean(opts.disableMqtt || process.env.DISABLE_MQTT === "1");
  const bus = disableMqtt
    ? null
    : opts.bus ||
      eventBus.createBusClient({
        app: "work-timeline",
        instanceId: nodeId,
        nodeId,
        version: PKG_VERSION,
        url: `http://127.0.0.1:${port}${basePath}/`,
        capabilities: ["work-timeline", "git-history", "kg-audit"],
        primaryHost: process.env.MQTT_HOST || undefined,
        fallbackHost: process.env.MQTT_FALLBACK_HOST || undefined,
        port: parseInt(process.env.MQTT_PORT || "1883", 10) || 1883,
        clusterAgentUrl: opts.clusterAgentUrl || process.env.CLUSTER_AGENT_URL || "http://127.0.0.1:8080",
        clusterToken: process.env.CLUSTER_TOKEN || "",
        autoDiscover: opts.autoDiscover !== false,
      });

  const handleStatic = appKit.createStaticHandler({
    publicDir: PUBLIC_DIR,
    appDir: __dirname,
    basePath,
    cacheControl: "no-cache",
  });

  let cached = null;
  let cachedAt = 0;

  function getSnapshot({ force = false } = {}) {
    const now = Date.now();
    if (!force && cached && now - cachedAt < cacheTtlMs) {
      return cached;
    }
    const kgCtx = loadKnowledgeGraph({
      graphPath: opts.graphPath || null,
      repoRoot,
      store: opts.kgStore || null,
    });
    const raw = buildWorkTimelineData({
      repoRoot,
      repos: opts.repos || null,
      scanSiblings: opts.scanSiblings !== false,
      limitPerRepo: opts.limitPerRepo || 150,
      versionHistoryPath: opts.versionHistoryPath !== undefined ? opts.versionHistoryPath : null,
    });
    const events = stitchTimelineToGraph(raw.events, kgCtx.store);
    const byId = new Map();
    for (const ev of events) byId.set(ev.id, ev);

    cached = {
      scannedAt: raw.scannedAt,
      repos: raw.repos,
      events,
      byId,
      kgCtx,
    };
    cachedAt = now;
    return cached;
  }

  const server = http.createServer(async (req, res) => {
    try {
      const urlObj = new URL(req.url || "/", `http://127.0.0.1:${port}`);
      const rawPath = urlObj.pathname;

      if (basePath && (rawPath === "/" || rawPath === basePath)) {
        res.writeHead(302, { Location: `${basePath}/` });
        return res.end();
      }

      const p = appKit.stripBasePath(rawPath, basePath);

      if (p === "/api/health" && req.method === "GET") {
        const snap = getSnapshot();
        const kgNodes = Object.keys((snap.kgCtx.store && snap.kgCtx.store.state && snap.kgCtx.store.state.nodes) || {}).length;
        return appKit.sendJson(res, 200, {
          ok: true,
          app: "work-timeline",
          version: PKG_VERSION,
          nodeId,
          repoCount: snap.repos.length,
          eventCount: snap.events.length,
          kgNodeCount: kgNodes,
          mqttConnected: Boolean(bus && bus.getSnapshot && bus.getSnapshot().connected),
        }, { req });
      }

      if (p === "/api/timeline" && req.method === "GET") {
        const snap = getSnapshot();
        const { matched, autoSavesHidden } = filterTimelineEvents(snap.events, urlObj.searchParams);
        const rawLim = parseInt(urlObj.searchParams.get("limit") || "200", 10);
        const limit = Math.max(1, Math.min(Number.isFinite(rawLim) ? rawLim : 200, 1000));
        const stats = computeTimelineStats(matched, autoSavesHidden);
        return appKit.sendJson(res, 200, {
          ok: true,
          scannedAt: snap.scannedAt,
          repos: snap.repos,
          stats,
          events: matched.slice(0, limit),
          truncated: matched.length > limit,
        }, { req });
      }

      if (p.startsWith("/api/event/") && req.method === "GET") {
        const id = decodeURIComponent(p.slice("/api/event/".length));
        const snap = getSnapshot();
        const ev = snap.byId.get(id);
        if (!ev) {
          return appKit.sendJson(res, 404, { ok: false, error: `Unknown timeline event '${id}'` }, { req });
        }
        return appKit.sendJson(res, 200, { ok: true, ...getEventDetail(ev, snap.kgCtx.store) }, { req });
      }

      if (p.startsWith("/api/kg-node/") && req.method === "GET") {
        const id = decodeURIComponent(p.slice("/api/kg-node/".length));
        const snap = getSnapshot();
        const detail = getKgNodeTimeline(id, snap.events, snap.kgCtx.store);
        if (!detail) {
          return appKit.sendJson(res, 404, { ok: false, error: `Unknown KG node '${id}'` }, { req });
        }
        return appKit.sendJson(res, 200, { ok: true, ...detail }, { req });
      }

      if (p === "/api/kg-audit" && req.method === "GET") {
        const snap = getSnapshot();
        return appKit.sendJson(res, 200, auditKnowledgeGraphStorage(snap.kgCtx), { req });
      }

      if (p === "/api/refresh" && req.method === "POST") {
        const snap = getSnapshot({ force: true });
        const kgNodes = Object.keys((snap.kgCtx.store && snap.kgCtx.store.state && snap.kgCtx.store.state.nodes) || {}).length;
        return appKit.sendJson(res, 200, {
          ok: true,
          scannedAt: snap.scannedAt,
          repoCount: snap.repos.length,
          eventCount: snap.events.length,
          kgNodeCount: kgNodes,
        }, { req });
      }

      if (req.method === "GET" || req.method === "HEAD") {
        return handleStatic(rawPath, req, res);
      }

      return appKit.sendJson(res, 404, { ok: false, error: "Not found" }, { req });
    } catch (err) {
      const code = err && err.statusCode ? err.statusCode : 500;
      return appKit.sendJson(res, code, { ok: false, error: err && err.message ? err.message : String(err) }, { req });
    }
  });

  async function start() {
    if (bus && typeof bus.start === "function") bus.start();
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, "0.0.0.0", () => {
        server.removeListener("error", reject);
        resolve();
      });
    });
    const addr = server.address();
    return { port: addr ? addr.port : port, basePath };
  }

  async function stop() {
    if (bus && !opts.bus && typeof bus.stop === "function") bus.stop();
    await new Promise((resolve) => server.close(resolve));
  }

  return { server, start, stop };
}

if (require.main === module) {
  const app = createWorkTimelineApp();
  app.start().then((info) => {
    console.log(`[work-timeline] listening on :${info.port} (basePath=${info.basePath || "/"})`);
  });
}

module.exports = { createWorkTimelineApp };
