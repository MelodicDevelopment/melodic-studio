import { beforeEach, describe, expect, test } from 'vitest';
import { settle, world, type Call, type World } from '../test/world';
import type { RepoStore } from './repo.store';
import type { ReviewService, ReviewOptions } from './review.service';
import type { ReviewMemoryStore } from './review-memory.store';
import type { ReviewInput } from './ai-prompts';
import type { Lesson, ReviewMemory } from '../shared/review';

let w: World;
let repos: RepoStore;
let reviews: ReviewService;
let memory: ReviewMemoryStore;
let Unreadable: typeof import('./review.service').UnreadableReview;

const INPUT: ReviewInput = { scope: 'work', agent: true, branch: 'agent/queue-wrap', against: 'abc1234', commits: [], files: [{ path: 'src/a.ts', oldPath: null, status: 'modified' }, { path: 'src/b.ts', oldPath: null, status: 'modified' }], diff: '1 +new', truncated: false };
const BUG = { file: 'src/a.ts', line: 1, severity: 'bug', title: 'The timer is never cancelled', detail: 'Changing the date leaves it running.' };
const RISK = { file: 'src/b.ts', line: 4, severity: 'risk', title: 'No check for an empty list', detail: '' };
const NIT = { file: 'src/a.ts', line: 9, severity: 'nit', title: 'Name could be clearer', detail: '' };
const lesson = (over: Partial<Lesson> = {}): Lesson => ({ id: 'l1', text: 'List every handler that changes pending state.', pass: 'state', repoId: '', repo: 'demo', miss: null, added: 1, proven: true, runs: 0, hits: 0, retired: false, ...over });

type Says = string | Error | ((prompt: string, n: number) => string | Error);

const tagOf = (c: Call): string => /^\[([a-z-]+)\]/.exec(String(c.args.prompt))?.[1] ?? '';
const asked = (tag: string): Call[] => w.sent('agent_start').filter((c) => tagOf(c) === tag);
const prompt = (c: Call | undefined): string => String(c?.args.prompt ?? '');
const found = (findings: Record<string, unknown>[], summary = ''): string => JSON.stringify({ summary, findings });
const verdicts = (list: Record<string, unknown>[], summary = ''): string => JSON.stringify({ summary, verdicts: list });

/** Claude, played by the test: each question is answered by its tag, a moment later. A tag with no line finds nothing. */
function claude(script: Record<string, Says> = {}, cost = 0): void {
	const times: Record<string, number> = {};
	w.on('agent_start', (args) => {
		const tag = /^\[([a-z-]+)\]/.exec(String(args.prompt))?.[1] ?? '';
		const n = (times[tag] = (times[tag] ?? 0) + 1);
		const line = script[tag] ?? (tag === 'review-verify' ? verdicts([]) : found([]));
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

const run = (o: Partial<ReviewOptions> = {}) => reviews.run({ input: INPUT, repoId: repos.repo()!.id, ...o });
const saved = (): ReviewMemory => JSON.parse(String(w.sent('review_memory_save').at(-1)!.args.text));

async function boot(before: () => void = () => undefined): Promise<void> {
	w = await world();
	w.on('agent_stop', () => undefined);
	claude();
	before();
	repos = w.get((await import('./repo.store')).RepoStore);
	await repos.init();
	const service = await import('./review.service');
	Unreadable = service.UnreadableReview;
	reviews = w.get(service.ReviewService);
	memory = w.get((await import('./review-memory.store')).ReviewMemoryStore);
	await memory.loaded;
}

beforeEach(() => boot());

describe('who reads a change', () => {
	test('three readers, each with its part, read-only in the checkout named, on the model named', async () => {
		await run({ where: { repoId: repos.repo()!.id, cwd: '/work/tree' }, model: 'opus' }).result;
		const calls = w.sent('agent_start');
		expect(calls.map(tagOf)).toEqual(['review-push', 'review-state', 'review-reach']);
		for (const c of calls) {
			expect(c.args.cwd).toBe('/work/tree');
			expect(c.args.mode).toBe('default');
			expect(c.args.options).toEqual({ tools: ['Read', 'Grep', 'Glob'], builtin: ['Read', 'Grep', 'Glob'], model: 'opus', quick: true });
			expect(prompt(c)).toContain('1 +new');
		}
	});

	test('without a model named it is Sonnet, in the checkout on screen', async () => {
		await run().result;
		expect(w.sent('agent_start').map((c) => (c.args.options as { model: string }).model)).toEqual(['sonnet', 'sonnet', 'sonnet']);
		expect(w.sent('agent_start')[0].args.cwd).toBe(repos.repo()!.path);
	});

	test('what the task asked for goes to every reader and to the check', async () => {
		claude({ 'review-push': found([BUG]) });
		await run({ note: '\n\nThe task: return home after a save.' }).result;
		expect(w.sent('agent_start').length).toBe(4);
		for (const c of w.sent('agent_start')) {
			expect(prompt(c)).toContain('The task: return home after a save.');
		}
	});

	test('readers that find nothing make a review with nothing in it, and no check is asked for', async () => {
		claude({ 'review-push': found([], 'Nothing wrong.') });
		const result = await run().result;
		expect(result).toMatchObject({ summary: 'Nothing wrong.', findings: [], checked: true, dropped: 0 });
		expect(result.passes.map((p) => [p.id, p.ok, p.raised, p.kept])).toEqual([['diff', true, 0, 0], ['state', true, 0, 0], ['reach', true, 0, 0]]);
		expect(asked('review-verify')).toEqual([]);
	});
});

describe('what the readers raise is checked', () => {
	test('every candidate goes to the check by number; what it throws out is gone, what repeats is folded together', async () => {
		claude({
			'review-push': found([BUG, NIT], 'From the first reader.'),
			'review-state': found([{ ...BUG, line: 3, title: 'Pending redirect survives a date change' }]),
			'review-reach': found([RISK]),
			'review-verify': verdicts([{ n: 1, verdict: 'real' }, { n: 2, verdict: 'unsure' }, { n: 3, verdict: 'same', as: 1 }, { n: 4, verdict: 'wrong', why: 'The list is never empty there.' }], 'One bug holds.'),
		});
		const result = await run().result;
		const check = asked('review-verify')[0];
		expect(prompt(check)).toMatch(/1\. \[bug\] src\/a\.ts:1 The timer is never cancelled/);
		expect(prompt(check)).toMatch(/4\. \[risk\] src\/b\.ts:4 No check for an empty list/);
		expect(result.summary).toBe('One bug holds.');
		expect(result.findings.map((f) => [f.title, f.severity, f.by, f.checked])).toEqual([
			['The timer is never cancelled', 'bug', ['diff', 'state'], true],
			['Name could be clearer', 'nit', ['diff'], false],
		]);
		expect(result).toMatchObject({ checked: true, dropped: 1 });
		expect(result.passes.map((p) => [p.id, p.raised, p.kept])).toEqual([['diff', 2, 2], ['state', 1, 1], ['reach', 1, 0]]);
	});

	test('a check that fails, or answers in a form nobody can read, leaves the findings as raised and says so', async () => {
		claude({ 'review-push': found([BUG], 'One.'), 'review-verify': new Error('overloaded') });
		const failed = await run().result;
		expect(failed).toMatchObject({ checked: false, summary: 'One.' });
		expect(failed.findings.map((f) => f.title)).toEqual(['The timer is never cancelled']);
		claude({ 'review-push': found([BUG]), 'review-verify': 'They all look right.' });
		expect((await run().result).checked).toBe(false);
	});
});

describe('a reader that gives no answer', () => {
	test('does not sink the review: the others count, and the result says which one was silent', async () => {
		claude({ 'review-push': found([BUG]), 'review-state': new Error('rate limited'), 'review-reach': 'I looked and it is fine.' });
		const result = await run().result;
		expect(result.findings.length).toBe(1);
		expect(result.passes.map((p) => [p.id, p.ok])).toEqual([['diff', true], ['state', false], ['reach', false]]);
		expect(result.passes[1].error).toContain('rate limited');
		const { silentPasses } = await import('./review.service');
		expect(silentPasses(result.passes)).toEqual(['State and timing', 'Callers and ways around']);
	});

	test('when none answers with findings there is no review: the answer that could not be read is handed back', async () => {
		claude({ 'review-push': 'It all looks good to me!', 'review-state': 'Fine.', 'review-reach': 'Fine.' });
		const error = await run().result.catch((e: unknown) => e);
		expect(error).toBeInstanceOf(Unreadable);
		expect((error as InstanceType<typeof Unreadable>).raw).toBe('It all looks good to me!');
	});

	test('when Claude Code fails every one of them, its error is the review\'s', async () => {
		claude({ 'review-push': new Error('not signed in'), 'review-state': new Error('not signed in'), 'review-reach': new Error('not signed in') });
		await expect(run().result).rejects.toThrow('not signed in');
		expect(w.sent('review_memory_save')).toEqual([]);
	});
});

describe('stopping, cost and progress', () => {
	test('stopping it stops every question still going, and it ends as stopped', async () => {
		w.on('agent_start', () => undefined); // nobody answers
		const going = run();
		const ended = going.result.catch((e: Error) => e.message);
		await settle();
		going.cancel();
		expect(await ended).toBe('Stopped.');
		expect(w.sent('agent_stop').map((c) => c.args.key).sort()).toEqual(w.sent('agent_start').map((c) => c.args.key).sort());
	});

	test('what it cost is every question together', async () => {
		claude({ 'review-push': found([BUG]) }, 0.25);
		let cost = 0;
		await run({ onCost: (usd) => (cost += usd) }).result;
		expect(cost).toBe(1);
	});

	test('it says what it is doing: the readers at work, then the check', async () => {
		claude({ 'review-push': found([BUG, NIT]) });
		const said: string[] = [];
		await run({ onProgress: (t) => said.push(t) }).result;
		expect(said[0]).toBe('3 readers are going through the change, each with one part of it.');
		expect(said.at(-1)).toBe('Checking 2 findings against the code.');
	});
});

describe('what it has learned goes into every review', () => {
	const two: ReviewMemory = { version: 1, lessons: [lesson({ id: 'state-check' }), lesson({ id: 'for-all', pass: 'all', text: 'Check the keyboard path beside the click path.' }), lesson({ id: 'gone', retired: true, text: 'A retired check.' })], misses: [], passes: { diff: { runs: 0, failed: 0, raised: 0, kept: 0 }, state: { runs: 0, failed: 0, raised: 0, kept: 0 }, reach: { runs: 0, failed: 0, raised: 0, kept: 0 } }, reviews: 0, dropped: 0 };
	beforeEach(() => boot(() => w.on('review_memory_load', () => JSON.stringify(two))));

	test('each reader is handed its own checks and the ones for every reader, by label, and never a retired one', async () => {
		await run().result;
		const [diff, state, reach] = w.sent('agent_start').map(prompt);
		expect(state).toMatch(/L\d\. List every handler that changes pending state\./);
		expect(state).toMatch(/L\d\. Check the keyboard path beside the click path\./);
		expect(diff).not.toContain('List every handler');
		expect(diff).toContain('Check the keyboard path');
		expect(reach).toContain('Check the keyboard path');
		for (const p of [diff, state, reach]) {
			expect(p).not.toContain('A retired check.');
		}
		// One check has one label, whichever reader reads it.
		const label = (p: string): string => /(L\d)\. Check the keyboard path/.exec(p)![1];
		expect(new Set([diff, state, reach].map(label)).size).toBe(1);
	});

	test('a finding that came from a check names it, and the check is credited when the finding holds', async () => {
		claude({ 'review-state': (p) => found([{ ...BUG, lesson: /(L\d)\. List every handler/.exec(p)![1] }]), 'review-verify': verdicts([{ n: 1, verdict: 'real' }]) });
		const result = await run().result;
		expect(result.findings[0].lesson).toBe('state-check');
		await memory.flushed();
		expect(saved().lessons.map((l) => [l.id, l.runs, l.hits])).toEqual([['state-check', 1, 1], ['for-all', 1, 0], ['gone', 0, 0]]);
		expect(saved()).toMatchObject({ reviews: 1, dropped: 0 });
		expect(saved().passes.state).toEqual({ runs: 1, failed: 0, raised: 1, kept: 1 });
	});

	test('a check whose finding the check throws out gets no credit', async () => {
		claude({ 'review-state': (p) => found([{ ...BUG, lesson: /(L\d)\. List every handler/.exec(p)![1] }]), 'review-verify': verdicts([{ n: 1, verdict: 'wrong' }]) });
		await run().result;
		await memory.flushed();
		expect(saved().lessons[0]).toMatchObject({ id: 'state-check', runs: 1, hits: 0 });
		expect(saved().dropped).toBe(1);
	});

	test('a label the review never handed out names nothing', async () => {
		claude({ 'review-push': found([{ ...BUG, lesson: 'L9' }]) });
		expect('lesson' in (await run().result).findings[0]).toBe(false);
	});

	test('a review run again to learn from a miss is not counted, may try a check not kept yet, and may leave one out', async () => {
		const trying = lesson({ id: 'trying', text: 'A check on trial.' });
		await run({ replay: true, extra: [trying], without: ['state-check'] }).result;
		const state = prompt(w.sent('agent_start')[1]);
		expect(state).toContain('A check on trial.');
		expect(state).not.toContain('List every handler');
		await memory.flushed();
		expect(w.sent('review_memory_save')).toEqual([]);
	});
});
