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
  'lfo_a_saw', 'lfo_a_tri', 'lfo_a_sq', 'lfo_b_tri', 'lfo_b_sq', 'seq_out_1', 'seq_out_2', 'fx_send',
]) // prettier-ignore
/** where each jack sits on the panel, in mm, for measuring cables: as public/model/l-amb.glb has them */
export const JACK_AT: Record<string, [x: number, z: number]> = {
  dlfo_a_out: [26.2, 15.2], dlfo_a_freq: [65.3, 15.2], dlfo_b_out: [104.4, 15.2], dlfo_b_freq: [143.5, 15.2],
  dlfo_c_out: [182.5, 15.2], dlfo_c_freq: [221.6, 15.2], line_in: [14.4, 28.8],
  dlfo_a_duty: [45.8, 49], env_a: [84.8, 49], dlfo_b_duty: [123.9, 49], env_b: [163, 49], dlfo_c_duty: [202.1, 49],
  env_c: [241.1, 49], lfo_a_sync: [45.8, 71.6], clock_in: [241.1, 71.6],
  in_1: [65.3, 82.9], vco_a_freq: [104.4, 82.9], vco_b_freq: [143.5, 82.9], vco_c_freq: [182.5, 82.9],
  vco_d_freq: [221.6, 82.9], lfo_a_saw: [14.4, 87.3], lfo_a_tri: [26.2, 94.2], lfo_a_sq: [14.4, 100.2],
  env_d: [221.6, 105.4], lfo_b_tri: [26.2, 107.1], lfo_b_sq: [14.4, 113.2],
  vco_a_shape: [84.8, 116.7], vco_b_shape: [123.9, 116.7], vco_c_shape: [163, 116.7], vco_d_shape: [202.1, 116.7],
  mult_1: [241.1, 116.7], dist_cv: [26.2, 150.5], lpf_cv: [65.3, 150.5], in_2: [104.4, 150.5], in_3: [143.5, 150.5],
  in_4: [182.5, 150.5], dly_cv: [221.6, 150.5],
  mult_2: [26.2, 173.1], seq_gate_in: [65.3, 173.1], seq_out_1: [104.4, 173.1], seq_out_2: [143.5, 173.1],
  fx_send: [182.5, 173.1], fx_return: [221.6, 173.1],
} // prettier-ignore
/**
 * the two MULT jacks are joined: what goes into one comes out of the other. (There were four, until the two at the
 * bottom right became the FX send and return: the audio after the delay, and the way back in to the output.)
 */
export const isMult = (jack: string) => jack.startsWith('mult_')

/** the sequencer's two outputs: the one signal, at two jacks */
export const SEQ_OUTS = ['seq_out_1', 'seq_out_2']
/** the CV inputs that are fed by an output while nothing is plugged into them (a switch on the jack), and that output */
export const NORMALS: Record<string, string> = Object.fromEntries(ABCD.map((n) => [`vco_${n}_freq`, SEQ_OUTS[0]]))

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

/** `cables` without those that only take an output to where it is normalled, and what fed them alone */
export function withoutNormalled(cables: Cable[]): Cable[] {
  const inputs = inputsOf(cables)
  const signal = (jack: string) => (SEQ_OUTS.includes(jack) ? SEQ_OUTS[0] : jack)
  const normalled = new Set(Object.values(NORMALS))
  const needless = (jack: string) =>
    jack in NORMALS && !!inputs[jack]?.length && inputs[jack].every((from) => signal(from) === NORMALS[jack])
  const kept = cables.filter((cable) => !cable.some(needless))
  // a multiple that nothing is taken from any more: what was normalled need not be fed into it
  const isInput = (jack: string) => !isMult(jack) && !OUTPUT_JACKS.has(jack)
  if (kept.length === cables.length || kept.some((cable) => cable.some(isMult) && cable.some(isInput))) return kept
  return kept.filter((cable) => !(cable.some(isMult) && cable.some((jack) => normalled.has(signal(jack)))))
}
