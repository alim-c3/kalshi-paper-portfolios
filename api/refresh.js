// Vercel Serverless Function: trigger the Kalshi V3 paper-bot GitHub Actions workflow on demand.
const REPO = "alim-c3/kalshi-paper-v3";
const WF = "kalshi-v3-cron.yml";
const COOLDOWN_SEC = 45;

function ghHeaders(token) {
  return {
    Authorization: "Bearer " + token,
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "kalshi-paper-portfolios-dashboard",
  };
}

module.exports = async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  if (req.method === "OPTIONS") {
    res.setHeader("Allow", "POST, OPTIONS");
    return res.status(204).end();
  }
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST, OPTIONS");
    return res.status(405).json({ ok: false, error: "method_not_allowed" });
  }

  const token = process.env.GITHUB_DISPATCH_TOKEN;
  if (!token) return res.status(500).json({ ok: false, error: "missing_token" });

  try {
    const r = await fetch(
      "https://api.github.com/repos/" + REPO + "/actions/workflows/" + WF + "/runs?per_page=1",
      { headers: ghHeaders(token) }
    );
    if (!r.ok) {
      return res.status(502).json({ ok: false, error: "github_runs_failed", github_status: r.status });
    }
    const data = await r.json();
    const latest = (data.workflow_runs || [])[0];

    if (latest) {
      if (latest.status === "in_progress" || latest.status === "queued" || latest.status === "waiting" || latest.status === "pending" || latest.status === "requested") {
        return res.status(200).json({ ok: true, status: "already_running", run_id: latest.id, html_url: latest.html_url });
      }
      const finishedAt = Date.parse(latest.updated_at || latest.created_at);
      if (latest.status === "completed" && Number.isFinite(finishedAt)) {
        const secondsAgo = Math.max(0, Math.floor((Date.now() - finishedAt) / 1000));
        if (secondsAgo < COOLDOWN_SEC) {
          return res.status(200).json({ ok: true, status: "cooldown", seconds_ago: secondsAgo, run_id: latest.id, html_url: latest.html_url });
        }
      }
    }

    const d = await fetch(
      "https://api.github.com/repos/" + REPO + "/actions/workflows/" + WF + "/dispatches",
      {
        method: "POST",
        headers: Object.assign({ "Content-Type": "application/json" }, ghHeaders(token)),
        body: JSON.stringify({ ref: "main" }),
      }
    );
    if (d.status !== 204) {
      let detail = "";
      try { detail = (await d.text()).slice(0, 200); } catch (_) {}
      return res.status(502).json({ ok: false, error: "dispatch_failed", github_status: d.status, detail });
    }
    return res.status(200).json({ ok: true, status: "dispatched" });
  } catch (e) {
    return res.status(500).json({ ok: false, error: "exception", detail: String(e && e.message || e) });
  }
};
