# Git Workbench

A Changes panel for projects that hold several git repositories, like a VS Code
multi-root workspace. You pick the repositories once per project. The panel then
shows each repository as its own section with its branch, its incoming and
outgoing commits, and its staged and unstaged files as a tree. Click a file to
see its diff in place of the list, like the Files view; ← goes back. Hover a file or folder to stage,
unstage or discard it.

![Git Workbench](preview.png)

## What you see

One card, like the Files view: radius 10px, 1px `theme().border` border,
`theme().background` fill, 13px text in `theme().foreground`. It shows the
list, or the diff of one file in its place.

**Bare**: when the layout block's `props.bare` is `true`, like Herdr's own
Files and Changes panels, there is no card: no border, radius or fill, so the
layout's surface shows through. Both headers are then 32px with 12.5px text,
no bottom border, and their titles and view tabs are medium, not semibold.

**List view**:

- **Header**, 42px, 14px side padding, 1px bottom border: three view tabs,
  "Changes", "History" and "PRs", as pills like Herdr's own "Files | Changes"
  switch: 24px high, 8px side padding, radius 6px, 2px apart, moved 8px left so
  the text lines up with the list. The selected one has the `selected` fill
  and `foreground` text; the others are `dim`, with the `hover` fill and
  `foreground` text on hover. Their titles are semibold; free space; in Changes, total `+N` in `ansi2` and `−N` in `ansi1` (11px);
  a 24px "folder-plus" icon button (radius 6px) that opens the repository editor.
- **List**, 6px padding, scrolls with a vertical scrollbar. For each repository:
  - A 6px gap before every repository except the first.
  - **Repo band**, 30px, radius 6px, `raised` fill, 6px side padding, 6px gaps:
    a 14px book icon (`muted`); the repo folder name (semibold); a short path
    hint (11px, `dim`): the parent folders from the project root, each by its
    first letter (`p/w` for `packages/web/<name>`, `..` kept),
    empty for the project root; it fills the free space. Then a 12px
    git-branch icon and the branch (11px, `dim`, at most 140px, truncated), as
    one button (radius 4px, 4px padding, `background` on hover, tooltip
    "Switch branch") that opens the branch switcher;
    when the branch has an upstream, a sync button (radius 4px): a 12px Lucide
    refresh-cw icon, then `↑N` (`ansi2`) and `↓N` (`ansi1`) at 11px, each only
    when above zero. Like VS Code, a click syncs: pull, then push when ahead;
    the icon spins (`spin(1000)`) while it works. Tooltip:
    "Pull N commits from origin/main", "Push N commits to origin/main",
    "Pull N commits and push M commits with origin/main", or
    "Synchronize with origin/main". When the branch has no upstream but the
    repo has a remote, the button shows a Lucide cloud-upload icon instead
    and publishes the branch (tooltip "Publish feature to origin");
    a count badge (10px, `muted`, `background` fill, radius 8px).
    When space is short the hint gives way first, then the name.
  - "No changes" (12px, `dim`, 8px indent) when the repo has none.
  - **Group rows**, 26px: "Staged", then "Unstaged", in normal 13px
    `foreground` text, 8px indent, no chevron; a count badge on the right
    (10px, `muted`, `raised` fill, radius 8px). A group with no files is not shown.
  - **Tree rows**, 26px, indent 8px + 14px per level: folders have a 12px
    chevron, a 13px folder icon and the name in `muted`. A folder that holds
    only one folder shows as one row (`deep/a/b`). File rows have a 12px spacer,
    the file name (`dim` when deleted; a nested repo that is not in the list
    shows as `name/`), `+N`/`−N` (11px), and a 12px-wide status letter:
    `A`, `R` (renamed), `C` (copied) and `U` (untracked) in `ansi2`, `D` and
    `!` (conflict) in `ansi1`, `M` in `blocked`. A renamed file shows once,
    by its new name, with "Renamed from <old path>" as the name's tooltip.
    The selected file's row has the `selected` fill.
- An error note (11px, `ansi1`) under the list when an action fails.

**History view** (the History tab): the same repo bands; under each, a
commit graph like the Git Graph extension for VS Code: the last 50 commits of
all local branches, remote branches and tags (and HEAD, stashes left out),
newest first (`--date-order`), with "Load more commits" (+50).

- **Lanes**: each commit gets a lane, 12px wide, after 4px of padding. A lane
  waits for its next commit (the first parent), and a freed lane is used
  again. The graph is as wide as the most lanes in the loaded commits, up to
  6 lanes; lanes past the sixth are cut. Lane colors, in turn: `accent`,
  `ansi2`, `ansi5`, `ansi3`, `ansi6`, `ansi1`, `ansi4`.
- **Lines**: 2px, drawn with `PathBuilder` and `window.paint_path`. A lane
  that passes a row is a straight line. A lane that ends at a commit (a
  branch that joins it) is an S curve from the top of the row to the dot. A
  merge has an S curve from its dot down to the lane of each extra parent, in
  that lane's color. A branch tip has no line above its dot.
- **Commit rows**, 26px: the graph cell (an 8px dot in the lane's color,
  hollow with a `background` fill for HEAD), up to two ref badges (10px,
  radius 8px, max 110px: the checked-out branch in
  `accent`/`accent_foreground`, others `raised`/`muted`, "tag: " and
  "HEAD -> " dropped, `*/HEAD` left out, "+N" for more), the subject
  (truncated; `dim` at alpha `99` for a merge; your commits have a semibold subject:
  author emails, case aside, from `git config user.email`, `git config
  --global user.email` and your GitHub account (`gh api user` once per
  machine: `<id>+<login>@users.noreply.github.com`,
  `<login>@users.noreply.github.com`, the public email; a failed read is
  tried again after a minute), or `user.name` when there is no email; author
  names and emails go through `.mailmap`), the author's avatar, and the age ("now", "5m", "3h", "2d",
  "1w", "4mo", "1y"; 11px, `dim`). The avatar is a 16px circle with the
  author's initials (8.5px bold, white) on the author's color: two words give the first
  letter of each ("Iraklis Georgas" → IG), one word its first two letters
  ("iraklisg" → IR). Its color is one of the strong colors of
  Herdr's space avatars (`space-tree`): `#1b8a7e`, `#c8653a`, `#3f74d9`,
  `#7461e0`, `#2f8f55`, `#c24f84`. A new author takes the color of a hash of
  the email, or the next color that no author has yet, so the first six
  authors all differ, and an author keeps one color for the session. A bot (`[bot]` in the name
  or the email) has a `raised` circle with Lucide's bot icon in `muted`.
  Tooltip: short hash · author <email> · local date and time
  (· merge), the subject, and all refs.
- **A click on a commit** shows its changed files under it, as the same tree
  as Changes (marks, counts, renames), with the graph lanes running through
  the rows. The files are its changes against its first parent (the empty
  tree for a first commit), loaded once and kept. No actions on past commits.
- "Load more commits" shows the lanes that go on past the last commit.

**PRs view** (the PRs tab): the same repo bands, each with its number of open
pull requests; under each, its pull requests from the GitHub CLI (`gh`), and
a refresh button in the header.

- Groups: Open (drafts included) and Merged and Closed (both folded at first),
  each with its count; "Load more merged and closed" (+30).
- **Verdict**: an open pull request is red, amber, green or grey (a draft).
  Red (`ansi1`): merge conflicts, a failed check, a review that asks for
  changes, or a rule that blocks the merge. Amber (`working`): checks that
  run, no checks at all ("Not verified"), a requested review, a branch
  behind its base, or GitHub still checking. Green (`ansi2`): nothing of
  these. The worst reason decides the color.
- **Devkit review**: the newest of the pull request's last 50 commits with a
  commit status whose context ends in `/review` ("round N · risk <level>"),
  as `pr-verify` also looks back. In the detail view, no such status and no
  GitHub review decision add amber "Not reviewed".
- **Risk**: the devkit review's level ("reviewed, round N"), else the first
  line under `## Risk` in the pull request text ("🟢 Low — …", shown as
  "author's estimate"). Low is green, Medium amber, High red.
- **Pull request rows**, 42px, two lines: a 14px state icon (Lucide git-pull-request `dim`,
  git-pull-request-draft `dim`, git-merge `ansi5`, git-pull-request-closed
  `ansi1`) and the title (semibold when you opened it: the author is your `gh api user`
  login); then `#N` (`accent` when it is the current branch),
  the author, the age, and for an open one the risk as text ("Medium risk",
  `dim`; High is `foreground`). At the right end, what an open one needs next:
  a red reason is a 10px filled chip; else your next step ("Not verified",
  "Behind") is `working` text; else a wait (running checks, a requested review,
  a draft) is `dim` text; else "Ready" is `ansi2` text. The
  tooltip adds the verdict and the risk text. The list gets no merge state
  from GitHub for every pull request, so a conflict can show only in the
  detail. Right-click copies the number, the link or the branch.
- **A click on a pull request** shows its detail in place of the list: a
  header with ←, "PRs" and refresh; the title (15px, semibold) with a gray
  `#N` after its last word; a state chip, the author and the age; `base ← head`
  and `+N −N · N files`. As in Linear, a click on `#N` or on a branch copies it
  and shows a toast. A right-click on `#N` opens a menu: "Copy Pull Request
  Number", "Copy Title", "Copy Link" and "Open on GitHub". A right-click on a
  branch: "Copy Branch Name", "Copy Link" and "Open on GitHub" (its `/tree/`
  page, in the fork for a head branch from a fork; no link until the details
  load, or when the fork is gone). For an open one, a merge card (radius 8px, a border in
  the verdict's color): a band only for what stops GitHub's merge, like
  GitHub's merge box: a glyph, a title and one line ("Merge conflicts" /
  "Resolve the merge conflicts before this can merge.", or "Draft", "Review
  required", "Blocked by a rule", "Branch is behind", "Checking"); a second
  blocker adds a line under a thin rule. By the "Merge conflicts" title, a
  split button (24px, outlined) like Merge: "Resolve with agent" runs the
  first conflict skill found, else the plain prompt; ▾ opens a menu under the
  band's lines, the first entry checked: each skill with "conflict" in its
  folder name, from the repo's `.claude/skills` then `~/.claude/skills` (its
  `name:` from SKILL.md, shown as `/name`; the same name once), then "Plain
  prompt". The skills are read once per repo, when a pull request with
  conflicts shows; the button is dim until then. A run checks out the pull
  request's branch with `gh pr checkout <n>` (only from a clean tracked tree,
  else a note asks to commit or stash; nothing when already on it), then starts
  `claude` without a pane with `hc run --bg --json --cwd <repo>` (`--on` for
  another machine) and the task `/<skill> <base>`, or a plain prompt, and
  opens Herdr's `terminal.peek` on it, like a sub-agent in the sidebar: Keep
  as tab gives it a tab, close leaves it running. Its parent is the focused
  terminal (else the focused tab's first), with `--outlive-parent
  --no-notify`, so Keep puts it in that space. The plain prompt: merge `origin/<base>`, regenerate built
  files, stop and ask on unclear source conflicts, commit, do not push. With no blocker and nothing wrong,
  a green "Ready to merge" band; with no blocker but checks or a review
  missing, no band, because the grid shows them. Then a grid of three
  columns, CHECKS, REVIEW and RISK, each with a 10px label, a value and a
  10.5px note. CHECKS: "All passed", "N failed", "N running" or "None / Not
  verified"; its tooltip lists each check with the status description; a
  click shows the checks as rows under the grid, and a click on a row opens
  its page. REVIEW: GitHub's decision (only when a branch rule asks for
  reviews), else "Reviewed" with "round N" and "· N commits since" when the
  review is on an older commit, else amber "Not reviewed" ("no review yet");
  the tooltip names both the GitHub and the devkit review. RISK: a dot, the
  level and its source ("reviewed, round N" or "author's estimate"); the
  tooltip has the risk text and says where it comes from. Then a split button, "Merge pull
  request" and ▾, off only when GitHub would refuse the merge (a blocker). The ▾ opens the methods the
  repository allows, with "Create a merge commit" first and the default.
  Merge asks at the foot of the panel ("Confirm merge"). Then the
  description, drawn as Markdown, folded with "Show more" when it is long.
- No comments, reviews or files: "Open on GitHub" (right-click on `#N`) shows them.

**Branch switcher**, like VS Code's "Checkout to…": a popup at the pointer,
320 × 360px, `popover` fill, 8px padding, 6px gaps.

- A title row: "Switch branch" (semibold), and the repo name (11px, `dim`).
- A 32px text box (radius 7px, 1px `accent` border, `background` fill),
  with the keyboard, placeholder "Select a branch to switch to". Typing
  filters the branches by name (case-insensitive). ↑/↓ move, Enter picks,
  Esc closes.
- The list, 28px rows (radius 6px, `hover` fill on the chosen row): a 13px
  icon, the name (truncated), and the short hash (11px, `dim`):
  - "Create new branch…" (Lucide plus), or `Create new branch "text"…`
    while you type. Enter shows "New branch name" (← goes back), with the
    typed text as the name; Enter then runs `git switch -c <name>`.
  - "Branches" (10.5px, `dim` heading): the local branches, newest commit
    first. The checked-out one is semibold, with "current" in place of its
    hash; picking it only closes the popup.
  - "Remote branches": `origin/feature` runs `git switch --track`, which
    makes a local `feature` that tracks it. When a local `feature` exists,
    the switch goes to it. Remote `HEAD` pointers are left out.
- While git runs, "Switching to feature…" (11px, `dim`). When git refuses
  (local changes in the way, a bad name), its message shows in `ansi1` and
  the popup stays open. On success the popup closes and the panel refreshes
  at once (shared key `git-workbench.switched`).

**Diff view**, while a file is open:

- **Header**, 42px, same padding and border as the list header, like the
  Files view: a 20px "←" back button (`muted`); "Changes" or "History"
  (semibold); the
  path from the project root (12px, `dim`, right-aligned, truncated, full path
  as tooltip); a "Staged" or "Unstaged" badge (10px, `muted`, 1px border, radius 4px, padding 5px × 1px; for a
  commit's file, its 7-character hash); `+N`/`−N`; then 20px buttons for
  this file: − on staged; discard and + on unstaged; none for a commit.
  Then a 20px Lucide columns-2 button (tooltip "Side by side view"), left
  out for a conflicted file's combined diff. Then a 20px Lucide text-wrap
  button (tooltip "Wrap lines"). Each has the `selected` fill while on. The
  choices are kept in shared state (`git-workbench.diffSplit`,
  `git-workbench.diffWrap`), so every copy of the mod and every later diff
  uses them. Last, a 20px Lucide maximize-2 button (tooltip "Open in a
  popover").
- **Popover**: a dialog at 90% of the window (dims it, Esc closes) with the
  diff as loaded when opened; it does not follow later changes. Its header:
  "Changes" or "History", the path, the badge, `+N`/`−N`, the side-by-side
  and wrap buttons, and a Lucide x to close. No stage or discard buttons.
- **Diff**: 20px rows in a virtual list, `settings().font_family` or
  JetBrains Mono at 11px, horizontal and vertical scroll. Hunk lines (`@@`)
  have the `raised` fill and `dim` text. Other rows: a 30px right-aligned line
  number in `dim`, 10px gap, the text. Added lines have `ansi2` + `18` alpha
  fill, removed lines `ansi1` + `18`.
- **Wrap on**: no horizontal scroll. Long lines wrap at the panel edge on
  16px lines (2px padding above and below, so a one-line row stays 20px), in
  GPUI's `list`, which measures each row. The line number stays at the top
  of its row.
- **Side by side**: old lines on the left (old line numbers), new lines on
  the right, split by a 1px `border` line. A run of removed lines pairs with
  the added lines after it, row by row; the shorter side gets empty rows.
  Context lines show on both sides. Hunk lines span both sides. Each side is
  half the panel: without wrap, long lines are cut at the edge of their side
  (no horizontal scroll); with wrap both sides of a row take the taller height.
- The discard bar and the error note show under the diff too.

**Repository editor** (the folder-plus button, shown in place of the list):
"Repositories in <root>" (12px, `muted`); the root with "project root";
each added repo by its path with a × button; an "Add folder…" button (only on
this computer) and a "Done" button (26px high, 1px border, radius 6px).

## How it behaves

- It shows no agent status. It follows the project of the focused terminal.
- **Project:** the longest saved project root that contains the focused
  terminal's folder; else that folder's git top level. A mod pane with the
  focus has no folder: the panel keeps the last terminal folder seen in that
  space, else uses the space folder.
- **Repositories:** the project root is always shown. More repos are added
  with the editor: "Add folder…" opens the system folder picker; the picked
  folder's git top level is saved relative to the root. Lists are kept per
  project (and per machine for remote spaces) in shared state.
- **Refresh:** on start, every 10 seconds, and when a watched repo changes.
  Folder watches work on this computer only, so remote projects refresh on the
  timer. A failed watch is tried again after a minute.
- **Clicks:** a repo band, group row or folder row opens or closes it. A file
  row opens its diff in place of the list. ← returns to the list at the same
  scroll position (a `ScrollHandle`), with the file still selected.
- **Actions in the diff view:** after a stage or unstage, the diff follows the
  file to its other group. After a discard, or when the file has no changes
  any more, the list shows again.
- **Hover** on a file, folder or group shows 20px buttons: on unstaged, a
  discard arrow (Lucide undo-2) and + (stages all files under it, conflicts
  left out); on staged, − (unstages).
- **Discard** asks first: a bar at the foot of the list card names the file,
  folder or group and the file count, warns that untracked files are deleted
  and that it cannot be undone, with Cancel and a red Discard. Conflicts and
  nested repos are left out, and the button does not show when nothing is left.
- **Hover** on the path hint shows the full path from the project root.
- **Right-click** opens a small menu at the pointer (a Herdr `popup` overlay,
  200px wide, 30px rows with a Lucide icon: copy, or external-link for a
  link to open). Its click puts the text on the clipboard, or opens the link. Esc or a click beside it closes it. On a file row (Changes, or a
  commit's files): "Copy Name" and "Copy Relative Path" (relative to the
  repository root, like git). On a commit row: "Copy Commit SHA" (the short
  SHA). On a repo band: "Copy Branch Name" (no menu on a detached HEAD).
- **Diffs:** staged files show `git diff --cached`, unstaged ones `git diff`,
  both with `--literal-pathspecs`. A conflicted file shows git's combined diff:
  `@@@` hunks with one marker column per parent. A line is red when any column
  has `-`, else green when any has `+`; lines without `-` get the new line number.
  Untracked files show their content as added lines. Binary files and nested
  repos show a one-line message.

## Built from

- One mod, `mods/git-workbench/`: `main.js`, `prs.js` (the PRs view), `mod.json`
  (`{"place": "right", "size": 368}`), `icons/` (Lucide: book-marked, bot,
  chevron-down, chevron-right, cloud-upload, copy, external-link, folder, git-branch, git-merge,
  git-pull-request, git-pull-request-closed, git-pull-request-draft, folder-plus, minus, plus, refresh-cw, undo-2, x).
- gpui-kit: `View`, `div`, `svg`, `PathBuilder` (with `window.paint_path`); gpui-base: `v_flex`, `h_flex`,
  `Scrollbar`, `v_virtual_list`. Element events: `on_click`, `on_hover`,
  `tooltip`, `track_scroll` with gpui-base's `ScrollHandle`,
  `on_mouse_down("right")`, `cx.write_to_clipboard`.
- herdr: `spaces`, `panes`, `focused`, `exec`, `readTextFile`,
  `watchFolder`, `theme`, `settings`, `pickFolder`, `checking`,
  `shared`, `setShared`, `props`, `openOverlay`, `closeOverlay`.
- The right-click menu is the same mod, opened as a popup with
  `props { role: "menu", items: [{ label, copy } or { label, url }] }`. With that role, `init`
  does nothing and `render` draws only the menu.
- Shared state keys: `git-workbench.projects` (`{ "<machine:>/abs/root":
  ["relative/repo", "../other"] }`).
- Programs: `git` only. Reads use
  `git --no-optional-locks -c core.fsmonitor=false -c diff.autoRefreshIndex=false`:
  `status --porcelain=v1 -z --untracked-files=all`,
  `rev-parse --verify -q HEAD`, `branch --show-current`,
  `diff [--cached] --numstat -z`,
  `rev-list --left-right --count @{upstream}...HEAD`, `rev-parse --show-toplevel`.
  History (only while it shows): `config user.email`, `config --global user.email` and `config user.name`, `gh api user` (once per machine)
  (your commits: the email matches, case aside, or the name when no email is
  set); `log --format=%H%x1f%h%x1f%P%x1f%aN%x1f%aE%x1f%at%x1f%D%x1f%s%x1e --date-order -n 51 --branches --remotes --tags HEAD --`;
  a commit's files: `diff -M --name-status -z <parent> <sha>` and
  `diff -M --numstat -z <parent> <sha>`, with `hash-object -t tree /dev/null`
  as the parent of a first commit; its file diff: `diff <parent> <sha> -- <path>`.
  Actions use `git --literal-pathspecs`: `add -A -- <paths>`;
  `restore --staged -- <paths>`, or `rm --cached -f -q -r -- <paths>` when the
  repo has no commit yet; discard: `restore --worktree -- <tracked paths>`
  and `clean -f -q -- <untracked paths>`.
  PRs (only while it shows, `gh` with prompts and colors off): `api user` (your login, the same one read as for History), `pr list --state open|closed --json …`,
  `repo view --json mergeCommitAllowed,squashMergeAllowed,rebaseMergeAllowed`, `pr view <n> --json …`,
  `api graphql` for the commit statuses of the pull request's last 50 commits (owner and name from its link; the status descriptions, the devkit review and its risk),
  and `pr merge <n> --merge|--squash|--rebase --match-head-commit <sha>`. Resolve with agent: `sh -c` listing
  `<repo>/.claude/skills/*conflict*` and `~/.claude/skills/*conflict*` with a SKILL.md, `git branch --show-current`,
  `git status --porcelain --untracked-files=no`, `gh pr checkout <n>`, `hc run`, `terminal.peek`. The description uses
  gpui-base's `TextView.markdown`.
- It works in a layout block (for example in place of the shipped `changes`
  in the right panel stack) or as a pane or tab.

## Watch out

- Keep the repo list in `shared()`, not `localStorage`: Herdr runs several
  copies of a mod and each has its own `localStorage`, so copies disagree.
- The list is not built while the diff shows, so its scroll position lives in
  a `ScrollHandle` made in `init()` (released in `close()`).
- A selected nested repo appears in its parent's status as an untracked
  folder. Drop entries inside other selected repos. Strip the trailing `/` of
  untracked folders and mark them as nested repos.
- Renames follow git's own detection (`status.renames`, on by default), as in
  VS Code. With `-z`, a status entry `R  new\0old\0` takes two fields, and a
  numstat rename is `add\tdel\t\0old\0new\0`. The diff of a rename passes
  `-M -- old new`; stage and unstage pass both paths. A staged rename that
  was edited again is `RM`: `R` in Staged, `M` in Unstaged (VS Code shows
  `R` in both, from its one-letter-per-file decorations). Discard leaves
  renames out.
- `watchFolder` allows 64 watches. Watch only the outermost selected repos.
- In `init`, return early when `checking()` is true: `herdr-app check`
  must not run git.
- The ↑/↓ counts are as of the last fetch. The mod does not fetch.
- Sync runs `env GIT_TERMINAL_PROMPT=0 GIT_SSH_COMMAND="ssh -o BatchMode=yes" git pull`
  every time (the counts can be old, and the pull fetches). Then, if
  `rev-list --count @{upstream}..HEAD` is above zero, it runs
  `git push <remote> <refs/heads/branch>:<upstream ref>` the same way, with the
  remote and ref from `for-each-ref --format=%(upstream:remotename)%00%(upstream:remoteref)`.
  Like VS Code, the push names the upstream branch, so `feature` that tracks
  `origin/main` pushes too. Publish runs `git push -u <remote> HEAD`, to
  `origin`, else the first remote. Each step has a 2-minute timeout. There is no terminal
  for a password prompt, so a remote that needs one fails with git's message
  in the note bar. Git's own pull settings (merge, rebase, ff-only) apply.
  A failed pull stops before the push.
- "Add folder…" uses `pickFolder`, which works only on this computer. For a
  remote space, the button is hidden.
- Paths are handled as `/`-separated, so it is built for Linux and macOS.
  It is not tested on Windows.
- At most 1,000 changed files per repo and 1,500 diff lines are shown. Lines
  over 4,000 characters are cut.

## Done when

- `herdr-app check mods/git-workbench` passes.
- In a repo with changes, the panel shows the repo band with its branch, and
  the Staged and Unstaged groups as trees with compact folders.
- After you add a nested repo with the folder-plus button, it shows as its own
  section with a path hint, and it no longer shows as an untracked folder in
  its parent. The list stays after a restart.
- + on an unstaged file moves it to Staged; − moves it back.
- After `git mv a b`, Staged shows one `R` row for `b`; its diff shows only
  the changed lines (or "no content changes"); − unstages it as `D a` and
  untracked `b`.
- Discard on an unstaged file asks first; Cancel changes nothing, Discard
  returns a tracked file to its staged or committed state and deletes an
  untracked one. A file name with `[` or `*` affects only that file.
- A file click shows its diff in place of the list; ← shows the list again at
  the same scroll position. + in the diff header keeps the diff open, now
  under "Staged".
- A repo whose branch is behind its upstream shows `↓N` in `ansi1`; a
  click on it pulls, and the count goes away. A repo that is ahead shows
  `↑N` in `ansi2`; a click pushes, also when the remote got new commits
  since the last fetch (with merge or rebase pulls). A branch that tracks a
  branch of another name pushes to it. A new branch shows the cloud icon; a
  click publishes it, and the sync button takes its place. The icon spins
  while it works.
- At zoom 1.1, the card's bottom border is visible in both views.
- History shows a commit graph of all branches with refs and ages. A branch
  that was merged shows as its own lane that joins the main lane with a curve
  at the merge commit. HEAD has a hollow dot. A click on a merge commit lists the files it brought in (against
  its first parent); a click on one of them opens its diff with the commit's
  hash in the header, and ← returns to History.
- PRs lists the pull requests of each repository. A click shows the detail; the
  merge method dropdown starts on a merge commit, and Merge asks before it acts.
  Without `gh`, or not signed in, PRs shows a short note and the other tabs work.
- During a merge conflict, the conflicted file's diff shows the conflict
  markers in green with line numbers from 1, and no marker columns in the text.
