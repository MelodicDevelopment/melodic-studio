/**
 * The web addresses in what was written in an agent session: the ones its last message holds
 * (offered as buttons where the session waits on the user) and all of them (the session's
 * "Links" list). Only http(s) addresses, exactly as written; what a button or a row says is
 * worked out from the address itself (`linkLabel`), never from a label Claude gave it.
 */

const FENCE = /^[ \t]{0,3}(`{3,}|~{3,})/;
const ADDRESS = /https?:\/\/[^\s<>"'`]+/gi;

/**
 * An address as found in prose, without what only ends the sentence around it: "(see https://a.dev/x)."
 * A closing bracket stays when the address opened it (`…/wiki/Rust_(language)`).
 */
export function trimUrl(found: string): string {
	let url = found;
	for (;;) {
		const last = url[url.length - 1];
		const unopened = last === ')' && (url.match(/\)/g)?.length ?? 0) > (url.match(/\(/g)?.length ?? 0);
		if (!url || !('.,;:!?]}*~'.includes(last) || unopened)) {
			return url;
		}
		url = url.slice(0, -1);
	}
}

/** The address when it is one a browser can go to (http or https, with a host), else null. */
function usable(url: string): string | null {
	try {
		const u = new URL(url);
		return (u.protocol === 'http:' || u.protocol === 'https:') && u.hostname ? url : null;
	} catch {
		return null;
	}
}

/**
 * The http(s) addresses in a Markdown text, in the order written, each once. Fenced code blocks
 * are passed over, as they are in the transcript: an address in a code sample is an example.
 */
export function urlsIn(text: string): string[] {
	if (!/https?:\/\//i.test(text)) {
		return [];
	}
	const out: string[] = [];
	let fence: string | null = null;
	for (const line of text.split(/\r?\n/)) {
		const mark = FENCE.exec(line)?.[1];
		if (fence) {
			if (mark && mark[0] === fence[0] && mark.length >= fence.length && !line.trim().slice(mark.length).trim()) {
				fence = null;
			}
			continue;
		}
		if (mark) {
			fence = mark;
			continue;
		}
		for (const m of line.matchAll(ADDRESS)) {
			// In `[label](address)` the address ends at the bracket that closes the link.
			const target = /\]\(\s*<?$/.test(line.slice(0, m.index));
			const url = usable(target ? m[0].split(')')[0] : trimUrl(m[0]));
			if (url && !out.includes(url)) {
				out.push(url);
			}
		}
	}
	return out;
}

const MAX_LABEL = 40;

/**
 * A few words for an address, from the address alone: "Pull request #12", "Issue #7", else its
 * host and path ("localhost:5173/orders"). The shapes are the ones GitHub, GitLab, Azure DevOps
 * and Bitbucket use; where the link really goes is the tooltip's business.
 */
export function linkLabel(url: string): string {
	let u: URL;
	try {
		u = new URL(url);
	} catch {
		return url;
	}
	const path = u.pathname;
	const n = (shape: RegExp): string | null => shape.exec(path)?.[1] ?? null;
	const pull = n(/\/(?:pull|pulls|pull-requests|pullrequest)\/(\d+)(?:\/|$)/);
	if (pull) {
		return `Pull request #${pull}`;
	}
	if (/\/pull\/new\/|\/pullrequestcreate$|\/merge_requests\/new$/.test(path)) {
		return 'New pull request';
	}
	const merge = n(/\/merge_requests\/(\d+)(?:\/|$)/);
	if (merge) {
		return `Merge request !${merge}`;
	}
	const issue = n(/\/issues\/(\d+)(?:\/|$)/);
	if (issue) {
		return `Issue #${issue}`;
	}
	const item = n(/\/_workitems\/edit\/(\d+)(?:\/|$)/);
	if (item) {
		return `Work item ${item}`;
	}
	const run = n(/\/actions\/runs\/(\d+)(?:\/|$)/);
	if (run) {
		return 'Workflow run';
	}
	const commit = n(/\/commits?\/([0-9a-f]{7,40})(?:\/|$)/);
	if (commit) {
		return `Commit ${commit.slice(0, 7)}`;
	}
	const full = u.host.replace(/^www\./, '') + path.replace(/\/+$/, '');
	return full.length > MAX_LABEL ? `${full.slice(0, MAX_LABEL - 1)}…` : full;
}

/** What the functions below need of a transcript item (AgentItem in agents.store.ts). */
export interface LinkItem {
	kind: 'user' | 'text' | 'tool' | 'error';
	text: string;
	/** The brief taken out of a reply: its addresses were read before its lines were shortened. */
	brief?: { links?: string[] };
}

/** An item's addresses, read once: a transcript is looked through on every render. */
const READ = new WeakMap<LinkItem, { text: string; brief: LinkItem['brief']; urls: string[] }>();

function itemUrls(item: LinkItem): string[] {
	if (item.kind !== 'user' && item.kind !== 'text') {
		return [];
	}
	const had = READ.get(item);
	if (had && had.text === item.text && had.brief === item.brief) {
		return had.urls;
	}
	// What the brief asks for comes first: it is what the user is waiting to act on.
	const urls = [...new Set([...(item.brief?.links ?? []), ...urlsIn(item.text)])];
	READ.set(item, { text: item.text, brief: item.brief, urls });
	return urls;
}

/** The addresses in the agent's last message of the latest turn; none when that message has none. */
export function lastLinks(items: readonly LinkItem[]): string[] {
	for (let i = items.length - 1; i >= 0; i--) {
		const item = items[i];
		if (item.kind === 'user') {
			break;
		}
		if (item.kind === 'text' && (item.text.trim() || item.brief)) {
			return itemUrls(item);
		}
	}
	return [];
}

/** Every address written in a session, by the agent or the user, each once, the latest first. */
export function allLinks(items: readonly LinkItem[]): string[] {
	const out = new Set<string>();
	for (let i = items.length - 1; i >= 0; i--) {
		for (const url of itemUrls(items[i])) {
			out.add(url);
		}
	}
	return [...out];
}
