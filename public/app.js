"use strict";

(function initWorkTimeline() {
  const UI = window.PocketUI;
  const el = UI.el;
  const motion = UI.motion;

  const state = {
    view: "timeline",
    repo: "",
    kind: "",
    kgNode: "",
    kgTrail: [],
    day: "",
    q: "",
    includeAutoSave: false,
    selectedEventId: null,
    timeline: null,
    audit: null,
  };

  const dom = {
    tabGroup: document.querySelector(".tab-group"),
    tabGlider: document.getElementById("tabGlider"),
    tabTimeline: document.getElementById("tabTimeline"),
    tabAudit: document.getElementById("tabAudit"),
    btnRefresh: document.getElementById("btnRefresh"),
    viewTimeline: document.getElementById("viewTimeline"),
    viewAudit: document.getElementById("viewAudit"),
    statusLine: document.getElementById("statusLine"),
    kpiGrid: document.getElementById("kpiGrid"),
    velocityBars: document.getElementById("velocityBars"),
    repoSelect: document.getElementById("repoSelect"),
    searchInput: document.getElementById("searchInput"),
    autoSaveToggle: document.getElementById("autoSaveToggle"),
    kindPills: document.getElementById("kindPills"),
    kindGlider: document.getElementById("kindGlider"),
    activePivotBadge: document.getElementById("activePivotBadge"),
    timelineList: document.getElementById("timelineList"),
    inspectorBody: document.getElementById("inspectorBody"),
    auditContent: document.getElementById("auditContent"),
  };

  function formatBytes(bytes) {
    const n = Number(bytes) || 0;
    if (n >= 1024 * 1024) return (n / (1024 * 1024)).toFixed(2) + " MiB";
    if (n >= 1024) return (n / 1024).toFixed(1) + " KiB";
    return n + " B";
  }

  function formatTime(iso) {
    if (!iso) return "";
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return String(iso);
    return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  }

  function clearNode(node) {
    while (node.firstChild) node.removeChild(node.firstChild);
  }

  function syncGliders() {
    const activeTab = state.view === "timeline" ? dom.tabTimeline : dom.tabAudit;
    motion.glideIndicator(dom.tabGroup, activeTab, dom.tabGlider);
    const activeKind = dom.kindPills.querySelector(".kind-pill.active");
    motion.glideIndicator(dom.kindPills, activeKind, dom.kindGlider);
  }

  function setView(viewName) {
    state.view = viewName;
    const isTimeline = viewName === "timeline";
    dom.viewTimeline.classList.toggle("hidden", !isTimeline);
    dom.viewAudit.classList.toggle("hidden", isTimeline);
    dom.tabTimeline.classList.toggle("active", isTimeline);
    dom.tabAudit.classList.toggle("active", !isTimeline);
    dom.tabTimeline.setAttribute("aria-selected", String(isTimeline));
    dom.tabAudit.setAttribute("aria-selected", String(!isTimeline));
    motion.glideIndicator(dom.tabGroup, isTimeline ? dom.tabTimeline : dom.tabAudit, dom.tabGlider);
    if (isTimeline) {
      motion.pulse(dom.viewTimeline, "pc-stage-enter");
    } else {
      motion.pulse(dom.viewAudit, "pc-stage-enter");
      if (!state.audit) loadAudit();
    }
  }

  function buildTimelineQuery() {
    const p = new URLSearchParams();
    if (state.repo) p.set("repo", state.repo);
    if (state.kind) p.set("kind", state.kind);
    if (state.kgNode) p.set("kgNode", state.kgNode);
    if (state.day) p.set("day", state.day);
    if (state.q) p.set("q", state.q);
    if (state.includeAutoSave) p.set("includeAutoSave", "1");
    p.set("limit", "250");
    return p.toString();
  }

  function renderKpis(stats, repos) {
    const items = [
      { key: "total", value: Number(stats.total || 0), label: "Visible Timeline Events" },
      { key: "releases", value: Number(stats.releases || 0), label: "Version Releases" },
      { key: "features", value: Number(stats.features || 0), label: "Features Landed" },
      { key: "stitched", value: Number(stats.stitchedEvents || 0), label: "Stitched to KG" },
      { key: "kgNodes", value: Number(stats.uniqueKgNodes || 0), label: "KG Entities Linked" },
      { key: "repos", value: Number((repos || []).length), label: "Tracked Repositories" },
    ];
    for (const item of items) {
      let box = dom.kpiGrid.querySelector(`[data-kpi-key="${item.key}"]`);
      if (!box) {
        box = el("div", { className: "kpi-box", dataset: { kpiKey: item.key } }, [
          el("div", { className: "kpi-val", textContent: "0" }),
          el("div", { className: "kpi-lbl", textContent: item.label }),
        ]);
        dom.kpiGrid.appendChild(box);
      }
      const valNode = box.querySelector(".kpi-val");
      if (valNode) motion.countTo(valNode, item.value);
    }
  }

  function renderVelocityBars(buckets) {
    clearNode(dom.velocityBars);
    const list = Array.isArray(buckets) ? buckets : [];
    if (!list.length) {
      dom.velocityBars.appendChild(el("p", { className: "muted-note", textContent: "No activity bars for current filters." }));
      return;
    }
    const maxVal = Math.max(1, ...list.map((b) => b.total || 0));
    list.forEach((b, idx) => {
      const ratio = Math.max(0.08, Math.round(((b.total || 0) / maxVal) * 1000) / 1000);
      const fill = el("span", { className: "vbar-fill" });
      fill.style.setProperty("--bar-scale", String(ratio));
      fill.style.setProperty("--pc-i", String(idx));
      const cls = "vbar-btn" + (b.releases > 0 ? " has-release" : "") + (state.day === b.day ? " active" : "");
      const btn = el(
        "button",
        {
          className: cls,
          type: "button",
          title: `${b.day}: ${b.total} event(s), ${b.releases} release(s)`,
          "aria-label": `Filter day ${b.day} (${b.total} events)`,
          on: {
            click: async () => {
              state.day = state.day === b.day ? "" : b.day;
              await loadTimeline();
              if (state.day) {
                for (const dot of dom.timelineList.querySelectorAll(".ev-dot")) {
                  motion.pulse(dot, "pc-catch-pulse");
                }
              }
            },
          },
        },
        [fill]
      );
      dom.velocityBars.appendChild(btn);
    });
  }

  function populateRepoSelect(repos) {
    const prev = state.repo;
    clearNode(dom.repoSelect);
    dom.repoSelect.appendChild(el("option", { value: "", textContent: "All repositories" }));
    for (const r of repos || []) {
      dom.repoSelect.appendChild(
        el("option", {
          value: r.id,
          textContent: `${r.label} (${r.totalCommits} commits)`,
        })
      );
    }
    dom.repoSelect.value = prev;
  }

  function renderPivotBadge() {
    clearNode(dom.activePivotBadge);
    const parts = [];
    if (state.kgNode) parts.push(`KG: ${state.kgNode}`);
    if (state.day) parts.push(`Day: ${state.day}`);
    if (!parts.length) {
      dom.activePivotBadge.classList.add("hidden");
      return;
    }
    dom.activePivotBadge.classList.remove("hidden");
    dom.activePivotBadge.appendChild(el("span", { textContent: parts.join(" · ") }));
    dom.activePivotBadge.appendChild(
      el("button", {
        className: "pivot-clear",
        type: "button",
        "aria-label": "Clear active filter",
        textContent: "×",
        on: {
          click: () => {
            state.kgNode = "";
            state.day = "";
            loadTimeline();
          },
        },
      })
    );
  }

  function renderTimelineEvents(events) {
    clearNode(dom.timelineList);
    if (!events || !events.length) {
      dom.timelineList.appendChild(
        el("div", { className: "pc-card panel-card" }, [
          el("p", { className: "muted-note", textContent: "No commits or releases match the active filters." }),
        ])
      );
      return;
    }

    const byDay = new Map();
    for (const ev of events) {
      const dayKey = ev.day || "unknown";
      if (!byDay.has(dayKey)) byDay.set(dayKey, []);
      byDay.get(dayKey).push(ev);
    }

    for (const [dayKey, dayEvents] of byDay.entries()) {
      const rail = el("div", { className: "day-rail" });
      for (const ev of dayEvents) {
        const dot = el("span", { className: "ev-dot" });
        if (ev.repoColor) dot.style.background = ev.repoColor;

        const badges = [
          el("span", { className: "badge", textContent: ev.repoLabel || ev.repo }),
          el("span", { className: `badge badge-kind-${ev.kind}`, textContent: ev.kind }),
        ];
        if (ev.scope) badges.push(el("span", { className: "badge", textContent: ev.scope }));
        if (ev.shortSha) badges.push(el("span", { className: "badge mono", textContent: ev.shortSha }));

        const chips = el("div", { className: "kg-chips" });
        for (const link of ev.kgLinks || []) {
          chips.appendChild(
            el("button", {
              className: "kg-chip",
              type: "button",
              textContent: `${link.type}: ${link.label}`,
              title: `Stitch reason: ${link.reason} (${link.neighborCount} KG edges)`,
              on: {
                click: (e) => {
                  e.stopPropagation();
                  pivotToKgNode(link.id, e.currentTarget);
                },
              },
            })
          );
        }

        const metaParts = [
          el("span", { textContent: ev.author || "unknown" }),
          el("span", { textContent: formatTime(ev.date) }),
        ];
        if (ev.fileCount > 0) {
          metaParts.push(el("span", { textContent: `${ev.fileCount} file(s)` }));
        }

        const cardCls =
          "ev-card" +
          (ev.kind === "release" ? " kind-release" : "") +
          (state.selectedEventId === ev.id ? " selected" : "");

        const card = el(
          "article",
          {
            className: cardCls,
            dataset: { eventId: ev.id },
            tabindex: "0",
            on: {
              click: () => selectEvent(ev.id),
              keydown: (e) => {
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  selectEvent(ev.id);
                }
              },
            },
          },
          [
            dot,
            el("div", { className: "ev-top" }, badges),
            el("h3", { className: "ev-title", textContent: ev.title }),
            el("div", { className: "ev-meta" }, metaParts),
            ev.kgLinks && ev.kgLinks.length ? chips : null,
          ]
        );
        rail.appendChild(card);
      }

      dom.timelineList.appendChild(
        el("section", { className: "day-group" }, [
          el("div", { className: "day-header" }, [
            el("span", { textContent: dayKey }),
            el("span", { textContent: `${dayEvents.length} event(s)` }),
          ]),
          rail,
        ])
      );
    }
    motion.stagger(dom.timelineList, ".day-group", { className: "pc-stage-enter", cap: 8 });
  }

  async function selectEvent(eventId) {
    state.selectedEventId = eventId;
    for (const card of dom.timelineList.querySelectorAll(".ev-card")) {
      const isSel = card.dataset.eventId === String(eventId);
      card.classList.toggle("selected", isSel);
      if (isSel) {
        const dot = card.querySelector(".ev-dot");
        if (dot) motion.pulse(dot, "pc-catch-pulse");
      }
    }
    clearNode(dom.inspectorBody);
    dom.inspectorBody.appendChild(el("p", { className: "muted-note", textContent: "Loading event & KG context..." }));

    try {
      const data = await UI.apiJson(`./api/event/${encodeURIComponent(eventId)}`);
      renderEventInspector(data.event, data.kgContext || []);
      motion.pulse(dom.inspectorBody, "pc-slide-from-left");
    } catch (err) {
      clearNode(dom.inspectorBody);
      dom.inspectorBody.appendChild(el("p", { className: "muted-note", textContent: err.message || "Failed to load event" }));
    }
  }

  function renderEventInspector(ev, kgContext) {
    clearNode(dom.inspectorBody);
    const headerRow = el("div", { className: "panel-head" }, [
      el("h2", { textContent: ev.kind === "release" ? "Release Event" : "Commit Detail" }),
      ev.sha
        ? el("button", {
            className: "pc-btn mono",
            type: "button",
            textContent: `Copy ${ev.shortSha || ev.sha.slice(0, 7)}`,
            on: {
              click: async (e) => {
                await UI.copyTextToClipboard(ev.sha);
                motion.pulse(e.currentTarget, "pc-hit-flash");
                UI.showToast("Copied SHA to clipboard");
              },
            },
          })
        : null,
    ]);

    dom.inspectorBody.appendChild(headerRow);
    dom.inspectorBody.appendChild(el("p", { className: "ev-title", textContent: ev.title }));
    dom.inspectorBody.appendChild(
      el("p", {
        className: "muted-note",
        textContent: `${ev.repoLabel} · ${ev.author} · ${ev.date}`,
      })
    );

    if (ev.files && ev.files.length) {
      const ul = el("ul", { className: "file-list" });
      for (const f of ev.files) {
        ul.appendChild(el("li", { textContent: f }));
      }
      dom.inspectorBody.appendChild(
        el("div", { className: "inspector-section" }, [
          el("h3", { textContent: `Touched Files (${ev.fileCount})` }),
          ul,
        ])
      );
    }

    const kgSec = el("div", { className: "inspector-section" }, [
      el("h3", { textContent: `Stitched Knowledge Graph (${kgContext.length})` }),
    ]);

    if (!kgContext.length) {
      kgSec.appendChild(el("p", { className: "muted-note", textContent: "No direct KG node matched this event." }));
    } else {
      for (const ctx of kgContext) {
        const box = el("div", { className: "finding-card" }, [
          el("div", { className: "ev-top" }, [
            el("button", {
              className: "kg-chip",
              type: "button",
              textContent: `${ctx.label} (${ctx.type})`,
              on: { click: (e) => pivotToKgNode(ctx.id, e.currentTarget) },
            }),
            el("span", { className: "badge", textContent: ctx.reason }),
          ]),
          ctx.summary ? el("p", { className: "muted-note", textContent: ctx.summary }) : null,
        ]);

        if (ctx.neighbors && ctx.neighbors.length) {
          for (const nb of ctx.neighbors.slice(0, 5)) {
            box.appendChild(
              el("div", { className: "neighbor-item" }, [
                el("span", { textContent: `${nb.edgeType} (${nb.direction})` }),
                el("button", {
                  className: "kg-chip",
                  type: "button",
                  textContent: nb.nodeLabel,
                  on: { click: (e) => pivotToKgNode(nb.nodeId, e.currentTarget) },
                }),
              ])
            );
          }
        }
        kgSec.appendChild(box);
      }
    }
    dom.inspectorBody.appendChild(kgSec);
  }

  async function pivotToKgNode(nodeId, sourceEl, direction) {
    const dir = direction || "forward";
    if (dir === "forward") {
      if (state.kgTrail[state.kgTrail.length - 1] !== nodeId) state.kgTrail.push(nodeId);
    }
    state.kgNode = nodeId;
    await loadTimeline();
    if (sourceEl && dom.activePivotBadge && !dom.activePivotBadge.classList.contains("hidden")) {
      motion.arcFly(sourceEl, dom.activePivotBadge, { label: nodeId });
    }
    try {
      const data = await UI.apiJson(`./api/kg-node/${encodeURIComponent(nodeId)}`);
      renderKgNodeInspector(data);
      motion.pulse(dom.inspectorBody, dir === "back" ? "pc-slide-from-left" : "pc-slide-from-right");
    } catch {}
  }

  function renderKgNodeInspector(data) {
    clearNode(dom.inspectorBody);
    const node = data.node;
    const actions = [];
    if (state.kgTrail.length > 1) {
      actions.push(
        el("button", {
          className: "pc-btn",
          type: "button",
          textContent: "← Back",
          on: {
            click: () => {
              state.kgTrail.pop();
              const prevId = state.kgTrail[state.kgTrail.length - 1];
              if (prevId) pivotToKgNode(prevId, null, "back");
            },
          },
        })
      );
    }
    actions.push(
      el("button", {
        className: "pc-btn",
        type: "button",
        textContent: "Copy ID",
        on: {
          click: async (e) => {
            await UI.copyTextToClipboard(node.id);
            motion.pulse(e.currentTarget, "pc-hit-flash");
            UI.showToast(`Copied ${node.id}`);
          },
        },
      })
    );
    dom.inspectorBody.appendChild(
      el("div", { className: "panel-head" }, [
        el("h2", { textContent: `${node.label}` }),
        el("div", { className: "app-actions" }, actions),
      ])
    );
    dom.inspectorBody.appendChild(
      el("p", {
        className: "muted-note",
        textContent: `${node.type} · namespace=${node.namespace} · privacy=${node.privacyScope} · ${data.eventCount} timeline event(s)`,
      })
    );

    const sec = el("div", { className: "inspector-section" }, [
      el("h3", { textContent: `KG Neighborhood (${(data.neighbors || []).length})` }),
    ]);
    for (const nb of data.neighbors || []) {
      sec.appendChild(
        el("div", { className: "neighbor-item" }, [
          el("span", { textContent: `${nb.edgeType} (${nb.direction})` }),
          el("button", {
            className: "kg-chip",
            type: "button",
            textContent: `${nb.nodeType}: ${nb.nodeLabel}`,
            on: { click: (e) => pivotToKgNode(nb.nodeId, e.currentTarget, "forward") },
          }),
        ])
      );
    }
    dom.inspectorBody.appendChild(sec);
  }

  async function loadTimeline() {
    renderPivotBadge();
    try {
      const qs = buildTimelineQuery();
      const data = await UI.apiJson(`./api/timeline?${qs}`);
      state.timeline = data;
      populateRepoSelect(data.repos);
      renderKpis(data.stats, data.repos);
      renderVelocityBars(data.stats.dailyBuckets);
      renderTimelineEvents(data.events);
      const hidden = data.stats.autoSavesHidden || 0;
      dom.statusLine.textContent = `Scanned ${data.repos.length} repo(s) · ${hidden} auto-save hidden`;
    } catch (err) {
      dom.statusLine.textContent = "Error: " + (err && err.message ? err.message : "offline");
    }
  }

  async function loadAudit() {
    clearNode(dom.auditContent);
    dom.auditContent.appendChild(el("p", { className: "muted-note", textContent: "Auditing Knowledge Graph storage..." }));
    try {
      const data = await UI.apiJson("./api/kg-audit");
      state.audit = data;
      renderAuditView(data);
    } catch (err) {
      clearNode(dom.auditContent);
      dom.auditContent.appendChild(el("p", { className: "muted-note", textContent: err.message || "Audit failed" }));
    }
  }

  function renderAuditView(data) {
    clearNode(dom.auditContent);
    const files = data.files || {};
    const topo = data.topology || {};
    const vec = files.vectors || {};

    const storageCard = el("section", { className: "pc-card panel-card audit-card" }, [
      el("div", { className: "panel-head" }, [
        el("h2", { textContent: "Live Knowledge Graph Storage Footprint" }),
        el("span", { className: "pc-pill", textContent: data.docPath || "docs/13-knowledge-graph-storage-audit.md" }),
      ]),
      el("div", { className: "kpi-grid" }, [
        el("div", { className: "kpi-box" }, [
          el("div", { className: "kpi-val", textContent: formatBytes(files.json && files.json.bytes) }),
          el("div", { className: "kpi-lbl", textContent: "knowledge-graph.json" }),
        ]),
        el("div", { className: "kpi-box" }, [
          el("div", { className: "kpi-val", textContent: formatBytes(files.sqlite && files.sqlite.bytes) }),
          el("div", { className: "kpi-lbl", textContent: "knowledge-graph.sqlite" }),
        ]),
        el("div", { className: "kpi-box" }, [
          el("div", { className: "kpi-val", textContent: formatBytes(vec.bytes) }),
          el("div", { className: "kpi-lbl", textContent: `vectors.json (${vec.vectorCount || 0} vecs)` }),
        ]),
        el("div", { className: "kpi-box" }, [
          el("div", { className: "kpi-val", textContent: formatBytes(vec.estimatedBinaryBytes) }),
          el("div", { className: "kpi-lbl", textContent: "Projected Float32 BLOB Size" }),
        ]),
        el("div", { className: "kpi-box" }, [
          el("div", { className: "kpi-val", textContent: `${topo.nodeCount || 0} / ${topo.edgeCount || 0}` }),
          el("div", { className: "kpi-lbl", textContent: "Nodes / Edges" }),
        ]),
      ]),
    ]);
    dom.auditContent.appendChild(storageCard);

    const findingsGrid = el("div", { className: "audit-grid" });
    for (const f of data.findings || []) {
      findingsGrid.appendChild(
        el("article", { className: `finding-card sev-${f.severity || "medium"}` }, [
          el("div", { className: "ev-top" }, [
            el("span", { className: "badge", textContent: (f.severity || "medium").toUpperCase() }),
            el("strong", { textContent: f.title }),
          ]),
          el("p", { className: "muted-note", textContent: f.detail }),
          el("p", { className: "muted-note", textContent: `Target: ${f.recommendation}` }),
        ])
      );
    }
    dom.auditContent.appendChild(
      el("section", { className: "pc-card panel-card audit-card" }, [
        el("div", { className: "panel-head" }, [el("h2", { textContent: "Audit Findings" })]),
        findingsGrid,
      ])
    );
    motion.stagger(dom.auditContent, ".audit-card", { className: "pc-stage-enter", cap: 6 });

    const prop = data.proposal || {};
    dom.auditContent.appendChild(
      el("section", { className: "pc-card panel-card audit-card" }, [
        el("div", { className: "panel-head" }, [el("h2", { textContent: "Recommended Standardized Target" })]),
        el("div", { className: "audit-grid" }, [
          el("div", { className: "finding-card" }, [
            el("strong", { textContent: "Canonical Engine" }),
            el("p", { className: "muted-note", textContent: prop.primaryEngine || "" }),
          ]),
          el("div", { className: "finding-card" }, [
            el("strong", { textContent: "Vector Encoding" }),
            el("p", { className: "muted-note", textContent: prop.vectorEncoding || "" }),
          ]),
          el("div", { className: "finding-card" }, [
            el("strong", { textContent: "Query Language" }),
            el("p", { className: "muted-note", textContent: prop.queryLanguage || "" }),
          ]),
          el("div", { className: "finding-card" }, [
            el("strong", { textContent: "Interchange & Sync" }),
            el("p", { className: "muted-note", textContent: `${prop.interchangeFormat || ""} · ${prop.replication || ""}` }),
          ]),
        ]),
      ])
    );
  }

  let searchTimer = null;
  dom.tabTimeline.addEventListener("click", () => setView("timeline"));
  dom.tabAudit.addEventListener("click", () => setView("audit"));
  dom.repoSelect.addEventListener("change", () => {
    state.repo = dom.repoSelect.value;
    loadTimeline();
  });
  dom.autoSaveToggle.addEventListener("change", () => {
    state.includeAutoSave = dom.autoSaveToggle.checked;
    loadTimeline();
  });
  dom.searchInput.addEventListener("input", () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      state.q = dom.searchInput.value.trim();
      loadTimeline();
    }, 180);
  });
  dom.kindPills.addEventListener("click", (e) => {
    const btn = e.target.closest(".kind-pill");
    if (!btn) return;
    state.kind = btn.dataset.kind || "";
    for (const b of dom.kindPills.querySelectorAll(".kind-pill")) {
      b.classList.toggle("active", b === btn);
    }
    motion.glideIndicator(dom.kindPills, btn, dom.kindGlider);
    loadTimeline();
  });
  dom.btnRefresh.addEventListener("click", async () => {
    dom.btnRefresh.disabled = true;
    dom.btnRefresh.classList.add("pc-spin-anticipate");
    try {
      await UI.apiJson("./api/refresh", { method: "POST" });
      await loadTimeline();
      if (state.view === "audit") await loadAudit();
      motion.pulse(dom.statusLine, "pc-hit-flash");
      UI.showToast("Timeline & Knowledge Graph refreshed");
    } catch (err) {
      UI.showToast(err.message || "Refresh failed", "error");
    } finally {
      dom.btnRefresh.classList.remove("pc-spin-anticipate");
      dom.btnRefresh.disabled = false;
    }
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && (state.kgNode || state.day)) {
      state.kgNode = "";
      state.kgTrail = [];
      state.day = "";
      loadTimeline();
    }
  });
  window.addEventListener("resize", syncGliders);

  requestAnimationFrame(syncGliders);
  loadTimeline();
})();
