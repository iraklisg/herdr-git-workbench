// Changes for several git repos at once, as a tree per repo, with staging.
// Derived from the "changes" mod shipped with Herdr (Apache-2.0); modified.
// The repo list for a project is kept in Herdr's shared state ("git-workbench.projects"), keyed by the project root.
import { View, div, svg, list as measuredList, PathBuilder } from "gpui-kit";
import { v_flex, h_flex, Scrollbar, v_virtual_list, ScrollHandle, InputState, Input } from "gpui-base";
import { spaces, panes, focused, exec, readTextFile, watchFolder, theme, settings, pickFolder, checking, shared, setShared, props, openOverlay, closeOverlay } from "herdr";
import { PullRequests } from "./prs.js";

const ICON = (name) => "mods/git-workbench/icons/" + name + ".svg";
const ROW = 26, REPO_ROW = 30, LIMIT = 1000, GROUP_INDENT = 8;
// The commit graph: lane width, left padding, and the most lanes the narrow panel shows (more are cut).
const LANE = 12, GRAPH_PAD = 4, MAX_LANES = 6;
// The last terminal folder seen in each space. When a mod pane (this one, or any other)
// has the focus, it has no folder, so the panel keeps showing the project of that terminal.
// Kept at module level on purpose: every copy of the mod shares it.
const lastFolder = new Map();
function location() {
  const space = spaces().find((s) => s.active), f = focused();
  const pane = f?.pane ? panes().find(p => p.pane === f.pane) : null;
  const on = f?.pane === null ? (f.terminal?.includes("/") ? f.terminal.split("/")[0] : null) : space?.machine ?? null;
  if (pane && pane.terminal === null) {
    // Nothing seen yet in this space: its folder.
    return (space && lastFolder.get(space.id)) || { cwd: space?.folder, on };
  }
  const here = { cwd: pane?.cwd || f?.cwd || space?.folder, on };
  if (space && (pane?.cwd || f?.cwd)) lastFolder.set(space.id, here);
  return here;
}
const locationKey = () => JSON.stringify(location());

// Reads write nothing under .git (no index refresh or lock, no fsmonitor cookie):
// the folder watch would see it, and every refresh would start the next one.
const READ = ["--no-optional-locks", "-c", "core.fsmonitor=false", "-c", "diff.autoRefreshIndex=false"];
const countLines = (text) => text ? text.split("\n").length - Number(text.endsWith("\n")) : 0;
const untab = (text) => text.replace(/[^\t]*\t/g, (s) => s.slice(0, -1).padEnd((s.length - 1) - (s.length - 1) % 4 + 4));

// Rows of a unified diff, and of git's combined diff for a conflicted file: "@@@" hunks with
// one marker column per parent. Lines without "-" in their markers get the new line number.
function diffRows(lines) {
  let old = 0, next = 0, width = 1;
  return lines.map((line) => {
    const hunk = /^(@{2,}) (?:-\d+(?:,\d+)? )+\+(\d+)/.exec(line);
    if (hunk) {
      width = hunk[1].length - 1; next = +hunk[2];
      old = width === 1 ? +/^@@ -(\d+)/.exec(line)[1] : 0;
      return { kind: "@", text: line };
    }
    const marks = line.slice(0, width);
    if (marks.length < width || !/^[ +-]+$/.test(marks)) return { kind: "", text: line };
    const text = untab(line.slice(width)) || " ";
    if (marks.includes("-")) return { kind: "-", number: width === 1 ? old++ : undefined, text };
    const kind = marks.includes("+") ? "+" : " ";
    // A context line of a plain diff keeps its old number too, for the left side of the split view.
    return { kind, number: next++, old: width === 1 && kind === " " ? old++ : undefined, text };
  });
}

// Rows of the side-by-side view: { kind: "@" or "", text } across both sides, or { left, right }.
// A run of removed lines pairs up with the added lines after it, row by row; the shorter side gets
// empty rows. Context lines show on both sides, with their old and new numbers.
function splitRows(rows) {
  const out = [];
  for (let i = 0; i < rows.length;) {
    const row = rows[i];
    if (row.kind === " ") { out.push({ left: { kind: " ", number: row.old, text: row.text }, right: row }); i++; continue; }
    if (row.kind !== "-" && row.kind !== "+") { out.push(row); i++; continue; }
    const del = [], add = [];
    while (rows[i]?.kind === "-") del.push(rows[i++]);
    while (rows[i]?.kind === "+") add.push(rows[i++]);
    for (let j = 0; j < Math.max(del.length, add.length); j++) out.push({ left: del[j] ?? null, right: add[j] ?? null });
  }
  return out;
}

// Paths
function normalize(path) {
  const out = [];
  for (const part of path.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") out.pop(); else out.push(part);
  }
  return "/" + out.join("/");
}
function relative(from, to) {
  const a = from.split("/").filter(Boolean), b = to.split("/").filter(Boolean);
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  return [...a.slice(i).map(() => ".."), ...b.slice(i)].join("/");
}
const inside = (path, root) => path === root || path.startsWith(root.endsWith("/") ? root : root + "/");
const basename = (path) => path.split("/").filter(Boolean).pop() ?? path;

// Storage: { "<machine:>/abs/root": ["relative/repo", "../other"] }.
// Herdr's shared state, not localStorage: localStorage is per mod copy, and Herdr runs several copies.
const STORE = "git-workbench.projects";
function loadProjects() {
  const value = shared(STORE);
  return value && typeof value === "object" ? value : {};
}
function saveProjects(projects) { setShared(STORE, { ...projects }); }
const projectKey = (root, on) => (on ? on + ":" : "") + root;

// "add\tdel\tpath\0", or for a rename or copy "add\tdel\t\0old\0new\0". Keyed by the new path.
function parseNumstat(text, into) {
  const parts = text.split("\0");
  for (let i = 0; i < parts.length; i++) {
    const [a, d, ...rest] = parts[i].split("\t");
    if (!rest.length) continue;
    let path = rest.join("\t");
    if (path === "") { path = parts[i + 2]; i += 2; }
    if (path) into[path] = { add: Number(a) || 0, del: Number(d) || 0, binary: a === "-" };
  }
}

// History. git log fields are split by \x1f, records by \x1e.
// %aN and %aE: the author after .mailmap, so a mailmap can join a person's old names and emails.
const LOG_FORMAT = "--format=%H%x1f%h%x1f%P%x1f%aN%x1f%aE%x1f%at%x1f%D%x1f%s%x1e", COMMITS = 50;

// Your GitHub account on a machine: { login, emails }. The emails are the ones on your commits: both noreply forms (<id>+<login>@ and the older
// <login>@users.noreply.github.com) and the profile's public email. GitHub writes the noreply one on
// commits made on the web, merges included. One `gh api user` per machine; without gh or a sign-in, no login and no emails.
// A failed read is tried again after a minute, not on every refresh.
const githubAccounts = new Map();
function githubAccount(on) {
  const key = on ?? "", hit = githubAccounts.get(key);
  if (hit && (hit.ok || Date.now() - hit.at < 60000)) return hit.account;
  const entry = { at: Date.now(), ok: false, account: null };
  entry.account = exec("env", ["GH_PROMPT_DISABLED=1", "GH_NO_UPDATE_NOTIFIER=1", "gh", "api", "user", "--jq", '[.login, (.id | tostring), (.email // "")] | @tsv'], { on, timeout: 15000 })
    .then((r) => {
      const [login, id, email] = r.code === 0 ? r.stdout.trim().split("\t") : [];
      if (!login) return { login: null, emails: [] };
      entry.ok = true;
      return { login, emails: [id + "+" + login + "@users.noreply.github.com", login + "@users.noreply.github.com", email].filter(Boolean).map(e => e.toLowerCase()) };
    }, () => ({ login: null, emails: [] }));
  githubAccounts.set(key, entry);
  return entry.account;
}
function parseLog(text) {
  return text.split("\x1e").map(s => s.replace(/^\n/, "")).filter(Boolean).map((rec) => {
    const [sha, short, parents, author, email, at, refs, ...subject] = rec.split("\x1f");
    const all = refs ? refs.split(", ") : [];
    // Remote HEAD pointers (origin/HEAD) and a detached "HEAD" say nothing new; the rest show as badges.
    const names = all.filter(r => r && !/(^|\/)HEAD$/.test(r));
    const head = all.some(r => r === "HEAD" || r.startsWith("HEAD -> "));
    return { sha, short, parents: parents ? parents.split(" ") : [], author, email, at: Number(at), refs: names, head, subject: subject.join("\x1f") };
  });
}

// An author's initials, for the History avatar: "Iraklis Georgas" is IG, one word such as "iraklisg" is IR.
function initials(name) {
  const words = name.replace(/\[bot\]$/, "").split(/[\s._-]+/).filter(w => /^\p{L}/u.test(w));
  if (!words.length) return "?";
  return (words.length > 1 ? [...words[0]][0] + [...words[words.length - 1]][0] : [...words[0]].slice(0, 2).join("")).toUpperCase();
}
// The same author has the same color on every row and in every repo (see authorColor).
function hashOf(text) {
  let h = 0;
  for (const ch of text.toLowerCase()) h = (h * 31 + ch.codePointAt(0)) >>> 0;
  return h;
}
// Author colors: the strong colors of Herdr's space avatars (space-tree's STRONG: cyan, yellow, blue, magenta,
// green, red), made for white letters, the same on light and dark themes.
const AUTHOR_COLORS = ["#1b8a7e", "#c8653a", "#3f74d9", "#7461e0", "#2f8f55", "#c24f84"];
// The commit graph, as in the Git Graph extension for VS Code. Each lane holds the sha that it waits for (its
// next commit down), and a freed lane is used again. For each commit: its lane, the lanes at the top of its row,
// the lanes at the bottom, and the lanes that its dot connects to (its parents). Lanes that wait for this commit
// end at its dot.
function layoutGraph(commits) {
  const lanes = [];
  const free = () => { const i = lanes.indexOf(null); return i < 0 ? lanes.length : i; };
  return commits.map((c) => {
    const top = lanes.slice();
    let col = lanes.indexOf(c.sha);
    if (col < 0) col = free();
    for (let i = 0; i < lanes.length; i++) if (lanes[i] === c.sha) lanes[i] = null;
    lanes[col] = c.parents[0] ?? null;
    const joins = c.parents.length ? [col] : [];
    for (const p of c.parents.slice(1)) {
      let lane = lanes.indexOf(p);
      if (lane < 0) { lane = free(); lanes[lane] = p; }
      joins.push(lane);
    }
    while (lanes.length && lanes[lanes.length - 1] === null) lanes.pop();
    return { col, top, bottom: lanes.slice(), joins };
  });
}
// "M\0path\0", or "R100\0old\0new\0" for a rename or copy.
function parseNameStatus(text) {
  const parts = text.split("\0"), out = [];
  for (let i = 0; i < parts.length; i++) {
    const x = parts[i][0];
    if (!x) continue;
    if (x === "R" || x === "C") { out.push({ mark: x, old: parts[i + 1], path: parts[i + 2] }); i += 2; }
    else { out.push({ mark: x === "A" || x === "D" ? x : "M", path: parts[i + 1] }); i += 1; }
  }
  return out;
}
function ago(at) {
  const s = Math.max(0, Date.now() / 1000 - at);
  for (const [n, unit] of [[31536000, "y"], [2592000, "mo"], [604800, "w"], [86400, "d"], [3600, "h"], [60, "m"]]) if (s >= n) return Math.floor(s / n) + unit;
  return "now";
}
function when(at) {
  const d = new Date(at * 1000), two = (n) => String(n).padStart(2, "0");
  return d.getFullYear() + "-" + two(d.getMonth() + 1) + "-" + two(d.getDate()) + " " + two(d.getHours()) + ":" + two(d.getMinutes());
}
const isCommit = (sel) => Boolean(sel?.group.startsWith("commit:"));

// A file's paths for an action: a rename moves both its old and its new path.
const withOld = (files) => files.flatMap(f => f.old ? [f.old, f.path] : [f.path]);
// A branch without an upstream can be published: it needs a commit, a name, and a remote (origin first, like VS Code's default).
const canPublish = (repo) => repo.hasHead && !repo.detached && repo.remotes.length > 0;
const publishRemote = (repo) => repo.remotes.includes("origin") ? "origin" : repo.remotes[0];

function buildTree(files) {
  const root = { dirs: new Map(), files: [] };
  for (const f of files) {
    const parts = f.path.split("/");
    let node = root;
    for (const part of parts.slice(0, -1)) {
      if (!node.dirs.has(part)) node.dirs.set(part, { dirs: new Map(), files: [] });
      node = node.dirs.get(part);
    }
    node.files.push(f);
  }
  return root;
}
function filesUnder(node, out = []) {
  out.push(...node.files);
  for (const child of node.dirs.values()) filesUnder(child, out);
  return out;
}

// A right-click menu: a popup at the pointer that shows this mod with props { role: "menu", items }.
// Each item is { label, copy } or { label, url }: a click puts copy on the clipboard, or opens url in the browser.
// Each row has its icon: Lucide copy, external-link for a url, or the item's icon. Herdr closes it on Esc or a click beside it.
const MENU_ROW = 30;
function withMenu(el, items) {
  if (!items.length) return el;
  return el.on_mouse_down("right", (_e, cx) => {
    cx.stop_propagation();
    openOverlay({ mod: "git-workbench", kind: "popup", width: 200, height: items.length * MENU_ROW + 10, props: { role: "menu", items } });
  });
}
function menuView() {
  const t = theme(), { items = [], overlay } = props() ?? {};
  return v_flex().id("copy-menu").w_full().min_h(0).p(5).bg(t.popover).text_size(12.8).text_color(t.foreground)
    .children(items.map((it, i) => h_flex().id("mi-" + i).h(MENU_ROW).px(8).gap(9).rounded(7).items_center().cursor_pointer()
      .hover((s) => s.bg(t.hover))
      .on_click((_e, cx) => { if (it.url) cx.open_url(it.url); else cx.write_to_clipboard(it.copy); closeOverlay(overlay); })
      .child(svg(ICON(it.icon ?? (it.url ? "external-link" : "copy"))).size(14).flex_none().text_color(t.muted))
      .child(div().flex_1().min_w(0).truncate().child(it.label))));
}

// Switch branch, like VS Code's "Checkout to…": a popup from a repo band's branch, with props
// { role: "branches", repo, on, name }. Type to filter, ↑/↓ and Enter to pick, Esc to close.
// It runs git switch itself, then bumps SWITCHED so the panel refreshes at once (remote machines have no folder watch).
const SWITCHED = "git-workbench.switched", PICK_ROW = 28;
// Line wrap and the side-by-side view in the diff, on or off for every copy of the mod.
const WRAP = "git-workbench.diffWrap", SPLIT = "git-workbench.diffSplit";
const REF_FORMAT = "--format=%(HEAD)%1f%(refname)%1f%(refname:short)%1f%(objectname:short)";
class BranchPicker {
  constructor(cx) {
    const { repo, on, name } = props() ?? {};
    this.repo = repo; this.on = on ?? null; this.name = name ?? basename(repo ?? "");
    this.refs = null; this.error = null; this.working = null; this.creating = false; this.at = 0;
    this.input = InputState.new({ placeholder: "Select a branch to switch to" });
    this.input.on("change", (_e, cx) => {
      if (!this.creating) this.at = this.input.value().trim() && this.pickable().length > 1 ? 1 : 0;
      this.error = null; cx.notify();
    });
    this.input.on("submit", (_e, cx) => this.creating ? this.create(cx) : this.choose(this.pickable()[this.at], cx));
    this.handle = cx.focus_handle(); this.scroll = ScrollHandle.new();
    this.input.focus();
    cx.timer.after(600, () => this.input.focus());
    cx.spawn(async (cx) => {
      try {
        // Newest commit first, as VS Code sorts them by default. A remote's HEAD pointer is not a branch.
        const r = await exec("git", [...READ, "for-each-ref", "--sort=-committerdate", REF_FORMAT, "refs/heads", "refs/remotes"], { cwd: this.repo, on: this.on });
        if (r.code !== 0) throw new Error(r.stderr.trim() || "git for-each-ref failed");
        this.refs = r.stdout.split("\n").filter(Boolean).map((line) => {
          const [head, ref, short, sha] = line.split("\x1f");
          return { kind: ref.startsWith("refs/heads/") ? "local" : "remote", ref, name: short, sha, current: head === "*" };
        }).filter(r => !(r.kind === "remote" && r.ref.endsWith("/HEAD")));
      } catch (e) { this.refs = []; this.error = String(e?.message ?? e); }
      cx.notify();
    });
  }

  // "Create new branch…" first, then the branches, then the remote branches, with their headings.
  rows() {
    const f = this.input.value().trim().toLowerCase(), match = (r) => !f || r.name.toLowerCase().includes(f);
    const local = (this.refs ?? []).filter(r => r.kind === "local" && match(r)), remote = (this.refs ?? []).filter(r => r.kind === "remote" && match(r));
    return [
      { kind: "create" },
      ...(local.length ? [{ kind: "head", label: "Branches" }, ...local] : []),
      ...(remote.length ? [{ kind: "head", label: "Remote branches" }, ...remote] : []),
    ];
  }
  pickable() { return this.rows().filter(r => r.kind !== "head"); }

  close() { closeOverlay(props().overlay); }

  // A remote branch gets a local branch of the same name that tracks it, as in VS Code.
  // When that local branch exists already, the switch goes to it.
  choose(r, cx) {
    if (!r || this.working) return;
    if (r.kind === "create") { this.creating = true; this.error = null; this.input.focus(); cx.notify(); return; }
    const local = r.kind === "remote" ? this.refs.find(l => l.kind === "local" && l.name === r.name.slice(r.name.indexOf("/") + 1)) : r;
    if (local?.current) return this.close();
    this.run(local ? ["switch", local.name] : ["switch", "--track", r.name], "Switching to " + (local ?? r).name + "…", cx);
  }

  create(cx) {
    const name = this.input.value().trim();
    if (!name || this.working) return;
    if (name.startsWith("-")) { this.error = "A branch name cannot start with \"-\""; cx.notify(); return; }
    this.run(["switch", "-c", name], "Creating " + name + "…", cx);
  }

  run(args, label, cx) {
    this.working = label; this.error = null; cx.notify();
    cx.spawn(async (cx) => {
      try {
        const r = await exec("git", args, { cwd: this.repo, on: this.on });
        if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim());
        setShared(SWITCHED, Date.now());
        return this.close();
      } catch (e) { this.error = String(e?.message ?? e); }
      this.working = null; cx.notify();
    });
  }

  render(_cx) {
    const t = theme(), rows = this.rows(), pickable = rows.filter(r => r.kind !== "head");
    const sel = pickable[Math.min(this.at, pickable.length - 1)], typed = this.input.value().trim();
    const row = (r, i) => r.kind === "head"
      ? div().h(24).flex_none().px(8).pt(6).text_size(10.5).text_color(t.dim).child(r.label)
      : h_flex().id("br-" + i).h(PICK_ROW).flex_none().px(8).gap(8).items_center().rounded(6).cursor_pointer()
        .when(r === sel, (e) => e.bg(t.hover)).hover((s) => s.bg(t.hover))
        .on_click((_e, cx) => this.choose(r, cx))
        .child(svg(ICON(r.kind === "create" ? "plus" : "git-branch")).size(13).flex_none().text_color(t.muted))
        .child(div().flex_1().min_w(0).truncate().when(Boolean(r.current), (e) => e.font_semibold())
          .child(r.kind === "create" ? (typed ? "Create new branch \"" + typed + "\"…" : "Create new branch…") : r.name))
        .child(div().flex_none().text_size(11).text_color(t.dim).child(r.current ? "current" : r.sha ?? ""));
    return v_flex().id("branch-picker").track_focus(this.handle).size_full().min_h(0).p(8).gap(6).bg(t.popover).text_size(12.8).text_color(t.foreground)
      .on_key_down((e, cx) => {
        const n = pickable.length;
        if (e.key === "escape") return this.close();
        if (this.creating || !n) return;
        if (e.key === "down") this.at = (Math.min(this.at, n - 1) + 1) % n;
        else if (e.key === "up") this.at = (Math.min(this.at, n - 1) + n - 1) % n;
        else return;
        cx.stop_propagation();
        this.scroll.scroll_to_item(rows.indexOf(pickable[this.at]));
        cx.notify();
      })
      .child(h_flex().h(22).flex_none().px(4).gap(6).items_center()
        .when(this.creating, (e) => e.child(div().id("br-back").w(16).flex_none().cursor_pointer().text_color(t.muted)
          .on_click((_e, cx) => { this.creating = false; this.error = null; this.input.focus(); cx.notify(); }).child("←")))
        .child(div().flex_1().min_w(0).truncate().font_semibold().child(this.creating ? "New branch name" : "Switch branch"))
        .child(div().flex_none().max_w(120).truncate().text_size(11).text_color(t.dim).child(this.name)))
      .child(h_flex().h(32).flex_none().px(8).items_center().rounded(7).border_1().border_color(t.accent).bg(t.background)
        .child(Input.new(this.input).flex_1().h_full().text_size(12.8).text_color(t.foreground)))
      .when(Boolean(this.error), (e) => e.child(div().px(4).text_size(11).text_color(t.ansi1).child(this.error)))
      .when(Boolean(this.working), (e) => e.child(div().px(4).text_size(11).text_color(t.dim).child(this.working)))
      .when(this.creating && !this.working, (e) => e.child(div().px(4).text_size(11).text_color(t.dim).child("Enter creates the branch from HEAD and switches to it")))
      .when(!this.creating, (e) => e.child(v_flex().id("br-list").flex_1().min_h(0).overflow_y_scroll().track_scroll(this.scroll)
        .children(rows.map(row))
        .when(this.refs === null, (e) => e.child(div().px(8).py(6).text_size(11).text_color(t.dim).child("Loading branches…")))));
  }

  release() { this.input.release(); this.scroll.release(); }
}

export default class GitWorkbench extends View {
  init(_props, cx) {
    if (props()?.role === "menu") { this.menu = true; return; }
    if (props()?.role === "branches") { this.picker = new BranchPicker(cx); return; }
    // The diff in a dialog over the window: the lines the panel had loaded, with the same view buttons.
    if (props()?.role === "diff") { this.popover = props(); this.setLines(this.popover.lines ?? []); return; }
    this.switched = shared(SWITCHED);
    this.repos = []; this.rows = []; this.split = []; this.diffWidth = 0;
    this.collapsed = new Set();
    this.open = null; this.selected = null; this.editing = false;
    // History: which commits show their files, those files (by repo and sha), and how many commits per repo.
    this.view = "changes"; this.expanded = new Set(); this.commitFiles = new Map(); this.limits = new Map();
    this.prs = new PullRequests(this, { ICON, ago, when, withMenu, githubAccount });
    this.listScroll = { changes: ScrollHandle.new(), history: ScrollHandle.new(), prs: ScrollHandle.new() };
    if (checking()) return;
    this.refresh(cx);
    cx.timer.every(10000, (cx) => this.refresh(cx));
  }

  // Which project the focused folder belongs to: the longest saved root that contains it, else its own repo.
  async resolve(cwd, on) {
    const projects = loadProjects();
    let best = null;
    for (const key of Object.keys(projects)) {
      const prefix = on ? on + ":" : "";
      if (on ? !key.startsWith(prefix) : !key.startsWith("/")) continue;
      const root = key.slice(prefix.length);
      if (inside(cwd, root) && (!best || root.length > best.length)) best = root;
    }
    if (best) return { root: best, extra: projects[projectKey(best, on)] ?? [] };
    const top = await exec("git", ["rev-parse", "--show-toplevel"], { cwd, on });
    if (top.code !== 0) return null;
    return { root: top.stdout.trim(), extra: [] };
  }

  // Folder watches work on this computer only; remote projects rely on the 10-second timer.
  // After a failed watch (Herdr allows 64), the set is tried again a minute later.
  watch(paths, cx) {
    const signature = (this.on ?? "") + "\n" + paths.join("\n"), current = this.watching;
    if (!this.on && current?.signature === signature && (!current.failedAt || Date.now() - current.failedAt < 60000)) return;
    this.stopWatching();
    if (this.on) return;
    const token = { signature, handles: [], failedAt: 0 };
    this.watching = token;
    for (const path of paths) cx.spawn(async (cx) => {
      try {
        while (this.watching === token) {
          const w = watchFolder(path); token.handles.push(w);
          await w;
          token.handles = token.handles.filter(h => h !== w);
          if (this.watching === token) this.refresh(cx);
        }
      } catch { token.failedAt = Date.now(); /* the 10-second timer still refreshes */ }
    });
  }

  stopWatching() {
    for (const w of this.watching?.handles ?? []) w.cancel?.();
    this.watching = null;
  }

  refresh(cx) {
    if (this.busy) return;
    if (this.loading) { this.again = true; return; }
    const { cwd, on } = location();
    this.locKey = locationKey();
    if (!cwd) { this.stopWatching(); this.repos = []; this.root = null; this.error = null; cx.notify(); return; }
    this.loading = true; this.again = false;
    cx.spawn(async (cx) => {
      const asked = this.locKey;
      try {
        const project = await this.resolve(cwd, on);
        if (asked !== locationKey()) return;
        if (!project) { this.stopWatching(); this.root = null; this.repos = []; this.error = "Not a git repository: " + (cwd || "no folder"); this.setOpen(null); return; }
        if (project.root !== this.root || on !== this.on) {
          this.collapsed = new Set(); this.setOpen(null); this.selected = null; this.editing = false; this.note = null; this.pending = null;
          this.expanded = new Set(); this.commitFiles = new Map(); this.limits = new Map();
          this.prs.reset();
        }
        this.root = project.root; this.on = on;
        const rels = ["", ...project.extra.filter(r => r !== "")];
        const paths = rels.map(rel => rel ? normalize(this.root + "/" + rel) : this.root);
        const repos = await Promise.all(paths.map((path, i) => this.readRepo(path, rels[i], paths)));
        if (asked !== locationKey()) return;
        if (this.view === "history") await Promise.all(repos.map(async (r) => {
          if (!r.error && r.hasHead) r.history = await this.readHistory(r).catch((e) => ({ commits: [], error: String(e?.message ?? e) }));
        }));
        if (asked !== locationKey()) return;
        this.repos = repos; this.error = null;
        if (this.view === "prs") this.prs.ensure(repos, cx);
        this.watch(paths.filter(p => !paths.some(o => o !== p && inside(p, o))), cx);
        // After a stage or unstage, the open file follows to its other group; when it is gone, the list shows again.
        const find = (sel) => this.repos.find(r => r.path === sel.repo)?.[sel.group].some(f => f.path === sel.path);
        // A commit's files do not change: an open commit diff stays as it is.
        if (this.open && !isCommit(this.open) && !find(this.open)) {
          const other = { ...this.open, group: this.open.group === "staged" ? "changes" : "staged" };
          if (find(other)) { this.open = other; this.selected = other; } else this.setOpen(null);
        }
        if (this.open && !isCommit(this.open)) {
          try { await this.load(this.open, asked); }
          catch { if (asked === locationKey()) this.setLines(["Cannot preview this diff (too large or unreadable)"]); }
        }
      } catch (e) { if (asked === locationKey()) this.error = String(e?.message ?? e); }
      finally {
        this.loading = false; cx.notify();
        if (this.again || asked !== locationKey()) this.refresh(cx);
      }
    });
  }

  async readRepo(path, rel, all) {
    const on = this.on;
    // The name is the repo's folder; the hint is where it is, each parent folder by its first letter
    // (p/w for packages/web), ".." kept. The project root has no hint.
    const name = basename(path), hint = rel.split("/").slice(0, -1).map(p => p === ".." ? p : [...p][0]).join("/");
    const repo = { path, rel, name, hint, branch: "", staged: [], changes: [], error: null, hasHead: true, limited: false, ahead: null, behind: null, upstream: null, remotes: [] };
    try {
      const git = (args) => exec("git", [...READ, ...args], { cwd: path, on });
      const [status, head, branch, cached, worktree, sync, upstream, remotes] = await Promise.all([
        git(["status", "--porcelain=v1", "-z", "--untracked-files=all"]),
        git(["rev-parse", "--verify", "-q", "HEAD"]),
        git(["branch", "--show-current"]),
        git(["diff", "--cached", "--numstat", "-z"]),
        git(["diff", "--numstat", "-z"]),
        // Commits behind and ahead of the upstream branch, as of the last fetch. Fails without an upstream.
        git(["rev-list", "--left-right", "--count", "@{upstream}...HEAD"]),
        git(["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"]),
        git(["remote"]),
      ]);
      if (status.code !== 0) throw new Error(status.stderr.trim() || "git status failed");
      repo.hasHead = head.code === 0;
      repo.branch = branch.stdout.trim() || "detached"; repo.detached = !branch.stdout.trim();
      if (sync.code === 0) { const [behind, ahead] = sync.stdout.trim().split(/\s+/).map(Number); repo.behind = behind; repo.ahead = ahead; }
      if (upstream.code === 0) repo.upstream = upstream.stdout.trim();
      if (remotes.code === 0) repo.remotes = remotes.stdout.split("\n").filter(Boolean);
      const stagedStats = {}, worktreeStats = {};
      if (cached.code === 0) parseNumstat(cached.stdout, stagedStats);
      if (worktree.code === 0) parseNumstat(worktree.stdout, worktreeStats);
      // Other selected repos inside this one show as untracked folders here: they have their own section.
      const nested = all.filter(p => p !== path && inside(p, path)).map(p => relative(path, p));
      // Renames and copies (git's own detection, as VS Code shows them) are "XY new\0old\0": the old path follows.
      const parts = status.stdout.split("\0").filter(Boolean), entries = [];
      for (let i = 0; i < parts.length; i++) {
        const entry = parts[i], xy = entry.slice(0, 2), old = /[RC]/.test(xy) ? parts[++i] : undefined;
        entries.push({ xy, file: entry.slice(3), old });
      }
      repo.limited = entries.length > LIMIT;
      for (const { xy, file, old } of entries.slice(0, LIMIT)) {
        const clean = file.replace(/\/$/, "");
        if (nested.some(n => clean === n || clean.startsWith(n + "/"))) continue;
        // An untracked folder here is a nested repo that is not in the list (git does not look inside it).
        if (xy === "??") { repo.changes.push({ path: clean, mark: "U", untracked: true, nestedRepo: file.endsWith("/"), add: 0, del: 0 }); continue; }
        if (xy === "!!") continue;
        if (xy.includes("U") || xy === "AA" || xy === "DD") { repo.changes.push({ path: file, mark: "!", conflict: true, add: 0, del: 0 }); continue; }
        const [x, y] = xy, mark = (c) => c === "A" || c === "D" || c === "R" || c === "C" ? c : "M";
        // The old path goes with the side that renamed: the index (x), or an intent-to-add rename (y).
        if (x !== " ") repo.staged.push({ path: file, mark: mark(x), ...(/[RC]/.test(x) ? { old } : {}), ...(stagedStats[file] ?? { add: 0, del: 0 }) });
        if (y !== " ") repo.changes.push({ path: file, mark: mark(y), ...(/[RC]/.test(y) ? { old } : {}), ...(worktreeStats[file] ?? { add: 0, del: 0 }) });
      }
    } catch (e) { repo.error = String(e?.message ?? e); }
    return repo;
  }

  // The last commits of all branches, remote branches and tags, newest first (like Git Graph's date order),
  // with the graph lanes. Stashes are not part of it. me is who you are, to find your commits: the repo's and the
// global user.email, your GitHub account's emails, and user.name for when there is no email at all.
  async readHistory(repo) {
    const limit = this.limits.get(repo.path) ?? COMMITS;
    const config = (...args) => exec("git", [...READ, "config", ...args], { cwd: repo.path, on: this.on }).then(r => r.code === 0 ? r.stdout.trim() : "", () => "");
    const [log, email, global, github, name] = await Promise.all([
      exec("git", [...READ, "log", LOG_FORMAT, "--date-order", "-n", String(limit + 1), "--branches", "--remotes", "--tags", "HEAD", "--"], { cwd: repo.path, on: this.on }),
      config("user.email"), config("--global", "user.email"), githubAccount(this.on), config("user.name")]);
    if (log.code !== 0) throw new Error(log.stderr.trim() || "git log failed");
    const all = parseLog(log.stdout), commits = all.slice(0, limit), graph = layoutGraph(commits);
    const lanes = Math.max(1, ...graph.map(g => Math.max(g.top.length, g.bottom.length, g.col + 1)));
    return { commits, graph, width: GRAPH_PAD * 2 + LANE * Math.min(lanes, MAX_LANES), more: all.length > limit, me: { emails: new Set([email, global, ...github.emails].filter(Boolean).map(e => e.toLowerCase())), name } };
  }

  // A commit's files open on a click: its changes against its first parent (the empty tree for a first commit).
  toggleCommit(repo, commit, cx) {
    const key = "c:" + repo.path + ":" + commit.sha, id = repo.path + "\0" + commit.sha;
    if (this.expanded.has(key)) { this.expanded.delete(key); cx.notify(); return; }
    this.expanded.add(key);
    if (!this.commitFiles.has(id)) {
      this.commitFiles.set(id, { loading: true, files: [] });
      cx.spawn(async (cx) => {
        try {
          const git = (args) => exec("git", [...READ, ...args], { cwd: repo.path, on: this.on });
          const base = commit.parents[0] ?? (await git(["hash-object", "-t", "tree", "/dev/null"])).stdout.trim();
          const [names, stats] = await Promise.all([
            git(["diff", "-M", "--name-status", "-z", base, commit.sha]),
            git(["diff", "-M", "--numstat", "-z", base, commit.sha]),
          ]);
          if (names.code !== 0) throw new Error(names.stderr.trim());
          const counts = {};
          if (stats.code === 0) parseNumstat(stats.stdout, counts);
          const all = parseNameStatus(names.stdout);
          this.commitFiles.set(id, { base, limited: all.length > LIMIT, files: all.slice(0, LIMIT).map(f => ({ ...f, ...(counts[f.path] ?? { add: 0, del: 0 }) })) });
        } catch (e) { this.commitFiles.set(id, { error: String(e?.message ?? e), files: [] }); }
        cx.notify();
      });
    }
    cx.notify();
  }

  commitEntry(sel) { return this.commitFiles.get(sel.repo + "\0" + sel.group.slice("commit:".length)); }
  filesOf(sel) { return isCommit(sel) ? this.commitEntry(sel)?.files ?? [] : this.repos.find(r => r.path === sel.repo)?.[sel.group] ?? []; }

  async load(sel, context) {
    const repo = this.repos.find(r => r.path === sel.repo), file = this.filesOf(sel).find(f => f.path === sel.path);
    if (!file || !repo) return;
    let lines;
    if (file.nestedRepo) lines = ["Nested git repository · add it with the repositories button to see its changes"];
    else if (file.untracked) {
      const text = await readTextFile(repo.path + "/" + file.path, { on: this.on }).catch(() => null);
      if (text === null) lines = ["Cannot preview this file (binary, too large, or unreadable)"];
      else if (text.includes("\0")) lines = ["Binary file · no text diff"];
      else {
        const count = countLines(text);
        lines = ["@@ -0,0 +1," + count + " @@", ...text.slice(0, 400000).replace(/\n$/, "").split("\n").slice(0, 1500).map(l => "+" + l)];
      }
    } else {
      // A rename shows as one diff of its changed lines: both paths, with rename detection on.
      const range = isCommit(sel) ? [this.commitEntry(sel).base, sel.group.slice("commit:".length)] : sel.group === "staged" ? ["--cached"] : [];
      const args = ["--literal-pathspecs", ...READ, "diff", ...range, ...(file.old ? ["-M"] : []), "--no-ext-diff", "--no-textconv", "--no-color", "--", ...(file.old ? [file.old] : []), file.path];
      const r = await exec("git", args, { cwd: repo.path, on: this.on });
      if (r.code !== 0) throw new Error(r.stderr);
      const all = r.stdout.replace(/\n$/, "").split("\n"), first = all.findIndex((l) => l.startsWith("@@"));
      lines = first < 0 ? [file.binary ? "Binary file changed" : file.old ? (file.mark === "C" ? "Copied from " : "Renamed from ") + file.old + " · no content changes" : "No text diff available"] : all.slice(first);
    }
    if (context === locationKey() && this.isOpen(sel)) this.setLines(lines.slice(0, 1500).map(line => line.length > 4000 ? line.slice(0, 4000) + "… (line truncated)" : line));
  }

  isSame(a, b) { return Boolean(a && b && a.repo === b.repo && a.group === b.group && a.path === b.path); }
  isOpen(sel) { return this.isSame(this.open, sel); }

  setOpen(sel) { this.open = sel; this.setLines([]); }

  setLines(lines) {
    this.lines = lines; this.rows = diffRows(lines);
    // A conflicted file's combined diff ("@@@", one marker column per parent) has no old and new side.
    this.split = this.rows.some((row) => row.kind === "@" && row.text.startsWith("@@@")) ? null : splitRows(this.rows);
    this.diffWidth = Math.max(300, ...this.rows.map(row => (row.text.length + 1) * 7 + 50));
  }

  pick(sel, cx) {
    this.setOpen(sel); this.selected = sel; this.note = null; this.pending = null;
    const context = this.locKey;
    cx.spawn(async (cx) => {
      try { await this.load(sel, context); }
      catch (e) { if (context === locationKey() && this.isOpen(sel)) this.note = "Cannot preview this diff (too large or unreadable): " + e; }
      cx.notify();
    });
    cx.notify();
  }

  // Back to the list, at the same scroll position, with the file still selected.
  back(cx) { this.setOpen(null); this.pending = null; cx.notify(); }

  setView(view, cx) {
    if (this.view === view) return;
    this.view = view; this.hovered = null; this.pending = null; this.prs.pending = null; this.prs.menu = false;
    if (view === "prs") this.prs.shown();
    this.refresh(cx); cx.notify();
  }

  toggle(key, cx) { if (this.collapsed.has(key)) this.collapsed.delete(key); else this.collapsed.add(key); cx.notify(); }

  // Runs git commands that change a repo, one action at a time.
  act(repo, steps, cx) {
    if (this.busy) return;
    this.busy = true; this.note = null;
    cx.spawn(async (cx) => {
      try {
        for (const args of steps) {
          if (!args) continue;
          const r = await exec("git", ["--literal-pathspecs", ...args], { cwd: repo.path, on: this.on });
          if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim());
        }
      } catch (e) { this.note = repo.name + ": " + String(e?.message ?? e); }
      finally { this.busy = false; this.refresh(cx); cx.notify(); }
    });
    cx.notify();
  }

  // Like VS Code's sync: always pull (the counts can be old, and git pull fetches), then push to the
  // upstream branch when ahead, by name, so a branch that tracks another name (feature -> origin/main)
  // pushes too. A branch without an upstream is published: pushed to origin (or the only remote) and
  // set to track it. Git's own settings apply (merge, rebase or ff-only on pull). A failed pull stops
  // before the push. No prompts: there is no terminal to answer them.
  sync(repo, cx) {
    if (this.busy) return;
    this.busy = true; this.syncing = repo.path; this.note = null;
    cx.notify();
    cx.spawn(async (cx) => {
      const git = async (args) => {
        const r = await exec("env", ["GIT_TERMINAL_PROMPT=0", "GIT_SSH_COMMAND=ssh -o BatchMode=yes", "git", ...args], { cwd: repo.path, on: this.on, timeout: 120000 });
        if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim());
        return r.stdout.trim();
      };
      try {
        if (!repo.upstream) await git(["push", "-u", publishRemote(repo), "HEAD"]);
        else {
          const head = await git(["symbolic-ref", "-q", "HEAD"]);
          const [remote, ref] = (await git(["for-each-ref", "--format=%(upstream:remotename)%00%(upstream:remoteref)", head])).split("\0");
          await git(["pull"]);
          if (Number(await git(["rev-list", "--count", "@{upstream}..HEAD"])) > 0) await git(["push", remote, head + ":" + ref]);
        }
      } catch (e) { this.note = repo.name + ": " + String(e?.message ?? e); }
      finally { this.busy = false; this.syncing = null; this.refresh(cx); cx.notify(); }
    });
  }

  stage(repo, files, cx) {
    if (files.length) this.act(repo, [["add", "-A", "--", ...withOld(files)]], cx);
  }

  // Discard asks first: it cannot be undone. Conflicts and nested repos are left out.
  askDiscard(repo, files, label, cx) {
    files = files.filter(f => !f.conflict && !f.nestedRepo && !f.old);
    if (files.length) this.pending = { repo, files, label };
    cx.notify();
  }

  // Tracked files go back to their staged (or committed) state; untracked files are deleted.
  discard(cx) {
    const { repo, files } = this.pending ?? {};
    this.pending = null;
    if (!files?.length) return cx.notify();
    const tracked = files.filter(f => !f.untracked).map(f => f.path), untracked = files.filter(f => f.untracked).map(f => f.path);
    this.act(repo, [tracked.length ? ["restore", "--worktree", "--", ...tracked] : null, untracked.length ? ["clean", "-f", "-q", "--", ...untracked] : null], cx);
  }

  unstage(repo, files, cx) {
    if (!files.length) return;
    const paths = withOld(files);
    this.act(repo, [repo.hasHead ? ["restore", "--staged", "--", ...paths] : ["rm", "--cached", "-f", "-q", "-r", "--", ...paths]], cx);
  }

  pickBranch(repo) {
    openOverlay({ mod: "git-workbench", kind: "popup", width: 320, height: 360, props: { role: "branches", repo: repo.path, on: this.on, name: repo.name } });
  }

  // Repo list editing
  editRepos(cx) {
    this.editing = !this.editing;
    cx.notify();
  }

  async toplevel(path) {
    const r = await exec("git", ["rev-parse", "--show-toplevel"], { cwd: path, on: this.on }).catch(() => null);
    return r?.code === 0 ? r.stdout.trim() : null;
  }

  addRepos(paths) {
    const projects = loadProjects(), key = projectKey(this.root, this.on);
    const list = new Set(projects[key] ?? []);
    let added = 0;
    for (const p of paths) {
      if (!p || p === this.root) continue;
      const rel = relative(this.root, p);
      if (!list.has(rel)) { list.add(rel); added++; }
    }
    projects[key] = [...list].sort();
    saveProjects(projects);
    return added;
  }

  removeRepo(rel, cx) {
    const projects = loadProjects(), key = projectKey(this.root, this.on);
    const list = (projects[key] ?? []).filter(r => r !== rel);
    if (list.length) projects[key] = list; else delete projects[key];
    saveProjects(projects);
    this.refresh(cx); cx.notify();
  }

  addFolder(cx) {
    cx.spawn(async (cx) => {
      const folder = await pickFolder({ prompt: "Choose a git repository" });
      if (!folder) return;
      const top = await this.toplevel(folder);
      if (!top) this.note = folder + " is not in a git repository";
      else { const added = this.addRepos([top]); this.note = added ? null : basename(top) + " is already in the list"; }
      this.refresh(cx); cx.notify();
    });
  }

  // Rendering
  iconButton(id, icon, t, onClick) {
    return div().id(id).size(20).flex_none().flex().items_center().justify_center().rounded(4).cursor_pointer()
      .hover((s) => s.bg(t.raised))
      .on_click((_e, cx) => { cx.stop_propagation(); onClick(cx); })
      .child(svg(ICON(icon)).size(14).text_color(t.muted));
  }

  hoverable(el, id) {
    return el.on_hover((hovered, cx) => {
      if (hovered) this.hovered = id; else if (this.hovered === id) this.hovered = null;
      cx.notify();
    });
  }

  actions(repo, group, files, id, label, t) {
    if (this.hovered !== id || this.busy || group.startsWith("commit:")) return [];
    if (group === "staged") return [this.iconButton(id + "-unstage", "minus", t, (cx) => this.unstage(repo, files, cx))];
    return [
      ...(files.some(f => !f.conflict && !f.nestedRepo && !f.old) ? [this.iconButton(id + "-discard", "undo-2", t, (cx) => this.askDiscard(repo, files, label, cx))] : []),
      this.iconButton(id + "-stage", "plus", t, (cx) => this.stage(repo, files.filter(f => !f.conflict), cx)),
    ];
  }

  markColor(mark, t) {
    return mark === "A" || mark === "U" || mark === "R" || mark === "C" ? t.ansi2 : mark === "D" || mark === "!" ? t.ansi1 : t.blocked;
  }

  // A row inside a group, indented under its repo.
  // In History, rail is { lanes, width }: the graph lanes that run through the rows of an open commit.
  groupLine(id, depth, t, rail) {
    const row = h_flex().id(id).h(ROW).flex_none().pr(6).items_center().rounded(6).cursor_pointer().hover((s) => s.bg(t.hover));
    if (!rail) return row.child(div().h(ROW).w(GROUP_INDENT + depth * 14).flex_none());
    return row.child(this.graphCell(rail.width, rail.lanes.map((sha, i) => sha && this.lane(i, i, 0, ROW, t)), null))
      .child(div().h(ROW).w((depth - 1) * 14).flex_none());
  }

  // Each lane has its own color, in turn from the terminal palette, as in Git Graph.
  laneColor(i, t) {
    const colors = [t.accent, t.ansi2, t.ansi5, t.ansi3, t.ansi6, t.ansi1, t.ansi4];
    return colors[i % colors.length];
  }

  // One line of the graph, from lane a at y1 down to lane b at y2. A line between two lanes is an S curve.
  lane(a, b, y1, y2, t, color) {
    const x = (i) => GRAPH_PAD + LANE / 2 + i * LANE, mid = (y1 + y2) / 2;
    const path = a === b ? PathBuilder.stroke(2).move_to(x(a), y1).line_to(x(b), y2)
      : PathBuilder.stroke(2).move_to(x(a), y1).cubic_bezier_to(x(b), y2, x(a), mid, x(b), mid);
    return globalThis.window.paint_path(path.build(), color ?? this.laneColor(a, t)).absolute().top(0).left(0).size_full();
  }

  // The graph part of a row. Lanes past MAX_LANES are cut.
  graphCell(width, lines, dot) {
    return div().relative().h(ROW).w(width).flex_none().overflow_hidden().children(lines.filter(Boolean)).when(Boolean(dot), (e) => e.child(dot));
  }

  // A commit's graph cell: the lanes that pass, the lanes that end at its dot (curves to it), and lines from
  // its dot to its parents' lanes. HEAD has a hollow dot.
  commitCell(c, g, width, t) {
    const mid = ROW / 2, lines = [];
    g.top.forEach((sha, i) => {
      if (!sha) return;
      lines.push(sha === c.sha ? this.lane(i, g.col, 0, mid, t) : this.lane(i, i, 0, ROW, t));
    });
    for (const j of g.joins) lines.push(this.lane(g.col, j, mid, ROW, t, this.laneColor(j, t)));
    const color = this.laneColor(g.col, t), x = GRAPH_PAD + LANE / 2 + g.col * LANE;
    return this.graphCell(width, lines, div().absolute().left(x - 4).top(mid - 4).size(8).rounded_full().border_2().border_color(color).bg(c.head ? t.background : color));
  }

  treeRows(repo, group, node, prefix, depth, out, t, rail) {
    const dirs = [...node.dirs.entries()].sort((a, b) => a[0].localeCompare(b[0]));
    for (let [name, child] of dirs) {
      // Compact folders: a folder holding only one folder shows as a/b/c.
      while (child.files.length === 0 && child.dirs.size === 1) {
        const [nextName, next] = [...child.dirs.entries()][0];
        name += "/" + nextName; child = next;
      }
      const path = prefix ? prefix + "/" + name : name, key = "d:" + repo.path + ":" + group + ":" + path, open = !this.collapsed.has(key);
      const id = "row-" + key, files = filesUnder(child);
      out.push({ h: ROW, el: this.hoverable(this.groupLine(id, depth, t, rail).gap(6).on_click((_e, cx) => this.toggle(key, cx))
        .child(svg(ICON(open ? "chevron-down" : "chevron-right")).size(12).flex_none().text_color(t.dim))
        .child(svg(ICON("folder")).size(13).flex_none().text_color(t.muted))
        .child(div().flex_1().min_w(0).truncate().text_color(t.muted).child(name))
        .children(this.actions(repo, group, files, id, path + "/", t)), id) });
      if (open) this.treeRows(repo, group, child, path, depth + 1, out, t, rail);
    }
    for (const f of [...node.files].sort((a, b) => a.path.localeCompare(b.path))) {
      const sel = { repo: repo.path, group, path: f.path }, id = "row-f:" + repo.path + ":" + group + ":" + f.path;
      // Paths are relative to the repository root, as git and VS Code's multi-root "Copy Relative Path" give them.
      const menu = [{ label: "Copy Name", copy: basename(f.path) }, { label: "Copy Relative Path", copy: f.path }];
      out.push({ h: ROW, el: this.hoverable(withMenu(this.groupLine(id, depth, t, rail), menu).gap(6).when(this.isSame(this.selected, sel), (e) => e.bg(t.selected)).on_click((_e, cx) => this.pick(sel, cx))
        .child(div().w(12).flex_none())
        .child(div().id("name-" + id).flex_1().min_w(0).truncate().when(f.mark === "D", (e) => e.text_color(t.dim)).child(basename(f.path) + (f.nestedRepo ? "/" : ""))
          .when(Boolean(f.old), (e) => e.tooltip((f.mark === "C" ? "Copied from " : "Renamed from ") + f.old)))
        .children(this.actions(repo, group, [f], id, basename(f.path), t))
        .when(f.add > 0, (e) => e.child(div().text_size(11).text_color(t.ansi2).child("+" + f.add)))
        .when(f.del > 0, (e) => e.child(div().text_size(11).text_color(t.ansi1).child("−" + f.del)))
        .child(div().w(12).flex_none().text_size(11).text_color(this.markColor(f.mark, t)).child(f.mark)), id) });
    }
  }

  groupRows(repo, group, title, files, out, t) {
    if (!files.length) return;
    const key = "g:" + repo.path + ":" + group, open = !this.collapsed.has(key), id = "row-" + key;
    out.push({ h: ROW, el: this.hoverable(this.groupLine(id, 0, t).gap(6).on_click((_e, cx) => this.toggle(key, cx))
      .child(div().flex_1().min_w(0).truncate().text_color(t.foreground).child(title))
      .children(this.actions(repo, group, files, id, title.toLowerCase() + " files in " + repo.name, t))
      .child(div().px(5).rounded(8).bg(t.raised).text_size(10).text_color(t.muted).child(String(files.length))), id) });
    if (open) this.treeRows(repo, group, buildTree(files), "", 1, out, t);
  }

  repoRows(repo, out, t) {
    const key = "r:" + repo.path, open = !this.collapsed.has(key), count = repo.staged.length + repo.changes.length;
    // A gap, then the repo as a band, so each repo reads as its own section.
    if (out.length) out.push({ h: 6, el: div().h(6).flex_none() });
    // A detached HEAD has no branch name to copy.
    const menu = repo.branch && !repo.detached ? [{ label: "Copy Branch Name", copy: repo.branch }] : [];
    out.push({ h: REPO_ROW, el: withMenu(h_flex().id("row-" + key), menu).h(REPO_ROW).flex_none().px(6).gap(6).items_center().rounded(6).bg(t.raised).cursor_pointer()
      .hover((s) => s.bg(t.hover)).on_click((_e, cx) => this.toggle(key, cx))
      .child(svg(ICON("book-marked")).size(14).flex_none().text_color(t.muted))
      // When space is short, the hint gives way first, then the name; the branch keeps up to 140px.
      .child(div().min_w(0).truncate().font_semibold().child(repo.name))
      .child(div().id("hint-" + key).flex_1().min_w(0).truncate().text_size(11).text_color(t.dim).child(repo.hint)
        .when(Boolean(repo.hint), (e) => e.tooltip(repo.rel)))
      // Like VS Code's branch in the status bar: a click opens the branch switcher.
      .child(h_flex().id("branch-" + key).flex_none().h(20).px(4).gap(4).items_center().rounded(4)
        .when(!repo.error, (e) => e.cursor_pointer().hover((s) => s.bg(t.background)).tooltip("Switch branch")
          .on_click((_e, cx) => { cx.stop_propagation(); this.pickBranch(repo); }))
        .child(svg(ICON("git-branch")).size(12).flex_none().text_color(t.dim))
        .child(div().max_w(140).truncate().text_size(11).text_color(t.dim).child(repo.branch)))
      // In the PRs tab, the button reads the repo's pull requests again: a pull or push is not about them.
      .when(this.view === "prs" && !repo.error, (e) => e.child(this.prs.repoButton(repo, key, t)))
      .when(this.view !== "prs" && (Boolean(repo.upstream) || canPublish(repo)), (e) => e.child(this.syncButton(repo, key, t)))
      .child(div().px(5).rounded(8).bg(t.background).text_size(10).text_color(t.muted).child(String((this.view === "prs" ? this.prs.count(repo) : count) ?? "…"))) });
    if (!open) return;
    if (repo.error) { out.push({ h: ROW, el: div().px(12).h(ROW).flex_none().truncate().text_size(11).text_color(t.ansi1).child(repo.error) }); return; }
    if (this.view === "history") { this.historyRows(repo, out, t); return; }
    if (this.view === "prs") { this.prs.rows(repo, out, t); return; }
    if (!count) out.push({ h: ROW, el: div().pl(GROUP_INDENT).h(ROW).flex_none().flex().items_center().text_size(12).text_color(t.dim).child("No changes") });
    this.groupRows(repo, "staged", "Staged", repo.staged, out, t);
    this.groupRows(repo, "changes", "Unstaged", repo.changes, out, t);
    if (repo.limited) out.push({ h: ROW, el: div().px(12).h(ROW).flex_none().text_size(11).text_color(t.dim).child("Showing the first 1,000 changed files") });
  }

  historyRows(repo, out, t) {
    const h = repo.history;
    const line = (text, color) => out.push({ h: ROW, el: div().pl(GROUP_INDENT).h(ROW).flex_none().flex().items_center().truncate().text_size(11).text_color(color ?? t.dim).child(text) });
    if (!repo.hasHead) return line("No commits yet");
    if (!h) return line("Loading commits…");
    if (h.error) return line(h.error, t.ansi1);
    h.commits.forEach((c, i) => this.commitRows(repo, c, h.graph[i], h.width, out, t, h.me));
    // The lanes that go on past the last loaded commit run through this row.
    const rest = h.graph[h.graph.length - 1]?.bottom ?? [];
    if (h.more) out.push({ h: ROW, el: h_flex().id("more-" + repo.path).h(ROW).flex_none().items_center().rounded(6).cursor_pointer().hover((s) => s.bg(t.hover))
      .child(this.graphCell(h.width, rest.map((sha, i) => sha && this.lane(i, i, 0, ROW / 2, t)), null))
      .child(div().text_size(12).text_color(t.dim).child("Load more commits"))
      .on_click((_e, cx) => { this.limits.set(repo.path, (this.limits.get(repo.path) ?? COMMITS) + COMMITS); this.refresh(cx); }) });
  }

  // An author's color, keyed by the email (the name is spelled in more ways), from AUTHOR_COLORS.
  // Each author keeps one color for the session. A new author takes the color of its hash, or else a color that
  // no author has yet, so the first six authors all differ.
  authorColor(c) {
    const key = (c.email || c.author).toLowerCase(), picks = (this.authorPicks ??= new Map());
    if (!picks.has(key)) {
      const used = new Set(picks.values()), n = AUTHOR_COLORS.length, first = hashOf(key) % n;
      let i = first;
      while (used.has(i) && (i = (i + 1) % n) !== first);
      picks.set(key, i);
    }
    return AUTHOR_COLORS[picks.get(key)];
  }

  // A 16px circle with the author's initials, as a small stand-in for an avatar: the author's color, with the
  // initials in white. A bot is grey, with Lucide's bot.
  avatar(c, t) {
    const bot = /\[bot\]$/.test(c.author) || /\[bot\]@/.test(c.email);
    const circle = div().size(16).flex_none().flex().items_center().justify_center().rounded_full();
    if (bot) return circle.bg(t.raised).child(svg(ICON("bot")).size(11).text_color(t.muted));
    return circle.bg(this.authorColor(c)).text_size(8.5).font_bold().text_color("#ffffff")
      .child(initials(c.author));
  }

  // Your commits (one of your emails, or your name when there is none) have a semibold subject. Merges read dimmer:
  // they bring in work, they are not work.
  commitRows(repo, c, g, width, out, t, me) {
    const key = "c:" + repo.path + ":" + c.sha, open = this.expanded.has(key);
    const merge = c.parents.length > 1, mine = Boolean(me) && (me.emails.size ? me.emails.has(c.email.toLowerCase()) : Boolean(me.name) && c.author === me.name);
    // "HEAD -> main" is the branch you are on; "tag: v1" a tag. As in Git Graph, the names come before the subject.
    const refs = c.refs.map(r => ({ head: r.startsWith("HEAD -> "), name: r.replace(/^HEAD -> /, "").replace(/^tag: /, "") }));
    const badge = (r) => div().flex_none().max_w(110).truncate().px(5).rounded(8).text_size(10)
      .when(r.head, (e) => e.bg(t.accent).text_color(t.accent_foreground)).when(!r.head, (e) => e.bg(t.raised).text_color(t.muted)).child(r.name);
    out.push({ h: ROW, el: withMenu(h_flex().id("row-" + key), [{ label: "Copy Commit SHA", copy: c.short }]).h(ROW).flex_none().pr(6).gap(6).items_center().rounded(6).cursor_pointer().hover((s) => s.bg(t.hover))
      .tooltip(c.short + " · " + c.author + (c.email ? " <" + c.email + ">" : "") + " · " + when(c.at) + (merge ? " · merge" : "") + "\n" + c.subject + (c.refs.length ? "\n" + c.refs.join(", ") : ""))
      .on_click((_e, cx) => this.toggleCommit(repo, c, cx))
      .child(this.commitCell(c, g, width, t))
      .children(refs.slice(0, 2).map(badge))
      .when(refs.length > 2, (e) => e.child(div().flex_none().text_size(10).text_color(t.dim).child("+" + (refs.length - 2))))
      .child(div().flex_1().min_w(0).truncate().when(mine, (e) => e.font_semibold()).when(merge, (e) => e.text_color(t.dim + "99")).child(c.subject))
      .child(this.avatar(c, t))
      .child(div().flex_none().text_size(11).text_color(t.dim).child(ago(c.at))) });
    if (!open) return;
    const entry = this.commitFiles.get(repo.path + "\0" + c.sha), rail = { lanes: g.bottom, width };
    const line = (text, color2) => out.push({ h: ROW, el: this.groupLine("info-" + key, 1, t, rail).cursor_default().text_size(11).text_color(color2 ?? t.dim).child(text) });
    if (!entry || entry.loading) return line("Loading files…");
    if (entry.error) return line(entry.error, t.ansi1);
    if (!entry.files.length) return line("No file changes");
    this.treeRows(repo, "commit:" + c.sha, buildTree(entry.files), "", 1, out, t, rail);
    if (entry.limited) line("Showing the first 1,000 files");
  }

  // Like VS Code's status bar: with an upstream, a sync icon and the commits to pull and to push, in the
  // same style as the Spaces sidebar (only counts above zero, outgoing first). A click syncs, and the icon
  // turns while it works. Without an upstream, a cloud icon publishes the branch.
  syncButton(repo, key, t) {
    const syncing = this.syncing === repo.path, can = !this.busy, publish = !repo.upstream;
    const commits = (n) => n + (n === 1 ? " commit" : " commits"), upstream = repo.upstream;
    const tip = publish ? (syncing ? "Publishing " + repo.branch + " to " + publishRemote(repo) + "…" : "Publish " + repo.branch + " to " + publishRemote(repo))
      : syncing ? "Synchronizing with " + upstream + "…"
      : repo.behind > 0 && repo.ahead > 0 ? "Pull " + commits(repo.behind) + " and push " + commits(repo.ahead) + " with " + upstream
      : repo.behind > 0 ? "Pull " + commits(repo.behind) + " from " + upstream
      : repo.ahead > 0 ? "Push " + commits(repo.ahead) + " to " + upstream
      : "Synchronize with " + upstream;
    return h_flex().id("sync-" + key).flex_none().h(20).px(4).gap(4).items_center().rounded(4).tooltip(tip)
      .when(can, (e) => e.cursor_pointer().hover((s) => s.bg(t.background)))
      .on_click((_e, cx) => { cx.stop_propagation(); if (can) this.sync(repo, cx); })
      .child(svg(ICON(publish && !syncing ? "cloud-upload" : "refresh-cw")).size(12).flex_none().text_color(t.dim).when(syncing, (e) => e.spin(1000)))
      .when(repo.ahead > 0, (e) => e.child(div().text_size(11).text_color(t.ansi2).child("↑" + repo.ahead)))
      .when(repo.behind > 0, (e) => e.child(div().text_size(11).text_color(t.ansi1).child("↓" + repo.behind)));
  }

  editorRows(out, t) {
    const projects = loadProjects(), extra = projects[projectKey(this.root, this.on)] ?? [];
    const button = (id, label, onClick) => div().id(id).h(26).px(10).flex().flex_none().items_center().rounded(6).border_1().border_color(t.border).cursor_pointer().text_size(12)
      .hover((s) => s.bg(t.hover)).on_click((_e, cx) => onClick(cx)).child(label);
    out.push({ h: ROW, el: div().px(8).h(ROW).flex_none().flex().items_center().text_size(12).text_color(t.muted).child("Repositories in " + basename(this.root)) });
    out.push({ h: ROW, el: h_flex().h(ROW).flex_none().px(8).gap(6).items_center()
      .child(div().flex_1().min_w(0).truncate().child(basename(this.root))).child(div().text_size(11).text_color(t.dim).child("project root")) });
    for (const rel of extra) out.push({ h: ROW, el: h_flex().id("repo-" + rel).h(ROW).flex_none().px(8).gap(6).items_center().rounded(6).hover((s) => s.bg(t.hover))
      .child(div().flex_1().min_w(0).truncate().child(rel))
      .child(this.iconButton("remove-" + rel, "x", t, (cx) => this.removeRepo(rel, cx))) });
    out.push({ h: 38, el: h_flex().h(38).flex_none().px(8).gap(6).items_center()
      .when(!this.on, (e) => e.child(button("add-folder", "Add folder…", (cx) => this.addFolder(cx))))
      .child(button("done", "Done", (cx) => this.editRepos(cx))) });
  }

  // Asks before a discard, at the foot of the list card.
  discardBar(t) {
    const { files, label } = this.pending, n = files.length, untracked = files.filter(f => f.untracked).length;
    const button = (id, text, danger, onClick) => div().id(id).h(24).px(10).flex().flex_none().items_center().rounded(6).cursor_pointer().text_size(12)
      .when(danger, (e) => e.bg(t.ansi1).text_color(t.background)).when(!danger, (e) => e.border_1().border_color(t.border))
      .hover((s) => s.opacity(0.88)).on_click((_e, cx) => onClick(cx)).child(text);
    return v_flex().px(10).py(8).gap(6).border_t(1).border_color(t.border).text_size(12)
      .child(div().child("Discard changes in " + label + (n > 1 ? " (" + n + " files)" : "") + "?"))
      .child(div().text_size(11).text_color(t.dim).child((untracked ? (untracked === n ? "The files are untracked and will be deleted. " : untracked + " untracked files will be deleted. ") : "") + "This cannot be undone."))
      .child(h_flex().gap(6).justify_end()
        .child(button("discard-cancel", "Cancel", false, (cx) => { this.pending = null; cx.notify(); }))
        .child(button("discard-yes", "Discard", true, (cx) => this.discard(cx))));
  }

  // The header of the diff view, like the Files view: back, the title, the file's path,
  // then which part it is (staged or not), its line counts, and the actions for this file.
  diffHeader(t) {
    const repo = this.repos.find(r => r.path === this.open.repo), file = this.filesOf(this.open).find(f => f.path === this.open.path);
    const commit = isCommit(this.open) ? this.open.group.slice("commit:".length) : null;
    const path = [repo?.rel || repo?.name, this.open.path].filter(Boolean).join("/");
    // git reports no line counts for an untracked file: count the added lines of its preview.
    const add = file?.untracked ? this.rows.filter(r => r.kind === "+").length : file?.add ?? 0;
    const staged = this.open.group === "staged";
    return this.headerRow(t)
      .child(div().id("diff-back").w(20).flex_none().cursor_pointer().text_color(t.muted).on_click((_e, cx) => this.back(cx)).child("←"))
      .child(this.title(div().flex_none()).child(commit ? "History" : "Changes"))
      .child(div().id("diff-path").flex_1().min_w(0).truncate().text_right().text_size(12).text_color(t.dim).tooltip(file?.old ? path + "\n" + (file.mark === "C" ? "Copied from " : "Renamed from ") + file.old : path).child(path))
      .child(div().flex_none().px(5).py(1).rounded(4).border_1().border_color(t.border).text_size(10).text_color(t.muted).child(commit ? commit.slice(0, 7) : staged ? "Staged" : "Unstaged"))
      .when(add > 0, (e) => e.child(div().flex_none().text_size(11).text_color(t.ansi2).child("+" + add)))
      .when(file?.del > 0, (e) => e.child(div().flex_none().text_size(11).text_color(t.ansi1).child("−" + file.del)))
      .when(Boolean(repo && file) && !commit && !this.busy, (e) => e
        .when(staged, (e) => e.child(this.iconButton("diff-unstage", "minus", t, (cx) => this.unstage(repo, [file], cx))))
        .when(!staged && !file.conflict && !file.nestedRepo && !file.old, (e) => e.child(this.iconButton("diff-discard", "undo-2", t, (cx) => this.askDiscard(repo, [file], basename(file.path), cx))))
        .when(!staged && !file.conflict, (e) => e.child(this.iconButton("diff-stage", "plus", t, (cx) => this.stage(repo, [file], cx)))))
      .children(this.viewButtons(t))
      .child(this.iconButton("diff-popover", "maximize-2", t, () => this.openPopover({ title: commit ? "History" : "Changes", path, badge: commit ? commit.slice(0, 7) : staged ? "Staged" : "Unstaged", add, del: file?.del ?? 0 }))
        .tooltip("Open in a popover"));
  }

  // Side by side (not for a combined diff) and wrap, on or off for every copy of the mod.
  viewButtons(t) {
    return [
      ...(this.split ? [this.iconButton("diff-split", "columns-2", t, (cx) => { setShared(SPLIT, !this.splitOn()); cx.notify(); })
        .tooltip(this.splitOn() ? "Inline view" : "Side by side view").when(this.splitOn(), (e) => e.bg(t.selected))] : []),
      this.iconButton("diff-wrap", "text-wrap", t, (cx) => { setShared(WRAP, !this.wrap()); cx.notify(); })
        .tooltip(this.wrap() ? "Do not wrap lines" : "Wrap lines").when(this.wrap(), (e) => e.bg(t.selected)),
    ];
  }

  // A dialog at 90% of the window with this diff as it is now. It does not follow later changes. Esc closes it.
  openPopover(info) {
    openOverlay({ mod: "git-workbench", kind: "dialog", width: 0.9, height: 0.9, props: { role: "diff", lines: this.lines, ...info } });
  }

  popoverView(t) {
    const { title, path, badge, add, del } = this.popover;
    return v_flex().id("git-workbench-diff").size_full().min_h(0).overflow_hidden().text_color(t.foreground).text_size(13)
      .child(this.headerRow(t)
        .child(this.title(div().flex_none()).child(title))
        .child(div().id("diff-path").flex_1().min_w(0).truncate().text_right().text_size(12).text_color(t.dim).tooltip(path).child(path))
        .child(div().flex_none().px(5).py(1).rounded(4).border_1().border_color(t.border).text_size(10).text_color(t.muted).child(badge))
        .when(add > 0, (e) => e.child(div().flex_none().text_size(11).text_color(t.ansi2).child("+" + add)))
        .when(del > 0, (e) => e.child(div().flex_none().text_size(11).text_color(t.ansi1).child("−" + del)))
        .children(this.viewButtons(t))
        .child(this.iconButton("diff-close", "x", t, () => closeOverlay(this.popover.overlay)).tooltip("Close")))
      .child(this.diffBody(t));
  }

  // The diff lines, inline or side by side, wrapped or not.
  diffBody(t) {
    // Side by side: each side is half the panel. Without wrap, long lines are cut at the edge of their side.
    const split = this.splitOn() && Boolean(this.split), rows = split ? this.split : this.rows;
    const id = split ? "changes-diff-split" : "changes-diff", width = split ? 0 : this.diffWidth;
    const draw = (row, wrap) => split ? this.splitRow(row, t, wrap) : this.diffRow(row, t, wrap);
    return div().flex_1().min_h(0).relative().font_family(settings().font_family ?? "JetBrains Mono").text_size(11)
      // With wrap, rows have different heights: GPUI's list measures each one, and there is no horizontal scroll.
      .when(this.wrap(), (e) => e
        .child(measuredList(id + "-wrap", rows.length, (i) => String(i), (i) => draw(rows[i], true)).size_full())
        .child(Scrollbar.vertical(id + "-wrap").absolute().inset_0()))
      .when(!this.wrap(), (e) => e
        .child(div().id(id + "-x").size_full().overflow_x_scrollbar()
          .child(div().w_full().min_w(width).h_full().child(v_virtual_list(id, rows.length, 20, (i) => String(i),
            (range) => rows.slice(range.start, range.end).map((row) => draw(row, false))).size_full())))
        .child(Scrollbar.vertical(id).viewport_from_layout().absolute().inset_0()));
  }

  wrap() { return shared(WRAP) === true; }
  splitOn() { return shared(SPLIT) === true; }

  // A bare panel (the layout block's props.bare) has no border, corners or background of its own,
  // so the layout's surface shows through, like the shipped Files and Changes panels.
  bare() { return props()?.bare === true; }

  // The header row of the list and of the diff: 32 pt without a line beneath it when bare.
  headerRow(t) {
    const bare = this.bare();
    return h_flex().h(bare ? 32 : 42).flex_none().px(14).gap(8).items_center()
      .when(bare, (e) => e.text_size(12.5))
      .when(!bare, (e) => e.border_b(1).border_color(t.border));
  }

  title(el) { return this.bare() ? el.font_medium() : el.font_semibold(); }

  // Without wrap a row is one 20 pt line. With wrap it grows by 20 pt lines, as many as its text needs.
  diffRow(row, t, wrap) {
    if (row.kind === "@") return this.fit(div().w_full().px(12).flex_none().bg(t.raised).text_color(t.dim), wrap).child(row.text);
    return this.diffLine(row, t, wrap).w_full().flex_none();
  }

  fit(e, wrap) { return wrap ? e.min_h(20).py(2).line_height("16px").whitespace_normal() : e.h(20).truncate(); }

  // One line of the diff: its number and its text, on the fill of its kind.
  diffLine({ kind, number, text }, t, wrap) {
    return h_flex().gap(10).when(wrap, (e) => e.items_start()).when(!wrap, (e) => e.h(20))
      .when(kind === "+", (e) => e.bg(t.ansi2 + "18")).when(kind === "-", (e) => e.bg(t.ansi1 + "18"))
      .child(this.fit(div().w(30).flex_none().text_right().text_color(t.dim), wrap).child(number === undefined ? "" : String(number)))
      .child(this.fit(div().flex_1().min_w(0), wrap).when(wrap, (e) => e.pr(8)).child(text));
  }

  // A row of the side-by-side view: the old line on the left, the new line on the right, split by a 1 pt line.
  // With wrap both sides take the height of the taller one.
  splitRow(row, t, wrap) {
    if (!("left" in row)) return this.diffRow(row, t, wrap);
    const side = (line) => line ? this.diffLine(line, t, wrap).flex_1().min_w(0) : div().flex_1().min_w(0);
    return h_flex().w_full().flex_none().when(wrap, (e) => e.items_stretch()).when(!wrap, (e) => e.h(20))
      .child(side(row.left))
      .child(side(row.right).border_l(1).border_color(t.border));
  }

  render(cx) {
    if (this.menu) return menuView();
    if (this.picker) return this.picker.render(cx);
    if (this.popover) return this.popoverView(theme());
    // A branch switch in the popup: refresh now, not at the next timer tick.
    const switched = shared(SWITCHED);
    if (switched !== this.switched) { this.switched = switched; if (!checking()) this.refresh(cx); }
    if (!checking() && locationKey() !== this.locKey) this.refresh(cx);
    const t = theme();
    const foot = (e) => e
      .when(Boolean(this.pending), (e) => e.child(this.discardBar(t)))
      .when(Boolean(this.prs.pending), (e) => e.child(this.prs.confirmBar(t)))
      // The note stays until the next action or until the user closes it.
      .when(Boolean(this.note), (e) => e.child(h_flex().items_start().gap(6).pl(10).pr(4).py(4).border_t(1).border_color(t.border)
        .child(div().flex_1().min_w(0).py(2).text_size(11).text_color(t.ansi1).child(this.note))
        .child(this.iconButton("close-note", "x", t, (cx) => { this.note = null; cx.notify(); }))));
    const card = v_flex().id("git-workbench").size_full().min_h(0).overflow_hidden().text_color(t.foreground).text_size(13)
      .when(!this.bare(), (e) => e.rounded(10).bg(t.background).border_1().border_color(t.border));
    // A pull request click shows its detail in place of the list; back returns to the list.
    if (this.view === "prs" && this.prs.detail) return foot(card.child(this.prs.header(t)).child(this.prs.body(t)));
    // A file click shows its diff in place of the list, like the Files view; back returns to the list.
    if (this.open) return foot(card.child(this.diffHeader(t)).child(this.diffBody(t)));
    const files = this.repos.flatMap(r => [...r.staged, ...r.changes]);
    const add = files.reduce((n, f) => n + (f.add || 0), 0), del = files.reduce((n, f) => n + (f.del || 0), 0);
    const out = [];
    if (this.editing && this.root) this.editorRows(out, t);
    else for (const repo of this.repos) this.repoRows(repo, out, t);
    const empty = this.error || (this.loading ? "Loading changes…" : this.root ? null : "No folder");
    // The scroll handle keeps the list's position while a diff is shown.
    // Pills, like Herdr's own "Files | Changes" switch: the selected tab has a fill, the others are dim.
    const tab = (id, label, view) => this.title(div().id(id).flex_none()).h(24).px(8).flex().items_center().rounded(6).cursor_pointer()
      .when(this.view === view, (e) => e.bg(t.selected).text_color(t.foreground))
      .when(this.view !== view, (e) => e.text_color(t.dim).hover((s) => s.bg(t.hover).text_color(t.foreground)))
      .on_click((_e, cx) => this.setView(view, cx)).child(label);
    const listId = this.view + "-list";
    const list = v_flex().id(listId).absolute().inset_0().overflow_y_scroll().track_scroll(this.listScroll[this.view]).p(6).children(out.map(r => r.el))
      .when(!out.length || (!this.editing && Boolean(empty)), (e) => e.child(div().p(8).text_color(t.dim).child(empty || "No repositories")));
    return foot(card
      .child(this.headerRow(t)
        // Two views of the same repos: their changes, and their commits.
        .child(h_flex().flex_none().ml(-8).gap(2).items_center()
          .child(tab("view-changes", "Changes", "changes")).child(tab("view-history", "History", "history")).child(tab("view-prs", "PRs", "prs")))
        .child(div().flex_1())
        .when(this.view === "changes", (e) => e.child(div().text_size(11).text_color(t.ansi2).child("+" + add)).child(div().text_size(11).text_color(t.ansi1).child("−" + del)))
        .when(this.view === "prs" && Boolean(this.root) && !this.editing, (e) => e.child(this.prs.refreshButton("prs-reload", t, (cx) => this.prs.reload(cx), this.prs.loading())))
        .when(Boolean(this.root), (e) => e.child(div().id("edit-repos").size(24).flex().items_center().justify_center().rounded(6).cursor_pointer()
          .when(this.editing, (e) => e.bg(t.selected)).hover((s) => s.bg(t.hover)).on_click((_e, cx) => this.editRepos(cx))
          .child(svg(ICON("folder-plus")).size(14).text_color(t.muted)))))
      .child(div().relative().flex_1().min_h(0).child(list).child(Scrollbar.vertical(listId).absolute().inset_0())));
  }

  close() { this.picker?.release(); for (const h of Object.values(this.listScroll ?? {})) h.release(); }
}
