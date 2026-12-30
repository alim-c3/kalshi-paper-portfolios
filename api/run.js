// Server-side only. Paper-trading workflow dispatch and status.
const BASE = "https://api.github.com/repos/alim-c3/kalshi-paper-v3";
const WF = BASE + "/actions/workflows/kalshi-v3-cron.yml";
const LIMIT_MS = 120000;
const ACTIVE = new Set(["queued", "in_progress", "waiting", "pending", "requested"]);
let lastDispatch = 0;
let dispatching = false;
let deadlineCache = null;

function headers() {
  const h = {
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "kalshi-paper-portfolios-dashboard",
  };
  if (process.env.GITHUB_DISPATCH_TOKEN) h.Authorization = "Bearer " + process.env.GITHUB_DISPATCH_TOKEN;
  return h;
}
async function gh(url, options = {}) {
  return fetch(url, { ...options, headers: { ...headers(), ...(options.headers || {}) }, signal: AbortSignal.timeout(10000) });
}
async function json(url) {
  const r = await gh(url);
  if (!r.ok) {
    const e = new Error("github_runs_failed");
    e.github_status = r.status;
    throw e;
  }
  return r.json();
}
function pub(r) {
  if (!r) return null;
  return {
    id: r.id, status: r.status, conclusion: r.conclusion || null,
    created_at: r.created_at, started_at: r.run_started_at || r.created_at,
    updated_at: r.updated_at, html_url: r.html_url,
  };
}
async function runs() {
  const data = await json(WF + "/runs?branch=main&per_page=30");
  return data.workflow_runs || [];
}
function parseBody(req) {
  let b = req.body;
  if (typeof b === "string") { try { b = JSON.parse(b); } catch (_) { b = {}; } }
  return b && typeof b === "object" ? b : {};
}
async function deadlines() {
  if (deadlineCache && Date.now() - deadlineCache.at < 60000) return deadlineCache.value;
  const get = async (path) => {
    try {
      const r = await fetch("https://raw.githubusercontent.com/alim-c3/kalshi-paper-v3/main/" + path, { signal: AbortSignal.timeout(5000) });
      return r.ok ? await r.text() : "";
    } catch (_) { return ""; }
  };
  const [wf, v5] = await Promise.all([get(".github/workflows/kalshi-v3-cron.yml"), get("paper/v5_common.py")]);
  const legacy = wf.match(/--until\s+["']?([0-9T:+.-]+)/);
  const newer = v5.match(/DEFAULT_UNTIL_V5\s*=\s*["']([^"']+)["']/);
  const value = {};
  if (legacy && Number.isFinite(Date.parse(legacy[1]))) value.legacy = legacy[1];
  if (newer && Number.isFinite(Date.parse(newer[1]))) value.v5 = newer[1];
  deadlineCache = { at: Date.now(), value };
  return value;
}

module.exports = async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return res.status(405).json({ ok: false, error: "method_not_allowed" });
  }
  const origin = req.headers.origin;
  if (origin) {
    let host = "";
    try { host = new URL(origin).host; } catch (_) {}
    if (!host || host !== (req.headers["x-forwarded-host"] || req.headers.host)) {
      return res.status(403).json({ ok: false, error: "origin_not_allowed" });
    }
  } else if (req.headers["sec-fetch-site"] === "cross-site") {
    return res.status(403).json({ ok: false, error: "origin_not_allowed" });
  }

  const body = parseBody(req);
  const token = process.env.GITHUB_DISPATCH_TOKEN;

  try {
    if (body.action === "status") {
      const [list, dl] = await Promise.all([runs(), deadlines()]);
      let tracked = null;
      if (body.run_id && /^\d+$/.test(String(body.run_id))) {
        tracked = list.find(r => String(r.id) === String(body.run_id)) || null;
        if (!tracked) {
          const r = await json(BASE + "/actions/runs/" + String(body.run_id));
          if (String(r.workflow_id) === "464303044") tracked = r;
        }
      } else if (body.previous_id != null && Number.isFinite(Number(body.previous_id))) {
        const candidates = list.filter(r => Number(r.id) > Number(body.previous_id));
        candidates.sort((a, b) => Number(a.id) - Number(b.id));
        tracked = candidates[0] || null;
      }
      return res.status(200).json({
        ok: true, configured: Boolean(token),
        latest: pub(list[0]), active: pub(list.find(r => ACTIVE.has(r.status))),
        run: pub(tracked), deadlines: dl,
      });
    }
    if (body.action && body.action !== "run") {
      return res.status(400).json({ ok: false, error: "unknown_action" });
    }
    if (!token) return res.status(503).json({ ok: false, error: "missing_token" });
    if (dispatching) {
      return res.status(429).json({ ok: false, status: "rate_limited", error: "rate_limited", retry_after_s: 120 });
    }
    dispatching = true;
    try {
      const list = await runs();
      let active = list.find(r => ACTIVE.has(r.status));
      if (!active) {
        // Also check explicit active states in case an older run remains queued.
        const states = await Promise.all(["in_progress", "queued"].map(s => json(WF + "/runs?status=" + s + "&per_page=5")));
        for (const s of states) {
          if (!active && s.workflow_runs && s.workflow_runs.length) active = s.workflow_runs[0];
        }
      }
      if (active) {
        return res.status(200).json({ ok: true, status: "already_running", run_id: active.id, run: pub(active) });
      }
      const latest = list[0];
      const latestCreated = latest ? Date.parse(latest.created_at) : 0;
      const last = Math.max(lastDispatch, Number.isFinite(latestCreated) ? latestCreated : 0);
      const remaining = last + LIMIT_MS - Date.now();
      if (last && remaining > 0) {
        const retry = Math.ceil(remaining / 1000);
        res.setHeader("Retry-After", String(retry));
        return res.status(429).json({
          ok: false, status: "rate_limited", error: "rate_limited",
          retry_after_s: retry, run_id: latest ? latest.id : null, run: pub(latest),
        });
      }
      const previousId = list.reduce((m, r) => Math.max(m, Number(r.id) || 0), 0);
      const d = await gh(WF + "/dispatches", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ref: "main", return_run_details: true }),
      });
      if (d.status !== 204 && d.status !== 200) {
        return res.status(502).json({ ok: false, error: "dispatch_failed", github_status: d.status });
      }
      lastDispatch = Date.now();
      let runId = null;
      if (d.status === 200) {
        try { const result = await d.json(); runId = result.workflow_run_id || null; } catch (_) {}
      }
      if (!runId) {
        for (let i = 0; i < 3 && !runId; i++) {
          await new Promise(r => setTimeout(r, 1000));
          try {
            const found = (await runs()).filter(r => Number(r.id) > previousId)
              .sort((a, b) => Number(a.id) - Number(b.id))[0];
            if (found) runId = found.id;
          } catch (_) {}
        }
      }
      return res.status(200).json({
        ok: true, status: "dispatched", run_id: runId,
        previous_id: previousId, requested_at: new Date(lastDispatch).toISOString(),
      });
    } finally {
      dispatching = false;
    }
  } catch (e) {
    return res.status(502).json({
      ok: false, error: e.github_status ? "github_runs_failed" : "service_unavailable",
      ...(e.github_status ? { github_status: e.github_status } : {}),
    });
  }
};
