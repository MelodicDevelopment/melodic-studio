import { STANCE_LABELS, bucketOf, stanceOf, type Stance } from '../../shared/attention';
import type { MapNode, Tone } from '../../shared/agent-map';
import { statusOf, type Pipeline, type StepName } from '../../shared/pipeline';
import { jobStateOf, nameOf, stateLabel, stateOf, summary, type AgentSession } from '../../services/agents.store';
import type { Conversation } from '../../services/workspace.store';
import { convAgentState } from './agent-state';
import { CONV_STATE_LABELS } from '../workspace/conversation-state';

/** The middle of the map. */
export const ME = 'me';
/** Finished ones still shown, faded: the latest of today. The List has them all. */
const DONE_SHOWN = 4;

/** Who a session waits on: a job says it itself, anything else as the lists have it. */
export function sessionStance(s: AgentSession): Stance {
	if (s.job) {
		const state = jobStateOf(s);
		return state === 'starting' ? 'working' : state;
	}
	return stanceOf(bucketOf(stateOf(s), s.unread));
}

export type Role = 'coder' | 'reviewer' | 'tester';
const ROLES: { role: Role; name: string; steps: StepName[] }[] = [
	{ role: 'coder', name: 'Coder', steps: ['plan', 'code', 'fix'] },
	{ role: 'reviewer', name: 'Reviewer', steps: ['review'] },
	{ role: 'tester', name: 'Tester', steps: ['test'] },
];

/** One of a task's agents: at work, waiting as its task does, done with its part, or not reached. */
function agentNode(s: AgentSession, p: Pipeline, stance: Stance, { role, name, steps }: (typeof ROLES)[number]): MapNode | null {
	const records = steps.map((x) => p.steps[x]).filter((r) => r.state !== 'skip');
	if (!records.length) {
		return null;
	}
	const now = p.step !== 'done' && steps.includes(p.step);
	const ran = records.some((r) => r.state === 'done' || r.state === 'warn');
	const tone: Tone = now ? stance : ran ? 'done' : 'idle';
	let status = ran ? 'Done' : 'Not yet';
	if (now) {
		status = p.waiting ? STANCE_LABELS[stance] : statusOf(p, s.status === 'running');
	} else if (ran && role === 'reviewer') {
		status = p.findings.length ? `${p.findings.length} ${p.findings.length === 1 ? 'finding' : 'findings'}` : 'Found nothing';
	} else if (ran && role === 'tester') {
		status = p.tests?.summary ?? 'Done';
	}
	return { id: `${s.id}/${role}`, kind: 'agent', parent: s.id, name, status, tone };
}

function sessionNodes(s: AgentSession, parent: string): MapNode[] {
	const stance = sessionStance(s);
	const sum = summary(s);
	const status = stance === 'done' ? 'Done' : (sum.needs ?? sum.now ?? stateLabel(s));
	const node: MapNode = { id: s.id, kind: 'job', parent, name: nameOf(s), status, tone: stance };
	const p = s.pipeline;
	// What is finished is one faded node: its agents have nothing left to say.
	return [node, ...(p && stance !== 'done' ? ROLES.map((r) => agentNode(s, p, stance, r)).filter((n) => n !== null) : [])];
}

/** What the map shows, read from the same sessions and conversations as the List and the Board. Names and lines are Claude's words. */
export function mapNodes(input: { sessions: AgentSession[]; conversations: Conversation[]; repos: { id: string; name: string }[]; repoId: string | null; today: number }): MapNode[] {
	const { sessions, conversations, repoId, today } = input;
	const out: MapNode[] = [];
	let needs = 0;
	for (const repo of input.repos.filter((r) => !repoId || r.id === repoId)) {
		const mine = sessions.filter((s) => s.repoId === repo.id);
		const chief = mine.find((s) => s.kind === 'orchestrate') ?? null;
		const talks = conversations.filter((c) => c.kind === 'claude' && c.repoId === repo.id).map((c) => ({ c, stance: stanceOf(bucketOf(convAgentState(c), c.unread)) }));
		const work = mine.filter((s) => s !== chief);
		const late = [...work.filter((s) => sessionStance(s) === 'done'), ...talks.filter((t) => t.stance === 'done').map((t) => t.c)]
			.filter((x) => x.updated >= today)
			.sort((a, b) => b.updated - a.updated)
			.slice(0, DONE_SHOWN);
		const shown = work.filter((s) => sessionStance(s) !== 'done' || late.includes(s));
		const chats = talks.filter((t) => t.stance !== 'done' || late.includes(t.c));
		if (!repoId && !shown.length && !chats.length && !chief) {
			continue;
		}
		const chiefStance = chief ? sessionStance(chief) : 'done';
		const chiefTone: Tone = chiefStance === 'done' ? 'idle' : chiefStance;
		const said = chief ? summary(chief) : null;
		const chiefSays = chief ? (said!.needs ?? said!.now ?? 'Tracks the jobs') : 'Start one';
		const hub = repoId ? 'orchestrator' : `repo/${repo.id}`;
		out.push(repoId ? { id: hub, kind: 'orchestrator', parent: ME, name: 'Orchestrator', status: chiefSays, tone: chiefTone } : { id: hub, kind: 'project', parent: ME, name: repo.name, status: chief ? chiefSays : 'No orchestrator', tone: chiefTone });
		needs += chiefStance === 'needs-me' ? 1 : 0;
		// Oldest first, so a new one comes last and nothing that was there changes places.
		for (const s of [...shown].sort((a, b) => (a.started ?? 0) - (b.started ?? 0))) {
			out.push(...sessionNodes(s, repoId && !s.job ? ME : hub));
			needs += ['needs-me', 'blocked'].includes(sessionStance(s)) ? 1 : 0;
		}
		for (const { c, stance } of chats) {
			out.push({ id: c.id, kind: 'job', parent: repoId ? ME : hub, name: c.title, status: (stance === 'needs-me' && c.waitingFor) || CONV_STATE_LABELS[c.state], tone: stance });
			needs += stance === 'needs-me' ? 1 : 0;
		}
	}
	return [{ id: ME, kind: 'me', parent: null, name: 'You', status: needs ? `${needs} ${needs === 1 ? 'needs' : 'need'} you` : 'Nothing needs you', tone: needs ? 'needs-me' : 'idle', badge: needs }, ...out];
}
