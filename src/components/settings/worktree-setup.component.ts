import { MelodicComponent } from '@melodicdev/core/components';
import { Service } from '@melodicdev/core/injection';
import { html, css } from '@melodicdev/core/template';
import { RepoStore } from '../../services/repo.store';
import { SetupStore } from '../../services/setup.store';

/** Settings: the open repository's setup script for new worktrees (`SetupStore`). The script is the user's own: a text binding only. */
@MelodicComponent({
	selector: 'ms-worktree-setup',
	template: (self: WorktreeSetupComponent) => {
		const repo = self.repos.repo();
		if (!repo) {
			return html``;
		}
		return html`
			<ml-textarea
				rows="3"
				label=${`Set up each new worktree of ${repo.name}`}
				placeholder=${'[ -e node_modules ] || ln -s "$STUDIO_MAIN_CHECKOUT/node_modules" node_modules'}
				.value=${self.setups.scriptFor(repo.id)}
				@ml:input=${(e: CustomEvent) => self.setups.set(repo.id, String(e.detail.value ?? ''))}
			></ml-textarea>
			<small>
				A new worktree has only what git tracks: no installed packages, no generated hook helpers, so a commit in it can fail on a hook. These shell lines run in every worktree Studio makes for this repository, before an agent starts in it. STUDIO_MAIN_CHECKOUT is the main checkout, to link or copy from. A line that fails stops it and is shown.
			</small>
		`;
	},
	styles: () => css`
		:host {
			display: flex;
			flex-direction: column;
			gap: 6px;
		}
		small {
			line-height: 1.5;
			color: var(--ml-color-text-muted);
		}
	`,
})
export class WorktreeSetupComponent {
	@Service(SetupStore) readonly setups!: SetupStore;
	@Service(RepoStore) readonly repos!: RepoStore;
}
