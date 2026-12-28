import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { world, type World } from '../../test/world';
import { newPipeline } from '../../shared/pipeline';
import type { AgentSession, AgentsStore } from '../../services/agents.store';
import type { MapNode } from '../../shared/agent-map';

vi.mock('../../shared/monaco', () => ({ loadMonaco: () => new Promise(() => undefined), setBuiltInTypeScript: () => undefined, adoptMonacoStyles: () => Promise.resolve(), releaseMonacoStyles: () => undefined }));

let w: World;
let agents: AgentsStore;
let graph: typeof import('./map-graph');
let repoId: string;
const today = new Date(2026, 11, 28).getTime();

beforeEach(async () => {
	w = await world();
	const repos = w.get((await import('../../services/repo.store')).RepoStore);
	await repos.init();
	agents = w.get((await import('../../services/agents.store')).AgentsStore);
	await agents.init();
	graph = await import('./map-graph');
	repoId = repos.repo()!.id;
});
afterEach(() => document.body.replaceChildren());

const BRIEF = { name: 'Queue wraps', kind: 'bug' as const, problem: 'x', acceptance: ['y'], decisions: [], where: [], verification: ['z'] };
/** A session as the store keeps it, changed as asked. */
function session(change: Partial<AgentSession>): AgentSession {
	const base = agents.orchestrator(repoId)!;
	return { ...base, id: 's1', kind: 'task', orchestration: null, sessionId: 'c', status: 'idle', updated: today + 1000, started: today, ...change };
}
const nodes = (sessions: AgentSession[], one: string | null = repoId): MapNode[] => graph.mapNodes({ sessions, conversations: [], repos: [{ id: repoId, name: 'harmony' }, { id: 'other', name: 'cadence' }], repoId: one, today });
const get = (list: MapNode[], id: string): MapNode | undefined => list.find((n) => n.id === id);

describe('what the map shows', () => {
	test('a job hangs off the orchestrator, its agents off the job, the user has their own', () => {
		const job = session({ job: { orchestrator: 'o', brief: BRIEF, report: null }, name: 'Queue wraps', status: 'running', pipeline: newPipeline('bug') });
		const list = nodes([job, session({ id: 's2', status: 'running' })]);
		expect(get(list, 's1')).toMatchObject({ parent: 'orchestrator', kind: 'job', tone: 'working' });
		expect(get(list, 's2')).toMatchObject({ parent: 'me' });
		expect(get(list, 's1/coder')).toMatchObject({ parent: 's1', tone: 'working' });
		expect(get(list, 's1/reviewer')).toMatchObject({ tone: 'idle', status: 'Not yet' });
		expect(get(list, 'me')).toMatchObject({ status: 'Nothing needs you', tone: 'idle', badge: 0 });
	});

	test('blocked is its own colour, and still counts as yours', () => {
		const p = { ...newPipeline('quick'), waiting: true, reason: 'halted' as const, note: 'The staging key' };
		const list = nodes([session({ job: { orchestrator: 'o', brief: BRIEF, report: { job: '', state: 'blocked', checks: [], untested: '', did: '', needs: 'The staging key' } }, pipeline: p })]);
		expect(get(list, 's1')).toMatchObject({ tone: 'blocked', status: 'The staging key' });
		expect(get(list, 'me'), 'and the user node lights up').toMatchObject({ status: '1 needs you', tone: 'needs-me', badge: 1 });
		expect(get(list, 's1/reviewer'), 'a quick fix has none').toBeUndefined();
	});

	test('a finished one is a single node, and gone the next day', () => {
		const done = { ...newPipeline('bug'), step: 'done' as const };
		expect(nodes([session({ pipeline: done })]).filter((n) => n.id.startsWith('s1')).map((n) => n.tone)).toEqual(['done']);
		expect(nodes([session({ pipeline: done, updated: today - 1 })]).some((n) => n.id === 's1')).toBe(false);
	});

	test('on the page of every repository each has a node of its own, and an empty one has none', () => {
		const list = nodes([session({ status: 'running' })], null);
		expect(list.filter((n) => n.kind === 'project').map((n) => n.name)).toEqual(['harmony']);
		expect(get(list, 's1')!.parent).toBe(`repo/${repoId}`);
	});
});

describe('the map itself', () => {
	async function mounted(): Promise<{ el: HTMLElement; opened: string[]; buttons: () => HTMLElement[] }> {
		await import('./map.component');
		const { mount } = await import('../../test/dom');
		const list = nodes([session({ name: 'Queue wraps', status: 'running', pipeline: newPipeline('bug') })]);
		const opened: string[] = [];
		const el = await mount('ms-agents-map', { nodes: list });
		el.addEventListener('ms:open', (e) => opened.push((e as CustomEvent<string>).detail));
		return { el, opened, buttons: () => [...el.shadowRoot!.querySelectorAll<HTMLElement>('[data-node]')] };
	}
	const at = (list: HTMLElement[], id: string): HTMLElement => list.find((b) => b.dataset.node === id)!;

	test('every node is a real button that says its name, state and line; one is in the tab order', async () => {
		const { buttons } = await mounted();
		expect(buttons().length).toBe(6);
		expect(at(buttons(), 's1').getAttribute('aria-label')).toMatch(/^Queue wraps\. Working\. /);
		expect(buttons().filter((b) => b.getAttribute('tabindex') === '0').map((b) => b.dataset.node)).toEqual(['me']);
	});

	test('a job is framed by the first click and opened by the second; an agent opens at once', async () => {
		const { buttons, opened } = await mounted();
		at(buttons(), 's1').click();
		expect(opened).toEqual([]);
		at(buttons(), 's1').click();
		at(buttons(), 's1/coder').click();
		expect(opened).toEqual(['s1', 's1/coder']);
	});

	test('after Escape the next click frames it again', async () => {
		const { buttons, opened } = await mounted();
		at(buttons(), 's1').click();
		at(buttons(), 's1').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
		at(buttons(), 's1').click();
		expect(opened).toEqual([]);
	});

	test('arrow keys move the focus', async () => {
		const { el, buttons } = await mounted();
		at(buttons(), 'me').focus();
		at(buttons(), 'me').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
		expect((el.shadowRoot!.activeElement as HTMLElement).dataset.node).toBe('orchestrator');
	});
});
