import { MelodicComponent } from '@melodicdev/core/components';
import { Service } from '@melodicdev/core/injection';
import { html, css } from '@melodicdev/core/template';
import { AgentsStore, nameOf, scopeOf, summary, type AgentItem, type AgentSession, type WorkCheck } from '../../services/agents.store';
import { ReviewMemoryStore } from '../../services/review-memory.store';
import { looksLikeFeedback } from '../../shared/review';
import { wordCount } from '../../shared/brief';
import { allLinks, lastLinks, linkLabel } from '../../shared/links';
import { sizeText } from '../../shared/images';
import { AiFeaturesStore } from '../../services/ai-features.store';
import { RepoStore } from '../../services/repo.store';
import { WorkspaceStore } from '../../services/workspace.store';
import { LspService } from '../../services/lsp.service';
import { HostStore } from '../../services/host.store';
import { PipelineStore } from '../../services/pipeline.store';
import { OrchestratorStore } from '../../services/orchestrator.store';
import { STEP_LABELS, kindOf } from '../../shared/pipeline';
import { DialogService } from '@melodicdev/components/dialog';
import type { AgentMode } from '../../services/backend.service';
import { samePath } from '../../services/agent-paths';
import { AGENT_MODELS, AGENT_MODES, PIPELINE_MODES } from './agents.component';
import { richText, richTextStyles, type RichOptions } from './rich-text';
import { stateChip, stateStyles, timesLine } from './agent-state';
import { linkButtons } from './link-buttons';

type DialogId = Parameters<DialogService['close']>[0];

const TOOL_ICONS: Record<string, string> = { Read: 'file-text', Edit: 'pencil-simple', Write: 'file-plus', Bash: 'terminal-window', Grep: 'magnifying-glass', Glob: 'magnifying-glass', WebFetch: 'globe', WebSearch: 'globe', Task: 'robot', Agent: 'robot' };

/** Which references in a session's answers become links. They open in the checkout on screen, so a task's only count while its checkout is that one. */
function linking(self: AgentSessionComponent, s: AgentSession): RichOptions {
	const repo = self.repos.repo();
	const here = !!repo && repo.id === s.repoId && samePath(s.cwd, repo.worktree ?? repo.path);
	return { files: s.kind === 'ask' || s.kind === 'orchestrate' || here, commits: s.kind === 'ask' && scopeOf(s) === 'history', root: s.cwd };
}

/** The "into" choice that makes a new branch instead of picking one. */
const NEW_BRANCH = '\u0000new';

/** Where an agent's branch goes: a branch the user picks (or a new one), or a pull request for a protected one. */
function mergeDialog(self: AgentSessionComponent, s: AgentSession, uncommitted: number) {
	// Accepting an investigation's fix commits it first (as the user, with this message), then merges like any agent's branch.
	const fix = s.kind === 'investigate';
	const trees = self.agents.worktrees();
	const main = trees.find((w) => w.isMain);
	const holderOf = (name: string) => trees.find((w) => w.branch === name);
	const locals = self.repos.branches().filter((b) => !b.isRemote && b.name !== s.branch);
	const options = [
		...locals.map((b) => {
			const holder = holderOf(b.name);
			return { value: b.name, label: holder ? `${b.name} (${holder.isMain ? 'main checkout' : 'in a worktree'})` : b.name };
		}),
		{ value: NEW_BRANCH, label: 'New branch…' },
	];
	const creating = self.into === NEW_BRANCH;
	const target = creating ? self.newName.trim() : self.into;
	const holder = creating ? null : holderOf(self.into);
	const blocked = !creating && !holder && !!main?.changes;
	const host = self.repos.status()?.host;
	const pr = host?.pulls ? host.pullsLabel.toLowerCase().replace(/s$/, '') : null;
	let where = '';
	if (creating) {
		where = target ? `Creates ${target} from ${self.newFrom} in the main checkout, which switches to it, then merges.` : '';
	} else if (holder?.isMain) {
		where = `Merges in the main checkout, which has ${self.into} checked out.`;
	} else if (holder) {
		where = `Merges in the worktree that has ${self.into} checked out.`;
	} else if (self.into) {
		where = `The main checkout switches from ${main?.branch ?? 'its current commit'} to ${self.into}, then merges.`;
	}
	return html`
		<ml-dialog #agent-merge style="--ml-dialog-max-width: 520px">
			<h3 slot="dialog-header">${fix ? 'Accept the fix' : `Merge ${s.branch ?? ''}`}</h3>
			<div class="dlg">
				<ml-select label="Into" .options=${options} .value=${self.into} @ml:change=${(e: CustomEvent) => (self.into = e.detail.value)}></ml-select>
				${creating
					? html`
						<ml-input label="New branch" .value=${self.newName} @ml:input=${(e: CustomEvent) => (self.newName = String(e.detail.value).replace(/\s+/g, '-'))}></ml-input>
						<ml-select label="Starting from" .options=${locals.map((b) => ({ value: b.name, label: b.name }))} .value=${self.newFrom} @ml:change=${(e: CustomEvent) => (self.newFrom = e.detail.value)}></ml-select>
					`
					: ''}
				${where ? html`<p class="hint">${where}</p>` : ''}
				${blocked ? html`<p class="warn"><ml-icon icon="warning" size="sm"></ml-icon><span>The main checkout has uncommitted changes. Commit or stash them before it switches to ${self.into}.</span></p>` : ''}
				${fix && uncommitted
					? html`<ml-input label="Commit message" hint=${`The fix is committed on ${s.branch ?? 'its branch'} as you, then merged.`} .value=${self.fixMessage} @ml:input=${(e: CustomEvent) => (self.fixMessage = e.detail.value)}></ml-input>`
					: uncommitted
						? html`<p class="warn"><ml-icon icon="warning" size="sm"></ml-icon><span>The agent's worktree has ${uncommitted} uncommitted ${uncommitted === 1 ? 'change' : 'changes'}. Only committed work is merged: review and commit first.</span></p>`
						: ''}
				${s.pipeline || s.tookOver
					? html`<p class="hint">Afterwards its worktree and the branch ${s.branch ?? ''} are deleted, here and on the remote. The session stays as a record.</p>`
					: s.isolated
					? html`<ml-checkbox
							label=${`Then delete its worktree and the branch ${s.branch ?? ''}`}
							hint=${uncommitted && !fix ? 'Not while the worktree has uncommitted changes: it is kept and you are told.' : 'The session and its conversation stay.'}
							.checked=${self.agents.cleanupAfterMerge()}
							@ml:change=${(e: CustomEvent) => self.agents.setCleanupAfterMerge(e.detail.checked)}
						></ml-checkbox>`
					: ''}
				${pr ? html`<p class="hint">Branch protected? Push ${s.branch} and open a ${pr} instead.</p>` : ''}
			</div>
			<div slot="dialog-footer" class="foot">
				${pr ? html`<ml-button variant="outline" @ml:click=${() => self.openPr(s)}><ml-icon slot="icon-start" icon="git-pull-request"></ml-icon>Open a ${pr}…</ml-button>` : ''}
				<span class="grow"></span>
				<ml-button variant="outline" @ml:click=${() => self.closeMerge()}>Cancel</ml-button>
				<ml-button variant="primary" ?disabled=${!target || blocked || (creating && !self.newFrom) || (fix && !!uncommitted && !self.fixMessage.trim())} ?loading=${self.repos.busy() === 'merge' || self.accepting} @ml:click=${() => self.merge(s, fix && !!uncommitted)}>${fix ? 'Commit and merge' : 'Merge'}</ml-button>
			</div>
		</ml-dialog>
	`;
}

/** Main pane of the Agents tab: one session's transcript and the box to send it more, a new question, or a comparison of attempts. */
/** How many of the errors, and of the places something is used, are listed before "and N more". */
const PROBLEMS_SHOWN = 6;
/** The transcript shows its last items; a long one is not rendered whole on every streamed event. */
const SHOWN_ITEMS = 300;
const USES_SHOWN = 8;

const count = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;

/** "the 3 files it changed and 2 that use them" */
function looked(check: WorkCheck): string {
	const changed = check.files === 1 ? 'the file it changed' : `the ${check.files} files it changed`;
	return check.users ? `${changed} and ${check.users} that use ${check.files === 1 ? 'it' : 'them'}` : changed;
}

/** What the change touched that the rest of the code uses: folded away until asked for. */
function impactList(self: AgentSessionComponent, s: AgentSession, check: WorkCheck) {
	const uses = check.impact.flatMap((i) => i.uses.map((use) => ({ ...use, symbol: i.symbol })));
	if (!uses.length) {
		return '';
	}
	const names = check.impact.map((i) => i.symbol);
	return html`
		<details>
			<summary>It changed <b>${names.slice(0, 3).join(', ')}</b>${names.length > 3 ? ` and ${names.length - 3} more` : ''}, used in ${count(uses.length, 'place')} it did not touch</summary>
			<ul>
				${uses.slice(0, USES_SHOWN).map((use) => html`<li><button title="Open in the Files tab of this agent's checkout" @click=${() => self.agents.openPlace(s, use.path, use.line)}>${use.path}:${use.line}</button><span>uses ${use.symbol}</span></li>`)}
				${uses.length > USES_SHOWN ? html`<li class="more">and ${uses.length - USES_SHOWN} more</li>` : ''}
			</ul>
		</details>
	`;
}

/** "from the language server" in a tooltip: whose verdict the check is. */
const CHECK_SOURCE = 'From the language server: the files as the agent left them, compared with the commit it started from';

/**
 * What the language servers made of the task's change, at the end of the line under the title:
 * a pill that says how it went, and opens the detail under the line.
 */
function checkPill(self: AgentSessionComponent, s: AgentSession) {
	const check = s.check;
	if (!check || s.kind !== 'task') {
		return '';
	}
	if (check.state === 'checking') {
		// What the server says it is busy with ("cargo check"), when it says.
		const work = self.lsp.workAt(s.cwd)[0];
		const doing = work ? ` (${[work.label, work.title].filter(Boolean).join(': ')})` : '';
		return html`<span class="pill checking" title=${`Checking the change with the language server${doing}`}><span class="eq" aria-hidden="true"><b></b><b></b><b></b></span>Checking…</span>`;
	}
	const open = self.checkOpen === s.id;
	const found = check.problems.length;
	return html`
		<button class="pill ${found ? 'bad' : 'ok'}" title=${`${CHECK_SOURCE}. Click to ${open ? 'fold it away' : 'see it'}.`} aria-expanded=${open ? 'true' : 'false'} @click=${() => (self.checkOpen = open ? null : s.id)}>
			<ml-icon icon=${found ? 'warning' : 'check-circle'} size="sm"></ml-icon>${found ? count(found, 'new error') : 'No new errors'}<ml-icon icon=${open ? 'caret-down' : 'caret-right'} size="xs"></ml-icon>
		</button>
	`;
}

/**
 * The check's detail, shown when its pill is clicked: what was looked at, the errors, what else uses what changed.
 * The messages are compiler output, and so are symbol names: text bindings only.
 */
function checkDetail(self: AgentSessionComponent, s: AgentSession) {
	const check = s.check;
	if (!check || s.kind !== 'task' || check.state === 'checking' || self.checkOpen !== s.id) {
		return '';
	}
	// Kept short: the pane is often narrow. The server's name says whose verdict it is.
	const servers = `(${check.servers.join(', ')})`;
	const partial = check.finished ? '' : ' The language server was still working when the time ran out, so there may be more.';
	const known = check.known ? ` ${count(check.known, 'error was', 'errors were')} already there.` : '';
	const found = check.problems;
	if (!found.length) {
		return html`
			<div class="check ok">
				<div class="line"><span class="grow" title=${CHECK_SOURCE}>No new errors in ${looked(check)} ${servers}.${known}${partial}</span></div>
				${impactList(self, s, check)}
			</div>
		`;
	}
	const running = s.status === 'running';
	return html`
		<div class="check bad">
			<div class="line">
				<span class="grow" title=${CHECK_SOURCE}><b>${count(found.length, 'new error')}</b> in ${looked(check)} ${servers}.${known}${partial}</span>
				<ml-button variant="primary" size="sm" ?disabled=${running} title="Sends this list to the agent as its next turn" @ml:click=${() => self.agents.fixProblems(s.id)}>Ask Claude to fix ${found.length === 1 ? 'it' : 'them'}</ml-button>
			</div>
			<ul>
				${found.slice(0, PROBLEMS_SHOWN).map(
					(p) => html`<li><button title="Open in the Files tab of this agent's checkout" @click=${() => self.agents.openPlace(s, p.path, p.line, p.column)}>${p.path}:${p.line}</button>${p.changed ? '' : html`<i>a file it did not change</i>`}<span class="said" title=${p.message}>${p.message.split('\n')[0]}</span></li>`
				)}
				${found.length > PROBLEMS_SHOWN ? html`<li class="more">and ${found.length - PROBLEMS_SHOWN} more</li>` : ''}
			</ul>
			${impactList(self, s, check)}
		</div>
	`;
}

const REVIEW_SOURCE = "Claude's review of everything this task changed since it started: several readers, each with one part of it, and a check of what they raised";

/**
 * What the review made of the task's work, beside the language servers' pill: how many findings, or
 * that it is reading. Opens the detail under the line.
 */
function reviewPill(self: AgentSessionComponent, s: AgentSession) {
	const review = s.workReview;
	if (!review || s.kind !== 'task') {
		return '';
	}
	if (review.state === 'reading') {
		return html`<span class="pill checking" title=${REVIEW_SOURCE}><span class="eq" aria-hidden="true"><b></b><b></b><b></b></span>Reviewing…</span>`;
	}
	const open = self.reviewOpen === s.id;
	const serious = review.findings.filter((f) => f.severity !== 'nit').length;
	const words = review.state === 'failed' ? 'Not reviewed' : serious ? count(serious, 'review finding') : review.findings.length ? count(review.findings.length, 'nit') : 'Reviewed: nothing found';
	return html`
		<button class="pill ${review.state === 'failed' || serious ? 'bad' : 'ok'}" title=${`${REVIEW_SOURCE}. Click to ${open ? 'fold it away' : 'see it'}.`} aria-expanded=${open ? 'true' : 'false'} @click=${() => (self.reviewOpen = open ? null : s.id)}>
			<ml-icon icon=${review.state === 'failed' || serious ? 'warning' : 'check-circle'} size="sm"></ml-icon>${words}<ml-icon icon=${open ? 'caret-down' : 'caret-right'} size="xs"></ml-icon>
		</button>
	`;
}

/** The review's detail: its verdict, what it left unread, the findings and what to do with them. Claude's words: text bindings only. */
function reviewDetail(self: AgentSessionComponent, s: AgentSession) {
	const review = s.workReview;
	if (!review || s.kind !== 'task' || review.state === 'reading' || self.reviewOpen !== s.id) {
		return '';
	}
	const running = s.status === 'running';
	const again = html`<ml-button variant="outline" size="sm" ?disabled=${running} title="Read the work again, as it is now" @ml:click=${() => void self.agents.reviewWork(s.id, true)}>Review again</ml-button>`;
	const missed = html`<ml-button variant="ghost" size="sm" title="A problem in this work that the review did not find: the review learns from it" @ml:click=${() => self.reportMiss(s, '')}>Something got past it…</ml-button>`;
	if (review.state === 'failed') {
		return html`<div class="check bad"><div class="line"><span class="grow">The review did not finish: ${review.error}</span>${again}</div></div>`;
	}
	// What the review did not cover is said as plainly as what it found.
	const gaps = [
		review.silent.length ? `${review.silent.length === 1 ? `The reader for "${review.silent[0]}"` : `${review.silent.length} of its readers`} gave no answer.` : '',
		review.checked ? '' : 'Its findings were not checked against the code: that step failed.',
		review.truncated ? 'The diff was too long to send whole, so large files were only partly read.' : '',
	].filter(Boolean);
	const found = review.findings;
	const worth = found.filter((f) => f.severity !== 'nit').length || found.length;
	return html`
		<div class="check ${found.some((f) => f.severity !== 'nit') ? 'bad' : 'ok'}">
			<div class="line">
				<span class="grow" title=${REVIEW_SOURCE}>${found.length ? html`<b>${count(found.length, 'finding')}</b>. ` : ''}${review.summary || (found.length ? '' : 'Nothing found.')}${review.cost >= 0.005 ? ` · $${review.cost.toFixed(2)}` : ''}</span>
				${found.length
					? html`<ml-button variant="primary" size="sm" ?disabled=${running || review.sent} title="Sends these to the agent as its next turn" @ml:click=${() => self.agents.fixReview(s.id)}>${review.sent ? 'Sent to Claude' : `Ask Claude to fix ${worth === 1 ? 'it' : 'them'}`}</ml-button>`
					: ''}
				${again}${missed}
			</div>
			${gaps.map((g) => html`<div class="gap"><ml-icon icon="warning" size="xs"></ml-icon>${g}</div>`)}
			${found.length
				? html`
					<ul>
						${found.map(
							(f) => html`<li><button title="Open in the Files tab of this agent's checkout" @click=${() => self.agents.openPlace(s, f.file, f.line ?? 1)}>${f.file}${f.line !== null ? `:${f.line}` : ''}</button><i>${f.severity}${f.lesson ? ' · learned check' : ''}</i><span class="said" title=${f.detail}>${f.title}</span></li>`
						)}
					</ul>
				`
				: ''}
		</div>
	`;
}

/** Every web address written in the session, at the end of the line under the title: a pill with their count, which opens the list under the line. */
function linksPill(self: AgentSessionComponent, s: AgentSession) {
	const found = allLinks(s.items).length;
	if (!found) {
		return '';
	}
	const open = self.linksOpen === s.id;
	return html`
		<button class="pill links" title=${`Every link written in this session. Click to ${open ? 'fold them away' : 'see them'}.`} aria-expanded=${open ? 'true' : 'false'} @click=${() => (self.linksOpen = open ? null : s.id)}>
			<ml-icon icon="link" size="sm"></ml-icon>${count(found, 'link')}<ml-icon icon=${open ? 'caret-down' : 'caret-right'} size="xs"></ml-icon>
		</button>
	`;
}

/** The session's links, the latest first, shown when their pill is clicked. The addresses are Claude's or the user's words: text bindings only. */
function linksDetail(self: AgentSessionComponent, s: AgentSession) {
	if (self.linksOpen !== s.id) {
		return '';
	}
	const urls = allLinks(s.items);
	if (!urls.length) {
		return '';
	}
	return html`
		<div class="check linklist">
			<ul>
				${urls.map((url) => html`<li><button title=${`Open ${url} in your browser`} @click=${() => self.openLink(s, url)}>${linkLabel(url)}</button><span title=${url}>${url}</span></li>`)}
			</ul>
		</div>
	`;
}

/** An image that went with a message: small in the transcript, large on a click. */
function sentShot(self: AgentSessionComponent, id: string, name: string) {
	const url = self.agents.shot(id, name);
	if (url === null) {
		return html`<span class="shot wait"><ml-spinner size="sm"></ml-spinner></span>`;
	}
	if (!url) {
		return html`<span class="shot gone" title="Its file is no longer in the app's data folder">Image not kept</span>`;
	}
	const key = `${id}/${name}`;
	const big = self.bigShot === key;
	return html`<span class="shot ${big ? 'big' : ''}"><img src=${url} alt="Image sent with this message" title=${big ? 'Show it small again' : 'Show it large'} @click=${() => (self.bigShot = big ? null : key)} /></span>`;
}

/**
 * Where a task stands, above its transcript: what it was asked, what it did (or is doing now), and what
 * it needs from the user, with Claude's suggested answers as buttons. From its brief (`shared/brief.ts`),
 * else from the transcript. Claude's words: text bindings only.
 */
function briefBlock(self: AgentSessionComponent, s: AgentSession) {
	if (s.kind !== 'task') {
		return '';
	}
	const sum = summary(s);
	const running = s.status === 'running';
	// What its last message links to (a pull request, a page it started) is one click from here.
	const links = running ? [] : lastLinks(s.items);
	return html`
		<dl class="brief">
			${sum.asked ? html`<div class="br"><dt>Asked</dt><dd>${sum.asked}</dd></div>` : ''}
			${running
				? html`<div class="br now"><dt>Now</dt><dd><span class="eq" aria-hidden="true"><b></b><b></b><b></b></span>${sum.now}</dd></div>`
				: sum.did
					? html`<div class="br"><dt>Did</dt><dd>${sum.did}</dd></div>`
					: ''}
			${running
				? ''
				: html`
					<div class="br ${sum.needs ? 'you' : 'quiet'}">
						<dt>Needs you</dt>
						<dd>
							<span>${sum.needs ?? 'Nothing. It is finished.'}</span>
							${sum.choices.length
								? html`<span class="choices">${sum.choices.map((c) => html`<ml-button variant="primary" size="sm" title="Send this as your reply" @ml:click=${() => self.answer(s, c)}>${c}</ml-button>`)}</span>`
								: ''}
							${links.length
								? html`<span class="choices">${linkButtons(links, (url) => self.openLink(s, url), () => (self.linksOpen = s.id), 'Every link of this session, in a list under its status line')}</span>`
								: ''}
						</dd>
					</div>
				`}
		</dl>
	`;
}

/** One item of the transcript. A reply that held only its brief has nothing left to show. */
function itemView(self: AgentSessionComponent, s: AgentSession, item: AgentItem, links: RichOptions) {
	if (item.kind === 'tool') {
		return html`<div class="tool"><ml-icon icon=${TOOL_ICONS[item.text] ?? 'wrench'} size="sm"></ml-icon><b>${item.text}</b><span>${item.about ?? item.detail ?? ''}</span></div>`;
	}
	if (item.kind === 'text') {
		return item.text.trim() ? html`<div class="msg text">${richText(item.text, links, self.follow)}</div>` : '';
	}
	// A problem someone else found, passed on to the agent: the review can learn from it, on a click.
	const teach = item.kind === 'user' && !item.from && s.kind === 'task' && looksLikeFeedback(item.text);
	return html`<div class="msg ${item.kind} ${item.from ? 'relayed' : ''}">${item.from ? html`<b class="from">${item.from === 'studio' ? 'Melodic Studio' : 'From the orchestrator'}</b>` : ''}${item.text}${item.images?.length ? html`<div class="shots">${item.images.map((name) => sentShot(self, s.id, name))}</div>` : ''}${item.files?.length
		? html`<div class="shots">${item.files.map((f) => html`<span class="sent-file" title="Sent with this message. Claude reads it from the app's data folder."><ml-icon icon="file" size="sm"></ml-icon><span class="name">${f.label}</span><span class="size">${sizeText(f.size)}</span></span>`)}</div>`
		: ''}${teach
		? html`<button class="teach" title="If this is a problem the review should have found, it can learn to: it reviews that commit again and writes itself a check" @click=${() => self.reportMiss(s, item.text)}><ml-icon icon="graduation-cap" size="sm"></ml-icon>Teach the review this</button>`
		: ''}</div>`;
}

/**
 * The transcript, a turn at a time. A finished turn that ended with a brief is folded to that brief
 * ("Full reply · 420 words · 12 steps" unfolds it); the newest one's brief is the block above, so
 * there it is only the fold, and it starts unfolded (Rick, 2026-12-04: opening it every time drove him nuts). A turn without one (questions, older sessions) shows as it always did.
 */
function transcript(self: AgentSessionComponent, s: AgentSession, from: number, links: RichOptions) {
	const turns: { at: number; items: AgentItem[] }[] = [];
	s.items.slice(from).forEach((item, i) => {
		if (item.kind === 'user' || !turns.length) {
			turns.push({ at: from + i, items: [] });
		}
		turns[turns.length - 1].items.push(item);
	});
	const running = s.status === 'running';
	return turns.map((turn, n) => {
		const last = n === turns.length - 1;
		const [first, ...rest] = turn.items;
		const lead = first.kind === 'user' ? first : null;
		const body = lead ? rest : turn.items;
		const brief = body.find((i) => i.brief)?.brief;
		if (!brief || (last && running)) {
			return html`${turn.items.map((item) => itemView(self, s, item, links))}`;
		}
		const key = `${s.id}:${turn.at}`;
		const open = last ? !self.folded.has(key) : self.unfolded.has(key);
		const words = wordCount(body.filter((i) => i.kind === 'text').map((i) => i.text));
		const steps = body.filter((i) => i.kind === 'tool').length;
		return html`
			${lead ? itemView(self, s, lead, links) : ''}
			${last
				? ''
				: html`<div class="tbrief"><span>${brief.did}</span>${brief.needs ? html`<span class="q">${brief.needs}</span>` : ''}</div>`}
			<button class="fold" aria-expanded=${open ? 'true' : 'false'} @click=${() => self.toggleTurn(key, last)}>
				<ml-icon icon=${open ? 'caret-down' : 'caret-right'} size="xs"></ml-icon>Full reply · ${words.toLocaleString('en-US')} ${words === 1 ? 'word' : 'words'}${steps ? ` · ${steps} ${steps === 1 ? 'step' : 'steps'}` : ''}
			</button>
			${open ? body.map((item) => itemView(self, s, item, links)) : ''}
		`;
	});
}

@MelodicComponent({
	selector: 'ms-agent-session',
	template: (self: AgentSessionComponent) => {
		const agents = self.agents;
		const cli = agents.cli();
		if (agents.asking()) {
			return html`<ms-ask></ms-ask>`;
		}
		const group = agents.comparing();
		if (group && agents.current().some((x) => x.group === group)) {
			return html`<ms-attempts></ms-attempts>`;
		}
		const s = agents.selected();
		const repoId = self.repos.repo()?.id;
		if (!s && repoId && (agents.current().length || self.workspace.conversations().some((c) => c.kind === 'claude' && c.repoId === repoId))) {
			// The desk: where every agent of this repository stands, as cards, until one is opened.
			return html`<ms-agents-overview .repoId=${repoId}></ms-agents-overview>`;
		}
		if (!s) {
			return html`
				<div class="empty">
					<ml-icon icon="robot" size="xl"></ml-icon>
					<h2>Agents</h2>
					<p>Hand a task to Claude Code. Each agent gets its own worktree and branch, so several can work at once while your checkout stays as you left it. When one finishes, review its diff like any other change, then merge it.</p>
					<p>Or just ask: a read-only chat answers questions about the code and its history, with links straight to the files and commits it mentions.</p>
					<div class="starts">
						<ml-button variant="outline" size="sm" ?disabled=${cli === null} @ml:click=${() => agents.openAsk('code')}><ml-icon slot="icon-start" icon="chat-circle-dots"></ml-icon>Ask about the code</ml-button>
						<ml-button variant="outline" size="sm" ?disabled=${cli === null} @ml:click=${() => agents.openAsk('history')}><ml-icon slot="icon-start" icon="clock-counter-clockwise"></ml-icon>Ask about its history</ml-button>
					</div>
					${cli === null ? html`<p class="bad">The <b>claude</b> command was not found. Install Claude Code, then restart Melodic Studio.</p>` : cli ? html`<p class="dim">Using Claude Code ${cli}</p>` : ''}
				</div>
			`;
		}
		const tree = agents.worktrees().find((w) => samePath(w.path, s.cwd));
		if (s.kind === 'investigate') {
			// Its own view: the checklist while it runs, then the report and Replay. The Merge dialog is the same one.
			return html`
				<ms-investigation @accept=${() => self.openMerge(s)} @discard=${() => self.askDiscard()}></ms-investigation>
				${mergeDialog(self, s, tree?.changes ?? 0)}
				<ml-dialog #investigate-discard style="--ml-dialog-max-width: 460px">
					<h3 slot="dialog-header">Discard this investigation</h3>
					<div class="dlg"><p>Its worktree and the branch <b>${s.branch ?? ''}</b> are deleted, with the fix and the recordings in them. Your own checkout was never changed, so nothing there is lost.</p></div>
					<div slot="dialog-footer" class="foot">
						<span class="grow"></span>
						<ml-button variant="outline" @ml:click=${() => self.closeDialog('investigate-discard')}>Cancel</ml-button>
						<ml-button variant="danger" @ml:click=${() => self.discard(s)}>Discard</ml-button>
					</div>
				</ml-dialog>
			`;
		}
		const running = s.status === 'running';
		const orchestrator = s.kind === 'orchestrate';
		const ask = s.kind === 'ask' || orchestrator; // both only read
		const attached = agents.attached()[s.id] ?? [];
		const adding = agents.attaching()[s.id] ?? 0;
		// Items before this one wait behind "Show earlier".
		const hidden = Math.max(0, s.items.length - SHOWN_ITEMS - self.earlier);
		const mainBranch = agents.worktrees().find((w) => w.isMain)?.branch;
		const links = linking(self, s);
		const times = timesLine(s);
		return html`
			<div class="head">
				<h2 class="grow" title=${s.title}>${nameOf(s)}</h2>
				${s.group ? html`<ml-button variant="outline" size="sm" @ml:click=${() => agents.compare(s.group!)}><ml-icon slot="icon-start" icon="columns"></ml-icon>Compare attempts</ml-button>` : ''}
				${orchestrator
					? html`<ml-button variant="outline" size="sm" title="The Markdown file it follows, .studio/orchestrator.md: edit it like any other. It is read again before every message." @ml:click=${() => void self.orchestrators.openRules(s.id)}><ml-icon slot="icon-start" icon="file-text"></ml-icon>Its rules</ml-button>`
					: ask
					? html`<ml-button variant="outline" size="sm" @ml:click=${() => agents.openAsk(scopeOf(s))}><ml-icon slot="icon-start" icon="plus"></ml-icon>New question</ml-button>`
					: html`<ml-button variant="outline" size="sm" ?disabled=${running} @ml:click=${() => agents.review(s)}><ml-icon slot="icon-start" icon="git-diff"></ml-icon>Review changes</ml-button>
						<ml-button variant="outline" size="sm" ?disabled=${running || !!self.ai.unavailable()} title=${self.ai.unavailable() || (s.isolated ? 'Goes to its worktree, where Claude looks for bugs and risks in everything it changed, committed or not' : 'Goes to its checkout, where Claude looks for bugs and risks in what is not committed yet')} @ml:click=${() => self.ai.reviewSession(s)}><ml-icon slot="icon-start" icon="sparkle"></ml-icon>Review with Claude</ml-button>`}
				${!ask && s.isolated && s.branch && s.branch !== mainBranch
					? html`<ml-button variant="outline" size="sm" ?disabled=${running || !!self.repos.busy()} title=${`Merge ${s.branch} into a branch you choose, or open a pull request. Commit the agent's work first.`} @ml:click=${() => self.openMerge(s)}><ml-icon slot="icon-start" icon="git-merge"></ml-icon>Merge…</ml-button>`
					: ''}
				${(s.review || s.brief?.needs || s.pipeline?.waiting) && !running
					? html`<ml-button variant="ghost" size="sm" title="It needs nothing more from you: say so when its work was merged somewhere this app cannot see (a squashed pull request), or is not wanted. Its worktree and branch can go too." @ml:click=${() => void agents.askDone(s.id)}><ml-icon slot="icon-start" icon="check"></ml-icon>Mark done</ml-button>`
					: ''}
				<ml-button variant="ghost" size="sm" class="close" title="Close it: back to every agent of this repository. It stays in the list, and goes on working if it is." aria-label="Close" @ml:click=${() => agents.showDesk()}><ml-icon icon="x"></ml-icon></ml-button>
			</div>
			<div class="status">
				${stateChip(s)}
				<div class="meta grow">
					${ask
						? html`<span title=${`It can use: ${(s.tools ?? []).join(', ')}`}><ml-icon icon="lock-simple" size="sm"></ml-icon>Read-only${scopeOf(s) === 'history' ? ', with git history' : ''}</span>`
						: ''}
					${orchestrator ? '' : html`<span><ml-icon icon="git-branch" size="sm"></ml-icon>${s.branch ?? 'detached'}</span>`}
					${ask ? '' : s.isolated ? html`<span title=${s.cwd}><ml-icon icon="tree-structure" size="sm"></ml-icon>own worktree</span>` : html`<span><ml-icon icon="house" size="sm"></ml-icon>main checkout</span>`}
					${s.group ? html`<span>Attempt ${s.attempt}</span>` : ''}
					${!ask && tree?.changes ? html`<span><ml-icon icon="files" size="sm"></ml-icon>${tree.changes} uncommitted</span>` : ''}
					${s.cost ? html`<span>$${s.cost.toFixed(2)}</span>` : ''}
					${times.line ? html`<span class="times" title=${times.full}><ml-icon icon="clock" size="sm"></ml-icon>${times.line}</span>` : ''}
				</div>
				${linksPill(self, s)}
				${reviewPill(self, s)}
				${checkPill(self, s)}
			</div>
			${mergeDialog(self, s, tree?.changes ?? 0)}
			${linksDetail(self, s)}
			${reviewDetail(self, s)}
			${checkDetail(self, s)}
			${orchestrator ? html`<ms-orchestrator .sessionId=${s.id}></ms-orchestrator>` : ''}
			${s.job ? html`<ms-job .sessionId=${s.id}></ms-job>` : ''}
			${s.pipeline ? html`<ms-pipeline .sessionId=${s.id} @merge=${() => self.openMerge(s)} @pr=${() => void self.openPr(s)}></ms-pipeline>` : briefBlock(self, s)}
			${!s.pipeline && s.tookOver
				? html`<details class="was">
						<summary><ml-icon class="chev" icon="caret-right" size="xs"></ml-icon>Ran as a ${kindOf(s.tookOver.kind).name.toLowerCase()} pipeline until you took it over at ${STEP_LABELS[s.tookOver.step === 'done' ? 'ship' : s.tookOver.step]}</summary>
						<ms-pipeline .sessionId=${s.id}></ms-pipeline>
					</details>`
				: ''}

			<div class="log">
				${hidden ? html`<button class="earlier" @click=${() => self.showEarlier()}>Show earlier (${hidden.toLocaleString('en-US')} more)</button>` : ''}
				${transcript(self, s, hidden, links)}
				${running ? html`<div class="working"><ml-spinner size="sm"></ml-spinner>${ask ? 'Reading…' : 'Working…'}</div>` : ''}
			</div>

			<div class="composer" @keydown=${self.keydown}>
				<ms-attach .box=${s.id} .zone=${self.elementRef}></ms-attach>
				<ml-textarea rows="3" placeholder=${orchestrator ? (running ? 'It is working. What you write now is sent when it is done.' : 'Tell it what you want done, or ask where things stand') : running ? (ask ? 'Looking for the answer…' : 'The agent is working…') : ask ? 'Ask a follow-up question' : s.pipeline?.step === 'plan' ? 'Ask for changes to the plan' : 'Ask for a change, a fix, or an explanation'} .value=${self.draft} @ml:input=${(e: CustomEvent) => (self.draft = e.detail.value)}></ml-textarea>
				<div class="row">
					${orchestrator
						? html`<span class="note"><ml-icon icon="lock-simple" size="sm"></ml-icon>It can read the code and ask you. Jobs start, and work leaves this machine, only when you press the button.</span>`
						: ask
						? html`<span class="note"><ml-icon icon="lock-simple" size="sm"></ml-icon>Read-only: it can search and read${scopeOf(s) === 'history' ? ' the files and the git history' : ' the files'}, and change nothing.</span>`
						: s.pipeline
							? html`<ml-select size="sm" title="What the Code and Fix steps may do without asking. The plan only reads." .options=${PIPELINE_MODES} .value=${s.mode} ?disabled=${running} @ml:change=${(e: CustomEvent) => agents.setMode(s.id, e.detail.value as AgentMode)}></ml-select><span class="note">${s.pipeline.step === 'plan' ? 'Changes the plan before you approve it.' : 'More work: committed, reviewed and tested like the rest.'}</span>`
							: html`<ml-select size="sm" .options=${AGENT_MODES} .value=${s.mode} ?disabled=${running} @ml:change=${(e: CustomEvent) => agents.setMode(s.id, e.detail.value as AgentMode)}></ml-select>`}
					${s.pipeline ? '' : html`<ml-select class="model" size="sm" title="The model for the next message. The conversation carries over." .options=${AGENT_MODELS} .value=${s.model ?? ''} ?disabled=${running} @ml:change=${(e: CustomEvent) => agents.setModel(s.id, e.detail.value)}></ml-select>`}
					<span class="grow"></span>
					<ms-attach-button .box=${s.id}></ms-attach-button>
					${running
						? html`<ml-button variant="danger" size="sm" @ml:click=${() => agents.stop(s.id)}>Stop</ml-button>${orchestrator ? html`<ml-button variant="primary" size="sm" ?disabled=${!self.draft.trim()} @ml:click=${() => self.send()}>Send next</ml-button>` : ''}`
						: html`<ml-button variant="primary" size="sm" ?disabled=${(!self.draft.trim() && !attached.length) || adding > 0} @ml:click=${() => self.send()}>${ask && !orchestrator ? 'Ask' : 'Send'}</ml-button>`}
				</div>
			</div>
		`;
	},
	styles: () => css`
		:host {
			display: flex;
			flex-direction: column;
			flex: 1;
			min-height: 0;
		}
		ms-ask,
		ms-attempts,
		ms-investigation {
			flex: 1;
			min-height: 0;
		}
		.grow {
			flex: 1;
			min-width: 0;
		}
		.empty {
			flex: 1;
			display: flex;
			flex-direction: column;
			align-items: center;
			justify-content: center;
			gap: 10px;
			padding: 32px;
			text-align: center;
		}
		.empty > ml-icon {
			color: var(--ml-color-primary);
		}
		.empty h2 {
			margin: 0;
			font-size: 20px;
			font-weight: 600;
		}
		.empty p {
			margin: 0;
			max-width: 480px;
			color: var(--ml-color-text-muted);
		}
		.empty .bad {
			color: var(--ml-color-danger);
		}
		.empty .dim {
			font-size: 12px;
		}
		.starts {
			display: flex;
			flex-wrap: wrap;
			justify-content: center;
			gap: 8px;
			margin: 6px 0;
		}
		${stateStyles}
		.head {
			flex: none;
			display: flex;
			align-items: center;
			gap: 8px;
			padding: 12px 16px 6px;
		}
		/* One line under the title for everything about where the session stands: its state, its checkout, what it cost, and how the check of its change went. */
		.status {
			flex: none;
			display: flex;
			align-items: center;
			gap: 10px;
			min-height: 24px;
			padding: 0 16px 10px;
			border-bottom: 1px solid var(--ml-color-border);
		}
		.pill {
			all: unset;
			flex: none;
			display: inline-flex;
			align-items: center;
			gap: 6px;
			height: 24px;
			box-sizing: border-box;
			padding: 0 8px;
			border-radius: 6px;
			font-size: 12px;
			font-weight: 500;
			white-space: nowrap;
		}
		.pill:focus-visible {
			outline: 2px solid var(--ml-color-primary);
			outline-offset: 1px;
		}
		.pill.checking {
			color: var(--ms-run-text);
		}
		.pill.ok {
			color: var(--ml-color-success);
		}
		.pill.links {
			color: var(--ml-color-text-muted);
			cursor: pointer;
		}
		.pill.ok:hover,
		.pill.links:hover {
			background: var(--ms-hover);
		}
		.pill.bad {
			background: var(--ml-color-warning-subtle);
			color: var(--ml-color-warning);
		}
		.pill.bad:hover {
			filter: brightness(1.1);
		}
		/* The check's detail, under the line, while its pill is open. */
		.check {
			flex: none;
			display: flex;
			flex-direction: column;
			align-items: stretch;
			gap: 6px;
			padding: 8px 16px 10px;
			border-bottom: 1px solid var(--ml-color-border);
			font-size: 12.5px;
			color: var(--ml-color-text-secondary);
		}
		.check.bad {
			background: var(--ml-color-warning-subtle);
			color: var(--ml-color-text);
		}
		/* The button drops under the sentence when the pane is too narrow for both. */
		.check .line {
			display: flex;
			flex-wrap: wrap;
			align-items: center;
			gap: 6px 8px;
		}
		.check .line .grow {
			flex: 1 1 220px;
		}
		.check details {
			padding-left: 0;
		}
		.check summary {
			cursor: pointer;
			color: var(--ml-color-text-secondary);
		}
		.check details ul {
			padding: 4px 0 2px 14px;
		}
		.check ul {
			margin: 0;
			padding: 0 0 2px;
			list-style: none;
			display: flex;
			flex-direction: column;
			gap: 3px;
		}
		.check li {
			display: flex;
			gap: 10px;
			min-width: 0;
		}
		.check li button {
			flex: none;
			padding: 0;
			border: 0;
			background: none;
			font: inherit;
			font-family: var(--ml-font-mono);
			color: var(--ml-color-primary);
			cursor: pointer;
		}
		.check li button:hover {
			text-decoration: underline;
		}
		.check li span {
			min-width: 0;
			overflow: hidden;
			text-overflow: ellipsis;
			white-space: nowrap;
		}
		.check li i {
			flex: none;
			font-style: normal;
			color: var(--ml-color-text-muted);
		}
		/* An error's message gets a line of its own: it is what matters, and the pane is often narrow. */
		.check li:has(.said) {
			flex-wrap: wrap;
			gap: 0 10px;
		}
		.check li .said {
			flex: 1 1 100%;
		}
		.check li.more {
			color: var(--ml-color-text-muted);
		}
		/* The session's links: what each is, then its address. A long session's list scrolls. */
		.linklist ul {
			max-height: 168px;
			overflow-y: auto;
		}
		.linklist li button {
			font-family: inherit;
		}
		.linklist li span {
			color: var(--ml-color-text-muted);
		}
		.head h2 {
			margin: 0;
			font-size: 15px;
			font-weight: 600;
			white-space: nowrap;
			overflow: hidden;
			text-overflow: ellipsis;
		}
		/* One line: what does not fit is cut off at the end. */
		.meta {
			display: flex;
			gap: 14px;
			overflow: hidden;
			white-space: nowrap;
			font-size: 12px;
			color: var(--ml-color-text-muted);
		}
		.meta span {
			flex: none;
		}
		.meta span {
			display: inline-flex;
			align-items: center;
			gap: 5px;
		}
		.log {
			flex: 1;
			min-height: 0;
			overflow-y: auto;
			display: flex;
			flex-direction: column;
			gap: 8px;
			padding: 16px;
			user-select: text;
			-webkit-user-select: text;
		}
		.earlier {
			all: unset;
			align-self: center;
			flex: none;
			padding: 4px 12px;
			border: 1px solid var(--ml-color-border);
			border-radius: 999px;
			font-size: 12px;
			color: var(--ml-color-text-secondary);
			user-select: none;
			-webkit-user-select: none;
		}
		.earlier:hover {
			background: var(--ms-hover);
			color: var(--ml-color-text);
		}
		.earlier:focus-visible {
			outline: 2px solid var(--ml-color-primary);
			outline-offset: 1px;
		}
		.msg {
			max-width: 760px;
			white-space: pre-wrap;
			overflow-wrap: anywhere;
			line-height: 1.55;
		}
		/* What the agent wrote is laid out by its own markup, not by its line breaks. */
		.msg.text {
			width: 100%;
			white-space: normal;
		}
		${richTextStyles}
		.msg.user {
			align-self: flex-end;
			padding: 8px 12px;
			border-radius: 10px;
			background: var(--ml-color-primary-subtle);
		}
		/* Not typed by the user: Studio telling an orchestrator what happened, or an orchestrator passing something on. */
		.msg.relayed {
			align-self: stretch;
			background: none;
			border: 1px solid var(--ml-color-border);
			color: var(--ml-color-text-muted);
			font-size: 12px;
		}
		.msg .from {
			display: block;
			font-size: 11px;
		}
		/* Under a message that passes on what someone else found. */
		.teach {
			all: unset;
			display: flex;
			align-items: center;
			gap: 6px;
			margin-top: 8px;
			padding-top: 6px;
			border-top: 1px solid var(--ml-color-border);
			font-size: 12px;
			color: var(--ml-color-text-secondary);
			cursor: pointer;
		}
		.teach:hover {
			color: var(--ml-color-text);
		}
		.teach:focus-visible {
			outline: 2px solid var(--ml-color-primary);
			outline-offset: 2px;
		}
		.check .gap {
			display: flex;
			align-items: center;
			gap: 6px;
			color: var(--ml-color-warning);
		}
		.check li i {
			flex: none;
			font-style: normal;
			color: var(--ml-color-text-muted);
		}
		.msg.error {
			padding: 8px 12px;
			border-radius: 8px;
			background: var(--ms-diff-del-bg);
			color: var(--ms-del);
		}
		.tool {
			display: flex;
			align-items: center;
			gap: 7px;
			font-size: 12px;
			color: var(--ml-color-text-muted);
		}
		.tool ml-icon {
			flex: none;
		}
		.tool b {
			flex: none;
			font-weight: 600;
			color: var(--ml-color-text-secondary);
		}
		.tool span {
			min-width: 0;
			font-family: var(--ml-font-mono);
			white-space: nowrap;
			overflow: hidden;
			text-overflow: ellipsis;
		}
		/* What a pipeline did before the user took the task over: one line until opened. */
		.was {
			flex: none;
			border-bottom: 1px solid var(--ml-color-border);
		}
		.was summary {
			display: flex;
			align-items: center;
			gap: 6px;
			padding: 7px 16px;
			font-size: 12.5px;
			color: var(--ml-color-text-muted);
			cursor: pointer;
			list-style: none;
		}
		.was summary::-webkit-details-marker {
			display: none;
		}
		.was summary:focus-visible {
			outline: 2px solid var(--ml-color-primary);
			outline-offset: -2px;
		}
		.was[open] summary .chev {
			transform: rotate(90deg);
		}
		.was ms-pipeline {
			border-bottom: 0;
		}
		/* Where a task stands, between the status line and the transcript. */
		.brief {
			flex: none;
			margin: 0;
			border-bottom: 1px solid var(--ml-color-border);
			font-size: 13px;
		}
		.br {
			display: grid;
			grid-template-columns: 76px minmax(0, 1fr);
			gap: 10px;
			padding: 7px 16px;
		}
		.br + .br {
			border-top: 1px solid var(--ml-color-border-muted);
		}
		.br dt {
			padding-top: 2px;
			font-size: 10.5px;
			font-weight: 600;
			letter-spacing: 0.06em;
			text-transform: uppercase;
			color: var(--ml-color-text-subtle);
		}
		.br dd {
			margin: 0;
			min-width: 0;
			color: var(--ml-color-text-secondary);
			overflow-wrap: anywhere;
		}
		.br.now dt,
		.br.now dd {
			color: var(--ms-run-text);
		}
		.br.now dd {
			display: flex;
			align-items: center;
			gap: 8px;
		}
		.br.now .eq {
			flex: none;
		}
		/* Waiting on the user: magenta, like everything else that is. */
		.br.you {
			background: color-mix(in srgb, var(--ms-you) 9%, transparent);
		}
		.br.you dt {
			color: var(--ml-color-text-link);
		}
		.br.you dd {
			color: var(--ml-color-text);
			font-weight: 500;
		}
		.br.quiet dd {
			color: var(--ml-color-text-subtle);
		}
		.br dd {
			display: flex;
			flex-wrap: wrap;
			align-items: center;
			gap: 6px 10px;
		}
		.choices {
			display: inline-flex;
			flex-wrap: wrap;
			gap: 6px;
		}
		/* An earlier turn, folded to its brief. */
		.tbrief {
			display: flex;
			flex-direction: column;
			gap: 2px;
			max-width: 760px;
			padding: 2px 0 0 2px;
			color: var(--ml-color-text-secondary);
		}
		.tbrief .q {
			color: var(--ml-color-text-link);
		}
		.fold {
			all: unset;
			align-self: flex-start;
			display: inline-flex;
			align-items: center;
			gap: 5px;
			padding: 2px 6px 2px 2px;
			border-radius: 5px;
			font-size: 12px;
			color: var(--ml-color-text-muted);
			cursor: pointer;
		}
		.fold:hover {
			color: var(--ml-color-text);
			background: var(--ms-hover);
		}
		.fold:focus-visible {
			outline: 2px solid var(--ml-color-primary);
		}
		.working {
			display: flex;
			align-items: center;
			gap: 8px;
			color: var(--ml-color-text-muted);
		}
		.composer {
			flex: none;
			display: flex;
			flex-direction: column;
			gap: 8px;
			padding: 12px 16px;
			border-top: 1px solid var(--ml-color-border);
		}
		/* ---- images in a message that was sent (the ones waiting in the composer are ms-attach's) ---- */
		.shots {
			display: flex;
			flex-wrap: wrap;
			gap: 8px;
		}
		.msg .shots {
			margin-top: 8px;
			white-space: normal;
		}
		.msg .shots:first-child {
			margin-top: 0;
		}
		.sent-file {
			display: inline-flex;
			align-items: center;
			gap: 6px;
			max-width: 100%;
			padding: 4px 10px;
			border-radius: 6px;
			border: 1px solid var(--ml-color-border);
			background: var(--ml-color-surface);
			font-size: 12px;
		}
		.sent-file .name {
			overflow: hidden;
			text-overflow: ellipsis;
			white-space: nowrap;
		}
		.sent-file .size,
		.sent-file ml-icon {
			flex: none;
			color: var(--ml-color-text-muted);
		}
		.shot {
			position: relative;
			display: inline-flex;
		}
		.shot img {
			display: block;
			height: 64px;
			max-width: 160px;
			object-fit: cover;
			border-radius: 6px;
			border: 1px solid var(--ml-color-border);
			background: var(--ml-color-surface);
		}
		.msg .shot img {
			height: 120px;
			max-width: 280px;
			cursor: zoom-in;
		}
		.msg .shot.big img {
			height: auto;
			max-width: 100%;
			max-height: 70vh;
			object-fit: contain;
			cursor: zoom-out;
		}
		.shot.wait,
		.shot.gone {
			align-items: center;
			justify-content: center;
			box-sizing: border-box;
			min-width: 64px;
			height: 64px;
			padding: 0 10px;
			border-radius: 6px;
			border: 1px dashed var(--ml-color-border-strong);
			font-size: 12px;
			color: var(--ml-color-text-muted);
		}
		.row {
			display: flex;
			align-items: center;
			gap: 8px;
		}
		.row ml-select {
			width: 320px;
		}
		.row ml-select.model {
			width: 150px;
		}
		.note {
			display: inline-flex;
			align-items: center;
			gap: 6px;
			font-size: 12px;
			color: var(--ml-color-text-muted);
		}
		h3 {
			margin: 0;
			font-size: 16px;
			font-weight: 600;
		}
		.dlg {
			display: flex;
			flex-direction: column;
			gap: 14px;
			color: var(--ml-color-text-secondary);
		}
		.dlg p {
			margin: 0;
			line-height: 1.5;
		}
		.dlg .hint {
			font-size: 12px;
			color: var(--ml-color-text-muted);
		}
		.warn {
			display: flex;
			gap: 8px;
			padding: 9px 11px;
			border-radius: 8px;
			background: var(--ml-color-warning-subtle);
			color: var(--ml-color-text);
		}
		.warn ml-icon {
			flex: none;
			margin-top: 1px;
			color: var(--ml-color-warning);
		}
		.foot {
			display: flex;
			align-items: center;
			gap: 8px;
			width: 100%;
		}
	`,
})
export class AgentSessionComponent {
	@Service(AgentsStore) readonly agents!: AgentsStore;
	@Service(AiFeaturesStore) readonly ai!: AiFeaturesStore;
	@Service(RepoStore) readonly repos!: RepoStore;
	@Service(WorkspaceStore) readonly workspace!: WorkspaceStore;
	@Service(HostStore) readonly host!: HostStore;
	@Service(PipelineStore) readonly pipelines!: PipelineStore;
	@Service(OrchestratorStore) readonly orchestrators!: OrchestratorStore;
	@Service(LspService) readonly lsp!: LspService;
	@Service(ReviewMemoryStore) private readonly _reviewMemory!: ReviewMemoryStore;
	@Service(DialogService) private readonly _dialogs!: DialogService;
	elementRef!: HTMLElement;

	/** Write down a problem in this task's work that the review did not find (`text`: what was found, when a message says it). */
	reportMiss(s: AgentSession, text: string): void {
		const repo = this.repos.app()?.repos.find((r) => r.id === s.repoId);
		this._reviewMemory.report({ repoId: s.repoId, repo: repo?.name ?? '', branch: s.branch ?? '', text, tree: s.isolated && s.base ? { cwd: s.cwd, base: s.base } : null });
	}

	draft = '';
	/** The sent image shown large, as `session/name`. */
	bigShot: string | null = null;
	/** The session whose check is unfolded under its status line (the pill at the end of it). */
	checkOpen: string | null = null;
	/** The session whose list of links is unfolded under its status line. */
	linksOpen: string | null = null;
	/** The session whose review is unfolded under its status line. */
	reviewOpen: string | null = null;
	/** Merge dialog: the branch picked (or NEW_BRANCH), and the new branch's name and starting point. */
	into = '';
	newName = '';
	newFrom = '';
	/** Accept fix: the message the fix is committed with, and whether that commit is being made. */
	fixMessage = '';
	accepting = false;
	/** How many more items than the last `SHOWN_ITEMS` the transcript shows ("Show earlier"). */
	earlier = 0;
	/** Turns whose full reply is unfolded, as `session:index of its first item`. Memory only. */
	unfolded: ReadonlySet<string> = new Set();
	/** The newest turn starts unfolded: these are the ones folded by hand while newest. Memory only. */
	folded: ReadonlySet<string> = new Set();

	toggleTurn(key: string, newest = false): void {
		const next = new Set(newest ? this.folded : this.unfolded);
		if (!next.delete(key)) {
			next.add(key);
		}
		if (newest) {
			this.folded = next;
		} else {
			this.unfolded = next;
		}
	}

	/** One of Claude's suggested answers, sent as the user's reply. */
	answer(s: AgentSession, choice: string): void {
		void this.agents.send(s.id, choice);
	}
	private _seen = 0;
	private _shown: string | null = null;
	/** Set by "Show earlier": how far the view was from the end, to put it back there once the older items are in. */
	private _fromEnd: number | null = null;

	/** Older items come in above what is on screen, which stays where it is. */
	showEarlier(): void {
		const log = this.elementRef.shadowRoot?.querySelector('.log');
		this._fromEnd = log ? log.scrollHeight - log.scrollTop : null;
		this.earlier += SHOWN_ITEMS;
	}

	/** Keep the newest message in view as the transcript grows, and count what is on screen as read. */
	onRender(): void {
		const agents = this.agents;
		const s = agents.asking() || agents.comparing() ? null : agents.selected();
		const count = s?.items.length ?? 0;
		const log = this.elementRef.shadowRoot?.querySelector('.log');
		if ((s?.id ?? null) !== this._shown && this.earlier) {
			this.earlier = 0; // another session starts from its last items again
		}
		if (this._fromEnd !== null) {
			if (log) {
				log.scrollTop = log.scrollHeight - this._fromEnd;
			}
			this._fromEnd = null;
			this._seen = count;
		} else if (count !== this._seen || (s?.id ?? null) !== this._shown) {
			this._seen = count;
			this._shown = s?.id ?? null;
			if (log) {
				log.scrollTop = log.scrollHeight;
			}
		}
		if (s?.unread && document.visibilityState === 'visible') {
			const id = s.id;
			queueMicrotask(() => agents.seen(id));
		}
	}

	/** One of the session's web addresses, opened in the browser. */
	openLink(s: AgentSession, url: string): void {
		void this.agents.follow(s, { kind: 'url', url });
	}

	/** A link in an answer was clicked. */
	readonly follow = (ref: Parameters<AgentsStore['follow']>[1]): void => {
		const s = this.agents.selected();
		if (s) {
			void this.agents.follow(s, ref);
		}
	};

	async openMerge(s: AgentSession): Promise<void> {
		await Promise.all([this.repos.loadBranches(), this.agents.loadWorktrees()]);
		const main = this.agents.worktrees().find((w) => w.isMain)?.branch ?? '';
		const tail = (s.branch ?? '').split('/').pop() ?? '';
		this.into = main && main !== s.branch ? main : NEW_BRANCH;
		this.newName = tail ? `feature/${tail}` : '';
		this.newFrom = main || (this.repos.branches().find((b) => !b.isRemote && b.name !== s.branch)?.name ?? '');
		// A commit subject from the cause: its first clause, cut at a word. The user edits it in the dialog.
		const cause = (s.investigation?.report?.summary ?? s.title).split('\n')[0];
		const clause = cause.split(/[:;.]\s|,\s(?:and|which|so)\s/)[0];
		this.fixMessage = `Fix: ${clause.length > 66 ? `${clause.slice(0, 66).replace(/\s+\S*$/, '')}…` : clause}`;
		this._dialogs.open('agent-merge' as DialogId);
	}

	closeDialog(id: string): void {
		this._dialogs.close(id as DialogId);
	}

	askDiscard(): void {
		this._dialogs.open('investigate-discard' as DialogId);
	}

	async discard(s: AgentSession): Promise<void> {
		this.closeDialog('investigate-discard');
		await this.agents.discard(s);
	}

	closeMerge(): void {
		this._dialogs.close('agent-merge' as DialogId);
	}

	async merge(s: AgentSession, commitFirst = false): Promise<void> {
		const creating = this.into === NEW_BRANCH;
		const into = creating ? this.newName.trim() : this.into;
		if (commitFirst) {
			const test = s.investigation?.report?.test;
			this.accepting = true;
			const committed = await this.agents.commitFix(s, this.fixMessage.trim(), test ? `Adds the test ${test.name}.` : '');
			this.accepting = false;
			if (!committed) {
				return;
			}
		}
		if (await this.agents.merge(s, into, creating ? this.newFrom : null, this.agents.cleanupAfterMerge())) {
			this.closeMerge();
		}
	}

	/** A pull request is made from the checkout on screen, so the agent's worktree becomes it first. */
	async openPr(s: AgentSession): Promise<void> {
		this.closeMerge();
		await this.agents.view(s.cwd, 'changes');
		this.host.openPr();
	}

	send(): void {
		const s = this.agents.selected();
		if (s?.kind === 'orchestrate' && s.status === 'running') {
			// Its turns are short and it is told of things all the time: a message waits for the end of one instead of being lost.
			if (this.draft.trim()) {
				this.orchestrators.say(s.id, this.draft);
				this.draft = '';
			}
			return;
		}
		// Not while a turn runs or an image is still being made ready: nothing would be sent, and the draft would be gone.
		if (!s || s.status === 'running' || this.agents.attaching()[s.id]) {
			return;
		}
		const images = this.agents.attached()[s.id] ?? [];
		if (this.draft.trim() || images.length) {
			// A task's pipeline takes the message as a change to its plan, or as more work to commit and check.
			void (s.pipeline ? this.pipelines.message(s.id, this.draft, this.agents.takeAttached(s.id)) : this.agents.send(s.id, this.draft, { images: this.agents.takeAttached(s.id) }));
			this.draft = '';
		}
	}

	/** Cmd/Ctrl+Enter sends. */
	readonly keydown = (e: KeyboardEvent): void => {
		if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
			e.preventDefault();
			this.send();
		}
	};
}
