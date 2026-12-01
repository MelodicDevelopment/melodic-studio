import { MelodicComponent } from '@melodicdev/core/components';
import { Service } from '@melodicdev/core/injection';
import { html, css } from '@melodicdev/core/template';
import { AgentsStore } from '../../services/agents.store';
import { RepoStore } from '../../services/repo.store';
import { ReviewMemoryStore } from '../../services/review-memory.store';
import { PASSES, RETIRE_AFTER, heldOf, missWords, type Lesson, type Miss } from '../../shared/review';

const day = (ms: number): string => (ms ? new Date(ms).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) : '');
const times = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;

/** What a check has shown so far, in words. */
function standing(l: Lesson): string {
	const proof = l.proven === true ? 'Found the problem it was learned from' : l.proven === false ? 'Did not find the problem it was learned from' : 'Never run on the problem it was learned from';
	const use = l.runs ? `${times(l.hits, 'finding')} in ${times(l.runs, 'review')} since` : 'not used in a review yet';
	return `${proof} · ${use}`;
}

function missRow(self: ReviewSettingsComponent, m: Miss) {
	const store = self.memory;
	const going = store.learning() === m.id;
	const busy = !!store.learning();
	const again = m.state === 'caught' || m.state === 'missed';
	return html`
		<div class="row">
			<div class="what">
				<div class="said" title=${m.text}>${m.text}</div>
				<div class="status ${m.state}">
					${going ? html`<ml-spinner size="xs"></ml-spinner>` : html`<ml-icon icon=${m.state === 'caught' ? 'check-circle' : m.state === 'missed' || m.state === 'disputed' ? 'warning' : 'circle'} size="xs"></ml-icon>`}
					<span>${going ? store.progress() || 'Learning from it…' : missWords(m)}</span>
				</div>
				${!going && m.note ? html`<div class="note">${m.note}</div>` : ''}
				<div class="meta">${[m.repo, m.branch, m.head ? m.head.slice(0, 7) : 'no commit', day(m.at), m.cost >= 0.005 ? `$${m.cost.toFixed(2)}` : ''].filter(Boolean).join(' · ')}</div>
			</div>
			<div class="acts">
				${going
					? html`<ml-button variant="outline" size="sm" @ml:click=${() => store.stop()}>Stop</ml-button>`
					: html`<ml-button variant=${again ? 'outline' : 'primary'} size="sm" ?disabled=${busy} title=${again ? 'Run the review on that commit again, as the review is now' : 'Run the review on that commit again and write a check if it still misses this'} @ml:click=${() => void store.learn(m.id)}>${again ? 'Run again' : 'Learn'}</ml-button>`}
				<ml-button variant="ghost" size="sm" ?disabled=${going} title="Forget this one. A check learned from it stays." @ml:click=${() => store.removeMiss(m.id)}>Remove</ml-button>
			</div>
		</div>
	`;
}

function lessonRow(self: ReviewSettingsComponent, l: Lesson) {
	const pass = l.pass === 'all' ? 'Every reader' : (PASSES.find((p) => p.id === l.pass)?.name ?? l.pass);
	return html`
		<div class="row ${l.retired ? 'retired' : ''}">
			<div class="what">
				<div class="check">${l.text}</div>
				<div class="status ${l.proven === true ? 'caught' : l.proven === false ? 'missed' : ''}">
					<ml-icon icon=${l.proven === true ? 'check-circle' : 'circle'} size="xs"></ml-icon>
					<span>${l.retired ? 'Retired: no longer part of reviews · ' : ''}${standing(l)}</span>
				</div>
				<div class="meta">${[pass, l.repo ? `learned in ${l.repo}` : '', day(l.added)].filter(Boolean).join(' · ')}</div>
			</div>
			<div class="acts">
				<ml-button variant="outline" size="sm" title=${l.retired ? 'Hand it to the reviewers again' : 'Keep it, but leave it out of reviews'} @ml:click=${() => self.memory.retire(l.id, !l.retired)}>${l.retired ? 'Use again' : 'Retire'}</ml-button>
				<ml-button variant="ghost" size="sm" @ml:click=${() => self.memory.removeLesson(l.id)}>Remove</ml-button>
			</div>
		</div>
	`;
}

/**
 * The "Review" section of Settings: how the review does against what got past it, the misses it has
 * been told of, the checks it wrote itself from them, and how much of what each reader raises holds.
 * Misses and checks are other people's and Claude's words: text bindings only.
 */
@MelodicComponent({
	selector: 'ms-review-settings',
	template: (self: ReviewSettingsComponent) => {
		const m = self.memory.memory();
		const rate = self.memory.rate();
		const repo = self.repos.repo();
		const headline = rate.tested
			? `It now finds ${rate.caught} of the ${times(rate.tested, 'problem')} that got past it and could be run again.`
			: rate.total
				? 'Nothing that got past it has been run again yet.'
				: 'Nothing has been reported as getting past it yet.';
		return html`
			<div class="title">Review</div>
			<p>
				A review is three readers, each with one part of the change (the changed lines, what it starts and must undo, who calls it and what goes around it), and a fourth that checks what they raise against the code. When someone finds a problem a review let through, tell it: it runs that review again, writes itself a check for the kind of problem it was, and proves the check on the same commit.
			</p>
			<div class="head">
				<div class="rate ${rate.tested && rate.caught === rate.tested ? 'good' : ''}">${headline}</div>
				<ml-button variant="primary" size="sm" ?disabled=${!repo} title=${repo ? `A problem in ${repo.name} that a review did not find` : 'Open a repository first'} @ml:click=${() => self.report()}>Something got past it…</ml-button>
			</div>
			<ml-toggle
				class="auto"
				label="Review an agent's work when its turn ends"
				hint="For an open-ended task in a worktree of its own: everything it changed since it started, read again only when it has changed. The findings appear in the session's header; nothing is sent back to the agent unless you ask. A pipeline task always has its Review step."
				.checked=${self.agents.reviewsOn()}
				@ml:change=${(e: CustomEvent) => self.agents.setReviews(!!e.detail.checked)}
			></ml-toggle>

			<div class="section">Got past a review${m.misses.length ? ` (${m.misses.length})` : ''}</div>
			${m.misses.length ? m.misses.map((x) => missRow(self, x)) : html`<div class="empty">Nothing yet. A coworker's comment on a pull request is the usual one: paste it with "Something got past it", or with "Teach the review this" under the message that passes it on to an agent.</div>`}

			<div class="section">Checks it has learned${m.lessons.length ? ` (${m.lessons.length})` : ''}</div>
			${m.lessons.length
				? m.lessons.map((l) => lessonRow(self, l))
				: html`<div class="empty">None yet. A check that has found nothing in ${RETIRE_AFTER} reviews, and never found the problem it came from, retires by itself.</div>`}

			<div class="section">Its readers${m.reviews ? ` · ${times(m.reviews, 'review')}, ${times(m.dropped, 'finding')} thrown out by the check` : ''}</div>
			${PASSES.map((p) => {
				const st = m.passes[p.id];
				return html`<div class="pass"><span class="name">${p.name}</span><span class="num">${st.runs ? `${times(st.runs, 'review')}${st.failed ? `, no answer in ${st.failed}` : ''}${heldOf(st) ? ` · ${heldOf(st)}` : ' · raised nothing yet'}` : 'Not run yet'}</span></div>`;
			})}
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
		.head {
			display: flex;
			align-items: center;
			gap: 12px;
			margin-bottom: 12px;
		}
		.rate {
			flex: 1;
			font-size: 13px;
			line-height: 1.4;
			color: var(--ml-color-text);
		}
		.rate.good {
			color: var(--ml-color-success);
		}
		.auto {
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
		.row {
			display: flex;
			align-items: flex-start;
			gap: 12px;
			padding: 9px 0;
			border-bottom: 1px solid var(--ml-color-border-muted);
		}
		.row.retired .check {
			color: var(--ml-color-text-muted);
		}
		.what {
			flex: 1;
			min-width: 0;
			display: flex;
			flex-direction: column;
			gap: 4px;
		}
		.said {
			display: -webkit-box;
			-webkit-line-clamp: 3;
			-webkit-box-orient: vertical;
			overflow: hidden;
			font-size: 12.5px;
			line-height: 1.45;
			color: var(--ml-color-text);
			overflow-wrap: anywhere;
		}
		.check {
			font-size: 12.5px;
			line-height: 1.45;
			color: var(--ml-color-text);
			overflow-wrap: anywhere;
			user-select: text;
			-webkit-user-select: text;
		}
		.status {
			display: flex;
			align-items: center;
			gap: 5px;
			color: var(--ml-color-text-secondary);
		}
		.status ml-icon,
		.status ml-spinner {
			flex: none;
		}
		.status.caught ml-icon {
			color: var(--ml-color-success);
		}
		.status.missed ml-icon,
		.status.disputed ml-icon {
			color: var(--ml-color-warning);
		}
		.note,
		.meta {
			line-height: 1.45;
			color: var(--ml-color-text-muted);
			overflow-wrap: anywhere;
		}
		.acts {
			flex: none;
			display: flex;
			flex-direction: column;
			gap: 4px;
		}
		.pass {
			display: flex;
			justify-content: space-between;
			gap: 12px;
			padding: 6px 0 0;
		}
		.pass .name {
			color: var(--ml-color-text);
		}
		.pass .num {
			color: var(--ml-color-text-muted);
			text-align: right;
		}
	`,
})
export class ReviewSettingsComponent {
	@Service(ReviewMemoryStore) readonly memory!: ReviewMemoryStore;
	@Service(AgentsStore) readonly agents!: AgentsStore;
	@Service(RepoStore) readonly repos!: RepoStore;

	/** A problem in the repository on screen that a review did not find: the checkout on screen, as far as its pull request reaches. */
	report(): void {
		const repo = this.repos.repo();
		if (repo) {
			this.memory.report({ repoId: repo.id, repo: repo.name, branch: this.repos.status()?.branch ?? '', text: '', tree: null });
		}
	}
}
