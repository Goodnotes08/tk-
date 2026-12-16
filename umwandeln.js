/* Dokument umwandeln: Druckschrift in PDF/Bild erkennen und an gleicher Stelle
   durch die eigene Handschrift ersetzen. Läuft komplett im Browser
   (pdf.js zum Rastern, Tesseract.js zur Texterkennung). */

const Umwandeln = (() => {
  const PDFJS = "https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/";
  const TESSERACT = "https://cdn.jsdelivr.net/npm/tesseract.js@5.1.1/dist/tesseract.min.js";
  const TARGET_LONG_SIDE = 2000;   // Pixel der Arbeitsfläche (lange Seite)
  const MAX_PAGES = 10;

  const loaded = {};
  function loadScript(src) {
    if (!loaded[src]) {
      loaded[src] = new Promise((resolve, reject) => {
        const s = document.createElement("script");
        s.src = src;
        s.onload = resolve;
        s.onerror = () => reject(new Error("Laden fehlgeschlagen: " + src));
        document.head.appendChild(s);
      });
    }
    return loaded[src];
  }

  /* ---------- Datei -> Seitenbilder ---------- */
  async function fileToPages(file) {
    const isPdf = file.type === "application/pdf" || /\.pdf$/i.test(file.name);
    if (!isPdf) {
      const bitmap = await createImageBitmap(file);
      const k = TARGET_LONG_SIDE / Math.max(bitmap.width, bitmap.height);
      const canvas = document.createElement("canvas");
      canvas.width = Math.round(bitmap.width * k);
      canvas.height = Math.round(bitmap.height * k);
      const ctx = canvas.getContext("2d");
      ctx.fillStyle = "#fff";
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      /* Bild als A4-breite Seite (Hoch- oder Querformat passend zum Bild) */
      const ptW = bitmap.width >= bitmap.height ? 842 : 595;
      return [{ canvas, ptW, ptH: ptW * bitmap.height / bitmap.width }];
    }

    await loadScript(PDFJS + "pdf.min.js");
    pdfjsLib.GlobalWorkerOptions.workerSrc = PDFJS + "pdf.worker.min.js";
    const pdf = await pdfjsLib.getDocument({ data: await file.arrayBuffer() }).promise;
    const pages = [];
    for (let n = 1; n <= Math.min(pdf.numPages, MAX_PAGES); n++) {
      const page = await pdf.getPage(n);
      const base = page.getViewport({ scale: 1 });
      const k = TARGET_LONG_SIDE / Math.max(base.width, base.height);
      const viewport = page.getViewport({ scale: k });
      const canvas = document.createElement("canvas");
      canvas.width = Math.round(viewport.width);
      canvas.height = Math.round(viewport.height);
      const ctx = canvas.getContext("2d");
      ctx.fillStyle = "#fff";
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      await page.render({ canvasContext: ctx, viewport }).promise;
      pages.push({ canvas, ptW: base.width, ptH: base.height });
    }
    return pages;
  }

  /* ---------- Texterkennung ---------- */
  /* Wort: Buchstaben/Ziffern, auch mit Bindestrich, Schrägstrich, Punkt usw. im Wort
     ("DNA-Replikation", "z.B.", "H2O", "Na+/K+-Pumpe"); dazu Nummern ("1.") und Jahreszahlen */
  const CORE = /^[\p{L}\d]+(?:[-–—/.'’+]+[\p{L}\d]+)*\+?$/u;
  function isWord(text) {
    const core = text.replace(/^[(\[„“”"'‘’‚¡¿«»]+/, "").replace(/[.,;:)\]„“”"'‘’‚!?«»/\-–]+$/, "");
    if (!core || !CORE.test(core)) return false;
    return /\p{L}/u.test(core) || /^\d+\.$/.test(text.replace(/^\(/, "")) || /^\d{3,}/.test(core);
  }

  function parseTsv(tsv, k) {
    const words = [];
    for (const row of tsv.split("\n")) {
      const c = row.split("\t");
      if (c.length < 12 || c[0] !== "5") continue;
      let text = c[11].trim();
      const conf = Number(c[10]);
      if (!text || !isWord(text)) continue;
      let [x, y, w, h] = c.slice(6, 10).map(v => Number(v) / k);
      const letters = [...text].filter(ch => /[\p{L}\d]/u.test(ch)).length;
      if (conf < 60 || (letters <= 2 && conf < 88)) continue;
      if (/^\(\d/.test(text)) {          // Rand einer Blase als "(" gelesen
        const cut = h * 0.45;
        text = text.slice(1); x += cut; w -= cut;
      }
      if (w < 0.15 * h * text.length) continue;          // Kasten über mehrere Zeilen
      if (text.length === 1 && /\p{L}/u.test(text) && !"aeoyu".includes(text)) continue;
      words.push({ text, x, y, w, h, conf });
    }
    return words;
  }

  function overlap(a, b) {
    const iw = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
    const ih = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
    if (iw <= 0 || ih <= 0) return 0;
    return iw * ih / Math.min(a.w * a.h, b.w * b.h);
  }

  function scaledCanvas(src, k) {
    const c = document.createElement("canvas");
    c.width = Math.round(src.width * k);
    c.height = Math.round(src.height * k);
    const ctx = c.getContext("2d");
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(src, 0, 0, c.width, c.height);
    return c;
  }

  /* Graustufenbild, in dem nur blaue Schrift dunkel ist (alles andere wird weiß).
     Weiche Übergänge bleiben erhalten, damit die Texterkennung saubere Kanten sieht. */
  function blueMask(canvas) {
    const W = canvas.width, H = canvas.height;
    const out = document.createElement("canvas");
    out.width = W; out.height = H;
    const src = canvas.getContext("2d").getImageData(0, 0, W, H).data;
    const ctx = out.getContext("2d");
    const image = ctx.createImageData(W, H);
    const dst = image.data;
    let blue = 0;
    for (let i = 0; i < src.length; i += 4) {
      const r = src[i], g = src[i + 1], b = src[i + 2];
      const max = Math.max(r, g, b), min = Math.min(r, g, b), d = max - min;
      let v = 255;
      if (b === max && max >= 60 && d > 0) {
        const sat = d / max;
        const hue = 60 * (4 + (r - g) / d);                 // 240 = reines Blau
        if (hue >= 185 && hue <= 262 && sat > 0.15) {
          const strength = Math.min(1, (sat - 0.15) / 0.3);
          v = 255 - Math.round(255 * strength);
          if (strength > 0.5) blue++;
        }
      }
      dst[i] = dst[i + 1] = dst[i + 2] = v;
      dst[i + 3] = 255;
    }
    ctx.putImageData(image, 0, 0);
    out.bluePixels = blue;
    return out;
  }

  /* Aufzählungspunkte (•) findet die Texterkennung nicht. Sie werden als kleine, runde, freistehende
     Flecken direkt links vor einem erkannten Wort gesucht. */
  function findBullets(inkCanvas, words, onlyBlue) {
    if (words.length < 3) return [];
    const W = inkCanvas.width, H = inkCanvas.height;
    const data = inkCanvas.getContext("2d").getImageData(0, 0, W, H).data;
    const dark = onlyBlue ? 128 : 110;
    const ink = new Uint8Array(W * H);
    for (let i = 0; i < ink.length; i++) {
      const o = i * 4;
      ink[i] = (onlyBlue ? data[o] : 0.3 * data[o] + 0.59 * data[o + 1] + 0.11 * data[o + 2]) < dark ? 1 : 0;
    }

    const heights = words.map(w => w.h).sort((a, b) => a - b);
    const mh = heights[heights.length >> 1];
    const seen = new Uint8Array(W * H);
    const stack = new Int32Array(W * H);
    const found = [];

    for (let start = 0; start < ink.length; start++) {
      if (!ink[start] || seen[start]) continue;
      let top = 0, area = 0;
      let x0 = W, y0 = H, x1 = 0, y1 = 0, tooBig = false;
      stack[top++] = start; seen[start] = 1;
      while (top) {
        const j = stack[--top];
        const x = j % W, y = (j - x) / W;
        area++;
        if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
        if (x1 - x0 > mh || y1 - y0 > mh) tooBig = true;
        for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
          const nx = x + dx, ny = y + dy;
          if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue;
          const nj = ny * W + nx;
          if (ink[nj] && !seen[nj]) { seen[nj] = 1; stack[top++] = nj; }
        }
      }
      if (tooBig) continue;
      const bw = x1 - x0 + 1, bh = y1 - y0 + 1;
      if (bw < 0.12 * mh || bh < 0.12 * mh || bw > 0.9 * mh || bh > 0.9 * mh) continue;
      if (bw / bh < 0.55 || bw / bh > 1.8 || area / (bw * bh) < 0.45) continue;

      const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2;
      const inside = words.some(w => x1 >= w.x - 2 && x0 <= w.x + w.w + 2 && y1 >= w.y - 2 && y0 <= w.y + w.h + 2);
      if (inside) continue;
      /* direkt rechts davon beginnt ein Wort auf gleicher Zeile */
      let gapToWord = Infinity;
      for (const w of words) {
        const gap = w.x - x1;
        if (gap > 0.15 * mh && gap < 4 * mh && cy > w.y && cy < w.y + w.h && bh < w.h) gapToWord = Math.min(gapToWord, gap);
      }
      if (!isFinite(gapToWord)) continue;
      found.push({ text: "•", bullet: true, gap: gapToWord, mh, x: x0, y: y0, w: bw, h: bh, conf: 90 });
    }
    return found;
  }

  async function findWords(worker, canvas, progress) {
    /* Die Erkennung findet je nach Bildgröße andere Wörter: mehrere Größen kombinieren */
    const sizes = {};
    const at = k => k === 1 ? canvas : (sizes[k] = sizes[k] || scaledCanvas(canvas, k));
    const passes = [[1, "11"], [0.75, "11"], [0.75, "3"], [1, "3"], [0.5, "3"], [0.4, "3"]].map(([k, psm]) => [at(k), k, psm]);
    let all = [];
    for (let i = 0; i < passes.length; i++) {
      const [img, k, psm] = passes[i];
      progress(i, passes.length);
      await worker.setParameters({ tessedit_pageseg_mode: psm });
      const { data } = await worker.recognize(img, {}, { tsv: true, text: false, blocks: false, hocr: false });
      all = all.concat(parseTsv(data.tsv || "", k));
    }
    /* Durchgänge zusammenführen: frühere Durchgänge haben Vorrang */
    const norm = t => t.replace(/[^\p{L}\d]/gu, "").toLowerCase();
    const words = [];
    for (const c of all) {
      const hit = words.findIndex(w => overlap(c, w) >= 0.3);
      if (hit < 0) { words.push(c); continue; }
      /* Wort nur teilweise erkannt (z. B. "Manipulad"), später ganz: das längere nehmen */
      const a = norm(words[hit].text), b = norm(c.text);
      if (b.length > a.length && a.length >= 2 && (b.startsWith(a) || b.endsWith(a)) && c.w > words[hit].w) words[hit] = c;
    }
    /* Kästen, die in die nächste Zeile ragen, unten kürzen */
    for (const a of words) {
      for (const b of words) {
        if (a === b || b.y <= a.y + a.h * 0.4 || b.y >= a.y + a.h) continue;
        if (Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x) <= 0) continue;
        a.h = b.y - a.y;
      }
    }
    return words;
  }

  /* ---------- Bildbearbeitung ---------- */
  function median(values) {
    values.sort((a, b) => a - b);
    return values[values.length >> 1];
  }

  function dilate(mask, W, H, r) {
    const out = new Uint8Array(mask.length);
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        if (!mask[y * W + x]) continue;
        for (let dy = -r; dy <= r; dy++) {
          const yy = y + dy;
          if (yy < 0 || yy >= H) continue;
          for (let dx = -r; dx <= r; dx++) {
            const xx = x + dx;
            if (xx >= 0 && xx < W) out[yy * W + xx] = 1;
          }
        }
      }
    }
    return out;
  }

  /* Löcher von außen nach innen mit dem Mittel der bekannten Nachbarn füllen */
  function fillHoles(px, W, H, hole) {
    let todo = [];
    for (let i = 0; i < hole.length; i++) if (hole[i]) todo.push(i);
    const known = new Uint8Array(hole.length);
    for (let i = 0; i < known.length; i++) known[i] = hole[i] ? 0 : 1;
    while (todo.length) {
      const next = [], done = [];
      for (const i of todo) {
        const x = i % W, y = (i - x) / W;
        let r = 0, g = 0, b = 0, n = 0;
        for (let dy = -1; dy <= 1; dy++) {
          for (let dx = -1; dx <= 1; dx++) {
            const xx = x + dx, yy = y + dy;
            if (xx < 0 || yy < 0 || xx >= W || yy >= H) continue;
            const j = yy * W + xx;
            if (!known[j]) continue;
            r += px[j * 4]; g += px[j * 4 + 1]; b += px[j * 4 + 2]; n++;
          }
        }
        if (n) done.push([i, r / n, g / n, b / n]);
        else next.push(i);
      }
      if (!done.length) break;
      for (const [i, r, g, b] of done) {
        px[i * 4] = r; px[i * 4 + 1] = g; px[i * 4 + 2] = b; known[i] = 1;
      }
      todo = next;
    }
  }

  function eraseText(canvas, words) {
    const W = canvas.width, H = canvas.height;
    const ctx = canvas.getContext("2d");
    const image = ctx.getImageData(0, 0, W, H);
    const px = image.data;
    const textMask = new Uint8Array(W * H);
    const whiteMask = new Uint8Array(W * H);
    const kept = [];
    const dist = (i, bg) => Math.abs(px[i * 4] - bg[0]) + Math.abs(px[i * 4 + 1] - bg[1]) + Math.abs(px[i * 4 + 2] - bg[2]);

    for (const word of words) {
      const { x, y, w, h } = word;
      const X0 = Math.max(0, Math.floor(x - 3)), Y0 = Math.max(0, Math.floor(y - 3 - h * 0.12));
      const X1 = Math.min(W, Math.ceil(x + w + 3)), Y1 = Math.min(H, Math.ceil(y + h + 3));
      if (X1 - X0 < 3 || Y1 - Y0 < 3) continue;

      const border = [[], [], []];
      const addBorder = i => { for (let c = 0; c < 3; c++) border[c].push(px[i * 4 + c]); };
      for (let xx = X0; xx < X1; xx++) { addBorder(Y0 * W + xx); addBorder((Y1 - 1) * W + xx); }
      for (let yy = Y0; yy < Y1; yy++) { addBorder(yy * W + X0); addBorder(yy * W + X1 - 1); }
      const bg = border.map(median);

      /* Kasten in der Höhe auf die Schrift verkleinern (z. B. wenn er eine Markierung mit einschließt) */
      let inkTop = -1, inkBottom = -1;
      for (let yy = Math.floor(y); yy < Math.min(H, Math.ceil(y + h)); yy++) {
        let n = 0;
        for (let xx = Math.floor(x); xx < Math.min(W, Math.ceil(x + w)); xx++) if (dist(yy * W + xx, bg) > 90) n++;
        if (n) { if (inkTop < 0) inkTop = yy; inkBottom = yy; }
      }
      if (inkTop >= 0 && inkBottom - inkTop + 1 < h * 0.85) {
        word.y = Math.max(y, inkTop - 1);
        word.h = Math.min(y + h, inkBottom + 2) - word.y;
      }

      /* Schriftpixel = vom Hintergrund abweichende Flächen. Flächen, die weit über den Kasten
         hinausreichen (Linien, Pfeile, Kreise), bleiben außerhalb des Wortkastens erhalten. */
      let ink = 0;
      for (let yy = Y0; yy < Y1; yy++) for (let xx = X0; xx < X1; xx++) if (dist(yy * W + xx, bg) > 90) ink++;
      if (ink < 5) continue;
      const m = Math.round(h * 0.5);
      const G0 = Math.max(0, X0 - m), H0 = Math.max(0, Y0 - m), G1 = Math.min(W, X1 + m), H1 = Math.min(H, Y1 + m);
      const BW = G1 - G0, BH = H1 - H0;
      const fg = new Uint8Array(BW * BH);
      for (let yy = H0; yy < H1; yy++) for (let xx = G0; xx < G1; xx++) {
        if (dist(yy * W + xx, bg) > 45) fg[(yy - H0) * BW + xx - G0] = 1;
      }
      const comp = new Uint8Array(BW * BH);
      for (let start = 0; start < fg.length; start++) {
        const sx = start % BW, sy = (start - sx) / BW;
        if (!fg[start] || comp[start] || sx < X0 - G0 || sx >= X1 - G0 || sy < Y0 - H0 || sy >= Y1 - H0) continue;
        const members = [start];
        comp[start] = 1;
        let edge = false;
        for (let k = 0; k < members.length; k++) {
          const j = members[k];
          const bx = j % BW, by = (j - bx) / BW;
          if (bx === 0 || by === 0 || bx === BW - 1 || by === BH - 1) edge = true;
          for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
            const nx = bx + dx, ny = by + dy;
            if (nx < 0 || ny < 0 || nx >= BW || ny >= BH) continue;
            const nj = ny * BW + nx;
            if (fg[nj] && !comp[nj]) { comp[nj] = 1; members.push(nj); }
          }
        }
        /* Mit einer Linie verbundene Schrift: nur innerhalb des engen Wortkastens löschen */
        const [a0, b0, a1, b1] = edge ? [x, y, x + w, y + h] : [X0, Y0, X1, Y1];
        for (const j of members) {
          const gx = G0 + j % BW, gy = H0 + Math.floor(j / BW);
          if (gx >= a0 && gx < a1 && gy >= b0 && gy < b1) textMask[gy * W + gx] = 1;
        }
      }
      kept.push(word);

      /* Markierung (farbige Fläche hinter dem Wort) ganz entfernen. Eine Fläche, die deutlich
         höher als eine Textzeile ist oder bis an den Suchrand reicht, ist eine Blase und bleibt. */
      /* Farbton der Markierung: helle, farbige Pixel im Kasten (Rand allein reicht nicht,
         wenn die Markierung kleiner als der Kasten ist) */
      const tint = [[], [], []];
      for (let yy = Y0; yy < Y1; yy++) for (let xx = X0; xx < X1; xx++) {
        const i = (yy * W + xx) * 4, r = px[i], g = px[i + 1], b = px[i + 2];
        const lo = Math.min(r, g, b), hi = Math.max(r, g, b);
        if (lo > 100 && hi > 190 && hi - lo > 22) { tint[0].push(r); tint[1].push(g); tint[2].push(b); }
      }
      const tinted = tint[0].length > 0.2 * (X1 - X0) * (Y1 - Y0);
      if (!tinted) continue;
      const hl = tint.map(median);
      const mx = Math.round(h * 12), my = Math.round(h * 1.2);
      const E0 = Math.max(0, X0 - mx), F0 = Math.max(0, Y0 - my);
      const E1 = Math.min(W, X1 + mx), F1 = Math.min(H, Y1 + my);
      const RW = E1 - E0, RH = F1 - F0;
      const seen = new Uint8Array(RW * RH);
      const stack = [];
      for (let yy = Y0; yy < Y1; yy++) for (let xx = X0; xx < X1; xx++) {
        const j = (yy - F0) * RW + (xx - E0);
        seen[j] = 1; stack.push(j);
      }
      const region = stack.slice();
      let touches = false, top = Y0 - F0, bottom = Y1 - F0;
      while (stack.length) {
        const j = stack.pop();
        const rx = j % RW, ry = (j - rx) / RW;
        if (rx === 0 || ry === 0 || rx === RW - 1 || ry === RH - 1) { touches = true; break; }
        if (ry < top) top = ry;
        if (ry > bottom) bottom = ry;
        for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
          const nj = (ry + dy) * RW + rx + dx;
          if (seen[nj]) continue;
          seen[nj] = 1;
          if (dist((F0 + ry + dy) * W + E0 + rx + dx, hl) < 50) { stack.push(nj); region.push(nj); }
        }
      }
      if (touches || top < Y0 - F0 - h * 0.6 || bottom > Y1 - F0 + h * 0.6) continue;
      /* Was liegt 4 px außerhalb der Fläche? Bei einer Markierung meist Weiß, bei einer
         Blase mit Farbverlauf dagegen weiter farbige Fläche -> dann nicht entfernen */
      const inReg = new Uint8Array(RW * RH);
      for (const j of region) inReg[j] = 1;
      const near = dilate(inReg, RW, RH, 3), far = dilate(near, RW, RH, 1);
      let ringTinted = 0, ringAll = 0;
      for (let j = 0; j < far.length; j++) {
        if (!far[j] || near[j]) continue;
        const i = ((F0 + Math.floor(j / RW)) * W + E0 + j % RW) * 4;
        const lo = Math.min(px[i], px[i + 1], px[i + 2]), hi = Math.max(px[i], px[i + 1], px[i + 2]);
        ringAll++;
        if (lo > 150 && lo < 235 && hi - lo > 12) ringTinted++;
      }
      if (ringTinted > 0.35 * ringAll) continue;
      for (const j of region) {
        const rx = j % RW, ry = (j - rx) / RW;
        whiteMask[(F0 + ry) * W + E0 + rx] = 1;
      }
    }

    const white = dilate(whiteMask, W, H, 2);
    const hole = dilate(textMask, W, H, 2);
    for (let i = 0; i < W * H; i++) {
      if (!white[i]) continue;
      /* Nur Schrift und helle Flächen weiß machen, dunkle Linien (Blasenrand, Pfeile) bleiben */
      const lum = 0.3 * px[i * 4] + 0.59 * px[i * 4 + 1] + 0.11 * px[i * 4 + 2];
      if (textMask[i] || lum > 165) { px[i * 4] = px[i * 4 + 1] = px[i * 4 + 2] = 255; hole[i] = 0; }
    }
    fillHoles(px, W, H, hole);
    ctx.putImageData(image, 0, 0);
    return kept;
  }

  /* ---------- Handschrift ---------- */
  const QUOTES = { "“": '"', "”": '"', "„": '"', "«": '"', "»": '"', "‘": "'", "’": "'", "¿": "?", "¡": "!", ";": ",", "–": "-", "—": "-" };
  const ACCENTS = {
    "á": "a", "é": "e", "í": "i", "ó": "o", "ú": "u", "Á": "A", "É": "E", "Í": "I", "Ó": "O", "Ú": "U",
    "à": "a", "è": "e", "ì": "i", "ò": "o", "ù": "u", "â": "a", "ê": "e", "î": "i", "ô": "o", "û": "u",
    "ñ": "n", "Ñ": "N", "ç": "c", "Ç": "C"
  };

  function glyphFor(handwriting, ch) {
    const variants = (handwriting[ch] || []).filter(v => v && v.length);
    if (!variants.length) return null;
    const v = variants[Math.floor(Math.random() * variants.length)];
    return v.filter(s => s && s.length).map(s => s.map(p => [p.x, p.y]));
  }

  function wordStrokes(handwriting, text) {
    const strokes = [];
    let cx = 0;
    for (let ch of text) {
      ch = QUOTES[ch] || ch;
      if (ch === "•") {
        const dot = glyphFor(handwriting, ".");
        const ring = [[...Array(13).keys()].map(i => [15 * Math.cos(i / 12 * Math.PI * 2.3), 15 * Math.sin(i / 12 * Math.PI * 2.3)])];
        strokes.push(...(dot && dot.flat().length > 1 ? dot : ring).map(st => st.map(([x, y]) => [x + cx, y])));
        cx += 40;
        continue;
      }
      let base = handwriting[ch] ? ch : (ACCENTS[ch] || ch);
      if (!handwriting[base] && handwriting[base.toLowerCase()]) base = base.toLowerCase();
      let g = glyphFor(handwriting, base);
      if (!g && ch === "+") g = [[[0, 195], [70, 195]], [[35, 160], [35, 230]]];
      if (!g) { cx += 60; continue; }
      const xs = g.flat().map(p => p[0]), ys = g.flat().map(p => p[1]);
      const x0 = Math.min(...xs), x1 = Math.max(...xs), top = Math.min(...ys);
      let moved = g.map(s => s.map(([x, y]) => [x - x0 + cx, y]));
      if (base !== ch) {
        const mx = cx + (x1 - x0) / 2, t = top - 22;
        if ("ñÑ".includes(ch)) {
          const wave = [];
          for (let k = 0; k <= 8; k++) wave.push([mx - 32 + k * 8, t - 10 * Math.sin(k / 8 * 2 * Math.PI)]);
          moved.push(wave);
        } else if ("çÇ".includes(ch)) {
          const bottom = Math.max(...ys);
          moved.push([[mx, bottom], [mx + 10, bottom + 18], [mx - 6, bottom + 30]]);
        } else {
          if (base === "i") {   // i-Punkt durch Akzent ersetzen
            moved = moved.filter(s => s.length > 8 || Math.max(...s.map(p => p[1])) - Math.min(...s.map(p => p[1])) > 25);
          }
          if ("àèìòù".includes(ch)) moved.push([[mx + 8, t], [mx - 14, t - 34]]);
          else if ("âêîôû".includes(ch)) moved.push([[mx - 18, t], [mx, t - 26], [mx + 18, t]]);
          else moved.push([[mx - 8, t], [mx + 14, t - 34]]);
        }
      }
      strokes.push(...moved);
      cx += (x1 - x0) + 22 + (Math.random() * 6 - 3);
    }
    return strokes;
  }

  function drawWords(canvas, words, handwriting, color) {
    const ctx = canvas.getContext("2d");
    ctx.save();
    ctx.strokeStyle = color;
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    for (const { text, x, y, w, h, bullet, gap, mh } of words) {
      if (bullet) {
        /* Aufzählungspunkt -> handgeschriebener Strich "-" auf gleicher Höhe */
        const dash = glyphFor(handwriting, "-") || [[[0, 0], [60, -4]]];
        const pts = dash.flat();
        const minX = Math.min(...pts.map(p => p[0])), maxX = Math.max(...pts.map(p => p[0]));
        const minY = Math.min(...pts.map(p => p[1])), maxY = Math.max(...pts.map(p => p[1]));
        const iw = maxX - minX || 1;
        const width = Math.min(Math.max(mh * 0.4, w * 1.6), gap * 0.75);
        const k = width / iw;
        const cy = y + h / 2, midY = (minY + maxY) / 2;
        ctx.lineWidth = Math.max(1.4, 14 * k);
        for (const stroke of dash) {
          ctx.beginPath();
          stroke.forEach(([px, py], i) => {
            const X = x + (px - minX) * k, Y = cy + (py - midY) * k;
            if (i === 0) ctx.moveTo(X, Y); else ctx.lineTo(X, Y);
          });
          ctx.stroke();
        }
        continue;
      }
      const st = wordStrokes(handwriting, text);
      if (!st.length) continue;
      const pts = st.flat();
      const minX = Math.min(...pts.map(p => p[0])), maxX = Math.max(...pts.map(p => p[0]));
      const minY = Math.min(...pts.map(p => p[1])), maxY = Math.max(...pts.map(p => p[1]));
      const iw = maxX - minX || 1, ih = maxY - minY || 1;
      let sy = h / ih;
      let sx = Math.min(Math.max(w / iw, sy * 0.75), sy * 1.7);
      if (iw * sx > w) { const k = w / (iw * sx); sx *= k; sy *= k; }   // nie breiter als das Original
      const ox = x + (w - iw * sx) / 2, oy = y + (h - ih * sy) / 2;
      ctx.lineWidth = Math.max(1.4, 14 * sy);   // gleiche Strichstärke bei gleicher Schriftgröße
      for (const s of st) {
        ctx.beginPath();
        s.forEach(([px, py], i) => {
          const X = ox + (px - minX) * sx, Y = oy + (py - minY) * sy;
          if (i === 0) ctx.moveTo(X, Y); else ctx.lineTo(X, Y);
        });
        if (s.length === 1) ctx.lineTo(ox + (s[0][0] - minX) * sx + 0.5, oy + (s[0][1] - minY) * sy + 0.5);
        ctx.stroke();
      }
    }
    ctx.restore();
  }

  /* ---------- PDF aus Seitenbildern ---------- */
  function canvasToJpeg(canvas) {
    return new Promise(resolve => canvas.toBlob(b => b.arrayBuffer().then(a => resolve(new Uint8Array(a))), "image/jpeg", 0.9));
  }

  async function buildPdf(pages) {
    const enc = new TextEncoder();
    const parts = [];
    let length = 0;
    const offsets = [];
    const push = p => { const b = typeof p === "string" ? enc.encode(p) : p; parts.push(b); length += b.length; };
    const obj = (n, body) => { offsets[n] = length; push(`${n} 0 obj\n`); body(); push("\nendobj\n"); };

    push("%PDF-1.4\n%\xE2\xE3\xCF\xD3\n");
    const n = pages.length;
    const kids = pages.map((_, i) => `${3 + i * 3} 0 R`).join(" ");
    obj(1, () => push("<< /Type /Catalog /Pages 2 0 R >>"));
    obj(2, () => push(`<< /Type /Pages /Kids [${kids}] /Count ${n} >>`));
    for (let i = 0; i < n; i++) {
      const { canvas, ptW, ptH } = pages[i];
      const jpg = await canvasToJpeg(canvas);
      const p = 3 + i * 3;
      const w = ptW.toFixed(2), h = ptH.toFixed(2);
      obj(p, () => push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${w} ${h}] /Resources << /XObject << /Im0 ${p + 1} 0 R >> >> /Contents ${p + 2} 0 R >>`));
      obj(p + 1, () => {
        push(`<< /Type /XObject /Subtype /Image /Width ${canvas.width} /Height ${canvas.height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpg.length} >>\nstream\n`);
        push(jpg);
        push("\nendstream");
      });
      const content = `q ${w} 0 0 ${h} 0 0 cm /Im0 Do Q`;
      obj(p + 2, () => push(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`));
    }
    const total = 3 + n * 3;
    const xref = length;
    let table = `xref\n0 ${total}\n0000000000 65535 f \n`;
    for (let k = 1; k < total; k++) table += String(offsets[k]).padStart(10, "0") + " 00000 n \n";
    push(table + `trailer\n<< /Size ${total} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`);
    return new Blob(parts, { type: "application/pdf" });
  }

  /* ---------- Ablauf ---------- */
  let worker = null, workerLang = null;

  async function convert(file, { handwriting, color, lang, status, onlyBlue = false }) {
    status("Dokument wird gelesen …");
    const pages = await fileToPages(file);

    status("Texterkennung wird geladen (beim ersten Mal einige MB) …");
    await loadScript(TESSERACT);
    if (!worker || workerLang !== lang) {
      if (worker) await worker.terminate();
      worker = await Tesseract.createWorker(lang);
      workerLang = lang;
    }

    let count = 0;
    for (let i = 0; i < pages.length; i++) {
      const page = pages[i];
      let source = page.canvas;
      if (onlyBlue) {
        source = blueMask(page.canvas);
        if (source.bluePixels < 40) continue;      // keine blaue Schrift auf dieser Seite
      }
      const words = await findWords(worker, source, (pass, passes) =>
        status(`Texterkennung: Seite ${i + 1}/${pages.length}, Durchgang ${pass + 1}/${passes} …`));
      status(`Schrift wird ersetzt: Seite ${i + 1}/${pages.length} …`);
      await new Promise(r => setTimeout(r, 0));
      words.push(...findBullets(onlyBlue ? source : page.canvas, words, onlyBlue));
      const kept = eraseText(page.canvas, words);
      drawWords(page.canvas, kept, handwriting, color);
      count += kept.length;
    }
    return { pages, count };
  }

  return { convert, buildPdf };
})();
