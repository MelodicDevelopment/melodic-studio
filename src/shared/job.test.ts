import { test } from 'node:test';
import assert from 'node:assert/strict';
import { briefText, jobState, jobsText, orchestratorMessage, readBrief, type JobFacts, type JobStanding } from './job.ts';
import { parseBrief } from './brief.ts';

const standing = (x: Partial<JobStanding>): JobStanding => ({ working: false, begun: true, open: false, pipeline: { step: 'code', waiting: true, reason: 'halted' }, report: null, ...x });

test('a report is read from the closing block, and an ordinary brief has none', () => {
	const { brief, rest } = parseBrief('Built it.\n\n```brief\ntitle: Queue wraps\njob: Queue wraps\nstate: Needs me\ndid: next() wraps.\ncheck: tsc: passed\ncheck: none\nuntested: shuffle\nneeds: Which way?\nchoice: This way\n```');
	assert.equal(rest, 'Built it.');
	assert.deepEqual(brief?.report, { job: 'Queue wraps', state: 'needs-me', checks: ['tsc: passed'], untested: 'shuffle' });
	assert.deepEqual([brief?.did, brief?.needs, brief?.choices], ['next() wraps.', 'Which way?', ['This way']]);
	assert.equal(parseBrief('```brief\ntitle: a\ndid: b\nneeds: nothing\n```').brief?.report, undefined);
	assert.equal(parseBrief('```brief\nstate: finished\ndid: b\n```').brief?.report, undefined, 'a state that is not one is no report');
});

test('done is never a guess', () => {
	assert.equal(jobState(standing({ report: { state: 'done' }, pipeline: { step: 'ship', waiting: true, reason: 'ship' } })), 'needs-me');
	assert.equal(jobState(standing({ report: { state: 'done' } })), 'needs-me');
	assert.equal(jobState(standing({ report: null })), 'needs-me', 'no report waits on the user');
	assert.equal(jobState(standing({ pipeline: { step: 'done', waiting: false } })), 'done');
	assert.equal(jobState(standing({ report: { state: 'blocked' } })), 'blocked');
	assert.equal(jobState(standing({ report: { state: 'blocked' }, pipeline: { step: 'plan', waiting: true, reason: 'approve' } })), 'needs-me');
	assert.equal(jobState(standing({ working: true, begun: false })), 'starting');
	assert.equal(jobState(standing({ working: true, report: { state: 'blocked' } })), 'working', 'an old report does not outlive the next turn');
});

test('a brief is refused until it says what done means and how it is checked', () => {
	const good = { name: ' Queue  wraps ', kind: 'bug', problem: 'It stops.', acceptance: ['It wraps', 3, ' '], verification: ['A test'] };
	assert.deepEqual(readBrief(good), { name: 'Queue wraps', kind: 'bug', problem: 'It stops.', acceptance: ['It wraps'], decisions: [], where: [], verification: ['A test'] });
	for (const bad of [{ name: '' }, { kind: 'open' }, { acceptance: [] }, { verification: undefined }, { problem: 4 }]) {
		assert.equal(typeof readBrief({ ...good, ...bad }), 'string');
	}
	const text = briefText(readBrief(good) as Exclude<ReturnType<typeof readBrief>, string>);
	for (const part of ['# Job: Queue wraps', '## Acceptance criteria\n- It wraps', '## Decisions already made\nNone.', '## Verification expected\n- A test']) {
		assert.ok(text.includes(part), part);
	}
});

test('the orchestrator is given the state each time, and rules only when they are new', () => {
	const job: JobFacts = { name: 'A\n- B | done | x', state: 'blocked', waiting: 'a key', step: 'Code', branch: 'agent/a', report: null, tests: '', review: '', pushed: 'nothing pushed' };
	const state = jobsText([job], []);
	assert.equal(state.split('\n').filter((l) => l.startsWith('- ')).length, 1, 'a name cannot add a line of its own');
	const first = orchestratorMessage({ rules: 'Be short.', state, said: ['Fix it'], events: [] });
	assert.ok(first.includes('<rules>\nBe short.') && first.endsWith('The person says:\nFix it'));
	const told = orchestratorMessage({ rules: null, state, said: [], events: ['"A" is now blocked.'] });
	assert.ok(!told.includes('<rules>') && told.includes('- "A" is now blocked.') && told.includes('said nothing new'));
});
