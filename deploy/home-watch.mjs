// Records the home server's state as a GitHub issue, for .github/workflows/home-watch.yml.
//
// One issue with the "home-down" label stays open while the server is down: opening it emails
// the owner (it is assigned to them), and closing it with a comment says it is back. A run that
// finds the same state as the last one does nothing, so an outage is one email, not one every
// five minutes. The issue never contains the server's address, because the repository is public.

const LABEL = "home-down";

// What /api/health may report, in words for the issue. Anything else from the server is ignored
// rather than copied into a public issue.
const REASONS = {
  database: "The app answered, but could not reach its database.",
  scheduler: "The app answered, but the worker has stopped scheduling checks (a monitor is more than 5 minutes overdue).",
};

/** @param {{ status: string, reason?: string }} probe */
export function describe(probe) {
  const status = String(probe.status ?? "000");
  if (status === "000") return "No answer: the computer, Docker, Tailscale or the internet connection is down.";
  const known = REASONS[probe.reason ?? ""];
  if (known) return `HTTP ${status}. ${known}`;
  if (status === "502" || status === "503" || status === "504") return `HTTP ${status}: the public address answered, but the app behind it did not.`;
  return `HTTP ${status} instead of 200.`;
}

async function ensureLabel(github, owner, repo) {
  try {
    await github.rest.issues.getLabel({ owner, repo, name: LABEL });
  } catch (err) {
    if (err?.status !== 404) throw err;
    await github.rest.issues.createLabel({ owner, repo, name: LABEL, color: "d73a4a", description: "The home deployment is down (opened by the home-watch workflow)" });
  }
}

/**
 * @param {{ github: any, owner: string, repo: string, assignee?: string,
 *           probe: { status: string, reason?: string }, now?: Date }} args
 * @returns {Promise<"opened" | "still down" | "closed" | "up">}
 */
export async function recordHomeState({ github, owner, repo, assignee, probe, now = new Date() }) {
  const up = String(probe.status) === "200";
  const { data: open } = await github.rest.issues.listForRepo({ owner, repo, state: "open", labels: LABEL, per_page: 1 });
  const current = open[0];
  const when = now.toISOString().replace("T", " ").slice(0, 16) + " UTC";

  if (!up) {
    if (current) return "still down";
    await ensureLabel(github, owner, repo);
    const issue = {
      owner,
      repo,
      title: "Home monitor is down",
      labels: [LABEL],
      body: [
        `The home deployment stopped answering its health check at about ${when}.`,
        "",
        `**What the check saw:** ${describe(probe)}`,
        "",
        "Nothing is checking your sites until it is back. Things to look at on the home computer:",
        "- Is it awake and online?",
        "- Is Docker Desktop running? `upm ps` should list five running containers.",
        "- Is Funnel on? `tailscale funnel status` should show the address.",
        "",
        "This issue closes by itself when the check passes again. See DEPLOY.md, \"Running it on your own computer\".",
      ].join("\n"),
    };
    try {
      await github.rest.issues.create({ ...issue, ...(assignee ? { assignees: [assignee] } : {}) });
    } catch (err) {
      // An organization login cannot be assigned; the issue still notifies people watching the repo.
      if (!assignee || err?.status !== 422) throw err;
      await github.rest.issues.create(issue);
    }
    return "opened";
  }

  if (current) {
    await github.rest.issues.createComment({ owner, repo, issue_number: current.number, body: `Back up: the health check passed at about ${when}.` });
    await github.rest.issues.update({ owner, repo, issue_number: current.number, state: "closed", state_reason: "completed" });
    return "closed";
  }
  return "up";
}
