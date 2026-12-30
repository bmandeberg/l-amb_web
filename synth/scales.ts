// The scales, in the order both views offer them: the tree view's scale control, and the sections of the
// panel's SCALE knob, where the first is free (not quantised) in place of chromatic. The hardware engine keeps
// its own copy (public/worklets/lamb-processor.js), as the firmware does (voice_scale.h).

/** semitone steps, repeated up the range */
export const scales = {
  chromatic: [1],
  ionian: [2, 2, 1, 2, 2, 2, 1],
  dorian: [2, 1, 2, 2, 2, 1, 2],
  phrygian: [1, 2, 2, 2, 1, 2, 2],
  lydian: [2, 2, 2, 1, 2, 2, 1],
  mixolydian: [2, 2, 1, 2, 2, 1, 2],
  aeolian: [2, 1, 2, 2, 1, 2, 2],
  locrian: [1, 2, 2, 1, 2, 2, 2],
  pentatonic: [2, 2, 3, 2, 3],
  diminished: [2, 1, 2, 1, 2, 1, 2, 1],
  insen: [1, 4, 2, 3, 2],
  whole: [2],
}
export type ScaleName = keyof typeof scales
export const scaleOptions = Object.keys(scales)

/** the scale a SCALE knob position selects, and the position at the middle of a scale's section */
export const scaleAt = (knob: number) => Math.min(scaleOptions.length - 1, Math.floor(knob * scaleOptions.length))
export const scaleKnob = (scale: number) => (scale + 0.5) / scaleOptions.length
