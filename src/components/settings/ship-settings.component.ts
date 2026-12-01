import { MelodicComponent } from '@melodicdev/core/components';
import { Service } from '@melodicdev/core/injection';
import { html, css } from '@melodicdev/core/template';
import { RepoStore } from '../../services/repo.store';
import { ShipStore } from '../../services/ship.store';
import { rulesWords, usedBy, type ShipAction, type ShipRules } from '../../shared/ship';

const NONE = '';
const ACTIONS = [
	{ value: 'pr', label: 'Open a pull request' },
	{ value: 'merge', label: 'Merge and clean up' },
];

function ruleSet(self: ShipSettingsComponent, r: ShipRules, names: Record<string, string>) {
	const store = self.ships;
	const users = usedBy(store.settings(), r.id, names);
	return html`
		<div class="set" data-set=${r.id}>
			<div class="pair">
				<ml-input label="Name" .value=${r.name} @ml:change=${(e: CustomEvent) => store.change(r.id, { name: String(e.detail.value) })}></ml-input>
				<ml-select label="Ship means" .options=${ACTIONS} .value=${r.action} @ml:change=${(e: CustomEvent) => store.change(r.id, { action: e.detail.value as ShipAction })}></ml-select>
			</div>
			<ml-input
				label="Into the branch"
				placeholder=${r.action === 'pr' ? 'The host’s default branch' : 'The branch the main checkout is on'}
				hint=${r.action === 'pr' ? 'The pull request’s target, such as develop. Empty: the default branch.' : 'Merged where that branch is checked out, which must have no uncommitted changes. Nothing is pushed.'}
				.value=${r.into}
				@ml:change=${(e: CustomEvent) => store.change(r.id, { into: String(e.detail.value) })}
			></ml-input>
			${r.action === 'pr' ? html`<ml-toggle label="Open it as a draft" .checked=${r.draft} @ml:change=${(e: CustomEvent) => store.change(r.id, { draft: !!e.detail.checked })}></ml-toggle>` : ''}
			<ml-toggle
				label="Ship without asking when every check passed"
				hint=${r.action === 'pr'
					? 'Studio opens the pull request itself, with nobody clicking. Only when the tests, the review and the language servers all passed and nothing was left unchecked; anything less waits for you.'
					: 'Studio merges it itself, with nobody clicking. Only when the tests, the review and the language servers all passed and nothing was left unchecked; anything less waits for you.'}
				.checked=${r.when === 'clean'}
				@ml:change=${(e: CustomEvent) => store.change(r.id, { when: e.detail.checked ? 'clean' : 'ask' })}
			></ml-toggle>
			<div class="foot">
				<span class="says">${rulesWords(r)}${users.length ? ` Used by ${users.join(', ')}.` : ' No repository uses it.'}</span>
				<ml-button variant="ghost" size="sm" title=${users.length ? 'Delete it. The repositories using it go back to asking each time.' : 'Delete it'} @ml:click=${() => store.remove(r.id)}>Remove</ml-button>
			</div>
		</div>
	`;
}

/**
 * The "Ship" section of Settings: the rule sets that say what shipping a task means (`shared/ship.ts`),
 * and which one the open repository uses. The names are the user's own: text bindings only.
 */
@MelodicComponent({
	selector: 'ms-ship-settings',
	template: (self: ShipSettingsComponent) => {
		const s = self.ships.settings();
		const repo = self.repos.repo();
		const names = Object.fromEntries((self.repos.app()?.repos ?? []).map((r) => [r.id, r.name]));
		const options = [{ value: NONE, label: 'None: I pick each time' }, ...s.sets.map((x) => ({ value: x.id, label: x.name }))];
		return html`
			<div class="title">Ship</div>
			<p>
				What the last step of a task does is not the same everywhere: here the work is merged and what it left behind deleted, there it becomes a pull request for someone else to review. A rule set says which, and a repository uses one. Without one, a task waits at Ship and you pick.
			</p>
			${repo
				? html`<ml-select class="uses" label=${`${repo.name} uses`} .options=${options} .value=${s.repos[repo.id] ?? NONE} @ml:change=${(e: CustomEvent) => self.ships.assign(repo.id, String(e.detail.value) || null)}></ml-select>`
				: html`<div class="empty">Open a repository to say which rule set it uses.</div>`}
			<div class="section">Rule sets${s.sets.length ? ` (${s.sets.length})` : ''}</div>
			${s.sets.length ? s.sets.map((r) => ruleSet(self, r, names)) : html`<div class="empty">None. Every task waits at Ship for you to pick.</div>`}
			<div class="add"><ml-button variant="outline" size="sm" @ml:click=${() => self.ships.add()}><ml-icon slot="icon-start" icon="plus"></ml-icon>Add a rule set</ml-button></div>
		`;
	},
	styles: () => css`
		:host {
			display: block;
			font-size: 12px;
		}
		.title {
			font-size: 13px;
			color: var(--ml-color-text);
			font-weight: 600;
		}
		p {
			margin: 4px 0 10px;
			line-height: 1.5;
			color: var(--ml-color-text-muted);
		}
		.uses {
			display: block;
		}
		.section {
			margin-top: 16px;
			padding-top: 10px;
			border-top: 1px solid var(--ml-color-border);
			font-size: 12px;
			font-weight: 600;
			color: var(--ml-color-text-secondary);
		}
		.empty {
			padding: 8px 0 0;
			line-height: 1.5;
			color: var(--ml-color-text-muted);
		}
		.set {
			display: flex;
			flex-direction: column;
			gap: 10px;
			margin-top: 10px;
			padding: 12px;
			border: 1px solid var(--ml-color-border);
			border-radius: 8px;
		}
		.pair {
			display: grid;
			grid-template-columns: 1fr 1fr;
			gap: 10px;
		}
		.foot {
			display: flex;
			align-items: flex-start;
			gap: 12px;
		}
		.says {
			flex: 1;
			line-height: 1.5;
			color: var(--ml-color-text-muted);
			overflow-wrap: anywhere;
		}
		.add {
			margin-top: 12px;
		}
	`,
})
export class ShipSettingsComponent {
	@Service(ShipStore) readonly ships!: ShipStore;
	@Service(RepoStore) readonly repos!: RepoStore;
}
