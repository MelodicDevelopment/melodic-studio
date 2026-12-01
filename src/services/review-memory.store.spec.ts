import { beforeEach, describe, expect, test } from 'vitest';
import { appError, settle, world, type Call, type World } from '../test/world';
import type { RepoStore } from './repo.store';
import type { ReviewMemoryStore } from './review-memory.store';
import type { ReviewMemory } from '../shared/review';

let w: World;
let repos: RepoStore;
let memory: ReviewMemoryStore;

const BASE = 'a'.repeat(40);
const HEAD = 'b'.repeat(40);
const TREE = '/cache/studio-review-replay/demo-bbbbbbbbbbbb';
const REPORT = 'After a save the page goes home on a timer. Changing the start date does not cancel it, so editing is interrupted.';
const CHANGED = { scope: 'work', text: '282 +\tthis._goHomeSoon();', truncated: false, base: BASE, head: '', against: 'aaaaaaa', commits: [{ hash: HEAD, summary: 'Return home after a save' }], files: [{ path: 'src/decisions.component.ts', status: 'modified' }] };
const NIT = { file: 'src/decisions.component.ts', line: 300, severity: 'nit', title: 'Name could be clearer', detail: '' };
const TIMER = { file: 'src/decisions.component.ts', line: 282, severity: 'bug', title: 'The return home is not cancelled when the date changes', detail: 'The picker calls the store directly.' };
const CHECK = 'When a change starts something that finishes later, list every handler and template binding that changes the same state and check each cancels it.';

type Says = string | Error | ((prompt: string, n: number) => string | Error);

const tagOf = (c: Call): string => /^\[([a-z-]+)\]/.exec(String(c.args.prompt))?.[1] ?? '';
const asked = (tag: string): Call[] => w.sent('agent_start').filter((c) => tagOf(c) === tag);
const prompt = (c: Call | undefined): string => String(c?.args.prompt ?? '');
const found = (findings: Record<string, unknown>[]): string => JSON.stringify({ summary: '', findings });
const learned = (check = CHECK, more: Record<string, unknown> = {}): string => JSON.stringify({ real: true, why: 'Nobody followed the timer into the other handlers.', pass: 'state', check, covers: null, ...more });
const caught = (yes: boolean): string => JSON.stringify({ caught: yes, finding: yes ? 1 : null });
const saved = (): ReviewMemory => JSON.parse(String(w.sent('review_memory_save').at(-1)!.args.text));

/** Claude, played by the test: each question is answered by its tag, a moment later. A tag with no line finds nothing. */
function claude(script: Record<string, Says> = {}, cost = 0): void {
	const times: Record<string, number> = {};
	w.on('agent_start', (args) => {
		const tag = /^\[([a-z-]+)\]/.exec(String(args.prompt))?.[1] ?? '';
		const n = (times[tag] = (times[tag] ?? 0) + 1);
		const line = script[tag] ?? (tag === 'review-verify' ? JSON.stringify({ summary: '', verdicts: [] }) : found([]));
		const said = typeof line === 'function' ? line(String(args.prompt), n) : line;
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

/** The state reader finds the timer once it has been handed a check, and names the check. */
const withCheck = (p: string): string => {
	const label = /^(L\d+)\. /m.exec(p.split('missed before')[1] ?? '')?.[1];
	return found(label ? [{ ...TIMER, lesson: label }] : []);
};

function miss(over: { base?: string; head?: string } = {}) {
	const repo = repos.repo()!;
	return memory.addMiss({ repoId: repo.id, repo: repo.name, text: REPORT, branch: 'issue/103364', base: over.base ?? BASE, head: over.head ?? HEAD });
}

async function boot(before: () => void = () => undefined): Promise<void> {
	w = await world();
	w.on('agent_stop', () => undefined);
	w.on('review_replay_open', () => TREE);
	w.on('review_replay_close', () => undefined);
	w.on('pipeline_review_diff', () => CHANGED);
	claude();
	before();
	repos = w.get((await import('./repo.store')).RepoStore);
	await repos.init();
	memory = w.get((await import('./review-memory.store')).ReviewMemoryStore);
	await memory.loaded;
}

beforeEach(() => boot());

describe('keeping what it learned', () => {
	test('with nothing saved it starts empty; what was saved is read back', async () => {
		expect(memory.memory()).toMatchObject({ lessons: [], misses: [], reviews: 0 });
		const kept = { ...memory.memory(), reviews: 7, lessons: [{ id: 'l1', text: 'A check.', pass: 'reach', repoId: 'r', repo: 'demo', miss: null, added: 1, proven: true, runs: 3, hits: 1, retired: false }] };
		await boot(() => w.on('review_memory_load', () => JSON.stringify(kept)));
		expect(memory.memory()).toEqual(kept);
	});

	test('a file that cannot be read is nothing learned yet, not a failure', async () => {
		await boot(() => w.on('review_memory_load', () => Promise.reject(appError('error', 'no such folder'))));
		expect(memory.memory().lessons).toEqual([]);
		expect(w.toasts).toEqual([]);
	});

	test('every change is written, one write at a time, the last state last', async () => {
		const a = miss();
		memory.removeMiss(a.id);
		miss();
		await memory.flushed();
		expect(saved().misses.length).toBe(1);
		expect(w.sent('review_memory_save').length).toBeLessThanOrEqual(3);
	});

	test('a write that fails is said once, and again only after one has worked', async () => {
		w.on('review_memory_save', () => Promise.reject(appError('error', 'disk full')));
		miss();
		await memory.flushed();
		miss();
		await memory.flushed();
		expect(w.toasts.filter((t) => t.title === 'What the review learns is not being saved').length).toBe(1);
		w.off('review_memory_save');
		miss();
		await memory.flushed();
		w.on('review_memory_save', () => Promise.reject(appError('error', 'disk full')));
		miss();
		await memory.flushed();
		expect(w.toasts.filter((t) => t.title === 'What the review learns is not being saved').length).toBe(2);
	});

	test('a miss is written down as reported, newest first, and can be forgotten', async () => {
		const a = miss();
		const b = miss();
		expect(memory.memory().misses.map((m) => m.id)).toEqual([b.id, a.id]);
		expect(a).toMatchObject({ text: REPORT, branch: 'issue/103364', base: BASE, head: HEAD, state: 'new', lesson: null });
		memory.removeMiss(a.id);
		expect(memory.memory().misses.map((m) => m.id)).toEqual([b.id]);
	});
});

describe('learning from a miss', () => {
	test('the review is run again on the commit that was reviewed, in a checkout of its own that is removed afterwards', async () => {
		claude({ 'review-push': found([TIMER]), 'review-match': caught(true) });
		const m = miss();
		await memory.learn(m.id);
		const repo = repos.repo()!;
		expect(w.sent('review_replay_open').map((c) => c.args)).toEqual([{ id: repo.id, commit: HEAD }]);
		expect(w.sent('pipeline_review_diff').map((c) => c.args)).toEqual([{ id: repo.id, cwd: TREE, base: BASE }]);
		for (const c of w.sent('agent_start')) {
			expect(c.args.cwd).toBe(TREE);
		}
		expect(w.sent('review_replay_close').map((c) => c.args)).toEqual([{ id: repo.id, path: TREE }]);
		expect(memory.learning()).toBeNull();
	});

	test('when the review as it is now finds it, nothing more is needed: no check is written', async () => {
		claude({ 'review-push': found([TIMER]), 'review-match': caught(true) }, 0.1);
		const m = miss();
		await memory.learn(m.id);
		expect(asked('review-learn')).toEqual([]);
		expect(prompt(asked('review-match')[0])).toContain(REPORT);
		expect(memory.memory().misses[0]).toMatchObject({ state: 'caught', lesson: null, note: 'The review as it is now finds this.' });
		expect(memory.memory().misses[0].cost).toBeCloseTo(0.5);
		expect(memory.memory().lessons).toEqual([]);
		expect(memory.rate()).toEqual({ caught: 1, tested: 1, total: 1 });
		expect(w.toasts.at(-1)).toMatchObject({ kind: 'success', title: 'The review as it is now finds it' });
	});

	test('when it still misses it, Claude writes a check, the review runs again with it, and a check that works is kept as proven', async () => {
		claude({ 'review-push': found([NIT]), 'review-state': withCheck, 'review-learn': learned(), 'review-match': (p) => caught(p.includes('not cancelled when the date changes')) });
		const m = miss();
		await memory.learn(m.id);
		// What the review did find is shown to the question that writes the check, with the report.
		const learn = prompt(asked('review-learn')[0]);
		expect(learn).toContain(REPORT);
		expect(learn).toContain('Name could be clearer');
		expect(asked('review-learn')[0].args.cwd).toBe(TREE);
		// Two reviews: as it was, then with the check among the state reader's instructions.
		expect(asked('review-state').map((c) => prompt(c).includes(CHECK))).toEqual([false, true]);
		const [kept] = memory.memory().lessons;
		expect(kept).toMatchObject({ text: CHECK, pass: 'state', proven: true, miss: m.id, repoId: repos.repo()!.id, runs: 0, hits: 0, retired: false });
		expect(memory.memory().misses[0]).toMatchObject({ state: 'caught', lesson: kept.id, note: 'Nobody followed the timer into the other handlers.' });
		expect(w.toasts.at(-1)).toMatchObject({ kind: 'success', title: 'The review learned a check, and now finds it' });
		// Reviews run to learn are not counted as reviews.
		expect(memory.memory().reviews).toBe(0);
		await memory.flushed();
		expect(saved().lessons[0].text).toBe(CHECK);
	});

	test('a check that does not work is written again once, told what was tried; if that fails too it is kept as unproven', async () => {
		claude({ 'review-push': found([NIT]), 'review-learn': (_p, n) => learned(n === 1 ? 'Look at timers.' : 'Follow every pending timer.'), 'review-match': caught(false) });
		const m = miss();
		await memory.learn(m.id);
		expect(asked('review-learn').length).toBe(2);
		expect(prompt(asked('review-learn')[1])).toMatch(/A wording tried before did not make the review find the problem[\s\S]*Look at timers\./);
		expect(asked('review-push').length).toBe(3);
		expect(memory.memory().lessons.map((l) => [l.text, l.proven])).toEqual([['Follow every pending timer.', false]]);
		expect(memory.memory().misses[0]).toMatchObject({ state: 'missed', lesson: memory.memory().lessons[0].id });
		expect(memory.memory().misses[0].note).toContain('the review still did not find this with it');
		expect(memory.rate()).toEqual({ caught: 0, tested: 1, total: 1 });
		expect(w.toasts.at(-1)).toMatchObject({ kind: 'warning', title: 'The review still misses it' });
	});

	test('a check that sharpens one the review already has takes its place', async () => {
		const old = { id: 'old', text: 'Look at timers.', pass: 'state', repoId: '', repo: 'demo', miss: null, added: 1, proven: null, runs: 2, hits: 0, retired: false };
		await boot(() => w.on('review_memory_load', () => JSON.stringify({ version: 1, lessons: [old], misses: [] })));
		claude({ 'review-push': found([NIT]), 'review-state': (p) => found(p.includes(CHECK) ? [TIMER] : []), 'review-learn': (p) => learned(CHECK, { covers: /(L\d)\. Look at timers\./.exec(p)![1] }), 'review-match': (p) => caught(p.includes('not cancelled when the date changes')) });
		const m = miss();
		await memory.learn(m.id);
		// On trial the old wording was left out, so the new one stood on its own.
		expect(prompt(asked('review-state')[1])).not.toContain('Look at timers.');
		expect(memory.memory().lessons.map((l) => l.text)).toEqual([CHECK]);
	});

	test('when Claude reads the code and the problem cannot happen, it says so and no check is written', async () => {
		claude({ 'review-push': found([NIT]), 'review-learn': JSON.stringify({ real: false, why: 'onChoice() cancels the timer before any date change.' }), 'review-match': caught(false) });
		const m = miss();
		await memory.learn(m.id);
		expect(memory.memory().misses[0]).toMatchObject({ state: 'disputed', lesson: null, note: 'onChoice() cancels the timer before any date change.' });
		expect(memory.memory().lessons).toEqual([]);
		expect(w.sent('review_replay_close').length).toBe(1);
	});

	test('with no commit to run it on, a check is written from the words alone and nothing is claimed for it', async () => {
		claude({ 'review-learn': learned() });
		const m = miss({ base: '', head: '' });
		await memory.learn(m.id);
		expect(w.sent('review_replay_open')).toEqual([]);
		expect(w.sent('agent_start').map(tagOf)).toEqual(['review-learn']);
		expect((w.sent('agent_start')[0].args.options as { tools: string[] }).tools).toEqual([]);
		expect(memory.memory().lessons[0]).toMatchObject({ text: CHECK, proven: null });
		expect(memory.memory().misses[0]).toMatchObject({ state: 'untested' });
		expect(memory.rate()).toEqual({ caught: 0, tested: 0, total: 1 });
	});

	test('a commit that is gone, or a range with nothing in it, is said on the miss and leaves it to be tried again', async () => {
		w.on('review_replay_open', () => Promise.reject(appError('git', 'That commit is not in this repository any more')));
		const a = miss();
		await memory.learn(a.id);
		expect(memory.memory().misses[0]).toMatchObject({ state: 'new' });
		expect(memory.memory().misses[0].note).toContain('That commit is not in this repository any more');
		expect(w.sent('agent_start')).toEqual([]);

		w.on('review_replay_open', () => TREE);
		w.on('pipeline_review_diff', () => ({ ...CHANGED, text: '', files: [] }));
		await memory.learn(a.id);
		expect(memory.memory().misses[0].note).toMatch(/Nothing changed between those two commits/);
		expect(w.sent('review_replay_close').length).toBe(1);
	});

	test('Claude Code failing half way is said on the miss, and the checkout is still removed', async () => {
		claude({ 'review-push': new Error('not signed in'), 'review-state': new Error('not signed in'), 'review-reach': new Error('not signed in') });
		const m = miss();
		await memory.learn(m.id);
		expect(memory.memory().misses[0].state).toBe('new');
		expect(memory.memory().misses[0].note).toContain('not signed in');
		expect(w.sent('review_replay_close').length).toBe(1);
		expect(memory.learning()).toBeNull();
	});

	test('one at a time: a second is refused while the first is going', async () => {
		w.on('agent_start', () => undefined); // nobody answers
		const a = miss();
		const b = miss();
		void memory.learn(a.id);
		await settle();
		expect(memory.learning()).toBe(a.id);
		await memory.learn(b.id);
		expect(w.toasts.at(-1)).toMatchObject({ kind: 'info', title: 'Already learning from another one' });
		expect(w.sent('review_replay_open').length).toBe(1);
		memory.stop();
	});

	test('stopping it calls the questions off, removes the checkout, and leaves the miss to be learned from later', async () => {
		w.on('agent_start', () => undefined);
		const m = miss();
		const going = memory.learn(m.id);
		await settle();
		expect(memory.memory().misses[0].state).toBe('learning');
		expect(memory.progress()).toContain('Reviewing that commit again');
		memory.stop();
		await going;
		await settle();
		expect(w.sent('agent_stop').length).toBe(3);
		expect(w.sent('review_replay_close').length).toBe(1);
		expect(memory.memory().misses[0]).toMatchObject({ state: 'new', note: 'Stopped before it was done.' });
		expect(memory.learning()).toBeNull();
		expect(memory.progress()).toBe('');
	});
});

describe('the checks it keeps', () => {
	test('one can be taken out of reviews and put back, or removed; a miss it came from then names none', async () => {
		claude({ 'review-push': found([NIT]), 'review-state': withCheck, 'review-learn': learned(), 'review-match': (p) => caught(p.includes('not cancelled when the date changes')) });
		const m = miss();
		await memory.learn(m.id);
		const id = memory.memory().lessons[0].id;
		const repo = repos.repo()!.id;
		expect(memory.lessonsFor(repo, 'state').map((l) => l.id)).toEqual([id]);
		expect(memory.labelled(repo)).toEqual([{ id, label: 'L1', text: CHECK }]);
		memory.retire(id, true);
		expect(memory.lessonsFor(repo, 'state')).toEqual([]);
		memory.retire(id, false);
		expect(memory.lessonsFor(repo, 'state').map((l) => l.id)).toEqual([id]);
		memory.removeLesson(id);
		expect(memory.memory().lessons).toEqual([]);
		expect(memory.memory().misses[0].lesson).toBeNull();
	});
});
