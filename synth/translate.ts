// Carries a sound between the two views of the instrument: the tree view's patch (the 'preset' object, see
// util/presets.ts) and the hardware view's patch (knob positions and cables, see ./panel.ts).
//
// The two are not the same instrument, so each direction is a best fit, and neither is applied wholesale. Only what
// has changed on one side since the two were last brought together is carried across (`carry...`); everything else
// on the other side stays as it was left. So a cable into an envelope survives a visit to the tree view, which has
// no envelopes, and a fat sawtooth survives a visit to the hardware, which has none.
//
// How the tree maps onto the panel:
//   LFO1 / LFO2 / LFO3      digital LFO A / B / C (the tree's bottom crossfader is the panel's fader A)
//   SYNC                    an analog LFO's square patched to CLOCK IN, running at LFO1's rate: the rate knobs of
//                           the digital LFOs then pick ratios of it (A at x1). LFO A where LFO4 is not in use,
//                           else LFO B where the sequencer does not need it, else the rates are simply set.
//   voice 4 / 3 / 2 / 1     voice A / B / C / D
//   LFO4                    analog LFO A
//   sequencer clock         LFO A (as wired), or analog LFO B patched to GATE IN when it runs at its own rate
//   mod matrix              cables: one source per destination, fanned out through the multiple. The sequence
//                           needs none to reach a voice's pitch: it is normalled to the FREQ CV jacks, so there
//                           the amount knob alone says how much, and a cable is another source taking its place
//   effects                 DRIVE, LPF, RESO, DELAY, TIME, FB (no reverb on the panel)

import { divMultFreq, numClockOptions } from '@/util/clock'
import { constrain } from '@/util/math'
import { deepEqual } from '@/util/presets'
import { Cable, Controls, HardwarePatch, inputsOf, JACK_AT, NORMALS, SEQ_OUTS } from './panel'
import { scaleAt, scaleKnob, scaleOptions } from './scales'

type Tree = Record<string, unknown>
type Flat = Record<string, unknown>

const clamp01 = (x: number) => constrain(x, 0, 1)
/** a knob that sweeps lo..hi exponentially */
const taper = (lo: number, hi: number) => ({
  toKnob: (v: number) => clamp01(Math.log(v / lo) / Math.log(hi / lo)),
  fromKnob: (x: number) => lo * (hi / lo) ** x,
})
// The panel's knob laws, as the sound engine has them: keep in step with public/worklets/lamb-processor.js
const DLFO = taper(0.05, 10) // LO range
const LFO_A = taper(0.1, 15)
const LFO_B = taper(0.37, 37)
const LPF = taper(94, 10300)
const TREE_LFO_MAX = 10
const RATIOS = numClockOptions // /9 .. x1 .. x9 across a rate knob, as the firmware has them
const UNITY = (RATIOS - 1) / 2 // x1
const TREE_RESONANCE_MAX = 30
// TIME: the delay follows a resistor of 590K across (18K + the 1M pot), 373K and 0.33 s at the top
const delayOf = (x: number) => (0.33 * ((590 * (18 + 1000 * x)) / (608 + 1000 * x))) / 373
const timeKnob = (seconds: number) => {
  const r = Math.min((seconds * 373) / 0.33, 373)
  return clamp01((608 * r - 590 * 18) / (590 - r) / 1000)
}

const LFOS = [
  ['lfo1', 'a'],
  ['lfo2', 'b'],
  ['lfo3', 'c'],
] as const
const VOICES = [
  ['voice4', 'a'],
  ['voice3', 'b'],
  ['voice2', 'c'],
  ['voice1', 'd'],
] as const
const SHAPE_OF: Record<string, number> = { triangle: 0, sawtooth: 0.5, fatsawtooth: 0.5, pulse: 1 }
// the tree's sequences (up, down, up/down, random, +2-1, +1-2, -3+5) as positions of the sequence switch
// (UP, UP/DN, DOWN, RAND, WALK, +2-1, -3+5, shuffle), and back
const STYLE_OF = [0, 2, 1, 3, 5, 5, 6]
const SEQUENCE_OF = [0, 2, 1, 3, 3, 4, 6, 3]
const FX = [
  ['distortionAmount', 'drive'],
  ['delayAmount', 'delay'],
  ['delayFeedback', 'fb'],
] as const

// the mod matrix: its sources as output jacks, its destinations as an input jack and that input's amount knob
const SOURCE_JACKS = (auxTriangle: boolean) => [
  ['dlfo_a_out'],
  ['dlfo_b_out'],
  ['dlfo_c_out'],
  SEQ_OUTS,
  [auxTriangle ? 'lfo_a_tri' : 'lfo_a_sq'],
]
const SOURCE_OF: Record<string, number> = {
  dlfo_a_out: 0,
  dlfo_b_out: 1,
  dlfo_c_out: 2,
  seq_out_1: 3,
  seq_out_2: 3,
  lfo_a_tri: 4,
  lfo_a_sq: 4,
  lfo_a_saw: 4,
}
const DESTINATIONS: [jack: string, amount: string][] = [
  ...LFOS.flatMap(([, n]): [string, string][] => [
    [`dlfo_${n}_freq`, `dlfo_${n}_freq_amt`],
    [`dlfo_${n}_duty`, `dlfo_${n}_duty_amt`],
  ]),
  ...[...VOICES].reverse().map(([, n]): [string, string] => [`vco_${n}_freq`, `vco_${n}_freq_amt`]),
  ['dist_cv', 'dist_cv_amt'],
  ['lpf_cv', 'lpf_cv_amt'],
  ['dly_cv', 'dly_cv_amt'],
]
const ONE_WAY = 'dly_cv_amt' // a plain attenuator; the others are attenuverters with nothing at their centre
const MULT = ['mult_1', 'mult_2', 'mult_3', 'mult_4']

const get = (tree: Tree, path: string): unknown =>
  path.split('.').reduce<unknown>((at, key) => (at as Tree | undefined)?.[key], tree)
const num = (tree: Tree, path: string, fallback: number) => {
  const v = get(tree, path)
  return typeof v === 'number' ? v : fallback
}
function set(tree: Tree, path: string, value: unknown) {
  const keys = path.split('.')
  let at = tree as Record<string, unknown>
  for (const key of keys.slice(0, -1)) at = (at[key] ??= {}) as Record<string, unknown>
  at[keys[keys.length - 1]] = value
}

/** the tree's sequencer rate in Hz, or null where it simply follows LFO1 step for step */
function sequencerRate(tree: Tree): number | null {
  if (get(tree, 'sequencer.freeSeq')) return num(tree, 'sequencer.internalFreq', 1)
  const ratio = num(tree, 'sequencer.clockDivMultIndex', 9)
  return ratio === UNITY ? null : divMultFreq(num(tree, 'lfo1.freq', 0.39), ratio)
}

type Leads = { length: number; cables: Cable[] }
const span = (a: string, b: string) => Math.hypot(JACK_AT[a][0] - JACK_AT[b][0], JACK_AT[a][1] - JACK_AT[b][1])
/** `rest` and one more cable */
const lead = (from: string, to: string, rest: Leads): Leads => ({
  length: rest.length + span(from, to),
  cables: [[from, to], ...rest.cables],
})
const least = (options: Leads[]) => options.reduce((best, o) => (o.length < best.length ? o : best))
const without = (jacks: string[], jack: string) => jacks.filter((j) => j !== jack)
/** a cable into each of `inputs` (as many of the first as there are `outs`), each from its own out: the least cable */
function shortest(outs: string[], inputs: string[]): Leads {
  if (!inputs.length || !outs.length) return { length: 0, cables: [] }
  const [input, ...others] = inputs
  return least(outs.map((out) => lead(out, input, shortest(without(outs, out), others))))
}

/** the cables that stand for the tree's mod matrix */
function modCables(tree: Tree): { cables: Cable[]; amounts: Controls } {
  const cables: Cable[] = []
  const amounts: Controls = {}
  const matrix = get(tree, 'modMatrix') as number[][] | undefined
  // the sequence is at a voice's FREQ CV with no cable: only that amount at its centre keeps it out
  for (const jack in NORMALS) amounts[`${jack}_amt`] = 0.5
  if (!matrix || get(tree, 'modOff')) return { cables, amounts }
  // an input takes one cable: each destination keeps its strongest source
  const wanted: { jack: string; weight: number }[][] = [[], [], [], [], []]
  DESTINATIONS.forEach(([jack, amount], d) => {
    const row = matrix[d] ?? []
    const source = row.reduce((best, w, s) => (w > (row[best] ?? 0) ? s : best), 0)
    const weight = row[source] ?? 0
    if (weight <= 0) return
    if (source !== SOURCE_OF[NORMALS[jack]]) wanted[source].push({ jack, weight }) // normalled: no cable
    amounts[amount] = amount === ONE_WAY ? clamp01(weight) : 0.5 + clamp01(weight) / 2
  })
  // an output takes one cable too. The multiple (one jack in, three out) goes to the source that is most short.
  const jacks = SOURCE_JACKS(get(tree, 'auxLfo.shape') !== false)
  const short = wanted.map((list, s) => list.length - jacks[s].length)
  const needy = short.indexOf(Math.max(...short))
  wanted.forEach((list, s) => {
    const outs = jacks[s]
    list.sort((a, b) => b.weight - a.weight)
    // which output goes where, and which jacks of the multiple are used, is free: the shortest leads win
    const inputs = list.map(({ jack }) => jack)
    const leads =
      s === needy && short[s] > 0
        ? least(
            outs.flatMap((feed) =>
              MULT.map((into) => lead(feed, into, shortest([...without(outs, feed), ...without(MULT, into)], inputs)))
            )
          )
        : shortest(outs, inputs)
    cables.push(...leads.cables)
  })
  return { cables, amounts }
}

/** the hardware's side of everything the tree patch says */
export function treeToHardware(tree: Tree): HardwarePatch {
  const controls: Controls = {}
  const { cables, amounts } = modCables(tree)
  const rate = sequencerRate(tree)
  const sync = !!get(tree, 'syncLfos')
  const lfo1 = num(tree, 'lfo1.freq', 0.39)
  // synced, the tree's LFO2 and LFO3 run at a ratio of LFO1. On the panel that is a clock at CLOCK IN.
  const clock = !sync
    ? null
    : !cables.some(([from]) => from.startsWith('lfo_a_'))
      ? 'lfo_a_sq'
      : rate === null
        ? 'lfo_b_sq'
        : null
  for (const [lfo, n] of LFOS) {
    const ratio = lfo === 'lfo1' ? UNITY : num(tree, `${lfo}.clockDivMultIndex`, UNITY)
    // clocked, a rate knob picks a ratio: it sits in the middle of that ratio's seventeenth of the sweep
    controls[`dlfo_${n}_f`] = clock
      ? (ratio + 0.5) / RATIOS
      : DLFO.toKnob(sync ? divMultFreq(lfo1, ratio) : num(tree, `${lfo}.freq`, 0.39))
    controls[`dlfo_${n}_range`] = 0
    controls[`dlfo_${n}_pwm`] = clamp01(num(tree, `${lfo}.dutyCycle`, 0.5))
    controls[`dlfo_${n}_wave`] = get(tree, `${lfo}.shape`) === false ? 0 : 1
  }
  for (const [voice, n] of VOICES) {
    controls[`vco_${n}_f`] = clamp01((num(tree, `${voice}.pitch`, 60) - 24) / 60)
    controls[`vco_${n}_shape`] = SHAPE_OF[get(tree, `${voice}.type`) as string] ?? 0.5
  }
  controls.root = clamp01(num(tree, 'transpose', 0) / 11)
  // the panel has the tree's scales in the tree's order, but for the first: free where the tree has chromatic
  const scale = Math.round(num(tree, 'scale', 7))
  controls.scale = scaleKnob(scale >= 0 && scale < scaleOptions.length ? scale : 0)
  controls.lfo_a_rate = LFO_A.toKnob(clock === 'lfo_a_sq' ? lfo1 : num(tree, 'auxLfo.freq', 0.1))

  for (const [key, id] of FX) controls[id] = clamp01(num(tree, `fx.${key}`, 0.5))
  controls.lpf = LPF.toKnob(num(tree, 'fx.lpfCutoff', 2000))
  controls.reso = clamp01(num(tree, 'fx.lpfResonance', 12) / TREE_RESONANCE_MAX)
  controls.time = timeKnob(num(tree, 'fx.delayTime', 0.3))

  const values = (get(tree, 'sequencer.values') as number[] | undefined) ?? []
  const skip = (get(tree, 'sequencer.skip') as boolean[] | undefined) ?? []
  for (let i = 0; i < 8; i++) {
    controls[`step_${i + 1}`] = clamp01(values[i] ?? 0.5)
    controls[`skip_${i + 1}`] = skip[i] ? 1 : 0
  }
  controls.seq_style = (STYLE_OF[num(tree, 'sequencer.sequenceIndex', 0)] ?? 0) / 7

  Object.assign(controls, amounts)
  if (rate !== null) {
    controls.lfo_b_rate = LFO_B.toKnob(rate)
    cables.push(['lfo_b_sq', 'seq_gate_in'])
  }
  if (clock === 'lfo_b_sq') controls.lfo_b_rate = LFO_B.toKnob(lfo1)
  if (clock) cables.push([clock, 'clock_in'])
  return { controls, cables }
}

/** the tree's side of everything the hardware patch says, as paths into the tree patch */
export function hardwareToTree({ controls: c, cables }: HardwarePatch): Flat {
  const inputs = inputsOf(cables)
  // an analog LFO at CLOCK IN is the tree's SYNC: LFO1 runs at its ratio of the clock, LFO2 and LFO3 keep theirs
  const clockJack = inputs.clock_in?.[0] ?? ''
  const clock = clockJack.startsWith('lfo_a_')
    ? LFO_A.fromKnob(c.lfo_a_rate)
    : clockJack.startsWith('lfo_b_')
      ? LFO_B.fromKnob(c.lfo_b_rate)
      : null
  const flat: Flat = { syncLfos: clock !== null }
  for (const [lfo, n] of LFOS) {
    const ratio = Math.min(RATIOS - 1, Math.floor(c[`dlfo_${n}_f`] * RATIOS))
    if (clock === null) flat[`${lfo}.freq`] = c[`dlfo_${n}_range`] ? TREE_LFO_MAX : DLFO.fromKnob(c[`dlfo_${n}_f`])
    else if (lfo === 'lfo1') flat[`${lfo}.freq`] = Math.min(TREE_LFO_MAX, divMultFreq(clock, ratio))
    else flat[`${lfo}.clockDivMultIndex`] = ratio
    flat[`${lfo}.dutyCycle`] = c[`dlfo_${n}_pwm`]
    flat[`${lfo}.shape`] = !!c[`dlfo_${n}_wave`]
  }
  for (const [voice, n] of VOICES) {
    flat[`${voice}.pitch`] = Math.round(24 + 60 * c[`vco_${n}_f`])
    const shape = c[`vco_${n}_shape`]
    flat[`${voice}.type`] = shape < 0.25 ? 'triangle' : shape < 0.75 ? 'sawtooth' : 'pulse'
  }
  flat.transpose = Math.round(c.root * 11)
  flat.scale = scaleAt(c.scale) // free = chromatic; then the same scales, in the same order
  flat['auxLfo.freq'] = Math.min(TREE_LFO_MAX, LFO_A.fromKnob(c.lfo_a_rate))
  const auxJacks = cables.flat().filter((jack) => jack.startsWith('lfo_a_'))
  if (auxJacks.length && auxJacks.every((jack) => jack === auxJacks[0]))
    flat['auxLfo.shape'] = auxJacks[0] !== 'lfo_a_sq'

  for (const [key, id] of FX) flat[`fx.${key}`] = c[id]
  flat['fx.lpfCutoff'] = LPF.fromKnob(c.lpf)
  flat['fx.lpfResonance'] = c.reso * TREE_RESONANCE_MAX
  flat['fx.delayTime'] = delayOf(c.time)

  flat['sequencer.values'] = Array.from({ length: 8 }, (_, i) => c[`step_${i + 1}`])
  flat['sequencer.skip'] = Array.from({ length: 8 }, (_, i) => !!c[`skip_${i + 1}`])
  flat['sequencer.sequenceIndex'] = SEQUENCE_OF[Math.round(c.seq_style * 7)]
  const gate = inputs.seq_gate_in
  if (!gate) {
    flat['sequencer.freeSeq'] = false
    flat['sequencer.clockDivMultIndex'] = UNITY
  } else if (gate[0] === 'lfo_b_sq' || gate[0] === 'lfo_a_sq') {
    flat['sequencer.freeSeq'] = true
    const hz = gate[0] === 'lfo_b_sq' ? LFO_B.fromKnob(c.lfo_b_rate) : LFO_A.fromKnob(c.lfo_a_rate)
    flat['sequencer.internalFreq'] = Math.min(TREE_LFO_MAX, hz)
  }

  DESTINATIONS.forEach(([jack, amount], d) => {
    // nothing plugged in: what the jack is normalled to, if anything, is there
    const source = SOURCE_OF[inputs[jack] ? inputs[jack][0] : NORMALS[jack]]
    const weight = amount === ONE_WAY ? c[amount] : 2 * c[amount] - 1
    for (let s = 0; s < 5; s++) flat[`modMatrix.${d}.${s}`] = s === source ? clamp01(weight) : 0
  })
  return flat
}

const sameCable = (a: Cable, b: Cable) => (a[0] === b[0] && a[1] === b[1]) || (a[0] === b[1] && a[1] === b[0])
const sameCables = (a: Cable[], b: Cable[]) => a.length === b.length && a.every((x) => b.some((y) => sameCable(x, y)))

/**
 * The hardware patch with what has changed in the tree patch carried across. `before`: the tree patch as it was
 * when the two were last brought together; without one, everything is carried.
 */
export function carryToHardware(tree: Tree, before: Tree | null, hardware: HardwarePatch): HardwarePatch {
  const now = treeToHardware(tree)
  const was = before && treeToHardware(before)
  const controls = { ...hardware.controls }
  for (const [id, value] of Object.entries(now.controls)) if (was?.controls[id] !== value) controls[id] = value
  let cables = hardware.cables
  if (!was || !sameCables(was.cables, now.cables)) {
    // out with the cables the tree stood for and anything in the way of the new ones
    const taken = new Set(now.cables.flat())
    cables = cables.filter(
      (cable) => !was?.cables.some((old) => sameCable(old, cable)) && !taken.has(cable[0]) && !taken.has(cable[1])
    )
    cables = [...cables, ...now.cables]
  }
  return { controls, cables }
}

/** the tree patch with what has changed on the hardware carried across; `before` as in carryToHardware */
export function carryToTree(hardware: HardwarePatch, before: HardwarePatch | null, tree: Tree): Tree {
  const now = hardwareToTree(hardware)
  const was = before && hardwareToTree(before)
  const next = structuredClone(tree)
  if (!Array.isArray(next.modMatrix)) next.modMatrix = DESTINATIONS.map(() => [0, 0, 0, 0, 0])
  for (const [path, value] of Object.entries(now)) if (!was || !deepEqual(was[path], value)) set(next, path, value)
  return next
}
