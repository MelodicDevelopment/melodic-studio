/**
 * Each repository's setup script for new worktrees, kept in localStorage `studio.setup`. Git leaves out of a
 * new checkout what the project ignores (installed packages, generated hook helpers), so a commit there can
 * fail on a hook; the script puts that back. `worktree_setup` runs it.
 */
import { Injectable, Injector } from '@melodicdev/core/injection';
import { signal } from '@melodicdev/core/signals';
import { ToastService } from '@melodicdev/components/toast';
import { asAppError, BackendService } from './backend.service';

const KEY = 'studio.setup';

function read(): Record<string, string> {
	try {
		const kept: unknown = JSON.parse(localStorage.getItem(KEY) ?? '{}');
		return kept && typeof kept === 'object' ? Object.fromEntries(Object.entries(kept).filter(([, v]) => typeof v === 'string' && v.trim())) : {};
	} catch {
		return {};
	}
}

@Injectable()
export class SetupStore {
	readonly scripts = signal<Record<string, string>>(read());

	scriptFor(repoId: string | null | undefined): string {
		return (repoId && this.scripts()[repoId]) || '';
	}

	/** The repository's script from now on; empty for none. */
	set(repoId: string, script: string): void {
		const { [repoId]: _was, ...rest } = this.scripts();
		const next = script.trim() ? { ...rest, [repoId]: script } : rest;
		this.scripts.set(next);
		try {
			localStorage.setItem(KEY, JSON.stringify(next));
		} catch {
			/* private mode: it holds for this run */
		}
	}

	/**
	 * Run the repository's script in a worktree just made. A failure is said and nothing more: the worktree is
	 * there either way, and whoever asked for it carries on.
	 */
	async run(repoId: string, path: string): Promise<void> {
		const script = this.scriptFor(repoId);
		if (!script) {
			return;
		}
		try {
			await Injector.get(BackendService).setupWorktree(repoId, path, script);
		} catch (e) {
			Injector.get(ToastService).error('The new worktree is not set up', asAppError(e).message.slice(0, 600));
		}
	}
}
