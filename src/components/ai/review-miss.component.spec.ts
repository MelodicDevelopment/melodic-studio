/**
 * Telling the review about a problem it let through (`ms-review-miss`), and the "Review" section of
 * Settings where what it learned is kept (`ms-review-settings`).
 */
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { appError, settle, world, type World } from '../../test/world';
import { all, click, find, mount } from '../../test/dom';
import type { AgentsStore } from '../../services/agents.store';
import type { RepoStore } from '../../services/repo.store';
import type { ReviewMemoryStore } from '../../services/review-memory.store';
import type { Lesson, Miss, ReviewMemory } from '../../shared/review';

// The app starts on the Files tab, which makes LspService load Monaco as soon as it exists; happy-dom cannot run it.
vi.mock('../../shared/monaco', () => ({ loadMonaco: () => new Promise(() => undefined), setBuiltInTypeScript: () => undefined, adoptMonacoStyles: async () => undefined, releaseMonacoStyles: () => undefined }));

const BASE = 'a'.repeat(40);
const FIRST = 'b'.repeat(40);
const FIX = 'c'.repeat(40);
const TREE = '/Users/demo/Source/harmony.worktrees/s1';
const REPORT = 'The date picker still triggers the return home after a save.';
// Newest first, as git lists them: the fix was committed after the reviewer looked.
const RANGE = { scope: 'work', text: '1 +x', truncated: false, base: BASE, head: '', against: 'aaaaaaa', commits: [{ hash: FIX, summary: 'Cancel the return home' }, { hash: FIRST, summary: 'Return home after a save' }], files: [{ path: 'src/a.ts', status: 'modified' }] };

let w: World;
let repos: RepoStore;
let agents: AgentsStore;
let memory: ReviewMemoryStore;

function forgetElements(): void {
	const registry = customElements as unknown as Record<symbol, unknown>;
	for (const key of Object.getOwnPropertySymbols(registry)) {
		const held = registry[key];
		if (held instanceof Map) {
			held.clear();
		}
	}
}

/** happy-dom's HTML parser drops the `#` of `<ml-dialog #some-name>`, which is what a dialog is opened by. */
const attributeNames = Element.prototype.getAttributeNames;
Element.prototype.getAttributeNames = function (this: Element): string[] {
	const names = attributeNames.call(this);
	return this.tagName === 'ML-DIALOG' ? names.map((n) => (n !== 'style' && !n.startsWith('#') && this.getAttribute(n) === '' ? `#${n}` : n)) : names;
};

/** happy-dom has no Popover API (an `ml-select` closes its list through it). */
function popovers(): void {
	const proto = HTMLElement.prototype as unknown as Record<string, (this: HTMLElement) => void>;
	proto.showPopover = proto.hidePopover = proto.togglePopover = function () {};
}

const INLINE = new Set(['B', 'I', 'EM', 'STRONG', 'CODE', 'U']);

/** What a person reads under `root`, through shadow roots, without icons and without a dialog that is not open. */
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
	return parts.join('').replace(/[-]/g, '').replace(/\s+/g, ' ').trim();
}

const button = (root: Element, label: string | RegExp): HTMLElement | null => all(root, 'ml-button, button').find((b) => (typeof label === 'string' ? read(b) === label : label.test(read(b)))) ?? null;

async function press(el: Element | null): Promise<void> {
	if (!el) {
		throw new Error('nothing to press');
	}
	await click(el.tagName === 'ML-BUTTON' ? find(el, 'button') : el);
}

const disabled = (el: Element | null): boolean => !!el && el.hasAttribute('disabled');

async function type(field: Element | null, value: string): Promise<void> {
	const box = field && find<HTMLInputElement>(field, 'input, textarea');
	if (!box) {
		throw new Error('nothing to type in');
	}
	box.value = value;
	box.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
	await settle();
}

const isOpen = (el: HTMLElement): boolean => !!find<HTMLDialogElement>(find(el, 'ml-dialog')!, 'dialog')?.open;
const lesson = (over: Partial<Lesson> = {}): Lesson => ({ id: 'l1', text: 'List every handler that changes pending state.', pass: 'state', repoId: 'r', repo: 'enroll', miss: 'm1', added: Date.UTC(2026, 10, 30), proven: true, runs: 12, hits: 3, retired: false, ...over });
const missed = (over: Partial<Miss> = {}): Miss => ({ id: 'm1', at: Date.UTC(2026, 10, 30), repoId: 'r', repo: 'enroll', text: REPORT, branch: 'issue/103364', base: BASE, head: FIRST, state: 'caught', lesson: 'l1', note: 'Nobody followed the timer.', tested: 1, cost: 2.4, ...over });

async function boot(saved: Partial<ReviewMemory> | null = null): Promise<void> {
	forgetElements();
	popovers();
	w = await world();
	w.on('agent_start', () => undefined);
	w.on('agent_stop', () => undefined);
	w.on('pipeline_review_diff', () => RANGE);
	w.on('ai_review_diff', () => RANGE);
	w.on('review_replay_open', () => '/cache/studio-review-replay/x');
	if (saved) {
		w.on('review_memory_load', () => JSON.stringify({ version: 1, lessons: [], misses: [], ...saved }));
	}
	await import('../../components');
	repos = w.get((await import('../../services/repo.store')).RepoStore);
	await repos.init();
	agents = w.get((await import('../../services/agents.store')).AgentsStore);
	memory = w.get((await import('../../services/review-memory.store')).ReviewMemoryStore);
	await memory.loaded;
}

beforeEach(() => boot());

/** The box, opened for an agent's work (or, with no tree, for the checkout on screen). */
async function box(text = '', tree: { cwd: string; base: string } | null = { cwd: TREE, base: BASE }): Promise<HTMLElement> {
	const el = await mount('ms-review-miss');
	const repo = repos.repo()!;
	memory.report({ repoId: repo.id, repo: repo.name, branch: 'issue/103364', text, tree });
	await settle();
	await settle();
	return el;
}

describe('telling the review what got past it', () => {
	test('is closed until asked for, and says what will happen and what it costs', async () => {
		const el = await mount('ms-review-miss');
		expect(isOpen(el)).toBe(false);
		memory.report({ repoId: repos.repo()!.id, repo: 'harmony', branch: 'main', text: '', tree: null });
		await settle();
		expect(isOpen(el)).toBe(true);
		const shown = read(el);
		expect(shown).toContain('The review is run again on the commit that was looked at then.');
		expect(shown).toContain('This costs what up to three reviews cost');
	});

	test('a message passed on to an agent is already written in; nothing can be learned from nothing', async () => {
		const el = await box(REPORT);
		expect(find<HTMLTextAreaElement>(find(el, 'ml-textarea')!, 'textarea')!.value).toBe(REPORT);
		expect(disabled(button(el, 'Learn from it'))).toBe(false);
		document.body.replaceChildren();
		const empty = await box('');
		expect(disabled(button(empty, 'Learn from it'))).toBe(true);
		await type(find(empty, 'ml-textarea'), REPORT);
		expect(disabled(button(empty, 'Learn from it'))).toBe(false);
	});

	test('an agent\'s work is read from its worktree since it started; elsewhere, what the branch\'s pull request carries', async () => {
		await box(REPORT);
		expect(w.sent('pipeline_review_diff').map((c) => c.args)).toEqual([{ id: repos.repo()!.id, cwd: TREE, base: BASE }]);
		document.body.replaceChildren();
		await box(REPORT, null);
		expect(w.sent('ai_review_diff').map((c) => c.args)).toEqual([{ id: repos.repo()!.id, scope: 'branch', base: null }]);
	});

	test('the commits are offered newest first, and why not to pick a later one is said', async () => {
		const el = await box(REPORT);
		const select = find<HTMLElement & { options: { value: string; label: string }[]; value: string }>(el, 'ml-select')!;
		expect(select.options.map((o) => o.label)).toEqual(['ccccccc  Cancel the return home  (latest)', 'bbbbbbb  Return home after a save']);
		expect(select.value).toBe(FIX);
		expect(read(el)).toContain('if the fix is already committed, the problem is gone from there');
	});

	test('Learn from it writes the miss down with the commit picked, closes the box and starts learning', async () => {
		const el = await box(REPORT);
		find(el, 'ml-select')!.dispatchEvent(new CustomEvent('ml:change', { detail: { value: FIRST }, bubbles: true, composed: true }));
		await settle();
		await press(button(el, 'Learn from it'));
		expect(isOpen(el)).toBe(false);
		expect(memory.memory().misses[0]).toMatchObject({ text: REPORT, branch: 'issue/103364', base: BASE, head: FIRST, state: 'learning' });
		expect(memory.learning()).toBe(memory.memory().misses[0].id);
		expect(w.sent('review_replay_open').map((c) => c.args.commit)).toEqual([FIRST]);
		expect(w.toasts.at(-1)).toMatchObject({ title: 'The review is learning from it' });
		expect(memory.draft()).toBeNull();
		memory.stop();
	});

	test('with no commits to run it on, it says a check can only come from the words, and the miss carries no commit', async () => {
		w.on('pipeline_review_diff', () => Promise.reject(appError('git', 'That worktree is not part of this repository')));
		const el = await box(REPORT);
		expect(find(el, 'ml-select')).toBeNull();
		expect(read(el)).toContain('That worktree is not part of this repository A check is written from the words alone, and nothing can show whether it works.');
		await press(button(el, 'Learn from it'));
		expect(memory.memory().misses[0]).toMatchObject({ base: '', head: '' });
		expect(w.sent('review_replay_open')).toEqual([]);
		memory.stop();
	});

	test('Cancel writes nothing down', async () => {
		const el = await box(REPORT);
		await press(button(el, 'Cancel'));
		expect(isOpen(el)).toBe(false);
		expect(memory.memory().misses).toEqual([]);
		expect(memory.draft()).toBeNull();
	});
});

describe('the Review section of Settings', () => {
	test('with nothing reported it says so, and how a miss gets here', async () => {
		const el = await mount('ms-review-settings');
		const shown = read(el);
		expect(shown).toContain('Nothing has been reported as getting past it yet.');
		expect(shown).toContain('paste it with "Something got past it"');
		expect(shown).toContain('The change itself Not run yet');
	});

	test('says how it does against what got past it, lists each miss with how it stands, and each check with what it has shown', async () => {
		await boot({ lessons: [lesson(), lesson({ id: 'l2', text: 'Check the keyboard path.', pass: 'all', proven: false, runs: 0, hits: 0, retired: true })], misses: [missed(), missed({ id: 'm2', state: 'missed', lesson: null, note: '' }), missed({ id: 'm3', state: 'new', lesson: null, note: '', head: '' })], reviews: 9, dropped: 4, passes: { diff: { runs: 9, failed: 0, raised: 8, kept: 6 }, state: { runs: 9, failed: 1, raised: 0, kept: 0 }, reach: { runs: 0, failed: 0, raised: 0, kept: 0 } } });
		const shown = read(await mount('ms-review-settings'));
		expect(shown).toContain('It now finds 1 of the 2 problems that got past it and could be run again.');
		expect(shown).toContain('Got past a review (3)');
		expect(shown).toContain(`${REPORT} Caught now, with a new check Nobody followed the timer. enroll · issue/103364 · bbbbbbb`);
		expect(shown).toContain('$2.40');
		expect(shown).toContain('Still missed');
		expect(shown).toContain('Not learned from yet');
		expect(shown).toContain('no commit');
		expect(shown).toContain('Checks it has learned (2)');
		expect(shown).toContain('List every handler that changes pending state. Found the problem it was learned from · 3 findings in 12 reviews since State and timing · learned in enroll');
		expect(shown).toContain('Check the keyboard path. Retired: no longer part of reviews · Did not find the problem it was learned from · not used in a review yet Every reader');
		expect(shown).toContain('Its readers · 9 reviews, 4 findings thrown out by the check');
		expect(shown).toContain('The change itself 9 reviews · 75% held (6 of 8)');
		expect(shown).toContain('State and timing 9 reviews, no answer in 1 · raised nothing yet');
	});

	test('a check can be retired and used again, or removed', async () => {
		await boot({ lessons: [lesson()] });
		const el = await mount('ms-review-settings');
		await press(button(el, 'Retire'));
		expect(memory.memory().lessons[0].retired).toBe(true);
		await press(button(el, 'Use again'));
		expect(memory.memory().lessons[0].retired).toBe(false);
		await press(all(el, 'ml-button').filter((b) => read(b) === 'Remove').at(-1)!);
		expect(memory.memory().lessons).toEqual([]);
	});

	test('a miss can be learned from, run again, stopped while it goes, or removed', async () => {
		await boot({ misses: [missed({ state: 'new', lesson: null })] });
		const el = await mount('ms-review-settings');
		await press(button(el, 'Learn'));
		await settle();
		expect(memory.learning()).toBe('m1');
		expect(read(el)).toContain('Reviewing that commit again, as the review is now');
		await press(button(el, 'Stop'));
		await settle();
		expect(memory.learning()).toBeNull();
		expect(read(el)).toContain('Stopped before it was done.');
		await press(button(el, 'Remove'));
		expect(memory.memory().misses).toEqual([]);
	});

	test('a miss that was run before offers to run it again', async () => {
		await boot({ misses: [missed()] });
		const el = await mount('ms-review-settings');
		expect(button(el, 'Learn')).toBeNull();
		expect(button(el, 'Run again')).not.toBeNull();
	});

	test('reviewing an agent\'s work when its turn ends is switched here', async () => {
		localStorage.removeItem('studio.agents.review');
		await boot();
		agents.setReviews(true);
		const el = await mount('ms-review-settings');
		const toggle = find(el, 'ml-toggle')!;
		expect((toggle as HTMLElement & { checked: boolean }).checked).toBe(true);
		toggle.dispatchEvent(new CustomEvent('ml:change', { detail: { checked: false }, bubbles: true, composed: true }));
		await settle();
		expect(agents.reviewsOn()).toBe(false);
	});

	test('"Something got past it" opens the box for the repository on screen', async () => {
		const el = await mount('ms-review-settings');
		await press(button(el, 'Something got past it…'));
		expect(memory.draft()).toEqual({ repoId: repos.repo()!.id, repo: repos.repo()!.name, branch: repos.status()?.branch ?? '', text: '', tree: null });
	});
});
