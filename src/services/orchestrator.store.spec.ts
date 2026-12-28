import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { world, type Call, type World } from '../test/world';
import type { AgentSession, AgentsStore } from './agents.store';
import type { OrchestratorStore } from './orchestrator.store';
import type { PipelineStore } from './pipeline.store';
import type { RepoStore } from './repo.store';

vi.mock('../shared/monaco', () => ({ loadMonaco: () => new Promise(() => undefined), setBuiltInTypeScript: () => undefined, adoptMonacoStyles: () => Promise.resolve(), releaseMonacoStyles: () => undefined }));

let w: World;
let repos: RepoStore;
let agents: AgentsStore;
let pipes: PipelineStore;
let store: OrchestratorStore;
let id: string;

const HEAD = 'abc1234def5678';
const BRIEF = { name: 'Queue wraps', kind: 'quick', problem: 'The queue stops at the end.', acceptance: ['It wraps'], verification: ['A test for wrapping'] };

async function tick(ms = 5): Promise<void> {
	await vi.advanceTimersByTimeAsync(ms);
	await vi.advanceTimersByTimeAsync(1);
}
const options = (c: Call | undefined): Record<string, unknown> => (c?.args.options ?? {}) as Record<string, unknown>;
const turns = (key: string): Call[] => w.sent('agent_start').filter((c) => c.args.key === key);
const lastPrompt = (key: string): string => String(turns(key).at(-1)?.args.prompt ?? '');
const me = (): AgentSession => agents.get(id)!;
const cards = () => me().orchestration!.cards;
const worker = (): AgentSession => store.jobs(id).at(-1)!;

let calls = 0;
/** Claude uses a tool; answers what it was told. */
async function use(tool: string, args: Record<string, unknown>): Promise<{ ok: boolean; text: string }> {
	const request = `r${++calls}`;
	w.emit('orchestrator-call', { key: id, request, tool, args });
	await tick();
	const said = w.sent('orchestrator_answer').find((c) => c.args.request === request)!;
	return { ok: said.args.ok as boolean, text: String(said.args.text) };
}
async function endTurn(key: string, text = 'Nothing needs you.', ok = true): Promise<void> {
	w.emit('agent-event', { key, event: { type: 'system', subtype: 'init', session_id: `claude-${key}` } });
	w.emit('agent-event', { key, event: { type: 'assistant', message: { content: [{ type: 'text', text }] } } });
	w.emit('agent-done', { key, ok, error: '' });
	await tick();
}
const report = (state: string, needs = 'nothing', did = 'next() wraps.'): string => `Did it.\n\n\`\`\`brief\ntitle: Queue wraps\njob: Queue wraps\nstate: ${state}\ndid: ${did}\ncheck: none\nuntested: shuffle\nneeds: ${needs}\n\`\`\``;

/** The job was proposed and the user pressed Start: its worker is coding. */
async function started(): Promise<AgentSession> {
	await use('start_job', BRIEF);
	await store.press(id, cards()[0].id);
	await tick();
	return worker();
}
/** The worker's report says done and every check passed: it waits to ship. */
async function ready(): Promise<AgentSession> {
	const s = await started();
	await endTurn(s.id, report('done'));
	await tick(50);
	expect(worker().pipeline).toMatchObject({ step: 'ship', waiting: true, reason: 'ship' });
	return worker();
}

beforeEach(async () => {
	vi.useFakeTimers();
	w = await world();
	repos = w.get((await import('./repo.store')).RepoStore);
	await repos.init();
	agents = w.get((await import('./agents.store')).AgentsStore);
	await agents.init();
	agents.setChecks(false);
	pipes = w.get((await import('./pipeline.store')).PipelineStore);
	pipes.init();
	store = w.get((await import('./orchestrator.store')).OrchestratorStore);
	store.init();
	await tick();
	w.on('agent_start', () => undefined);
	w.on('agent_stop', () => undefined);
	w.on('pipeline_commit', () => ({ committed: true, head: HEAD, pushed: false, pushError: null }));
	w.on('pipeline_tests', () => []);
	w.on('pipeline_push', () => undefined);
	w.on('pipeline_pr', (a) => ({ id: '31', url: 'https://github.com/x/y/pull/31', title: a.title, base: 'main', existed: false }));
	w.on('pipeline_merge', () => ({ into: 'main', head: HEAD, at: null }));
	store.open();
	id = agents.selectedId()!;
});
afterEach(() => vi.useRealTimers());

describe('the orchestrator', () => {
	test('there is one per repository, which can read and nothing else', async () => {
		store.open();
		expect(agents.sessions().filter((s) => s.kind === 'orchestrate').length).toBe(1);
		await agents.send(id, 'Fix the queue');
		const turn = turns(id)[0];
		expect(options(turn)).toMatchObject({ orchestrate: true, tools: ['Read', 'Grep', 'Glob'], builtin: ['Read', 'Grep', 'Glob'] });
		expect(turn.args.mode).toBe('default');
		expect(lastPrompt(id)).toContain('<rules>');
		expect(lastPrompt(id)).toContain('No jobs yet.');
		expect(me().items[0].text).toBe('Fix the queue');
	});

	test('its rules go again only when the file has changed', async () => {
		await agents.send(id, 'One');
		await endTurn(id);
		await agents.send(id, 'Two');
		expect(lastPrompt(id)).not.toContain('<rules>');
		await endTurn(id);
		w.on('orchestrator_rules', () => '# Edited by hand');
		await agents.send(id, 'Three');
		expect(lastPrompt(id)).toContain('# Edited by hand');
	});

	test('a correction is written down with its date', async () => {
		vi.setSystemTime(new Date(2026, 11, 28, 9));
		expect((await use('add_rule', { rule: 'Name jobs after the screen.' })).ok).toBe(true);
		expect(w.sent('orchestrator_rule_add')[0].args).toMatchObject({ date: '2026-12-28', rule: 'Name jobs after the screen.' });
	});

	test('what the user writes during a turn is sent when it ends', async () => {
		await agents.send(id, 'One');
		store.say(id, 'And another thing');
		expect(turns(id).length).toBe(1);
		await endTurn(id);
		await tick(500);
		expect(turns(id).length).toBe(2);
		expect(lastPrompt(id)).toMatch(/The person says:\nAnd another thing$/);
		expect(me().orchestration!.queue).toEqual([]);
	});
});

describe('starting a job', () => {
	test('proposing one starts nothing: the user presses Start', async () => {
		const said = await use('start_job', BRIEF);
		expect(said.ok).toBe(true);
		await tick(1000);
		expect(w.sent('worktree_add')).toEqual([]);
		expect(store.jobs(id)).toEqual([]);
		store.decline(id, cards()[0].id);
		await store.press(id, cards()[0].id);
		expect(store.jobs(id), 'a declined card is spent').toEqual([]);
	});

	test('a brief without acceptance criteria is sent back', async () => {
		expect(await use('start_job', { ...BRIEF, acceptance: [] })).toMatchObject({ ok: false });
		expect(cards()).toEqual([]);
	});

	test('the worker gets the brief, locked, and the window stays where it is', async () => {
		const s = await started();
		expect(agents.selectedId()).toBe(id);
		const turn = turns(s.id)[0];
		expect(String(turn.args.prompt)).toContain('## Acceptance criteria\n- It wraps');
		expect(options(turn)).toMatchObject({ locked: true, brief: true, builtin: ['Read', 'Edit', 'Write', 'Grep', 'Glob', 'Bash'] });
		expect(s.isolated).toBe(true);
	});

	test('it is told the worker started only when Claude Code reports in', async () => {
		const s = await started();
		await tick(5000);
		expect(turns(id), 'launched is not started').toEqual([]);
		w.emit('agent-event', { key: s.id, event: { type: 'system', subtype: 'init', session_id: 'c1' } });
		await tick(500);
		expect(lastPrompt(id)).toContain('has started: Claude Code reported in');
		expect(lastPrompt(id)).toContain('| working |');
	});

	test('its answer to news from Studio is not another notification', async () => {
		agents.select(null);
		await agents.send(id, 'Hello');
		await endTurn(id);
		expect(w.toasts.filter((t) => t.title === 'The orchestrator has news').length).toBe(1);
		await agents.send(id, 'A job stopped', { from: 'studio' });
		await endTurn(id);
		expect(w.toasts.filter((t) => t.title === 'The orchestrator has news').length).toBe(1);
		expect(me().unread).toBe(true); // still from the first, which nobody has looked at
	});

	test('a worker that never reports in is said so', async () => {
		await started();
		await tick(61_000);
		expect(lastPrompt(id)).toContain('has not reported in after a minute');
	});
});

describe('a worker stops', () => {
	test.each([['needs-me', 'Which repeat mode wins?', 'needs-me'], ['blocked', 'The staging key', 'blocked']])('%s: nothing is committed over its head', async (state, needs, shown) => {
		const s = await started();
		await endTurn(id);
		await endTurn(s.id, report(state, needs));
		await tick(500);
		expect(w.sent('pipeline_commit')).toEqual([]);
		expect(worker().pipeline).toMatchObject({ waiting: true, note: needs });
		expect(lastPrompt(id)).toContain(`| ${shown} | ${needs}`);
	});

	test('without a report nothing is taken as done', async () => {
		const s = await started();
		await endTurn(s.id, 'All done!');
		expect(w.sent('pipeline_commit')).toEqual([]);
		expect(worker().pipeline).toMatchObject({ waiting: true, reason: 'halted' });
	});

	test('the answer is passed on, but never in the middle of a turn', async () => {
		const s = await started();
		expect(await use('message_worker', { job: 'queue wraps', message: 'Repeat-one' })).toMatchObject({ ok: false });
		await endTurn(s.id, report('needs-me', 'Which?'));
		expect(await use('message_worker', { job: 'queue wraps', message: 'Repeat-one' })).toMatchObject({ ok: true });
		expect(lastPrompt(s.id)).toBe('Repeat-one');
		expect(worker().items.at(-1)).toMatchObject({ from: 'orchestrator', text: 'Repeat-one' });
	});
});

test('a question answered without a change of files does not leave the job at the old question', async () => {
	const s = await ready();
	w.on('worktree_list', () => [{ path: s.cwd, branch: s.branch, isMain: false, changes: 0, head: HEAD, landed: false }]);
	await pipes.message(s.id, 'Do the thing');
	await endTurn(s.id, report('needs-me', 'Are you sure?'));
	expect(worker().pipeline).toMatchObject({ reason: 'halted', note: 'Are you sure?' });
	await pipes.message(s.id, 'Yes');
	await endTurn(s.id, report('done'));
	await tick(50);
	expect(worker().pipeline).toMatchObject({ step: 'ship', waiting: true, reason: 'ship' });
	await pipes.message(s.id, 'What did you change?');
	const commits = w.sent('pipeline_commit').length;
	await endTurn(s.id, report('done'));
	expect(w.sent('pipeline_commit').length, 'a question at Ship runs nothing again').toBe(commits);
});

describe('leaving this machine', () => {
	test('work is committed here and waits, whatever the ship rules say', async () => {
		const { ShipStore } = await import('./ship.store');
		const ship = w.get(ShipStore);
		const set = ship.add();
		ship.change(set, { when: 'clean' });
		ship.assign(repos.repo()!.id, set);
		await ready();
		await tick(1000);
		expect(w.sent('pipeline_commit')[0].args.push).toBe(false);
		expect([...w.sent('pipeline_push'), ...w.sent('pipeline_pr'), ...w.sent('pipeline_merge')]).toEqual([]);
	});

	test('asking is not doing: the push happens on the click, for the commit that was checked', async () => {
		const s = await ready();
		expect(await use('request_approval', { job: 'Queue wraps', action: 'push', why: 'Ready.' })).toMatchObject({ ok: true });
		await tick(1000);
		expect(w.sent('pipeline_push')).toEqual([]);
		await store.press(id, cards().at(-1)!.id);
		expect(w.sent('pipeline_push')[0].args).toMatchObject({ cwd: s.cwd, head: HEAD });
	});

	test('a pull request pushes first, and a merge pushes nothing and leaves the remote alone', async () => {
		await ready();
		await use('request_approval', { job: 'Queue wraps', action: 'pull_request', why: 'Ready.' });
		await store.press(id, cards().at(-1)!.id);
		const order = w.calls.map((c) => c.cmd).filter((c) => c === 'pipeline_push' || c === 'pipeline_pr');
		expect(order).toEqual(['pipeline_push', 'pipeline_pr']);
		expect(cards().at(-1)).toMatchObject({ state: 'done' });
	});

	test('a merge pushes nothing and leaves the remote alone', async () => {
		await ready();
		await use('request_approval', { job: 'Queue wraps', action: 'merge', why: 'Ready.' });
		await store.press(id, cards().at(-1)!.id);
		expect(w.sent('pipeline_push')).toEqual([]);
		expect(w.sent('pipeline_merge').length).toBe(1);
		expect(w.sent('pipeline_clean')[0].args.keepRemote).toBe(true);
	});

	test('an approval is for the work it was asked about', async () => {
		await ready();
		await use('request_approval', { job: 'Queue wraps', action: 'push', why: 'Ready.' });
		agents.patchPipeline(worker().id, (p) => ({ ...p, checked: { ...p.checked!, head: 'f'.repeat(14) } }));
		await store.press(id, cards().at(-1)!.id);
		expect(w.sent('pipeline_push')).toEqual([]);
		expect(cards().at(-1)).toMatchObject({ state: 'failed' });
	});

	test('work that is not ready cannot be asked about', async () => {
		await started();
		expect(await use('request_approval', { job: 'Queue wraps', action: 'pull_request', why: 'x' })).toMatchObject({ ok: false });
		expect(cards().length).toBe(1);
	});
});
