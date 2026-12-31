"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync } = require("child_process");

const { createWorkTimelineApp } = require("../server");
const { resolveRepoRoot, buildWorkTimelineData, classifyCommit } = require("../lib/repo-scanner");
const { stitchTimelineToGraph, auditKnowledgeGraphStorage } = require("../lib/kg-stitcher");
const { loadShared } = require("../lib/shared-loader");

const kg = loadShared("knowledge-graph");

function makeFixtureRepo(tmpDir) {
  const repoDir = path.join(tmpDir, "fixture-repo");
  fs.mkdirSync(path.join(repoDir, "apps", "home-hub"), { recursive: true });
  fs.mkdirSync(path.join(repoDir, "shared", "app-kit"), { recursive: true });

  const git = (args) =>
    execFileSync("git", ["-C", repoDir, ...args], {
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "Test Dev",
        GIT_AUTHOR_EMAIL: "test@pocket-cloud.local",
        GIT_COMMITTER_NAME: "Test Dev",
        GIT_COMMITTER_EMAIL: "test@pocket-cloud.local",
      },
    });

  git(["init", "-b", "main"]);
  fs.writeFileSync(path.join(repoDir, "apps", "home-hub", "server.js"), "// v1\n", "utf8");
  git(["add", "."]);
  git(["commit", "-m", "feat(home-hub): add timeline test"]);

  fs.writeFileSync(path.join(repoDir, "shared", "app-kit", "index.js"), "// v2\n", "utf8");
  git(["add", "."]);
  git(["commit", "-m", "fix(app-kit): header bug"]);

  fs.writeFileSync(path.join(repoDir, "apps", "home-hub", "server.js"), "// v3\n", "utf8");
  git(["add", "."]);
  git(["commit", "-m", "chore(auto-save): checkpoint 1 file (apps/home-hub)"]);

  const vhPath = path.join(tmpDir, "version-history.json");
  fs.writeFileSync(
    vhPath,
    JSON.stringify({
      apps: {
        "home-hub": {
          currentVersion: "1.2.0",
          releases: [
            {
              version: "1.2.0",
              previousVersion: "1.1.9",
              date: "2026-12-08",
              timestamp: "2026-12-08T18:00:00.000Z",
              bump: "minor",
              summary: "Timeline release fixture",
            },
          ],
        },
      },
    }),
    "utf8"
  );

  return { repoDir, vhPath };
}

function makeFixtureGraphStore(tmpDir) {
  const graphPath = path.join(tmpDir, "knowledge-graph.json");
  const store = new kg.KnowledgeGraphStore({ filePath: graphPath, disableSqliteIndex: true });
  store.load();
  store.upsertNode({
    id: "host:node-1",
    type: "host",
    label: "node-1",
    namespace: "infra",
    privacyScope: "lan",
    attrs: { role: "web" },
  });
  store.upsertNode({
    id: "app:home-hub",
    type: "app",
    label: "Home Hub",
    namespace: "infra",
    privacyScope: "lan",
    attrs: { port: 3100, description: "Smart home hub" },
  });
  store.upsertNode({
    id: "shared_lib:app-kit",
    type: "shared_lib",
    label: "app-kit",
    namespace: "code",
    privacyScope: "public",
    attrs: { description: "HTTP + static server foundation" },
  });
  store.upsertEdge({ from: "host:node-1", to: "app:home-hub", type: "HOSTS" });
  store.upsertEdge({ from: "app:home-hub", to: "shared_lib:app-kit", type: "USES_LIB" });
  store.save();
  return { store, graphPath };
}

test("resolveRepoRoot locates checkout and respects overrides", () => {
  const prevWork = process.env.WORK_TIMELINE_REPO_ROOT;
  const prevPc = process.env.POCKET_CLOUD_REPO_ROOT;
  try {
    delete process.env.WORK_TIMELINE_REPO_ROOT;
    delete process.env.POCKET_CLOUD_REPO_ROOT;
    const detected = resolveRepoRoot();
    if (fs.existsSync(path.join(__dirname, "..", "..", "catalog.json"))) {
      assert.ok(
        fs.existsSync(path.join(detected, ".git")) &&
          fs.existsSync(path.join(detected, "apps", "catalog.json")),
        `expected valid repo root, got ${detected}`
      );
    } else {
      assert.ok(typeof detected === "string" && detected.length > 0, `expected non-empty repo root fallback, got ${detected}`);
    }

    const explicit = path.join(os.tmpdir(), "wt-explicit-root");
    assert.equal(resolveRepoRoot(explicit), path.resolve(explicit));

    const envRoot = path.join(os.tmpdir(), "wt-env-root");
    process.env.WORK_TIMELINE_REPO_ROOT = envRoot;
    assert.equal(resolveRepoRoot(), path.resolve(envRoot));
  } finally {
    if (prevWork === undefined) delete process.env.WORK_TIMELINE_REPO_ROOT;
    else process.env.WORK_TIMELINE_REPO_ROOT = prevWork;
    if (prevPc === undefined) delete process.env.POCKET_CLOUD_REPO_ROOT;
    else process.env.POCKET_CLOUD_REPO_ROOT = prevPc;
  }
});

test("repo-scanner classifies commits and merges version releases", () => {
  const auto = classifyCommit("chore(auto-save): checkpoint 2 file(s)", []);
  assert.equal(auto.isAutoSave, true);
  assert.equal(auto.kind, "auto-save");

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wt-scan-"));
  try {
    const { repoDir, vhPath } = makeFixtureRepo(tmpDir);
    const data = buildWorkTimelineData({
      repoRoot: repoDir,
      repos: [{ id: "pocket-cloud", label: "Pocket Cloud", path: repoDir }],
      scanSiblings: false,
      versionHistoryPath: vhPath,
    });
    assert.equal(data.repos.length, 1);
    assert.equal(data.events.length, 4);
    assert.ok(data.events.some((e) => e.kind === "feat" && e.scope === "home-hub"));
    assert.ok(data.events.some((e) => e.kind === "fix" && e.scope === "app-kit"));
    assert.ok(data.events.some((e) => e.kind === "auto-save" && e.isAutoSave));
    assert.ok(data.events.some((e) => e.kind === "release" && e.releaseVersion === "1.2.0"));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("kg-stitcher links commits to KG nodes and audits storage", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wt-kg-"));
  try {
    const { repoDir, vhPath } = makeFixtureRepo(tmpDir);
    const { store, graphPath } = makeFixtureGraphStore(tmpDir);
    const data = buildWorkTimelineData({
      repoRoot: repoDir,
      repos: [{ id: "pocket-cloud", label: "Pocket Cloud", path: repoDir }],
      scanSiblings: false,
      versionHistoryPath: vhPath,
    });
    const stitched = stitchTimelineToGraph(data.events, store);
    const featEv = stitched.find((e) => e.kind === "feat");
    assert.ok(featEv);
    assert.ok(featEv.kgLinks.some((l) => l.id === "app:home-hub"));

    const fixEv = stitched.find((e) => e.kind === "fix");
    assert.ok(fixEv);
    assert.ok(fixEv.kgLinks.some((l) => l.id === "shared_lib:app-kit"));

    const audit = auditKnowledgeGraphStorage({ store, graphPath, kg });
    assert.equal(audit.ok, true);
    assert.ok(audit.files.json.bytes > 0);
    assert.equal(audit.topology.nodeCount, 3);
    assert.ok(Array.isArray(audit.findings) && audit.findings.length >= 4);
    assert.ok(audit.proposal && audit.proposal.primaryEngine.includes("SQLite"));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("work-timeline HTTP server serves timeline, KG stitching, audit, and shared UI", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wt-srv-"));
  const { repoDir, vhPath } = makeFixtureRepo(tmpDir);
  const { store, graphPath } = makeFixtureGraphStore(tmpDir);

  const app = createWorkTimelineApp({
    port: 0,
    disableMqtt: true,
    repoRoot: repoDir,
    repos: [{ id: "pocket-cloud", label: "Pocket Cloud", path: repoDir }],
    scanSiblings: false,
    versionHistoryPath: vhPath,
    graphPath,
    kgStore: store,
  });
  const info = await app.start();
  try {
    const base = `http://127.0.0.1:${info.port}/work-timeline`;

    const h = await fetch(`${base}/api/health`);
    assert.equal(h.status, 200);
    const hBody = await h.json();
    assert.equal(hBody.ok, true);
    assert.equal(hBody.app, "work-timeline");
    assert.equal(hBody.repoCount, 1);
    assert.equal(hBody.kgNodeCount, 3);

    const tl = await fetch(`${base}/api/timeline`);
    assert.equal(tl.status, 200);
    const tlBody = await tl.json();
    assert.equal(tlBody.ok, true);
    assert.equal(tlBody.events.length, 3);
    assert.equal(tlBody.stats.autoSavesHidden, 1);

    const tlAll = await fetch(`${base}/api/timeline?includeAutoSave=1`);
    const tlAllBody = await tlAll.json();
    assert.equal(tlAllBody.events.length, 4);

    const tlFeat = await fetch(`${base}/api/timeline?kind=feat&kgNode=app:home-hub`);
    const tlFeatBody = await tlFeat.json();
    assert.equal(tlFeatBody.events.length, 1);
    const featId = tlFeatBody.events[0].id;

    const evRes = await fetch(`${base}/api/event/${encodeURIComponent(featId)}`);
    assert.equal(evRes.status, 200);
    const evBody = await evRes.json();
    assert.equal(evBody.ok, true);
    assert.ok(evBody.kgContext.some((c) => c.id === "app:home-hub"));

    const kgNodeRes = await fetch(`${base}/api/kg-node/${encodeURIComponent("app:home-hub")}`);
    assert.equal(kgNodeRes.status, 200);
    const kgNodeBody = await kgNodeRes.json();
    assert.equal(kgNodeBody.ok, true);
    assert.ok(kgNodeBody.neighbors.some((n) => n.nodeId === "shared_lib:app-kit"));

    const auditRes = await fetch(`${base}/api/kg-audit`);
    assert.equal(auditRes.status, 200);
    const auditBody = await auditRes.json();
    assert.equal(auditBody.ok, true);

    const refRes = await fetch(`${base}/api/refresh`, { method: "POST" });
    assert.equal(refRes.status, 200);
    const refBody = await refRes.json();
    assert.equal(refBody.ok, true);

    const idxRes = await fetch(`${base}/`);
    assert.equal(idxRes.status, 200);

    const tok = await fetch(`${base}/shared-ui/tokens.css`);
    assert.equal(tok.status, 200);
  } finally {
    await app.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
