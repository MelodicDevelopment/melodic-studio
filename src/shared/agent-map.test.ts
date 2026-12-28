import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MOVE_MS, PULSE_MS, Scene, TONES, along, curve, ease, fit, layout, reveal, towards, zoomAt, type Box, type MapNode, type Tone } from './agent-map.ts';

const node = (id: string, kind: MapNode['kind'], parent: string | null, tone: Tone = 'working'): MapNode => ({ id, kind, parent, name: id, status: '', tone });
const centre = [node('me', 'me', null, 'idle'), node('orc', 'orchestrator', 'me', 'idle')];
const job = (id: string, tone: Tone = 'working', parent = 'orc'): MapNode[] => [node(id, 'job', parent, tone), ...['coder', 'reviewer', 'tester'].map((r) => node(`${id}/${r}`, 'agent', id, 'idle'))];
const many = (n: number): MapNode[] => [...centre, ...Array.from({ length: n }, (_, i) => job(`j${i}`)).flat()];

test('nothing overlaps with fifty nodes, and both sides are used', () => {
	const boxes = [...layout(many(12)).entries()];
	assert.equal(boxes.length, 50);
	for (const [i, [a, p]] of boxes.entries()) {
		for (const [b, q] of boxes.slice(i + 1)) {
			assert.ok(Math.abs(p.x - q.x) >= (p.w + q.w) / 2 || Math.abs(p.y - q.y) >= (p.h + q.h) / 2, `${a} is on ${b}`);
		}
	}
	const right = boxes.filter(([id, b]) => /^j\d+$/.test(id) && b.x > 0).length;
	assert.equal(right, 6);
});

test('a job that ends does not make the others change sides', () => {
	const sides = new Map<string, 1 | -1>();
	const before = layout(many(5), sides);
	const after = layout(many(5).filter((n) => !n.id.startsWith('j0')), sides);
	for (const id of ['j1', 'j2', 'j3', 'j4']) {
		assert.equal(Math.sign(after.get(id)!.x), Math.sign(before.get(id)!.x), id);
	}
	assert.equal(sides.has('j0'), false);
});

test('a new job grows out of the orchestrator, and one that goes fades where it is', () => {
	const s = new Scene();
	assert.equal(s.update(centre, 0, true), false, 'the first picture just stands there');
	assert.equal(s.update(many(1), 1000), true);
	const j = s.drawn.get('j0')!;
	assert.deepEqual([j.look[0], j.look[1], j.look[3]], [s.boxes.get('orc')!.x, s.boxes.get('orc')!.y, 0]);
	s.step(1000 + MOVE_MS / 2);
	assert.ok(j.look[3] > 0.4 && j.look[3] < 0.6);
	assert.equal(s.step(1000 + PULSE_MS + 1), false, 'and then nothing moves');
	assert.deepEqual(j.look.slice(0, 4), [s.boxes.get('j0')!.x, s.boxes.get('j0')!.y, 1, 1]);
	s.update(centre, 5000);
	assert.ok(s.drawn.get('j0')!.leaving);
	s.step(5000 + MOVE_MS);
	assert.equal(s.drawn.has('j0'), false);
});

test('a change in the middle of a movement goes on from where it is', () => {
	const s = new Scene();
	s.update([...centre, ...job('a')], 0, true);
	s.update([...centre, ...job('a', 'needs-me')], 1000);
	s.step(1100);
	const half = [...s.drawn.get('a')!.look];
	s.update([...centre, ...job('a', 'blocked')], 1100);
	assert.deepEqual(s.drawn.get('a')!.look, half);
	s.step(9000);
	assert.equal(s.drawn.get('a')!.look[4 + TONES.indexOf('blocked')], 1);
	assert.equal(s.drawn.get('a')!.look.slice(4).reduce((x, y) => x + y), 1);
});

test('a handoff runs out when a node starts working and back when it stops, and never without motion', () => {
	const s = new Scene();
	s.update([...centre, ...job('a', 'needs-me')], 0, true);
	s.update([...centre, ...job('a', 'working')], 1000);
	assert.deepEqual(s.pulses, [{ child: 'a', back: false, start: 1000 }]);
	s.update([...centre, ...job('a', 'needs-me')], 2000);
	assert.deepEqual(s.pulses, [{ child: 'a', back: true, start: 2000 }]);
	assert.equal(s.update([...centre, ...job('a', 'working'), ...job('b')], 3000, true), false);
	assert.deepEqual(s.pulses, []);
	assert.equal(s.drawn.get('b')!.look[3], 1);
});

test('the camera: everything fits, a zoom keeps its point, a node out of view is brought in', () => {
	const boxes = layout(many(12));
	const c = fit(boxes.values(), 900, 600);
	for (const b of boxes.values()) {
		assert.ok(Math.abs(b.x - c.x) + b.w / 2 <= 450 / c.zoom && Math.abs(b.y - c.y) + b.h / 2 <= 300 / c.zoom);
	}
	const z = zoomAt(c, 1.5, 100, -40);
	assert.ok(Math.abs(c.x + 100 / c.zoom - (z.x + 100 / z.zoom)) < 1e-9 && Math.abs(c.y - 40 / c.zoom - (z.y - 40 / z.zoom)) < 1e-9);
	assert.equal(reveal(c, boxes.get('j3')!, 900, 600), c);
	const near = { x: 0, y: 0, zoom: 1 };
	const far: Box = { x: 1000, y: 0, w: 100, h: 40 };
	assert.equal(reveal(near, far, 900, 600).x, 1000 + 50 + 16 - 450);
	assert.deepEqual(fit([], 900, 600), { x: 0, y: 0, zoom: 1 });
});

test('arrow keys go to the node that is that way', () => {
	const boxes = layout([...centre, ...job('a'), ...job('b')]);
	assert.equal(towards(boxes, 'me', 'down'), 'orc');
	assert.equal(towards(boxes, 'a', 'right'), 'a/reviewer');
	assert.equal(towards(boxes, 'a/reviewer', 'down'), 'a/tester');
	assert.equal(towards(boxes, 'a/reviewer', 'left'), 'a');
	assert.equal(towards(boxes, 'a/reviewer', 'right'), null);
});

test('a line starts and ends at the edges of its nodes', () => {
	const c = curve({ x: 0, y: 0, w: 100, h: 40 }, { x: -200, y: 50, w: 60, h: 30 });
	assert.deepEqual([along(c, 0), along(c, 1)], [[-50, 0], [-170, 50]]);
	assert.deepEqual([ease(-1), ease(0.5), ease(2)], [0, 0.5, 1]);
});
