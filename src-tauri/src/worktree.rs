//! Git worktrees: extra checkouts of one repository, each on its own branch.
//! One of them (or the main checkout) is "active": every other command in the
//! app operates on the active one, so reviewing an agent's branch is just a switch.

use crate::commands::{main_repo, save_worktree};
use crate::error::{AppError, Result};
use crate::git::Git;
use crate::paths;
use crate::proc;
use crate::AppState;
use serde::Serialize;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};
use tauri::State;

/// Long enough for a dependency install.
const SETUP_TIMEOUT: Duration = Duration::from_secs(600);
/// How much of a failed setup's output the error carries.
const SETUP_OUTPUT: usize = 1500;

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Worktree {
    /// As git lists it, in the platform's spelling (`paths::native`). This exact string is
    /// what `worktree_add` returns, so the window can match the two.
    pub path: String,
    pub branch: Option<String>,
    pub head: String,
    /// The repository's original checkout.
    pub is_main: bool,
    /// The one the rest of the app is looking at.
    pub active: bool,
    /// Uncommitted files in it.
    pub changes: usize,
    /// Its commit is already in the main checkout's branch, or in the remote's default branch as of the
    /// last fetch: nothing in it is left to merge. Also true of one that has made no commit yet. Never the main one.
    pub landed: bool,
}

/// The checkouts git knows, main one first, without counting their changes.
pub(crate) fn entries(git: &Git) -> Result<Vec<Worktree>> {
    let out = git.run(&["worktree", "list", "--porcelain"])?;
    let mut trees = vec![];
    for block in out.split("\n\n") {
        let mut path = None;
        let mut branch = None;
        let mut head = String::new();
        let mut usable = true;
        for line in block.lines() {
            if let Some(p) = line.strip_prefix("worktree ") {
                // Git prints `C:/Users/...` on Windows; everything else here uses `C:\Users\...`.
                path = Some(paths::native(p).to_string_lossy().to_string());
            } else if let Some(h) = line.strip_prefix("HEAD ") {
                head = h.to_string();
            } else if let Some(b) = line.strip_prefix("branch ") {
                branch = Some(b.trim_start_matches("refs/heads/").to_string());
            } else if line == "bare" || line.starts_with("prunable") {
                usable = false;
            }
        }
        if let (Some(path), true) = (path, usable) {
            trees.push(Worktree { path, branch, head, is_main: trees.is_empty(), active: false, changes: 0, landed: false });
        }
    }
    Ok(trees)
}

pub fn list(git: &Git) -> Result<Vec<Worktree>> {
    let mut trees = entries(git)?;
    // Where finished work ends up: the branch the main checkout is on (a merge made here), and the
    // remote's default branch (a pull request merged there, once fetched).
    let mut trunks: Vec<String> = trees.first().map(|main| main.head.clone()).into_iter().filter(|h| !h.is_empty()).collect();
    if let Some(remote) = git.default_remote() {
        if let Some(branch) = git.remote_default_branch(&remote) {
            trunks.push(format!("refs/remotes/{remote}/{branch}"));
        }
    }
    for tree in trees.iter_mut() {
        tree.changes = Git::at(&tree.path).run(&["status", "--porcelain"]).map(|s| s.lines().count()).unwrap_or(0);
        // A squashed or rebased merge leaves other commits behind, which this cannot see.
        tree.landed = !tree.is_main && !tree.head.is_empty() && trunks.iter().any(|trunk| git.run(&["merge-base", "--is-ancestor", &tree.head, trunk]).is_ok());
    }
    Ok(trees)
}

/// Is `dir` the main checkout or one of its worktrees?
pub fn belongs(git: &Git, dir: &Path) -> bool {
    dir.is_dir() && entries(git).map(|trees| trees.iter().any(|t| paths::same(&t.path, dir))).unwrap_or(false)
}

/// The checkout at `path`, which has to be the main one or one of its worktrees. For work aimed at a
/// checkout that need not be the one on screen (an agent's), where `commands::repo()` is the wrong one.
pub fn find(git: &Git, path: &str) -> Result<Git> {
    let tree = entries(git)?.into_iter().find(|t| paths::same(&t.path, path)).ok_or_else(|| AppError::msg("That worktree is not part of this repository"))?;
    // As git spells it: what is started in it or read from it then matches what `list` reports.
    Ok(Git::at(&tree.path))
}

/// The folder name for a branch's worktree: one path segment that every platform accepts.
fn slug(branch: &str) -> String {
    let s: String = branch.chars().map(|c| if c.is_ascii_alphanumeric() || c == '.' || c == '_' { c } else { '-' }).collect();
    // Windows drops trailing dots from names and reserves a handful of device names.
    let s = s.trim_matches(['-', '.']).to_string();
    let stem = s.split('.').next().unwrap_or_default().to_ascii_lowercase();
    let reserved = matches!(stem.as_str(), "con" | "prn" | "aux" | "nul") || (stem.len() == 4 && (stem.starts_with("com") || stem.starts_with("lpt")) && stem.ends_with(|c: char| c.is_ascii_digit()));
    if s.is_empty() || reserved {
        format!("branch-{s}").trim_end_matches('-').to_string()
    } else {
        s
    }
}

fn check_name(name: &str) -> Result<()> {
    if name.is_empty() || name.starts_with('-') || name.contains(char::is_whitespace) || name.contains("..") {
        return Err(AppError::msg(format!("\"{name}\" is not a valid name")));
    }
    Ok(())
}

/// Check out `branch` in a new folder beside the repository (`<repo>.worktrees/<branch>`),
/// creating the branch from `base` (or the current commit) when it does not exist yet.
pub fn add(git: &Git, branch: &str, base: Option<&str>) -> Result<PathBuf> {
    check_name(branch)?;
    let name = git.dir.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_else(|| "repo".into());
    let root = git.dir.parent().unwrap_or(&git.dir).join(format!("{name}.worktrees"));
    let dest = root.join(slug(branch));
    if dest.exists() {
        return Err(AppError::msg(format!("{} already exists", dest.display())));
    }
    std::fs::create_dir_all(&root)?;
    let dest_str = dest.to_string_lossy().to_string();
    if git.run(&["rev-parse", "--verify", "-q", &format!("refs/heads/{branch}")]).is_ok() {
        git.run(&["worktree", "add", "-q", &dest_str, branch])?;
    } else {
        let mut args = vec!["worktree", "add", "-q", "-b", branch, &dest_str];
        if let Some(base) = base {
            check_name(base)?;
            args.push(base);
        }
        git.run(&args)?;
    }
    // Hand back git's own name for it, so it matches what `list` reports from now on.
    let listed = entries(git).ok().and_then(|trees| trees.into_iter().find(|t| paths::same(&t.path, &dest)));
    Ok(listed.map(|t| PathBuf::from(t.path)).unwrap_or_else(|| paths::native(&dest)))
}

/// The shell a setup script is read by, from stdin. It is the user's own text, so this is the one
/// place a shell is right. Unix: `sh -e`, so a line that fails ends it. Windows: PowerShell, else `cmd.exe`.
fn setup_shell() -> Command {
    #[cfg(windows)]
    {
        for name in ["pwsh.exe", "powershell.exe"] {
            if proc::find(name).is_some() {
                let mut c = proc::command(name);
                c.args(["-NoProfile", "-NonInteractive", "-Command", "-"]);
                return c;
            }
        }
        proc::command(std::env::var_os("COMSPEC").filter(|c| !c.is_empty()).unwrap_or_else(|| "cmd.exe".into()))
    }
    #[cfg(not(windows))]
    {
        let mut c = proc::command("/bin/sh");
        c.args(["-e", "-s"]);
        c
    }
}

fn read_all(pipe: Option<impl Read + Send + 'static>) -> std::sync::mpsc::Receiver<String> {
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let mut text = Vec::new();
        if let Some(mut pipe) = pipe {
            let _ = pipe.read_to_end(&mut text);
        }
        let _ = tx.send(String::from_utf8_lossy(&text).to_string());
    });
    rx
}

/// Run the repository's setup script in a new worktree: what git leaves out of a checkout (installed
/// packages, generated hook helpers) and the project needs before a commit there works.
/// `STUDIO_MAIN_CHECKOUT` is the main checkout, to link or copy from.
pub fn setup(main: &Path, tree: &Path, script: &str, limit: Duration) -> Result<()> {
    let mut c = setup_shell();
    c.current_dir(tree).env("STUDIO_MAIN_CHECKOUT", main).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
    let mut child = c.spawn().map_err(|e| AppError::msg(format!("Could not start the setup command: {e}")))?;
    let stdin = child.stdin.take();
    let text = script.to_string();
    std::thread::spawn(move || {
        if let Some(mut stdin) = stdin {
            let _ = stdin.write_all(text.as_bytes());
        }
    });
    let out = read_all(child.stdout.take());
    let err = read_all(child.stderr.take());
    let started = Instant::now();
    let status = loop {
        if let Some(status) = child.try_wait()? {
            break Some(status);
        }
        if started.elapsed() >= limit {
            proc::kill_tree(&mut child);
            let _ = child.wait();
            break None;
        }
        std::thread::sleep(Duration::from_millis(50));
    };
    if status.is_some_and(|s| s.success()) {
        return Ok(());
    }
    let grace = Duration::from_secs(3);
    let said = format!("{}\n{}", out.recv_timeout(grace).unwrap_or_default().trim(), err.recv_timeout(grace).unwrap_or_default().trim());
    let said = said.trim();
    let mut from = said.len().saturating_sub(SETUP_OUTPUT);
    while !said.is_char_boundary(from) {
        from += 1;
    }
    let why = match status {
        Some(s) => format!("The setup command failed ({s})"),
        None => format!("The setup command was stopped after {} minutes", limit.as_secs() / 60),
    };
    Err(AppError::msg(if said.is_empty() { why } else { format!("{why}:\n{}", &said[from..]) }))
}

pub fn remove(git: &Git, path: &str, force: bool, delete_branch: bool) -> Result<()> {
    let trees = entries(git)?;
    // Not as strings: /var and /private/var are one folder on macOS, C:/x and C:\x on Windows.
    let tree = trees.iter().find(|t| paths::same(&t.path, path)).ok_or_else(|| AppError::msg("That worktree is not part of this repository"))?;
    let path = tree.path.as_str();
    if tree.is_main {
        return Err(AppError::msg("The main checkout cannot be removed"));
    }
    let mut args = vec!["worktree", "remove"];
    if force {
        args.push("--force");
    }
    args.push(path);
    git.run(&args)?;
    if let (true, Some(branch)) = (delete_branch, tree.branch.as_deref()) {
        git.run(&["branch", if force { "-D" } else { "-d" }, branch])?;
    }
    Ok(())
}

// ---- what a checkout has done since a commit --------------------------------

/// Past this much diff text the rest of the files are listed without their diffs.
const MAX_COMPARE_BYTES: usize = 1_500_000;
/// Untracked files each cost a git call; a checkout full of build output is not worth thousands.
const MAX_UNTRACKED_DIFFS: usize = 300;

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ChangedFile {
    pub path: String,
    pub old_path: Option<String>,
    /// modified | added | deleted | renamed | untracked
    pub status: String,
    /// This file's unified diff. Empty when the whole comparison grew too large to send.
    pub diff: String,
}

/// Everything a checkout holds that `base` does not: commits made since, staged and
/// unstaged edits, and untracked files.
#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeDiff {
    pub base: String,
    pub head: String,
    pub files: Vec<ChangedFile>,
    /// Some diffs were left out; the file list is still complete.
    pub too_large: bool,
}

/// One section per file of a multi-file `git diff`. A line starting `diff --git ` is always a
/// header: inside a hunk every line starts with a space, `+`, `-` or a backslash.
fn sections(text: &str) -> Vec<String> {
    let mut out: Vec<String> = vec![];
    for line in text.split_inclusive('\n') {
        if line.starts_with("diff --git ") || out.is_empty() {
            out.push(String::new());
        }
        if let Some(last) = out.last_mut() {
            last.push_str(line);
        }
    }
    out
}

/// The working tree of `tree` against the commit `base`. Reads only: the index and the
/// files are left exactly as they are, so it is safe while an agent is still working there.
pub fn diff_since(tree: &Git, base: &str) -> Result<WorktreeDiff> {
    check_name(base)?;
    let base = tree.run(&["rev-parse", "--verify", "-q", &format!("{base}^{{commit}}")])?.trim().to_string();
    let head = tree.run(&["rev-parse", "--verify", "-q", "HEAD"]).map(|s| s.trim().to_string()).unwrap_or_default();

    // Tracked files: committed, staged and unstaged changes in one comparison.
    let names = tree.run(&["diff", "--name-status", "-M", "-z", &base])?;
    let mut files = vec![];
    let mut tokens = names.split('\0').filter(|t| !t.is_empty());
    while let Some(code) = tokens.next() {
        let kind = code.as_bytes()[0];
        let old_path = if kind == b'R' || kind == b'C' { tokens.next().map(String::from) } else { None };
        let Some(path) = tokens.next() else { break };
        let status = match kind {
            b'R' => "renamed",
            b'A' | b'C' => "added",
            b'D' => "deleted",
            _ => "modified",
        };
        files.push(ChangedFile { path: path.to_string(), old_path: old_path.filter(|_| kind == b'R'), status: status.into(), diff: String::new() });
    }
    let text = tree.run(&["diff", "--no-color", "--no-ext-diff", "-M", &base])?;
    let mut too_large = text.len() > MAX_COMPARE_BYTES;
    let mut size = text.len();
    if !too_large {
        let parts = sections(&text);
        if parts.len() == files.len() {
            for (file, part) in files.iter_mut().zip(parts) {
                file.diff = part;
            }
        } else {
            // Something git prints differently (an unmerged path, say): ask file by file.
            for file in files.iter_mut() {
                let mut args = vec!["diff", "--no-color", "--no-ext-diff", "-M", &base, "--"];
                if let Some(old) = file.old_path.as_deref() {
                    args.push(old);
                }
                args.push(&file.path);
                file.diff = tree.run(&args).unwrap_or_default();
            }
        }
    }

    // Untracked files (ignored ones excluded) are new work too.
    let others = tree.run(&["ls-files", "--others", "--exclude-standard", "-z"])?;
    for (n, path) in others.split('\0').filter(|p| !p.is_empty()).enumerate() {
        let mut diff = String::new();
        if !too_large && n < MAX_UNTRACKED_DIFFS {
            match tree.diff_worktree(path, None, "untracked") {
                Ok(d) if !d.too_large && size + d.text.len() <= MAX_COMPARE_BYTES => {
                    size += d.text.len();
                    diff = d.text;
                }
                Ok(_) => too_large = true,
                Err(_) => {} // gone again between the listing and the read
            }
        } else {
            too_large = true;
        }
        files.push(ChangedFile { path: path.to_string(), old_path: None, status: "untracked".into(), diff });
    }
    files.sort_by(|a, b| a.path.cmp(&b.path));
    Ok(WorktreeDiff { base, head, files, too_large })
}

/// Where a checkout parted from the main one, for sessions that did not record their starting commit.
fn fork_point(main: &Git, tree: &Git) -> Result<String> {
    let trunk = main.run(&["rev-parse", "--verify", "-q", "HEAD"])?;
    Ok(tree.run(&["merge-base", "HEAD", trunk.trim()])?.trim().to_string())
}

// ---- commands ---------------------------------------------------------------

#[tauri::command]
pub async fn worktree_list(state: State<'_, AppState>, id: String) -> Result<Vec<Worktree>> {
    let (git, active) = main_repo(&state, &id)?;
    let mut trees = list(&git)?;
    // A commit checked out to run a review again on is the review's own business, gone within minutes.
    trees.retain(|t| t.is_main || !crate::review::is_replay(&t.path));
    for t in trees.iter_mut() {
        t.active = match &active {
            Some(a) => paths::same(&t.path, a),
            None => t.is_main,
        };
    }
    if !trees.iter().any(|t| t.active) {
        if let Some(main) = trees.first_mut() {
            main.active = true;
        }
    }
    Ok(trees)
}

#[tauri::command]
pub async fn worktree_add(state: State<'_, AppState>, id: String, branch: String, base: Option<String>) -> Result<String> {
    let (git, _) = main_repo(&state, &id)?;
    Ok(add(&git, branch.trim(), base.as_deref())?.to_string_lossy().to_string())
}

/// Run the repository's setup script (the user's, kept by the window) in worktree `path`, never the main checkout.
#[tauri::command]
pub async fn worktree_setup(state: State<'_, AppState>, id: String, path: String, script: String) -> Result<()> {
    let (git, _) = main_repo(&state, &id)?;
    let tree = entries(&git)?.into_iter().find(|t| paths::same(&t.path, &path)).ok_or_else(|| AppError::msg("That worktree is not part of this repository"))?;
    if tree.is_main {
        return Err(AppError::msg("The setup command is for new worktrees, not the main checkout"));
    }
    let main = git.dir.clone();
    tauri::async_runtime::spawn_blocking(move || setup(&main, Path::new(&tree.path), &script, SETUP_TIMEOUT)).await.map_err(|e| AppError::msg(e.to_string()))?
}

/// Point the app at a worktree (`path`) or back at the main checkout (`None`).
#[tauri::command]
pub async fn worktree_select(state: State<'_, AppState>, id: String, path: Option<String>) -> Result<()> {
    let (git, _) = main_repo(&state, &id)?;
    let target = match path {
        Some(p) => {
            let tree = entries(&git)?.into_iter().find(|t| paths::same(&t.path, &p)).ok_or_else(|| AppError::msg("That worktree is not part of this repository"))?;
            (!tree.is_main).then(|| PathBuf::from(tree.path))
        }
        None => None,
    };
    save_worktree(&state, &id, target)
}

#[tauri::command]
pub async fn worktree_remove(state: State<'_, AppState>, id: String, path: String, force: bool, delete_branch: bool) -> Result<()> {
    let (git, active) = main_repo(&state, &id)?;
    // Asked before it is gone: afterwards there is no folder left to compare.
    let was_active = active.is_some_and(|a| paths::same(a, &path));
    remove(&git, &path, force, delete_branch)?;
    if was_active {
        save_worktree(&state, &id, None)?;
    }
    Ok(())
}

/// What the checkout at `path` has changed since `base` (a commit; when missing, the point
/// where it left the main checkout's branch), uncommitted and untracked work included.
#[tauri::command]
pub async fn worktree_diff(state: State<'_, AppState>, id: String, path: String, base: Option<String>) -> Result<WorktreeDiff> {
    let (git, _) = main_repo(&state, &id)?;
    let real = |p: &str| Path::new(p).canonicalize().unwrap_or_else(|_| PathBuf::from(p));
    let want = real(&path);
    let found = list(&git)?.into_iter().find(|t| real(&t.path) == want).ok_or_else(|| AppError::msg("That worktree is not part of this repository"))?;
    let tree = Git::at(&found.path);
    let base = match base.map(|b| b.trim().to_string()).filter(|b| !b.is_empty()) {
        Some(b) => b,
        None => fork_point(&git, &tree)?,
    };
    diff_since(&tree, &base)
}

/// One file of a checkout of this repository, which need not be the active one: an agent's
/// worktree, whose changed files the language servers are shown when its turn ends. With `rev`,
/// the file as it was at that commit (what the agent started from) instead of as it is on disk.
#[tauri::command]
pub async fn worktree_read(state: State<'_, AppState>, id: String, path: String, file: String, rev: Option<String>) -> Result<crate::files::FileContent> {
    let (git, _) = main_repo(&state, &id)?;
    let tree = find(&git, &path)?;
    match rev {
        Some(rev) => tree.file_at(&rev, &file),
        None => crate::files::read_file(&tree, &file),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    #[test]
    fn setup_runs_the_script_in_the_worktree_and_says_why_it_failed() {
        let base = std::env::temp_dir().join(format!("studio-worktree-setup-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let (main, tree) = (base.join("main"), base.join("tree"));
        std::fs::create_dir_all(main.join("deps")).unwrap();
        std::fs::create_dir_all(&tree).unwrap();
        std::fs::write(main.join("deps/helper.sh"), "x\n").unwrap();
        let limit = Duration::from_secs(30);

        setup(&main, &tree, "[ -e deps ] || ln -s \"$STUDIO_MAIN_CHECKOUT/deps\" deps\necho done > made.txt\n", limit).unwrap();
        assert!(tree.join("deps/helper.sh").exists());
        assert!(tree.join("made.txt").exists());
        assert!(!main.join("made.txt").exists());

        // A line that fails ends it: what came after did not run, and the error carries what it printed.
        let failed = setup(&main, &tree, "echo no such thing >&2\nfalse\necho late > late.txt\n", limit).unwrap_err().to_string();
        assert!(failed.contains("The setup command failed"), "{failed}");
        assert!(failed.contains("no such thing"), "{failed}");
        assert!(!tree.join("late.txt").exists());

        let slow = setup(&main, &tree, "sleep 30\n", Duration::from_millis(300)).unwrap_err().to_string();
        assert!(slow.contains("was stopped"), "{slow}");
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn add_list_remove() {
        let base = std::env::temp_dir().join(format!("studio-worktree-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let dir = base.join("proj");
        let g = Git::init(&dir).unwrap();
        for (k, v) in [("user.name", "Test"), ("user.email", "t@example.com"), ("commit.gpgsign", "false"), ("core.autocrlf", "false")] {
            g.run(&["config", k, v]).unwrap();
        }
        std::fs::write(dir.join("a.txt"), "one\n").unwrap();
        g.commit(&["a.txt".into()], "One", "", false).unwrap();

        let path = add(&g, "agent/fix thing".replace(' ', "-").as_str(), None).unwrap();
        assert!(path.ends_with(Path::new("proj.worktrees").join("agent-fix-thing")));
        assert!(path.join("a.txt").exists());
        assert!(belongs(&g, &path));
        assert!(belongs(&g, &dir));
        assert!(!belongs(&g, &base));
        // However the folder is spelled when it comes back from the window.
        assert!(belongs(&g, &base.join("proj.worktrees").join("agent-fix-thing")));
        assert!(belongs(&g, Path::new(&format!("{}/", path.display()))));

        // A worktree's `.git` is a file; what git keeps per repository is still found from there.
        assert!(path.join(".git").is_file());
        assert!(Git::at(&path).status().unwrap().last_fetched.is_none());
        std::fs::write(dir.join(".git").join("FETCH_HEAD"), "").unwrap();
        let in_tree = Git::at(&path).status().unwrap();
        assert!(in_tree.last_fetched.is_some(), "the last fetch is the repository's, not the worktree's");
        assert_eq!(in_tree.branch, "agent/fix-thing");

        // A checkout is found however its folder is spelled, and nothing outside the repository is.
        assert!(paths::same(&find(&g, &path.to_string_lossy()).unwrap().dir, &path));
        assert!(paths::same(&find(&g, &dir.to_string_lossy()).unwrap().dir, &dir));
        assert!(find(&g, &base.to_string_lossy()).is_err());
        assert!(crate::files::read_file(&find(&g, &path.to_string_lossy()).unwrap(), "a.txt").unwrap().text.starts_with("one"));

        std::fs::write(path.join("b.txt"), "two\n").unwrap();
        let trees = list(&g).unwrap();
        assert_eq!(trees.len(), 2);
        assert!(trees[0].is_main && !trees[1].is_main);
        assert_eq!(trees[1].branch.as_deref(), Some("agent/fix-thing"));
        assert_eq!(trees[1].changes, 1);
        assert!(trees[1].landed && !trees[0].landed, "no commit of its own yet: nothing to merge; never the main one");

        // A commit in the worktree is not in the main checkout's branch until it is merged there.
        let tree = Git::at(&path);
        tree.commit(&["b.txt".into()], "Two", "", false).unwrap();
        assert!(!list(&g).unwrap()[1].landed);
        g.run(&["merge", "--no-ff", "-m", "Merge", "agent/fix-thing"]).unwrap();
        assert!(list(&g).unwrap()[1].landed);
        // ...or until the remote's default branch has it (a pull request merged there, then fetched).
        g.run(&["reset", "--hard", "HEAD~1"]).unwrap();
        assert!(!list(&g).unwrap()[1].landed);
        g.run(&["remote", "add", "origin", "https://example.com/x.git"]).unwrap();
        g.run(&["update-ref", "refs/remotes/origin/main", &list(&g).unwrap()[1].head]).unwrap();
        assert!(list(&g).unwrap()[1].landed);
        g.run(&["update-ref", "-d", "refs/remotes/origin/main"]).unwrap();
        g.run(&["remote", "remove", "origin"]).unwrap();
        std::fs::write(path.join("c.txt"), "three\n").unwrap();
        let trees = list(&g).unwrap();
        assert_eq!(trees[1].changes, 1);
        // What `add` returned is, to the character, what `list` shows: the window matches them as strings.
        assert_eq!(trees[1].path, path.to_string_lossy());
        assert!(paths::same(&trees[0].path, &dir));
        for tree in &trees {
            assert_eq!(tree.path.contains('/'), !cfg!(windows), "{} uses the platform's separators", tree.path);
        }

        let p = path.to_string_lossy().to_string();
        assert!(remove(&g, &p, false, false).is_err(), "dirty worktrees need force");
        assert!(remove(&g, &trees[0].path, true, false).is_err(), "never the main checkout");
        remove(&g, &p, true, true).unwrap();
        assert_eq!(list(&g).unwrap().len(), 1);
        assert_eq!(g.branches().unwrap().len(), 1);
        assert!(add(&g, "-bad", None).is_err());

        // A second one, removed by a differently spelled path, as the main checkout sees it.
        let other = add(&g, "topic", None).unwrap();
        remove(&g, &format!("{}/", base.join("proj.worktrees").join("topic").display()), false, true).unwrap();
        assert!(!other.exists());
        assert_eq!(list(&g).unwrap().len(), 1);

        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn folder_names() {
        assert_eq!(slug("agent/fix-the-seek-bug"), "agent-fix-the-seek-bug");
        assert_eq!(slug("release/1.4"), "release-1.4");
        assert_eq!(slug("feature/ünï"), "feature--n", "only ASCII, so the name is the same on every file system");
        // Names Windows cannot create, or would silently rename.
        assert_eq!(slug("con"), "branch-con");
        assert_eq!(slug("NUL.txt"), "branch-NUL.txt");
        assert_eq!(slug("com1"), "branch-com1");
        assert_eq!(slug("common"), "common");
        assert_eq!(slug("wip..."), "wip");
        assert_eq!(slug("///"), "branch");
    }

    #[test]
    fn diff_since_start_includes_uncommitted_and_untracked() {
        let base = std::env::temp_dir().join(format!("studio-attempt-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let dir = base.join("proj");
        let g = Git::init(&dir).unwrap();
        for (k, v) in [("user.name", "Test"), ("user.email", "t@example.com"), ("commit.gpgsign", "false"), ("core.autocrlf", "false")] {
            g.run(&["config", k, v]).unwrap();
        }
        std::fs::write(dir.join("a.txt"), "one\ntwo\nthree\n").unwrap();
        std::fs::write(dir.join("old name.txt"), "a file that will be renamed\nand keeps its text\n").unwrap();
        std::fs::write(dir.join("gone.txt"), "bye\n").unwrap();
        std::fs::write(dir.join(".gitignore"), "*.log\n").unwrap();
        g.commit(&["a.txt".into(), "old name.txt".into(), "gone.txt".into(), ".gitignore".into()], "Start", "", false).unwrap();
        let start = g.run(&["rev-parse", "HEAD"]).unwrap().trim().to_string();

        let path = add(&g, "agent/try", None).unwrap();
        let tree = Git::at(&path);
        assert!(diff_since(&tree, &start).unwrap().files.is_empty(), "a fresh worktree has done nothing");

        // The agent commits one edit...
        std::fs::write(path.join("a.txt"), "one\nTWO\nthree\n").unwrap();
        tree.commit(&["a.txt".into()], "Shout", "", false).unwrap();
        // ...then leaves more behind: an unstaged edit, a staged rename, a deletion, a new file, an ignored one.
        std::fs::write(path.join("a.txt"), "one\nTWO\nthree\nfour\n").unwrap();
        tree.run(&["mv", "old name.txt", "new name.txt"]).unwrap();
        std::fs::remove_file(path.join("gone.txt")).unwrap();
        std::fs::create_dir_all(path.join("src")).unwrap();
        std::fs::write(path.join("src").join("new file.txt"), "brand new\n").unwrap();
        std::fs::write(path.join("debug.log"), "noise\n").unwrap();
        let status = tree.run(&["status", "--porcelain"]).unwrap();

        let d = diff_since(&tree, &start).unwrap();
        assert_eq!(d.base, start);
        assert_ne!(d.head, start);
        assert!(!d.too_large);
        let seen: Vec<(&str, &str)> = d.files.iter().map(|f| (f.path.as_str(), f.status.as_str())).collect();
        assert_eq!(seen, [("a.txt", "modified"), ("gone.txt", "deleted"), ("new name.txt", "renamed"), ("src/new file.txt", "untracked")]);
        let file = |p: &str| d.files.iter().find(|f| f.path == p).unwrap();
        // Committed and uncommitted work on the same file arrive as one diff against the start.
        assert!(file("a.txt").diff.starts_with("diff --git "));
        assert!(file("a.txt").diff.contains("-two\n+TWO\n") && file("a.txt").diff.contains("+four\n"));
        assert!(!file("a.txt").diff.contains("gone.txt"), "each file carries only its own section");
        assert!(file("gone.txt").diff.contains("-bye"));
        assert_eq!(file("new name.txt").old_path.as_deref(), Some("old name.txt"));
        assert!(file("src/new file.txt").diff.contains("+brand new"));
        assert_eq!(tree.run(&["status", "--porcelain"]).unwrap(), status, "comparing changes nothing in the checkout");

        // Without a recorded start, the point where the branch left the main checkout is used.
        assert_eq!(fork_point(&g, &tree).unwrap(), start);
        std::fs::write(dir.join("main.txt"), "meanwhile\n").unwrap();
        g.commit(&["main.txt".into()], "Meanwhile on main", "", false).unwrap();
        assert_eq!(fork_point(&g, &tree).unwrap(), start);
        assert!(diff_since(&tree, "-bad").is_err());
        assert!(diff_since(&tree, "no-such-commit").is_err());

        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn diff_sections() {
        assert!(sections("").is_empty());
        let two = "diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1 +1 @@\n-diff --git a/y b/y\n+z\ndiff --git a/y b/y\nBinary files differ\n";
        let parts = sections(two);
        assert_eq!(parts.len(), 2);
        assert!(parts[0].ends_with("+z\n") && parts[1].starts_with("diff --git a/y"));
    }
}
