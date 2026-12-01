import { MelodicComponent } from '@melodicdev/core/components';
import { Service } from '@melodicdev/core/injection';
import { html, css } from '@melodicdev/core/template';
import { DialogService } from '@melodicdev/components/dialog';
import { ToastService } from '@melodicdev/components/toast';
import { BackendService } from '../../services/backend.service';
import { ReviewMemoryStore } from '../../services/review-memory.store';

type DialogId = Parameters<DialogService['close']>[0];

/**
 * Is this the dialog's own open or close, and not the same event of something inside it (the list of
 * commits is an `ml-select`, which opens and closes too)? The dialog fires it on the `<dialog>` in its
 * shadow root: from outside that reads as the `ml-dialog` itself, except where events are not retargeted.
 */
function own(e: Event): boolean {
	return e.target === e.currentTarget || (e.target as Element | null)?.tagName === 'DIALOG';
}

interface Reviewed {
	/** Where the work started, and its commits since, newest first. */
	base: string;
	commits: { hash: string; summary: string }[];
}

/**
 * "Something got past the review": a problem found after a review (a coworker's comment on the pull
 * request) is written down with the commit they were looking at, and the review learns from it
 * (`ReviewMemoryStore.learn`). What is pasted here is someone's words: shown as text only.
 */
@MelodicComponent({
	selector: 'ms-review-miss',
	template: (self: ReviewMissComponent) => {
		const draft = self.memory.draft();
		const commits = self.reviewed?.commits ?? [];
		const options = commits.map((c, i) => ({ value: c.hash, label: `${c.hash.slice(0, 7)}  ${c.summary}${i === 0 ? '  (latest)' : ''}` }));
		return html`
			<ml-dialog #review-miss style="--ml-dialog-max-width: 600px" @ml:open=${(e: Event) => own(e) && void self.opened()} @ml:close=${(e: Event) => own(e) && self.reset()}>
				<h3 slot="dialog-header">Something got past the review</h3>
				<div class="dlg">
					<p>
						Paste what was found. The review is run again on the commit that was looked at then. If it still misses the problem, Claude reads the code, writes a check for that kind of problem and runs the review once more to see that the check finds it. Checks that work go into every later review.
					</p>
					<ml-textarea label="What was found" rows="7" placeholder="The reviewer's comment, as they wrote it: what goes wrong, and where" .value=${self.text} @ml:input=${(e: CustomEvent) => (self.text = e.detail.value)}></ml-textarea>
					${self.loading
						? html`<div class="note"><ml-spinner size="xs"></ml-spinner>Reading the commits of ${draft?.branch || 'this branch'}…</div>`
						: commits.length
							? html`
								<ml-select label="The last commit they saw" .options=${options} .value=${self.head} @ml:change=${(e: CustomEvent) => (self.head = e.detail.value)}></ml-select>
								<small>Not a later one: if the fix is already committed, the problem is gone from there and the review would have nothing to find.</small>
							`
							: html`<div class="note warn"><ml-icon icon="warning" size="sm"></ml-icon>${self.trouble || 'No commits were found for this work, so there is nothing to run the review on again.'} A check is written from the words alone, and nothing can show whether it works.</div>`}
					<small>This costs what up to three reviews cost, a few dollars at most, and takes several minutes. It goes on in the background; Settings &gt; Review shows how it went.</small>
				</div>
				<div slot="dialog-footer" class="foot">
					<ml-button variant="outline" @ml:click=${() => self.close()}>Cancel</ml-button>
					<ml-button variant="primary" ?disabled=${!self.text.trim() || self.loading || !!self.memory.learning()} title=${self.memory.learning() ? 'It is learning from another one right now' : ''} @ml:click=${() => self.learn()}><ml-icon slot="icon-start" icon="graduation-cap"></ml-icon>Learn from it</ml-button>
				</div>
			</ml-dialog>
		`;
	},
	styles: () => css`
		h3 {
			margin: 0;
			font-size: 16px;
			font-weight: 600;
		}
		.dlg {
			display: flex;
			flex-direction: column;
			gap: 12px;
		}
		p {
			margin: 0;
			line-height: 1.5;
			color: var(--ml-color-text-secondary);
		}
		small {
			font-size: 12px;
			line-height: 1.45;
			color: var(--ml-color-text-muted);
		}
		.note {
			display: flex;
			align-items: flex-start;
			gap: 8px;
			font-size: 12.5px;
			line-height: 1.45;
			color: var(--ml-color-text-secondary);
		}
		.note.warn {
			padding: 8px 10px;
			border-radius: 8px;
			background: var(--ml-color-warning-subtle);
			color: var(--ml-color-text);
		}
		.note ml-icon {
			flex: none;
			margin-top: 1px;
			color: var(--ml-color-warning);
		}
		.foot {
			display: flex;
			justify-content: flex-end;
			gap: 8px;
			width: 100%;
		}
	`,
})
export class ReviewMissComponent {
	@Service(ReviewMemoryStore) readonly memory!: ReviewMemoryStore;
	@Service(BackendService) private readonly _backend!: BackendService;
	@Service(DialogService) private readonly _dialogs!: DialogService;
	@Service(ToastService) private readonly _toast!: ToastService;

	text = '';
	head = '';
	loading = false;
	trouble = '';
	reviewed: Reviewed | null = null;
	private _load = 0;

	/** The dialog is up: read the commits the review could have covered. */
	async opened(): Promise<void> {
		const draft = this.memory.draft();
		if (!draft) {
			return;
		}
		const load = ++this._load;
		this.text = draft.text;
		this.head = '';
		this.trouble = '';
		this.reviewed = null;
		this.loading = true;
		try {
			// An agent's work is everything since it started, in its worktree; elsewhere, what the branch's pull request carries.
			const range = draft.tree ? await this._backend.pipelineReviewDiff(draft.repoId, draft.tree.cwd, draft.tree.base) : await this._backend.aiReviewDiff(draft.repoId, 'branch');
			if (load !== this._load) {
				return;
			}
			this.reviewed = { base: range.base, commits: range.commits };
			this.head = range.commits[0]?.hash ?? '';
		} catch (e) {
			if (load === this._load) {
				this.trouble = String((e as { message?: string })?.message ?? '').slice(0, 200);
			}
		} finally {
			if (load === this._load) {
				this.loading = false;
			}
		}
	}

	close(): void {
		this._dialogs.close('review-miss' as DialogId);
	}

	reset(): void {
		this._load++;
		this.text = '';
		this.head = '';
		this.trouble = '';
		this.reviewed = null;
		this.loading = false;
		this.memory.draft.set(null);
	}

	learn(): void {
		const draft = this.memory.draft();
		if (!draft || !this.text.trim()) {
			return;
		}
		const known = !!this.reviewed && !!this.head;
		const miss = this.memory.addMiss({ repoId: draft.repoId, repo: draft.repo, text: this.text, branch: draft.branch, base: known ? this.reviewed!.base : '', head: known ? this.head : '' });
		this.close();
		this._toast.info('The review is learning from it', 'Settings > Review shows how it goes, and what it learned.');
		void this.memory.learn(miss.id);
	}
}
