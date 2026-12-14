(() => {
  if (window.__plume) {
    window.__plume.toggle();
    return;
  }

  const SKIP = new Set([
    "SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "CODE", "PRE", "KBD", "SAMP", "TEXTAREA", "INPUT",
    "SELECT", "OPTION", "BUTTON", "LABEL", "SVG", "MATH", "CANVAS", "IFRAME", "NAV", "PLUME-TR", "PLUME-STATUS",
  ]);
  const SKIP_ROLES = new Set(["navigation", "menu", "menubar", "tablist", "toolbar", "search", "banner", "contentinfo"]);
  const MAX_CHARS = 4000;
  const MAX_SEGMENTS = 30;
  const MAX_PARALLEL = 3;
  const t = (k) => chrome.i18n.getMessage(k);

  let active = false;
  let blocks = new Map();
  let queue = [];
  let running = 0;
  let done = 0;
  let requested = 0;
  let lastError = null;
  let flushTimer = null;
  let scanTimer = null;
  let io = null;
  let mo = null;
  let status = null;

  const displayCache = new WeakMap();
  function isInline(el) {
    let d = displayCache.get(el);
    if (d === undefined) {
      d = getComputedStyle(el).display;
      displayCache.set(el, d);
    }
    return d.startsWith("inline") && d !== "inline-block" || d === "contents";
  }

  function skipped(el) {
    for (let e = el; e && e !== document.body; e = e.parentElement) {
      if (SKIP.has(e.tagName.toUpperCase())) return true;
      if (SKIP_ROLES.has(e.getAttribute("role"))) return true;
      if (e.isContentEditable || e.getAttribute("translate") === "no" || e.classList.contains("notranslate")) return true;
    }
    return false;
  }

  function blockOf(el) {
    let e = el;
    while (e.parentElement && e !== document.body && isInline(e)) e = e.parentElement;
    return e;
  }

  // Quand la page déclare son contenu principal, menus et barres latérales restent tels quels.
  function root() {
    const main = document.querySelector("main, [role=main]");
    if (main) return main;
    const articles = document.querySelectorAll("article");
    return articles.length === 1 ? articles[0] : document.body;
  }

  function scan() {
    const walker = document.createTreeWalker(root(), NodeFilter.SHOW_TEXT);
    const found = new Map();
    const checked = new WeakMap();
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const parent = n.parentElement;
      if (!parent) continue;
      let ok = checked.get(parent);
      if (ok === undefined) {
        ok = !skipped(parent);
        checked.set(parent, ok);
      }
      if (!ok) continue;
      const block = blockOf(parent);
      if (blocks.has(block)) continue;
      if (!found.has(block)) found.set(block, []);
      found.get(block).push(n);
    }
    for (const [block, nodes] of found) {
      const text = nodes.map((n) => n.nodeValue).join("").replace(/\s+/g, " ").trim();
      if (text.length < 2 || !/\p{L}/u.test(text) || block.getClientRects().length === 0) continue;
      // Pastilles et liens d'interface (« [modifier] », badges) : une traduction dedans casse la mise en page.
      if (getComputedStyle(block).display.startsWith("inline-")) continue;
      if (text.length < 20 && [...block.children].some((c) => !isInline(c))) continue;
      blocks.set(block, { text, last: nodes[nodes.length - 1], state: "new" });
      io.observe(block);
    }
  }

  function insert(block, info, translation) {
    const tr = (translation || "").trim();
    if (!tr || tr.replace(/\s+/g, " ") === info.text) return;
    const el = document.createElement("plume-tr");
    el.setAttribute("translate", "no");
    el.textContent = tr;
    let anchor = info.last;
    while (anchor.parentNode && anchor.parentNode !== block) anchor = anchor.parentNode;
    let next = anchor.parentNode === block ? anchor.nextSibling : null;
    while (next && !(next.nodeType === Node.ELEMENT_NODE && !isInline(next))) next = next.nextSibling;
    block.insertBefore(el, next);
  }

  function schedule() {
    if (!flushTimer) flushTimer = setTimeout(flush, 60);
  }

  function flush() {
    flushTimer = null;
    while (active && running < MAX_PARALLEL && queue.length) {
      const batch = [];
      let size = 0;
      while (queue.length && batch.length < MAX_SEGMENTS) {
        const info = blocks.get(queue[0]);
        if (batch.length && size + info.text.length > MAX_CHARS) break;
        batch.push(queue.shift());
        size += info.text.length;
      }
      send(batch);
    }
    render();
  }

  function send(batch) {
    running++;
    const segments = batch.map((b) => blocks.get(b).text);
    const finish = (res) => {
      running--;
      if (!active) return;
      const list = Array.isArray(res?.translations) ? res.translations : null;
      if (!list) lastError = res?.error || t("error");
      batch.forEach((b, i) => {
        const info = blocks.get(b);
        if (!info) return;
        info.state = list ? "done" : "error";
        if (list && b.isConnected) insert(b, info, list[i]);
      });
      done += batch.length;
      flush();
    };
    try {
      chrome.runtime.sendMessage({ type: "plume-translate", segments }, (res) => {
        if (chrome.runtime.lastError) finish({ error: chrome.runtime.lastError.message });
        else finish(res);
      });
    } catch (e) {
      finish({ error: String(e.message || e) });
    }
  }

  function render() {
    if (!active) return;
    if (!status) {
      status = document.createElement("plume-status");
      const root = status.attachShadow({ mode: "open" });
      root.innerHTML = `
        <style>
          :host { all: initial; position: fixed; right: 16px; bottom: 16px; z-index: 2147483647; }
          .box { display: flex; align-items: center; gap: 10px; max-width: 360px; padding: 8px 10px 8px 12px;
                 border-radius: 10px; background: rgba(30,30,32,.92); color: #fff; box-shadow: 0 4px 18px rgba(0,0,0,.25);
                 font: 13px/1.35 -apple-system, BlinkMacSystemFont, sans-serif; }
          .msg { flex: 1; }
          .err { color: #ffb4a8; }
          button { all: unset; cursor: pointer; padding: 3px 8px; border-radius: 6px; background: rgba(255,255,255,.14); white-space: nowrap; }
          button:hover { background: rgba(255,255,255,.24); }
          .close { padding: 3px 6px; background: none; opacity: .7; }
        </style>
        <div class="box"><span class="msg"></span><button class="remove"></button><button class="close">✕</button></div>`;
      root.querySelector(".remove").textContent = t("remove");
      root.querySelector(".remove").onclick = stop;
      root.querySelector(".close").onclick = () => { status.style.display = "none"; };
      document.documentElement.appendChild(status);
    }
    const msg = status.shadowRoot.querySelector(".msg");
    msg.classList.toggle("err", !!lastError);
    if (lastError) msg.textContent = `Plume : ${lastError}`;
    else if (running || queue.length) msg.textContent = `Plume · ${t("translating")} ${done}/${requested}`;
    else msg.textContent = `Plume · ${t("done")}`;
  }

  function start() {
    active = true;
    lastError = null;
    io = new IntersectionObserver((entries) => {
      for (const e of entries) {
        if (!e.isIntersecting) continue;
        io.unobserve(e.target);
        const info = blocks.get(e.target);
        if (info?.state !== "new") continue;
        info.state = "queued";
        queue.push(e.target);
        requested++;
      }
      schedule();
    }, { rootMargin: "800px 0px" });
    mo = new MutationObserver((records) => {
      const ours = records.every((r) => [...r.addedNodes].every((n) => n.nodeName === "PLUME-TR" || n.nodeName === "PLUME-STATUS"));
      if (ours) return;
      clearTimeout(scanTimer);
      scanTimer = setTimeout(scan, 800);
    });
    mo.observe(document.body, { childList: true, subtree: true });
    scan();
    render();
  }

  function stop() {
    active = false;
    io?.disconnect();
    mo?.disconnect();
    clearTimeout(scanTimer);
    clearTimeout(flushTimer);
    flushTimer = null;
    document.querySelectorAll("plume-tr").forEach((e) => e.remove());
    status?.remove();
    status = null;
    blocks = new Map();
    queue = [];
    done = requested = 0;
  }

  window.__plume = { toggle: () => (active ? stop() : start()) };
  start();
})();
