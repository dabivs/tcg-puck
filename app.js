// TCG Puck companion app. Talks to a puck over USB (Web Serial) using the
// text protocol in the firmware's src/usbapi.cpp, and flashes firmware with
// esptool-js. Works in Chrome / Edge on a computer.

const APP_VERSION = "1.2.1";
const ESPTOOL_URL = "https://cdn.jsdelivr.net/npm/esptool-js@0.6.0/bundle.js";

const PLAYER_COLORS = ["#2DD4BF", "#A78BFA", "#FBBF24", "#F472B6"];
const ASPECTS = [
  { name: "Command", color: "#41AD49" },
  { name: "Vigilance", color: "#6694CE" },
  { name: "Cunning", color: "#FDB933" },
  { name: "Aggression", color: "#D2232A" },
];
const SLOTS = [...ASPECTS, { name: "Other games", color: "#3a434d" }];
const RING_SWATCHES = [-1, 0x2DD4BF, 0xA78BFA, 0xFBBF24, 0xF472B6, 0x60A5FA, 0x4ADE80, 0xF87171, 0xFFFFFF];
const BOARD_NAMES = { knob: "Knob 1.8\"", lcd185: "Round 1.85\"", lcd28: "Rectangle 2.8\"" };
// Same as GAME_TEMPLATES in the firmware (src/game.cpp).
const TEMPLATES = [
  ["Magic", 20, 1, 0, 0, []], ["Commander", 40, 1, 0, 1, []], ["2-Headed Giant", 30, 1, 0, 0, []],
  ["Brawl", 25, 1, 0, 0, []], ["Oathbreaker", 20, 1, 0, 0, []], ["Yu-Gi-Oh!", 8000, 50, 0, 0, []],
  ["Rush Duel", 4000, 50, 0, 0, []], ["FaB Classic", 40, 1, 1, 0, []], ["FaB Blitz", 20, 1, 1, 0, []],
  ["Star Wars Unlimited", 30, 1, 1, 0, [30, 28, 27, 25]], ["Twin Suns", 30, 1, 1, 0, [30, 28, 27, 25]],
  ["Custom", 20, 1, 0, 0, []],
].map(([name, start, step, pp, cmd, opts]) => ({ name, start, step, per_player: pp, cmd, opts: [...opts, 0, 0, 0, 0].slice(0, 4) }));

const $ = (id) => document.getElementById(id);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ------------------------------------------------------------------ toast --
let toastTimer;
function toast(msg, bad = false) {
  const t = $("toast");
  t.textContent = msg;
  t.className = bad ? "bad" : "";
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), bad ? 5000 : 2500);
}

// ------------------------------------------------------------- serial link --
class PuckLink {
  constructor(port) {
    this.port = port;
    this.waiters = [];
    this.queue = Promise.resolve();
    this.closed = false;
  }
  async open() {
    await this.port.open({ baudRate: 115200, bufferSize: 65536 });
    // Keep both lines low so opening the port doesn't reset the puck.
    try { await this.port.setSignals({ dataTerminalReady: false, requestToSend: false }); } catch (e) {}
    this.writer = this.port.writable.getWriter();
    this.reader = this.port.readable.getReader();
    this.readLoop();
  }
  async readLoop() {
    const dec = new TextDecoder();
    let buf = "";
    try {
      for (;;) {
        const { value, done } = await this.reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let i;
        while ((i = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, i).replace(/\r$/, "");
          buf = buf.slice(i + 1);
          if (line.startsWith("@") && this.waiters.length) this.waiters.shift()(line.slice(1));
        }
      }
    } catch (e) { /* port gone */ }
    this.closed = true;
    this.waiters.splice(0).forEach((w) => w(null));
    onLinkLost(this);
  }
  // Sends one command line, resolves with the reply (without '@').
  send(cmd, timeout = 3000) {
    const run = async () => {
      if (this.closed) throw new Error("not connected");
      const reply = new Promise((resolve, reject) => {
        const t = setTimeout(() => {
          const k = this.waiters.indexOf(done);
          if (k >= 0) this.waiters.splice(k, 1);
          reject(new Error("no answer from the puck"));
        }, timeout);
        const done = (line) => { clearTimeout(t); line === null ? reject(new Error("puck disconnected")) : resolve(line); };
        this.waiters.push(done);
      });
      await this.writer.write(new TextEncoder().encode("?" + cmd + "\n"));
      const r = await reply;
      if (r.startsWith("err")) throw new Error("puck said: " + r.slice(4));
      return r;
    };
    const p = this.queue.then(run, run);
    this.queue = p.catch(() => {});
    return p;
  }
  async json(cmd, name) {
    const r = await this.send(cmd);
    if (!r.startsWith(name + " ")) throw new Error("unexpected answer: " + r.slice(0, 40));
    return JSON.parse(r.slice(name.length + 1));
  }
  async close() {
    this.closed = true;
    try { await this.reader.cancel(); } catch (e) {}
    try { this.reader.releaseLock(); } catch (e) {}
    try { this.writer.releaseLock(); } catch (e) {}
    try { await this.port.close(); } catch (e) {}
  }
}

// ------------------------------------------------------------------ state --
let link = null;
let hello = null;
let st = null;            // @state from the puck
let games = [];           // editable copy of st.games
let gamesDirty = false;
let manifest = null;
let channel = localStorage.getItem("fwChannel") === "beta" ? "beta" : "stable";
const fwBase = () => (channel === "beta" ? "firmware/beta/" : "firmware/");
let busy = false;

function boardName(b) { return BOARD_NAMES[b] || b; }
function isSwuGame(g) { return g && (g.name === "Star Wars Unlimited" || g.name === "Twin Suns"); }
function currentGame() { return st && st.games[st.game]; }
function playerColor(p) {
  return isSwuGame(currentGame()) ? ASPECTS[st.aspects[p] % 4].color : PLAYER_COLORS[p];
}
function playerName(p) { return (st && st.names[p]) || `Player ${p + 1}`; }

// --------------------------------------------------------------- connect --
async function connect(port, quiet = false) {
  if (link) await disconnect();
  const l = new PuckLink(port);
  try {
    await l.open();
  } catch (e) {
    if (!quiet) toast("Couldn't open the puck's USB port. Is VS Code's serial monitor using it?", true);
    return false;
  }
  link = l;
  for (let i = 0; i < 6; i++) {
    try { hello = await link.json("hello", "hello"); break; } catch (e) { await sleep(700); }
  }
  if (!hello) {
    if (!quiet) toast("The puck didn't answer. It may need firmware 1.4.0 or newer — use Install on the Update tab.", true);
    await l.close();
    link = null;
    renderAll();
    return false;
  }
  await refresh();
  link.send("id").catch(() => {});
  toast(`Connected to ${boardName(hello.board)}`);
  return true;
}

async function refresh() {
  st = await link.json("get", "state");
  games = st.games.map((g) => ({ ...g, opts: [...g.opts] }));
  gamesDirty = false;
  renderAll();
}

async function disconnect() {
  const l = link;
  link = null; hello = null; st = null;
  if (l) await l.close();
  renderAll();
}

function onLinkLost(l) {
  if (l !== link || busy) return;
  link = null; hello = null; st = null;
  renderAll();
  toast("Puck disconnected", true);
}

async function set(key, value) {
  if (!link) return;
  try {
    await link.send(`set ${key} ${value}`);
    st = await link.json("get", "state");
    if (!gamesDirty) games = st.games.map((g) => ({ ...g, opts: [...g.opts] }));
    renderAll();
  } catch (e) { toast(e.message, true); }
}

// ---------------------------------------------------------------- render --
function renderAll() {
  const on = !!(link && st);
  $("btnConnect").textContent = on ? "Connect a different puck" : "Connect puck";
  $("btnIdentify").disabled = !on;
  $("btnDisconnect").disabled = !on;
  document.querySelectorAll(".tab:not(#tab-update) .layout").forEach((el) => el.classList.toggle("disabled-all", !on));
  const card = $("puckCard");
  if (on) {
    card.classList.remove("empty");
    card.innerHTML = `<div class="dot" style="background:${playerColor(st.seat)}">P${st.seat + 1}</div>
      <div class="grow"><div class="t">${esc(boardName(hello.board))}</div>
      <div class="s">v${esc(hello.fw)} · ${hello.usb ? "on USB" : "battery"} ${hello.bat}%</div></div>`;
    $("puckTitle").textContent = `${boardName(hello.board)} · ${playerName(st.seat)}`;
    $("puckSub").textContent = `Playing ${currentGame() ? currentGame().name : "–"} · firmware ${hello.fw}`;
  } else {
    card.classList.add("empty");
    card.innerHTML = `<div class="dot">–</div><div class="grow"><div class="t">No puck connected</div><div class="s">Plug a puck in with USB</div></div>`;
    $("puckTitle").textContent = "Welcome";
    $("puckSub").textContent = "Connect a puck with its USB cable to edit games, settings and backgrounds, or to update it.";
  }
  document.querySelectorAll(".knob-only").forEach((el) => (el.hidden = !(on && hello.knob)));
  document.querySelectorAll(".lcd28-only").forEach((el) => (el.hidden = !(on && hello.board === "lcd28")));
  if (on) { renderGames(); renderSettings(); renderPlayers(); renderTiles(); renderEditorFrame(); }
  renderUpdate();
}

function esc(s) { return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])); }

// ----------------------------------------------------------------- games --
function renderGames() {
  const tb = $("gameRows");
  tb.innerHTML = "";
  games.forEach((g, i) => {
    const tr = document.createElement("tr");
    if (!gamesDirty && i === st.game) tr.className = "playing";
    tr.innerHTML = `
      <td><button class="icon play" title="${gamesDirty ? "Send your changes first" : "Play this game"}" ${gamesDirty ? "disabled" : ""}>▶</button></td>
      <td><input type="text" maxlength="23" value="${esc(g.name)}" data-k="name"></td>
      <td><input type="number" min="1" max="99999" value="${g.start}" data-k="start"></td>
      <td><input type="number" min="1" max="1000" value="${g.step}" data-k="step"></td>
      <td><input type="checkbox" class="tog" ${g.per_player ? "checked" : ""} data-k="per_player"></td>
      <td><input type="checkbox" class="tog" ${g.cmd ? "checked" : ""} data-k="cmd"></td>
      <td><input type="text" class="opts" placeholder="e.g. 30,28,25" value="${g.opts.filter((o) => o > 0).join(",")}" data-k="opts" ${g.per_player ? "" : "disabled"}></td>
      <td style="white-space:nowrap"><button class="icon" data-a="up" title="Move up">↑</button><button class="icon" data-a="down" title="Move down">↓</button><button class="icon" data-a="del" title="Remove">✕</button></td>`;
    tr.querySelector(".play").onclick = () => set("game", i);
    tr.querySelectorAll("input").forEach((inp) => {
      inp.onchange = () => {
        const k = inp.dataset.k;
        if (k === "name") g.name = inp.value.replace(/[\r\n]/g, " ").trim().slice(0, 23) || "Game";
        else if (k === "start") g.start = clampInt(inp.value, 1, 99999, 20);
        else if (k === "step") g.step = clampInt(inp.value, 1, 1000, 1);
        else if (k === "per_player" || k === "cmd") g[k] = inp.checked ? 1 : 0;
        else if (k === "opts") g.opts = [...inp.value.split(/[ ,]+/).map((v) => clampInt(v, 0, 99999, 0)).filter((v) => v > 0), 0, 0, 0, 0].slice(0, 4);
        markGamesDirty();
      };
    });
    tr.querySelectorAll("[data-a]").forEach((b) => {
      b.onclick = () => {
        const a = b.dataset.a;
        if (a === "del") { if (games.length <= 1) return toast("A puck needs at least one game", true); games.splice(i, 1); }
        if (a === "up" && i > 0) [games[i - 1], games[i]] = [games[i], games[i - 1]];
        if (a === "down" && i < games.length - 1) [games[i + 1], games[i]] = [games[i], games[i + 1]];
        markGamesDirty();
      };
    });
    tb.appendChild(tr);
  });
  $("gameCount").textContent = `${games.length} of ${st.max_games} games`;
  $("tmplSelect").disabled = games.length >= st.max_games;
  $("btnGamesSend").disabled = !gamesDirty;
  $("btnGamesRevert").disabled = !gamesDirty;
  const cg = currentGame();
  $("playingNow").textContent = cg ? `${cg.name} · ${st.players} player${st.players > 1 ? "s" : ""}` : "–";
  $("setPlayers").value = st.players;
}

function clampInt(v, lo, hi, dflt) {
  const n = parseInt(v, 10);
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : dflt;
}
function markGamesDirty() { gamesDirty = true; renderGames(); }

async function sendGames() {
  try {
    busyOn();
    await link.send("lib begin");
    for (const g of games) {
      const name = g.name.replace(/[\r\n]/g, " ").slice(0, 23);
      await link.send(`lib add ${g.start} ${g.step} ${g.per_player ? 1 : 0} ${g.cmd ? 1 : 0} ${g.opts.join(" ")} ${name}`);
    }
    await link.send("lib end");
    await refresh();
    toast("Games sent to the puck");
  } catch (e) { toast(e.message, true); }
  finally { busyOff(); }
}

// -------------------------------------------------------------- settings --
function seg(id, val, key) {
  const el = $(id);
  el.querySelectorAll("button").forEach((b) => {
    b.classList.toggle("on", String(val) === b.dataset.v);
    b.onclick = () => set(key, b.dataset.v);
  });
}
function tog(id, val, key) {
  const el = $(id);
  el.checked = !!val;
  el.onchange = () => set(key, el.checked ? 1 : 0);
}
function renderSettings() {
  $("setBright").value = st.bright;
  $("brightVal").textContent = st.bright + "%";
  seg("setCount", st.count, "count");
  seg("setKdiv", st.kdiv, "kdiv");
  seg("setGamma", st.gamma || 18, "gamma");
  tog("setDuo", st.duo, "duo");
  tog("setHaptics", st.haptics, "haptics");
  tog("setPsave", st.psave, "psave");
  tog("setLock", st.lock, "lock");
  seg("setLdrop", st.ldrop ?? 60, "ldrop");
  $("setTmin").value = st.tmin;
  const ring = $("setRing");
  ring.innerHTML = "";
  RING_SWATCHES.forEach((c) => {
    const b = document.createElement("button");
    const swu = isSwuGame(currentGame());
    b.className = "sw" + (c < 0 ? " auto" : "") + (st.ring === c ? " on" : "");
    if (c < 0) {
      // Default: follows the player's aspect (SWU) or player color; any swatch overrides it.
      b.textContent = swu ? "Aspect" : "Player";
      b.title = swu ? "Ring follows your selected aspect" : "Ring uses your player color";
      b.style.background = playerColor(st.seat);
    } else {
      b.title = "#" + c.toString(16).padStart(6, "0");
      b.style.background = b.title;
    }
    b.onclick = () => set("ring", c);
    ring.appendChild(b);
  });
  const custom = document.createElement("input");
  custom.type = "color";
  custom.title = "Any color";
  custom.value = st.ring >= 0 ? "#" + st.ring.toString(16).padStart(6, "0") : "#2dd4bf";
  custom.style.cssText = "width:26px;height:26px;border:none;background:none;padding:0;cursor:pointer";
  custom.onchange = () => set("ring", parseInt(custom.value.slice(1), 16));
  ring.appendChild(custom);
}

function renderPlayers() {
  const box = $("playerRows");
  box.innerHTML = "";
  const swu = isSwuGame(currentGame());
  for (let p = 0; p < 4; p++) {
    const row = document.createElement("div");
    row.className = "pr";
    if (p >= st.players) row.style.opacity = 0.45;
    row.innerHTML = `<div class="dot" style="background:${playerColor(p)}">P${p + 1}</div>
      <input type="text" maxlength="12" placeholder="Player ${p + 1}" value="${esc(st.names[p])}">
      ${swu ? `<select>${ASPECTS.map((a, i) => `<option value="${i}" ${st.aspects[p] === i ? "selected" : ""}>${a.name}</option>`).join("")}</select>` : ""}`;
    const inp = row.querySelector("input");
    inp.onchange = () => set("name", `${p} ${inp.value.replace(/[\r\n]/g, " ").trim().slice(0, 12)}`);
    const sel = row.querySelector("select");
    if (sel) sel.onchange = () => set("aspect", `${p} ${sel.value}`);
    box.appendChild(row);
  }
}

// ----------------------------------------------------------- backgrounds --
let edSlot = -1;
let edImg = null;        // HTMLImageElement
let edZoom = 1, edX = 0, edY = 0;

function thumbKey(slot) { return `bg:${hello.board}:${slot}`; }
function renderTiles() {
  const box = $("bgTiles");
  box.innerHTML = "";
  SLOTS.forEach((s, i) => {
    const has = (st.bg.mask >> i) & 1;
    const b = document.createElement("button");
    b.className = "tile" + (i === edSlot ? " sel" : "");
    const th = has ? localStorage.getItem(thumbKey(i)) : null;
    b.style.background = th ? `url(${th}) center/cover` : `linear-gradient(160deg, ${s.color}, #111 140%)`;
    b.innerHTML = `<span>${s.name}</span>${has ? `<div class="badge">On puck</div>` : ""}`;
    b.onclick = () => { edSlot = i; renderTiles(); renderEditorFrame(); };
    box.appendChild(b);
  });
  const mb = (n) => (n / 1048576).toFixed(1);
  $("bgSpace").textContent = `Pictures are ${st.bg.side}×${st.bg.side} on this puck · ${mb(st.bg.total - st.bg.free)} of ${mb(st.bg.total)} MB used`;
}

function renderEditorFrame() {
  const has = edSlot >= 0 && (st.bg.mask >> edSlot) & 1;
  $("edTitle").textContent = edSlot < 0 ? "Choose a slot on the left" : `${SLOTS[edSlot].name} background`;
  $("edDelete").disabled = !has;
  $("edSend").disabled = !edImg || edSlot < 0;
  const wrap = document.querySelector(".preview-wrap");
  wrap.classList.toggle("rect", hello && hello.board === "lcd28");
  const cv = $("edCanvas");
  if (st && cv.width !== st.bg.side) { cv.width = cv.height = st.bg.side; }
  const p = 0;
  $("edOverlay").querySelector(".ov-name").textContent = playerName(p).toUpperCase();
  $("edOverlay").querySelector(".ov-name").style.color = edSlot >= 0 && edSlot < 4 ? ASPECTS[edSlot].color : PLAYER_COLORS[0];
  const g = currentGame();
  $("edOverlay").querySelector(".ov-num").textContent = st ? (st.count ? st.start[p] - st.life[p] : st.life[p]) : (g ? g.start : 30);
  drawEditor();
}

function drawEditor() {
  const cv = $("edCanvas");
  const ctx = cv.getContext("2d");
  const n = cv.width;
  ctx.fillStyle = edSlot >= 0 ? SLOTS[edSlot].color : "#222";
  ctx.fillRect(0, 0, n, n);
  if (edImg) {
    const base = Math.max(n / edImg.width, n / edImg.height) * edZoom;
    const w = edImg.width * base, h = edImg.height * base;
    // keep the picture covering the circle
    edX = Math.min((w - n) / 2, Math.max(-(w - n) / 2, edX));
    edY = Math.min((h - n) / 2, Math.max(-(h - n) / 2, edY));
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(edImg, (n - w) / 2 + edX, (n - h) / 2 + edY, w, h);
  }
  const dim = +$("edDim").value / 100;
  if (dim > 0) { ctx.fillStyle = `rgba(0,0,0,${dim})`; ctx.fillRect(0, 0, n, n); }
}

function setupEditor() {
  $("edFile").onchange = () => {
    const f = $("edFile").files[0];
    if (!f) return;
    const img = new Image();
    img.onload = () => { edImg = img; edZoom = 1; edX = edY = 0; $("edZoom").value = 100; renderEditorFrame(); };
    img.onerror = () => toast("That file isn't a picture this browser can open", true);
    img.src = URL.createObjectURL(f);
    $("edFile").value = "";
  };
  $("edZoom").oninput = () => { edZoom = $("edZoom").value / 100; drawEditor(); };
  $("edDim").oninput = drawEditor;
  const wrap = document.querySelector(".preview-wrap");
  let drag = null;
  wrap.onpointerdown = (e) => { drag = { x: e.clientX, y: e.clientY, ox: edX, oy: edY }; wrap.setPointerCapture(e.pointerId); };
  wrap.onpointermove = (e) => {
    if (!drag) return;
    const k = $("edCanvas").width / wrap.clientWidth;
    edX = drag.ox + (e.clientX - drag.x) * k;
    edY = drag.oy + (e.clientY - drag.y) * k;
    drawEditor();
  };
  wrap.onpointerup = () => (drag = null);
  wrap.onwheel = (e) => {
    e.preventDefault();
    edZoom = Math.min(4, Math.max(1, edZoom * (e.deltaY < 0 ? 1.08 : 1 / 1.08)));
    $("edZoom").value = Math.round(edZoom * 100);
    drawEditor();
  };
  $("edSend").onclick = sendBackground;
  $("edDelete").onclick = async () => {
    try { await link.send(`bg del ${edSlot}`); localStorage.removeItem(thumbKey(edSlot)); await refresh(); toast("Picture removed"); }
    catch (e) { toast(e.message, true); }
  };
}

function toBase64(bytes) {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

async function sendBackground() {
  if (!edImg || edSlot < 0) return;
  drawEditor();
  const cv = $("edCanvas");
  const n = cv.width;
  const px = cv.getContext("2d").getImageData(0, 0, n, n).data;
  const out = new Uint8Array(n * n * 2);
  for (let i = 0, j = 0; i < px.length; i += 4, j += 2) {
    const v = ((px[i] >> 3) << 11) | ((px[i + 1] >> 2) << 5) | (px[i + 2] >> 3);
    out[j] = v & 0xff;          // RGB565, little-endian (LVGL's native layout)
    out[j + 1] = v >> 8;
  }
  const prog = $("edProg");
  prog.hidden = false;
  const bar = prog.firstElementChild;
  try {
    busyOn();
    await link.send(`bg begin ${edSlot} ${out.length}`, 8000);
    const CH = 4096;
    for (let o = 0; o < out.length; o += CH) {
      await link.send("bg data " + toBase64(out.subarray(o, o + CH)), 8000);
      bar.style.width = `${(100 * Math.min(out.length, o + CH)) / out.length}%`;
    }
    await link.send("bg end", 8000);
    // small thumbnail so the tile shows what's on the puck
    const t = document.createElement("canvas");
    t.width = t.height = 160;
    t.getContext("2d").drawImage(cv, 0, 0, 160, 160);
    try { localStorage.setItem(thumbKey(edSlot), t.toDataURL("image/jpeg", 0.75)); } catch (e) {}
    await refresh();
    toast("Picture sent to the puck");
  } catch (e) {
    link && link.send("bg abort").catch(() => {});
    toast(e.message, true);
  } finally {
    busyOff();
    setTimeout(() => { prog.hidden = true; bar.style.width = 0; }, 1200);
  }
}

// ---------------------------------------------------------------- update --
function cmpVer(a, b) {
  const pa = String(a).split(".").map(Number), pb = String(b).split(".").map(Number);
  for (let i = 0; i < 3; i++) if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) - (pb[i] || 0);
  return 0;
}
async function loadManifest() {
  try {
    const r = await fetch(fwBase() + "manifest.json", { cache: "no-cache" });
    manifest = await r.json();
  } catch (e) { manifest = null; }
  const sel = $("instBoard");
  sel.innerHTML = "";
  if (manifest) for (const b of Object.keys(manifest.boards)) sel.add(new Option(`${boardName(b)} (v${manifest.version})`, b));
  renderUpdate();
}
function renderUpdate() {
  document.querySelectorAll("#fwChannel button").forEach((b) => {
    b.classList.toggle("on", b.dataset.v === channel);
    b.onclick = () => { channel = b.dataset.v; localStorage.setItem("fwChannel", channel); loadManifest(); };
  });
  $("fwChannelNote").textContent = channel === "beta"
    ? "Beta: newest features, not fully tested yet. Switch back to Stable any time and reinstall."
    : "Stable: tested releases.";
  $("fwLatest").textContent = manifest ? `${manifest.version}${channel === "beta" ? " (beta)" : ""}` : "unavailable";
  $("fwNotes").innerHTML = manifest && manifest.notes ? manifest.notes.map((n) => "• " + esc(n)).join("<br>") : "";
  const on = !!(link && hello);
  $("fwPuck").textContent = on ? `${hello.fw} (${boardName(hello.board)})` : "–";
  const can = on && manifest && manifest.boards[hello.board];
  const newer = can && cmpVer(manifest.version, hello.fw) > 0;
  $("btnUpdate").disabled = !can;
  const older = can && cmpVer(manifest.version, hello.fw) < 0;
  $("btnUpdate").textContent = !on ? "Connect a puck first" : newer ? `Update to ${manifest.version}` : older ? `Go back to ${manifest.version}` : "Reinstall " + (manifest ? manifest.version : "");
  $("btnInstallFw").disabled = !manifest;
}

function fwLog(line) {
  const el = $("fwLog");
  el.hidden = false;
  el.textContent += line + "\n";
  el.scrollTop = el.scrollHeight;
}

async function flash(port, board) {
  const info = manifest.boards[board];
  const prog = $("fwProg"), bar = prog.firstElementChild;
  $("fwLog").textContent = "";
  prog.hidden = false;
  bar.style.width = "0";
  busyOn();
  try {
    fwLog(`Downloading ${channel} firmware ${manifest.version} for ${boardName(board)}…`);
    const fileArray = [];
    for (const f of info.files) {
      const r = await fetch(fwBase() + f.path, { cache: "no-cache" });
      if (!r.ok) throw new Error("missing file " + f.path);
      fileArray.push({ data: new Uint8Array(await r.arrayBuffer()), address: f.address });
    }
    // Blank OTA data: the puck boots the app we just wrote to the first slot.
    fileArray.push({ data: new Uint8Array(0x2000).fill(0xff), address: 0xe000 });
    fileArray.sort((a, b) => a.address - b.address);

    const { ESPLoader, Transport } = await import(ESPTOOL_URL);
    const transport = new Transport(port, true);
    const terminal = { clean() {}, writeLine: (s) => fwLog(s), write: (s) => fwLog(s) };
    const loader = new ESPLoader({ transport, baudrate: 921600, terminal });
    fwLog("Putting the puck into update mode…");
    await loader.main();
    const total = fileArray.reduce((n, f) => n + f.data.length, 0);
    const before = fileArray.map((f, i) => fileArray.slice(0, i).reduce((n, g) => n + g.data.length, 0));
    await loader.writeFlash({
      fileArray, flashMode: "keep", flashFreq: "keep", flashSize: "keep", eraseAll: false, compress: true,
      reportProgress: (i, written, size) => { bar.style.width = `${(100 * (before[i] + (written / size) * fileArray[i].data.length)) / total}%`; },
    });
    fwLog("Restarting the puck…");
    await loader.after("hard_reset");
    try { await transport.disconnect(); } catch (e) {}
    bar.style.width = "100%";
    toast("Update finished");
    return true;
  } catch (e) {
    fwLog("Error: " + e.message);
    toast("Update failed: " + e.message, true);
    return false;
  } finally {
    busyOff();
  }
}

async function reconnectAfterFlash() {
  for (let i = 0; i < 20; i++) {
    await sleep(1000);
    const ports = await navigator.serial.getPorts();
    for (const p of ports) {
      try { if (await connect(p, true)) return; } catch (e) {}
    }
  }
  toast("Update done. Click Connect puck to reconnect.");
}

async function updateConnected() {
  if (!link || !hello) return;
  const port = link.port, board = hello.board;
  busy = true;
  await link.close();
  link = null;
  busy = false;
  const ok = await flash(port, board);
  hello = null; st = null; renderAll();
  if (ok) reconnectAfterFlash();
}

async function installAny() {
  const board = $("instBoard").value;
  if (!board) return;
  let port;
  if (link) { port = link.port; busy = true; await link.close(); link = null; busy = false; hello = null; st = null; renderAll(); }
  else {
    try { port = await navigator.serial.requestPort({ filters: [{ usbVendorId: 0x303a }] }); }
    catch (e) { return; }
  }
  if (await flash(port, board)) reconnectAfterFlash();
}

function busyOn() { busy = true; document.body.style.cursor = "progress"; }
function busyOff() { busy = false; document.body.style.cursor = ""; }

// ------------------------------------------------------------------ setup --
function setup() {
  $("appVer").textContent = `App ${APP_VERSION}`;
  if (!("serial" in navigator)) {
    $("unsupported").hidden = false;
    $("btnConnect").disabled = true;
  }
  document.querySelectorAll("#tabs button").forEach((b) => {
    b.onclick = () => {
      document.querySelectorAll("#tabs button").forEach((x) => x.classList.toggle("on", x === b));
      document.querySelectorAll(".tab").forEach((t) => t.classList.toggle("on", t.id === "tab-" + b.dataset.tab));
    };
  });
  $("btnConnect").onclick = async () => {
    try {
      const port = await navigator.serial.requestPort({ filters: [{ usbVendorId: 0x303a }] });
      await connect(port);
    } catch (e) { /* picker closed */ }
  };
  $("btnDisconnect").onclick = disconnect;
  $("btnIdentify").onclick = () => link && link.send("id").catch((e) => toast(e.message, true));
  const tsel = $("tmplSelect");
  TEMPLATES.forEach((t, i) => tsel.add(new Option(t.name, i)));
  tsel.onchange = () => {
    if (tsel.value === "") return;
    const t = TEMPLATES[+tsel.value];
    games.push({ ...t, opts: [...t.opts] });
    tsel.value = "";
    markGamesDirty();
  };
  $("btnGamesSend").onclick = sendGames;
  $("btnGamesRevert").onclick = () => { games = st.games.map((g) => ({ ...g, opts: [...g.opts] })); gamesDirty = false; renderGames(); };
  $("setPlayers").onchange = () => set("players", $("setPlayers").value);
  $("btnNewGame").onclick = () => set("newgame", "");
  $("setBright").oninput = () => ($("brightVal").textContent = $("setBright").value + "%");
  $("setBright").onchange = () => set("bright", $("setBright").value);
  $("setTmin").onchange = () => set("tmin", clampInt($("setTmin").value, 1, 99, 50));
  $("btnUpdate").onclick = updateConnected;
  // Installed apps have no browser reload button: fetch the newest app files,
  // then reload (the puck reconnects by itself afterwards).
  $("btnRefresh").onclick = async () => {
    if (busy) return toast("Wait for the current job to finish", true);
    $("btnRefresh").textContent = "↻ Refreshing…";
    try {
      const reg = "serviceWorker" in navigator && (await navigator.serviceWorker.getRegistration());
      if (reg) await reg.update();
      if (navigator.onLine && window.caches) for (const k of await caches.keys()) await caches.delete(k);
    } catch (e) {}
    if (link) await disconnect();
    location.reload();
  };
  $("btnInstallFw").onclick = installAny;
  setupEditor();

  // Install prompt (Chrome / Edge)
  let deferred;
  window.addEventListener("beforeinstallprompt", (e) => {
    e.preventDefault();
    deferred = e;
    $("btnInstall").hidden = false;
  });
  $("btnInstall").onclick = async () => { if (deferred) { deferred.prompt(); deferred = null; $("btnInstall").hidden = true; } };
  if (matchMedia("(display-mode: standalone)").matches) $("installBox").hidden = true;
  if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").catch(() => {});

  if ("serial" in navigator) {
    navigator.serial.addEventListener("disconnect", (e) => { if (link && e.target === link.port) onLinkLost(link); });
    // Reconnect to a puck this browser already knows, without asking.
    navigator.serial.getPorts().then(async (ports) => { if (ports.length === 1 && !link) await connect(ports[0], true).catch(() => {}); });
  }
  renderAll();
  loadManifest();
}

setup();
