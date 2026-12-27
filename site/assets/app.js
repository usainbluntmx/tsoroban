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
  const gutter = $("#gutter");
  const rustEl = $("#rust");
  const tsHit = $("#ts-hit");
  const stateEl = $("#ide-state");
  const stateText = $("#ide-state-text");
  const compileInfo = $("#compile-info");
  const mapInfo = $("#map-info");
  const ideDiags = $("#ide-diags");
  const tabButtons = [...document.querySelectorAll(".tab")];

  const LH = parseFloat(getComputedStyle(ts).lineHeight) || 20.6;
  const PADY = parseFloat(getComputedStyle(ts).paddingTop) || 12;

  let current = null;
  let rustText = "";
  let hitLine = null;
  let compileTimer = null;
  let compileSeq = 0;

  function setState(kind, text, title) {
    stateEl.dataset.state = kind;
    stateText.textContent = text;
    if (title) stateEl.title = title;
    else stateEl.removeAttribute("title");
  }

  function renderTS(value) {
    const lines = value.split("\n");
    tsHl.innerHTML = lines.map(hlTS).join("\n");
    gutter.innerHTML = lines.map((_, i) => `<span class="gl" data-line="${i + 1}">${i + 1}</span>`).join("");
    syncScroll();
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

  function syncScroll() {
    tsHl.scrollTop = ts.scrollTop;
    tsHl.scrollLeft = ts.scrollLeft;
    gutter.scrollTop = ts.scrollTop;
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
    mapInfo.textContent = `line map: ${Object.keys(example.lineMap).length} lines`;
    setState("ok", "ok");
    showEditorDiags([]);
    setStale(false);
    selectTab(id);
    // Start both panes on the first mapped function instead of the file header.
    const mapped = Object.keys(example.lineMap).map(Number).sort((a, b) => a - b);
    const first = mapped[0];
    ts.scrollTop = first === undefined ? 0 : Math.max(0, example.lineMap[String(first)] - 5) * LH + PADY;
    rustEl.scrollTop = first === undefined ? 0 : Math.max(0, first - 5) * LH + PADY;
    syncScroll();
  }

  let hotRl = null;

  function clearHot() {
    if (!hotRl) return;
    hotRl.classList.remove("hot");
    hotRl = null;
  }

  function clearHit() {
    if (hitLine === null) return;
    tsHit.classList.remove("on");
    const g = gutter.querySelector(`.gl[data-line="${hitLine}"]`);
    if (g) g.classList.remove("hit");
    hitLine = null;
  }

  function showTsLine(line) {
    clearHit();
    const top = PADY + (line - 1) * LH - ts.scrollTop;
    const g = gutter.querySelector(`.gl[data-line="${line}"]`);
    if (g) g.classList.add("hit");
    hitLine = line;
    if (top < PADY - LH || top > PADY + ts.clientHeight) return;
    tsHit.style.top = `${top}px`;
    tsHit.classList.add("on");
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
    } else {
      clearHot();
      clearHit();
    }
  });
  rustEl.addEventListener("mouseleave", () => {
    clearHot();
    clearHit();
  });

  rustEl.addEventListener("click", (event) => {
    const rl = event.target.closest && event.target.closest(".rl[data-ts]");
    if (!rl) return;
    const line = Number(rl.dataset.ts);
    ts.focus({ preventScroll: true });
    ts.scrollTop = Math.max(0, (line - 4) * LH + PADY);
    ts.setSelectionRange(ts.value.split("\n").slice(0, line - 1).join("\n").length + (line > 1 ? 1 : 0), ts.value.split("\n").slice(0, line - 1).join("\n").length + (line > 1 ? 1 : 0));
    syncScroll();
    showTsLine(line);
  });

  ts.addEventListener("scroll", syncScroll);

  ts.addEventListener("input", () => {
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
        mapInfo.textContent = `line map: ${Object.keys(emitted.lineMap).length} lines`;
      }
      const ms = Math.max(1, Math.round(performance.now() - started));
      const failed = errors.length > 0;
      compileInfo.textContent = failed ? "not compiled, Rust is from the last valid version" : `compiled in ${ms} ms`;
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
        script.src = "assets/compiler.js?v=2";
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

  const start = () => loadCompiler().catch(() => {});
  if ("requestIdleCallback" in window) window.requestIdleCallback(start, { timeout: 2000 });
  else setTimeout(start, 600);
})();
