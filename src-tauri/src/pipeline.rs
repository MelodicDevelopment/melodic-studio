//! What Studio does itself between a task's Claude turns (`src/services/pipeline.store.ts`): commit and
//! push the agent's work on its own branch, run the project's tests in the agent's worktree, and read
//! the diff its review covers. Every command takes the checkout it works in and refuses one that is not
//! a worktree of the repository; the tests are targets read again from the project files
//! (`targets.rs`), so a command line never comes from the window.

use crate::ai_git::{review_diff, ReviewDiff};
use crate::commands::main_repo;
use crate::error::{AppError, Result};
use crate::git::Git;
use crate::targets::{self, Kind, Target};
use crate::{proc, run, terminal, worktree, AppState};
use serde::Serialize;
use std::collections::HashMap;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Child, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::State;

/// A test run that takes longer than this is stopped and counts as failed.
const TEST_TIMEOUT: Duration = Duration::from_secs(20 * 60);
/// How much of a test run's output is kept: the end, where runners print what failed and the totals.
const KEEP_OUTPUT: usize = 48 * 1024;

/// Test runs in progress, by the key the window gave them, so Stop can end one.
#[derive(Default)]
pub struct Tests(Mutex<HashMap<String, Arc<Mutex<Child>>>>);

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TestRun {
    pub ok: bool,
    /// None when it was stopped, timed out or killed by a signal.
    pub code: Option<i32>,
    /// The end of what it printed, stdout then stderr.
    pub output: String,
    pub command: String,
    pub millis: u64,
    pub timed_out: bool,
    pub stopped: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Committed {
    /// False when there was nothing to commit.
    pub committed: bool,
    pub head: String,
    pub pushed: bool,
    /// Why the push did not happen (no remote, rejected, signed out), in git's words.
    pub push_error: Option<String>,
}

#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct Cleaned {
    pub removed_tree: bool,
    pub deleted_branch: bool,
    /// The remote copies deleted, as `origin/agent/x`.
    pub deleted_remote: Vec<String>,
    /// What could not be done (a push that was refused), in git's words.
    pub problems: Vec<String>,
}

/// The remote has no branch of that name any more (`origin/agent/x`). False when it cannot be asked.
fn remote_gone(git: &Git, name: &str) -> bool {
    let Some((remote, branch)) = name.split_once('/') else { return false };
    git.run(&["ls-remote", "--heads", remote, &format!("refs/heads/{branch}")]).is_ok_and(|out| out.trim().is_empty())
}

/// Clean up after a task: its worktree (with anything uncommitted in it), its branch, and the copies of the
/// branch it pushed. Refuses the main checkout, a branch the main checkout has, and the remote's default branch.
fn clean_up(git: &Git, cwd: &str, branch: &str, keep_remote: bool) -> Result<Cleaned> {
    crate::git::check_ref(branch)?;
    let mut done = Cleaned::default();
    let trees = worktree::entries(git)?;
    if trees.iter().any(|t| t.is_main && t.branch.as_deref() == Some(branch)) {
        return Err(AppError::msg(format!("{branch} is the main checkout's branch, so it is left alone")));
    }
    let defaults: Vec<String> = git.run(&["for-each-ref", "--format=%(symref:short)", "refs/remotes/*/HEAD"]).unwrap_or_default().lines().map(|l| l.trim().to_string()).filter(|l| !l.is_empty()).collect();
    if let Some(tree) = trees.iter().find(|t| !t.is_main && crate::paths::same(&t.path, cwd)) {
        let path = tree.path.clone();
        worktree::remove(git, &path, true, false)?;
        done.removed_tree = true;
    }
    // The remote copies first: once the local branch is gone, nothing says which of them were ours.
    let remotes = git.run(&["for-each-ref", "--format=%(refname:short)", "refs/remotes"]).unwrap_or_default();
    for name in remotes.lines().map(str::trim).filter(|r| r.split_once('/').is_some_and(|(_, b)| !keep_remote && b == branch)) {
        if defaults.iter().any(|d| d == name) {
            continue;
        }
        match git.branch_delete_remote(name) {
            Ok(()) => done.deleted_remote.push(name.to_string()),
            // The host deleted it already (a pull request merged with "delete the branch"): only our copy of the ref is left.
            Err(_) if remote_gone(git, name) => {
                let _ = git.run(&["branch", "-q", "-D", "-r", name]);
            }
            Err(e) => done.problems.push(format!("{name} was not deleted: {e}")),
        }
    }
    if git.run(&["rev-parse", "--verify", "-q", &format!("refs/heads/{branch}")]).is_ok() {
        match git.run(&["branch", "-D", branch]) {
            Ok(_) => done.deleted_branch = true,
            Err(e) => done.problems.push(format!("{branch} was not deleted: {e}")),
        }
    }
    Ok(done)
}

/// How a task's branch was merged for its ship rules (`pipeline_merge`).
#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Merged {
    pub into: String,
    /// The commit `into` is at now.
    pub head: String,
    /// The checkout the merge was made in. None: `into` is checked out nowhere and was moved forward.
    pub at: Option<String>,
}

/// Merge the branch of a task's worktree into `into` (empty: the main checkout's branch) where `into` is
/// checked out, without switching any checkout. It may run with nobody watching, so it leaves nothing half
/// done: a checkout with uncommitted changes is refused, and a merge that conflicts is taken back. A
/// branch that is checked out nowhere is only moved forward, never merged into.
fn merge_into(main: &Git, tree: &Git, into: &str) -> Result<Merged> {
    let trees = worktree::entries(main)?;
    let into = if into.is_empty() { trees.iter().find(|t| t.is_main).and_then(|t| t.branch.clone()).ok_or_else(|| AppError::msg("The main checkout is on no branch, so there is nothing to merge into"))? } else { into.to_string() };
    crate::git::check_ref(&into)?;
    let branch = crate::host_cli::current_branch(tree).ok_or_else(|| AppError::msg("The task's worktree is on no branch"))?;
    crate::git::check_ref(&branch)?;
    if branch == into {
        return Err(AppError::msg(format!("{branch} cannot be merged into itself")));
    }
    if !tree.status()?.files.is_empty() {
        return Err(AppError::msg("The task's worktree has uncommitted changes. Check it again first."));
    }
    let target = format!("refs/heads/{into}");
    let Ok(was) = main.run(&["rev-parse", "--verify", "-q", &target]) else {
        return Err(AppError::msg(format!("There is no local branch {into} to merge into")));
    };
    if let Some(holder) = trees.iter().find(|t| t.branch.as_deref() == Some(into.as_str())) {
        let g = Git::at(&holder.path);
        if !g.status()?.files.is_empty() {
            return Err(AppError::msg(format!("{into} is checked out with uncommitted changes. Commit or stash them, then merge.")));
        }
        if let Err(e) = g.merge(&branch) {
            let _ = g.run(&["merge", "--abort"]);
            return Err(match e {
                AppError::Conflict(paths) => AppError::msg(format!("{branch} does not merge into {into} cleanly: {} conflicted ({}). Nothing was changed; merge it by hand.", paths.len(), paths.iter().take(3).cloned().collect::<Vec<_>>().join(", "))),
                other => other,
            });
        }
        let head = g.run(&["rev-parse", "HEAD"])?.trim().to_string();
        return Ok(Merged { into, head, at: Some(holder.path.clone()) });
    }
    let from = main.run(&["rev-parse", "--verify", "-q", &format!("refs/heads/{branch}")])?.trim().to_string();
    if main.run(&["merge-base", "--is-ancestor", &target, &from]).is_err() {
        return Err(AppError::msg(format!("{into} has commits {branch} does not, and it is checked out nowhere to merge them. Merge it by hand.")));
    }
    main.run(&["update-ref", "-m", "studio: a task shipped", &target, &from, was.trim()])?;
    Ok(Merged { into, head: from, at: None })
}

/// A worktree of repository `id` that is not the main checkout: the only place a task's pipeline works.
fn agent_tree(state: &State<'_, AppState>, id: &str, cwd: &str) -> Result<Git> {
    let (git, _) = main_repo(state, id)?;
    let tree = worktree::entries(&git)?.into_iter().find(|t| crate::paths::same(&t.path, cwd)).ok_or_else(|| AppError::msg("That worktree is not part of this repository"))?;
    if tree.is_main {
        return Err(AppError::msg("A task's steps run in its own worktree, not the main checkout"));
    }
    Ok(Git::at(&tree.path))
}

/// The last `max` bytes of `text`, starting at a line where it can.
fn tail(text: &str, max: usize) -> String {
    if text.len() <= max {
        return text.to_string();
    }
    let mut start = text.len() - max;
    while !text.is_char_boundary(start) {
        start += 1;
    }
    let cut = &text[start..];
    let cut = cut.find('\n').map(|i| &cut[i + 1..]).unwrap_or(cut);
    format!("[… the start of the output was cut]\n{cut}")
}

/// Everything from a pipe, keeping only the end.
fn drain(pipe: Option<impl Read + Send + 'static>) -> std::sync::mpsc::Receiver<String> {
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let mut kept: Vec<u8> = Vec::new();
        if let Some(mut pipe) = pipe {
            let mut buf = [0u8; 8192];
            while let Ok(n) = pipe.read(&mut buf) {
                if n == 0 {
                    break;
                }
                kept.extend_from_slice(&buf[..n]);
                if kept.len() > KEEP_OUTPUT * 2 {
                    kept.drain(..kept.len() - KEEP_OUTPUT);
                }
            }
        }
        let _ = tx.send(String::from_utf8_lossy(&kept).to_string());
    });
    rx
}

/// Run `target` in `checkout` to the end (or the timeout, or Stop), with output captured.
fn run_target(tests: &Tests, key: &str, checkout: &Path, target: &Target) -> Result<TestRun> {
    let dir: PathBuf = run::folder(checkout, target)?;
    let shell = run::program(&dir, target, &[], vec![])?;
    let mut c = proc::command(&shell.program);
    c.current_dir(&dir).args(&shell.args).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
    for name in terminal::CLAUDE_MARKERS {
        c.env_remove(name);
    }
    // Test runners that would otherwise watch for changes (vitest, jest --watch defaults) run once, without colour codes.
    c.env("CI", "true").env("NO_COLOR", "1").env("FORCE_COLOR", "0");
    let started = Instant::now();
    let mut child = c.spawn().map_err(|e| AppError::msg(format!("Could not start {}: {e}", run::command_line(target, &[]))))?;
    let out = drain(child.stdout.take());
    let err = drain(child.stderr.take());
    let child = Arc::new(Mutex::new(child));
    tests.0.lock().unwrap().insert(key.to_string(), child.clone());
    let mut timed_out = false;
    let status = loop {
        {
            let mut c = child.lock().unwrap();
            if let Some(status) = c.try_wait()? {
                break Some(status);
            }
            if started.elapsed() >= TEST_TIMEOUT {
                proc::kill_tree(&mut c);
                let _ = c.wait();
                timed_out = true;
                break None;
            }
        }
        if !tests.0.lock().unwrap().contains_key(key) {
            // Stopped: `test_stop` killed it and took it off the list.
            let _ = child.lock().unwrap().wait();
            break None;
        }
        std::thread::sleep(Duration::from_millis(100));
    };
    let stopped = tests.0.lock().unwrap().remove(key).is_none() && !timed_out;
    let grace = Duration::from_secs(3);
    let stdout = out.recv_timeout(grace).unwrap_or_default();
    let stderr = err.recv_timeout(grace).unwrap_or_default();
    let both = match (stdout.trim().is_empty(), stderr.trim().is_empty()) {
        (false, false) => format!("{}\n{}", stdout.trim_end(), stderr.trim_end()),
        (false, true) => stdout,
        _ => stderr,
    };
    let code = status.and_then(|s| s.code());
    Ok(TestRun {
        ok: status.is_some_and(|s| s.success()),
        code,
        output: tail(both.trim(), KEEP_OUTPUT),
        command: run::command_line(target, &[]),
        millis: started.elapsed().as_millis() as u64,
        timed_out,
        stopped,
    })
}

/// Commit everything in the checkout as the user, then push the branch when there is a remote. Without
/// `push` nothing leaves this machine: a job of the orchestrator's is pushed only once the user says so.
fn commit_and_push(git: &Git, message: &str, push: bool) -> Result<Committed> {
    let paths: Vec<String> = git.status()?.files.into_iter().map(|f| f.path).collect();
    let mut lines = message.trim().splitn(2, '\n');
    let summary = lines.next().unwrap_or("").trim();
    let description = lines.next().unwrap_or("").trim();
    let committed = !paths.is_empty();
    if committed {
        git.commit(&paths, if summary.is_empty() { "Agent work" } else { summary }, description, false)?;
    }
    let head = git.run(&["rev-parse", "HEAD"]).map(|h| h.trim().to_string()).unwrap_or_default();
    if !push {
        return Ok(Committed { committed, head, pushed: false, push_error: None });
    }
    if git.default_remote().is_none() {
        return Ok(Committed { committed, head, pushed: false, push_error: Some("This repository has no remote".into()) });
    }
    match git.push(false) {
        Ok(()) => Ok(Committed { committed, head, pushed: true, push_error: None }),
        Err(e) => Ok(Committed { committed, head, pushed: false, push_error: Some(e.to_string()) }),
    }
}

/// The test targets of the project in an agent's worktree.
#[tauri::command]
pub async fn pipeline_tests(state: State<'_, AppState>, id: String, cwd: String) -> Result<Vec<Target>> {
    let git = agent_tree(&state, &id, &cwd)?;
    Ok(targets::discover(&git.dir).into_iter().filter(|t| t.kind == Kind::Test).collect())
}

/// Run test target `target` in an agent's worktree and answer how it went. `key` is what `pipeline_test_stop` takes.
#[tauri::command]
pub async fn pipeline_test_run(state: State<'_, AppState>, tests: State<'_, Arc<Tests>>, id: String, cwd: String, key: String, target: String) -> Result<TestRun> {
    let git = agent_tree(&state, &id, &cwd)?;
    let checkout = git.dir.clone();
    let target = run::find(&checkout, &target)?;
    if target.kind != Kind::Test {
        return Err(AppError::msg("That target does not run tests"));
    }
    let tests = tests.inner().clone();
    tauri::async_runtime::spawn_blocking(move || run_target(&tests, &key, &checkout, &target)).await.map_err(|e| AppError::msg(e.to_string()))?
}

#[tauri::command]
pub async fn pipeline_test_stop(tests: State<'_, Arc<Tests>>, key: String) -> Result<()> {
    if let Some(child) = tests.0.lock().unwrap().remove(&key) {
        proc::kill_tree(&mut child.lock().unwrap());
    }
    Ok(())
}

/// Commit what the agent changed in its worktree, as the user, and push its branch (unless `push` is false).
#[tauri::command]
pub async fn pipeline_commit(state: State<'_, AppState>, id: String, cwd: String, message: String, push: Option<bool>) -> Result<Committed> {
    let git = agent_tree(&state, &id, &cwd)?;
    tauri::async_runtime::spawn_blocking(move || commit_and_push(&git, &message, push.unwrap_or(true))).await.map_err(|e| AppError::msg(e.to_string()))?
}

/// Push a task's branch as it is, for the user who just approved that. `head` is the commit they were shown:
/// work that has moved since is not what they said yes to.
fn push_as_shown(git: &Git, head: &str) -> Result<()> {
    let now = git.run(&["rev-parse", "HEAD"])?;
    if head.is_empty() || now.trim() != head {
        return Err(AppError::msg("The work has changed since it was checked, so it was not pushed"));
    }
    if git.default_remote().is_none() {
        return Err(AppError::msg("This repository has no remote"));
    }
    git.push(false)
}

#[tauri::command]
pub async fn pipeline_push(state: State<'_, AppState>, id: String, cwd: String, head: String) -> Result<()> {
    let git = agent_tree(&state, &id, &cwd)?;
    tauri::async_runtime::spawn_blocking(move || push_as_shown(&git, &head)).await.map_err(|e| AppError::msg(e.to_string()))?
}

/// After a task was merged, or given up: remove its worktree and delete its branch, here and on the remote
/// (`keep_remote` leaves the pushed copy: deleting it reaches past this machine).
#[tauri::command]
pub async fn pipeline_clean(state: State<'_, AppState>, id: String, cwd: String, branch: String, keep_remote: Option<bool>) -> Result<Cleaned> {
    let (git, _) = main_repo(&state, &id)?;
    tauri::async_runtime::spawn_blocking(move || clean_up(&git, &cwd, &branch, keep_remote.unwrap_or(false))).await.map_err(|e| AppError::msg(e.to_string()))?
}

/// Ship a task as a pull request: the one its branch already has, else a new one into `base` (empty: the
/// default branch). This publishes. It is called from the Ship step's button, or by the repository's
/// ship rules when the user set them to act by themselves.
#[tauri::command]
pub async fn pipeline_pr(state: State<'_, AppState>, id: String, cwd: String, title: String, body: String, base: String, draft: bool) -> Result<crate::host_cli::ShippedPr> {
    let git = agent_tree(&state, &id, &cwd)?;
    tauri::async_runtime::spawn_blocking(move || crate::host_cli::pr_for(&git, &title, &body, base.trim(), draft)).await.map_err(|e| AppError::msg(e.to_string()))?
}

/// Ship a task by merging its branch into `into` (empty: the main checkout's branch), where that is checked out.
#[tauri::command]
pub async fn pipeline_merge(state: State<'_, AppState>, id: String, cwd: String, into: String) -> Result<Merged> {
    let (main, _) = main_repo(&state, &id)?;
    let tree = agent_tree(&state, &id, &cwd)?;
    tauri::async_runtime::spawn_blocking(move || merge_into(&main, &tree, into.trim())).await.map_err(|e| AppError::msg(e.to_string()))?
}

/// What a task's review covers: everything in its worktree since the commit it started from.
#[tauri::command]
pub async fn pipeline_review_diff(state: State<'_, AppState>, id: String, cwd: String, base: Option<String>) -> Result<ReviewDiff> {
    let git = agent_tree(&state, &id, &cwd)?;
    review_diff(&git, "work", base.as_deref())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::targets::Runtime;

    fn scratch(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("studio-pipeline-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn git(dir: &Path, args: &[&str]) {
        let ok = std::process::Command::new("git").current_dir(dir).args(args).status().unwrap().success();
        assert!(ok, "git {args:?}");
    }

    #[test]
    fn a_jobs_work_leaves_only_when_it_is_approved_as_shown() {
        let base = std::env::temp_dir().join(format!("studio-job-{}", crate::investigate::secret()));
        let (remote, main, tree) = (base.join("remote.git"), base.join("app"), base.join("job"));
        std::fs::create_dir_all(&main).unwrap();
        let g = Git::at(&main);
        for args in [&["init", "-q", "--bare", &remote.to_string_lossy()][..], &["init", "-q", "-b", "main"], &["config", "user.name", "t"], &["config", "user.email", "t@t"], &["commit", "-q", "--allow-empty", "-m", "a"], &["remote", "add", "origin", &remote.to_string_lossy()], &["worktree", "add", "-q", "-b", "agent/job", &tree.to_string_lossy()]] {
            g.run(args).unwrap();
        }
        std::fs::write(tree.join("b.txt"), "b\n").unwrap();
        let there = || Git::at(&remote).run(&["branch", "--format=%(refname:short)"]).unwrap().trim().to_string();
        let done = commit_and_push(&Git::at(&tree), "Add b", false).unwrap();
        assert!(done.committed && !done.pushed && done.push_error.is_none());
        assert_eq!(there(), "", "committed, and nothing left");
        assert!(push_as_shown(&Git::at(&tree), "0000000").is_err(), "not the work that was shown");
        assert_eq!(there(), "");
        push_as_shown(&Git::at(&tree), &done.head).unwrap();
        assert_eq!(there(), "agent/job");
        let cleaned = clean_up(&g, &tree.to_string_lossy(), "agent/job", true).unwrap();
        assert!(cleaned.removed_tree && cleaned.deleted_branch && cleaned.deleted_remote.is_empty());
        assert_eq!(there(), "agent/job", "the pushed copy stays");
        std::fs::remove_dir_all(&base).unwrap();
    }

    #[test]
    fn cleans_up_the_worktree_the_branch_and_its_pushed_copy() {
        let root = scratch("clean");
        let (origin, main) = (root.join("origin.git"), root.join("main"));
        git(&root, &["init", "-q", "--bare", "-b", "main", origin.to_str().unwrap()]);
        git(&root, &["clone", "-q", origin.to_str().unwrap(), main.to_str().unwrap()]);
        for (k, v) in [("user.name", "Test"), ("user.email", "test@example.com"), ("core.autocrlf", "false")] {
            git(&main, &["config", k, v]);
        }
        std::fs::write(main.join("a.txt"), "a\n").unwrap();
        git(&main, &["add", "a.txt"]);
        git(&main, &["commit", "-q", "-m", "first"]);
        git(&main, &["push", "-q", "-u", "origin", "main"]);
        let g = Git::at(&main);
        let tree = root.join("tree");
        git(&main, &["worktree", "add", "-q", "-b", "agent/x", tree.to_str().unwrap()]);
        std::fs::write(tree.join("b.txt"), "b\n").unwrap();
        let pushed = commit_and_push(&Git::at(&tree), "Add b", true).unwrap();
        assert!(pushed.pushed, "{:?}", pushed.push_error);
        std::fs::write(tree.join("left.txt"), "uncommitted\n").unwrap();
        assert!(clean_up(&g, tree.to_str().unwrap(), "main", false).is_err(), "the main checkout's branch is refused");
        let done = clean_up(&g, tree.to_str().unwrap(), "agent/x", false).unwrap();
        assert!(done.removed_tree && done.deleted_branch, "{:?}", done.problems);
        assert_eq!(done.deleted_remote, vec!["origin/agent/x".to_string()]);
        assert!(!tree.exists());
        assert!(g.run(&["ls-remote", "--heads", "origin", "agent/x"]).unwrap().trim().is_empty());
        assert!(g.run(&["rev-parse", "--verify", "-q", "refs/heads/agent/x"]).is_err());
        let again = clean_up(&g, tree.to_str().unwrap(), "agent/x", false).unwrap();
        assert!(!again.removed_tree && !again.deleted_branch && again.deleted_remote.is_empty(), "nothing left to do");
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn a_branch_the_host_deleted_already_is_no_problem() {
        let root = scratch("clean-gone");
        let (origin, main) = (root.join("origin.git"), root.join("main"));
        git(&root, &["init", "-q", "--bare", "-b", "main", origin.to_str().unwrap()]);
        git(&root, &["clone", "-q", origin.to_str().unwrap(), main.to_str().unwrap()]);
        for (k, v) in [("user.name", "Test"), ("user.email", "test@example.com"), ("core.autocrlf", "false")] {
            git(&main, &["config", k, v]);
        }
        std::fs::write(main.join("a.txt"), "a\n").unwrap();
        git(&main, &["add", "a.txt"]);
        git(&main, &["commit", "-q", "-m", "first"]);
        git(&main, &["push", "-q", "-u", "origin", "main"]);
        let g = Git::at(&main);
        let tree = root.join("tree");
        git(&main, &["worktree", "add", "-q", "-b", "agent/x", tree.to_str().unwrap()]);
        std::fs::write(tree.join("b.txt"), "b\n").unwrap();
        assert!(commit_and_push(&Git::at(&tree), "Add b", true).unwrap().pushed);
        // As after a squash merge on the host that deleted the branch: gone there, still known here.
        git(&origin, &["update-ref", "-d", "refs/heads/agent/x"]);
        assert!(g.run(&["rev-parse", "--verify", "-q", "refs/remotes/origin/agent/x"]).is_ok());
        let done = clean_up(&g, tree.to_str().unwrap(), "agent/x", false).unwrap();
        assert!(done.problems.is_empty(), "{:?}", done.problems);
        assert!(done.removed_tree && done.deleted_branch);
        assert!(done.deleted_remote.is_empty(), "nothing was deleted there by us");
        assert!(g.run(&["rev-parse", "--verify", "-q", "refs/remotes/origin/agent/x"]).is_err(), "the stale copy of the ref is gone");
        let _ = std::fs::remove_dir_all(&root);
    }

    /// A repository with one commit on `main` and a worktree on `agent/x` that adds `b.txt`.
    fn with_task(name: &str) -> (PathBuf, PathBuf, PathBuf) {
        let root = scratch(name);
        let (main, tree) = (root.join("main"), root.join("tree"));
        std::fs::create_dir_all(&main).unwrap();
        git(&main, &["init", "-q", "-b", "main"]);
        for (k, v) in [("user.name", "Test"), ("user.email", "test@example.com"), ("core.autocrlf", "false")] {
            git(&main, &["config", k, v]);
        }
        std::fs::write(main.join("a.txt"), "a\n").unwrap();
        git(&main, &["add", "a.txt"]);
        git(&main, &["commit", "-q", "-m", "first"]);
        git(&main, &["worktree", "add", "-q", "-b", "agent/x", tree.to_str().unwrap()]);
        std::fs::write(tree.join("b.txt"), "b\n").unwrap();
        git(&tree, &["add", "b.txt"]);
        git(&tree, &["commit", "-q", "-m", "Add b"]);
        (root, main, tree)
    }

    #[test]
    fn merges_a_task_where_its_target_is_checked_out() {
        let (root, main, tree) = with_task("merge");
        let (g, t) = (Git::at(&main), Git::at(&tree));
        assert!(merge_into(&g, &t, "agent/x").is_err(), "not into itself");
        assert!(merge_into(&g, &t, "nope").is_err(), "no such branch");
        assert!(merge_into(&g, &t, "-x").is_err());
        // The target checkout has work in progress: left alone.
        std::fs::write(main.join("a.txt"), "mine\n").unwrap();
        assert!(merge_into(&g, &t, "").unwrap_err().to_string().contains("uncommitted"));
        assert!(!main.join("b.txt").exists());
        git(&main, &["checkout", "-q", "a.txt"]);
        // The task's own worktree has work nothing checked: refused too.
        std::fs::write(tree.join("late.txt"), "late\n").unwrap();
        assert!(merge_into(&g, &t, "main").unwrap_err().to_string().contains("worktree has uncommitted"));
        std::fs::remove_file(tree.join("late.txt")).unwrap();
        // An empty target is the main checkout's branch.
        let done = merge_into(&g, &t, "").unwrap();
        assert_eq!(done.into, "main");
        assert!(crate::paths::same(done.at.as_deref().unwrap(), main.to_str().unwrap()));
        assert!(main.join("b.txt").exists());
        assert_eq!(done.head, g.run(&["rev-parse", "HEAD"]).unwrap().trim());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn a_merge_that_conflicts_is_taken_back() {
        let (root, main, tree) = with_task("conflict");
        std::fs::write(main.join("b.txt"), "theirs\n").unwrap();
        git(&main, &["add", "b.txt"]);
        git(&main, &["commit", "-q", "-m", "Another b"]);
        let (g, t) = (Git::at(&main), Git::at(&tree));
        let before = g.run(&["rev-parse", "HEAD"]).unwrap();
        let said = merge_into(&g, &t, "main").unwrap_err().to_string();
        assert!(said.contains("does not merge into main cleanly") && said.contains("b.txt"), "{said}");
        assert_eq!(g.run(&["rev-parse", "HEAD"]).unwrap(), before);
        assert!(g.status().unwrap().files.is_empty(), "no merge left half done");
        assert!(g.run(&["rev-parse", "--verify", "-q", "MERGE_HEAD"]).is_err());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn a_target_checked_out_nowhere_only_moves_forward() {
        let (root, main, tree) = with_task("forward");
        git(&main, &["branch", "release"]);
        let (g, t) = (Git::at(&main), Git::at(&tree));
        let done = merge_into(&g, &t, "release").unwrap();
        assert!(done.at.is_none());
        assert_eq!(done.head, t.run(&["rev-parse", "HEAD"]).unwrap().trim());
        assert_eq!(g.run(&["rev-parse", "release"]).unwrap().trim(), done.head);
        // One that has gone its own way cannot be merged into without a checkout.
        git(&main, &["branch", "other", "main"]);
        git(&main, &["checkout", "-q", "other"]);
        std::fs::write(main.join("c.txt"), "c\n").unwrap();
        git(&main, &["add", "c.txt"]);
        git(&main, &["commit", "-q", "-m", "c"]);
        git(&main, &["checkout", "-q", "main"]);
        std::fs::write(tree.join("d.txt"), "d\n").unwrap();
        git(&tree, &["add", "d.txt"]);
        git(&tree, &["commit", "-q", "-m", "d"]);
        let was = g.run(&["rev-parse", "other"]).unwrap();
        assert!(merge_into(&g, &t, "other").unwrap_err().to_string().contains("checked out nowhere"));
        assert_eq!(g.run(&["rev-parse", "other"]).unwrap(), was);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn keeps_the_end_of_long_output() {
        let text: String = (0..20_000).map(|i| format!("line {i}\n")).collect();
        let kept = tail(&text, 1000);
        assert!(kept.len() < 1100);
        assert!(kept.starts_with("[… the start of the output was cut]\n"));
        assert!(kept.trim_end().ends_with("line 19999"));
        assert_eq!(tail("short", 1000), "short");
    }

    #[test]
    fn commits_everything_and_says_when_there_is_no_remote() {
        let dir = scratch("commit");
        git(&dir, &["init", "-q", "-b", "main"]);
        git(&dir, &["config", "user.name", "Test"]);
        git(&dir, &["config", "user.email", "test@example.com"]);
        git(&dir, &["config", "core.autocrlf", "false"]);
        std::fs::write(dir.join("a.txt"), "a\n").unwrap();
        git(&dir, &["add", "a.txt"]);
        git(&dir, &["commit", "-q", "-m", "first"]);
        std::fs::write(dir.join("a.txt"), "changed\n").unwrap();
        std::fs::write(dir.join("new.txt"), "new\n").unwrap();
        let g = Git::at(&dir);
        let done = commit_and_push(&g, "Add the new file\n\nAnd change a.", true).unwrap();
        assert!(done.committed);
        assert!(!done.pushed);
        assert_eq!(done.push_error.as_deref(), Some("This repository has no remote"));
        assert!(g.status().unwrap().files.is_empty(), "everything is committed");
        let log = g.run(&["log", "-1", "--format=%s%n%b"]).unwrap();
        assert!(log.starts_with("Add the new file"));
        assert!(log.contains("And change a."));
        let again = commit_and_push(&g, "Nothing", true).unwrap();
        assert!(!again.committed, "nothing left to commit");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn runs_a_target_and_captures_how_it_ended() {
        let dir = scratch("run");
        let target = Target { id: "t".into(), name: "t".into(), group: "g".into(), cwd: String::new(), argv: vec!["git".into(), "--version".into()], kind: Kind::Test, runtime: Runtime::Node, source: String::new() };
        let tests = Tests::default();
        let run = run_target(&tests, "k", &dir, &target).unwrap();
        assert!(run.ok);
        assert_eq!(run.code, Some(0));
        assert!(run.output.contains("git version"));
        assert!(!run.stopped && !run.timed_out);
        let bad = Target { argv: vec!["git".into(), "no-such-command".into()], ..target };
        let run = run_target(&tests, "k2", &dir, &bad).unwrap();
        assert!(!run.ok);
        assert!(run.code.is_some_and(|c| c != 0));
        assert!(tests.0.lock().unwrap().is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
