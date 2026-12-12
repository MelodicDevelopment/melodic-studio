/**
 * Colours for the code blocks of a Markdown page: the editor's own tokenizer and theme, so a block
 * reads as the same code does in the editor.
 *
 * Monaco's public way to colour text that is in no editor is `colorize`, which answers markup. That
 * markup is never put on the page: it is read apart (an inert document, nothing in it runs or loads)
 * for one thing only, how long each coloured run is and which of Monaco's classes it has. The text of
 * a block stays the file's own, cut at those lengths, and reaches the page through text bindings.
 */
import { loadMonaco, type MonacoApi } from '../../shared/monaco';
import { monacoThemeCount } from '../../shared/monaco-theme';

/** A run of a line in one colour. `cls` is Monaco's class for it (`mtk5`), or empty. */
export interface Piece {
	text: string;
	cls: string;
}

/** A block's lines, each as its runs. */
export type Coloured = Piece[][];

/** A block longer than this stays plain: it is tokenized where the window draws. */
const MAX_CHARS = 60_000;
const KEPT = 300;

/** `theme` is the editor's theme the classes belong to (`monacoThemeCount`): another theme numbers them anew. */
const DONE = new Map<string, { theme: number; lines: Coloured | null }>();
const GOING = new Set<string>();

/** Names a fence may give a language that Monaco knows by another. */
const ALSO: Record<string, string> = { console: 'shell', zsh: 'shell', shellscript: 'shell', golang: 'go', 'c++': 'cpp', 'c#': 'csharp', 'f#': 'fsharp', jsonc: 'json', json5: 'json', vue: 'html', svelte: 'html', tf: 'hcl', docker: 'dockerfile' };

/**
 * Languages whose colours Monaco only has once a file of theirs is open in an editor (JSON's come with its
 * worker, not with a grammar), and the grammar that reads them well enough until then.
 */
const UNTIL_OPENED: Record<string, string> = { json: 'javascript' };

let _names: Map<string, string> | null = null;

/** Monaco's language for what a fence says (` ```ts `, ` ```TypeScript `, ` ```yml `); null when it has none. */
export function languageOf(monaco: Pick<MonacoApi, 'languages'>, name: string): string | null {
	if (!_names) {
		const names = new Map<string, string>();
		const languages = monaco.languages.getLanguages();
		const add = (key: string | undefined, id: string): void => {
			const k = key?.toLowerCase();
			if (k && !names.has(k)) {
				names.set(k, id);
			}
		};
		// A language's own id wins over another's alias, an alias over a file ending.
		languages.forEach((l) => add(l.id, l.id));
		languages.forEach((l) => l.aliases?.forEach((a) => add(a, l.id)));
		languages.forEach((l) => l.extensions?.forEach((e) => add(e.replace(/^\./, ''), l.id)));
		_names = names;
	}
	const wanted = name.trim().toLowerCase();
	const id = _names.get(wanted) ?? _names.get(ALSO[wanted] ?? '') ?? null;
	return id === 'plaintext' ? null : id;
}

/** For tests: the languages are read again. */
export function forgetLanguages(): void {
	_names = null;
	DONE.clear();
	GOING.clear();
}

const CLASS = /^mtk[a-z0-9]+$/;

/**
 * What `colorize` answered for `text`, as the text's own lines cut into runs. A line whose runs do not
 * add up to its length (anything Monaco drew otherwise than character for character) stays one plain run.
 */
export function piecesFrom(markup: string, text: string): Coloured {
	const drawn: { length: number; cls: string }[][] = [[]];
	const walk = (node: Node, cls: string): void => {
		for (const child of node.childNodes) {
			if (child.nodeName === 'BR') {
				drawn.push([]);
			} else if (child.nodeType === Node.TEXT_NODE) {
				drawn[drawn.length - 1].push({ length: (child.textContent ?? '').length, cls });
			} else if (child instanceof Element) {
				const own = [...child.classList].filter((c) => CLASS.test(c)).join(' ');
				walk(child, own || cls);
			}
		}
	};
	walk(new DOMParser().parseFromString(markup, 'text/html').body, '');
	return text.split('\n').map((line, n) => {
		const runs = drawn[n] ?? [];
		if (runs.reduce((sum, r) => sum + r.length, 0) !== line.length) {
			return [{ text: line, cls: '' }];
		}
		const pieces: Piece[] = [];
		let at = 0;
		for (const run of runs) {
			const last = pieces[pieces.length - 1];
			const part = line.slice(at, at + run.length);
			at += run.length;
			if (last && last.cls === run.cls) {
				last.text += part;
			} else if (part) {
				pieces.push({ text: part, cls: run.cls });
			}
		}
		return pieces;
	});
}

/** Whether a block came back in one colour throughout: Monaco has no grammar for the language (yet). */
function flat(lines: Coloured): boolean {
	return new Set(lines.flat().map((p) => p.cls)).size <= 1;
}

async function colour(lang: string, text: string): Promise<Coloured | null> {
	try {
		const monaco = await loadMonaco();
		const id = languageOf(monaco, lang);
		if (!id) {
			return null;
		}
		// A tab drawn one column wide keeps every run as long as the text it stands for.
		const lines = piecesFrom(await monaco.editor.colorize(text, id, { tabSize: 1 }), text);
		const other = UNTIL_OPENED[id];
		return other && flat(lines) ? piecesFrom(await monaco.editor.colorize(text, other, { tabSize: 1 }), text) : lines;
	} catch {
		return null; // the block stays as it was written
	}
}

/**
 * A code block's colours, or null: the language is not one Monaco knows, the block is too long, or its
 * colours are still being worked out, in which case `arrived` is called once they are. The classes are
 * the theme's, so a block is coloured again after the theme changes; until then it keeps nothing of the old ones.
 */
export function coloursOf(lang: string, text: string, arrived: () => void): Coloured | null {
	if (!lang || !text || text.length > MAX_CHARS) {
		return null;
	}
	const key = `${lang.toLowerCase()}\n${text}`;
	const done = DONE.get(key);
	if (done && done.theme === monacoThemeCount()) {
		return done.lines;
	}
	if (!GOING.has(key)) {
		GOING.add(key);
		void colour(lang, text).then((result) => {
			GOING.delete(key);
			DONE.delete(key);
			if (DONE.size >= KEPT) {
				DONE.delete(DONE.keys().next().value as string);
			}
			// The theme as it is now, not as it was when asked: Monaco is loaded, and its theme set, on the way.
			DONE.set(key, { theme: monacoThemeCount(), lines: result });
			if (result) {
				arrived();
			}
		});
	}
	return null;
}
