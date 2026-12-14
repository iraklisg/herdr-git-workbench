// The PRs view: each repository's pull requests on GitHub, grouped by state, and a short detail view:
// who and where, whether it can merge, the description, and a Merge button with a method dropdown.
// Comments, reviews and files stay on GitHub ("Open on GitHub").
// The data comes from the GitHub CLI (gh). Nothing runs until the tab shows; after that only on a
// click (refresh, load more, a pull request, merge). There is no timer.
import { div, svg } from "gpui-kit";
import { v_flex, h_flex, Scrollbar, TextView } from "gpui-base";
import { exec, notify } from "herdr";

// No prompts, pager, colors or update notes: there is no terminal to show them.
const GH_ENV = ["GH_PROMPT_DISABLED=1", "GH_NO_UPDATE_NOTIFIER=1", "GH_PAGER=cat", "NO_COLOR=1", "CLICOLOR=0"];
const LIST_FIELDS = "number,title,state,isDraft,author,reviewDecision,mergeStateStatus,statusCheckRollup,headRefName,baseRefName,updatedAt,url";
const DETAIL_FIELDS = LIST_FIELDS + ",body,mergeable,additions,deletions,changedFiles,headRefOid";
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
const REVIEW = {
  APPROVED: ["Approved", (t) => t.ansi2],
  CHANGES_REQUESTED: ["Changes requested", (t) => t.ansi1],
  REVIEW_REQUIRED: ["Review required", (t) => t.blocked],
};
// GitHub's merge state, for the list badge and the merge card: [badge, line, color, can merge].
const MERGE_STATE = {
  CLEAN: ["Ready", "Ready to merge", (t) => t.ansi2, true],
  HAS_HOOKS: ["Ready", "Ready to merge", (t) => t.ansi2, true],
  UNSTABLE: ["Checks failing", "Some checks are failing, but it can merge", (t) => t.blocked, true],
  BLOCKED: ["Blocked", "Blocked: it needs an approval or required checks", (t) => t.ansi1, false],
  BEHIND: ["Behind", "The branch is behind its base: update it on GitHub first", (t) => t.blocked, false],
  DIRTY: ["Conflicts", "It has merge conflicts", (t) => t.ansi1, false],
};
// [repo setting, gh flag, menu label, button label, confirm text]. Merge commit first: it is the default.
const METHODS = [
  ["mergeCommitAllowed", "--merge", "Create a merge commit", "Merge pull request", "with a merge commit"],
  ["squashMergeAllowed", "--squash", "Squash and merge", "Squash and merge", "as one squashed commit"],
  ["rebaseMergeAllowed", "--rebase", "Rebase and merge", "Rebase and merge", "by rebasing its commits"],
];
const FAILED = new Set(["FAILURE", "ERROR", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED", "STARTUP_FAILURE"]);
const PASSED = new Set(["SUCCESS", "NEUTRAL", "SKIPPED", "STALE"]);
// A description longer than this starts folded.
const LONG_BODY = 600;

const seconds = (iso) => iso ? Date.parse(iso) / 1000 : 0;
const groupOf = (pr) => pr.state === "MERGED" ? "merged" : pr.state === "CLOSED" ? "closed" : "open";
const stateOf = (pr) => pr.state === "OPEN" && pr.isDraft ? "draft" : groupOf(pr);
const plural = (n, word) => n + " " + word + (n === 1 ? "" : "s");

// gh's errors, said shortly for the three usual causes.
function ghError(r) {
  const text = (r.stderr || r.stdout || "").trim();
  if (r.code === 127) return "The GitHub CLI (gh) is not installed";
  if (/gh auth login|not logged in/i.test(text)) return "gh is not signed in: run gh auth login in a terminal";
  if (/none of the git remotes|no git remotes/i.test(text)) return "No GitHub remote";
  return text.slice(0, 300) || "gh failed";
}
async function gh(args, cwd, on, timeout = 60000) {
  const r = await exec("env", [...GH_ENV, "gh", ...args], { cwd, on, timeout });
  if (r.code !== 0) throw new Error(ghError(r));
  return r.stdout;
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
const checkText = (n) => [n.pass && n.pass + " passed", n.fail && n.fail + " failed", n.pending && n.pending + " pending", n.skip && n.skip + " skipped"].filter(Boolean).join(", ");

export class PullRequests {
  // wb: the panel. ui: the panel's module helpers { ICON, ago, when, withMenu }.
  constructor(wb, ui) { this.wb = wb; this.ui = ui; this.reset(); }

  // A new project: nothing read yet.
  reset() {
    this.repos = new Map();   // repo path -> { prs, error, loading, closedLimit, more, methods, token }
    this.opened = new Set();  // the groups that start folded (Merged, Closed) and were opened
    this.detail = null;       // the pull request shown: { repo, number, pr, data, loading, error, full }
    this.method = new Map();  // repo path -> the merge method picked in the dropdown (a METHODS row)
    this.menu = false;        // the merge method dropdown is open
    this.pending = null;      // a merge waiting for a yes: { repo, pr, method }
    this.acting = false;
  }

  entry(repo) { return this.repos.get(repo.path); }
  loading() { return [...this.repos.values()].some(e => e.loading) || Boolean(this.detail?.loading); }
  // The open pull requests of a repo, for its band; null until read.
  count(repo) { const e = this.entry(repo); return e?.prs ? e.prs.filter(p => p.state === "OPEN").length : null; }

  // Reads the repos not read yet. Called on every panel refresh while the tab shows: a repo is read once.
  ensure(repos, cx) { for (const r of repos) if (!r.error && !this.repos.has(r.path)) this.load(r, cx); }
  // The refresh button: every repo again, and the pull request shown.
  reload(cx) {
    for (const r of this.wb.repos) if (!r.error) this.load(r, cx);
    if (this.detail) this.fetch(this.detail, cx);
  }

  load(repo, cx) {
    const old = this.repos.get(repo.path), token = {};
    const e = { prs: old?.prs ?? null, closedLimit: old?.closedLimit ?? CLOSED_STEP, methods: old?.methods ?? null, more: old?.more ?? false, error: null, loading: true, token };
    this.repos.set(repo.path, e);
    const on = this.wb.on, cwd = repo.path;
    const list = (state, limit) => gh(["pr", "list", "--state", state, "--limit", String(limit), "--json", LIST_FIELDS], cwd, on).then(JSON.parse);
    cx.spawn(async (cx) => {
      try {
        // "closed" includes the merged ones, as on GitHub.
        const [open, closed, methods] = await Promise.all([
          list("open", OPEN_LIMIT), list("closed", e.closedLimit),
          gh(["repo", "view", "--json", REPO_FIELDS], cwd, on).then(JSON.parse),
        ]);
        if (this.repos.get(repo.path)?.token !== token) return;
        e.prs = [...open, ...closed]; e.more = closed.length >= e.closedLimit; e.methods = methods;
      } catch (err) { e.error = String(err?.message ?? err); }
      finally { e.loading = false; cx.notify(); }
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

  // Two lines, like GitHub's list: the title, then the number, the author, the age and, for an open
  // pull request, whether it can merge.
  prRow(repo, pr, t) {
    const { ICON, ago, withMenu } = this.ui, s = STATE[stateOf(pr)];
    const ms = pr.state === "OPEN" && !pr.isDraft ? MERGE_STATE[pr.mergeStateStatus] : null;
    // The pull request of the branch you are on reads in bold.
    const current = !repo.detached && pr.headRefName === repo.branch && pr.state === "OPEN";
    const id = "pr-" + repo.path + ":" + pr.number;
    const menu = [{ label: "Copy Pull Request Number", copy: "#" + pr.number }, { label: "Copy Link", copy: pr.url }, { label: "Copy Branch Name", copy: pr.headRefName }];
    return withMenu(h_flex().id(id), menu).h(PR_ROW).flex_none().pl(8).pr(6).gap(8).items_start().pt(5).rounded(6).cursor_pointer().hover((s) => s.bg(t.hover))
      .tooltip(pr.title + "\n" + pr.headRefName + " → " + pr.baseRefName + (current ? "\nYour current branch" : ""))
      .on_click((_e, cx) => this.open(repo, pr, cx))
      .child(svg(ICON(s.icon)).size(14).mt(2).flex_none().text_color(s.color(t)))
      .child(v_flex().flex_1().min_w(0).gap(2)
        .child(div().truncate().when(current, (e) => e.font_semibold()).child(pr.title))
        .child(h_flex().gap(6).items_center().text_size(11).text_color(t.dim)
          .child(div().flex_none().child("#" + pr.number))
          .child(div().min_w(0).truncate().child(pr.author?.login ?? "ghost"))
          .child(div().flex_none().child(ago(seconds(pr.updatedAt))))
          .child(div().flex_1())
          .when(pr.isDraft && pr.state === "OPEN", (e) => e.child(this.chip("Draft", t.dim, t)))
          .when(Boolean(ms), (e) => e.child(this.chip(ms[0], ms[2](t), t)))));
  }

  chip(text, color, t) {
    return div().flex_none().px(6).rounded(8).bg(color + "26").text_size(10).text_color(color).child(text);
  }

  // The detail view, in place of the list. It shows the list's data at once, then the details.
  open(repo, pr, cx) {
    this.detail = { repo: repo.path, number: pr.number, pr, data: null, loading: true, error: null, full: false };
    this.pending = null; this.menu = false; this.wb.note = null;
    this.fetch(this.detail, cx);
    cx.notify();
  }

  fetch(d, cx) {
    d.loading = true; d.error = null;
    cx.spawn(async (cx) => {
      try {
        const data = JSON.parse(await gh(["pr", "view", String(d.number), "--json", DETAIL_FIELDS], d.repo, this.wb.on));
        if (this.detail === d) { d.data = data; d.pr = { ...d.pr, ...data }; }
      } catch (e) { d.error = String(e?.message ?? e); }
      finally { d.loading = false; cx.notify(); }
    });
  }

  back(cx) { this.detail = null; this.pending = null; this.menu = false; cx.notify(); }

  header(t) {
    const { ICON } = this.ui, wb = this.wb, d = this.detail;
    return wb.headerRow(t)
      .child(div().id("pr-back").w(20).flex_none().cursor_pointer().text_color(t.muted).on_click((_e, cx) => this.back(cx)).child("←"))
      .child(wb.title(div().flex_none()).child("PRs"))
      .child(div().flex_1().min_w(0).truncate().text_right().text_size(12).text_color(t.dim).child("#" + d.number))
      .child(this.refreshButton("pr-reload", t, (cx) => this.fetch(d, cx), d.loading))
      .child(div().id("pr-web").size(20).flex_none().flex().items_center().justify_center().rounded(4).cursor_pointer().tooltip("Open on GitHub")
        .hover((s) => s.bg(t.raised)).on_click((_e, cx) => cx.open_url(d.pr.url))
        .child(svg(ICON("external-link")).size(14).text_color(t.muted)));
  }

  refreshButton(id, t, onClick, spinning) {
    return div().id(id).size(20).flex_none().flex().items_center().justify_center().rounded(4).cursor_pointer().tooltip("Refresh")
      .hover((s) => s.bg(t.raised)).on_click((_e, cx) => { cx.stop_propagation(); onClick(cx); })
      .child(svg(this.ui.ICON("refresh-cw")).size(13).text_color(t.muted).when(spinning, (e) => e.spin(1000)));
  }

  body(t) {
    const { ICON, ago } = this.ui, d = this.detail, p = d.pr, data = d.data, s = STATE[stateOf(p)];
    const small = (text, color) => div().text_size(11).text_color(color ?? t.dim).child(text);
    const branch = (name) => div().flex_none().max_w(140).truncate().px(5).rounded(4).bg(t.raised).text_size(11).text_color(t.muted).child(name);
    const content = v_flex().id("pr-detail").absolute().inset_0().overflow_y_scroll().px(12).py(10).gap(10)
      // The title, like GitHub's: then the state, who, and where it merges.
      .child(div().text_size(15).font_semibold().child(p.title))
      .child(h_flex().gap(6).items_center().flex_wrap()
        .child(h_flex().flex_none().gap(4).items_center().px(7).py(2).rounded(10).bg(s.color(t)).text_size(11).text_color(t.background)
          .child(svg(ICON(s.icon)).size(12).text_color(t.background)).child(s.label))
        .child(div().flex_none().font_semibold().text_size(12).child(p.author?.login ?? "ghost"))
        .child(small("· updated " + ago(seconds(p.updatedAt)))))
      .child(h_flex().id("pr-branches").gap(5).items_center().tooltip(p.headRefName + " → " + p.baseRefName)
        .child(branch(p.baseRefName)).child(small("←")).child(branch(p.headRefName))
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

  // Like GitHub's merge box: what stands in the way, then the button and its method dropdown.
  mergeCard(d, t) {
    const p = d.pr, n = checkSummary(p.statusCheckRollup), review = REVIEW[p.reviewDecision];
    const ms = p.mergeable === "CONFLICTING" ? MERGE_STATE.DIRTY : MERGE_STATE[p.mergeStateStatus];
    const line = (glyph, text, color) => h_flex().gap(8).items_center()
      .child(div().w(12).flex_none().text_size(12).text_color(color).child(glyph))
      .child(div().flex_1().min_w(0).text_size(12).child(text));
    const lines = [];
    if (n.total) lines.push(line(n.fail ? "✗" : n.pending ? "●" : "✓", "Checks: " + checkText(n), n.fail ? t.ansi1 : n.pending ? t.blocked : t.ansi2));
    else lines.push(line("–", "No checks", t.dim));
    if (review) lines.push(line(p.reviewDecision === "APPROVED" ? "✓" : "●", review[0], review[1](t)));
    if (p.isDraft) lines.push(line("●", "Draft: mark it ready on GitHub before you merge", t.dim));
    else if (ms) lines.push(line(ms[3] ? "✓" : "✗", ms[1], ms[2](t)));
    else lines.push(line("●", "GitHub is still checking if it can merge: refresh in a moment", t.dim));
    const can = !p.isDraft && Boolean(ms?.[3]);
    return v_flex().gap(8).p(10).rounded(8).border_1().border_color(can ? t.ansi2 + "80" : t.border)
      .children(lines)
      .child(this.mergeButton(d, can, t));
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
        await gh(["pr", "merge", String(pr.number), method[1], ...(pr.headRefOid ? ["--match-head-commit", pr.headRefOid] : [])], repo, this.wb.on, 120000);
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
