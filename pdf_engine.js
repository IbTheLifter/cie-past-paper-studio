/* ============================================================================
 * CIE Past Paper Studio — Serverless Browser-Native Vector PDF Engine
 * - On-demand CORS CDN fetching & LRU caching of official upright CIE PDFs
 * - Crisp 2x Retina slice preview rendering via Mozilla PDF.js (with page bitmap LRU)
 * - Lossless 100% Vector Question Paper + Official Mark Scheme PDF Compilation via pdf-lib
 * - Offline Local CIE PDF Upload & Client-Side Extraction
 * ============================================================================ */

const CIEPdfEngine = (() => {
  const PDF_BYTES_CACHE = new Map();     // key -> Uint8Array
  const PDF_BYTES_MAX = 80;
  const INFLIGHT_FETCHES = new Map();    // url -> Promise<Uint8Array>
  const LOCAL_UPLOADED_PDFS = new Map(); // filename -> Uint8Array

  const PDFLIB_DOC_CACHE = new Map();    // key -> PDFLib.PDFDocument
  const PDFLIB_DOC_MAX = 28;

  const PDFJS_DOC_CACHE = new Map();     // key -> PDFDocumentProxy
  const PDFJS_DOC_MAX = 18;

  const PAGE_CANVAS_CACHE = new Map();   // `${key}::${pageIdx}::${scale}` -> HTMLCanvasElement
  const PAGE_CANVAS_MAX = 24;

  const SLICE_BLOB_CACHE = new Map();    // cacheKey -> blobUrl
  const FORMULA_SHEET_CACHE = new Map(); // file -> Uint8Array

  const PDF_CACHE_NAME = "cie-pdf-cache-v1";
  const FETCH_CONCURRENCY = 8;
  const FETCH_MAX_RETRIES = 2;

  async function readFromBrowserCache(cacheKey) {
    try {
      if (typeof caches === "undefined" || !caches || !caches.open) return null;
      const cache = await caches.open(PDF_CACHE_NAME);
      const match = await cache.match(cacheKey);
      if (!match) return null;
      const buf = await match.arrayBuffer();
      if (!buf || buf.byteLength === 0) return null;
      return new Uint8Array(buf);
    } catch (_) {
      return null;
    }
  }

  async function writeToBrowserCache(cacheKey, bytes) {
    try {
      if (typeof caches === "undefined" || !caches || !caches.open) return;
      if (!bytes || bytes.byteLength === 0) return;
      const cache = await caches.open(PDF_CACHE_NAME);
      const resp = new Response(bytes.slice(0), {
        status: 200,
        headers: { "Content-Type": "application/pdf" },
      });
      await cache.put(cacheKey, resp);
    } catch (_) {
      // Gracefully ignore quota/private-mode errors
    }
  }

  async function fetchWithRetry(url, initOpts, label, maxRetries = FETCH_MAX_RETRIES) {
    let lastErr = null;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        const res = await fetch(url, initOpts);
        if (!res.ok) {
          // Retry only transient 5xx or 429 responses
          if (attempt < maxRetries && (res.status >= 500 || res.status === 429)) {
            await new Promise((r) => setTimeout(r, 250 * (attempt + 1)));
            continue;
          }
          throw new Error(`HTTP ${res.status} fetching ${label}`);
        }
        const buf = await res.arrayBuffer();
        return new Uint8Array(buf);
      } catch (err) {
        lastErr = err;
        if (attempt < maxRetries && !/HTTP 4\d\d/.test(String(err.message || ""))) {
          await new Promise((r) => setTimeout(r, 250 * (attempt + 1)));
          continue;
        }
        throw err;
      }
    }
    throw lastErr || new Error(`Failed fetching ${label}`);
  }

  async function runWithConcurrency(items, concurrency, workerFn) {
    const results = new Array(items.length);
    let nextIdx = 0;
    const workerCount = Math.max(1, Math.min(concurrency, items.length));
    const workers = [];
    for (let w = 0; w < workerCount; w++) {
      workers.push(
        (async () => {
          while (true) {
            const idx = nextIdx++;
            if (idx >= items.length) break;
            results[idx] = await workerFn(items[idx], idx);
          }
        })()
      );
    }
    await Promise.all(workers);
    return results;
  }

  async function fetchFormulaSheetBytes(formulaSheetMeta) {
    if (!formulaSheetMeta || !formulaSheetMeta.file) return null;
    const relPath = String(formulaSheetMeta.file).replace(/^\.?\//, "");
    if (FORMULA_SHEET_CACHE.has(relPath)) {
      return FORMULA_SHEET_CACHE.get(relPath);
    }
    const cacheUrl = new URL(`./${relPath}`, window.location.href).href;
    const cached = await readFromBrowserCache(cacheUrl);
    if (cached) {
      FORMULA_SHEET_CACHE.set(relPath, cached);
      return cached;
    }
    const bytes = await fetchWithRetry(`./${relPath}`, undefined, `formula sheet ${relPath}`);
    FORMULA_SHEET_CACHE.set(relPath, bytes);
    writeToBrowserCache(cacheUrl, bytes);
    return bytes;
  }

  let cdnTemplate = "https://raw.githubusercontent.com/IbTheLifter/cie-pdfs-{shard}/main/{file}";

  function setCdnTemplate(tpl) {
    if (tpl) cdnTemplate = tpl;
  }

  function registerLocalPdfBytes(filename, uint8) {
    LOCAL_UPLOADED_PDFS.set(filename, uint8);
    PDF_BYTES_CACHE.set(`local::${filename}`, uint8);
  }

  function resolvePdfUrl(filename, shard) {
    if (!filename) return null;
    if (LOCAL_UPLOADED_PDFS.has(filename)) return `local::${filename}`;
    const sh = shard || 1;
    return cdnTemplate
      .replace("{shard}", String(sh))
      .replace("{file}", encodeURIComponent(filename));
  }

  function touchLru(map, key, val, maxEntries, onEvict) {
    if (map.has(key)) map.delete(key);
    map.set(key, val);
    while (map.size > maxEntries) {
      const oldestKey = map.keys().next().value;
      const oldVal = map.get(oldestKey);
      map.delete(oldestKey);
      if (onEvict) {
        try { onEvict(oldVal, oldestKey); } catch (_) {}
      }
    }
  }

  async function fetchPdfBytes(filename, shard) {
    if (!filename) throw new Error("Missing PDF filename");
    if (LOCAL_UPLOADED_PDFS.has(filename)) {
      return LOCAL_UPLOADED_PDFS.get(filename);
    }
    const url = resolvePdfUrl(filename, shard);
    if (PDF_BYTES_CACHE.has(url)) {
      const hit = PDF_BYTES_CACHE.get(url);
      touchLru(PDF_BYTES_CACHE, url, hit, PDF_BYTES_MAX);
      return hit;
    }
    if (INFLIGHT_FETCHES.has(url)) {
      return INFLIGHT_FETCHES.get(url);
    }

    const p = (async () => {
      // 1. Check browser Cache API persistence (~2ms hit across reloads)
      const cached = await readFromBrowserCache(url);
      if (cached) {
        touchLru(PDF_BYTES_CACHE, url, cached, PDF_BYTES_MAX);
        return cached;
      }
      // 2. Fetch from CDN with automatic retry on transient errors
      const bytes = await fetchWithRetry(url, { mode: "cors" }, filename);
      touchLru(PDF_BYTES_CACHE, url, bytes, PDF_BYTES_MAX);
      writeToBrowserCache(url, bytes);
      return bytes;
    })();

    INFLIGHT_FETCHES.set(url, p);
    try {
      return await p;
    } finally {
      INFLIGHT_FETCHES.delete(url);
    }
  }

  async function getCachedPdfLibDoc(filename, shard) {
    const cacheKey = LOCAL_UPLOADED_PDFS.has(filename)
      ? `local::${filename}`
      : resolvePdfUrl(filename, shard);
    if (PDFLIB_DOC_CACHE.has(cacheKey)) {
      const hit = PDFLIB_DOC_CACHE.get(cacheKey);
      touchLru(PDFLIB_DOC_CACHE, cacheKey, hit, PDFLIB_DOC_MAX);
      return hit;
    }
    const bytes = await fetchPdfBytes(filename, shard);
    const { PDFDocument } = window.PDFLib;
    const doc = await PDFDocument.load(bytes, { ignoreEncryption: true });
    touchLru(PDFLIB_DOC_CACHE, cacheKey, doc, PDFLIB_DOC_MAX);
    return doc;
  }

  async function getPdfJsDoc(filename, shard) {
    const key = LOCAL_UPLOADED_PDFS.has(filename) ? `local::${filename}` : resolvePdfUrl(filename, shard);
    if (PDFJS_DOC_CACHE.has(key)) {
      const doc = PDFJS_DOC_CACHE.get(key);
      touchLru(PDFJS_DOC_CACHE, key, doc, PDFJS_DOC_MAX);
      return doc;
    }
    const bytes = await fetchPdfBytes(filename, shard);
    // Pass a copy because PDF.js worker transfers the ArrayBuffer
    const loadingTask = window.pdfjsLib.getDocument({
      data: bytes.slice(0),
      cMapUrl: "https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/cmaps/",
      cMapPacked: true,
      standardFontDataUrl: "https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/standard_fonts/",
    });
    const doc = await loadingTask.promise;
    touchLru(PDFJS_DOC_CACHE, key, doc, PDFJS_DOC_MAX, (oldDoc) => {
      if (oldDoc && oldDoc.destroy) oldDoc.destroy();
    });
    return doc;
  }

  async function getRenderedPageCanvas(filename, shard, pageZeroIdx, scale = 2.0) {
    const baseKey = LOCAL_UPLOADED_PDFS.has(filename) ? `local::${filename}` : resolvePdfUrl(filename, shard);
    const cacheKey = `${baseKey}::${pageZeroIdx}::${scale}`;
    if (PAGE_CANVAS_CACHE.has(cacheKey)) {
      const c = PAGE_CANVAS_CACHE.get(cacheKey);
      touchLru(PAGE_CANVAS_CACHE, cacheKey, c, PAGE_CANVAS_MAX);
      return c;
    }
    const doc = await getPdfJsDoc(filename, shard);
    const pageNum = Math.max(1, Math.min(doc.numPages, pageZeroIdx + 1));
    const page = await doc.getPage(pageNum);
    const viewport = page.getViewport({ scale });

    const canvas = document.createElement("canvas");
    canvas.width = Math.ceil(viewport.width);
    canvas.height = Math.ceil(viewport.height);
    const ctx = canvas.getContext("2d", { alpha: false });
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, canvas.width, canvas.height);

    await page.render({ canvasContext: ctx, viewport }).promise;
    touchLru(PAGE_CANVAS_CACHE, cacheKey, canvas, PAGE_CANVAS_MAX);
    return canvas;
  }

  function makeSlicesCacheKey(filename, shard, slices, headerSlice) {
    const all = (headerSlice ? [headerSlice] : []).concat(slices || []);
    return `${filename}@${shard || 1}::` + all.map((s) => `${s.page}:${s.x0},${s.y0},${s.x1},${s.y1}${s.white_masks ? "m" + s.white_masks.length : ""}`).join("|");
  }

  async function renderSlicesPreviewUrl(filename, shard, slices, headerSlice = null, scale = 2.0) {
    if (!filename || !slices || !slices.length) return null;
    const cKey = makeSlicesCacheKey(filename, shard, slices, headerSlice);
    if (SLICE_BLOB_CACHE.has(cKey)) {
      return SLICE_BLOB_CACHE.get(cKey);
    }

    const allSlices = (headerSlice ? [headerSlice] : []).concat(slices);
    const parts = [];
    for (const sl of allSlices) {
      const pageCanvas = await getRenderedPageCanvas(filename, shard, sl.page, scale);
      const padX = 0.5;
      const padY = 1.5;
      const sx = Math.max(0, Math.floor((sl.x0 - padX) * scale));
      const sy = Math.max(0, Math.floor((sl.y0 - padY) * scale));
      const ex = Math.min(pageCanvas.width, Math.ceil((sl.x1 + padX) * scale));
      const ey = Math.min(pageCanvas.height, Math.ceil((sl.y1 + padY) * scale));
      const sw = Math.max(16, ex - sx);
      const sh = Math.max(12, ey - sy);
      parts.push({ pageCanvas, sx, sy, sw, sh, sl, scale, padX, padY });
    }

    const sepH = parts.length > 1 ? 8 : 0;
    const totalW = Math.max(...parts.map((p) => p.sw));
    const totalH = parts.reduce((acc, p) => acc + p.sh, 0) + sepH * Math.max(0, parts.length - 1);

    const out = document.createElement("canvas");
    out.width = totalW;
    out.height = totalH;
    const ctx = out.getContext("2d", { alpha: false });
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, totalW, totalH);

    let currY = 0;
    parts.forEach((p, idx) => {
      ctx.drawImage(p.pageCanvas, p.sx, p.sy, p.sw, p.sh, 0, currY, p.sw, p.sh);
      if (p.sl && Array.isArray(p.sl.white_masks) && p.sl.white_masks.length) {
        ctx.fillStyle = "#ffffff";
        for (const m of p.sl.white_masks) {
          const mx = (m[0] * p.scale) - p.sx;
          const my = currY + (m[1] * p.scale) - p.sy;
          const mw = Math.max(1, (m[2] - m[0]) * p.scale);
          const mh = Math.max(1, (m[3] - m[1]) * p.scale);
          ctx.fillRect(mx, my, mw, mh);
        }
      }
      currY += p.sh;
      if (idx < parts.length - 1) {
        ctx.strokeStyle = "#e2e8f0";
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.moveTo(18, currY + sepH / 2);
        ctx.lineTo(totalW - 18, currY + sepH / 2);
        ctx.stroke();
        currY += sepH;
      }
    });

    const blobUrl = await new Promise((resolve) => {
      out.toBlob((blob) => {
        resolve(blob ? URL.createObjectURL(blob) : out.toDataURL("image/png"));
      }, "image/png");
    });

    SLICE_BLOB_CACHE.set(cKey, blobUrl);
    return blobUrl;
  }

  async function renderFullPageForCrop(filename, shard, pageZeroIdx) {
    const doc = await getPdfJsDoc(filename, shard);
    const pageNum = Math.max(1, Math.min(doc.numPages, pageZeroIdx + 1));
    const page = await doc.getPage(pageNum);
    const vp1 = page.getViewport({ scale: 1.0 });
    const canvas = await getRenderedPageCanvas(filename, shard, pageZeroIdx, 1.6);
    const blobUrl = await new Promise((resolve) => {
      canvas.toBlob((blob) => {
        resolve(blob ? URL.createObjectURL(blob) : canvas.toDataURL("image/png"));
      }, "image/png");
    });
    return {
      url: blobUrl,
      width_pt: vp1.width,
      height_pt: vp1.height,
    };
  }

  // Concurrency-limited lazy preview loader queue
  const previewQueue = [];
  let activeWorkers = 0;
  const MAX_CONCURRENT_PREVIEWS = 4;

  function pumpPreviewQueue() {
    while (activeWorkers < MAX_CONCURRENT_PREVIEWS && previewQueue.length > 0) {
      const job = previewQueue.shift();
      activeWorkers++;
      job()
        .catch(() => {})
        .finally(() => {
          activeWorkers--;
          pumpPreviewQueue();
        });
    }
  }

  function enqueuePreviewRender(imgEl, filename, shard, slices, headerSlice = null) {
    if (!imgEl || imgEl.dataset.loaded === "1" || imgEl.dataset.loading === "1") return;
    imgEl.dataset.loading = "1";
    previewQueue.push(async () => {
      if (!imgEl.isConnected) {
        imgEl.dataset.loading = "0";
        return;
      }
      try {
        const url = await renderSlicesPreviewUrl(filename, shard, slices, headerSlice, 2.0);
        if (url) {
          imgEl.src = url;
          imgEl.dataset.loaded = "1";
          imgEl.classList.remove("preview-loading");
        }
      } catch (err) {
        imgEl.alt = `Preview unavailable (${err.message})`;
        imgEl.classList.remove("preview-loading");
      } finally {
        imgEl.dataset.loading = "0";
      }
    });
    pumpPreviewQueue();
  }

  // ==========================================================================
  // LOSSLESS VECTOR PDF COMPILER (pdf-lib) — OFFICIAL CIE & TUTOR BRANDED PACK
  // ==========================================================================
  function cleanLatin(text) {
    if (!text) return "";
    return String(text)
      .replace(/—/g, " - ")
      .replace(/–/g, "-")
      .replace(/•/g, "|")
      .replace(/™/g, "")
      .replace(/[“”]/g, '"')
      .replace(/[‘’]/g, "'")
      .replace(/θ/g, "theta")
      .replace(/μ/g, "mu")
      .replace(/σ/g, "sigma")
      .replace(/π/g, "pi")
      .replace(/√/g, "sqrt")
      .replace(/×/g, "x")
      .replace(/÷/g, "/")
      .replace(/≤/g, "<=")
      .replace(/≥/g, ">=")
      .replace(/[^\x20-\x7E\xA0-\xFF]/g, " ");
  }

  function fitText(text, font, fontSize, maxWidthPt) {
    const clean = cleanLatin(text).trim();
    if (maxWidthPt <= 12 || !clean) return "";
    if (font.widthOfTextAtSize(clean, fontSize) <= maxWidthPt) return clean;
    const ell = "...";
    const ellW = font.widthOfTextAtSize(ell, fontSize);
    const target = Math.max(4, maxWidthPt - ellW);
    let lo = 0;
    let hi = clean.length;
    while (lo < hi) {
      const mid = Math.floor((lo + hi + 1) / 2);
      if (font.widthOfTextAtSize(clean.slice(0, mid), fontSize) <= target) {
        lo = mid;
      } else {
        hi = mid - 1;
      }
    }
    return clean.slice(0, lo).trimEnd() + ell;
  }

  // Helpers converting top-down PyMuPDF (x, y from top) -> bottom-up PDF (x, H - y)
  function drawTopText(page, H, text, x, baselineTopY, font, size, color) {
    const safe = cleanLatin(text);
    if (!safe) return;
    page.drawText(safe, { x, y: H - baselineTopY, font, size, color });
  }

  function drawTopRect(page, H, x0, y0, x1, y1, opts) {
    page.drawRectangle({
      x: x0,
      y: H - y1,
      width: Math.max(0.1, x1 - x0),
      height: Math.max(0.1, y1 - y0),
      ...opts,
    });
  }

  function drawTopLine(page, H, x0, y0, x1, y1, thickness, color) {
    page.drawLine({
      start: { x: x0, y: H - y0 },
      end: { x: x1, y: H - y1 },
      thickness,
      color,
    });
  }

  /**
   * Embeds an exact vector sub-rectangle [x0, y0, x1, y1] (measured top-down in points)
   * from srcPage into outDoc, translating the clipped origin cleanly to (0, 0) so
   * currPage.drawPage(embedded, { x, y, width, height }) places it with 0.0pt drift.
   */
  async function embedVectorSlice(outDoc, srcPage, sl) {
    const mb = srcPage.getMediaBox();
    const srcW = mb.width;
    const srcH = mb.height;
    const padX = 0.5;
    const padY = 1.5;
    const cx0 = Math.max(0, Math.min(srcW, sl.x0 - padX));
    const cx1 = Math.max(cx0 + 1, Math.min(srcW, sl.x1 + padX));
    const cy0 = Math.max(0, Math.min(srcH, sl.y0 - padY));
    const cy1 = Math.max(cy0 + 1, Math.min(srcH, sl.y1 + padY));
    const left = mb.x + cx0;
    const right = mb.x + cx1;
    const bottom = mb.y + (srcH - cy1);
    const top = mb.y + (srcH - cy0);
    const clipBox = { left, bottom, right, top };
    const matrix = [1, 0, 0, 1, -left, -bottom];
    return await outDoc.embedPage(srcPage, clipBox, matrix);
  }

  const CIE_MATH_CALC_CODES = new Set([
    "0580", "0606", "0607", "9709", "9231",
    "0625", "9702", "0620", "9701", "0452", "9706",
  ]);
  const CIE_ESSAY_CODES = new Set([
    "0470", "0475", "9489", "9696", "9699", "9609",
    "9084", "9093", "0495", "0455", "9708", "9488",
    "9607", "8021", "0500", "0510", "0450", "0460",
  ]);

  function calcCieDottedLineCount(syllabusCode, marks) {
    const code = String(syllabusCode || "");
    const m = Math.max(1, parseInt(marks, 10) || 1);
    if (CIE_MATH_CALC_CODES.has(code)) {
      if (m === 1) return 2;
      if (m === 2) return 4;
      if (m === 3) return 6;
      if (m === 4) return 7;
      if (m === 5) return 9;
      if (m === 6) return 10;
      if (m === 7) return 11;
      return Math.min(18, Math.round(m * 1.6));
    }
    if (CIE_ESSAY_CODES.has(code)) {
      if (m === 1) return 2;
      if (m === 2) return 3;
      if (m === 3) return 5;
      if (m === 4) return 6;
      if (m === 5) return 8;
      if (m === 6) return 9;
      if (m <= 10) return Math.min(18, Math.round(m * 1.5));
      return Math.min(24, Math.round(m * 1.3));
    }
    return Math.max(2, Math.min(20, Math.round(m * 1.8)));
  }

  /**
   * Renders authentic Cambridge International dotted answer lines (vector dots)
   * with automatic pagination if the lines cross maxPageY.
   * Returns { page, y }.
   */
  function drawCieDottedAnswerLines(qpDoc, startPage, W, H, startY, xStart, xEnd, lineCount, topMarginY, maxPageY, dotColor, LineCapStyle) {
    const spacing = 22.0;
    let page = startPage;
    let y = startY + 18.0; // authentic gap below last line of question / [N] bracket
    const count = Math.max(1, Math.min(26, parseInt(lineCount, 10) || 4));
    for (let i = 0; i < count; i++) {
      if (y > maxPageY - 6.0) {
        page = qpDoc.addPage([W, H]);
        y = topMarginY + 16.0;
      }
      const py = H - y;
      page.drawLine({
        start: { x: xStart, y: py },
        end: { x: xEnd, y: py },
        thickness: 0.95,
        color: dotColor,
        dashArray: [0.1, 3.05],
        lineCap: LineCapStyle ? LineCapStyle.Round : undefined,
      });
      y += spacing;
    }
    return { page, y: y - spacing + 16.0 };
  }

  function formatExamDuration(durationMins) {
    const total = Math.max(15, parseInt(durationMins, 10) || 45);
    const hrs = Math.floor(total / 60);
    const mins = total % 60;
    if (hrs > 0 && mins > 0) {
      return `${hrs} hour${hrs > 1 ? "s" : ""} ${mins} minute${mins !== 1 ? "s" : ""}`;
    }
    if (hrs > 0) {
      return `${hrs} hour${hrs > 1 ? "s" : ""}`;
    }
    return `${mins} minutes`;
  }

  function resolveCalcMode(questions, config) {
    const qModes = new Set();
    for (const q of questions || []) {
      if (String(q.syllabus_code || "") === "0580" && (q.calc_mode === "calculator" || q.calc_mode === "non_calculator")) {
        qModes.add(q.calc_mode);
      }
    }
    if (qModes.size > 1) {
      throw new Error(
        "Cannot mix Calculator and Non-Calculator IGCSE Maths (0580) questions in the same PDF."
      );
    }
    if (config && (config.calc_mode === "calculator" || config.calc_mode === "non_calculator")) {
      if (qModes.size === 1 && !qModes.has(config.calc_mode)) {
        throw new Error(
          `Requested calc_mode (${config.calc_mode}) does not match questions (${Array.from(qModes)[0]}).`
        );
      }
      return config.calc_mode;
    }
    return qModes.size === 1 ? Array.from(qModes)[0] : null;
  }

  function drawCieCoverPage(outDoc, fonts, colors, config, totalMarks, questionCount, calcMode) {
    const W = 595.28;
    const H = 841.89;
    const page = outDoc.addPage([W, H]);
    const { helv, hebo } = fonts;
    const { BLACK, SLATE, NAVY, LIGHT_BG } = colors;

    const levelLabel = config.level === "AS" ? "Cambridge International AS & A Level" : "Cambridge IGCSE";
    const subjectUpper = cleanLatin(config.subject_name || "EXAMINATION").toUpperCase();
    const syllabusCode = cleanLatin(config.syllabus_code || "0000");
    const defaultPaperCode =
      calcMode === "non_calculator"
        ? "0580/NON-CALC/2027"
        : calcMode === "calculator"
        ? "0580/CALC/2027"
        : `${syllabusCode}/TOPICAL`;
    const paperCodeLabel = cleanLatin(config.paper_code_label || defaultPaperCode);
    const title = fitText(config.title || "Topical Past Paper Examination (2027 Syllabus)", helv, 10.0, 355.0);
    const sessionLabel = fitText(config.session_label || "2027 Syllabus Series", hebo, 10.0, 120.0);
    const durationMins = config.duration_minutes || Math.max(15, Math.round((totalMarks * 1.25) / 5) * 5);
    const durationStr = formatExamDuration(durationMins);

    drawTopText(page, H, "CANDIDATE", 56.7, 52, helv, 7.5, BLACK);
    drawTopText(page, H, "NAME", 56.7, 61, helv, 7.5, BLACK);
    drawTopRect(page, H, 115, 42, 538.6, 66, { borderColor: BLACK, borderWidth: 0.8 });

    drawTopText(page, H, "CENTRE", 56.7, 83, helv, 7.5, BLACK);
    drawTopText(page, H, "NUMBER", 56.7, 92, helv, 7.5, BLACK);
    for (let i = 0; i < 5; i++) {
      const bx = 115 + i * 22;
      drawTopRect(page, H, bx, 73, bx + 22, 97, { borderColor: BLACK, borderWidth: 0.8 });
    }

    drawTopText(page, H, "CANDIDATE", 275, 83, helv, 7.5, BLACK);
    drawTopText(page, H, "NUMBER", 275, 92, helv, 7.5, BLACK);
    for (let i = 0; i < 4; i++) {
      const bx = 338 + i * 22;
      drawTopRect(page, H, bx, 73, bx + 22, 97, { borderColor: BLACK, borderWidth: 0.8 });
    }

    drawTopText(page, H, levelLabel, 56.7, 148, hebo, 19, BLACK);
    drawTopLine(page, H, 56.7, 165, 538.6, 165, 1.2, BLACK);

    const wCode = hebo.widthOfTextAtSize(paperCodeLabel, 11.5);
    const subjFitted = fitText(subjectUpper, hebo, 11.5, 481.9 - wCode - 16.0);
    drawTopText(page, H, subjFitted, 56.7, 198, hebo, 11.5, BLACK);
    drawTopText(page, H, paperCodeLabel, 538.6 - wCode, 198, hebo, 11.5, BLACK);

    drawTopText(page, H, title, 56.7, 217, helv, 10, BLACK);
    const wSess = hebo.widthOfTextAtSize(sessionLabel, 10);
    drawTopText(page, H, sessionLabel, 538.6 - wSess, 217, hebo, 10, BLACK);

    const wDur = hebo.widthOfTextAtSize(durationStr, 10);
    drawTopText(page, H, durationStr, 538.6 - wDur, 235, hebo, 10, BLACK);

    drawTopText(page, H, "You must answer on the question paper.", 56.7, 262, helv, 10, BLACK);
    drawTopText(page, H, "No additional materials are needed unless specified.", 56.7, 282, helv, 10, BLACK);

    let y = 324;
    if (calcMode === "non_calculator" || calcMode === "calculator") {
      const isNonCalc = calcMode === "non_calculator";
      const bannerTxt = isNonCalc
        ? "NON-CALCULATOR PAPER - You must not use a calculator."
        : "CALCULATOR PAPER - You should use a scientific calculator.";
      const bannerBg = isNonCalc ? { r: 0.996, g: 0.949, b: 0.949 } : { r: 0.941, g: 0.976, b: 1.0 };
      const bannerBorder = isNonCalc ? { r: 0.725, g: 0.110, b: 0.110 } : { r: 0.012, g: 0.412, b: 0.631 };
      const { rgb } = window.PDFLib;
      drawTopRect(page, H, 56.7, 294, 538.6, 318, {
        color: rgb(bannerBg.r, bannerBg.g, bannerBg.b),
        borderColor: rgb(bannerBorder.r, bannerBorder.g, bannerBorder.b),
        borderWidth: 1.1,
      });
      const bw = hebo.widthOfTextAtSize(bannerTxt, 10.2);
      drawTopText(
        page,
        H,
        bannerTxt,
        297.6 - bw / 2,
        309.5,
        hebo,
        10.2,
        rgb(bannerBorder.r, bannerBorder.g, bannerBorder.b)
      );
      y = 338;
    }

    const calcBullet =
      calcMode === "non_calculator"
        ? "You must not use a calculator."
        : calcMode === "calculator"
        ? "You should use a scientific calculator."
        : "You may use a calculator where appropriate.";

    drawTopText(page, H, "INSTRUCTIONS", 56.7, y, hebo, 10.5, BLACK);
    const instructions = [
      `Answer all questions (${questionCount} question${questionCount !== 1 ? "s" : ""} compiled from official 2020-2026 CIE papers).`,
      "Use a black or dark blue pen. You may use an HB pencil for any diagrams or graphs.",
      "Write your name, centre number and candidate number in the boxes at the top of the page.",
      "Write your answer to each question in the space provided.",
      "Do not use an erasable pen or correction fluid.",
      calcBullet,
      "You must show all necessary working clearly and use appropriate units.",
    ];
    y += 18;
    for (const inst of instructions) {
      page.drawCircle({ x: 60.5, y: H - (y - 3.3), size: 1.7, color: BLACK });
      drawTopText(page, H, inst, 76.0, y, helv, 9.8, BLACK);
      y += 16;
    }

    y += 18;
    drawTopText(page, H, "INFORMATION", 56.7, y, hebo, 10.5, BLACK);
    const infos = [
      `The total mark for this paper is ${totalMarks}.`,
      "The number of marks for each question or part question is shown in brackets [ ].",
      "All included questions have been verified against the 2027 Cambridge International syllabus.",
    ];
    y += 18;
    for (const inf of infos) {
      page.drawCircle({ x: 60.5, y: H - (y - 3.3), size: 1.7, color: BLACK });
      drawTopText(page, H, inf, 76.0, y, helv, 9.8, BLACK);
      y += 16;
    }

    const boxTop = 620;
    drawTopRect(page, H, 195, boxTop, 400, boxTop + 66, { borderColor: BLACK, borderWidth: 0.9 });
    drawTopLine(page, H, 195, boxTop + 22, 400, boxTop + 22, 0.7, BLACK);
    const hdr = "For Examiner's Use";
    const wh = hebo.widthOfTextAtSize(hdr, 9.5);
    drawTopText(page, H, hdr, 195 + (205 - wh) / 2, boxTop + 15, hebo, 9.5, BLACK);
    drawTopText(page, H, "Total Score:", 210, boxTop + 48, hebo, 10, BLACK);
    drawTopText(page, H, `/  ${totalMarks}`, 325, boxTop + 48, hebo, 11, BLACK);

    drawTopLine(page, H, 56.7, 745, 538.6, 745, 0.6, BLACK);
    const notice = "This document consists of official compiled Cambridge International past-paper questions.";
    const wn = helv.widthOfTextAtSize(notice, 9);
    drawTopText(page, H, notice, 297.6 - wn / 2, 763, helv, 9, SLATE);
  }

  function drawTutorFirstPageHeader(page, H, fonts, colors, config, totalMarks, questionCount, calcMode) {
    const { helv, hebo, tiro } = fonts;
    const { NAVY, SLATE, LIGHT_BG, BORDER, BLACK } = colors;

    const r1 = fitText(config.tutor_name || "Ibraheem Qasem", hebo, 10.0, 150.0);
    const r2 = fitText(config.tutor_contact || "+965 6672 1260", helv, 9.0, 150.0);
    const w1 = hebo.widthOfTextAtSize(r1, 10.0);
    const w2 = helv.widthOfTextAtSize(r2, 9.0);
    const rightColW = Math.max(w1, w2) + 18.0;
    const leftMaxW = 511.0 - rightColW;

    const tutorBrand = fitText(config.tutor_brand || "Cambridge IGCSE & AS Academic Mentorship", tiro, 14.0, leftMaxW);
    const rawTitle = cleanLatin(config.title || "Classified Past Paper Practice Pack");
    const subjectLine = cleanLatin(`${config.level || "IGCSE"} ${config.subject_name || ""} (${config.syllabus_code || ""}) - 2027 Syllabus`);
    const subCombined = fitText(`${rawTitle}  |  ${subjectLine}`, helv, 9.2, leftMaxW);

    const studentRaw = cleanLatin(config.student_name || "").trim();
    const studentDisp = studentRaw ? fitText(studentRaw, hebo, 9.0, 145.0) : "_____________________";
    const durationMins = config.duration_minutes || Math.max(15, Math.round((totalMarks * 1.25) / 5) * 5);
    const durationStr = formatExamDuration(durationMins);

    drawTopRect(page, H, 42, 30, 553, 33, { color: NAVY });
    drawTopText(page, H, tutorBrand, 42, 50, tiro, 14.0, NAVY);
    drawTopText(page, H, subCombined, 42, 64, helv, 9.2, SLATE);

    drawTopText(page, H, r1, 553 - w1, 49, hebo, 10.0, NAVY);
    drawTopText(page, H, r2, 553 - w2, 63, helv, 9.0, SLATE);

    drawTopLine(page, H, 42, 72, 553, 72, 1.1, NAVY);
    drawTopRect(page, H, 42, 78, 553, 102, { color: LIGHT_BG, borderColor: BORDER, borderWidth: 0.7 });

    const scoreTxt = `Score:  ____ / ${totalMarks}`;
    const ws = hebo.widthOfTextAtSize(scoreTxt, 9.2);
    const midTxt = `Qs: ${questionCount}  |  Time: ${durationStr}`;
    const wm = helv.widthOfTextAtSize(midTxt, 8.6);

    const scoreX = 545.0 - ws;
    const midX = Math.max(220.0, scoreX - wm - 18.0);
    const studTxt = fitText(`Student: ${studentDisp}`, hebo, 9.0, midX - 58.0);

    drawTopText(page, H, studTxt, 50, 93.5, hebo, 9.0, BLACK);
    drawTopText(page, H, midTxt, midX, 93.5, helv, 8.6, SLATE);
    drawTopText(page, H, scoreTxt, scoreX, 93.5, hebo, 9.2, NAVY);

    if (calcMode === "non_calculator" || calcMode === "calculator") {
      const { rgb } = window.PDFLib;
      const isNonCalc = calcMode === "non_calculator";
      const bannerTxt = isNonCalc
        ? "NON-CALCULATOR (Calculator Not Allowed)"
        : "CALCULATOR APPROVED (Scientific Calculator)";
      const bg = isNonCalc ? rgb(0.996, 0.949, 0.949) : rgb(0.941, 0.976, 1.0);
      const bd = isNonCalc ? rgb(0.725, 0.110, 0.110) : rgb(0.012, 0.412, 0.631);
      drawTopRect(page, H, 42, 106, 553, 123, { color: bg, borderColor: bd, borderWidth: 0.8 });
      const bw = hebo.widthOfTextAtSize(bannerTxt, 8.8);
      drawTopText(page, H, bannerTxt, 297.5 - bw / 2, 117.5, hebo, 8.8, bd);
      return 132.0;
    }

    return 112.0;
  }

  function finalizeQpHeadersFooters(outDoc, fonts, colors, config, hasCover, calcMode, formulaStartIdx = Infinity) {
    const H = 841.89;
    const { helv, hebo } = fonts;
    const { BLACK, SLATE, RULE_GRAY } = colors;
    const layoutMode = config.layout_mode || "official_cie";
    const codeStr =
      calcMode === "non_calculator"
        ? "0580/NON-CALC/2027"
        : calcMode === "calculator"
        ? "0580/CALC/2027"
        : cleanLatin(`${config.syllabus_code || ""}/TOPICAL/2027`);
    const pages = outDoc.getPages();
    const totalPages = pages.length;

    const wc = helv.widthOfTextAtSize(codeStr, 7.8);
    const centerX0 = 297.6 - wc / 2.0;

    const rawFooter =
      layoutMode === "tutor_branded"
        ? `${config.tutor_name || "Ibraheem Qasem"} | ${config.tutor_brand || "Academic Mentorship"}`
        : "(c) Cambridge Past Paper Compilation (2020-2026)";
    const brandFooter = fitText(rawFooter, helv, 7.8, Math.max(80.0, centerX0 - 58.0));

    pages.forEach((page, idx) => {
      if (idx >= formulaStartIdx) {
        return; // Keep appended official formula/data/periodic table pages untouched
      }
      const pNum = idx + 1;
      if (hasCover && idx === 0) {
        const pageCountNotice = `This document has ${totalPages} page${totalPages !== 1 ? "s" : ""}.`;
        drawTopText(page, H, pageCountNotice, 56.7, 736, hebo, 9.2, BLACK);
        if (totalPages > 1) {
          drawTopText(page, H, "[Turn over", 488, 796, hebo, 10, BLACK);
        }
        return;
      }
      if (layoutMode === "tutor_branded" && idx === 0) {
        const pgTag = `${totalPages} page${totalPages !== 1 ? "s" : ""}`;
        const wpg = helv.widthOfTextAtSize(pgTag, 7.8);
        drawTopText(page, H, pgTag, 553 - wpg, 22, helv, 7.8, SLATE);
      } else {
        const pStr = String(pNum);
        const wp = hebo.widthOfTextAtSize(pStr, 10.0);
        drawTopText(page, H, pStr, 297.6 - wp / 2.0, 38, hebo, 10.0, BLACK);
      }
      drawTopLine(page, H, 44, 794, 554, 794, 0.5, RULE_GRAY);
      drawTopText(page, H, brandFooter, 44, 807, helv, 7.8, SLATE);
      drawTopText(page, H, codeStr, centerX0, 807, helv, 7.8, SLATE);
      if (idx < totalPages - 1) {
        drawTopText(page, H, "[Turn over", 494, 807, hebo, 9.2, BLACK);
      }
    });
  }

  async function compileQuestionPaperAndMarkScheme(questions, config, onProgress) {
    const calcMode = resolveCalcMode(questions, config);
    const { PDFDocument, StandardFonts, rgb, LineCapStyle } = window.PDFLib;
    const colors = {
      NAVY: rgb(0.059, 0.169, 0.282),
      SLATE: rgb(0.278, 0.333, 0.412),
      LIGHT_BG: rgb(0.973, 0.980, 0.988),
      BORDER: rgb(0.796, 0.835, 0.882),
      RULE_GRAY: rgb(0.86, 0.89, 0.92),
      WHITE: rgb(1, 1, 1),
      BLACK: rgb(0.08, 0.09, 0.11),
      EMERALD: rgb(0.016, 0.471, 0.341),
      LIGHT_SKY: rgb(0.82, 0.92, 1.0),
    };

    // Pre-fetch ALL unique QP, MS, and Formula Sheet PDFs in parallel with bounded concurrency pool
    const neededMap = new Map();
    for (const q of questions) {
      if (q.qp_pdf_file) neededMap.set(q.qp_pdf_file, q.pdf_shard || 1);
      if (q.ms_pdf_file && !q.mcq_answer) neededMap.set(q.ms_pdf_file, q.pdf_shard || 1);
    }
    const formulaSheetMeta = config.formula_sheet && config.formula_sheet.file ? config.formula_sheet : null;
    const fetchTasks = Array.from(neededMap.entries()).map(([fname, shard]) => ({
      kind: "paper",
      fname,
      shard,
    }));
    if (formulaSheetMeta) {
      fetchTasks.push({ kind: "formula", meta: formulaSheetMeta });
    }

    let fetched = 0;
    const totalFetchTasks = fetchTasks.length;
    const loadedPdfLibDocs = new Map();
    let formulaSheetBytes = null;

    if (totalFetchTasks > 0 && onProgress) {
      onProgress(`Fetching 0/${totalFetchTasks} official PDFs...`);
    }

    await runWithConcurrency(fetchTasks, FETCH_CONCURRENCY, async (task) => {
      if (task.kind === "formula") {
        formulaSheetBytes = await fetchFormulaSheetBytes(task.meta);
      } else {
        const doc = await getCachedPdfLibDoc(task.fname, task.shard);
        loadedPdfLibDocs.set(task.fname, doc);
      }
      fetched++;
      if (onProgress) {
        onProgress(`Fetching ${fetched}/${totalFetchTasks} official PDFs...`);
      }
    });

    // -------------------- 1. COMPILE QUESTION PAPER PDF --------------------
    if (onProgress) onProgress("Compiling vector Question Paper & Mark Scheme...");
    await new Promise((r) => setTimeout(r, 0));
    const qpDoc = await PDFDocument.create();
    qpDoc.setTitle(cleanLatin(config.title || "Cambridge Past Paper Compilation"));
    const qpFonts = {
      helv: await qpDoc.embedFont(StandardFonts.Helvetica),
      hebo: await qpDoc.embedFont(StandardFonts.HelveticaBold),
      tiro: await qpDoc.embedFont(StandardFonts.TimesRoman),
    };

    const W = 595.28;
    const H = 841.89;
    const layoutMode = config.layout_mode || "official_cie";
    const includeCover = config.include_cover !== undefined ? config.include_cover : layoutMode === "official_cie";
    const renumber = config.renumber_questions !== false;
    const showSourceOnQp = !!config.show_source_on_qp;
    const showTopicTag = !!config.show_topic_tag;
    const totalMarks = questions.reduce((acc, q) => acc + (parseInt(q.marks, 10) || 1), 0);

    let currPage;
    let currY;
    const topMarginY = 50.0;
    const maxPageY = 784.0;
    const destX0 = 44.0;
    const destWidth = 510.0;

    if (includeCover && layoutMode === "official_cie") {
      drawCieCoverPage(qpDoc, qpFonts, colors, config, totalMarks, questions.length, calcMode);
      currPage = qpDoc.addPage([W, H]);
      currY = topMarginY;
    } else if (layoutMode === "tutor_branded") {
      currPage = qpDoc.addPage([W, H]);
      currY = drawTutorFirstPageHeader(currPage, H, qpFonts, colors, config, totalMarks, questions.length, calcMode);
    } else {
      currPage = qpDoc.addPage([W, H]);
      currY = topMarginY;
    }

    const mcqQs = questions.filter((q) => q.paper_type === "mcq" || !!q.mcq_answer);
    const structQs = questions.filter((q) => !(q.paper_type === "mcq" || !!q.mcq_answer));
    const hasMixedSections = mcqQs.length > 0 && structQs.length > 0;
    const mcqMarks = mcqQs.reduce((acc, q) => acc + (parseInt(q.marks, 10) || 1), 0);
    const structMarks = structQs.reduce((acc, q) => acc + (parseInt(q.marks, 10) || 1), 0);
    let currentSection = null;

    const drawSectionDivider = (page, y, label, rightMeta) => {
      drawTopRect(page, H, destX0, y, destX0 + destWidth, y + 20.0, {
        color: colors.LIGHT_BG,
        borderColor: colors.NAVY,
        borderWidth: 0.7,
      });
      drawTopRect(page, H, destX0, y, destX0 + 3.5, y + 20.0, { color: colors.NAVY });
      drawTopText(page, H, label, destX0 + 10, y + 13.5, qpFonts.hebo, 9.0, colors.NAVY);
      if (rightMeta) {
        const wm = qpFonts.helv.widthOfTextAtSize(rightMeta, 8.2);
        drawTopText(page, H, rightMeta, destX0 + destWidth - wm - 8, y + 13.3, qpFonts.helv, 8.2, colors.SLATE);
      }
      return y + 28.0;
    };

    for (let idx = 0; idx < questions.length; idx++) {
      if (idx > 0 && idx % 5 === 0) {
        await new Promise((r) => setTimeout(r, 0));
      }
      const qIdx = idx + 1;
      const q = questions[idx];
      const srcDoc = loadedPdfLibDocs.get(q.qp_pdf_file);
      const slices = q.qp_slices || [];
      if (!srcDoc || !slices.length) continue;

      const isMcq = q.paper_type === "mcq" || !!q.mcq_answer;
      const targetSection = isMcq ? "mcq" : "structured";
      const needSectionBar = hasMixedSections && targetSection !== currentSection;

      const hasMetaBar = showTopicTag || showSourceOnQp;
      const metaH = hasMetaBar ? 18.0 : 0.0;
      const secH = needSectionBar ? 28.0 : 0.0;

      const b0W = Math.max(10.0, slices[0].x1 - slices[0].x0);
      const b0H = (slices[0].y1 - slices[0].y0) * (destWidth / b0W);
      const minKeepH = Math.min(maxPageY - topMarginY - 10, secH + metaH + Math.min(b0H, 320.0));

      if (currY + minKeepH > maxPageY && currY > 125.0) {
        currPage = qpDoc.addPage([W, H]);
        currY = topMarginY;
      }

      if (needSectionBar) {
        if (qIdx > 1 && currY > 125.0) {
          currY += 4.0;
        }
        const secLabel = isMcq
          ? "SECTION A: MULTIPLE CHOICE QUESTIONS"
          : "SECTION B: STRUCTURED / THEORY QUESTIONS";
        const secMeta = isMcq
          ? `${mcqQs.length} question${mcqQs.length !== 1 ? "s" : ""}  |  ${mcqMarks} mark${mcqMarks !== 1 ? "s" : ""}`
          : `${structQs.length} question${structQs.length !== 1 ? "s" : ""}  |  ${structMarks} mark${structMarks !== 1 ? "s" : ""}`;
        currY = drawSectionDivider(currPage, currY, secLabel, secMeta);
        currentSection = targetSection;
      } else if (qIdx > 1 && currY > 125.0) {
        drawTopLine(currPage, H, destX0, currY - 6.0, destX0 + destWidth, currY - 6.0, 0.7, colors.RULE_GRAY);
        currY += 2.0;
      }

      if (hasMetaBar) {
        drawTopRect(currPage, H, destX0, currY, destX0 + destWidth, currY + 15.0, {
          color: colors.LIGHT_BG,
          borderColor: colors.BORDER,
          borderWidth: 0.5,
        });
        const rightParts = [];
        if (showSourceOnQp) {
          rightParts.push(`${q.syllabus_code}/${q.variant} ${q.session_name} ${q.year} (Q${q.question_number})`);
        }
        const mks = q.marks || 1;
        rightParts.push(`[${mks} mark${mks !== 1 ? "s" : ""}]`);
        const rStr = cleanLatin(rightParts.join("  |  "));
        const wr = qpFonts.helv.widthOfTextAtSize(rStr, 7.6);

        const leftParts = [`Q${qIdx}`];
        if (showTopicTag) {
          if (q.parent_topic_name && q.topic_name) {
            leftParts.push(`${q.parent_topic_name} > ${q.topic_name}`);
          } else if (q.topic_name) {
            leftParts.push(q.topic_name);
          }
        }
        const lFitted = fitText(leftParts.join("  |  "), qpFonts.hebo, 7.8, destWidth - wr - 20.0);
        drawTopText(currPage, H, lFitted, destX0 + 6, currY + 10.7, qpFonts.hebo, 7.8, colors.NAVY);
        drawTopText(currPage, H, rStr, destX0 + destWidth - wr - 6, currY + 10.7, qpFonts.helv, 7.6, colors.SLATE);
        currY += 18.0;
      }

      const srcPages = srcDoc.getPages();
      for (let sIdx = 0; sIdx < slices.length; sIdx++) {
        const sl = slices[sIdx];
        const srcPage = srcPages[sl.page];
        if (!srcPage) continue;

        const slW = Math.max(10.0, sl.x1 - sl.x0);
        const slH = Math.max(10.0, sl.y1 - sl.y0);
        const scale = destWidth / slW;
        let renderW = destWidth;
        let renderH = slH * scale;

        if (currY + renderH > maxPageY && currY > topMarginY + 10.0) {
          currPage = qpDoc.addPage([W, H]);
          currY = topMarginY;
        }

        const availH = maxPageY - currY;
        if (renderH > availH) {
          const fitScale = availH / renderH;
          renderW = destWidth * fitScale;
          renderH = availH;
        }

        const embedded = await embedVectorSlice(qpDoc, srcPage, sl);
        currPage.drawPage(embedded, {
          x: destX0,
          y: H - (currY + renderH),
          width: renderW,
          height: renderH,
        });

        // White-mask any bottom DataMatrix barcode / corner L-bracket touching a recovered slice
        if (Array.isArray(sl.white_masks) && sl.white_masks.length) {
          const mScaleX = renderW / slW;
          const mScaleY = renderH / slH;
          for (const m of sl.white_masks) {
            const mx0 = destX0 + Math.max(0, m[0] - sl.x0) * mScaleX;
            const my0 = currY + Math.max(0, m[1] - sl.y0) * mScaleY;
            const mx1 = destX0 + Math.min(slW, m[2] - sl.x0) * mScaleX;
            const my1 = currY + Math.min(slH, m[3] - sl.y0) * mScaleY;
            if (mx1 > mx0 && my1 > my0) {
              drawTopRect(currPage, H, mx0 - 0.5, my0 - 0.5, mx1 + 0.5, my1 + 0.5, { color: colors.WHITE });
            }
          }
        }

        // Vector Question Renumbering in isolated left gutter
        if (renumber && sl.num_mask) {
          const nm = sl.num_mask;
          const effScale = renderW / slW;
          const gutterX0 = destX0;
          const gutterX1 = destX0 + (Math.max(nm.x1 + 1.5, 68.2) - sl.x0) * effScale;
          const my0 = Math.max(currY, currY + (nm.y0 - 2.0 - sl.y0) * effScale);
          const my1 = Math.min(currY + renderH, currY + (nm.y1 + 3.0 - sl.y0) * effScale);
          const baseY = currY + (nm.baseline_y - sl.y0) * effScale;

          drawTopRect(currPage, H, gutterX0 - 1.0, my0, gutterX1, my1, { color: colors.WHITE });
          const fsize = Math.min(11.5, (nm.font_size || 11.0) * effScale);
          const numStr = String(qIdx);
          const nw = qpFonts.hebo.widthOfTextAtSize(numStr, fsize);
          const idealX = destX0 + (49.6 - sl.x0) * effScale;
          const maxRightX = destX0 + (65.0 - sl.x0) * effScale;
          const numX = Math.min(idealX, maxRightX - nw);
          drawTopText(currPage, H, numStr, numX, baseY, qpFonts.hebo, fsize, colors.BLACK);
        } else if (renumber && sIdx === 0 && q.needs_num_badge) {
          // Pruned question whose original (a) slice held num_mask -> place new question number cleanly in left gutter
          const effScale = renderW / slW;
          const fsize = Math.min(11.5, 11.0 * effScale);
          const numStr = String(qIdx);
          const nw = qpFonts.hebo.widthOfTextAtSize(numStr, fsize);
          const idealX = destX0 + (49.6 - sl.x0) * effScale;
          const maxRightX = destX0 + (65.0 - sl.x0) * effScale;
          const numX = Math.max(destX0 + 1.0, Math.min(idealX, maxRightX - nw));
          const baseY = currY + 19.0 * effScale;
          drawTopRect(currPage, H, destX0 - 1.0, currY + 2.0, destX0 + (66.0 - sl.x0) * effScale, currY + 24.0 * effScale, { color: colors.WHITE });
          drawTopText(currPage, H, numStr, numX, baseY, qpFonts.hebo, fsize, colors.BLACK);
        }

        currY += renderH + (sIdx < slices.length - 1 ? 3.0 : 14.0);

        // Fallback Cambridge Times-Roman [N] mark bracket when source PDF genuinely omits it
        // (or clean [1] at bottom-right of MCQs on Student Question Papers)
        const perSliceFallbackMarks = q.after_slice_mark_fallback && q.after_slice_mark_fallback[sIdx];
        const needFullFallbackMarks =
          sIdx === slices.length - 1 &&
          (isMcq || q.has_visible_marks === false);
        const fallbackMarksVal = perSliceFallbackMarks || (needFullFallbackMarks ? (parseInt(q.marks, 10) || 1) : 0);
        if (fallbackMarksVal > 0 && qpFonts.tiro) {
          const mStr = `[${fallbackMarksVal}]`;
          const mSize = 10.5;
          const mw = qpFonts.tiro.widthOfTextAtSize(mStr, mSize);
          const mRightX = destX0 + destWidth - 15.0;
          const mBaseY = Math.min(maxPageY - 2.0, currY - (sIdx < slices.length - 1 ? 2.5 : 13.0));
          drawTopText(currPage, H, mStr, mRightX - mw, mBaseY, qpFonts.tiro, mSize, colors.BLACK);
        }

        // Render authentic Cambridge dotted answer lines when source PDF omits them
        // (ONLY on Student QP, NEVER on MS, NEVER on MCQs)
        if (!isMcq) {
          const perSliceDots = q.after_slice_dots && q.after_slice_dots[sIdx];
          let dotsToDraw = 0;
          if (perSliceDots) {
            dotsToDraw = perSliceDots;
          } else if (sIdx === slices.length - 1 && q.needs_dotted_lines && !q.after_slice_dots) {
            dotsToDraw = q.dotted_line_count || calcCieDottedLineCount(q.syllabus_code, q.marks);
          }
          if (dotsToDraw > 0) {
            const dotColor = rgb(0.28, 0.28, 0.28);
            const res = drawCieDottedAnswerLines(
              qpDoc,
              currPage,
              W,
              H,
              currY - 12.0,
              destX0 + 34.0,
              destX0 + destWidth - 16.0,
              dotsToDraw,
              topMarginY,
              maxPageY,
              dotColor,
              LineCapStyle
            );
            currPage = res.page;
            currY = res.y;
          }
        }
      }
    }

    if (qpDoc.getPageCount() > 1 && currY <= topMarginY + 2.0) {
      qpDoc.removePage(qpDoc.getPageCount() - 1);
    }

    // Append full official Cambridge Formula / Data / Periodic Table Sheet at the VERY END of QP
    let formulaPages = 0;
    let formulaStartIdx = Infinity;
    if (formulaSheetMeta) {
      if (!formulaSheetBytes) {
        formulaSheetBytes = await fetchFormulaSheetBytes(formulaSheetMeta);
      }
      if (formulaSheetBytes && formulaSheetBytes.length > 0) {
        if (onProgress) onProgress("Appending official Formula Sheet...");
        const fsDoc = await PDFDocument.load(formulaSheetBytes, { ignoreEncryption: true });
        const copiedFsPages = await qpDoc.copyPages(fsDoc, fsDoc.getPageIndices());
        formulaStartIdx = qpDoc.getPageCount();
        for (const fsPage of copiedFsPages) {
          qpDoc.addPage(fsPage);
        }
        formulaPages = copiedFsPages.length;
      }
    }

    finalizeQpHeadersFooters(
      qpDoc,
      qpFonts,
      colors,
      config,
      includeCover && layoutMode === "official_cie",
      calcMode,
      formulaStartIdx
    );
    const qpBytes = await qpDoc.save();

    // -------------------- 2. COMPILE OFFICIAL MARK SCHEME PDF --------------------
    if (onProgress) onProgress("Compiling official Mark Scheme PDF...");
    const msDoc = await PDFDocument.create();
    msDoc.setTitle(cleanLatin((config.title || "Cambridge Past Paper Compilation") + " - Official Mark Scheme"));
    const msFonts = {
      helv: await msDoc.embedFont(StandardFonts.Helvetica),
      hebo: await msDoc.embedFont(StandardFonts.HelveticaBold),
    };

    const hasWideMs = questions.some((q) =>
      (q.ms_slices || []).some((sl) => sl.x1 - sl.x0 > 600)
    );
    const pw = hasWideMs ? 841.89 : 595.28;
    const ph = hasWideMs ? 595.28 : 841.89;
    const marginX = 38.0;
    const usableW = pw - 2 * marginX;
    const msTopY = 40.0;
    const msMaxY = ph - 36.0;

    let msPage = msDoc.addPage([pw, ph]);
    const rawMsTitle = cleanLatin((config.title || "Topical Past Paper Pack") + " - OFFICIAL MARK SCHEME");
    const msTitleFitted = fitText(rawMsTitle, msFonts.hebo, 13.0, usableW);
    const msCalcNotice =
      calcMode === "non_calculator"
        ? "  |  NON-CALCULATOR"
        : calcMode === "calculator"
        ? "  |  CALCULATOR APPROVED"
        : "";
    const msSubRaw = `${config.level || "IGCSE"} ${config.subject_name || ""} (${config.syllabus_code || ""})${msCalcNotice}  |  2027 Syllabus Verified  |  Questions: ${questions.length}  |  Total Marks: ${totalMarks}`;
    const msSubFitted = fitText(msSubRaw, msFonts.helv, 9.0, usableW);

    drawTopRect(msPage, ph, marginX, 24, pw - marginX, 27, { color: colors.EMERALD });
    drawTopText(msPage, ph, msTitleFitted, marginX, 44, msFonts.hebo, 13.0, colors.NAVY);
    drawTopText(msPage, ph, msSubFitted, marginX, 57, msFonts.helv, 9.0, colors.SLATE);
    drawTopLine(msPage, ph, marginX, 64, pw - marginX, 64, 0.8, colors.BORDER);
    let msY = 74.0;

    for (let idx = 0; idx < questions.length; idx++) {
      if (idx > 0 && idx % 6 === 0) {
        await new Promise((r) => setTimeout(r, 0));
      }
      const qIdx = idx + 1;
      const q = questions[idx];
      const sourceStr = cleanLatin(`${q.syllabus_code}/${q.variant} | ${q.session_name} ${q.year} | Orig. Q${q.question_number}`);
      const topicStr = cleanLatin(q.topic_name || "");

      if (q.paper_type === "mcq" || q.mcq_answer) {
        const rowH = 22.0;
        if (msY + rowH > msMaxY) {
          msPage = msDoc.addPage([pw, ph]);
          msY = msTopY;
        }
        drawTopRect(msPage, ph, marginX, msY, marginX + usableW, msY + 18.5, {
          color: colors.LIGHT_BG,
          borderColor: colors.BORDER,
          borderWidth: 0.5,
        });
        const ansVal = cleanLatin(q.mcq_answer || "See MS");
        drawTopText(msPage, ph, `Q${qIdx}   ->   Key: ${ansVal}`, marginX + 8, msY + 12.8, msFonts.hebo, 9.5, colors.EMERALD);
        const detail = fitText(`[1 mark]  |  ${sourceStr}  |  ${topicStr}`, msFonts.helv, 8.3, usableW - 165.0);
        drawTopText(msPage, ph, detail, marginX + 155, msY + 12.8, msFonts.helv, 8.3, colors.SLATE);
        msY += rowH;
        continue;
      }

      const srcMsDoc = loadedPdfLibDocs.get(q.ms_pdf_file);
      const msSlices = q.ms_slices || [];
      const hdrSl = q.ms_header_slice;

      if (!srcMsDoc || !msSlices.length) {
        if (msY + 26.0 > msMaxY) {
          msPage = msDoc.addPage([pw, ph]);
          msY = msTopY;
        }
        drawTopRect(msPage, ph, marginX, msY, marginX + usableW, msY + 20.0, {
          color: colors.LIGHT_BG,
          borderColor: colors.BORDER,
          borderWidth: 0.5,
        });
        const msg = fitText(`Q${qIdx} (${sourceStr}) - Official mark scheme attached.`, msFonts.helv, 8.6, usableW - 16.0);
        drawTopText(msPage, ph, msg, marginX + 8, msY + 13.5, msFonts.helv, 8.6, colors.SLATE);
        msY += 26.0;
        continue;
      }

      const s0W = Math.max(10.0, msSlices[0].x1 - msSlices[0].x0);
      const s0Scale = Math.min(1.0, usableW / s0W);
      const hdrEst = hdrSl ? 22.0 : 0.0;
      const minStartH = Math.min(msMaxY - msTopY - 10, 20.0 + hdrEst + Math.min((msSlices[0].y1 - msSlices[0].y0) * s0Scale, 220.0));

      if (msY + minStartH > msMaxY && msY > 85.0) {
        msPage = msDoc.addPage([pw, ph]);
        msY = msTopY;
      }

      // Banner
      drawTopRect(msPage, ph, marginX, msY, marginX + usableW, msY + 17.0, { color: colors.NAVY });
      const leftBTxt = cleanLatin(`Question ${qIdx}   (${sourceStr}  |  ${q.marks || 1} marks)`);
      const wl = msFonts.hebo.widthOfTextAtSize(leftBTxt, 8.5);
      drawTopText(msPage, ph, leftBTxt, marginX + 7, msY + 11.8, msFonts.hebo, 8.5, colors.WHITE);

      const remRightW = usableW - wl - 24.0;
      if (remRightW > 65.0 && topicStr) {
        const tFitted = fitText(topicStr, msFonts.helv, 7.8, remRightW);
        const wt = msFonts.helv.widthOfTextAtSize(tFitted, 7.8);
        drawTopText(msPage, ph, tFitted, marginX + usableW - wt - 7, msY + 11.8, msFonts.helv, 7.8, colors.LIGHT_SKY);
      }
      msY += 18.5;

      const srcMsPages = srcMsDoc.getPages();
      const drawMsHeader = async () => {
        if (!hdrSl || !srcMsPages[hdrSl.page]) return;
        const hw0 = Math.max(10.0, hdrSl.x1 - hdrSl.x0);
        const hh0 = Math.max(8.0, hdrSl.y1 - hdrSl.y0);
        const hScale = Math.min(1.0, usableW / hw0);
        const hw = hw0 * hScale;
        const hh = hh0 * hScale;
        const embHdr = await embedVectorSlice(msDoc, srcMsPages[hdrSl.page], hdrSl);
        msPage.drawPage(embHdr, { x: marginX, y: ph - (msY + hh), width: hw, height: hh });
        msY += hh + 1.5;
      };

      await drawMsHeader();

      for (let sIdx = 0; sIdx < msSlices.length; sIdx++) {
        const sl = msSlices[sIdx];
        const srcPage = srcMsPages[sl.page];
        if (!srcPage) continue;

        const sw0 = Math.max(10.0, sl.x1 - sl.x0);
        const sh0 = Math.max(10.0, sl.y1 - sl.y0);
        const sScale = Math.min(1.0, usableW / sw0);
        let sw = sw0 * sScale;
        let sh = sh0 * sScale;

        if (msY + sh > msMaxY && msY > msTopY + 25.0) {
          msPage = msDoc.addPage([pw, ph]);
          msY = msTopY;
          await drawMsHeader();
        }

        const availH = msMaxY - msY;
        if (sh > availH) {
          const fit = availH / sh;
          sw *= fit;
          sh = availH;
        }

        const embSl = await embedVectorSlice(msDoc, srcPage, sl);
        msPage.drawPage(embSl, { x: marginX, y: ph - (msY + sh), width: sw, height: sh });

        // White-mask any bottom barcode / corner L-bracket touching a recovered MS slice
        if (Array.isArray(sl.white_masks) && sl.white_masks.length) {
          const mScaleX = sw / sw0;
          const mScaleY = sh / sh0;
          for (const m of sl.white_masks) {
            const mx0 = marginX + Math.max(0, m[0] - sl.x0) * mScaleX;
            const my0 = msY + Math.max(0, m[1] - sl.y0) * mScaleY;
            const mx1 = marginX + Math.min(sw0, m[2] - sl.x0) * mScaleX;
            const my1 = msY + Math.min(sh0, m[3] - sl.y0) * mScaleY;
            if (mx1 > mx0 && my1 > my0) {
              drawTopRect(msPage, ph, mx0 - 0.5, my0 - 0.5, mx1 + 0.5, my1 + 0.5, { color: colors.WHITE });
            }
          }
        }
        msY += sh + (sIdx < msSlices.length - 1 ? 2.0 : 9.0);
      }

      drawTopLine(msPage, ph, marginX, msY - 6.0, marginX + usableW, msY - 6.0, 0.6, colors.BORDER);
    }

    if (msDoc.getPageCount() > 1 && msY <= msTopY + 2.0) {
      msDoc.removePage(msDoc.getPageCount() - 1);
    }

    const msPages = msDoc.getPages();
    msPages.forEach((p, idx) => {
      const fTxt = `Official CIE Mark Scheme Compilation  |  Page ${idx + 1} of ${msPages.length}`;
      const wf = msFonts.helv.widthOfTextAtSize(fTxt, 7.8);
      drawTopText(p, ph, fTxt, pw / 2 - wf / 2, ph - 15, msFonts.helv, 7.8, colors.SLATE);
    });

    const msBytes = await msDoc.save();
    return {
      qpBytes,
      msBytes,
      formulaSheetBytes,
      formulaSheetMeta,
      qpPages: qpDoc.getPageCount(),
      msPages: msDoc.getPageCount(),
      formulaPages,
      totalMarks,
      questionCount: questions.length,
    };
  }

  return {
    setCdnTemplate,
    registerLocalPdfBytes,
    resolvePdfUrl,
    fetchPdfBytes,
    enqueuePreviewRender,
    renderSlicesPreviewUrl,
    renderFullPageForCrop,
    formatExamDuration,
    compileQuestionPaperAndMarkScheme,
  };
})();
