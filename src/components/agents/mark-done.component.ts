import { MelodicComponent } from '@melodicdev/core/components';
import { Service } from '@melodicdev/core/injection';
import { html, css } from '@melodicdev/core/template';
import { DialogService } from '@melodicdev/components/dialog';
import { AgentsStore, nameOf } from '../../services/agents.store';
import { pipelines } from '../../services/pipeline.store';

type DialogId = Parameters<DialogService['close']>[0];

/**
 * Mark done for a session with a branch of its own (`AgentsStore.askDone`): it needs nothing more, and,
 * with the box ticked (remembered, ticked at first), what it left behind goes: its worktree, its branch,
 * and the copy of the branch it pushed (`PipelineStore.cleanUp`). The session stays as a record.
 */
@MelodicComponent({
	selector: 'ms-mark-done',
	template: (self: MarkDoneComponent) => {
		const asking = self.agents.doneAsking();
		const s = asking ? self.agents.get(asking.id) : null;
		const tree = asking?.tree ?? null;
		const clean = self.agents.cleanupOnDone();
		const changes = tree?.changes ?? 0;
		return html`
			<ml-dialog #mark-done style="--ml-dialog-max-width: 500px" @ml:close=${() => self.agents.doneAsking.set(null)}>
				<h3 slot="dialog-header">Mark done</h3>
				<div class="dlg">
					<p>${s ? nameOf(s) : ''} needs nothing more from you.</p>
					<ml-checkbox
						label=${`Delete its worktree and the branch ${s?.branch ?? ''}`}
						hint="The copy of the branch it pushed goes too, which closes a pull request still open from it. The session and its conversation stay."
						.checked=${clean}
						@ml:change=${(e: CustomEvent) => self.agents.setCleanupOnDone(e.detail.checked)}
					></ml-checkbox>
					${clean && changes
						? html`<p class="warn"><ml-icon icon="warning" size="sm"></ml-icon><span>Its worktree has ${changes} uncommitted ${changes === 1 ? 'change' : 'changes'}, which would be lost.</span></p>`
						: ''}
					${clean && tree && !tree.landed
						? html`<p class="warn"><ml-icon icon="warning" size="sm"></ml-icon><span>Its commits are not in the main branch as far as this app can see. Fine for a squashed pull request or work you do not want; otherwise merge it first.</span></p>`
						: ''}
				</div>
				<div slot="dialog-footer" class="foot">
					<ml-button variant="outline" @ml:click=${() => self.close()}>Cancel</ml-button>
					<ml-button variant="primary" ?loading=${self.working} @ml:click=${() => self.done()}>
						<ml-icon slot="icon-start" icon="check"></ml-icon>${clean ? 'Mark done and clean up' : 'Mark done'}
					</ml-button>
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
			gap: 14px;
		}
		.dlg p {
			margin: 0;
			line-height: 1.5;
		}
		.warn {
			display: flex;
			gap: 8px;
			padding: 9px 11px;
			border-radius: 8px;
			background: var(--ml-color-warning-subtle);
			color: var(--ml-color-text);
		}
		.warn ml-icon {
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
export class MarkDoneComponent {
	@Service(AgentsStore) readonly agents!: AgentsStore;
	@Service(DialogService) private readonly _dialogs!: DialogService;

	working = false;

	close(): void {
		this._dialogs.close('mark-done' as DialogId);
	}

	async done(): Promise<void> {
		const id = this.agents.doneAsking()?.id;
		if (!id || this.working) {
			return;
		}
		if (this.agents.cleanupOnDone()) {
			this.working = true;
			try {
				// A failed cleanup leaves the session as it was, so its worktree and branch can still be found from it.
				if (!(await pipelines().cleanUp(id, 'done'))) {
					return;
				}
			} finally {
				this.working = false;
			}
		}
		this.agents.markDone(id);
		this.close();
	}
}
