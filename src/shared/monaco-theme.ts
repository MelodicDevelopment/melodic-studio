/**
 * How many times the editor's theme has been set. Monaco numbers its colour classes (`mtk5`) anew with
 * every theme, so what keeps those classes (components/editor/code-colours.ts) asks again when this
 * changes. Apart from `monaco.ts` so that reading it never loads, or in a test mocks, the editor.
 */
let _count = 0;

export function monacoThemeCount(): number {
	return _count;
}

/** Called by `monaco.ts` each time it has set the editor's theme. */
export function monacoThemeSet(): void {
	_count++;
}
