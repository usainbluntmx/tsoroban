/* tsoroban site — mock 01: compiler sandbox, line map, TSB103 cases */
(() => {
  "use strict";

  const DATA = window.TSOROBAN_DATA;
  if (!DATA) return;
  const $ = (sel) => document.querySelector(sel);

  /* ── syntax highlighting ─────────────────────────────────────────── */

  const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

  const TS_RE = /(\/\/.*$)|\b(const|let|if|else|return|throw|for|while|switch|case|break|continue|export|import|default|class|interface|enum|extends|implements|new|true|false|void|null|from|as)\b|(@[A-Za-z_]\w*)|\b(Address|i128|u128|u64|u32|u8|bool|Map|Vec|String|Symbol)\b|("(?:[^"\\]|\\.)*")|\b(\d+n?)\b/gm;
  const RS_RE = /(\/\/.*$)|(#[\[].*?[\]])|("(?:[^"\\]|\\.)*")|\b(pub|fn|let|mut|impl|match|use|struct|enum|if|else|return|self|Self|const|static|for|in|while|loop|ref|as|where|crate|mod|trait|type|unsafe|move|Some|None|Ok|Err|true|false|break|continue)\b|\b(\d[\d_]*)\b|\b([A-Z][A-Za-z0-9_]*)\b/gm;

  function paint(re, cls) {
    return (line) => {
      let out = "";
      let last = 0;
      let m;
      re.lastIndex = 0;
      while ((m = re.exec(line)) !== null) {
        if (m.index > last) out += esc(line.slice(last, m.index));
        const code = cls(m);
        out += code ? `<span class="${code}">${esc(m[0])}</span>` : esc(m[0]);
        last = m.index + m[0].length;
      }
      if (last < line.length) out += esc(line.slice(last));
      return out || " ";
    };
  }

  const hlTS = paint(TS_RE, (m) => {
    if (m[1] !== undefined) return "tok-com";
    if (m[2] !== undefined) return "tok-kw";
    if (m[3] !== undefined) return "tok-dec";
    if (m[4] !== undefined) return "tok-typ";
    if (m[5] !== undefined) return "tok-str";
    if (m[6] !== undefined) return "tok-num";
    return "";
  });

  const hlRust = paint(RS_RE, (m) => {
    if (m[1] !== undefined) return "tok-com";
    if (m[2] !== undefined) return "tok-dec";
    if (m[3] !== undefined) return "tok-str";
    if (m[4] !== undefined) return "tok-kw";
    if (m[5] !== undefined) return "tok-num";
    if (m[6] !== undefined) return "tok-typ";
    return "";
  });

  /* ── compiler window ─────────────────────────────────────────────── */

  const ide = $("#ide");
  const ts = $("#ts");
  const tsHl = $("#ts-hl");
  const tsEditor = $("#ts-editor");
  const rustEl = $("#rust");
  const stateEl = $("#ide-state");
  const stateText = $("#ide-state-text");
  const compileInfo = $("#compile-info");
  const mapInfo = $("#map-info");
  const ideDiags = $("#ide-diags");
  const tabButtons = [...document.querySelectorAll(".tab")];

  let current = null;
  let rustText = "";
  let hitLine = null;
  let mapInfoText = "";
  let compileTimer = null;
  let compileSeq = 0;

  function setState(kind, text, title) {
    stateEl.dataset.state = kind;
    stateText.textContent = text;
    if (title) stateEl.title = title;
    else stateEl.removeAttribute("title");
  }

  function setMapInfo(text) {
    mapInfoText = text;
    mapInfo.textContent = text;
  }

  function renderTS(value) {
    const lines = value.split("\n");
    tsHl.innerHTML = lines.map((line, i) => `<span class="tl" data-line="${i + 1}">${hlTS(line)}</span>`).join("");
  }

  function showEditorDiags(list) {
    ideDiags.replaceChildren(...list.map(renderDiagnostic));
    ideDiags.hidden = list.length === 0;
  }

  function setStale(on) {
    rustEl.classList.toggle("stale", on);
    copyButton.disabled = on;
  }

  // lineMap points at the "// L32" tags; the code under a tag belongs to it.
  function spreadLineMap(lines, lineMap) {
    const out = {};
    let tsLine = null;
    let depth = 0;
    lines.forEach((line, i) => {
      const indent = line.length - line.trimStart().length;
      const mapped = lineMap[String(i + 1)];
      if (mapped) {
        tsLine = mapped;
        depth = indent;
      } else if (line.trim() === "" || indent < depth || line.trim() === "Ok(())") {
        tsLine = null;
      }
      if (tsLine !== null) out[String(i + 1)] = tsLine;
    });
    return out;
  }

  function renderRust(rust, lineMap) {
    const lines = rust.split("\n");
    const spread = spreadLineMap(lines, lineMap);
    const spans = lines.map((line, i) => {
      const n = String(i + 1);
      const tsLine = spread[n];
      const cls = tsLine ? "rl has-map" : "rl";
      const attr = tsLine ? ` data-ts="${tsLine}"` : "";
      return `<span class="${cls}" data-line="${n}"${attr}>${hlRust(line)}</span>`;
    });
    rustEl.innerHTML = spans.join("");
  }

  function selectTab(id) {
    for (const button of tabButtons) {
      const on = button.dataset.example === id;
      button.setAttribute("aria-selected", String(on));
      button.tabIndex = on ? 0 : -1;
    }
  }

  function setExample(id) {
    const example = DATA.examples.find((item) => item.id === id);
    if (!example) return;
    current = id;
    ts.value = example.source;
    rustText = example.rust;
    renderTS(example.source);
    renderRust(example.rust, example.lineMap);
    $("#ts-file").textContent = example.file;
    $("#rs-file").textContent = `out/${id}/src/lib.rs`;
    compileInfo.textContent = "precompiled";
    setMapInfo(`line map: ${Object.keys(example.lineMap).length} lines`);
    setState("ok", "ok");
    showEditorDiags([]);
    setStale(false);
    clearHot();
    clearHit();
    selectTab(id);
    startAtFirstMapped(example);
  }

  // Start both panes on the first mapped function instead of the file header.
  function startAtFirstMapped(example) {
    const first = Math.min(...Object.keys(example.lineMap).map(Number));
    if (!Number.isFinite(first)) return;
    scrollPane(tsEditor, tsHl.querySelector(`.tl[data-line="${example.lineMap[String(first)]}"]`), true);
    scrollPane(rustEl, rustEl.querySelector(`.rl[data-line="${first}"]`), true);
  }

  // Compact view only: brings a line into its own pane without moving the page. The final scroll
  // lands on a line boundary so the first visible row is not cut in half.
  function scrollPane(pane, el, force) {
    if (!el) return;
    const top = el.getBoundingClientRect().top - pane.getBoundingClientRect().top;
    if (!force && top >= 0 && top + el.offsetHeight <= pane.clientHeight) return;
    const first = pane.querySelector(".tl, .rl");
    const pad = first ? first.getBoundingClientRect().top - pane.getBoundingClientRect().top + pane.scrollTop : 0;
    const line = parseFloat(getComputedStyle(el).lineHeight) || 20;
    const raw = pane.scrollTop + top - pane.clientHeight / 3;
    pane.scrollTop = Math.max(0, Math.round((raw - pad) / line) * line + pad);
  }

  let hotRl = null;

  function clearHot() {
    if (!hotRl) return;
    hotRl.classList.remove("hot");
    hotRl = null;
  }

  function clearHit() {
    if (hitLine === null) return;
    const el = tsHl.querySelector(`.tl[data-line="${hitLine}"]`);
    if (el) el.classList.remove("hit");
    hitLine = null;
  }

  function showTsLine(line) {
    if (line === hitLine) return;
    clearHit();
    const el = tsHl.querySelector(`.tl[data-line="${line}"]`);
    if (!el) return;
    el.classList.add("hit");
    hitLine = line;
    if (ide.classList.contains("compact")) scrollPane(tsEditor, el, false);
  }

  function clearMapInfo() {
    if (mapInfo.textContent !== mapInfoText) mapInfo.textContent = mapInfoText;
  }

  rustEl.addEventListener("mouseover", (event) => {
    const rl = event.target.closest && event.target.closest(".rl[data-ts]");
    if (rl) {
      if (hotRl !== rl) {
        clearHot();
        hotRl = rl;
        rl.classList.add("hot");
      }
      showTsLine(Number(rl.dataset.ts));
      mapInfo.textContent = `Rust ${rl.dataset.line} is TypeScript ${rl.dataset.ts}`;
    } else {
      clearHot();
      clearHit();
      clearMapInfo();
    }
  });
  rustEl.addEventListener("mouseleave", () => {
    clearHot();
    clearHit();
    clearMapInfo();
  });

  rustEl.addEventListener("click", (event) => {
    const rl = event.target.closest && event.target.closest(".rl[data-ts]");
    if (!rl) return;
    const line = Number(rl.dataset.ts);
    const before = ts.value.split("\n").slice(0, line - 1).join("\n");
    const pos = before.length + (line > 1 ? 1 : 0);
    ts.focus({ preventScroll: true });
    ts.setSelectionRange(pos, pos);
    showTsLine(line);
    const target = tsHl.querySelector(`.tl[data-line="${line}"]`);
    if (target && !ide.classList.contains("compact")) target.scrollIntoView({ block: "center" });
  });

  ts.addEventListener("input", () => {
    clearHot();
    clearHit();
    renderTS(ts.value);
    setState("busy", "compiling…");
    clearTimeout(compileTimer);
    compileTimer = setTimeout(compile, 220);
  });

  async function compile() {
    const seq = ++compileSeq;
    ide.dataset.busy = "1";
    const started = performance.now();
    try {
      const compiler = await loadCompiler();
      if (seq !== compileSeq) return;
      const outcome = compiler.checkSource(ts.value, "live.ts");
      const errors = outcome.diagnostics.filter((d) => d.severity === "error");
      const warnings = outcome.diagnostics.filter((d) => d.severity === "warning");
      if (outcome.ir && errors.length === 0) {
        const emitted = compiler.emitRust(outcome.ir);
        rustText = emitted.rust;
        renderRust(emitted.rust, emitted.lineMap);
        setMapInfo(`line map: ${Object.keys(emitted.lineMap).length} lines`);
      }
      const ms = Math.max(1, Math.round(performance.now() - started));
      const failed = errors.length > 0;
      compileInfo.textContent = failed ? "not compiled" : `compiled in ${ms} ms`;
      showEditorDiags([...errors, ...warnings]);
      setStale(failed);
      if (errors.length > 0) {
        setState("error", `${errors.length} error${errors.length === 1 ? "" : "s"}`, errors.map((d) => `${d.code}: ${d.message}`).join("\n"));
      } else if (warnings.length > 0) {
        setState("warn", `${warnings.length} warning${warnings.length === 1 ? "" : "s"}`, warnings.map((d) => `${d.code}: ${d.message}`).join("\n"));
      } else {
        setState("ok", "ok");
      }
    } catch {
      setState("error", "compiler unavailable");
    } finally {
      if (seq === compileSeq) ide.dataset.busy = "0";
    }
  }

  /* ── compact / full file toggle ──────────────────────────────────── */

  const toggle = $("#ide-toggle");
  function setCompact(on) {
    ide.classList.toggle("compact", on);
    toggle.setAttribute("aria-pressed", String(on));
    toggle.textContent = on ? "Full file" : "Compact view";
    toggle.title = on ? "Show the whole file" : "Fit the panels to the screen";
  }
  toggle.addEventListener("click", () => setCompact(!ide.classList.contains("compact")));
  // Start compact everywhere: in the full view the Rust runs far past the TypeScript, so a hovered
  // line and its source are not on screen together.
  setCompact(true);

  /* ── tabs ────────────────────────────────────────────────────────── */

  for (const button of tabButtons) {
    button.addEventListener("click", () => setExample(button.dataset.example));
    button.addEventListener("keydown", (event) => {
      if (event.key !== "ArrowRight" && event.key !== "ArrowLeft") return;
      event.preventDefault();
      const index = tabButtons.indexOf(button);
      const next = tabButtons[(index + (event.key === "ArrowRight" ? 1 : -1) + tabButtons.length) % tabButtons.length];
      next.focus();
      setExample(next.dataset.example);
    });
  }

  /* ── copy ────────────────────────────────────────────────────────── */

  const copyButton = $("#copy-rust");
  copyButton.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(rustText);
      copyButton.textContent = "Copied";
      setTimeout(() => {
        copyButton.textContent = "Copy Rust";
      }, 1200);
    } catch {
      copyButton.textContent = "Copy failed";
      setTimeout(() => {
        copyButton.textContent = "Copy Rust";
      }, 1200);
    }
  });

  $("#edit-example").addEventListener("click", () => {
    ts.focus();
  });

  /* ── compiler loader (lazy) ──────────────────────────────────────── */

  let compilerPromise = null;
  function loadCompiler() {
    if (window.TsorobanCompiler) return Promise.resolve(window.TsorobanCompiler);
    if (!compilerPromise) {
      compilerPromise = new Promise((resolve, reject) => {
        const script = document.createElement("script");
        script.src = "assets/compiler.js?v=3";
        script.onload = () => resolve(window.TsorobanCompiler);
        script.onerror = () => reject(new Error("compiler failed to load"));
        document.head.appendChild(script);
      });
    }
    return compilerPromise;
  }

  /* ── security cases ──────────────────────────────────────────────── */

  const TOKEN_CLIENT = `@client
export interface Token {
  transfer(from: Address, to: Address, amount: i128): void;
}
`;

  const CASES = {
    owner: {
      file: "cases/owner.ts",
      note: "Anyone can take the owner seat, and pay() sends the contract's own funds to whoever the owner says.",
      source: `${TOKEN_CLIENT}@error
export enum Error { NotOwner = 1 }

@contract
export class Vault {
  @instance tk: Address;
  @instance owner: Address;
  @instance balance: i128;

  @constructor
  init(tk: Address, owner: Address): void {
    this.tk = tk;
    this.owner = owner;
    this.balance = 0n;
  }

  @public
  setOwner(o: Address): void {
    o.requireAuth();
    this.owner = o;
  }

  pay(to: Address, x: i128): void {
    this.owner.requireAuth();
    if (x > this.balance) throw Error.NotOwner;
    this.balance = this.balance - x;
    tokenTransfer(this.tk, contractAddress(), to, x);
  }
}
`,
    },
    noDebit: {
      file: "cases/noDebit.ts",
      note: "The balance is read and checked, never written back. Every call can withdraw the same balance again.",
      source: `${TOKEN_CLIENT}@error
export enum Error { Insufficient = 1 }

@contract
export class Vault {
  @instance tk: Address;
  @persistent bal: Map<Address, i128>;

  @constructor
  init(tk: Address): void {
    this.tk = tk;
  }

  @public
  withdraw(who: Address, x: i128): i128 {
    who.requireAuth();
    const b: i128 = this.bal.get(who) ?? 0n;
    if (b < x) throw Error.Insufficient;
    tokenTransfer(this.tk, contractAddress(), who, x);
    return b - x;
  }
}
`,
    },
    credit: {
      file: "cases/credit.ts",
      note: "The set() writes the checked balance plus the amount back. That is a credit, not a debit.",
      source: `${TOKEN_CLIENT}@error
export enum Error { Insufficient = 1 }

@contract
export class Vault {
  @instance tk: Address;
  @persistent bal: Map<Address, i128>;

  @constructor
  init(tk: Address): void {
    this.tk = tk;
  }

  @public
  withdraw(who: Address, x: i128): i128 {
    who.requireAuth();
    const b: i128 = this.bal.get(who) ?? 0n;
    if (b < x) throw Error.Insufficient;
    const nb: i128 = b + x;
    this.bal.set(who, nb);
    tokenTransfer(this.tk, contractAddress(), who, x);
    return nb;
  }
}
`,
    },
  };

  const caseButtons = [...document.querySelectorAll(".case")];
  const caseCode = $("#case-code");
  const caseFile = $("#case-file");
  const caseNote = $("#case-note");
  const diagsEl = $("#diags");
  const diagCount = $("#diag-count");
  let activeCase = null;
  let caseSeq = 0;

  function renderDiagnostic(diagnostic) {
    const wrap = document.createElement("div");
    wrap.className = "diag";
    wrap.dataset.severity = diagnostic.severity;
    const top = document.createElement("div");
    top.className = "diag-top";
    const code = document.createElement("span");
    code.className = "diag-code";
    code.textContent = diagnostic.code;
    const sev = document.createElement("span");
    sev.className = "diag-sev";
    sev.textContent = `${diagnostic.severity}, line ${diagnostic.line}`;
    top.append(code, sev);
    const message = document.createElement("p");
    message.className = "diag-msg";
    message.textContent = diagnostic.message;
    wrap.append(top, message);
    return wrap;
  }

  async function runCase(name) {
    const item = CASES[name];
    if (!item) return;
    const seq = ++caseSeq;
    diagsEl.textContent = "";
    diagCount.textContent = "";
    const pending = document.createElement("p");
    pending.className = "diag-clean";
    pending.textContent = "compiling…";
    diagsEl.append(pending);
    try {
      const compiler = await loadCompiler();
      if (seq !== caseSeq) return;
      const outcome = compiler.checkSource(item.source, item.file);
      diagsEl.textContent = "";
      if (outcome.diagnostics.length === 0) {
        const clean = document.createElement("p");
        clean.className = "diag-clean";
        clean.textContent = "ok, no diagnostics";
        diagsEl.append(clean);
        diagCount.textContent = "0 diagnostics";
        return;
      }
      for (const diagnostic of outcome.diagnostics) diagsEl.append(renderDiagnostic(diagnostic));
      diagCount.textContent = `${outcome.diagnostics.length} diagnostic${outcome.diagnostics.length === 1 ? "" : "s"}`;
    } catch {
      diagsEl.textContent = "";
      const failed = document.createElement("p");
      failed.className = "diag-clean";
      failed.textContent = "compiler unavailable";
      diagsEl.append(failed);
    }
  }

  function showCase(name) {
    const item = CASES[name];
    if (!item) return;
    activeCase = name;
    caseFile.textContent = item.file;
    caseNote.textContent = item.note;
    caseCode.innerHTML = item.source.split("\n").map(hlTS).join("\n");
    for (const button of caseButtons) {
      button.setAttribute("aria-pressed", String(button.dataset.case === name));
    }
    runCase(name);
  }

  for (const button of caseButtons) {
    button.addEventListener("click", () => showCase(button.dataset.case));
  }

  /* ── testnet ledger ──────────────────────────────────────────────── */

  function renderLedger() {
    const body = $("#ledger-body");
    if (!body || !Array.isArray(DATA.contracts)) return;
    const fragment = document.createDocumentFragment();
    for (const item of DATA.contracts) {
      const row = document.createElement("tr");
      const name = document.createElement("td");
      name.className = "ledger-name";
      name.textContent = item.name;
      const size = document.createElement("td");
      size.className = "ledger-size";
      size.textContent = `${item.bytes.toLocaleString("en-US")} B`;
      const cell = document.createElement("td");
      cell.className = "ledger-cid";
      const link = document.createElement("a");
      link.href = `https://stellar.expert/explorer/testnet/contract/${item.contract}`;
      link.target = "_blank";
      link.rel = "noopener";
      link.textContent = item.contract;
      link.setAttribute("aria-label", `Open ${item.name} in stellar.expert`);
      const sha = document.createElement("span");
      sha.className = "sha";
      sha.textContent = item.sha256;
      cell.append(link, sha);
      row.append(name, size, cell);
      fragment.append(row);
    }
    body.append(fragment);
  }

  /* ── init ────────────────────────────────────────────────────────── */

  setExample(DATA.examples[0].id);
  showCase("owner");
  renderLedger();

  // Web fonts change the wrap points; once they are in, re-align the panes on the first mapped line.
  if (document.fonts && document.fonts.ready) {
    document.fonts.ready.then(() => {
      const example = DATA.examples.find((item) => item.id === current);
      if (example && ide.classList.contains("compact")) startAtFirstMapped(example);
    });
  }

  const start = () => loadCompiler().catch(() => {});
  if ("requestIdleCallback" in window) window.requestIdleCallback(start, { timeout: 2000 });
  else setTimeout(start, 600);
})();
