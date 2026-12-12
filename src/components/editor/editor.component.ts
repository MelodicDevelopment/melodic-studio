import type * as Monaco from 'monaco-editor';
import { MelodicComponent } from '@melodicdev/core/components';
import { Injector, Service } from '@melodicdev/core/injection';
import { effect, untracked } from '@melodicdev/core/signals';
import { EditorSettingsStore } from '../../services/editor-settings.store';
import { html, css } from '@melodicdev/core/template';
import { RepoStore } from '../../services/repo.store';
import { ExplorerStore, type OpenFile } from '../../services/explorer.store';
import { BackendService, isMac } from '../../services/backend.service';
import { FileIndexStore } from '../../services/file-index.store';
import { dirName, fileName, isMarkdown, relativeTime } from '../../shared/format';
import type { FileIndex } from '../../shared/fuzzy';
import { docStyles, docView, Locator, parseDoc, type DocHooks } from './markdown-doc';
import { coloursOf } from './code-colours';
import type { Ref } from '../agents/rich-text';
import { RunStore } from '../../services/run.store';
import { SearchStore } from '../../services/search.store';
import { FormatterService } from '../../services/formatter.service';
import { adoptMonacoStyles, loadMonaco, releaseMonacoStyles } from '../../shared/monaco';

function message(icon: string, text: string) {
	return html`<div class="state"><ml-icon icon=${icon} size="lg"></ml-icon><div>${text}</div></div>`;
}

/** A Markdown file as a page to read. Reading `edited` is what draws it again when its text changes. */
function pageOf(self: EditorComponent, tab: OpenFile) {
	self.explorer.edited();
	const dir = dirName(tab.path);
	return html`<div class="doc" tabindex="0" @scroll=${self.pageScrolled} @keydown=${self.pageKey}>${docView(parseDoc(self.explorer.text(tab.path) ?? '', dir), dir, self.hooksFor(tab.path))}</div>`;
}

function stateOf(self: EditorComponent, tab: OpenFile | null, page: boolean) {
	if (page) {
		return '';
	}
	if (!tab) {
		return message('files', 'Pick a file on the left to view or edit it.');
	}
	switch (tab.kind) {
		case 'binary':
			return message('file-image', 'Binary file. There is nothing to show as text.');
		case 'large':
			return message('file-dashed', 'This file is too large to open here.');
		case 'missing':
			return message('file-x', 'This file no longer exists.');
		case 'loading':
			return html`<div class="state"><ml-spinner size="md"></ml-spinner></div>`;
		default:
			return self.ready ? '' : html`<div class="state"><ml-spinner size="md"></ml-spinner></div>`;
	}
}

/** The main pane of the Files tab: open files as tabs over one Monaco editor. */
/** The columns of code the editor keeps before it gives any width to the minimap. */
const MINIMAP_COLUMNS = 100;

@MelodicComponent({
	selector: 'ms-editor',
	template: (self: EditorComponent) => {
		const explorer = self.explorer;
		const tabs = explorer.tabs();
		const tab = explorer.activeTab();
		const preview = explorer.preview();
		const notice = explorer.notice();
		const saving = explorer.saving();
		const changed = !!tab && !!self.store.status()?.files.some((f) => f.path === tab.path);
		const markdown = !!tab && tab.kind === 'text' && isMarkdown(tab.path);
		const page = markdown && explorer.formatted(tab.path);
		const keys = `${isMac() ? '⌘⇧' : 'Ctrl+Shift+'}V`;
		return html`
			${tabs.length
				? html`
					<div class="filetabs">
						${tabs.map(
							(t) => html`
								<div class="filetab ${t === tab ? 'on' : ''} ${t.path === preview ? 'preview' : ''} ${t.dirty ? 'dirty' : ''}" title=${explorer.absolutePath(t.path) ?? t.path} @click=${() => explorer.open(t.path)} @dblclick=${() => explorer.open(t.path, true)}>
									<span>${fileName(t.path)}</span>
									<button title=${t.dirty ? 'Close (unsaved changes)' : 'Close tab'} @click=${(e: Event) => (e.stopPropagation(), explorer.close(t.path))}>
										<ml-icon class="x" icon="x" size="xs"></ml-icon><i class="dot"></i>
									</button>
								</div>
							`
						)}
					</div>
				`
				: ''}
			${tab
				? html`
					<div class="filehead">
						<span class="path"><span class="dir">${dirName(tab.path)}</span><span class="file">${fileName(tab.path)}</span></span>
						<ms-lsp-status></ms-lsp-status>
						${markdown
							? html`
								<div class="views" role="group" aria-label="How the file is shown">
									<button class=${page ? 'on' : ''} aria-pressed=${page ? 'true' : 'false'} title="The file as a formatted page (${keys})" @click=${() => explorer.setFormatted(tab.path, true)}><ml-icon icon="eye" size="xs"></ml-icon>Preview</button>
									<button class=${page ? '' : 'on'} aria-pressed=${page ? 'false' : 'true'} title="The file's text, to edit (${keys})" @click=${() => explorer.setFormatted(tab.path, false)}><ml-icon icon="code" size="xs"></ml-icon>Source</button>
								</div>
							`
							: ''}
						${tab.dirty ? html`<span class="hint">Unsaved · ${isMac() ? '⌘S' : 'Ctrl+S'}</span>` : ''}
						${changed ? html`<ml-button variant="ghost" size="sm" @ml:click=${() => self.showChanges(tab.path)}>View changes</ml-button>` : ''}
						${tab.dirty ? html`<ml-button variant="outline" size="sm" ?loading=${saving === tab.path} @ml:click=${() => explorer.save(tab.path)}>Save</ml-button>` : ''}
					</div>
				`
				: ''}
			${notice
				? html`
					<div class="notice">
						<ml-icon icon="warning" size="sm"></ml-icon>
						${notice.kind === 'close'
							? html`
								<span class="grow"><b>${fileName(notice.path)}</b> has unsaved changes.</span>
								<ml-button variant="primary" size="sm" ?loading=${saving === notice.path} @ml:click=${() => explorer.saveAndClose(notice.path)}>Save</ml-button>
								<ml-button variant="outline" size="sm" @ml:click=${() => explorer.close(notice.path, true)}>Don't save</ml-button>
							`
							: html`
								<span class="grow"><b>${fileName(notice.path)}</b> changed on disk since you opened it.</span>
								<ml-button variant="primary" size="sm" ?loading=${saving === notice.path} @ml:click=${() => explorer.save(notice.path, true)}>Overwrite</ml-button>
								<ml-button variant="outline" size="sm" @ml:click=${() => explorer.revert(notice.path)}>Reload from disk</ml-button>
							`}
						<ml-button variant="ghost" size="sm" @ml:click=${() => explorer.dismissNotice()}>Cancel</ml-button>
					</div>
				`
				: ''}
			<div class="body">
				<!-- monaco-component: with fixedOverflowWidgets the context menu is attached here, outside .monaco-editor,
				     and Monaco defines its theme colours (--vscode-*) only on those two classes. -->
				<div class="host monaco-component ${tab?.kind === 'text' && self.ready && !page ? '' : 'off'}"></div>
				${page && tab ? pageOf(self, tab) : ''} ${stateOf(self, tab, page)}
			</div>
		`;
	},
	styles: () => css`
		:host {
			flex: 1;
			min-width: 0;
			min-height: 0;
			display: flex;
			flex-direction: column;
			background: var(--ml-color-surface);
		}
		.grow {
			flex: 1;
			min-width: 0;
		}

		/* ---- open file tabs (as in the Changes pane) ---- */
		.filetabs {
			flex: none;
			display: flex;
			overflow-x: auto;
			background: var(--ms-sidebar-bg);
			border-bottom: 1px solid var(--ml-color-border);
			scrollbar-width: none;
		}
		.filetab {
			flex: none;
			display: flex;
			align-items: center;
			gap: 6px;
			max-width: 220px;
			height: 32px;
			padding: 0 8px 0 12px;
			border-right: 1px solid var(--ml-color-border);
			color: var(--ml-color-text-muted);
			box-shadow: inset 0 -2px 0 transparent;
		}
		.filetab span {
			overflow: hidden;
			text-overflow: ellipsis;
			white-space: nowrap;
		}
		.filetab:hover {
			color: var(--ml-color-text);
		}
		.filetab.on {
			background: var(--ml-color-surface);
			color: var(--ml-color-text);
			box-shadow: inset 0 -2px 0 var(--ml-color-primary);
		}
		.filetab.preview span {
			font-style: italic;
		}
		.filetab button {
			all: unset;
			flex: none;
			display: grid;
			place-items: center;
			width: 18px;
			height: 18px;
			border-radius: 4px;
		}
		.filetab button:hover {
			background: var(--ms-hover);
		}
		.filetab .dot {
			display: none;
			width: 8px;
			height: 8px;
			border-radius: 50%;
			background: currentColor;
		}
		/* Unsaved: a dot where the close button is, until the pointer is over it. */
		.filetab.dirty button:not(:hover) .x {
			display: none;
		}
		.filetab.dirty button:not(:hover) .dot {
			display: block;
		}

		.filehead {
			flex: none;
			display: flex;
			align-items: center;
			gap: 9px;
			height: 36px;
			padding: 0 8px 0 14px;
			border-bottom: 1px solid var(--ml-color-border);
		}
		.path {
			flex: 1;
			min-width: 0;
			display: flex;
			white-space: nowrap;
		}
		.dir {
			flex: 0 1 auto;
			min-width: 0;
			overflow: hidden;
			text-overflow: ellipsis;
			color: var(--ml-color-text-muted);
		}
		.file {
			flex: none;
			font-weight: 600;
		}
		.hint {
			flex: none;
			font-size: 12px;
			color: var(--ml-color-text-muted);
		}
		/* Preview / Source, for a Markdown file (the List / Board switch of the Agents page). */
		.views {
			flex: none;
			display: flex;
			gap: 2px;
			padding: 2px;
			border: 1px solid var(--ml-color-border);
			border-radius: 8px;
		}
		.views button {
			all: unset;
			display: inline-flex;
			align-items: center;
			gap: 5px;
			height: 20px;
			padding: 0 9px;
			border-radius: 6px;
			font-size: 12px;
			font-weight: 600;
			color: var(--ml-color-text-muted);
			cursor: pointer;
		}
		.views button.on {
			background: var(--ms-seg-on);
			box-shadow: var(--ms-seg-shadow);
			color: var(--ml-color-text);
		}
		.views button:focus-visible {
			outline: 2px solid var(--ml-color-primary);
			outline-offset: 2px;
		}

		.notice {
			flex: none;
			display: flex;
			align-items: center;
			gap: 8px;
			padding: 6px 8px 6px 14px;
			border-bottom: 1px solid var(--ml-color-border);
			background: var(--ml-color-warning-subtle);
		}
		.notice .grow {
			overflow: hidden;
			text-overflow: ellipsis;
			white-space: nowrap;
		}

		.body {
			flex: 1;
			min-height: 0;
			position: relative;
		}
		.host {
			position: absolute;
			inset: 0;
			/* Monaco's menus, hovers and suggestions size their corners, borders and shadows with these,
			   and only VS Code itself defines them: the standalone editor leaves them unset. */
			--vscode-cornerRadius-small: var(--ml-radius-xs);
			--vscode-cornerRadius-medium: var(--ml-radius-sm);
			--vscode-cornerRadius-large: var(--ml-radius-md);
			--vscode-cornerRadius-xLarge: var(--ml-radius-lg);
			--vscode-cornerRadius-circle: var(--ml-radius-full);
			--vscode-strokeThickness: 1px;
			--vscode-shadow-md: var(--ml-shadow-md);
			--vscode-shadow-lg: var(--ml-shadow-lg);
			--vscode-shadow-xl: var(--ml-shadow-xl);
		}
		.host.off {
			visibility: hidden;
		}
		/* Where a run crashed (RunStore.crashes): a red line, a bar in the margin and a note after the code. */
		.ms-crash-line {
			background: var(--ms-diff-del-bg);
		}
		.ms-crash-gutter {
			margin-left: 4px;
			width: 3px !important;
			background: var(--ml-color-danger);
		}
		.ms-crash-note {
			margin-left: 28px;
			font-family: var(--ml-font-sans);
			font-size: 12px;
			color: var(--ml-color-danger);
		}
		.state {
			position: absolute;
			inset: 0;
			display: flex;
			flex-direction: column;
			align-items: center;
			justify-content: center;
			gap: 10px;
			color: var(--ml-color-text-muted);
		}
		${docStyles}
	`,
})
export class EditorComponent {
	@Service(RepoStore) readonly store!: RepoStore;
	@Service(ExplorerStore) readonly explorer!: ExplorerStore;
	@Service(EditorSettingsStore) private readonly _settings!: EditorSettingsStore;
	@Service(RunStore) private readonly _runs!: RunStore;
	@Service(SearchStore) private readonly _search!: SearchStore;
	@Service(FileIndexStore) private readonly _index!: FileIndexStore;
	@Service(BackendService) private readonly _backend!: BackendService;

	elementRef!: HTMLElement;
	/** Monaco is loaded and mounted. */
	ready = false;

	private _editor: Monaco.editor.IStandaloneCodeEditor | null = null;
	/** Whether the editor is wide enough to show MINIMAP_COLUMNS of code with the minimap beside them. */
	private _roomy = true;
	/** The path whose model the editor holds. */
	private _shown: string | null = null;
	private _token = 0;
	private _gone = false;
	private _crashMarks: Monaco.editor.IEditorDecorationsCollection | null = null;
	private _crashClock = 0;

	/** The checkout's pictures a page has asked for, as addresses it can show; null for one that cannot be shown. */
	pictures: Record<string, string | null> = {};
	private readonly _reading = new Set<string>();
	/** Goes up when the colours of a page's code block have been worked out, or the theme they are in changed: the page is drawn again. */
	colourings = 0;
	private _themeWatch: MutationObserver | null = null;
	private _located: { index: FileIndex; locator: Locator } | null = null;
	private _indexAsked = false;
	/** The page on screen and where each one was scrolled to, so coming back to a file finds its place. */
	private _page: string | null = null;
	private readonly _pageTops = new Map<string, number>();

	/** The files of the checkout, to tell which of a page's references lead somewhere; null until they are listed. */
	private locator(): Locator | null {
		// Read again the first time a page asks: files come and go, and the list may be from an earlier visit.
		if (!this._indexAsked) {
			this._indexAsked = true;
			void this._index.load();
		}
		const index = this._index.list()?.index ?? null;
		if (!index) {
			return null;
		}
		if (this._located?.index !== index) {
			this._located = { index, locator: new Locator(index.paths) };
		}
		return this._located.locator;
	}

	/** What the page of the Markdown file at `path` asks for: its links followed, its references found, its pictures read. */
	hooksFor(path: string): DocHooks {
		const dir = dirName(path);
		const locator = this.locator();
		return {
			follow: (ref) => void this.follow(ref),
			code: (lang, text) =>
				coloursOf(lang, text, () => {
					if (!this._gone) {
						this.colourings++;
					}
				}),
			locate: (to) => locator?.find(to, dir) ?? null,
			picture: (at) => {
				if (at in this.pictures) {
					return this.pictures[at];
				}
				if (!this._reading.has(at)) {
					this._reading.add(at);
					void this.explorer.picture(at).then((address) => {
						this._reading.delete(at);
						if (!this._gone) {
							this.pictures = { ...this.pictures, [at]: address };
						}
					});
				}
				return undefined;
			},
		};
	}

	/** A link of the page: a heading of it, a web address, or a file or folder of the checkout. */
	private async follow(ref: Ref): Promise<void> {
		if (ref.kind === 'url' && ref.url.startsWith('#')) {
			let name = ref.url.slice(1);
			try {
				name = decodeURIComponent(name);
			} catch {
				/* as written */
			}
			const headings = this.elementRef?.shadowRoot?.querySelectorAll<HTMLElement>('.doc [data-anchor]') ?? [];
			[...headings].find((h) => h.dataset.anchor === name.toLowerCase())?.scrollIntoView({ block: 'start' });
		} else if (ref.kind === 'url') {
			await this._backend.openUrl(ref.url).catch(() => this.store.fail({ kind: 'error', message: `Could not open ${ref.url}` }));
		} else if (ref.kind === 'file') {
			if (this._located?.locator.isFolder(ref.path)) {
				this.explorer.showFolder(ref.path);
			} else if (ref.line) {
				await this.explorer.openAt(ref.path, ref.line, ref.column ?? 1);
			} else {
				this.explorer.open(ref.path, true);
			}
		}
	}

	readonly pageScrolled = (e: Event): void => {
		if (this._page) {
			this._pageTops.set(this._page, (e.currentTarget as HTMLElement).scrollTop);
		}
	};

	/** Cmd/Ctrl+Shift+V on the page goes to the text, as the same keys in the text come here. */
	readonly pageKey = (e: KeyboardEvent): void => {
		if ((e.metaKey || e.ctrlKey) && e.shiftKey && e.key.toLowerCase() === 'v') {
			e.preventDefault();
			this.togglePage();
		}
	};

	private togglePage(): void {
		const tab = this.explorer.activeTab();
		if (tab?.kind === 'text' && isMarkdown(tab.path)) {
			this.explorer.setFormatted(tab.path, !this.explorer.formatted(tab.path));
		}
	}

	/** A file's page starts where it was left; another file's page starts at its top. */
	private placePage(): void {
		const tab = this.explorer.activeTab();
		const path = tab?.kind === 'text' && this.explorer.formatted(tab.path) ? tab.path : null;
		if (path === this._page) {
			return;
		}
		this._page = path;
		const doc = this.elementRef?.shadowRoot?.querySelector<HTMLElement>('.doc');
		if (path && doc) {
			doc.scrollTop = this._pageTops.get(path) ?? 0;
		}
	}

	onCreate(): void {
		this.explorer.sync();
		void this.mount();
		// A code block's colours are classes of the editor's theme. After a change of theme (once the editor has taken it) they are asked for again.
		this._themeWatch = new MutationObserver(() => setTimeout(() => !this._gone && this.colourings++, 0));
		this._themeWatch.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
		// A run crashing (or its error being dismissed) marks the file on screen at once.
		effect(() => {
			this._runs.crashes();
			untracked(() => this.markCrashes());
		});
		// "2 min ago" keeps up with the clock.
		this._crashClock = window.setInterval(() => this.markCrashes(), 60_000);
		// Settings changes apply to the open editor at once.
		effect(() => {
			this._settings.settings();
			untracked(() => this.applySettings());
		});
	}

	/** The editor options that Settings > Editor controls. */
	private options(): Monaco.editor.IEditorOptions & Monaco.editor.IGlobalEditorOptions {
		const s = this._settings.settings();
		return {
			fontFamily: this._settings.font(),
			fontSize: s.fontSize,
			lineHeight: this._settings.lineHeightPx(),
			fontLigatures: s.ligatures,
			wordWrap: s.wordWrap ? 'on' : 'off',
			minimap: { enabled: s.minimap && this._roomy },
			lineNumbers: s.lineNumbers ? 'on' : 'off',
			stickyScroll: { enabled: s.stickyScroll },
			bracketPairColorization: { enabled: s.bracketColors },
			'semanticHighlighting.enabled': s.semanticColors,
			codeLens: s.codeLens,
			guides: { bracketPairs: s.bracketColors ? 'active' : false, indentation: true },
			renderWhitespace: s.whitespace,
			cursorBlinking: s.cursorBlink ? 'blink' : 'solid',
			detectIndentation: s.tabSize === 0,
			...(s.tabSize ? { tabSize: s.tabSize } : {}),
			rulers: this._settings.rulers(this._shown ? this.explorer.configFor(this._shown).maxLineLength : undefined),
		};
	}

	/** Indentation for the file on screen: `.editorconfig` first, then Settings' tab size, else what Monaco detected. */
	private indent(model: Monaco.editor.ITextModel | null, path: string | null): void {
		if (!model || !path) {
			return;
		}
		const ec = this.explorer.configFor(path);
		const size = ec.indentSize ?? ec.tabWidth ?? (this._settings.settings().tabSize || undefined);
		model.updateOptions({ ...(size ? { tabSize: size, indentSize: size } : {}), ...(ec.indentStyle ? { insertSpaces: ec.indentStyle === 'space' } : {}) });
	}

	/** Cmd/Ctrl+S: format first when Settings asks (the project's own formatter, else the language server's, else Monaco's), then save. */
	private async saveShown(): Promise<void> {
		const path = this._shown;
		const editor = this._editor;
		if (!path || !editor) {
			return;
		}
		if (this._settings.settings().formatOnSave) {
			try {
				// The project's Prettier, when it has one, is the formatter Monaco is about to pick.
				const model = editor.getModel();
				if (model) {
					await Injector.get(FormatterService).ready(model);
				}
				await editor.getAction('editor.action.formatDocument')?.run();
			} catch {
				/* no formatter for this language */
			}
		}
		if (this._shown === path) {
			await this.explorer.save(path);
		}
	}

	/**
	 * Decided from the editor's width alone (never from whether the minimap is showing), so it cannot flip back and forth.
	 * The minimap takes a little over a pixel per column of code it sits beside.
	 */
	private fitMinimap(info: Monaco.editor.EditorLayoutInfo, charWidth: number): void {
		const roomy = info.width >= info.contentLeft + info.verticalScrollbarWidth + MINIMAP_COLUMNS * (charWidth + 1.2);
		if (roomy !== this._roomy) {
			this._roomy = roomy;
			this._editor?.updateOptions({ minimap: { enabled: this._settings.settings().minimap && roomy } });
		}
	}

	private applySettings(): void {
		this._editor?.updateOptions(this.options());
		this.indent(this._editor?.getModel() ?? null, this._shown);
	}

	onRender(): void {
		this.placePage();
		void this.show();
	}

	/** The line a run crashed on gets a red marker and a "Crashed here" note, in the file on screen. */
	private markCrashes(): void {
		const editor = this._editor;
		const model = editor?.getModel();
		if (!editor || !model) {
			this._crashMarks?.clear();
			return;
		}
		const marks = this._runs.crashes().filter((c) => c.path === this._shown && c.line >= 1 && c.line <= model.getLineCount());
		const decorations = marks.map<Monaco.editor.IModelDeltaDecoration>((c) => ({
			range: { startLineNumber: c.line, startColumn: 1, endLineNumber: c.line, endColumn: model.getLineMaxColumn(c.line) },
			options: {
				isWholeLine: true,
				className: 'ms-crash-line',
				linesDecorationsClassName: 'ms-crash-gutter',
				// Program output decides the type's name: it is shown as text, cut short.
				after: { content: `Crashed here${c.type ? ` · ${c.type.slice(0, 60)}` : ''} · ${relativeTime(c.at)}`, inlineClassName: 'ms-crash-note' },
				hoverMessage: { value: c.summary.replace(/[\\`*_{}[\]()#+!<>|-]/g, '\\$&') },
			},
		}));
		if (this._crashMarks) {
			this._crashMarks.set(decorations);
		} else {
			this._crashMarks = editor.createDecorationsCollection(decorations);
		}
	}

	onDestroy(): void {
		this._gone = true;
		this._themeWatch?.disconnect();
		this._search.selection = null;
		window.clearInterval(this._crashClock);
		this._crashMarks = null;
		if (this._shown && this._editor) {
			this.explorer.saveView(this._shown, this._editor.saveViewState());
		}
		// Models belong to the store and outlive the editor; only the view goes.
		this._editor?.setModel(null);
		this._editor?.dispose();
		this._editor = null;
		if (this.elementRef?.shadowRoot) {
			releaseMonacoStyles(this.elementRef.shadowRoot);
		}
	}

	private async mount(): Promise<void> {
		let monaco: Awaited<ReturnType<typeof loadMonaco>>;
		try {
			monaco = await loadMonaco();
		} catch (e) {
			this.store.fail(e);
			return;
		}
		const root = this.elementRef?.shadowRoot;
		if (this._gone || !root) {
			return;
		}
		await adoptMonacoStyles(root);
		const host = root.querySelector<HTMLElement>('.host');
		if (this._gone || !host) {
			return;
		}
		const editor = monaco.editor.create(host, {
			model: null,
			automaticLayout: true,
			padding: { top: 6 },
			scrollBeyondLastLine: false,
			smoothScrolling: true,
			fixedOverflowWidgets: true,
			...this.options(),
		});
		// Cmd/Ctrl + = / - / 0: the editor's text size alone (the window's zoom is the View menu's).
		editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyMod.Alt | monaco.KeyCode.Equal, () => this._settings.nudgeFont(1));
		editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyMod.Alt | monaco.KeyCode.Minus, () => this._settings.nudgeFont(-1));
		editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyMod.Alt | monaco.KeyCode.Digit0, () => this._settings.nudgeFont(0));
		editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => void this.saveShown());
		editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyMod.Shift | monaco.KeyCode.KeyV, () => this.togglePage());
		this._editor = editor;
		// Find in files starts from what is selected here, when that is part of one line.
		this._search.selection = () => {
			const range = editor.getSelection();
			const text = range && !range.isEmpty() && range.startLineNumber === range.endLineNumber ? (editor.getModel()?.getValueInRange(range) ?? '') : '';
			return text.length <= 200 ? text : '';
		};
		// The minimap gives way when it would cost the code its columns.
		// `fontInfo` is typed `any`: a wrong name here reads as NaN and the minimap never comes back.
		const charWidth = (): number => Number((editor.getOption(monaco.editor.EditorOption.fontInfo) as Monaco.editor.FontInfo).typicalHalfwidthCharacterWidth) || 8;
		this.fitMinimap(editor.getLayoutInfo(), charWidth());
		editor.onDidLayoutChange((info) => this.fitMinimap(info, charWidth()));
		this.ready = true;
		void this.show();
	}

	/** Point the editor at the active file, keeping each file's scroll position and selection. */
	private async show(): Promise<void> {
		const editor = this._editor;
		if (!editor) {
			return;
		}
		const tab = this.explorer.activeTab();
		// A Markdown file shown as a page needs no editor, and so no model, until its text is asked for.
		const path = tab?.kind === 'text' && !this.explorer.formatted(tab.path) ? tab.path : null;
		if (path === this._shown) {
			return;
		}
		if (this._shown) {
			this.explorer.saveView(this._shown, editor.saveViewState());
		}
		this._shown = path;
		const token = ++this._token;
		const model = path ? await this.explorer.model(path) : null;
		if (token !== this._token || this._gone) {
			return;
		}
		editor.setModel(model);
		this.indent(model, path);
		editor.updateOptions({ rulers: this.options().rulers });
		const view = path ? this.explorer.view(path) : null;
		if (view) {
			editor.restoreViewState(view);
		}
		this.markCrashes();
	}

	showChanges(path: string): void {
		this.store.setTab('changes');
		this.store.selectFile(path);
	}
}
