// The PRs view: each repository's pull requests on GitHub, grouped by state, and a short detail view:
// who and where, whether it can merge, the description, and a Merge button with a method dropdown.
// Comments, reviews and files stay on GitHub ("Open on GitHub").
// The data comes from the GitHub CLI (gh). Nothing runs until the tab shows; after that only on a
// click (refresh, load more, a pull request, merge). There is no timer.
import { div, svg } from "gpui-kit";
import { v_flex, h_flex, Scrollbar, TextView } from "gpui-base";
import { exec, hc, notify, focused, panes, terminals, run as herdrRun } from "herdr";

// No prompts, pager, colors or update notes: there is no terminal to show them.
const GH_ENV = ["GH_PROMPT_DISABLED=1", "GH_NO_UPDATE_NOTIFIER=1", "GH_PAGER=cat", "NO_COLOR=1", "CLICOLOR=0"];
// The body is in the list for the risk line that the github-pr skill writes under "## Risk".
const LIST_FIELDS = "number,title,state,isDraft,author,reviewDecision,mergeStateStatus,statusCheckRollup,headRefName,baseRefName,updatedAt,url,body";
const DETAIL_FIELDS = LIST_FIELDS + ",mergeable,additions,deletions,changedFiles,headRefOid,isCrossRepository,headRepository,headRepositoryOwner";
const REPO_FIELDS = "mergeCommitAllowed,squashMergeAllowed,rebaseMergeAllowed";
// Open pull requests are all read (up to 100); merged and closed ones, the latest 30, then 30 more per click.
const OPEN_LIMIT = 100, CLOSED_STEP = 30;
const PR_ROW = 42;
// [group, title, shown at first]. Drafts are in Open, as on GitHub.
const GROUPS = [["open", "Open", true], ["merged", "Merged", false], ["closed", "Closed", false]];
const STATE = {
  draft: { label: "Draft", icon: "git-pull-request-draft", color: (t) => t.dim },
  open: { label: "Open", icon: "git-pull-request", color: (t) => t.ansi2 },
  merged: { label: "Merged", icon: "git-merge", color: (t) => t.ansi5 },
  closed: { label: "Closed", icon: "git-pull-request-closed", color: (t) => t.ansi1 },
};
// [repo setting, gh flag, menu label, button label, confirm text]. Merge commit first: it is the default.
const METHODS = [
  ["mergeCommitAllowed", "--merge", "Create a merge commit", "Merge pull request", "with a merge commit"],
  ["squashMergeAllowed", "--squash", "Squash and merge", "Squash and merge", "as one squashed commit"],
  ["rebaseMergeAllowed", "--rebase", "Rebase and merge", "Rebase and merge", "by rebasing its commits"],
];
const FAILED = new Set(["FAILURE", "ERROR", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED", "STARTUP_FAILURE"]);
const PASSED = new Set(["SUCCESS", "NEUTRAL", "SKIPPED", "STALE"]);
// The skills the Resolve with agent menu offers: any skill with "conflict" in its folder name, in the
// repo's .claude/skills, then in ~/.claude/skills, on the repo's machine. One line each: its name (from
// SKILL.md), a tab, its folder.
const SKILL_SCAN = 'for d in "$1"/.claude/skills/*conflict* "$HOME"/.claude/skills/*conflict*; do '
  + '[ -f "$d/SKILL.md" ] || continue; n=$(sed -n "s/^name:[[:space:]]*//p" "$d/SKILL.md" | head -n 1); '
  + 'printf "%s\\t%s\\n" "${n:-${d##*/}}" "$d"; done; true';
// The agent Resolve with agent runs.
const AGENT = ["claude"];

// The parent for the resolving agent: the focused terminal, else the first terminal in the focused tab,
// when it is on the repo's machine. Herdr's Keep as tab puts a sub-agent in its parent's space; with no
// parent it goes to the first space. The address is the one that machine's core knows (no machine prefix).
function resolveParent(on) {
  const f = focused();
  const t = f?.terminal ?? panes().find((p) => p.tab === f?.tab && p.terminal)?.terminal ?? null;
  if (!t) return null;
  const i = t.indexOf("/"), machine = i < 0 ? null : t.slice(0, i);
  return machine === (on ?? null) ? t.slice(i + 1) : null;
}
// The first message when no skill is picked.
const resolvePrompt = (p) => "Merge origin/" + p.baseRefName + " into this branch (" + p.headRefName + ", pull request #" + p.number + ") and resolve the merge conflicts. "
  + "Fetch first. Keep what both sides meant. For generated or built files, take either side and regenerate them instead of merging by hand. "
  + "When a conflict in source code is unclear, stop and ask me. Run the tests if there are any. Commit the merge, but do not push.";
// A description longer than this starts folded.
const LONG_BODY = 600;

const seconds = (iso) => iso ? Date.parse(iso) / 1000 : 0;
const groupOf = (pr) => pr.state === "MERGED" ? "merged" : pr.state === "CLOSED" ? "closed" : "open";
const stateOf = (pr) => pr.state === "OPEN" && pr.isDraft ? "draft" : groupOf(pr);
const plural = (n, word) => n + " " + word + (n === 1 ? "" : "s");

// A failure of the network, not of the request: no connection (often just after the computer wakes
// up), a dropped one, or a GitHub server error. The same call can work a few seconds later.
const NETWORK = /dial tcp|i\/o timeout|connection (refused|reset)|TLS handshake timeout|no such host|network is unreachable|name resolution|unexpected EOF|context deadline exceeded|HTTP 50[234]/i;
// The pauses before the second and the third try of a read.
const RETRY_PAUSES = [2000, 5000];

// gh's errors, said shortly for the usual causes.
function ghError(r) {
  const text = (r.stderr || r.stdout || "").trim();
  if (r.code === 127) return "The GitHub CLI (gh) is not installed";
  if (/gh auth login|not logged in/i.test(text)) return "gh is not signed in: run gh auth login in a terminal";
  if (/none of the git remotes|no git remotes/i.test(text)) return "No GitHub remote";
  if (NETWORK.test(text)) return "Cannot reach GitHub: check the network, then refresh (" + text.split("\n")[0].slice(0, 120) + ")";
  return text.slice(0, 300) || "gh failed";
}
// cx: given for a read, which then tries again after a network failure. A merge gives none: it
// may have gone through before the connection dropped.
async function gh(args, cwd, on, { timeout = 60000, cx = null } = {}) {
  for (let attempt = 0; ; attempt++) {
    const r = await exec("env", [...GH_ENV, "gh", ...args], { cwd, on, timeout });
    if (r.code === 0) return r.stdout;
    if (!cx || attempt >= RETRY_PAUSES.length || !NETWORK.test(r.stderr || r.stdout || "")) throw new Error(ghError(r));
    await cx.sleep(RETRY_PAUSES[attempt]);
  }
}

// A check run (GitHub Actions) has a status and a conclusion; a commit status has a state.
function checkState(c) {
  const s = c.__typename === "StatusContext" ? c.state : c.status === "COMPLETED" ? c.conclusion : "PENDING";
  return FAILED.has(s) ? "fail" : PASSED.has(s) ? (s === "SUCCESS" ? "pass" : "skip") : "pending";
}
function checkSummary(rollup) {
  const n = { pass: 0, fail: 0, pending: 0, skip: 0, total: rollup?.length ?? 0 };
  for (const c of rollup ?? []) n[checkState(c)]++;
  return n;
}
const CHECK_GLYPH = { pass: "✓", fail: "✗", pending: "●", skip: "–" };
const CHECK_LEVEL = { pass: "green", fail: "red", pending: "amber", skip: "grey" };

// One line per check, for the tooltip and the check list. A commit status's description comes from the
// status API (statuses: context -> status), as gh pr view does not give it.
function checkItems(rollup, statuses) {
  return (rollup ?? []).map((c) => {
    const status = c.__typename === "StatusContext";
    const name = status ? c.context : c.workflowName && c.workflowName !== c.name ? c.workflowName + " / " + c.name : c.name;
    const note = status ? statuses?.get(c.context)?.description ?? "" : c.status === "COMPLETED" ? (c.conclusion ?? "").toLowerCase() : "running";
    return { name: name || "check", note, state: checkState(c), url: (status ? c.targetUrl : c.detailsUrl) || "" };
  });
}

// The colors of a verdict, a check and a risk: red stops, amber asks for a look, green is good.
const LEVEL_COLOR = { red: (t) => t.ansi1, amber: (t) => t.working, green: (t) => t.ansi2, grey: (t) => t.dim };
const LEVEL_GLYPH = { red: "✗", amber: "●", green: "✓", grey: "–" };
// The amber reasons that wait for you, not for a check or a reviewer.
const TODO = new Set(["Not verified", "Behind"]);
const SEVERITY = { red: 3, amber: 2, grey: 1, green: 0 };

// Whether an open pull request is ready to merge, and why not. Each reason is [short, long, level, block]:
// the short one is the list's chip. block, only on a reason that stops GitHub's merge, is the merge card's
// [title, line]; the other reasons show in the card's grid. The list gets no merge state from GitHub (it says UNKNOWN until a pull
// request is read alone), so a conflict shows only in the detail view.
// devkit (detail only): the devkit review found on the branch, null when there is none, undefined while
// it is read.
function verdict(p, detail, devkit) {
  if (p.state !== "OPEN") return null;
  if (p.isDraft) return { level: "grey", title: "Draft", reasons: [["Draft", "Mark it ready on GitHub before you merge", "grey", ["Draft", "Mark it ready for review on GitHub before you merge."]]], can: false };
  const n = checkSummary(p.statusCheckRollup), ms = p.mergeStateStatus, review = p.reviewDecision, r = [];
  if (p.mergeable === "CONFLICTING" || ms === "DIRTY") r.push(["Conflicts", "It has merge conflicts", "red", ["Merge conflicts", "Resolve the merge conflicts before this can merge."]]);
  if (n.fail) r.push([n.fail + " failed", plural(n.fail, "check") + " failed", "red"]);
  if (review === "CHANGES_REQUESTED") r.push(["Changes", "A review asks for changes", "red"]);
  if (ms === "BLOCKED" && review === "REVIEW_REQUIRED") r.push(["Review", "It needs an approved review", "red", ["Review required", "A branch rule needs an approved review before this can merge."]]);
  else if (ms === "BLOCKED" && !r.length) r.push(["Blocked", "Blocked by a rule: it needs an approval or required checks", "red", ["Blocked by a rule", "It needs an approval or required checks before this can merge."]]);
  else if (review === "REVIEW_REQUIRED") r.push(["Review", "A review is requested", "amber"]);
  if (detail && devkit === null && !review) r.push(["Not reviewed", "Not reviewed: no review ran on this branch", "amber"]);
  if (n.pending) r.push([n.pending + " running", plural(n.pending, "check") + (n.pending === 1 ? " is" : " are") + " running", "amber"]);
  if (!n.total) r.push(["Not verified", "Not verified: no checks ran on this commit", "amber"]);
  if (ms === "BEHIND") r.push(["Behind", "The branch is behind its base: update it on GitHub first", "amber", ["Branch is behind", "Update the branch with its base on GitHub before this can merge."]]);
  if (detail && (!ms || ms === "UNKNOWN")) r.push(["Checking", "GitHub is still checking if it can merge: refresh in a moment", "amber", ["Checking", "GitHub is still checking if this can merge: refresh in a moment."]]);
  r.sort((a, b) => SEVERITY[b[2]] - SEVERITY[a[2]]);
  const can = ["CLEAN", "HAS_HOOKS", "UNSTABLE"].includes(ms) && p.mergeable !== "CONFLICTING";
  const level = r.length ? r[0][2] : "green";
  const title = level === "green" ? "Ready to merge" : level === "red" ? (can ? "Can merge, but not ready" : "Not ready to merge") : can ? "Can merge, with warnings" : "Not ready yet";
  return { level, title, reasons: r, can };
}

// The risk, as the review and the github-pr skills write it. The review posts a commit status
// ("<project>/review", "round 2 · risk medium"); the pull request text has "## Risk", then a line like
// "🟢 Low — what it could break". The review's word comes first: it is the one that was checked.
const RISK = { low: ["Low", "green"], medium: ["Medium", "amber"], high: ["High", "red"] };
function bodyRisk(body) {
  const head = /^#{1,6}[ \t]*Risk[ \t]*$/im.exec(body ?? "");
  if (!head) return null;
  const line = body.slice(head.index + head[0].length).split("\n").map(x => x.trim()).find(Boolean) ?? "";
  const m = /^(?:🟢|🟡|🔴|[*_\s-])*(low|medium|high)\b[*_]*\s*(?:[—–:.-]\s*)?(.*)$/i.exec(line);
  return m ? { level: m[1].toLowerCase(), text: m[2].trim() } : null;
}

// The pull request's last commits and their commit statuses, in one GraphQL call: the review skill
// may have run on an older commit, as pr-verify also looks back.
const STATUS_QUERY = "query($owner:String!,$repo:String!,$n:Int!){repository(owner:$owner,name:$repo){pullRequest(number:$n){"
  + "commits(last:50){nodes{commit{oid status{contexts{context state description targetUrl}}}}}}}}";
// The newest commit with a review status ("<project>/review", "round 2 · risk medium"): its round, its
// risk, its sha, and how many commits came after it. null when no commit has one.
function reviewOf(nodes) {
  for (let i = nodes.length - 1; i >= 0; i--) {
    const c = nodes[i].commit, s = (c.status?.contexts ?? []).find(x => x.context.endsWith("/review"));
    if (!s) continue;
    const level = /\brisk (low|medium|high)\b/i.exec(s.description ?? "")?.[1]?.toLowerCase() ?? null;
    return { round: /\bround (\d+)/i.exec(s.description ?? "")?.[1] ?? null, level, sha: c.oid.slice(0, 7), since: nodes.length - 1 - i };
  }
  return null;
}

// The same commits and statuses for every open pull request, in one call for the list: gh pr list gives
// the statuses without their descriptions, and the review's risk is in the description.
const OPEN_STATUS_QUERY = "query($owner:String!,$repo:String!,$n:Int!){repository(owner:$owner,name:$repo){pullRequests(states:OPEN,first:$n){nodes{number "
  + "commits(last:50){nodes{commit{oid status{contexts{context description}}}}}}}}}";

// The risk to show: the review's word when it gave one, else the author's in the pull request text.
function riskOf(pr, review) {
  const text = bodyRisk(pr.body);
  if (review?.level) return { level: review.level, text: text?.text ?? "", reviewed: true, round: review.round };
  return text ? { ...text, reviewed: false } : null;
}

export class PullRequests {
  // wb: the panel. ui: the panel's module helpers { ICON, ago, when, withMenu, githubAccount }.
  constructor(wb, ui) { this.wb = wb; this.ui = ui; this.reset(); }

  // A new project: nothing read yet.
  reset() {
    this.repos = new Map();   // repo path -> { prs, error, loading, closedLimit, more, methods, login, token }
    this.opened = new Set();  // the groups that start folded (Merged, Closed) and were opened
    this.detail = null;       // the pull request shown: { repo, number, pr, data, loading, error, full }
    this.method = new Map();  // repo path -> the merge method picked in the dropdown (a METHODS row)
    this.menu = false;        // the merge method dropdown is open
    this.pending = null;      // a merge waiting for a yes: { repo, pr, method }
    this.acting = false;
    this.retry = false;       // the next ensure() reads again the repos that failed
    this.skills = new Map();  // repo path -> { list } for the Resolve with agent menu; list is null while read
    this.resolveMenu = false; // the Resolve with agent menu is open
    this.resolving = false;
  }

  entry(repo) { return this.repos.get(repo.path); }
  loading() { return [...this.repos.values()].some(e => e.loading) || Boolean(this.detail?.loading); }
  // The open pull requests of a repo, for its band; null until read.
  count(repo) { const e = this.entry(repo); return e?.prs ? e.prs.filter(p => p.state === "OPEN").length : null; }

  // Reads the repos not read yet. Called on every panel refresh while the tab shows: a repo is read once.
  // After shown(), a repo that failed is read again, once: the tab came back, maybe with the network.
  ensure(repos, cx) {
    const retry = this.retry;
    this.retry = false;
    for (const r of repos) {
      const e = this.repos.get(r.path);
      if (!r.error && (!e || (retry && e.error && !e.loading))) this.load(r, cx);
    }
  }
  // The PRs tab shows again.
  shown() { this.retry = true; }
  // The refresh button: every repo again, and the pull request shown.
  reload(cx) {
    for (const r of this.wb.repos) if (!r.error) this.load(r, cx);
    if (this.detail) this.fetch(this.detail, cx);
  }

  load(repo, cx) {
    const old = this.repos.get(repo.path), token = {};
    const e = { prs: old?.prs ?? null, reviews: old?.reviews ?? new Map(), closedLimit: old?.closedLimit ?? CLOSED_STEP, methods: old?.methods ?? null, more: old?.more ?? false, login: old?.login ?? null, error: null, loading: true, token };
    this.repos.set(repo.path, e);
    const on = this.wb.on, cwd = repo.path;
    cx.spawn(async (cx) => {
      const read = (args) => gh(args, cwd, on, { cx }).then(JSON.parse);
      const list = (state, limit) => read(["pr", "list", "--state", state, "--limit", String(limit), "--json", LIST_FIELDS]);
      try {
        // "closed" includes the merged ones, as on GitHub. Without the merge methods the list still
        // shows: the merge button then says it cannot read them.
        const [open, closed, methods, account] = await Promise.all([
          list("open", OPEN_LIMIT), list("closed", e.closedLimit),
          read(["repo", "view", "--json", REPO_FIELDS]).catch(() => e.methods),
          this.ui.githubAccount(on),
        ]);
        if (this.repos.get(repo.path)?.token !== token) return;
        e.prs = [...open, ...closed]; e.more = closed.length >= e.closedLimit; e.methods = methods; e.login = account.login ?? e.login;
        if (open.length) this.loadReviews(e, open, cwd, cx);
      } catch (err) { e.error = String(err?.message ?? err); }
      finally { e.loading = false; cx.notify(); }
    });
  }

  // The review of each open pull request, read after the list shows: until then, and if the read fails,
  // the rows keep the risk of the pull request text (or of the last read).
  loadReviews(e, open, cwd, cx) {
    const [, owner, name] = /github\.com\/([^/]+)\/([^/]+)\/pull\//.exec(open[0].url ?? "") ?? [];
    if (!owner) return;
    cx.spawn(async (cx) => {
      try {
        const prs = JSON.parse(await gh(["api", "graphql", "-f", "query=" + OPEN_STATUS_QUERY, "-f", "owner=" + owner, "-f", "repo=" + name, "-F", "n=" + OPEN_LIMIT,
          "--jq", ".data.repository.pullRequests.nodes"], cwd, this.wb.on, { cx }));
        if (this.repos.get(cwd) !== e) return;
        e.reviews = new Map(prs.map(p => [p.number, reviewOf(p.commits.nodes)]));
        cx.notify();
      } catch { /* the rows keep the risk they have */ }
    });
  }

  isOpen(key, start) { return start ? !this.wb.collapsed.has(key) : this.opened.has(key); }
  toggle(key, start, cx) {
    const set = start ? this.wb.collapsed : this.opened;
    if (set.has(key)) set.delete(key); else set.add(key);
    cx.notify();
  }

  // The list: under each repo band, the groups and their pull requests.
  rows(repo, out, t) {
    const { ICON } = this.ui, e = this.entry(repo);
    const line = (text, color) => out.push({ h: 26, el: div().pl(8).h(26).flex_none().flex().items_center().truncate().text_size(11).text_color(color ?? t.dim).child(text) });
    if (!e?.prs) return line(e?.error ?? "Loading pull requests…", e?.error ? t.ansi1 : t.dim);
    if (e.error) line(e.error, t.ansi1);
    if (!e.prs.length) return line("No pull requests");
    for (const [group, title, start] of GROUPS) {
      const prs = e.prs.filter(p => groupOf(p) === group);
      if (!prs.length) continue;
      const key = "p:" + repo.path + ":" + group, open = this.isOpen(key, start);
      out.push({ h: 26, el: this.wb.groupLine("row-" + key, 0, t).gap(6).on_click((_e, cx) => this.toggle(key, start, cx))
        .child(svg(ICON(open ? "chevron-down" : "chevron-right")).size(12).flex_none().text_color(t.dim))
        .child(div().flex_1().min_w(0).truncate().child(title))
        .child(div().px(5).rounded(8).bg(t.raised).text_size(10).text_color(t.muted).child(String(prs.length))) });
      if (open) for (const pr of prs) out.push({ h: PR_ROW, el: this.prRow(repo, pr, t) });
    }
    if (e.more) out.push({ h: 26, el: this.wb.groupLine("more-prs-" + repo.path, 0, t).gap(6)
      .on_click((_e, cx) => { e.closedLimit += CLOSED_STEP; this.load(repo, cx); cx.notify(); })
      .child(div().text_size(12).text_color(t.dim).child(e.loading ? "Loading…" : "Load more merged and closed")) });
  }

  // Two lines, like GitHub's list: the title, then the number, the author and the age. An open pull request
  // also has its risk with those facts, and at the right end what it needs next (or "Ready").
  prRow(repo, pr, t) {
    const { ICON, ago, withMenu } = this.ui, s = STATE[stateOf(pr)], v = verdict(pr, false);
    const risk = pr.state === "OPEN" ? riskOf(pr, this.entry(repo)?.reviews.get(pr.number)) : null;
    // Your pull requests read in bold, like your commits in History; the one of the branch you are on has its number in the accent color.
    const login = this.entry(repo)?.login, mine = Boolean(login) && pr.author?.login === login;
    const current = !repo.detached && pr.headRefName === repo.branch && pr.state === "OPEN";
    const id = "pr-" + repo.path + ":" + pr.number;
    const menu = [{ label: "Copy Pull Request Number", copy: "#" + pr.number }, { label: "Copy Link", copy: pr.url }, { label: "Copy Branch Name", copy: pr.headRefName }];
    const tip = [pr.title, pr.headRefName + " → " + pr.baseRefName, current && "Your current branch",
      v && v.title + (v.reasons.length ? ": " + v.reasons.map(r => r[1].replace(/:.*/, "")).join(", ") : ""),
      risk && "Risk: " + RISK[risk.level][0] + (risk.text ? " — " + risk.text : "") + (risk.reviewed ? " (devkit review, round " + (risk.round ?? "?") + ")" : " (author's estimate)")].filter(Boolean).join("\n");
    return withMenu(h_flex().id(id), menu).h(PR_ROW).flex_none().pl(12).pr(6).gap(7).items_center().rounded(6).cursor_pointer().hover((s) => s.bg(t.hover))
      .tooltip(tip)
      .on_click((_e, cx) => this.open(repo, pr, cx))
      .child(svg(ICON(s.icon)).size(14).flex_none().text_color(pr.state === "OPEN" ? t.dim : s.color(t)))
      .child(v_flex().flex_1().min_w(0).gap(2)
        .child(div().truncate().when(mine, (e) => e.font_semibold()).child(pr.title))
        .child(h_flex().gap(6).items_center().text_size(11).text_color(t.dim)
          .child(div().flex_none().when(current, (e) => e.text_color(t.accent)).child("#" + pr.number))
          .child(div().min_w(0).truncate().child(pr.author?.login ?? "ghost"))
          .child(div().flex_none().child(ago(seconds(pr.updatedAt))))
          .when(Boolean(risk), (e) => e.child(div().flex_none().when(risk.level === "high", (x) => x.text_color(t.foreground)).child(RISK[risk.level][0] + " risk")))
          .child(div().flex_1())
          .when(Boolean(v), (e) => e.child(this.nextStep(v, t)))));
  }

  // What an open pull request needs next. Only a red reason is a filled chip; your own next step is amber
  // text and goes before a wait (a running check, a requested review, a draft), which is grey text.
  nextStep(v, t) {
    const top = v.reasons[0], todo = v.reasons.find(r => TODO.has(r[0]));
    if (top?.[2] === "red") return this.chip(top[0], t.ansi1, t);
    const [text, color] = !top ? ["Ready", t.ansi2] : todo ? [todo[0], t.working] : [top[0], t.dim];
    return div().flex_none().text_color(color).child(text);
  }

  chip(text, color, t) {
    return div().flex_none().px(6).rounded(8).bg(color + "26").text_size(10).text_color(color).child(text);
  }

  // The detail view, in place of the list. It shows the list's data at once, then the details.
  open(repo, pr, cx) {
    this.detail = { repo: repo.path, number: pr.number, pr, data: null, statuses: null, review: undefined, statusError: null, loading: true, error: null, full: false, checks: false };
    this.pending = null; this.menu = false; this.resolveMenu = false; this.wb.note = null;
    this.fetch(this.detail, cx);
    cx.notify();
  }

  // The details, then the head commit's statuses: their descriptions name what ran, and the review's
  // has the risk. Without the statuses the view still works.
  fetch(d, cx) {
    d.loading = true; d.error = null;
    cx.spawn(async (cx) => {
      try {
        const data = JSON.parse(await gh(["pr", "view", String(d.number), "--json", DETAIL_FIELDS], d.repo, this.wb.on, { cx }));
        if (this.detail !== d) return;
        d.data = data; d.pr = { ...d.pr, ...data };
        if (data.mergeable === "CONFLICTING" || data.mergeStateStatus === "DIRTY") this.loadSkills(d.repo, cx);
        cx.notify();
        // The owner and the name come from the link: GraphQL fields take no {owner} placeholder.
        const [, owner, name] = /github\.com\/([^/]+)\/([^/]+)\/pull\//.exec(d.pr.url ?? "") ?? [];
        try {
          if (!owner) throw new Error("No GitHub link");
          const nodes = JSON.parse(await gh(["api", "graphql", "-f", "query=" + STATUS_QUERY, "-f", "owner=" + owner, "-f", "repo=" + name, "-F", "n=" + d.number,
            "--jq", ".data.repository.pullRequest.commits.nodes"], d.repo, this.wb.on, { cx }));
          if (this.detail !== d) return;
          d.statuses = new Map((nodes[nodes.length - 1]?.commit.status?.contexts ?? []).map(x => [x.context, x]));
          d.review = reviewOf(nodes); d.statusError = null;
        } catch (e) { if (this.detail === d) { d.statuses = new Map(); d.statusError = String(e?.message ?? e); } }
      } catch (e) { d.error = String(e?.message ?? e); }
      finally { d.loading = false; cx.notify(); }
    });
  }

  back(cx) { this.detail = null; this.pending = null; this.menu = false; this.resolveMenu = false; cx.notify(); }

  header(t) {
    const wb = this.wb, d = this.detail;
    return wb.headerRow(t)
      .child(div().id("pr-back").w(20).flex_none().cursor_pointer().text_color(t.muted).on_click((_e, cx) => this.back(cx)).child("←"))
      .child(wb.title(div().flex_none()).child("PRs"))
      .child(div().flex_1())
      .child(this.refreshButton("pr-reload", t, (cx) => this.fetch(d, cx), d.loading));
  }

  // A click draws the panel again at once, so the icon turns while the read runs.
  refreshButton(id, t, onClick, spinning) {
    return div().id(id).size(20).flex_none().flex().items_center().justify_center().rounded(4).cursor_pointer().tooltip("Refresh")
      .hover((s) => s.bg(t.raised)).on_click((_e, cx) => { cx.stop_propagation(); onClick(cx); cx.notify(); })
      .child(svg(this.ui.ICON("refresh-cw")).size(13).text_color(t.muted).when(spinning, (e) => e.spin(1000)));
  }

  // In a repo's band, in place of the sync button: reads the repo's pull requests again, and turns while they load.
  repoButton(repo, key, t) {
    const loading = Boolean(this.entry(repo)?.loading);
    return h_flex().id("prs-reload-" + key).flex_none().h(20).px(4).items_center().rounded(4)
      .tooltip(loading ? "Loading pull requests…" : "Refresh pull requests")
      .when(!loading, (e) => e.cursor_pointer().hover((s) => s.bg(t.background)))
      .on_click((_e, cx) => { cx.stop_propagation(); if (!loading) { this.load(repo, cx); cx.notify(); } })
      .child(svg(this.ui.ICON("refresh-cw")).size(12).flex_none().text_color(t.dim).when(loading, (e) => e.spin(1000)));
  }

  body(t) {
    const { ICON, ago, withMenu } = this.ui, d = this.detail, p = d.pr, data = d.data, s = STATE[stateOf(p)];
    const small = (text, color) => div().text_size(11).text_color(color ?? t.dim).child(text);
    // A click copies, as in Linear: the branch name, or the number with its "#".
    const copy = (id, text, what, tip) => (e) => e.id(id).cursor_pointer().tooltip(tip)
      .on_click((_e, cx) => { cx.write_to_clipboard(text); notify({ title: "Copied " + what, body: text, level: "success", timeout: 2000 }); });
    // A right-click on a branch, as on the number: copy its name or its link, or open it on GitHub. The base is in
    // the pull request's repository. The head can be in a fork, so its link waits for the details (none if the fork is gone).
    const repoUrl = (p.url ?? "").replace(/\/pull\/\d+$/, "");
    const headUrl = !data ? null : !data.isCrossRepository ? repoUrl
      : data.headRepository && data.headRepositoryOwner ? "https://github.com/" + data.headRepositoryOwner.login + "/" + data.headRepository.name : null;
    const branch = (name, id, url) => {
      const link = url && url + "/tree/" + name.split("/").map(encodeURIComponent).join("/");
      return withMenu(div().flex_none().max_w(140).truncate().px(5).rounded(4).bg(t.raised).text_size(11).text_color(t.muted)
        .hover((s) => s.text_color(t.foreground)).map(copy(id, name, "branch name", "Copy " + name + "\nRight-click for more")),
      [{ label: "Copy Branch Name", copy: name }, ...(link ? [{ label: "Copy Link", copy: link }, { label: "Open on GitHub", url: link }] : [])]).child(name);
    };
    const content = v_flex().id("pr-detail").absolute().inset_0().overflow_y_scroll().px(12).py(10).gap(10)
      // The title, like GitHub's, with its number at the end: then the state, who, and where it merges. Each word
      // is its own box, so the number follows the last word on its line, as text would. As in Linear, a click on
      // the number copies it, and a right-click opens a menu: copy the number, the title or the link, or open GitHub.
      .child(h_flex().flex_wrap().gap_x(4).text_size(15).font_semibold()
        .children(p.title.split(/\s+/).filter(Boolean).map((w) => div().child(w)))
        .child(withMenu(div().font_normal().text_color(t.dim).hover((s) => s.text_color(t.muted))
          .map(copy("pr-number", "#" + p.number, "pull request number", "Copy #" + p.number + "\nRight-click for more")), [
          { label: "Copy Pull Request Number", copy: "#" + p.number }, { label: "Copy Title", copy: p.title },
          { label: "Copy Link", copy: p.url }, { label: "Open on GitHub", url: p.url }]).child("#" + p.number)))
      .child(h_flex().gap(6).items_center().flex_wrap()
        .child(h_flex().flex_none().gap(4).items_center().px(7).py(2).rounded(10).bg(s.color(t)).text_size(11).text_color(t.background)
          .child(svg(ICON(s.icon)).size(12).text_color(t.background)).child(s.label))
        .child(div().flex_none().font_semibold().text_size(12).child(p.author?.login ?? "ghost"))
        .child(small("· updated " + ago(seconds(p.updatedAt)))))
      .child(h_flex().gap(5).items_center()
        .child(branch(p.baseRefName, "pr-base", repoUrl)).child(small("←")).child(branch(p.headRefName, "pr-head", headUrl))
        .when(Boolean(data), (e) => e.child(div().flex_1())
          .child(small("+" + data.additions, t.ansi2)).child(small("−" + data.deletions, t.ansi1))
          .child(small("· " + plural(data.changedFiles, "file")))));
    if (d.error) content.child(small(d.error, t.ansi1));
    else if (!data) content.child(small("Loading details…"));
    else {
      if (p.state === "OPEN") content.child(this.mergeCard(d, t));
      content.child(this.description(d, t));
    }
    return div().relative().flex_1().min_h(0).child(content).child(Scrollbar.vertical("pr-detail").absolute().inset_0());
  }

  // Like GitHub's merge box, in three parts: a band with what stops the merge (conflicts, a draft, a branch
  // rule), a grid of Checks, Review and Risk, then the merge button. The band shows only a blocker, or
  // "Ready to merge" when nothing is wrong: checks and reviews are in the grid, not twice. A click on
  // Checks lists each check.
  mergeCard(d, t) {
    const p = d.pr, v = verdict(p, true, d.statusError ? undefined : d.review), color = LEVEL_COLOR[v.level](t), line = color + "40";
    const n = checkSummary(p.statusCheckRollup), items = checkItems(p.statusCheckRollup, d.statuses);
    // The blockers, worst first. GitHub can refuse with no blocker of ours (a required check that failed).
    let blocks = v.reasons.filter(r => r[3]);
    if (!v.can && !blocks.length) blocks = [["", "", "red", ["Cannot merge yet", "GitHub does not allow the merge yet: see the checks and the review."]]];
    const head = blocks[0] ?? (v.level === "green" ? ["", "", "green", ["Ready to merge", "Nothing stands in the way."]] : null);
    const hc = head && LEVEL_COLOR[head[2]](t), conflict = head?.[0] === "Conflicts";
    const band = head && h_flex().gap(8).items_start().px(10).py(9).bg(hc + "1a").border_b(1).border_color(line)
      .child(div().w(14).flex_none().text_size(14).font_semibold().text_color(hc).child(LEVEL_GLYPH[head[2]]))
      .child(v_flex().flex_1().min_w(0).gap(3)
        // Conflicts sort first among the blockers, so their button sits by the title.
        .child(h_flex().gap(8).items_center()
          .child(div().flex_1().min_w(0).text_size(13).font_semibold().text_color(hc).child(head[3][0]))
          .when(conflict, (e) => e.child(this.resolveButton(d, t))))
        .child(div().text_size(11.5).text_color(t.muted).child(head[3][1]))
        .children(blocks.slice(1).map((r) => div().mt(3).pt(4).border_t(1).border_color(hc + "40")
          .text_size(11.5).text_color(t.muted).child(r[3][0] + ": " + r[3][1])))
        .when(conflict && this.resolveMenu, (e) => e.child(this.resolveMenuList(d, t))));
    // Checks.
    const ck = !n.total ? ["amber", "None", "Not verified"]
      : n.fail ? ["red", n.fail + " failed", "of " + n.total]
      : n.pending ? ["amber", n.pending + " running", "of " + n.total]
      : ["green", n.pass ? "All passed" : "Skipped", plural(n.total, "check")];
    const checksTip = items.length
      ? items.map(i => CHECK_GLYPH[i.state] + " " + i.name + (i.note ? " — " + i.note : "")).join("\n") + "\n\nClick to " + (d.checks ? "hide" : "show") + " the checks"
      : "No checks ran on this commit.\nThe pr-verify skill posts a verify check when the pull request is ready.";
    // Review: GitHub's decision (only when a branch rule asks for reviews), else the devkit review's status.
    const rev = d.review, since = rev?.since ? " · " + plural(rev.since, "commit") + " since" : "";
    const github = { APPROVED: ["green", "✓", "Approved", "on GitHub"], CHANGES_REQUESTED: ["red", "✗", "Changes", "requested on GitHub"], REVIEW_REQUIRED: ["amber", "●", "Required", "no approval yet"] }[p.reviewDecision];
    const rv = github ?? (d.statusError ? ["grey", "–", "Unknown", "cannot read statuses"]
      : rev ? ["green", "✓", "Reviewed", (rev.round ? "round " + rev.round : "devkit") + since]
      : rev === null ? ["amber", "●", "Not reviewed", "no review yet"] : ["grey", "–", "…", "reading…"]);
    const reviewTip = [
      "GitHub review: " + (github ? github[2] + " " + github[3] : "no branch rule asks for one"),
      d.statusError ? "Devkit review: " + d.statusError
        : rev ? "Devkit review: round " + (rev.round ?? "?") + " on " + rev.sha + (rev.since ? ", " + plural(rev.since, "commit") + " ago" : ", the newest commit") + (rev.level ? " · risk " + rev.level : "")
        : rev === null ? "Devkit review: none on this branch (run the review skill)" : "",
    ].filter(Boolean).join("\n");
    // Risk: the review's word (checked), else the author's in the pull request text.
    const text = bodyRisk(p.body), risk = rev?.level ? { level: rev.level, from: "reviewed" + (rev.round ? ", round " + rev.round : "") } : text ? { level: text.level, from: "author's estimate" } : null;
    const rk = risk ? [RISK[risk.level][1], RISK[risk.level][0], risk.from] : ["grey", "Not stated", d.statuses ? "no Risk section" : "reading…"];
    const riskTip = risk ? "Risk: " + rk[1] + (text?.text ? " — " + text.text : "") + "\n" + (rev?.level ? "From the devkit review, round " + (rev.round ?? "?") + "." : "From the PR text: the author's estimate, not checked by a review.")
      : "The PR text has no ## Risk section, and no review gave a risk.";
    const cell = (id, label, level, glyph, value, sub, tip, onClick) => v_flex().id(id).flex_1().min_w(0).gap(2).px(10).py(8)
      .when(Boolean(tip), (e) => e.tooltip(tip))
      .when(Boolean(onClick), (e) => e.cursor_pointer().hover((s) => s.bg(t.hover)).on_click((_e, cx) => onClick(cx)))
      .child(div().text_size(10).font_semibold().text_color(t.dim).child(label))
      .child(h_flex().gap(5).items_center().min_w(0)
        .child(glyph === "dot" ? div().size(8).flex_none().rounded_full().bg(LEVEL_COLOR[level](t))
          : div().flex_none().text_size(12).font_semibold().text_color(LEVEL_COLOR[level](t)).child(glyph))
        .child(div().min_w(0).truncate().text_size(12).font_semibold().child(value)))
      .child(div().min_w(0).truncate().text_size(10.5).text_color(t.dim).child(sub || " "));
    const grid = h_flex().items_stretch()
      .child(cell("pr-cell-checks", "CHECKS", ck[0], LEVEL_GLYPH[ck[0]], ck[1], ck[2], checksTip, items.length ? (cx) => { d.checks = !d.checks; cx.notify(); } : null))
      .child(div().w(1).flex_none().bg(line))
      .child(cell("pr-cell-review", "REVIEW", rv[0], rv[1], rv[2], rv[3], reviewTip, null))
      .child(div().w(1).flex_none().bg(line))
      .child(cell("pr-cell-risk", "RISK", rk[0], "dot", rk[1], rk[2], riskTip, null));
    // The check list: a click on a check with a page opens it.
    const checkRow = (i, k) => h_flex().id("pr-check-" + k).h(26).px(10).gap(7).items_center()
      .when(Boolean(i.url), (e) => e.cursor_pointer().hover((s) => s.bg(t.hover)).on_click((_e, cx) => cx.open_url(i.url)))
      .tooltip(i.name + (i.note ? "\n" + i.note : ""))
      .child(div().w(12).flex_none().text_size(12).text_color(LEVEL_COLOR[CHECK_LEVEL[i.state]](t)).child(CHECK_GLYPH[i.state]))
      .child(div().flex_none().max_w(150).truncate().text_size(12).child(i.name))
      .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.dim).child(i.note))
      .when(Boolean(i.url), (e) => e.child(svg(this.ui.ICON("external-link")).size(11).flex_none().text_color(t.dim)));
    // flex_none: overflow_hidden lets a flex child shrink to nothing, so a long description would squeeze the card out.
    return v_flex().flex_none().rounded(8).border_1().border_color(color + "66").overflow_hidden()
      .when(Boolean(band), (e) => e.child(band))
      .child(grid)
      .when(d.checks && items.length > 0, (e) => e.child(v_flex().py(3).border_t(1).border_color(line).children(items.map(checkRow))))
      .child(div().px(10).py(9).border_t(1).border_color(line).child(this.mergeButton(d, v.can, t)));
  }

  // By the conflict's title, a split button like Merge: the left part runs the first skill found (the
  // repo's before the home folder's), else the plain prompt; the ▾ part opens the menu to pick.
  resolveButton(d, t) {
    const s = this.skills.get(d.repo), busy = this.resolving || d.loading || !s?.list;
    const first = s?.list?.[0] ?? null;
    // The background sits on the wrapper: t.hover is see-through, so on the part itself the red band showed through.
    const part = (id) => div().id(id).h(24).flex().flex_none().items_center().border_1().border_color(t.border).text_size(12)
      .when(busy, (e) => e.opacity(0.45))
      .when(!busy, (e) => e.cursor_pointer().hover((s) => s.bg(t.hover)));
    return h_flex().flex_none().gap(0).items_center().rounded(6).bg(t.background)
      .child(part("pr-resolve").px(9).rounded_l(6)
        .tooltip(!s?.list ? "Looking for conflict skills…" : "Peek at " + AGENT[0] + " on " + d.pr.headRefName + " and run "
          + (first ? "/" + first.name + " " + d.pr.baseRefName : "a plain prompt: no conflict skill found"))
        .when(!busy, (e) => e.on_click((_e, cx) => { cx.stop_propagation(); this.resolve(d, first, cx); }))
        .child(this.resolving ? "Opening…" : "Resolve with agent"))
      .child(part("pr-resolve-pick").px(6).rounded_r(6).border_l(0).text_color(t.dim).tooltip("Pick a skill or the plain prompt")
        .when(!busy, (e) => e.on_click((_e, cx) => { cx.stop_propagation(); this.resolveMenu = !this.resolveMenu; this.menu = false; cx.notify(); }))
        .child("▾"));
  }

  // The ▾ menu, under the band's lines: each conflict skill, then the plain prompt. The first is checked:
  // it is what the button runs.
  resolveMenuList(d, t) {
    const list = this.skills.get(d.repo)?.list ?? [];
    const item = (id, label, sub, tip, checked, onClick) => h_flex().id(id).px(6).py(4).gap(6).items_center().rounded(4).cursor_pointer()
      .hover((s) => s.bg(t.hover)).tooltip(tip).on_click((_e, cx) => onClick(cx))
      .child(div().w(12).flex_none().text_size(12).text_color(t.ansi2).child(checked ? "✓" : ""))
      .child(v_flex().flex_1().min_w(0)
        .child(div().truncate().text_size(12).child(label))
        .child(div().truncate().text_size(10.5).text_color(t.dim).child(sub)));
    return v_flex().mt(4).w(280).p(4).rounded(6).border_1().border_color(t.border).bg(t.popover)
      .children(list.map((k, i) => item("pr-resolve-skill-" + i, "/" + k.name, "skill · " + k.dir, k.dir, i === 0, (cx) => this.resolve(d, k, cx))))
      .child(item("pr-resolve-plain", "Plain prompt", "merge " + d.pr.baseRefName + ", no skill", resolvePrompt(d.pr), !list.length, (cx) => this.resolve(d, null, cx)));
  }

  // Reads a repo's conflict skills once, when a pull request with conflicts shows.
  loadSkills(repo, cx) {
    if (this.skills.has(repo)) return;
    const s = { list: null };
    this.skills.set(repo, s);
    cx.spawn(async (cx) => {
      const r = await exec("sh", ["-c", SKILL_SCAN, "sh", repo], { on: this.wb.on }).catch(() => ({ stdout: "" }));
      const seen = new Set();
      s.list = (r.stdout ?? "").split("\n").filter(Boolean)
        .map((line) => { const [name, dir] = line.split("\t"); return { name: name.trim().replace(/^["']|["']$/g, ""), dir }; })
        .filter((k) => k.name && !seen.has(k.name) && seen.add(k.name));
      cx.notify();
    });
  }

  // Checks out the pull request's branch (only from a clean tree), then starts the agent there without a pane
  // and peeks at it, like a sub-agent in Herdr's sidebar: Keep as tab gives it a tab, close leaves it running.
  // A skill gets the base branch as its argument; without one the agent gets the plain prompt.
  resolve(d, skill, cx) {
    const p = d.pr, repo = d.repo, on = this.wb.on;
    this.resolveMenu = false; this.resolving = true; this.wb.note = null;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const git = (args) => exec("git", args, { cwd: repo, on });
        if ((await git(["branch", "--show-current"])).stdout.trim() !== p.headRefName) {
          if ((await git(["status", "--porcelain", "--untracked-files=no"])).stdout.trim())
            throw new Error("Commit or stash your changes first: the agent needs " + p.headRefName + " checked out");
          await gh(["pr", "checkout", String(p.number)], repo, on, { timeout: 120000 });
          this.wb.refresh(cx);
        }
        const task = skill ? "/" + skill.name + " " + p.baseRefName : resolvePrompt(p);
        const parent = resolveParent(on);
        const r = await hc(["run", "--bg", "--json", "--cwd", repo, ...(on ? ["--on", on] : []),
          ...(parent ? ["--parent", parent, "--outlive-parent", "--no-notify"] : ["--no-parent"]), "--", ...AGENT, task]);
        if (r.code !== 0) throw new Error((r.stderr || r.stdout || "hc run failed").trim().slice(0, 300));
        const raw = JSON.parse(r.stdout).address, address = on && !raw.includes("/") ? on + "/" + raw : raw;
        // The app hears of a new terminal a moment after hc returns; a peek before that fails.
        for (let i = 0; i < 25 && !terminals().some((k) => k.address === address); i++) await cx.sleep(200);
        herdrRun("terminal.peek", { terminal: address });
      } catch (e) { this.wb.note = "#" + p.number + ": " + String(e?.message ?? e); }
      finally { this.resolving = false; cx.notify(); }
    });
  }

  // The methods the repo allows. The picked one, else a merge commit, else the first allowed.
  methods(repoPath) {
    const m = this.repos.get(repoPath)?.methods;
    const allowed = METHODS.filter(([key]) => m?.[key]);
    const picked = allowed.find(x => x === this.method.get(repoPath)) ?? allowed[0] ?? null;
    return { allowed, picked };
  }

  // A split button, like GitHub's: the left part merges (after a yes), the ▾ part picks the method.
  mergeButton(d, can, t) {
    const { allowed, picked } = this.methods(d.repo), enabled = can && Boolean(picked) && !this.acting && !d.loading;
    const part = (id) => div().id(id).h(28).flex().flex_none().items_center().bg(t.ansi2).text_color(t.background).text_size(12)
      .when(!enabled, (e) => e.opacity(0.45))
      .when(enabled, (e) => e.cursor_pointer().hover((s) => s.opacity(0.88)));
    const row = h_flex().gap(0).items_center()
      .child(part("pr-merge").px(12).rounded_l(6).font_semibold()
        .when(enabled, (e) => e.on_click((_e, cx) => this.ask(picked, cx)))
        .child(picked ? picked[3] : "Merge"))
      .child(part("pr-merge-method").px(7).rounded_r(6).border_l(1).border_color(t.background + "66")
        .when(enabled && allowed.length > 1, (e) => e.on_click((_e, cx) => { this.menu = !this.menu; cx.notify(); }))
        .child("▾"))
      .when(this.acting, (e) => e.child(div().ml(8).text_size(11).text_color(t.dim).child("Merging…")))
      .when(!picked && Boolean(this.repos.get(d.repo)), (e) => e.child(div().ml(8).text_size(11).text_color(t.dim).child("Cannot read the merge methods: refresh")));
    if (!this.menu || !enabled) return row;
    // The dropdown: one row per allowed method, the picked one checked.
    return v_flex().gap(4).child(row)
      .child(v_flex().w(220).p(4).rounded(6).border_1().border_color(t.border).bg(t.popover)
        .children(allowed.map((m) => h_flex().id("pr-method-" + m[1]).h(26).px(6).gap(6).items_center().rounded(4).cursor_pointer()
          .hover((s) => s.bg(t.hover))
          .on_click((_e, cx) => { this.method.set(d.repo, m); this.menu = false; cx.notify(); })
          .child(div().w(12).flex_none().text_size(12).text_color(t.ansi2).child(m === picked ? "✓" : ""))
          .child(div().flex_1().text_size(12).child(m[2])))));
  }

  // The description as GitHub writes it (Markdown). A long one starts folded.
  description(d, t) {
    const body = d.pr.body?.trim() ?? "", long = body.length > LONG_BODY || body.split("\n").length > 14;
    const text = body
      ? TextView.markdown("pr-body-" + d.number, body).raw_html(false).selectable(true).text_size(12.5).text_color(t.foreground)
      : div().text_size(12).text_color(t.dim).child("No description");
    return v_flex().gap(6).pt(4).border_t(1).border_color(t.border)
      .child(div().pt(6).font_semibold().text_size(12).text_color(t.muted).child("Description"))
      .child(long && !d.full ? div().max_h(220).overflow_hidden().child(text) : text)
      .when(long, (e) => e.child(div().id("pr-body-more").text_size(12).text_color(t.accent).cursor_pointer()
        .on_click((_e, cx) => { d.full = !d.full; cx.notify(); }).child(d.full ? "Show less" : "Show more")));
  }

  ask(method, cx) {
    const d = this.detail;
    if (!d || this.acting) return;
    this.pending = { repo: d.repo, pr: d.pr, method }; this.menu = false;
    cx.notify();
  }

  // Asks before the merge, at the foot of the panel, like Discard.
  confirmBar(t) {
    const { pr, method } = this.pending;
    const button = (id, text, primary, onClick) => div().id(id).h(24).px(10).flex().flex_none().items_center().rounded(6).cursor_pointer().text_size(12)
      .when(primary, (e) => e.bg(t.ansi2).text_color(t.background)).when(!primary, (e) => e.border_1().border_color(t.border))
      .hover((s) => s.opacity(0.88)).on_click((_e, cx) => onClick(cx)).child(text);
    return v_flex().px(10).py(8).gap(6).border_t(1).border_color(t.border).text_size(12)
      .child(div().child("Merge #" + pr.number + " into " + pr.baseRefName + " " + method[4] + "?"))
      .child(div().text_size(11).text_color(t.dim).child("This changes " + pr.baseRefName + " on GitHub. You cannot undo it from here."))
      .child(h_flex().gap(6).justify_end()
        .child(button("pr-cancel", "Cancel", false, (cx) => { this.pending = null; cx.notify(); }))
        .child(button("pr-merge-yes", "Confirm merge", true, (cx) => this.merge(cx))));
  }

  // --match-head-commit: no merge if new commits came in after the detail was read.
  merge(cx) {
    const { repo, pr, method } = this.pending;
    this.pending = null; this.acting = true; this.wb.note = null;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        await gh(["pr", "merge", String(pr.number), method[1], ...(pr.headRefOid ? ["--match-head-commit", pr.headRefOid] : [])], repo, this.wb.on, { timeout: 120000 });
        notify({ title: "Merged #" + pr.number, body: pr.title, level: "success" });
      } catch (e) { this.wb.note = "#" + pr.number + ": " + String(e?.message ?? e); }
      finally {
        this.acting = false;
        const r = this.wb.repos.find(x => x.path === repo);
        if (r) this.load(r, cx);
        if (this.detail?.repo === repo && this.detail.number === pr.number) this.fetch(this.detail, cx);
        // A merge can bring incoming commits: the bands' counts follow.
        this.wb.refresh(cx);
        cx.notify();
      }
    });
  }
}
