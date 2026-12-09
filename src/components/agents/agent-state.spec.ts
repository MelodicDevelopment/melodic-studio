import { beforeEach, describe, expect, test } from 'vitest';
// No store is read here: the pills are templates over a session or a conversation handed to them.
import { render } from '@melodicdev/core/template';
import { convAgentState, convChip, stateChip, stepTrack, timesLine, trackWords } from './agent-state';
import { newPipeline, withStep, type Pipeline } from '../../shared/pipeline';
import type { AgentSession } from '../../services/agents.store';
import type { Conversation, ConvState } from '../../services/workspace.store';

beforeEach(() => {
	document.body.replaceChildren();
});

function session(over: Partial<AgentSession> = {}): AgentSession {
	return { id: 's1', repoId: '/repo', title: 'Task', cwd: '/repo', branch: 'main', isolated: false, mode: 'acceptEdits', sessionId: null, status: 'idle', items: [], cost: 0, updated: 0, kind: 'task', group: null, attempt: 1, base: null, tools: null, unread: false, review: false, stopped: false, investigation: null, check: null, brief: null, name: null, ...over };
}

function conversation(state: ConvState): Conversation {
	return { id: 'c1', kind: 'claude', repoId: '/repo', cwd: '/repo', branch: null, title: 'Conversation', titled: true, sessionId: 'x', state, waitingFor: null, lastSaid: '', subagents: [], created: 0, updated: 0, unread: false };
}

/** The pill on the page: what it says, and whether it moves (the three bars of something working). */
function pill(template: ReturnType<typeof stateChip>): { says: string; moving: boolean } {
	const box = document.createElement('div');
	document.body.append(box);
	render(template, box);
	return { says: (box.textContent ?? '').trim(), moving: !!box.querySelector('[aria-hidden="true"]') };
}

const INVESTIGATION = { summary: 'Crash', description: '', targetId: null, targetName: null, port: null, step: 1, details: {}, thinking: '', approval: null, runs: 0, started: 0, ended: null, report: null, leftover: [], cleanups: 0, checking: false, tab: null };

describe('a session’s pill', () => {
	test('says how it stands', () => {
		expect(pill(stateChip(session({ status: 'running' })))).toEqual({ says: 'Working', moving: true });
		expect(pill(stateChip(session({ status: 'failed' })))).toEqual({ says: 'Failed', moving: false });
		expect(pill(stateChip(session({ stopped: true })))).toEqual({ says: 'Stopped', moving: false });
		expect(pill(stateChip(session({ review: true })))).toEqual({ says: 'Needs review', moving: false });
		expect(pill(stateChip(session()))).toEqual({ says: 'Finished', moving: false });
	});

	test('a question waiting in its brief is "Needs you", since there is nothing to review', () => {
		expect(pill(stateChip(session({ brief: { title: 't', did: 'd', needs: 'Which one?', choices: [] } }))).says).toBe('Needs you');
	});

	test('a failure outranks work to review, and a running turn outranks both', () => {
		expect(pill(stateChip(session({ status: 'failed', review: true }))).says).toBe('Failed');
		expect(pill(stateChip(session({ status: 'running', review: true }))).says).toBe('Working');
	});

	test('a pipeline is working between Claude’s turns, and waits only when it says so', () => {
		const steps = Object.fromEntries(['plan', 'code', 'review', 'test', 'fix', 'ship'].map((s) => [s, { state: 'next', summary: '', lines: [], cost: 0 }]));
		const pipeline = { kind: 'bug', step: 'test', waiting: false, note: null, fixes: 0, allowedFixes: 3, models: {}, steps, plan: null, findings: [], tests: null, pushed: null } as unknown as NonNullable<AgentSession['pipeline']>;
		expect(pill(stateChip(session({ pipeline })))).toEqual({ says: 'Working', moving: true });
		expect(pill(stateChip(session({ pipeline: { ...pipeline, step: 'ship', waiting: true, note: 'Ready' } }))).says).toBe('Needs you');
		expect(pill(stateChip(session({ pipeline: { ...pipeline, step: 'done' } }))).says).toBe('Finished');
	});

	test('an investigation has its own words: it waits for an OK and ends in a cause', () => {
		const asking = { key: 's1', request: 'r', tool: 'run_target' as const, target: null, group: null, project: null, command: null, port: null, method: null, path: null, body: null, touches: null };
		const report = { found: true, summary: 'Null discount', path: [], evidence: [], test: null, run: null, causeSeq: null, crashSeq: null, notes: {} } as unknown as NonNullable<NonNullable<AgentSession['investigation']>['report']>;
		const base = session({ kind: 'investigate', investigation: INVESTIGATION });
		expect(pill(stateChip({ ...base, status: 'running' })).says).toBe('Investigating');
		expect(pill(stateChip({ ...base, status: 'running', investigation: { ...INVESTIGATION, checking: true } })).says).toBe('Checking the fix');
		// Its turn is still going, but it is the user it waits on.
		expect(pill(stateChip({ ...base, status: 'running', investigation: { ...INVESTIGATION, approval: asking } }))).toEqual({ says: 'Waiting for you', moving: false });
		expect(pill(stateChip({ ...base, investigation: { ...INVESTIGATION, report } })).says).toBe('Cause found · fix ready');
		expect(pill(stateChip({ ...base, investigation: { ...INVESTIGATION, report, leftover: ['src/a.ts'] } })).says).toBe('Cause found');
		expect(pill(stateChip({ ...base, investigation: { ...INVESTIGATION, report: { ...report, found: false } } })).says).toBe('No cause found');
	});
});

describe('a session’s times', () => {
	const NOW = new Date(2026, 10, 30, 15, 0).getTime();
	const at = (day: number, hour: number, minute: number): number => new Date(2026, 10, day, hour, minute).getTime();

	test('today’s are clock times on one line, and whole dates in the tooltip, a line each', () => {
		const t = timesLine(session({ started: at(30, 14, 14), ended: at(30, 14, 31) }), NOW);
		expect(t.line).toMatch(/^Started \D*(2|14)\D14\D* · Finished \D*(2|14)\D31\D*$/);
		expect(t.full.split('\n')).toHaveLength(2);
		expect(t.full).toMatch(/^Started .*2026.*\nFinished .*2026/);
	});

	test('one from another day says the day', () => {
		const t = timesLine(session({ started: at(20, 9, 5), ended: at(30, 14, 31) }), NOW);
		expect(t.line.split(' · ')[0]).toMatch(/20/);
		expect(t.line.split(' · ')[1]).not.toMatch(/30/);
	});

	test('while it works there is only the start; how it stopped is said in its word', () => {
		expect(timesLine(session({ status: 'running', started: at(30, 14, 14), ended: null }), NOW).line).toMatch(/^Started [^·]*$/);
		expect(timesLine(session({ stopped: true, started: at(30, 14, 14), ended: at(30, 14, 20) }), NOW).line).toMatch(/ · Stopped /);
		expect(timesLine(session({ status: 'failed', started: at(30, 14, 14), ended: at(30, 14, 20) }), NOW).line).toMatch(/ · Failed /);
	});

	test('a session saved before the times were kept has nothing to say', () => {
		expect(timesLine(session(), NOW)).toEqual({ line: '', full: '' });
	});
});

describe('a conversation’s pill', () => {
	test('says its own state, in the agents’ colours', () => {
		const seen = (['starting', 'working', 'waiting', 'idle', 'ended', 'saved'] as ConvState[]).map((state) => [state, convAgentState(conversation(state)), pill(convChip(conversation(state)))]);
		expect(seen).toEqual([
			['starting', 'working', { says: 'Starting', moving: true }],
			['working', 'working', { says: 'Working', moving: true }],
			['waiting', 'review', { says: 'Needs you', moving: false }],
			['idle', 'finished', { says: 'Ready', moving: false }],
			['ended', 'stopped', { says: 'Ended', moving: false }],
			['saved', 'stopped', { says: 'Saved', moving: false }],
		]);
	});
});

/** The track on the page: each mark's state in step order, the step it names, what it says it is doing, and what a screen reader is told. */
function track(template: ReturnType<typeof stepTrack>): { marks: string[]; at: string; doing: string | null; label: string; tip: string } | null {
	// Nothing to draw is the empty string, which a template takes as it is and `render` does not.
	if (typeof template === 'string') {
		return null;
	}
	const box = document.createElement('div');
	document.body.append(box);
	render(template, box);
	const el = box.querySelector('.track');
	return el
		? {
				marks: [...el.querySelectorAll('.st')].map((m) => m.className.replace('st st-', '')),
				at: el.querySelector('.at')!.textContent!.trim(),
				doing: el.querySelector('.doing')?.textContent?.trim() ?? null,
				label: el.getAttribute('aria-label') ?? '',
				tip: el.getAttribute('title') ?? '',
			}
		: null;
}

/** A bug's pipeline in its review: planned and coded, the rest to come. */
function reviewing(): Pipeline {
	let p: Pipeline = { ...newPipeline('bug'), step: 'review' };
	p = withStep(p, 'plan', { state: 'done' });
	p = withStep(p, 'code', { state: 'done' });
	return withStep(p, 'review', { state: 'run' });
}

describe('a task’s step track', () => {
	test('has a mark per step in its state, the step it is at and what it is doing there', () => {
		const t = track(stepTrack(session({ pipeline: reviewing() })))!;
		expect(t.marks).toEqual(['done', 'done', 'run', 'next', 'next', 'next']);
		expect(t.at).toBe('Review');
		expect(t.doing).toBe('Reviewing the change');
		expect(t.label).toBe('Pipeline at Review: Reviewing the change');
		expect(t.tip.split('\n')).toEqual(['Plan: done', 'Code: done', 'Review: going', 'Test: to come', 'Fix: to come', 'Ship: to come']);
	});

	test('says what it waits on you for, and marks the step yours', () => {
		const p = withStep({ ...newPipeline('bug'), waiting: true, note: 'Approve the plan to start coding.', reason: 'approve' }, 'plan', { state: 'you' });
		const s = session({ pipeline: p });
		expect(track(stepTrack(s))).toMatchObject({ marks: ['you', 'next', 'next', 'next', 'next', 'next'], at: 'Plan', doing: 'Approve the plan to start coding.' });
		expect(trackWords(s)).toBe('Plan: Approve the plan to start coding.');
	});

	test('a quick fix shows the steps it skips', () => {
		const t = track(stepTrack(session({ status: 'running', pipeline: withStep(newPipeline('quick'), 'code', { state: 'run' }) })))!;
		expect(t.marks).toEqual(['skip', 'run', 'skip', 'next', 'next', 'next']);
		expect(t.doing).toBe('Writing the code');
	});

	test('short is the marks and the step alone', () => {
		expect(track(stepTrack(session({ pipeline: reviewing() }), true))).toMatchObject({ at: 'Review', doing: null });
	});

	test('is nothing for a session with no pipeline, and once the task has shipped', () => {
		expect(track(stepTrack(session()))).toBeNull();
		expect(track(stepTrack(session({ pipeline: { ...reviewing(), step: 'done' } })))).toBeNull();
		expect(trackWords(session())).toBe('');
	});
});
