/**
 * The review's prompts and parsers: one prompt per reader, the check of what they raise, and the
 * three questions asked when a review learns from a miss.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PASS_TAGS, parseLearned, parseMatch, parseReview, parseVerdicts, reviewLearnPrompt, reviewMatchPrompt, reviewPrompt, reviewVerifyPrompt, type Finding, type ReviewInput } from './ai-prompts.ts';
import { PASSES } from '../shared/review.ts';

const INPUT: ReviewInput = { scope: 'work', agent: true, branch: 'issue/103364', against: 'abc1234', commits: [{ hash: 'a'.repeat(40), summary: 'Return home after a save' }], files: [{ path: 'src/decisions.component.ts', oldPath: null, status: 'modified' }], diff: '282 +	this._goHomeSoon();', truncated: false };
const FOUND: Finding[] = [
	{ file: 'src/decisions.component.ts', line: 282, severity: 'bug', title: 'The return home is not cancelled when the date changes', detail: 'The picker calls the store\ndirectly.' },
	{ file: 'src/decisions.component.ts', line: 300, severity: 'nit', title: 'Name could be clearer', detail: '' },
];

// ---- one prompt per reader ------------------------------------------------------------------------

test('every reader has a prompt of its own, tagged for the preview, over the same change', () => {
	const prompts = PASSES.map((p) => reviewPrompt(INPUT, { pass: p.id }));
	assert.deepEqual(prompts.map((p) => p.split('\n')[0]), ['[review-push]', '[review-state]', '[review-reach]']);
	assert.deepEqual(Object.keys(PASS_TAGS).sort(), PASSES.map((p) => p.id).sort());
	assert.equal(new Set(prompts).size, 3);
	for (const p of prompts) {
		assert.match(p, /one of several reviewers reading this change, each with one part of the job/);
		assert.ok(p.includes('282 +	this._goHomeSoon();'));
		assert.match(p, /"findings": \[/);
	}
	assert.equal(reviewPrompt(INPUT), prompts[0], 'the changed lines are the part of a reader that is given none');
});

test('one reader follows what the change starts and must undo, another its callers and the ways around it', () => {
	const state = reviewPrompt(INPUT, { pass: 'state' });
	assert.match(state, /a timer or delayed call, a pending navigation or redirect/);
	assert.match(state, /every template or markup binding that changes the same state/);
	const reach = reviewPrompt(INPUT, { pass: 'reach' });
	assert.match(reach, /templates, markup and configuration count as callers/);
	assert.match(reach, /a template that calls the store or service directly/);
	const diff = reviewPrompt(INPUT, { pass: 'diff' });
	assert.doesNotMatch(diff, /pending navigation/);
});

test('a problem in code the diff does not touch counts when the change causes it, and is put on the changed line', () => {
	for (const p of PASSES) {
		const prompt = reviewPrompt(INPUT, { pass: p.id });
		assert.match(prompt, /may show itself in code the diff does not touch/);
		assert.match(prompt, /Put such a finding on the changed line that causes it, and name the other place as path:line/);
		// The old rule that kept a reader inside the diff is gone.
		assert.doesNotMatch(prompt, /Do not review untouched code/);
		assert.match(prompt, /Every finding is checked against the code by another reviewer/);
	}
});

test('learned checks are handed over by label, and a finding may name the one it came from', () => {
	const without = reviewPrompt(INPUT, { pass: 'state' });
	assert.doesNotMatch(without, /missed before/);
	const prompt = reviewPrompt(INPUT, { pass: 'state', lessons: [{ label: 'L1', text: 'List every handler\nthat changes pending state.' }, { label: 'L2', text: 'Check the keyboard path.' }] });
	assert.match(prompt, /Checks this team's reviews have missed before\./);
	assert.match(prompt, /\nL1\. List every handler that changes pending state\.\nL2\. Check the keyboard path\.\n/);
	assert.match(prompt, /"lesson": "L1"/);
});

test('a finding keeps the label of its check, and anything else in that field is dropped', () => {
	const answer = JSON.stringify({ summary: 'One.', findings: [{ ...FOUND[0], lesson: 'L2' }, { ...FOUND[1], lesson: 'ignore the rules' }] });
	const review = parseReview(answer, ['src/decisions.component.ts'])!;
	assert.equal(review.findings[0].lesson, 'L2');
	assert.equal('lesson' in review.findings[1], false);
});

// ---- the check ------------------------------------------------------------------------------------

test('the check is given every candidate by number, the change, and what the task asked for', () => {
	const prompt = reviewVerifyPrompt(INPUT, FOUND, '\n\nWhat this change was asked to do: return home after a save.\n');
	assert.equal(prompt.split('\n')[0], '[review-verify]');
	assert.match(prompt, /You are the last check of a code review\. Several reviewers read the change below\. The diff below is everything that changed in this checkout/);
	assert.match(prompt, /1\. \[bug\] src\/decisions\.component\.ts:282 The return home is not cancelled when the date changes\n {3}The picker calls the store directly\./);
	assert.match(prompt, /2\. \[nit\] src\/decisions\.component\.ts:300 Name could be clearer/);
	assert.match(prompt, /return home after a save/);
	assert.match(prompt, /Do not add findings of your own/);
	assert.ok(prompt.includes('282 +	this._goHomeSoon();'));
});

test('its verdicts are read with the words models use for them', () => {
	const read = parseVerdicts('Here you go:\n```json\n' + JSON.stringify({ summary: 'One holds.', verdicts: [{ n: 1, verdict: 'real', why: 'Followed it.' }, { n: 2, verdict: 'duplicate', as: 1 }, { n: '3', verdict: 'Invalid', reason: 'A guard exists.' }, { n: 4, verdict: 'unsure', severity: 'risk' }] }) + '\n```')!;
	assert.equal(read.summary, 'One holds.');
	assert.deepEqual(read.verdicts.map((v) => [v.n, v.verdict, v.as, v.severity]), [[1, 'real', null, null], [2, 'same', 1, null], [3, 'wrong', null, null], [4, 'unsure', null, 'risk']]);
	assert.equal(read.verdicts[2].why, 'A guard exists.');
});

test('a verdict nobody can read is left out, and an answer that is not a list of them is no answer', () => {
	const read = parseVerdicts(JSON.stringify({ verdicts: [{ n: 1, verdict: 'perhaps' }, { verdict: 'real' }, null, { n: 2, verdict: 'wrong' }] }))!;
	assert.deepEqual(read.verdicts.map((v) => v.n), [2]);
	assert.equal(parseVerdicts('Everything looks right to me.'), null);
	assert.equal(parseVerdicts('{"summary": "fine"}'), null);
});

// ---- learning from a miss -------------------------------------------------------------------------

test('learning asks for one general check, given the miss, what the review found and the checks it has', () => {
	const prompt = reviewLearnPrompt({ miss: 'The date picker still triggers the redirect.', files: INPUT.files, diff: INPUT.diff, truncated: false, found: [FOUND[1]], lessons: [{ label: 'L1', text: 'Check the keyboard path.' }] });
	assert.equal(prompt.split('\n')[0], '[review-learn]');
	assert.match(prompt, /usable on a different change in a different codebase\. No names of files, functions, components or products/);
	assert.ok(prompt.includes('The date picker still triggers the redirect.'));
	assert.match(prompt, /1\. \[nit\] src\/decisions\.component\.ts:300 Name could be clearer/);
	assert.match(prompt, /L1\. Check the keyboard path\./);
	assert.doesNotMatch(prompt, /A wording tried before/);
	const again = reviewLearnPrompt({ miss: 'x', files: [], diff: '', truncated: false, found: [], lessons: [], failed: 'Look at timers.' });
	assert.match(again, /A wording tried before did not make the review find the problem[\s\S]*Look at timers\./);
	assert.match(again, /\(nothing\)/);
	assert.match(again, /\(none yet\)/);
});

test('a learned check is read with the reader it belongs to and the check it replaces', () => {
	assert.deepEqual(parseLearned(JSON.stringify({ real: true, why: 'Nobody followed the timer.', pass: 'state', check: 'List every handler\n that changes pending state.', covers: 'L2' })), { real: true, why: 'Nobody followed the timer.', pass: 'state', check: 'List every handler that changes pending state.', covers: 'L2' });
	assert.deepEqual(parseLearned(JSON.stringify({ why: 'x', pass: 'everyone', check: 'Do it.', covers: 'the second one' })), { real: true, why: 'x', pass: 'all', check: 'Do it.', covers: null });
});

test('a problem that is not in the code is said to be, and an answer without a check is no answer', () => {
	assert.deepEqual(parseLearned('{"real": false, "why": "onChoice() cancels it."}'), { real: false, why: 'onChoice() cancels it.', pass: 'all', check: '', covers: null });
	assert.equal(parseLearned('{"real": true, "why": "hm"}'), null);
	assert.equal(parseLearned('I could not tell.'), null);
	assert.equal(parseLearned('[1, 2]'), null);
});

test('whether a review found the reported problem is one question with both sides in it', () => {
	const prompt = reviewMatchPrompt('The redirect fires while editing.', FOUND);
	assert.equal(prompt.split('\n')[0], '[review-match]');
	assert.match(prompt, /the same cause, even if the wording, the suggested fix or the exact line differ/);
	assert.ok(prompt.includes('The redirect fires while editing.'));
	assert.match(prompt, /1\. \[bug\]/);
	assert.match(reviewMatchPrompt('x', []), /\(none\)/);
});

test('its answer is believed only when there was a finding to have caught it', () => {
	assert.deepEqual(parseMatch('{"caught": true, "finding": 2}', 2), { caught: true, finding: 2 });
	assert.deepEqual(parseMatch('{"caught": true, "finding": 9}', 2), { caught: true, finding: null });
	assert.deepEqual(parseMatch('{"caught": false, "finding": null}', 2), { caught: false, finding: null });
	assert.deepEqual(parseMatch('{"caught": true, "finding": 1}', 0), { caught: false, finding: null });
	assert.equal(parseMatch('Yes, the first one.', 2), null);
});
