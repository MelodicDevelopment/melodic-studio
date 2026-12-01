//! What the review keeps between runs, and the checkout a miss is run again in.
//!
//! The memory (checks learned from problems that got past a review, those problems, how each pass
//! does) is one JSON file in the app's data folder, `review-memory.json`. The window owns what is in
//! it (`shared/review.ts`); this only keeps the text and hands it back.
//!
//! Learning from a miss means reviewing again the commit that was reviewed then, not the files as they
//! are now, where the problem may be fixed already. So that commit is checked out, detached, in a
//! folder of the app's cache (`studio-review-replay/<repository>-<commit>`): a worktree of the
//! repository like any other to git and to the commands that check where Claude may run, but left
//! out of the list the window shows. It is removed when the run ends, and leftovers of a run that
//! never ended go when the next one starts.

use crate::commands::main_repo;
use crate::error::{AppError, Result};
use crate::git::Git;
use crate::{paths, worktree, AppState};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use tauri::{AppHandle, Manager, State};

/// More than this is not a memory any more: a list of sentences and counters stays far under it.
const MAX_MEMORY: usize = 4_000_000;
/// The folder replay checkouts live in. Its name is what marks one.
const REPLAYS: &str = "studio-review-replay";

pub struct Memory {
    file: PathBuf,
    /// One write at a time: two saves must not share the temporary file.
    lock: Mutex<()>,
}

impl Memory {
    pub fn at(file: PathBuf) -> Self {
        Memory { file, lock: Mutex::new(()) }
    }
}

/// The memory as it was last saved; `None` when nothing was.
pub fn load(file: &Path) -> Result<Option<String>> {
    match std::fs::read_to_string(file) {
        Ok(text) => Ok(Some(text)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(AppError::msg(format!("{}: {e}", file.display()))),
    }
}

/// Written beside the file and moved over it, so a crash half way leaves the last good copy.
pub fn save(memory: &Memory, text: &str) -> Result<()> {
    if text.len() > MAX_MEMORY {
        return Err(AppError::msg("The review's memory has grown too large to save"));
    }
    let _one = memory.lock.lock().unwrap_or_else(|e| e.into_inner());
    let said = |e: std::io::Error| AppError::msg(format!("{}: {e}", memory.file.display()));
    if let Some(dir) = memory.file.parent() {
        std::fs::create_dir_all(dir).map_err(said)?;
    }
    let temp = memory.file.with_extension("json.tmp");
    let written = std::fs::write(&temp, text).and_then(|()| std::fs::rename(&temp, &memory.file));
    if written.is_err() {
        let _ = std::fs::remove_file(&temp);
    }
    written.map_err(said)
}

/// Is this checkout one a miss is run again in? Such a one is never shown in the window.
pub fn is_replay(path: &str) -> bool {
    Path::new(path).components().any(|c| c.as_os_str() == REPLAYS)
}

/// Remove every replay checkout of this repository: what a run that never ended left behind.
fn sweep(git: &Git) {
    for tree in worktree::entries(git).unwrap_or_default() {
        if !tree.is_main && is_replay(&tree.path) {
            let _ = git.run(&["worktree", "remove", "--force", &tree.path]);
        }
    }
    // One whose folder is gone already (a cache that was emptied) is only a note in git's own files.
    let _ = git.run(&["worktree", "prune"]);
}

/// Check `commit` out, detached, under `cache`, and answer the folder as git spells it.
pub fn replay_open(git: &Git, cache: &Path, commit: &str) -> Result<String> {
    if !(7..=64).contains(&commit.len()) || !commit.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(AppError::msg("That is not a commit"));
    }
    let commit = git.run(&["rev-parse", "--verify", "-q", &format!("{commit}^{{commit}}")]).map_err(|_| AppError::msg("That commit is not in this repository any more"))?.trim().to_string();
    sweep(git);
    let name: String = git.dir.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default().chars().filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_').take(40).collect();
    let dest = cache.join(REPLAYS).join(format!("{}-{}", if name.is_empty() { "repository" } else { &name }, &commit[..12.min(commit.len())]));
    if dest.exists() {
        std::fs::remove_dir_all(&dest)?;
    }
    if let Some(dir) = dest.parent() {
        std::fs::create_dir_all(dir)?;
    }
    git.run(&["worktree", "add", "-q", "--detach", &dest.to_string_lossy(), &commit])?;
    // Git's own name for it, so it matches what the other commands compare a folder with.
    let listed = worktree::entries(git).ok().and_then(|trees| trees.into_iter().find(|t| paths::same(&t.path, &dest)));
    Ok(listed.map(|t| t.path).unwrap_or_else(|| paths::native(&dest).to_string_lossy().to_string()))
}

/// Remove a replay checkout. Anything that is not one is refused: this deletes a folder.
pub fn replay_close(git: &Git, path: &str) -> Result<()> {
    if !is_replay(path) {
        return Err(AppError::msg("That is not a checkout the review made"));
    }
    let Some(tree) = worktree::entries(git)?.into_iter().find(|t| !t.is_main && paths::same(&t.path, path)) else {
        return Ok(()); // gone already
    };
    git.run(&["worktree", "remove", "--force", &tree.path])?;
    Ok(())
}

// ---- commands ---------------------------------------------------------------

#[tauri::command]
pub async fn review_memory_load(memory: State<'_, Memory>) -> Result<Option<String>> {
    load(&memory.file)
}

#[tauri::command]
pub async fn review_memory_save(memory: State<'_, Memory>, text: String) -> Result<()> {
    save(&memory, &text)
}

#[tauri::command]
pub async fn review_replay_open(app: AppHandle, state: State<'_, AppState>, id: String, commit: String) -> Result<String> {
    let (git, _) = main_repo(&state, &id)?;
    let cache = app.path().app_cache_dir().map_err(|e| AppError::msg(e.to_string()))?;
    tauri::async_runtime::spawn_blocking(move || replay_open(&git, &cache, &commit)).await.map_err(|e| AppError::msg(e.to_string()))?
}

#[tauri::command]
pub async fn review_replay_close(state: State<'_, AppState>, id: String, path: String) -> Result<()> {
    let (git, _) = main_repo(&state, &id)?;
    tauri::async_runtime::spawn_blocking(move || replay_close(&git, &path)).await.map_err(|e| AppError::msg(e.to_string()))?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("studio-review-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn repository(root: &Path) -> (Git, String, String) {
        let dir = root.join("proj");
        let g = Git::init(&dir).unwrap();
        for (k, v) in [("user.name", "Test"), ("user.email", "t@example.com"), ("commit.gpgsign", "false"), ("core.autocrlf", "false")] {
            g.run(&["config", k, v]).unwrap();
        }
        std::fs::write(dir.join("a.txt"), "as reviewed\n").unwrap();
        g.run(&["add", "-A"]).unwrap();
        g.run(&["commit", "-q", "-m", "the work"]).unwrap();
        let reviewed = g.run(&["rev-parse", "HEAD"]).unwrap().trim().to_string();
        std::fs::write(dir.join("a.txt"), "fixed since\n").unwrap();
        g.run(&["commit", "-q", "-am", "the fix"]).unwrap();
        let fixed = g.run(&["rev-parse", "HEAD"]).unwrap().trim().to_string();
        (g, reviewed, fixed)
    }

    #[test]
    fn memory_is_kept_and_read_back() {
        let root = scratch("memory");
        let memory = Memory::at(root.join("data").join("review-memory.json"));
        assert_eq!(load(&memory.file).unwrap(), None);
        save(&memory, "{\"version\":1}").unwrap();
        save(&memory, "{\"version\":1,\"reviews\":2}").unwrap();
        assert_eq!(load(&memory.file).unwrap().as_deref(), Some("{\"version\":1,\"reviews\":2}"));
        assert!(!memory.file.with_extension("json.tmp").exists());
        assert!(save(&memory, &"x".repeat(MAX_MEMORY + 1)).is_err());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn a_miss_is_run_again_on_the_commit_that_was_reviewed() {
        let root = scratch("replay");
        let (g, reviewed, _) = repository(&root);
        let cache = root.join("cache");
        let path = replay_open(&g, &cache, &reviewed).unwrap();
        assert!(is_replay(&path));
        // The files as they were reviewed, not as they are now.
        assert_eq!(std::fs::read_to_string(Path::new(&path).join("a.txt")).unwrap(), "as reviewed\n");
        assert_eq!(std::fs::read_to_string(g.dir.join("a.txt")).unwrap(), "fixed since\n");
        // A checkout of the repository to the commands that check where Claude may run.
        assert!(worktree::belongs(&g, Path::new(&path)));
        assert_eq!(worktree::find(&g, &path).unwrap().run(&["rev-parse", "HEAD"]).unwrap().trim(), reviewed);
        replay_close(&g, &path).unwrap();
        assert!(!Path::new(&path).exists());
        assert!(!worktree::belongs(&g, Path::new(&path)));
        replay_close(&g, &path).unwrap(); // a second time is nothing
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn leftovers_go_when_the_next_run_starts_and_nothing_else_is_ever_removed() {
        let root = scratch("sweep");
        let (g, reviewed, fixed) = repository(&root);
        let cache = root.join("cache");
        let first = replay_open(&g, &cache, &reviewed).unwrap();
        let own = worktree::add(&g, "agent/keep", None).unwrap();
        let second = replay_open(&g, &cache, &fixed[..10]).unwrap();
        assert!(!Path::new(&first).exists());
        assert!(Path::new(&second).exists());
        assert!(own.exists());
        // The user's own worktree is not the review's to remove, and neither is the main checkout.
        assert!(replay_close(&g, &own.to_string_lossy()).is_err());
        assert!(replay_close(&g, &g.dir.to_string_lossy()).is_err());
        assert!(own.exists());
        assert!(replay_open(&g, &cache, "--force").is_err());
        assert!(replay_open(&g, &cache, "0123456789abcdef").is_err());
        replay_close(&g, &second).unwrap();
        let _ = std::fs::remove_dir_all(&root);
    }
}
