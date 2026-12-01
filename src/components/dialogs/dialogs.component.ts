import { MelodicComponent } from '@melodicdev/core/components';
import { Service } from '@melodicdev/core/injection';
import { RepoStore } from '../../services/repo.store';
import { AgentsStore } from '../../services/agents.store';
import { InitService } from '../init/init-repo.component';
import { joinPath } from '../../shared/paths';
import type { ResetMode, ScanHit, ScanResult, Worktree } from '../../services/backend.service';
import { groupByOrigin, type HostGroup } from '../../shared/repo-groups';
import { savedTheme, setTheme, type ThemeMode } from '../../shared/theme';
import { dialogsTemplate } from './dialogs.template';
import { dialogsStyles } from './dialogs.styles';

export type AddTab = 'add' | 'scan' | 'clone' | 'create';
export type SettingsTab = 'general' | 'editor' | 'accounts' | 'language-servers' | 'review' | 'ship';

/** Every dialog in the app. They are opened by id through `RepoStore.ask()`. */
@MelodicComponent({
	selector: 'ms-dialogs',
	template: dialogsTemplate,
	styles: dialogsStyles,
})
export class DialogsComponent {
	@Service(RepoStore) readonly store!: RepoStore;
	@Service(InitService) private readonly _init!: InitService;
	@Service(AgentsStore) readonly agents!: AgentsStore;

	addTab: AddTab = 'add';
	settingsTab: SettingsTab = 'general';
	addPath = '';
	cloneUrl = '';
	cloneParent = '';
	createName = '';
	createParent = '';
	/** Scan a folder: where, the result, and the paths ticked for adding. */
	scanRoot = '';
	scanning = false;
	scanResult: ScanResult | null = null;
	scanGroups: HostGroup<ScanHit>[] = [];
	scanPicked = new Set<string>();

	branchName = '';
	/** Git refused a safe delete; the next click forces it. */
	unmerged = false;
	/** Delete branch: the box that deletes the branch on the remote as well. */
	alsoRemote = false;
	tagName = '';
	tagPush = false;
	resetMode: ResetMode = 'mixed';
	remoteUrl = '';
	theme: ThemeMode = savedTheme();
	/** Settings: who commits everywhere, and in the current repository when it differs. */
	globalName = '';
	globalEmail = '';
	override = false;
	repoName = '';
	repoEmail = '';

	get branch(): string {
		return this.store.prompt().branch ?? '';
	}

	// ---- add / clone / create ----

	openedAdd(): void {
		this.addTab = this.store.prompt().tab ?? 'add';
		this.addPath = '';
		this.cloneUrl = '';
		this.createName = '';
		this.scanResult = null;
		this.scanGroups = [];
		this.scanPicked = new Set();
	}

	async scan(): Promise<void> {
		const root = this.scanRoot.trim();
		if (!root || this.scanning) {
			return;
		}
		this.scanning = true;
		this.scanResult = null;
		this.scanPicked = new Set();
		const result = await this.store.scanRepos(root);
		this.scanning = false;
		this.scanResult = result;
		this.scanGroups = result ? groupByOrigin(result.repos) : [];
	}

	/** The scanned repositories not in Melodic Studio yet. */
	get scanNew(): ScanHit[] {
		return this.scanResult?.repos.filter((r) => !r.added) ?? [];
	}

	pick(items: ScanHit[], on: boolean): void {
		const next = new Set(this.scanPicked);
		for (const r of items) {
			if (!r.added) {
				on ? next.add(r.path) : next.delete(r.path);
			}
		}
		this.scanPicked = next;
	}

	/** checked / indeterminate for a group's checkbox. */
	pickedState(items: ScanHit[]): { checked: boolean; mixed: boolean; disabled: boolean } {
		const open = items.filter((r) => !r.added);
		const n = open.filter((r) => this.scanPicked.has(r.path)).length;
		return { checked: open.length > 0 && n === open.length, mixed: n > 0 && n < open.length, disabled: open.length === 0 };
	}

	async browse(field: 'addPath' | 'cloneParent' | 'createParent' | 'scanRoot'): Promise<void> {
		const picked = await this.store.pickFolder();
		if (picked) {
			this[field] = picked;
		}
	}

	get canAdd(): boolean {
		switch (this.addTab) {
			case 'add':
				return !!this.addPath.trim();
			case 'scan':
				return this.scanPicked.size > 0;
			case 'clone':
				return !!this.cloneUrl.trim() && !!this.cloneParent.trim();
			default:
				return !!this.createName.trim() && !!this.createParent.trim();
		}
	}

	async submitAdd(): Promise<void> {
		if (!this.canAdd) {
			return;
		}
		if (this.addTab === 'scan') {
			if (await this.store.addRepos([...this.scanPicked])) {
				this.store.closeDialog('add-repo');
			}
			return;
		}
		// A folder that is not a repository yet (or a brand new one) goes through the setup wizard.
		const ok =
			this.addTab === 'add'
				? await this._init.open(this.addPath.trim())
				: this.addTab === 'clone'
					? await this.store.cloneRepo(this.cloneUrl.trim(), this.cloneParent.trim())
					: await this._init.open(joinPath(this.createParent.trim(), this.createName.trim()));
		if (ok) {
			this.store.closeDialog('add-repo');
		}
	}

	// ---- branches ----

	openedBranch(prefill: string): void {
		this.branchName = prefill;
		this.unmerged = false;
		this.alsoRemote = false;
		void this.agents.loadWorktrees();
	}

	/** The copy on a remote of the local branch being deleted (`origin/feature`), if it has one. */
	get published(): string | null {
		const name = this.branch;
		return this.store.branches().find((b) => !b.isRemote && b.name === name)?.published ?? null;
	}

	/** Another checkout that has the branch being deleted checked out: git refuses while one does. */
	get branchHolder(): Worktree | null {
		const name = this.branch;
		return (name && this.agents.worktrees().find((w) => w.branch === name && !w.active)) || null;
	}

	/** Git branch names cannot hold spaces; turn them into dashes as GitHub Desktop does. */
	setBranchName(value: string): void {
		this.branchName = value.replace(/\s+/g, '-');
	}

	async createBranch(): Promise<void> {
		if (this.branchName && (await this.store.createBranch(this.branchName, this.store.prompt().commit?.hash ?? null))) {
			this.store.closeDialog('new-branch');
		}
	}

	async renameBranch(): Promise<void> {
		if (this.branchName && this.branchName !== this.branch && (await this.store.renameBranch(this.branch, this.branchName))) {
			this.store.closeDialog('rename-branch');
		}
	}

	async deleteBranch(): Promise<void> {
		if (this.store.prompt().remote) {
			if (await this.store.deleteRemoteBranch(this.branch)) {
				this.store.closeDialog('delete-branch');
			}
			return;
		}
		const holder = this.branchHolder;
		if (holder?.isMain) {
			return;
		}
		// The worktree goes first (its uncommitted changes with it, as the dialog said); the branch
		// itself is then deleted as usual, so unmerged commits still get the "Delete anyway" question.
		if (holder && !(await this.agents.removeWorktree(holder.path, holder.changes > 0, null, false))) {
			return;
		}
		const result = await this.store.deleteBranch(this.branch, this.unmerged, this.alsoRemote && !!this.published);
		if (result === 'unmerged') {
			this.unmerged = true;
		} else if (result === 'ok') {
			this.store.closeDialog('delete-branch');
		}
	}

	setTagName(value: string): void {
		this.tagName = value.replace(/\s+/g, '-');
	}

	async createTag(): Promise<void> {
		const commit = this.store.prompt().commit;
		if (commit && this.tagName && (await this.store.createTag(this.tagName, commit.hash, this.tagPush))) {
			this.store.closeDialog('new-tag');
		}
	}

	async reset(): Promise<void> {
		const commit = this.store.prompt().commit;
		this.store.closeDialog('reset');
		if (commit) {
			await this.store.resetTo(commit.hash, this.resetMode);
		}
	}

	async forcePush(): Promise<void> {
		this.store.closeDialog('force-push');
		await this.store.forcePush();
	}

	// ---- everything else ----

	async publish(): Promise<void> {
		if (this.remoteUrl.trim() && (await this.store.publish(this.remoteUrl.trim()))) {
			this.store.closeDialog('publish');
		}
	}

	async discard(): Promise<void> {
		const files = this.store.prompt().files ?? [];
		this.store.closeDialog('discard');
		await this.store.discard(files);
	}

	async removeRepo(): Promise<void> {
		const repo = this.store.prompt().repo;
		this.store.closeDialog('remove-repo');
		if (repo) {
			await this.store.removeRepo(repo.id);
		}
	}

	openedSettings(): void {
		this.settingsTab = this.store.prompt().settingsTab ?? 'general';
		this.theme = savedTheme();
		const app = this.store.app();
		this.globalName = app?.authorName ?? '';
		this.globalEmail = app?.authorEmail ?? '';
		this.override = false;
		this.repoName = this.repoEmail = '';
		void this.store.identities().then((ids) => {
			if (!ids) {
				return;
			}
			this.globalName = ids.global.name;
			this.globalEmail = ids.global.email;
			this.override = !!ids.repo;
			this.repoName = ids.repo?.name ?? ids.global.name;
			this.repoEmail = ids.repo?.email ?? ids.global.email;
		});
	}

	toggleOverride(on: boolean): void {
		this.override = on;
		if (on && !this.repoName && !this.repoEmail) {
			this.repoName = this.globalName;
			this.repoEmail = this.globalEmail;
		}
	}

	/** Saves both identities; the dialog stays open when git refuses one. */
	async doneSettings(): Promise<void> {
		const global = { name: this.globalName, email: this.globalEmail };
		const blankGlobal = !global.name.trim() && !global.email.trim() && !this.store.app()?.authorName;
		const ok = await this.store.saveIdentities(blankGlobal ? null : global, this.override ? { name: this.repoName, email: this.repoEmail } : null);
		if (ok) {
			this.store.closeDialog('settings');
		}
	}

	pickTheme(mode: ThemeMode): void {
		this.theme = mode;
		setTheme(mode);
	}
}
