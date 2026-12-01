/**
 * The ship rule sets (`shared/ship.ts`) and which repository uses which, kept in localStorage `studio.ship`.
 * Only keeps them: `PipelineStore.ship` carries one out for a task.
 */
import { Injectable } from '@melodicdev/core/injection';
import { signal } from '@melodicdev/core/signals';
import { cleanBranch, readShip, rulesOf, type ShipRules, type ShipSettings } from '../shared/ship';

const KEY = 'studio.ship';

function read(): ShipSettings {
	try {
		return readShip(localStorage.getItem(KEY));
	} catch {
		return readShip(null);
	}
}

@Injectable()
export class ShipStore {
	readonly settings = signal<ShipSettings>(read());

	private set(next: ShipSettings): void {
		this.settings.set(next);
		try {
			localStorage.setItem(KEY, JSON.stringify(next));
		} catch {
			/* private mode: it holds for this run */
		}
	}

	/** The rule set a repository uses, or null: its tasks wait at Ship for the user to pick. */
	rulesFor(repoId: string | null | undefined): ShipRules | null {
		return rulesOf(this.settings(), repoId);
	}

	/** A new rule set, the careful kind: a pull request, on a click. Answers its id. */
	add(): string {
		const s = this.settings();
		const id = crypto.randomUUID();
		this.set({ ...s, sets: [...s.sets, { id, name: `Rule set ${s.sets.length + 1}`, action: 'pr', into: '', draft: false, when: 'ask' }] });
		return id;
	}

	/** Change a rule set. A target branch that cannot be a branch name is left as it was. */
	change(id: string, change: Partial<Omit<ShipRules, 'id'>>): void {
		const s = this.settings();
		const next = { ...change };
		if (next.into !== undefined) {
			const typed = next.into.trim();
			const into = cleanBranch(typed);
			if (typed && !into) {
				delete next.into;
			} else {
				next.into = into;
			}
		}
		if (next.name !== undefined) {
			next.name = next.name.trim().slice(0, 60);
			if (!next.name) {
				delete next.name;
			}
		}
		this.set({ ...s, sets: s.sets.map((x) => (x.id === id ? { ...x, ...next } : x)) });
	}

	/** Delete a rule set. The repositories that used it use none. */
	remove(id: string): void {
		const s = this.settings();
		this.set({ sets: s.sets.filter((x) => x.id !== id), repos: Object.fromEntries(Object.entries(s.repos).filter(([, set]) => set !== id)) });
	}

	/** The rule set a repository uses from now on; null for none. */
	assign(repoId: string, id: string | null): void {
		const s = this.settings();
		const { [repoId]: _was, ...rest } = s.repos;
		this.set({ ...s, repos: id && s.sets.some((x) => x.id === id) ? { ...rest, [repoId]: id } : rest });
	}
}
