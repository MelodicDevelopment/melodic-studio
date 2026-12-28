import { MelodicComponent } from '@melodicdev/core/components';
import { html, css, repeat } from '@melodicdev/core/template';
import { MOVE_MS, PULSE_MS, Scene, TONES, along, curve, ease, fit, reveal, towards, zoomAt, type Camera, type Direction, type Drawn, type MapNode, type Tone } from '../../shared/agent-map';
import { STANCE_LABELS, type Stance } from '../../shared/attention';

type Rgb = [number, number, number];
interface Palette {
	tones: Rgb[];
	surface: Rgb;
	text: Rgb;
	muted: Rgb;
	line: Rgb;
	focus: Rgb;
	badge: Rgb;
	onBadge: Rgb;
	font: string;
}

/** The token each tone is drawn in. Never the only sign: the state is in the node's words too. */
const TOKENS: Record<Tone, string> = { working: '--ms-run', blocked: '--ml-color-warning', 'needs-me': '--ms-you', done: '--ms-add', idle: '--ml-color-border-strong' };
/** How much of its colour fills a node. What needs the user is the one that stands out. */
const FILL: Record<Tone, number> = { working: 0.12, blocked: 0.16, 'needs-me': 0.34, done: 0.06, idle: 0 };
const ARROWS: Record<string, Direction> = { ArrowLeft: 'left', ArrowRight: 'right', ArrowUp: 'up', ArrowDown: 'down' };
const LEGEND: Stance[] = ['needs-me', 'blocked', 'working', 'done'];
/** Under this size a node only has room for its name. */
const NAME_ONLY = 0.62;

const css3 = (c: Rgb, a = 1): string => `rgba(${c[0] | 0},${c[1] | 0},${c[2] | 0},${a})`;
const mix = (a: Rgb, b: Rgb, k: number): Rgb => [a[0] + (b[0] - a[0]) * k, a[1] + (b[1] - a[1]) * k, a[2] + (b[2] - a[2]) * k];

/** What the camera is on: everything, one node with what hangs off it, or wherever the user left it. */
type Aim = { on: 'all' } | { on: 'node'; id: string } | { on: 'free' };

/**
 * The agents as a mind map, drawn on a canvas. Over every node lies a real, invisible button, so clicks, focus,
 * the pointer and a screen reader are the browser's own. Nothing is drawn while nothing moves: the loop runs
 * for the length of a transition, and the soft pulse of what needs the user is a CSS animation under the canvas.
 * It holds no state of the agents: `nodes` is all it knows (`mapNodes`).
 */
@MelodicComponent({
	selector: 'ms-agents-map',
	template: (self: AgentsMapComponent) => {
		const tab = self.nodes.some((n) => n.id === self.focused) ? self.focused : self.nodes[0]?.id;
		return html`
			<div class="view" role="group" aria-label="Map of the agents. Arrow keys move, Enter opens, Escape shows everything." @wheel=${(e: WheelEvent) => self.wheel(e)} @pointerdown=${(e: PointerEvent) => self.drag(e)} @keydown=${(e: KeyboardEvent) => self.key(e)}>
				<div class="world halos" aria-hidden="true">${repeat(self.nodes.filter((n) => n.tone === 'needs-me' && n.kind !== 'agent'), (n) => n.id, (n) => html`<i data-halo=${n.id} class=${n.kind === 'me' ? 'me' : ''}></i>`)}</div>
				<canvas aria-hidden="true"></canvas>
				<div class="world">
					${repeat(self.nodes, (n) => n.id, (n) => html`<button
						data-node=${n.id}
						tabindex=${n.id === tab ? '0' : '-1'}
						aria-label=${`${n.name}. ${n.tone === 'idle' || n.kind === 'me' || n.status === STANCE_LABELS[n.tone] ? '' : `${STANCE_LABELS[n.tone]}. `}${n.status}`}
						title=${`${n.name}\n${n.status}`}
						@click=${() => self.press(n)}
						@focus=${() => self.focus(n.id)}
						@blur=${() => self.focus(null)}
						@pointerenter=${() => self.hover(n.id)}
						@pointerleave=${() => self.hover(null)}
					></button>`)}
				</div>
			</div>
			<div class="legend" aria-hidden="true">${LEGEND.map((t) => html`<span><i class=${t}></i>${STANCE_LABELS[t]}</span>`)}</div>
			<div class="tools">
				<button title="Zoom out" aria-label="Zoom out" @click=${() => self.zoom(1 / 1.3)}><ml-icon icon="minus" size="sm"></ml-icon></button>
				<button title="Zoom in" aria-label="Zoom in" @click=${() => self.zoom(1.3)}><ml-icon icon="plus" size="sm"></ml-icon></button>
				<button title="Show everything (Escape)" aria-label="Show everything" @click=${() => self.aimAt({ on: 'all' })}><ml-icon icon="corners-out" size="sm"></ml-icon></button>
			</div>
		`;
	},
	styles: () => css`
		:host {
			position: relative;
			display: block;
			flex: 1;
			min-height: 280px;
			overflow: hidden;
			border: 1px solid var(--ml-color-border-muted);
			border-radius: 12px;
			background: var(--ml-color-surface);
		}
		.view {
			position: absolute;
			inset: 0;
			overflow: hidden;
			touch-action: none;
			cursor: grab;
		}
		.view.held,
		.view.held button {
			cursor: grabbing;
		}
		canvas {
			position: absolute;
			inset: 0;
			width: 100%;
			height: 100%;
			pointer-events: none;
		}
		.world {
			position: absolute;
			left: 50%;
			top: 50%;
			width: 0;
			height: 0;
			transform-origin: 0 0;
		}
		.world button,
		.world i {
			all: unset;
			position: absolute;
			left: 0;
			top: 0;
			box-sizing: border-box;
		}
		.world button {
			border-radius: 14px;
			cursor: pointer;
		}
		/* What needs the user breathes: the only thing that moves while nothing happens. */
		.halos i::before {
			content: '';
			position: absolute;
			inset: 0;
			border-radius: 24px;
			background: var(--ms-you);
			filter: blur(14px);
			opacity: 0.4;
			animation: breathe 3.2s ease-in-out infinite;
		}
		/* The user's own node is the one to notice from across the room. */
		.halos .me::before {
			border-radius: 40px;
			opacity: 0.75;
			animation: throb 2s ease-in-out infinite;
		}
		@keyframes throb {
			0%,
			100% {
				opacity: 0.35;
				transform: scale(0.96);
			}
			50% {
				opacity: 0.95;
				transform: scale(1.14, 1.3);
			}
		}
		@keyframes breathe {
			0%,
			100% {
				opacity: 0.18;
			}
			50% {
				opacity: 0.5;
			}
		}
		@media (prefers-reduced-motion: reduce) {
			.halos i::before,
			.halos .me::before {
				animation: none;
			}
		}
		.legend,
		.tools {
			position: absolute;
			bottom: 10px;
			display: flex;
			align-items: center;
		}
		.legend {
			left: 14px;
			gap: 14px;
			font-size: 11px;
			color: var(--ml-color-text-muted);
			pointer-events: none;
		}
		.legend span {
			display: inline-flex;
			align-items: center;
			gap: 5px;
		}
		.legend i {
			width: 8px;
			height: 8px;
			border-radius: 50%;
			background: var(--ms-add);
		}
		.legend .needs-me {
			background: var(--ms-you);
		}
		.legend .blocked {
			background: var(--ml-color-warning);
		}
		.legend .working {
			background: var(--ms-run);
		}
		.tools {
			right: 10px;
			gap: 2px;
			padding: 2px;
			border: 1px solid var(--ml-color-border);
			border-radius: 8px;
			background: var(--ml-color-surface-raised);
		}
		.tools button {
			all: unset;
			display: inline-flex;
			align-items: center;
			justify-content: center;
			width: 26px;
			height: 26px;
			border-radius: 6px;
			color: var(--ml-color-text-muted);
			cursor: pointer;
		}
		.tools button:hover {
			background: var(--ms-hover);
			color: var(--ml-color-text);
		}
		.tools button:focus-visible {
			outline: 2px solid var(--ml-color-primary);
		}
	`,
})
export class AgentsMapComponent {
	elementRef!: HTMLElement;
	nodes: MapNode[] = [];
	/** The node with the focus, or last with it. */
	focused: string | null = null;

	readonly scene = new Scene();
	camera: Camera = { x: 0, y: 0, zoom: 1 };
	private _aim: Aim = { on: 'all' };
	private _pan: { from: Camera; to: Camera; start: number } | null = null;
	private _lit: string | null = null;
	private _ringed: string | null = null;
	private _frame = 0;
	private _w = 0;
	private _h = 0;
	private _given: MapNode[] | null = null;
	private _palette: Palette | null = null;
	private readonly _cut = new Map<string, string>();
	private _dragged = false;
	private readonly _ends: (() => void)[] = [];

	private get root(): ShadowRoot {
		return this.elementRef.shadowRoot!;
	}

	private get still(): boolean {
		return typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
	}

	onCreate(): void {
		const size = new ResizeObserver(() => this.measure());
		size.observe(this.elementRef);
		const theme = new MutationObserver(() => {
			this._palette = null;
			this.wake();
		});
		theme.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
		this._ends.push(() => size.disconnect(), () => theme.disconnect());
		// Names are cut to the width they have in the real font.
		void document.fonts?.ready.then(() => {
			this._cut.clear();
			this.wake();
		});
	}

	onDestroy(): void {
		cancelAnimationFrame(this._frame);
		this._ends.forEach((end) => end());
	}

	onRender(): void {
		if (this.nodes !== this._given) {
			const first = !this._given?.length;
			this._given = this.nodes;
			this.scene.update(this.nodes, performance.now(), first || this.still);
			this.follow(first);
		}
		// Also when only the buttons were drawn again: a new one has no place yet.
		this.wake();
	}

	// ---- the camera ------------------------------------------------------------

	private measure(): void {
		const first = !this._w;
		this._w = this.elementRef.clientWidth;
		this._h = this.elementRef.clientHeight;
		this.follow(true, first);
		this.wake();
	}

	/** Keep what the camera is on in view, after the map or the window changed. Where the user left it is left alone. */
	private follow(at_once = false, first = false): void {
		if (!this._w || (this._aim.on === 'free' && !first)) {
			return;
		}
		const aim = this._aim;
		if (aim.on === 'node' && !this.scene.boxes.has(aim.id)) {
			this._aim = { on: 'all' };
		}
		this.go(this.target(), at_once);
	}

	private target(): Camera {
		const boxes = this.scene.boxes;
		if (this._aim.on === 'node') {
			const id = this._aim.id;
			const part = this.nodes.filter((n) => n.id === id || n.parent === id).map((n) => boxes.get(n.id)!);
			return fit(part, this._w, this._h, 1.7, 60);
		}
		return fit(boxes.values(), this._w, this._h);
	}

	private go(to: Camera, at_once = false): void {
		const c = this.camera;
		if (at_once || this.still) {
			this.camera = to;
			this._pan = null;
		} else if (to.x !== c.x || to.y !== c.y || to.zoom !== c.zoom) {
			this._pan = { from: c, to, start: performance.now() };
		}
		this.wake();
	}

	aimAt(aim: Aim): void {
		this._aim = aim;
		if (aim.on !== 'free') {
			this.go(this.target());
		}
	}

	zoom(factor: number): void {
		this._aim = { on: 'free' };
		this.go(zoomAt(this._pan?.to ?? this.camera, factor, 0, 0));
	}

	wheel(e: WheelEvent): void {
		e.preventDefault();
		this._aim = { on: 'free' };
		this._pan = null;
		if (e.ctrlKey || e.metaKey) {
			const r = this.elementRef.getBoundingClientRect();
			this.camera = zoomAt(this.camera, Math.exp(-e.deltaY * 0.01), e.clientX - r.left - this._w / 2, e.clientY - r.top - this._h / 2);
		} else {
			this.camera = { ...this.camera, x: this.camera.x + e.deltaX / this.camera.zoom, y: this.camera.y + e.deltaY / this.camera.zoom };
		}
		this.wake();
	}

	/** Dragging moves the map, also from a node: the click that ends a drag opens nothing. */
	drag(e: PointerEvent): void {
		this._dragged = false;
		if (e.button !== 0) {
			return;
		}
		const view = this.root.querySelector('.view')!;
		const [x0, y0, c0] = [e.clientX, e.clientY, this.camera];
		const move = (m: PointerEvent): void => {
			if (!this._dragged && Math.hypot(m.clientX - x0, m.clientY - y0) < 5) {
				return;
			}
			this._dragged = true;
			this._aim = { on: 'free' };
			this._pan = null;
			view.classList.add('held');
			this.camera = { ...c0, x: c0.x - (m.clientX - x0) / c0.zoom, y: c0.y - (m.clientY - y0) / c0.zoom };
			this.wake();
		};
		const end = (): void => {
			view.classList.remove('held');
			window.removeEventListener('pointermove', move);
			window.removeEventListener('pointerup', end);
			window.removeEventListener('pointercancel', end);
		};
		window.addEventListener('pointermove', move);
		window.addEventListener('pointerup', end);
		window.addEventListener('pointercancel', end);
		this._ends.push(end);
	}

	// ---- nodes -------------------------------------------------------------------

	/** A click or Enter. A job is framed first, and opened (`ms:open`, with the node's id) when it is already. */
	press(n: MapNode): void {
		if (this._dragged) {
			this._dragged = false;
			return;
		}
		if (n.kind === 'me') {
			this.aimAt({ on: 'all' });
		} else if ((n.kind === 'job' || n.kind === 'project') && !(this._aim.on === 'node' && this._aim.id === n.id)) {
			this.aimAt({ on: 'node', id: n.id });
		} else {
			this.elementRef.dispatchEvent(new CustomEvent('ms:open', { detail: n.id }));
		}
	}

	focus(id: string | null): void {
		if (id) {
			this.focused = id;
		}
		const el = id ? this.button(id) : null;
		this._ringed = el?.matches(':focus-visible') ? id : null;
		this.wake();
	}

	hover(id: string | null): void {
		this._lit = id;
		this.wake();
	}

	private button(id: string): HTMLElement | null {
		return this.root.querySelector<HTMLElement>(`[data-node="${CSS.escape(id)}"]`);
	}

	key(e: KeyboardEvent): void {
		if (e.key === 'Escape' && !(this._aim.on === 'all')) {
			e.preventDefault();
			e.stopPropagation();
			this.aimAt({ on: 'all' });
			return;
		}
		const way = ARROWS[e.key];
		const from = this.focused;
		if (!way || !from || e.metaKey || e.ctrlKey || e.altKey) {
			return;
		}
		e.preventDefault();
		const next = towards(this.scene.boxes, from, way);
		if (next) {
			this.button(next)?.focus({ preventScroll: true });
			const seen = reveal(this._pan?.to ?? this.camera, this.scene.boxes.get(next)!, this._w, this._h);
			if (seen !== (this._pan?.to ?? this.camera)) {
				this._aim = { on: 'free' };
				this.go(seen);
			}
		}
	}

	// ---- drawing -------------------------------------------------------------------

	/** Draw a frame soon, and go on for as long as something moves. */
	private wake(): void {
		this._frame ||= requestAnimationFrame((now) => {
			this._frame = 0;
			// A frame's time can be a little before the change that asked for it.
			const at = Math.max(now, performance.now());
			let moving = this.scene.step(at);
			if (this._pan) {
				const { from, to, start } = this._pan;
				const k = ease((at - start) / MOVE_MS);
				this.camera = { x: from.x + (to.x - from.x) * k, y: from.y + (to.y - from.y) * k, zoom: from.zoom * (to.zoom / from.zoom) ** k };
				if (k >= 1) {
					this._pan = null;
				} else {
					moving = true;
				}
			}
			this.draw(at);
			if (moving) {
				this.wake();
			}
		});
	}

	private palette(ctx: CanvasRenderingContext2D): Palette {
		if (this._palette) {
			return this._palette;
		}
		const style = getComputedStyle(this.elementRef);
		const rgb = (token: string): Rgb => {
			ctx.fillStyle = '#888888';
			ctx.fillStyle = style.getPropertyValue(token).trim(); // the canvas answers any colour as #rrggbb
			const n = parseInt(String(ctx.fillStyle).slice(1, 7), 16);
			return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
		};
		return (this._palette = {
			tones: TONES.map((t) => rgb(TOKENS[t])),
			surface: rgb('--ml-color-surface-raised'),
			text: rgb('--ml-color-text'),
			muted: rgb('--ml-color-text-muted'),
			line: rgb('--ml-color-border-strong'),
			focus: rgb('--ml-color-border-focus'),
			badge: rgb('--ms-you'),
			onBadge: rgb('--ml-color-text-inverse'),
			font: style.getPropertyValue('--ml-font-sans').trim() || 'sans-serif',
		});
	}

	/** Text cut to a width, remembered: measuring is the slow part of a frame. */
	private cut(ctx: CanvasRenderingContext2D, text: string, width: number): string {
		const key = `${ctx.font}|${width | 0}|${text}`;
		let out = this._cut.get(key);
		if (out === undefined) {
			out = text;
			if (ctx.measureText(text).width > width) {
				let [low, high] = [0, text.length];
				while (low < high) {
					const mid = (low + high + 1) >> 1;
					if (ctx.measureText(`${text.slice(0, mid).trimEnd()}…`).width <= width) {
						low = mid;
					} else {
						high = mid - 1;
					}
				}
				out = `${text.slice(0, low).trimEnd()}…`;
			}
			if (this._cut.size > 2000) {
				this._cut.clear();
			}
			this._cut.set(key, out);
		}
		return out;
	}

	private draw(now: number): void {
		const canvas = this.root.querySelector('canvas');
		const ctx = canvas?.getContext('2d');
		if (!canvas || !ctx || !this._w) {
			return;
		}
		const { x, y, zoom } = this.camera;
		const dpr = window.devicePixelRatio || 1;
		const [pw, ph] = [Math.round(this._w * dpr), Math.round(this._h * dpr)];
		if (canvas.width !== pw || canvas.height !== ph) {
			canvas.width = pw;
			canvas.height = ph;
		}
		const pal = this.palette(ctx);
		ctx.setTransform(1, 0, 0, 1, 0, 0);
		ctx.clearRect(0, 0, pw, ph);
		// Text and lines are drawn at the size they are seen, so they are sharp at every zoom.
		ctx.setTransform(dpr * zoom, 0, 0, dpr * zoom, pw / 2 - x * zoom * dpr, ph / 2 - y * zoom * dpr);
		const colour = (d: Drawn): Rgb => {
			const c: Rgb = [0, 0, 0];
			pal.tones.forEach((t, i) => t.forEach((v, j) => (c[j] += v * d.look[4 + i])));
			return c;
		};
		const placed = (d: Drawn) => ({ x: d.look[0], y: d.look[1], w: d.box.w * d.look[2], h: d.box.h * d.look[2] });
		const lines = new Map<string, ReturnType<typeof curve>>();
		for (const [id, d] of this.scene.drawn) {
			const parent = d.node.parent !== null ? this.scene.drawn.get(d.node.parent) : null;
			if (!parent) {
				continue;
			}
			const c = curve(placed(parent), placed(d));
			lines.set(id, c);
			const plain = d.look[4 + TONES.indexOf('idle')] + d.look[4 + TONES.indexOf('done')];
			ctx.strokeStyle = css3(mix(colour(d), pal.line, plain), d.look[3] * (0.9 - 0.15 * plain));
			ctx.lineWidth = 2 - 0.6 * plain;
			ctx.beginPath();
			ctx.moveTo(c[0], c[1]);
			ctx.bezierCurveTo(c[2], c[3], c[4], c[5], c[6], c[7]);
			ctx.stroke();
		}
		for (const p of this.scene.pulses) {
			const c = lines.get(p.child);
			if (c) {
				const t = ease((now - p.start) / PULSE_MS);
				const [px, py] = along(c, p.back ? 1 - t : t);
				ctx.fillStyle = css3(colour(this.scene.drawn.get(p.child)!), Math.sin(Math.PI * Math.min(1, (now - p.start) / PULSE_MS)));
				ctx.beginPath();
				ctx.arc(px, py, 5, 0, Math.PI * 2);
				ctx.fill();
			}
		}
		ctx.textBaseline = 'middle';
		for (const [id, d] of this.scene.drawn) {
			const { w, h } = placed(d);
			this.node(ctx, pal, d, colour(d), w, h, id === this._lit, id === this._ringed, zoom);
		}
		this.settle(x, y, zoom);
	}

	private node(ctx: CanvasRenderingContext2D, pal: Palette, d: Drawn, tone: Rgb, w: number, h: number, lit: boolean, ringed: boolean, zoom: number): void {
		const [x, y, size, alpha] = d.look;
		const strength = TONES.reduce((sum, t, i) => sum + FILL[t] * d.look[4 + i], 0) + (lit ? 0.1 : 0);
		const urgent = d.look[4 + TONES.indexOf('needs-me')];
		const round = Math.min(h / 2, d.node.kind === 'me' || d.node.kind === 'orchestrator' ? h / 2 : 11);
		ctx.globalAlpha = lit || ringed ? Math.max(alpha, Math.min(1, alpha * 2)) : alpha;
		ctx.beginPath();
		ctx.roundRect(x - w / 2, y - h / 2, w, h, round);
		ctx.fillStyle = css3(mix(pal.surface, tone, strength));
		ctx.fill();
		ctx.strokeStyle = css3(lit ? mix(tone, pal.text, 0.25) : tone);
		ctx.lineWidth = 1.3 + urgent;
		ctx.stroke();
		if (ringed) {
			ctx.beginPath();
			ctx.roundRect(x - w / 2 - 4, y - h / 2 - 4, w + 8, h + 8, round + 4);
			ctx.strokeStyle = css3(pal.focus);
			ctx.lineWidth = 2.5;
			ctx.stroke();
		}
		if (d.node.badge) {
			const words = d.node.badge > 99 ? '99+' : String(d.node.badge);
			ctx.font = `700 12px ${pal.font}`;
			const wide = Math.max(22, ctx.measureText(words).width + 12);
			const [bx, by] = [x + w / 2 - 10, y - h / 2 + 2];
			ctx.beginPath();
			ctx.roundRect(bx - wide / 2, by - 11, wide, 22, 11);
			ctx.fillStyle = css3(pal.badge);
			ctx.fill();
			ctx.strokeStyle = css3(pal.surface);
			ctx.lineWidth = 2;
			ctx.stroke();
			ctx.fillStyle = css3(pal.onBadge);
			ctx.textAlign = 'center';
			ctx.fillText(words, bx, by + 0.5);
		}
		if (size < 0.5) {
			ctx.globalAlpha = 1;
			return;
		}
		const small = d.node.kind === 'agent';
		const centred = d.node.kind === 'me' || d.node.kind === 'orchestrator';
		const room = w - 24;
		const at = centred ? x : x - w / 2 + 12;
		ctx.textAlign = centred ? 'center' : 'left';
		const only = zoom < NAME_ONLY;
		const name = only ? Math.min(small ? 17 : 20, 10.5 / zoom) : small ? 12 : 13;
		ctx.font = `600 ${(name * size).toFixed(1)}px ${pal.font}`;
		ctx.fillStyle = css3(pal.text);
		ctx.fillText(this.cut(ctx, d.node.name, room), at, only ? y : y - (small ? 7 : 8.5) * size);
		if (!only) {
			ctx.font = `400 ${((small ? 10.5 : 11) * size).toFixed(1)}px ${pal.font}`;
			ctx.fillStyle = css3(mix(pal.muted, pal.text, Math.min(1, urgent * 0.85)));
			ctx.fillText(this.cut(ctx, d.node.status, room), at, y + (small ? 7.5 : 9) * size);
		}
		ctx.globalAlpha = 1;
	}

	/** The buttons and the halos go where the nodes were just drawn. */
	private settle(x: number, y: number, zoom: number): void {
		this.root.querySelectorAll<HTMLElement>('.world').forEach((el) => (el.style.transform = `scale(${zoom}) translate(${-x}px, ${-y}px)`));
		const put = (el: HTMLElement, id: string, more: number): void => {
			const d = this.scene.drawn.get(id);
			if (d) {
				const [w, h] = [d.box.w + more * 2, d.box.h + more * 2];
				el.style.width = `${w}px`;
				el.style.height = `${h}px`;
				el.style.transform = `translate(${d.look[0] - w / 2}px, ${d.look[1] - h / 2}px)`;
			}
		};
		this.root.querySelectorAll<HTMLElement>('[data-node]').forEach((el) => put(el, el.dataset.node!, 0));
		this.root.querySelectorAll<HTMLElement>('[data-halo]').forEach((el) => put(el, el.dataset.halo!, 10));
	}
}
