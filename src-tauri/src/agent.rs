//! AI agent sessions: Claude Code run headless inside a checkout of a registered
//! repository. We do not reimplement the agent; we start the user's own `claude`
//! CLI, stream its JSON events to the window, and let the session id carry the
//! conversation between turns.

use crate::commands::main_repo;
use crate::error::{AppError, Result};
use crate::worktree;
use crate::AppState;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read, Write};
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use tauri::{Emitter, State};

#[derive(Default)]
pub struct Agents {
    running: Mutex<HashMap<String, Arc<Mutex<Child>>>>,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct AgentEvent {
    key: String,
    event: serde_json::Value,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct AgentDone {
    key: String,
    ok: bool,
    error: String,
}

/// Extras for one turn. Everything is optional; an agent session sends none of it.
#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct RunOptions {
    /// Permission rules to pre-approve (`Read`, `Bash(git log:*)`). An empty list means no tools at all.
    pub tools: Option<Vec<String>>,
    /// A model alias or id (`haiku`, `sonnet`, `opus`).
    pub model: Option<String>,
    /// A one-shot question: skip MCP servers and skills so it starts fast, and keep no session.
    pub quick: bool,
    /// Skip MCP servers and skills like `quick`, but keep the session so the next turn can resume it.
    pub lean: bool,
    /// The built-in tools Claude can see at all (`Read`, `Grep`). None leaves the usual set. This is
    /// what makes a read-only session read-only whatever the user's own settings allow.
    pub builtin: Option<Vec<String>>,
    /// The turn belongs to an investigation: it gets Studio's own tools for running the app
    /// (`investigate.rs`) and none of the user's settings, so nothing else can start it.
    pub investigate: Option<Investigate>,
    /// Images the user attached to this message, by their names in the session's folder (`history.rs`).
    pub images: Vec<String>,
    /// Any other files the user attached to this message. Claude is told where each is and reads it itself.
    pub files: Vec<Attached>,
    /// A task's turn: Claude ends it with a brief (`BRIEF_RULES`), which the window takes out of the reply.
    pub brief: bool,
    /// The turn runs in a worktree made for the task, which has only what git tracks: Claude is told it
    /// may install the project's dependencies there (`INSTALL_NOTE`). The window sends the rules that allow it.
    pub installs: bool,
    /// A job's worker, started by the orchestrator: none of the user's settings, only the tools and rules
    /// given here, and nothing leaves this machine (`DENIED`, `block_push`). In place of the brief it ends with a report.
    pub locked: bool,
    /// The turn is an orchestrator's: it gets the tools of `orchestrator.rs` and none of the user's settings.
    pub orchestrate: bool,
}

/// What a task is told about its replies, appended to Claude Code's own system prompt every turn
/// (`--append-system-prompt`; a resumed session does not keep it). The window parses the block in
/// `src/shared/brief.ts`; change both together. One line with no quotes, `%` or `|`, because on
/// Windows `claude` is a `.cmd` shim and this is an argument to it.
pub const BRIEF_RULES: &str = "You are running inside Melodic Studio, a desktop app where one person follows several coding agents at once and often reads only a short brief of each turn. \
Keep every reply short: lead with the outcome in a sentence or two, then only what the person needs to act on or decide; no recap of each step, no restating the task. \
End the last message of every turn with a fenced code block that opens with exactly ```brief (the word brief, not text) and holds these lines and nothing else: \
`title:` a name for the whole task in at most six words, the same every turn unless the task itself changed; \
`did:` what this turn did or found, one plain sentence of at most 25 words; \
`needs:` what the person must do or decide next, one sentence, or the single word nothing; \
and only when needs is a question with two or three obvious short answers, one `choice:` line per answer, each at most five words, worded so it can be sent back to you as the reply.";

/// What a job's worker is told instead of `BRIEF_RULES`, under the same limits. The block keeps the brief's name and
/// lines and adds the report's, so the window has one parser (`src/shared/brief.ts`); change both together.
pub const REPORT_RULES: &str = "You are a worker on one job inside Melodic Studio. An orchestrator wrote your brief and one person decides. \
Before anything else in your first turn, read CLAUDE.md at the top of the repository if there is one and follow it. \
Nothing may leave this machine: never push, publish, deploy or send anything; such commands are blocked, so do not look for a way around it. \
Stop and report, instead of pushing on, when you need a product decision, when the same approach has failed twice, or when the work turns out larger than the brief. \
Keep every reply short and lead with the outcome. \
End the last message of every turn with a fenced code block that opens with exactly ```brief (the word brief, not text) and holds these lines and nothing else: \
`title:` the name of the job; \
`job:` the name of the job; \
`state:` one of working (this step is finished and more of the job is left), blocked (you wait on something that is not the person, say what in needs), needs-me (the person must decide or do something) or done (everything the brief asks for is done); \
`did:` what you changed, one plain sentence of at most 25 words; \
one `check:` line for each check you ran yourself and its result, or `check: none`; \
`untested:` what nobody has checked, or nothing; \
`needs:` what is needed next and from whom, one sentence, or the single word nothing; \
and only when needs is a question with two or three obvious short answers, one `choice:` line per answer, each at most five words. \
Never write done on a guess.";

/// What a task in a worktree of its own is told about missing dependencies, appended like `BRIEF_RULES`
/// and under the same limits (one line, no quotes, `%` or `|`). The commands it names are the ones the
/// window pre-approves (`INSTALL_RULES` in ai-prompts.ts); change both together. Without it Claude saw the
/// tests fail on a missing `vitest` four fixes in a row and would not install anything (Rick, 2026-12-11).
pub const INSTALL_NOTE: &str = "This checkout is a git worktree made for this task and holds only what git tracks, so what the project installs (node_modules, vendor) may be missing. When a command, a build or the tests of the project need it, install it yourself with the install command of the project, without asking: that is part of the work and is approved here. Approved are npm ci, npm install, pnpm install, yarn install, bun install and composer install; for a package in a subfolder name the folder (npm ci --prefix engine), and give the command a timeout of several minutes. If the install itself fails, for example on a private registry that wants a sign-in, stop and say so in needs.";

/// More than this in one message is refused: so many images, and so many attachments in all.
const MAX_IMAGES: usize = 10;

/// A file attached to a message that is not an image.
#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct Attached {
    /// Its name in the session's folder (`history.rs`), which is ours.
    pub name: String,
    /// What the user's file is called. Only ever said to Claude and shown as text.
    pub label: String,
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct Investigate {
    /// The run target the error came from, when it came from one.
    pub target: Option<String>,
}

/// What a locked turn (`RunOptions.locked`) may never run, whatever else allows it: anything that pushes,
/// publishes, deploys or sends. These stop Claude's own commands. What a command it may run starts in turn
/// (an install script) is stopped by `block_push`.
const DENIED: &[&str] = &["git push", "git remote", "git config", "git send-email", "gh", "glab", "az", "acli", "aws", "gcloud", "kubectl", "helm", "terraform", "vercel", "netlify", "fly", "heroku", "firebase", "wrangler", "docker push", "npm publish", "pnpm publish", "yarn publish", "yarn npm publish", "bun publish", "cargo publish", "dotnet nuget push", "ssh", "scp", "rsync", "curl", "wget"];

/// Make every push in this process, and in everything it starts, fail: git sends pushes to an address that does
/// not exist. Checked with 2.1.358, where `npm install` ran a postinstall script that pushed in spite of the
/// rules above, and did not with this. Fetches still work. A remote with a push address of its own is not
/// rewritten by git, so there every network transport is refused instead.
fn block_push(c: &mut Command, own_push_url: bool) {
    let n: usize = std::env::var("GIT_CONFIG_COUNT").ok().and_then(|v| v.parse().ok()).unwrap_or(0);
    c.env("GIT_CONFIG_COUNT", (n + 1).to_string());
    c.env(format!("GIT_CONFIG_KEY_{n}"), "url.studio-push-needs-approval://.pushInsteadOf");
    c.env(format!("GIT_CONFIG_VALUE_{n}"), "");
    if own_push_url {
        c.env("GIT_ALLOW_PROTOCOL", "none");
    }
}

fn plain(s: &str, extra: &str) -> bool {
    !s.is_empty() && s.chars().all(|ch| ch.is_ascii_alphanumeric() || extra.contains(ch))
}

/// The command line for one turn (everything after `claude`). The prompt is not on it.
/// `mcp` is the `--mcp-config` file of an investigation's turn;
/// `attached` is the folder of the files attached to the session's messages, which Claude may then read.
fn turn_args(mode: &str, resume: Option<&str>, options: &RunOptions, mcp: Option<&str>, attached: Option<&str>) -> Result<Vec<String>> {
    if !matches!(mode, "default" | "plan" | "acceptEdits" | "bypassPermissions") {
        return Err(AppError::msg("Unknown permission mode"));
    }
    let mut args: Vec<String> = ["-p", "--output-format", "stream-json", "--verbose", "--permission-mode", mode].map(String::from).to_vec();
    if let Some(session) = resume.filter(|s| plain(s, "-") && !s.starts_with('-')) {
        args.extend(["--resume".to_string(), session.to_string()]);
    }
    if let Some(folder) = attached {
        // Outside the checkout nothing is read without this (checked with 2.1.340, also with `--restricted`
        // and with `--tools`). The option takes every argument up to the next option, and one always follows
        // or none does: the prompt is on stdin.
        args.extend(["--add-dir".to_string(), folder.to_string()]);
    }
    if !options.images.is_empty() {
        // The message is then one line of JSON on stdin, which is the only way an image gets in (checked with 2.1.329).
        args.extend(["--input-format", "stream-json"].map(String::from));
    }
    if options.locked && mode == "bypassPermissions" {
        return Err(AppError::msg("A job's worker cannot run in full auto"));
    }
    if options.locked && (options.builtin.is_none() || options.tools.is_none()) {
        return Err(AppError::msg("A job's worker is told exactly which tools it has"));
    }
    if let Some(config) = mcp {
        // Restricted: the user's own settings (their allow rules, their hooks) do not apply, so what the
        // session may run is exactly the rules below. Its only MCP server is ours.
        args.extend(["--restricted", "--strict-mcp-config", "--mcp-config", config, "--disable-slash-commands"].map(String::from));
    } else if options.locked {
        args.extend(["--restricted", "--strict-mcp-config", "--disable-slash-commands"].map(String::from));
    } else if options.quick || options.lean {
        args.extend(["--strict-mcp-config", "--disable-slash-commands"].map(String::from));
    }
    if options.quick {
        args.push("--no-session-persistence".into());
    }
    if let Some(model) = options.model.as_deref().filter(|m| plain(m, "-._[]")) {
        args.extend(["--model".to_string(), model.to_string()]);
    }
    // One option for both: given twice, only the last would count.
    let told: Vec<&str> = [(options.brief && !options.locked, BRIEF_RULES), (options.brief && options.locked, REPORT_RULES), (options.installs, INSTALL_NOTE)].into_iter().filter(|(on, _)| *on).map(|(_, text)| text).collect();
    if !told.is_empty() {
        args.extend(["--append-system-prompt".to_string(), told.join(" ")]);
    }
    match (options.builtin.as_deref(), options.tools.as_deref()) {
        (Some(names), _) => {
            if names.iter().any(|n| !plain(n, "_")) {
                return Err(AppError::msg("Invalid tool name"));
            }
            args.extend(["--tools".to_string(), names.join(",")]);
        }
        (None, Some([])) => args.extend(["--tools".to_string(), String::new()]),
        _ => {}
    }
    if options.locked {
        args.push("--disallowedTools".into());
        args.extend(DENIED.iter().map(|command| format!("Bash({command}:*)")));
    }
    // Last, like the list above, because each option takes every argument up to the next one.
    if let Some(rules) = options.tools.as_deref().filter(|r| !r.is_empty()) {
        if rules.iter().any(|r| r.is_empty() || r.starts_with('-')) {
            return Err(AppError::msg("Invalid tool rule"));
        }
        args.push("--allowedTools".into());
        args.extend(rules.iter().cloned());
    }
    Ok(args)
}

/// What goes in on stdin for a turn: the prompt as it is, or with images one user message as a
/// line of JSON, the images first and then the text (which may be empty).
fn turn_input(prompt: &str, images: &[(&str, Vec<u8>)]) -> Vec<u8> {
    if images.is_empty() {
        return prompt.as_bytes().to_vec();
    }
    use base64::Engine;
    let mut content: Vec<serde_json::Value> = images
        .iter()
        .map(|(media_type, bytes)| serde_json::json!({ "type": "image", "source": { "type": "base64", "media_type": media_type, "data": base64::engine::general_purpose::STANDARD.encode(bytes) } }))
        .collect();
    if !prompt.trim().is_empty() {
        content.push(serde_json::json!({ "type": "text", "text": prompt }));
    }
    let mut line = serde_json::json!({ "type": "user", "message": { "role": "user", "content": content } }).to_string().into_bytes();
    line.push(b'\n');
    line
}

/// What a message says of the files attached to it, after the user's own words: what each is
/// called and where it is. The names are the user's, so they are cut to one plain line each.
fn files_note(files: &[(String, std::path::PathBuf)]) -> String {
    if files.is_empty() {
        return String::new();
    }
    let one = files.len() == 1;
    let it = if one { "it" } else { "them" };
    let mut note = format!(
        "\n\n[The user attached {} to this message. {} outside the repository, to read only: read {} with the Read tool before you answer, never change {}, and do not copy {} into the repository unless asked to.]",
        if one { "a file".to_string() } else { format!("{} files", files.len()) },
        if one { "It is a copy kept" } else { "They are copies kept" },
        it,
        it,
        it,
    );
    for (label, path) in files {
        let label: String = label.chars().filter(|c| !c.is_control()).take(120).collect();
        note.push_str(&format!("\n- {}: {}", if label.trim().is_empty() { "file" } else { label.trim() }, path.display()));
    }
    note
}

fn claude() -> Command {
    let mut c = crate::proc::command("claude");
    // Started from inside another Claude Code session these would make the child think it is nested.
    for name in crate::terminal::CLAUDE_MARKERS {
        c.env_remove(name);
    }
    // `claude -p` counts as the SDK, where the Artifact tool is off unless this is set (checked with 2.1.327).
    // The user's own `enableArtifact: false` still wins, and so does their own CLAUDE_CODE_ARTIFACT.
    if std::env::var_os(ARTIFACT_ENV).is_none() {
        c.env(ARTIFACT_ENV, "1");
    }
    c
}

const ARTIFACT_ENV: &str = "CLAUDE_CODE_ARTIFACT";

/// The installed Claude Code version, or None when the CLI is not on PATH.
#[tauri::command]
pub async fn agent_available() -> Result<Option<String>> {
    Ok(claude().arg("--version").output().ok().filter(|o| o.status.success()).map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string()))
}

/// Only the events the transcript shows; hooks, rate-limit and token ticks are noise.
fn wanted(event: &serde_json::Value) -> bool {
    match event.get("type").and_then(|t| t.as_str()) {
        Some("assistant") | Some("user") | Some("result") => true,
        Some("system") => event.get("subtype").and_then(|s| s.as_str()) == Some("init"),
        _ => false,
    }
}

/// Run one turn. `key` names the session in the UI; `resume` is Claude's own
/// session id from an earlier turn. `mode` is a Claude Code permission mode.
#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn agent_start(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    agents: State<'_, Agents>,
    history: State<'_, crate::history::History>,
    id: String,
    cwd: String,
    key: String,
    prompt: String,
    mode: String,
    resume: Option<String>,
    options: Option<RunOptions>,
) -> Result<()> {
    let mut options = options.unwrap_or_default();
    if options.investigate.is_some() {
        // Our own tools ask the user themselves, so Claude Code does not have to.
        options.tools.get_or_insert_with(Vec::new).extend(crate::investigate::tool_rules());
    }
    if options.orchestrate {
        options.tools.get_or_insert_with(Vec::new).extend(crate::orchestrator::tool_rules());
    }
    let (git, _) = main_repo(&state, &id)?;
    if !worktree::belongs(&git, Path::new(&cwd)) {
        return Err(AppError::msg("Agents can only run inside this repository or one of its worktrees"));
    }
    let mcp = match &options.investigate {
        // The user's own checkout is never what an investigation edits or runs.
        Some(_) if crate::paths::same(&cwd, &git.dir) => return Err(AppError::msg("An investigation works in a worktree of its own")),
        Some(investigation) => Some(crate::investigate::prepare(&app, &key, Path::new(&cwd), investigation.target.clone())?),
        None if options.orchestrate => Some(crate::orchestrator::prepare(&app, &key)?),
        None => None,
    };
    if options.locked && crate::paths::same(&cwd, &git.dir) {
        return Err(AppError::msg("A job works in a worktree of its own"));
    }
    if prompt.trim().is_empty() && options.images.is_empty() && options.files.is_empty() {
        return Err(AppError::msg("Give the agent something to do"));
    }
    if options.images.len() + options.files.len() > MAX_IMAGES {
        return Err(AppError::msg(format!("A message takes {MAX_IMAGES} attachments at most")));
    }
    // The other files it attached, saved by the window like the images: Claude gets their places, not their bytes.
    let mut files = Vec::new();
    for file in &options.files {
        files.push((file.label.clone(), crate::history::file_path(&history.dir, &key, &file.name)?));
    }
    let prompt = if files.is_empty() { prompt } else { format!("{}{}", prompt.trim_end(), files_note(&files)) };
    // Every turn of a session that was ever sent a file may read its folder: a later message can be about the same file.
    let attached = crate::history::files_dir(&history.dir, &key);
    let args = turn_args(&mode, resume.as_deref(), &options, mcp.as_ref().map(|file| file.to_string_lossy()).as_deref(), attached.as_ref().map(|folder| folder.to_string_lossy()).as_deref())?;
    // The session's own images, which the window saved before it asked for the turn.
    let mut images = Vec::new();
    for name in &options.images {
        images.push((crate::history::media_type(name)?, crate::history::image_read(&history.dir, &key, name)?));
    }
    let input = turn_input(&prompt, &images);
    drop(images);
    if agents.running.lock().unwrap().contains_key(&key) {
        return Err(AppError::msg("This agent is still working"));
    }

    let mut c = claude();
    c.current_dir(&cwd).args(args);
    if options.locked {
        block_push(&mut c, git.run(&["config", "--get-regexp", r"^remote\..*\.pushurl$"]).is_ok_and(|out| !out.trim().is_empty()));
    }
    let investigating = options.investigate.is_some();
    if investigating {
        // A tool of ours waits for the user's answer, which can take as long as the user does.
        c.env("MCP_TOOL_TIMEOUT", "3600000");
    }
    c.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
    let mut child = c.spawn().map_err(|e| AppError::msg(format!("Could not start Claude Code: {e}. Is the `claude` CLI installed?")))?;

    // The prompt goes in on stdin so nothing in it can be read as a command-line option. From a thread
    // of its own: with images it is megabytes, and Claude Code may write before it has read it all.
    if let Some(mut stdin) = child.stdin.take() {
        std::thread::spawn(move || {
            let _ = stdin.write_all(&input);
        });
    }
    let stdout = child.stdout.take().ok_or_else(|| AppError::msg("No output from Claude Code"))?;
    let mut stderr = child.stderr.take();
    let child = Arc::new(Mutex::new(child));
    agents.running.lock().unwrap().insert(key.clone(), child.clone());

    let errors = std::thread::spawn(move || {
        let mut text = String::new();
        if let Some(pipe) = stderr.as_mut() {
            let _ = pipe.read_to_string(&mut text);
        }
        text
    });

    let app2 = app.clone();
    std::thread::spawn(move || {
        use tauri::Manager;
        for line in BufReader::new(stdout).lines().map_while(|l| l.ok()) {
            if let Ok(event) = serde_json::from_str::<serde_json::Value>(&line) {
                if wanted(&event) {
                    let _ = app2.emit("agent-event", AgentEvent { key: key.clone(), event });
                }
            }
        }
        let ok = child.lock().unwrap().wait().map(|s| s.success()).unwrap_or(false);
        let error = errors.join().unwrap_or_default();
        if investigating {
            // The app it started does not outlive the turn, and nothing keeps waiting for an answer.
            crate::investigate::turn_ended(&app2, &key);
        }
        app2.state::<Agents>().running.lock().unwrap().remove(&key);
        let tail: String = error.trim().chars().rev().take(600).collect::<Vec<_>>().into_iter().rev().collect();
        let _ = app2.emit("agent-done", AgentDone { key, ok, error: tail });
    });
    Ok(())
}

#[tauri::command]
pub async fn agent_stop(agents: State<'_, Agents>, key: String) -> Result<()> {
    if let Some(child) = agents.running.lock().unwrap().get(&key) {
        // The whole tree: on Windows `claude` is a .cmd shim, and killing that leaves node running.
        crate::proc::kill_tree(&mut child.lock().unwrap());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args(mode: &str, resume: Option<&str>, options: RunOptions) -> Vec<String> {
        turn_args(mode, resume, &options, None, None).unwrap()
    }

    #[test]
    fn command_line() {
        let base = ["-p", "--output-format", "stream-json", "--verbose", "--permission-mode"];
        assert_eq!(args("acceptEdits", None, RunOptions::default()), [&base[..], &["acceptEdits"]].concat());
        assert_eq!(args("plan", Some("abc-123"), RunOptions::default())[6..], ["--resume", "abc-123"]);
        assert_eq!(args("plan", Some("--evil"), RunOptions::default()).len(), 6, "a session id that could be read as an option is dropped");
        assert!(turn_args("yolo", None, &RunOptions::default(), None, None).is_err());

        // A one-shot question: no MCP, no skills, no session, no tools.
        let quick = args("default", None, RunOptions { quick: true, tools: Some(vec![]), model: Some("haiku".into()), ..Default::default() });
        assert_eq!(quick[6..], ["--strict-mcp-config", "--disable-slash-commands", "--no-session-persistence", "--model", "haiku", "--tools", ""]);

        // A read-only chat: starts as fast, keeps its session, sees only the tools it is allowed.
        let rules = vec!["Read".to_string(), "Bash(git log:*)".to_string()];
        let ask = args("default", Some("s1"), RunOptions { lean: true, tools: Some(rules), builtin: Some(vec!["Read".into(), "Bash".into()]), ..Default::default() });
        assert_eq!(ask[6..], ["--resume", "s1", "--strict-mcp-config", "--disable-slash-commands", "--tools", "Read,Bash", "--allowedTools", "Read", "Bash(git log:*)"]);
        assert!(!ask.contains(&"--no-session-persistence".to_string()));

        // An investigation: none of the user's settings, only our MCP server, then its own tools and rules.
        let rules = vec!["Edit".to_string(), "Bash(dotnet build:*)".to_string(), "mcp__studio__run_target".to_string()];
        let investigate = turn_args("acceptEdits", Some("s2"), &RunOptions { tools: Some(rules), builtin: Some(vec!["Edit".into(), "Bash".into()]), investigate: Some(Investigate::default()), ..Default::default() }, Some("/cache/x.json"), None).unwrap();
        assert_eq!(investigate[6..], ["--resume", "s2", "--restricted", "--strict-mcp-config", "--mcp-config", "/cache/x.json", "--disable-slash-commands", "--tools", "Edit,Bash", "--allowedTools", "Edit", "Bash(dotnet build:*)", "mcp__studio__run_target"]);

        // Images: the message goes in as JSON, and the rules still come last.
        let seen = args("acceptEdits", Some("s3"), RunOptions { images: vec!["a.png".into()], tools: Some(vec!["Read".into()]), ..Default::default() });
        assert_eq!(seen[6..], ["--resume", "s3", "--input-format", "stream-json", "--allowedTools", "Read"]);

        // A session with attached files may read their folder, and the next argument is always an option.
        let reads = turn_args("default", Some("s5"), &RunOptions { lean: true, tools: Some(vec!["Read".into()]), builtin: Some(vec!["Read".into()]), ..Default::default() }, None, Some("/data/agent sessions/s5.files")).unwrap();
        assert_eq!(reads[6..], ["--resume", "s5", "--add-dir", "/data/agent sessions/s5.files", "--strict-mcp-config", "--disable-slash-commands", "--tools", "Read", "--allowedTools", "Read"]);
        let alone = turn_args("acceptEdits", None, &RunOptions::default(), None, Some("/data/s6.files")).unwrap();
        assert_eq!(alone[6..], ["--add-dir", "/data/s6.files"]);

        assert!(turn_args("default", None, &RunOptions { tools: Some(vec!["--dangerously-skip-permissions".into()]), ..Default::default() }, None, None).is_err());
        let briefed = args("acceptEdits", Some("s4"), RunOptions { brief: true, tools: Some(vec!["Read".into()]), ..Default::default() });
        let at = briefed.iter().position(|a| a == "--append-system-prompt").expect("a task turn asks for a brief");
        assert_eq!(briefed[at + 1], BRIEF_RULES);
        assert_eq!(briefed[briefed.len() - 2..], ["--allowedTools", "Read"], "the allow-list stays last");

        let fresh = args("acceptEdits", None, RunOptions { brief: true, installs: true, tools: Some(vec!["Bash(npm ci:*)".into()]), ..Default::default() });
        let at = fresh.iter().position(|a| a == "--append-system-prompt").expect("told once");
        assert_eq!(fresh[at + 1], format!("{BRIEF_RULES} {INSTALL_NOTE}"), "one option carries both");
        assert_eq!(fresh.iter().filter(|a| *a == "--append-system-prompt").count(), 1);
        assert_eq!(fresh[fresh.len() - 2..], ["--allowedTools", "Bash(npm ci:*)"]);
        for text in [BRIEF_RULES, INSTALL_NOTE, REPORT_RULES] {
            assert!(!text.contains(['"', '%', '|', '\n']), "an argument to a .cmd shim on Windows");
        }
        assert!(!args("acceptEdits", None, RunOptions::default()).contains(&"--append-system-prompt".to_string()));
        assert!(!BRIEF_RULES.contains(['\n', '"', '%', '|']), "the rules must pass through a .cmd shim");
        assert!(turn_args("default", None, &RunOptions { builtin: Some(vec!["Read,Edit".into()]), ..Default::default() }, None, None).is_err());
    }

    #[test]
    fn a_worker_is_locked_by_more_than_its_prompt() {
        let locked = || RunOptions { locked: true, brief: true, builtin: Some(vec!["Read".into(), "Bash".into()]), tools: Some(vec!["Bash(npm ci:*)".into()]), ..Default::default() };
        let line = args("acceptEdits", None, locked());
        assert!(line.contains(&"--restricted".to_string()) && line.contains(&"--strict-mcp-config".to_string()), "the user's own settings and servers stay out");
        assert!(line.contains(&REPORT_RULES.to_string()) && !line.contains(&BRIEF_RULES.to_string()));
        let from = line.iter().position(|a| a == "--disallowedTools").unwrap();
        assert!(line[from..].contains(&"Bash(git push:*)".to_string()));
        assert_eq!(line[line.len() - 2..], ["--allowedTools", "Bash(npm ci:*)"], "the allow-list stays last");
        assert!(turn_args("bypassPermissions", None, &locked(), None, None).is_err());
        assert!(turn_args("acceptEdits", None, &RunOptions { builtin: None, ..locked() }, None, None).is_err());
        assert!(!args("acceptEdits", None, RunOptions::default()).contains(&"--disallowedTools".to_string()), "every other turn is as it was");
    }

    #[test]
    fn a_locked_process_cannot_push_even_through_a_script() {
        let base = std::env::temp_dir().join(format!("studio-locked-{}", crate::investigate::secret()));
        let (remote, app) = (base.join("remote.git"), base.join("app"));
        std::fs::create_dir_all(&app).unwrap();
        let git = crate::git::Git::at(&app);
        git.run(&["init", "-q", "--bare", &remote.to_string_lossy()]).unwrap();
        git.run(&["init", "-q", "-b", "main"]).unwrap();
        git.run(&["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "a"]).unwrap();
        git.run(&["remote", "add", "origin", &remote.to_string_lossy()]).unwrap();
        let push = |own: bool, blocked: bool, to: &str| {
            let mut c = crate::proc::command("git");
            c.current_dir(&app).args(["push", "-q", to, "main"]);
            if blocked {
                block_push(&mut c, own);
            }
            c.output().unwrap().status.success()
        };
        assert!(!push(false, true, "origin"));
        assert!(!push(false, true, &remote.to_string_lossy()), "nor to an address typed out");
        git.run(&["config", "remote.origin.pushurl", &remote.to_string_lossy()]).unwrap();
        assert!(!push(true, true, "origin"), "nor where the remote has a push address of its own");
        assert_eq!(crate::git::Git::at(&remote).run(&["branch"]).unwrap().trim(), "", "nothing arrived");
        assert!(push(false, false, "origin"), "the same push goes through without the block");
        std::fs::remove_dir_all(&base).unwrap();
    }

    #[test]
    fn attached_files_are_named_with_their_places() {
        assert_eq!(files_note(&[]), "");
        let one = files_note(&[("spec.pdf".into(), "/data/s1.files/ab12.pdf".into())]);
        assert!(one.starts_with("\n\n[The user attached a file to this message. It is a copy kept outside the repository, to read only: read it with"), "{one}");
        assert!(one.ends_with("]\n- spec.pdf: /data/s1.files/ab12.pdf"), "{one}");
        // A name is the user's: one line of it, and never an empty one.
        let two = files_note(&[("a\nb\u{7}.log".into(), "/data/x.log".into()), ("  ".into(), "/data/y".into())]);
        assert!(two.contains("attached 2 files") && two.contains("read them"), "{two}");
        assert!(two.ends_with("\n- ab.log: /data/x.log\n- file: /data/y"), "{two}");
    }

    #[test]
    fn what_goes_in_on_stdin() {
        // Text alone is sent as it is, to the byte.
        assert_eq!(turn_input("Fix it\n--resume x", &[]), b"Fix it\n--resume x");
        // With images it is one line of JSON: the images first, then the text.
        let line = turn_input("What is\nthis?", &[("image/png", vec![1, 2, 3]), ("image/jpeg", vec![255])]);
        assert_eq!(line.iter().filter(|b| **b == b'\n').count(), 1, "a line break in the text must not end the message");
        assert_eq!(line.last(), Some(&b'\n'));
        let message: serde_json::Value = serde_json::from_slice(&line).unwrap();
        assert_eq!(message["type"], "user");
        assert_eq!(message["message"]["role"], "user");
        let content = message["message"]["content"].as_array().unwrap();
        assert_eq!(content.len(), 3);
        assert_eq!(content[0]["source"], serde_json::json!({ "type": "base64", "media_type": "image/png", "data": "AQID" }));
        assert_eq!(content[1]["source"]["media_type"], "image/jpeg");
        assert_eq!(content[2], serde_json::json!({ "type": "text", "text": "What is\nthis?" }));
        // An image with nothing typed is a message too.
        let alone: serde_json::Value = serde_json::from_slice(&turn_input("  ", &[("image/png", vec![1])])).unwrap();
        assert_eq!(alone["message"]["content"].as_array().unwrap().len(), 1);
    }
}
