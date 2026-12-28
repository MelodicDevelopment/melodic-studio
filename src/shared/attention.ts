/**
 * Where an agent session or a Claude conversation stands for the person at the keyboard:
 * something to look at, something still running, or done. The Agents tab groups its list
 * by it, and the toolbar counts the first.
 */
export type Bucket = 'needs' | 'working' | 'done';

/**
 * Who something waits on, the one definition every view uses: nobody (it works), something outside
 * (`blocked`), the user, or it is done. A job says it itself (`jobState` in shared/job.ts); anything
 * else is worked out from its state by `bucketOf`. In the lists a blocked one is among "Needs you".
 */
export type Stance = 'working' | 'blocked' | 'needs-me' | 'done';

export const STANCE_LABELS: Record<Stance, string> = { working: 'Working', blocked: 'Blocked', 'needs-me': 'Needs you', done: 'Done' };

export function stanceOf(bucket: Bucket, blocked = false): Stance {
	return bucket === 'needs' ? (blocked ? 'blocked' : 'needs-me') : bucket;
}

/** A session's state (AgentState in agents.store.ts; a conversation's is mapped to it by `convAgentState`). */
export type Standing = 'working' | 'failed' | 'review' | 'stopped' | 'finished';

export const BUCKETS: readonly { key: Bucket; label: string }[] = [
	{ key: 'needs', label: 'Needs you' },
	{ key: 'working', label: 'Working' },
	{ key: 'done', label: 'Done' },
];

/**
 * `unread` is "it ended since it was last on screen": that is the user's turn too,
 * until they have looked. A failed or stopped one that was seen is done.
 */
export function bucketOf(state: Standing, unread: boolean): Bucket {
	if (state === 'working') {
		return 'working';
	}
	return state === 'review' || unread ? 'needs' : 'done';
}

/** Rows that stand together (the attempts of one task) go where the most pressing of them goes. */
export function mostPressing(buckets: Bucket[]): Bucket {
	return buckets.includes('needs') ? 'needs' : buckets.includes('working') ? 'working' : 'done';
}
