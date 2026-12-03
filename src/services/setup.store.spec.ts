import { describe, expect, test } from 'vitest';
import { appError, world, type World } from '../test/world';
import type { SetupStore } from './setup.store';

const KEY = 'studio.setup';
const SCRIPT = '[ -e node_modules ] || ln -s "$STUDIO_MAIN_CHECKOUT/node_modules" node_modules';

async function start(before: () => void = () => undefined): Promise<{ w: World; store: SetupStore }> {
	const w = await world();
	before();
	return { w, store: w.get((await import('./setup.store')).SetupStore) };
}

describe('a repository’s setup script for new worktrees', () => {
	test('is kept per repository, and an empty one is forgotten', async () => {
		const { store } = await start();
		store.set('/repo', SCRIPT);
		expect(store.scriptFor('/repo')).toBe(SCRIPT);
		expect(store.scriptFor('/other')).toBe('');
		expect(JSON.parse(localStorage.getItem(KEY)!)).toEqual({ '/repo': SCRIPT });
		store.set('/repo', '  ');
		expect(JSON.parse(localStorage.getItem(KEY)!)).toEqual({});
	});

	test('runs in the worktree just made, and a repository without one runs nothing', async () => {
		const { w, store } = await start(() => localStorage.setItem(KEY, JSON.stringify({ '/repo': SCRIPT })));
		await store.run('/other', '/other.worktrees/a');
		expect(w.sent('worktree_setup')).toEqual([]);
		await store.run('/repo', '/repo.worktrees/a');
		expect(w.sent('worktree_setup').map((c) => c.args)).toEqual([{ id: '/repo', path: '/repo.worktrees/a', script: SCRIPT }]);
		expect(w.toasts).toEqual([]);
	});

	test('a script that fails is said, with what it printed, and does not stop whoever made the worktree', async () => {
		const { w, store } = await start(() => localStorage.setItem(KEY, JSON.stringify({ '/repo': SCRIPT })));
		w.on('worktree_setup', () => {
			throw appError('error', 'The setup command failed (exit status: 1):\nln: node_modules: File exists');
		});
		await expect(store.run('/repo', '/repo.worktrees/a')).resolves.toBeUndefined();
		expect(w.toasts).toEqual([{ kind: 'error', title: 'The new worktree is not set up', message: 'The setup command failed (exit status: 1):\nln: node_modules: File exists' }]);
	});

	test('what was kept is not trusted: anything but text is dropped', async () => {
		const { store } = await start(() => localStorage.setItem(KEY, JSON.stringify({ '/repo': 5, '/b': SCRIPT })));
		expect(store.scripts()).toEqual({ '/b': SCRIPT });
	});
});
