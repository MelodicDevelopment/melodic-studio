/**
 * Agent sessions and worktrees. An agent is Claude Code running headless in one
 * checkout of the repository, usually a worktree on its own branch, so several
 * can work at once without touching each other or the main checkout. Reviewing
 * an agent's work is switching the app to its worktree: Changes, History and
 * Files then show that branch.
 *
 * Three kinds of session share this store. A `task` changes code (optionally as
 * several parallel attempts, each in its own worktree, compared side by side).
 * An `ask` session is a read-only chat about the code or its history: it runs
 * in the active checkout and may only use the tools listed in `ASK_TOOLS`.
 * An `investigate` session reproduces a failure in a worktree of its own: it may
 * edit and build there, but running the app, sending it a request and running
 * tests go through Studio's own tools, which ask the user here first. It ends
 * in a report (cause, path, evidence, fix) and a recording to replay.
 *
 * Everything here can be driven without the UI: the actions are plain async
 * methods, and `idle(id)` resolves when a session's turn has ended.
 */
import { Injectable, Injector } from '@melodicdev/core/injection';
import { signal, computed } from '@melodicdev/core/signals';
import { ToastService } from '@melodicdev/components/toast';
import { opens } from '../shared/toast-open';
import { DialogService } from '@melodicdev/components/dialog';
import { BackendService, asAppError, isDesktop, type AgentDone, type AgentEvent, type AgentMode, type InvestigateApproval, type InvestigateProgress, type InvestigateStarted, type PrState, type RunTarget, type Worktree, type WorktreeDiff } from './backend.service';
import { RepoStore } from './repo.store';
import { SetupStore } from './setup.store';
import { ExplorerStore } from './explorer.store';
import { WorkspaceStore } from './workspace.store';
import { samePath } from './agent-paths';
import { prepare, type Attachment } from './agent-images';
import { IMAGE_TYPES, MAX_ATTACHED, bytesOf } from '../shared/images';
import { TerminalStore } from './terminal.store';
import { INSTALL_RULES, INVESTIGATE_BUILTIN, INVESTIGATE_RULES, fixFindingsPrompt, fixProblemsPrompt, pipelineReviewNote, investigateCleanup, investigateFollowUp, investigatePrompt, parseInvestigation, recordingRuntime, type Finding, type InvestigationReport } from './ai-prompts';
import { ReviewService, silentPasses, type ReviewRun } from './review.service';
import { LspService, type Impact, type Problem } from './lsp.service';
import { changesSince, languageOf } from './lsp/protocol';
import { leftoverRecording } from '../shared/replay';
import type { SpottedError } from '../shared/error-spotting';
import { parseBrief, plainSummary, summaryOf, type Brief, type Summary } from '../shared/brief';
import { STEP_LABELS, statusOf, type Pipeline } from '../shared/pipeline';
import { jobState, type Job, type JobFacts, type JobState, type Orchestration } from '../shared/job';

export { plainSummary };

export interface AgentItem {
	kind: 'user' | 'text' | 'tool' | 'error';
	text: string;
	/** For a tool call: what it acted on (a path, a command). */
	detail?: string;
	/** For a message of the user's: the images sent with it, by their names in the session's folder. */
	images?: string[];
	/** For a message of the user's: the other files sent with it. `label` is what the user's file is called, `name` its name in the session's folder. */
	files?: { name: string; label: string; size: number }[];
	/** For a Bash call: Claude's own words for what the command does. */
	about?: string;
	/** For a reply that ended a task's turn: the brief taken out of it (`shared/brief.ts`). */
	brief?: Brief;
	/** For a message the user did not type: Melodic Studio telling an orchestrator what happened, or an orchestrator passing something on to a worker. */
	from?: 'studio' | 'orchestrator';
}

export type AgentKind = 'task' | 'ask' | 'investigate' | 'orchestrate';
/** What an `ask` session may look at: the files, or the files and the git history. */
export type AskScope = 'code' | 'history';
/** How a session stands, for lists that show many at once. */
export type AgentState = 'working' | 'failed' | 'review' | 'stopped' | 'finished';

export interface AgentSession {
	id: string;
	repoId: string;
	title: string;
	/** The checkout it works in. */
	cwd: string;
	branch: string | null;
	/** True when it has a worktree of its own (rather than working in the main checkout). */
	isolated: boolean;
	mode: AgentMode;
	/** The model its turns run on (`--model`): an alias such as `opus`. Missing or empty is Claude Code's own default. */
	model?: string | null;
	/** Claude Code's session id, which carries the conversation into the next turn. */
	sessionId: string | null;
	status: 'idle' | 'running' | 'failed';
	items: AgentItem[];
	cost: number;
	updated: number;
	/** When it was started. Missing on a session saved before this was kept. */
	started?: number;
	/** When it last stopped working (`stateOf`): finished, stopped, failed, or waiting on the user. Null while it works. */
	ended?: number | null;
	/** `task` changes code; `ask` only reads and answers. Sessions saved before there were kinds are tasks. */
	kind: AgentKind;
	/** Parallel attempts at the same task share a group id. */
	group: string | null;
	/** Its number within the group, from 1. */
	attempt: number;
	/** The commit its checkout was at when it started: what the compare view diffs against. */
	base: string | null;
	/** The permission rules an `ask` session runs with, which are also all the tools it has. Null for tasks. */
	tools: string[] | null;
	/** A turn ended while nobody was looking at it. */
	unread: boolean;
	/** A task turn ended and its changes have not been looked at since. */
	review: boolean;
	/** The last turn was stopped by hand. */
	stopped: boolean;
	/** What an `investigate` session is looking into and how far it has got. Null for the other kinds. */
	investigation: Investigation | null;
	/** What the language servers made of the files a task changed, as of its last turn. Null: not looked at. */
	check: WorkCheck | null;
	/** What a review made of everything a task has changed, as of its last turn. Missing or null: not reviewed. */
	workReview?: WorkReview | null;
	/** The brief of its last turn, when that turn ended with one. Cleared when a turn starts. */
	brief: Brief | null;
	/** A short name for the task, from its first brief. Null until then: `title` (the first words of the prompt) stands in. */
	name: string | null;
	/** A task that runs Plan → Code → Review → Test → Fix → Ship (`shared/pipeline.ts`). Null for an open-ended session. */
	pipeline?: Pipeline | null;
	/** What its pipeline did before the user took the task over (`PipelineStore.takeOver`). A record only: nothing runs from it. */
	tookOver?: Pipeline | null;
	/** The task as the user wrote it, for a pipeline's later steps. */
	task?: string;
	/** Set on a job's worker: the brief it started from and its last report (`shared/job.ts`). */
	job?: Job | null;
	/** Set on an orchestrator: its cards, what waits to be sent to it. */
	orchestration?: Orchestration | null;
}

/** The language servers' verdict on what a task changed; see `CheckResult`. `problems` hold compiler output: text only. */
export interface WorkCheck {
	state: 'checking' | 'done';
	/** Errors that were not there at the commit the task started from. */
	problems: Problem[];
	/** How many errors those files had before, and still have. */
	known: number;
	/** What it changed that files it did not touch use. */
	impact: Impact[];
	/** The servers that looked, by their names for people. */
	servers: string[];
	/** How many changed files they were shown, and how many files that use them. */
	files: number;
	users: number;
	/** False when a server was still working when the time ran out. */
	finished: boolean;
}

/**
 * The review of an open-ended task's work, made when its turn ends (`AgentsStore.reviewWork`): the same
 * readers and check as any review, over everything in its worktree since it started. Findings are
 * Claude's words: text only.
 */
export interface WorkReview {
	state: 'reading' | 'done' | 'failed';
	summary: string;
	findings: Finding[];
	/** What it read, as a mark of the diff: work that has not changed since is not read twice. */
	mark: string;
	/** What the diff started from, for the fix's prompt. */
	against: string;
	at: number;
	cost: number;
	/** Readers that gave no answer, by name; whether the findings were checked against the code; whether the diff was cut. */
	silent: string[];
	checked: boolean;
	truncated: boolean;
	/** Why there is no review, when it failed. */
	error: string;
	/** The findings were handed to the agent to fix. */
	sent: boolean;
}

/** More changed files than this and only the first ones are checked. */
const MAX_CHECKED = 60;
const CHECK_KEY = 'studio.agents.check';
const REVIEW_KEY = 'studio.agents.review';
/** The Merge dialog's "delete the worktree and branch afterwards" box, as the user last left it. */
const CLEANUP_KEY = 'studio.agents.merge-cleanup';
const DONE_CLEANUP_KEY = 'studio.agents.done-cleanup';

/** The state of one investigation. `summary` and everything in `approval` and `report` come from the program or from Claude: text only. */
export interface Investigation {
	/** The failure in one line. */
	summary: string;
	/** What the user wrote about it, if anything. */
	description: string;
	targetId: string | null;
	/** The target as the toolbar names it ("Shop.Api · https"), for the cards and "Always allow". */
	targetName: string | null;
	/** The port its copy of the app runs on, once it has been started. */
	port: number | null;
	/** The checklist step Claude is on, 1 to 6; 0 before it has said. */
	step: number;
	/** What Claude said under each step, by step number. */
	details: Record<string, string>;
	thinking: string;
	/** Claude wants to run something and is waiting for the answer. */
	approval: InvestigateApproval | null;
	/** How many times it has run the app or the tests. */
	runs: number;
	started: number;
	ended: number | null;
	report: InvestigationReport | null;
	/** Files that still hold recording code after Claude said it was done. The fix is not offered while there are any. */
	leftover: string[];
	/** How many times Claude has been sent back to remove recording. */
	cleanups: number;
	/** The worktree is being checked for leftover recording. */
	checking: boolean;
	/** The terminal tab of the app it started, while that tab is open. */
	tab: string | null;
}

/** What Investigate is started with: a spotted error, text from a terminal, a description, or any mix. */
export interface InvestigateRequest {
	description: string;
	/** A spotted error, or `{ text }` alone for output the user selected. */
	error: (Partial<SpottedError> & { text: string }) | null;
	target: RunTarget | null;
	/** The command Studio ran and how it ended, when the failure came from a run. */
	command: string | null;
	exitCode: number | null;
	/** Images that show it (a screenshot of the wrong screen) and any other files (a log, a dump), sent with the first message. */
	images?: Attachment[];
}

/**
 * Where images and files wait while a first message is being written and there is no session yet: keys of
 * `AgentsStore.attached`, beside the session ids. Each box hands them over when it starts its session.
 */
export const DRAFT_IMAGES = { task: 'draft:task', ask: 'draft:ask', investigate: 'draft:investigate', issue: 'draft:issue' } as const;

export interface NewTask {
	task: string;
	/** Empty to work in the checkout the app is looking at. */
	branch: string;
	mode: AgentMode;
	/** Run the task this many times in parallel (1 to 3), each in its own worktree: `branch`, `branch-2`, `branch-3`. */
	attempts?: number;
	/** Images and files that go with the task (every attempt gets them). */
	images?: Attachment[];
	/** Run it as a pipeline (one attempt, in its own worktree). The first turn is then the pipeline's, not the task as written. */
	pipeline?: Pipeline;
	/** Start it in this repository instead of the one on screen, and leave the window where it is. */
	quietly?: { repoId: string; job: Job };
}

/** A link in an agent's answer: a place in a file, a commit, or a web address. */
export type AgentRef = { kind: 'file'; path: string; line: number | null; column: number | null } | { kind: 'commit'; hash: string } | { kind: 'url'; url: string };

const KEY = 'studio.agents';
/** "Always allow for <target>": the targets, by repository, whose investigations run without asking. */
const ALLOW_KEY = 'studio.investigate.allow';
/** How many times an investigation is sent back to remove leftover recording before its report is shown without a fix. */
const MAX_CLEANUPS = 2;
/** While a turn streams, its session is written at most this often; when the turn ends, at once. */
const SAVE_EVERY_MS = 500;
/** How often a task's pull request is asked about on the host while its commits are not in the main branch (`askPr`). */
export const PR_ASK_EVERY_MS = 5 * 60_000;
export const MAX_ATTEMPTS = 3;

/** Tool inputs worth showing beside the tool name, in order of preference. */
const DETAIL_KEYS = ['file_path', 'path', 'command', 'pattern', 'query', 'url', 'description', 'prompt'];

/**
 * Everything a read-only session can do. The rules are passed as Claude Code's allow-list in
 * `default` permission mode (anything else that needs permission is refused, as nobody is there
 * to grant it), and the tool names in them are the only built-in tools the session is given.
 */
export const ASK_TOOLS: Record<AskScope, string[]> = {
	code: ['Read', 'Grep', 'Glob'],
	history: ['Read', 'Grep', 'Glob', 'Bash(git log:*)', 'Bash(git show:*)', 'Bash(git diff:*)', 'Bash(git blame:*)'],
};

/** The built-in tools a job's worker can see while it changes code. Its commands are held to `INSTALL_RULES`. */
const WORKER_TOOLS = ['Read', 'Edit', 'Write', 'Grep', 'Glob', 'Bash'];

export const STATE_LABELS: Record<AgentState, string> = { working: 'Working', failed: 'Failed', review: 'Needs review', stopped: 'Stopped', finished: 'Finished' };

export function stateOf(s: AgentSession): AgentState {
	// An investigation that has asked to run something is waiting on the user, though its turn is still going.
	if (s.investigation?.approval) {
		return 'review';
	}
	const p = s.pipeline;
	if (p) {
		// A pipeline works between Claude's turns too (review, tests), and says itself when it waits on the user.
		if (s.status === 'running' || (!p.waiting && p.step !== 'done')) {
			return 'working';
		}
		return p.waiting ? 'review' : 'finished';
	}
	if (s.status === 'running') {
		return 'working';
	}
	if (s.orchestration?.cards.some((c) => c.state === 'waiting')) {
		return 'review';
	}
	if (s.status === 'failed') {
		return 'failed';
	}
	if (s.stopped) {
		return 'stopped';
	}
	// A question in its brief waits on the user just as work to review does, until answered or marked done.
	return s.review || s.brief?.needs ? 'review' : 'finished';
}

/** When a session started and when it stopped working, with the word for how it stopped. Null where nothing was kept. */
export interface SessionTimes {
	started: number | null;
	ended: { at: number; label: 'Finished' | 'Stopped' | 'Failed' | 'Waiting since' } | null;
}

export function timesOf(s: AgentSession): SessionTimes {
	const started = s.started || null;
	const state = stateOf(s);
	if (state === 'working' || !s.ended) {
		return { started, ended: null };
	}
	// A plan to approve, a fix limit, a stop to carry on from, a run to allow: the work is not over, it waits.
	const waits = !!s.investigation?.approval || (!!s.pipeline?.waiting && s.pipeline.step !== 'ship');
	const label = state === 'failed' ? 'Failed' : state === 'stopped' ? 'Stopped' : waits ? 'Waiting since' : 'Finished';
	return { started, ended: { at: s.ended, label } };
}

/** Nothing more is needed from the user: no work to review, and its brief's question is no longer open. */
function settledOf(s: AgentSession): AgentSession {
	return { ...s, review: false, brief: s.brief?.needs ? { ...s.brief, needs: null, choices: [] } : s.brief };
}

/** A session's state in words. Investigations have their own: they wait for an OK and end in a cause, not a diff to review. */
export function stateLabel(s: AgentSession): string {
	const state = stateOf(s);
	const i = s.investigation;
	if (s.kind !== 'investigate' || !i) {
		return state === 'review' && !s.review ? 'Needs you' : STATE_LABELS[state];
	}
	switch (state) {
		case 'working':
			return i.checking ? 'Checking the fix' : 'Investigating';
		case 'review':
			return 'Waiting for you';
		case 'finished':
			return !i.report ? 'Finished' : !i.report.found ? 'No cause found' : i.leftover.length ? 'Cause found' : 'Cause found · fix ready';
		default:
			return STATE_LABELS[state];
	}
}

/** The branch an investigation works on: "NullReferenceException in ApplyDiscount" -> investigate/nullreferenceexception-in-applydiscount. */
export function investigateBranch(summary: string): string {
	const words = summary
		.toLowerCase()
		.replace(/[^a-z0-9\s-]/g, ' ')
		.trim()
		.split(/\s+/)
		.filter(Boolean)
		.slice(0, 5);
	return `investigate/${words.join('-').slice(0, 60).replace(/-+$/, '') || 'bug'}`;
}

function loadAllowed(): Record<string, string[]> {
	try {
		const v = JSON.parse(localStorage.getItem(ALLOW_KEY) ?? '{}');
		return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, string[]>) : {};
	} catch {
		return {};
	}
}

/** Whether a read-only session may look at git history as well as files. */
export function scopeOf(s: AgentSession): AskScope {
	return s.tools?.some((t) => t.startsWith('Bash(git')) ? 'history' : 'code';
}

/** What lists call a session: the short name from its brief, else the first words of what it was asked. */
export function nameOf(s: AgentSession): string {
	return s.name || s.title;
}

/** Where a job stands, from its worker's session. */
export function jobStateOf(s: AgentSession): JobState {
	const state = stateOf(s);
	return jobState({ working: state === 'working', begun: !!s.sessionId, open: state !== 'finished', pipeline: s.pipeline ?? null, report: s.job?.report ?? null });
}

/** A job as its orchestrator is told of it. */
export function jobFacts(s: AgentSession): JobFacts {
	const p = s.pipeline ?? s.tookOver ?? null;
	const sum = summary(s);
	const found = p?.findings ?? [];
	return {
		name: s.job?.brief.name ?? nameOf(s),
		state: jobStateOf(s),
		waiting: sum.needs ?? sum.now ?? '',
		step: !p ? 'none' : s.pipeline ? (p.step === 'done' ? 'Done' : STEP_LABELS[p.step]) : 'taken over by the person',
		branch: s.branch,
		report: s.job?.report ?? null,
		tests: p?.tests?.summary ?? '',
		review: p?.checked?.review ? (found.length ? found.map((f) => `${f.severity}: ${f.title}`).join('; ') : 'nothing found') : p?.kind === 'quick' ? 'not done: a quick fix has no review' : '',
		pushed: p?.pr ? `pull request #${p.pr.id}` : p?.pushed ?? 'nothing pushed',
	};
}

/** Where a session stands in three lines (asked, did or doing now, needs), for lists that show many at once. */
export function summary(s: AgentSession): Summary {
	const approval = s.investigation?.approval;
	const p = s.pipeline;
	if (p) {
		// A task's pipeline says where it stands; the brief only adds what the last turn did, and the plan's choices.
		const base = summaryOf({ kind: 'task', running: s.status === 'running', failed: false, stopped: false, review: false, unread: false, isolated: s.isolated, approval: null, brief: s.brief, items: s.items });
		const working = stateOf(s) === 'working';
		return { asked: s.task || base.asked, now: working ? statusOf(p, s.status === 'running') : null, did: base.did, needs: p.waiting ? (p.note ?? 'Needs you') : null, choices: p.reason === 'approve' ? (s.brief?.choices ?? []) : [] };
	}
	if (s.kind === 'orchestrate') {
		const cards = s.orchestration?.cards.filter((c) => c.state === 'waiting') ?? [];
		const base = summaryOf({ kind: 'ask', running: s.status === 'running', failed: s.status === 'failed', stopped: s.stopped, review: false, unread: s.unread, isolated: false, approval: null, brief: null, items: s.items });
		return cards.length && !base.now ? { ...base, needs: cards.length === 1 ? `Your approval: ${cards[0].job}` : `${cards.length} approvals`, choices: [] } : base;
	}
	return summaryOf({
		kind: s.kind as Exclude<AgentKind, 'orchestrate'>,
		running: s.status === 'running',
		failed: s.status === 'failed',
		stopped: s.stopped,
		review: s.review,
		unread: s.unread,
		isolated: s.isolated,
		approval: approval ? approvalWords(approval) : null,
		brief: s.brief,
		items: s.items,
	});
}

/** What an investigation is waiting to run, in a few words: "the app", "the tests", "GET /orders/7". */
function approvalWords(a: InvestigateApproval): string {
	if (a.tool === 'http_request') {
		return `${a.method ?? 'a request'}${a.path ? ` ${a.path}` : ''}`;
	}
	return a.tool === 'run_tests' ? 'the tests' : a.project || a.target ? `${a.project ?? a.target}` : 'the app';
}

/** The last thing a session said (or what went wrong), as one line. */
export function lastSaid(s: AgentSession): string {
	for (let i = s.items.length - 1; i >= 0; i--) {
		const item = s.items[i];
		if (item.kind === 'text' || item.kind === 'error') {
			return plainSummary(item.text);
		}
		if (item.kind === 'user') {
			break;
		}
	}
	return '';
}

/** What versions before 0.6 kept in browser storage: moved to files once (`AgentsStore.restore`), then removed. */
function legacy(): unknown[] {
	try {
		const sessions = JSON.parse(localStorage.getItem(KEY) ?? '[]') as unknown;
		return Array.isArray(sessions) ? sessions : [];
	} catch {
		return [];
	}
}

/** A changed session with `ended` kept right: set the moment it stops working, cleared while it works. */
function timed(before: AgentSession, after: AgentSession): AgentSession {
	const working = stateOf(after) === 'working';
	if (working) {
		return after.ended == null ? after : { ...after, ended: null };
	}
	return stateOf(before) === 'working' ? { ...after, ended: Date.now() } : after;
}

/** Saved sessions as the app uses them: fields newer than a session filled in, and nothing left "running". */
function revive(saved: unknown[]): AgentSession[] {
	try {
		const sessions = saved as Partial<AgentSession>[];
		return sessions
			.filter((s): s is Partial<AgentSession> & Pick<AgentSession, 'id' | 'repoId' | 'cwd'> => !!s && typeof s.id === 'string' && typeof s.repoId === 'string' && typeof s.cwd === 'string')
			.map((s) => ({
				title: '',
				branch: null,
				isolated: false,
				mode: 'acceptEdits' as AgentMode,
				sessionId: null,
				cost: 0,
				updated: 0,
				// Fields newer than the session itself.
				kind: 'task' as AgentKind,
				group: null,
				attempt: 1,
				base: null,
				tools: null,
				unread: false,
				review: false,
				stopped: false,
				brief: null,
				name: null,
				...s,
				// A check does not outlive the app either. One saved before it knew what was new is not shown as if it did.
				check: s.check?.state === 'done' && Array.isArray(s.check.impact) ? s.check : null,
				// A review that was going when the app closed is not going now.
				workReview: s.workReview?.state === 'done' && Array.isArray(s.workReview.findings) ? s.workReview : null,
				items: Array.isArray(s.items) ? s.items : [],
				// Nothing survives a restart mid-run.
				status: s.status === 'failed' ? 'failed' : 'idle',
				// Neither does a question Claude was waiting on, or the app it had running.
				investigation: s.investigation ? { ...s.investigation, approval: null, checking: false, tab: null } : null,
				// Nor a step of a pipeline: it waits for the user to carry on.
				pipeline: s.pipeline ? reviveDuring(s.pipeline) : null,
				// A card that was being carried out may or may not have been: the user looks, nothing is done again by itself.
				...(s.orchestration ? { orchestration: { ...s.orchestration, cards: s.orchestration.cards.map((c) => (c.state === 'doing' ? { ...c, state: 'failed' as const, result: 'Melodic Studio closed while this was being done. Look before you ask for it again.' } : c)) } } : {}),
			}));
	} catch {
		return [];
	}
}

/** The record of a pipeline the user took over, saying where its work ended up. The step it was taken over at stays. */
/** A pipeline whose pull request may be looked up to see whether it was merged: done, or waiting at Ship with nothing going. */
function prSettles(p: Pipeline): boolean {
	return p.step === 'done' || (p.step === 'ship' && p.waiting);
}

function withShipped(was: Pipeline, summary: string): Pipeline {
	return { ...was, steps: { ...was.steps, ship: { ...was.steps.ship, summary } } };
}

/** A pipeline read back after a restart: a step that was going when the app closed waits for the user. */
function reviveDuring(p: Pipeline): Pipeline {
	if (p.step === 'done' || p.waiting) {
		return p;
	}
	const step = p.steps[p.step];
	return { ...p, waiting: true, note: 'Melodic Studio closed while this step was going. Carry on to run it again.', steps: { ...p.steps, [p.step]: { ...step, state: 'you' } } };
}

/** The branch each attempt works on: `agent/x`, `agent/x-2`, `agent/x-3`. */
export function attemptBranch(branch: string, attempt: number): string {
	return attempt <= 1 ? branch : `${branch}-${attempt}`;
}

/**
 * The first message of a read-only session: the rules, then the question. The first line is the
 * tag the browser preview's demo backend recognises. Later turns send only the question.
 */
export function askPrompt(scope: AskScope, question: string): string {
	const history = scope === 'history';
	const lines = [
		history ? '[ask-history]' : '[ask-repository]',
		'You are answering a question about the code in this git repository, from inside a desktop git client. Your answer is shown as Markdown beside the code.',
		'',
		'Rules:',
		`- This is read-only. You have ${history ? 'Read, Grep and Glob, plus Bash for `git log`, `git show`, `git diff` and `git blame` only' : 'Read, Grep and Glob only'}. Do not try to change, create or delete anything, and do not offer to.`,
		'- Your working directory is the root of the repository.',
		`- Look before you answer: search and read the code${history ? ' and its history' : ''} instead of guessing. If you cannot find something, say so.`,
		'- Cite every place in the code you refer to as `path:line`, in backticks, with the path relative to the repository root and forward slashes, for example `src/services/auth.ts:42`. For a whole file give the path alone, `src/services/auth.ts`. The app turns these into links that open the file at that line, so always include the folders and only cite lines you have actually read.',
	];
	if (history) {
		lines.push(
			// Found by running it: `cd <dir>; git log`, `git -C <dir> log`, pipelines and an unquoted `--format=%h|%s` do not match the allowed rules and are refused.
			'- Every Bash command must be one plain git command that starts with exactly `git log`, `git show`, `git diff` or `git blame`, run where you are: no `cd`, no `git -C`, no pipes, no `&&` or `;`, and quotes round any argument that contains `|` or `%`. Anything else is refused. Use git\'s own options (`-n 20`, `--oneline`, `--stat`, `-- <path>`) to keep the output small.',
			'- Cite commits by their short hash in backticks, for example `a1b2c3d`, with the subject and date beside it. The app turns hashes into links to the commit.',
			'- When the question is when or why something changed, find the commit that changed it (`git log -S<text>`, `git log -G<regex>`, `git log -L<start>,<end>:<file>`, `git log --follow -- <file>` and `git blame` are the tools for that), then explain why from its message and its diff. Say plainly when the history does not record a reason.'
		);
	}
	lines.push('- Lead with the answer in a sentence or two, then the detail that supports it. Keep it short: brief paragraphs and lists, code blocks only for code that matters.', '', `Question: ${question}`);
	return lines.join('\n');
}

/** The tool names in a list of permission rules: `Bash(git log:*)` -> `Bash`. */
function toolNames(rules: string[]): string[] {
	return [...new Set(rules.map((r) => r.replace(/\(.*$/, '')))];
}

function readCleanupSetting(key = CLEANUP_KEY): boolean {
	try {
		return localStorage.getItem(key) !== 'off';
	} catch {
		return true;
	}
}

function readCheckSetting(key = CHECK_KEY): boolean {
	try {
		return localStorage.getItem(key) !== 'off';
	} catch {
		return true;
	}
}

/** What the user first asked of a session, in their words. */
function firstAsked(s: AgentSession): string {
	return s.items.find((i) => i.kind === 'user')?.text ?? '';
}

/** A short mark of a text: the same text gives the same mark. Not for anything that must not collide. */
function markOf(text: string): string {
	let h = 5381;
	for (let i = 0; i < text.length; i++) {
		h = ((h << 5) + h + text.charCodeAt(i)) | 0;
	}
	return `${text.length}:${(h >>> 0).toString(36)}`;
}

@Injectable()
export class AgentsStore {
	/** Empty until `restored` resolves: the sessions are read from files in the app's data folder. */
	readonly sessions = signal<AgentSession[]>([]);
	readonly selectedId = signal<string | null>(null);
	readonly worktrees = signal<Worktree[]>([]);
	/** Claude Code's version; null when the CLI is missing, undefined until checked. */
	readonly cli = signal<string | null | undefined>(undefined);
	readonly busy = signal(false);
	/** Set while the main pane shows the box for a new question instead of a session. */
	readonly asking = signal<{ scope: AskScope; seed: string } | null>(null);
	/** Whether the Agents tab's Worktrees section is unfolded. */
	readonly treesShown = signal(false);
	/** The group whose attempts the main pane is comparing, if any. */
	readonly comparing = signal<string | null>(null);
	/**
	 * A history question asked from the History tab stays there: its main pane shows the question box,
	 * then the session (`id`), instead of switching to the Agents tab. `open` is false while a commit is shown instead.
	 */
	readonly historyChat = signal<{ id: string | null; open: boolean } | null>(null);
	/** `historyChat` while it belongs to the repository on screen. */
	readonly docked = computed(() => {
		const chat = this.historyChat();
		const repo = this.repos.repo()?.id;
		if (!chat || !repo) {
			return null;
		}
		return chat.id ? (this.sessions().some((s) => s.id === chat.id && s.repoId === repo) ? chat : null) : chat;
	});
	/** Bumped when a link selects a commit, so the History list can scroll to it. */
	readonly commitShown = signal(0);
	/** The investigation whose recorded run the main pane is replaying, if any. */
	readonly replaying = signal<string | null>(null);
	/** The box for describing a bug to investigate is open, with this terminal output (possibly none) to go with it. */
	readonly investigateDraft = signal<{ output: string } | null>(null);
	private readonly _allowed = signal<Record<string, string[]>>(loadAllowed());

	/** Sessions of the repository that is open, newest first. */
	readonly current = computed<AgentSession[]>(() => {
		const id = this.repos.repo()?.id;
		return this.sessions()
			.filter((s) => s.repoId === id)
			.sort((a, b) => b.updated - a.updated);
	});
	readonly selected = computed<AgentSession | null>(() => this.current().find((s) => s.id === this.selectedId()) ?? null);
	readonly activeWorktree = computed<Worktree | null>(() => this.worktrees().find((w) => w.active && !w.isMain) ?? null);
	/** Across every repository. */
	readonly running = computed<number>(() => this.sessions().filter((s) => s.status === 'running').length);
	/** Sessions, in any repository, that ended a turn nobody has looked at yet. */
	readonly unread = computed<number>(() => this.sessions().filter((s) => s.unread).length);

	private _listening: Promise<void> | null = null;
	/** Called after a turn of any session has ended (`PipelineStore` drives its tasks from here). */
	readonly turnEnded = new Map<string, (id: string, ok: boolean, stopped: boolean) => void>();
	/** Called when a task's work has landed: merged from here, or found in the main branch (`PipelineStore` cleans up then). */
	readonly landed = new Map<string, (id: string) => void>();
	/** When each session's pull request was last asked about on the host (`askPr`). */
	private readonly _prAsked = new Map<string, number>();
	/**
	 * Images and files waiting in a composer: by session, and by `DRAFT_IMAGES` for the boxes that start one.
	 * In memory only, like the text beside them, but they outlive the pane (rebuilt on a tab switch).
	 */
	readonly attached = signal<Record<string, Attachment[]>>({});
	/** Ones being made ready, by the same keys. */
	readonly attaching = signal<Record<string, number>>({});
	/** The images of the transcript on screen as `data:` addresses ('' for one whose file is gone). One session's at a time. */
	private readonly _shots = new Map<string, string>();
	private _shotsOf: string | null = null;
	private readonly _shotsLoading = new Set<string>();
	private readonly _shotsSeen = signal(0);

	/** Sessions changed since they were last written, each with the timer that will write it. */
	private readonly _unsaved = new Map<string, number>();
	/** Sessions being written right now: one write per session at a time, since async commands can overtake each other. */
	private readonly _writing = new Map<string, Promise<void>>();
	/** Changed again while being written. */
	private readonly _again = new Set<string>();
	/** The last write failed and the user has been told; said again only after one succeeds in between. */
	private _saveFailed = false;
	/** Sessions with a Claude Code process that has not reported back yet. */
	private readonly _live = new Set<string>();
	private readonly _waiting = new Map<string, (() => void)[]>();

	private get backend(): BackendService {
		return Injector.get(BackendService);
	}
	private get repos(): RepoStore {
		return Injector.get(RepoStore);
	}
	private get toast(): ToastService {
		return Injector.get(ToastService);
	}

	private fail(e: unknown): void {
		this.toast.error('That did not work', asAppError(e).message.slice(0, 400));
	}

	// ---- lifecycle ----------------------------------------------------------

	/** Subscribe to Claude Code's events, once. Everything that starts a turn waits for this. */
	private listen(): Promise<void> {
		return (this._listening ??= (async () => {
			await this.backend.listen<AgentEvent>('agent-event', (p) => this.onEvent(p));
			await this.backend.listen<AgentDone>('agent-done', (p) => this.onDone(p));
			await this.backend.listen<InvestigateApproval>('investigate-approval', (p) => this.onApproval(p));
			await this.backend.listen<InvestigateProgress>('investigate-progress', (p) => this.onProgress(p));
			this.backend
				.agentAvailable()
				.then((v) => this.cli.set(v))
				.catch(() => this.cli.set(null));
		})());
	}

	/** Called when anything showing agents appears (the Agents tab, the toolbar's board button). Safe to call again. */
	async init(): Promise<void> {
		// A pull request merged on the host shows once fetched: read the worktrees again then (`settleReviews`).
		this.repos.fetched.set('agents', (id) => void (id === this.repos.repo()?.id && this.loadWorktrees()));
		await this.restored;
		await this.listen();
		await this.loadWorktrees();
	}

	async loadWorktrees(): Promise<void> {
		const id = this.repos.repo()?.id;
		if (!id) {
			this.worktrees.set([]);
			return;
		}
		try {
			const trees = await this.backend.worktrees(id);
			if (id === this.repos.repo()?.id) {
				this.worktrees.set(trees);
				this.settleReviews(id, trees);
			}
		} catch {
			this.worktrees.set([]);
		}
	}

	/**
	 * A task with a worktree of its own needs the user until its work is dealt with, not until they
	 * have looked at it. That is: merged from here (`merge`), marked done (`markDone`), or, seen in the
	 * list of worktrees, the worktree is gone, or it is clean and either made no commit or its commit
	 * is already in the main checkout's branch or the remote's default branch (`Worktree.landed`).
	 */
	private settleReviews(repoId: string, trees: Worktree[]): void {
		if (!trees.length) {
			return;
		}
		const settled = this.sessions().filter((s) => {
			if (s.repoId !== repoId || !s.review || !s.isolated || s.status === 'running') {
				return false;
			}
			const tree = trees.find((w) => samePath(w.path, s.cwd));
			return !tree || (tree.changes === 0 && (tree.head === s.base || tree.landed));
		});
		// Its work is dealt with; a question it asked is still open (one that changed nothing lands here at once).
		for (const s of settled) {
			this.update(s.id, (x) => ({ ...x, review: false }), false);
		}
		// A pipeline waiting to ship whose worktree is gone, or whose work is in the main branch already, has shipped.
		for (const s of this.sessions()) {
			const p = s.pipeline;
			if (s.repoId !== repoId || !p || p.step !== 'ship' || !p.waiting || s.status === 'running') {
				continue;
			}
			const tree = trees.find((w) => samePath(w.path, s.cwd));
			// A job is never done on a guess: a worktree with no commit of its own counts as landed, and one that is gone says nothing.
			if (s.job && (!tree || tree.head === s.base)) {
				continue;
			}
			if (!tree || (tree.changes === 0 && tree.landed)) {
				this.update(s.id, (x) => ({ ...settledOf(x), pipeline: x.pipeline ? { ...x.pipeline, step: 'done', waiting: false, note: null, steps: { ...x.pipeline.steps, ship: { ...x.pipeline.steps.ship, state: 'done', summary: tree ? 'Its work is in the main branch.' : 'Its worktree was removed.' } } } : null }), false);
				// Its commits are in the main branch (a pull request merged on the host): what is left of it goes.
				if (tree) {
					this.landed.forEach((hook) => hook(s.id));
				}
			}
		}
		// A task shipped as a pull request keeps its worktree for the review's changes. Once its commits are in
		// the main branch (merged on the host, then fetched), what is left of it goes. A squashed or rebased merge
		// leaves other commits there, so the host is asked about its pull request (`askPr`).
		// A task the user took over is cleaned up the same way once what it committed is in the main branch.
		// Not one that committed nothing: an untouched worktree counts as landed, and the user may be about to work in it.
		for (const s of this.sessions()) {
			const p = s.pipeline ?? s.tookOver;
			if (s.repoId !== repoId || !p || s.status === 'running' || p.steps.ship.summary.endsWith('in the main branch.')) {
				continue;
			}
			// A pipeline that is still going has its own ship step; only one done, or waiting at Ship, with a pull request is looked after here.
			if (s.pipeline && (!s.pipeline.pr || !prSettles(s.pipeline))) {
				continue;
			}
			const tree = trees.find((w) => !w.isMain && samePath(w.path, s.cwd));
			if (!tree || tree.changes !== 0 || tree.head === s.base) {
				continue;
			}
			if (tree.landed) {
				this.prLanded(s.id, p.pr ? `Pull request #${p.pr.id} was merged: its work is in the main branch.` : 'Its work is in the main branch.');
			} else if (p.pr) {
				void this.askPr(s.id, p.pr.id, tree.head);
			}
		}
	}

	/**
	 * Ask the host, through the user's own gh / az / glab, whether a task's pull request was merged: a squash or
	 * rebase merge leaves its commits out of the main branch, so `Worktree.landed` never says so. At most every
	 * `PR_ASK_EVERY_MS` per session. Only a merged pull request whose branch ends at the worktree's commit counts,
	 * so work committed after it was merged is never deleted. A tool that is missing or signed out says nothing:
	 * Mark done still cleans up.
	 */
	private async askPr(id: string, number: string, head: string): Promise<void> {
		const last = this._prAsked.get(id);
		if (last !== undefined && Date.now() - last < PR_ASK_EVERY_MS) {
			return;
		}
		this._prAsked.set(id, Date.now());
		const s = this.find(id);
		if (!s) {
			return;
		}
		let answer: PrState;
		try {
			answer = await this.backend.prState(s.repoId, number);
		} catch {
			return;
		}
		if (answer.state !== 'merged' || !answer.head || answer.head !== head) {
			return;
		}
		// The world may have moved while the host answered: the worktree must still be as it was asked about.
		const now = this.find(id);
		const p = now?.pipeline ?? now?.tookOver;
		const tree = this.worktrees().find((w) => !w.isMain && now && samePath(w.path, now.cwd));
		if (!now || !p || now.status === 'running' || (now.pipeline && !prSettles(now.pipeline)) || p.steps.ship.summary.endsWith('in the main branch.') || !tree || tree.changes !== 0 || tree.head !== head) {
			return;
		}
		this.prLanded(id, `Pull request #${number} was merged on the host: its work is in the main branch.`);
	}

	/** A task's work is in the main branch: say so on its Ship step, and let what is left of it be cleaned up. */
	private prLanded(id: string, summary: string): void {
		this._prAsked.delete(id);
		this.update(
			id,
			(x) => {
				const p = x.pipeline;
				if (p && p.step !== 'done') {
					// Waiting at Ship again after more work, which the pull request had: it has shipped.
					return { ...settledOf(x), pipeline: { ...p, step: 'done', waiting: false, note: null, steps: { ...p.steps, ship: { ...p.steps.ship, state: 'done', summary } } } };
				}
				return p ? { ...x, pipeline: withShipped(p, summary) } : x.tookOver ? { ...x, tookOver: withShipped(x.tookOver, summary) } : x;
			},
			false
		);
		this.landed.forEach((hook) => hook(id));
	}

	/**
	 * The Mark done button. A session with a branch of its own asks first (`ms-mark-done`), with a box to
	 * delete what it left behind; anything else is marked done at once.
	 */
	async askDone(id: string): Promise<void> {
		const s = this.find(id);
		if (!s?.isolated || !s.branch) {
			this.markDone(id);
			return;
		}
		// What the dialog warns of (uncommitted changes, commits in no main branch) comes from its worktree as it is now.
		const trees = await this.backend.worktrees(s.repoId).catch(() => null);
		const tree = trees?.find((w) => !w.isMain && samePath(w.path, s.cwd)) ?? null;
		this.doneAsking.set({ id, tree, known: !!trees });
		Injector.get(DialogService).open('mark-done' as Parameters<DialogService['open']>[0]);
	}

	/** The session Mark done is asking about (`askDone`), and its worktree when there still is one (`known` false: the list could not be read). */
	readonly doneAsking = signal<{ id: string; tree: Worktree | null; known: boolean } | null>(null);

	/** The Mark done dialog's cleanup box, remembered from one time to the next. */
	readonly cleanupOnDone = signal(readCleanupSetting(DONE_CLEANUP_KEY));

	setCleanupOnDone(on: boolean): void {
		this.cleanupOnDone.set(on);
		try {
			localStorage.setItem(DONE_CLEANUP_KEY, on ? 'on' : 'off');
		} catch {
			/* private mode: it holds for this run */
		}
	}

	/** The user says a session needs nothing more from them. Its worktree and branch stay as they are. */
	markDone(id: string): void {
		this.update(id, (s) => ({ ...settledOf(s), unread: false, pipeline: s.pipeline ? { ...s.pipeline, step: 'done', waiting: false, note: null } : s.pipeline }), false);
	}

	/** Change a session's pipeline. `touch` false leaves "how long ago" alone. */
	patchPipeline(id: string, change: (p: Pipeline, s: AgentSession) => Pipeline, touch = true): void {
		this.update(id, (s) => (s.pipeline ? { ...s, pipeline: change(s.pipeline, s) } : s), touch);
	}

	/**
	 * A task's pipeline ends and its session goes on as an open-ended one, with `record` kept to read. One way:
	 * the record's proofs stop being about the work the moment the user changes it.
	 */
	endPipeline(id: string, record: Pipeline): void {
		// Work it has done waits to be looked at like any open-ended task's; a turn still going says so when it ends.
		this.update(id, (s) => (s.pipeline ? { ...s, pipeline: null, tookOver: record, review: s.review || (s.status !== 'running' && record.step !== 'plan') } : s));
	}

	/** A session by id, in any repository. */
	get(id: string): AgentSession | null {
		return this.find(id);
	}

	/** Change what an orchestrator or a job keeps on its session. `touch` false leaves "how long ago" alone. */
	amend(id: string, change: (s: AgentSession) => AgentSession, touch = false): void {
		this.update(id, change, touch);
	}

	/**
	 * The project's orchestrator, made when there is none: one per repository, in the main checkout, which it can
	 * only read. Making it asks nothing of Claude; that starts with the first message.
	 */
	orchestrator(repoId: string): AgentSession | null {
		const known = this.sessions().find((s) => s.kind === 'orchestrate' && s.repoId === repoId);
		const repo = this.repos.app()?.repos.find((r) => r.id === repoId);
		if (known || !repo) {
			return known ?? null;
		}
		const made = this.newSession(repoId, 'Orchestrator', repo.path, null, { kind: 'orchestrate', mode: 'default', orchestration: { cards: [], queue: [], rules: null } });
		this.save([...this.sessions(), made]);
		return made;
	}

	/** Turns what is typed to an orchestrator into what it is sent: its rules, the jobs as they stand, then the message (`OrchestratorStore`). */
	orchestratorWire: ((id: string, text: string) => Promise<string>) | null = null;

	/**
	 * The new list of sessions. Whatever differs from the old one is written to its file: at once
	 * when the session is not mid-turn (a turn ended, a session was made, removed or marked),
	 * otherwise within `SAVE_EVERY_MS`, so a stream of events is a write every half second at most.
	 */
	private save(sessions: AgentSession[]): void {
		const before = new Map(this.sessions().map((s) => [s.id, s]));
		this.sessions.set(sessions);
		for (const s of sessions) {
			if (before.get(s.id) !== s) {
				this.persist(s.id, s.status === 'running' ? SAVE_EVERY_MS : 0);
			}
			before.delete(s.id);
		}
		for (const id of before.keys()) {
			this.persist(id, 0); // removed: its file goes
		}
	}

	/** Write a session within `delay` ms. A write already waiting is brought forward, never pushed back. */
	private persist(id: string, delay: number): void {
		if (delay === 0) {
			void this.write(id);
		} else if (!this._unsaved.has(id)) {
			this._unsaved.set(id, window.setTimeout(() => void this.write(id), delay));
		}
	}

	/** One session to its file, as it is now (or its file removed when the session is gone). */
	private write(id: string): Promise<void> {
		window.clearTimeout(this._unsaved.get(id));
		this._unsaved.delete(id);
		const running = this._writing.get(id);
		if (running) {
			this._again.add(id);
			return running;
		}
		const run = (async () => {
			do {
				this._again.delete(id);
				const session = this.find(id);
				try {
					await this.backend.agentSessionSave(id, session ? JSON.stringify(session) : null);
					this._saveFailed = false;
				} catch (e) {
					// Nothing fails silently: the session is still in the window, and the next change tries again.
					if (!this._saveFailed) {
						this._saveFailed = true;
						this.toast.show({ variant: 'error', title: 'Agent history is not being saved', message: `${asAppError(e).message.slice(0, 300)} The sessions stay here until the app closes; they are written again as soon as that works.`, duration: 0 });
					}
				}
			} while (this._again.has(id));
		})().finally(() => this._writing.delete(id));
		this._writing.set(id, run);
		return run;
	}

	/** Everything not yet written, now: before the window goes, and for scripts that want to look at the files. */
	async flush(): Promise<void> {
		await Promise.all([...this._unsaved.keys()].map((id) => this.write(id)));
		await Promise.all([...this._writing.values()]);
	}

	/**
	 * Read the saved sessions, once. What an earlier version kept in browser storage is moved to
	 * files the first time, and only removed from there when every one of them was written.
	 */
	private async restore(): Promise<void> {
		// The window going away (closed, reloaded) takes what was not written yet: at most half a second of a turn.
		window.addEventListener('pagehide', () => void this.flush());
		window.addEventListener('beforeunload', () => void this.flush());
		const saved: unknown[] = [];
		const unreadable: string[] = [];
		try {
			const stored = await this.backend.agentSessionsLoad();
			unreadable.push(...stored.unreadable);
			for (const text of stored.sessions) {
				try {
					saved.push(JSON.parse(text));
				} catch {
					unreadable.push('a session file that is not JSON');
				}
			}
		} catch (e) {
			this.toast.show({ variant: 'error', title: 'Agent history could not be read', message: asAppError(e).message.slice(0, 300), duration: 0 });
		}
		const have = new Set(saved.map((s) => (s as { id?: unknown } | null)?.id));
		const old = isDesktop() ? legacy() : [];
		const moving = revive(old.filter((s) => !have.has((s as { id?: unknown } | null)?.id)));
		// A session started while this was reading is newer than anything read.
		const started = this.sessions();
		const read = [...revive(saved), ...moving].filter((s) => !started.some((x) => x.id === s.id));
		this.sessions.set([...read, ...started]);
		if (unreadable.length) {
			this.toast.show({ variant: 'warning', title: `${unreadable.length} saved agent session${unreadable.length === 1 ? '' : 's'} could not be read`, message: `${unreadable.slice(0, 3).join(', ')}. The file${unreadable.length === 1 ? ' is' : 's are'} left where ${unreadable.length === 1 ? 'it is' : 'they are'}.`, duration: 0 });
		}
		if (old.length) {
			await Promise.all(moving.map((s) => this.write(s.id)));
			if (!this._saveFailed) {
				try {
					localStorage.removeItem(KEY);
				} catch {
					/* blocked storage */
				}
			}
		}
	}

	/** Resolves when the saved sessions are in `sessions`. */
	readonly restored: Promise<void> = this.restore();

	/** `touch` false leaves "how long ago" alone: marking something as seen is not activity. */
	private update(id: string, change: (s: AgentSession) => AgentSession, touch = true): void {
		// Events for one-shot questions (AiService) share the channel; they are not sessions.
		if (!this.sessions().some((s) => s.id === id)) {
			return;
		}
		this.save(this.sessions().map((s) => (s.id === id ? timed(s, { ...change(s), updated: touch ? Date.now() : s.updated }) : s)));
	}

	private find(id: string): AgentSession | null {
		return this.sessions().find((s) => s.id === id) ?? null;
	}

	/** Is this session what the window is showing right now? */
	private watching(s: AgentSession): boolean {
		const docked = this.repos.tab() === 'history' && this.docked()?.open;
		if (document.visibilityState !== 'visible' || this.repos.repo()?.id !== s.repoId || (this.repos.tab() !== 'agents' && !docked) || this.asking()) {
			return false;
		}
		const comparing = this.comparing();
		return comparing ? comparing === s.group : this.selectedId() === s.id;
	}

	/**
	 * Resolves when the session's current turn has ended: at once if none is running, or
	 * after `timeout` ms (when given) if Claude Code has still not reported back.
	 */
	idle(id: string, timeout = 0): Promise<void> {
		if (!this._live.has(id)) {
			return Promise.resolve();
		}
		return new Promise((resolve) => {
			this._waiting.set(id, [...(this._waiting.get(id) ?? []), resolve]);
			if (timeout > 0) {
				setTimeout(resolve, timeout);
			}
		});
	}

	private settle(id: string): void {
		this._live.delete(id);
		const waiting = this._waiting.get(id) ?? [];
		this._waiting.delete(id);
		waiting.forEach((resolve) => resolve());
	}

	// ---- events from Claude Code ---------------------------------------------

	private onEvent({ key, event }: AgentEvent): void {
		const type = event.type as string;
		if (type === 'system') {
			this.update(key, (s) => ({ ...s, sessionId: (event.session_id as string) ?? s.sessionId }));
			return;
		}
		if (type === 'assistant') {
			const blocks = ((event.message as { content?: Record<string, unknown>[] })?.content ?? []) as Record<string, unknown>[];
			// Only a task is asked for a brief; an investigation's last message is its report.
			const briefed = this.find(key)?.kind === 'task';
			const items: AgentItem[] = [];
			let brief: Brief | null = null;
			for (const b of blocks) {
				if (b.type === 'text' && typeof b.text === 'string' && b.text.trim()) {
					const parsed = briefed ? parseBrief(b.text) : { brief: null, rest: b.text };
					if (parsed.brief) {
						brief = parsed.brief;
						items.push({ kind: 'text', text: parsed.rest, brief: parsed.brief });
					} else {
						items.push({ kind: 'text', text: b.text });
					}
				} else if (b.type === 'tool_use') {
					const input = (b.input ?? {}) as Record<string, unknown>;
					const found = DETAIL_KEYS.find((k) => typeof input[k] === 'string');
					const about = b.name === 'Bash' && typeof input.description === 'string' ? input.description.split('\n')[0].slice(0, 120) : undefined;
					items.push({ kind: 'tool', text: String(b.name), detail: found ? String(input[found]).split('\n')[0].slice(0, 200) : undefined, ...(about ? { about } : {}) });
				}
			}
			if (items.length) {
				this.update(key, (s) => ({ ...s, items: [...s.items, ...items], ...(brief ? { brief, name: s.name || brief.title || null, ...(s.job && brief.report ? { job: { ...s.job, report: { ...brief.report, did: brief.did, needs: brief.needs } } } : {}) } : {}) }));
			}
			return;
		}
		if (type === 'result') {
			this.update(key, (s) => ({
				...s,
				sessionId: (event.session_id as string) ?? s.sessionId,
				// Claude Code reports the running total for the whole session, not this turn's share.
				cost: Number(event.total_cost_usd) || s.cost,
				items: event.is_error ? [...s.items, { kind: 'error', text: String(event.result ?? 'The agent stopped with an error.') }] : s.items,
			}));
		}
	}

	private onDone({ key, ok, error }: AgentDone): void {
		const session = this.find(key);
		if (!session) {
			return;
		}
		const stopped = session.status !== 'running';
		// Told of a job by Studio, the orchestrator answers in its transcript; the job says itself when it needs the user.
		const relayed = ok && session.kind === 'orchestrate' && [...session.items].reverse().find((i) => i.kind === 'user')?.from === 'studio';
		const watching = this.watching(session) || relayed;
		this.update(key, (s) => ({
			...s,
			status: ok || stopped ? 'idle' : 'failed',
			items: !ok && !stopped ? [...s.items, { kind: 'error', text: error || 'Claude Code exited with an error.' }] : s.items,
			unread: relayed ? s.unread : !stopped && !watching,
			// A plan changes nothing, and neither does a question.
			review: s.review || (ok && !stopped && s.kind === 'task' && s.mode !== 'plan' && !s.pipeline),
		}));
		this.settle(key);
		if (session.kind === 'investigate') {
			// Its answer is read and its worktree checked for leftover recording before anything is announced.
			void this.conclude(key, ok && !stopped);
			if (!ok && !stopped && !watching) {
				this.announce(this.find(key) ?? session, false); // a failed turn has nothing to conclude, but is still news
			}
		} else if (!stopped && !watching && !session.pipeline) {
			this.announce(this.find(key) ?? session, ok);
		}
		if (ok && !stopped && session.kind === 'task' && session.mode !== 'plan') {
			void this.checkWork(key);
			void this.reviewWork(key);
		}
		if (session.repoId === this.repos.repo()?.id) {
			// Whatever it changed should show up without waiting for the next poll.
			void this.repos.refresh();
			void this.loadWorktrees();
		}
		for (const hook of this.turnEnded.values()) {
			hook(key, ok, stopped);
		}
	}

	/** A turn ended somewhere the user is not looking: say so. The toolbar's board button carries the badge. */
	private announce(s: AgentSession, ok: boolean): void {
		const repo = this.repos.app()?.repos.find((r) => r.id === s.repoId);
		const where = repo && repo.id !== this.repos.repo()?.id ? ` · ${repo.name}` : '';
		const what = s.group ? `${nameOf(s)} (attempt ${s.attempt})` : nameOf(s);
		opens(this.toast.show({
			variant: ok ? 'success' : 'error',
			title: ok ? (s.kind === 'orchestrate' ? 'The orchestrator has news' : s.kind === 'ask' ? 'Answer ready' : s.kind === 'investigate' ? (s.investigation?.report?.found ? 'Cause found' : 'Investigation finished') : 'Agent finished') + where : `${s.kind === 'investigate' ? 'Investigation' : 'Agent'} failed${where}`,
			message: ok ? (s.kind === 'orchestrate' ? summary(s).did || what : what) : `${what}: ${lastSaid(s).slice(0, 160)}`,
			duration: 9000,
		}), () => this.open(s.id));
	}

	// ---- sessions -----------------------------------------------------------

	/** Show a session of the open repository in the main pane. */
	select(id: string | null): void {
		const chat = this.historyChat();
		if (chat?.open && chat.id !== id) {
			this.historyChat.set(chat.id ? { ...chat, open: false } : null);
		}
		this.asking.set(null);
		this._askedFrom = null;
		this.comparing.set(null);
		this.replaying.set(null);
		this.selectedId.set(id);
		if (id) {
			this.seen(id);
			// The transcript is in the main pane, which a full-window Claude workspace would hide.
			// (Resolved here, not at load: workspace.store imports this module.)
			Injector.get(WorkspaceStore).revealMain();
		}
	}

	/** The session is on screen: it no longer counts as unread. */
	seen(id: string): void {
		if (this.find(id)?.unread) {
			this.update(id, (s) => ({ ...s, unread: false }), false);
		}
	}

	/** Make the session's repository the open one. False when it is no longer in the app. */
	private async showRepo(s: AgentSession): Promise<boolean> {
		if (this.repos.repo()?.id !== s.repoId) {
			if (!this.repos.app()?.repos.some((r) => r.id === s.repoId)) {
				this.toast.warning('Repository not found', 'This agent belongs to a repository that is no longer in Melodic Studio.');
				return false;
			}
			await this.repos.selectRepo(s.repoId);
		}
		return this.repos.repo()?.id === s.repoId;
	}

	/** Go to a session wherever it lives: switch to its repository, open the Agents tab, select it. */
	/** The Agents tab's main pane back to the desk: no session, question or comparison open. */
	showDesk(): void {
		this.selectedId.set(null);
		this.comparing.set(null);
		this.asking.set(null);
	}

	async open(id: string): Promise<boolean> {
		const s = this.find(id);
		if (!s || !(await this.showRepo(s))) {
			return false;
		}
		this.repos.setTab('agents');
		this.select(s.id);
		await this.loadWorktrees();
		return true;
	}

	private newSession(repoId: string, title: string, cwd: string, branch: string | null, extra: Partial<AgentSession>): AgentSession {
		return {
			id: crypto.randomUUID(),
			repoId,
			title: title.split('\n')[0].slice(0, 80),
			cwd,
			branch,
			isolated: false,
			mode: 'acceptEdits',
			sessionId: null,
			status: 'idle',
			items: [],
			cost: 0,
			updated: Date.now(),
			started: Date.now(),
			ended: null,
			kind: 'task',
			group: null,
			attempt: 1,
			base: null,
			tools: null,
			unread: false,
			review: false,
			stopped: false,
			investigation: null,
			check: null,
			brief: null,
			name: null,
			...extra,
		};
	}

	/**
	 * Start a task: optionally make a worktree on a new branch, then run the first turn there.
	 * With `attempts` above 1 (and a branch) the same task starts in that many worktrees at once,
	 * as one group to compare afterwards.
	 */
	async start(task: NewTask): Promise<boolean> {
		return (await this.begin(task)).length > 0;
	}

	/** `start`, answering the ids of the sessions it made: none when it could not. */
	async begin(task: NewTask): Promise<string[]> {
		const quietly = task.quietly;
		const repo = quietly ? (this.repos.app()?.repos.find((r) => r.id === quietly.repoId) ?? null) : this.repos.repo();
		const prompt = task.task.trim();
		if (!repo || !prompt || this.busy() || (quietly && !task.branch.trim())) {
			return [];
		}
		this.busy.set(true);
		try {
			await this.listen();
			const branch = task.branch.trim();
			const made: { cwd: string; branch: string | null; base: string | null }[] = [];
			if (branch) {
				const wanted = task.pipeline ? 1 : Math.min(MAX_ATTEMPTS, Math.max(1, Math.floor(task.attempts ?? 1)));
				let failure: unknown = null;
				for (let n = 1; n <= wanted; n++) {
					try {
						const name = attemptBranch(branch, n);
						made.push({ cwd: await this.backend.addWorktree(repo.id, name, null), branch: name, base: null });
					} catch (e) {
						failure = e;
						break;
					}
				}
				if (!made.length) {
					throw failure;
				}
				if (failure) {
					this.fail(failure); // the attempts that did get a worktree still run
				}
				await Promise.all(made.map((m) => Injector.get(SetupStore).run(repo.id, m.cwd)));
				// Where each one starts from, so its work can be compared against that later.
				const trees = await this.backend.worktrees(repo.id).catch(() => [] as Worktree[]);
				for (const m of made) {
					m.base = trees.find((w) => samePath(w.path, m.cwd))?.head ?? null;
				}
			} else {
				made.push({ cwd: repo.worktree ?? repo.path, branch: this.repos.status()?.branch ?? null, base: this.repos.status()?.head ?? null });
			}
			const group = made.length > 1 ? crypto.randomUUID() : null;
			const sessions = made.map((m, i) => this.newSession(repo.id, prompt, m.cwd, m.branch, { isolated: !!branch, mode: task.mode, base: m.base, group, attempt: i + 1, pipeline: task.pipeline ?? null, task: prompt, ...(quietly ? { job: quietly.job, name: quietly.job.brief.name } : {}) }));
			this.save([...this.sessions(), ...sessions]);
			if (!quietly) {
				this.select(sessions[0].id);
				this.comparing.set(group);
			}
			if (!task.pipeline) {
				await Promise.all(sessions.map((s) => this.send(s.id, prompt, { images: task.images })));
			}
			if (branch) {
				await this.loadWorktrees();
				await this.repos.loadBranches(); // the new branches belong in the toolbar's list
			}
			return sessions.map((s) => s.id);
		} catch (e) {
			this.fail(e);
			return [];
		} finally {
			this.busy.set(false);
		}
	}

	/** Show the box for a new read-only question (on the Agents tab), optionally with a question already in it. */
	openAsk(scope: AskScope = 'code', seed = ''): void {
		if (scope === 'history' && this.repos.tab() === 'history') {
			this.historyChat.set({ id: null, open: true });
		} else {
			this.hideHistoryChat();
			this.repos.setTab('agents');
		}
		this.comparing.set(null);
		// The box takes the session's place; Cancel goes back to it.
		this._askedFrom = this.selectedId() ?? this._askedFrom;
		this.selectedId.set(null);
		this.asking.set({ scope, seed });
	}

	/** The session that was on screen when the box for a new question opened. */
	private _askedFrom: string | null = null;

	/** Cancel in the box for a new question: back to the session it took the place of, or to the desk. */
	cancelAsk(): void {
		const chat = this.historyChat();
		// The box in the History tab took no session's place: closing it shows the commits again.
		const back = chat?.open && !chat.id ? null : this._askedFrom;
		this.select(back && this.get(back) ? back : null);
	}

	/**
	 * Ask a question about the code (`code`) or about how it came to be (`history`). The answer
	 * arrives in a new read-only session in the checkout the app is looking at; no worktree is made.
	 */
	async ask(question: string, scope: AskScope = 'code', images: Attachment[] = []): Promise<boolean> {
		const repo = this.repos.repo();
		const text = question.trim();
		if (!repo || !text) {
			return false;
		}
		await this.listen();
		const session = this.newSession(repo.id, text, repo.worktree ?? repo.path, this.repos.status()?.branch ?? null, { kind: 'ask', mode: 'default', tools: ASK_TOOLS[scope], base: this.repos.status()?.head ?? null });
		this.save([...this.sessions(), session]);
		// Read before `select`, which closes a History box that is not this session's.
		const docked = scope === 'history' && !!this.historyChat()?.open;
		this.select(session.id);
		if (docked) {
			this.historyChat.set({ id: session.id, open: true });
		}
		await this.send(session.id, text, { images });
		return this.find(session.id)?.status !== 'failed';
	}

	// ---- images and files with a message -----------------------------------

	/**
	 * Put images and files in a composer (a session's, or a `DRAFT_IMAGES` box): pasted, dropped or picked.
	 * Each is made ready first: an image smaller, if it must be; any other file as it is.
	 */
	async attach(id: string, files: Blob[]): Promise<void> {
		const room = MAX_ATTACHED - (this.attached()[id]?.length ?? 0) - (this.attaching()[id] ?? 0);
		if (files.length > room) {
			this.toast.info(`A message takes ${MAX_ATTACHED} attachments at most`, room > 0 ? `Only the first ${room === 1 ? 'one was' : `${room} were`} added.` : 'Send these first.');
		}
		const taken = files.slice(0, Math.max(0, room));
		if (!taken.length) {
			return;
		}
		const count = (by: number): void => this.attaching.set({ ...this.attaching(), [id]: Math.max(0, (this.attaching()[id] ?? 0) + by) });
		count(taken.length);
		for (const file of taken) {
			try {
				const ready = await prepare(file);
				this.attached.set({ ...this.attached(), [id]: [...(this.attached()[id] ?? []), ready] });
			} catch (e) {
				const named = 'name' in file && typeof file.name === 'string' && !file.type.startsWith('image/') ? file.name : '';
				this.toast.error(named ? `${named} was not added` : 'That image was not added', e instanceof Error ? e.message : asAppError(e).message);
			}
			count(-1);
		}
	}

	/** Files dropped on the window from outside, by path: the native side reads them. */
	async attachFiles(id: string, paths: string[]): Promise<void> {
		const files: Blob[] = [];
		for (const path of paths) {
			try {
				const { name, mediaType, data } = await this.backend.agentFileDropped(path);
				const type = mediaType || 'application/octet-stream';
				files.push(new File([bytesOf(data)], name, { type }));
			} catch (e) {
				this.toast.error('That file was not added', asAppError(e).message);
			}
		}
		await this.attach(id, files);
	}

	detach(id: string, name: string): void {
		this.attached.set({ ...this.attached(), [id]: (this.attached()[id] ?? []).filter((a) => a.name !== name) });
	}

	/** Hand over what is in a composer, which is then empty. */
	takeAttached(id: string): Attachment[] {
		const images = this.attached()[id] ?? [];
		if (images.length) {
			this.attached.set({ ...this.attached(), [id]: [] });
		}
		return images;
	}

	/**
	 * An image of a transcript as an address for an `<img>`: null while it is being read, '' when its
	 * file is gone. Only the session on screen is kept: asking for another session's lets the last one's go.
	 */
	shot(id: string, name: string): string | null {
		this._shotsSeen();
		if (this._shotsOf !== id) {
			this._shotsOf = id;
			this._shots.clear();
		}
		const known = this._shots.get(name);
		if (known !== undefined) {
			return known;
		}
		const key = `${id}/${name}`;
		if (!this._shotsLoading.has(key)) {
			this._shotsLoading.add(key);
			const type = Object.keys(IMAGE_TYPES).find((t) => name.endsWith(`.${IMAGE_TYPES[t]}`)) ?? 'image/png';
			void this.backend
				.agentImageRead(id, name)
				.then(
					(data) => `data:${type};base64,${data}`,
					() => ''
				)
				.then((url) => {
					this._shotsLoading.delete(key);
					if (this._shotsOf === id) {
						this._shots.set(name, url);
						this._shotsSeen.set(this._shotsSeen() + 1);
					}
				});
		}
		return null;
	}

	/**
	 * Run another turn in an existing session. `shown` is what the transcript says was sent, when that is not
	 * the prompt itself; `raw` sends the prompt as it is (an investigation otherwise wraps a follow-up in its rules).
	 * `images` (and any other files among them) go with the message: they are saved in the session's folder first,
	 * and the native side reads the images there and tells Claude where the files are.
	 */
	async send(id: string, prompt: string, options: { shown?: string; raw?: boolean; from?: AgentItem['from']; images?: Attachment[]; turn?: { mode?: AgentMode; tools?: string[]; builtin?: string[]; model?: string } } = {}): Promise<void> {
		const session = this.find(id);
		const text = prompt.trim();
		const attached = options.images ?? [];
		if (!session || (!text && !attached.length) || session.status === 'running') {
			return;
		}
		await this.listen();
		const images = attached.filter((a) => !a.file);
		const files = attached.flatMap((a) => (a.file ? [{ name: a.name, data: a.data, ...a.file }] : []));
		const names = images.map((a) => a.name);
		// What the native side is told of this message's attachments (`RunOptions` in agent.rs).
		const carried = { images: names, ...(files.length ? { files: files.map(({ name, label }) => ({ name, label })) } : {}) };
		const model = options.turn?.model ? { model: options.turn.model } : session.model ? { model: session.model } : {};
		const sent: AgentItem = { kind: 'user', text: options.shown ?? text, ...(options.from ? { from: options.from } : {}), ...(names.length ? { images: names } : {}), ...(files.length ? { files: files.map(({ name, label, size }) => ({ name, label, size })) } : {}) };
		// What the language servers said is about the files as they were; the turn changes them. A review still reading them stops.
		this._reviews.get(id)?.run?.cancel();
		this.update(id, (s) => ({ ...s, status: 'running', stopped: false, unread: options.from === 'studio' && s.unread, check: null, workReview: s.workReview?.state === 'done' ? s.workReview : null, brief: null, items: [...s.items, sent] }));
		this._live.add(id);
		try {
			for (const image of images) {
				await this.backend.agentImageSave(id, image.name, image.data);
				if (this._shotsOf === id) {
					this._shots.set(image.name, image.url); // on screen already: no need to read it back
				}
			}
			for (const file of files) {
				await this.backend.agentFileSave(id, file.name, file.data);
			}
			if (session.kind === 'investigate') {
				const i = session.investigation;
				// Claude may run and record again, so the report it gave before does not stand until it answers.
				this.patch(id, { ended: null, approval: null });
				const wire = options.raw || !session.sessionId ? text : investigateFollowUp(text);
				await this.backend.agentStart(session.repoId, session.cwd, id, wire, 'acceptEdits', session.sessionId, { tools: INVESTIGATE_RULES, builtin: INVESTIGATE_BUILTIN, investigate: { target: i?.targetId ?? null }, ...carried, ...model });
			} else if (session.kind === 'ask') {
				const rules = session.tools ?? ASK_TOOLS.code;
				// The rules of the session go in once; after that Claude Code's own session remembers them.
				const wire = session.sessionId ? text : askPrompt(scopeOf(session), text);
				await this.backend.agentStart(session.repoId, session.cwd, id, wire, 'default', session.sessionId, { tools: rules, builtin: toolNames(rules), lean: true, ...carried, ...model });
			} else if (session.kind === 'orchestrate') {
				const wire = options.raw || !this.orchestratorWire ? text : await this.orchestratorWire(id, text);
				await this.backend.agentStart(session.repoId, session.cwd, id, wire, 'default', session.sessionId, { tools: ASK_TOOLS.code, builtin: ASK_TOOLS.code, orchestrate: true, ...carried, ...model });
			} else if (session.job && session.pipeline) {
				// A job's worker: exactly these tools, none of the user's settings, no way to push, and a report at the end.
				const turn = options.turn ?? {};
				const mode = turn.mode ?? session.mode;
				const limits = turn.builtin ? { tools: turn.tools ?? turn.builtin, builtin: turn.builtin } : { tools: INSTALL_RULES, builtin: WORKER_TOOLS, installs: true };
				await this.backend.agentStart(session.repoId, session.cwd, id, text, mode === 'bypassPermissions' ? 'acceptEdits' : mode, session.sessionId, { brief: true, locked: true, ...carried, ...limits, ...model });
			} else {
				// A task ends each turn with a brief (BRIEF_RULES in agent.rs), which lists show instead of the reply.
				const turn = options.turn ?? {};
				// In a worktree of its own a task may install what the project needs (the worktree has only what git
				// tracks); a turn with tools of its own, such as the plan's, keeps exactly those.
				const installs = session.isolated && !turn.tools && !turn.builtin ? { tools: INSTALL_RULES, installs: true } : {};
				const limits = { ...installs, ...(turn.tools ? { tools: turn.tools } : {}), ...(turn.builtin ? { builtin: turn.builtin } : {}) };
				await this.backend.agentStart(session.repoId, session.cwd, id, text, turn.mode ?? session.mode, session.sessionId, { brief: true, ...carried, ...limits, ...model });
			}
		} catch (e) {
			this.update(id, (s) => ({ ...s, status: 'failed', items: [...s.items, { kind: 'error', text: asAppError(e).message }] }));
			this.settle(id);
		}
	}

	async stop(id: string): Promise<void> {
		this.update(id, (s) => ({ ...s, status: 'idle', stopped: true, items: [...s.items, { kind: 'error', text: 'Stopped.' }] }));
		this.patch(id, { approval: null, checking: false });
		await this.backend.agentStop(id).catch(() => undefined);
	}

	setMode(id: string, mode: AgentMode): void {
		this.update(id, (s) => ({ ...s, mode }), false);
	}

	/** The model for the session's next turns; the conversation carries over (`--resume` with another `--model`). */
	setModel(id: string, model: string | null): void {
		this.update(id, (s) => ({ ...s, model: model || null }), false);
	}

	/** Point the whole app at a checkout (null for the main one) and open a tab on it. */
	async view(path: string | null, tab: 'changes' | 'agents' | 'files' = 'changes'): Promise<void> {
		const repo = this.repos.repo();
		if (!repo) {
			return;
		}
		try {
			await this.backend.selectWorktree(repo.id, path);
			await this.repos.switchContext(tab);
			await this.loadWorktrees();
		} catch (e) {
			this.fail(e);
		}
	}

	/** Look at what a session changed: its checkout becomes the active one, on the Changes tab. */
	async review(session: AgentSession): Promise<void> {
		if (!(await this.showRepo(session))) {
			return;
		}
		// Looking is not finishing: work in a worktree of its own waits until it is merged or marked done
		// (`settleReviews`). In the user's own checkout there is no such step, so having looked is all there is.
		this.update(session.id, (s) => ({ ...s, review: s.review && s.isolated, unread: false }), false);
		await this.view(session.isolated ? session.cwd : null);
	}

	/**
	 * Merge a session's branch into `into`, a branch the user picked (protected branches are
	 * left to a pull request instead). The merge happens where `into` is checked out: a worktree
	 * that has it, else the main checkout, which switches to it first (refused while it has
	 * uncommitted changes). With `from`, `into` is a new branch made from `from` in the main checkout.
	 */
	async merge(session: AgentSession, into: string, from: string | null = null, cleanup = false): Promise<boolean> {
		if (!session.branch || !into || into === session.branch || !(await this.showRepo(session))) {
			return false;
		}
		let merged = false;
		try {
			const trees = await this.backend.worktrees(session.repoId);
			const holder = from ? null : trees.find((w) => w.branch === into);
			if (holder && !holder.isMain) {
				await this.view(holder.path, 'agents');
			} else {
				await this.view(null, 'agents');
				const main = trees.find((w) => w.isMain);
				if (from) {
					if (!(await this.repos.createBranch(into, from))) {
						return false;
					}
				} else if (!holder) {
					if (main?.changes) {
						this.toast.error('The main checkout has uncommitted changes', `Commit or stash them before switching it to ${into}.`);
						return false;
					}
					await this.repos.loadBranches();
					const branch = this.repos.branches().find((b) => !b.isRemote && b.name === into);
					if (!branch || !(await this.repos.checkout(branch))) {
						return false;
					}
				}
			}
			merged = await this.repos.merge(session.branch);
			if (merged) {
				this.update(session.id, (x) => ({ ...settledOf(x), pipeline: x.pipeline ? { ...x.pipeline, step: 'done', waiting: false, note: null, steps: { ...x.pipeline.steps, ship: { ...x.pipeline.steps.ship, state: 'done', summary: `Merged into ${into}.` } } } : x.pipeline, tookOver: x.tookOver ? withShipped(x.tookOver, `Merged into ${into}.`) : x.tookOver }), false);
			}
		} catch (e) {
			this.fail(e);
		} finally {
			await this.loadWorktrees();
			await this.repos.loadBranches();
		}
		if (merged && (session.pipeline || session.tookOver)) {
			// A task's worktree and branch always go once its work is merged, its pushed copy too. Taking it over does not change that.
			this.landed.forEach((hook) => hook(session.id));
		} else if (merged && cleanup && session.isolated) {
			await this.cleanUpMerged(session);
		}
		return merged;
	}

	/** The Merge dialog's cleanup box, remembered from one merge to the next. */
	readonly cleanupAfterMerge = signal(readCleanupSetting());

	setCleanupAfterMerge(on: boolean): void {
		this.cleanupAfterMerge.set(on);
		try {
			localStorage.setItem(CLEANUP_KEY, on ? 'on' : 'off');
		} catch {
			/* private mode: it holds for this run */
		}
	}

	/**
	 * After a merge: the agent's worktree and branch go, but only while the worktree has nothing that
	 * was not merged (only committed work is). The branch is deleted with `-D`, since its commits were
	 * just merged into a branch that `git branch -d` may not see from the main checkout. The session stays.
	 */
	private async cleanUpMerged(session: AgentSession): Promise<void> {
		const tree = this.worktrees().find((w) => !w.isMain && samePath(w.path, session.cwd));
		if (!tree) {
			return;
		}
		if (tree.changes > 0) {
			this.toast.warning('Worktree kept', `It has ${tree.changes} uncommitted ${tree.changes === 1 ? 'change' : 'changes'}, which the merge did not take. Remove it from the Worktrees list once they are dealt with.`);
			return;
		}
		if (await this.removeWorktree(session.cwd, true, session.repoId)) {
			this.toast.success('Cleaned up', `Removed the worktree and the branch ${session.branch ?? ''}.`);
		}
	}

	private drop(id: string): void {
		this.save(this.sessions().filter((s) => s.id !== id));
		if (this.selectedId() === id) {
			this.selectedId.set(null);
		}
	}

	/** Forget a session; optionally remove its worktree and branch as well. */
	async remove(session: AgentSession, withWorktree: boolean): Promise<void> {
		if (session.status === 'running') {
			await this.stop(session.id);
			await this.idle(session.id, 4000);
		}
		if (session.kind === 'investigate') {
			// The app it started must be gone before its worktree can be.
			const tab = this.find(session.id)?.investigation?.tab;
			if (tab) {
				Injector.get(TerminalStore).close(tab);
			}
			await this.backend.investigateClose(session.id).catch(() => undefined);
			if (this.replaying() === session.id) {
				this.replaying.set(null);
			}
		}
		if (withWorktree && session.isolated) {
			if (!(await this.removeWorktree(session.cwd, true, session.repoId))) {
				return;
			}
		}
		this.drop(session.id);
		const group = session.group;
		if (group) {
			// One attempt left is not a comparison any more.
			const rest = this.attempts(group);
			if (rest.length === 1) {
				this.update(rest[0].id, (s) => ({ ...s, group: null, attempt: 1 }), false);
			}
			if (rest.length < 2 && this.comparing() === group) {
				this.comparing.set(null);
			}
		}
	}

	/**
	 * Remove a worktree. `force` also discards uncommitted changes in it and deletes its branch
	 * (unless `deleteBranch` says otherwise). `repoId` is for a repository other than the open one.
	 */
	async removeWorktree(path: string, force: boolean, repoId: string | null = null, deleteBranch = force): Promise<boolean> {
		const id = repoId ?? this.repos.repo()?.id;
		if (!id) {
			return false;
		}
		const open = id === this.repos.repo()?.id;
		const wasActive = open && this.worktrees().some((w) => samePath(w.path, path) && w.active);
		try {
			await this.backend.removeWorktree(id, path, force, deleteBranch);
			if (open) {
				if (wasActive) {
					await this.repos.switchContext('agents');
				}
				await this.loadWorktrees();
				// Its branch went with it; the toolbar's branch list should not go on offering it.
				await this.repos.loadBranches();
			}
			return true;
		} catch (e) {
			this.fail(e);
			return false;
		}
	}

	// ---- investigations ---------------------------------------------------------

	private patch(id: string, change: Partial<Investigation>, touch = false): void {
		this.update(id, (s) => (s.investigation ? { ...s, investigation: { ...s.investigation, ...change } } : s), touch);
	}

	/** Show the box for describing a bug to investigate, with terminal output (the selection, usually) to go with it. */
	openInvestigate(output = ''): void {
		this.investigateDraft.set({ output: output.trim().slice(0, 8000) });
		Injector.get(DialogService).open('investigate-start' as Parameters<DialogService['open']>[0]);
	}

	/** A branch name nothing uses yet: `investigate/x`, `investigate/x-2`, ... */
	freeBranch(wanted: string, trees: Worktree[]): string {
		const taken = new Set([...this.repos.branches().filter((b) => !b.isRemote).map((b) => b.name), ...trees.map((w) => w.branch ?? '')]);
		for (let n = 1; n < 50; n++) {
			const name = n === 1 ? wanted : `${wanted}-${n}`;
			if (!taken.has(name)) {
				return name;
			}
		}
		return `${wanted}-${Date.now().toString(36)}`;
	}

	/**
	 * Start an investigation: a worktree on `investigate/<what>` from the commit the checkout on screen is at,
	 * and a session there whose first message carries the failure, the rules and the recording format.
	 * The user's own checkout is not touched.
	 */
	async investigate(request: InvestigateRequest): Promise<boolean> {
		const repo = this.repos.repo();
		const error = request.error;
		const summary = (error?.summary || plainSummary(request.description, 120) || plainSummary(error?.text ?? '', 120)).trim();
		if (!repo || !summary || this.busy()) {
			return false;
		}
		if (this.cli() === null) {
			this.toast.error('Claude Code was not found', 'Install it and make sure `claude` runs in a terminal, then try again.');
			return false;
		}
		this.busy.set(true);
		try {
			await this.listen();
			const [targets, before] = await Promise.all([this.backend.targets(repo.id).catch(() => [] as RunTarget[]), this.backend.worktrees(repo.id).catch(() => [] as Worktree[])]);
			await this.repos.loadBranches();
			// "NullReferenceException in ApplyDiscount" when the crash names a function; compiler-made names (`<anonymous>`) say nothing.
			const fn = error?.frames?.[0]?.fn?.split(/[.:]+/).pop() ?? '';
			const named = error?.type && /^[\w$]+$/.test(fn) ? `${error.type} in ${fn}` : error?.type && error.message ? `${error.type} ${error.message}` : summary;
			const branch = this.freeBranch(investigateBranch(named), before);
			// From the commit on screen, so the code Claude reads is the code that failed.
			const cwd = await this.backend.addWorktree(repo.id, branch, this.repos.status()?.head ?? null);
			await Injector.get(SetupStore).run(repo.id, cwd);
			const base = (await this.backend.worktrees(repo.id).catch(() => [] as Worktree[])).find((w) => samePath(w.path, cwd))?.head ?? null;
			const target = request.target;
			const project = target?.group.split(' · ')[0] ?? '';
			const investigation: Investigation = {
				summary,
				description: request.description.trim(),
				targetId: target?.id ?? null,
				targetName: target ? (project === target.source || project === target.name ? target.name : `${project} · ${target.name}`) : null,
				port: null,
				step: 0,
				details: {},
				thinking: '',
				approval: null,
				runs: 0,
				started: Date.now(),
				ended: null,
				report: null,
				leftover: [],
				cleanups: 0,
				checking: false,
				tab: null,
			};
			const session = this.newSession(repo.id, summary, cwd, branch, { kind: 'investigate', isolated: true, mode: 'acceptEdits', base, investigation });
			this.save([...this.sessions(), session]);
			this.repos.setTab('agents');
			this.select(session.id);
			const prompt = investigatePrompt({
				description: request.description,
				summary: error?.summary ?? '',
				output: error?.text ?? '',
				frames: (error?.frames ?? []).slice(0, 12).map((f) => `${f.file}:${f.line}${f.fn ? ` ${f.fn}` : ''}`),
				command: request.command,
				exitCode: request.exitCode,
				targetId: target?.id ?? null,
				targets: targets.map((t) => ({ id: t.id, kind: t.kind, command: t.argv.join(' '), cwd: t.cwd })),
				runtime: recordingRuntime(target?.runtime, error?.runtime),
				branch,
				images: request.images?.filter((a) => !a.file).length ?? 0,
			});
			await this.send(session.id, prompt, { shown: `Investigate: ${request.description.trim() || summary}`, raw: true, images: request.images });
			await this.loadWorktrees();
			await this.repos.loadBranches();
			return this.find(session.id)?.status !== 'failed';
		} catch (e) {
			this.fail(e);
			return false;
		} finally {
			this.busy.set(false);
		}
	}

	private onProgress({ key, step, detail, thinking }: InvestigateProgress): void {
		const i = this.find(key)?.investigation;
		if (!i) {
			return;
		}
		const at = Math.max(1, Math.min(6, Math.round(step) || 1));
		this.patch(key, { step: at, details: detail ? { ...i.details, [String(at)]: detail } : i.details, thinking: thinking ?? i.thinking }, true);
	}

	/** What "Always allow" is remembered under: the investigation's target, in its repository. */
	private allowKey(s: AgentSession): string {
		return s.investigation?.targetName ?? '';
	}

	alwaysAllowed(s: AgentSession): boolean {
		return (this._allowed()[s.repoId] ?? []).includes(this.allowKey(s));
	}

	private onApproval(approval: InvestigateApproval): void {
		const s = this.find(approval.key);
		if (!s?.investigation) {
			// Not a session of ours any more: nothing runs for it.
			void this.backend.investigateAnswer(approval.request, false).catch(() => undefined);
			return;
		}
		this.patch(approval.key, { approval }, true);
		if (this.alwaysAllowed(s)) {
			void this.allow(s.id);
			return;
		}
		if (!this.watching(s)) {
			this.update(s.id, (x) => ({ ...x, unread: true }), false);
			const repo = this.repos.app()?.repos.find((r) => r.id === s.repoId);
			opens(this.toast.show({ variant: 'info', title: `Claude is waiting for your OK${repo && repo.id !== this.repos.repo()?.id ? ` · ${repo.name}` : ''}`, message: s.title, duration: 9000 }), () => this.open(s.id));
		}
	}

	/** Allow what the investigation asked to run. With `always`, everything it asks for this target from now on, too. */
	async allow(id: string, always = false): Promise<void> {
		const s = this.find(id);
		const approval = s?.investigation?.approval;
		if (!s || !approval) {
			return;
		}
		if (always && !this.alwaysAllowed(s)) {
			const next = { ...this._allowed(), [s.repoId]: [...(this._allowed()[s.repoId] ?? []), this.allowKey(s)] };
			this._allowed.set(next);
			try {
				localStorage.setItem(ALLOW_KEY, JSON.stringify(next));
			} catch {
				/* it will ask again next time */
			}
		}
		this.patch(id, { approval: null });
		try {
			if (approval.tool === 'http_request') {
				await this.backend.investigateAnswer(approval.request, true);
				return;
			}
			// It runs on a pty of its own, shown as a tab of the terminal panel so its output can be watched.
			const terminals = Injector.get(TerminalStore);
			const old = s.investigation?.tab;
			if (old) {
				terminals.close(old);
			}
			const what = approval.project ?? approval.target ?? (approval.tool === 'run_tests' ? 'tests' : 'app');
			let port: number | null = null;
			const tab = await terminals.addProgram({
				repoId: s.repoId,
				title: `Investigation · ${what}${approval.port ? ` :${approval.port}` : ''}`,
				cwd: s.cwd,
				kind: 'investigation',
				reveal: true,
				open: async (cols, rows) => {
					const started: InvestigateStarted = await this.backend.investigateStart(approval.request, cols, rows);
					port = started.port;
					return { key: started.key, command: started.command };
				},
			});
			const now = this.find(id)?.investigation;
			this.patch(id, { tab, port: port ?? now?.port ?? null, runs: (now?.runs ?? 0) + 1 });
		} catch (e) {
			this.fail(e);
			// Claude is told, rather than left waiting for a run that never started.
			void this.backend.investigateAnswer(approval.request, false).catch(() => undefined);
		}
	}

	/** "Don't run": Claude is told no and carries on without it. */
	async deny(id: string): Promise<void> {
		const approval = this.find(id)?.investigation?.approval;
		if (approval) {
			this.patch(id, { approval: null });
			await this.backend.investigateAnswer(approval.request, false).catch(() => undefined);
		}
	}

	/**
	 * An investigation's turn has ended: read its report, then check its worktree for recording that is still
	 * there. If any is, Claude is sent back to remove it (twice at most); the fix is never offered with recording in it.
	 */
	private async conclude(id: string, ok: boolean): Promise<void> {
		const session = this.find(id);
		if (!session?.investigation) {
			return;
		}
		if (!ok) {
			this.patch(id, { approval: null, checking: false, ended: Date.now() });
			return;
		}
		let answer = '';
		for (let i = session.items.length - 1; i >= 0 && session.items[i].kind !== 'user'; i--) {
			if (session.items[i].kind === 'text') {
				answer = session.items[i].text;
				break;
			}
		}
		const report = (answer && parseInvestigation(answer)) || session.investigation.report;
		this.patch(id, { approval: null, checking: true, report });
		let leftover: string[] = [];
		try {
			leftover = leftoverRecording((await this.changes(session)).files);
		} catch {
			/* the worktree is gone or unreadable: there is nothing to offer either way */
		}
		const now = this.find(id);
		if (!now?.investigation || now.status === 'running') {
			return;
		}
		if (leftover.length && now.investigation.cleanups < MAX_CLEANUPS) {
			this.patch(id, { checking: false, leftover, cleanups: now.investigation.cleanups + 1 });
			await this.send(id, investigateCleanup(leftover), { shown: 'The recording is still in the code. Asked Claude to remove it before the fix is shown.', raw: true });
			return;
		}
		this.patch(id, { checking: false, leftover, ended: Date.now() }, true);
		const done = this.find(id);
		if (done && !this.watching(done)) {
			this.update(id, (s) => ({ ...s, unread: true }), false);
			this.announce(done, true);
		}
		if (session.repoId === this.repos.repo()?.id) {
			void this.loadWorktrees();
		}
	}

	/**
	 * Accept fix, first half: commit what the investigation changed, in its worktree, as the user and with
	 * their message. (The second half is the ordinary merge.) Refused on the native side while recording is left.
	 */
	async commitFix(session: AgentSession, summary: string, description = ''): Promise<boolean> {
		try {
			await this.backend.investigateCommit(session.repoId, session.cwd, summary, description);
			await this.loadWorktrees();
			return true;
		} catch (e) {
			this.fail(e);
			return false;
		}
	}

	/** Discard: the investigation, its worktree and its branch all go. Nothing of it ever reached the user's checkout. */
	async discard(session: AgentSession): Promise<void> {
		await this.remove(session, true);
	}

	// ---- parallel attempts ----------------------------------------------------

	/** The sessions of one group, in attempt order. */
	attempts(group: string): AgentSession[] {
		return this.sessions()
			.filter((s) => s.group === group)
			.sort((a, b) => a.attempt - b.attempt);
	}

	/** The History tab's main pane goes back to the selected commit; the docked question can be reopened. */
	hideHistoryChat(): void {
		const chat = this.historyChat();
		if (chat?.open) {
			this.historyChat.set(chat.id && this.find(chat.id) ? { id: chat.id, open: false } : null);
			if (!chat.id) {
				this.asking.set(null);
			}
		}
	}

	/** Bring the History tab's docked question back into its main pane. */
	showHistoryChat(): void {
		const id = this.historyChat()?.id;
		if (id && this.find(id)) {
			this.select(id);
			this.historyChat.set({ id, open: true });
		}
	}

	/** Show a group's attempts side by side in the main pane. */
	compare(group: string): void {
		this.asking.set(null);
		this.comparing.set(group);
		for (const s of this.attempts(group)) {
			this.seen(s.id);
		}
	}

	// ---- the language servers' look at a task's changes -------------------------------

	/** Settings: look at an agent's changed files with the language servers when its turn ends. */
	readonly checksOn = signal(readCheckSetting());

	setChecks(on: boolean): void {
		this.checksOn.set(on);
		try {
			localStorage.setItem(CHECK_KEY, on ? 'on' : 'off');
		} catch {
			/* private mode: it holds for this run */
		}
	}

	private readonly _checkRuns = new Map<string, number>();

	/**
	 * A task's turn has ended: ask the language servers installed for the files it changed, in its own
	 * checkout, which errors are new since the commit it started from and where what it touched is used.
	 * Nothing is sent to the agent by this; `fixProblems` does that, on a click.
	 */
	async checkWork(id: string): Promise<void> {
		const session = this.find(id);
		if (!session || session.kind !== 'task' || !this.checksOn()) {
			return;
		}
		const run = (this._checkRuns.get(id) ?? 0) + 1;
		this._checkRuns.set(id, run);
		// Another turn has started, or a later check has: this one's answer is about files that have moved on.
		const stale = (): boolean => this._checkRuns.get(id) !== run || this.find(id)?.status === 'running';
		try {
			const diff = await this.changes(session);
			// A server already running in that checkout may not watch the disk itself: these are the files that moved.
			Injector.get(LspService).changed(session.cwd, changesSince(diff.files));
			const changed = diff.files.filter((f) => languageOf(f.path) !== null).slice(0, MAX_CHECKED);
			if (!changed.length || stale()) {
				return;
			}
			this.update(id, (s) => ({ ...s, check: { state: 'checking', problems: [], known: 0, impact: [], servers: [], files: 0, users: 0, finished: true } }), false);
			const result = await Injector.get(LspService).check(session.repoId, session.cwd, changed, diff.base);
			if (stale()) {
				return;
			}
			// No server installed for any of them: there is nothing to say.
			this.update(id, (s) => ({ ...s, check: result.servers.length ? { state: 'done', ...result } : null }), false);
		} catch {
			// The worktree is gone, or a server would not start (which it has said itself).
			if (!stale()) {
				this.update(id, (s) => ({ ...s, check: null }), false);
			}
		}
	}

	// ---- the review of a task's work -------------------------------------------------

	/** Review an open-ended task's work when its turn ends. Off in Settings > Review. */
	readonly reviewsOn = signal(readCheckSetting(REVIEW_KEY));

	setReviews(on: boolean): void {
		this.reviewsOn.set(on);
		try {
			localStorage.setItem(REVIEW_KEY, on ? 'on' : 'off');
		} catch {
			/* private mode: it holds for this run */
		}
	}

	private readonly _reviews = new Map<string, { n: number; run: ReviewRun | null }>();

	/**
	 * A task's turn has ended: have its work reviewed, so what a coworker would find on the pull
	 * request is found here first. Only an open-ended task in a worktree of its own: a pipeline has its
	 * Review step, and in the main checkout the uncommitted work is not only the agent's. Work that has
	 * not changed since the last review is not read again (`force` reads it anyway). Nothing is sent
	 * to the agent by this; `fixReview` does that, on a click.
	 */
	async reviewWork(id: string, force = false): Promise<void> {
		const session = this.find(id);
		if (!session || session.kind !== 'task' || session.pipeline || !session.isolated || !session.base || (!force && !this.reviewsOn())) {
			return;
		}
		const was = this._reviews.get(id);
		was?.run?.cancel();
		const mine = { n: (was?.n ?? 0) + 1, run: null as ReviewRun | null };
		this._reviews.set(id, mine);
		// Another turn has started, or a later review has: this one is about files that have moved on.
		const stale = (): boolean => this._reviews.get(id) !== mine || this.find(id)?.status === 'running';
		const blank: WorkReview = { state: 'reading', summary: '', findings: [], mark: '', against: '', at: Date.now(), cost: 0, silent: [], checked: false, truncated: false, error: '', sent: false };
		try {
			const { text, ...range } = await this.backend.pipelineReviewDiff(session.repoId, session.cwd, session.base);
			if (stale()) {
				return;
			}
			if (!range.files.length || !text.trim()) {
				this.update(id, (s) => ({ ...s, workReview: null }), false);
				return;
			}
			const mark = markOf(text);
			const last = this.find(id)?.workReview;
			if (!force && last?.state === 'done' && last.mark === mark) {
				return;
			}
			const reading: WorkReview = { ...blank, mark, against: range.against, truncated: range.truncated };
			this.update(id, (s) => ({ ...s, workReview: reading }), false);
			let cost = 0;
			mine.run = Injector.get(ReviewService).run({
				input: { scope: 'work', agent: true, branch: session.branch ?? '', against: range.against, commits: range.commits, files: range.files, diff: text, truncated: range.truncated },
				repoId: session.repoId,
				where: { repoId: session.repoId, cwd: session.cwd },
				note: pipelineReviewNote(session.task || firstAsked(session) || session.title, 'task'),
				onCost: (usd) => (cost += usd),
			});
			const review = await mine.run.result;
			if (stale()) {
				return;
			}
			this.update(id, (s) => ({ ...s, workReview: { ...reading, state: 'done', summary: review.summary, findings: review.findings, at: Date.now(), cost, silent: silentPasses(review.passes), checked: review.checked } }), false);
			const bugs = review.findings.filter((f) => f.severity === 'bug').length;
			if (bugs && !this.watching(this.find(id) ?? session)) {
				opens(this.toast.show({ variant: 'warning', title: `The review found ${bugs === 1 ? 'a bug' : `${bugs} bugs`} in ${nameOf(session)}`, message: review.findings.find((f) => f.severity === 'bug')?.title ?? '', duration: 9000 }), () => this.open(session.id));
			}
		} catch (e) {
			// Stopped by a new turn says nothing; anything else is said where the review would have been.
			if (!stale()) {
				this.update(id, (s) => ({ ...s, workReview: { ...blank, state: 'failed', error: asAppError(e).message.slice(0, 300) } }), false);
			}
		} finally {
			if (this._reviews.get(id) === mine) {
				mine.run = null;
			}
		}
	}

	/** Hand what the review found (bugs and risks; all of it when there is nothing else) back to the agent, as its next turn. */
	async fixReview(id: string): Promise<void> {
		const review = this.find(id)?.workReview;
		const worth = review?.findings.filter((f) => f.severity !== 'nit') ?? [];
		const list = worth.length ? worth : (review?.findings ?? []);
		if (!review || !list.length) {
			return;
		}
		this.update(id, (s) => ({ ...s, workReview: s.workReview ? { ...s.workReview, sent: true } : s.workReview }), false);
		await this.send(id, fixFindingsPrompt(list, review.against, 'work'), { shown: `Asked Claude to fix what the review found:\n${list.map((f) => `${f.file}${f.line !== null ? `:${f.line}` : ''} ${f.title}`).join('\n')}` });
	}

	/** Hand the errors the language servers found back to the agent, as its next turn. */
	async fixProblems(id: string): Promise<void> {
		const found = this.find(id)?.check?.problems ?? [];
		if (found.length) {
			await this.send(id, fixProblemsPrompt(found), { shown: `Asked Claude to fix the ${found.length === 1 ? 'error' : `${found.length} errors`} its change brought, as the language server reports ${found.length === 1 ? 'it' : 'them'}.` });
		}
	}

	/** Open a place the check names: the session's checkout becomes the active one, on the Files tab. */
	async openPlace(session: AgentSession, path: string, line: number, column = 1): Promise<void> {
		if (!(await this.showRepo(session))) {
			return;
		}
		await this.view(session.isolated ? session.cwd : null, 'files');
		await Injector.get(ExplorerStore).openAt(path, line, column);
	}

	/** Everything a session's checkout holds that the commit it started from does not, uncommitted and untracked work included. */
	changes(session: AgentSession): Promise<WorktreeDiff> {
		return this.backend.worktreeDiff(session.repoId, session.cwd, session.base);
	}

	/**
	 * Settle on one attempt: the others are stopped, their worktrees and branches deleted
	 * (uncommitted work included) and their sessions forgotten. The one kept becomes an ordinary agent.
	 */
	async keep(session: AgentSession): Promise<boolean> {
		const group = session.group;
		if (!group || this.busy()) {
			return false;
		}
		this.busy.set(true);
		try {
			const trees = await this.backend.worktrees(session.repoId);
			for (const other of this.attempts(group).filter((s) => s.id !== session.id)) {
				if (other.status === 'running') {
					await this.stop(other.id);
					await this.idle(other.id, 4000); // a worktree cannot go while a process still sits in it
				}
				// One that was already removed by hand has nothing left to delete.
				if (other.isolated && trees.some((w) => !w.isMain && samePath(w.path, other.cwd)) && !(await this.removeWorktree(other.cwd, true, other.repoId))) {
					return false;
				}
				this.drop(other.id);
			}
			this.update(session.id, (s) => ({ ...s, group: null, attempt: 1 }), false);
			if (this.comparing() === group) {
				this.comparing.set(null);
			}
			if (session.repoId === this.repos.repo()?.id) {
				this.selectedId.set(session.id);
			}
			return true;
		} catch (e) {
			this.fail(e);
			return false;
		} finally {
			this.busy.set(false);
		}
	}

	// ---- links in answers -----------------------------------------------------

	/** Follow a link from a session's answer. */
	async follow(session: AgentSession, ref: AgentRef): Promise<void> {
		if (ref.kind === 'url') {
			await this.backend.openUrl(ref.url).catch(() => this.toast.info('Could not open the link', ref.url));
		} else if (ref.kind === 'file') {
			await this.openFile(session, ref.path, ref.line, ref.column);
		} else {
			await this.openCommit(session, ref.hash);
		}
	}

	/** Open a repository-relative file in the Files tab, at a line when one is given. */
	async openFile(session: AgentSession, path: string, line: number | null = null, column: number | null = null): Promise<void> {
		if (!(await this.showRepo(session))) {
			return;
		}
		this.repos.setTab('files');
		const explorer = Injector.get(ExplorerStore);
		if (line) {
			await explorer.openAt(path, line, column ?? 1);
		} else {
			explorer.sync();
			explorer.open(path, true);
		}
	}

	/**
	 * Select a commit in the History tab by full or abbreviated hash, loading older history until
	 * it turns up. False when it is not on the branch that is checked out.
	 */
	async openCommit(session: AgentSession, hash: string): Promise<boolean> {
		if (!(await this.showRepo(session))) {
			return false;
		}
		const repos = this.repos;
		repos.tab.set('history');
		if (repos.compareBranch()) {
			await repos.setCompare(null); // the links point into the branch's own history
		}
		if (!repos.historyLoaded()) {
			await repos.loadHistory(true);
		}
		const find = () => repos.commits().find((c) => c.hash.startsWith(hash));
		let commit = find();
		for (let page = 0; !commit && !repos.historyEnd() && page < 50; page++) {
			const before = repos.commits().length;
			await repos.loadHistory(false);
			if (repos.commits().length === before) {
				break; // the load failed, or the repository changed under us
			}
			commit = find();
		}
		if (!commit) {
			this.toast.info('Commit not in this history', `${hash.slice(0, 10)} is not on the branch that is checked out.`);
			return false;
		}
		repos.selectCommit(commit.hash);
		this.hideHistoryChat();
		Injector.get(WorkspaceStore).revealMain();
		this.commitShown.set(this.commitShown() + 1);
		return true;
	}
}
