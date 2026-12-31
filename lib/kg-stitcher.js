"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const { loadShared } = require("./shared-loader");
const { resolveRepoRoot } = require("./repo-scanner");

const STOP_WORDS = new Set([
  "home",
  "data",
  "node",
  "test",
  "apps",
  "file",
  "info",
  "list",
  "main",
  "work",
  "sync",
  "core",
  "tool",
  "room",
  "host",
  "json",
  "auto",
  "save",
]);

function resolveGraphPath({ graphPath = null, repoRoot = null } = {}) {
  if (graphPath) return path.resolve(graphPath);
  if (process.env.POCKET_CLOUD_GRAPH_PATH) return path.resolve(process.env.POCKET_CLOUD_GRAPH_PATH);
  const root = resolveRepoRoot(repoRoot);
  const fallback = path.join(root, ".cluster", "knowledge-graph.json");
  const candidates = [
    fallback,
    path.join(os.homedir(), ".cluster", "knowledge-graph.json"),
    path.join(os.homedir(), ".cluster", "knowledge-graph-app", "knowledge-graph.json"),
  ];
  for (const cand of candidates) {
    if (fs.existsSync(cand)) return cand;
  }
  return fallback;
}

function loadKnowledgeGraph({ graphPath = null, repoRoot = null, store = null } = {}) {
  const kg = loadShared("knowledge-graph");
  if (store) {
    store.ensureLoaded();
    return { store, graphPath: store.filePath || resolveGraphPath({ graphPath, repoRoot }), kg };
  }
  const resolved = resolveGraphPath({ graphPath, repoRoot });
  const loadedStore = new kg.KnowledgeGraphStore({
    filePath: resolved,
    disableSqliteIndex: true,
  });
  loadedStore.load();
  return { store: loadedStore, graphPath: resolved, kg };
}

function buildAdjacencyIndex(store) {
  const adj = new Map();
  for (const e of store.state.edges || []) {
    if (!e || e.validTo) continue;
    if (!adj.has(e.from)) adj.set(e.from, []);
    if (!adj.has(e.to)) adj.set(e.to, []);
    adj.get(e.from).push({ edge: e, direction: "out", neighborId: e.to });
    adj.get(e.to).push({ edge: e, direction: "in", neighborId: e.from });
  }
  return adj;
}

function buildNodeMatchers(store) {
  const nodes = Object.values((store && store.state && store.state.nodes) || {});
  const adj = buildAdjacencyIndex(store);
  const appsByName = new Map();
  const libsByName = new Map();
  const singletonsByName = new Map();
  const searchable = [];

  for (const n of nodes) {
    if (!n || !n.id) continue;
    if (n.type === "app") {
      appsByName.set(n.id.replace(/^app:/, "").toLowerCase(), n);
    } else if (n.type === "shared_lib") {
      libsByName.set(n.id.replace(/^shared_lib:/, "").toLowerCase(), n);
    } else if (n.type === "singleton") {
      singletonsByName.set(n.id.replace(/^singleton:/, "").toLowerCase(), n);
    }

    if (["app", "shared_lib", "singleton", "host", "integration", "room", "waymark_sheet"].includes(n.type)) {
      const terms = new Set();
      const rawTerms = [n.label, n.id.split(":").slice(1).join(":"), ...(n.aliases || [])];
      for (const raw of rawTerms) {
        const clean = String(raw || "").trim().toLowerCase();
        if (clean.length >= 4 && !STOP_WORDS.has(clean)) {
          terms.add(clean);
        }
      }
      if (terms.size > 0) {
        searchable.push({ node: n, terms: Array.from(terms) });
      }
    }
  }

  return { adj, appsByName, libsByName, singletonsByName, searchable };
}

function escapeRegex(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function addCandidate(map, node, score, reason, adj) {
  if (!node) return;
  const prev = map.get(node.id);
  if (prev && prev.score >= score) return;
  map.set(node.id, {
    id: node.id,
    type: node.type,
    label: node.label || node.id,
    namespace: node.namespace || "custom",
    verified: Boolean(node.verified),
    score,
    reason,
    neighborCount: (adj.get(node.id) || []).length,
  });
}

function stitchEvent(ev, matchers) {
  const { adj, appsByName, libsByName, singletonsByName, searchable } = matchers;
  const links = new Map();

  if (ev.kind === "release" && ev.targetName) {
    const key = String(ev.targetName).toLowerCase();
    if (ev.targetCategory === "apps" && appsByName.has(key)) {
      addCandidate(links, appsByName.get(key), 1.0, "release-target", adj);
    } else if (ev.targetCategory === "sharedLibs" && libsByName.has(key)) {
      addCandidate(links, libsByName.get(key), 1.0, "release-target", adj);
    } else if (key === "pocket-cloud-agent" && appsByName.size > 0) {
      for (const node of searchable) {
        if (node.node.type === "host" && node.node.attrs && node.node.attrs.role === "primary") {
          addCandidate(links, node.node, 0.75, "core-release", adj);
        }
      }
    }
  }

  const repoKey = String(ev.repo || "").toLowerCase();
  if ((repoKey === "waymark" || repoKey === "waymark-lite") && appsByName.has("waymark")) {
    addCandidate(links, appsByName.get("waymark"), 0.95, `repo:${repoKey}`, adj);
  }

  for (const f of ev.files || []) {
    const appM = String(f).match(/^apps\/([a-z0-9-]+)\//i);
    if (appM && appsByName.has(appM[1].toLowerCase())) {
      addCandidate(links, appsByName.get(appM[1].toLowerCase()), 0.95, `path:apps/${appM[1]}`, adj);
    }
    const libM = String(f).match(/^shared\/([a-z0-9-]+)\//i);
    if (libM && libsByName.has(libM[1].toLowerCase())) {
      addCandidate(links, libsByName.get(libM[1].toLowerCase()), 0.95, `path:shared/${libM[1]}`, adj);
    }
    if (/^(?:controller|agent)\//i.test(String(f)) && libsByName.has("knowledge-graph") && /graph/i.test(String(f))) {
      addCandidate(links, libsByName.get("knowledge-graph"), 0.9, "path:graph-controller", adj);
    }
  }

  if (ev.scope) {
    const sc = String(ev.scope).toLowerCase();
    if (appsByName.has(sc)) addCandidate(links, appsByName.get(sc), 0.85, `scope:${sc}`, adj);
    if (libsByName.has(sc)) addCandidate(links, libsByName.get(sc), 0.85, `scope:${sc}`, adj);
    if (singletonsByName.has(sc)) addCandidate(links, singletonsByName.get(sc), 0.85, `scope:${sc}`, adj);
  }

  const hay = `${ev.title || ""} ${ev.scope || ""}`.toLowerCase();
  for (const item of searchable) {
    if (links.has(item.node.id)) continue;
    for (const term of item.terms) {
      const re = new RegExp(`(^|[^a-z0-9])${escapeRegex(term)}($|[^a-z0-9])`, "i");
      if (re.test(hay)) {
        addCandidate(links, item.node, 0.65, `mention:${term}`, adj);
        break;
      }
    }
  }

  const kgLinks = Array.from(links.values())
    .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id))
    .slice(0, 8);

  return {
    ...ev,
    kgLinks,
  };
}

function stitchTimelineToGraph(events, store) {
  if (!store || !store.state) {
    return (events || []).map((ev) => ({ ...ev, kgLinks: [] }));
  }
  const matchers = buildNodeMatchers(store);
  return (events || []).map((ev) => stitchEvent(ev, matchers));
}

function summarizeNodeNeighbors(nodeId, store, adj, limit = 12) {
  const entries = adj.get(nodeId) || [];
  const priority = { HOSTS: 5, USES_LIB: 4, DEPENDS_ON: 3, LOCATED_IN: 2, STORED_IN: 1 };
  return entries
    .map((entry) => {
      const other = store.state.nodes[entry.neighborId];
      if (!other) return null;
      return {
        edgeId: entry.edge.id,
        edgeType: entry.edge.type,
        direction: entry.direction,
        nodeId: other.id,
        nodeType: other.type,
        nodeLabel: other.label || other.id,
        namespace: other.namespace || "custom",
        rank: priority[entry.edge.type] || 0,
      };
    })
    .filter(Boolean)
    .sort((a, b) => b.rank - a.rank || a.nodeId.localeCompare(b.nodeId))
    .slice(0, limit);
}

function getEventDetail(event, store) {
  if (!event) return null;
  if (!store || !store.state) {
    return { event, kgContext: [] };
  }
  const adj = buildAdjacencyIndex(store);
  const kgContext = (event.kgLinks || []).map((link) => {
    const node = store.state.nodes[link.id];
    const attrs = (node && node.attrs) || {};
    return {
      ...link,
      summary: attrs.description || attrs.summary || (node && node.notes) || null,
      url: attrs.url || attrs.waymarkUrl || null,
      port: attrs.port || null,
      version: attrs.version || attrs.catalogVersion || null,
      neighbors: summarizeNodeNeighbors(link.id, store, adj, 10),
    };
  });
  return { event, kgContext };
}

function getKgNodeTimeline(rawNodeId, stitchedEvents, store) {
  if (!store || !store.state) return null;
  const resolvedId = (typeof store.resolveNodeId === "function" && store.resolveNodeId(rawNodeId)) || rawNodeId;
  const node = store.state.nodes[resolvedId];
  if (!node) return null;
  const adj = buildAdjacencyIndex(store);
  const neighbors = summarizeNodeNeighbors(resolvedId, store, adj, 24);
  const matchingEvents = (stitchedEvents || []).filter((ev) =>
    (ev.kgLinks || []).some((l) => l.id === resolvedId)
  );
  return {
    node: {
      id: node.id,
      type: node.type,
      label: node.label || node.id,
      namespace: node.namespace || "custom",
      privacyScope: node.privacyScope || "private",
      verified: Boolean(node.verified),
      tags: node.tags || [],
      notes: node.notes || null,
      attrs: node.attrs || {},
    },
    neighbors,
    eventCount: matchingEvents.length,
    events: matchingEvents,
  };
}

function safeStatBytes(filePath) {
  try {
    if (filePath && fs.existsSync(filePath)) {
      return fs.statSync(filePath).size;
    }
  } catch {}
  return 0;
}

function auditKnowledgeGraphStorage({ store, graphPath, kg } = {}) {
  const basePath = graphPath || (store && store.filePath) || "";
  const dbPath = basePath ? basePath.replace(/\.json$/i, "") + ".db" : "";
  const legacySqlitePath = basePath ? basePath.replace(/\.json$/i, "") + ".sqlite" : "";
  const sqlitePath = dbPath && fs.existsSync(dbPath) ? dbPath : legacySqlitePath;
  const vectorsPath = basePath ? basePath.replace(/\.json$/i, "") + ".vectors.json" : "";

  const jsonBytes = safeStatBytes(basePath);
  const sqliteBytes = safeStatBytes(sqlitePath);
  const vectorsBytes = safeStatBytes(vectorsPath);

  const state = (store && store.state) || {};
  const nodes = Object.values(state.nodes || {});
  const edges = Array.isArray(state.edges) ? state.edges : [];
  const audit = store && typeof store.buildAuditReport === "function" ? store.buildAuditReport() : {};

  const staticTypes = new Set((kg && kg.NODE_TYPES) || []);
  const dynamicTypes = Array.from(
    new Set(nodes.map((n) => n.type).filter((t) => t && !staticTypes.has(t)))
  ).sort();

  let vectorCount = 0;
  let vectorDim = 0;
  if (vectorsBytes > 0 && vectorsBytes < 64 * 1024 * 1024) {
    try {
      const vecParsed = JSON.parse(fs.readFileSync(vectorsPath, "utf8"));
      const entries = Object.values((vecParsed && vecParsed.vectors) || {});
      vectorCount = entries.length;
      if (entries[0] && Array.isArray(entries[0].vector)) {
        vectorDim = entries[0].vector.length;
      }
    } catch {}
  }
  const estimatedBinaryVectorBytes = vectorCount * (vectorDim > 0 ? vectorDim * 4 + 48 : 3120);

  const findings = [
    {
      id: "full-rewrite-amplification",
      severity: "high",
      title: "Full-Graph Synchronous Rewrite on Every Save",
      detail: `Every KnowledgeGraphStore.save() serializes ${Math.round(jsonBytes / 1024)} KB of JSON and runs DELETE+INSERT rebuilds across ${nodes.length} nodes and ${edges.length} edges in SQLite.`,
      recommendation: "Promote SQLite WAL to canonical primary store with incremental row-level UPSERTs and trigger-maintained FTS5.",
    },
    {
      id: "uncompressed-vector-json",
      severity: "high",
      title: "Uncompressed JSON Semantic Vectors",
      detail: `${Math.round(vectorsBytes / 1024)} KB stored as text JSON (${vectorCount} vectors). Binary Float32Array BLOBs require ~${Math.round(estimatedBinaryVectorBytes / 1024)} KB (~${vectorsBytes > 0 && estimatedBinaryVectorBytes > 0 ? (vectorsBytes / estimatedBinaryVectorBytes).toFixed(1) : "3.8"}x smaller).`,
      recommendation: "Store embeddings inside an embeddings(node_id, model, dim, content_hash, vector_blob BLOB) SQLite table.",
    },
    {
      id: "linear-traversal-scans",
      severity: "medium",
      title: "Linear Array Edge Scans in Traversals",
      detail: "upsertEdge(), neighbors(), impactAnalysis(), and queryPattern() scan flat state.edges arrays per hop instead of indexed adjacency.",
      recommendation: "Use SQLite composite indexes (from_id, type, valid_to) / (to_id, type, valid_to) and WITH RECURSIVE CTEs.",
    },
    {
      id: "schema-exporter-drift",
      severity: "medium",
      title: "Static Schema & N-Quads Prefix Drift",
      detail: `Found ${dynamicTypes.length} runtime node type(s) (${dynamicTypes.join(", ") || "none"}) outside schema.js NODE_TYPES; N-Quads exporter drops external ontology CURIEs.`,
      recommendation: "Drive schema exports from schemaRegistry.listNodeTypes() and expand schema:/brick:/prov:/doap: prefixes in N-Quads.",
    },
    {
      id: "split-brain-paths",
      severity: "low",
      title: "Split CLI vs App Default Paths & Snapshot Replication",
      detail: "CLI writes .cluster/knowledge-graph.json while the web app defaults to ~/.cluster/knowledge-graph-app/; override sync lacks tombstones.",
      recommendation: "Unify on a single StorageAdapter path and replicate overrides via an append-only override_journal table.",
    },
  ];

  return {
    ok: true,
    measuredAt: new Date().toISOString(),
    docPath: "docs/13-knowledge-graph-storage-audit.md",
    files: {
      json: { path: basePath, bytes: jsonBytes, exists: jsonBytes > 0 },
      sqlite: { path: sqlitePath, bytes: sqliteBytes, exists: sqliteBytes > 0 },
      vectors: {
        path: vectorsPath,
        bytes: vectorsBytes,
        exists: vectorsBytes > 0,
        vectorCount,
        vectorDim,
        estimatedBinaryBytes: estimatedBinaryVectorBytes,
      },
      totalBytes: jsonBytes + sqliteBytes + vectorsBytes,
    },
    topology: {
      nodeCount: nodes.length,
      edgeCount: edges.length,
      historyCount: Array.isArray(state.history) ? state.history.length : 0,
      overrideCount:
        Object.keys((state.overrides && state.overrides.nodePatches) || {}).length +
        Object.keys((state.overrides && state.overrides.addedNodes) || {}).length +
        ((state.overrides && state.overrides.addedEdges) || []).length,
      connectedComponents: audit.connectedComponents || 0,
      isolatedNodeCount: audit.isolatedNodeCount || 0,
      dynamicTypes,
    },
    findings,
    proposal: {
      primaryEngine: "SQLite WAL (node:sqlite) + JSON1 + Trigger FTS5",
      vectorEncoding: "IEEE-754 Float32Array BLOB in embeddings table",
      queryLanguage: "SQLite WITH RECURSIVE CTEs + constrained openCypher read-subset",
      interchangeFormat: "JSON-LD 1.1 (@context: schema.org, Brick, PROV-O, DOAP) & RDF N-Quads",
      replication: "Append-only override_journal with causal op_id & deletion tombstones",
    },
  };
}

module.exports = {
  loadKnowledgeGraph,
  stitchTimelineToGraph,
  getEventDetail,
  getKgNodeTimeline,
  auditKnowledgeGraphStorage,
};
