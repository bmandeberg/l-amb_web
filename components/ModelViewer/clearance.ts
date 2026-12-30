// Keeps the cables' leads from passing through each other, without any physics: a lead that would touch another
// is given a taller arch (so a longer lead) until it clears. Worked out once whenever the cables change, from where
// each lead comes to rest; the leads' own springs then carry them there.

type Point = [x: number, z: number]
/** a lead at rest, by the jacks its two plugs stand in: panel mm */
export type Run = [from: Point, to: Point]

/** how far above its plugs' tops a lead's two handles rest, for plugs `apart` mm from each other */
export const archHeight = (apart: number) => 16 + 0.32 * apart

const CLEAR = 5 // mm between two leads' centre lines (a lead is 3 mm thick)
const MAX_LIFT = 60 // mm that a lead's handles may be raised
const SAMPLES = 32 // places along a lead where it is first compared with another
const PASSES = 12
const OVERSHOOT = 1.1 // of the lift that would just clear: the nearest places shift as a lead rises

// A lead at rest is a bezier whose handles stand straight above its ends (index.tsx: bendRest puts them there and
// lay draws the curve; this has to match them). So at t along it, it is this far across from one plug to the
// other, and this share of its handles' height above the plugs' tops
const across = (t: number) => t * t * (3 - 2 * t)
const rise = (t: number) => 3 * t * (1 - t)
const length = (x: number, y: number) => Math.sqrt(x * x + y * y) // Math.hypot is several times slower

/** which side of the line from p to q the point r is on */
const side = (p: Point, q: Point, r: Point) => Math.sign((q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0]))
/** how far the point p is from the straight run q to r */
const reach = (p: Point, q: Point, r: Point) => {
  const [ux, uz] = [r[0] - q[0], r[1] - q[1]]
  const t = Math.max(0, Math.min(1, ((p[0] - q[0]) * ux + (p[1] - q[1]) * uz) / (ux * ux + uz * uz || 1)))
  return length(q[0] + ux * t - p[0], q[1] + uz * t - p[1])
}
/** how near two leads' straight runs across the panel come to each other, seen from above */
const apart = ([a, b]: Run, [c, d]: Run) =>
  side(a, b, c) !== side(a, b, d) && side(c, d, a) !== side(c, d, b)
    ? 0 // they cross
    : Math.min(reach(a, c, d), reach(b, c, d), reach(c, a, b), reach(d, a, b)) // or are nearest at one of the ends

/** how much higher than archHeight each lead's handles should rest, so that no two leads touch */
export function leadLifts(runs: Run[]): number[] {
  const lifts = runs.map(() => 0)
  const heights = runs.map(([a, b]) => archHeight(length(b[0] - a[0], b[1] - a[1])))
  // the two places, one on each lead, that are nearest each other
  const nearest = (a: number, b: number) => {
    const [[ax, az], [bx, bz]] = runs[a]
    const [[cx, cz], [dx, dz]] = runs[b]
    const [ha, hb] = [heights[a] + lifts[a], heights[b] + lifts[b]]
    let best = { gap: Infinity, level: 0, up: 0, ta: 0.5, tb: 0.5 }
    // looked for on a grid over the whole of both leads, then twice more on a finer one about the nearest found
    for (let step = 1 / SAMPLES, span = SAMPLES / 2, round = 0; round < 3; step /= 4, span = 4, round++) {
      const [ta, tb] = [best.ta, best.tb]
      for (let i = -span; i <= span; i++) {
        const t = ta + i * step
        if (t < 0 || t > 1) continue
        const s = across(t)
        const [x, z, y] = [ax + (bx - ax) * s, az + (bz - az) * s, rise(t) * ha]
        for (let j = -span; j <= span; j++) {
          const u = tb + j * step
          if (u < 0 || u > 1) continue
          const v = across(u)
          const level = length(cx + (dx - cx) * v - x, cz + (dz - cz) * v - z)
          const up = rise(u) * hb - y
          const gap = length(level, up)
          if (gap < best.gap) best = { gap, level, up, ta: t, tb: u }
        }
      }
    }
    return best
  }
  // the pairs worth comparing: those that come within reach of each other, seen from above
  const pairs: [number, number][] = []
  for (let a = 0; a < runs.length; a++)
    for (let b = a + 1; b < runs.length; b++) if (apart(runs[a], runs[b]) < CLEAR) pairs.push([a, b])
  // the pass in which each lead was last raised: a pair is looked at again only if one of its two has moved since
  const raised = runs.map(() => -1)
  for (let pass = 0; pass < PASSES; pass++) {
    let moved = false
    for (const [a, b] of pairs) {
      if (raised[a] < pass - 1 && raised[b] < pass - 1) continue
      const { gap, level, up, ta, tb } = nearest(a, b)
      if (gap >= CLEAR) continue
      // b's place has to end up this far above a's, or this far below it; whichever lead is raised, it is
      // raised where it is nearest the other, which near a plug hardly moves: so the cheaper of the two
      const need = Math.sqrt(CLEAR * CLEAR - level * level)
      const cost = (rise: number, by: number) => (rise > 0.05 ? (by * OVERSHOOT) / rise : Infinity)
      const [raiseA, raiseB] = [cost(rise(ta), need + up), cost(rise(tb), need - up)]
      const [lead, by] = raiseB <= raiseA ? [b, raiseB] : [a, raiseA]
      if (by === Infinity || lifts[lead] === MAX_LIFT) continue // both too near a plug to move, or at its limit
      lifts[lead] = Math.min(MAX_LIFT, lifts[lead] + by)
      raised[lead] = pass
      moved = true
    }
    if (!moved) break
  }
  return lifts
}
