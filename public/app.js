// Twiggy Genie web client. Plain JS, no build step.
const CITIES = ["Bengaluru", "Mumbai", "Delhi", "Hyderabad", "Chennai", "Pune"];
const STEPS = ["PLACED", "ACCEPTED", "PREPARING", "OUT_FOR_DELIVERY", "DELIVERED"];
const STEP_LABEL = { PLACED: "Order placed", ACCEPTED: "Restaurant accepted", PREPARING: "Being prepared", OUT_FOR_DELIVERY: "Out for delivery", DELIVERED: "Delivered", CANCELLED: "Cancelled" };

const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const store = {
  get token() { return localStorage.getItem("twiggy_token"); },
  set token(v) { v ? localStorage.setItem("twiggy_token", v) : localStorage.removeItem("twiggy_token"); },
  get session() { return localStorage.getItem("twiggy_session"); },
  set session(v) { v ? localStorage.setItem("twiggy_session", v) : localStorage.removeItem("twiggy_session"); },
};
let me = null;
let busy = false;
let speakReplies = false;

// ---------- helpers ----------
async function api(path, { method = "GET", body } = {}) {
  const res = await fetch(path, {
    method,
    headers: { "content-type": "application/json", ...(store.token ? { authorization: `Bearer ${store.token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = res.status === 204 ? null : await res.json().catch(() => null);
  if (res.status === 401 && store.token) { logout(); throw new Error("Session expired, please log in again"); }
  if (!res.ok) throw new Error(data?.error?.message || `Request failed (${res.status})`);
  return data;
}

/** Reads a text/event-stream response body and calls onEvent for each `data:` JSON payload. */
async function readSse(res, onEvent) {
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let i;
    while ((i = buf.indexOf("\n\n")) >= 0) {
      const chunk = buf.slice(0, i);
      buf = buf.slice(i + 2);
      for (const line of chunk.split("\n")) if (line.startsWith("data: ")) { try { onEvent(JSON.parse(line.slice(6))); } catch {} }
    }
  }
}

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
// Tiny, safe markdown: escape first, then **bold** and `code`.
const md = (s) => esc(s).replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>").replace(/`([^`]+)`/g, "<code>$1</code>");
const rupees = (n) => `₹${Number(n).toLocaleString("en-IN")}`;

function fillStatic() {
  for (const sel of $$("select[name=city]")) sel.innerHTML = CITIES.map((c) => `<option>${c}</option>`).join("");
  const tpl = $("#allergen-options");
  for (const fs of $$("fieldset.allergens")) fs.append(tpl.content.cloneNode(true));
}
const allergensOf = (form) => $$("fieldset.allergens input:checked", form).map((i) => i.value);

// ---------- auth ----------
function showAuth() { $("#auth").hidden = false; $("#app").hidden = true; }
async function showApp() {
  me = (await api("/api/me")).user;
  $("#auth").hidden = true;
  $("#app").hidden = false;
  renderWho();
  renderProfileForm();
  renderMcp();
  await refreshCart();
  await restoreChat();
  await resumeTracking();
  await refreshGroup();
  const invite = sessionStorage.getItem("twiggy_join");
  if (invite) { sessionStorage.removeItem("twiggy_join"); await joinByCode(invite); }
  $("#input").focus();
}
function logout() { store.token = null; store.session = null; me = null; location.reload(); }

$$(".tab").forEach((b) => b.addEventListener("click", () => {
  $$(".tab").forEach((x) => x.classList.toggle("active", x === b));
  $$(".pane").forEach((p) => (p.hidden = p.dataset.pane !== b.dataset.tab));
  $("#auth-error").textContent = "";
}));

async function authSubmit(e, fn) {
  e.preventDefault();
  const btn = $("button[type=submit]", e.target);
  btn.disabled = true;
  $("#auth-error").textContent = "";
  try { store.token = await fn(new FormData(e.target)); store.session = null; await showApp(); }
  catch (err) { $("#auth-error").textContent = err.message; }
  finally { btn.disabled = false; }
}
$("#demo-form").addEventListener("submit", (e) => authSubmit(e, async (f) => (await api("/api/eval/token", {
  method: "POST", body: { city: f.get("city"), diet: f.get("diet"), allergens: allergensOf(e.target), budget: Number(f.get("budget")) || 500 },
})).token));
$("#login-form").addEventListener("submit", (e) => authSubmit(e, async (f) => (await api("/api/auth/login", {
  method: "POST", body: { email: f.get("email"), password: f.get("password") },
})).token));
$("#signup-form").addEventListener("submit", (e) => authSubmit(e, async (f) => (await api("/api/auth/signup", {
  method: "POST",
  body: { name: f.get("name"), email: f.get("email"), password: f.get("password"), city: f.get("city"), diet: f.get("diet"),
    address: f.get("address"), allergens: allergensOf(e.target), budget: Number(f.get("budget")) || 500 },
})).token));
$("#logout").addEventListener("click", logout);

// ---------- profile + MCP panel ----------
function renderWho() {
  const diet = { veg: "Vegetarian", jain: "Jain", eggetarian: "Eggetarian", nonveg: "Non-veg" }[me.diet];
  $("#who").innerHTML = [
    `<span class="badge">📍 ${esc(me.city)}</span>`,
    `<span class="badge">${diet}</span>`,
    ...me.allergens.map((a) => `<span class="badge warn">no ${esc(a.replace("_", " "))}</span>`),
    `<span class="badge">budget ${rupees(me.budget)}</span>`,
  ].join("");
}
function renderProfileForm() {
  const f = $("#profile-form");
  f.city.value = me.city; f.diet.value = me.diet; f.address.value = me.address; f.budget.value = me.budget;
  $$("fieldset.allergens input", f).forEach((i) => (i.checked = me.allergens.includes(i.value)));
}
$("#profile-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const f = e.target;
  try {
    me = (await api("/api/me", { method: "PUT", body: { city: f.city.value, diet: f.diet.value, address: f.address.value, budget: Number(f.budget.value), allergens: allergensOf(f) } })).user;
    renderWho(); $("#profile-saved").textContent = "Saved"; setTimeout(() => ($("#profile-saved").textContent = ""), 2000);
    // City, diet or allergens may have changed: redraw everything that depends on them.
    refreshCart();
    refreshGroup();
    if (messagesEl.children.length <= 1) await restoreChat(); // just the greeting so far: show it for the new city
    else { addMsg("system", `Profile updated: ${me.city} · ${me.diet}${me.allergens.length ? " · no " + me.allergens.join(", ") : ""}`); renderChips(); }
  } catch (err) { $("#profile-saved").textContent = err.message; }
});
function renderMcp() {
  const url = `${location.origin}/mcp`;
  $("#mcp-url").value = url;
  $("#mcp-token").value = store.token;
  $("#mcp-config").textContent = JSON.stringify({ mcpServers: { twiggy: { command: "npx", args: ["-y", "mcp-remote", url, "--header", "Authorization:${AUTH_HEADER}"], env: { AUTH_HEADER: "Bearer <your token>" } } } }, null, 2);
}
$("#copy-token").addEventListener("click", async () => { await navigator.clipboard.writeText(store.token); $("#copy-token").textContent = "Copied"; setTimeout(() => ($("#copy-token").textContent = "Copy"), 1500); });

// ---------- cart ----------
async function refreshCart() { renderCart(await api("/api/cart")); }
function renderCart(cart) {
  const el = $("#cart");
  if (!cart || cart.empty) { el.innerHTML = `<p class="muted">Empty. Ask Genie for something.</p>`; return; }
  el.innerHTML = `
    <div class="muted">${esc(cart.restaurant.name)} · ${esc(cart.restaurant.cuisine)} · ★ ${cart.restaurant.rating}</div>
    ${cart.items.map((i) => `<div class="line"><span>${i.quantity} × ${esc(i.name)}</span><span>${rupees(i.line_total)}</span>
      <span class="meta">${i.veg_type === "veg" ? "🟢 veg" : i.veg_type === "egg" ? "🟡 egg" : "🔴 non-veg"} · spice ${"🌶".repeat(i.spice_level)}${i.allergens.length ? ` · ${esc(i.allergens.join(", "))}` : ""}</span></div>`).join("")}
    <div class="sum"><span>Subtotal</span><span>${rupees(cart.subtotal)}</span></div>
    <div class="muted">Arrives in ~${cart.eta_minutes} min · free delivery</div>
    ${cart.warnings.map((w) => `<div class="error">${esc(w)}</div>`).join("")}`;
  el.classList.remove("flash"); void el.offsetWidth; el.classList.add("flash");
}

// ---------- chat ----------
const messagesEl = $("#messages");
function addMsg(role, html) {
  const div = document.createElement("div");
  div.className = `msg ${role}`;
  div.innerHTML = html;
  messagesEl.append(div);
  messagesEl.scrollTop = messagesEl.scrollHeight;
  return div;
}
async function renderChips() {
  const hour = new Date().getHours();
  const meal = hour < 11 ? "a quick breakfast" : hour < 16 ? "a light lunch" : hour < 19 ? "an evening snack" : "dinner";
  // First chip reacts to the live weather when we have it, e.g. "☔ Raining in Pune: suggest something hot"
  let first = { label: `Suggest ${meal}`, say: `Suggest ${meal}` };
  try {
    const s = await api("/api/suggestions");
    if (s.weather) {
      const icon = s.weather.is_raining ? "☔" : s.weather.temperature_c >= 33 ? "☀️" : s.weather.condition === "cloudy" ? "⛅" : "🌤";
      first = { label: `${icon} ${s.weather.summary} in ${s.city}: suggest ${s.mood}`, say: `Suggest ${s.mood}` };
    }
  } catch {}
  const chips = [first, ...["Something spicy under ₹300 that arrives in 30 minutes", "Make it two", "Where's my order?"].map((c) => ({ label: c, say: c }))];
  $("#chips").innerHTML = chips.map((c) => `<button class="chip" type="button" data-say-chip="${esc(c.say)}">${esc(c.label)}</button>`).join("");
  $$(".chip").forEach((b) => b.addEventListener("click", () => send(b.dataset.sayChip)));
}
async function restoreChat() {
  messagesEl.innerHTML = "";
  if (store.session) {
    try {
      const { messages, pending } = await api(`/api/genie/sessions/${encodeURIComponent(store.session)}`);
      for (const m of messages) addMsg(m.role, md(m.content));
      // An order preview is still waiting for a yes: show its buttons again
      if (pending) addMsg("assistant", `<div class="card"><div class="row total"><span>Waiting for your yes</span><span>${rupees(pending.total)}</span></div>
        <div class="actions"><button class="primary small" data-say="yes">Yes, place it</button><button class="small" data-say="no">Not yet</button></div></div>`);
    } catch { store.session = null; }
  }
  if (!messagesEl.children.length) {
    addMsg("assistant", md(`Hi${me.name && me.name !== "Eval user" ? " " + esc(me.name) : ""}! I'm **Genie**. Tell me what you're craving and I'll find it in ${me.city}. I always respect your diet and allergies, and I never order without your **yes**.`));
  }
  renderChips();
}
$("#new-chat").addEventListener("click", () => { store.session = null; restoreChat(); });

function previewCard(p) {
  return `<div class="card"><h3>${esc(p.restaurant.name)}</h3>
    ${p.items.map((i) => `<div class="row"><span>${i.quantity} × ${esc(i.name)}</span><span>${rupees(i.line_total)}</span></div>`).join("")}
    <div class="row total"><span>Total</span><span>${rupees(p.total)}</span></div>
    <div class="row muted"><span>ETA ~${p.eta_minutes} min</span><span>${esc(p.delivery_address)}</span></div>
    ${p.over_budget ? `<div class="flag">Above your usual budget of ${rupees(p.budget)}</div>` : ""}
    ${p.high_value ? `<div class="flag">Over ₹2,000: you'll be asked to confirm twice</div>` : ""}
    <div class="actions">${group && group.status === "OPEN"
      ? `<button class="primary small" data-group-add>Add to group order</button><button class="small" data-say="yes">Order just for me</button>`
      : `<button class="primary small" data-say="yes">Yes, place it</button><button class="small" data-say="no">Not yet</button>`}</div></div>`;
}

async function send(text) {
  text = text.trim();
  if (!text || busy) return;
  busy = true;
  $("#send").disabled = true;
  $("#input").value = "";
  $("#chips").innerHTML = "";
  addMsg("user", esc(text));
  const bubble = addMsg("assistant typing", "");
  let raw = "";
  const trace = [];
  const extras = [];
  const render = () => {
    const traceHtml = trace.length ? `<details class="trace"><summary>${trace.length} tool call${trace.length > 1 ? "s" : ""}</summary><ol>${trace.map((t) =>
      `<li><span class="tname">${esc(t.name)}</span> <span class="args">${esc(JSON.stringify(t.args))}</span><br>${t.result ? `<span class="${t.ok ? "" : "bad"}">→ ${esc(t.result)}</span>` : "…"}</li>`).join("")}</ol></details>` : "";
    bubble.innerHTML = md(raw) + extras.join("") + traceHtml;
    messagesEl.scrollTop = messagesEl.scrollHeight;
  };
  try {
    const res = await fetch("/api/genie/chat", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${store.token}` },
      body: JSON.stringify({ message: text, session_id: store.session || undefined }),
    });
    if (!res.ok) throw new Error((await res.json().catch(() => null))?.error?.message || `Error ${res.status}`);
    await readSse(res, (ev) => {
      switch (ev.type) {
        case "session": store.session = ev.session_id; break;
        case "text": raw += ev.delta; break;
        case "tool_call": trace.push({ id: ev.id, name: ev.name, args: ev.args }); break;
        case "tool_result": { const t = trace.find((x) => x.id === ev.id && !x.result); if (t) { t.result = ev.summary; t.ok = ev.ok; } break; }
        case "cart": renderCart(ev.cart); break;
        case "preview":
          // A new preview replaces any earlier one: disable old Yes/No buttons
          $$("button[data-say], button[data-group-add]").forEach((b) => (b.disabled = true));
          extras.push(previewCard(ev.preview));
          break;
        case "order": startTracking(ev.order); refreshHistory(); break;
        case "error": raw += (raw ? "\n\n" : "") + ev.message; bubble.classList.add("error"); break;
      }
      render();
    });
  } catch (err) {
    raw += (raw ? "\n\n" : "") + err.message;
    bubble.classList.add("error");
    render();
  } finally {
    bubble.classList.remove("typing");
    busy = false;
    $("#send").disabled = false;
    $("#input").focus();
    if (speakReplies && raw) speak(raw);
  }
}
$("#composer").addEventListener("submit", (e) => { e.preventDefault(); send($("#input").value); });
messagesEl.addEventListener("click", async (e) => {
  const ga = e.target.closest("button[data-group-add]");
  if (ga && group) {
    $$("button", ga.parentElement).forEach((x) => (x.disabled = true));
    await groupAction(() => api(`/api/groups/${group.group_id}/contribute`, { method: "POST" }), true);
    addMsg("system", "🧺 Added to the group order");
    return;
  }
  const b = e.target.closest("button[data-say]");
  if (!b) return;
  $$("button[data-say]", b.parentElement).forEach((x) => (x.disabled = true));
  send(b.dataset.say);
});

// ---------- live order tracking (pushed over SSE) ----------
let trackingAbort = null;
function renderTracker(o) {
  $("#tracker-panel").hidden = false;
  const idx = STEPS.indexOf(o.status);
  $("#tracker").innerHTML = `
    <div class="muted">${esc(o.restaurant.name)} · ${rupees(o.total)} · <code>${esc(o.order_id)}</code></div>
    <ul class="steps">${o.status === "CANCELLED"
      ? `<li class="cancelled now">Cancelled</li>`
      : STEPS.map((s, i) => `<li class="${i < idx ? "done" : i === idx ? (s === "DELIVERED" ? "done" : "now") : ""}">${STEP_LABEL[s]}</li>`).join("")}</ul>
    ${o.cancellable ? `<button class="small" id="cancel-order">Cancel order</button>` : ""}`;
  $("#cancel-order")?.addEventListener("click", () => send(`Cancel order ${o.order_id}`));
}
async function startTracking(order) {
  trackingAbort?.abort();
  trackingAbort = new AbortController();
  renderTracker(order);
  let last = order.status;
  try {
    const res = await fetch(`/api/orders/${encodeURIComponent(order.order_id)}/stream`, { headers: { authorization: `Bearer ${store.token}` }, signal: trackingAbort.signal });
    await readSse(res, (ev) => {
      if (ev.type !== "status") return;
      renderTracker(ev.order);
      if (ev.order.status !== last) {
        last = ev.order.status;
        addMsg("system", `${{ ACCEPTED: "👨‍🍳", PREPARING: "🔥", OUT_FOR_DELIVERY: "🛵", DELIVERED: "✅", CANCELLED: "✖️" }[last] ?? "•"} ${STEP_LABEL[last]}`);
        refreshHistory();
      }
    });
  } catch { /* aborted or network drop */ }
}
// ---------- group orders (bonus) ----------
let group = null;
let groupPreview = null;
let groupPoll = null;
let groupHighValueAck = false;

async function refreshGroup() {
  try { group = (await api("/api/groups/current")).group; } catch { group = null; }
  renderGroup();
}
function renderGroup() {
  const el = $("#group");
  clearInterval(groupPoll);
  if (!group || group.status !== "OPEN") {
    const placed = group && group.status === "PLACED";
    el.innerHTML = `<div class="group">
      ${placed ? `<p class="note">✅ Group order placed: <code>${esc(group.order_id)}</code></p>` : ""}
      <p class="muted">Order together: friends add their own dishes from a shared link. Each person's diet and allergies are checked on their own items.</p>
      <div class="actions"><button class="primary small" id="g-start" type="button">Start a group order</button></div>
      <div class="joinrow"><input id="g-code" placeholder="Have a code?" maxlength="12" /><button class="small" id="g-join" type="button">Join</button></div>
      <p class="error" id="g-err"></p></div>`;
    $("#g-start").onclick = () => groupAction(() => api("/api/groups", { method: "POST" }));
    $("#g-join").onclick = () => joinByCode($("#g-code").value);
    return;
  }
  const g = group;
  const me_ = g.members.find((m) => m.is_you);
  el.innerHTML = `<div class="group">
    <label>Share this link with friends<div class="copyrow"><input id="g-link" readonly value="${esc(g.share_url.replace(/^https?:\/\/[^/]+/, location.origin))}" /><button class="ghost small" id="g-copy" type="button">Copy</button></div></label>
    <div class="muted">Code <strong>${esc(g.share_code)}</strong> · host ${esc(g.host)}${g.restaurant ? ` · from <strong>${esc(g.restaurant.name)}</strong>` : " · restaurant is set by the first items added"}</div>
    ${g.members.map((m) => `<div class="member">
      <div class="who"><span>${esc(m.name)}${m.is_you ? " (you)" : ""}</span><span class="tag">${m.is_host ? "HOST" : ""}</span></div>
      ${m.items.length ? m.items.map((i) => `<div class="line"><span>${i.quantity} × ${esc(i.name)}</span><span>${rupees(i.line_total)}</span></div>`).join("") : `<span class="muted">nothing yet</span>`}
    </div>`).join("")}
    <div class="sum"><span>Group total</span><span>${rupees(g.total)}</span></div>
    <div class="actions">
      <button class="small" id="g-add" type="button" title="Moves your current cart into the group">Add my cart to the group</button>
      ${me_?.items.length ? `<button class="ghost small" id="g-remove" type="button">Remove my items</button>` : ""}
    </div>
    ${g.you_are_host ? `<div class="actions">
        <button class="primary small" id="g-preview" type="button" ${g.item_count ? "" : "disabled"}>Preview group order</button>
        <button class="ghost small" id="g-cancel" type="button">Cancel group</button></div>`
      : `<div class="actions"><button class="ghost small" id="g-leave" type="button">Leave group</button></div>
         <p class="muted">Only ${esc(g.host)} (the host) can place the order.</p>`}
    <div id="g-preview-card"></div>
    <p class="error" id="g-err"></p></div>`;
  $("#g-copy").onclick = async () => { await navigator.clipboard.writeText($("#g-link").value); $("#g-copy").textContent = "Copied"; };
  $("#g-add").onclick = () => groupAction(() => api(`/api/groups/${g.group_id}/contribute`, { method: "POST" }), true);
  $("#g-remove")?.addEventListener("click", () => groupAction(() => api(`/api/groups/${g.group_id}/items/mine`, { method: "DELETE" })));
  $("#g-cancel")?.addEventListener("click", () => groupAction(() => api(`/api/groups/${g.group_id}/cancel`, { method: "POST" })));
  $("#g-leave")?.addEventListener("click", () => groupAction(async () => { await api(`/api/groups/${g.group_id}/leave`, { method: "POST" }); return { group: null }; }));
  $("#g-preview")?.addEventListener("click", previewGroup);
  if (groupPreview) renderGroupPreview();
  // Keep everyone's view in sync while the group is open.
  groupPoll = setInterval(async () => {
    try {
      const fresh = (await api(`/api/groups/${g.group_id}`)).group;
      if (JSON.stringify(fresh) !== JSON.stringify(group)) {
        if (fresh.status === "PLACED" && !fresh.you_are_host) addMsg("system", `🧺 ${fresh.host} placed the group order`);
        group = fresh; renderGroup();
      }
    } catch {}
  }, 4000);
}
async function groupAction(fn, refreshCartAfter = false) {
  try {
    const r = await fn();
    group = r.group; groupPreview = null; groupHighValueAck = false;
    renderGroup();
    if (refreshCartAfter) refreshCart();
  } catch (e) { const err = $("#g-err"); if (err) err.textContent = e.message; }
}
async function joinByCode(code) {
  if (!code?.trim()) return;
  await groupAction(() => api("/api/groups/join", { method: "POST", body: { code: code.trim() } }));
  if (group) addMsg("system", `🧺 You joined ${group.host}'s group order. Ask me for something, then tap "Add my cart to the group".`);
}
async function previewGroup() {
  try {
    groupPreview = await api(`/api/groups/${group.group_id}/preview`, { method: "POST" });
    groupHighValueAck = false;
    renderGroupPreview();
  } catch (e) { $("#g-err").textContent = e.message; }
}
function renderGroupPreview() {
  const p = groupPreview;
  const needSecond = p.high_value && !groupHighValueAck;
  $("#g-preview-card").innerHTML = `<div class="card"><h3>${esc(p.restaurant.name)} · ${p.members} people</h3>
    ${p.items.map((i) => `<div class="row"><span>${i.quantity} × ${esc(i.name)} <span class="muted">(${esc(i.for)})</span></span><span>${rupees(i.line_total)}</span></div>`).join("")}
    <div class="row total"><span>Total</span><span>${rupees(p.total)}</span></div>
    <div class="row muted"><span>ETA ~${p.eta_minutes} min</span><span>${esc(p.delivery_address)}</span></div>
    ${p.high_value ? `<div class="flag">Over ₹2,000: confirm twice</div>` : ""}
    <div class="actions"><button class="primary small" id="g-place">${needSecond ? "Yes, place it" : groupHighValueAck ? `Confirm ${rupees(p.total)} again` : "Yes, place it"}</button>
    <button class="small" id="g-notyet">Not yet</button></div></div>`;
  $("#g-notyet").onclick = () => { groupPreview = null; $("#g-preview-card").innerHTML = ""; };
  $("#g-place").onclick = async () => {
    if (p.high_value && !groupHighValueAck) { groupHighValueAck = true; return renderGroupPreview(); }
    try {
      const order = await api(`/api/groups/${group.group_id}/place`, { method: "POST", body: { confirmation_id: p.confirmation_id, acknowledge_high_value: p.high_value } });
      addMsg("assistant", md(`Group order placed! ${order.restaurant.name}, ₹${order.total}, arriving in about ${order.eta_minutes} min. Order id \`${order.order_id}\`.`));
      groupPreview = null;
      startTracking(order); refreshHistory(); refreshGroup();
    } catch (e) { $("#g-err").textContent = e.message; if (/changed|expired/i.test(e.message)) { groupPreview = null; renderGroup(); } }
  };
}

// ---------- past orders ----------
function renderHistory(orders) {
  $("#history-panel").hidden = !orders.length;
  $("#history").innerHTML = orders.map((o) => `
    <button class="h" type="button" data-order="${esc(o.order_id)}" title="Show this order">
      <strong>${esc(o.restaurant.name)}</strong><span class="st ${esc(o.status)}">${esc(STEP_LABEL[o.status] ?? o.status)}</span>
      <span class="meta">${o.items.map((i) => `${i.quantity}× ${esc(i.name)}`).join(", ")}</span>
      <span class="meta">${new Date(o.placed_at).toLocaleString("en-IN", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })} · ${rupees(o.total)}</span>
    </button>`).join("");
  $$("#history .h").forEach((b) => b.addEventListener("click", () => {
    const o = orders.find((x) => x.order_id === b.dataset.order);
    if (["DELIVERED", "CANCELLED"].includes(o.status)) renderTracker(o); else startTracking(o);
  }));
}
async function refreshHistory() {
  try { renderHistory((await api("/api/orders")).orders); } catch {}
}

async function resumeTracking() {
  try {
    const { orders } = await api("/api/orders");
    renderHistory(orders);
    const active = orders.find((o) => !["DELIVERED", "CANCELLED"].includes(o.status)) ?? orders[0];
    if (active) (["DELIVERED", "CANCELLED"].includes(active.status) ? renderTracker(active) : startTracking(active));
  } catch {}
}

// ---------- voice (bonus): speech in via Web Speech API, speech out via speechSynthesis ----------
const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
if (!SR) $("#mic").hidden = true;
$("#mic").addEventListener("click", () => {
  const rec = new SR();
  rec.lang = "en-IN"; // understands Indian English and a fair amount of Hinglish
  rec.interimResults = true;
  $("#mic").classList.add("listening");
  rec.onresult = (e) => {
    const t = [...e.results].map((r) => r[0].transcript).join("");
    $("#input").value = t;
    if (e.results[e.results.length - 1].isFinal) send(t);
  };
  rec.onend = () => $("#mic").classList.remove("listening");
  rec.onerror = () => $("#mic").classList.remove("listening");
  rec.start();
});
function speak(text) {
  if (!("speechSynthesis" in window)) return;
  const u = new SpeechSynthesisUtterance(text.replace(/[*`]/g, "").replace(/₹/g, "rupees "));
  u.lang = "en-IN";
  speechSynthesis.cancel();
  speechSynthesis.speak(u);
}
$("#speak").addEventListener("click", () => {
  speakReplies = !speakReplies;
  $("#speak").setAttribute("aria-pressed", String(speakReplies));
  $("#speak").textContent = speakReplies ? "🔊" : "🔈";
  if (!speakReplies) speechSynthesis?.cancel();
});

// ---------- boot ----------
fillStatic();
// Group invite links look like /?join=CODE. Remember the code through sign-in, then join.
const joinCode = new URLSearchParams(location.search).get("join");
if (joinCode) {
  sessionStorage.setItem("twiggy_join", joinCode);
  history.replaceState(null, "", location.pathname);
  $("#invite-note").hidden = false;
}
if (store.token) showApp().catch(() => showAuth());
else showAuth();
