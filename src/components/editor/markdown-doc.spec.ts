import { beforeEach, describe, expect, test } from 'vitest';
// No store behind this module: it is the preparation, the parser's document half and the templates.
import { render } from '@melodicdev/core/template';
import type { Ref } from '../agents/rich-text';
import { docView, linkFrom, Locator, parseDoc, pathFrom, prepare, slugOf, taskOf, type DocHooks } from './markdown-doc';
import type { Coloured } from './code-colours';

const FILES = ['README.md', 'docs/guide.md', 'docs/release.md', 'docs/img/shot.png', 'src/shared/pipeline.ts', 'src/a/index.ts', 'src/b/index.ts'];

let followed: Ref[];
let asked: string[];
let pictures: Record<string, string | null>;
let colours: Record<string, Coloured>;

beforeEach(() => {
	followed = [];
	asked = [];
	pictures = {};
	colours = {};
	document.body.replaceChildren();
});

/** A Markdown file in `dir`, on the page as the Files tab shows it. */
function show(text: string, dir = ''): HTMLElement {
	const locator = new Locator(FILES);
	const hooks: DocHooks = {
		follow: (ref) => followed.push(ref),
		locate: (path) => locator.find(path, dir),
		picture: (path) => {
			asked.push(path);
			return pictures[path];
		},
		code: (lang, text) => colours[`${lang}\n${text}`] ?? null,
	};
	const box = document.createElement('div');
	document.body.append(box);
	render(docView(parseDoc(text, dir), dir, hooks), box);
	return box;
}

const words = (el: Element | null): string => (el?.textContent ?? '').replace(/\s+/g, ' ').trim();
const texts = (box: HTMLElement, selector: string): string[] => [...box.querySelectorAll(selector)].map(words);
const click = (el: Element | null): void => void el!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));

describe('what a file has around its Markdown', () => {
	test('front matter is taken off the top and kept as it is', () => {
		const { lines, meta } = prepare('---\ntitle: Guide\ndraft: true\n---\n# Guide\n');
		expect(meta).toBe('title: Guide\ndraft: true');
		expect(lines[0]).toBe('# Guide');
	});

	test('a rule at the top with no second one is a rule, not front matter', () => {
		expect(prepare('---\ntext').meta).toBeNull();
	});

	test('comments are dropped, on one line and over several, and leave no gap', () => {
		expect(prepare('one <!-- hidden --> two\n<!-- a\nb\n\nc -->\nthree').lines).toEqual(['one  two', 'three']);
	});

	test('a code block is left alone, comments and underlines included', () => {
		const text = '```html\n<!-- kept -->\ntitle\n=====\n[a]: b\n```';
		expect(prepare(text).lines).toEqual(text.split('\n'));
	});

	test('the targets of links by reference are collected, the first of a name winning, and their lines go', () => {
		const { lines, defs } = prepare('See [the guide][Guide].\n\n[guide]: docs/guide.md "The guide"\n[GUIDE]: other.md\n[^1]: a footnote');
		expect([...defs]).toEqual([['guide', 'docs/guide.md']]);
		expect(lines).toEqual(['See [the guide][Guide].', '', '[^1]: a footnote']);
	});

	test('an underlined line is a heading', () => {
		expect(prepare('Title\n=====\n\nPart\n----\n').lines.slice(0, 4)).toEqual(['# Title', '', '## Part', '']);
	});

	test('dashes under a list item or after a gap are a rule', () => {
		expect(prepare('- item\n---\n\n---').lines).toEqual(['- item', '---', '', '---']);
	});

	test('Windows line endings and a byte order mark are not part of the text', () => {
		expect(prepare('﻿# One\r\ntwo\r\n').lines).toEqual(['# One', 'two', '']);
	});
});

describe('where a target leads', () => {
	test('beside the file, above it, from the top, with a query and a place in it', () => {
		expect(pathFrom('release.md', 'docs/')).toEqual({ path: 'docs/release.md', fragment: '' });
		expect(pathFrom('./img/shot.png?raw=1', 'docs')).toEqual({ path: 'docs/img/shot.png', fragment: '' });
		expect(pathFrom('../README.md#install', 'docs/')).toEqual({ path: 'README.md', fragment: 'install' });
		expect(pathFrom('/src/a/index.ts', 'docs/')).toEqual({ path: 'src/a/index.ts', fragment: '' });
		expect(pathFrom('my%20notes.md', '')).toEqual({ path: 'my notes.md', fragment: '' });
	});

	test('nothing outside the checkout, and nothing that is not a path', () => {
		expect(pathFrom('../../etc/passwd', 'docs/')).toBeNull();
		expect(pathFrom('mailto:me@example.com', '')).toBeNull();
		expect(pathFrom('//example.com/a.png', '')).toBeNull();
		expect(pathFrom('', 'docs/')).toEqual({ path: 'docs', fragment: '' });
		expect(pathFrom('', '')).toBeNull();
	});

	test('a link is a web address, a heading of the page, or a file with its line', () => {
		expect(linkFrom('https://example.com/a', 'docs/')).toEqual({ kind: 'url', url: 'https://example.com/a' });
		expect(linkFrom('#install', 'docs/')).toEqual({ kind: 'url', url: '#install' });
		expect(linkFrom('#', 'docs/')).toBeNull();
		expect(linkFrom('../src/a/index.ts#L12', 'docs/')).toEqual({ kind: 'file', path: 'src/a/index.ts', line: 12, column: null });
		expect(linkFrom('javascript:alert(1)', '')).toBeNull();
	});

	test('a heading is named as GitHub names it', () => {
		expect(slugOf('  Getting Started: the `npm` way! ')).toBe('getting-started-the-npm-way');
		expect(slugOf('Was ist das? Über_uns')).toBe('was-ist-das-über_uns');
	});
});

describe('finding the file a reference means', () => {
	const locator = new Locator(FILES);

	test('from the top, beside the file, as a folder, and by an ending only one file has', () => {
		expect(locator.find('docs/guide.md', '')).toBe('docs/guide.md');
		expect(locator.find('release.md', 'docs/')).toBe('docs/release.md');
		expect(locator.find('docs/img/', '')).toBe('docs/img');
		expect(locator.isFolder('docs/img')).toBe(true);
		expect(locator.isFolder('docs/guide.md')).toBe(false);
		expect(locator.find('shared/pipeline.ts', 'docs/')).toBe('src/shared/pipeline.ts');
	});

	test('a name two files end with, or no file has, is not found', () => {
		expect(locator.find('index.ts', '')).toBeNull();
		expect(locator.find('docs/missing.md', '')).toBeNull();
		expect(locator.find('', '')).toBeNull();
	});
});

describe('the page', () => {
	test('headings are headings, each with the name a link to it uses, a repeat numbered', () => {
		const box = show('# Guide\n\n## Usage\n\n### Deep *down*\n\n## Usage\n');
		expect(texts(box, 'h1')).toEqual(['Guide']);
		expect([...box.querySelectorAll<HTMLElement>('[data-anchor]')].map((h) => [h.tagName, h.dataset.anchor])).toEqual([
			['H1', 'guide'],
			['H2', 'usage'],
			['H3', 'deep-down'],
			['H2', 'usage-1'],
		]);
	});

	test('the lines of a paragraph run on, and break only where a break was written', () => {
		const box = show('one\ntwo  \nthree\\\nfour<br>five\n');
		expect(box.querySelectorAll('p')).toHaveLength(1);
		expect(box.querySelectorAll('p br')).toHaveLength(3);
		expect(words(box.querySelector('p'))).toBe('one twothreefourfive');
	});

	test('front matter is shown as it was written, above the page', () => {
		const box = show('---\ntitle: Guide\n---\n# Guide\n');
		expect(words(box.querySelector('pre.meta'))).toBe('title: Guide');
	});

	test('an empty file says so', () => {
		expect(words(show('\n\n'))).toBe('This file is empty.');
	});

	test('boxes of a list are ticked or not, and cannot be changed', () => {
		const box = show('- [x] done\n- [ ] to do\n- plain\n');
		const boxes = [...box.querySelectorAll<HTMLInputElement>('li.task input')];
		expect(boxes.map((b) => [b.checked, b.disabled])).toEqual([
			[true, true],
			[false, true],
		]);
		expect(texts(box, 'li')).toEqual(['done', 'to do', 'plain']);
		expect(taskOf(parseDoc('- [link]\n', '').blocks)).toBeNull();
	});

	test('a table keeps how its columns are lined up', () => {
		const box = show('| Key | Count | Note |\n| :-- | --: | :-: |\n| R | 12 | ok |\n');
		expect([...box.querySelectorAll('td')].map((d) => d.className)).toEqual(['al-left', 'al-right', 'al-center']);
		expect(texts(box, 'th')).toEqual(['Key', 'Count', 'Note']);
	});

	test('code keeps its lines and says its language', () => {
		const box = show('```sh\nnpm install\n  npm run dev\n```\n');
		expect(box.querySelector('pre code')!.textContent).toBe('npm install\n  npm run dev');
		expect(words(box.querySelector('pre .lang'))).toBe('sh');
	});

	test('code is coloured in runs once its colours are known, and reads the same either way', () => {
		const text = 'const a = 1;\n\n\treturn a;';
		const plain = show(`\`\`\`ts\n${text}\n\`\`\`\n`);
		expect(plain.querySelector('pre code span')).toBeNull();
		colours[`ts\n${text}`] = [
			[
				{ text: 'const', cls: 'mtk6' },
				{ text: ' a = ', cls: '' },
				{ text: '1', cls: 'mtk7' },
				{ text: ';', cls: 'mtk1' },
			],
			[],
			[
				{ text: '\t', cls: '' },
				{ text: 'return', cls: 'mtk6 mtki' },
				{ text: ' a;', cls: 'mtk1' },
			],
		];
		const box = show(`\`\`\`ts\n${text}\n\`\`\`\n`);
		expect(box.querySelector('pre code')!.textContent).toBe(text);
		expect([...box.querySelectorAll('pre code span')].map((s) => [s.className, s.textContent])).toEqual([
			['mtk6', 'const'],
			['mtk7', '1'],
			['mtk1', ';'],
			['mtk6 mtki', 'return'],
			['mtk1', ' a;'],
		]);
	});

	test('a block that names no language is not asked about', () => {
		colours['\nplain'] = [[{ text: 'plain', cls: 'mtk6' }]];
		expect(show('```\nplain\n```\n').querySelector('pre code span')).toBeNull();
	});

	test('tags and scripts in the file are shown as the text they are', () => {
		const box = show('<img src=x onerror=alert(1)> <script>alert(1)</script>\n\n<details><summary>More</summary></details>\n\n[x](javascript:alert(1))\n');
		expect(box.querySelector('img, script, details, a')).toBeNull();
		expect(words(box)).toContain('<script>alert(1)</script>');
	});

	test('the common entities are the characters they stand for, and an unknown one is left alone', () => {
		expect(words(show('a &amp; b &lt;c&gt; &copy; &#8212; &#x2192; &bogus;'))).toBe('a & b <c> © — → &bogus;');
	});
});

describe('links', () => {
	test('a link to a file beside this one opens that file', () => {
		const box = show('See [the release notes](release.md#L4) and [the top](../README.md).', 'docs/');
		const links = [...box.querySelectorAll('a.ref')];
		expect(links.map(words)).toEqual(['the release notes', 'the top']);
		links.forEach(click);
		expect(followed).toEqual([
			{ kind: 'file', path: 'docs/release.md', line: 4, column: null },
			{ kind: 'file', path: 'README.md', line: null, column: null },
		]);
	});

	test('a link to a file the checkout does not have is its words, not a link', () => {
		const box = show('See [the plan](docs/plan.md).');
		expect(box.querySelector('a')).toBeNull();
		expect(words(box)).toBe('See the plan.');
	});

	test('a file named in the text is a link when exactly one file is meant', () => {
		const box = show('The steps are in `shared/pipeline.ts`, not in `index.ts` or `nowhere.ts`.');
		expect(texts(box, 'a.ref')).toEqual(['shared/pipeline.ts']);
		click(box.querySelector('a.ref'));
		expect(followed).toEqual([{ kind: 'file', path: 'src/shared/pipeline.ts', line: null, column: null }]);
		expect(texts(box, 'code')).toEqual(['shared/pipeline.ts', 'index.ts', 'nowhere.ts']);
	});

	test('a web address and a heading of the page are followed as they are', () => {
		const box = show('[site](https://example.com/a_b) and [below](#usage) and <https://example.com>\n\n## Usage\n');
		[...box.querySelectorAll('a.ref')].forEach(click);
		expect(followed).toEqual([
			{ kind: 'url', url: 'https://example.com/a_b' },
			{ kind: 'url', url: '#usage' },
			{ kind: 'url', url: 'https://example.com' },
		]);
	});

	test('a link by reference goes where the file says its name goes', () => {
		const box = show('[the guide][g], [Guide][] and [guide] but not [other].\n\n[g]: docs/guide.md\n[guide]: docs/guide.md\n');
		expect(texts(box, 'a.ref')).toEqual(['the guide', 'Guide', 'guide']);
		expect(words(box)).toBe('the guide, Guide and guide but not [other].');
	});
});

describe('pictures', () => {
	test('a picture of the checkout is asked for by its path and shown once it is read', () => {
		let box = show('![A shot](img/shot.png)', 'docs/');
		expect(asked).toEqual(['docs/img/shot.png']);
		expect(box.querySelector('img')).toBeNull();
		expect(words(box.querySelector('.pic.wait'))).toBe('A shot');

		pictures['docs/img/shot.png'] = 'data:image/png;base64,AQID';
		box = show('![A shot](img/shot.png)', 'docs/');
		const img = box.querySelector('img')!;
		expect([img.getAttribute('src'), img.alt]).toEqual(['data:image/png;base64,AQID', 'A shot']);
	});

	test('one that cannot be read is named, with no broken picture', () => {
		pictures['missing.png'] = null;
		const box = show('![Gone](missing.png)');
		expect(box.querySelector('img')).toBeNull();
		expect(box.querySelector('.pic.gone')!.getAttribute('title')).toBe('missing.png cannot be shown');
	});

	test('nothing is fetched from the web: a picture there is a link to it', () => {
		const box = show('![Build](https://example.com/badge.svg)');
		expect(box.querySelector('img')).toBeNull();
		expect(asked).toEqual([]);
		click(box.querySelector('a.ref.pic'));
		expect(followed).toEqual([{ kind: 'url', url: 'https://example.com/badge.svg' }]);
	});

	test('a picture that is a link follows the link', () => {
		const box = show('[![Build](https://example.com/badge.svg)](https://example.com/runs)');
		expect(box.querySelectorAll('a')).toHaveLength(1);
		click(box.querySelector('.pic'));
		expect(followed).toEqual([{ kind: 'url', url: 'https://example.com/runs' }]);
	});

	test('a picture outside the checkout is not asked for', () => {
		const box = show('![x](../../secret.png)');
		expect(asked).toEqual([]);
		expect(box.querySelector('.pic.gone')).not.toBeNull();
	});
});
