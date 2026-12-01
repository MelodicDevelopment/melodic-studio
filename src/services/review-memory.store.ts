/**
 * What the review remembers (`shared/review.ts`), kept in a file of the app's data folder, and how
 * it learns from a miss.
 *
 * A miss is a problem that got past a review and was found afterwards. Learning from one runs the
 * review again on the commit that was reviewed then (a checkout of the review's own, `review.rs`):
 * if the review as it is now finds it, nothing more is needed. If not, Claude reads the code and
 * writes a check for the kind of problem it was, the review is run once more with that check, and
 * the check is kept as proven when that run finds the problem. Two wordings are tried at most.
 * Everything here costs what several reviews cost, which is why it only starts on a click.
 */
import { Injectable, Injector } from '@melodicdev/core/injection';
import { signal } from '@melodicdev/core/signals';
import { ToastService } from '@melodicdev/components/toast';
import { DialogService } from '@melodicdev/components/dialog';
import { AiService, type Ask } from './ai.service';
import { BackendService, asAppError } from './backend.service';
import { RepoStore } from './repo.store';
import { REVIEW_TOOLS, MODELS, parseLearned, parseMatch, reviewLearnPrompt, reviewMatchPrompt, type Finding, type PromptLesson, type ReviewInput } from './ai-prompts';
import { ReviewService, type ReviewRun } from './review.service';
import { catchRate, emptyMemory, lessonsFor, readMemory, recorded, type Lesson, type Miss, type PassId, type ReviewMemory, type ReviewRecord } from '../shared/review';

/** Wordings of a check tried before one that did not work is kept as it is. */
const TRIES = 2;

export interface NewMiss {
	repoId: string;
	repo: string;
	text: string;
	branch: string;
	/** The commits the review covered. Empty when not known: a check is then written from the words alone. */
	base: string;
	head: string;
}

/** What the "Something got past the review" dialog opens with. */
export interface MissDraft {
	repoId: string;
	repo: string;
	branch: string;
	/** What was found, when it is known already (a message passed on to an agent). */
	text: string;
	/** An agent's worktree and the commit its work started from. Null: the checkout on screen, as far as its pull request reaches. */
	tree: { cwd: string; base: string } | null;
}

@Injectable()
export class ReviewMemoryStore {
	readonly memory = signal<ReviewMemory>(emptyMemory());
	/** The miss being written down in the dialog. */
	readonly draft = signal<MissDraft | null>(null);
	/** The miss being learned from, and what is going on, in words. */
	readonly learning = signal<string | null>(null);
	readonly progress = signal('');

	/** Resolves once what was saved has been read. Reviews wait for it: the first one after a start has its checks too. */
	readonly loaded: Promise<void>;
	private _writing: Promise<void> = Promise.resolve();
	private _waiting: string | null = null;
	private _failed = false;
	private _run = 0;
	private _ask: Ask | null = null;
	private _review: ReviewRun | null = null;

	private get backend(): BackendService {
		return Injector.get(BackendService);
	}
	private get toast(): ToastService {
		return Injector.get(ToastService);
	}

	constructor() {
		this.loaded = this.backend.reviewMemoryLoad().then(
			(saved) => this.memory.set(readMemory(saved)),
			() => undefined // nothing to read is the same as nothing learned yet
		);
	}

	/** The new memory. One write at a time; a change made meanwhile is written when that one is done. */
	private set(next: ReviewMemory): void {
		this.memory.set(next);
		const first = this._waiting === null;
		this._waiting = JSON.stringify(next);
		if (!first) {
			return;
		}
		this._writing = this._writing.then(async () => {
			const text = this._waiting ?? '';
			this._waiting = null;
			try {
				await this.backend.reviewMemorySave(text);
				this._failed = false;
			} catch (e) {
				// Said once, and again only after a write has worked in between.
				if (!this._failed) {
					this._failed = true;
					this.toast.error('What the review learns is not being saved', asAppError(e).message.slice(0, 300));
				}
			}
		});
	}

	/** Everything written so far is on disk (for tests, and before the window goes). */
	flushed(): Promise<void> {
		return this._writing;
	}

	lessonsFor(repoId: string, pass: PassId): Lesson[] {
		return lessonsFor(this.memory(), repoId, pass);
	}

	/** A review has run: how each pass did, which checks it was handed and which found something. */
	record(run: ReviewRecord): void {
		this.set(recorded(this.memory(), run));
	}

	rate(): { caught: number; tested: number; total: number } {
		return catchRate(this.memory());
	}

	// ---- misses ------------------------------------------------------------------

	/** Open the dialog that writes a miss down: what was found, and the commit whoever found it was looking at. */
	report(draft: MissDraft): void {
		this.draft.set(draft);
		Injector.get(DialogService).open('review-miss' as Parameters<DialogService['open']>[0]);
	}

	addMiss(input: NewMiss): Miss {
		const miss: Miss = { id: crypto.randomUUID(), at: Date.now(), repoId: input.repoId, repo: input.repo, text: input.text.trim().slice(0, 6000), branch: input.branch, base: input.base, head: input.head, state: 'new', lesson: null, note: '', tested: null, cost: 0 };
		this.set({ ...this.memory(), misses: [miss, ...this.memory().misses] });
		return miss;
	}

	removeMiss(id: string): void {
		if (this.learning() === id) {
			this.stop();
		}
		const m = this.memory();
		this.set({ ...m, misses: m.misses.filter((x) => x.id !== id), lessons: m.lessons.map((l) => (l.miss === id ? { ...l, miss: null } : l)) });
	}

	/** Take a check out of the reviews, or put it back. It stays in the list either way. */
	retire(id: string, retired: boolean): void {
		const m = this.memory();
		this.set({ ...m, lessons: m.lessons.map((l) => (l.id === id ? { ...l, retired, runs: retired ? l.runs : 0 } : l)) });
	}

	removeLesson(id: string): void {
		const m = this.memory();
		this.set({ ...m, lessons: m.lessons.filter((l) => l.id !== id), misses: m.misses.map((x) => (x.lesson === id ? { ...x, lesson: null } : x)) });
	}

	private patchMiss(id: string, change: Partial<Miss>): void {
		const m = this.memory();
		this.set({ ...m, misses: m.misses.map((x) => (x.id === id ? { ...x, ...change } : x)) });
	}

	/** Stop learning. The miss stays, to be learned from another time. */
	stop(): void {
		const id = this.learning();
		this._run++;
		this._ask?.cancel();
		this._review?.cancel();
		this._ask = null;
		this._review = null;
		this.learning.set(null);
		this.progress.set('');
		if (id) {
			this.patchMiss(id, { state: 'new', note: 'Stopped before it was done.' });
		}
	}

	/**
	 * Learn from a miss: run the review again where it missed, write a check if it still does, and see
	 * that the check works. One at a time. Ends with the miss in a state that says how it went.
	 */
	async learn(id: string): Promise<void> {
		await this.loaded;
		const miss = this.memory().misses.find((m) => m.id === id);
		if (!miss) {
			return;
		}
		if (this.learning()) {
			this.toast.info('Already learning from another one', 'Wait for it to finish, or stop it first.');
			return;
		}
		const run = ++this._run;
		const live = (): boolean => run === this._run;
		this.learning.set(id);
		this.patchMiss(id, { state: 'learning', note: '' });
		let cost = miss.cost;
		const spent = (usd: number): void => {
			cost += usd;
		};
		const say = (text: string): void => {
			if (live()) {
				this.progress.set(text);
			}
		};
		const end = (change: Partial<Miss>): void => {
			if (!live()) {
				return;
			}
			this.patchMiss(id, { tested: Date.now(), cost, ...change });
			const said: Partial<Record<Miss['state'], [variant: 'success' | 'warning' | 'info', title: string]>> = {
				caught: ['success', change.lesson ? 'The review learned a check, and now finds it' : 'The review as it is now finds it'],
				missed: ['warning', 'The review still misses it'],
				untested: ['info', 'A check was written, but could not be tried'],
				disputed: ['warning', 'Claude could not find that problem in the code'],
			};
			const say = change.state ? said[change.state] : undefined;
			if (say) {
				this.toast.show({ variant: say[0], title: say[1], message: change.note ?? '', duration: 9000 });
			}
		};
		let tree: string | null = null;
		try {
			if (!miss.base || !miss.head) {
				// No commits to run it on: a check from the words alone, which nothing can prove.
				say('Writing a check from the report');
				const learned = await this.learned(miss, null, { files: [], diff: '(the change is not known)', truncated: false, found: [] }, '', spent);
				if (!live()) {
					return;
				}
				if (!learned) {
					end({ state: 'new', note: 'Claude did not answer with a check. Try again.' });
				} else if (!learned.real) {
					end({ state: 'disputed', note: learned.why });
				} else {
					end({ state: 'untested', lesson: this.keep(miss, learned, null), note: learned.why });
				}
				return;
			}
			say('Checking out the commit that was reviewed');
			tree = await this.backend.reviewReplayOpen(miss.repoId, miss.head);
			const where = { repoId: miss.repoId, cwd: tree };
			const { text, ...range } = await this.backend.pipelineReviewDiff(miss.repoId, tree, miss.base);
			if (!live()) {
				return;
			}
			if (!range.files.length || !text.trim()) {
				end({ state: 'new', note: 'Nothing changed between those two commits, so there is nothing to review again.' });
				return;
			}
			const input: ReviewInput = { scope: 'branch', branch: miss.branch || 'the branch', against: range.against, commits: range.commits, files: range.files, diff: text, truncated: range.truncated };
			const again = async (extra: Lesson[], without: string[], what: string): Promise<{ findings: Finding[]; caught: boolean }> => {
				say(what);
				this._review = Injector.get(ReviewService).run({ input, repoId: miss.repoId, where, replay: true, extra, without, onCost: spent, onProgress: (t) => say(`${what}: ${t}`) });
				const result = await this._review.result;
				this._review = null;
				say('Comparing what it found with the report');
				return { findings: result.findings, caught: await this.matches(miss.text, result.findings, where, spent) };
			};

			// 1. The review as it is now: it may have learned this already, or simply be better than the one that missed.
			let last = await again([], [], 'Reviewing that commit again, as the review is now');
			if (!live()) {
				return;
			}
			if (last.caught) {
				end({ state: 'caught', lesson: null, note: 'The review as it is now finds this.' });
				return;
			}
			// 2. A check for it, tried on the same commit.
			let failed = '';
			let kept: { lesson: Lesson; replaces: string | null; why: string } | null = null;
			for (let n = 0; n < TRIES; n++) {
				say(n ? 'Writing a sharper check' : 'Reading the code to see why it was missed');
				const learned = await this.learned(miss, where, { files: range.files, diff: text, truncated: range.truncated, found: last.findings }, failed, spent);
				if (!live()) {
					return;
				}
				if (!learned) {
					break;
				}
				if (!learned.real) {
					end({ state: 'disputed', note: learned.why });
					return;
				}
				const replaces = learned.covers ? (this.labelled(miss.repoId).find((l) => l.label === learned.covers)?.id ?? null) : null;
				const lesson: Lesson = { id: crypto.randomUUID(), text: learned.check, pass: learned.pass, repoId: miss.repoId, repo: miss.repo, miss: miss.id, added: Date.now(), proven: false, runs: 0, hits: 0, retired: false };
				kept = { lesson, replaces, why: learned.why };
				last = await again([lesson], replaces ? [replaces] : [], n ? 'Reviewing again with the sharper check' : 'Reviewing again with the new check');
				if (!live()) {
					return;
				}
				if (last.caught) {
					break;
				}
				failed = learned.check;
			}
			if (!kept) {
				end({ state: 'missed', note: 'The review still misses this, and Claude did not answer with a check for it. Try again.' });
				return;
			}
			const { replaces, why } = kept;
			const lesson = { ...kept.lesson, proven: last.caught };
			const m = this.memory();
			// A check it sharpens gives way to it.
			this.set({ ...m, lessons: [lesson, ...m.lessons.filter((l) => l.id !== replaces)] });
			end({ state: last.caught ? 'caught' : 'missed', lesson: lesson.id, note: last.caught ? why : `${why} A check was written, but the review still did not find this with it.`.trim() });
		} catch (e) {
			if (live()) {
				this.patchMiss(id, { state: 'new', cost, note: `Learning from it did not finish: ${asAppError(e).message.slice(0, 300)}` });
			}
		} finally {
			if (tree) {
				await this.backend.reviewReplayClose(miss.repoId, tree).catch(() => undefined);
			}
			if (live()) {
				this._ask = null;
				this._review = null;
				this.learning.set(null);
				this.progress.set('');
			}
		}
	}

	/** The checks a review in `repoId` hands out, each with the label a prompt names it by. */
	labelled(repoId: string): (PromptLesson & { id: string })[] {
		const seen = new Map<string, Lesson>();
		for (const pass of ['diff', 'state', 'reach'] as PassId[]) {
			for (const l of this.lessonsFor(repoId, pass)) {
				seen.set(l.id, l);
			}
		}
		return [...seen.values()].map((l, i) => ({ id: l.id, label: `L${i + 1}`, text: l.text }));
	}

	private async learned(miss: Miss, where: { repoId: string; cwd: string } | null, change: { files: ReviewInput['files']; diff: string; truncated: boolean; found: Finding[] }, failed: string, spent: (usd: number) => void): Promise<ReturnType<typeof parseLearned>> {
		this._ask = Injector.get(AiService).ask({
			prompt: reviewLearnPrompt({ miss: miss.text, ...change, lessons: this.labelled(miss.repoId), failed: failed || undefined }),
			tools: where ? REVIEW_TOOLS : [],
			model: MODELS.review,
			// With no commit to stand on it reads nothing: the repository's own folder is only where Claude Code starts.
			where: where ?? { repoId: miss.repoId, cwd: Injector.get(RepoStore).app()?.repos.find((r) => r.id === miss.repoId)?.path ?? '' },
			onCost: spent,
		});
		const answer = await this._ask.result;
		this._ask = null;
		return parseLearned(answer);
	}

	/** A check written with no commit to try it on: kept, never proven. */
	private keep(miss: Miss, learned: NonNullable<ReturnType<typeof parseLearned>>, proven: boolean | null): string {
		const lesson: Lesson = { id: crypto.randomUUID(), text: learned.check, pass: learned.pass, repoId: miss.repoId, repo: miss.repo, miss: miss.id, added: Date.now(), proven, runs: 0, hits: 0, retired: false };
		const m = this.memory();
		this.set({ ...m, lessons: [lesson, ...m.lessons] });
		return lesson.id;
	}

	private async matches(report: string, findings: Finding[], where: { repoId: string; cwd: string }, spent: (usd: number) => void): Promise<boolean> {
		if (!findings.length) {
			return false;
		}
		this._ask = Injector.get(AiService).ask({ prompt: reviewMatchPrompt(report, findings), model: 'haiku', where, onCost: spent });
		const answer = await this._ask.result;
		this._ask = null;
		return parseMatch(answer, findings.length)?.caught === true;
	}
}

export const reviewMemory = (): ReviewMemoryStore => Injector.get(ReviewMemoryStore);
