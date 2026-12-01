import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MAX_LESSONS, PASSES, RETIRE_AFTER, catchRate, emptyMemory, gather, heldOf, judge, lessonsFor, looksLikeFeedback, missWords, readMemory, recorded, type Lesson, type Miss, type ReviewMemory, type Verdict } from './review.ts';
import type { Finding } from '../services/ai-prompts.ts';

const finding = (over: Partial<Finding> = {}): Finding => ({ file: 'src/a.ts', line: 10, severity: 'bug', title: 'The timer is never cancelled', detail: 'Changing the date leaves the pending redirect running.', ...over });
const verdict = (n: number, word: Verdict['verdict'], over: Partial<Verdict> = {}): Verdict => ({ n, verdict: word, as: null, severity: null, why: '', ...over });
const lesson = (over: Partial<Lesson> = {}): Lesson => ({ id: 'l1', text: 'Check every path that changes pending state.', pass: 'state', repoId: 'r1', repo: 'enroll', miss: null, added: 1, proven: true, runs: 0, hits: 0, retired: false, ...over });
const miss = (over: Partial<Miss> = {}): Miss => ({ id: 'm1', at: 1, repoId: 'r1', repo: 'enroll', text: 'The timer still fires.', branch: 'issue/1', base: 'a'.repeat(40), head: 'b'.repeat(40), state: 'new', lesson: null, note: '', tested: null, cost: 0, ...over });

// ---- one list out of several readers ------------------------------------------------------------

test('a review has three readers, each with a part of its own', () => {
	assert.deepEqual(PASSES.map((p) => p.id), ['diff', 'state', 'reach']);
});

test('every candidate says which reader raised it', () => {
	const out = gather([
		{ pass: 'diff', findings: [finding()] },
		{ pass: 'reach', findings: [finding({ file: 'src/b.ts', title: 'A caller passes the old shape' })] },
	]);
	assert.deepEqual(out.map((f) => f.by), [['diff'], ['reach']]);
});

test('two readers naming the same line in much the same words mean one finding, at the worse severity', () => {
	const out = gather([
		{ pass: 'diff', findings: [finding({ severity: 'risk' })] },
		{ pass: 'state', findings: [finding({ title: 'Pending redirect timer not cancelled when the date changes', detail: 'The timer keeps running after changing the date.' })] },
	]);
	assert.equal(out.length, 1);
	assert.deepEqual(out[0].by, ['diff', 'state']);
	assert.equal(out[0].severity, 'bug');
});

test('the same line with different problems, or the same words on another line, stay apart for the check to judge', () => {
	const out = gather([
		{ pass: 'diff', findings: [finding()] },
		{ pass: 'reach', findings: [finding({ title: 'Null access on an empty list', detail: 'rows[0] is read without a length check.' }), finding({ line: 40 })] },
	]);
	assert.equal(out.length, 3);
});

// ---- the check ---------------------------------------------------------------------------------

test('what the check calls wrong goes, with its reason kept', () => {
	const { findings, dropped } = judge([finding(), finding({ file: 'src/b.ts' })], [verdict(1, 'wrong', { why: 'onChoice() cancels it.' }), verdict(2, 'real')]);
	assert.deepEqual(findings.map((f) => f.file), ['src/b.ts']);
	assert.equal(findings[0].checked, true);
	assert.match(dropped[0].detail, /Thrown out: onChoice\(\) cancels it\./);
});

test('what it could not settle stays, as a risk at most, and marked as not confirmed', () => {
	const { findings } = judge([finding(), finding({ severity: 'nit', file: 'src/b.ts' })], [verdict(1, 'unsure'), verdict(2, 'unsure')]);
	assert.deepEqual(findings.map((f) => [f.severity, f.checked]), [['risk', false], ['nit', false]]);
});

test('a repeat is folded into the finding it repeats, which then names both readers', () => {
	const a = { ...finding(), by: ['state' as const] };
	const b = { ...finding({ line: 12, title: 'Date picker bypasses onChoice' }), by: ['reach' as const] };
	const { findings, dropped } = judge([a, b], [verdict(1, 'real'), verdict(2, 'same', { as: 1 })]);
	assert.equal(findings.length, 1);
	assert.deepEqual(findings[0].by, ['state', 'reach']);
	assert.equal(dropped.length, 0);
});

test('a repeat of something thrown out goes with it', () => {
	const { findings, dropped } = judge([finding(), finding({ line: 12 })], [verdict(1, 'wrong'), verdict(2, 'same', { as: 1 })]);
	assert.equal(findings.length, 0);
	assert.equal(dropped.length, 2);
});

test('the check may correct a severity; a finding it says nothing about stays as raised', () => {
	const { findings } = judge([finding({ severity: 'risk' }), finding({ file: 'src/b.ts', severity: 'nit' })], [verdict(1, 'real', { severity: 'bug' })]);
	assert.deepEqual(findings.map((f) => [f.file, f.severity, f.checked]), [['src/a.ts', 'bug', true], ['src/b.ts', 'nit', undefined]]);
});

test('verdicts about findings that do not exist, or that repeat themselves or each other in a circle, change nothing', () => {
	const { findings } = judge([finding(), finding({ line: 12 })], [verdict(7, 'wrong'), verdict(1, 'same', { as: 2 }), verdict(2, 'same', { as: 1 }), verdict(0, 'wrong')]);
	assert.ok(findings.length >= 1, 'something is kept rather than both vanishing');
	const alone = judge([finding()], [verdict(1, 'same', { as: 1 })]);
	assert.equal(alone.findings.length, 1);
});

test('findings come out most serious first', () => {
	const { findings } = judge([finding({ severity: 'nit' }), finding({ severity: 'risk', file: 'src/z.ts' }), finding({ severity: 'bug', file: 'src/m.ts' })], []);
	assert.deepEqual(findings.map((f) => f.severity), ['bug', 'risk', 'nit']);
});

// ---- the memory --------------------------------------------------------------------------------

test('a memory that was never saved, or cannot be read, is an empty one', () => {
	for (const saved of [null, undefined, '', 'not json', '[]', '42']) {
		assert.deepEqual(readMemory(saved), emptyMemory());
	}
});

test('what was saved is read back, and anything unusable in it is left out without losing the rest', () => {
	const saved: ReviewMemory = { ...emptyMemory(), lessons: [lesson()], misses: [miss({ state: 'caught', lesson: 'l1', tested: 5, cost: 1.2 })], reviews: 4, dropped: 2 };
	saved.passes.state = { runs: 4, failed: 1, raised: 6, kept: 3 };
	const text = JSON.stringify({ ...saved, lessons: [...saved.lessons, { id: 'x' }, null, { text: 'no id' }], misses: [...saved.misses, { id: 'y' }] });
	assert.deepEqual(readMemory(text), saved);
});

test('a miss that was being learned from when the app closed starts over', () => {
	const read = readMemory(JSON.stringify({ ...emptyMemory(), misses: [miss({ state: 'learning' })] }));
	assert.equal(read.misses[0].state, 'new');
});

test('a reader is handed its own checks and the ones for every reader, never a retired one', () => {
	const memory = { ...emptyMemory(), lessons: [lesson({ id: 'a', pass: 'state' }), lesson({ id: 'b', pass: 'reach' }), lesson({ id: 'c', pass: 'all' }), lesson({ id: 'd', pass: 'state', retired: true })] };
	assert.deepEqual(lessonsFor(memory, 'r1', 'state').map((l) => l.id).sort(), ['a', 'c']);
	assert.deepEqual(lessonsFor(memory, 'r1', 'diff').map((l) => l.id), ['c']);
});

test('checks learned in this repository go first, then proven ones, then the ones that have found most', () => {
	const memory = {
		...emptyMemory(),
		lessons: [
			lesson({ id: 'elsewhere-hits', repoId: 'r2', proven: true, hits: 9 }),
			lesson({ id: 'here-unproven', repoId: 'r1', proven: false }),
			lesson({ id: 'here-proven', repoId: 'r1', proven: true }),
			lesson({ id: 'elsewhere', repoId: 'r2', proven: null }),
		],
	};
	assert.deepEqual(lessonsFor(memory, 'r1', 'state').map((l) => l.id), ['here-proven', 'here-unproven', 'elsewhere-hits', 'elsewhere']);
});

test('no reader is handed more checks than it can keep in mind', () => {
	const memory = { ...emptyMemory(), lessons: Array.from({ length: MAX_LESSONS + 5 }, (_, i) => lesson({ id: `l${i}`, added: i })) };
	assert.equal(lessonsFor(memory, 'r1', 'state').length, MAX_LESSONS);
});

test('a review is counted: how each reader did, which checks were used and which found something', () => {
	const memory = { ...emptyMemory(), lessons: [lesson({ id: 'a' }), lesson({ id: 'b' }), lesson({ id: 'unused' })] };
	const after = recorded(memory, { passes: [{ id: 'diff', ok: true, raised: 2, kept: 1 }, { id: 'state', ok: false, raised: 0, kept: 0 }, { id: 'reach', ok: true, raised: 1, kept: 1 }], lessons: ['a', 'b'], hits: ['a'], dropped: 1 });
	assert.deepEqual(after.passes.diff, { runs: 1, failed: 0, raised: 2, kept: 1 });
	assert.deepEqual(after.passes.state, { runs: 1, failed: 1, raised: 0, kept: 0 });
	assert.deepEqual(after.lessons.map((l) => [l.id, l.runs, l.hits]), [['a', 1, 1], ['b', 1, 0], ['unused', 0, 0]]);
	assert.equal(after.reviews, 1);
	assert.equal(after.dropped, 1);
	assert.equal(memory.reviews, 0, 'the memory handed in is not changed');
});

test('a check that never found anything and was never proven retires; a proven one, or one that found something, stays', () => {
	let memory: ReviewMemory = { ...emptyMemory(), lessons: [lesson({ id: 'unproven', proven: false }), lesson({ id: 'proven', proven: true }), lesson({ id: 'useful', proven: null })] };
	for (let i = 0; i < RETIRE_AFTER; i++) {
		memory = recorded(memory, { passes: [], lessons: ['unproven', 'proven', 'useful'], hits: i === 3 ? ['useful'] : [], dropped: 0 });
	}
	assert.deepEqual(memory.lessons.map((l) => [l.id, l.retired]), [['unproven', true], ['proven', false], ['useful', false]]);
	assert.deepEqual(lessonsFor(memory, 'r1', 'state').map((l) => l.id).sort(), ['proven', 'useful']);
});

test('the catch rate counts only what could be run again', () => {
	const memory = { ...emptyMemory(), misses: [miss({ state: 'caught' }), miss({ state: 'caught' }), miss({ state: 'missed' }), miss({ state: 'untested' }), miss({ state: 'new' }), miss({ state: 'disputed' })] };
	assert.deepEqual(catchRate(memory), { caught: 2, tested: 3, total: 6 });
	assert.deepEqual(catchRate(emptyMemory()), { caught: 0, tested: 0, total: 0 });
});

test('how much of what a reader raises holds is said in words, and not before it raised anything', () => {
	assert.equal(heldOf({ runs: 4, failed: 0, raised: 8, kept: 6 }), '75% held (6 of 8)');
	assert.equal(heldOf({ runs: 4, failed: 0, raised: 0, kept: 0 }), '');
});

test('a miss says how it stands', () => {
	assert.equal(missWords(miss({ state: 'caught', lesson: 'l1' })), 'Caught now, with a new check');
	assert.equal(missWords(miss({ state: 'caught' })), 'Caught now, as the review is');
	assert.equal(missWords(miss({ state: 'missed' })), 'Still missed');
	assert.equal(missWords(miss()), 'Not learned from yet');
});

// ---- a message that passes on what someone else found ---------------------------------------------

test('a reviewer\'s comment passed on to an agent reads like feedback', () => {
	assert.ok(looksLikeFeedback('Some feedback from a coworker on the PR\n\n[PR 31068] [LOW] After a successful save with all rows answered, save() starts _goHomeSoon() and schedules navigation to /home.'));
	assert.ok(looksLikeFeedback('The reviewer commented that the date picker still calls the store directly and the redirect is never cancelled.'));
	assert.ok(looksLikeFeedback('QA found a bug in this: after saving twice the second toast never goes away and the list is stale.'));
});

test('an ordinary request does not, and neither does a few words', () => {
	assert.equal(looksLikeFeedback('Make the header sticky and move the save button to the right of the form on wide screens please.'), false);
	assert.equal(looksLikeFeedback('feedback on the PR'), false);
	assert.equal(looksLikeFeedback('I think give me a PR link for this work and I will review there'), false);
});
