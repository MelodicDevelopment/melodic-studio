import { test } from 'node:test';
import assert from 'node:assert/strict';
import { STARTER_SETS, actionWords, cleanBranch, holdsShip, prBody, prTitle, prWords, readShip, rulesOf, rulesWords, usedBy, type ShipRules } from './ship.ts';
import type { Evidence } from './evidence.ts';

const NHA: ShipRules = { id: 'nha', name: 'NHA', action: 'pr', into: 'develop', draft: false, when: 'clean' };
const MELODIC: ShipRules = { id: 'melodic', name: 'Melodic', action: 'merge', into: '', draft: false, when: 'ask' };
const evidence = (over: Partial<Evidence> = {}): Evidence => ({ mark: 'ok', headline: 'Every check passed', gaps: [], stale: null, proofs: [{ id: 'tests', mark: 'ok', title: 'Tests', says: '12 passed', lines: [] }], head: 'c'.repeat(40), at: 1000, ...over });

test('nothing saved yet: the two starter sets, used by no repository', () => {
	for (const raw of [null, '', 'not json', '{}', '{"sets":"x"}']) {
		const s = readShip(raw);
		assert.deepEqual(s.sets, STARTER_SETS);
		assert.deepEqual(s.repos, {});
	}
	assert.notEqual(readShip(null).sets[0], STARTER_SETS[0], 'a copy, so editing one never changes the starters');
});

test('saved rule sets come back as they were, and a repository finds its own', () => {
	const s = readShip(JSON.stringify({ sets: [NHA, MELODIC], repos: { r1: 'nha', r2: 'melodic' } }));
	assert.deepEqual(s.sets, [NHA, MELODIC]);
	assert.deepEqual(rulesOf(s, 'r1'), NHA);
	assert.deepEqual(rulesOf(s, 'r2'), MELODIC);
	assert.equal(rulesOf(s, 'r3'), null);
	assert.equal(rulesOf(s, null), null);
});

test('every rule set may be deleted: an empty list stays empty', () => {
	assert.deepEqual(readShip('{"sets":[],"repos":{"r1":"nha"}}'), { sets: [], repos: {} });
});

test('what cannot be read of a rule set falls back to the careful choice', () => {
	const s = readShip(JSON.stringify({ sets: [{ id: 'a', name: '  ', action: 'push --force', into: '-x', draft: 'yes', when: 'always' }, { name: 'no id' }, null, { id: 'a', name: 'twice' }], repos: { r1: 'a', r2: 'gone', r3: 7 } }));
	assert.deepEqual(s.sets, [{ id: 'a', name: 'Rule set 1', action: 'merge', into: '', draft: false, when: 'ask' }]);
	assert.deepEqual(s.repos, { r1: 'a' });
});

test('a branch somebody typed is only kept when it can be one', () => {
	assert.equal(cleanBranch('  develop '), 'develop');
	assert.equal(cleanBranch('refs/heads/release/2.x'), 'release/2.x');
	for (const bad of ['', '-D', '@{u}', 'two words', 'a..b', 'a~1', 'a:b', 'a*']) {
		assert.equal(cleanBranch(bad), '', bad);
	}
});

test('the button and the sentence say what the rule set does', () => {
	assert.equal(actionWords(NHA), 'Open a pull request into develop');
	assert.equal(actionWords({ ...NHA, into: '', draft: true }), 'Open a draft pull request');
	assert.equal(actionWords(MELODIC), 'Merge into the main branch');
	assert.equal(actionWords({ ...MELODIC, into: 'main' }), 'Merge into main');
	assert.match(rulesWords(NHA), /^Opens a pull request into develop and keeps the worktree until it is merged\. Without asking, when every check passed/);
	assert.match(rulesWords(MELODIC), /^Merges into the main checkout’s branch, then deletes the worktree, the branch and its pushed copy\. When you click\.$/);
});

test('which repositories use a rule set, by name', () => {
	const s = readShip(JSON.stringify({ sets: [NHA, MELODIC], repos: { r1: 'nha', r2: 'melodic', r3: 'nha', gone: 'nha' } }));
	assert.deepEqual(usedBy(s, 'nha', { r1: 'portal', r2: 'studio', r3: 'api' }), ['api', 'portal']);
	assert.deepEqual(usedBy(s, 'none', { r1: 'portal' }), []);
});

test('only "every check passed" ships by itself', () => {
	assert.equal(holdsShip(evidence(), null), null);
	assert.equal(holdsShip(evidence({ mark: 'warn', gaps: ['No tests ran.'] }), null), '1 thing nothing checked.');
	assert.equal(holdsShip(evidence({ mark: 'warn', gaps: ['a', 'b'] }), null), '2 things nothing checked.');
	assert.equal(holdsShip(evidence({ mark: 'warn' }), null), 'The review left something for you to judge.');
	assert.equal(holdsShip(evidence({ mark: 'bad' }), null), 'The checks found problems.');
	assert.equal(holdsShip(evidence({ mark: 'run' }), null), 'A check is still running.');
	assert.equal(holdsShip(evidence({ mark: 'warn', stale: 'Its worktree has 1 uncommitted change the checks never saw.' }), null), 'Its worktree has 1 uncommitted change the checks never saw.');
});

test('a question Claude ended with holds it, whatever the checks say', () => {
	assert.equal(holdsShip(evidence(), 'Should the old endpoint stay?'), 'Claude asked something first: Should the old endpoint stay?');
});

test('a pull request says what was done, then what was and was not checked', () => {
	assert.equal(prTitle('  Queue wraps\n on repeat '), 'Queue wraps on repeat');
	assert.equal(prTitle(''), 'Agent work');
	const long = prTitle(`${'word '.repeat(40)}`);
	assert.ok(long.length <= 100 && long.endsWith('…') && !long.includes('  '));
	const body = prBody('The queue wraps to the first track.', evidence({ mark: 'warn', headline: 'Passed what was checked · 1 thing nothing checked', gaps: ['No compiler looked at it.'] }));
	assert.match(body, /^The queue wraps to the first track\.\n\n## Checks\n\n```\nPassed what was checked · 1 thing nothing checked \(checked at ccccccc\)/);
	assert.match(body, /✓ Tests: 12 passed/);
	assert.match(body, /Not checked:\n- No compiler looked at it\.\n```$/);
	assert.match(prBody('', evidence()), /^## Checks/);
});

test('what Ship says once a pull request stands', () => {
	const pr = { id: '31', url: 'https://example.com/pull/31', title: 'T', base: 'develop' };
	assert.equal(prWords(pr, false), 'Pull request #31 opened into develop.');
	assert.match(prWords(pr, true), /^Pull request #31 into develop has the new work/);
});
