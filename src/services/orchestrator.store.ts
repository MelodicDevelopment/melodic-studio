/**
 * The orchestrator: one agent per repository that tracks the jobs and never does the work. It can read the
 * code and use the tools of `orchestrator.rs`; this store answers those tools, keeps its cards, carries out
 * what the user presses, and tells it when a job stops.
 *
 * What it may not do is not left to its prompt. `start_job` and `request_approval` only make a card; `press`,
 * which only a button calls, is the one way a job starts or its work leaves the machine. The jobs it is told
 * of are read from the workers' sessions each time (`jobFacts`), so there is no second copy to go stale.
 */
import { Injectable, Injector } from '@melodicdev/core/injection';
import { ToastService } from '@melodicdev/components/toast';
import { AgentsStore, jobFacts, jobStateOf, stateOf, type AgentSession } from './agents.store';
import { BackendService, asAppError, type OrchestratorCall } from './backend.service';
import { PipelineStore } from './pipeline.store';
import { RepoStore } from './repo.store';
import { RULES_SEED, jobsText, orchestratorMessage, readBrief, type Card, type CardKind, type JobState, type Orchestration, type Queued } from '../shared/job';

export const RULES_FILE = '.studio/orchestrator.md';
/** Things that happen together (a click's outcome and the state it leads to) are told in one message. */
const TELL_AFTER_MS = 400;
/** A worker that has not reported back by now is said to have not. */
const BEGIN_WITHIN_MS = 60_000;
/** Settled cards kept on the session. */
const CARDS_KEPT = 30;

const ACTIONS: readonly CardKind[] = ['push', 'pull_request', 'merge', 'done'];

function today(): string {
	const d = new Date();
	return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

@Injectable()
export class OrchestratorStore {
	private _hooked = false;
	/** Each job's state as last seen, to notice when it stops. Memory only: what was so at the start is not news. */
	private readonly _seen = new Map<string, string>();
	private readonly _timers = new Map<string, ReturnType<typeof setTimeout>>();
	/** Jobs whose worker was started and has not reported back yet. */
	private readonly _beginning = new Map<string, ReturnType<typeof setTimeout>>();

	private get agents(): AgentsStore {
		return Injector.get(AgentsStore);
	}
	private get pipelines(): PipelineStore {
		return Injector.get(PipelineStore);
	}
	private get backend(): BackendService {
		return Injector.get(BackendService);
	}
	private get toast(): ToastService {
		return Injector.get(ToastService);
	}

	/** Start listening, once. */
	init(): void {
		if (this._hooked) {
			return;
		}
		this._hooked = true;
		const agents = this.agents;
		agents.orchestratorWire = (id, text) => this.wire(id, text);
		agents.turnEnded.set('orchestrator', (id, ok, stopped) => {
			if (ok && !stopped && agents.get(id)?.orchestration) {
				this.soon(id);
			}
		});
		void this.backend.listen<OrchestratorCall>('orchestrator-call', (call) => void this.answer(call));
		void agents.restored.then(() => {
			this.watch(agents.sessions(), true);
			agents.sessions.subscribe((sessions) => this.watch(sessions, false));
		});
	}

	// ---- reading ------------------------------------------------------------------

	/** The workers of an orchestrator, oldest first. */
	jobs(id: string): AgentSession[] {
		return this.agents.sessions().filter((s) => s.job?.orchestrator === id);
	}

	private job(id: string, name: unknown): AgentSession | null {
		const wanted = typeof name === 'string' ? name.trim().toLowerCase() : '';
		return this.jobs(id).filter((s) => s.job!.brief.name.toLowerCase() === wanted).at(-1) ?? null;
	}

	private state(id: string): Orchestration {
		return this.agents.get(id)?.orchestration ?? { cards: [], queue: [], rules: null };
	}

	private set(id: string, change: (o: Orchestration) => Orchestration): void {
		this.agents.amend(id, (s) => (s.orchestration ? { ...s, orchestration: change(s.orchestration) } : s));
	}

	private stateText(id: string): string {
		return jobsText(this.jobs(id).map(jobFacts), this.state(id).cards);
	}

	// ---- the user -------------------------------------------------------------------

	/** Show the open repository's orchestrator, made the first time. */
	open(): void {
		this.init();
		const repos = Injector.get(RepoStore);
		const s = this.agents.orchestrator(repos.repo()?.id ?? '');
		if (s) {
			repos.setTab('agents');
			this.agents.select(s.id);
		}
	}

	/** Its rules file in the Files tab, written first when there is none yet. */
	async openRules(id: string): Promise<void> {
		const s = this.agents.get(id);
		if (!s) {
			return;
		}
		try {
			await this.backend.orchestratorRules(s.repoId, RULES_SEED);
			await this.agents.openFile(s, RULES_FILE);
		} catch (e) {
			this.toast.error('Its rules could not be opened', asAppError(e).message.slice(0, 300));
		}
	}

	/** Something the user typed. It is sent now, or when the turn that is going ends. */
	say(id: string, text: string): void {
		this.queue(id, { from: 'you', text: text.trim() });
		void this.flush(id);
	}

	/** The user presses a card's button. The only way a job starts, or its work goes anywhere. */
	async press(id: string, cardId: string): Promise<void> {
		const card = this.state(id).cards.find((c) => c.id === cardId);
		if (!card || card.state !== 'waiting') {
			return;
		}
		this.card(id, cardId, { state: 'doing' });
		try {
			const result = card.kind === 'start' ? await this.startJob(id, card) : await this.carryOut(card);
			this.card(id, cardId, { state: 'done', result });
			// A start is worth a turn once the worker has reported in, or has not: `startJob` sees to both.
			this.queue(id, { from: 'studio', text: `The person approved: ${result}` });
			if (card.kind !== 'start') {
				this.soon(id);
			}
		} catch (e) {
			const why = asAppError(e).message.slice(0, 300);
			this.card(id, cardId, { state: 'failed', result: why });
			this.tell(id, `The person approved ${card.kind.replace('_', ' ')} for "${card.job}", and it failed: ${why}`);
		}
	}

	decline(id: string, cardId: string): void {
		const card = this.state(id).cards.find((c) => c.id === cardId);
		if (card?.state === 'waiting') {
			this.card(id, cardId, { state: 'declined', result: 'You said not now.' });
			// Not worth a turn of its own: it goes with the next message.
			this.queue(id, { from: 'studio', text: `The person said not now to: ${card.kind.replace('_', ' ')} "${card.job}". Do not ask again unless they bring it up.` });
		}
	}

	private card(id: string, cardId: string, change: Partial<Card>): void {
		this.set(id, (o) => ({ ...o, cards: o.cards.map((c) => (c.id === cardId ? { ...c, ...change } : c)) }));
	}

	private async startJob(id: string, card: Card): Promise<string> {
		const orchestrator = this.agents.get(id)!;
		const session = await this.pipelines.startJob(orchestrator.repoId, { orchestrator: id, brief: card.brief!, report: null });
		if (!session) {
			throw new Error('Its worker could not be started. Another one may have been starting: try again.');
		}
		this.card(id, card.id, { session });
		if (!this.agents.get(session)?.sessionId) {
			this._beginning.set(session, setTimeout(() => {
				if (this._beginning.delete(session)) {
					this.tell(id, `The worker for "${card.job}" was launched but has not reported in after a minute.`);
				}
			}, BEGIN_WITHIN_MS));
			this.watch(this.agents.sessions(), false); // it may have reported in while this was being written down
		}
		return `"${card.job}" was launched on ${this.agents.get(session)?.branch ?? 'its own branch'}. You are told when its worker reports in.`;
	}

	/** A push, a pull request, a merge or "done", for work that is still what the card was about. */
	private async carryOut(card: Card): Promise<string> {
		const s = card.session ? this.agents.get(card.session) : null;
		if (!s) {
			throw new Error('That job is no longer here.');
		}
		if (card.kind === 'done') {
			if (stateOf(s) === 'working') {
				throw new Error('It is working again: stop it first.');
			}
			this.agents.markDone(s.id);
			return `"${card.job}" is marked done. Its worktree and branch are still there.`;
		}
		const problem = this.notReady(s) ?? (s.pipeline?.checked?.head !== card.head ? 'The work has changed since this was asked for: look at it again.' : null);
		if (problem) {
			throw new Error(problem);
		}
		if (card.kind === 'push') {
			await this.backend.pipelinePush(s.repoId, s.cwd, card.head ?? '');
			this.agents.patchPipeline(s.id, (p) => ({ ...p, pushed: `Pushed ${s.branch ?? 'its branch'}, with your approval.` }));
			return `${s.branch} was pushed.`;
		}
		const own = this.pipelines.rules(s.id);
		const action = card.kind === 'merge' ? 'merge' : 'pr';
		const shipped = await this.pipelines.ship(s.id, 'you', { id: 'approval', name: 'Your approval', action, into: card.into || (own?.action === action ? own.into : ''), draft: own?.action === 'pr' && action === 'pr' ? own.draft : false, when: 'ask' });
		if (!shipped) {
			throw new Error(this.agents.get(s.id)?.pipeline?.note ?? 'It did not ship.');
		}
		return this.agents.get(s.id)?.pipeline?.steps.ship.summary || `"${card.job}" shipped.`;
	}

	/** Why a job's work cannot be pushed or merged now, or null. */
	private notReady(s: AgentSession): string | null {
		const p = s.pipeline;
		return p?.step === 'ship' && p.waiting && p.reason === 'ship' && p.checked?.head ? null : 'It is not ready to ship: its checks have not all passed on the work as it is.';
	}

	// ---- Claude's tools ----------------------------------------------------------------

	/** A tool call. Everything in it is Claude's: read with care, and nothing here acts beyond making a card or passing words on. */
	private async answer(call: OrchestratorCall): Promise<void> {
		let ok = true;
		let text: string;
		try {
			text = await this.run(call);
		} catch (e) {
			ok = false;
			text = asAppError(e).message;
		}
		await this.backend.orchestratorAnswer(call.request, ok, text).catch(() => undefined);
	}

	private async run({ key: id, tool, args }: OrchestratorCall): Promise<string> {
		const s = this.agents.get(id);
		if (s?.kind !== 'orchestrate') {
			throw new Error('This session is not an orchestrator.');
		}
		switch (tool) {
			case 'jobs':
				return this.stateText(id);
			case 'start_job':
				return this.propose(id, args);
			case 'request_approval':
				return this.request(id, args);
			case 'message_worker': {
				const job = this.need(id, args.job);
				const text = typeof args.message === 'string' ? args.message.trim() : '';
				if (!text) {
					throw new Error('There is no message.');
				}
				if (stateOf(job) === 'working') {
					throw new Error('Its worker is in the middle of a turn, so the message was not delivered. You are told when it stops.');
				}
				// Not awaited past the start: the answer is the worker's next report.
				void (job.pipeline ? this.pipelines.message(job.id, text, [], 'orchestrator') : this.agents.send(job.id, text, { from: 'orchestrator' }));
				return `Passed on to "${job.job!.brief.name}". You are told when it stops.`;
			}
			case 'add_rule': {
				const rule = typeof args.rule === 'string' ? args.rule : '';
				const rules = await this.backend.orchestratorRuleAdd(s.repoId, RULES_SEED, today(), rule);
				this.set(id, (o) => ({ ...o, rules })); // it wrote this itself: no need to send the file again
				return `Added to ${RULES_FILE}, dated ${today()}.`;
			}
			default:
				throw new Error(`There is no tool named ${tool}`);
		}
	}

	private need(id: string, name: unknown): AgentSession {
		const job = this.job(id, name);
		if (!job) {
			throw new Error(`There is no job by that name. The jobs are: ${this.jobs(id).map((s) => s.job!.brief.name).join('; ') || 'none'}.`);
		}
		return job;
	}

	private propose(id: string, args: Record<string, unknown>): string {
		const brief = readBrief(args);
		if (typeof brief === 'string') {
			throw new Error(brief);
		}
		const open = this.job(id, brief.name);
		if (open && jobStateOf(open) !== 'done') {
			throw new Error(`There is a job named "${brief.name}" already. Pass changes on with message_worker, or use another name.`);
		}
		this.add(id, { kind: 'start', job: brief.name, brief });
		return `The brief for "${brief.name}" is in front of the person. It has not started: they press Start, and you are told when its worker has.`;
	}

	private request(id: string, args: Record<string, unknown>): string {
		const kind = ACTIONS.find((a) => a === args.action);
		if (!kind) {
			throw new Error('"action" is push, pull_request, merge or done.');
		}
		const job = this.need(id, args.job);
		if (jobStateOf(job) === 'done') {
			throw new Error('That job is done already.');
		}
		const problem = kind === 'done' ? null : this.notReady(job);
		if (problem) {
			throw new Error(problem);
		}
		const text = (value: unknown, max: number): string => (typeof value === 'string' ? value.trim().slice(0, max) : '');
		this.add(id, { kind, job: job.job!.brief.name, session: job.id, into: text(args.into, 200), head: job.pipeline?.checked?.head, why: text(args.why, 600) });
		return 'The person has been asked. Nothing has happened yet: you are told what comes of it.';
	}

	/** Put a card up. It replaces one of the same kind for the same job that is still waiting. */
	private add(id: string, card: Omit<Card, 'id' | 'at' | 'state'>): void {
		const same = (c: Card): boolean => c.state === 'waiting' && c.kind === card.kind && c.job.toLowerCase() === card.job.toLowerCase();
		this.set(id, (o) => ({ ...o, cards: [...o.cards.filter((c) => !same(c)), { ...card, id: crypto.randomUUID(), at: Date.now(), state: 'waiting' as const }].slice(-CARDS_KEPT) }));
	}

	// ---- telling it ------------------------------------------------------------------

	private queue(id: string, item: Queued): void {
		if (item.text) {
			this.set(id, (o) => ({ ...o, queue: [...o.queue, item] }));
		}
	}

	/** Something happened: tell it, together with whatever else happens in the next moment. */
	private tell(id: string, text: string): void {
		this.queue(id, { from: 'studio', text });
		this.soon(id);
	}

	private soon(id: string): void {
		clearTimeout(this._timers.get(id));
		this._timers.set(id, setTimeout(() => void this.flush(id), TELL_AFTER_MS));
	}

	/** Send what waits, when no turn is going. The end of a turn calls this again. */
	private async flush(id: string): Promise<void> {
		const s = this.agents.get(id);
		const queue = s?.orchestration?.queue ?? [];
		if (!s || s.status === 'running' || !queue.length) {
			return;
		}
		const said = queue.filter((q) => q.from === 'you').map((q) => q.text);
		const text = said.length ? said.join('\n\n') : queue.map((q) => q.text).join('\n');
		await this.agents.send(id, text, { ...(said.length ? {} : { from: 'studio' as const }) });
	}

	/** What a message becomes on its way out (`AgentsStore.send`): the rules when they changed, the jobs as they are, what happened, what was said. */
	private async wire(id: string, text: string): Promise<string> {
		const s = this.agents.get(id)!;
		const queue = s.orchestration?.queue ?? [];
		const rules = await this.backend.orchestratorRules(s.repoId, RULES_SEED);
		const fresh = !s.sessionId || rules !== s.orchestration?.rules;
		const events = queue.filter((q) => q.from === 'studio').map((q) => q.text);
		const byStudio = s.items.at(-1)?.from === 'studio';
		// Something typed during a turn that was never sent (the app closed) goes along; `flush` has its texts in `text` already.
		const waited = queue.filter((q) => q.from === 'you' && !text.includes(q.text)).map((q) => q.text);
		this.set(id, (o) => ({ ...o, rules, queue: o.queue.filter((q) => !queue.includes(q)) }));
		return orchestratorMessage({ rules: fresh ? rules : null, state: this.stateText(id), said: byStudio ? waited : [...waited, text], events });
	}

	/** Notice jobs that report in, and jobs that stop. Only that is worth a turn of the orchestrator's. */
	private watch(sessions: AgentSession[], first: boolean): void {
		for (const s of sessions) {
			if (!s.job) {
				continue;
			}
			const state: JobState = jobStateOf(s);
			const facts = jobFacts(s);
			const now = state === 'working' || state === 'starting' ? state : `${state}|${facts.waiting}`;
			const was = this._seen.get(s.id);
			if (was === now) {
				continue;
			}
			this._seen.set(s.id, now);
			const to = s.job.orchestrator;
			if (first || !this.agents.get(to)) {
				continue;
			}
			const name = s.job.brief.name;
			if (s.sessionId && this._beginning.has(s.id)) {
				clearTimeout(this._beginning.get(s.id));
				this._beginning.delete(s.id);
				queueMicrotask(() => this.tell(to, `The worker for "${name}" has started: Claude Code reported in.`));
			}
			if (was !== undefined && state !== 'working' && state !== 'starting') {
				queueMicrotask(() => this.tell(to, `"${name}" is now ${state}${facts.waiting ? `: ${facts.waiting}` : '.'}`));
			}
		}
	}
}

/** Made at load, like the pipelines, so a tool call or a job that stops is heard from the start. */
export const orchestrators = (): OrchestratorStore => Injector.get(OrchestratorStore);
