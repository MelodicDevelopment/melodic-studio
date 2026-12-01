/**
 * The review of an open-ended task's work when its turn ends (`AgentsStore.reviewWork`): what a
 * coworker would find on the pull request is looked for here first.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { world, type Call, type World } from '../test/world';
import type { AgentSession, AgentsStore, NewTask } from './agents.store';
import type { RepoStore } from './repo.store';

let w: World;
let repos: RepoStore;
let agents: AgentsStore;

const CHANGED = { scope: 'work', text: '12 +\tthis._goHomeSoon();', truncated: false, base: 'b'.repeat(40), head: '', against: 'bbbbbbb', commits: [], files: [{ path: 'src/player/queue.ts', status: 'modified' }] };
const BUG = { file: 'src/player/queue.ts', line: 12, severity: 'bug', title: 'The timer is never cancelled', detail: 'Changing the date leaves it running.' };
const RISK = { file: 'src/player/queue.ts', line: 20, severity: 'risk', title: 'No check for an empty queue', detail: '' };
const NIT = { file: 'src/player/queue.ts', line: 30, severity: 'nit', title: 'Name could be clearer', detail: '' };

const quick = (c: Call): boolean => !!(c.args.options as { quick?: boolean } | null)?.quick;
const asks = (): Call[] => w.sent('agent_start').filter(quick);
const turns = (): Call[] => w.sent('agent_start').filter((c) => !quick(c));
const prompt = (c: Call | undefined): string => String(c?.args.prompt ?? '');
const tagOf = (c: Call): string => /^\[([a-z-]+)\]/.exec(prompt(c))?.[1] ?? '';
const now = (s: AgentSession): AgentSession => agents.get(s.id)!;
const found = (findings: Record<string, unknown>[], summary = ''): string => JSON.stringify({ summary, findings });

async function tick(ms = 0): Promise<void> {
	await vi.advanceTimersByTimeAsync(ms);
	await vi.advanceTimersByTimeAsync(1);
}

/** Claude's one-shot questions are answered by their tag; a task's own turn is left to the test. A tag with no line finds nothing. */
function claude(script: Record<string, string | Error> = {}, cost = 0): void {
	w.on('agent_start', (args) => {
		if (!(args.options as { quick?: boolean } | null)?.quick) {
			return undefined;
		}
		const tag = /^\[([a-z-]+)\]/.exec(String(args.prompt))?.[1] ?? '';
		const said = script[tag] ?? (tag === 'review-verify' ? JSON.stringify({ summary: '', verdicts: [] }) : found([]));
		setTimeout(() => {
			if (said instanceof Error) {
				w.emit('agent-done', { key: args.key, ok: false, error: said.message });
				return;
			}
			w.emit('agent-event', { key: args.key, event: { type: 'result', subtype: 'success', is_error: false, result: said, total_cost_usd: cost } });
			w.emit('agent-done', { key: args.key, ok: true, error: '' });
		}, 0);
		return undefined;
	});
}

async function task(over: Partial<NewTask> = {}): Promise<AgentSession> {
	const had = new Set(agents.sessions().map((s) => s.id));
	expect(await agents.start({ task: 'Return home after a save', branch: 'agent/home', mode: 'acceptEdits', ...over })).toBe(true);
	return agents.sessions().find((s) => !had.has(s.id))!;
}

/** A task in a worktree of its own whose turn has just ended. */
async function ended(over: Partial<NewTask> = {}): Promise<AgentSession> {
	const s = await task(over);
	w.emit('agent-done', { key: s.id, ok: true, error: '' });
	await tick();
	await tick();
	return now(s);
}

async function boot(on = true): Promise<void> {
	vi.useFakeTimers();
	w = await world();
	if (on) {
		localStorage.removeItem('studio.agents.review'); // as installed: on
	}
	w.on('agent_stop', () => undefined);
	w.on('pipeline_review_diff', () => CHANGED);
	claude();
	repos = w.get((await import('./repo.store')).RepoStore);
	await repos.init();
	const lsp = w.get((await import('./lsp.service')).LspService);
	vi.spyOn(lsp, 'check').mockResolvedValue({ problems: [], known: 0, impact: [], servers: [], files: 0, users: 0, finished: true });
	vi.spyOn(lsp, 'changed').mockImplementation(() => undefined);
	agents = w.get((await import('./agents.store')).AgentsStore);
	await agents.init();
}

beforeEach(() => boot());
afterEach(() => vi.useRealTimers());

describe('when a task\'s turn ends', () => {
	test('everything it changed since it started is reviewed in its own worktree: three readers, read-only, told what was asked', async () => {
		const s = await ended();
		expect(w.sent('pipeline_review_diff').map((c) => c.args)).toEqual([{ id: s.repoId, cwd: s.cwd, base: s.base }]);
		expect(asks().map(tagOf)).toEqual(['review-push', 'review-state', 'review-reach']);
		for (const ask of asks()) {
			expect(ask.args.cwd).toBe(s.cwd);
			expect((ask.args.options as { tools: string[] }).tools).toEqual(['Read', 'Grep', 'Glob']);
			expect(prompt(ask)).toContain('Return home after a save');
			expect(prompt(ask)).toContain('this._goHomeSoon();');
		}
	});

	test('what it found is on the session, checked against the code, and nothing is sent to the agent by itself', async () => {
		claude({ 'review-push': found([BUG, NIT], 'One bug.') }, 0.2);
		const s = await ended();
		expect(s.workReview).toMatchObject({ state: 'done', summary: 'One bug.', against: 'bbbbbbb', silent: [], checked: true, truncated: false, sent: false, error: '' });
		expect(s.workReview!.findings.map((f) => [f.title, f.by])).toEqual([['The timer is never cancelled', ['diff']], ['Name could be clearer', ['diff']]]);
		expect(s.workReview!.cost).toBeCloseTo(0.8);
		expect(turns().length).toBe(1);
	});

	test('while it reads, the session says so', async () => {
		w.on('agent_start', () => undefined); // nobody answers
		const s = await ended();
		expect(s.workReview).toMatchObject({ state: 'reading', findings: [] });
	});

	test('a bug found while nobody is looking is said in a toast', async () => {
		claude({ 'review-push': found([BUG]) });
		const s = await task();
		repos.setTab('changes');
		w.emit('agent-done', { key: s.id, ok: true, error: '' });
		await tick();
		await tick();
		expect(w.toasts.some((t) => /The review found a bug in/.test(t.title) && t.message === 'The timer is never cancelled')).toBe(true);
	});

	test('a reader that gave no answer is named, and a diff that was cut is said', async () => {
		w.on('pipeline_review_diff', () => ({ ...CHANGED, truncated: true }));
		claude({ 'review-state': new Error('rate limited') });
		const s = await ended();
		expect(s.workReview).toMatchObject({ state: 'done', silent: ['State and timing'], truncated: true });
	});

	test('when no reader answers, the session says the work was not reviewed and why', async () => {
		claude({ 'review-push': new Error('not signed in'), 'review-state': new Error('not signed in'), 'review-reach': new Error('not signed in') });
		const s = await ended();
		expect(s.workReview).toMatchObject({ state: 'failed', error: 'not signed in' });
	});

	test('a worktree with nothing changed is not sent to Claude', async () => {
		w.on('pipeline_review_diff', () => ({ ...CHANGED, text: '', files: [] }));
		const s = await ended();
		expect(asks()).toEqual([]);
		expect(s.workReview).toBeNull();
	});
});

describe('what is not reviewed this way', () => {
	test('a task in the main checkout: what is uncommitted there is not only the agent\'s', async () => {
		const s = await ended({ branch: '' });
		expect(s.isolated).toBe(false);
		expect(w.sent('pipeline_review_diff')).toEqual([]);
		expect(asks()).toEqual([]);
	});

	test('a turn that failed or was stopped', async () => {
		const s = await task();
		w.emit('agent-done', { key: s.id, ok: false, error: 'boom' });
		await tick();
		expect(w.sent('pipeline_review_diff')).toEqual([]);
	});

	test('anything, once it is switched off in Settings; the choice is kept', async () => {
		agents.setReviews(false);
		expect(localStorage.getItem('studio.agents.review')).toBe('off');
		await ended();
		expect(w.sent('pipeline_review_diff')).toEqual([]);
		agents.setReviews(true);
		expect(localStorage.getItem('studio.agents.review')).toBe('on');
	});

	test('it is on unless switched off', async () => {
		expect(agents.reviewsOn()).toBe(true);
		await boot(false);
		expect(agents.reviewsOn()).toBe(false);
	});
});

describe('work that has not changed is not read twice', () => {
	test('a second turn that changed nothing asks Claude nothing more; "Review again" reads it anyway', async () => {
		claude({ 'review-push': found([RISK]) });
		const s = await ended();
		const before = asks().length;
		await agents.send(s.id, 'What does this do?');
		await tick();
		w.emit('agent-done', { key: s.id, ok: true, error: '' });
		await tick();
		await tick();
		expect(asks().length).toBe(before);
		expect(now(s).workReview?.state).toBe('done');
		void agents.reviewWork(s.id, true);
		await tick();
		await tick();
		expect(asks().length).toBe(before * 2);
	});

	test('a turn that changed the work has it read again', async () => {
		const s = await ended();
		const before = asks().length;
		w.on('pipeline_review_diff', () => ({ ...CHANGED, text: `${CHANGED.text}\n13 +\tthis._stopHomeTimer();` }));
		await agents.send(s.id, 'Cancel it too');
		await tick();
		w.emit('agent-done', { key: s.id, ok: true, error: '' });
		await tick();
		await tick();
		expect(asks().length).toBe(before + 3);
	});

	test('a new turn calls off a review that is still reading', async () => {
		w.on('agent_start', () => undefined);
		const s = await ended();
		const reading = asks().map((c) => c.args.key);
		expect(reading.length).toBe(3);
		await agents.send(s.id, 'One more thing');
		await tick();
		expect(w.sent('agent_stop').map((c) => c.args.key).sort()).toEqual([...reading].sort());
		expect(now(s).workReview).toBeNull();
	});
});

describe('asking Claude to fix what it found', () => {
	test('the bugs and risks go to the agent as its next turn, in the words of a review of the work, and are marked as sent', async () => {
		claude({ 'review-push': found([BUG, RISK, NIT]) });
		const s = await ended();
		await agents.fixReview(s.id);
		await tick();
		const turn = turns().at(-1)!;
		expect(turn.args.key).toBe(s.id);
		expect(prompt(turn)).toMatch(/^Fix what the review found \(2 findings\)/);
		expect(prompt(turn)).toContain('The timer is never cancelled');
		expect(prompt(turn)).toContain('No check for an empty queue');
		expect(prompt(turn)).not.toContain('Name could be clearer');
		expect(now(s).workReview?.sent).toBe(true);
		expect(now(s).items.at(-1)).toMatchObject({ kind: 'user', text: expect.stringContaining('Asked Claude to fix what the review found:') });
	});

	test('with nothing but nits, the nits go; with nothing found, nothing is sent', async () => {
		claude({ 'review-push': found([NIT]) });
		const s = await ended();
		await agents.fixReview(s.id);
		await tick();
		expect(prompt(turns().at(-1))).toContain('Name could be clearer');

		await boot();
		const clean = await ended();
		const before = turns().length;
		await agents.fixReview(clean.id);
		expect(turns().length).toBe(before);
	});
});

describe('after a restart', () => {
	test('a finished review is still on the session; one that was reading is not', async () => {
		claude({ 'review-push': found([BUG]) });
		const s = await ended();
		const kept = String(w.sent('agent_session_save').filter((c) => c.args.id === s.id && c.args.session).at(-1)!.args.session);
		expect(JSON.parse(kept).workReview.state).toBe('done');
		vi.useRealTimers();
		vi.useFakeTimers();
		w = await world();
		w.on('agent_start', () => undefined);
		w.on('agent_sessions_load', () => ({ sessions: [kept, JSON.stringify({ ...JSON.parse(kept), id: 'reading', workReview: { ...JSON.parse(kept).workReview, state: 'reading' } })], unreadable: [] }));
		repos = w.get((await import('./repo.store')).RepoStore);
		await repos.init();
		agents = w.get((await import('./agents.store')).AgentsStore);
		await agents.init();
		expect(agents.get(s.id)?.workReview?.findings.length).toBe(1);
		expect(agents.get('reading')?.workReview).toBeNull();
	});
});
