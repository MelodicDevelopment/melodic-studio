/**
 * The Map of the agents, without the drawing: where every node goes (`layout`), how the picture moves from
 * one state to the next (`Scene`), the camera, and which node an arrow key means. No side effects and no
 * clock of its own: time is passed in. `components/agents/map.component.ts` draws it.
 *
 * The user and the orchestrator are the centre. Jobs branch to both sides, a job's agents hang off it.
 */
import type { Stance } from './attention.ts';

/** What a node's colour says: who it waits on. `idle` is an agent whose turn has not come, or a hub. */
export type Tone = Stance | 'idle';
export const TONES: readonly Tone[] = ['working', 'blocked', 'needs-me', 'done', 'idle'];

export type NodeKind = 'me' | 'orchestrator' | 'project' | 'job' | 'agent';

export interface MapNode {
	id: string;
	kind: NodeKind;
	/** The node its line comes from; null for the one in the middle. */
	parent: string | null;
	name: string;
	/** One line: what it does or waits for. */
	status: string;
	tone: Tone;
	/** A count on its corner: how many things wait on the user. */
	badge?: number;
}

export interface Box {
	x: number;
	y: number;
	w: number;
	h: number;
}

const SIZES: Record<NodeKind, { w: number; h: number }> = { me: { w: 136, h: 46 }, orchestrator: { w: 136, h: 46 }, project: { w: 150, h: 44 }, job: { w: 190, h: 46 }, agent: { w: 142, h: 36 } };
/** Room between a node and the ones hanging off it, and between neighbours. */
const REACH = 48;
const GAP: Record<NodeKind, number> = { me: 0, orchestrator: 0, project: 34, job: 22, agent: 8 };
const CENTRE_GAP = 26;

/**
 * Where every node goes; `x` and `y` are its middle. An orchestrator on the user's own line stands right under
 * them, and its jobs and the user's own share the two sides. `sides` remembers which side a branch is on, so
 * one that ends never makes the others change sides; it is updated in place.
 */
export function layout(nodes: MapNode[], sides: Map<string, 1 | -1> = new Map()): Map<string, Box> {
	const out = new Map<string, Box>();
	const root = nodes.find((n) => n.parent === null);
	if (!root) {
		return out;
	}
	const kids = new Map<string, MapNode[]>();
	for (const n of nodes) {
		if (n.parent !== null) {
			kids.set(n.parent, [...(kids.get(n.parent) ?? []), n]);
		}
	}
	const hub = (kids.get(root.id) ?? []).find((n) => n.kind === 'orchestrator') ?? null;
	const branches = [...(kids.get(root.id) ?? []).filter((n) => n !== hub), ...(hub ? (kids.get(hub.id) ?? []) : [])];
	const tall = new Map<string, number>();
	const measure = (n: MapNode): number => {
		const under = kids.get(n.id) ?? [];
		const sum = under.reduce((total, k, i) => total + measure(k) + (i ? GAP[k.kind] : 0), 0);
		const h = Math.max(SIZES[n.kind].h, sum);
		tall.set(n.id, h);
		return h;
	};
	branches.forEach(measure);
	for (const id of [...sides.keys()]) {
		if (!branches.some((b) => b.id === id)) {
			sides.delete(id);
		}
	}
	const filled = { 1: 0, [-1]: 0 } as Record<1 | -1, number>;
	const take = (b: MapNode, side: 1 | -1): void => {
		sides.set(b.id, side);
		filled[side] += tall.get(b.id)! + GAP[b.kind];
	};
	branches.filter((b) => sides.has(b.id)).forEach((b) => take(b, sides.get(b.id)!));
	branches.filter((b) => !sides.has(b.id)).forEach((b) => take(b, filled[1] <= filled[-1] ? 1 : -1));

	const mid = hub ? (SIZES.me.h + CENTRE_GAP) / 2 : 0;
	out.set(root.id, { x: 0, y: -mid, ...SIZES[root.kind] });
	if (hub) {
		out.set(hub.id, { x: 0, y: mid, ...SIZES[hub.kind] });
	}
	const place = (list: MapNode[], side: 1 | -1, edge: number, centre: number): void => {
		const total = list.reduce((sum, n, i) => sum + tall.get(n.id)! + (i ? GAP[n.kind] : 0), 0);
		let top = centre - total / 2;
		list.forEach((n, i) => {
			top += i ? GAP[n.kind] : 0;
			const size = SIZES[n.kind];
			const y = top + tall.get(n.id)! / 2;
			out.set(n.id, { x: side * (edge + size.w / 2), y, ...size });
			place(kids.get(n.id) ?? [], side, edge + size.w + REACH, y);
			top += tall.get(n.id)!;
		});
	};
	for (const side of [1, -1] as const) {
		place(branches.filter((b) => sides.get(b.id) === side), side, SIZES[root.kind].w / 2 + REACH, 0);
	}
	return out;
}

// ---- the camera -------------------------------------------------------------------

/** What is in the middle of the view, and how large. */
export interface Camera {
	x: number;
	y: number;
	zoom: number;
}

export const MIN_ZOOM = 0.2;
export const MAX_ZOOM = 2;

/** The camera that shows all of `boxes` in a view of `w` by `h`, no larger than `most`. */
export function fit(boxes: Iterable<Box>, w: number, h: number, most = 1.15, margin = 28): Camera {
	let [left, top, right, bottom] = [Infinity, Infinity, -Infinity, -Infinity];
	for (const b of boxes) {
		left = Math.min(left, b.x - b.w / 2);
		right = Math.max(right, b.x + b.w / 2);
		top = Math.min(top, b.y - b.h / 2);
		bottom = Math.max(bottom, b.y + b.h / 2);
	}
	if (left > right) {
		return { x: 0, y: 0, zoom: 1 };
	}
	const zoom = Math.min(most, (w - margin * 2) / (right - left), (h - margin * 2) / (bottom - top));
	return { x: (left + right) / 2, y: (top + bottom) / 2, zoom: Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, zoom)) };
}

/** Zoom by `factor` with the point at `px`,`py` of the view (from its middle) staying where it is. */
export function zoomAt(c: Camera, factor: number, px: number, py: number): Camera {
	const zoom = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, c.zoom * factor));
	return { x: c.x + px / c.zoom - px / zoom, y: c.y + py / c.zoom - py / zoom, zoom };
}

/** The camera moved just enough to have `b` in view; the same one when it is. */
export function reveal(c: Camera, b: Box, w: number, h: number, margin = 16): Camera {
	const shift = (at: number, size: number, centre: number, view: number): number => {
		const half = Math.max(0, view / 2 - margin) / c.zoom - size / 2;
		return half <= 0 ? at : Math.max(at - half, Math.min(at + half, centre));
	};
	const x = shift(b.x, b.w, c.x, w);
	const y = shift(b.y, b.h, c.y, h);
	return x === c.x && y === c.y ? c : { ...c, x, y };
}

export type Direction = 'left' | 'right' | 'up' | 'down';

/** The nearest node that way: along the arrow first, straying from its line costs double. Null at the edge. */
export function towards(boxes: Map<string, Box>, from: string, way: Direction): string | null {
	const at = boxes.get(from);
	if (!at) {
		return null;
	}
	const flat = way === 'left' || way === 'right';
	const sign = way === 'left' || way === 'up' ? -1 : 1;
	let best: string | null = null;
	let least = Infinity;
	for (const [id, b] of boxes) {
		const along = (flat ? b.x - at.x : b.y - at.y) * sign;
		const aside = Math.abs(flat ? b.y - at.y : b.x - at.x);
		const cost = along + aside * 2;
		if (id !== from && along > 4 && cost < least) {
			best = id;
			least = cost;
		}
	}
	return best;
}

// ---- motion -----------------------------------------------------------------------

/** Every movement takes this long, eased in and out. */
export const MOVE_MS = 320;
/** A handoff's dot along its line. */
export const PULSE_MS = 400;

export function ease(t: number): number {
	return t <= 0 ? 0 : t >= 1 ? 1 : t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2;
}

/** x, y, size, opacity, then a share for each of `TONES`, so a colour fades into the next whatever the theme. */
type Look = number[];

export interface Drawn {
	node: MapNode;
	box: Box;
	look: Look;
	leaving: boolean;
	from: Look;
	to: Look;
	start: number;
}

/** Something is handed over: a dot runs along the line of `child`, towards it or back from it. */
export interface Pulse {
	child: string;
	back: boolean;
	start: number;
}

function lookOf(n: MapNode, b: Box): Look {
	const done = n.tone === 'done' && n.kind === 'job';
	return [b.x, b.y, done ? 0.88 : 1, done ? 0.45 : 1, ...TONES.map((t) => (t === n.tone ? 1 : 0))];
}

/** What is on screen between two states. `update` gives it the new state, `step` moves it on and says whether it is still moving. */
export class Scene {
	readonly drawn = new Map<string, Drawn>();
	pulses: Pulse[] = [];
	boxes: Map<string, Box> = new Map();
	private readonly _sides = new Map<string, 1 | -1>();

	/** `still`: no motion (the first picture, or the user prefers none). Answers whether anything has to move. */
	update(nodes: MapNode[], now: number, still = false): boolean {
		this.step(now);
		this.boxes = layout(nodes, this._sides);
		const here = new Set<string>();
		for (const n of nodes) {
			const box = this.boxes.get(n.id);
			if (!box) {
				continue;
			}
			here.add(n.id);
			const to = lookOf(n, box);
			const was = this.drawn.get(n.id);
			if (!was) {
				// It grows out of the node it hangs off, wherever that is right now.
				const origin = n.parent !== null ? this.drawn.get(n.parent)?.look : undefined;
				const from = [origin?.[0] ?? box.x, origin?.[1] ?? box.y, 0.2, 0, ...to.slice(4)];
				this.drawn.set(n.id, { node: n, box, look: still ? [...to] : from, from: still ? to : [...from], to, start: still ? -Infinity : now, leaving: false });
				if (!still && n.tone === 'working') {
					this.pulses.push({ child: n.id, back: false, start: now });
				}
				continue;
			}
			if (!still && n.parent !== null && was.node.tone !== n.tone && (was.node.tone === 'working') !== (n.tone === 'working')) {
				this.pulses.push({ child: n.id, back: n.tone !== 'working', start: now });
			}
			was.node = n;
			was.box = box;
			if (was.leaving || to.some((v, i) => v !== was.to[i])) {
				Object.assign(was, { from: [...was.look], to, start: still ? -Infinity : now, leaving: false });
			}
		}
		for (const [id, d] of this.drawn) {
			if (!here.has(id) && !d.leaving) {
				const to = [...d.look];
				to[2] = 0.5;
				to[3] = 0;
				Object.assign(d, { from: [...d.look], to, start: still ? -Infinity : now, leaving: true });
			}
		}
		return this.step(now);
	}

	step(now: number): boolean {
		let moving = false;
		for (const [id, d] of this.drawn) {
			const t = (now - d.start) / MOVE_MS;
			if (t >= 1) {
				d.look = [...d.to];
				if (d.leaving) {
					this.drawn.delete(id);
				}
				continue;
			}
			moving = true;
			const k = ease(t);
			for (let i = 0; i < d.look.length; i++) {
				d.look[i] = d.from[i] + (d.to[i] - d.from[i]) * k;
			}
		}
		this.pulses = this.pulses.filter((p) => now - p.start < PULSE_MS && this.drawn.has(p.child));
		return moving || this.pulses.length > 0;
	}
}

/** The line from a node to one hanging off it: a curve that leaves and arrives level, or straight down inside the centre. */
export function curve(parent: { x: number; y: number; w: number; h: number }, child: { x: number; y: number; w: number; h: number }): [number, number, number, number, number, number, number, number] {
	if (Math.abs(child.x - parent.x) < 1) {
		const way = Math.sign(child.y - parent.y) || 1;
		const [a, b] = [parent.y + (way * parent.h) / 2, child.y - (way * child.h) / 2];
		return [parent.x, a, parent.x, a, child.x, b, child.x, b];
	}
	const way = Math.sign(child.x - parent.x);
	const a = parent.x + (way * parent.w) / 2;
	const b = child.x - (way * child.w) / 2;
	const mid = (a + b) / 2;
	return [a, parent.y, mid, parent.y, mid, child.y, b, child.y];
}

/** The point at `t` (0 to 1) of such a line. */
export function along(c: ReturnType<typeof curve>, t: number): [number, number] {
	const u = 1 - t;
	const at = (a: number, b: number, d: number, e: number): number => u * u * u * a + 3 * u * u * t * b + 3 * u * t * t * d + t * t * t * e;
	return [at(c[0], c[2], c[4], c[6]), at(c[1], c[3], c[5], c[7])];
}
