import { beforeEach, describe, expect, test, vi } from 'vitest';
import { settle, world, type World } from '../../test/world';
import { all, click, find, mount, text } from '../../test/dom';
import type { ShipStore } from '../../services/ship.store';
import type { RepoStore } from '../../services/repo.store';

// Monaco and xterm cannot run in happy-dom; nothing here needs either to arrive.
vi.mock('../../shared/monaco', () => ({ loadMonaco: () => new Promise(() => {}), setBuiltInTypeScript: () => {}, adoptMonacoStyles: async () => {}, releaseMonacoStyles: () => {} }));
vi.mock('../../shared/xterm', () => ({ loadXterm: () => new Promise(() => {}), adoptXtermStyles: () => {}, xtermTheme: () => ({}) }));

let w: World;
let ships: ShipStore;
let repos: RepoStore;

/** happy-dom keeps its custom elements across `vi.resetModules()` and Melodic defines a tag only once. */
function forgetElements(): void {
	const registry = customElements as unknown as Record<symbol, unknown>;
	for (const key of Object.getOwnPropertySymbols(registry)) {
		const value = registry[key];
		if (value instanceof Map) {
			value.clear();
		}
	}
}

/** happy-dom has no Popover API (an `ml-select` closes its list through it). */
function popovers(): void {
	const proto = HTMLElement.prototype as unknown as Record<string, (this: HTMLElement) => void>;
	proto.showPopover = proto.hidePopover = proto.togglePopover = function () {};
}

async function start(seed: () => void = () => {}): Promise<HTMLElement> {
	w = await world();
	seed();
	forgetElements();
	popovers();
	await import('../../components');
	repos = w.get((await import('../../services/repo.store')).RepoStore);
	await repos.init();
	ships = w.get((await import('../../services/ship.store')).ShipStore);
	return mount('ms-ship-settings');
}

const sets = (el: Element): HTMLElement[] => all(el, '.set');
const field = (root: Element, label: string): HTMLElement => all(root, 'ml-input, ml-select, ml-toggle').find((f) => f.getAttribute('label') === label)!;
const saved = (): { sets: Record<string, unknown>[]; repos: Record<string, string> } => JSON.parse(localStorage.getItem('studio.ship') ?? '{}');

async function type(input: Element, value: string): Promise<void> {
	const inner = find<HTMLInputElement>(input, 'input')!;
	inner.value = value;
	inner.dispatchEvent(new Event('input', { bubbles: true }));
	inner.dispatchEvent(new Event('change', { bubbles: true }));
	await settle();
}

async function choose(select: Element, label: string): Promise<void> {
	await click(all(select, '.ml-select__option').find((o) => text(o) === label)!);
	await settle();
}

async function flip(toggle: Element, on: boolean): Promise<void> {
	const input = find<HTMLInputElement>(toggle, 'input')!;
	input.checked = on;
	input.dispatchEvent(new Event('change', { bubbles: true }));
	await settle();
}

beforeEach(() => {
	document.body.replaceChildren();
});

describe('the rule sets', () => {
	test('a first start has the two meanings of Ship, both waiting for the click, used by nothing', async () => {
		const el = await start();
		expect(sets(el).map((s) => (field(s, 'Name') as HTMLElement & { value: string }).value)).toEqual(['Merge and clean up', 'Pull request for review']);
		expect(sets(el).map((s) => (field(s, 'Ship without asking when every check passed') as HTMLElement & { checked: boolean }).checked)).toEqual([false, false]);
		expect(text(sets(el)[1])).toContain('No repository uses it.');
		expect(ships.rulesFor(repos.repo()!.id)).toBeNull();
	});

	test('the open repository picks one, and that is remembered', async () => {
		const el = await start();
		const repo = repos.repo()!;
		await choose(field(el, `${repo.name} uses`), 'Pull request for review');
		expect(ships.rulesFor(repo.id)?.id).toBe('pr');
		expect(saved().repos).toEqual({ [repo.id]: 'pr' });
		expect(text(sets(el)[1])).toContain(`Used by ${repo.name}.`);
		await choose(field(el, `${repo.name} uses`), 'None: I pick each time');
		expect(ships.rulesFor(repo.id)).toBeNull();
		expect(saved().repos).toEqual({});
	});

	test('a rule set is named, pointed at a branch and told to act by itself', async () => {
		const el = await start();
		const set = (): HTMLElement => sets(el)[1];
		await type(field(set(), 'Name'), 'NHA');
		await type(field(set(), 'Into the branch'), 'develop');
		await flip(field(set(), 'Open it as a draft'), true);
		await flip(field(set(), 'Ship without asking when every check passed'), true);
		expect(ships.settings().sets[1]).toEqual({ id: 'pr', name: 'NHA', action: 'pr', into: 'develop', draft: true, when: 'clean' });
		expect(saved().sets[1]).toMatchObject({ name: 'NHA', into: 'develop', when: 'clean' });
		expect(text(set())).toContain('Opens a draft pull request into develop and keeps the worktree until it is merged. Without asking, when every check passed and nothing was left unchecked.');
	});

	test('a target that cannot be a branch is not taken', async () => {
		const el = await start();
		await type(field(sets(el)[1], 'Into the branch'), 'develop');
		await type(field(sets(el)[1], 'Into the branch'), '--force');
		expect(ships.settings().sets[1].into).toBe('develop');
	});

	test('a merge has no draft switch', async () => {
		const el = await start();
		expect(field(sets(el)[0], 'Open it as a draft')).toBeUndefined();
		expect(text(sets(el)[0])).toContain('Merges into the main checkout’s branch, then deletes the worktree, the branch and its pushed copy. When you click.');
		await choose(field(sets(el)[0], 'Ship means'), 'Open a pull request');
		expect(ships.settings().sets[0].action).toBe('pr');
		expect(field(sets(el)[0], 'Open it as a draft')).toBeDefined();
	});

	test('Add a rule set makes the careful kind: a pull request, on a click', async () => {
		const el = await start();
		await click(find(all(el, 'ml-button').find((b) => text(b).endsWith('Add a rule set'))!, 'button')!);
		await settle();
		expect(sets(el).length).toBe(3);
		expect(ships.settings().sets[2]).toMatchObject({ name: 'Rule set 3', action: 'pr', into: '', draft: false, when: 'ask' });
	});

	test('removing the one a repository uses leaves that repository with none', async () => {
		const el = await start();
		const repo = repos.repo()!;
		ships.assign(repo.id, 'merge');
		await settle();
		await click(find(all(sets(el)[0], 'ml-button').find((b) => text(b) === 'Remove')!, 'button')!);
		await settle();
		expect(ships.settings().sets.map((s) => s.id)).toEqual(['pr']);
		expect(ships.rulesFor(repo.id)).toBeNull();
		expect(saved().repos).toEqual({});
	});

	test('what was saved is what a later start has', async () => {
		const el = await start(() => localStorage.setItem('studio.ship', JSON.stringify({ sets: [{ id: 'nha', name: 'NHA', action: 'pr', into: 'develop', draft: false, when: 'clean' }], repos: {} })));
		expect(sets(el).length).toBe(1);
		expect((field(sets(el)[0], 'Into the branch') as HTMLElement & { value: string }).value).toBe('develop');
		expect((field(sets(el)[0], 'Ship without asking when every check passed') as HTMLElement & { checked: boolean }).checked).toBe(true);
	});
});
