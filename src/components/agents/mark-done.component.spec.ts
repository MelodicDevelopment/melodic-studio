import { beforeEach, describe, expect, test, vi } from 'vitest';
import { settle, world, type World } from '../../test/world';
import { all, click, find, mount } from '../../test/dom';
import type { AgentSession, AgentsStore } from '../../services/agents.store';
import type { RepoStore } from '../../services/repo.store';
import type { Worktree } from '../../services/backend.service';

// The app starts on the Files tab, which makes LspService load Monaco as soon as it exists; happy-dom cannot run it.
vi.mock('../../shared/monaco', () => ({ loadMonaco: () => new Promise(() => undefined), setBuiltInTypeScript: () => undefined, adoptMonacoStyles: async () => undefined, releaseMonacoStyles: () => undefined }));

const REPO = '/Users/demo/Source/harmony';
const TREE = `${REPO}.worktrees/s1`;
/** The branch the demo repository's main checkout is on. */
const MAIN = 'feature/repeat-mode';

let w: World;
let repos: RepoStore;
let agents: AgentsStore;
/** What `worktree_list` answers: the main checkout and the agent's worktree. */
let trees: Worktree[];

/**
 * happy-dom keeps one registry of custom elements for the whole file and Melodic never defines a name
 * twice, so without this the elements of a later test would still be the first test's classes, tied
 * to the first test's stores.
 */
function forgetElements(): void {
	const registry = customElements as unknown as Record<symbol, unknown>;
	for (const key of Object.getOwnPropertySymbols(registry)) {
		const held = registry[key];
		if (held instanceof Map) {
			held.clear();
		}
	}
}

/**
 * happy-dom's HTML parser drops the `#` of `<ml-dialog #agent-merge>`, and that name is what a dialog is
 * opened by (`DialogService.open('agent-merge')`): it is put back where `ml-dialog` looks for it.
 */
const attributeNames = Element.prototype.getAttributeNames;
Element.prototype.getAttributeNames = function (this: Element): string[] {
	const names = attributeNames.call(this);
	return this.tagName === 'ML-DIALOG' ? names.map((n) => (n !== 'style' && !n.startsWith('#') && this.getAttribute(n) === '' ? `#${n}` : n)) : names;
};

beforeEach(async () => {
	forgetElements();
	w = await world();
	await import('../../components');
	repos = w.get((await import('../../services/repo.store')).RepoStore);
	await repos.init();
	repos.setTab('agents');
	agents = w.get((await import('../../services/agents.store')).AgentsStore);
	await agents.init();
	trees = [
		{ path: REPO, branch: MAIN, head: 'a'.repeat(40), isMain: true, active: true, changes: 0, landed: false },
		{ path: TREE, branch: 'agent/s1', head: 'c'.repeat(40), isMain: false, active: false, changes: 0, landed: false },
	];
	w.on('worktree_list', () => trees);
	// A turn that starts stays started: the demo's own would play out over seconds.
	w.on('agent_start', () => undefined);
});

function session(over: Partial<AgentSession> = {}): AgentSession {
	return {
		id: 's1',
		repoId: REPO,
		title: 'Add a shuffle button to the player',
		cwd: TREE,
		branch: 'agent/s1',
		isolated: true,
		mode: 'acceptEdits',
		sessionId: 'claude-s1',
		status: 'idle',
		items: [{ kind: 'user', text: 'Add a shuffle button to the player' }],
		cost: 0,
		updated: Date.now(),
		kind: 'task',
		group: null,
		attempt: 1,
		base: 'b'.repeat(40),
		tools: null,
		unread: false,
		review: false,
		stopped: false,
		investigation: null,
		check: null,
		brief: null,
		name: null,
		...over,
	};
}

/** Tags that mark words inside a sentence: nothing is read between them and the words around them. */
const INLINE = new Set(['B', 'I', 'EM', 'STRONG', 'CODE', 'U']);

/**
 * What a person reads under `root`, through shadow roots: text that stands together stays together,
 * the icons' glyphs are left out, and so is a dialog that is not open.
 */
function read(root: Element | ShadowRoot): string {
	const parts: string[] = [];
	const walk = (node: Node): void => {
		if (node.nodeType === Node.TEXT_NODE) {
			parts.push(node.textContent ?? '');
		} else if (node instanceof Element) {
			const closed = node.tagName === 'ML-DIALOG' && !node.shadowRoot?.querySelector('dialog')?.open;
			if (node.tagName !== 'STYLE' && node.tagName !== 'SCRIPT' && !closed) {
				const gap = INLINE.has(node.tagName) ? '' : ' ';
				parts.push(gap);
				if (node.shadowRoot) {
					walk(node.shadowRoot);
				}
				node.childNodes.forEach(walk);
				parts.push(gap);
			}
		} else {
			node.childNodes.forEach(walk);
		}
	};
	walk(root);
	return parts
		.join('')
		.replace(/[-]/g, '')
		.replace(/\s+/g, ' ')
		.trim();
}

function button(root: Element, label: string | RegExp): HTMLElement | null {
	return all(root, 'ml-button, button').find((b) => (typeof label === 'string' ? read(b) === label : label.test(read(b)))) ?? null;
}

/** A click on a button; an `ml-button` listens on the button inside it. */
async function press(el: Element | null): Promise<void> {
	if (!el) {
		throw new Error('nothing to press');
	}
	await click(el.tagName === 'ML-BUTTON' ? find(el, 'button') : el);
}


/** The dialog, opened the way Mark done opens it, for this session. */
async function ask(open: AgentSession = session({ review: true })): Promise<HTMLElement> {
	agents.sessions.set([open]);
	await agents.loadWorktrees();
	const el = await mount('ms-mark-done');
	await agents.askDone(open.id);
	await settle();
	return el;
}

const isOpen = (el: HTMLElement): boolean => !!find<HTMLDialogElement>(find(el, 'ml-dialog')!, 'dialog')?.open;

async function untick(el: HTMLElement): Promise<void> {
	const tick = find<HTMLInputElement>(find(el, 'ml-checkbox')!, 'input')!;
	tick.checked = false;
	tick.dispatchEvent(new Event('change', { bubbles: true }));
	await settle();
}

describe('Mark done', () => {
	test('a session with no branch of its own is marked done at once, with nothing asked', async () => {
		const el = await ask(session({ review: true, isolated: false, cwd: REPO, branch: MAIN }));
		expect(isOpen(el)).toBe(false);
		expect(agents.get('s1')).toMatchObject({ review: false });
	});

	test('one with a worktree asks, with the box to clean up ticked; done, its worktree, branch and pushed copy go and the session stays', async () => {
		const el = await ask();
		expect(isOpen(el)).toBe(true);
		const box = find(el, 'ml-checkbox')!;
		expect(box.getAttribute('label')).toBe('Delete its worktree and the branch agent/s1');
		expect((box as HTMLElement & { checked: boolean }).checked).toBe(true);
		expect(agents.get('s1')).toMatchObject({ review: true });
		await press(button(el, 'Mark done and clean up'));
		expect(w.sent('pipeline_clean').map((c) => c.args)).toEqual([{ id: REPO, cwd: TREE, branch: 'agent/s1' }]);
		expect(agents.get('s1')).toMatchObject({ review: false });
		expect(w.toasts.map((t) => t.title)).toContain('Done and cleaned up');
		expect(isOpen(el)).toBe(false);
	});

	test('unticked, it is only marked done, and the choice is remembered', async () => {
		const el = await ask();
		await untick(el);
		expect(localStorage.getItem('studio.agents.done-cleanup')).toBe('off');
		await press(button(el, 'Mark done'));
		expect(w.sent('pipeline_clean')).toEqual([]);
		expect(agents.get('s1')).toMatchObject({ review: false });
	});

	test('it warns of uncommitted changes, and of commits the main branch does not have', async () => {
		trees[1].changes = 2;
		const el = await ask();
		expect(read(el)).toContain('Its worktree has 2 uncommitted changes, which would be lost.');
		expect(read(el)).toContain('Its commits are not in the main branch');
		await untick(el);
		expect(read(el)).not.toContain('which would be lost');
	});

	test('a worktree whose work landed has nothing to warn of', async () => {
		trees[1].landed = true;
		const el = await ask();
		expect(read(el)).not.toContain('would be lost');
		expect(read(el)).not.toContain('not in the main branch');
	});

	test('a cleanup that fails leaves the session as it was, and the dialog open', async () => {
		w.on('pipeline_clean', () => {
			throw { kind: 'git', message: 'worktree is locked', paths: [] };
		});
		const el = await ask();
		await press(button(el, 'Mark done and clean up'));
		expect(agents.get('s1')).toMatchObject({ review: true });
		expect(w.toasts.map((t) => t.title)).toContain('Cleaning up failed');
		expect(isOpen(el)).toBe(true);
	});
});
