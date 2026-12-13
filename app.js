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
  activeLevel: "IGCSE",
  activeSyllabus: "0580",
  activeTopic: "ALL",
  activeTopicMode: "ALL", // "ALL" | "parent" | "subtopic" | "flat"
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
  for (const q of state.questions) {
    const tids = Array.isArray(q.matched_topic_ids) && q.matched_topic_ids.length ? q.matched_topic_ids : [q.topic_id];
    for (const tid of tids) {
      subCounts[tid] = (subCounts[tid] || 0) + 1;
    }
    const pids =
      Array.isArray(q.matched_parent_ids) && q.matched_parent_ids.length
        ? q.matched_parent_ids
        : q.parent_topic_id
        ? [q.parent_topic_id]
        : [];
    for (const pid of pids) {
      parentCounts[pid] = (parentCounts[pid] || 0) + 1;
    }
  }

  const allBtn = document.createElement("button");
  allBtn.type = "button";
  allBtn.className = `topic-item ${state.activeTopic === "ALL" ? "active" : ""}`;
  allBtn.style.marginBottom = "6px";
  allBtn.innerHTML = `<span>All 2027 Syllabus Topics</span><span class="topic-count">${state.questions.length}</span>`;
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

function getVisibleQuestions() {
  if (state.activeTopic === "ALL") return state.questions;
  if (state.activeTopicMode === "parent") {
    const subj = getActiveSubjectObj();
    const grp = subj?.topic_groups?.find((g) => g.id === state.activeTopic);
    const subIds = new Set((grp?.subtopics || []).map((st) => st.id));
    return state.questions.filter((q) => {
      if (q.parent_topic_id === state.activeTopic) return true;
      if (Array.isArray(q.matched_parent_ids) && q.matched_parent_ids.includes(state.activeTopic)) return true;
      if (subIds.has(q.topic_id)) return true;
      return Array.isArray(q.matched_topic_ids) && q.matched_topic_ids.some((id) => subIds.has(id));
    });
  }
  return state.questions.filter(
    (q) => q.topic_id === state.activeTopic || (Array.isArray(q.matched_topic_ids) && q.matched_topic_ids.includes(state.activeTopic))
  );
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

  const msBadge = q.mcq_answer
    ? `<span class="badge badge-ms">✓ Official Key: ${escapeHtml(q.mcq_answer)}</span>`
    : `<span class="badge badge-ms">✓ Official Mark Scheme Paired</span>`;

  const deprecatedBadge = !q.is_2027_valid
    ? `<span class="badge badge-warn" title="${escapeHtml(q.deprecated_reason)}">⚠ Legacy Pre-2027 Topic</span>`
    : "";

  const drawerId = `ms_drawer_${q.id}`;
  const topicBadgesHtml = q.parent_topic_name
    ? `<span class="badge badge-parent-topic">${escapeHtml(q.parent_topic_name)}</span><span class="badge badge-topic">${escapeHtml(q.topic_name)}</span>`
    : `<span class="badge badge-topic">${escapeHtml(q.topic_name)}</span>`;

  const aspectStyle =
    q.preview_width && q.preview_height
      ? `style="aspect-ratio:${q.preview_width}/${q.preview_height};width:100%;max-width:${Math.min(920, Math.round(q.preview_width * 0.72))}px;"`
      : "";

  card.innerHTML = `
    <div class="q-card-header">
      <div class="q-badges">
        <span class="badge badge-navy">${escapeHtml(q.syllabus_code)}/${escapeHtml(q.variant)} &bull; ${escapeHtml(q.session_name)} ${q.year} &bull; Q${q.question_number}</span>
        ${topicBadgesHtml}
        <span class="badge badge-marks">${q.marks} mark${q.marks !== 1 ? "s" : ""}</span>
        ${msBadge}
        ${deprecatedBadge}
      </div>
      <div class="q-actions">
        <button type="button" class="btn btn-outline btn-sm" data-ms-toggle="${drawerId}">👁 Mark Scheme</button>
        <button type="button" class="btn btn-outline btn-sm" data-crop-qid="${escapeHtml(q.id)}">✂ Crop / Topic</button>
        <button type="button" class="btn ${selected ? "btn-emerald" : "btn-primary"} btn-sm" data-cart-qid="${escapeHtml(q.id)}">
          ${selected ? "✓ Added to Paper" : "+ Add to Paper"}
        </button>
      </div>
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

  document.getElementById("feedStats").innerHTML =
    `Showing <strong>${visible.length}</strong> authentic 2020–2026 CIE question${visible.length !== 1 ? "s" : ""} for <strong>${escapeHtml(subj ? `${subj.code} ${subj.name}` : state.activeSyllabus)}</strong>`;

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

function triggerBrowserDownload(blobUrl, filename) {
  const a = document.createElement("a");
  a.href = blobUrl;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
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
    await loadQuestions();
  };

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
    let added = 0;
    for (const q of visible) {
      if (!isInCart(q.id)) {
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
    let runningMarks = state.cart.reduce((a, q) => a + (q.marks || 1), 0);
    const target = runningMarks + 40;
    for (const q of visible) {
      if (isInCart(q.id)) continue;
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

  document.getElementById("btnOpenUpload").onclick = () => {
    document.getElementById("upFallbackCode").value = state.activeSyllabus;
    document.getElementById("uploadStatus").classList.remove("show");
    openModal("modalUpload");
  };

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
      auto_download: document.getElementById("cfgCopyDownloads").checked,
      title: titleVal,
      syllabus_code: subj ? subj.code : primaryQ.syllabus_code,
      subject_name: subj ? subj.name : primaryQ.subject_name,
      level: subj ? subj.level : primaryQ.level,
      session_label: document.getElementById("cfgSessionLabel").value.trim() || "2027 Syllabus Series",
      duration_minutes: Number.isFinite(durVal) && durVal > 0 ? durVal : null,
      tutor_brand: document.getElementById("cfgTutorBrand").value.trim(),
      tutor_name: document.getElementById("cfgTutorName").value.trim(),
      tutor_contact: document.getElementById("cfgTutorContact").value.trim(),
      student_name: document.getElementById("cfgStudentName").value.trim(),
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

      const safeSlug = `${config.syllabus_code}_${titleVal}`
        .replace(/[^A-Za-z0-9]+/g, "_")
        .replace(/^_|_$/g, "")
        .slice(0, 64);
      const qpFilename = `${safeSlug}_Question_Paper.pdf`;
      const msFilename = `${safeSlug}_Mark_Scheme.pdf`;

      const linkQP = document.getElementById("linkDownloadQP");
      const linkMS = document.getElementById("linkDownloadMS");
      linkQP.href = qpUrl;
      linkQP.download = qpFilename;
      linkMS.href = msUrl;
      linkMS.download = msFilename;

      document.getElementById("exportSummaryText").textContent =
        `✓ Ready! ${res.questionCount} Qs (${res.totalMarks} marks) • QP: ${res.qpPages}p | MS: ${res.msPages}p`;

      if (config.auto_download) {
        triggerBrowserDownload(qpUrl, qpFilename);
        setTimeout(() => triggerBrowserDownload(msUrl, msFilename), 350);
        document.getElementById("exportDownloadsNote").textContent =
          `Downloaded ${qpFilename} & ${msFilename} to your browser Downloads!`;
      } else {
        document.getElementById("exportDownloadsNote").textContent =
          "Click the buttons above to open or save your compiled PDFs.";
      }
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
});
