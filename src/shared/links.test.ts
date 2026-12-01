import { test } from 'node:test';
import assert from 'node:assert/strict';
import { allLinks, lastLinks, linkLabel, trimUrl, urlsIn, type LinkItem } from './links.ts';
import { parseBrief } from './brief.ts';

test('finds the addresses of a text in the order written, each once', () => {
	const text = 'Opened https://github.com/acme/app/pull/12. The preview is at http://localhost:5173/orders, see also https://github.com/acme/app/pull/12';
	assert.deepEqual(urlsIn(text), ['https://github.com/acme/app/pull/12', 'http://localhost:5173/orders']);
});

test('an address ends before the punctuation of the sentence around it', () => {
	assert.equal(trimUrl('https://a.dev/x).'), 'https://a.dev/x');
	assert.equal(trimUrl('https://a.dev/x?q=1!'), 'https://a.dev/x?q=1');
	assert.equal(trimUrl('https://a.dev/x**'), 'https://a.dev/x');
	assert.deepEqual(urlsIn('(the docs: https://a.dev/guide/start_here)'), ['https://a.dev/guide/start_here']);
});

test('a bracket the address opened itself stays', () => {
	assert.equal(trimUrl('https://en.wikipedia.org/wiki/Rust_(language)'), 'https://en.wikipedia.org/wiki/Rust_(language)');
	assert.equal(trimUrl('https://en.wikipedia.org/wiki/Rust_(language)).'), 'https://en.wikipedia.org/wiki/Rust_(language)');
});

test('Markdown links and <address> forms give their address', () => {
	assert.deepEqual(urlsIn('See [the pull request](https://github.com/acme/app/pull/12) and <https://a.dev/x>.'), ['https://github.com/acme/app/pull/12', 'https://a.dev/x']);
});

test('an address inside a fenced code block is an example and is left out', () => {
	const text = ['Run it:', '```sh', 'curl https://api.example.com/v1', '```', 'Then open https://a.dev/done', '~~~', 'https://b.dev/no', '~~~'].join('\n');
	assert.deepEqual(urlsIn(text), ['https://a.dev/done']);
});

test('what is not an http(s) address with a host is not a link', () => {
	assert.deepEqual(urlsIn('ftp://a.dev/x file:///etc/passwd javascript:alert(1) http:// https://'), []);
	assert.deepEqual(urlsIn('no addresses here'), []);
});

test('a label says what an address is, from the address alone', () => {
	assert.equal(linkLabel('https://github.com/acme/app/pull/12'), 'Pull request #12');
	assert.equal(linkLabel('https://github.com/acme/app/pull/12/files'), 'Pull request #12');
	assert.equal(linkLabel('https://github.com/acme/app/pull/new/agent/fix-queue'), 'New pull request');
	assert.equal(linkLabel('https://gitlab.com/acme/app/-/merge_requests/4'), 'Merge request !4');
	assert.equal(linkLabel('https://dev.azure.com/acme/shop/_git/app/pullrequest/31'), 'Pull request #31');
	assert.equal(linkLabel('https://bitbucket.org/acme/app/pull-requests/8'), 'Pull request #8');
	assert.equal(linkLabel('https://github.com/acme/app/issues/7'), 'Issue #7');
	assert.equal(linkLabel('https://dev.azure.com/acme/shop/_workitems/edit/90'), 'Work item 90');
	assert.equal(linkLabel('https://github.com/acme/app/actions/runs/123456'), 'Workflow run');
	assert.equal(linkLabel('https://github.com/acme/app/commit/0497c65aa1b2c3d4'), 'Commit 0497c65');
	assert.equal(linkLabel('http://localhost:5173/orders/'), 'localhost:5173/orders');
	assert.equal(linkLabel('https://www.example.com'), 'example.com');
	assert.equal(linkLabel('https://docs.example.com/a/very/long/path/that/goes/on/and/on/forever'), 'docs.example.com/a/very/long/path/that/…');
});

const items: LinkItem[] = [
	{ kind: 'user', text: 'Fix https://github.com/acme/app/issues/7' },
	{ kind: 'text', text: 'Reading https://a.dev/guide first.' },
	{ kind: 'tool', text: 'WebFetch', brief: undefined },
	{ kind: 'user', text: 'Now open a pull request' },
	{ kind: 'text', text: 'I looked at https://a.dev/guide again.' },
	{ kind: 'tool', text: 'Bash' },
	{ kind: 'text', text: 'Done: https://github.com/acme/app/pull/12', brief: { links: ['https://a.dev/preview'] } },
];

test("the last message's links are the brief's, then its own, and no earlier message's", () => {
	assert.deepEqual(lastLinks(items), ['https://a.dev/preview', 'https://github.com/acme/app/pull/12']);
	assert.deepEqual(lastLinks(items.slice(0, 5)), ['https://a.dev/guide']);
	assert.deepEqual(lastLinks([...items, { kind: 'text', text: 'Nothing more.' }]), []);
	assert.deepEqual(lastLinks([...items, { kind: 'user', text: 'see https://b.dev' }]), []);
	assert.deepEqual(lastLinks([]), []);
});

test('all links of a session: the user’s too, each once, the latest first', () => {
	assert.deepEqual(allLinks(items), ['https://a.dev/preview', 'https://github.com/acme/app/pull/12', 'https://a.dev/guide', 'https://github.com/acme/app/issues/7']);
});

test('an item whose text changed is read again', () => {
	const item: LinkItem = { kind: 'text', text: 'See https://a.dev/one' };
	assert.deepEqual(lastLinks([item]), ['https://a.dev/one']);
	item.text = 'See https://a.dev/two';
	assert.deepEqual(lastLinks([item]), ['https://a.dev/two']);
});

test('a brief keeps the addresses of its lines as they were written', () => {
	const reply = ['Pushed.', '```brief', 'title: Queue fix', 'did: Opened https://github.com/acme/app/pull/12 for it.', 'needs: Check the preview at http://localhost:5173/my_orders_page', '```'].join('\n');
	const { brief } = parseBrief(reply);
	assert.deepEqual(brief?.links, ['https://github.com/acme/app/pull/12', 'http://localhost:5173/my_orders_page']);
	assert.equal('links' in parseBrief('```brief\ndid: Fixed it.\nneeds: nothing\n```').brief!, false);
});
