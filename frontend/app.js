const API = "http://localhost:4000/api";
let token = localStorage.getItem("token") || null;
let currentProjectId = localStorage.getItem("projectId") || null;
let currentView = "overview";
let pollTimer = null;
let jobsPage = 1;
let dlqPage = 1;
let jobFilters = { status: "", queueId: "", type: "" };

// ---------------------------------------------------------------------------
// API helper
// ---------------------------------------------------------------------------
async function api(path, opts = {}) {
  const res = await fetch(`${API}${path}`, {
    ...opts,
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(opts.headers || {}),
    },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json?.error?.message || `Request failed (${res.status})`);
  return json;
}

// ---------------------------------------------------------------------------
// AUTH
// ---------------------------------------------------------------------------
function showRegister() {
  document.getElementById("loginForm").classList.add("hidden");
  document.getElementById("regForm").classList.remove("hidden");
}

async function login() {
  try {
    const email = document.getElementById("email").value;
    const password = document.getElementById("password").value;
    const { token: t, user } = await api("/auth/login", { method: "POST", body: { email, password } });
    setSession(t, user);
  } catch (e) { alert(e.message); }
}

async function register() {
  try {
    const body = {
      orgName: document.getElementById("orgName").value,
      name: document.getElementById("regName").value,
      email: document.getElementById("regEmail").value,
      password: document.getElementById("regPassword").value,
    };
    const { token: t, user } = await api("/auth/register", { method: "POST", body });
    setSession(t, user);
  } catch (e) { alert(e.message); }
}

function setSession(t, user) {
  token = t;
  localStorage.setItem("token", t);
  document.getElementById("loginForm").classList.add("hidden");
  document.getElementById("regForm").classList.add("hidden");
  document.getElementById("whoami").textContent = `${user.email} (${user.role})`;
  document.getElementById("whoami").classList.remove("hidden");
  document.getElementById("logoutBtn").classList.remove("hidden");
  document.getElementById("appLayout").classList.remove("hidden");
  loadProjects();
  startPolling();
}

function logout() {
  token = null;
  localStorage.removeItem("token");
  location.reload();
}

// ---------------------------------------------------------------------------
// PROJECTS
// ---------------------------------------------------------------------------
async function loadProjects() {
  const { data } = await api("/projects");
  const sel = document.getElementById("projectSelect");
  sel.innerHTML = data.map((p) => `<option value="${p.id}">${p.name}</option>`).join("");
  if (data.length === 0) {
    const name = prompt("No projects yet. Name your first project:", "My First Project");
    if (name) return createProject(name);
    return;
  }
  currentProjectId = currentProjectId && data.find((p) => p.id === currentProjectId) ? currentProjectId : data[0].id;
  sel.value = currentProjectId;
  localStorage.setItem("projectId", currentProjectId);
  renderView();
}

async function promptNewProject() {
  const name = prompt("Project name:");
  if (name) createProject(name);
}

async function createProject(name) {
  await api("/projects", { method: "POST", body: { name } });
  await loadProjects();
}

function onProjectChange() {
  currentProjectId = document.getElementById("projectSelect").value;
  localStorage.setItem("projectId", currentProjectId);
  renderView();
}

// ---------------------------------------------------------------------------
// NAV
// ---------------------------------------------------------------------------
function setView(view) {
  currentView = view;
  document.querySelectorAll(".navlink").forEach((el) => el.classList.toggle("active", el.dataset.view === view));
  ["overview", "queues", "jobs", "workers", "dlq"].forEach((v) =>
    document.getElementById(`view-${v}`).classList.toggle("hidden", v !== view)
  );
  renderView();
}

function toggleRealtime() {
  document.getElementById("pollToggle").checked ? startPolling() : stopPolling();
}
function startPolling() {
  stopPolling();
  pollTimer = setInterval(() => { if (token && currentProjectId) renderView(); }, 3000);
}
function stopPolling() { if (pollTimer) clearInterval(pollTimer); }

async function renderView() {
  if (!currentProjectId) return;
  try {
    if (currentView === "overview") await renderOverview();
    else if (currentView === "queues") await renderQueues();
    else if (currentView === "jobs") await renderJobs();
    else if (currentView === "workers") await renderWorkers();
    else if (currentView === "dlq") await renderDlq();
  } catch (e) { console.error(e); }
}

// ---------------------------------------------------------------------------
// OVERVIEW
// ---------------------------------------------------------------------------
async function renderOverview() {
  const { data: queues } = await api(`/queues?projectId=${currentProjectId}`);
  const statsList = await Promise.all(queues.map((q) => api(`/queues/${q.id}/stats`)));
  const totals = { QUEUED: 0, SCHEDULED: 0, RUNNING: 0, COMPLETED: 0, FAILED: 0, DEAD: 0 };
  let throughput = 0;
  statsList.forEach((s) => {
    Object.entries(s.data.statusCounts).forEach(([k, v]) => { totals[k] = (totals[k] || 0) + v; });
    throughput += s.data.throughputLastHour;
  });

  document.getElementById("view-overview").innerHTML = `
    <div class="panel-title">System Overview</div>
    <div class="cards">
      <div class="card"><div class="num">${queues.length}</div><div class="label">Queues</div></div>
      <div class="card"><div class="num" style="color:var(--blue)">${totals.QUEUED || 0}</div><div class="label">Queued</div></div>
      <div class="card"><div class="num" style="color:var(--amber)">${totals.RUNNING || 0}</div><div class="label">Running</div></div>
      <div class="card"><div class="num" style="color:var(--accent)">${totals.COMPLETED || 0}</div><div class="label">Completed</div></div>
      <div class="card"><div class="num" style="color:var(--red)">${totals.DEAD || 0}</div><div class="label">In DLQ</div></div>
      <div class="card"><div class="num">${throughput}</div><div class="label">Completed / last hr</div></div>
    </div>
    <div class="panel-title">Queue Health</div>
    <table>
      <thead><tr><th>Queue</th><th>Priority</th><th>Concurrency</th><th>Paused</th><th>Queued</th><th>Running</th><th>Failed</th><th>Dead</th></tr></thead>
      <tbody>
        ${queues.map((q, i) => {
          const s = statsList[i].data.statusCounts;
          return `<tr>
            <td>${q.name}</td><td>${q.priority}</td><td>${q.concurrencyLimit}</td>
            <td>${q.isPaused ? "⏸ paused" : "▶ active"}</td>
            <td>${s.QUEUED || 0}</td><td>${s.RUNNING || 0}</td><td>${s.FAILED || 0}</td><td>${s.DEAD || 0}</td>
          </tr>`;
        }).join("")}
      </tbody>
    </table>`;
}

// ---------------------------------------------------------------------------
// QUEUES
// ---------------------------------------------------------------------------
async function renderQueues() {
  const { data: queues } = await api(`/queues?projectId=${currentProjectId}`);
  document.getElementById("view-queues").innerHTML = `
    <div class="panel-title">Queues</div>
    <div class="toolbar"><button class="primary" onclick="openCreateQueueModal()">+ New Queue</button></div>
    <table>
      <thead><tr><th>Name</th><th>Priority</th><th>Concurrency</th><th>Retry</th><th>Status</th><th>Actions</th></tr></thead>
      <tbody>
        ${queues.map((q) => `<tr>
          <td>${q.name}</td><td>${q.priority}</td><td>${q.concurrencyLimit}</td>
          <td>${q.retryPolicy ? `${q.retryPolicy.strategy} x${q.retryPolicy.maxAttempts}` : "default"}</td>
          <td>${q.isPaused ? '<span class="badge b-FAILED">paused</span>' : '<span class="badge b-COMPLETED">active</span>'}</td>
          <td>
            <button onclick="toggleQueuePause('${q.id}', ${!q.isPaused})">${q.isPaused ? "Resume" : "Pause"}</button>
            <button onclick="jobFilters.queueId='${q.id}'; setView('jobs')">View jobs</button>
          </td>
        </tr>`).join("")}
      </tbody>
    </table>`;
}

async function toggleQueuePause(id, pause) {
  await api(`/queues/${id}/${pause ? "pause" : "resume"}`, { method: "PATCH" });
  renderQueues();
}

function openCreateQueueModal() {
  renderModal(`
    <h3>New Queue</h3>
    <label>Name<br><input id="qName" style="width:100%"/></label><br><br>
    <label>Priority<br><input id="qPriority" type="number" value="0" style="width:100%"/></label><br><br>
    <label>Concurrency limit<br><input id="qConcurrency" type="number" value="5" style="width:100%"/></label><br><br>
    <label>Retry strategy<br>
      <select id="qStrategy" style="width:100%">
        <option value="EXPONENTIAL">Exponential backoff</option>
        <option value="LINEAR">Linear backoff</option>
        <option value="FIXED">Fixed delay</option>
      </select>
    </label><br><br>
    <label>Max attempts<br><input id="qMaxAttempts" type="number" value="5" style="width:100%"/></label><br><br>
    <label>Base delay (sec)<br><input id="qBaseDelay" type="number" value="30" style="width:100%"/></label><br><br>
    <div class="pill-row"><button class="primary" onclick="submitCreateQueue()">Create</button><button onclick="closeModal()">Cancel</button></div>
  `);
}

async function submitCreateQueue() {
  const body = {
    projectId: currentProjectId,
    name: document.getElementById("qName").value,
    priority: Number(document.getElementById("qPriority").value),
    concurrencyLimit: Number(document.getElementById("qConcurrency").value),
    retryPolicy: {
      strategy: document.getElementById("qStrategy").value,
      maxAttempts: Number(document.getElementById("qMaxAttempts").value),
      baseDelaySec: Number(document.getElementById("qBaseDelay").value),
      maxDelaySec: 3600,
      multiplier: 2,
    },
  };
  try {
    await api("/queues", { method: "POST", body });
    closeModal();
    setView("queues");
  } catch (e) { alert(e.message); }
}

// ---------------------------------------------------------------------------
// JOB EXPLORER
// ---------------------------------------------------------------------------
async function renderJobs() {
  const { data: queues } = await api(`/queues?projectId=${currentProjectId}`);
  const qp = new URLSearchParams({ page: jobsPage, pageSize: 15 });
  if (jobFilters.status) qp.set("status", jobFilters.status);
  if (jobFilters.queueId) qp.set("queueId", jobFilters.queueId);
  if (jobFilters.type) qp.set("type", jobFilters.type);
  const { data: jobs, pagination } = await api(`/jobs?${qp.toString()}`);

  document.getElementById("view-jobs").innerHTML = `
    <div class="panel-title">Job Explorer</div>
    <div class="toolbar">
      <button class="primary" onclick="openCreateJobModal()">+ New Job</button>
      <select onchange="jobFilters.queueId=this.value; jobsPage=1; renderJobs()">
        <option value="">All queues</option>
        ${queues.map((q) => `<option value="${q.id}" ${jobFilters.queueId === q.id ? "selected" : ""}>${q.name}</option>`).join("")}
      </select>
      <select onchange="jobFilters.status=this.value; jobsPage=1; renderJobs()">
        <option value="">All statuses</option>
        ${["QUEUED","SCHEDULED","CLAIMED","RUNNING","COMPLETED","FAILED","DEAD","CANCELLED"].map((s) =>
          `<option value="${s}" ${jobFilters.status === s ? "selected" : ""}>${s}</option>`).join("")}
      </select>
      <input placeholder="filter by type" value="${jobFilters.type}" onchange="jobFilters.type=this.value; jobsPage=1; renderJobs()"/>
    </div>
    <table>
      <thead><tr><th>ID</th><th>Queue</th><th>Type</th><th>Status</th><th>Attempts</th><th>Run At</th><th>Actions</th></tr></thead>
      <tbody>
        ${jobs.map((j) => `<tr>
          <td><a class="link" onclick="openJobDetail('${j.id}')">${j.id.slice(0,8)}</a></td>
          <td>${j.queue?.name || "-"}</td>
          <td>${j.type}</td>
          <td><span class="badge b-${j.status}">${j.status}</span></td>
          <td>${j.attemptCount}/${j.maxAttempts}</td>
          <td class="muted">${new Date(j.runAt).toLocaleString()}</td>
          <td>
            ${["FAILED","DEAD"].includes(j.status) ? `<button onclick="retryJob('${j.id}')">Retry</button>` : ""}
            ${["QUEUED","SCHEDULED"].includes(j.status) ? `<button onclick="cancelJob('${j.id}')">Cancel</button>` : ""}
          </td>
        </tr>`).join("")}
      </tbody>
    </table>
    <div class="pager">
      <button ${pagination.page<=1?"disabled":""} onclick="jobsPage--; renderJobs()">Prev</button>
      <span class="muted">Page ${pagination.page} / ${pagination.totalPages || 1} (${pagination.total} jobs)</span>
      <button ${pagination.page>=pagination.totalPages?"disabled":""} onclick="jobsPage++; renderJobs()">Next</button>
    </div>`;
}

async function retryJob(id) { await api(`/jobs/${id}/retry`, { method: "POST" }); renderJobs(); }
async function cancelJob(id) { await api(`/jobs/${id}/cancel`, { method: "POST" }); renderJobs(); }

async function openJobDetail(id) {
  const { data: job } = await api(`/jobs/${id}`);
  renderModal(`
    <h3>Job ${job.id}</h3>
    <p><span class="badge b-${job.status}">${job.status}</span> &nbsp; type: <b>${job.type}</b> &nbsp; queue: <b>${job.queue.name}</b></p>
    <p class="muted">Created ${new Date(job.createdAt).toLocaleString()} · Attempts ${job.attemptCount}/${job.maxAttempts}</p>
    <h4>Payload</h4>
    <pre style="background:var(--panel-2);padding:8px;border-radius:4px;overflow:auto;">${JSON.stringify(job.payload, null, 2)}</pre>
    <h4>Execution history</h4>
    <table><thead><tr><th>#</th><th>Worker</th><th>Status</th><th>Duration</th><th>Error</th></tr></thead>
    <tbody>${job.executions.map((e) => `<tr>
      <td>${e.attemptNo}</td><td>${e.workerId.slice(0,8)}</td>
      <td><span class="badge b-${e.status}">${e.status}</span></td>
      <td>${e.durationMs ? e.durationMs + "ms" : "-"}</td>
      <td class="muted">${e.errorMessage || "-"}</td>
    </tr>`).join("") || `<tr><td colspan="5" class="muted">No executions yet</td></tr>`}</tbody></table>
    <h4>Logs</h4>
    <div>${job.logs.map((l) => `<div class="log-line log-${l.level}">[${new Date(l.createdAt).toLocaleTimeString()}] ${l.message}</div>`).join("") || '<span class="muted">No logs</span>'}</div>
    <div class="pill-row" style="margin-top:14px;">
      ${["FAILED","DEAD"].includes(job.status) ? `<button class="primary" onclick="retryJob('${job.id}'); closeModal();">Retry</button>` : ""}
      <button onclick="closeModal()">Close</button>
    </div>
  `);
}

function openCreateJobModal() {
  renderModal(`
    <h3>New Job</h3>
    <label>Queue<br><select id="jQueue" style="width:100%"></select></label><br><br>
    <label>Kind<br>
      <select id="jKind" style="width:100%" onchange="onJobKindChange()">
        <option value="IMMEDIATE">Immediate</option>
        <option value="DELAYED">Delayed</option>
        <option value="SCHEDULED">Scheduled (specific time)</option>
        <option value="RECURRING">Recurring (cron)</option>
      </select>
    </label><br><br>
    <div id="jDelayWrap" class="hidden">Delay (sec)<br><input id="jDelay" type="number" value="60" style="width:100%"/><br><br></div>
    <div id="jRunAtWrap" class="hidden">Run at (ISO datetime)<br><input id="jRunAt" type="datetime-local" style="width:100%"/><br><br></div>
    <div id="jCronWrap" class="hidden">Cron expression<br><input id="jCron" placeholder="*/5 * * * *" style="width:100%"/><br><br></div>
    <label>Job type / handler<br><input id="jType" value="noop" style="width:100%"/></label><br><br>
    <label>Payload (JSON)<br><textarea id="jPayload" style="width:100%;height:70px;">{"simulateFailureRate": 0.3}</textarea></label><br><br>
    <div class="pill-row"><button class="primary" onclick="submitCreateJob()">Create</button><button onclick="closeModal()">Cancel</button></div>
  `);
  api(`/queues?projectId=${currentProjectId}`).then(({ data }) => {
    document.getElementById("jQueue").innerHTML = data.map((q) => `<option value="${q.id}">${q.name}</option>`).join("");
  });
}

function onJobKindChange() {
  const kind = document.getElementById("jKind").value;
  document.getElementById("jDelayWrap").classList.toggle("hidden", kind !== "DELAYED");
  document.getElementById("jRunAtWrap").classList.toggle("hidden", kind !== "SCHEDULED");
  document.getElementById("jCronWrap").classList.toggle("hidden", kind !== "RECURRING");
}

async function submitCreateJob() {
  const queueId = document.getElementById("jQueue").value;
  const kind = document.getElementById("jKind").value;
  const type = document.getElementById("jType").value;
  let payload = {};
  try { payload = JSON.parse(document.getElementById("jPayload").value || "{}"); } catch { alert("Invalid JSON payload"); return; }

  try {
    if (kind === "RECURRING") {
      await api("/jobs/recurring", { method: "POST", body: { queueId, name: `${type}-recurring`, cronExpr: document.getElementById("jCron").value, type, payload } });
    } else if (kind === "DELAYED") {
      await api("/jobs", { method: "POST", body: { queueId, jobKind: "DELAYED", delaySec: Number(document.getElementById("jDelay").value), job: { type, payload } } });
    } else if (kind === "SCHEDULED") {
      const runAt = new Date(document.getElementById("jRunAt").value).toISOString();
      await api("/jobs", { method: "POST", body: { queueId, jobKind: "SCHEDULED", job: { type, payload, runAt } } });
    } else {
      await api("/jobs", { method: "POST", body: { queueId, jobKind: "IMMEDIATE", job: { type, payload } } });
    }
    closeModal();
    setView("jobs");
  } catch (e) { alert(e.message); }
}

// ---------------------------------------------------------------------------
// WORKERS
// ---------------------------------------------------------------------------
async function renderWorkers() {
  const { data: workers } = await api("/workers");
  document.getElementById("view-workers").innerHTML = `
    <div class="panel-title">Workers</div>
    <table>
      <thead><tr><th>ID</th><th>Host</th><th>PID</th><th>Status</th><th>Last Heartbeat</th><th>Active Jobs</th></tr></thead>
      <tbody>
        ${workers.map((w) => {
          const hb = w.heartbeats[0];
          const staleMs = hb ? Date.now() - new Date(hb.createdAt).getTime() : Infinity;
          const isStale = staleMs > 15000 && w.status !== "OFFLINE";
          return `<tr>
            <td>${w.id.slice(0,8)}</td><td>${w.hostname}</td><td>${w.pid}</td>
            <td><span class="badge b-${isStale ? "FAILED" : w.status}">${isStale ? "STALE" : w.status}</span></td>
            <td class="muted">${hb ? new Date(hb.createdAt).toLocaleTimeString() : "never"}</td>
            <td>${hb ? hb.activeJobs : "-"}</td>
          </tr>`;
        }).join("")}
      </tbody>
    </table>`;
}

// ---------------------------------------------------------------------------
// DLQ
// ---------------------------------------------------------------------------
async function renderDlq() {
  const { data: entries, pagination } = await api(`/dlq?page=${dlqPage}&pageSize=15`);
  document.getElementById("view-dlq").innerHTML = `
    <div class="panel-title">Dead Letter Queue</div>
    <table>
      <thead><tr><th>Job</th><th>Type</th><th>Attempts</th><th>Reason</th><th>Moved At</th><th>Actions</th></tr></thead>
      <tbody>
        ${entries.map((e) => `<tr>
          <td><a class="link" onclick="openJobDetail('${e.job.id}')">${e.job.id.slice(0,8)}</a></td>
          <td>${e.job.type}</td><td>${e.job.attemptCount}</td>
          <td class="muted">${e.reason}</td>
          <td class="muted">${new Date(e.movedAt).toLocaleString()}</td>
          <td><button onclick="retryJob('${e.jobId}'); renderDlq();">Retry</button></td>
        </tr>`).join("") || `<tr><td colspan="6" class="muted">Nothing in the DLQ 🎉</td></tr>`}
      </tbody>
    </table>
    <div class="pager">
      <button ${pagination.page<=1?"disabled":""} onclick="dlqPage--; renderDlq()">Prev</button>
      <span class="muted">Page ${pagination.page} / ${pagination.totalPages || 1}</span>
      <button ${pagination.page>=pagination.totalPages?"disabled":""} onclick="dlqPage++; renderDlq()">Next</button>
    </div>`;
}

// ---------------------------------------------------------------------------
// MODAL
// ---------------------------------------------------------------------------
function renderModal(inner) {
  document.getElementById("modalRoot").innerHTML = `<div class="modal-bg" onclick="if(event.target===this) closeModal()"><div class="modal">${inner}</div></div>`;
}
function closeModal() { document.getElementById("modalRoot").innerHTML = ""; }

// ---------------------------------------------------------------------------
// BOOT
// ---------------------------------------------------------------------------
if (token) {
  api("/projects").then(() => {
    document.getElementById("whoami").classList.remove("hidden");
    document.getElementById("logoutBtn").classList.remove("hidden");
    document.getElementById("loginForm").classList.add("hidden");
    document.getElementById("appLayout").classList.remove("hidden");
    loadProjects();
    startPolling();
  }).catch(() => { localStorage.removeItem("token"); token = null; });
}
