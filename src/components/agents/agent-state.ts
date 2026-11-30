import { html } from '@melodicdev/core/template';
import { stateLabel, stateOf, timesOf, type AgentSession, type AgentState } from '../../services/agents.store';
import { clockTime } from '../../shared/format';
import type { Conversation } from '../../services/workspace.store';
import { CONV_STATE_LABELS } from '../workspace/conversation-state';

/** How a session stands, as a small labelled pill: Working, Finished, Failed, Needs review, Stopped (an investigation has its own words). */
export function stateChip(s: AgentSession) {
	const state = stateOf(s);
	return html`<span class="chip ${state}">${state === 'working' ? html`<span class="eq" aria-hidden="true"><b></b><b></b><b></b></span>` : html`<i></i>`}${stateLabel(s)}</span>`;
}

/**
 * When a session started and when it stopped working: one line for the session's header
 * ("Started 2:14 PM · Finished 2:31 PM") and the same with full dates, a line each, for a tooltip.
 * Both empty for a session saved before the times were kept.
 */
export function timesLine(s: AgentSession, now = Date.now()): { line: string; full: string } {
	const t = timesOf(s);
	const parts: { label: string; at: number }[] = [];
	if (t.started) {
		parts.push({ label: 'Started', at: t.started });
	}
	if (t.ended) {
		parts.push({ label: t.ended.label, at: t.ended.at });
	}
	const whole = (at: number): string => new Date(at).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
	return { line: parts.map((p) => `${p.label} ${clockTime(p.at, now)}`).join(' · '), full: parts.map((p) => `${p.label} ${whole(p.at)}`).join('\n') };
}

/** A Claude conversation's state in the agents' colours: working, needs you (review), ready (finished), saved or ended (stopped). */
export function convAgentState(c: Conversation): AgentState {
	switch (c.state) {
		case 'working':
		case 'starting':
			return 'working';
		case 'waiting':
			return 'review';
		case 'idle':
			return 'finished';
		default:
			return 'stopped';
	}
}

/** The same pill as stateChip, for a Claude conversation of the workspace, with its own labels. */
export function convChip(c: Conversation) {
	const state = convAgentState(c);
	return html`<span class="chip ${state}">${state === 'working' ? html`<span class="eq" aria-hidden="true"><b></b><b></b><b></b></span>` : html`<i></i>`}${CONV_STATE_LABELS[c.state]}</span>`;
}

/** Plain text, to interpolate into a component's css template (as `listStyles` is). */
export const stateStyles = `
	.chip {
		flex: none;
		display: inline-flex;
		align-items: center;
		gap: 5px;
		padding: 1px 8px 1px 7px;
		border: 1px solid currentColor;
		border-radius: 999px;
		font-size: 11px;
		font-weight: 600;
		line-height: 17px;
		white-space: nowrap;
		color: var(--ml-color-text-muted);
	}
	.chip i {
		width: 6px;
		height: 6px;
		border-radius: 50%;
		background: currentColor;
	}
	/* Working: azure, with the three equalizer bars of the Melodic mark instead of a spinner. */
	.chip.working {
		color: var(--ms-run-text);
		background: color-mix(in srgb, var(--ms-run) 14%, transparent);
		border-color: transparent;
	}
	.eq {
		display: inline-flex;
		align-items: flex-end;
		gap: 1.5px;
		height: 9px;
	}
	.eq b {
		width: 2px;
		height: 100%;
		border-radius: 1px;
		background: currentColor;
		transform-origin: bottom;
		animation: ms-eq 1s ease-in-out infinite;
	}
	.eq b:nth-child(2) {
		animation-delay: 0.2s;
	}
	.eq b:nth-child(3) {
		animation-delay: 0.4s;
	}
	@keyframes ms-eq {
		0%,
		100% {
			transform: scaleY(0.4);
		}
		50% {
			transform: scaleY(1);
		}
	}
	@media (prefers-reduced-motion: reduce) {
		.eq b {
			animation: none;
		}
	}
	.chip.finished {
		color: var(--ms-add);
	}
	.chip.failed {
		color: var(--ms-del);
		background: var(--ms-diff-del-bg);
	}
	/* Needs review is waiting on the user: magenta. */
	.chip.review {
		color: var(--ml-color-text-link);
		background: var(--ml-color-primary-subtle);
		border-color: transparent;
	}
`;
