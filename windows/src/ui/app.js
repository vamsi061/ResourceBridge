"use strict";
const GiB = 1024 ** 3, MiB = 1024 ** 2;
let S = null;
let page = "Overview";
let modal = null; // {kind:"worker",...} | {kind:"download",...}
let ui = { filter: "All", modelFilter: "", openModels: {}, integClient: "Codex CLI", toast: "" };

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
function fmt(b, p = 1) {
  if (b == null || !isFinite(b) || b < 0) return "Unknown";
  const u = b >= GiB ? GiB : b >= MiB ? MiB : 1024;
  return (b / u).toFixed(p) + (u === GiB ? " GiB" : u === MiB ? " MiB" : " KiB");
}
function fmtTime(ts) {
  if (!ts) return "";
  const d = new Date(ts);
  return d.toTimeString().slice(0, 8);
}
function fmtDuration(sec) {
  sec = Math.max(0, Math.floor(sec));
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}
function badge(text, color = "") {
  return `<span class="badge ${color}"><span class="dot"></span>${esc(text)}</span>`;
}
function detail(k, v) {
  return `<div class="detail"><span class="k">${esc(k)}</span><span class="v">${esc(v)}</span></div>`;
}
function panel(title, body, actions = "", icon = "") {
  return `<div class="panel">${title ? `<div class="panel-title">${icon ? `<span>${icon}</span>` : ""}<span>${esc(title)}</span><span class="spacer"></span>${actions}</div>` : ""}${body}</div>`;
}
function stat(title, value, note, icon = "", color = "bridge") {
  return `<div class="panel stat"><div class="label"><span style="color:var(--${color})">${icon}</span>${esc(title)}</div><div class="value">${esc(value)}</div><div class="note" title="${esc(note)}">${esc(note)}</div></div>`;
}
function pct(a, b) { return b > 0 ? Math.max(0, Math.min(1, a / b)) : 0; }

async function act(type, payload = {}) {
  try {
    const res = await fetch("/api/action", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ type, payload }),
    });
    const data = await res.json();
    if (data.state) S = data.state;
    if (!data.ok) ui.toast = data.error || "Operation failed.";
    render();
    return data;
  } catch (e) {
    ui.toast = "Connection to the local ResourceBridge service failed.";
    render();
    return { ok: false, error: ui.toast };
  }
}

const NAV = [
  ["Workspace", [["Overview", "▦"], ["RAM Cluster", "▤"], ["SSH Connections", "⌨"], ["Storage", "▣"]]],
  ["AI tools", [["Models", "◈"], ["Downloads", "⇩"], ["Inference", "∿"], ["Integrations", "⚯"]]],
  ["System", [["Diagnostics", "✚"], ["Settings", "⚙"]]],
];

function sidebar() {
  const nav = NAV.map(
    ([group, items]) =>
      `<div class="nav-group">${group}</div>` +
      items.map(([name, ico]) => `<div class="nav-item ${page === name ? "active" : ""}" onclick="App.go('${name}')"><span class="ico">${ico}</span>${name}</div>`).join("")
  ).join("");
  const s = S.sample;
  return `<aside>
    <div class="brand"><div class="mark">⌘</div>ResourceBridge</div>
    ${nav}
    <div class="aside-foot"><div style="font-size:22px">▭</div><div><b>This PC</b>${fmt(s?.installed)} installed</div></div>
  </aside>`;
}

function header() {
  return `<div class="page-head"><h1>${esc(page)}</h1><span class="spacer"></span>${S.busy > 0 ? badge("Working", "bridge") : ""}
    <button onclick="App.refresh()">⟳ Refresh</button></div>`;
}

function notices() {
  let out = "";
  if (ui.toast) {
    out += `<div class="notice warn"><span>⚠</span><span style="flex:1">${esc(ui.toast)}</span><button class="small" onclick="App.dismissToast()">✕</button></div>`;
  }
  if (S.notice) {
    out += `<div class="notice"><span>ℹ</span><span style="flex:1">${esc(S.notice)}</span><button class="small" onclick="App.dismissNotice()">✕</button></div>`;
  }
  return out;
}

function memoryPanel() {
  const m = S.memory;
  const running = !!S.session;
  const total = m.total;
  let status = "";
  if (running) status = badge("Before loading", "violet");
  else if (S.discovering) status = badge("Refreshing", "bridge");
  else if (m.stale || total == null) status = badge("Stale or unavailable", "orange");
  else status = badge("Checked " + fmtTime(S.checkedAt), "aqua");
  const slices = m.slices ?? [];
  const bar = total > 0
    ? `<div class="progress" style="height:11px;margin:10px 0">${slices.map((s) => `<span style="display:block;height:100%;width:${(pct(s.free, total) * 100).toFixed(2)}%;background:var(--${s.remote ? "aqua" : "bridge"});float:left" title="${esc(s.id)} • ${fmt(s.free, 2)}"></span>`).join("")}</div>`
    : "";
  const legend = total > 0
    ? `<div class="row wrap" style="font-size:13px">${slices.map((s) => `<span class="row" style="gap:6px"><span style="width:8px;height:8px;border-radius:50%;background:var(--${s.remote ? "aqua" : "bridge"})"></span><b>${esc(s.id)}</b><span class="hint">${fmt(s.free, 2)}</span></span>`).join("")}<span class="spacer"></span><span class="hint">RPC devices ${slices.filter((x) => x.remote).length}</span></div>`
    : "";
  let foot;
  if (running) {
    const modelBuf = Object.values(S.metrics.allocations || {}).reduce((a, b) => a + b, 0);
    const kv = Object.values(S.metrics.kvBuffers || {}).reduce((a, b) => a + b, 0);
    foot = `<div class="hr"></div><div class="row" style="font-size:13px"><span>Model buffers ${fmt(modelBuf)}</span><span class="spacer"></span><span>KV ${fmt(kv)}</span><span class="spacer"></span><span>Est. remaining ${fmt(S.remainingNow, 2)}</span></div>`;
  } else if (S.deviceError) {
    foot = `<div class="hint warn-text" style="margin-top:8px">${esc(S.deviceError)}</div>`;
  } else {
    foot = `<div class="hint" style="margin-top:8px">Device reports include GPU memory on this PC. A CPU-only build uses available RAM as its local device. Managed workers are capped by probed host limits.</div>`;
  }
  return `<div class="panel">
    <div class="row top">
      <div class="col">
        <div class="panel-title" style="margin:0">▤ Total Available Inference Memory</div>
        <div class="row" style="align-items:baseline;gap:10px"><span style="font-size:30px;font-weight:700">${total != null ? fmt(total, 2) : "Unavailable"}</span>${total != null ? `<span class="hint">${Math.round(total / MiB)} MiB</span>` : ""}</div>
      </div>
      <span class="spacer"></span>
      <div class="col" style="align-items:flex-end">${status}<button class="small" onclick="App.go('RAM Cluster')">☰ Manage devices</button></div>
    </div>
    ${bar}${legend}${foot}
  </div>`;
}

function chartSvg() {
  const samples = S.samples || [];
  const total = samples[samples.length - 1]?.total || 1;
  const W = 640, H = 140, pad = 6;
  if (samples.length < 1) return "";
  const maxY = total / GiB;
  const pts = samples.map((s, i) => {
    const x = pad + (samples.length === 1 ? 0 : (i / (samples.length - 1)) * (W - 2 * pad));
    const used = s.used != null ? Math.max(0, Math.min(maxY, s.used / GiB)) : 0;
    const free = s.free != null ? Math.max(0, Math.min(maxY, s.free / GiB)) : 0;
    const yUsed = H - pad - (used / maxY) * (H - 2 * pad);
    const yFree = H - pad - (free / maxY) * (H - 2 * pad);
    return { x, yUsed, yFree };
  });
  const usedLine = pts.map((p) => `${p.x.toFixed(1)},${p.yUsed.toFixed(1)}`).join(" ");
  const freeLine = pts.map((p) => `${p.x.toFixed(1)},${p.yFree.toFixed(1)}`).join(" ");
  const area = `${pts[0].x.toFixed(1)},${H - pad} ${usedLine} ${pts[pts.length - 1].x.toFixed(1)},${H - pad}`;
  const grid = [0, 0.25, 0.5, 0.75, 1].map((f) => {
    const y = pad + f * (H - 2 * pad);
    return `<line x1="${pad}" y1="${y}" x2="${W - pad}" y2="${y}" stroke="rgba(15,23,42,.08)" stroke-dasharray="3 4"/><text x="${pad + 2}" y="${y - 3}" font-size="10" fill="#6b7280">${(maxY * (1 - f)).toFixed(1)} GiB</text>`;
  }).join("");
  return `<svg viewBox="0 0 ${W} ${H}" style="width:100%;height:150px;display:block">
    ${grid}
    ${pts.length > 1 ? `<polygon points="${area}" fill="rgba(49,112,242,.14)"/><polyline points="${usedLine}" fill="none" stroke="#3170f2" stroke-width="2.4" stroke-linejoin="round"/><polyline points="${freeLine}" fill="none" stroke="#05a89c" stroke-width="2" stroke-linejoin="round"/>` : ""}
    ${samples.length < 2 ? `<text x="${W / 2}" y="${H / 2}" text-anchor="middle" font-size="12" fill="#6b7280">Collecting memory samples…</text>` : ""}
  </svg>`;
}

// ---------- Pages ----------
function pageOverview() {
  const s = S.sample;
  const unique = S.uniqueWorkerIds.length;
  const ms = S.uniqueWorkerIds.map((id) => S.hosts[id]?.ms).filter((x) => x != null);
  const latency = ms.length ? `SSH probe ${Math.round(ms.reduce((a, b) => a + b, 0) / ms.length)} ms avg` : "SSH latency unknown";
  const sshText = `${unique} SSH ${unique === 1 ? "host" : "hosts"}  ·  ${S.tunnelIds.length} ${S.tunnelIds.length === 1 ? "tunnel" : "tunnels"}`;
  const sessionText = !S.session ? "No active session" : S.healthy ? "1 active session" : "Starting or unavailable";
  const node = (title, info, icon, color, target) => `<div class="node" onclick="App.go('${target}')">
      <div class="nicon" style="background:rgba(49,112,242,.1);color:var(--${color})">${icon}</div>
      <div><b>${esc(title)}</b><small>${esc(info)}</small></div></div>`;
  return `${memoryPanel()}
  <div class="grid4" style="margin-bottom:14px">
    ${stat("Available RAM", fmt(s.available), "of " + fmt(s.installed) + " installed", "▦")}
    ${stat("Remote RAM", fmt(S.remoteFree), "Available via SSH", "▤", "violet")}
    ${stat("RPC memory", fmt(S.rpcFree), "Free on recognized devices", "⚡", "aqua")}
    ${stat("Local disk", fmt(s.diskFree), "Free of " + fmt(s.diskTotal), "▣", "orange")}
  </div>
  <div style="display:grid;grid-template-columns:1fr 290px;gap:14px">
    ${panel("Memory activity", `<div class="row" style="font-size:13px;margin-bottom:6px"><span class="row" style="gap:6px"><span style="width:8px;height:8px;border-radius:50%;background:var(--bridge)"></span><span class="hint">In use</span><b>${fmt(s.available != null ? s.installed - s.available : null)}</b></span><span class="row" style="gap:6px"><span style="width:8px;height:8px;border-radius:50%;background:var(--aqua)"></span><span class="hint">Available</span><b>${fmt(s.available)}</b></span></div>${chartSvg()}`, badge("Live", "aqua"))}
    ${panel("This PC", `${detail("Processor", s.cpuName)}${detail("GPU", s.gpuName || "Unknown")}${detail("Logical CPUs", String(s.cores))}${detail("Installed RAM", fmt(s.installed))}<div class="hr"></div>${detail("Device capacity", fmt(s.installed + (S.nominal || 0)))}<div class="hint">Installed RAM plus distinct SSH hosts. GPU memory shares this PC's RAM. RPC capacity may overlap.</div>`)}
  </div>
  ${panel("Resource map", `<div class="row wrap" style="gap:0">
      ${node("This PC", s.cpuName, "▭", "bridge", "Settings")}<div class="wire"></div>
      ${node("Coordinator", sessionText, "∿", "violet", "Inference")}<div class="wire"></div>
      <div class="col" style="gap:10px">${node("RAM Cluster", `${S.rpcDevices.length} RPC ${S.rpcDevices.length === 1 ? "device" : "devices"}`, "▤", "aqua", "RAM Cluster")}${node("Storage", `${S.volumes.length} volumes • ${S.volumes.filter((v) => v.remote).length} remote`, "▣", "orange", "Storage")}</div>
    </div><div class="hr"></div><div class="row hint"><span class="badge">${esc(sshText)}</span><span class="spacer"></span><span>${esc(latency)}</span><span class="spacer"></span><span>${esc(sessionText)}</span></div>`)}
  `;
}

function planEditor(prefix, includePort, includeBatch) {
  const p = S.prefs.plan;
  return `<div class="row wrap">
    <span class="hint">Layers</span><input data-keep="${prefix}_layers" style="width:70px" value="${p.layers}">
    <span class="hint">Context</span><input data-keep="${prefix}_context" style="width:95px" value="${p.context}">
    <span class="hint">Tensor split</span><input data-keep="${prefix}_split" style="flex:1;min-width:140px" placeholder="Automatic" value="${esc(p.split)}">
    ${includePort ? `<span class="hint">Port</span><input data-keep="${prefix}_port" style="width:85px" value="${p.port}">` : ""}
    ${includeBatch ? `<span class="hint">Batch</span><input data-keep="${prefix}_batch" style="width:80px" placeholder="512" value="${p.batch ?? ""}">` : ""}
    <button class="primary" onclick="App.applyPlan('${prefix}',${includePort},${includeBatch})">Apply</button>
  </div>
  <div class="hint" style="margin-top:8px">One positive weight per device in order (${S.devices.length} selected). Leave blank for automatic distribution.</div>`;
}

function pageCluster() {
  const running = !!S.session;
  const devices = S.devices.map((d) => `<div class="device-row">
      ${badge(d.id, d.remote ? "aqua" : "bridge")}
      <span style="width:170px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="${esc(d.label)}">${esc(d.label)}</span>
      <div class="progress bar ${d.remote ? "aqua" : ""}"><span style="width:${(pct(d.free, d.total) * 100).toFixed(1)}%"></span></div>
      <span class="spacer"></span><span class="hint" style="min-width:170px;text-align:right">${fmt(d.free)} free / ${fmt(d.total)}</span>
    </div>`).join("");
  const members = S.external != null
    ? `<div class="row">${badge(`Existing loopback • ${S.external}`, "aqua")}<button onclick="App.detach()">Detach</button></div><div class="hint" style="margin-top:8px">Only the attached port is selected. Detaching leaves the external process running.</div>`
    : `${S.prefs.workers.length ? S.prefs.workers.map((w) => `<div class="row" style="padding:4px 0">
        <label class="check"><input type="checkbox" ${S.excluded.includes(w.id) ? "" : "checked"} onchange="App.exclude('${w.id}', this.checked)"> ${esc(w.name)}</label>
        <span class="spacer"></span>
        ${S.hosts[w.id] ? `<span class="hint">${fmt(S.hosts[w.id].free)} available</span>` : ""}
        ${S.ports[w.id] != null ? badge("Port " + S.ports[w.id], "bridge") : `<button class="small" ${!w.enabled || S.probing.includes(w.id) ? "disabled" : ""} onclick="App.probe('${w.id}')">Connect</button>`}
      </div>`).join("") : ""}${(S.prefs.lan || []).map((l) => {
        const endpoint = `${l.host}:${l.rpcPort}`;
        const dev = S.devices.find((d) => d.label === endpoint);
        return `<div class="row" style="padding:4px 0">
        <label class="check"><input type="checkbox" ${S.excluded.includes(l.id) ? "" : "checked"} onchange="App.exclude('${l.id}', this.checked)"> ${esc(l.name)}</label>
        <span class="spacer"></span>
        ${dev ? badge(`LAN • ${fmt(dev.free)} free`, "aqua") : `<span class="hint">LAN ${esc(endpoint)}${l.enabled ? " • not connected" : " • disabled"}</span>`}
      </div>`;
      }).join("")}${!S.prefs.workers.length && !(S.prefs.lan || []).length ? `<div class="hint">No SSH workers yet.</div>` : ""}
      <div class="row" style="margin-top:8px"><input data-keep="group_name" placeholder="Cluster name" style="flex:1" value=""><button onclick="App.saveGroup()">Save selection</button>
      <select onchange="App.loadGroup(this.value)"><option value="">Load cluster</option>${Object.keys(S.prefs.groups).sort().map((n) => `<option value="${esc(n)}">${esc(n)}</option>`).join("")}</select></div>
      <div class="hint" style="margin-top:8px">Selected workers join inference after connecting. Check the device list before starting.</div>`;
  const runningPanel = running
    ? panel("Running model • " + S.activeName, Object.keys(S.metrics.allocations).length
        ? Object.keys(S.metrics.allocations).sort().map((k) => detail(k, fmt(S.metrics.allocations[k], 2))).join("")
        : `<div class="hint">Waiting for llama.cpp allocation events…</div>`, `<button class="small" onclick="App.go('Inference')">View session</button>`, "∿")
    : "";
  return `<div class="grid3" style="margin-bottom:14px">
      ${stat("Nominal capacity", fmt(S.sample.installed + (S.nominal || 0)), "This PC + unique probed hosts", "▤")}
      ${stat("Host RAM free", fmt(S.remoteFree), "After reported cgroup limits", "▦", "violet")}
      ${stat("RPC free", fmt(S.rpcFree), "Device report • may overlap RAM", "⚡", "aqua")}
    </div>
    ${panel("Inference devices", `${S.deviceError ? `<div class="warn-text" style="margin-bottom:8px">${esc(S.deviceError)}</div>` : ""}${devices || `<div class="hint">No devices reported yet.</div>`}
      ${S.rpcDevices.length === 0 ? `<div class="hint" style="margin-top:8px">To use remote memory, connect a worker over SSH or verify an existing trusted loopback tunnel.</div>` : ""}
      <div class="hr"></div><div class="row hint"><span>${esc(S.version || "")}</span><span class="spacer"></span><span>${S.checkedAt && S.devices.length ? "Checked " + fmtTime(S.checkedAt) : ""}</span></div>`, `${S.discovering ? badge("Querying llama.cpp…", "bridge") : ""}<button class="small" ${S.discovering ? "disabled" : ""} onclick="App.discover()">Check devices</button>`, "⚙")}
    ${panel("Cluster members", `<div class="row" style="margin-bottom:8px"><button class="small" onclick="App.go('SSH Connections')">＋ Manage SSH workers</button><span class="spacer"></span>
      ${S.external == null ? `<span class="hint">Existing tunnel</span><input data-keep="ext_port" style="width:85px" value="50053"><button class="small" onclick="App.attach()">Attach &amp; verify</button>` : ""}</div>${members}`, "", "⬡")}
    ${runningPanel}
    ${panel("Layer distribution", planEditor("cl", false, false), `<button class="small" onclick="App.go('Inference')">Open inference</button>`, "☰")}`;
}

function pageSSH() {
  const workers = S.prefs.workers;
  let list;
  if (!workers.length) {
    list = panel("", `<div class="empty"><div class="big">⌨</div><b>Connect a worker</b><div class="hint" style="margin-top:6px">Add a trusted Linux or Windows host. Paste an SSH command to fill the connection details.</div></div><div class="hint">For a new host, verify its fingerprint with your administrator and connect in a terminal first. Passwords are never collected.</div>`);
  } else {
    list = workers.map((w) => {
      const probe = S.probing.includes(w.id);
      const h = S.hosts[w.id];
      const statusText = !w.enabled ? "Disabled" : probe ? "Checking" : !h ? "Offline" : "Probed";
      const tunnel = S.tunnelIds.includes(w.id);
      const port = S.ports[w.id];
      const link = S.links[w.id];
      const linkTesting = S.linksTesting.includes(w.id);
      const linkHtml = link
        ? `<div class="hint" style="margin:6px 0">Link: upload <b>${esc(fmt(link.up))}/s</b>, download ${esc(fmt(link.down))}/s${link.up < 2 * 1024 * 1024 ? ` <span class="warn-text">• slow upload • model loading can take hours</span>` : ""}</div>`
        : linkTesting ? `<div class="hint" style="margin:6px 0">Testing link speed…</div>` : "";
      const tunnelBadge = tunnel && port != null ? badge(S.rpcDevices.some((d) => d.label === `127.0.0.1:${port}`) ? `RPC verified • ${port}` : `Tunnel • ${port}`, "bridge") : "";
      const hostHtml = h ? `
        <div class="grid2" style="margin:8px 0">
          <div>${detail("Platform", h.os)}${detail("Logical CPUs", h.cpu)}${detail("GPU", h.gpu || "Unreported")}</div>
          <div>${detail("RAM free", `${fmt(h.free)} / ${fmt(h.total)}`)}${detail("Disk free", `${fmt(h.space)} / ${fmt(h.disk)}`)}${detail("Uptime", h.uptime != null ? (h.uptime / 3600).toFixed(1) + " h" : "Unknown")}</div>
        </div>
        <div class="hint">Probe completed in ${h.ms} ms at ${fmtTime(h.date)}. Includes authentication and commands.</div>
        ${!S.uniqueWorkerIds.includes(w.id) ? badge("Duplicate host • excluded from totals", "orange") : ""}`
        : "";
      return panel("", `
        <div class="row top">
          <div class="row">▤ <b>${esc(w.name)}</b> ${badge(statusText, h ? "aqua" : "")}</div>
          <span class="spacer"></span>
          <label class="check hint"><input type="checkbox" ${w.enabled ? "checked" : ""} onchange="App.toggleWorker('${w.id}', this.checked)"> Enabled</label>
          <button class="small" onclick="App.openWorker('${w.id}')">Edit</button>
          <button class="small danger" onclick="App.removeWorker('${w.id}')">Forget…</button>
        </div>
        <div class="hint" style="margin:6px 0">${esc(w.user)}@${esc(w.host)}  ·  Port ${w.port}  ·  ${w.key ? "Identity file" : "SSH agent"}</div>
        ${linkHtml}
        ${hostHtml}
        ${S.failures[w.id] ? `<div class="warn-text">⚠ ${esc(S.failures[w.id])}</div>` : ""}
        <div class="row wrap" style="margin-top:8px">
          <button class="small" ${!w.enabled || probe ? "disabled" : ""} onclick="App.probe('${w.id}')">Probe</button>
          ${!w.windows ? `<button class="small" ${!w.enabled || linkTesting ? "disabled" : ""} onclick="App.testSpeed('${w.id}')">Test speed</button>` : ""}
          ${tunnel
            ? `<button class="small" onclick="App.disconnect('${w.id}')">Disconnect</button>${tunnelBadge}`
            : `<button class="small" ${!w.enabled || probe ? "disabled" : ""} onclick="App.tunnel('${w.id}', false)">Tunnel to RPC</button>${!w.windows ? `<button class="small" ${!w.enabled || probe ? "disabled" : ""} onclick="App.tunnel('${w.id}', true)">Start RPC + tunnel</button>` : ""}`}
          <span class="spacer"></span><span class="mono hint">RPC 127.0.0.1:${w.rpcPort}</span>
        </div>`);
    }).join("");
  }
  return `<div class="row" style="margin-bottom:12px"><div class="hint">OpenSSH uses your local agent (ssh-agent) or a key file. Host verification is required.</div><span class="spacer"></span><button class="primary" onclick="App.openWorker(null)">＋ Add worker</button></div>${list}${lanPanelHtml()}`;
}

function lanPanelHtml() {
  const lan = S.prefs.lan || [];
  const scan = S.lanScan || { active: false, progress: 0, found: [], error: "" };
  const added = (host, port) => lan.some((w) => w.host === host && w.rpcPort === port);
  const foundRows = scan.found.map((f) => `<div class="row wrap" style="padding:4px 0">
      <b>${esc(f.host)}</b><span class="hint">${esc(f.host)}:${f.rpcPort}</span>
      ${f.ok ? badge(`${fmt(f.free)} free / ${fmt(f.total)}`, "aqua") : `<span class="warn-text">⚠ ${esc(f.error)}</span>`}
      <span class="spacer"></span>
      ${f.ok && !added(f.host, f.rpcPort) ? `<button class="small primary" onclick="App.addLan('${esc(f.host)}', ${f.rpcPort})">Add</button>` : added(f.host, f.rpcPort) ? badge("Added", "bridge") : ""}
    </div>`).join("");
  const hostRows = lan.map((w) => {
    const endpoint = `${w.host}:${w.rpcPort}`;
    const dev = S.devices.find((d) => d.label === endpoint);
    return `<div class="row wrap" style="padding:4px 0">
      <label class="check"><input type="checkbox" ${w.enabled ? "checked" : ""} onchange="App.setLanEnabled('${w.id}', this.checked)"> <b>${esc(w.name)}</b></label>
      <span class="hint">${esc(endpoint)}</span>
      ${dev ? badge(`${fmt(dev.free)} free`, "aqua") : w.enabled ? badge("Not connected", "orange") : badge("Disabled", "")}
      <span class="spacer"></span>
      <button class="small danger" onclick="App.removeLan('${w.id}')">Remove</button>
    </div>`;
  }).join("");
  return `<div style="margin-top:14px">${panel("LAN devices • direct and fast", `
    <div class="hint">On the other PC start the llama.cpp RPC server on all interfaces: <span class="mono">ggml-rpc-server --host 0.0.0.0 --port 50052</span>. Then allow port 50052 in its firewall. A LAN link is direct and much faster than a remote relay.</div>
    <div class="row wrap" style="margin:8px 0">
      <button class="small" ${scan.active ? "disabled" : ""} onclick="App.scanLan()">${scan.active ? `Scanning… ${scan.progress}%` : "Find LAN devices"}</button>
      <span class="spacer"></span>
      <input data-keep="lan_host" placeholder="192.168.1.20" style="width:140px">
      <input data-keep="lan_port" placeholder="50052" style="width:80px" value="50052">
      <button class="small" onclick="App.addLanManual()">Add by IP</button>
    </div>
    ${scan.error ? `<div class="warn-text" style="margin:6px 0">⚠ ${esc(scan.error)}</div>` : ""}
    ${foundRows ? `<div class="hr"></div>${foundRows}` : ""}
    ${hostRows ? `<div class="hr"></div>${hostRows}` : (!foundRows && !scan.active ? `<div class="hint" style="margin-top:6px">No LAN devices added yet.</div>` : "")}
  `, "", "⌁")}</div>`;
}

function pageStorage() {
  const cs = S.copyState;
  const copyRow = cs.active
    ? `<div class="progress" style="width:140px"><span style="width:${(cs.fraction * 100).toFixed(1)}%"></span></div><button class="small" onclick="App.pauseCopy()">Pause</button>`
    : `<button class="small" onclick="App.copyStart()">Copy or resume…</button>`;
  const volHtml = S.volumes.map((v) => panel("", `
      <div class="row" style="margin-bottom:6px"><span style="font-size:18px;color:var(--bridge)">${v.remote ? "☁" : "▣"}</span><b>${esc(v.name)}</b>${badge(v.fs)}${badge(v.writable ? "Read / write" : "Read only", v.writable ? "aqua" : "orange")}
        <span class="spacer"></span><button class="small" onclick="App.reveal('${esc(v.path)}')">Browse</button></div>
      <div class="hint">${esc(v.path)}</div>
      ${v.total && v.used == null ? "" : ""}
      <div class="progress" style="margin:8px 0"><span style="width:${(pct(v.total - v.free, v.total) * 100).toFixed(1)}%"></span></div>
      <div class="row hint"><span>${fmt(v.total - v.free)} used</span><span class="spacer"></span><span>${fmt(v.free)} free</span><span class="spacer"></span><span>${fmt(v.total)} total</span></div>`)).join("");
  const locals = S.volumes.filter((v) => !v.remote);
  const localFree = locals.reduce((a, v) => a + (v.free ?? 0), 0);
  const localTotal = locals.reduce((a, v) => a + (v.total ?? 0), 0);
  const combined = locals.length
    ? panel("This PC • combined drives", `
      <div class="progress" style="margin:8px 0"><span style="width:${(pct(localTotal - localFree, localTotal) * 100).toFixed(1)}%"></span></div>
      <div class="row hint"><span>${fmt(localTotal - localFree)} used</span><span class="spacer"></span><span>${fmt(localFree)} free</span><span class="spacer"></span><span>${fmt(localTotal)} total</span></div>
      <div class="hint" style="margin-top:6px">Sum of ${locals.length} local ${locals.length === 1 ? "drive" : "drives"}: ${locals.map((v) => esc(v.name)).join(", ")}</div>`, "", "▣")
    : "";
  const sshHomes = S.uniqueWorkerIds.map((id) => {
    const w = S.prefs.workers.find((x) => x.id === id);
    const h = S.hosts[id];
    if (!w || !h) return "";
    return panel(w.name + " • SSH home", `${detail("Filesystem", h.fs + " · " + (h.writable ? "Writable" : "Write access unknown"))}${detail("Available", fmt(h.space) + " / " + fmt(h.disk))}`, "", "▤");
  }).join("");
  return `<div class="panel"><div class="row wrap"><span class="hint">Local disk available • ${fmt(S.sample.diskFree)}</span><span class="spacer"></span>${copyRow}
      <button class="small" onclick="App.go('Downloads')">Download Model</button></div>
      <div class="row wrap" style="margin-top:10px">
        <input data-keep="copy_src" placeholder="Source file, e.g. C:\\Downloads\\model.gguf" style="flex:1;min-width:220px" value="">
        <input data-keep="copy_tgt" placeholder="Destination folder, e.g. D:\\Models" style="flex:1;min-width:200px" value="">
      </div>
      <div class="hint" style="margin-top:6px">Copies use an exclusive partial file and never replace an existing destination. Resume checks the saved prefix.</div>
    </div>
    ${combined}
    ${volHtml}
    ${sshHomes}`;
}

function pageModels() {
  const q = ui.modelFilter.toLowerCase();
  const models = S.models.filter((m) => !q || m.name.toLowerCase().includes(q));
  const cards = models.map((m) => {
    const est = m.problem ? null : estimate(m);
    const open = !!ui.openModels[m.id];
    const head = m.problem ? badge(m.problem, "orange") : badge(est.verdict, est.verdict === "May fit" ? "aqua" : "orange");
    return panel("", `
      <div class="row"><span style="font-size:19px;color:var(--indigo)">◈</span><b>${esc(m.name)}</b>${badge(m.location)}<span class="spacer"></span>${head}</div>
      <div class="row hint" style="margin:6px 0"><span>${fmt(m.bytes)} weights</span> · <span>${m.quant === "Unknown" ? "Quantization unknown" : esc(m.quant)}</span> · <span>${esc(m.header.architecture || "Architecture unknown")}</span><span class="spacer"></span><b>${est ? fmt(est.needed) + " estimated" : ""}</b></div>
      <details ${open ? "open" : ""} ontoggle="App.toggleModel('${m.id}', this.open)"><summary>Compatibility and location</summary>
        <div class="col" style="margin-top:8px">
          <div class="hint mono">${esc(m.path)}</div>
          ${est ? detail("KV cache", fmt(est.kv) + (m.header.kvBytes == null ? " at 256 KiB per token (assumed)" : " at FP16")) : ""}
          ${est ? detail("Runtime reserve", fmt(est.overhead)) : ""}
          ${est ? detail("Local staging", fmt(est.staging)) : ""}
          ${m.header.context != null ? detail("Training context", String(m.header.context)) : ""}
          <div class="hint">Estimates use the selected devices. Layers, driver overhead and manual splits can still prevent loading.</div>
        </div>
      </details>
      <div class="row" style="margin-top:8px">
        ${m.remote
          ? `<span class="hint">Mount the remote folder and add it to the library to run locally.</span>`
          : `<button class="small" onclick="App.reveal('${esc(m.path.replace(/\\/g, "\\\\"))}')">Open folder</button><span class="spacer"></span><button class="small primary" ${m.problem ? "disabled" : ""} onclick="App.useModel('${esc(m.id)}')">▶ Use for inference</button>`}
      </div>`);
  }).join("");
  const empty = models.length === 0
    ? panel("", `<div class="empty"><div class="big">◈</div><b>${S.scanning ? "Looking for models…" : "No matching models"}</b><div class="hint" style="margin-top:6px">Choose a folder with GGUF weights or scan a connected host.</div></div>`)
    : "";
  return `<div class="row wrap" style="margin-bottom:10px">
      <input data-keep="model_filter" placeholder="Filter models" style="width:240px" value="${esc(ui.modelFilter)}" oninput="App.setModelFilter(this.value)">
      <span class="spacer"></span>
      <button class="primary" onclick="App.openDownloadForm()">⇩ Download Model</button>
      <select onchange="App.scanSSH(this.value); this.value=''"><option value="">Scan SSH</option>${S.uniqueWorkerIds.map((id) => `<option value="${id}">${esc(S.prefs.workers.find((w) => w.id === id)?.name || "")}</option>`).join("")}</select>
    </div>
    <div class="panel"><div class="row wrap" style="margin-bottom:8px">${badge(fmt(S.activeMemory) + " estimated headroom", "bridge")}<span class="spacer"></span><span class="hint">Context</span>
      <input data-keep="models_context" style="width:90px" value="${S.prefs.plan.context}"><button class="small" onclick="App.applyPlan('models', false, false, true)">Apply</button>
      <button class="small" onclick="App.go('RAM Cluster')">Change cluster</button></div>
      <div class="row wrap"><input data-keep="folder_input" placeholder="Extra model folder, e.g. D:\\Models" style="flex:1;min-width:220px" value=""><button onclick="App.addFolder()">Add folder</button></div>
      <div class="hint" style="margin-top:6px">Scans ~\\models, ~\\llama.cpp\\models, ~\\.cache\\llama.cpp, ~\\.ollama\\models and extra folders${S.scanning ? " • scanning…" : ""}.</div>
    </div>
    ${empty}${cards}`;
}

function estimate(m) {
  const kvBytes = m.header.kvBytes;
  const ctx = S.prefs.plan.context;
  const kv = Math.max(ctx, 0) * (kvBytes ?? 256 * 1024);
  const overhead = Math.max(512 * MiB, m.bytes * 0.12);
  const needed = m.bytes + kv + overhead;
  const staging = m.staging ? m.bytes : 0;
  let verdict;
  if (staging > 0 && (S.sample.diskFree ?? 0) < staging + 256 * MiB) verdict = "Check staging space";
  else if (S.activeMemory != null) verdict = needed <= S.activeMemory ? "May fit" : "Insufficient headroom";
  else verdict = "Memory unknown";
  return { kv, overhead, needed, staging, verdict };
}

function llamaSetupHtml() {
  const l = S.llamaSetup || { active: false, progress: 0, message: "", error: "" };
  if (l.active) {
    return `<div class="notice" style="margin-top:10px"><span>ℹ</span><div style="flex:1">
      <div>${esc(l.message || "Downloading llama.cpp…")}</div>
      <div class="progress" style="height:8px;margin-top:6px"><span style="width:${Math.round((l.progress || 0) * 100)}%"></span></div>
    </div></div>`;
  }
  return `<div class="notice" style="margin-top:10px"><span>ℹ</span><span style="flex:1">llama.cpp is not set up yet. Inference needs a llama.cpp build with llama-server.exe. ${l.error ? `<span class="warn-text">${esc(l.error)}</span> ` : ""}Download it now, or choose a folder that already has llama.cpp.</span>
    <button class="small" onclick="App.installLlama()">Download llama.cpp</button>
    <button class="small" onclick="App.browseLlama()">Choose folder…</button>
    <button class="small" onclick="App.go('Settings')">Settings</button></div>`;
}

function pageInference() {
  const running = !!S.session || S.preparingModel;
  const sel = S.models.find((m) => m.id === S.selectedId) || null;
  const hasServer = !!S.tools.server;
  const canStart = !!sel && !sel.problem && !sel.remote && !S.discovering && hasServer;
  const statusBadge = running ? badge(S.preparingModel ? "Preparing local model" : S.healthy ? "Healthy" : (S.healthMessage || "Starting"), S.healthy ? "aqua" : "orange") : badge("Stopped");
  const loadingHtml = (() => {
    if (S.preparingModel) return `<div class="progress-box">
        <div class="row wrap"><span class="hint">Preparing model on local storage</span><span class="spacer"></span><b>${Math.round(S.stagingProgress * 100)}%</b></div>
        <progress max="1" value="${Math.max(0, Math.min(1, S.stagingProgress))}" style="width:100%;margin-top:8px"></progress>
        <div class="hint" style="margin-top:6px">Copying network model files to the local cache before llama.cpp loads them.</div>
      </div>`;
    if (S.healthy) return "";
    const events = S.metrics.events || [];
    const elapsed = Math.max(0, Math.floor((Date.now() - (S.session?.started ?? Date.now())) / 1000));
    const stage = S.healthMessage || "Starting llama-server.exe and connecting to the workers.";
    const allocs = Object.keys(S.metrics.allocations || {}).sort().map((k) => detail(k, fmt(S.metrics.allocations[k], 2))).join("");
    const steps = events.slice(-10).map((e) => `<li>${esc(e)}</li>`).join("");
    return `<div class="progress-box">
        <div class="row wrap"><span class="hint">Working</span><span class="spacer"></span><b>${elapsed} s</b></div>
        <div class="hint" style="margin-top:2px">${esc(stage)}</div>
        <div class="row wrap" style="margin-top:8px"><span class="hint">Memory reserved</span><span class="spacer"></span><span>${S.metrics.buffers > 0 ? fmt(S.metrics.buffers, 2) : "Not yet"}</span></div>
        ${allocs ? `<div style="margin-top:4px">${allocs}</div>` : ""}
        ${S.resident != null ? `<div class="row wrap" style="margin-top:4px"><span class="hint">Server memory in use</span><span class="spacer"></span><span>${fmt(S.resident, 2)}</span></div>` : ""}
        ${steps ? `<div class="hint" style="margin-top:8px">Recent steps</div><ol class="steps">${steps}</ol>` : ""}
        <div class="hint" style="margin-top:8px">Big models can take minutes to load, mostly on CPU. This page updates every second. Press Stop to cancel.</div>
      </div>`;
  })();
  const serverPanel = panel("", `
    <div class="row"><b>∿ llama.cpp server</b>${statusBadge}<span class="spacer"></span>
      ${running ? `<button class="small danger" onclick="App.stopServer()">■ Stop</button>` : `<button class="small primary" ${canStart ? "" : "disabled"} onclick="App.startServer()">▶ Start server</button>`}</div>
    ${running
      ? `${detail("Model", S.activeName)}${loadingHtml}`
      : `<div class="row wrap" style="margin-top:8px">
          <select style="flex:1;min-width:220px" ${S.discovering ? "disabled" : ""} onchange="App.pickModelAndStart(this.value)">
            <option value="">${S.models.length ? "Pick a model…" : "No models found. Scan on the Models page."}</option>
            ${S.models.map((m) => `<option value="${esc(m.id)}" ${m.id === S.selectedId ? "selected" : ""} ${m.problem || m.remote ? "disabled" : ""}>${esc(m.name)}${m.problem ? " (has a problem)" : m.remote ? " (worker model; download or mount locally)" : ""}</option>`).join("")}
          </select>
          ${sel ? `<button class="small primary" ${canStart ? "" : "disabled"} onclick="App.startServer()">▶ Start server</button>` : ""}
          <button class="small" onclick="App.go('Models')">Manage models</button>
          ${sel && S.tools.cli ? `<button class="small" ${S.discovering ? "disabled" : ""} onclick="App.copyCli()">Copy CLI command</button>` : ""}</div>
        <div class="hint" style="margin-top:6px">${hasServer ? "Pick a model from the list. The server starts by itself." : ""}</div>
        <div style="margin-top:10px">${planEditor("inf", true, false)}</div>`}
    ${!running && !hasServer ? llamaSetupHtml() : ""}
    <div class="hr"></div>
    ${detail("Devices", (running ? S.activeDevices : S.devices).map((d) => d.id).join(", ") || "Default")}
    <div class="row" style="margin-top:6px"><span class="mono">${esc(S.baseURL)}</span><span class="spacer"></span><button class="small" onclick="App.go('Integrations')">Connect Codex</button></div>
    <div class="hint" style="margin-top:6px">Local API without authentication. Use trusted models. Only connect RPC endpoints you control.</div>`, "", "");
  const planning = !running && sel && S.planEstimate
    ? (() => {
        const e = S.planEstimate;
        return panel("Resource estimate", `
          <div class="grid2">
            <div>${detail("Weights • " + sel.quant, fmt(e.weights))}${detail(`KV cache • ${S.prefs.plan.context} tokens`, fmt(e.kv))}${detail("Runtime reserve", fmt(e.reserve))}${detail("Estimated total", fmt(e.needed))}</div>
            <div>${detail("Local available", fmt(S.localMemory, 2))}${detail("Remote available", fmt(S.remoteMemory, 2))}${detail("Combined", fmt(S.activeMemory, 2))}${detail("Estimated remaining", e.remaining == null ? "Unknown" : e.remaining < 0 ? fmt(-e.remaining) + " short" : fmt(e.remaining))}</div>
          </div>
          <div class="row wrap" style="margin-top:8px"><span class="hint">Projected weights</span><span class="spacer"></span>${Object.keys(e.placement).sort().map((id) => badge(id + " • " + fmt(e.placement[id]), id.startsWith("RPC") ? "aqua" : "bridge")).join("")}</div>
          <div class="row wrap" style="margin-top:8px"><span class="hint">Batch size</span><input data-keep="inf_batch" style="width:85px" placeholder="512" value="${S.prefs.plan.batch ?? ""}"><button class="small" onclick="App.applyPlan('inf', false, true, false, true)">Apply batch</button>
            <span class="spacer"></span>${S.external != null ? `<button class="small" onclick="App.detach()">Detach RPC ${S.external}</button>` : S.prefs.workers.filter((w) => S.ports[w.id] != null).map((w) => `<label class="check"><input type="checkbox" ${S.excluded.includes(w.id) ? "" : "checked"} onchange="App.exclude('${w.id}', this.checked)"> ${esc(w.name)}</label>`).join("")}
            <button class="small" onclick="App.go('RAM Cluster')">Manage workers</button></div>
          <div class="hint" style="margin-top:6px">Approximate layer placement. ${sel.header.layers == null ? "Layer count unavailable. Using 99 as the full-offload reference. " : ""}${sel.header.kvBytes == null ? "Cache estimate assumes 256 KiB per token." : "Cache estimate assumes FP16 keys and values."}</div>`, badge(e.verdict, e.verdict === "May fit" ? "aqua" : "orange"));
      })()
    : "";
  const m = S.metrics;
  const bench = S.began != null
    ? panel(running ? "Live benchmark" : "Benchmark summary", `
        <div class="grid2">
          <div>${detail("Before loading", fmt(S.before, 2))}${detail("After loading • estimate", fmt(S.after, 2))}${detail("Peak server RSS", fmt(S.peak))}${detail("Offloaded layers", m.offload || "Unavailable")}</div>
          <div>${detail("Prompt", m.promptSpeed != null ? m.promptSpeed.toFixed(2) + " tok/s" : "Unavailable")}${detail("Generation", m.speed != null ? m.speed.toFixed(2) + " tok/s" : "Unavailable")}${detail("Average generation", m.average != null ? m.average.toFixed(2) + " tok/s" : "Unavailable")}${detail("Elapsed", fmtDuration(((S.stopped ?? Date.now()) - S.began) / 1000))}</div>
        </div>
        ${running ? `<div class="row" style="margin-top:8px">${badge(S.healthy ? "Endpoint healthy" : "Awaiting server", S.healthy ? "aqua" : "orange")}<span class="hint">Server RSS ${fmt(S.resident)}</span><span class="spacer"></span><span class="hint">RPC in run ${S.activeDevices.filter((d) => d.remote).length}</span></div>` : ""}
        ${S.sessionError ? `<div class="hint warn-text" style="margin-top:6px">${esc(S.sessionError)}</div>` : ""}
        ${(m.warnings || []).map((w) => `<div class="hint" style="margin-top:4px">${esc(w)}</div>`).join("")}
        <div class="hint" style="margin-top:8px">Peak RSS is sampled on this PC. Remaining device memory subtracts reported model and KV buffers from the pre-load snapshot.</div>`,
        badge(S.verified ? "Distributed run verified" : S.activeDevices.some((d) => d.remote) ? "Distribution unverified" : "Local run", S.verified ? "aqua" : ""))
    : "";
  const hasMetrics = running || (m.events || []).length > 0;
  const metricsPanel = hasMetrics
    ? panel(running ? "Session metrics" : "Last session", `
        ${S.activeDevices.some((d) => d.remote) ? badge(S.verified ? "Distributed run verified" : "Awaiting allocations and a generated reply", S.verified ? "aqua" : "orange") : ""}
        ${Object.keys(m.allocations || {}).sort().map((k) => detail(k, fmt(m.allocations[k], 2))).join("")}
        ${S.reply ? detail("Context used", `${S.reply.input + S.reply.output} / ${m.context ?? (S.activePlan?.context ?? S.prefs.plan.context)} tokens`) + detail("Last response", `${S.reply.output} tokens in ${S.reply.seconds.toFixed(2)} s`) + detail("Generation rate", m.speed != null ? m.speed.toFixed(2) + " tokens/s" : "Unavailable") : ""}
        <details><summary>Filtered server events • ${(m.events || []).length}</summary><pre class="code mono" style="margin-top:6px">${esc((m.events || []).join("\n"))}</pre></details>`, "", "")
    : "";
  const canSend = S.healthy && !S.sending;
  const bubbles = (S.chat || []).map((line) => {
    const m = line.match(/^(You|Model|Error)\s+·\s+([\s\S]*)$/);
    if (!m) return `<div class="msg system"><div class="msg-body">${esc(line)}</div></div>`;
    const role = m[1] === "You" ? "user" : m[1] === "Model" ? "model" : "error";
    const who = role === "user" ? "You" : role === "model" ? (S.activeName || "Model") : "Error";
    return `<div class="msg ${role}"><div class="msg-role">${esc(who)}</div><div class="msg-body">${esc(m[2])}</div></div>`;
  }).join("");
  const chatEmpty = running
    ? (S.healthy ? "Type a message below to test the model." : "The model is still loading. Chat opens when the server is ready.")
    : "Pick a model from the list above. The server starts by itself. Then type here to test it.";
  const testPanel = panel("Chat • test the model", `
      <div id="chat-box" class="chat-box">${bubbles || `<div class="empty" style="padding:16px 8px"><div class="hint">${esc(chatEmpty)}</div></div>`}${S.sending ? `<div class="msg model"><div class="msg-role">${esc(S.activeName || "Model")}</div><div class="msg-body">Generating…</div></div>` : ""}</div>
      <div class="row wrap" style="margin-top:10px"><input data-keep="prompt_input" placeholder="${S.healthy ? "Type a message and press Enter" : "Start the server to chat"}" style="flex:1;min-width:220px" value="" onkeydown="if(event.key==='Enter')App.sendPrompt(false)">
        <button class="small primary" ${!canSend ? "disabled" : ""} onclick="App.sendPrompt(false)">Send</button>
        <button class="small" ${!canSend ? "disabled" : ""} onclick="App.sendPrompt(true)">Benchmark</button>
        <button class="small" ${(S.chat || []).length === 0 ? "disabled" : ""} onclick="App.clearChat()">Clear chat</button>
        ${S.sending ? badge("Waiting for reply…", "bridge") : ""}</div>
      <div class="hint" style="margin-top:8px">Each message is a standalone prompt to the model. Chat clears when you start a new server. Benchmark sends a fixed short prompt with up to 16 tokens.</div>`, "", "✉");
  return `${memoryPanel()}${serverPanel}${planning}${bench}${metricsPanel}${testPanel}`;
}

function pageIntegrations() {
  const clients = ["Codex CLI", "OpenCode", "VS Code", "API client", "Ollama", "OmniRoute"];
  const c = ui.integClient;
  const url = S.baseURL;
  let config = "";
  let help = "";
  if (c === "Codex CLI") {
    config = `model = "resourcebridge"\nmodel_provider = "resourcebridge"\n\n[model_providers.resourcebridge]\nname = "ResourceBridge"\nbase_url = "${url}"\nwire_api = "responses"\nrequires_openai_auth = false`;
    help = "Review the TOML below. Merge provider settings into %USERPROFILE%\\.codex\\config.toml and put the model keys above any tables. Keep your existing settings. Codex needs the Responses API and a model with enough context for tools.";
  } else if (c === "OpenCode") {
    config = JSON.stringify({
      provider: { resourcebridge: { npm: "@ai-sdk/openai-compatible", name: "ResourceBridge", options: { baseURL: url }, models: { resourcebridge: { name: "ResourceBridge" } } } },
      model: "resourcebridge/resourcebridge",
    }, null, 2);
    help = "Merge the provider and model into opencode.json. Use a model that supports tool calls.";
  } else if (c === "Ollama") {
    config = "set OLLAMA_HOST=http://127.0.0.1:11434 && ollama list";
    help = "Ollama runs separately from llama.cpp. List local models with this command. Ollama does not use this app's RPC cluster.";
  } else if (c === "API client") {
    config = `curl ${url}/responses -H "Content-Type: application/json" -d "{\\"model\\":\\"resourcebridge\\",\\"input\\":\\"Hello\\",\\"max_output_tokens\\":32}"`;
    help = "Test the Responses endpoint from a terminal after starting a server.";
  } else if (c === "VS Code") {
    config = `Base URL: ${url}\nModel: resourcebridge\nProvider: OpenAI compatible`;
    help = "In your client's OpenAI-compatible provider settings, enter these values. Field names and authentication requirements vary by extension.";
  } else {
    config = `Base URL: ${url}\nModel: resourcebridge\nProvider: OpenAI compatible`;
    help = "In your client's OpenAI-compatible provider settings, enter these values. Field names and authentication requirements vary by extension.";
  }
  return `${panel("Client configuration", `
      <div class="seg">${clients.map((x) => `<button class="${x === c ? "on" : ""}" onclick="App.setClient('${x}')">${x}</button>`).join("")}</div>
      <div class="row" style="margin:12px 0 6px"><b style="font-size:16px">${esc(c)}</b><span class="spacer"></span>${c !== "Ollama" ? badge(S.healthy ? "Server healthy" : "Server offline", S.healthy ? "aqua" : "") : ""}</div>
      <div class="hint" style="margin-bottom:8px">${esc(help)}</div>
      <pre class="code">${esc(config)}</pre>
      <div class="row" style="margin-top:10px"><button class="primary" onclick="App.copyConfig(${esc(JSON.stringify(config))})">Copy</button><span class="spacer"></span>${c !== "Ollama" ? `<button class="small" onclick="App.go('Inference')">Manage server</button>` : ""}</div>`, "", "⚯")}
    ${panel("Local tools", S.localTools.map((t) => detail(t.name, t.path)).join(""), "", "⚒")}`;
}

function pageDiagnostics() {
  if (!S.issues.length) {
    return panel("", `<div class="empty"><div class="big">✓</div><b>No current findings</b><div class="hint" style="margin-top:6px">Checks cover detected devices, indexed models and recent sessions.</div></div>`);
  }
  return S.issues.map((i) => panel("", `
      <div class="row"><b>⚠ ${esc(i.title)}</b><span class="spacer"></span><button class="small" onclick="App.go('${esc(i.page)}')">Open ${esc(i.page)}</button></div>
      <div class="hint" style="margin:4px 0">${esc(i.why)}</div>
      <div class="mono" style="margin:4px 0">${esc(i.evidence)}</div>
      <div class="hint">↳ ${esc(i.fix)}</div>`)).join("");
}

function pageSettings() {
  return `${panel("Monitoring", `
      <div class="row wrap"><span class="hint">Sample interval</span>
        <select onchange="App.setInterval(this.value)">${[1, 3, 5, 10].map((n) => `<option value="${n}" ${S.prefs.interval === n ? "selected" : ""}>${n} seconds</option>`).join("")}</select></div>
      <div class="hint" style="margin-top:8px">RAM availability uses the operating system's available physical memory. The chart keeps the latest 60 readings in memory.</div>`, "", "∿")}
    ${panel("llama.cpp", `
      ${detail("CLI", S.tools.cli || "Unavailable")}
      ${detail("Server", S.tools.server || "Unavailable")}
      ${detail("Local RPC binary", S.tools.rpc || "Unavailable")}
      <div class="hint" style="margin:8px 0">Only choose a trusted build. Refresh executes device discovery. Default paths include ~\\llama.cpp\\build\\bin and PATH.</div>
      <div class="row wrap"><input data-keep="bin_input" placeholder="Binary folder, e.g. C:\\llama.cpp\\build\\bin" style="flex:1;min-width:240px" value="${esc(S.prefs.bin)}">
        <button onclick="App.setBin()">Use this folder</button><button onclick="App.browseLlama()">Browse…</button><button onclick="App.defaultBin()">Use default paths</button></div>
      <div class="row wrap" style="margin-top:8px"><button class="small" onclick="App.installLlama()">Download llama.cpp</button>
        <span class="hint">${S.llamaSetup?.active ? esc(S.llamaSetup.message || "Downloading llama.cpp…") : S.llamaSetup?.error ? `<span class="warn-text">${esc(S.llamaSetup.error)}</span>` : "Downloads a Windows x64 build from the official llama.cpp releases into %LOCALAPPDATA%\\ResourceBridge\\llama.cpp."}</span></div>`, "", "⌨")}
    ${panel("Model folders", `
      ${S.prefs.folders.length ? S.prefs.folders.map((p) => `<div class="row" style="padding:2px 0"><span class="mono">${esc(p)}</span><span class="spacer"></span><button class="small" onclick="App.removeFolder(${esc(JSON.stringify(p))})">Stop indexing</button></div>`).join("") : `<div class="hint">No extra folders.</div>`}
      <div class="row" style="margin-top:8px"><input data-keep="settings_folder" placeholder="Folder path, e.g. D:\\Models" style="flex:1" value=""><button onclick="App.addFolderFrom('settings_folder')">Add folder</button></div>
      <div class="hint" style="margin-top:8px">Scans ~\\models, ~\\colibri-models, ~\\llama.cpp\\models, the llama.cpp cache and Ollama manifests.</div>`, "", "▣")}
    ${panel("About", `<div class="hint">ResourceBridge for Windows 0.3.1 • Profiles and preferences stay on this PC in %APPDATA%\\ResourceBridge. SSH credentials remain with OpenSSH.</div>`)}`;
}

// ---------- Modals ----------
function workerModalHtml() {
  const w = modal.worker;
  return `<div class="overlay" onclick="if(event.target===this)App.closeModal()"><div class="dialog" style="width:min(540px,96vw)">
    <h2>SSH worker</h2>
    <div class="row" style="margin:12px 0"><input data-keep="w_cmd" style="flex:1" placeholder="Paste: ssh -p 2222 user@host" value="${esc(modal.command)}" oninput="App.wcmd(this.value)" onpaste="setTimeout(()=>App.connectFromModal(), 0)"><button onclick="App.parseCmd()">Parse</button></div>
    <div class="hint" style="margin-bottom:6px">Paste an SSH command to connect and test at once. Fill the fields only to change details.</div>
    <div class="form-grid">
      <label class="field">Name<input data-keep="w_name" value="${esc(w.name)}" oninput="App.wf('name',this.value)"></label>
      <label class="field">Host<input data-keep="w_host" value="${esc(w.host)}" oninput="App.wf('host',this.value)"></label>
      <label class="field">Username<input data-keep="w_user" value="${esc(w.user)}" oninput="App.wf('user',this.value)"></label>
      <label class="field">SSH port<input data-keep="w_port" value="${esc(w.port)}" oninput="App.wnum('port',this.value)"></label>
      <label class="field">RPC port<input data-keep="w_rpc" value="${esc(w.rpcPort)}" oninput="App.wnum('rpcPort',this.value)"></label>
      <label class="field">Platform<select onchange="App.wf('windows', this.value==='windows')"><option value="linux" ${!w.windows ? "selected" : ""}>Linux</option><option value="windows" ${w.windows ? "selected" : ""}>Windows</option></select></label>
      <label class="field">Authentication<select onchange="App.setUseKey(this.value==='key')"><option value="agent" ${!modal.useKey ? "selected" : ""}>SSH agent / default identities</option><option value="key" ${modal.useKey ? "selected" : ""}>Key file</option></select></label>
      ${modal.useKey ? `<label class="field" style="grid-column:1/3">Identity file path<input data-keep="w_key" value="${esc(w.key)}" oninput="App.wf('key',this.value)" placeholder="C:\\Users\\you\\.ssh\\id_ed25519"></label>` : ""}
    </div>
    <label class="check" style="margin-top:12px"><input type="checkbox" ${w.retry ? "checked" : ""} onchange="App.wf('retry',this.checked)"> Retry interrupted sessions while open</label>
    <div class="hint" style="margin-top:10px">Only the path to your key is saved. Unlock keys with ssh-agent. Connect saves the worker, tests SSH access, opens the RPC tunnel and checks for RPC devices. Windows workers need OpenSSH Server, PowerShell and a separately started RPC process.</div>
    ${modal.error ? `<div class="warn-text" style="margin-top:8px">${esc(modal.error)}</div>` : ""}
    <div class="row" style="margin-top:16px"><span class="spacer"></span><button onclick="App.closeModal()">Cancel</button><button class="primary" onclick="App.connectFromModal()">Connect & test</button></div>
  </div></div>`;
}

function downloadModalHtml() {
  const d = modal;
  const variants = d.variants.filter((v) => !d.filter || v.title.toLowerCase().includes(d.filter.toLowerCase()));
  const target = S.targets.find((t) => t.id === d.targetId);
  const stage = S.targets.find((t) => t.id === d.stageId);
  const selected = d.variants.find((v) => v.id === d.selectedId);
  const avail = S.activeMemory;
  const fit = (v) => (v.bytes + 512 * MiB <= (avail ?? Infinity) ? "May fit" : "Insufficient headroom");
  const hintText = d.source === "Hugging Face" ? "owner/repository or huggingface.co file URL" : d.source === "Ollama" ? "Model name and tag, e.g. gemma3:1b" : "https://example.org/model.gguf";
  const variantList = variants.map((v) => `
      <div class="variant ${d.selectedId === v.id ? "sel" : ""}" onclick="App.pickVariant('${esc(v.id)}')">
        <span style="color:${d.selectedId === v.id ? "var(--bridge)" : "var(--muted)"}">${d.selectedId === v.id ? "●" : "○"}</span>
        <div style="flex:1;min-width:0"><b>${esc(v.quant)}</b><div class="hint" style="white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${esc(v.title)}</div></div>
        <span class="mono">${fmt(v.bytes, 2)}</span>${badge(fit(v), fit(v) === "May fit" ? "aqua" : "orange")}
      </div>`).join("");
  const targetOptions = S.targets.map((t) => `<option value="${esc(t.id)}" ${d.targetId === t.id ? "selected" : ""} ${d.source === "Ollama" && t.ssh ? "disabled" : ""}>${esc(t.name)} • ${t.free != null ? fmt(t.free) + " free" : "Unknown"}${t.ssh ? " • SSH" : ""}</option>`).join("");
  const stageOptions = S.targets.filter((t) => t.id !== d.targetId && !t.ssh).map((t) => `<option value="${esc(t.id)}" ${d.stageId === t.id ? "selected" : ""}>${esc(t.name)}${t.free != null ? " • " + fmt(t.free) + " free" : ""}</option>`).join("");
  let review = "";
  if (selected && target) {
    review = `${selected.title} (${fmt(selected.bytes, 2)}) to ${target.name}`;
    if (stage) review += ` • first stage on ${stage.name}`;
    if (d.source === "Ollama") review += " • layers are written directly to the Ollama store";
  }
  return `<div class="overlay" onclick="if(event.target===this)App.closeModal()"><div class="dialog">
    <div class="row"><h2 style="flex:1">Download Model</h2>${badge(fmt(avail, 2) + " available", "bridge")}</div>
    <div class="row wrap" style="margin:12px 0"><div class="seg">${["Hugging Face", "Ollama", "Direct URL"].map((s) => `<button class="${d.source === s ? "on" : ""}" onclick="App.dlSource('${s}')">${s}</button>`).join("")}</div></div>
    <div class="row wrap"><input data-keep="dl_query" style="flex:1;min-width:220px" placeholder="${hintText}" value="${esc(d.query)}" oninput="App.dlq(this.value)" onkeydown="if(event.key==='Enter')App.findModels()">
      <button class="primary" ${d.finding || !d.query.trim() ? "disabled" : ""} onclick="App.findModels()">${d.finding ? "Fetching…" : "Find models"}</button></div>
    ${d.source === "Hugging Face" ? `<details style="margin-top:8px" ${d.useToken || d.message ? "open" : ""}><summary>Private or gated repository</summary>
      <div class="row wrap" style="margin-top:8px">
        <label class="check"><input type="checkbox" ${d.useToken ? "checked" : ""} onchange="App.dlUseToken(this.checked)"> Use read token</label>
        <input data-keep="dl_token" type="password" placeholder="hf_…" style="flex:1;min-width:150px" value="">
        <button class="small" onclick="App.saveToken()">Save</button>
        <button class="small" onclick="App.forgetToken()">Forget</button>
      </div>
      <div class="hint" style="margin-top:4px">The token is stored in %APPDATA%\\ResourceBridge on this PC and is sent only to huggingface.co.${S.tokenSaved ? " A token is saved." : ""}</div>
    </details>` : ""}
    ${d.message ? `<div class="hint ${d.finding ? "" : "warn-text"}" style="margin-top:8px">${esc(d.message)}</div>` : ""}
    ${d.variants.length
      ? `<div class="row" style="margin-top:12px"><b>Variants</b><span class="spacer"></span>${d.variants.length > 6 ? `<input data-keep="dl_filter" style="width:170px" placeholder="Filter files" value="${esc(d.filter)}" oninput="App.dlFilter(this.value)">` : ""}<span class="hint">Context ${S.prefs.plan.context}</span></div>
        <div class="scroll" style="margin-top:6px">${variantList}</div>
        <div class="hint" style="margin-top:6px">Estimates include a 256 KiB/token cache allowance and runtime reserve. Check actual allocation before inference.</div>`
      : `<div class="hint" style="margin-top:10px">Look up the published files and sizes before choosing where to store them. No weights download during lookup.</div>`}
    <div class="hr"></div>
    <div class="row wrap">
      <span class="hint" style="width:80px">Destination</span>
      <select style="flex:1" onchange="App.setTarget(this.value)"><option value="">Choose storage…</option>${targetOptions}</select>
    </div>
    ${target ? `<div class="hint" style="margin-top:6px">${esc(target.path)}  ·  ${target.free != null ? fmt(target.free) + " free" : ""}${d.source === "Ollama" ? "  ·  Store: " + esc(S.paths.ollama) : ""}</div>` : ""}
    ${target && !target.ssh && d.source !== "Ollama" ? `<div class="row wrap" style="margin-top:8px"><span class="hint" style="width:80px">Staging</span>
      <select style="flex:1" onchange="App.setStage(this.value)"><option value="">Write to destination</option>${stageOptions}</select></div>` : ""}
    <div class="row" style="margin-top:16px"><button onclick="App.closeModal()">Cancel</button><span class="spacer"></span>${selected ? `<span class="hint">${fmt(selected.bytes)}  ·  ${selected.files.length} files</span>` : ""}
      <button class="primary" ${!target || !selected || d.finding ? "disabled" : ""} onclick="App.startDownload()">Download</button></div>
    ${review ? `<div class="hint" style="margin-top:8px">${esc(review)}</div>` : ""}
  </div></div>`;
}

function modalHtml() {
  if (!modal) return "";
  return modal.kind === "worker" ? workerModalHtml() : downloadModalHtml();
}

function render() {
  if (!S) {
    document.getElementById("root").innerHTML = `<div class="empty" style="margin:auto">Loading ResourceBridge…</div>`;
    return;
  }
  const active = document.activeElement;
  // Do not redraw while a drop-down is focused, or the open list closes.
  if (active && active.tagName === "SELECT") return;
  const activeKey = active && active.dataset ? active.dataset.keep : null;
  const selStart = active && typeof active.selectionStart === "number" ? active.selectionStart : null;
  const selEnd = active && typeof active.selectionEnd === "number" ? active.selectionEnd : null;
  const kept = {};
  document.querySelectorAll("[data-keep]").forEach((el) => {
    kept[el.dataset.keep] = el.type === "checkbox" ? el.checked : el.value;
  });
  const oldChat = document.getElementById("chat-box");
  const chatScroll = oldChat ? oldChat.scrollTop : null;
  const chatAtBottom = oldChat ? oldChat.scrollHeight - oldChat.scrollTop - oldChat.clientHeight < 40 : true;
  const oldMain = document.querySelector("main");
  const mainScroll = oldMain ? oldMain.scrollTop : 0;
  const samePage = lastRenderedPage === page;
  const oldDialog = document.querySelector(".dialog");
  const dialogScroll = oldDialog ? oldDialog.scrollTop : 0;
  const sameModal = modal != null && modal === lastRenderedModal;
  const openDetails = Array.from(document.querySelectorAll("details")).map((d) => d.open);
  let body;
  switch (page) {
    case "Overview": body = pageOverview(); break;
    case "RAM Cluster": body = pageCluster(); break;
    case "SSH Connections": body = pageSSH(); break;
    case "Storage": body = pageStorage(); break;
    case "Models": body = pageModels(); break;
    case "Downloads": body = pageDownloads(); break;
    case "Inference": body = pageInference(); break;
    case "Integrations": body = pageIntegrations(); break;
    case "Diagnostics": body = pageDiagnostics(); break;
    case "Settings": body = pageSettings(); break;
    default: body = "";
  }
  document.getElementById("root").innerHTML = sidebar() + `<main>${header()}${notices()}${body}</main>`;
  document.getElementById("modal-root").innerHTML = modalHtml();
  // The page is redrawn every second. Keep the scroll position so the view does not jump to the top.
  const newMain = document.querySelector("main");
  if (newMain) newMain.scrollTop = samePage ? mainScroll : 0;
  lastRenderedPage = page;
  const newDialog = document.querySelector(".dialog");
  if (newDialog) newDialog.scrollTop = sameModal ? dialogScroll : 0;
  lastRenderedModal = modal;
  // Keep expanded sections open across redraws.
  document.querySelectorAll("details").forEach((d, i) => {
    if (openDetails[i]) d.open = true;
  });
  document.querySelectorAll("[data-keep]").forEach((el) => {
    const k = el.dataset.keep;
    if (k in kept) {
      if (el.type === "checkbox") el.checked = kept[k];
      else el.value = kept[k];
    }
  });
  if (activeKey) {
    const el = document.querySelector(`[data-keep="${activeKey}"]`);
    if (el) {
      el.focus({ preventScroll: true });
      if (selStart != null) {
        try { el.setSelectionRange(selStart, selEnd); } catch {}
      }
    }
  }
  const chatBox = document.getElementById("chat-box");
  if (chatBox) {
    const key = (S.chat || []).length + ":" + (S.sending ? 1 : 0);
    if (key !== lastChatKey || chatAtBottom) {
      lastChatKey = key;
      chatBox.scrollTop = chatBox.scrollHeight;
    } else if (chatScroll != null) {
      chatBox.scrollTop = chatScroll;
    }
  }
}

let lastChatKey = "";
let lastRenderedPage = "";
let lastRenderedModal = null;

function pageDownloads() {
  const r = S.rate;
  const records = S.jobs.filter((j) => {
    if (ui.filter === "Active") return workingStates().includes(j.status) || j.status === "Queued";
    if (ui.filter === "Finished") return j.status === "Completed";
    if (ui.filter === "Attention") return ["Paused", "Destination disconnected", "Failed"].includes(j.status);
    return true;
  });
  const rows = records.map((j) => downloadRow(j)).join("");
  const empty = records.length === 0
    ? panel("", `<div class="empty"><div class="big">⇩</div><b>${S.jobs.length === 0 ? "Your model downloads" : "No matches"}</b><div class="hint" style="margin-top:6px">Choose a model and destination. Review the size and storage requirements before starting.</div></div>`)
    : "";
  return `<div class="row wrap" style="margin-bottom:12px">
      <div class="seg">${["All", "Active", "Attention", "Finished"].map((f) => `<button class="${ui.filter === f ? "on" : ""}" onclick="App.setDlTab('${f}')">${f}</button>`).join("")}</div>
      <span class="spacer"></span><button class="primary" onclick="App.openDownloadForm()">⇩ Download Model</button>
    </div>
    <div class="grid3" style="margin-bottom:14px">
      ${stat("In queue", String(S.jobs.filter((j) => j.status === "Queued" || workingStates().includes(j.status)).length), "One transfer at a time", "⇩")}
      ${stat("Transfer speed", r != null ? fmt(r) + "/s" : "—", S.runningId == null ? "No active transfer" : "Measured from progress", "◔", "aqua")}
      ${stat("Local disk free", fmt(S.sample.diskFree), "Network drives can use local cache", "▣", "orange")}
    </div>
    ${S.transferWarning ? `<div class="warn-text" style="margin-bottom:8px">⚠ ${esc(S.transferWarning)}</div>` : ""}
    ${empty}${rows}
    <div class="hint">Pausing preserves partial files. Resume checks the source identity and byte range before appending. Completed staging copies are kept for recovery.</div>`;
}

function workingStates() {
  return ["Fetching metadata", "Checking compatibility", "Downloading", "Verifying", "Transferring"];
}

function downloadRow(j) {
  const active = S.runningId === j.id;
  const working = workingStates();
  const tint = ["Failed", "Destination disconnected"].includes(j.status) ? "orange" : j.status === "Completed" ? "aqua" : ["Cancelled", "Paused"].includes(j.status) ? "" : "bridge";
  const prog = j.variant.bytes > 0 ? Math.min(1, j.received / j.variant.bytes) : 0;
  const pausable = j.source !== "Ollama" && !(j.stage ?? j.target).ssh && j.variant.files.every((f) => f.sha != null || f.etag != null);
  let buttons = "";
  if (active || j.status === "Queued") {
    if (j.status === "Queued") buttons += `<button class="small" onclick="App.retryDownload('${j.id}')">Start</button>`;
    if (pausable && j.status === "Downloading") buttons += `<button class="small" onclick="App.cancelDownload('${j.id}', true)">Pause</button>`;
    buttons += `<button class="small danger" onclick="App.cancelDownload('${j.id}', false)">Cancel</button>`;
  } else if (j.status === "Completed") {
    buttons += `<button class="small" onclick="App.retryDownload('${j.id}', true)">Verify model</button>`;
    const model = findJobModel(j);
    if (model && !model.problem) buttons += `<button class="small" onclick="App.useModel('${esc(model.id)}')">▶ Run model</button>`;
  } else {
    if (j.status !== "Cancelled") {
      buttons += `<button class="small" onclick="App.retryDownload('${j.id}')">${j.status === "Paused" && pausable ? "Resume" : "Retry"}</button>`;
      buttons += `<button class="small" onclick="App.cancelDownload('${j.id}', false)">Cancel</button>`;
    }
  }
  buttons += `<button class="small" onclick="App.openTarget('${j.id}')">Destination</button>`;
  buttons += `<span class="spacer"></span>${badge("Connected", "aqua")}`;
  const logs = !!ui.openModels["log_" + j.id];
  buttons += `<button class="small" onclick="App.toggleLog('${j.id}')">${logs ? "Hide logs" : "View logs"}</button>`;
  const left = active && S.rate ? fmtDuration(Math.max(0, j.variant.bytes - j.received) / S.rate) + " left" : "";
  return panel("", `
    <div class="row">
      <span style="font-size:19px;color:var(--${tint || "muted"})">${j.status === "Completed" ? "✓" : "◈"}</span>
      <div style="flex:1;min-width:0"><b>${esc(j.variant.title)}</b><div class="hint">${esc(j.source)}  ·  ${esc(j.variant.quant)}  ·  ${esc(j.target.name)}</div></div>
      ${badge(j.status, tint)}
    </div>
    <div style="margin:8px 0 4px" class="row"><div class="progress ${tint === "aqua" ? "aqua" : tint === "orange" ? "orange" : ""}"><span style="width:${(prog * 100).toFixed(2)}%"></span></div></div>
    <div class="row hint"><b style="color:var(--text)">${(prog * 100).toFixed(1)}%</b><span>${fmt(j.received)} of ${fmt(j.variant.bytes)}</span><span class="spacer"></span>${active && S.rate ? `<span>${fmt(S.rate)}/s</span><span>${left}</span>` : ""}<span>${j.count}/${j.variant.files.length} ${j.source === "Ollama" ? "layers" : "files"}</span></div>
    ${j.error ? `<div class="warn-text" style="margin-top:6px">⚠ ${esc(j.error)}</div>` : ""}
    <div class="row wrap" style="margin-top:8px">${buttons}</div>
    ${j.stage ? `<div class="hint" style="margin-top:6px">Staged on ${esc(j.stage.name)} • ${fmt(j.stageBytes)}</div>` : ""}
    ${logs ? `<div class="hr"></div><div class="hint mono">${esc(j.target.path)}</div><pre class="code mono">${esc((j.logs || []).join("\n"))}</pre>` : ""}`);
}

function findJobModel(j) {
  if (j.target.ssh) return null;
  const firstName = j.variant.files[0]?.name || "";
  if (j.source === "Ollama") {
    const root = ollamaRootFor(j.target.path);
    return S.catalog.find((m) => m.path.toLowerCase() === (root + "\\blobs\\" + firstName).toLowerCase()) || null;
  }
  const expected = (j.target.path.replace(/\\+$/, "") + "\\" + firstName).toLowerCase();
  return S.catalog.find((m) => m.path.toLowerCase() === expected) || null;
}
function ollamaRootFor(p) {
  const home = S.home;
  if (p.toLowerCase() === (home + "\\models").toLowerCase()) return home + "\\.ollama\\models";
  return p.replace(/\\+$/, "") + "\\Ollama\\models";
}

// ---------- App actions ----------
const App = {
  go(p) { page = p; if (p !== "Downloads" && page !== "Models") modal = null; render(); document.querySelector("main")?.scrollTo(0, 0); },
  async refresh() { await act("refresh"); },
  dismissNotice() { S.notice = ""; render(); },
  dismissToast() { ui.toast = ""; render(); },
  discover() { act("discover"); },
  attach() {
    const v = document.getElementById("ext_port")?.value || "";
    act("attachExternal", { port: Number(v) });
  },
  detach() { act("detachExternal"); },
  exclude(id, on) { act("setExcluded", { id, on }); },
  async saveGroup() {
    const name = (document.querySelector('[data-keep="group_name"]')?.value || "").trim();
    if (!name) return;
    const res = await act("saveGroup", { name });
    if (res.ok) {
      const el = document.querySelector('[data-keep="group_name"]');
      if (el) el.value = "";
    }
  },
  loadGroup(name) { if (name) act("loadGroup", { name }); },
  applyPlan(prefix, includePort, includeBatch, isModels, batchOnly) {
    const get = (k) => document.querySelector(`[data-keep="${prefix}_${k}"]`)?.value ?? "";
    const plan = {};
    if (isModels) {
      plan.context = Number(get("context"));
    } else if (batchOnly) {
      const b = get("batch").trim();
      plan.batch = b === "" ? null : Number(b);
    } else {
      plan.layers = Number(get("layers"));
      plan.context = Number(get("context"));
      plan.split = get("split");
      if (includePort) plan.port = Number(get("port"));
      if (includeBatch) {
        const b = get("batch").trim();
        plan.batch = b === "" ? null : Number(b);
      }
    }
    act("setPlan", { plan });
  },

  // Worker modal
  openWorker(id) {
    const found = id ? S.prefs.workers.find((w) => w.id === id) : null;
    const w = found ? { ...found } : { id: "", name: "", host: "", user: "", key: "", port: 22, rpcPort: 50052, enabled: true, retry: false, windows: false };
    modal = { kind: "worker", worker: w, useKey: !!(w.key), command: "", error: "" };
    render();
  },
  closeModal() { modal = null; render(); },
  wf(key, value) { modal.worker[key] = value; },
  wnum(key, value) { modal.worker[key] = value === "" ? 0 : Number(value); },
  wcmd(v) { modal.command = v; },
  setUseKey(on) { modal.useKey = on; render(); },
  async parseCmd() {
    const res = await act("parseSsh", { command: modal.command });
    if (res.ok) {
      Object.assign(modal.worker, res.worker, { id: modal.worker.id || res.worker.id });
      modal.useKey = !!res.worker.key;
      modal.error = "";
    } else modal.error = res.error;
    render();
  },
  async saveWorker() {
    const w = { ...modal.worker };
    w.port = Number(w.port) || 22;
    w.rpcPort = Number(w.rpcPort) || 50052;
    if (!modal.useKey) w.key = "";
    if (modal.useKey && !w.key) { modal.error = "Enter the key file path."; render(); return; }
    const res = await act("saveWorker", { worker: w });
    if (res.ok) { modal = null; render(); } else { modal.error = res.error; render(); }
  },
  async connectFromModal() {
    if (!modal || modal.kind !== "worker" || modal.connecting) return;
    const cmd = (modal.command || "").trim();
    let res;
    if (cmd) {
      res = await act("connectWorker", { command: cmd });
    } else {
      const w = { ...modal.worker };
      w.port = Number(w.port) || 22;
      w.rpcPort = Number(w.rpcPort) || 50052;
      if (!modal.useKey) w.key = "";
      if (modal.useKey && !w.key) { modal.error = "Enter the key file path."; render(); return; }
      res = await act("connectWorker", { worker: w });
    }
    if (res.ok) { modal = null; page = "SSH Connections"; render(); } else { modal.error = res.error; render(); }
  },
  removeWorker(id) { if (confirm("Close this app's SSH session and forget this worker?")) act("removeWorker", { id }); },
  toggleWorker(id, on) { act("setWorkerEnabled", { id, enabled: on }); },
  probe(id) { act("probe", { id }); },
  tunnel(id, start) { act("forward", { id, start }); },
  testSpeed(id) { act("testSpeed", { id }); },
  scanLan() { act("scanLan"); },
  addLan(host, rpcPort) { act("addLan", { host, rpcPort }); },
  addLanManual() {
    const host = (document.querySelector('[data-keep="lan_host"]')?.value || "").trim();
    const rpcPort = Number(document.querySelector('[data-keep="lan_port"]')?.value || 50052) || 50052;
    if (!host) return;
    act("addLan", { host, rpcPort });
  },
  removeLan(id) { act("removeLan", { id }); },
  setLanEnabled(id, on) { act("setLanEnabled", { id, enabled: on }); },
  disconnect(id) { act("disconnect", { id }); },

  // Storage
  copyStart() {
    const source = document.querySelector('[data-keep="copy_src"]')?.value || "";
    const target = document.querySelector('[data-keep="copy_tgt"]')?.value || "";
    act("copyFile", { source, target });
  },
  pauseCopy() { act("pauseCopy"); },

  // Models
  setModelFilter(v) { ui.modelFilter = v; render(); },
  toggleModel(id, open) { ui.openModels[id] = open; },
  addFolder() {
    const p = document.querySelector('[data-keep="folder_input"]')?.value || "";
    if (!p.trim()) return;
    act("addFolder", { path: p }).then((res) => {
      if (res.ok) { const el = document.querySelector('[data-keep="folder_input"]'); if (el) { el.value = ""; } }
    });
  },
  addFolderFrom(key) {
    const p = document.querySelector(`[data-keep="${key}"]`)?.value || "";
    if (!p.trim()) return;
    act("addFolder", { path: p }).then((res) => {
      if (res.ok) { const el = document.querySelector(`[data-keep="${key}"]`); if (el) el.value = ""; }
    });
  },
  removeFolder(p) { act("removeFolder", { folder: p }); },
  scanSSH(id) { if (id) act("indexSSH", { workerId: id }); },
  async useModel(id) {
    const res = await act("selectModel", { id });
    if (res.ok) {
      page = "Inference";
      render();
      if (S.tools.server) await act("startServer");
    }
  },
  async pickModelAndStart(id) {
    if (!id) return;
    const res = await act("selectModel", { id });
    if (res.ok && S.tools.server) await act("startServer");
  },
  reveal(path) { act("reveal", { path }); },

  // Inference
  async startServer() { await act("startServer"); },
  stopServer() { act("stopServer"); },
  async copyCli() {
    const res = await act("copyCli");
    if (res.ok) {
      try { await navigator.clipboard.writeText(res.command); } catch {}
      ui.toast = "Copied the llama-cli command. Review it before running.";
      render();
    }
  },
  sendPrompt(benchmark) {
    const el = document.querySelector('[data-keep="prompt_input"]');
    const prompt = benchmark ? "Once upon a time" : (el?.value || "").trim();
    if (!prompt) return;
    if (!benchmark && el) el.value = "";
    act("send", { prompt, benchmark });
  },
  clearChat() { act("clearChat"); },

  // Downloads
  setDlTab(f) { ui.filter = f; render(); },
  toggleLog(id) { ui.openModels["log_" + id] = !ui.openModels["log_" + id]; render(); },
  openDownloadForm() {
    modal = { kind: "download", source: "Hugging Face", query: "", useToken: S.tokenSaved, message: "", variants: [], selectedId: "", finding: false, targetId: S.targets[0]?.id || "", stageId: "", filter: "" };
    render();
  },
  dlq(v) { modal.query = v; },
  dlFilter(v) { modal.filter = v; render(); },
  dlSource(s) { modal.source = s; modal.variants = []; modal.selectedId = ""; modal.message = ""; render(); },
  dlUseToken(on) { modal.useToken = on; render(); },
  async findModels() {
    const q = (document.querySelector('[data-keep="dl_query"]')?.value || modal.query).trim();
    const token = document.querySelector('[data-keep="dl_token"]')?.value || "";
    modal.query = q;
    if (!q) return;
    modal.finding = true;
    modal.message = "";
    render();
    const res = await act("lookup", { source: modal.source, query: q, token, useToken: modal.useToken });
    modal.finding = false;
    if (res.ok) {
      modal.variants = res.variants;
      const avail = S.activeMemory;
      const fits = res.variants.filter((v) => v.bytes + 512 * MiB <= (avail ?? Infinity));
      modal.selectedId = (fits[fits.length - 1] || res.variants[0])?.id || "";
    } else {
      modal.message = res.error || "Lookup failed.";
    }
    render();
  },
  async saveToken() {
    const t = document.querySelector('[data-keep="dl_token"]')?.value || "";
    const res = await act("saveToken", { token: t });
    if (res.ok) {
      modal.useToken = true;
      modal.message = "Read token saved on this PC.";
      const el = document.querySelector('[data-keep="dl_token"]');
      if (el) el.value = "";
    } else modal.message = res.error;
    render();
  },
  async forgetToken() {
    const res = await act("forgetToken");
    modal.useToken = false;
    modal.message = res.ok ? "Token removed." : res.error;
    render();
  },
  pickVariant(id) { modal.selectedId = id; render(); },
  setTarget(id) { modal.targetId = id; modal.stageId = ""; modal.message = ""; render(); },
  setStage(id) { modal.stageId = id; render(); },
  async startDownload() {
    const v = modal.variants.find((x) => x.id === modal.selectedId);
    const target = S.targets.find((t) => t.id === modal.targetId);
    if (!v || !target) return;
    const stage = modal.stageId ? S.targets.find((t) => t.id === modal.stageId) : null;
    const place = (t) => (t ? { name: t.name, path: t.path, ssh: t.ssh, hostID: t.hostID } : null);
    const source = modal.source;
    const authenticated = modal.useToken;
    const res = await act("addJob", { source, variant: v, target: place(target), stage: place(stage), authenticated });
    if (res.ok) { modal = null; page = "Downloads"; render(); }
  },
  cancelDownload(id, pause) { act("cancelDownload", { id, pause }); },
  retryDownload(id, verify) { act("retryDownload", { id, verify }); },
  openTarget(id) {
    const j = S.jobs.find((x) => x.id === id);
    if (!j) return;
    if (j.target.ssh) { act("indexSSH", { workerId: j.target.ssh }); page = "Models"; render(); return; }
    const dir = j.source === "Ollama" ? ollamaRootFor(j.target.path) : j.target.path;
    act("reveal", { path: dir });
  },

  // Integrations
  setClient(c) { ui.integClient = c; render(); },
  async copyConfig(text) {
    try { await navigator.clipboard.writeText(text); } catch {}
    ui.toast = "Copied. No configuration files changed.";
    render();
  },

  // Settings
  setInterval(v) { act("setPrefs", { patch: { interval: Number(v) } }); },
  setBin() { const v = document.querySelector('[data-keep="bin_input"]')?.value || ""; act("setPrefs", { patch: { bin: v } }); },
  installLlama() { act("installLlama"); },
  browseLlama() { act("browseLlama"); },
  defaultBin() { const el = document.querySelector('[data-keep="bin_input"]'); if (el) el.value = ""; act("setPrefs", { patch: { bin: "" } }); },
};

window.App = App;

async function poll() {
  try {
    const r = await fetch("/api/state");
    if (r.ok) {
      S = await r.json();
      render();
    }
  } catch {}
}
render();
poll();
setInterval(poll, 1000);
document.addEventListener(
  "change",
  (e) => {
    const t = e.target;
    if (t && t.tagName === "SELECT") {
      setTimeout(() => {
        t.blur();
        render();
      }, 150);
    }
  },
  true
);
