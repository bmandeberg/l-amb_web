// The L-AMB's panel: every control, LED and jack by name. The 3D model (public/model/l-amb.glb) only knows where
// its parts are, in plate millimetres (userData.px / .py); the names here are found by position. The sound engine
// (public/worklets/lamb-processor.js) uses the same names.
//
// Every control's value is 0..1: knobs across their sweep; push buttons 1 while in; rockers 1 with the top half
// pressed (HI, triangle); the sequence switch in sevenths, clockwise.

type Place = readonly [id: string, x: number, y: number]

const ABC = ['a', 'b', 'c'] as const
const ABCD = ['a', 'b', 'c', 'd'] as const
const row = (ids: readonly string[], x0: number, pitch: number, y: number): Place[] =>
  ids.map((id, i) => [id, x0 + i * pitch, y])
const numbered = (prefix: string) => Array.from({ length: 8 }, (_, i) => `${prefix}_${i + 1}`)

const SECTION = 78.14 // mm between the three LFO sections
const VOICE = 39.07 // mm between voices

export const CONTROLS: Place[] = [
  // digital LFOs A, B, C: the faders' drivers
  ...row(
    ABC.map((n) => `dlfo_${n}_f`),
    44.07,
    SECTION,
    24.81
  ),
  ...row(
    ABC.map((n) => `dlfo_${n}_range`),
    83.14,
    SECTION,
    24.81
  ), // rocker: HI / LO
  ...row(
    ABC.map((n) => `dlfo_${n}_duty_amt`),
    24.54,
    SECTION,
    36.15
  ),
  ...row(
    ABC.map((n) => `dlfo_${n}_freq_amt`),
    63.61,
    SECTION,
    36.15
  ),
  ...row(
    ABC.map((n) => `dlfo_${n}_pwm`),
    24.54,
    SECTION,
    58.65
  ),
  ...row(
    ABC.map((n) => `dlfo_${n}_wave`),
    63.61,
    SECTION,
    58.65
  ), // rocker: triangle / square
  // analog LFOs
  ['lfo_a_rate', 44.12, 92.48],
  ['lfo_b_rate', 24.54, 126.32],
  // voices A-D
  ...row(
    ABCD.map((n) => `vco_${n}_f`),
    83.19,
    VOICE,
    92.48
  ),
  ...row(
    ABCD.map((n) => `vco_${n}_freq_amt`),
    83.15,
    VOICE,
    69.93
  ),
  ...row(
    ABCD.map((n) => `vco_${n}_shape`),
    63.61,
    VOICE,
    126.32
  ),
  ...row(
    ABCD.map((n) => `vco_${n}_shape_amt`),
    63.61,
    VOICE,
    103.77
  ),
  ['sub_a', 44.08, 115.04],
  ...row(['sub_b', 'sub_c', 'sub_d'], 122.22, VOICE, 137.6),
  ['root', 250.99, 51.19],
  ['scale', 250.99, 65.89],
  // envelopes
  ['env_atk', 239.47, 92.48],
  ['env_rel', 219.89, 126.32],
  ['control_up', 250.98, 119.52],
  ['control_down', 250.98, 133.12],
  // inputs, effects, output
  ['line_level', 12.69, 13.98],
  ['dist_cv_amt', 44.08, 137.6],
  ['lpf_cv_amt', 83.15, 137.6],
  ['dly_cv_amt', 239.43, 137.6],
  ['clip', 14.77, 160.32],
  ...row(['drive', 'lpf', 'reso', 'delay', 'time', 'fb'], 44.07, VOICE, 160.16),
  ['volume', 24.54, 193.99],
  // sequencer
  ['seq_style', 63.61, 193.99],
  ['glide', 83.15, 182.72],
  ['shift', 83.15, 207.79],
  ...row(numbered('step'), 102.68, 19.535, 189.28),
  ...row(numbered('skip'), 102.68, 19.535, 207.79),
]

/** in the order the engine reports their levels, except the eight step LEDs, which it reports as one step number */
export const LEDS: Place[] = [
  ...row(
    ABC.map((n) => `dlfo_${n}`),
    53.84,
    SECTION,
    41.73
  ),
  ...row(
    ABC.map((n) => `env_${n}`),
    73.38,
    SECTION,
    41.73
  ),
  ['env_d', 229.66, 109.4],
  ['lfo_a', 58.71, 92.48],
  ['lfo_b', 39.01, 126.32],
  ...row(
    ABCD.map((n) => `voice_${n}`),
    73.38,
    VOICE,
    109.4
  ),
  ...row(numbered('step'), 102.68, 19.535, 200.69),
]
export const STEP_LEDS = LEDS.length - 8 // index of the first step LED: the engine's level there is the step

/** which of `places` is at a place on the plate, or -1 */
export const indexAt = (places: Place[], x: number, y: number) =>
  places.findIndex(([, px, py]) => Math.hypot(px - x, py - y) < 1)
/** the name of the thing at a place on the plate, if one of `places` is there */
export const nameAt = (places: Place[], x: number, y: number): string | null =>
  places[indexAt(places, x, y)]?.[0] ?? null

/** controls that are pressed, not set: they are not part of a patch */
export const MOMENTARY = new Set(['shift', 'control_up', 'control_down'])

export type Controls = Record<string, number>
/** a cable: the two jacks it joins, by name */
export type Cable = [string, string]
export type HardwarePatch = { controls: Controls; cables: Cable[] }

const centred = (ids: string[]) => Object.fromEntries(ids.map((id) => [id, 0.5]))
/** a blank panel: everything down, but the CV amounts and the knobs that are neutral at their centre */
export const DEFAULT_CONTROLS: Controls = {
  ...Object.fromEntries(CONTROLS.filter(([id]) => !MOMENTARY.has(id)).map(([id]) => [id, 0])),
  ...centred(CONTROLS.map(([id]) => id).filter((id) => id.endsWith('_amt') && id !== 'dly_cv_amt')),
  ...centred(['dlfo_a_pwm', 'dlfo_b_pwm', 'dlfo_c_pwm', 'lfo_a_rate', 'lfo_b_rate']),
}

// ---------------------------------------------------------------- jacks
export const OUTPUT_JACKS = new Set([
  'dlfo_a_out', 'dlfo_b_out', 'dlfo_c_out', 'env_a', 'env_b', 'env_c', 'env_d',
  'lfo_a_saw', 'lfo_a_tri', 'lfo_a_sq', 'lfo_b_tri', 'lfo_b_sq', 'seq_out_1', 'seq_out_2',
]) // prettier-ignore
/** the four MULT jacks are one passive multiple */
export const isMult = (jack: string) => jack.startsWith('mult_')

/**
 * What drives each plugged input: for every input jack with a cable in it, the outputs it is joined to, directly
 * or through the multiple. A cable whose far end reaches no output gives an empty list.
 */
export function inputsOf(cables: Cable[]): Record<string, string[]> {
  const intoMult = new Set<string>()
  for (const [a, b] of cables)
    for (const [from, to] of [
      [a, b],
      [b, a],
    ])
      if (OUTPUT_JACKS.has(from) && isMult(to)) intoMult.add(from)
  const inputs: Record<string, string[]> = {}
  for (const [a, b] of cables)
    for (const [jack, other] of [
      [a, b],
      [b, a],
    ]) {
      if (OUTPUT_JACKS.has(jack) || isMult(jack)) continue
      inputs[jack] = isMult(other) ? [...intoMult] : OUTPUT_JACKS.has(other) ? [other] : []
    }
  return inputs
}
