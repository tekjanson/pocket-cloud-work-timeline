"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync } = require("child_process");

function isRepoRootDir(dirPath) {
  if (!dirPath) return false;
  return (
    fs.existsSync(path.join(dirPath, ".git")) ||
    fs.existsSync(path.join(dirPath, "apps", "catalog.json"))
  );
}

function resolveRepoRoot(explicitRoot = null) {
  if (explicitRoot) return path.resolve(explicitRoot);
  if (process.env.WORK_TIMELINE_REPO_ROOT) {
    return path.resolve(process.env.WORK_TIMELINE_REPO_ROOT);
  }
  if (process.env.POCKET_CLOUD_REPO_ROOT) {
    return path.resolve(process.env.POCKET_CLOUD_REPO_ROOT);
  }
  const sourceFallback = path.resolve(__dirname, "..", "..", "..");
  const candidates = [
    sourceFallback,
    path.join(os.homedir(), "Documents", "Code", "android-server-cluster-setup"),
    path.join(os.homedir(), "pocket-cloud"),
    path.join(os.homedir(), "android-server-cluster-setup"),
  ];
  for (const cand of candidates) {
    if (isRepoRootDir(cand)) return cand;
  }
  return sourceFallback;
}

const REPO_COLORS = {
  "pocket-cloud": "#8b5cf6",
  "android-server-cluster-setup": "#8b5cf6",
  "waymark": "#38bdf8",
  "waymark-lite": "#14b8a6",
  "swift-irons": "#f59e0b",
};

const PALETTE = ["#ec4899", "#10b981", "#3b82f6", "#f97316", "#a855f7", "#22d3ee"];

function pickRepoColor(id, index = 0) {
  const key = String(id || "").toLowerCase();
  return REPO_COLORS[key] || PALETTE[index % PALETTE.length];
}

function getRepoMeta(repoPath) {
  try {
    const revCountRaw = execFileSync("git", ["-C", repoPath, "rev-list", "--count", "HEAD"], {
      encoding: "utf8",
      timeout: 5000,
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
    const totalCommits = parseInt(revCountRaw, 10) || 0;
    if (totalCommits <= 0) return null;

    let branch = "main";
    try {
      branch = execFileSync("git", ["-C", repoPath, "rev-parse", "--abbrev-ref", "HEAD"], {
        encoding: "utf8",
        timeout: 4000,
        stdio: ["ignore", "pipe", "pipe"],
      }).trim() || "main";
    } catch {}

    let remote = null;
    try {
      remote = execFileSync("git", ["-C", repoPath, "remote", "get-url", "origin"], {
        encoding: "utf8",
        timeout: 4000,
        stdio: ["ignore", "pipe", "pipe"],
      }).trim() || null;
    } catch {}

    return { totalCommits, branch, remote };
  } catch {
    return null;
  }
}

function normalizeRepoSpec(entry, index = 0) {
  const absPath = path.resolve(entry.path);
  const rawName = entry.id || path.basename(absPath);
  const id = String(rawName).toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "");
  const label = entry.label || (id === "pocket-cloud" || id === "android-server-cluster-setup" ? "Pocket Cloud" : path.basename(absPath));
  return {
    id,
    label,
    path: absPath,
    color: entry.color || pickRepoColor(id, index),
  };
}

function discoverRepos({ repoRoot, repos = null, scanSiblings = true } = {}) {
  if (Array.isArray(repos) && repos.length > 0) {
    return repos
      .filter((r) => r && r.path && fs.existsSync(path.join(r.path, ".git")))
      .map((r, idx) => normalizeRepoSpec(r, idx))
      .map((r) => {
        const meta = getRepoMeta(r.path);
        return meta ? { ...r, ...meta } : null;
      })
      .filter(Boolean);
  }

  const root = resolveRepoRoot(repoRoot);
  const seenPaths = new Set();
  const candidates = [];

  function addCandidate(dirPath, opts = {}) {
    const abs = path.resolve(dirPath);
    if (seenPaths.has(abs)) return;
    if (!fs.existsSync(path.join(abs, ".git"))) return;
    seenPaths.add(abs);
    candidates.push({ path: abs, ...opts });
  }

  addCandidate(root, { id: "pocket-cloud", label: "Pocket Cloud", color: "#8b5cf6" });

  const catalogPath = path.join(root, "apps", "catalog.json");
  if (fs.existsSync(catalogPath)) {
    try {
      const cat = JSON.parse(fs.readFileSync(catalogPath, "utf8"));
      for (const spec of Object.values((cat && cat.apps) || {})) {
        if (!spec || !spec.sourceDir) continue;
        const resolved = path.resolve(root, spec.sourceDir);
        if (resolved !== root && !resolved.startsWith(root + path.sep)) {
          addCandidate(resolved, { label: spec.displayName || path.basename(resolved) });
        }
      }
    } catch {}
  }

  if (scanSiblings) {
    const parent = path.dirname(root);
    const skipGroups = new Set(["test", "build", "node_modules", "playwright-report"]);
    try {
      for (const ent of fs.readdirSync(parent, { withFileTypes: true })) {
        if (!ent.isDirectory()) continue;
        if (ent.name.endsWith(".worktrees") || ent.name.startsWith(".")) continue;
        const fullDir = path.join(parent, ent.name);
        if (fs.existsSync(path.join(fullDir, ".git"))) {
          addCandidate(fullDir);
          continue;
        }
        if (skipGroups.has(ent.name)) continue;
        try {
          for (const sub of fs.readdirSync(fullDir, { withFileTypes: true })) {
            if (!sub.isDirectory()) continue;
            if (sub.name.endsWith(".worktrees") || sub.name.startsWith(".")) continue;
            const childDir = path.join(fullDir, sub.name);
            if (!fs.existsSync(path.join(childDir, ".git"))) continue;
            try {
              const remoteUrl = execFileSync(
                "git",
                ["-C", childDir, "remote", "get-url", "origin"],
                { encoding: "utf8", timeout: 4000, stdio: ["ignore", "pipe", "pipe"] }
              ).trim();
              const remoteFilterRaw = String(process.env.WORK_TIMELINE_REMOTE_FILTER || process.env.GITHUB_OWNER || "").trim();
              const remoteAllowed = remoteFilterRaw
                ? new RegExp(remoteFilterRaw.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i").test(remoteUrl)
                : /pocket-cloud|waymark/i.test(remoteUrl) || Boolean(remoteUrl);
              if (remoteAllowed) {
                addCandidate(childDir);
              }
            } catch {}
          }
        } catch {}
      }
    } catch {}
  }

  const out = [];
  for (let i = 0; i < candidates.length; i += 1) {
    const spec = normalizeRepoSpec(candidates[i], i);
    const meta = getRepoMeta(spec.path);
    if (!meta) continue;
    out.push({ ...spec, ...meta });
  }
  return out;
}

function inferScopeFromFiles(files = []) {
  for (const f of files) {
    const appMatch = String(f).match(/^apps\/([a-z0-9-]+)\//i);
    if (appMatch) return appMatch[1];
    const sharedMatch = String(f).match(/^shared\/([a-z0-9-]+)\//i);
    if (sharedMatch) return sharedMatch[1];
    const topMatch = String(f).match(/^(controller|agent|scripts|docs)\//i);
    if (topMatch) return topMatch[1];
  }
  return null;
}

function classifyCommit(subject, files = [], refs = "") {
  const title = String(subject || "").trim();
  const refStr = String(refs || "");
  if (/^chore\(auto-save\)/i.test(title)) {
    return { kind: "auto-save", isAutoSave: true, scope: inferScopeFromFiles(files) || "auto-save" };
  }

  const conv = title.match(/^(feat|fix|refactor|docs|test|perf|chore|build|ci)(?:\(([^)]+)\))?!?:\s*/i);
  let kind = conv ? conv[1].toLowerCase() : "other";
  const scope = conv && conv[2] ? conv[2].trim().toLowerCase() : inferScopeFromFiles(files);

  if (/tag:\s*v?\d+\.\d+/i.test(refStr) || /\brelease\b/i.test(title) || /^chore\(release\)/i.test(title)) {
    kind = "release";
  } else if (kind === "other") {
    if (/^(add|implement|introduce|create|build|support)\b/i.test(title)) kind = "feat";
    else if (/^(fix|resolve|patch|prevent|repair|tighten|guard)\b/i.test(title)) kind = "fix";
    else if (/^(doc|docs|update readme|document)\b/i.test(title)) kind = "docs";
    else if (/^(refactor|clean|split|extract|dedupe)\b/i.test(title)) kind = "refactor";
  }

  return { kind, isAutoSave: false, scope: scope || null };
}

function scanRepoGitLog(repoSpec, { limit = 150 } = {}) {
  const maxCount = Math.max(1, Math.min(Number(limit) || 150, 500));
  const marker = "---PC-COMMIT---";
  try {
    const raw = execFileSync(
      "git",
      [
        "-C",
        repoSpec.path,
        "log",
        "-n",
        String(maxCount),
        "--date=iso-strict",
        `--format=${marker}%n%H%x1f%h%x1f%aI%x1f%an%x1f%D%x1f%s`,
        "--name-only",
      ],
      { encoding: "utf8", maxBuffer: 16 * 1024 * 1024, timeout: 10000, stdio: ["ignore", "pipe", "pipe"] }
    );

    const blocks = raw.split(marker).map((b) => b.trim()).filter(Boolean);
    const commits = [];
    for (const block of blocks) {
      const lines = block.split("\n");
      const header = lines[0] || "";
      const parts = header.split("\x1f");
      if (parts.length < 6) continue;
      const [sha, shortSha, date, author, refs, ...subjectRest] = parts;
      const title = subjectRest.join(" ").trim();
      const files = lines.slice(1).map((l) => l.trim()).filter(Boolean);
      const cls = classifyCommit(title, files, refs);
      const day = String(date || "").slice(0, 10);
      commits.push({
        id: `commit:${repoSpec.id}:${shortSha}`,
        kind: cls.kind,
        isAutoSave: cls.isAutoSave,
        repo: repoSpec.id,
        repoLabel: repoSpec.label,
        repoColor: repoSpec.color,
        sha,
        shortSha,
        date,
        day,
        author: author || "unknown",
        title: title || "(no commit message)",
        scope: cls.scope,
        refs: refs ? refs.trim() : "",
        files: files.slice(0, 40),
        fileCount: files.length,
      });
    }
    return { ok: true, commits };
  } catch (err) {
    return { ok: false, error: err && err.message ? err.message : String(err), commits: [] };
  }
}

function extractVersionReleases(versionHistoryPath) {
  if (!versionHistoryPath || !fs.existsSync(versionHistoryPath)) return [];
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(versionHistoryPath, "utf8"));
  } catch {
    return [];
  }

  const events = [];
  for (const category of ["core", "sharedLibs", "apps"]) {
    const bucket = parsed[category];
    if (!bucket || typeof bucket !== "object") continue;
    for (const [name, entry] of Object.entries(bucket)) {
      const releases = Array.isArray(entry && entry.releases) ? entry.releases : [];
      for (const rel of releases) {
        if (!rel || !rel.version) continue;
        const dateStr = rel.timestamp || (rel.date ? `${rel.date}T12:00:00.000Z` : new Date(0).toISOString());
        const day = String(rel.date || dateStr).slice(0, 10);
        const shortSha = rel.commit ? String(rel.commit).slice(0, 7) : null;
        const summary = rel.summary ? String(rel.summary).trim() : "Release";
        events.push({
          id: `release:${category}:${name}:${rel.version}`,
          kind: "release",
          isAutoSave: false,
          repo: "pocket-cloud",
          repoLabel: "Pocket Cloud",
          repoColor: "#8b5cf6",
          sha: rel.commit || null,
          shortSha,
          date: dateStr,
          day,
          author: rel.bump ? `release (${rel.bump})` : "release",
          title: `${name} v${rel.version} — ${summary}`,
          scope: name,
          refs: `v${rel.version}`,
          releaseVersion: rel.version,
          previousVersion: rel.previousVersion || null,
          targetCategory: category,
          targetName: name,
          files: [],
          fileCount: 0,
        });
      }
    }
  }
  return events;
}

function buildWorkTimelineData({
  repoRoot = null,
  repos = null,
  scanSiblings = true,
  limitPerRepo = 150,
  versionHistoryPath = null,
} = {}) {
  const root = resolveRepoRoot(repoRoot);
  const discovered = discoverRepos({ repoRoot: root, repos, scanSiblings });
  const events = [];
  const repoSummaries = [];

  for (const repoSpec of discovered) {
    const res = scanRepoGitLog(repoSpec, { limit: limitPerRepo });
    events.push(...res.commits);
    repoSummaries.push({
      id: repoSpec.id,
      label: repoSpec.label,
      color: repoSpec.color,
      branch: repoSpec.branch,
      totalCommits: repoSpec.totalCommits,
      scannedCommits: res.commits.length,
      remote: repoSpec.remote || null,
    });
  }

  const vhPath = versionHistoryPath !== null ? versionHistoryPath : path.join(root, "apps", "version-history.json");
  const releases = extractVersionReleases(vhPath);
  events.push(...releases);

  events.sort((a, b) => {
    const ta = Date.parse(a.date || 0) || 0;
    const tb = Date.parse(b.date || 0) || 0;
    if (tb !== ta) return tb - ta;
    return String(a.id).localeCompare(String(b.id));
  });

  return {
    scannedAt: new Date().toISOString(),
    repos: repoSummaries,
    events,
  };
}

module.exports = {
  resolveRepoRoot,
  discoverRepos,
  scanRepoGitLog,
  classifyCommit,
  extractVersionReleases,
  buildWorkTimelineData,
};
