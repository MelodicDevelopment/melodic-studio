import { beforeEach, describe, expect, test, vi } from 'vitest';
import { settle, world, type World } from '../../test/world';
import { find, mount } from '../../test/dom';
import type { RepoStore } from '../../services/repo.store';
import type { SetupStore } from '../../services/setup.store';

// Monaco and xterm cannot run in happy-dom; nothing here needs either to arrive.
vi.mock('../../shared/monaco', () => ({ loadMonaco: () => new Promise(() => {}), setBuiltInTypeScript: () => {}, adoptMonacoStyles: async () => {}, releaseMonacoStyles: () => {} }));
vi.mock('../../shared/xterm', () => ({ loadXterm: () => new Promise(() => {}), adoptXtermStyles: () => {}, xtermTheme: () => ({}) }));

let w: World;
let repos: RepoStore;
let setups: SetupStore;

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

async function start(): Promise<HTMLElement> {
	w = await world();
	forgetElements();
	await import('../../components');
	repos = w.get((await import('../../services/repo.store')).RepoStore);
	await repos.init();
	setups = w.get((await import('../../services/setup.store')).SetupStore);
	return mount('ms-worktree-setup');
}

beforeEach(() => {
	document.body.replaceChildren();
});

describe('the setup script for new worktrees, in Settings', () => {
	test('is the open repository’s: named for it, shown as kept, and kept as typed', async () => {
		const el = await start();
		const box = find<HTMLElement & { value: string; label: string }>(el, 'ml-textarea')!;
		expect(box.label).toBe(`Set up each new worktree of ${repos.repo()!.name}`);
		expect(box.value).toBe('');
		const inner = find<HTMLTextAreaElement>(box, 'textarea')!;
		inner.value = 'npm ci';
		inner.dispatchEvent(new Event('input', { bubbles: true }));
		await settle();
		expect(setups.scriptFor(repos.repo()!.id)).toBe('npm ci');
		expect(JSON.parse(localStorage.getItem('studio.setup')!)).toEqual({ [repos.repo()!.id]: 'npm ci' });
	});
});
