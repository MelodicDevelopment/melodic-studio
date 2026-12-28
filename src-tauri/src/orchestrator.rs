//! The orchestrator's tools and its rules file.
//!
//! An orchestrator is an agent session (`agent.rs`) in the main checkout that never does the work
//! itself: it can read and search the code, and it has the tools here. They are an MCP server on
//! 127.0.0.1, the same shape as an investigation's (`investigate.rs`, whose transport this uses).
//!
//! No tool here does anything. Each call is handed to the window (`orchestrator-call`), which
//! answers with `orchestrator_answer`: starting a job, a push, a pull request and a merge only put
//! a card in front of the user, and nothing happens until they click it. So what Claude says or
//! is told cannot start a worker or let anything leave this machine.
//!
//! The rules are a Markdown file of the user's, `.studio/orchestrator.md` in the main checkout,
//! kept out of git through `info/exclude`.

use crate::commands::main_repo;
use crate::conversation::read_request;
use crate::error::{AppError, Result};
use crate::investigate::{exclude_studio, mcp_config, respond, secret, write_response, ToolResult, SERVER_NAME};
use crate::AppState;
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{mpsc, Mutex, OnceLock};
use std::time::Duration;
use tauri::{Emitter, Manager, State};

/// The window answers from what it knows, or by putting up a card: it never waits for the user.
const ANSWER_WAIT: Duration = Duration::from_secs(60);
/// A rules file larger than this is not one.
const RULES_MAX: u64 = 256 * 1024;

#[derive(Default)]
pub struct Orchestrators {
    server: OnceLock<std::result::Result<(u16, String), String>>,
    /// The agent session's key, by the tag in its MCP address.
    sessions: Mutex<HashMap<String, String>>,
    pending: Mutex<HashMap<String, mpsc::Sender<ToolResult>>>,
    last: AtomicU64,
}

/// A tool call, for the window to answer.
#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct Call {
    key: String,
    request: String,
    tool: String,
    args: Value,
}

/// The tools an orchestrator sees, as MCP describes them. The window carries them out (`orchestrator.store.ts`).
pub fn tool_list() -> Value {
    let job = json!({ "type": "string", "description": "The job's name, exactly as in the list of jobs." });
    let lines = |what: &str| json!({ "type": "array", "items": { "type": "string" }, "description": what });
    json!([
        {
            "name": "start_job",
            "description": "Propose a job the person asked for: shows them the worker's brief with a Start button. Nothing starts until they press it, and you are told when the worker has started. Proposing the same name again replaces a brief they have not started. Never propose a job they did not ask for.",
            "inputSchema": { "type": "object", "properties": {
                "name": { "type": "string", "description": "A short name for the job, at most six words." },
                "kind": { "type": "string", "enum": ["quick", "bug", "feature", "chore"], "description": "quick: small and obvious, no plan and no review. bug and feature: the worker plans first and the person approves the plan. chore: behaviour stays the same." },
                "problem": { "type": "string", "description": "What is wrong or wanted, and why, for a worker who knows nothing of this conversation." },
                "acceptance": lines("What must be true when it is done, each one checkable."),
                "decisions": lines("Decisions the person already made that bind the worker. Never a guess of yours: leave out what was not decided."),
                "where": lines("Where the code is: repository-relative paths, with a few words on each. Look them up first."),
                "verification": lines("What must be checked, and how: the tests to add, what to try.")
            }, "required": ["name", "kind", "problem", "acceptance", "verification"] }
        },
        {
            "name": "jobs",
            "description": "Every job as it stands now: its state, what it is waiting on, the worker's last report, and what Studio's own tests and review found.",
            "inputSchema": { "type": "object", "properties": {} }
        },
        {
            "name": "message_worker",
            "description": "Pass something the person said on to a job's worker (an answer, a change). Only what they said. Refused while the worker is in the middle of a turn. It does not approve a plan: the person does that.",
            "inputSchema": { "type": "object", "properties": { "job": job, "message": { "type": "string" } }, "required": ["job", "message"] }
        },
        {
            "name": "request_approval",
            "description": "Ask the person to approve something for a job that is ready to ship: shows them a card. Nothing happens until they press it, and you are told what came of it.",
            "inputSchema": { "type": "object", "properties": {
                "job": job,
                "action": { "type": "string", "enum": ["push", "pull_request", "merge", "done"], "description": "push: push its branch. pull_request: push it and open a pull request. merge: merge it here, pushing nothing. done: they told you the job is finished; mark it so." },
                "into": { "type": "string", "description": "The branch to merge into or open the pull request against. Leave out for the usual one." },
                "why": { "type": "string", "description": "One sentence: what is ready, and what was not checked." }
            }, "required": ["job", "action", "why"] }
        },
        {
            "name": "add_rule",
            "description": "Write a correction from the person into your rules file as a dated rule. Call it whenever they correct how you work.",
            "inputSchema": { "type": "object", "properties": { "rule": { "type": "string", "description": "The rule, one sentence, general enough to apply next time." } }, "required": ["rule"] }
        }
    ])
}

/// The permission rules that let an orchestrator call its tools.
pub fn tool_rules() -> Vec<String> {
    tool_list().as_array().into_iter().flatten().filter_map(|t| t["name"].as_str()).map(|name| format!("mcp__{SERVER_NAME}__{name}")).collect()
}

/// Hand a tool call to the window and wait for its answer.
fn call(app: &tauri::AppHandle, key: &str, tool: &str, args: &Value) -> ToolResult {
    if !tool_list().as_array().into_iter().flatten().any(|t| t["name"] == tool) {
        return Err(format!("There is no tool named {tool}"));
    }
    let hub = app.state::<Orchestrators>();
    let request = format!("call-{}", hub.last.fetch_add(1, Ordering::SeqCst) + 1);
    let (answer, wait) = mpsc::channel();
    hub.pending.lock().unwrap().insert(request.clone(), answer);
    let _ = app.emit("orchestrator-call", Call { key: key.to_string(), request: request.clone(), tool: tool.to_string(), args: args.clone() });
    let said = wait.recv_timeout(ANSWER_WAIT);
    hub.pending.lock().unwrap().remove(&request);
    said.unwrap_or_else(|_| Err("Melodic Studio did not answer. Nothing was done.".to_string()))
}

fn serve(app: tauri::AppHandle, stream: TcpStream, token: &str) {
    let _ = stream.set_read_timeout(Some(Duration::from_secs(10)));
    let request = read_request(&stream);
    let mut stream = stream;
    let found = request.and_then(|(path, body)| {
        let tag = path.strip_prefix(&format!("/mcp/{token}/"))?.to_string();
        let key = app.state::<Orchestrators>().sessions.lock().unwrap().get(&tag).cloned()?;
        Some((key, serde_json::from_slice::<Value>(&body).ok()?))
    });
    let Some((key, message)) = found else {
        return write_response(&mut stream, "404 Not Found", "{}");
    };
    match respond(&message, tool_list, |name, args| call(&app, &key, name, args)) {
        Some(reply) => write_response(&mut stream, "200 OK", &reply.to_string()),
        None => write_response(&mut stream, "202 Accepted", ""),
    }
}

impl Orchestrators {
    fn server(&self, app: &tauri::AppHandle) -> Result<(u16, String)> {
        let started = self.server.get_or_init(|| {
            let listener = TcpListener::bind(("127.0.0.1", 0)).map_err(|e| e.to_string())?;
            let port = listener.local_addr().map_err(|e| e.to_string())?.port();
            let token = secret();
            let (app, accept) = (app.clone(), token.clone());
            std::thread::spawn(move || {
                for stream in listener.incoming().flatten() {
                    let (app, token) = (app.clone(), accept.clone());
                    std::thread::spawn(move || serve(app, stream, &token));
                }
            });
            Ok((port, token))
        });
        started.clone().map_err(|e| AppError::msg(format!("Could not start the orchestrator's tools: {e}")))
    }
}

fn config_dir(app: &tauri::AppHandle) -> Result<PathBuf> {
    let dir = app.path().app_cache_dir().map_err(|e| AppError::msg(e.to_string()))?.join("orchestrators");
    std::fs::create_dir_all(&dir)?;
    Ok(dir)
}

/// Called by `agent_start` for a turn of an orchestrator. Answers the `--mcp-config` file for it.
pub fn prepare(app: &tauri::AppHandle, key: &str) -> Result<PathBuf> {
    let hub = app.state::<Orchestrators>();
    let (port, token) = hub.server(app)?;
    let tag = {
        let mut sessions = hub.sessions.lock().unwrap();
        let known = sessions.iter().find(|(_, k)| *k == key).map(|(tag, _)| tag.clone());
        known.unwrap_or_else(|| {
            let tag = secret();
            sessions.insert(tag.clone(), key.to_string());
            tag
        })
    };
    let file = config_dir(app)?.join(format!("{tag}.json"));
    std::fs::write(&file, serde_json::to_vec_pretty(&mcp_config(&format!("http://127.0.0.1:{port}/mcp/{token}/{tag}")))?)?;
    Ok(file)
}

/// Files left behind by the last run: their addresses answer nothing any more.
pub fn clean(app: &tauri::AppHandle) {
    if let Ok(dir) = config_dir(app) {
        for entry in std::fs::read_dir(dir).into_iter().flatten().flatten() {
            let _ = std::fs::remove_file(entry.path());
        }
    }
}

// ---- the rules file -----------------------------------------------------------------

/// Where the rules are, repository-relative. The window opens it in the Files tab.
pub const RULES_FILE: &str = ".studio/orchestrator.md";
const LEARNED: &str = "## Learned";

/// The rules file of a checkout. A link in its place is refused: it could lead anywhere.
fn rules_path(checkout: &Path) -> Result<PathBuf> {
    let dir = checkout.join(".studio");
    let file = dir.join("orchestrator.md");
    for path in [&dir, &file] {
        if std::fs::symlink_metadata(path).is_ok_and(|m| m.file_type().is_symlink()) {
            return Err(AppError::msg(format!("{} is a link, so the orchestrator's rules are not kept there", path.display())));
        }
    }
    Ok(file)
}

/// The rules as they are now. `seed` is what a new file starts with; an existing one is never replaced.
fn rules_read(checkout: &Path, seed: &str) -> Result<String> {
    let file = rules_path(checkout)?;
    match std::fs::metadata(&file) {
        Ok(m) if m.len() > RULES_MAX => Err(AppError::msg(format!("{RULES_FILE} is too large to be the orchestrator's rules"))),
        Ok(_) => Ok(String::from_utf8_lossy(&std::fs::read(&file)?).to_string()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            exclude_studio(checkout)?;
            std::fs::create_dir_all(checkout.join(".studio"))?;
            std::fs::write(&file, seed)?;
            Ok(seed.to_string())
        }
        Err(e) => Err(e.into()),
    }
}

/// `text` with one more rule at the end of its "Learned" section, which is made when it is not there.
fn with_rule(text: &str, date: &str, rule: &str) -> String {
    let line = format!("- {date}: {rule}");
    let mut lines: Vec<&str> = text.lines().collect();
    let Some(at) = lines.iter().position(|l| l.trim().eq_ignore_ascii_case(LEARNED)) else {
        return format!("{}\n\n{LEARNED}\n\n{line}\n", text.trim_end());
    };
    let end = lines[at + 1..].iter().position(|l| l.starts_with("# ") || l.starts_with("## ")).map_or(lines.len(), |n| at + 1 + n);
    let last = (at + 1..end).rev().find(|n| !lines[*n].trim().is_empty());
    match last {
        Some(n) => lines.insert(n + 1, &line),
        None => drop(lines.splice(at + 1..end, ["", line.as_str(), ""])),
    }
    format!("{}\n", lines.join("\n").trim_end())
}

fn rule_add(checkout: &Path, seed: &str, date: &str, rule: &str) -> Result<String> {
    let rule = rule.split_whitespace().collect::<Vec<_>>().join(" ");
    if rule.is_empty() || rule.chars().count() > 600 {
        return Err(AppError::msg("A rule is one sentence"));
    }
    if date.len() != 10 || !date.chars().all(|c| c.is_ascii_digit() || c == '-') {
        return Err(AppError::msg("That is not a date"));
    }
    let next = with_rule(&rules_read(checkout, seed)?, date, &rule);
    // Beside the file, then over it: a full disk must not cost the user their rules.
    let file = rules_path(checkout)?;
    let temp = file.with_extension("md.new");
    std::fs::write(&temp, &next)?;
    std::fs::rename(&temp, &file)?;
    Ok(next)
}

// ---- commands ------------------------------------------------------------------------

/// The window's answer to a tool call.
#[tauri::command]
pub async fn orchestrator_answer(hub: State<'_, Orchestrators>, request: String, ok: bool, text: String) -> Result<()> {
    if let Some(waiting) = hub.pending.lock().unwrap().remove(&request) {
        let _ = waiting.send(if ok { Ok(text) } else { Err(text) });
    }
    Ok(())
}

/// The project's orchestrator rules, made from `seed` the first time.
#[tauri::command]
pub async fn orchestrator_rules(state: State<'_, AppState>, id: String, seed: String) -> Result<String> {
    let (git, _) = main_repo(&state, &id)?;
    rules_read(&git.dir, &seed)
}

/// Add a dated rule, and answer the whole file.
#[tauri::command]
pub async fn orchestrator_rule_add(state: State<'_, AppState>, id: String, seed: String, date: String, rule: String) -> Result<String> {
    let (git, _) = main_repo(&state, &id)?;
    rule_add(&git.dir, &seed, &date, &rule)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::git::Git;

    #[test]
    fn its_tools_are_listed_and_allowed_by_name() {
        let rules = tool_rules();
        assert_eq!(rules, ["start_job", "jobs", "message_worker", "request_approval", "add_rule"].map(|n| format!("mcp__studio__{n}")));
        let list = respond(&json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/list" }), tool_list, |_, _| unreachable!()).unwrap();
        assert_eq!(list["result"]["tools"], tool_list());
    }

    #[test]
    fn a_rule_goes_at_the_end_of_the_learned_section() {
        assert_eq!(with_rule("# Rules\n\n- One.\n", "2026-12-28", "Two."), "# Rules\n\n- One.\n\n## Learned\n\n- 2026-12-28: Two.\n");
        assert_eq!(with_rule("# Rules\n\n## Learned\n", "2026-12-28", "Two."), "# Rules\n\n## Learned\n\n- 2026-12-28: Two.\n");
        let mid = with_rule("# Rules\n\n## Learned\n\n- 2026-12-01: One.\n\n## Mine\n\nKeep.\n", "2026-12-28", "Two.");
        assert_eq!(mid, "# Rules\n\n## Learned\n\n- 2026-12-01: One.\n- 2026-12-28: Two.\n\n## Mine\n\nKeep.\n");
        let empty = with_rule("## Learned\n\n## Mine\n\nKeep.\n", "2026-12-28", "Two.");
        assert!(empty.contains("- 2026-12-28: Two.") && empty.ends_with("## Mine\n\nKeep.\n") && empty.find("Two.") < empty.find("## Mine"), "{empty}");
    }

    #[test]
    fn the_rules_file_is_the_users_and_stays_out_of_git() {
        let dir = std::env::temp_dir().join(format!("studio-orchestrator-{}", secret()));
        std::fs::create_dir_all(&dir).unwrap();
        let git = Git::at(&dir);
        git.run(&["init", "-q", "-b", "main"]).unwrap();
        assert_eq!(rules_read(&dir, "# Seed\n").unwrap(), "# Seed\n");
        assert_eq!(git.run(&["status", "--porcelain"]).unwrap().trim(), "", "git does not see it");
        std::fs::write(dir.join(".studio").join("orchestrator.md"), "# Mine\n").unwrap();
        assert_eq!(rules_read(&dir, "# Seed\n").unwrap(), "# Mine\n", "an edited file is never replaced");
        assert_eq!(rule_add(&dir, "", "2026-12-28", "Say  it\nshort.").unwrap(), "# Mine\n\n## Learned\n\n- 2026-12-28: Say it short.\n");
        assert!(rule_add(&dir, "", "yesterday", "x").is_err());
        assert!(rule_add(&dir, "", "2026-12-28", "  ").is_err());
        #[cfg(unix)]
        {
            std::fs::remove_file(dir.join(".studio").join("orchestrator.md")).unwrap();
            std::os::unix::fs::symlink(dir.join("elsewhere"), dir.join(".studio").join("orchestrator.md")).unwrap();
            assert!(rules_read(&dir, "# Seed\n").is_err(), "a link is not followed");
        }
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
