/* ============================================================================
 * CIE Past Paper Studio — Serverless Static Web Controller
 * Serves all 42 IGCSE & AS Level syllabi (39,350 official 2020–2026 questions,
 * 100% Mark Scheme paired) with zero backend server or background daemon.
 * ============================================================================ */

const TRANSPARENT_PX =
  "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";

const state = {
  subjects: [],
  countsBySubject: {},
  subjectBankCache: {}, // syllabusCode -> full array of questions for that subject
  localOverrides: {},   // qid -> overridden fields saved in localStorage
  topicOverrides: {},   // qid -> { excludeFromTopics: [...], excludeGlobally, reassignedTopic, note, subject, paperLabel, assignedTopic, timestamp }
  activeLevel: "IGCSE",
  activeSyllabus: "0580",
  activeTopic: "ALL",
  activeTopicMode: "ALL", // "ALL" | "parent" | "subtopic" | "flat"
  calcMode: "calculator", // "calculator" | "non_calculator" (strictly enforced for 0580)
  expandedParents: {},
  questions: [],          // filtered by year / series / variant / paperType / strict2027 / search
  renderedCount: 0,
  feedObserver: null,
  previewObserver: null,
  cart: [],
  layoutMode: "official_cie",
  editingQuestion: null,
  editingSlices: [],
  activeCropSliceIdx: 0,
  cropPageMeta: { width_pt: 595.28, height_pt: 841.89 },
  lastBlobUrls: [],
};

try {
  const savedOverrides = localStorage.getItem("cie_studio_overrides_v1");
  if (savedOverrides) state.localOverrides = JSON.parse(savedOverrides) || {};
} catch (_) {}

const TOPIC_OVERRIDES_KEY = "cie_topic_overrides_v1";

function loadTopicOverrides() {
  try {
    const raw = localStorage.getItem(TOPIC_OVERRIDES_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object") {
        state.topicOverrides = parsed;
      }
    }
  } catch (_) {}
}

function saveTopicOverrides() {
  try {
    localStorage.setItem(TOPIC_OVERRIDES_KEY, JSON.stringify(state.topicOverrides));
  } catch (_) {}
  updateFlagsBadgeUI();
}

function formatQuestionPaperLabel(q) {
  if (!q) return "";
  const sessMap = { m: "F/M", s: "M/J", w: "O/N" };
  const sc = String(q.session_code || "").toLowerCase();
  const sPrefix = sessMap[sc[0]] || (q.session_name ? q.session_name.slice(0, 3) : "");
  const yrShort = String(q.year || "").slice(-2);
  return `${q.syllabus_code || ""}/${q.variant || ""} ${sPrefix} ${yrShort} Q${q.question_number || ""}`.trim();
}

function getSubjectByCode(code) {
  if (!code) return null;
  const sCode = String(code);
  return state.subjects.find((s) => String(s.code) === sCode) || null;
}

function getSubjectParentTopics(subj) {
  if (!subj) return [];
  const hasGroups =
    subj.has_subtopics && Array.isArray(subj.topic_groups) && subj.topic_groups.length > 0;
  if (hasGroups) {
    return subj.topic_groups
      .filter((g) => g && g.id !== undefined && g.id !== null)
      .map((g) => ({
        id: String(g.id),
        name: String(g.name || g.id).trim(),
      }));
  }
  const seen = new Map();
  for (const t of subj.topics || []) {
    if (!t) continue;
    const pid = String(t.parent_id !== undefined && t.parent_id !== null ? t.parent_id : t.id ?? "").trim();
    const pname = String(t.parent_name || t.name || pid).trim();
    if (pid && !seen.has(pid)) {
      seen.set(pid, pname);
    }
  }
  return Array.from(seen.entries()).map(([id, name]) => ({ id, name }));
}

function getTopicLabelById(subj, topicId) {
  const tid = String(topicId ?? "").trim();
  if (!tid) return "";
  const parents = getSubjectParentTopics(subj);
  const found = parents.find((p) => p.id === tid);
  if (found) return found.name;
  if (subj && Array.isArray(subj.topics)) {
    const t = subj.topics.find((item) => String(item.id) === tid);
    if (t) return String(t.parent_name || t.name || tid);
  }
  return tid;
}

function getTopicOverrideEntry(qid) {
  const entry = state.topicOverrides[qid];
  return entry && typeof entry === "object" ? entry : null;
}

function isQuestionExcludedByOverride(q, topicIdsSet, parentIdsSet = null) {
  if (!q) return false;
  const ov = getTopicOverrideEntry(q.id);
  if (!ov) return false;
  if (ov.excludeGlobally) return true;
  if (ov.reassignedTopic) {
    const rt = String(ov.reassignedTopic);
    if (!topicIdsSet || topicIdsSet.size === 0) return false;
    const matchesReassigned = topicIdsSet.has(rt) || (parentIdsSet && parentIdsSet.has(rt));
    return !matchesReassigned;
  }
  const ex = Array.isArray(ov.excludeFromTopics) ? ov.excludeFromTopics.map(String) : [];
  if (!ex.length) return false;
  if (!topicIdsSet || topicIdsSet.size === 0) return false;
  for (const t of ex) {
    if (topicIdsSet.has(t)) return true;
    if (parentIdsSet && parentIdsSet.has(t)) return true;
  }
  return false;
}

function excludeQuestionFromTopics(q, topicsToExclude, note = "") {
  if (!q || !q.id) return;
  const existing = getTopicOverrideEntry(q.id) || {
    excludeFromTopics: [],
    excludeGlobally: false,
    reassignedTopic: null,
    reassignedTopicLabel: "",
    originalTopic: String(q.parent_topic_name || q.topic_name || q.topic_id || ""),
    note: "",
    subject: String(q.syllabus_code || ""),
    paperLabel: formatQuestionPaperLabel(q),
    assignedTopic: String(q.topic_name || q.topic_id || ""),
    timestamp: Date.now(),
  };
  const set = new Set((existing.excludeFromTopics || []).map(String));
  for (const t of topicsToExclude || []) {
    const ts = String(t ?? "").trim();
    if (ts) set.add(ts);
  }
  existing.excludeFromTopics = Array.from(set).sort();
  existing.subject = String(q.syllabus_code || existing.subject || "");
  existing.paperLabel = formatQuestionPaperLabel(q) || existing.paperLabel;
  existing.assignedTopic = String(q.topic_name || q.topic_id || existing.assignedTopic || "");
  if (!existing.originalTopic) {
    existing.originalTopic = String(q.parent_topic_name || q.topic_name || q.topic_id || "");
  }
  if (note) existing.note = String(note);
  existing.timestamp = Date.now();
  state.topicOverrides[q.id] = existing;
  saveTopicOverrides();
}

function reassignQuestionToTopic(q, targetTopicId, targetTopicLabel = "", fallbackExcludeTopics = []) {
  if (!q || !q.id) return;
  const rt = String(targetTopicId ?? "").trim();
  if (!rt) return;
  const subj = getSubjectByCode(q.syllabus_code);
  const label = String(targetTopicLabel || getTopicLabelById(subj, rt) || rt).trim();
  const existing = getTopicOverrideEntry(q.id) || {
    excludeFromTopics: [],
    excludeGlobally: false,
    reassignedTopic: null,
    reassignedTopicLabel: "",
    originalTopic: String(q.parent_topic_name || q.topic_name || q.topic_id || ""),
    note: "",
    subject: String(q.syllabus_code || ""),
    paperLabel: formatQuestionPaperLabel(q),
    assignedTopic: String(q.topic_name || q.topic_id || ""),
    timestamp: Date.now(),
  };
  const exSet = new Set((existing.excludeFromTopics || []).map(String));
  for (const t of fallbackExcludeTopics || []) {
    const ts = String(t ?? "").trim();
    if (ts && ts !== rt) exSet.add(ts);
  }
  exSet.delete(rt);
  existing.excludeFromTopics = Array.from(exSet).sort();
  existing.excludeGlobally = false;
  existing.reassignedTopic = rt;
  existing.reassignedTopicLabel = label;
  existing.subject = String(q.syllabus_code || existing.subject || "");
  existing.paperLabel = formatQuestionPaperLabel(q) || existing.paperLabel;
  existing.assignedTopic = String(q.topic_name || q.topic_id || existing.assignedTopic || "");
  if (!existing.originalTopic) {
    existing.originalTopic = String(q.parent_topic_name || q.topic_name || q.topic_id || "");
  }
  existing.timestamp = Date.now();
  state.topicOverrides[q.id] = existing;
  saveTopicOverrides();
}

function clearQuestionReassignment(qid, fallbackExcludeTopics = []) {
  const existing = getTopicOverrideEntry(qid);
  if (!existing) return;
  existing.reassignedTopic = null;
  existing.reassignedTopicLabel = "";
  const exSet = new Set((existing.excludeFromTopics || []).map(String));
  for (const t of fallbackExcludeTopics || []) {
    const ts = String(t ?? "").trim();
    if (ts) exSet.add(ts);
  }
  existing.excludeFromTopics = Array.from(exSet).sort();
  if (!existing.excludeFromTopics.length && !existing.excludeGlobally) {
    delete state.topicOverrides[qid];
  } else {
    existing.timestamp = Date.now();
  }
  saveTopicOverrides();
}

function unexcludeQuestionFromTopics(qid, topicsToRemove = null) {
  const existing = getTopicOverrideEntry(qid);
  if (!existing) return;
  if (!topicsToRemove || !topicsToRemove.length) {
    delete state.topicOverrides[qid];
  } else {
    const rmSet = new Set(topicsToRemove.map(String));
    const next = (existing.excludeFromTopics || []).filter((t) => !rmSet.has(String(t)));
    if (!next.length && !existing.excludeGlobally && !existing.reassignedTopic) {
      delete state.topicOverrides[qid];
    } else {
      existing.excludeFromTopics = next;
      existing.timestamp = Date.now();
    }
  }
  saveTopicOverrides();
}

function unflagQuestion(qid) {
  if (state.topicOverrides[qid]) {
    delete state.topicOverrides[qid];
    saveTopicOverrides();
  }
}

function clearAllTopicOverrides() {
  state.topicOverrides = {};
  saveTopicOverrides();
}

function getFlaggedCount() {
  return Object.keys(state.topicOverrides || {}).length;
}

function updateFlagsBadgeUI() {
  const count = getFlaggedCount();
  const btn = document.getElementById("btnOpenFlagsModal");
  const badge = document.getElementById("flagsCountBadge");
  const modalCount = document.getElementById("flagsModalCount");
  if (badge) badge.textContent = String(count);
  if (modalCount) modalCount.textContent = String(count);
  if (btn) btn.style.display = count > 0 ? "inline-flex" : "none";
}

function renderFlagsModalList() {
  const box = document.getElementById("flagsListContainer");
  const toast = document.getElementById("flagsToast");
  if (toast) toast.classList.remove("show");
  if (!box) return;

  const entries = Object.entries(state.topicOverrides || {}).sort(
    (a, b) => (b[1]?.timestamp || 0) - (a[1]?.timestamp || 0)
  );
  if (!entries.length) {
    box.innerHTML = `<div style="font-size:12px;color:#64748b;text-align:center;padding:24px;">No questions are currently flagged as off-topic.</div>`;
    return;
  }

  box.innerHTML = "";
  const frag = document.createDocumentFragment();
  for (const [qid, ov] of entries) {
    const row = document.createElement("div");
    row.className = "flag-item-row";
    const subj = getSubjectByCode(ov.subject);
    const parentTopics = getSubjectParentTopics(subj);
    const targetLabel = ov.reassignedTopic
      ? String(ov.reassignedTopicLabel || getTopicLabelById(subj, ov.reassignedTopic) || ov.reassignedTopic)
      : "";
    const statusText = ov.reassignedTopic
      ? `Moved → ${targetLabel}`
      : ov.excludeGlobally
      ? "All topics (global exclude)"
      : (ov.excludeFromTopics || []).length
      ? `Excluded from Topics ${(ov.excludeFromTopics || []).join(", ")}`
      : "Flagged";
    const origStr = ov.originalTopic || ov.assignedTopic || "";
    const dateStr = ov.timestamp ? new Date(ov.timestamp).toLocaleDateString() : "";

    const optsHtml = [
      `<option value="" ${!ov.reassignedTopic ? "selected" : ""}>Exclude only (no move)</option>`,
      ...parentTopics.map(
        (t) =>
          `<option value="${escapeHtml(t.id)}" ${String(ov.reassignedTopic || "") === t.id ? "selected" : ""}>${escapeHtml(t.name)}</option>`
      ),
    ].join("");

    row.innerHTML = `
      <div class="flag-item-info">
        <div class="flag-item-title">${escapeHtml(ov.paperLabel || qid)} <span style="font-weight:500;color:#64748b;font-size:11px;">(${escapeHtml(qid)})</span></div>
        <div class="flag-item-sub">
          <span class="exam-audit-status-badge ${ov.reassignedTopic ? "moved" : "excluded"}">${escapeHtml(statusText)}</span>
          ${origStr ? ` • Original: ${escapeHtml(origStr)}` : ""}${dateStr ? ` • ${escapeHtml(dateStr)}` : ""}
        </div>
      </div>
      <div class="flag-item-controls">
        ${parentTopics.length ? `<select class="flag-item-select" data-reassign-sel="${escapeHtml(qid)}" title="Change target topic">${optsHtml}</select>` : ""}
        <button type="button" class="btn btn-outline btn-sm" data-unflag="${escapeHtml(qid)}">✕ Undo</button>
      </div>
    `;
    const sel = row.querySelector("[data-reassign-sel]");
    if (sel) {
      sel.onchange = () => {
        const val = sel.value;
        if (!val) {
          clearQuestionReassignment(qid, ov.excludeFromTopics || []);
        } else {
          const picked = parentTopics.find((t) => t.id === val);
          ov.reassignedTopic = val;
          ov.reassignedTopicLabel = picked ? picked.name : val;
          ov.excludeGlobally = false;
          ov.excludeFromTopics = (ov.excludeFromTopics || []).filter((t) => String(t) !== val);
          ov.timestamp = Date.now();
          state.topicOverrides[qid] = ov;
          saveTopicOverrides();
        }
        renderFlagsModalList();
        renderTopicsSidebar();
        renderQuestionFeed();
        if (document.getElementById("modalMakeExam")?.classList.contains("open")) {
          renderExamTopicsChecklist();
          refreshExamMetricsAndAvailability();
          renderExamAuditChecklist();
        }
      };
    }
    row.querySelector("[data-unflag]").onclick = () => {
      unflagQuestion(qid);
      renderFlagsModalList();
      renderTopicsSidebar();
      renderQuestionFeed();
      if (document.getElementById("modalMakeExam")?.classList.contains("open")) {
        renderExamTopicsChecklist();
        refreshExamMetricsAndAvailability();
        renderExamAuditChecklist();
      }
    };
    frag.appendChild(row);
  }
  box.appendChild(frag);
}

loadTopicOverrides();

function openModal(id) {
  document.getElementById(id).classList.add("open");
}

function closeModal(id) {
  document.getElementById(id).classList.remove("open");
}

function escapeHtml(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function getActiveSubjectObj() {
  return state.subjects.find((s) => s.code === state.activeSyllabus) || state.subjects[0] || null;
}

function formatShortCycle(cycleStr) {
  if (!cycleStr) return "2027";
  if (cycleStr.includes("2027 Active")) return "2027 Active";
  return cycleStr.length > 13 ? "2027 Syllabus" : cycleStr;
}

async function loadCatalog(preserveSelection = true) {
  const res = await fetch("./data/catalog.json");
  const data = await res.json();
  if (data.cdn_base_template) {
    CIEPdfEngine.setCdnTemplate(data.cdn_base_template);
  }

  let customSubjects = [];
  try {
    customSubjects = JSON.parse(localStorage.getItem("cie_custom_subjects_v1") || "[]") || [];
  } catch (_) {}

  state.subjects = (data.subjects || []).concat(customSubjects);
  state.countsBySubject = data.counts_by_subject || {};

  renderSubjectDropdowns(preserveSelection);
  renderTopicsSidebar();
}

function renderSubjectDropdowns(preserveSelection = true) {
  const sel = document.getElementById("subjectSelect");
  const filtered = state.subjects.filter((s) => s.level === state.activeLevel);

  if (!preserveSelection || !filtered.some((s) => s.code === state.activeSyllabus)) {
    const withQs = filtered.find((s) => (state.countsBySubject[s.code] || 0) > 0);
    state.activeSyllabus = (withQs || filtered[0] || { code: "0580" }).code;
    state.activeTopic = "ALL";
    state.activeTopicMode = "ALL";
  }

  sel.innerHTML = "";
  const og = document.createElement("optgroup");
  og.label =
    state.activeLevel === "IGCSE"
      ? `Cambridge IGCSE (${filtered.length} Syllabi)`
      : `Cambridge International AS Level (${filtered.length} Syllabi)`;

  for (const s of filtered) {
    const cnt = state.countsBySubject[s.code] || 0;
    const opt = document.createElement("option");
    opt.value = s.code;
    opt.textContent = `${s.code} — ${s.name}${cnt > 0 ? ` (${cnt} Qs)` : ""}`;
    if (s.code === state.activeSyllabus) opt.selected = true;
    og.appendChild(opt);
  }
  sel.appendChild(og);

  const subj = getActiveSubjectObj();
  if (subj) {
    document.getElementById("syllabusCycleBadge").textContent = formatShortCycle(subj.syllabus_cycle);
  }
  renderVariantFilterDropdown();
  syncCalcModeUI();
}

function get0580CartCalcMode() {
  for (const q of state.cart) {
    if (String(q.syllabus_code) === "0580" && (q.calc_mode === "calculator" || q.calc_mode === "non_calculator")) {
      return q.calc_mode;
    }
  }
  return null;
}

function formatCalcModeLabel(mode) {
  return mode === "non_calculator" ? "Non-Calculator" : "Calculator Approved";
}

function syncCalcModeUI() {
  const row = document.getElementById("calcModeRow");
  if (!row) return;
  const is0580 = state.activeSyllabus === "0580";
  row.style.display = is0580 ? "flex" : "none";
  if (is0580) {
    document.querySelectorAll("#calcModeFilter .calc-mode-btn").forEach((b) => {
      b.classList.toggle("active", b.dataset.calc === state.calcMode);
    });
  }
}

function renderVariantFilterDropdown() {
  const vSel = document.getElementById("variantFilter");
  if (!vSel) return;
  const prev = vSel.value || "ALL";
  const subj = getActiveSubjectObj();
  vSel.innerHTML = `<option value="ALL">All Papers &amp; Variants</option>`;
  if (!subj) return;

  for (const p of subj.papers || []) {
    const optP = document.createElement("option");
    optP.value = `P${p.number}`;
    optP.textContent = `Paper ${p.number} (All Variants)`;
    vSel.appendChild(optP);
    for (const v of p.variants || []) {
      const optV = document.createElement("option");
      optV.value = v;
      optV.textContent = `  └ Paper ${v}`;
      vSel.appendChild(optV);
    }
  }
  if (Array.from(vSel.options).some((o) => o.value === prev)) {
    vSel.value = prev;
  } else {
    vSel.value = "ALL";
  }
}

async function ensureSubjectBankLoaded(code) {
  if (state.subjectBankCache[code]) {
    return state.subjectBankCache[code];
  }
  try {
    const res = await fetch(`./data/subjects/${encodeURIComponent(code)}.json`);
    if (!res.ok) {
      state.subjectBankCache[code] = [];
      return [];
    }
    const data = await res.json();
    const list = (data.questions || []).map((q) => {
      const ov = state.localOverrides[q.id];
      return ov ? { ...q, ...ov } : q;
    });
    state.subjectBankCache[code] = list;
    return list;
  } catch (_) {
    state.subjectBankCache[code] = [];
    return [];
  }
}

async function loadQuestions() {
  const bank = await ensureSubjectBankLoaded(state.activeSyllabus);
  const yearFrom = parseInt(document.getElementById("yearFrom").value, 10) || 2020;
  const yearTo = parseInt(document.getElementById("yearTo").value, 10) || 2026;
  const session = (document.getElementById("sessionFilter")?.value || "ALL").toLowerCase();
  const variant = (document.getElementById("variantFilter")?.value || "ALL").trim();
  const paperType = document.getElementById("paperTypeFilter").value;
  const strict2027 = document.getElementById("chkStrict2027").checked;
  const kw = document.getElementById("searchInput").value.trim().toLowerCase();

  let items = bank.filter((q) => {
    if (!q.has_mark_scheme) return false;
    const yr = parseInt(q.year, 10) || 2024;
    if (yr < yearFrom || yr > yearTo) return false;
    if (session !== "all" && !(q.session_code || "").toLowerCase().startsWith(session)) return false;
    if (variant !== "ALL") {
      if (variant.toUpperCase().startsWith("P") && variant.length === 2) {
        const pnum = variant[1];
        if (String(q.paper_number || "") !== pnum && !String(q.variant || "").startsWith(pnum)) return false;
      } else if (String(q.variant || "") !== variant) {
        return false;
      }
    }
    if (paperType !== "ALL" && q.paper_type !== paperType) return false;
    if (state.activeSyllabus === "0580") {
      const qMode = q.calc_mode === "non_calculator" ? "non_calculator" : "calculator";
      if (qMode !== state.calcMode) return false;
    }
    if (strict2027 && q.is_2027_valid === false) return false;
    if (kw) {
      const hay = `${q.search_text || ""} ${q.topic_name || ""} ${q.parent_topic_name || ""} ${q.id || ""}`.toLowerCase();
      if (!hay.includes(kw)) return false;
    }
    return true;
  });

  state.questions = items;
  renderTopicsSidebar();
  renderQuestionFeed();
}

function renderTopicsSidebar() {
  const list = document.getElementById("topicsList");
  const expandBtn = document.getElementById("btnToggleExpandTopics");
  list.innerHTML = "";
  const subj = getActiveSubjectObj();
  if (!subj) return;

  const subCounts = {};
  const parentCounts = {};
  let totalVisibleCount = 0;
  for (const q of state.questions) {
    const ov = getTopicOverrideEntry(q.id);
    if (ov?.excludeGlobally) continue;
    totalVisibleCount++;
    if (ov?.reassignedTopic) {
      const rt = String(ov.reassignedTopic);
      parentCounts[rt] = (parentCounts[rt] || 0) + 1;
      subCounts[rt] = (subCounts[rt] || 0) + 1;
      continue;
    }
    const exSet = ov && Array.isArray(ov.excludeFromTopics) ? new Set(ov.excludeFromTopics.map(String)) : null;
    const tids = Array.isArray(q.matched_topic_ids) && q.matched_topic_ids.length ? q.matched_topic_ids : [q.topic_id];
    for (const tid of tids) {
      const ts = String(tid ?? "");
      if (exSet && exSet.has(ts)) continue;
      subCounts[ts] = (subCounts[ts] || 0) + 1;
    }
    const pids =
      Array.isArray(q.matched_parent_ids) && q.matched_parent_ids.length
        ? q.matched_parent_ids
        : q.parent_topic_id
        ? [q.parent_topic_id]
        : [];
    for (const pid of pids) {
      const ps = String(pid ?? "");
      if (exSet && exSet.has(ps)) continue;
      parentCounts[ps] = (parentCounts[ps] || 0) + 1;
    }
  }

  const allBtn = document.createElement("button");
  allBtn.type = "button";
  allBtn.className = `topic-item ${state.activeTopic === "ALL" ? "active" : ""}`;
  allBtn.style.marginBottom = "6px";
  allBtn.innerHTML = `<span>All 2027 Syllabus Topics</span><span class="topic-count">${totalVisibleCount}</span>`;
  allBtn.onclick = () => {
    state.activeTopic = "ALL";
    state.activeTopicMode = "ALL";
    document.getElementById("cfgTitle").value = `${subj.name} — Topical Past Paper Examination (2027 Syllabus)`;
    renderTopicsSidebar();
    renderQuestionFeed();
  };
  list.appendChild(allBtn);

  if (subj.has_subtopics && Array.isArray(subj.topic_groups) && subj.topic_groups.length > 0) {
    expandBtn.style.display = "inline-flex";
    const allOpen = subj.topic_groups.every((g) => state.expandedParents[g.id]);
    expandBtn.textContent = allOpen ? "Collapse All" : "Expand All";
    expandBtn.onclick = () => {
      const nextState = !subj.topic_groups.every((g) => state.expandedParents[g.id]);
      for (const g of subj.topic_groups) {
        state.expandedParents[g.id] = nextState;
      }
      renderTopicsSidebar();
    };

    for (const grp of subj.topic_groups) {
      const grpCount =
        parentCounts[grp.id] !== undefined
          ? parentCounts[grp.id]
          : grp.subtopics.reduce((acc, st) => acc + (subCounts[st.id] || 0), 0);
      if (state.expandedParents[grp.id] === undefined) {
        state.expandedParents[grp.id] = grpCount > 0;
      }
      const isOpen = !!state.expandedParents[grp.id];
      const isParentActive = state.activeTopicMode === "parent" && state.activeTopic === grp.id;

      const block = document.createElement("div");
      block.className = "topic-group-block";

      const pRow = document.createElement("div");
      pRow.className = `topic-parent-row ${isParentActive ? "active" : ""}`;

      const chev = document.createElement("button");
      chev.type = "button";
      chev.className = "topic-chevron-btn";
      chev.title = isOpen ? "Collapse subtopics" : "Expand subtopics";
      chev.style.fontSize = "9.5px";
      chev.textContent = isOpen ? "▼" : "▶";
      chev.onclick = (e) => {
        e.stopPropagation();
        state.expandedParents[grp.id] = !isOpen;
        renderTopicsSidebar();
      };

      const pBtn = document.createElement("button");
      pBtn.type = "button";
      pBtn.className = "topic-parent-btn";
      pBtn.innerHTML = `<span>${escapeHtml(grp.name)}</span><span class="topic-count">${grpCount}</span>`;
      pBtn.onclick = () => {
        state.activeTopic = grp.id;
        state.activeTopicMode = "parent";
        state.expandedParents[grp.id] = true;
        document.getElementById("cfgTitle").value = `${subj.name} — ${grp.name}`;
        renderTopicsSidebar();
        renderQuestionFeed();
      };

      pRow.appendChild(chev);
      pRow.appendChild(pBtn);
      block.appendChild(pRow);

      const subBox = document.createElement("div");
      subBox.className = `subtopics-container ${isOpen ? "open" : ""}`;
      for (const st of grp.subtopics) {
        const sCnt = subCounts[st.id] || 0;
        const isSubActive = state.activeTopicMode === "subtopic" && state.activeTopic === st.id;
        const sBtn = document.createElement("button");
        sBtn.type = "button";
        sBtn.className = `subtopic-item ${isSubActive ? "active" : ""}`;
        sBtn.innerHTML = `<span>${escapeHtml(st.name)}</span><span class="topic-count">${sCnt}</span>`;
        sBtn.onclick = () => {
          state.activeTopic = st.id;
          state.activeTopicMode = "subtopic";
          document.getElementById("cfgTitle").value = `${subj.name} — ${st.name}`;
          renderTopicsSidebar();
          renderQuestionFeed();
        };
        subBox.appendChild(sBtn);
      }
      block.appendChild(subBox);
      list.appendChild(block);
    }
    return;
  }

  expandBtn.style.display = "none";
  for (const t of subj.topics || []) {
    const cnt = subCounts[t.id] || 0;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = `topic-item ${state.activeTopic === t.id ? "active" : ""}`;
    btn.innerHTML = `<span>${escapeHtml(t.name)}</span><span class="topic-count">${cnt}</span>`;
    btn.onclick = () => {
      state.activeTopic = t.id;
      state.activeTopicMode = "flat";
      document.getElementById("cfgTitle").value = `${subj.name} — ${t.name}`;
      renderTopicsSidebar();
      renderQuestionFeed();
    };
    list.appendChild(btn);
  }
}

function getActiveNormalTopicIdSet() {
  const ids = new Set();
  if (state.activeTopic === "ALL") return ids;
  ids.add(String(state.activeTopic));
  if (state.activeTopicMode === "parent") {
    const subj = getActiveSubjectObj();
    const grp = subj?.topic_groups?.find((g) => g.id === state.activeTopic);
    for (const st of grp?.subtopics || []) {
      ids.add(String(st.id));
    }
  }
  return ids;
}

function getVisibleQuestionsRaw() {
  if (state.activeTopic === "ALL") return state.questions;
  const activeIds = getActiveNormalTopicIdSet();
  const activeParents = getSelectedParentTopicIds(activeIds, getActiveSubjectObj());
  if (state.activeTopicMode === "parent") {
    const subj = getActiveSubjectObj();
    const grp = subj?.topic_groups?.find((g) => g.id === state.activeTopic);
    const subIds = new Set((grp?.subtopics || []).map((st) => st.id));
    return state.questions.filter((q) => {
      const ov = getTopicOverrideEntry(q.id);
      if (ov?.reassignedTopic) {
        const rt = String(ov.reassignedTopic);
        return rt === String(state.activeTopic) || subIds.has(rt) || activeIds.has(rt) || activeParents.has(rt);
      }
      if (q.parent_topic_id === state.activeTopic) return true;
      if (Array.isArray(q.matched_parent_ids) && q.matched_parent_ids.includes(state.activeTopic)) return true;
      if (subIds.has(q.topic_id)) return true;
      return Array.isArray(q.matched_topic_ids) && q.matched_topic_ids.some((id) => subIds.has(id));
    });
  }
  return state.questions.filter((q) => {
    const ov = getTopicOverrideEntry(q.id);
    if (ov?.reassignedTopic) {
      const rt = String(ov.reassignedTopic);
      return rt === String(state.activeTopic) || activeParents.has(rt);
    }
    return q.topic_id === state.activeTopic || (Array.isArray(q.matched_topic_ids) && q.matched_topic_ids.includes(state.activeTopic));
  });
}

function getVisibleQuestions() {
  const raw = getVisibleQuestionsRaw();
  const activeIds = getActiveNormalTopicIdSet();
  return raw.filter((q) => {
    const ov = getTopicOverrideEntry(q.id);
    if (!ov) return true;
    if (ov.excludeGlobally) return false;
    if (activeIds.size === 0) return true; // When viewing "All Topics", show non-globally-excluded items
    const parentIds = getSelectedParentTopicIds(activeIds, getActiveSubjectObj());
    return !isQuestionExcludedByOverride(q, activeIds, parentIds);
  });
}

function isInCart(qid) {
  return state.cart.some((q) => q.id === qid);
}

function syncCardSelectionsInPlace() {
  const cartSet = new Set(state.cart.map((q) => q.id));
  document.querySelectorAll("#questionFeed .q-card[data-qid]").forEach((card) => {
    const qid = card.dataset.qid;
    const selected = cartSet.has(qid);
    card.classList.toggle("selected", selected);
    const btn = card.querySelector("[data-cart-qid]");
    if (btn) {
      btn.className = `btn ${selected ? "btn-emerald" : "btn-primary"} btn-sm`;
      btn.textContent = selected ? "✓ Added to Paper" : "+ Add to Paper";
    }
  });
}

function toggleCart(question) {
  const idx = state.cart.findIndex((q) => q.id === question.id);
  if (idx >= 0) {
    state.cart.splice(idx, 1);
  } else {
    if (String(question.syllabus_code) === "0580") {
      const newMode = question.calc_mode === "non_calculator" ? "non_calculator" : "calculator";
      const existingMode = get0580CartCalcMode();
      if (existingMode && existingMode !== newMode) {
        alert(
          `Cannot mix Calculator and Non-Calculator IGCSE Maths (0580) questions in the same PDF.\n\n` +
          `Your paper currently contains ${formatCalcModeLabel(existingMode)} questions. ` +
          `Compile or clear the paper first before adding ${formatCalcModeLabel(newMode)} questions.`
        );
        return;
      }
    }
    state.cart.push(question);
  }
  syncCardSelectionsInPlace();
  renderCart();
}

function ensurePreviewObserver() {
  if (state.previewObserver) return state.previewObserver;
  const feed = document.getElementById("questionFeed");
  state.previewObserver = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (entry.isIntersecting) {
          const img = entry.target;
          state.previewObserver.unobserve(img);
          if (img._triggerPreview) img._triggerPreview();
        }
      }
    },
    { root: feed, rootMargin: "700px" }
  );
  return state.previewObserver;
}

function buildQuestionCardElement(q, selected) {
  const card = document.createElement("div");
  card.className = `q-card ${selected ? "selected" : ""}`;
  card.dataset.qid = q.id;

  const msBadge = `<span class="badge badge-ms">✓ Official Mark Scheme Paired</span>`;

  const deprecatedBadge = !q.is_2027_valid
    ? `<span class="badge badge-warn" title="${escapeHtml(q.deprecated_reason)}">⚠ Legacy Pre-2027 Topic</span>`
    : "";

  const calcBadge =
    String(q.syllabus_code) === "0580"
      ? q.calc_mode === "non_calculator"
        ? `<span class="badge badge-noncalc">🚫 Non-Calculator</span>`
        : `<span class="badge badge-calc">🧮 Calculator</span>`
      : "";

  const drawerId = `ms_drawer_${q.id}`;
  const topicBadgesHtml = q.parent_topic_name
    ? `<span class="badge badge-parent-topic">${escapeHtml(q.parent_topic_name)}</span><span class="badge badge-topic">${escapeHtml(q.topic_name)}</span>`
    : `<span class="badge badge-topic">${escapeHtml(q.topic_name)}</span>`;

  const aspectStyle =
    q.preview_width && q.preview_height
      ? `style="aspect-ratio:${q.preview_width}/${q.preview_height};width:100%;max-width:${Math.min(920, Math.round(q.preview_width * 0.72))}px;"`
      : "";

  const ov = getTopicOverrideEntry(q.id);
  const isMoved = !!(ov && ov.reassignedTopic);
  const movedLabel = isMoved
    ? String(ov.reassignedTopicLabel || getTopicLabelById(getActiveSubjectObj(), ov.reassignedTopic) || ov.reassignedTopic)
    : "";
  const movedBadgeHtml = isMoved
    ? `<span class="badge badge-moved" title="Manually moved from ${escapeHtml(ov.originalTopic || ov.assignedTopic || "")}">Moved → ${escapeHtml(movedLabel)}</span>`
    : "";

  const flagTopicIds =
    state.activeTopic !== "ALL"
      ? Array.from(getActiveNormalTopicIdSet())
      : [String(q.topic_id || q.parent_topic_id || "")].filter(Boolean);
  const flagParentIds = getSelectedParentTopicIds(new Set(flagTopicIds), getActiveSubjectObj());
  const isFlaggedHere = isMoved || isQuestionExcludedByOverride(q, new Set(flagTopicIds), flagParentIds);
  const subjParents = getSubjectParentTopics(getSubjectByCode(q.syllabus_code) || getActiveSubjectObj());
  const pickerOptsHtml = [
    `<option value="">Move to correct topic...</option>`,
    ...subjParents.map(
      (t) =>
        `<option value="${escapeHtml(t.id)}" ${isMoved && String(ov.reassignedTopic) === t.id ? "selected" : ""}>${escapeHtml(t.name)}</option>`
    ),
  ].join("");

  card.innerHTML = `
    <div class="q-card-header">
      <div class="q-badges">
        <span class="badge badge-navy">${escapeHtml(q.syllabus_code)}/${escapeHtml(q.variant)} &bull; ${escapeHtml(q.session_name)} ${q.year} &bull; Q${q.question_number}</span>
        ${topicBadgesHtml}
        ${movedBadgeHtml}
        ${calcBadge}
        <span class="badge badge-marks">${q.marks} mark${q.marks !== 1 ? "s" : ""}</span>
        ${msBadge}
        ${deprecatedBadge}
      </div>
      <div class="q-actions">
        <button type="button" class="btn btn-outline btn-sm btn-flag-toggle ${isFlaggedHere ? "flagged" : ""}" data-flag-qid="${escapeHtml(q.id)}" title="${isMoved ? "Change topic or undo move" : isFlaggedHere ? "Click to manage or undo off-topic exclusion" : "Move this question to another topic or exclude it"}">${isMoved ? "⚑ Moved" : isFlaggedHere ? "⚑ Flagged" : "⚑ Wrong Topic"}</button>
        <button type="button" class="btn btn-outline btn-sm" data-ms-toggle="${drawerId}">👁 Mark Scheme</button>
        <button type="button" class="btn btn-outline btn-sm" data-crop-qid="${escapeHtml(q.id)}">✂ Crop / Topic</button>
        <button type="button" class="btn ${selected ? "btn-emerald" : "btn-primary"} btn-sm" data-cart-qid="${escapeHtml(q.id)}">
          ${selected ? "✓ Added to Paper" : "+ Add to Paper"}
        </button>
      </div>
    </div>
    <div class="card-flag-picker" data-flag-picker="${escapeHtml(q.id)}">
      <span class="card-flag-picker-label">⚑ Reassign:</span>
      <select class="card-flag-select" data-flag-select="${escapeHtml(q.id)}">${pickerOptsHtml}</select>
      <button type="button" class="btn btn-emerald btn-sm" data-flag-move="${escapeHtml(q.id)}">Move</button>
      <button type="button" class="btn btn-amber btn-sm" data-flag-exclude="${escapeHtml(q.id)}">Just Exclude</button>
      ${ov ? `<button type="button" class="btn btn-outline btn-sm" data-flag-undo="${escapeHtml(q.id)}">Undo</button>` : ""}
      <button type="button" class="btn btn-outline btn-sm" data-flag-cancel="${escapeHtml(q.id)}">Cancel</button>
    </div>
    <div class="q-preview-wrap">
      <img class="q-preview-img preview-loading" data-qp-img="1" src="${TRANSPARENT_PX}" ${aspectStyle} alt="Question ${q.question_number}" />
    </div>
    <div class="ms-drawer" id="${drawerId}">
      <div class="ms-drawer-title">
        <span>Official Cambridge Mark Scheme (${escapeHtml(q.syllabus_code)}/${escapeHtml(q.variant)} ${escapeHtml(q.session_name)} ${q.year} — Q${q.question_number})</span>
      </div>
      ${
        q.mcq_answer
          ? `<div style="font-size:14px;font-weight:700;color:#065f46;padding:6px 0;">Correct Answer Key: ${escapeHtml(q.mcq_answer)} &nbsp;[1 mark]</div>`
          : `<img class="q-preview-img preview-loading" data-ms-img="1" src="${TRANSPARENT_PX}" alt="Mark Scheme Q${q.question_number}" />`
      }
    </div>
  `;

  const qpImg = card.querySelector("[data-qp-img]");
  qpImg._triggerPreview = () => {
    CIEPdfEngine.enqueuePreviewRender(qpImg, q.qp_pdf_file, q.pdf_shard, q.qp_slices, null);
  };
  ensurePreviewObserver().observe(qpImg);

  const msBtn = card.querySelector("[data-ms-toggle]");
  msBtn.onclick = () => {
    const drawer = document.getElementById(drawerId);
    const isOpen = drawer.classList.toggle("open");
    if (isOpen && !q.mcq_answer) {
      const msImg = drawer.querySelector("[data-ms-img]");
      if (msImg) {
        CIEPdfEngine.enqueuePreviewRender(msImg, q.ms_pdf_file, q.pdf_shard, q.ms_slices, q.ms_header_slice || null);
      }
    }
  };

  const flagBtn = card.querySelector("[data-flag-qid]");
  const picker = card.querySelector(`[data-flag-picker="${q.id}"]`);
  if (flagBtn && picker) {
    flagBtn.onclick = () => {
      picker.classList.toggle("open");
    };
    const sel = picker.querySelector(`[data-flag-select="${q.id}"]`);
    const moveBtn = picker.querySelector(`[data-flag-move="${q.id}"]`);
    const exclBtn = picker.querySelector(`[data-flag-exclude="${q.id}"]`);
    const undoBtn = picker.querySelector(`[data-flag-undo="${q.id}"]`);
    const cancelBtn = picker.querySelector(`[data-flag-cancel="${q.id}"]`);

    const applyAndRefresh = () => {
      picker.classList.remove("open");
      renderTopicsSidebar();
      renderQuestionFeed();
    };

    if (moveBtn && sel) {
      moveBtn.onclick = () => {
        const val = sel.value;
        if (!val) {
          sel.focus();
          return;
        }
        const picked = subjParents.find((t) => t.id === val);
        const excludeHint =
          state.activeTopic !== "ALL"
            ? Array.from(getActiveNormalTopicIdSet()).filter((t) => t !== val)
            : [];
        reassignQuestionToTopic(q, val, picked ? picked.name : val, excludeHint);
        applyAndRefresh();
      };
    }
    if (exclBtn) {
      exclBtn.onclick = () => {
        const targetTopics =
          state.activeTopic !== "ALL"
            ? Array.from(getActiveNormalTopicIdSet())
            : [String(q.topic_id || q.parent_topic_id || "")].filter(Boolean);
        clearQuestionReassignment(q.id, targetTopics);
        excludeQuestionFromTopics(q, targetTopics);
        applyAndRefresh();
      };
    }
    if (undoBtn) {
      undoBtn.onclick = () => {
        unflagQuestion(q.id);
        applyAndRefresh();
      };
    }
    if (cancelBtn) {
      cancelBtn.onclick = () => picker.classList.remove("open");
    }
  }
  card.querySelector("[data-crop-qid]").onclick = () => openCropModal(q);
  card.querySelector("[data-cart-qid]").onclick = () => toggleCart(q);
  return card;
}

const FEED_BATCH_SIZE = 20;

function appendNextFeedBatch(visible) {
  const feed = document.getElementById("questionFeed");
  const oldSentinel = document.getElementById("feedLoadSentinel");
  if (oldSentinel) oldSentinel.remove();

  if (state.renderedCount >= visible.length) return;

  const slice = visible.slice(state.renderedCount, state.renderedCount + FEED_BATCH_SIZE);
  const cartSet = new Set(state.cart.map((q) => q.id));
  const frag = document.createDocumentFragment();
  for (const q of slice) {
    frag.appendChild(buildQuestionCardElement(q, cartSet.has(q.id)));
  }
  state.renderedCount += slice.length;

  if (state.renderedCount < visible.length) {
    const sentinel = document.createElement("div");
    sentinel.id = "feedLoadSentinel";
    sentinel.style.cssText = "text-align:center;padding:14px;color:#64748b;font-size:12px;";
    sentinel.innerHTML = `<button type="button" class="btn btn-outline btn-sm">Load More Questions (${state.renderedCount} of ${visible.length} shown)</button>`;
    sentinel.querySelector("button").onclick = () => appendNextFeedBatch(getVisibleQuestions());
    frag.appendChild(sentinel);
    feed.appendChild(frag);

    if (state.feedObserver) state.feedObserver.disconnect();
    state.feedObserver = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          appendNextFeedBatch(getVisibleQuestions());
        }
      },
      { root: feed, rootMargin: "600px" }
    );
    state.feedObserver.observe(sentinel);
  } else {
    feed.appendChild(frag);
  }
}

function renderQuestionFeed() {
  const feed = document.getElementById("questionFeed");
  const visible = getVisibleQuestions();
  const subj = getActiveSubjectObj();

  if (state.feedObserver) {
    state.feedObserver.disconnect();
    state.feedObserver = null;
  }

  const rawCount = getVisibleQuestionsRaw().length;
  const hiddenFlaggedCount = Math.max(0, rawCount - visible.length);
  const hiddenNote =
    hiddenFlaggedCount > 0
      ? ` &bull; <span style="color:#b45309;font-weight:600;">${hiddenFlaggedCount} flagged hidden</span>`
      : "";
  document.getElementById("feedStats").innerHTML =
    `Showing <strong>${visible.length}</strong> authentic 2020–2026 CIE question${visible.length !== 1 ? "s" : ""} for <strong>${escapeHtml(subj ? `${subj.code} ${subj.name}` : state.activeSyllabus)}</strong>${hiddenNote}`;

  if (!visible.length) {
    feed.innerHTML = `
      <div class="empty-state">
        <h3>No Questions Match Current Filter</h3>
        <p style="font-size:13px;line-height:1.55;margin-bottom:14px;">
          Adjust the Year, Series, Paper/Variant, or Topic filter on the left, or import local CIE PDFs from your device.
        </p>
        <div style="display:flex;gap:10px;justify-content:center;">
          <button type="button" class="btn btn-outline" onclick="openModal('modalUpload')">📂 Upload Local PDFs</button>
        </div>
      </div>
    `;
    return;
  }

  feed.innerHTML = "";
  feed.scrollTop = 0;
  state.renderedCount = 0;
  appendNextFeedBatch(visible);
}

function renderCart() {
  const totalQ = state.cart.length;
  const totalMarks = state.cart.reduce((acc, q) => acc + (parseInt(q.marks, 10) || 1), 0);
  const estMins = totalQ ? Math.max(15, Math.round((totalMarks * 1.25) / 5) * 5) : 0;

  document.getElementById("metricCount").textContent = totalQ;
  document.getElementById("metricMarks").textContent = totalMarks;
  document.getElementById("metricMins").textContent = estMins;

  const qBox = document.getElementById("selectedQueue");
  if (!totalQ) {
    qBox.innerHTML = `<div style="font-size:11.5px;color:#64748b;text-align:center;padding:14px;">No questions added yet. Click <strong>+ Add to Paper</strong> on any extracted CIE question.</div>`;
    return;
  }

  const frag = document.createDocumentFragment();
  state.cart.forEach((q, idx) => {
    const row = document.createElement("div");
    row.className = "queue-item";
    row.innerHTML = `
      <div class="queue-item-info" title="${escapeHtml(q.topic_name)}">
        <strong>#${idx + 1}</strong> &bull; ${escapeHtml(q.syllabus_code)}/${escapeHtml(q.variant)} ${escapeHtml((q.session_code || "").toUpperCase())} Q${q.question_number} <span style="color:#64748b;">[${q.marks}m]</span>
      </div>
      <div class="queue-btns">
        <button type="button" class="icon-btn" title="Move Up" ${idx === 0 ? "disabled" : ""} data-up="${idx}">↑</button>
        <button type="button" class="icon-btn" title="Move Down" ${idx === totalQ - 1 ? "disabled" : ""} data-dn="${idx}">↓</button>
        <button type="button" class="icon-btn" title="Remove" style="color:#b91c1c;" data-rm="${idx}">✕</button>
      </div>
    `;
    const upBtn = row.querySelector("[data-up]");
    if (upBtn) {
      upBtn.onclick = () => {
        if (idx > 0) {
          const tmp = state.cart[idx - 1];
          state.cart[idx - 1] = state.cart[idx];
          state.cart[idx] = tmp;
          renderCart();
        }
      };
    }
    const dnBtn = row.querySelector("[data-dn]");
    if (dnBtn) {
      dnBtn.onclick = () => {
        if (idx < state.cart.length - 1) {
          const tmp = state.cart[idx + 1];
          state.cart[idx + 1] = state.cart[idx];
          state.cart[idx] = tmp;
          renderCart();
        }
      };
    }
    row.querySelector("[data-rm]").onclick = () => {
      state.cart.splice(idx, 1);
      syncCardSelectionsInPlace();
      renderCart();
    };
    frag.appendChild(row);
  });

  qBox.innerHTML = "";
  qBox.appendChild(frag);
}

// -------------------- CROP & TOPIC EDITOR MODAL --------------------
function updateCropOverlayRect() {
  const box = document.getElementById("cropOverlayBox");
  const sl = state.editingSlices[state.activeCropSliceIdx];
  if (!box || !sl) return;
  const pw = state.cropPageMeta.width_pt || 595.28;
  const ph = state.cropPageMeta.height_pt || 841.89;

  const leftPct = Math.max(0, Math.min(100, (sl.x0 / pw) * 100));
  const topPct = Math.max(0, Math.min(100, (sl.y0 / ph) * 100));
  const widthPct = Math.max(1, Math.min(100 - leftPct, ((sl.x1 - sl.x0) / pw) * 100));
  const heightPct = Math.max(1, Math.min(100 - topPct, ((sl.y1 - sl.y0) / ph) * 100));

  box.style.left = `${leftPct}%`;
  box.style.top = `${topPct}%`;
  box.style.width = `${widthPct}%`;
  box.style.height = `${heightPct}%`;
}

async function loadCropPagePreview(q, sliceIdx) {
  state.activeCropSliceIdx = sliceIdx;
  const sl = state.editingSlices[sliceIdx];
  if (!sl) return;
  const img = document.getElementById("cropFullPageImg");
  try {
    const rendered = await CIEPdfEngine.renderFullPageForCrop(q.qp_pdf_file, q.pdf_shard, sl.page);
    state.cropPageMeta = { width_pt: rendered.width_pt, height_pt: rendered.height_pt };
    img.onload = updateCropOverlayRect;
    img.src = rendered.url;
    updateCropOverlayRect();
  } catch (_) {}
}

function openCropModal(q) {
  state.editingQuestion = q;
  state.editingSlices = JSON.parse(JSON.stringify(q.qp_slices || []));
  state.activeCropSliceIdx = 0;

  document.getElementById("cropModalTitle").textContent =
    `Fine-Tune Crop & 2027 Topic — ${q.syllabus_code}/${q.variant} ${q.session_name} ${q.year} Q${q.question_number}`;

  const subj = state.subjects.find((s) => s.code === q.syllabus_code) || getActiveSubjectObj();
  const tSel = document.getElementById("cropTopicSelect");
  tSel.innerHTML = "";
  if (subj && subj.has_subtopics && Array.isArray(subj.topic_groups)) {
    for (const grp of subj.topic_groups) {
      const og = document.createElement("optgroup");
      og.label = grp.name;
      for (const st of grp.subtopics) {
        const opt = document.createElement("option");
        opt.value = st.id;
        opt.dataset.tname = st.name;
        opt.dataset.pid = grp.id;
        opt.dataset.pname = grp.name;
        opt.textContent = st.name;
        if (st.id === q.topic_id) opt.selected = true;
        og.appendChild(opt);
      }
      tSel.appendChild(og);
    }
  } else {
    for (const t of subj ? subj.topics : []) {
      const opt = document.createElement("option");
      opt.value = t.id;
      opt.dataset.tname = t.name;
      opt.textContent = t.name;
      if (t.id === q.topic_id) opt.selected = true;
      tSel.appendChild(opt);
    }
  }
  document.getElementById("cropMarksInput").value = q.marks || 1;

  const editor = document.getElementById("cropSlicesEditor");
  editor.innerHTML = "";
  state.editingSlices.forEach((sl, idx) => {
    const box = document.createElement("div");
    box.style.cssText = "padding:10px;border:1px solid #cbd5e1;border-radius:6px;background:#f8fafc;margin-bottom:8px;";
    box.innerHTML = `
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:6px;">
        <strong style="font-size:12px;color:#0f2b48;">Page Slice #${idx + 1} (PDF Page ${sl.page + 1})</strong>
        <button class="btn btn-outline btn-sm" type="button" data-preview-idx="${idx}">Show Page ${sl.page + 1} Below</button>
      </div>
      <div style="display:grid;grid-template-columns:repeat(4,1fr);gap:8px;">
        <div class="form-group"><label>Top Y (pt)</label><input type="number" step="2" class="input" data-sl="${idx}" data-field="y0" value="${sl.y0}" /></div>
        <div class="form-group"><label>Bottom Y (pt)</label><input type="number" step="2" class="input" data-sl="${idx}" data-field="y1" value="${sl.y1}" /></div>
        <div class="form-group"><label>Left X (pt)</label><input type="number" step="2" class="input" data-sl="${idx}" data-field="x0" value="${sl.x0}" /></div>
        <div class="form-group"><label>Right X (pt)</label><input type="number" step="2" class="input" data-sl="${idx}" data-field="x1" value="${sl.x1}" /></div>
      </div>
    `;
    box.querySelector("[data-preview-idx]").onclick = () => loadCropPagePreview(q, idx);
    box.querySelectorAll("input[data-sl]").forEach((inp) => {
      inp.oninput = (e) => {
        const i = parseInt(e.target.dataset.sl, 10);
        const f = e.target.dataset.field;
        state.editingSlices[i][f] = parseFloat(e.target.value) || 0;
        if (i !== state.activeCropSliceIdx) {
          loadCropPagePreview(q, i);
        } else {
          updateCropOverlayRect();
        }
      };
    });
    editor.appendChild(box);
  });

  openModal("modalCrop");
  if (state.editingSlices.length > 0) {
    loadCropPagePreview(q, 0);
  }
}

// -------------------- CLIENT-SIDE LOCAL PDF UPLOAD --------------------
async function importLocalPdfPairs(fileList, fallbackCode, fallbackYear) {
  const SESSION_NAMES = { m: "Feb/March", s: "May/June", w: "Oct/Nov" };
  const byPaper = {};

  for (const file of fileList) {
    const buf = await file.arrayBuffer();
    const uint8 = new Uint8Array(buf);
    CIEPdfEngine.registerLocalPdfBytes(file.name, uint8);

    const m = file.name.match(/^(\d{4})_([msw])(\d{2})_(qp|ms)_(\d{1,2})\.pdf$/i);
    const code = m ? m[1] : fallbackCode;
    const sess = m ? m[2].toLowerCase() : "s";
    const yy = m ? m[3] : String(fallbackYear).slice(-2);
    const kind = m ? m[4].toLowerCase() : file.name.toLowerCase().includes("ms") ? "ms" : "qp";
    const variant = m ? m[5] : "12";
    const pid = `${code}_${sess}${yy}_${variant}`;

    byPaper[pid] = byPaper[pid] || { code, sess, year: 2000 + parseInt(yy, 10), variant, pid };
    byPaper[pid][kind] = file.name;
  }

  let importedPapers = 0;
  let importedQuestions = 0;

  for (const info of Object.values(byPaper)) {
    if (!info.qp) continue;
    const subj = state.subjects.find((s) => s.code === info.code) || getActiveSubjectObj();
    const firstTopic = (subj && subj.topics && subj.topics[0]) || { id: "1", name: "General Topic" };
    const qpBytes = await CIEPdfEngine.fetchPdfBytes(info.qp, 1);
    const pdfDoc = await window.pdfjsLib.getDocument({ data: qpBytes.slice(0) }).promise;

    const newQs = [];
    for (let pno = 2; pno <= pdfDoc.numPages; pno++) {
      const page = await pdfDoc.getPage(pno);
      const vp = page.getViewport({ scale: 1.0 });
      const tc = await page.getTextContent();
      const fullTxt = tc.items.map((it) => it.str).join(" ").trim();
      if (!fullTxt || fullTxt.toUpperCase().includes("BLANK PAGE")) continue;

      const qNum = newQs.length + 1;
      const qid = `${info.pid}_LOCAL_Q${String(qNum).padStart(2, "0")}`;
      newQs.push({
        id: qid,
        paper_id: info.pid,
        syllabus_code: info.code,
        subject_name: subj ? subj.name : `CIE ${info.code}`,
        level: subj ? subj.level : "IGCSE",
        year: info.year,
        session_code: `${info.sess}${String(info.year).slice(-2)}`,
        session_name: SESSION_NAMES[info.sess] || "May/June",
        variant: info.variant,
        paper_number: info.variant[0],
        paper_type: "structured",
        question_number: qNum,
        marks: 4,
        topic_id: firstTopic.id,
        topic_name: firstTopic.name,
        parent_topic_id: firstTopic.parent_id || null,
        parent_topic_name: firstTopic.parent_name || null,
        matched_topic_ids: [firstTopic.id],
        matched_parent_ids: firstTopic.parent_id ? [firstTopic.parent_id] : [],
        is_2027_valid: true,
        search_text: fullTxt.slice(0, 600),
        qp_pdf_file: info.qp,
        ms_pdf_file: info.ms || info.qp,
        pdf_shard: 1,
        qp_slices: [{ page: pno - 1, x0: 36, y0: 51, x1: Math.min(563, vp.width - 30), y1: vp.height - 50 }],
        preview_width: 1200,
        preview_height: 700,
        has_mark_scheme: true,
        mcq_answer: null,
        ms_slices: [{ page: Math.min(pno - 1, pdfDoc.numPages - 1), x0: 36, y0: 51, x1: vp.width - 32, y1: vp.height - 50 }],
        ms_header_slice: null,
      });
    }

    if (newQs.length) {
      const bank = await ensureSubjectBankLoaded(info.code);
      state.subjectBankCache[info.code] = newQs.concat(bank);
      state.countsBySubject[info.code] = state.subjectBankCache[info.code].length;
      importedPapers++;
      importedQuestions += newQs.length;
    }
  }

  return { importedPapers, importedQuestions };
}

// -------------------- EVENT WIRING & INITIAL BOOT --------------------
document.addEventListener("DOMContentLoaded", async () => {
  document.querySelectorAll("#levelSwitch .seg-btn").forEach((btn) => {
    btn.onclick = async () => {
      document.querySelectorAll("#levelSwitch .seg-btn").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      const prevSyllabus = state.activeSyllabus;
      state.activeLevel = btn.dataset.level;
      renderSubjectDropdowns(false);
      const subj = getActiveSubjectObj();
      if (subj && state.activeSyllabus !== prevSyllabus) {
        document.getElementById("cfgTitle").value = `${subj.name} — Topical Past Paper Examination (2027 Syllabus)`;
        await loadQuestions();
      }
    };
  });

  document.getElementById("subjectSelect").onchange = async (e) => {
    state.activeSyllabus = e.target.value;
    state.activeTopic = "ALL";
    state.activeTopicMode = "ALL";
    renderVariantFilterDropdown();
    document.getElementById("variantFilter").value = "ALL";
    const subj = getActiveSubjectObj();
    if (subj) {
      document.getElementById("syllabusCycleBadge").textContent = formatShortCycle(subj.syllabus_cycle);
      document.getElementById("cfgTitle").value = `${subj.name} — Topical Past Paper Examination (2027 Syllabus)`;
    }
    syncCalcModeUI();
    await loadQuestions();
  };

  document.querySelectorAll("#calcModeFilter .calc-mode-btn").forEach((btn) => {
    btn.onclick = async () => {
      const nextMode = btn.dataset.calc;
      if (nextMode === state.calcMode) return;
      const existingMode = get0580CartCalcMode();
      if (existingMode && existingMode !== nextMode) {
        const ok = confirm(
          `Your current paper has ${formatCalcModeLabel(existingMode)} IGCSE Maths (0580) questions.\n\n` +
          `An IGCSE Maths PDF must be either all Calculator or all Non-Calculator (no mixing).\n\n` +
          `Click OK to clear the current paper and switch to ${formatCalcModeLabel(nextMode)}.`
        );
        if (!ok) return;
        state.cart = [];
        renderCart();
      }
      state.calcMode = nextMode;
      syncCalcModeUI();
      await loadQuestions();
    };
  });

  let searchTimer = null;
  document.getElementById("searchInput").oninput = () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(loadQuestions, 160);
  };
  document.getElementById("yearFrom").onchange = loadQuestions;
  document.getElementById("yearTo").onchange = loadQuestions;
  document.getElementById("sessionFilter").onchange = loadQuestions;
  document.getElementById("variantFilter").onchange = loadQuestions;
  document.getElementById("paperTypeFilter").onchange = loadQuestions;
  document.getElementById("chkStrict2027").onchange = loadQuestions;

  document.getElementById("btnSelectVisible").onclick = () => {
    const visible = getVisibleQuestions();
    const existingMode = get0580CartCalcMode();
    if (state.activeSyllabus === "0580" && existingMode && existingMode !== state.calcMode) {
      alert(
        `Cannot mix Calculator and Non-Calculator IGCSE Maths (0580) questions.\n\n` +
        `Clear your current ${formatCalcModeLabel(existingMode)} paper before adding ${formatCalcModeLabel(state.calcMode)} questions.`
      );
      return;
    }
    let added = 0;
    for (const q of visible) {
      if (!isInCart(q.id)) {
        if (String(q.syllabus_code) === "0580") {
          const qMode = q.calc_mode === "non_calculator" ? "non_calculator" : "calculator";
          const curMode = existingMode || state.calcMode;
          if (qMode !== curMode) continue;
        }
        state.cart.push(q);
        added++;
        if (added >= 60) break;
      }
    }
    syncCardSelectionsInPlace();
    renderCart();
  };

  document.getElementById("btnAutoPick40").onclick = () => {
    const visible = getVisibleQuestions();
    if (!visible.length) return;
    const existingMode = get0580CartCalcMode();
    if (state.activeSyllabus === "0580" && existingMode && existingMode !== state.calcMode) {
      alert(
        `Cannot mix Calculator and Non-Calculator IGCSE Maths (0580) questions.\n\n` +
        `Clear your current ${formatCalcModeLabel(existingMode)} paper before auto-picking ${formatCalcModeLabel(state.calcMode)} questions.`
      );
      return;
    }
    let runningMarks = state.cart.reduce((a, q) => a + (q.marks || 1), 0);
    const target = runningMarks + 40;
    for (const q of visible) {
      if (isInCart(q.id)) continue;
      if (String(q.syllabus_code) === "0580") {
        const qMode = q.calc_mode === "non_calculator" ? "non_calculator" : "calculator";
        const curMode = existingMode || state.calcMode;
        if (qMode !== curMode) continue;
      }
      state.cart.push(q);
      runningMarks += q.marks || 1;
      if (runningMarks >= target) break;
    }
    syncCardSelectionsInPlace();
    renderCart();
  };

  document.getElementById("btnClearCart").onclick = () => {
    state.cart = [];
    document.getElementById("exportResult").classList.remove("show");
    document.getElementById("cfgTitle").value = `${(getActiveSubjectObj() || {}).name || "Paper"} — Topical Past Paper Examination (2027 Syllabus)`;
    syncCardSelectionsInPlace();
    renderCart();
  };

  document.querySelectorAll("#layoutToggle .layout-opt").forEach((btn) => {
    btn.onclick = () => {
      document.querySelectorAll("#layoutToggle .layout-opt").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      state.layoutMode = btn.dataset.layout;

      const isTutor = state.layoutMode === "tutor_branded";
      document.getElementById("tutorFields").style.display = isTutor ? "flex" : "none";
      document.getElementById("coverCheckRow").style.display = isTutor ? "none" : "flex";
      document.getElementById("cfgShowTopic").checked = isTutor;
    };
  });

  document.getElementById("btnOpenMakeExam").onclick = () => {
    openMakeExamModal();
  };

  const btnOpenFlags = document.getElementById("btnOpenFlagsModal");
  if (btnOpenFlags) {
    btnOpenFlags.onclick = () => {
      renderFlagsModalList();
      openModal("modalFlags");
    };
  }
  const btnClearAllFlags = document.getElementById("btnClearAllFlags");
  if (btnClearAllFlags) {
    btnClearAllFlags.onclick = () => {
      if (!getFlaggedCount()) return;
      if (!confirm("Clear all flagged off-topic question exclusions?")) return;
      clearAllTopicOverrides();
      renderFlagsModalList();
      renderQuestionFeed();
      if (document.getElementById("modalMakeExam")?.classList.contains("open")) {
        refreshExamMetricsAndAvailability();
        renderExamAuditChecklist();
      }
    };
  }
  const btnCopyFlagged = document.getElementById("btnCopyFlaggedList");
  if (btnCopyFlagged) {
    btnCopyFlagged.onclick = async () => {
      const toast = document.getElementById("flagsToast");
      const compact = Object.entries(state.topicOverrides || {}).map(([id, ov]) => ({
        id,
        subject: ov.subject || "",
        paperLabel: ov.paperLabel || "",
        originalTopic: ov.originalTopic || ov.assignedTopic || "",
        reassignedTopic: ov.reassignedTopic || null,
        reassignedTopicLabel: ov.reassignedTopicLabel || null,
        excludeFromTopics: ov.excludeFromTopics || [],
      }));
      const txt = JSON.stringify(compact, null, 2);
      try {
        await navigator.clipboard.writeText(txt);
        if (toast) {
          toast.textContent = `✓ Copied ${compact.length} flagged question(s) to clipboard!`;
          toast.classList.add("show");
        }
      } catch (_) {
        prompt("Copy this flagged question list:", txt);
      }
    };
  }

  const btnOpenUpload = document.getElementById("btnOpenUpload");
  if (btnOpenUpload) {
    btnOpenUpload.onclick = () => {
      document.getElementById("upFallbackCode").value = state.activeSyllabus;
      document.getElementById("uploadStatus").classList.remove("show");
      openModal("modalUpload");
    };
  }

  initMakeExamModal();

  document.getElementById("btnRunUpload").onclick = async () => {
    const inp = document.getElementById("uploadFilesInput");
    const toast = document.getElementById("uploadStatus");
    if (!inp.files.length) {
      toast.textContent = "Please choose at least one CIE PDF file.";
      toast.classList.add("show");
      return;
    }
    const btn = document.getElementById("btnRunUpload");
    btn.disabled = true;
    btn.textContent = "Extracting in Browser...";
    toast.textContent = "Parsing PDFs locally in your browser...";
    toast.classList.add("show");

    try {
      const fbCode = document.getElementById("upFallbackCode").value.trim() || state.activeSyllabus;
      const fbYear = parseInt(document.getElementById("upFallbackYear").value, 10) || 2024;
      const res = await importLocalPdfPairs(inp.files, fbCode, fbYear);
      toast.innerHTML = `✓ Imported <strong>${res.importedPapers}</strong> paper(s) (<strong>${res.importedQuestions}</strong> questions) locally!`;
      renderSubjectDropdowns(true);
      await loadQuestions();
    } catch (err) {
      toast.textContent = "Error: " + err.message;
    } finally {
      btn.disabled = false;
      btn.textContent = "Extract & Classify PDFs";
    }
  };

  document.getElementById("btnSaveCrop").onclick = async () => {
    const q = state.editingQuestion;
    if (!q) return;
    const tSel = document.getElementById("cropTopicSelect");
    const selOpt = tSel.options[tSel.selectedIndex];
    const patch = {
      topic_id: selOpt ? selOpt.value : q.topic_id,
      topic_name: selOpt ? selOpt.dataset.tname : q.topic_name,
      parent_topic_id: selOpt && selOpt.dataset.pid ? selOpt.dataset.pid : null,
      parent_topic_name: selOpt && selOpt.dataset.pname ? selOpt.dataset.pname : null,
      marks: parseInt(document.getElementById("cropMarksInput").value, 10) || q.marks,
      qp_slices: JSON.parse(JSON.stringify(state.editingSlices)),
    };
    patch.matched_topic_ids = [patch.topic_id];
    patch.matched_parent_ids = patch.parent_topic_id ? [patch.parent_topic_id] : [];

    Object.assign(q, patch);
    state.localOverrides[q.id] = patch;
    try {
      localStorage.setItem("cie_studio_overrides_v1", JSON.stringify(state.localOverrides));
    } catch (_) {}

    const cIdx = state.cart.findIndex((item) => item.id === q.id);
    if (cIdx >= 0) Object.assign(state.cart[cIdx], patch);

    closeModal("modalCrop");
    await loadQuestions();
    renderCart();
  };

  document.getElementById("btnAddSyllabus").onclick = () => openModal("modalCustomSyllabus");
  document.getElementById("btnSaveCustomSyllabus").onclick = async () => {
    const code = document.getElementById("custCode").value.trim();
    const level = document.getElementById("custLevel").value;
    const name = document.getElementById("custName").value.trim();
    const topicsRaw = document.getElementById("custTopics").value.split("\n").map((s) => s.trim()).filter(Boolean);
    if (!/^\d{4}$/.test(code) || !name) {
      alert("Enter a valid 4-digit CIE code and subject name.");
      return;
    }
    const newSubj = {
      code,
      name,
      level,
      syllabus_cycle: "2027 Syllabus",
      papers: [
        { number: "1", title: "Paper 1", variants: ["11", "12", "13"], type: "structured" },
        { number: "2", title: "Paper 2", variants: ["21", "22", "23"], type: "structured" },
      ],
      topics: (topicsRaw.length ? topicsRaw : ["1. General Syllabus Topic"]).map((t, i) => ({
        id: String(i + 1),
        name: t,
      })),
    };
    let custom = [];
    try {
      custom = JSON.parse(localStorage.getItem("cie_custom_subjects_v1") || "[]") || [];
    } catch (_) {}
    custom.push(newSubj);
    try {
      localStorage.setItem("cie_custom_subjects_v1", JSON.stringify(custom));
    } catch (_) {}

    state.subjects.push(newSubj);
    state.activeLevel = level;
    document.querySelectorAll("#levelSwitch .seg-btn").forEach((b) => {
      b.classList.toggle("active", b.dataset.level === level);
    });
    state.activeSyllabus = code;
    closeModal("modalCustomSyllabus");
    renderSubjectDropdowns(true);
    await loadQuestions();
  };

  document.getElementById("btnCompile").onclick = async () => {
    if (!state.cart.length) {
      alert("Add at least 1 question to your paper first!");
      return;
    }
    const modes0580 = new Set(
      state.cart
        .filter((q) => String(q.syllabus_code) === "0580")
        .map((q) => (q.calc_mode === "non_calculator" ? "non_calculator" : "calculator"))
    );
    if (modes0580.size > 1) {
      alert("Cannot compile mixed Calculator and Non-Calculator IGCSE Maths (0580) questions in the same PDF. Please remove conflicting questions or clear the paper.");
      return;
    }
    const compiledCalcMode = modes0580.size === 1 ? Array.from(modes0580)[0] : null;
    const btn = document.getElementById("btnCompile");
    btn.disabled = true;
    btn.textContent = "⏳ Compiling Vector Question Paper & Mark Scheme...";

    const primaryQ = state.cart[0];
    const subj = state.subjects.find((s) => s.code === primaryQ.syllabus_code) || getActiveSubjectObj();
    const durVal = parseInt(document.getElementById("cfgDuration").value, 10);
    const titleVal = document.getElementById("cfgTitle").value.trim() || "Topical Past Paper Examination";

    const config = {
      layout_mode: state.layoutMode,
      include_cover: document.getElementById("cfgIncludeCover").checked,
      renumber_questions: document.getElementById("cfgRenumber").checked,
      show_topic_tag: document.getElementById("cfgShowTopic").checked,
      show_source_on_qp: document.getElementById("cfgShowSource").checked,
      title: titleVal,
      syllabus_code: subj ? subj.code : primaryQ.syllabus_code,
      subject_name: subj ? subj.name : primaryQ.subject_name,
      level: subj ? subj.level : primaryQ.level,
      calc_mode: compiledCalcMode,
      session_label: document.getElementById("cfgSessionLabel").value.trim() || "2027 Syllabus Series",
      duration_minutes: Number.isFinite(durVal) && durVal > 0 ? durVal : null,
      tutor_brand: document.getElementById("cfgTutorBrand").value.trim(),
      tutor_name: document.getElementById("cfgTutorName").value.trim(),
      tutor_contact: document.getElementById("cfgTutorContact").value.trim(),
      student_name: document.getElementById("cfgStudentName").value.trim(),
      formula_sheet: subj && subj.formula_sheet ? subj.formula_sheet : null,
    };

    try {
      const res = await CIEPdfEngine.compileQuestionPaperAndMarkScheme(
        state.cart,
        config,
        (msg) => {
          btn.textContent = `⏳ ${msg}`;
        }
      );

      for (const oldUrl of state.lastBlobUrls) {
        try { URL.revokeObjectURL(oldUrl); } catch (_) {}
      }
      const qpBlob = new Blob([res.qpBytes], { type: "application/pdf" });
      const msBlob = new Blob([res.msBytes], { type: "application/pdf" });
      const qpUrl = URL.createObjectURL(qpBlob);
      const msUrl = URL.createObjectURL(msBlob);
      state.lastBlobUrls = [qpUrl, msUrl];

      let fsUrl = null;
      if (res.formulaSheetBytes && res.formulaSheetMeta) {
        const fsBlob = new Blob([res.formulaSheetBytes], { type: "application/pdf" });
        fsUrl = URL.createObjectURL(fsBlob);
        state.lastBlobUrls.push(fsUrl);
      }

      const linkQP = document.getElementById("linkDownloadQP");
      const linkMS = document.getElementById("linkDownloadMS");
      const linkFS = document.getElementById("linkOpenFormulaSheet");
      linkQP.removeAttribute("download");
      linkMS.removeAttribute("download");
      linkQP.href = qpUrl;
      linkMS.href = msUrl;
      if (linkFS) {
        if (fsUrl) {
          linkFS.removeAttribute("download");
          linkFS.href = fsUrl;
          linkFS.textContent = res.formulaSheetMeta.button_label || "📐 Open Formula Sheet";
          linkFS.style.display = "inline-flex";
        } else {
          linkFS.href = "#";
          linkFS.style.display = "none";
        }
      }

      const fsSummary = res.formulaPages > 0 ? ` • FS: ${res.formulaPages}p (appended at end)` : "";
      document.getElementById("exportSummaryText").textContent =
        `✓ Ready! ${res.questionCount} Qs (${res.totalMarks} marks) • QP: ${res.qpPages}p | MS: ${res.msPages}p${fsSummary}`;

      window.open(qpUrl, "_blank", "noopener");
      document.getElementById("exportDownloadsNote").textContent =
        "PDFs open directly in a new browser tab without auto-downloading. Use the buttons above to open either PDF anytime.";
      document.getElementById("exportResult").classList.add("show");

      // Auto-clear cart so the next compilation produces a completely separate new PDF!
      state.cart = [];
      syncCardSelectionsInPlace();
      renderCart();
    } catch (err) {
      alert("Compile error: " + err.message);
    } finally {
      btn.disabled = false;
      btn.textContent = "⚡ Compile Question Paper + Mark Scheme PDFs";
    }
  };

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      document.querySelectorAll(".modal-backdrop.open").forEach((m) => m.classList.remove("open"));
    }
  });

  await loadCatalog(false);
  const initSubj = getActiveSubjectObj();
  if (initSubj) {
    document.getElementById("cfgTitle").value = `${initSubj.name} — Topical Past Paper Examination (2027 Syllabus)`;
  }
  await loadQuestions();
  renderCart();
  updateFlagsBadgeUI();
});

// ============================================================================
// MAKE EXAM MODAL — STRICT 2027 TOPIC EXCLUSIVITY & REAL EXAM BUILDER
// ============================================================================
const examState = {
  level: "IGCSE",
  syllabusCode: "0580",
  calcMode: "calculator", // "calculator" | "non_calculator" for 0580
  selectedTopicIds: new Set(),
  layoutMode: "official_cie",
  difficulty: "balanced",
  bank: [],
  paperInfo: { mcqPapers: [], structPapers: [], mcqLabel: "MCQ", structLabel: "Structured / Theory" },
  lastBlobUrls: [],
  lastCompiledQuestions: [],
  isLoading: false,
};

function isPracticalTopicId(tid) {
  const s = String(tid || "").trim().toUpperCase();
  return s === "PR" || s === "PR.1" || s.startsWith("PR.");
}

function isPracticalQuestion(q) {
  if (!q) return false;
  if (isPracticalTopicId(q.parent_topic_id) || isPracticalTopicId(q.topic_id)) return true;
  if (Array.isArray(q.matched_topic_ids) && q.matched_topic_ids.some((id) => isPracticalTopicId(id))) return true;
  if (Array.isArray(q.matched_parent_ids) && q.matched_parent_ids.some((id) => isPracticalTopicId(id))) return true;
  return false;
}

function hasPracticalSelected(selectedTopicIds) {
  if (!selectedTopicIds) return false;
  for (const id of selectedTopicIds) {
    if (isPracticalTopicId(id)) return true;
  }
  return false;
}

function getSelectedParentTopicIds(selectedTopicIds, subjObj = null) {
  const parents = new Set();
  if (!selectedTopicIds || selectedTopicIds.size === 0) return parents;
  const subj = subjObj || (typeof getExamSubjectObj === "function" ? getExamSubjectObj() : null);
  const subToParent = new Map();
  if (subj) {
    if (Array.isArray(subj.topic_groups)) {
      for (const grp of subj.topic_groups) {
        const gid = String(grp.id ?? "");
        if (gid) subToParent.set(gid, gid);
        for (const st of grp.subtopics || []) {
          subToParent.set(String(st.id ?? ""), gid);
        }
      }
    }
    if (Array.isArray(subj.topics)) {
      for (const t of subj.topics) {
        const tid = String(t.id ?? "");
        const pid = String(t.parent_id ?? tid);
        if (tid && !subToParent.has(tid)) subToParent.set(tid, pid);
      }
    }
  }
  for (const id of selectedTopicIds) {
    const sid = String(id ?? "");
    if (!sid) continue;
    if (subToParent.has(sid)) {
      parents.add(subToParent.get(sid));
    } else if (sid.includes(".")) {
      parents.add(sid.split(".")[0]);
    } else {
      parents.add(sid);
    }
  }
  return parents;
}

function allTouchedAllowed(touchedList, selectedParentIds, allowPractical = false) {
  if (!Array.isArray(touchedList) || touchedList.length === 0) return true;
  for (const t of touchedList) {
    const ts = String(t ?? "");
    if (!ts) continue;
    if (!allowPractical && isPracticalTopicId(ts)) return false;
    if (!selectedParentIds.has(ts)) return false;
  }
  return true;
}

function resolveQuestionForTopics(q, selectedTopicIds, allowPractical = false, selectedParentIds = null) {
  if (!q) return null;
  if (q.is_2027_valid === false) return null;
  if (q.has_mark_scheme !== true) return null;
  if (!selectedTopicIds || selectedTopicIds.size === 0) return null;
  const parentSet = selectedParentIds || getSelectedParentTopicIds(selectedTopicIds);
  const ov = getTopicOverrideEntry(q.id);
  if (ov && ov.excludeGlobally) return null;

  // User manually reassigned this question to an exact topic -> effective topic & touched_topics = [ov.reassignedTopic]
  if (ov && ov.reassignedTopic) {
    const rt = String(ov.reassignedTopic);
    if (!allowPractical && isPracticalTopicId(rt)) return null;
    if (selectedTopicIds.has(rt) || (parentSet && parentSet.has(rt))) {
      return q;
    }
    return null;
  }

  const conf = q.topic_confidence !== undefined && q.topic_confidence !== null ? Number(q.topic_confidence) : 0.9;
  if (conf <= 0.43) return null;
  if (isQuestionExcludedByOverride(q, selectedTopicIds, parentSet)) return null;

  const hasParts = q.parts && Array.isArray(q.parts.items) && q.parts.items.length >= 2;
  if (!allowPractical && !hasParts && isPracticalQuestion(q)) return null;

  const primaryId = String(q.topic_id ?? "");
  const matched =
    Array.isArray(q.matched_topic_ids) && q.matched_topic_ids.length > 0
      ? q.matched_topic_ids
      : [q.topic_id];

  if (!hasParts) {
    if (!primaryId || !selectedTopicIds.has(primaryId)) return null;
    for (const tid of matched) {
      if (!selectedTopicIds.has(String(tid ?? ""))) return null;
    }
    if (Array.isArray(q.all_part_topics) && q.all_part_topics.length > 0) {
      for (const ptid of q.all_part_topics) {
        const s = String(ptid ?? "");
        if (!allowPractical && isPracticalTopicId(s)) return null;
        if (!selectedTopicIds.has(s)) return null;
      }
    }
    if (!allTouchedAllowed(q.touched_topics, parentSet, allowPractical)) return null;
    return q;
  }

  // Question has segmented mixed-topic sub-parts -> surgical pruning!
  // First: if the shared stem itself touches an unselected topic, exclude the entire question.
  if (!allTouchedAllowed(q.parts.stem_touched_topics, parentSet, allowPractical)) return null;

  const items = q.parts.items;
  const partByLabel = new Map();
  const kept = [];
  const dropped = [];

  for (const p of items) {
    const lbl = String(p.label || "");
    partByLabel.set(lbl, p);
    const ptid = String(p.topic_id ?? "");
    const pconf = p.conf !== undefined && p.conf !== null ? Number(p.conf) : 0.9;

    const blockedPractical = !allowPractical && isPracticalTopicId(ptid);
    const touchedOk = allTouchedAllowed(p.touched_topics, parentSet, allowPractical);
    const isDirectMatch = !blockedPractical && touchedOk && ptid && selectedTopicIds.has(ptid);
    const isLowConfInherited =
      !blockedPractical &&
      touchedOk &&
      pconf <= 0.45 &&
      primaryId &&
      selectedTopicIds.has(primaryId);

    if (isDirectMatch || isLowConfInherited) {
      kept.push(p);
    } else {
      dropped.push(p);
    }
  }

  if (kept.length === 0) return null;

  // Nothing dropped -> keep original question if all topics are allowed
  if (dropped.length === 0) {
    if (!allowPractical && isPracticalQuestion(q)) return null;
    if (!primaryId || !selectedTopicIds.has(primaryId)) return null;
    for (const tid of matched) {
      if (!selectedTopicIds.has(String(tid ?? ""))) return null;
    }
    if (Array.isArray(q.all_part_topics) && q.all_part_topics.length > 0) {
      for (const ptid of q.all_part_topics) {
        if (!selectedTopicIds.has(String(ptid ?? ""))) return null;
      }
    }
    if (!allTouchedAllowed(q.touched_topics, parentSet, allowPractical)) return null;
    return q;
  }

  // Transitive dependency safety check: if any kept part depends on a dropped part, exclude the entire question
  const droppedLabels = new Set(dropped.map((p) => String(p.label || "")));
  const memoSafe = new Map();
  const dependsOnDropped = (lbl, visiting = new Set()) => {
    if (droppedLabels.has(lbl)) return true;
    if (memoSafe.has(lbl)) return memoSafe.get(lbl);
    if (visiting.has(lbl)) return false;
    visiting.add(lbl);
    const part = partByLabel.get(lbl);
    const deps = part && Array.isArray(part.depends_on) ? part.depends_on : [];
    for (const depLbl of deps) {
      if (dependsOnDropped(String(depLbl || ""), visiting)) {
        memoSafe.set(lbl, true);
        return true;
      }
    }
    visiting.delete(lbl);
    memoSafe.set(lbl, false);
    return false;
  };

  for (const p of kept) {
    if (dependsOnDropped(String(p.label || ""))) {
      return null;
    }
  }

  // Build pruned QP & MS slices (preserving per-part dotted line annotations and mark fallbacks)
  const stemSlices = Array.isArray(q.parts.stem_slices) ? q.parts.stem_slices : [];
  const prunedQpSlices = stemSlices.slice();
  const prunedMsSlices = [];
  const afterSliceDots = {};
  const afterSliceMarkFallback = {};
  let hasAnyPartDots = false;
  let hasAnyMarkFallback = false;
  let missingAnyPartMs = false;
  for (const p of kept) {
    if (Array.isArray(p.qp_slices) && p.qp_slices.length) {
      for (const sl of p.qp_slices) prunedQpSlices.push(sl);
      const lastIdx = prunedQpSlices.length - 1;
      if (p.needs_dotted_lines) {
        afterSliceDots[lastIdx] = p.dotted_line_count || 4;
        hasAnyPartDots = true;
      }
      if (p.has_visible_marks === false) {
        afterSliceMarkFallback[lastIdx] = parseInt(p.marks, 10) || 1;
        hasAnyMarkFallback = true;
      }
    }
    if (Array.isArray(p.ms_slices) && p.ms_slices.length) {
      for (const sl of p.ms_slices) prunedMsSlices.push(sl);
    } else {
      missingAnyPartMs = true;
    }
  }
  if (!prunedQpSlices.length) return null;
  // Never let a kept sub-part render without its mark scheme: fall back to parent question's full MS slices
  const finalMsSlices = !missingAnyPartMs && prunedMsSlices.length
    ? prunedMsSlices
    : Array.isArray(q.ms_slices) && q.ms_slices.length
    ? q.ms_slices.slice()
    : [];
  if (!finalMsSlices.length) return null;

  const newMarks = kept.reduce((acc, p) => acc + (parseInt(p.marks, 10) || 1), 0);
  const keptTopicIds = Array.from(
    new Set(
      kept
        .map((p) => String(p.topic_id ?? ""))
        .filter((tid) => tid && selectedTopicIds.has(tid))
    )
  );
  const newPrimaryTid = keptTopicIds[0] || primaryId;
  const needsNumBadge = !prunedQpSlices[0].num_mask;

  return {
    ...q,
    marks: newMarks,
    topic_id: newPrimaryTid,
    matched_topic_ids: keptTopicIds.length ? keptTopicIds : [newPrimaryTid],
    all_part_topics: keptTopicIds.length ? keptTopicIds : [newPrimaryTid],
    qp_slices: prunedQpSlices,
    ms_slices: finalMsSlices,
    pruned: true,
    needs_num_badge: needsNumBadge,
    after_slice_dots: hasAnyPartDots ? afterSliceDots : null,
    after_slice_mark_fallback: hasAnyMarkFallback ? afterSliceMarkFallback : null,
    has_visible_marks: hasAnyMarkFallback ? true : q.has_visible_marks,
    needs_dotted_lines: hasAnyPartDots ? true : false,
    kept_part_labels: kept.map((p) => p.label),
    dropped_part_labels: dropped.map((p) => p.label),
  };
}

function isStrictlyInTopics(q, selectedTopicIds, allowPractical = false) {
  return !!resolveQuestionForTopics(q, selectedTopicIds, allowPractical);
}

function classifyQuestionDifficulty(q) {
  const qNum = parseInt(q.question_number, 10) || 1;
  const marks = parseInt(q.marks, 10) || 1;
  const isMcq = q.paper_type === "mcq" || !!q.mcq_answer;

  // Extended / AS MCQ papers
  if (isMcq) {
    if (qNum <= 13) return "easy";
    if (qNum <= 27) return "medium";
    return "hard";
  }

  // Extended / AS Structured papers (all tiered IGCSE subjects are Extended-only)
  if (marks <= 3 || qNum <= 2) return "easy";
  if (marks >= 7 || (qNum >= 8 && marks >= 5)) return "hard";
  return "medium";
}

function formatPaperListLabel(prefix, nums) {
  const sorted = Array.from(nums).filter(Boolean).sort((a, b) => Number(a) - Number(b));
  if (!sorted.length) return prefix;
  if (sorted.length === 1) return `${prefix} (Paper ${sorted[0]})`;
  if (sorted.length === 2) return `${prefix} (Papers ${sorted[0]} & ${sorted[1]})`;
  return `${prefix} (Papers ${sorted.slice(0, -1).join(", ")} & ${sorted[sorted.length - 1]})`;
}

function detectSubjectPaperGroups(subj, bank, allowPractical = false) {
  const mcqSet = new Set();
  const structSet = new Set();

  if (subj && Array.isArray(subj.papers)) {
    for (const p of subj.papers) {
      const pNum = String(p.number || "");
      const isPractPaper = pNum === "3" && ["9700", "9701", "9702"].includes(subj.code)
        || pNum === "6" && ["0610", "0620", "0625", "0654", "0607"].includes(subj.code);
      if (isPractPaper && !allowPractical) continue;
      if (p.type === "mcq") {
        mcqSet.add(pNum);
      } else {
        structSet.add(pNum);
      }
    }
  }

  for (const q of bank || []) {
    if (q.has_mark_scheme !== true) continue;
    if (!allowPractical && isPracticalQuestion(q)) continue;
    const pNum = String(q.paper_number || String(q.variant || "")[0] || "");
    if (!pNum) continue;
    if (q.paper_type === "mcq" || !!q.mcq_answer) {
      mcqSet.add(pNum);
    } else {
      structSet.add(pNum);
    }
  }

  // Ensure a paper number classified as MCQ isn't duplicated in structured
  for (const m of mcqSet) structSet.delete(m);

  const mcqPapers = Array.from(mcqSet).sort((a, b) => Number(a) - Number(b));
  const structPapers = Array.from(structSet).sort((a, b) => Number(a) - Number(b));

  return {
    mcqPapers,
    structPapers,
    mcqLabel: mcqPapers.length
      ? formatPaperListLabel("MCQ", mcqPapers)
      : "No MCQ paper for this subject",
    structLabel: structPapers.length
      ? formatPaperListLabel("Structured / Theory", structPapers)
      : "No Structured paper for this subject",
  };
}

function createExamDiversityTracker() {
  return {
    yearCounts: new Map(),
    paperCounts: new Map(),
    topicCounts: new Map(),
  };
}

function pickExamQuestions(pool, count, difficulty, tracker = null, useShuffle = false) {
  const n = Math.min(Math.max(0, parseInt(count, 10) || 0), pool.length);
  if (n <= 0) return [];

  const div = tracker || createExamDiversityTracker();
  const buckets = { easy: [], medium: [], hard: [] };
  for (const q of pool) {
    const d = classifyQuestionDifficulty(q);
    buckets[d].push(q);
  }

  // Assign deterministic or randomized tie-break scores once per call
  const tieKey = new Map();
  pool.forEach((q, i) => {
    tieKey.set(q.id, useShuffle ? Math.random() : i / Math.max(1, pool.length));
  });

  const picked = [];
  const usedIds = new Set();

  const pickBestFrom = (arr) => {
    let bestQ = null;
    let bestYrCnt = Infinity;
    let bestPaperCnt = Infinity;
    let bestTopicCnt = Infinity;
    let bestTie = Infinity;

    for (const q of arr) {
      if (usedIds.has(q.id)) continue;
      const yr = parseInt(q.year, 10) || 2024;
      const pid = String(q.paper_id || "");
      const tid = String(q.topic_id || "");
      const yrCnt = div.yearCounts.get(yr) || 0;
      const paperCnt = div.paperCounts.get(pid) || 0;
      const topicCnt = div.topicCounts.get(tid) || 0;
      const tie = tieKey.get(q.id) ?? 0;

      if (
        yrCnt < bestYrCnt ||
        (yrCnt === bestYrCnt && paperCnt < bestPaperCnt) ||
        (yrCnt === bestYrCnt && paperCnt === bestPaperCnt && topicCnt < bestTopicCnt) ||
        (yrCnt === bestYrCnt && paperCnt === bestPaperCnt && topicCnt === bestTopicCnt && tie < bestTie)
      ) {
        bestQ = q;
        bestYrCnt = yrCnt;
        bestPaperCnt = paperCnt;
        bestTopicCnt = topicCnt;
        bestTie = tie;
      }
    }
    return bestQ;
  };

  const takeFrom = (key, limit) => {
    let added = 0;
    const arr = buckets[key] || [];
    while (picked.length < n && added < limit) {
      const nextQ = pickBestFrom(arr);
      if (!nextQ) break;
      picked.push(nextQ);
      usedIds.add(nextQ.id);
      const yr = parseInt(nextQ.year, 10) || 2024;
      const pid = String(nextQ.paper_id || "");
      const tid = String(nextQ.topic_id || "");
      div.yearCounts.set(yr, (div.yearCounts.get(yr) || 0) + 1);
      div.paperCounts.set(pid, (div.paperCounts.get(pid) || 0) + 1);
      div.topicCounts.set(tid, (div.topicCounts.get(tid) || 0) + 1);
      added++;
    }
  };

  if (difficulty === "balanced") {
    const targetEasy = Math.round(n * 0.30);
    const targetHard = Math.round(n * 0.25);
    const targetMed = Math.max(0, n - targetEasy - targetHard);
    takeFrom("easy", targetEasy);
    takeFrom("medium", targetMed);
    takeFrom("hard", targetHard);
    // Graceful fallback if any bucket is smaller than target
    takeFrom("medium", n);
    takeFrom("easy", n);
    takeFrom("hard", n);
  } else if (difficulty === "easy") {
    takeFrom("easy", n);
    takeFrom("medium", n);
    takeFrom("hard", n);
  } else if (difficulty === "medium") {
    takeFrom("medium", n);
    takeFrom("easy", n);
    takeFrom("hard", n);
  } else if (difficulty === "hard") {
    takeFrom("hard", n);
    takeFrom("medium", n);
    takeFrom("easy", n);
  }

  // Order within section: easy -> medium -> hard
  const orderRank = { easy: 0, medium: 1, hard: 2 };
  picked.sort((a, b) => orderRank[classifyQuestionDifficulty(a)] - orderRank[classifyQuestionDifficulty(b)]);
  return picked;
}

function getExamSubjectObj() {
  return state.subjects.find((s) => s.code === examState.syllabusCode) || state.subjects[0] || null;
}

function getStrictEligiblePoolForExam() {
  const allowPractical = hasPracticalSelected(examState.selectedTopicIds);
  const selectedParentIds = getSelectedParentTopicIds(examState.selectedTopicIds, getExamSubjectObj());
  const is0580 = examState.syllabusCode === "0580";
  const out = [];
  for (const q of examState.bank) {
    if (is0580) {
      const qMode = q.calc_mode === "non_calculator" ? "non_calculator" : "calculator";
      if (qMode !== examState.calcMode) continue;
    }
    const resolved = resolveQuestionForTopics(q, examState.selectedTopicIds, allowPractical, selectedParentIds);
    if (resolved) out.push(resolved);
  }
  return out;
}

function syncExamCalcModeUI() {
  const row = document.getElementById("examCalcModeRow");
  if (!row) return;
  const is0580 = examState.syllabusCode === "0580";
  row.style.display = is0580 ? "flex" : "none";
  if (is0580) {
    document.querySelectorAll("#examCalcModeToggle .calc-mode-btn").forEach((b) => {
      b.classList.toggle("active", b.dataset.calc === examState.calcMode);
    });
  }
}

function renderExamSubjectDropdown(preserveCode = null) {
  const sel = document.getElementById("examSubjectSelect");
  if (!sel) return;
  const filtered = state.subjects.filter((s) => s.level === examState.level);
  if (preserveCode && filtered.some((s) => s.code === preserveCode)) {
    examState.syllabusCode = preserveCode;
  } else if (!filtered.some((s) => s.code === examState.syllabusCode)) {
    const withQs = filtered.find((s) => (state.countsBySubject[s.code] || 0) > 0);
    examState.syllabusCode = (withQs || filtered[0] || { code: "0580" }).code;
  }

  sel.innerHTML = "";
  for (const s of filtered) {
    const cnt = state.countsBySubject[s.code] || 0;
    const opt = document.createElement("option");
    opt.value = s.code;
    opt.textContent = `${s.code} — ${s.name}${cnt > 0 ? ` (${cnt} Qs)` : ""}`;
    if (s.code === examState.syllabusCode) opt.selected = true;
    sel.appendChild(opt);
  }
}

function syncExamParentCheckboxStates() {
  const box = document.getElementById("examTopicsChecklist");
  if (!box) return;
  box.querySelectorAll("input[data-exam-parent]").forEach((parentChk) => {
    const gid = parentChk.dataset.examParent;
    const children = Array.from(box.querySelectorAll(`input[data-exam-sub-parent="${gid}"]`));
    if (!children.length) return;
    const checkedCount = children.filter((c) => c.checked).length;
    parentChk.checked = checkedCount === children.length;
    parentChk.indeterminate = checkedCount > 0 && checkedCount < children.length;
  });
}

function renderExamTopicsChecklist() {
  const box = document.getElementById("examTopicsChecklist");
  if (!box) return;
  const subj = getExamSubjectObj();
  if (!subj) {
    box.innerHTML = `<div style="font-size:12px;color:#64748b;padding:12px;text-align:center;">No subject selected.</div>`;
    return;
  }

  // Per-topic exclusive question counts (single-topic verified questions) for quick visual guidance
  const perTopicCount = {};
  const perParentMovedCount = {};
  const is0580 = examState.syllabusCode === "0580";
  for (const q of examState.bank) {
    if (q.is_2027_valid === false || q.has_mark_scheme !== true) continue;
    if (is0580) {
      const qMode = q.calc_mode === "non_calculator" ? "non_calculator" : "calculator";
      if (qMode !== examState.calcMode) continue;
    }
    const ov = getTopicOverrideEntry(q.id);
    if (ov?.excludeGlobally) continue;
    if (ov?.reassignedTopic) {
      const rt = String(ov.reassignedTopic);
      perTopicCount[rt] = (perTopicCount[rt] || 0) + 1;
      perParentMovedCount[rt] = (perParentMovedCount[rt] || 0) + 1;
      continue;
    }
    const conf = q.topic_confidence !== undefined && q.topic_confidence !== null ? Number(q.topic_confidence) : 0.9;
    if (conf <= 0.43) continue;
    // Count only single-parent pure questions for accurate zero-leak guidance in Make Exam checklist
    if (Array.isArray(q.touched_topics) && q.touched_topics.length > 1) continue;
    const tid = String(q.topic_id ?? "");
    const pid = String(q.parent_topic_id ?? "");
    if (ov && Array.isArray(ov.excludeFromTopics)) {
      const exSet = new Set(ov.excludeFromTopics.map(String));
      if (exSet.has(tid) || (pid && exSet.has(pid))) continue;
    }
    perTopicCount[tid] = (perTopicCount[tid] || 0) + 1;
  }

  box.innerHTML = "";
  const frag = document.createDocumentFragment();

  if (subj.has_subtopics && Array.isArray(subj.topic_groups) && subj.topic_groups.length > 0) {
    for (const grp of subj.topic_groups) {
      const isPractGrp = isPracticalTopicId(grp.id);
      const grpEl = document.createElement("div");
      grpEl.className = "exam-topic-group";

      const pLabel = document.createElement("label");
      pLabel.className = "exam-topic-parent";
      pLabel.innerHTML = `
        <input type="checkbox" data-exam-parent="${escapeHtml(grp.id)}" />
        <span style="flex:1;">${escapeHtml(grp.name)}${isPractGrp ? `<span class="exam-topic-opt-tag">Optional</span>` : ""}</span>
      `;
      const parentChk = pLabel.querySelector("input");

      const subListEl = document.createElement("div");
      subListEl.className = "exam-topic-sublist";

      for (const st of grp.subtopics || []) {
        const sid = String(st.id);
        const sCnt = perTopicCount[sid] || 0;
        const sLabel = document.createElement("label");
        sLabel.className = "exam-topic-sub";
        sLabel.innerHTML = `
          <span class="exam-topic-sub-left">
            <input type="checkbox" data-exam-sub="${escapeHtml(sid)}" data-exam-sub-parent="${escapeHtml(grp.id)}" ${examState.selectedTopicIds.has(sid) ? "checked" : ""} />
            <span>${escapeHtml(st.name)}</span>
          </span>
          <span class="topic-count">${sCnt}</span>
        `;
        const sChk = sLabel.querySelector("input");
        sChk.onchange = () => {
          if (sChk.checked) {
            examState.selectedTopicIds.add(sid);
          } else {
            examState.selectedTopicIds.delete(sid);
          }
          syncExamParentCheckboxStates();
          refreshExamMetricsAndAvailability();
        };
        subListEl.appendChild(sLabel);
      }

      parentChk.onchange = () => {
        const checked = parentChk.checked;
        for (const st of grp.subtopics || []) {
          const sid = String(st.id);
          if (checked) {
            examState.selectedTopicIds.add(sid);
          } else {
            examState.selectedTopicIds.delete(sid);
          }
        }
        subListEl.querySelectorAll("input[data-exam-sub]").forEach((c) => {
          c.checked = checked;
        });
        parentChk.indeterminate = false;
        refreshExamMetricsAndAvailability();
      };

      grpEl.appendChild(pLabel);
      grpEl.appendChild(subListEl);
      frag.appendChild(grpEl);
    }
  } else {
    const grpEl = document.createElement("div");
    grpEl.className = "exam-topic-group";
    const subListEl = document.createElement("div");
    subListEl.className = "exam-topic-sublist";
    subListEl.style.paddingLeft = "8px";

    for (const t of subj.topics || []) {
      const tid = String(t.id);
      const tCnt = perTopicCount[tid] || 0;
      const isPract = isPracticalTopicId(tid);
      const sLabel = document.createElement("label");
      sLabel.className = "exam-topic-sub";
      sLabel.innerHTML = `
        <span class="exam-topic-sub-left">
          <input type="checkbox" data-exam-sub="${escapeHtml(tid)}" ${examState.selectedTopicIds.has(tid) ? "checked" : ""} />
          <span>${escapeHtml(t.name)}${isPract ? `<span class="exam-topic-opt-tag">Optional</span>` : ""}</span>
        </span>
        <span class="topic-count">${tCnt}</span>
      `;
      const sChk = sLabel.querySelector("input");
      sChk.onchange = () => {
        if (sChk.checked) {
          examState.selectedTopicIds.add(tid);
        } else {
          examState.selectedTopicIds.delete(tid);
        }
        refreshExamMetricsAndAvailability();
      };
      subListEl.appendChild(sLabel);
    }
    grpEl.appendChild(subListEl);
    frag.appendChild(grpEl);
  }

  box.appendChild(frag);
  syncExamParentCheckboxStates();
}

function selectAllExamTopics(includePractical = false) {
  const subj = getExamSubjectObj();
  examState.selectedTopicIds.clear();
  if (!subj) return;
  if (subj.has_subtopics && Array.isArray(subj.topic_groups)) {
    for (const grp of subj.topic_groups) {
      if (!includePractical && isPracticalTopicId(grp.id)) continue;
      for (const st of grp.subtopics || []) {
        if (!includePractical && isPracticalTopicId(st.id)) continue;
        examState.selectedTopicIds.add(String(st.id));
      }
    }
  } else {
    for (const t of subj.topics || []) {
      if (!includePractical && isPracticalTopicId(t.id)) continue;
      examState.selectedTopicIds.add(String(t.id));
    }
  }
  const box = document.getElementById("examTopicsChecklist");
  if (box) {
    box.querySelectorAll("input[data-exam-sub]").forEach((c) => {
      c.checked = examState.selectedTopicIds.has(c.dataset.examSub);
    });
    syncExamParentCheckboxStates();
  }
  refreshExamMetricsAndAvailability();
}

function refreshExamMetricsAndAvailability() {
  const subj = getExamSubjectObj();
  const allowPractical = hasPracticalSelected(examState.selectedTopicIds);
  const paperInfo = detectSubjectPaperGroups(subj, examState.bank, allowPractical);
  examState.paperInfo = paperInfo;

  const eligible = getStrictEligiblePoolForExam();
  const mcqPool = eligible.filter((q) => q.paper_type === "mcq" || !!q.mcq_answer);
  const structPool = eligible.filter((q) => !(q.paper_type === "mcq" || !!q.mcq_answer));

  const diffCounts = { easy: 0, medium: 0, hard: 0 };
  for (const q of eligible) {
    diffCounts[classifyQuestionDifficulty(q)]++;
  }

  document.getElementById("examStrictCountBadge").textContent = `${eligible.length} strict Q${eligible.length !== 1 ? "s" : ""}`;
  document.getElementById("examDiffBreakdown").textContent =
    `Available in checked topics — Easy: ${diffCounts.easy} • Medium: ${diffCounts.medium} • Hard: ${diffCounts.hard}`;
  document.getElementById("examAvailSummary").textContent =
    `Available: ${mcqPool.length} MCQ${mcqPool.length !== 1 ? "s" : ""} | ${structPool.length} Structured`;

  const hasMcqPapers = paperInfo.mcqPapers.length > 0;
  const hasStructPapers = paperInfo.structPapers.length > 0;

  const mcqCard = document.getElementById("examMcqSection");
  const mcqLabel = document.getElementById("examMcqLabel");
  const mcqInp = document.getElementById("examMcqCount");
  const mcqHint = document.getElementById("examMcqHint");
  mcqLabel.textContent = paperInfo.mcqLabel;
  mcqCard.classList.toggle("disabled", !hasMcqPapers);
  mcqInp.disabled = !hasMcqPapers;
  if (!hasMcqPapers) {
    mcqInp.value = 0;
    mcqHint.textContent = "No MCQ paper for this subject";
  } else {
    mcqInp.max = Math.max(0, mcqPool.length);
    const curMcq = parseInt(mcqInp.value, 10);
    if (!Number.isFinite(curMcq) || curMcq < 0) mcqInp.value = 0;
    else if (curMcq > mcqPool.length) mcqInp.value = mcqPool.length;
    mcqHint.textContent = `Available: ${mcqPool.length}`;
  }

  const structCard = document.getElementById("examStructSection");
  const structLabel = document.getElementById("examStructLabel");
  const structInp = document.getElementById("examStructCount");
  const structHint = document.getElementById("examStructHint");
  structLabel.textContent = paperInfo.structLabel;
  structCard.classList.toggle("disabled", !hasStructPapers);
  structInp.disabled = !hasStructPapers;
  if (!hasStructPapers) {
    structInp.value = 0;
    structHint.textContent = "No Structured paper for this subject";
  } else {
    structInp.max = Math.max(0, structPool.length);
    const curStr = parseInt(structInp.value, 10);
    if (!Number.isFinite(curStr) || curStr < 0) structInp.value = 0;
    else if (curStr > structPool.length) structInp.value = structPool.length;
    structHint.textContent = `Available: ${structPool.length}`;
  }

  const reqMcq = hasMcqPapers ? Math.min(mcqPool.length, Math.max(0, parseInt(mcqInp.value, 10) || 0)) : 0;
  const reqStruct = hasStructPapers ? Math.min(structPool.length, Math.max(0, parseInt(structInp.value, 10) || 0)) : 0;

  const previewTracker = createExamDiversityTracker();
  const previewMcqs = pickExamQuestions(mcqPool, reqMcq, examState.difficulty, previewTracker, false);
  const previewStructs = pickExamQuestions(structPool, reqStruct, examState.difficulty, previewTracker, false);
  const combined = previewMcqs.concat(previewStructs);

  const totalQs = combined.length;
  const totalMarks = combined.reduce((acc, q) => acc + (parseInt(q.marks, 10) || 1), 0);
  const autoMins = totalQs ? Math.max(15, Math.round((totalMarks * 1.25) / 5) * 5) : 0;
  const customMins = parseInt(document.getElementById("examDurationMins").value, 10);
  const effMins = Number.isFinite(customMins) && customMins >= 15 ? customMins : autoMins;

  document.getElementById("examMetricQs").textContent = totalQs;
  document.getElementById("examMetricMarks").textContent = totalMarks;
  document.getElementById("examMetricTime").textContent =
    effMins > 0 ? CIEPdfEngine.formatExamDuration(effMins) : "0 min";
}

async function loadExamSubjectBank(code, resetTopics = true) {
  examState.isLoading = true;
  const box = document.getElementById("examTopicsChecklist");
  const toast = document.getElementById("examStatusToast");
  if (toast) toast.classList.remove("show");
  const resultBox = document.getElementById("examResultBox");
  if (resultBox) resultBox.classList.remove("show");
  if (box) {
    box.innerHTML = `<div style="font-size:12px;color:#64748b;padding:18px;text-align:center;">Loading 2020–2026 question bank for ${escapeHtml(code)}...</div>`;
  }

  const bank = await ensureSubjectBankLoaded(code);
  examState.bank = bank;
  examState.isLoading = false;

  const subj = getExamSubjectObj();
  if (subj) {
    document.getElementById("examTitle").value = `${subj.name} — Custom Practice Examination`;
  }
  syncExamCalcModeUI();

  if (resetTopics) {
    examState.selectedTopicIds.clear();
    selectAllExamTopics(false);
  }
  renderExamTopicsChecklist();

  // Set sensible default counts for newly loaded subject
  const paperInfo = detectSubjectPaperGroups(subj, bank, false);
  const mcqInp = document.getElementById("examMcqCount");
  const structInp = document.getElementById("examStructCount");
  mcqInp.value = paperInfo.mcqPapers.length ? 10 : 0;
  structInp.value = paperInfo.structPapers.length ? (paperInfo.mcqPapers.length ? 4 : 6) : 0;

  refreshExamMetricsAndAvailability();
}

async function openMakeExamModal() {
  examState.level = state.activeLevel;
  examState.syllabusCode = state.activeSyllabus;
  if (state.activeSyllabus === "0580") {
    examState.calcMode = state.calcMode;
  }

  document.querySelectorAll("#examLevelToggle .seg-btn").forEach((b) => {
    b.classList.toggle("active", b.dataset.level === examState.level);
  });
  renderExamSubjectDropdown(state.activeSyllabus);
  syncExamCalcModeUI();
  openModal("modalMakeExam");
  await loadExamSubjectBank(examState.syllabusCode, true);
}

async function generateCustomExam() {
  const toast = document.getElementById("examStatusToast");
  const resultBox = document.getElementById("examResultBox");
  const btn = document.getElementById("btnGenerateExam");
  toast.classList.remove("show");
  resultBox.classList.remove("show");

  if (examState.isLoading) return;
  if (examState.selectedTopicIds.size === 0) {
    toast.textContent = "Please check at least one 2027 topic or subtopic.";
    toast.classList.add("show");
    return;
  }

  const eligible = getStrictEligiblePoolForExam();
  const mcqPool = eligible.filter((q) => q.paper_type === "mcq" || !!q.mcq_answer);
  const structPool = eligible.filter((q) => !(q.paper_type === "mcq" || !!q.mcq_answer));

  const reqMcq = Math.max(0, parseInt(document.getElementById("examMcqCount").value, 10) || 0);
  const reqStruct = Math.max(0, parseInt(document.getElementById("examStructCount").value, 10) || 0);

  const examTracker = createExamDiversityTracker();
  const pickedMcqs = pickExamQuestions(mcqPool, reqMcq, examState.difficulty, examTracker, true);
  const pickedStructs = pickExamQuestions(structPool, reqStruct, examState.difficulty, examTracker, true);
  // Always order MCQs first (Section A) then Structured/Theory (Section B)
  const selectedQuestions = pickedMcqs.concat(pickedStructs);

  if (!selectedQuestions.length) {
    toast.textContent = "No strictly-exclusive questions available for the selected topics and counts.";
    toast.classList.add("show");
    return;
  }

  const subj = getExamSubjectObj();
  const totalMarks = selectedQuestions.reduce((acc, q) => acc + (parseInt(q.marks, 10) || 1), 0);
  const autoMins = Math.max(15, Math.round((totalMarks * 1.25) / 5) * 5);
  const customMins = parseInt(document.getElementById("examDurationMins").value, 10);
  const durationMins = Number.isFinite(customMins) && customMins >= 15 ? customMins : autoMins;
  const isTutor = examState.layoutMode === "tutor_branded";

  const config = {
    layout_mode: examState.layoutMode,
    include_cover: !isTutor,
    renumber_questions: true,
    show_topic_tag: isTutor,
    show_source_on_qp: false,
    title: document.getElementById("examTitle").value.trim() || `${subj ? subj.name : ""} Practice Examination`,
    syllabus_code: subj ? subj.code : examState.syllabusCode,
    subject_name: subj ? subj.name : examState.syllabusCode,
    level: subj ? subj.level : examState.level,
    calc_mode: (subj ? subj.code : examState.syllabusCode) === "0580" ? examState.calcMode : null,
    session_label: "2027 Syllabus Series",
    duration_minutes: durationMins,
    tutor_brand: document.getElementById("cfgTutorBrand")?.value.trim() || "Cambridge IGCSE & AS Academic Mentorship",
    tutor_name: document.getElementById("cfgTutorName")?.value.trim() || "Ibraheem Qasem",
    tutor_contact: document.getElementById("cfgTutorContact")?.value.trim() || "+965 6672 1260",
    student_name: document.getElementById("cfgStudentName")?.value.trim() || "",
    formula_sheet: subj && subj.formula_sheet ? subj.formula_sheet : null,
  };

  btn.disabled = true;
  btn.textContent = "⏳ Building Exam PDF...";

  try {
    const res = await CIEPdfEngine.compileQuestionPaperAndMarkScheme(
      selectedQuestions,
      config,
      (msg) => {
        btn.textContent = `⏳ ${msg}`;
      }
    );

    for (const oldUrl of examState.lastBlobUrls) {
      try { URL.revokeObjectURL(oldUrl); } catch (_) {}
    }
    const qpBlob = new Blob([res.qpBytes], { type: "application/pdf" });
    const msBlob = new Blob([res.msBytes], { type: "application/pdf" });
    const qpUrl = URL.createObjectURL(qpBlob);
    const msUrl = URL.createObjectURL(msBlob);
    examState.lastBlobUrls = [qpUrl, msUrl];

    let fsUrl = null;
    if (res.formulaSheetBytes && res.formulaSheetMeta) {
      const fsBlob = new Blob([res.formulaSheetBytes], { type: "application/pdf" });
      fsUrl = URL.createObjectURL(fsBlob);
      examState.lastBlobUrls.push(fsUrl);
    }

    const fsSummary = res.formulaPages > 0 ? ` • FS: ${res.formulaPages}p (appended at end)` : "";
    const summary = `✓ Ready! ${res.questionCount} Qs (${res.totalMarks} marks, ${CIEPdfEngine.formatExamDuration(durationMins)}) • QP: ${res.qpPages}p | MS: ${res.msPages}p${fsSummary}`;

    // Update modal result box (open in new tab, NO auto-download)
    const examLinkQP = document.getElementById("examLinkQP");
    const examLinkMS = document.getElementById("examLinkMS");
    const examLinkFS = document.getElementById("examLinkFormulaSheet");
    examLinkQP.removeAttribute("download");
    examLinkMS.removeAttribute("download");
    examLinkQP.href = qpUrl;
    examLinkMS.href = msUrl;
    if (examLinkFS) {
      if (fsUrl) {
        examLinkFS.removeAttribute("download");
        examLinkFS.href = fsUrl;
        examLinkFS.textContent = res.formulaSheetMeta.button_label || "📐 Open Formula Sheet";
        examLinkFS.style.display = "inline-flex";
      } else {
        examLinkFS.href = "#";
        examLinkFS.style.display = "none";
      }
    }
    document.getElementById("examResultSummary").textContent = summary;
    examState.lastCompiledQuestions = selectedQuestions;
    renderExamAuditChecklist();
    resultBox.classList.add("show");

    // Also update right-hand export result box so links remain accessible after closing modal
    const linkQP = document.getElementById("linkDownloadQP");
    const linkMS = document.getElementById("linkDownloadMS");
    const linkFS = document.getElementById("linkOpenFormulaSheet");
    if (linkQP && linkMS) {
      linkQP.removeAttribute("download");
      linkMS.removeAttribute("download");
      linkQP.href = qpUrl;
      linkMS.href = msUrl;
      if (linkFS) {
        if (fsUrl) {
          linkFS.removeAttribute("download");
          linkFS.href = fsUrl;
          linkFS.textContent = res.formulaSheetMeta.button_label || "📐 Open Formula Sheet";
          linkFS.style.display = "inline-flex";
        } else {
          linkFS.href = "#";
          linkFS.style.display = "none";
        }
      }
      document.getElementById("exportSummaryText").textContent = summary;
      document.getElementById("exportDownloadsNote").textContent =
        "PDFs open directly in a new browser tab without auto-downloading. Use the buttons above to open either PDF anytime.";
      document.getElementById("exportResult").classList.add("show");
    }

    window.open(qpUrl, "_blank", "noopener");
  } catch (err) {
    toast.textContent = "Error building exam PDF: " + err.message;
    toast.classList.add("show");
  } finally {
    btn.disabled = false;
    btn.textContent = "📝 Generate Exam PDF";
  }
}

function renderExamAuditChecklist() {
  const box = document.getElementById("examAuditBox");
  const listEl = document.getElementById("examAuditList");
  const actionsEl = document.getElementById("examAuditActions");
  const countSpan = document.getElementById("examFlaggedInRunCount");
  if (!box || !listEl) return;

  const qs = examState.lastCompiledQuestions || [];
  if (!qs.length) {
    box.style.display = "none";
    return;
  }
  box.style.display = "block";
  listEl.innerHTML = "";

  const examSubj = getExamSubjectObj();
  const parentTopics = getSubjectParentTopics(examSubj);
  const selectedTopics = Array.from(examState.selectedTopicIds || []);
  const selectedParents = getSelectedParentTopicIds(examState.selectedTopicIds, examSubj);
  const excludeTopicsForThisRun = Array.from(new Set(selectedTopics));

  const updateRunFlagCounter = () => {
    const nowFlagged = qs.filter((item) => {
      const iov = getTopicOverrideEntry(item.id);
      return !!(iov && (iov.reassignedTopic || isQuestionExcludedByOverride(item, examState.selectedTopicIds, selectedParents)));
    }).length;
    if (countSpan) countSpan.textContent = String(nowFlagged);
    if (actionsEl) actionsEl.style.display = nowFlagged > 0 ? "block" : "none";
  };

  let flaggedInRun = 0;
  const frag = document.createDocumentFragment();
  qs.forEach((q, idx) => {
    const ov = getTopicOverrideEntry(q.id);
    const isMoved = !!(ov && ov.reassignedTopic);
    const isFlagged = isMoved || isQuestionExcludedByOverride(q, examState.selectedTopicIds, selectedParents);
    if (isFlagged) flaggedInRun++;

    const movedLabel = isMoved
      ? String(ov.reassignedTopicLabel || getTopicLabelById(examSubj, ov.reassignedTopic) || ov.reassignedTopic)
      : "";

    const row = document.createElement("div");
    row.className = `exam-audit-row ${isMoved ? "is-moved" : isFlagged ? "is-flagged" : ""}`;
    const pLabel = formatQuestionPaperLabel(q);
    const tLabel = q.topic_name || q.topic_id || "";
    const optsHtml = [
      `<option value="" ${!isMoved ? "selected" : ""}>Exclude from selected topics only (no move)</option>`,
      ...parentTopics.map(
        (t) =>
          `<option value="${escapeHtml(t.id)}" ${isMoved && String(ov.reassignedTopic) === t.id ? "selected" : ""}>${escapeHtml(t.name)}</option>`
      ),
    ].join("");

    row.innerHTML = `
      <div class="exam-audit-row-top">
        <div class="exam-audit-meta">
          <span class="exam-audit-title">Q${idx + 1} &bull; ${escapeHtml(pLabel)}</span>
          <span class="exam-audit-topic">${escapeHtml(tLabel)} [${q.marks || 1}m]</span>
          <span class="exam-audit-status-badge ${isMoved ? "moved" : "excluded"}" data-audit-status style="display:${isFlagged ? "inline-block" : "none"};">${
            isMoved ? `→ Moved to ${escapeHtml(movedLabel)}` : "Excluded from selected topics"
          }</span>
        </div>
        <label class="exam-audit-check">
          <input type="checkbox" ${isFlagged ? "checked" : ""} />
          <span>Off-topic</span>
        </label>
      </div>
      <div class="exam-audit-move-row" data-audit-move-row style="display:${isFlagged ? "flex" : "none"};">
        <select class="exam-audit-select" data-audit-select>${optsHtml}</select>
      </div>
    `;

    const chk = row.querySelector("input[type='checkbox']");
    const moveRow = row.querySelector("[data-audit-move-row]");
    const sel = row.querySelector("[data-audit-select]");
    const statusBadge = row.querySelector("[data-audit-status]");

    const syncRowBadge = () => {
      const curOv = getTopicOverrideEntry(q.id);
      if (curOv && curOv.reassignedTopic) {
        const lbl = String(curOv.reassignedTopicLabel || getTopicLabelById(examSubj, curOv.reassignedTopic) || curOv.reassignedTopic);
        row.classList.remove("is-flagged");
        row.classList.add("is-moved");
        statusBadge.className = "exam-audit-status-badge moved";
        statusBadge.textContent = `→ Moved to ${lbl}`;
        statusBadge.style.display = "inline-block";
      } else if (curOv) {
        row.classList.remove("is-moved");
        row.classList.add("is-flagged");
        statusBadge.className = "exam-audit-status-badge excluded";
        statusBadge.textContent = "Excluded from selected topics";
        statusBadge.style.display = "inline-block";
      } else {
        row.classList.remove("is-flagged", "is-moved");
        statusBadge.style.display = "none";
      }
    };

    chk.onchange = () => {
      if (chk.checked) {
        excludeQuestionFromTopics(q, excludeTopicsForThisRun);
        moveRow.style.display = "flex";
        sel.value = "";
      } else {
        unflagQuestion(q.id);
        moveRow.style.display = "none";
        sel.value = "";
      }
      syncRowBadge();
      renderExamTopicsChecklist();
      refreshExamMetricsAndAvailability();
      updateRunFlagCounter();
    };

    sel.onchange = () => {
      const val = sel.value;
      if (!val) {
        clearQuestionReassignment(q.id, excludeTopicsForThisRun);
        excludeQuestionFromTopics(q, excludeTopicsForThisRun);
      } else {
        const picked = parentTopics.find((t) => t.id === val);
        reassignQuestionToTopic(q, val, picked ? picked.name : val, excludeTopicsForThisRun);
      }
      syncRowBadge();
      renderExamTopicsChecklist();
      refreshExamMetricsAndAvailability();
      updateRunFlagCounter();
    };

    frag.appendChild(row);
  });

  listEl.appendChild(frag);
  if (countSpan) countSpan.textContent = String(flaggedInRun);
  if (actionsEl) actionsEl.style.display = flaggedInRun > 0 ? "block" : "none";
}

function initMakeExamModal() {
  const toggleAuditBtn = document.getElementById("btnToggleExamAudit");
  if (toggleAuditBtn) {
    toggleAuditBtn.onclick = () => {
      const listEl = document.getElementById("examAuditList");
      if (!listEl) return;
      const hidden = listEl.style.display === "none";
      listEl.style.display = hidden ? "block" : "none";
      toggleAuditBtn.textContent = hidden ? "Hide" : "Show";
    };
  }
  const regenBtn = document.getElementById("btnRegenerateWithoutFlagged");
  if (regenBtn) {
    regenBtn.onclick = () => generateCustomExam();
  }
  document.querySelectorAll("#examLevelToggle .seg-btn").forEach((btn) => {
    btn.onclick = async () => {
      document.querySelectorAll("#examLevelToggle .seg-btn").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      examState.level = btn.dataset.level;
      renderExamSubjectDropdown(null);
      await loadExamSubjectBank(examState.syllabusCode, true);
    };
  });

  document.getElementById("examSubjectSelect").onchange = async (e) => {
    examState.syllabusCode = e.target.value;
    await loadExamSubjectBank(examState.syllabusCode, true);
  };

  document.getElementById("btnExamSelectAllTopics").onclick = () => selectAllExamTopics(false);
  document.getElementById("btnExamClearTopics").onclick = () => {
    examState.selectedTopicIds.clear();
    const box = document.getElementById("examTopicsChecklist");
    if (box) {
      box.querySelectorAll("input[type='checkbox']").forEach((c) => {
        c.checked = false;
        c.indeterminate = false;
      });
    }
    refreshExamMetricsAndAvailability();
  };

  document.getElementById("examDifficultySelect").onchange = (e) => {
    examState.difficulty = e.target.value;
    refreshExamMetricsAndAvailability();
  };

  document.getElementById("examMcqCount").oninput = refreshExamMetricsAndAvailability;
  document.getElementById("examStructCount").oninput = refreshExamMetricsAndAvailability;
  document.getElementById("examDurationMins").oninput = refreshExamMetricsAndAvailability;

  document.querySelectorAll("#examLayoutToggle .layout-opt").forEach((btn) => {
    btn.onclick = () => {
      document.querySelectorAll("#examLayoutToggle .layout-opt").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      examState.layoutMode = btn.dataset.layout;
    };
  });

  document.querySelectorAll("#examCalcModeToggle .calc-mode-btn").forEach((btn) => {
    btn.onclick = () => {
      examState.calcMode = btn.dataset.calc;
      syncExamCalcModeUI();
      renderExamTopicsChecklist();
      refreshExamMetricsAndAvailability();
    };
  });

  document.getElementById("btnGenerateExam").onclick = generateCustomExam;
}
