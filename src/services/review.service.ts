/**
 * Runs a review (`shared/review.ts`): the passes side by side, each a read-only question to Claude in
 * the checkout under review, then one more question that checks what they raised against the code.
 * Both the review from Changes and History and a task's Review step go through here, so both get
 * the passes, the check, and the checks the review has learned from what it missed.
 *
 * A pass that fails or answers in a form nobody can read does not sink the review: the others
 * count, and the result says which one was silent. Only when none answered is there no review.
 */
import { Injectable, Injector } from '@melodicdev/core/injection';
import { AiService, type Ask } from './ai.service';
import { MODELS, REVIEW_TOOLS, parseReview, parseVerdicts, reviewPrompt, reviewVerifyPrompt, type Finding, type PromptLesson, type ReviewInput } from './ai-prompts';
import { ReviewMemoryStore } from './review-memory.store';
import { PASSES, gather, judge, type Lesson, type PassId } from '../shared/review';

export interface ReviewOptions {
	input: ReviewInput;
	/** The repository under review: checks learned there go first. */
	repoId: string;
	/** Where to ask, when not the checkout on screen. */
	where?: { repoId: string; cwd: string };
	model?: string;
	/** Added to every question: what a task was asked to do, so that is not reported as a problem. */
	note?: string;
	/** What is going on, in a few words. */
	onProgress?: (text: string) => void;
	onCost?: (usd: number) => void;
	/** A review run again to learn from a miss: it is not counted, and proves nothing about the checks it used. */
	replay?: boolean;
	/** Checks to hand out on top of the memory's (one being tried before it is kept), and ids to leave out. */
	extra?: Lesson[];
	without?: string[];
}

export interface PassResult {
	id: PassId;
	/** It answered with findings (possibly none). */
	ok: boolean;
	/** What it raised, and how much of that is in the result. */
	raised: number;
	kept: number;
	/** Why it has no answer, when it has none. */
	error: string;
}

export interface ReviewResult {
	summary: string;
	findings: Finding[];
	passes: PassResult[];
	/** The findings were checked against the code. False: the check failed, and they are as the passes raised them. */
	checked: boolean;
	/** Candidates the check threw out. */
	dropped: number;
}

export interface ReviewRun {
	/** Rejects when no pass answered (an `UnreadableReview` when they did answer, but not with findings) or it was stopped. */
	result: Promise<ReviewResult>;
	cancel(): void;
}

/** Claude answered every pass, and none of the answers was a list of findings. */
export class UnreadableReview extends Error {
	constructor(readonly raw: string) {
		super('Claude answered, but not with a list of findings.');
	}
}

/** The passes that gave no answer, by their names, for a line that says so. */
export function silentPasses(passes: PassResult[]): string[] {
	return passes.filter((p) => !p.ok).map((p) => PASSES.find((x) => x.id === p.id)?.name ?? p.id);
}

@Injectable()
export class ReviewService {
	private get ai(): AiService {
		return Injector.get(AiService);
	}
	private get memory(): ReviewMemoryStore {
		return Injector.get(ReviewMemoryStore);
	}

	run(options: ReviewOptions): ReviewRun {
		const asks = new Set<Ask>();
		let stopped = false;
		const ask = (prompt: string, onText?: (soFar: string) => void): Promise<string> => {
			if (stopped) {
				return Promise.reject(new Error('Stopped.'));
			}
			const a = this.ai.ask({ prompt, tools: REVIEW_TOOLS, model: options.model ?? MODELS.review, where: options.where, onText, onCost: options.onCost });
			asks.add(a);
			return a.result.finally(() => asks.delete(a));
		};
		return {
			result: this.go(options, ask, () => stopped),
			cancel: () => {
				stopped = true;
				for (const a of [...asks]) {
					a.cancel();
				}
			},
		};
	}

	private async go(options: ReviewOptions, ask: (prompt: string, onText?: (soFar: string) => void) => Promise<string>, stopped: () => boolean): Promise<ReviewResult> {
		await this.memory.loaded;
		const note = options.note ?? '';
		const files = options.input.files.map((f) => f.path);
		// The checks each pass is handed, with one label per check across all of them.
		const labels = new Map<string, string>();
		const handed = new Map<PassId, PromptLesson[]>();
		for (const pass of PASSES) {
			const own = [...(options.extra ?? []).filter((l) => l.pass === pass.id || l.pass === 'all'), ...this.memory.lessonsFor(options.repoId, pass.id).filter((l) => !options.without?.includes(l.id))];
			handed.set(pass.id, own.map((l) => ({ label: labels.get(l.id) ?? labels.set(l.id, `L${labels.size + 1}`).get(l.id)!, text: l.text })));
		}
		const idOf = new Map([...labels].map(([id, label]) => [label, id]));

		// What Claude says before its answer (it may look at files first); the answer itself is JSON, not for showing.
		const chatter = (pass: string) => (soFar: string) => {
			const last = soFar.trim().split(/\n{2,}/).pop() ?? '';
			if (last && !/^[`{[]/.test(last)) {
				options.onProgress?.(`${pass}: ${last}`.slice(0, 240));
			}
		};
		options.onProgress?.(`${PASSES.length} readers are going through the change, each with one part of it.`);
		let unreadable = '';
		let failure: unknown = null;
		const read = await Promise.all(
			PASSES.map(async (pass): Promise<{ result: PassResult; findings: Finding[]; summary: string }> => {
				try {
					const answer = await ask(reviewPrompt(options.input, { pass: pass.id, lessons: handed.get(pass.id) }) + note, chatter(pass.name));
					const review = parseReview(answer, files);
					if (!review) {
						unreadable ||= answer.trim();
						return { result: { id: pass.id, ok: false, raised: 0, kept: 0, error: 'It answered in a form that could not be read.' }, findings: [], summary: '' };
					}
					return { result: { id: pass.id, ok: true, raised: review.findings.length, kept: 0, error: '' }, findings: review.findings, summary: review.summary };
				} catch (e) {
					failure ??= e;
					return { result: { id: pass.id, ok: false, raised: 0, kept: 0, error: (e instanceof Error ? e.message : String(e)).slice(0, 300) }, findings: [], summary: '' };
				}
			})
		);
		if (stopped()) {
			throw new Error('Stopped.');
		}
		if (!read.some((r) => r.result.ok)) {
			throw unreadable ? new UnreadableReview(unreadable) : failure instanceof Error ? failure : new Error(String(failure ?? 'The review did not answer.'));
		}
		// A finding names its check by the label the prompt gave it; from here on by the check's id.
		const named = (f: Finding): Finding => {
			const { lesson, ...rest } = f;
			const id = lesson ? idOf.get(lesson) : undefined;
			return id ? { ...rest, lesson: id } : rest;
		};
		const candidates = gather(read.map((r) => ({ pass: r.result.id, findings: r.findings.map(named) })));
		let summary = read.find((r) => r.result.id === 'diff' && r.summary)?.summary ?? read.find((r) => r.summary)?.summary ?? '';
		let findings = judge(candidates, []).findings;
		let checked = false;
		let dropped = 0;
		if (candidates.length) {
			options.onProgress?.(`Checking ${candidates.length === 1 ? 'the one finding' : `${candidates.length} findings`} against the code.`);
			try {
				const verdicts = parseVerdicts(await ask(reviewVerifyPrompt(options.input, candidates, note), chatter('Check')));
				if (verdicts) {
					const judged = judge(candidates, verdicts.verdicts);
					findings = judged.findings;
					dropped = judged.dropped.length;
					checked = true;
					summary = verdicts.summary || summary;
				}
			} catch (e) {
				if (stopped()) {
					throw e;
				}
				// The check failing leaves the findings as they were raised, which the result says.
			}
		} else {
			checked = true; // nothing to check
		}
		const passes = read.map((r) => ({ ...r.result, kept: findings.filter((f) => f.by?.includes(r.result.id)).length }));
		if (!options.replay) {
			this.memory.record({ passes: passes.map((p) => ({ id: p.id, ok: p.ok, raised: p.raised, kept: p.kept })), lessons: [...labels.keys()], hits: findings.flatMap((f) => (f.lesson ? [f.lesson] : [])), dropped });
		}
		return { summary, findings, passes, checked, dropped };
	}
}
