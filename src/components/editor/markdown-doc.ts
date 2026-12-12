/**
 * A Markdown file as a page to read: the main pane of the Files tab shows this in place of the
 * file's text (`ExplorerStore.formatted`). The parser is the one a session's messages go through
 * (`agents/rich-text.ts`, with `RichOptions.doc`), so here too nothing of the file is ever treated
 * as HTML: tags it holds are shown as the text they are, and a picture is only one the checkout
 * has, read by the native side.
 */
import { html } from '@melodicdev/core/template';
import { FENCE, parseBlocks, startsBlock, type Align, type Block, type Inline, type Ref } from '../agents/rich-text';
import type { Coloured } from './code-colours';

export interface Doc {
	blocks: Block[];
	/** The front matter (`---` … `---` at the very top), as written. */
	meta: string | null;
}

/** What the page asks of whoever shows it. */
export interface DocHooks {
	/** A link was clicked: a web address, a file or folder of the checkout, or (`#name`) a heading of this page. */
	follow(ref: Ref): void;
	/** The file or folder of the checkout a reference means, or null: a link that opens nothing is worse than none. */
	locate(path: string): string | null;
	/** A picture of the checkout as an address the page may show. Null: it cannot be shown. Undefined: it is being read. */
	picture(path: string): string | null | undefined;
	/** A code block's lines as coloured runs (code-colours.ts), or null to show it as it was written. */
	code(lang: string, text: string): Coloured | null;
}

// ---- where a target leads -----------------------------------------------------

/**
 * A target as a file writes it (`../a.md`, `/docs/a.md`, `img/x.png?raw=1#L3`) as a repository-relative
 * path. `dir` is the file's own folder (`docs/` or `docs`, empty at the top). Null for anything that is
 * not a path (`mailto:`), or that leaves the checkout.
 */
export function pathFrom(target: string, dir: string): { path: string; fragment: string } | null {
	if (/^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith('//')) {
		return null;
	}
	const [, raw, fragment = ''] = /^([^?#]*)(?:\?[^#]*)?(?:#(.*))?$/.exec(target) ?? [];
	let written = raw ?? '';
	try {
		written = decodeURIComponent(written);
	} catch {
		/* a stray %: the name as written */
	}
	written = written.replace(/\\/g, '/');
	const parts = written.startsWith('/') ? [] : dir.split('/').filter(Boolean);
	for (const part of written.split('/')) {
		if (part === '..') {
			if (!parts.length) {
				return null;
			}
			parts.pop();
		} else if (part && part !== '.') {
			parts.push(part);
		}
	}
	return parts.length ? { path: parts.join('/'), fragment } : null;
}

/** Where a `[label](target)` of a file in `dir` goes. A heading of the page itself is a `url` that starts with `#`. */
export function linkFrom(target: string, dir: string): Ref | null {
	if (target.startsWith('#')) {
		return target.length > 1 ? { kind: 'url', url: target } : null;
	}
	if (/^https?:\/\//i.test(target)) {
		return { kind: 'url', url: target };
	}
	const at = pathFrom(target, dir);
	const line = at ? /^L(\d+)/.exec(at.fragment) : null;
	return at ? { kind: 'file', path: at.path, line: line ? Number(line[1]) : null, column: null } : null;
}

/** A heading's name in a `#link`, as GitHub makes it: lower case, punctuation dropped, spaces as hyphens. */
export function slugOf(heading: string): string {
	return heading
		.trim()
		.toLowerCase()
		.replace(/[^\p{L}\p{N}\s_-]/gu, '')
		.replace(/\s/g, '-');
}

/** Over this many files a name is only looked for where it says it is, not by its ending. */
const SUFFIX_LIMIT = 20_000;

/**
 * Finds the file a reference means among the checkout's files. A link is resolved before it gets here; a
 * path merely mentioned (`shared/pipeline.ts` in a sentence) is tried from the top, beside the file, and
 * then as the ending of exactly one file. Answers are kept: a page asks for the same ones at every render.
 */
export class Locator {
	private readonly _files: Set<string>;
	private readonly _found = new Map<string, string | null>();

	constructor(private readonly _paths: readonly string[]) {
		this._files = new Set(_paths);
	}

	isFolder(path: string): boolean {
		const under = `${path}/`;
		return !this._files.has(path) && this._paths.some((p) => p.startsWith(under));
	}

	find(path: string, dir: string): string | null {
		const key = `${dir}\n${path}`;
		let found = this._found.get(key);
		if (found === undefined) {
			found = this.look(path.replace(/\/+$/, ''), dir);
			this._found.set(key, found);
		}
		return found;
	}

	private look(path: string, dir: string): string | null {
		if (!path) {
			return null;
		}
		if (this._files.has(path)) {
			return path;
		}
		const beside = pathFrom(path, dir)?.path;
		if (beside && this._files.has(beside)) {
			return beside;
		}
		if (this.isFolder(path)) {
			return path;
		}
		if (this._paths.length > SUFFIX_LIMIT) {
			return null;
		}
		const ending = `/${path}`;
		const ends = this._paths.filter((p) => p.endsWith(ending));
		return ends.length === 1 ? ends[0] : null;
	}
}

// ---- the file's text, made ready for the parser -------------------------------

const DEFINITION = /^\s{0,3}\[([^\]^][^\]]*)\]:\s+<?(\S+?)>?(?:\s+(?:"[^"]*"|'[^']*'|\([^)]*\)))?\s*$/;
const UNDERLINE = /^\s{0,3}(={2,}|-{2,})\s*$/;

/**
 * What a file has around its Markdown: front matter, comments (dropped, as a browser would), the
 * `[name]: target` lines its links by reference point at, and headings written as an underlined line.
 * Code blocks are left as they are.
 */
export function prepare(text: string): { lines: string[]; meta: string | null; defs: Map<string, string> } {
	let lines = text.replace(/^﻿/, '').replace(/\r\n?/g, '\n').split('\n');
	let meta: string | null = null;
	if (lines[0]?.trim() === '---') {
		const end = lines.findIndex((l, n) => n > 0 && /^(---|\.\.\.)\s*$/.test(l));
		if (end > 0) {
			meta = lines.slice(1, end).join('\n').trim() || null;
			lines = lines.slice(end + 1);
		}
	}
	const out: string[] = [];
	const defs = new Map<string, string>();
	let fence: RegExp | null = null;
	let comment = false;
	for (let line of lines) {
		if (fence) {
			out.push(line);
			fence = fence.test(line) ? null : fence;
			continue;
		}
		const had = line;
		const inside = comment;
		if (comment) {
			const end = line.indexOf('-->');
			line = end < 0 ? '' : line.slice(end + 3);
			comment = end < 0;
		}
		for (let at = line.indexOf('<!--'); at >= 0 && !comment; at = line.indexOf('<!--')) {
			const end = line.indexOf('-->', at + 4);
			comment = end < 0;
			line = line.slice(0, at) + (end < 0 ? '' : line.slice(end + 3));
		}
		if ((inside || line !== had) && !line.trim()) {
			continue; // a line that was only a comment leaves nothing, not a gap between paragraphs
		}
		const open = FENCE.exec(line);
		if (open) {
			fence = new RegExp(`^\\s{0,3}\\${open[1][0]}{${open[1].length},}\\s*$`);
			out.push(line);
			continue;
		}
		const def = DEFINITION.exec(line);
		if (def) {
			const name = def[1].toLowerCase();
			if (!defs.has(name)) {
				defs.set(name, def[2]);
			}
			continue;
		}
		const under = UNDERLINE.exec(line);
		const above = out[out.length - 1];
		if (under && above?.trim() && !startsBlock(out, out.length - 1)) {
			out[out.length - 1] = `${under[1][0] === '=' ? '#' : '##'} ${above.trim()}`;
			continue;
		}
		out.push(line);
	}
	return { lines: out, meta, defs };
}

const PARSED = new Map<string, Doc>();
const PARSED_SIZE = 12;

/** A file's text as a page. `dir` is the file's folder, which its links and pictures are relative to. */
export function parseDoc(text: string, dir: string): Doc {
	const key = `${dir}\n${text}`;
	let doc = PARSED.get(key);
	if (!doc) {
		const { lines, meta, defs } = prepare(text);
		doc = { meta, blocks: parseBlocks(lines, { files: true, commits: false, root: null, doc: { link: (target) => linkFrom(target, dir), defs } }) };
		if (PARSED.size >= PARSED_SIZE) {
			PARSED.delete(PARSED.keys().next().value as string);
		}
		PARSED.set(key, doc);
	}
	return doc;
}

// ---- rendering ----------------------------------------------------------------

interface Context {
	hooks: DocHooks;
	dir: string;
	/** Headings seen so far in this render, so a second "Usage" is `usage-1`. */
	slugs: Map<string, number>;
}

/** What a run of inline nodes says, without its marks. */
export function plain(nodes: Inline[]): string {
	return nodes.map((n) => (n.t === 'text' || n.t === 'code' ? n.text : n.t === 'br' ? ' ' : n.t === 'image' ? n.alt : plain(n.children))).join('');
}

function refTitle(ref: Ref): string {
	if (ref.kind === 'file') {
		return ref.line ? `Open ${ref.path} at line ${ref.line}` : `Open ${ref.path}`;
	}
	if (ref.kind === 'url') {
		return ref.url.startsWith('#') ? 'Go to this heading' : `Open ${ref.url} in your browser`;
	}
	return '';
}

function anchor(ref: Ref, c: Context, content: unknown, kind = '') {
	const go = (e: Event): void => {
		e.preventDefault();
		e.stopPropagation();
		c.hooks.follow(ref);
	};
	const key = (e: KeyboardEvent): void => {
		if (e.key === 'Enter') {
			go(e);
		}
	};
	return html`<a class="ref ${ref.kind} ${kind}" role="link" tabindex="0" title=${refTitle(ref)} @click=${go} @keydown=${key}>${content}</a>`;
}

/** A reference to a file, pointed at the file it means; null when the checkout has none. */
function located(ref: Ref, c: Context): Ref | null {
	if (ref.kind !== 'file') {
		return ref;
	}
	const path = c.hooks.locate(ref.path);
	return path ? { ...ref, path } : null;
}

function picture(n: Extract<Inline, { t: 'image' }>, c: Context, linked: boolean) {
	if (/^https?:\/\//i.test(n.src)) {
		// Nothing is fetched from the web for a page. The picture is named, and its address is a click away.
		const name = html`<ml-icon icon="image" size="xs"></ml-icon>${n.alt || 'Picture'}`;
		return linked ? html`<span class="pic">${name}</span>` : anchor({ kind: 'url', url: n.src }, c, name, 'pic');
	}
	const at = pathFrom(n.src, c.dir);
	const address = at ? c.hooks.picture(at.path) : null;
	if (address) {
		return html`<img src=${address} alt=${n.alt} title=${n.alt} />`;
	}
	return html`<span class="pic ${address === undefined ? 'wait' : 'gone'}" title=${address === undefined ? '' : `${n.src} cannot be shown`}><ml-icon icon="image" size="xs"></ml-icon>${n.alt || n.src}</span>`;
}

function inline(nodes: Inline[], c: Context, linked = false): unknown[] {
	return nodes.map((n) => {
		switch (n.t) {
			case 'text':
				return n.text;
			case 'br':
				return html`<br />`;
			case 'code': {
				const ref = n.ref && !linked ? located(n.ref, c) : null;
				return ref ? anchor(ref, c, html`<code>${n.text}</code>`) : html`<code>${n.text}</code>`;
			}
			case 'strong':
				return html`<strong>${inline(n.children, c, linked)}</strong>`;
			case 'em':
				return html`<em>${inline(n.children, c, linked)}</em>`;
			case 'del':
				return html`<del>${inline(n.children, c, linked)}</del>`;
			case 'image':
				return picture(n, c, linked);
			default: {
				const ref = linked ? null : located(n.ref, c);
				return ref ? anchor(ref, c, html`<span>${inline(n.children, c, true)}</span>`) : html`<span>${inline(n.children, c, linked)}</span>`;
			}
		}
	});
}

/** `- [ ] to do` and `- [x] done`: whether the item is ticked, and the item without its box. Null for any other item. */
export function taskOf(blocks: Block[]): { done: boolean; blocks: Block[] } | null {
	const [first, ...rest] = blocks;
	const lead = first?.t === 'p' ? first.inline[0] : null;
	const box = lead?.t === 'text' ? /^\[([ xX])\]\s+/.exec(lead.text) : null;
	if (!box || first.t !== 'p' || lead?.t !== 'text') {
		return null;
	}
	return { done: box[1] !== ' ', blocks: [{ t: 'p', inline: [{ t: 'text', text: lead.text.slice(box[0].length) }, ...first.inline.slice(1)] }, ...rest] };
}

function item(blocks: Block[], c: Context) {
	const task = taskOf(blocks);
	const [first, ...rest] = task?.blocks ?? blocks;
	// The usual case, one line of text, needs no paragraph inside the bullet.
	const body = first?.t === 'p' ? html`${inline(first.inline, c)}${rest.map((b) => block(b, c))}` : html`${(task?.blocks ?? blocks).map((b) => block(b, c))}`;
	return task ? html`<li class="task"><input type="checkbox" disabled ?checked=${task.done} aria-label=${task.done ? 'Done' : 'To do'} />${body}</li>` : html`<li>${body}</li>`;
}

function heading(level: number, name: string, content: unknown[]) {
	switch (level) {
		case 1:
			return html`<h1 data-anchor=${name}>${content}</h1>`;
		case 2:
			return html`<h2 data-anchor=${name}>${content}</h2>`;
		case 3:
			return html`<h3 data-anchor=${name}>${content}</h3>`;
		case 4:
			return html`<h4 data-anchor=${name}>${content}</h4>`;
		case 5:
			return html`<h5 data-anchor=${name}>${content}</h5>`;
		default:
			return html`<h6 data-anchor=${name}>${content}</h6>`;
	}
}

const cell = (align: Align | undefined): string => (align ? `al-${align}` : '');

function block(b: Block, c: Context): unknown {
	switch (b.t) {
		case 'p':
			return html`<p>${inline(b.inline, c)}</p>`;
		case 'h': {
			const slug = slugOf(plain(b.inline));
			const seen = c.slugs.get(slug) ?? 0;
			c.slugs.set(slug, seen + 1);
			return heading(b.level, seen ? `${slug}-${seen}` : slug, inline(b.inline, c));
		}
		case 'code': {
			const lines = b.lang ? c.hooks.code(b.lang, b.text) : null;
			// The runs are the block's own text, cut where the colour changes; each is a text binding.
			const body = lines ? lines.map((line, n) => html`${line.map((p) => (p.cls ? html`<span class=${p.cls}>${p.text}</span>` : p.text))}${n < lines.length - 1 ? '\n' : ''}`) : b.text;
			return html`<pre>${b.lang ? html`<span class="lang">${b.lang}</span>` : ''}<code>${body}</code></pre>`;
		}
		case 'list': {
			const items = b.items.map((blocks) => item(blocks, c));
			return b.ordered ? html`<ol start=${String(b.start)}>${items}</ol>` : html`<ul>${items}</ul>`;
		}
		case 'quote':
			return html`<blockquote>${b.blocks.map((x) => block(x, c))}</blockquote>`;
		case 'table':
			return html`
				<div class="tablewrap">
					<table>
						<thead>
							<tr>${b.head.map((h, n) => html`<th class=${cell(b.align?.[n])}>${inline(h, c)}</th>`)}</tr>
						</thead>
						<tbody>
							${b.rows.map((r) => html`<tr>${r.map((d, n) => html`<td class=${cell(b.align?.[n])}>${inline(d, c)}</td>`)}</tr>`)}
						</tbody>
					</table>
				</div>
			`;
		default:
			return html`<hr />`;
	}
}

/** The page of a Markdown file whose folder is `dir`. */
export function docView(doc: Doc, dir: string, hooks: DocHooks) {
	const c: Context = { hooks, dir, slugs: new Map() };
	return html`
		<article class="page">
			${doc.meta ? html`<pre class="meta"><code>${doc.meta}</code></pre>` : ''}
			${doc.blocks.map((b) => block(b, c))}
			${doc.blocks.length || doc.meta ? '' : html`<p class="empty">This file is empty.</p>`}
		</article>
	`;
}

/** Plain text, to interpolate into a component's css template. */
export const docStyles = `
	.doc {
		position: absolute;
		inset: 0;
		overflow: auto;
		outline: none;
		user-select: text;
		-webkit-user-select: text;
		cursor: auto;
	}
	.page {
		box-sizing: border-box;
		max-width: 860px;
		margin: 0 auto;
		padding: 30px 44px 96px;
		font-size: 14px;
		line-height: 1.65;
		overflow-wrap: break-word;
		color: var(--ml-color-text);
	}
	.page > :first-child {
		margin-top: 0;
	}
	.page h1,
	.page h2,
	.page h3,
	.page h4,
	.page h5,
	.page h6 {
		margin: 28px 0 12px;
		font-weight: 650;
		line-height: 1.3;
		scroll-margin-top: 16px;
	}
	.page h1 {
		font-size: 27px;
		letter-spacing: -0.01em;
		padding-bottom: 9px;
		border-bottom: 1px solid var(--ml-color-border);
	}
	.page h2 {
		margin-top: 36px;
		font-size: 20px;
		padding-bottom: 7px;
		border-bottom: 1px solid var(--ml-color-border);
	}
	.page h3 {
		font-size: 16.5px;
	}
	.page h4 {
		font-size: 14px;
	}
	.page h5,
	.page h6 {
		font-size: 13px;
	}
	.page h6 {
		color: var(--ml-color-text-muted);
	}
	.page p {
		margin: 0 0 14px;
	}
	.page .empty {
		color: var(--ml-color-text-muted);
	}
	.page ul,
	.page ol {
		margin: 0 0 14px;
		padding-left: 26px;
	}
	.page li {
		margin: 4px 0;
	}
	.page li > ul,
	.page li > ol {
		margin: 4px 0 0;
	}
	.page li > p,
	.page li > pre,
	.page li > blockquote,
	.page li > .tablewrap {
		margin: 8px 0;
	}
	.page li.task {
		list-style: none;
		margin-left: -22px;
	}
	.page li.task > input {
		margin: 0 8px 0 0;
		vertical-align: -1px;
		accent-color: var(--ml-color-primary);
	}
	.page code {
		padding: 1.5px 5px;
		border-radius: 4px;
		background: var(--ms-hover);
		font-family: var(--ms-code-font, var(--ml-font-mono));
		font-size: 0.88em;
	}
	.page pre {
		position: relative;
		margin: 0 0 16px;
		padding: 13px 16px;
		border: 1px solid var(--ml-color-border);
		border-radius: 8px;
		background: var(--ms-sidebar-bg);
		overflow-x: auto;
		white-space: pre;
		tab-size: 4;
		line-height: 1.55;
	}
	.page pre code {
		padding: 0;
		background: none;
		font-size: 12.5px;
	}
	.page pre.meta {
		color: var(--ml-color-text-muted);
	}
	.page .lang {
		position: absolute;
		top: 5px;
		right: 9px;
		font-size: 10.5px;
		color: var(--ml-color-text-muted);
		user-select: none;
		-webkit-user-select: none;
	}
	.page blockquote {
		margin: 0 0 16px;
		padding: 2px 0 2px 16px;
		border-left: 3px solid var(--ml-color-border-strong, var(--ml-color-border));
		color: var(--ml-color-text-secondary);
	}
	.page blockquote > :last-child {
		margin-bottom: 0;
	}
	.page .tablewrap {
		margin: 0 0 16px;
		overflow-x: auto;
	}
	.page table {
		border-collapse: collapse;
	}
	.page th,
	.page td {
		padding: 6px 13px;
		border: 1px solid var(--ml-color-border);
		text-align: left;
		vertical-align: top;
		overflow-wrap: normal;
	}
	.page th {
		background: var(--ms-hover);
		font-weight: 600;
	}
	.page .al-center {
		text-align: center;
	}
	.page .al-right {
		text-align: right;
	}
	.page hr {
		margin: 26px 0;
		border: 0;
		border-top: 1px solid var(--ml-color-border);
	}
	.page img {
		max-width: 100%;
		height: auto;
		border-radius: 6px;
		vertical-align: middle;
	}
	.page .pic {
		display: inline-flex;
		align-items: center;
		gap: 5px;
		padding: 1px 8px;
		border: 1px solid var(--ml-color-border);
		border-radius: 999px;
		font-size: 12px;
		color: var(--ml-color-text-muted);
		vertical-align: 1px;
	}
	.page .pic.wait {
		opacity: 0.6;
	}
	.page a.ref {
		color: var(--ml-color-primary);
		text-decoration: underline;
		text-underline-offset: 2px;
		cursor: pointer;
	}
	.page a.ref.pic {
		text-decoration: none;
	}
	.page a.ref code {
		color: inherit;
	}
	.page a.ref:focus-visible {
		outline: 2px solid var(--ml-color-primary);
		outline-offset: 1px;
		border-radius: 3px;
	}
`;
