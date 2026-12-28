/**
 * Runs a task's pipeline (`shared/pipeline.ts`): Plan → Code → Review → Test → Fix → Ship.
 *
 * Claude's steps (plan, code, fix) are turns of the task's own agent session, so the transcript holds the
 * whole story and every turn can be followed in the session pane. The others are Studio's: after Code and
 * after each Fix it commits what changed in the agent's worktree, as the user, and pushes the branch
 * (`pipeline.rs`); Review is a one-shot read-only Claude question over the worktree's diff since the task
 * started; Test runs the project's own test targets in the worktree, on this machine. When the review has
 * nothing that blocks and every test passes, it waits for the user to ship. After `MAX_FIXES` fixes that
 * did not get there, it stops and asks. Nothing is merged into another branch by any of this, except by
 * the repository's ship rule set (`shared/ship.ts`, `ship` below): on the user's click, or by itself when
 * the user set it so and the evidence is clean.
 *
 * Every step is a plain awaitable method, so a script can drive it the way the buttons do.
 */
import { Injectable, Injector } from '@melodicdev/core/injection';
import { signal } from '@melodicdev/core/signals';
import { ToastService } from '@melodicdev/components/toast';
import { opens } from '../shared/toast-open';
import { AgentsStore, nameOf, type AgentSession } from './agents.store';
import { BackendService, asAppError, type RunTarget } from './backend.service';
import { RepoStore } from './repo.store';
import { PLAN_TOOLS, pipelineCodePrompt, pipelineFixPrompt, pipelinePlanPrompt, pipelineReviewNote } from './ai-prompts';
import { ReviewService, UnreadableReview, silentPasses } from './review.service';
import { passName } from '../shared/review';
import { afterChecks, blocking, worthFixing, combineTests, commitMessage, kindOf, modelFor, newPipeline, roundOf, withStep, type Checked, type ClaudeStep, type Pipeline, type ReviewHow, type StepName, type WaitReason, type WorkKind } from '../shared/pipeline';
import { evidenceOf, shipNote, type Evidence } from '../shared/evidence';
import { actionWords, holdsShip, prBody, prTitle, prWords, type ShipRules } from '../shared/ship';
import { ShipStore } from './ship.store';
import type { Attachment } from './agent-images';
import { samePath } from './agent-paths';
import { JOB_FIXES, briefText, type Job } from '../shared/job';
import { branchFor } from '../shared/branch-name';

export interface NewPipelineTask {
	task: string;
	kind: WorkKind;
	branch: string;
	models?: Partial<Record<ClaudeStep, string>>;
	images?: Attachment[];
}

/** At most this many test targets run per round (one per project, usually). */
const MAX_TEST_TARGETS = 4;
/** A task's worktree is not looked at again sooner than this, however often its evidence is drawn. */
const LOOK_EVERY_MS = 5000;

/** The toast's title once a task's leftovers are gone, by why they went. */
const CLEANED = { merged: 'Merged and cleaned up', discarded: 'Task discarded', done: 'Done and cleaned up' } as const;

@Injectable()
export class PipelineStore {
	private _hooked = false;
	/** Studio's own steps in progress, by session: the review question or the test run, so Stop can end it. */
	private readonly _asks = new Map<string, { cancel(): void }>();
	private readonly _testing = new Set<string>();
	/**
	 * How many times Stop or Discard was pressed for a session while no turn of Claude's was going. A step of
	 * Studio's own (commit and push, the review, the tests) notes the number when it starts and gives up at
	 * its next pause when it has risen: a push can take seconds, and the task must not run on after it said it stopped.
	 */
	private readonly _halts = new Map<string, number>();
	/** Tasks being given up: what their stopping says is not news to the user who is throwing them away. */
	private readonly _discarding = new Set<string>();
	/** Tasks being shipped right now: a second click, or the rules and a click together, do it once. */
	private readonly _shipping = new Set<string>();
	/**
	 * A message the user typed while the task waited (or after it shipped), by session: the pipeline as it stood
	 * before the turn that answers it. A turn that changed nothing in the worktree was a question, and the
	 * pipeline goes back to this instead of committing, reviewing and testing work that is the same.
	 */
	private readonly _asked = new Map<string, Pipeline>();

	/**
	 * Each task's worktree as it was when last looked at (`look`): its commit and how many uncommitted changes.
	 * The evidence at Ship says so when that is no longer what the checks saw. Not `AgentsStore.worktrees`,
	 * which is the open repository's list as of its last load and can be older than the pipeline's own commit.
	 */
	readonly trees = signal<Record<string, { head: string; changes: number }>>({});
	private readonly _looked = new Map<string, number>();

	private get agents(): AgentsStore {
		return Injector.get(AgentsStore);
	}
	private get backend(): BackendService {
		return Injector.get(BackendService);
	}
	private get toast(): ToastService {
		return Injector.get(ToastService);
	}

	/** Start following the agents' turns, once. Called by anything that shows agents. */
	init(): void {
		if (this._hooked) {
			return;
		}
		this._hooked = true;
		// Keyed, so a second copy of this store (a reloaded module) takes over instead of acting twice.
		this.agents.turnEnded.set('pipeline', (id, ok, stopped) => void this.turnEnded(id, ok, stopped));
		this.agents.landed.set('pipeline', (id) => void this.cleanUp(id, 'merged'));
	}

	private session(id: string): AgentSession | null {
		return this.agents.get(id);
	}

	private patch(id: string, change: (p: Pipeline, s: AgentSession) => Pipeline): void {
		this.agents.patchPipeline(id, change);
	}

	/** The pipeline waits on the user at its step, with this note; the step shows as "you". */
	private wait(id: string, note: string, step: StepName, reason: WaitReason = 'halted'): void {
		if (!this.session(id)?.pipeline) {
			return; // taken over while a step of Studio's was still ending
		}
		this.patch(id, (p) => withStep({ ...p, step, waiting: true, note, reason }, step, { state: 'you' }));
		const s = this.session(id);
		if (s && !this._discarding.has(id) && !this.onScreen(s)) {
			const repo = Injector.get(RepoStore).app()?.repos.find((r) => r.id === s.repoId);
			opens(this.toast.show({ variant: 'info', title: `${nameOf(s)} needs you${repo && repo.id !== Injector.get(RepoStore).repo()?.id ? ` · ${repo.name}` : ''}`, message: note, duration: 9000 }), () => this.agents.open(id));
		}
	}

	private halts(id: string): number {
		return this._halts.get(id) ?? 0;
	}

	private halt(id: string): void {
		this._halts.set(id, this.halts(id) + 1);
	}

	private onScreen(s: AgentSession): boolean {
		const repos = Injector.get(RepoStore);
		return document.visibilityState === 'visible' && repos.repo()?.id === s.repoId && repos.tab() === 'agents' && this.agents.selectedId() === s.id;
	}

	/** Look at a task's worktree now. Quiet: one that is gone, or cannot be listed, is simply not known. */
	async look(id: string, force = false): Promise<void> {
		const s = this.session(id);
		if (!s?.pipeline || !s.isolated || (!force && Date.now() - (this._looked.get(id) ?? 0) < LOOK_EVERY_MS)) {
			return;
		}
		this._looked.set(id, Date.now());
		const tree = await this.backend.worktrees(s.repoId).then((all) => all.find((w) => !w.isMain && samePath(w.path, s.cwd)) ?? null, () => null);
		const was = this.trees()[id];
		if (tree ? was?.head !== tree.head || was.changes !== tree.changes : !!was) {
			const { [id]: _gone, ...rest } = this.trees();
			this.trees.set(tree ? { ...rest, [id]: { head: tree.head, changes: tree.changes } } : rest);
		}
	}

	// ---- starting ---------------------------------------------------------------

	/** A new task: a worktree on `branch`, then its first step (the plan, or the code for a quick fix). */
	async start(input: NewPipelineTask): Promise<boolean> {
		this.init();
		const pipeline = newPipeline(input.kind, input.models ?? {});
		const started = await this.agents.start({ task: input.task, branch: input.branch, mode: 'acceptEdits', attempts: 1, images: input.images, pipeline });
		const id = this.agents.selectedId();
		if (!started || !id) {
			return false;
		}
		await this.runStep(id, input.images);
		return true;
	}

	/**
	 * Start a job's worker in the orchestrator's repository, without moving the window. Only the user's Start
	 * button calls this (`OrchestratorStore.press`). Answers its session, or null when it could not start.
	 */
	async startJob(repoId: string, job: Job): Promise<string | null> {
		this.init();
		const pipeline = { ...newPipeline(job.brief.kind), allowedFixes: JOB_FIXES };
		const trees = await this.backend.worktrees(repoId).catch(() => []);
		const [id] = await this.agents.begin({ task: briefText(job.brief), branch: this.agents.freeBranch(branchFor(job.brief.name) || 'agent/job', trees), mode: 'acceptEdits', pipeline, quietly: { repoId, job } });
		if (!id) {
			return null;
		}
		await this.runStep(id);
		return id;
	}

	/** Run the step the pipeline is at, from the start. */
	private async runStep(id: string, images: Attachment[] = []): Promise<void> {
		const s = this.session(id);
		const p = s?.pipeline;
		if (!s || !p || p.step === 'done' || p.step === 'ship') {
			return;
		}
		switch (p.step) {
			case 'plan':
				return this.plan(id, images);
			case 'code':
				return kindOf(p.kind).skips.includes('plan') ? this.code(id, '', images) : this.code(id, '');
			case 'review':
				return this.review(id);
			case 'test':
				return this.test(id);
			case 'fix':
				return this.fix(id);
		}
	}

	/** A Claude turn for one of its steps. `mark` is the session's cost before it, to tell this step's share. */
	private async turn(id: string, step: ClaudeStep, prompt: string, shown: string, extra: { mode?: 'acceptEdits' | 'default'; tools?: string[]; builtin?: string[]; images?: Attachment[]; asked?: Pipeline; from?: 'orchestrator' } = {}): Promise<void> {
		const s = this.session(id);
		if (!s?.pipeline) {
			return;
		}
		if (extra.asked) {
			this._asked.set(id, extra.asked);
		} else {
			this._asked.delete(id);
		}
		this.patch(id, (p, x) => withStep({ ...p, step, waiting: false, note: null, reason: null, mark: x.cost }, step, { state: 'run', summary: extra.asked ? 'Working on your message.' : step === 'plan' ? 'Reading the code to write a plan.' : step === 'code' ? 'Writing the code in its worktree.' : `Fixing what round ${p.fixes} found.`, lines: [] }));
		await this.agents.send(id, prompt, { shown, raw: true, images: extra.images, from: extra.from, turn: { mode: extra.mode ?? s.mode, tools: extra.tools, builtin: extra.builtin, model: modelFor(s.pipeline, step) } });
	}

	private plan(id: string, images: Attachment[] = []): Promise<void> {
		const s = this.session(id)!;
		const task = s.task || s.title;
		return this.turn(id, 'plan', pipelinePlanPrompt(task, s.pipeline!.kind, !!s.job), task, { mode: 'default', tools: PLAN_TOOLS, builtin: PLAN_TOOLS, images });
	}

	/** Ask for changes to the plan before approving it: another planning turn. */
	async revisePlan(id: string, feedback: string, from?: 'orchestrator'): Promise<void> {
		const text = feedback.trim();
		if (!text) {
			return;
		}
		await this.turn(id, 'plan', `[pipeline-plan]\nChange the plan as asked below, then give the whole plan again, ending with the brief. You can still only read and search the code.\n\n${text}`, text, { mode: 'default', tools: PLAN_TOOLS, builtin: PLAN_TOOLS, from });
	}

	/** The user approves the plan (with their answer to its question, if it asked one): coding starts. */
	async approve(id: string, answer = ''): Promise<void> {
		this.patch(id, (p) => withStep(p, 'plan', { state: 'done', summary: answer ? `Approved by you, with: ${answer}` : 'Approved by you.' }));
		await this.code(id, answer);
	}

	private code(id: string, answer: string, images: Attachment[] = []): Promise<void> {
		const s = this.session(id)!;
		const quick = kindOf(s.pipeline!.kind).skips.includes('plan');
		const prompt = pipelineCodePrompt(answer, quick && !s.sessionId ? { task: s.task || s.title, kind: s.pipeline!.kind } : null, !!s.job);
		return this.turn(id, 'code', prompt, quick && !s.sessionId ? s.task || s.title : answer ? `Plan approved: ${answer}` : 'Plan approved. Build it.', { images });
	}

	private fix(id: string): Promise<void> {
		const p = this.session(id)!.pipeline!;
		// Bugs and risks go to any fix that runs; only bugs (and failing tests) start one after the first.
		const findings = worthFixing(p.findings);
		const tests = p.tests && !p.tests.ok ? p.tests : null;
		const what = [findings.length ? `${findings.length} review ${findings.length === 1 ? 'finding' : 'findings'}` : '', tests ? tests.summary : ''].filter(Boolean).join(' and ');
		return this.turn(id, 'fix', pipelineFixPrompt({ fix: p.fixes, of: p.allowedFixes, findings, tests }), `Fix ${p.fixes} of ${p.allowedFixes}: ${what || 'what the checks found'}`);
	}

	// ---- a Claude turn ended ----------------------------------------------------------

	private async turnEnded(id: string, ok: boolean, stopped: boolean): Promise<void> {
		const s = this.session(id);
		const p = s?.pipeline;
		if (!s || !p) {
			return;
		}
		// What this turn cost, on the step it was for.
		const step: StepName = p.step === 'done' ? 'ship' : p.step;
		const share = Math.max(0, s.cost - (p.mark ?? s.cost));
		this.patch(id, (x) => withStep({ ...x, mark: undefined }, step, { cost: x.steps[step].cost + share }));
		const asked = this._asked.get(id);
		this._asked.delete(id);
		// A worker that stops and says so has stopped: nothing is committed, reviewed or tested over its head.
		const report = s.brief?.report;
		if (s.job && ok && !stopped && step !== 'plan' && (report?.state === 'needs-me' || report?.state === 'blocked')) {
			this.wait(id, s.brief?.needs ?? (report.state === 'blocked' ? 'The worker is blocked and did not say by what.' : 'The worker needs you and did not say for what.'), step);
			return;
		}
		// A job that had stopped to ask is different: its answer was what it waited for, so a report of done goes on to the checks.
		const answered = !!s.job && asked?.reason === 'halted' && ok && !stopped;
		if (asked && !answered && step !== 'plan' && (await this.untouched(s, asked))) {
			// A question, answered: nothing to commit or check, so it stands where it stood, with what the answer cost.
			this.patch(id, (x) => withStep({ ...asked, models: x.models }, step, { cost: asked.steps[step].cost + share }));
			void this.look(id, true);
			return;
		}
		if (stopped) {
			this.wait(id, 'Stopped by you. Its branch keeps everything committed so far.', step);
			return;
		}
		if (!ok) {
			const said = [...s.items].reverse().find((i) => i.kind === 'error')?.text ?? 'Claude Code failed.';
			this.wait(id, `This step failed: ${said.slice(0, 200)}`, step);
			return;
		}
		if (s.job && !report && step !== 'plan') {
			this.wait(id, 'The worker ended without its report, so nothing is taken as done. Ask it where it stands, or carry on.', step);
			return;
		}
		if (step === 'plan') {
			const plan = this.lastReply(s);
			const brief = s.brief;
			const needs = brief?.needs && !/^approve\b/i.test(brief.needs) ? brief.needs : null;
			this.patch(id, (x) => withStep({ ...x, plan }, 'plan', { summary: brief?.did ?? 'A plan is ready.', lines: [] }));
			if (kindOf(p.kind).planGate || needs) {
				this.wait(id, needs ?? 'Approve the plan to start coding.', 'plan', 'approve');
			} else {
				await this.approve(id);
			}
			return;
		}
		// Code, a fix, or a message the user sent along the way: the work is committed and checked again.
		await this.afterWork(id, step === 'fix' ? 'fix' : 'code');
	}

	/**
	 * Is the worktree still what the last checks saw: the commit they looked at, with nothing uncommitted? Then
	 * the turn that just ended changed no file git tracks or would track. Anything unknown (no checks yet, a
	 * worktree that cannot be listed) answers false, and the work is committed and checked as before.
	 */
	private async untouched(s: AgentSession, asked: Pipeline): Promise<boolean> {
		const head = asked.checked?.head;
		if (!head || !s.isolated) {
			return false;
		}
		const tree = await this.backend.worktrees(s.repoId).then((all) => all.find((w) => !w.isMain && samePath(w.path, s.cwd)) ?? null, () => null);
		return !!tree && tree.changes === 0 && tree.head === head;
	}

	/** The text of the last reply, without its brief. */
	private lastReply(s: AgentSession): string {
		const out: string[] = [];
		for (let i = s.items.length - 1; i >= 0 && s.items[i].kind !== 'user'; i--) {
			const item = s.items[i];
			if (item.kind === 'text' && item.text.trim()) {
				out.unshift(item.text.trim());
			}
		}
		return out.join('\n\n');
	}

	/** After Code or a Fix: the step is done; the review commits and pushes the work, then checks it. */
	private async afterWork(id: string, step: 'code' | 'fix'): Promise<void> {
		const brief = this.session(id)?.brief;
		this.patch(id, (x) => withStep({ ...x, step, waiting: false, note: null, reason: null }, step, { state: 'done', summary: brief?.did ?? x.steps[step].summary }));
		await this.review(id, step);
	}

	/**
	 * Commit everything in the worktree as the user and push the branch. Runs before every review, so work
	 * a stopped step left behind is committed too and never missed by a merge. Answers the worktree's commit
	 * afterwards, which is what the checks that follow look at (empty when git would not say); null when committing failed.
	 */
	private async commit(id: string, step: StepName): Promise<string | null> {
		const s = this.session(id);
		const p = s?.pipeline;
		if (!s || !p) {
			return null;
		}
		const brief = s.brief;
		const kind = step === 'fix' ? 'fix' : 'code';
		try {
			const done = await this.backend.pipelineCommit(s.repoId, s.cwd, commitMessage(kind, brief?.title ?? nameOf(s), brief?.did ?? '', p.fixes), !s.job);
			if (!done.committed) {
				return done.head;
			}
			const pushed = s.job ? `Committed ${done.head.slice(0, 7)} on this machine; pushing waits for your approval.` : done.pushed ? `Committed ${done.head.slice(0, 7)} and pushed ${s.branch ?? 'its branch'}.` : `Committed ${done.head.slice(0, 7)}; not pushed: ${done.pushError ?? 'no remote'}.`;
			this.patch(id, (x) => withStep({ ...x, pushed }, step, { lines: [...x.steps[step].lines.filter((l) => !l.startsWith('Committed ')), pushed] }));
			return done.head;
		} catch (e) {
			this.wait(id, `Committing the work failed: ${asAppError(e).message.slice(0, 200)}`, step);
			return null;
		}
	}

	// ---- Studio's steps -------------------------------------------------------------

	/** Review: a read-only question to Claude over everything the worktree has since the task started. */
	async review(id: string, after: StepName | null = null): Promise<void> {
		const before = this.session(id)?.pipeline;
		const halts = this.halts(id);
		const head = before ? await this.commit(id, after ?? (before.fixes ? 'fix' : 'code')) : null;
		if (head === null || halts !== this.halts(id)) {
			return; // committing failed, or Stop was pressed while it went
		}
		const s = this.session(id);
		const p = s?.pipeline;
		if (!s || !p) {
			return;
		}
		// What this round's checks look at: the evidence at Ship is about this commit and these files.
		const seen = (files: Checked['files'], commits: number | null, truncated = false): void => this.patch(id, (x) => ({ ...x, checked: { head, at: Date.now(), files: files.map((f) => ({ path: f.path, status: f.status })), commits, truncated } }));
		if (p.steps.review.state === 'skip') {
			// No review to list the change: ask for the files alone, and go on without them when that fails.
			const files = await this.agents.changes(s).then((d) => d.files, () => []);
			if (halts !== this.halts(id)) {
				return;
			}
			seen(files, null);
			this.patch(id, (x) => ({ ...x, findings: [] }));
			return this.test(id);
		}
		this.patch(id, (x) => withStep({ ...x, step: 'review', waiting: false, note: null, reason: null }, 'review', { state: 'run', summary: x.fixes ? `Reviewing fix ${x.fixes}.` : 'Reviewing the change.', lines: [] }));
		try {
			const { text, ...range } = await this.backend.pipelineReviewDiff(s.repoId, s.cwd, s.base);
			if (halts !== this.halts(id)) {
				return;
			}
			seen(range.files, range.commits.length, range.truncated);
			if (!range.files.length || !text.trim()) {
				this.patch(id, (x) => withStep({ ...x, findings: [] }, 'review', { state: 'done', summary: 'Nothing changed since the task started, so there was nothing to review.' }));
				return this.test(id);
			}
			const note = pipelineReviewNote(s.task || s.title, p.kind);
			const ask = Injector.get(ReviewService).run({
				input: { scope: 'work', agent: true, branch: s.branch ?? '', against: range.against, commits: range.commits, files: range.files, diff: text, truncated: range.truncated },
				repoId: s.repoId,
				note,
				model: modelFor(p, 'review'),
				where: { repoId: s.repoId, cwd: s.cwd },
				onCost: (usd) => this.patch(id, (x) => withStep(x, 'review', { cost: x.steps.review.cost + usd })),
			});
			this._asks.set(id, ask);
			const review = await ask.result.finally(() => this._asks.delete(id));
			const how: ReviewHow = { read: review.passes.filter((x) => x.ok).map((x) => passName(x.id)), silent: silentPasses(review.passes), checked: review.checked, dropped: review.dropped, learned: review.findings.filter((f) => f.lesson).length };
			const holding = blocking(review.findings, p.fixes);
			this.patch(id, (x) =>
				withStep({ ...x, findings: review.findings, checked: x.checked ? { ...x.checked, review: how } : x.checked }, 'review', {
					state: holding.length ? 'warn' : 'done',
					summary: holding.length ? `${holding.length} ${holding.length === 1 ? 'finding' : 'findings'} for Fix. ${review.summary}` : review.findings.length ? `${review.findings.length} to look at when you ship; none hold it up. ${review.summary}` : review.summary || 'No findings.',
					lines: review.findings.map((f) => `${f.file}${f.line !== null ? `:${f.line}` : ''} · ${f.severity} · ${f.title}`),
				})
			);
		} catch (e) {
			if (halts !== this.halts(id) || this.session(id)?.pipeline?.waiting) {
				return; // stopped meanwhile
			}
			if (e instanceof UnreadableReview) {
				this.wait(id, 'The review answered in a form Studio could not read. Carry on to review again.', 'review');
				return;
			}
			this.wait(id, `The review did not finish: ${asAppError(e).message.slice(0, 200)}`, 'review');
			return;
		}
		await this.test(id);
	}

	/** Test: the project's test targets, run in the worktree on this machine. Free. */
	async test(id: string): Promise<void> {
		const s = this.session(id);
		if (!s?.pipeline) {
			return;
		}
		this.patch(id, (x) => withStep({ ...x, step: 'test', waiting: false, note: null, reason: null }, 'test', { state: 'run', summary: 'Running the tests on this machine.', lines: [] }));
		const halts = this.halts(id);
		let targets: RunTarget[];
		try {
			targets = (await this.backend.pipelineTests(s.repoId, s.cwd)).slice(0, MAX_TEST_TARGETS);
		} catch (e) {
			if (halts === this.halts(id)) {
				this.wait(id, `The tests could not be found: ${asAppError(e).message.slice(0, 200)}`, 'test');
			}
			return;
		}
		if (halts !== this.halts(id)) {
			return; // Stop has said so already
		}
		const runs: { ok: boolean; command: string; output: string; code: number | null; millis: number }[] = [];
		this._testing.add(id);
		try {
			for (const t of targets) {
				this.patch(id, (x) => withStep(x, 'test', { summary: `Running ${t.argv.join(' ')}${t.cwd ? ` in ${t.cwd}` : ''}.` }));
				const run = await this.backend.pipelineTestRun(s.repoId, s.cwd, `pipeline:${id}`, t.id);
				if (run.stopped || !this._testing.has(id)) {
					return; // Stop has said so already
				}
				runs.push({ ok: run.ok, command: t.cwd ? `${run.command} (in ${t.cwd})` : run.command, output: run.output, code: run.code, millis: run.millis });
			}
		} catch (e) {
			this.wait(id, `The tests did not run: ${asAppError(e).message.slice(0, 200)}`, 'test');
			return;
		} finally {
			this._testing.delete(id);
		}
		const tests = combineTests(runs);
		this.patch(id, (x) => withStep({ ...x, tests, rounds: [...(x.rounds ?? []), roundOf(x, tests)], checked: x.checked ? { ...x.checked, at: Date.now() } : x.checked }, 'test', { state: tests.ok ? 'done' : 'warn', summary: tests.summary, lines: tests.failures }));
		await this.decide(id);
	}

	/** After a round's review and tests: ship, fix again, or ask. */
	private async decide(id: string): Promise<void> {
		const p = this.session(id)?.pipeline;
		if (!p) {
			return;
		}
		const next = afterChecks(p);
		if (next === 'ship') {
			this.patch(id, (x) => withStep(x, 'fix', { state: x.fixes ? 'done' : x.steps.fix.state === 'skip' ? 'skip' : 'next' }));
			const rules = this.rules(id);
			const next = !rules ? undefined : rules.action === 'pr' && p.pr ? `Pull request #${p.pr.id} has it already.` : rules.when === 'clean' && !this.session(id)?.job ? `The rule set “${rules.name}” ships it when nothing is left unchecked.` : `${actionWords(rules)}.`;
			this.wait(id, shipNote(p, next), 'ship', 'ship');
			void this.look(id, true);
			void this.shipAlone(id);
			return;
		}
		if (next === 'ask') {
			const holding = blocking(p.findings, p.fixes).length;
			const left = [p.tests && !p.tests.ok ? p.tests.summary : '', holding ? `${holding} review ${holding === 1 ? 'finding' : 'findings'} left` : ''].filter(Boolean).join('; ');
			this.patch(id, (x) => withStep(x, 'fix', { summary: `Stopped after ${x.fixes} ${x.fixes === 1 ? 'fix' : 'fixes'}. ${left}.`, lines: x.tests?.failures ?? [] }));
			this.wait(id, `Stopped after ${p.fixes} ${p.fixes === 1 ? 'fix' : 'fixes'}: ${left}.`, 'fix', 'limit');
			return;
		}
		this.patch(id, (x) => ({ ...x, fixes: x.fixes + 1 }));
		await this.fix(id);
	}

	// ---- the user's buttons ----------------------------------------------------------

	/** Stop whatever step is going: Claude's turn, the review, or the tests. It then waits for the user. */
	async stop(id: string): Promise<void> {
		const s = this.session(id);
		if (!s?.pipeline) {
			return;
		}
		if (s.status === 'running') {
			await this.agents.stop(id); // the turn's end says the rest
			return;
		}
		const step = s.pipeline.step === 'done' ? 'ship' : s.pipeline.step;
		this.halt(id);
		this.wait(id, 'Stopped by you. Its branch keeps everything committed so far.', step);
		this._asks.get(id)?.cancel();
		if (this._testing.delete(id)) {
			await this.backend.pipelineTestStop(`pipeline:${id}`).catch(() => undefined);
		}
	}

	/** After a stop or a failure: run the step it stopped at again. */
	async carryOn(id: string): Promise<void> {
		const p = this.session(id)?.pipeline;
		if (!p || !p.waiting) {
			return;
		}
		if (p.reason === 'approve') {
			return this.approve(id); // waiting for approval: carrying on is approving
		}
		if (p.reason === 'limit') {
			return this.oneMoreRound(id);
		}
		if (p.reason === 'ship') {
			return;
		}
		this.patch(id, (x) => ({ ...x, waiting: false, note: null, reason: null }));
		await this.runStep(id);
	}

	/**
	 * At Ship, after the worktree changed under the evidence (the user took over, or committed there): commit
	 * what is in it, then review and test again. It ends at Ship again, or in a fix when the checks say so.
	 */
	async recheck(id: string): Promise<void> {
		const p = this.session(id)?.pipeline;
		if (!p || p.step !== 'ship' || !p.waiting) {
			return;
		}
		void this.agents.checkWork(id); // the language servers look at what is there now, too
		await this.review(id);
		await this.look(id, true);
	}

	// ---- shipping by the repository's rules ---------------------------------------------

	/** What shipping means in a task's repository (`ShipStore`), or null: the user picks each time, as before. */
	rules(id: string): ShipRules | null {
		return Injector.get(ShipStore).rulesFor(this.session(id)?.repoId);
	}

	/**
	 * Was the task's pull request merged on the host, with the worktree's last commit and nothing uncommitted
	 * beside it? Then there is nothing left to ship. False when it is open or closed, when work came after it,
	 * and when the host's tool cannot be asked (the pull request is then looked for as before).
	 */
	private async prMerged(s: AgentSession, number: string): Promise<boolean> {
		try {
			const [state, trees] = await Promise.all([this.backend.prState(s.repoId, number), this.backend.worktrees(s.repoId)]);
			const tree = trees.find((w) => !w.isMain && samePath(w.path, s.cwd));
			return state.state === 'merged' && !!state.head && !!tree && tree.changes === 0 && tree.head === state.head;
		} catch {
			return false;
		}
	}

	/** The evidence for a task's change as it stands now: what the Ship step shows, and what its rules judge by. */
	evidence(s: AgentSession): Evidence {
		return evidenceOf({ pipeline: s.pipeline!, check: s.check, checksOn: this.agents.checksOn(), tree: this.trees()[s.id] ?? null });
	}

	/**
	 * Ship a task the way its repository's rule set says, from its own worktree and without moving the
	 * window anywhere: a pull request for its branch (`pipeline_pr`; the one it already has when there is
	 * one), or a merge into the rule set's branch followed by the cleanup (`pipeline_merge`). `by` is who
	 * started it: the user's click on the Ship step, or the rules themselves (`shipAlone`). False when it
	 * did not ship; the task then waits at Ship again and says why.
	 */
	async ship(id: string, by: 'you' | 'rules' = 'you', as: ShipRules | null = null): Promise<boolean> {
		const s = this.session(id);
		const p = s?.pipeline;
		const rules = as ?? this.rules(id);
		if (!s || !p || !rules || p.step !== 'ship' || !p.waiting || p.reason !== 'ship' || !s.isolated || s.status === 'running' || this._shipping.has(id)) {
			return false;
		}
		this._shipping.add(id);
		const doing = rules.action === 'pr' ? 'Opening the pull request' : `Merging into ${rules.into || 'the main branch'}`;
		// Read before the step stops waiting: what the pull request says was checked is what the user saw.
		const body = prBody(s.brief?.did ?? '', this.evidence(s));
		this.patch(id, (x) => withStep({ ...x, waiting: false, note: null, reason: null }, 'ship', { state: 'run', summary: `${doing}…` }));
		const shipped = (summary: string, more: Partial<Pipeline> = {}): void => {
			this.patch(id, (x) => withStep({ ...x, ...more, shippedBy: by === 'rules' ? rules.name : null }, 'ship', { state: 'done', summary: by === 'rules' ? `${summary} Done by the rule set “${rules.name}”, without a click.` : summary }));
			this.agents.markDone(id);
			if (by === 'rules' || !this.onScreen(s)) {
				opens(this.toast.success(`${nameOf(s)} shipped`, summary), () => this.agents.open(id));
			}
		};
		try {
			if (rules.action === 'pr' && p.pr && (await this.prMerged(s, p.pr.id))) {
				// Merged on the host with everything the worktree has (a squash merge cannot be seen in git): nothing to open.
				shipped(`Pull request #${p.pr.id} was merged on the host: its work is in the main branch.`);
				await this.cleanUp(id, 'merged');
			} else if (rules.action === 'pr') {
				if (s.job) {
					// A job's work has stayed on this machine until now: the click that brought us here is the approval to push it.
					await this.backend.pipelinePush(s.repoId, s.cwd, p.checked?.head ?? '');
				}
				const { existed, ...pr } = await this.backend.pipelinePr(s.repoId, s.cwd, prTitle(s.brief?.title || nameOf(s)), body, rules.into, rules.draft);
				shipped(prWords(pr, existed), { pr });
			} else {
				const merged = await this.backend.pipelineMerge(s.repoId, s.cwd, rules.into);
				shipped(`Merged into ${merged.into}.`);
				await this.cleanUp(id, 'merged');
			}
			return true;
		} catch (e) {
			this.patch(id, (x) => withStep(x, 'ship', { summary: '' }));
			this.wait(id, `${doing} failed: ${asAppError(e).message.slice(0, 300)}`, 'ship', 'ship');
			return false;
		} finally {
			this._shipping.delete(id);
		}
	}

	/**
	 * A task has reached Ship in a repository whose rule set acts by itself: ship it, when the evidence is
	 * clean (`holdsShip`). The language servers are asked about the work as it was just committed first,
	 * since their earlier answer may be about the turn before. Anything short of "every check passed"
	 * leaves it waiting for the user, which the Ship step says.
	 */
	private async shipAlone(id: string): Promise<void> {
		// Nothing of a job's leaves this machine, or reaches a branch of the user's, without their click.
		if (this.rules(id)?.when !== 'clean' || this.session(id)?.job) {
			return;
		}
		const halts = this.halts(id);
		await this.agents.checkWork(id);
		await this.look(id, true);
		const s = this.session(id);
		const p = s?.pipeline;
		// The rule set may have changed meanwhile, the user may have clicked, or stopped it.
		if (!s || !p || p.step !== 'ship' || !p.waiting || p.reason !== 'ship' || halts !== this.halts(id) || this.rules(id)?.when !== 'clean') {
			return;
		}
		if (holdsShip(this.evidence(s), s.brief?.needs) === null) {
			await this.ship(id, 'rules');
		}
	}

	/** Why a task waiting at Ship was not shipped by its rules, for the Ship step to say; null when its rules do not act by themselves. */
	held(s: AgentSession): string | null {
		const rules = this.rules(s.id);
		return rules?.when === 'clean' && s.pipeline ? s.job ? 'A job waits for your approval.' : holdsShip(this.evidence(s), s.brief?.needs) : null;
	}

	/** The words on the rule set's button for a task, or null without a rule set. */
	shipWords(id: string): string | null {
		const rules = this.rules(id);
		return rules ? actionWords(rules) : null;
	}

	/** At the fix limit: allow one more fix. */
	async oneMoreRound(id: string): Promise<void> {
		this.patch(id, (x) => ({ ...x, allowedFixes: x.allowedFixes + 1, waiting: false, note: null, reason: null }));
		await this.decide(id);
	}

	/**
	 * Remove what a task left behind: its worktree (anything uncommitted in it included), its branch, and the
	 * copy of the branch it pushed. After a merge (`merged`), when the user gives the task up (`discarded`), or
	 * when they mark it done and tick the box for it (`done`, any session with a worktree of its own, not only a
	 * pipeline's). A task the user took over is still a task here. The session stays, as a record of what was done.
	 */
	async cleanUp(id: string, why: 'merged' | 'discarded' | 'done'): Promise<boolean> {
		const s = this.session(id);
		if ((!s?.pipeline && !s?.tookOver && why !== 'done') || !s?.isolated || !s.branch) {
			return false;
		}
		const repos = Injector.get(RepoStore);
		try {
			if (repos.repo()?.id === s.repoId && this.agents.worktrees().some((w) => w.active && !w.isMain && samePath(w.path, s.cwd))) {
				await this.agents.view(null, 'agents'); // the app leaves the checkout before it goes
			}
			const done = await this.backend.pipelineClean(s.repoId, s.cwd, s.branch, !!s.job && why === 'merged');
			const gone = [done.removedTree ? 'its worktree' : '', done.deletedBranch ? s.branch : '', ...done.deletedRemote].filter(Boolean);
			if (gone.length) {
				this.toast.success(CLEANED[why], `Removed ${gone.join(', ')}.`);
			}
			if (done.problems.length) {
				this.toast.warning('Not everything was cleaned up', done.problems.join(' ').slice(0, 400));
			}
			if (repos.repo()?.id === s.repoId) {
				await this.agents.loadWorktrees();
				await repos.loadBranches();
			}
			return true;
		} catch (e) {
			this.toast.error('Cleaning up failed', asAppError(e).message.slice(0, 300));
			return false;
		}
	}

	/**
	 * Give a task up: stop it, then delete its worktree and branch, here and on the remote. Nothing is merged.
	 * False when the cleanup failed, so its worktree and branch are still there (and the session should stay, to find them by).
	 */
	async discard(id: string): Promise<boolean> {
		const s = this.session(id);
		if (!s?.pipeline) {
			return true;
		}
		const own = !!s.isolated && !!s.branch;
		this._discarding.add(id);
		this.halt(id);
		try {
			if (s.status === 'running') {
				await this.agents.stop(id);
				await this.agents.idle(id, 4000);
			}
			this._asks.get(id)?.cancel();
			if (this._testing.delete(id)) {
				await this.backend.pipelineTestStop(`pipeline:${id}`).catch(() => undefined);
			}
			const cleaned = await this.cleanUp(id, 'discarded');
			if (cleaned) {
				this.agents.patchPipeline(id, (p) => withStep({ ...p, step: 'done', waiting: false, note: null, reason: null }, 'ship', { state: 'skip', summary: 'Discarded: its worktree and branch were deleted.' }));
				this.agents.markDone(id);
			}
			return cleaned || !own;
		} finally {
			this._discarding.delete(id);
		}
	}

	/**
	 * The user takes the task over: from here it is an open-ended session in the same worktree and conversation,
	 * and nothing is committed, reviewed, tested or shipped for them. One way. A turn of Claude's that is going
	 * carries on as the conversation's; a step of Studio's own is called off.
	 */
	takeOver(id: string): void {
		const s = this.session(id);
		const p = s?.pipeline;
		if (!s || !p || p.step === 'done') {
			return;
		}
		this.halt(id);
		this._asks.get(id)?.cancel();
		if (this._testing.delete(id)) {
			void this.backend.pipelineTestStop(`pipeline:${id}`).catch(() => undefined);
		}
		const step = p.step;
		// The turn going now ends as the conversation's, so its cost up to here is counted now or never.
		const share = s.status === 'running' ? Math.max(0, s.cost - (p.mark ?? s.cost)) : 0;
		this.agents.endPipeline(id, withStep({ ...p, waiting: false, note: null, reason: null, mark: undefined }, step, { state: 'you', cost: p.steps[step].cost + share }));
		const { [id]: _gone, ...rest } = this.trees();
		this.trees.set(rest);
	}

	/** A different model for one of Claude's steps of this task, from its next run on. */
	setModel(id: string, step: ClaudeStep, model: string): void {
		this.agents.patchPipeline(id, (p) => ({ ...p, models: { ...p.models, [step]: model } }), false);
	}

	/**
	 * Something the user typed in the session's box. While the plan waits it changes the plan. Otherwise Claude
	 * answers it, and what it did decides the rest (`turnEnded`): a changed worktree is more work, committed and
	 * checked like any other; an untouched one was a question, and the task goes back to where it waited.
	 */
	async message(id: string, text: string, images: Attachment[] = [], from?: 'orchestrator'): Promise<void> {
		const p = this.session(id)?.pipeline;
		if (p?.step === 'plan') {
			return this.revisePlan(id, text, from);
		}
		const step: ClaudeStep = p && p.fixes ? 'fix' : 'code';
		await this.turn(id, step, text, text, { images, from, asked: p && (p.waiting || p.step === 'done') ? p : undefined });
	}
}

/** Made at load, like the other stores with work of their own, so it hears turns end from the start. */
export const pipelines = (): PipelineStore => Injector.get(PipelineStore);
