# Git Workbench for Herdr

A Changes panel for the [Herdr](https://herdr.dev) desktop app that shows
**several git repositories at once**, like a VS Code multi-root workspace.

![Git Workbench](preview.png)

- Each repository is its own section with its branch and its ↑ outgoing / ↓ incoming commits. Click the sync button to pull and push, like VS Code. A new branch shows a cloud button that publishes it.
- Click a branch name to switch branches, like VS Code: type to filter the local and remote branches, or create a new branch.
- Staged and unstaged files as a tree, with compact folders. Renames show as one row, like VS Code.
- Hover a file, a folder or a group to stage (+), unstage (−) or discard (↶) it. Discard asks first.
- Click a file to see its diff in the full panel, like the Files view; ← goes back. Stage, unstage or discard from there too.
- A History tab shows a commit graph of all branches, remote branches and tags, like the Git Graph extension for VS Code, with a colored circle of initials for each author. Click a commit to see its files, and a file to see its diff.
- A PRs tab lists each repository's pull requests on GitHub: Open (with drafts), Merged and Closed, with the author, the age, the risk and what an open one needs next: a red label for a problem, amber for a step you still have to do, or "Ready". Click one to see why, its checks (hover for the list), the review and the risk, then the description, and merge it: pick a merge commit (the default), squash or rebase, then confirm. A pull request with merge conflicts has a **Resolve with agent** button: it runs the first skill with "conflict" in its name (from the repository's `.claude/skills`, then `~/.claude/skills`), or a plain prompt when there is none; ▾ picks another. `claude` starts on the pull request's branch in a peek over the tab, like a sub-agent in Herdr's sidebar: **Keep as tab** keeps it, close leaves it running under the focused agent. Click its number or a branch to copy it. Right-click the number or a branch to copy its link or open it on GitHub, where the comments and files are, or the number to copy the title. It needs the GitHub CLI (`gh`), signed in.
- Right-click a file to copy its name or its path in the repository, a commit to copy its short SHA, or a repository to copy its branch name.
- You choose the repositories for each project. The default is the repository of the focused terminal.

## Install

For Linux and macOS. It is not tested on Windows.

Give your agent in Herdr this link and ask it to add the mod:

```
https://github.com/iraklisg/herdr-git-workbench
```

Or copy `mods/git-workbench/` into `~/.config/herdr-app/mods/` and run
`herdr-app check ~/.config/herdr-app/mods/git-workbench`.

On the first start, Herdr docks the panel on the right of the window.
You can also open it as a pane or a tab.

### Use it as the right-side Changes panel

To replace the shipped Changes panel, clone the layout you use
(`herdr-app do layout.clone '{"name":"main","as":"my-main"}'`, or ask your agent),
then in `layouts/my-main.json` change the `changes` block to:

```json
{ "id": "changes", "type": "block", "content": { "mod": "git-workbench", "props": { "bare": true } } }
```

With `bare`, the panel has no border, corners or background of its own, like
Herdr's Files and Changes panels in the `main` layout (Herdr 0.1.20 and later).

A cloned layout does not get Herdr's later changes to the original layout.

## Add repositories

Click the folder-plus button in the panel header, then **Add folder…** and pick a
repository inside the project (or next to it). Click **Done**. The list is kept
per project in Herdr's shared state.

## What it runs

The mod runs `git` on your machine (status, diff, rev-parse, branch,
rev-list, add, restore, rm --cached and clean). It reads files only inside the selected repositories, and lists the `*conflict*` folders in their `.claude/skills` and in `~/.claude/skills` when a pull request with conflicts shows. It
uses the network only when you click to sync (`git pull`, `git push`). It does not fetch on a timer, so the ↑/↓ counts are
as of your last fetch or sync.

## Build it yourself

[RECIPE.md](RECIPE.md) describes the mod in full, so an agent can build it
from scratch.

## License

Apache-2.0. Parts of `main.js` come from the `changes` mod shipped with
Herdr (Apache-2.0). The icons are from [Lucide](https://lucide.dev) (ISC, with
some icons under MIT from Feather): see
[mods/git-workbench/icons/LICENSE-Lucide.txt](mods/git-workbench/icons/LICENSE-Lucide.txt).
