import { beforeEach, describe, expect, test, vi } from 'vitest';

// Monaco cannot run in happy-dom. What stands in for it answers markup of the shape `colorize` gives:
// a span per line, a span per run, a space drawn as a no-break space, `<br/>` after every line.
const colorize = vi.fn<(text: string, id: string, options: { tabSize?: number }) => Promise<string>>();
const languages = [
	{ id: 'plaintext', extensions: ['.txt'], aliases: ['Plain Text', 'text'] },
	{ id: 'typescript', extensions: ['.ts', '.tsx'], aliases: ['TypeScript', 'ts', 'typescript'] },
	{ id: 'shell', extensions: ['.sh', '.bash'], aliases: ['Shell', 'sh'] },
	{ id: 'csharp', extensions: ['.cs'], aliases: ['C#', 'csharp'] },
	{ id: 'r', extensions: ['.r'], aliases: ['R'] },
	{ id: 'rust', extensions: ['.rs'], aliases: ['Rust', 'rust'] },
];
vi.mock('../../shared/monaco', () => ({ loadMonaco: async () => ({ languages: { getLanguages: () => languages }, editor: { colorize } }) }));
vi.mock('../../shared/monaco-theme', () => ({ monacoThemeCount: () => theme }));

/** How many times the editor's theme has been set. */
let theme = 1;

const { coloursOf, forgetLanguages, languageOf, piecesFrom } = await import('./code-colours');
const monaco = { languages: { getLanguages: () => languages } } as unknown as Parameters<typeof languageOf>[0];

/** Markup as `colorize` writes it for lines of [class, text] runs. */
function markup(lines: [string, string][][]): string {
	const escape = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/[ \t]/g, ' ');
	return lines.map((runs) => `<span>${runs.map(([cls, text]) => `<span class="${cls}">${escape(text)}</span>`).join('')}</span><br/>`).join('');
}

const tick = (): Promise<void> => new Promise((done) => setTimeout(done, 0));

beforeEach(() => {
	theme = 1;
	forgetLanguages();
	colorize.mockReset();
});

describe('the language a fence names', () => {
	test('by its id, an alias, a file ending, or a name people use for it, whatever the case', () => {
		expect(languageOf(monaco, 'typescript')).toBe('typescript');
		expect(languageOf(monaco, 'TS')).toBe('typescript');
		expect(languageOf(monaco, 'tsx')).toBe('typescript');
		expect(languageOf(monaco, 'bash')).toBe('shell');
		expect(languageOf(monaco, 'zsh')).toBe('shell');
		expect(languageOf(monaco, 'console')).toBe('shell');
		expect(languageOf(monaco, 'C#')).toBe('csharp');
		expect(languageOf(monaco, 'cs')).toBe('csharp');
	});

	test('a language\'s own id wins over another\'s alias or file ending', () => {
		expect(languageOf(monaco, 'r')).toBe('r');
		expect(languageOf(monaco, 'rs')).toBe('rust');
	});

	test('plain text and names nobody knows have none', () => {
		expect(languageOf(monaco, 'text')).toBeNull();
		expect(languageOf(monaco, 'txt')).toBeNull();
		expect(languageOf(monaco, 'klingon')).toBeNull();
		expect(languageOf(monaco, '')).toBeNull();
	});
});

describe('runs read out of what Monaco answered', () => {
	test('the text is the block\'s own, cut where the colour changes', () => {
		const text = 'const a = 1;\n\n\treturn  a;';
		const answer = markup([
			[
				['mtk6', 'const'],
				['mtk1', ' a = '],
				['mtk7', '1'],
				['mtk1', ';'],
			],
			[],
			[
				['mtk1', '\t'],
				['mtk6 mtki', 'return'],
				['mtk1', '  a;'],
			],
		]);
		const pieces = piecesFrom(answer, text);
		expect(pieces).toEqual([
			[
				{ text: 'const', cls: 'mtk6' },
				{ text: ' a = ', cls: 'mtk1' },
				{ text: '1', cls: 'mtk7' },
				{ text: ';', cls: 'mtk1' },
			],
			[],
			[
				{ text: '\t', cls: 'mtk1' },
				{ text: 'return', cls: 'mtk6 mtki' },
				{ text: '  a;', cls: 'mtk1' },
			],
		]);
		expect(pieces.map((line) => line.map((p) => p.text).join('')).join('\n')).toBe(text);
	});

	test('neighbours of one colour are one run', () => {
		expect(piecesFrom(markup([[['mtk1', 'a'], ['mtk1', ' b'], ['mtk5', 'c']]]), 'a bc')).toEqual([
			[
				{ text: 'a b', cls: 'mtk1' },
				{ text: 'c', cls: 'mtk5' },
			],
		]);
	});

	test('a line Monaco drew at another length stays as it was written, the others keep their colours', () => {
		const answer = markup([[['mtk6', 'let']], [['mtk1', 'a    b']], [['mtk7', '2']]]);
		expect(piecesFrom(answer, 'let\na\tb\n2')).toEqual([[{ text: 'let', cls: 'mtk6' }], [{ text: 'a\tb', cls: '' }], [{ text: '2', cls: 'mtk7' }]]);
	});

	test('only Monaco\'s own classes are taken, and nothing of the markup but lengths', () => {
		const pieces = piecesFrom('<span><span class="mtk4 evil" onclick="x()">ab</span><img src=x onerror="y()"><script>z()</script><span class="page">cd</span></span><br/>', 'abz()cd');
		expect(pieces).toEqual([
			[
				{ text: 'ab', cls: 'mtk4' },
				{ text: 'z()cd', cls: '' },
			],
		]);
	});

	test('fewer lines than the text has leaves the rest plain', () => {
		expect(piecesFrom(markup([[['mtk6', 'a']]]), 'a\nb')).toEqual([[{ text: 'a', cls: 'mtk6' }], [{ text: 'b', cls: '' }]]);
	});
});

describe('a block\'s colours', () => {
	test('are asked of Monaco once, with tabs one column wide, and said to have arrived', async () => {
		colorize.mockResolvedValue(markup([[['mtk6', 'let'], ['mtk1', ' a']]]));
		const arrived = vi.fn();
		expect(coloursOf('ts', 'let a', arrived)).toBeNull();
		expect(coloursOf('ts', 'let a', arrived)).toBeNull();
		await tick();
		expect(colorize.mock.calls).toEqual([['let a', 'typescript', { tabSize: 1 }]]);
		expect(arrived).toHaveBeenCalledTimes(1);
		expect(coloursOf('ts', 'let a', arrived)).toEqual([
			[
				{ text: 'let', cls: 'mtk6' },
				{ text: ' a', cls: 'mtk1' },
			],
		]);
		expect(colorize).toHaveBeenCalledTimes(1);
	});

	test('are worked out again in another theme, whose classes are its own', async () => {
		colorize.mockResolvedValue(markup([[['mtk6', 'x']]]));
		coloursOf('ts', 'x', () => {});
		await tick();
		theme = 2;
		colorize.mockResolvedValue(markup([[['mtk9', 'x']]]));
		expect(coloursOf('ts', 'x', () => {})).toBeNull();
		await tick();
		expect(coloursOf('ts', 'x', () => {})).toEqual([[{ text: 'x', cls: 'mtk9' }]]);
	});

	test('a language Monaco does not know, no language, and a very long block stay plain and are not asked about again', async () => {
		const arrived = vi.fn();
		expect(coloursOf('klingon', 'x', arrived)).toBeNull();
		expect(coloursOf('', 'x', arrived)).toBeNull();
		expect(coloursOf('ts', 'x'.repeat(60_001), arrived)).toBeNull();
		await tick();
		expect(coloursOf('klingon', 'x', arrived)).toBeNull();
		expect(colorize).not.toHaveBeenCalled();
		expect(arrived).not.toHaveBeenCalled();
	});

	test('JSON, which has no grammar until a JSON file is open, is read as JavaScript until then', async () => {
		languages.push({ id: 'json', extensions: ['.json'], aliases: ['JSON'] }, { id: 'javascript', extensions: ['.js'], aliases: ['JavaScript', 'js'] });
		forgetLanguages();
		colorize.mockImplementation(async (_text, id) => (id === 'json' ? markup([[['mtk1', '{ "a": 1 }']]]) : markup([[['mtk1', '{ '], ['mtk5', '"a"'], ['mtk1', ': '], ['mtk7', '1'], ['mtk1', ' }']]])));
		coloursOf('json', '{ "a": 1 }', () => {});
		await tick();
		expect(colorize.mock.calls.map((c) => c[1])).toEqual(['json', 'javascript']);
		expect(coloursOf('json', '{ "a": 1 }', () => {})!.flat().map((p) => p.cls)).toEqual(['mtk1', 'mtk5', 'mtk1', 'mtk7', 'mtk1']);
		languages.splice(-2);
	});

	test('Monaco failing leaves the block as it was written', async () => {
		colorize.mockRejectedValue(new Error('no tokenizer'));
		const arrived = vi.fn();
		coloursOf('ts', 'x', arrived);
		await tick();
		expect(coloursOf('ts', 'x', arrived)).toBeNull();
		expect(arrived).not.toHaveBeenCalled();
	});
});
