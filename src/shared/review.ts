/**
 * A review is several readers and a check. Each reader (a pass) has one part of the job: the changed
 * lines themselves, what the change starts and must later undo, who calls it and what goes around it.
 * What they raise is then checked against the code by another reader before anyone sees it, so a
 * pass can report what it has good reason to believe instead of staying silent.
 *
 * It also learns. A problem that got past a review and was found afterwards (a coworker's comment on
 * the pull request) is a miss: the review is run again on the commit that was reviewed, a check is
 * written for the kind of problem it was, and the review is run once more to see that the check finds
 * it. Checks that proved themselves go into every later review; ones that never find anything retire.
 *
 * This module is the part with no side effects: the passes, how their findings become one list, and
 * the memory (lessons, misses, how each pass does). `services/review.service.ts` runs a review,
 * `services/review-memory.store.ts` keeps the memory and learns.
 */
import type { Finding, Severity } from '../services/ai-prompts.ts';

export type PassId = 'diff' | 'state' | 'reach';

export interface Pass {
	id: PassId;
	/** For people: a row in Settings, a line in the evidence. */
	name: string;
	/** What it is doing, for the line under "Reviewing". */
	doing: string;
}

export const PASSES: Pass[] = [
	{ id: 'diff', name: 'The change itself', doing: 'Reading the changed lines' },
	{ id: 'state', name: 'State and timing', doing: 'Following what the change starts and must undo' },
	{ id: 'reach', name: 'Callers and ways around', doing: 'Following callers and ways around the change' },
];

export function passName(id: string): string {
	return PASSES.find((p) => p.id === id)?.name ?? id;
}

const ORDER: Severity[] = ['bug', 'risk', 'nit'];

function sorted(findings: Finding[]): Finding[] {
	return [...findings].sort((a, b) => ORDER.indexOf(a.severity) - ORDER.indexOf(b.severity) || a.file.localeCompare(b.file) || (a.line ?? 0) - (b.line ?? 0));
}

function words(text: string): Set<string> {
	return new Set(text.toLowerCase().match(/[a-z_$][a-z0-9_$]{3,}/g) ?? []);
}

/** How much of the smaller set of words the two texts share, 0 to 1. */
function overlap(a: string, b: string): number {
	const [x, y] = [words(a), words(b)];
	const small = Math.min(x.size, y.size);
	return small ? [...x].filter((w) => y.has(w)).length / small : 0;
}

function joined(into: Finding, other: Finding): Finding {
	const by = [...new Set([...(into.by ?? []), ...(other.by ?? [])])];
	const severity = ORDER.indexOf(other.severity) < ORDER.indexOf(into.severity) ? other.severity : into.severity;
	return { ...into, severity, by, lesson: into.lesson ?? other.lesson };
}

/**
 * What the passes raised, as one list of candidates. Two passes that name the same line of the same
 * file in much the same words mean one thing; anything less sure is left for the check to pair up.
 */
export function gather(lists: { pass: PassId; findings: Finding[] }[]): Finding[] {
	const out: Finding[] = [];
	for (const { pass, findings } of lists) {
		for (const found of findings) {
			const f: Finding = { ...found, by: [pass] };
			const at = out.findIndex((o) => o.file === f.file && o.line !== null && o.line === f.line && overlap(`${o.title} ${o.detail}`, `${f.title} ${f.detail}`) >= 0.4);
			if (at >= 0) {
				out[at] = joined(out[at], f);
			} else {
				out.push(f);
			}
		}
	}
	return out;
}

export type VerdictWord = 'real' | 'unsure' | 'wrong' | 'same';

export interface Verdict {
	/** The candidate's number, from 1. */
	n: number;
	verdict: VerdictWord;
	/** `same`: the candidate it repeats. */
	as: number | null;
	/** A corrected severity, when the check gave one. */
	severity: Severity | null;
	why: string;
}

export interface Judged {
	findings: Finding[];
	/** Candidates the check threw out, with its reason as the detail's last line. */
	dropped: Finding[];
}

/**
 * The candidates after the check. Wrong ones go; a repeat is folded into the one it repeats (and goes
 * with it); one the check could not settle stays as a risk at most; one it had nothing to say about
 * stays as it was raised.
 */
export function judge(candidates: Finding[], verdicts: Verdict[]): Judged {
	const of = new Map<number, Verdict>();
	for (const v of verdicts) {
		if (v.n >= 1 && v.n <= candidates.length && !of.has(v.n)) {
			of.set(v.n, v);
		}
	}
	// Where each candidate ends up: itself, or the one it repeats, followed to its end. Verdicts that
	// repeat each other in a circle end at the first of them, so that one of the circle is kept.
	const target = (n: number): number => {
		const seen = [n];
		for (;;) {
			const at = seen[seen.length - 1];
			const v = of.get(at);
			if (!v || v.verdict !== 'same' || v.as === null || v.as < 1 || v.as > candidates.length) {
				return at;
			}
			if (seen.includes(v.as)) {
				return Math.min(...seen.slice(seen.indexOf(v.as)));
			}
			seen.push(v.as);
		}
	};
	const kept = new Map<number, Finding>();
	const dropped: Finding[] = [];
	candidates.forEach((c, i) => {
		const n = i + 1;
		const v = of.get(n);
		if (v?.verdict === 'wrong') {
			dropped.push({ ...c, detail: v.why ? `${c.detail}\nThrown out: ${v.why}`.trim() : c.detail });
		} else if (v?.verdict === 'real') {
			kept.set(n, { ...c, severity: v.severity ?? c.severity, checked: true });
		} else if (v?.verdict === 'unsure') {
			kept.set(n, { ...c, severity: c.severity === 'bug' ? 'risk' : c.severity, checked: false });
		} else if (v?.verdict !== 'same' || target(n) === n) {
			kept.set(n, { ...c });
		}
	});
	candidates.forEach((c, i) => {
		const n = i + 1;
		if (of.get(n)?.verdict !== 'same') {
			return;
		}
		const to = target(n);
		const into = kept.get(to);
		if (to !== n && into) {
			kept.set(to, { ...joined(into, c), severity: into.severity });
		} else if (to !== n) {
			dropped.push(c); // it repeats one that was thrown out
		}
	});
	return { findings: sorted([...kept.values()]), dropped };
}

// ---- what the review remembers ------------------------------------------------

/** A check learned from a miss, added to the instructions of the pass it belongs to. */
export interface Lesson {
	id: string;
	/** The check, as the reviewers read it. Written by Claude from a miss: shown as text only. */
	text: string;
	pass: PassId | 'all';
	/** The repository it was learned in: its checks go first there. */
	repoId: string;
	repo: string;
	/** The miss it came from. */
	miss: string | null;
	added: number;
	/** Run again on the commit that was missed, with this check: did the review find it? Null: never run. */
	proven: boolean | null;
	/** Reviews it has been part of, and the findings it led to that held. */
	runs: number;
	hits: number;
	/** No longer handed to the reviewers: it never found anything. Kept for the record. */
	retired: boolean;
}

/**
 * new: written down, nothing done yet. learning: being worked on now. caught: the review as it is
 * finds it on the commit that was missed. missed: it still does not. untested: a check was written
 * from the words alone, with no commit to run it on. disputed: Claude read the code and could not
 * find the problem.
 */
export type MissState = 'new' | 'learning' | 'caught' | 'missed' | 'untested' | 'disputed';

/** A problem that got past a review and was found afterwards. */
export interface Miss {
	id: string;
	at: number;
	repoId: string;
	repo: string;
	/** What was found, in the finder's words. Text only. */
	text: string;
	branch: string;
	/** The commits the review covered: from where the work started to what the finder saw. Empty: not known. */
	base: string;
	head: string;
	state: MissState;
	lesson: string | null;
	/** Why it was missed, or what went wrong learning from it. From Claude or a program: text only. */
	note: string;
	/** When it was last run again. */
	tested: number | null;
	/** What learning from it cost, in dollars. */
	cost: number;
}

export interface PassStats {
	/** Reviews it took part in, and the ones where it gave no usable answer. */
	runs: number;
	failed: number;
	/** Findings it raised, and how many of them the check let through. */
	raised: number;
	kept: number;
}

export interface ReviewMemory {
	version: 1;
	lessons: Lesson[];
	misses: Miss[];
	passes: Record<PassId, PassStats>;
	/** Reviews run, and candidates the check threw out. */
	reviews: number;
	dropped: number;
}

/** A check with no finding to its name after this many reviews, and never proven, is retired. */
export const RETIRE_AFTER = 25;
/** Checks handed to one pass at most: every one costs the reviewer attention. */
export const MAX_LESSONS = 8;

const noStats = (): PassStats => ({ runs: 0, failed: 0, raised: 0, kept: 0 });

export function emptyMemory(): ReviewMemory {
	return { version: 1, lessons: [], misses: [], passes: { diff: noStats(), state: noStats(), reach: noStats() }, reviews: 0, dropped: 0 };
}

const text = (v: unknown, max = 4000): string => (typeof v === 'string' ? v.slice(0, max) : '');
const count = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);
const PASS_IDS = PASSES.map((p) => p.id);
const MISS_STATES: MissState[] = ['new', 'learning', 'caught', 'missed', 'untested', 'disputed'];

/** The memory as it was saved. Anything unreadable in it is left out, never a reason to lose the rest. */
export function readMemory(saved: string | null | undefined): ReviewMemory {
	const memory = emptyMemory();
	let json: unknown = null;
	try {
		json = saved ? JSON.parse(saved) : null;
	} catch {
		return memory;
	}
	if (!json || typeof json !== 'object') {
		return memory;
	}
	const root = json as Record<string, unknown>;
	for (const raw of Array.isArray(root.lessons) ? (root.lessons as Record<string, unknown>[]) : []) {
		if (!raw || typeof raw !== 'object' || !text(raw.id) || !text(raw.text).trim()) {
			continue;
		}
		const pass = PASS_IDS.find((p) => p === raw.pass) ?? 'all';
		memory.lessons.push({ id: text(raw.id, 80), text: text(raw.text, 1200).trim(), pass, repoId: text(raw.repoId, 200), repo: text(raw.repo, 200), miss: text(raw.miss, 80) || null, added: count(raw.added), proven: typeof raw.proven === 'boolean' ? raw.proven : null, runs: count(raw.runs), hits: count(raw.hits), retired: raw.retired === true });
	}
	for (const raw of Array.isArray(root.misses) ? (root.misses as Record<string, unknown>[]) : []) {
		if (!raw || typeof raw !== 'object' || !text(raw.id) || !text(raw.text).trim()) {
			continue;
		}
		const state = MISS_STATES.find((s) => s === raw.state) ?? 'new';
		// Nothing is being learned in an app that has just started: what was going when it closed starts over.
		memory.misses.push({ id: text(raw.id, 80), at: count(raw.at), repoId: text(raw.repoId, 200), repo: text(raw.repo, 200), text: text(raw.text, 6000).trim(), branch: text(raw.branch, 300), base: text(raw.base, 64), head: text(raw.head, 64), state: state === 'learning' ? 'new' : state, lesson: text(raw.lesson, 80) || null, note: text(raw.note, 1200), tested: count(raw.tested) || null, cost: count(raw.cost) });
	}
	const passes = (root.passes ?? {}) as Record<string, Record<string, unknown>>;
	for (const id of PASS_IDS) {
		const p = passes[id];
		if (p && typeof p === 'object') {
			memory.passes[id] = { runs: count(p.runs), failed: count(p.failed), raised: count(p.raised), kept: count(p.kept) };
		}
	}
	memory.reviews = count(root.reviews);
	memory.dropped = count(root.dropped);
	return memory;
}

/**
 * The checks a pass is handed for a review in `repoId`: ones learned there first, proven ones before
 * the rest, then the ones that have found most, newest first. Retired ones never.
 */
export function lessonsFor(memory: ReviewMemory, repoId: string, pass: PassId, max = MAX_LESSONS): Lesson[] {
	const rank = (l: Lesson): number => (l.repoId === repoId ? 4 : 0) + (l.proven === true ? 2 : 0) + (l.hits > 0 ? 1 : 0);
	return memory.lessons
		.filter((l) => !l.retired && (l.pass === pass || l.pass === 'all'))
		.sort((a, b) => rank(b) - rank(a) || b.hits - a.hits || b.added - a.added)
		.slice(0, max);
}

/** What one review did, for the memory. */
export interface ReviewRecord {
	passes: { id: PassId; ok: boolean; raised: number; kept: number }[];
	/** Ids of the checks the passes were handed, and of the ones a finding that held came from. */
	lessons: string[];
	hits: string[];
	dropped: number;
}

/** The memory after a review: how each pass did, which checks were used and which found something. */
export function recorded(memory: ReviewMemory, run: ReviewRecord): ReviewMemory {
	const passes = { ...memory.passes };
	for (const p of run.passes) {
		const was = passes[p.id] ?? noStats();
		passes[p.id] = { runs: was.runs + 1, failed: was.failed + (p.ok ? 0 : 1), raised: was.raised + p.raised, kept: was.kept + p.kept };
	}
	const shown = new Set(run.lessons);
	const lessons = memory.lessons.map((l) => {
		if (!shown.has(l.id)) {
			return l;
		}
		const next = { ...l, runs: l.runs + 1, hits: l.hits + run.hits.filter((h) => h === l.id).length };
		return { ...next, retired: next.retired || (next.proven !== true && next.hits === 0 && next.runs >= RETIRE_AFTER) };
	});
	return { ...memory, passes, lessons, reviews: memory.reviews + 1, dropped: memory.dropped + run.dropped };
}

/** How many of the misses that could be run again the review now finds. */
export function catchRate(memory: ReviewMemory): { caught: number; tested: number; total: number } {
	const tested = memory.misses.filter((m) => m.state === 'caught' || m.state === 'missed');
	return { caught: tested.filter((m) => m.state === 'caught').length, tested: tested.length, total: memory.misses.length };
}

/** The share of a pass's findings that held, in words; '' before it has raised any. */
export function heldOf(stats: PassStats): string {
	return stats.raised ? `${Math.round((stats.kept / stats.raised) * 100)}% held (${stats.kept} of ${stats.raised})` : '';
}

/** A miss in a few words, for a list. */
export function missWords(m: Miss): string {
	switch (m.state) {
		case 'learning':
			return 'Learning from it…';
		case 'caught':
			return m.lesson ? 'Caught now, with a new check' : 'Caught now, as the review is';
		case 'missed':
			return 'Still missed';
		case 'untested':
			return 'A check was written; not run again';
		case 'disputed':
			return 'Claude could not find it in the code';
		default:
			return 'Not learned from yet';
	}
}

/**
 * Whether a message to an agent reads like a problem someone else found in its work: a reviewer's
 * comment passed on. Only decides whether "Teach the review this" is offered under it; nothing is
 * learned without that click.
 */
export function looksLikeFeedback(message: string): boolean {
	const t = message.trim();
	// Someone else is named as the source, or it says it is a finding. "PR" and "review" alone are everyday words here.
	return t.length >= 80 && /\b(co-?workers?|colleagues?|reviewers?|feedback|comment(?:ed|s)?|qa|testers?|found (?:a|an|this|the) (?:bug|issue|problem))\b/i.test(t);
}
