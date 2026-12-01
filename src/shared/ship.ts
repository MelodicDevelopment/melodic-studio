/**
 * What "ship" means, which is not the same everywhere: in one repository a task's work is merged into the
 * main branch and what it left behind is deleted; in another it becomes a pull request that someone else
 * reviews. A rule set says which (`action`), where to (`into`) and whether Studio does it without a click
 * once the evidence is clean (`when`). Rule sets are the user's, named by them, and a repository uses one
 * or none. With none, Ship is as it was: the user picks each time.
 *
 * Nothing here does anything: `PipelineStore.ship` carries a rule set out, `ShipStore` keeps them.
 */
import { evidenceText, type Evidence } from './evidence.ts';

export type ShipAction = 'merge' | 'pr';
/** `ask`: Ship waits for the click. `clean`: Studio does it when every check passed and nothing was left unchecked. */
export type ShipWhen = 'ask' | 'clean';

export interface ShipRules {
	id: string;
	name: string;
	action: ShipAction;
	/** The branch merged into, or the pull request's target. Empty: the main checkout's branch for a merge, the host's default branch for a pull request. */
	into: string;
	/** A pull request is opened as a draft. */
	draft: boolean;
	when: ShipWhen;
}

export interface ShipSettings {
	sets: ShipRules[];
	/** The rule set each repository uses, by repository id. A repository not in it uses none. */
	repos: Record<string, string>;
}

/** What a first start has: the two meanings of Ship, both waiting for the click, used by no repository. */
export const STARTER_SETS: ShipRules[] = [
	{ id: 'merge', name: 'Merge and clean up', action: 'merge', into: '', draft: false, when: 'ask' },
	{ id: 'pr', name: 'Pull request for review', action: 'pr', into: '', draft: false, when: 'ask' },
];

/** A branch name as a person typed it, made safe to hand on: no spaces, nothing git would read as an option. Empty when it cannot be one. */
export function cleanBranch(text: string): string {
	const name = text.trim().replace(/^refs\/heads\//, '');
	return !name || /^[-@]|\s|\.\.|[~^:?*[\\]/.test(name) ? '' : name;
}

function cleanRules(x: unknown, n: number): ShipRules | null {
	if (!x || typeof x !== 'object') {
		return null;
	}
	const r = x as Record<string, unknown>;
	const id = typeof r.id === 'string' && r.id ? r.id : '';
	if (!id) {
		return null;
	}
	return {
		id,
		name: typeof r.name === 'string' && r.name.trim() ? r.name.trim().slice(0, 60) : `Rule set ${n}`,
		action: r.action === 'pr' ? 'pr' : 'merge',
		into: typeof r.into === 'string' ? cleanBranch(r.into) : '',
		draft: r.draft === true,
		when: r.when === 'clean' ? 'clean' : 'ask',
	};
}

/** The settings as they were saved. Anything unreadable is the starter sets with no repository using one. */
export function readShip(raw: string | null): ShipSettings {
	try {
		const saved = JSON.parse(raw ?? '') as { sets?: unknown; repos?: unknown };
		if (Array.isArray(saved.sets)) {
			const sets: ShipRules[] = [];
			for (const x of saved.sets) {
				const rules = cleanRules(x, sets.length + 1);
				if (rules && !sets.some((s) => s.id === rules.id)) {
					sets.push(rules);
				}
			}
			const repos: Record<string, string> = {};
			for (const [repo, id] of Object.entries(saved.repos && typeof saved.repos === 'object' ? saved.repos : {})) {
				if (typeof id === 'string' && sets.some((s) => s.id === id)) {
					repos[repo] = id;
				}
			}
			return { sets, repos };
		}
	} catch {
		/* nothing saved yet, or not ours */
	}
	return { sets: STARTER_SETS.map((s) => ({ ...s })), repos: {} };
}

/** The rule set a repository uses, or null. */
export function rulesOf(settings: ShipSettings, repoId: string | null | undefined): ShipRules | null {
	const id = repoId ? settings.repos[repoId] : undefined;
	return (id && settings.sets.find((s) => s.id === id)) || null;
}

/** The names of the repositories using a rule set. `names` is every repository by id. */
export function usedBy(settings: ShipSettings, id: string, names: Record<string, string>): string[] {
	return Object.entries(settings.repos)
		.filter(([repo, set]) => set === id && names[repo])
		.map(([repo]) => names[repo])
		.sort((a, b) => a.localeCompare(b));
}

/** What the rule set's button says. */
export function actionWords(r: ShipRules): string {
	if (r.action === 'pr') {
		return `Open a ${r.draft ? 'draft ' : ''}pull request${r.into ? ` into ${r.into}` : ''}`;
	}
	return `Merge into ${r.into || 'the main branch'}`;
}

/** What a rule set does, in a sentence. */
export function rulesWords(r: ShipRules): string {
	const what =
		r.action === 'pr'
			? `Opens a ${r.draft ? 'draft ' : ''}pull request into ${r.into || 'the default branch'} and keeps the worktree until it is merged`
			: `Merges into ${r.into || 'the main checkout’s branch'}, then deletes the worktree, the branch and its pushed copy`;
	return `${what}. ${r.when === 'clean' ? 'Without asking, when every check passed and nothing was left unchecked.' : 'When you click.'}`;
}

/**
 * Why a rule set that acts by itself is not acting: the reason, or null when nothing holds it. Only a
 * verdict of "every check passed" lets it through, which already means no gap, nothing left to judge,
 * no check still running and no work moved since. A question Claude ended its turn with holds it too.
 */
export function holdsShip(e: Evidence, needs: string | null | undefined): string | null {
	if (needs) {
		return `Claude asked something first: ${needs}`;
	}
	if (e.mark === 'ok') {
		return null;
	}
	if (e.mark === 'run') {
		return 'A check is still running.';
	}
	if (e.stale) {
		return e.stale;
	}
	if (e.gaps.length) {
		return `${e.gaps.length} ${e.gaps.length === 1 ? 'thing' : 'things'} nothing checked.`;
	}
	return e.mark === 'bad' ? 'The checks found problems.' : 'The review left something for you to judge.';
}

/** A pull request's title from a task's: one line, cut at a word. */
export function prTitle(title: string): string {
	const line = title.replace(/\s+/g, ' ').trim() || 'Agent work';
	return line.length > 100 ? `${line.slice(0, 99).replace(/\s+\S*$/, '')}…` : line;
}

/**
 * A pull request's description: what the task did in its own words, then the evidence as text, so the
 * person reviewing it sees what was checked and, as loudly, what was not.
 */
export function prBody(did: string, e: Evidence): string {
	const out: string[] = [];
	if (did.trim()) {
		out.push(did.trim(), '');
	}
	out.push('## Checks', '', '```', evidenceText(e), '```');
	return out.join('\n');
}

/** A task's pull request, kept on its pipeline. */
export interface ShippedPr {
	id: string;
	url: string;
	title: string;
	/** The branch it asks to be merged into. */
	base: string;
}

/** What the Ship step says once a pull request stands. */
export function prWords(pr: ShippedPr, existed: boolean): string {
	return existed ? `Pull request #${pr.id} into ${pr.base} has the new work: it was pushed to its branch.` : `Pull request #${pr.id} opened into ${pr.base}.`;
}
