import { MelodicComponent } from '@melodicdev/core/components';
import { Service } from '@melodicdev/core/injection';
import { html, css, repeat } from '@melodicdev/core/template';
import { AgentsStore, jobFacts, jobStateOf, type AgentSession } from '../../services/agents.store';
import { OrchestratorStore } from '../../services/orchestrator.store';
import { PipelineStore } from '../../services/pipeline.store';
import { JOB_LABELS, type Card, type JobBrief, type JobState } from '../../shared/job';
import { kindOf } from '../../shared/pipeline';

const ASKS: Record<Card['kind'], string> = { start: 'Start this job?', push: 'Push its branch?', pull_request: 'Open a pull request?', merge: 'Merge it?', done: 'Mark it done?' };
const BUTTONS: Record<Card['kind'], string> = { start: 'Start', push: 'Push', pull_request: 'Push and open it', merge: 'Merge', done: 'Mark done' };

/** What pressing the button does, in Studio's words and not Claude's. */
function does(c: Card, s: AgentSession | null): string {
	const branch = s?.branch ?? 'its branch';
	switch (c.kind) {
		case 'start':
			return `${kindOf(c.brief!.kind).name}. A worker starts on a new branch in a worktree of its own. Its work stays on this machine.`;
		case 'push':
			return `Pushes ${branch} to the remote.`;
		case 'pull_request':
			return `Pushes ${branch} and opens a pull request${c.into ? ` into ${c.into}` : ''}.`;
		case 'merge':
			return `Merges ${branch} into ${c.into || 'the main branch'} on this machine, then deletes its worktree and branch here. Nothing is pushed.`;
		case 'done':
			return 'Its worktree and branch stay where they are.';
	}
}

const ORDER: Record<JobState, number> = { 'needs-me': 0, blocked: 1, starting: 2, working: 2, done: 3 };

function list(title: string, items: string[]) {
	return items.length ? html`<dt>${title}</dt><dd><ul>${items.map((i) => html`<li>${i}</li>`)}</ul></dd>` : '';
}

/** A worker's brief. Claude's words: text bindings only. */
function briefView(b: JobBrief) {
	return html`
		<dl class="jb">
			<dt>Problem</dt><dd class="pre">${b.problem}</dd>
			${list('Done when', b.acceptance)}
			${list('Decided', b.decisions)}
			${list('Where', b.where)}
			${list('Verify', b.verification)}
		</dl>
	`;
}

function cardView(self: OrchestratorComponent, c: Card) {
	const s = c.session ? self.agents.get(c.session) : null;
	return html`
		<article class="card" aria-label=${`${ASKS[c.kind]} ${c.job}`}>
			<header><b>${ASKS[c.kind]}</b><span class="name">${c.job}</span></header>
			${c.why ? html`<p>${c.why}</p>` : ''}
			${c.brief ? briefView(c.brief) : ''}
			<p class="does">${does(c, s)}</p>
			<div class="acts">
				<ml-button variant="primary" size="sm" ?loading=${c.state === 'doing'} ?disabled=${c.state === 'doing'} @ml:click=${() => void self.store.press(self.sessionId, c.id)}>${BUTTONS[c.kind]}</ml-button>
				<ml-button variant="ghost" size="sm" ?disabled=${c.state === 'doing'} @ml:click=${() => self.store.decline(self.sessionId, c.id)}>Not now</ml-button>
				${s ? html`<ml-button variant="outline" size="sm" @ml:click=${() => void self.agents.open(s.id)}>Look at it</ml-button>` : html`<span class="note">To change it, tell the orchestrator.</span>`}
			</div>
		</article>
	`;
}

function jobRow(self: OrchestratorComponent, s: AgentSession) {
	const state = jobStateOf(s);
	const facts = jobFacts(s);
	const plan = s.pipeline?.waiting && s.pipeline.reason === 'approve';
	return html`
		<li class="job ${state}">
			<span class="chip">${JOB_LABELS[state]}</span>
			<button class="name" title="Open this job's worker" @click=${() => void self.agents.open(s.id)}>${facts.name}</button>
			<span class="what" title=${facts.waiting}>${facts.waiting}</span>
			${plan ? html`${(s.brief?.choices ?? []).map((c) => html`<ml-button variant="outline" size="sm" title="Approve the plan with this answer" @ml:click=${() => void self.pipelines.approve(s.id, c)}>${c}</ml-button>`)}<ml-button variant="primary" size="sm" @ml:click=${() => void self.pipelines.approve(s.id)}>Approve plan</ml-button>` : ''}
		</li>
	`;
}

const shared = `
	.jb { display: grid; grid-template-columns: max-content 1fr; gap: 4px 12px; margin: 0; font-size: 12px; }
	.jb dt { color: var(--ml-color-text-muted); }
	.jb dd { margin: 0; min-width: 0; overflow-wrap: anywhere; }
	.jb .pre { white-space: pre-wrap; }
	.jb ul { margin: 0; padding-left: 16px; }
`;

/**
 * An orchestrator's part above its transcript: what waits for the user's click, and its jobs. Both come from
 * state, not from what Claude wrote, so they are right when its words are not.
 */
@MelodicComponent({
	selector: 'ms-orchestrator',
	template: (self: OrchestratorComponent) => {
		const o = self.agents.get(self.sessionId)?.orchestration;
		const cards = o?.cards.filter((c) => c.state === 'waiting' || c.state === 'doing') ?? [];
		const jobs = self.store.jobs(self.sessionId).sort((a, b) => ORDER[jobStateOf(a)] - ORDER[jobStateOf(b)] || b.updated - a.updated);
		const open = jobs.filter((s) => jobStateOf(s) !== 'done');
		const done = jobs.length - open.length;
		const failed = o?.cards.at(-1)?.state === 'failed' ? o.cards.at(-1)! : null;
		const waiting = o?.queue.filter((q) => q.from === 'you') ?? [];
		return html`
			<div class="all">
				${repeat(cards, (c) => c.id, (c) => cardView(self, c))}
				${failed ? html`<p class="bad" role="alert"><b>${BUTTONS[failed.kind]} "${failed.job}" failed.</b> ${failed.result ?? ''}</p>` : ''}
				${open.length ? html`<ul class="jobs" aria-label="Jobs">${repeat(open, (s) => s.id, (s) => jobRow(self, s))}</ul>` : ''}
				${done ? html`<p class="note">${done} ${done === 1 ? 'job' : 'jobs'} done.</p>` : ''}
				${!jobs.length && !cards.length ? html`<p class="note">No jobs yet. Tell it what you want done: it writes a brief, and nothing starts until you press Start.</p>` : ''}
				${waiting.map((q) => html`<p class="note">Sent when its turn ends: ${q.text}</p>`)}
			</div>
		`;
	},
	styles: () => css`
		:host { display: block; flex: none; max-height: 55%; overflow-y: auto; border-bottom: 1px solid var(--ml-color-border); }
		.all { display: flex; flex-direction: column; gap: 8px; padding: 10px 16px; }
		${shared}
		.card { display: flex; flex-direction: column; gap: 8px; padding: 10px 12px; border: 1px solid var(--ms-you); border-radius: 8px; background: var(--ml-color-primary-subtle); }
		.card header { display: flex; flex-wrap: wrap; gap: 8px; }
		.card header b { color: var(--ml-color-text-link); }
		.card p { margin: 0; overflow-wrap: anywhere; }
		.does, .note { margin: 0; font-size: 12px; color: var(--ml-color-text-muted); }
		.acts { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
		.bad { margin: 0; font-size: 12px; color: var(--ml-color-danger); overflow-wrap: anywhere; }
		.jobs { display: flex; flex-direction: column; gap: 2px; margin: 0; padding: 0; list-style: none; }
		.job { display: flex; align-items: center; gap: 8px; min-height: 28px; font-size: 13px; }
		.job .name { all: unset; flex: none; max-width: 45%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 600; cursor: pointer; }
		.job .name:hover { text-decoration: underline; }
		.job .name:focus-visible { outline: 2px solid var(--ml-color-primary); outline-offset: 2px; }
		.what { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--ml-color-text-muted); }
		.chip { flex: none; padding: 1px 8px; border-radius: 999px; font-size: 11px; font-weight: 600; color: var(--ms-run-text); background: color-mix(in srgb, var(--ms-run) 14%, transparent); }
		.needs-me .chip { color: var(--ml-color-text-link); background: var(--ml-color-primary-subtle); }
		.blocked .chip { color: var(--ml-color-text); background: color-mix(in srgb, var(--ml-color-warning) 25%, transparent); }
	`,
})
export class OrchestratorComponent {
	@Service(AgentsStore) readonly agents!: AgentsStore;
	@Service(OrchestratorStore) readonly store!: OrchestratorStore;
	@Service(PipelineStore) readonly pipelines!: PipelineStore;
	sessionId = '';
}

/** A worker's brief and its last report, folded above its steps. */
@MelodicComponent({
	selector: 'ms-job',
	template: (self: JobComponent) => {
		const job = self.agents.get(self.sessionId)?.job;
		const r = job?.report;
		return html`
			<details class="fold" ?hidden=${!job}>
				<summary><b>Brief</b> from the orchestrator${r ? html` · last report: ${r.state}` : ' · no report yet'}</summary>
				${job ? briefView(job.brief) : ''}
				${r
					? html`<dl class="jb rep"><dt>Reported</dt><dd>${r.state}</dd><dt>Changed</dt><dd>${r.did || 'Not said'}</dd>${r.checks.length ? list('Ran itself', r.checks) : html`<dt>Ran itself</dt><dd>Nothing</dd>`}<dt>Untested</dt><dd>${r.untested || 'Nothing said'}</dd><dt>Needs</dt><dd>${r.needs ?? 'Nothing'}</dd></dl>`
					: ''}
			</details>
		`;
	},
	styles: () => css`
		:host { display: block; flex: none; max-height: 40%; overflow-y: auto; }
		${shared}
		.fold { padding: 8px 16px; border-bottom: 1px solid var(--ml-color-border); font-size: 12px; }
		summary { cursor: pointer; color: var(--ml-color-text-muted); }
		summary b { color: var(--ml-color-text); }
		.jb { margin-top: 8px; }
		.rep { padding-top: 8px; border-top: 1px solid var(--ml-color-border); }
	`,
})
export class JobComponent {
	@Service(AgentsStore) readonly agents!: AgentsStore;
	sessionId = '';
}
