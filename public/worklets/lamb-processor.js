// AudioWorkletGlobalScope
//
// The L-AMB hardware, modelled from its firmware (L-AMB-STM32) and its analog board notes. One processor runs the
// whole instrument: three digital LFOs driving a chain of three crossfaders over four voices, two analog LFOs, four
// envelopes, an 8-step sequencer, distortion, low-pass filter, delay and FX loop, and the patch cables between their
// jacks.
//
// Voltages are as on the panel: 0 V is the jack sleeve, 3 V the board's virtual ground, 6 V the rail. Audio is in
// units of a voice at full scale (about 0.62 V on the board).
//
// Messages in:  { type: 'controls', values: { id: 0..1 } }   every control (see synth/panel.ts for the ids)
//               { type: 'control', id, value }               one control
//               { type: 'cables', inputs: { jack: [output jacks] } }   what drives each plugged input
//               { type: 'step' }                             SHIFT pressed: one sequencer step by hand
//               { type: 'restart' }                          the sequencer goes to its first step, now
//               { type: 'run', on }                          off: idle and silent
// Messages out: { type: 'leds', levels: number[] }           about 60 a second, in the order of LEDS in panel.ts

const OUTPUTS = [
  'dlfo_a_out', 'dlfo_b_out', 'dlfo_c_out', 'env_a', 'env_b', 'env_c', 'env_d',
  'lfo_a_saw', 'lfo_a_tri', 'lfo_a_sq', 'lfo_b_tri', 'lfo_b_sq', 'seq_out_1', 'seq_out_2', 'fx_send',
] // prettier-ignore
const O = Object.fromEntries(OUTPUTS.map((id, i) => [id, i]))
const ABC = ['a', 'b', 'c']
const ABCD = ['a', 'b', 'c', 'd']
// the names of each section's controls and CV jacks, built once: update() runs thousands of times a second
const names = (prefix, parts) => Object.fromEntries(parts.map((part) => [part, `${prefix}_${part}`]))
const DLFO_IDS = ABC.map((n) =>
  names(`dlfo_${n}`, ['f', 'freq', 'freq_amt', 'range', 'pwm', 'duty', 'duty_amt', 'wave'])
)
const VCO_IDS = ABCD.map((n) => ({
  ...names(`vco_${n}`, ['f', 'freq', 'freq_amt', 'shape', 'shape_amt']),
  sub: `sub_${n}`,
}))
// the inputs whose jack has a switch: with nothing plugged in, each is fed by this output. The voices' FREQ CVs are
// as NORMALS in synth/panel.ts has them.
const NORMAL = { seq_gate_in: O.dlfo_a_out, ...Object.fromEntries(VCO_IDS.map((ids) => [ids.freq, O.seq_out_1])) }
const STEP_IDS = Array.from({ length: 8 }, (_, i) => `step_${i + 1}`)
const SKIP_IDS = Array.from({ length: 8 }, (_, i) => `skip_${i + 1}`)

const CONTROL_RATE = 16 // samples between updates of everything that is set by a knob or a CV
const KNOB_SMOOTHING = 0.006 // s

// ---- digital LFOs (firmware module AMB)
const DLFO_LO = [0.05, 10] // Hz
const DLFO_HI = [10, 2000]
const DLFO_OUT_VOLTS = 5.2
const DLFO_SAMPLE = 73.2e-6 // s: the firmware's LFO sample; the duty cannot come closer than this to a whole cycle
const DLFO_BUFFER = 0.01286 // s: the firmware corrects its phase against the clock once per buffer this long
const CLOCK_RATIOS = [1 / 9, 1 / 8, 1 / 7, 1 / 6, 1 / 5, 1 / 4, 1 / 3, 1 / 2, 1, 2, 3, 4, 5, 6, 7, 8, 9]
const CLOCK_DIVS = [9, 8, 7, 6, 5, 4, 3, 2, 1, 1, 1, 1, 1, 1, 1, 1, 1]
const CLOCK_HIGH = 4.3 // V
const CLOCK_LOW = 2
const CLOCK_MIN_PERIOD = 500e-6
const CLOCK_MAX_PERIOD = 20

// ---- envelopes
const ENV_TRIGGER = 4.85 // V, rising
const ENV_OUT_VOLTS = 5.6
const ENV_ATTACK = [0.002, 10] // s to the peak. The board's own times were never measured: these are estimates
const ENV_RELEASE = [0.004, 2.5] // s, time constant

// ---- analog LFOs
const LFO_A = [0.1, 15] // Hz
const LFO_B = [0.37, 37]

// ---- sequencer
const GATE_THRESHOLD = 3.0 // V
const SEQ_OUT_VOLTS = 5.0
const STEPS = 8
const [UP, UP_DOWN, DOWN, RANDOM, WALK, INC2_DEC1, DEC3_INC5, SHUFFLE] = [0, 1, 2, 3, 4, 5, 6, 7]

// ---- voices (firmware module Voice)
const C1 = 32.7
const C6 = 1046.5
const SCALES = [
  null, // free
  [2, 2, 1, 2, 2, 2, 1], // ionian
  [2, 1, 2, 2, 2, 1, 2], // dorian
  [1, 2, 2, 2, 1, 2, 2], // phrygian
  [2, 2, 2, 1, 2, 2, 1], // lydian
  [2, 2, 1, 2, 2, 1, 2], // mixolydian
  [2, 1, 2, 2, 1, 2, 2], // aeolian
  [1, 2, 2, 1, 2, 2, 2], // locrian
  [2, 2, 3, 2, 3], // pentatonic
  [2, 1, 2, 1, 2, 1, 2, 1], // diminished
  [1, 4, 2, 3, 2], // in-sen
  [2, 2, 2, 2, 2, 2], // whole tone
]
const SCALE_HZ = SCALES.map((steps) => {
  if (!steps) return null
  const hz = []
  for (let note = 24, i = 0; note <= 84; note += steps[i++ % steps.length]) hz.push(440 * 2 ** ((note - 69) / 12))
  return hz
})
const WAVE_TRIM = [1, 0.71, 0.5] // triangle, saw, square: about equally loud
// The sub oscillator is added under its voice at full level. Its peaks stack on the voice's by this much of
// the sub's level (a square's land together, a triangle's and a saw's half way), and a sum that would pass
// full scale is bent back under it; SUB_TOP is the tallest sum the bend takes before it flattens.
const SUB_REACH = [0.5, 0.5, 1]
const SUB_TOP = 1.5

// ---- faders: two exponential VCAs each, complementary in dB, 35 dB between a side fully up and fully down.
// Unity with a side fully up (28.7K on the board), so all four voices leave the chain at the level they went in.
const FADER_GAIN = 1
const FADER_LN_RANGE = Math.log(53)

// ---- distortion
const DRIVE_LN_RANGE = Math.log(100) // gain 1..100: estimated

// ---- filter
const LPF_MIN = 94 // Hz
const LPF_OCTAVES = Math.log2(10300 / LPF_MIN)
const LPF_MAX = 15000
const LPF_CV_OCT_PER_VOLT = 1.3
const LPF_RESONANCE_GAIN = 2.21 // it sings by itself where this times the knob passes 2
const LPF_GAIN = 0.82

// ---- delay
const DELAY_MAX = 0.33 // s at the top of TIME: estimated from the timing parts, never measured
const DELAY_R_MAX = 373 // kohm at the top of TIME
const DELAY_FEEDBACK = 1.15 // at the top of FB: it runs away over the last tenth of the knob
const DELAY_BANDWIDTH = 3200 // Hz

// ---- FX loop: SEND is the audio after the delay, RETURN the way back in to the output filter
const FX_VOLTS = 0.62 // at SEND for a voice at full scale, swinging about 0 V: it leaves through a capacitor
const FX_RETURN_CORNER = 2 // Hz: RETURN comes in through a capacitor too, so only what moves is heard

const frac = (x) => x - Math.floor(x)
const clamp = (x, lo, hi) => (x < lo ? lo : x > hi ? hi : x)
const span = ([lo, hi], x) => lo * (hi / lo) ** x
const tanh = (x) => {
  // a rational fit, good to a few thousandths: this runs many times a sample
  if (x > 3) return 1
  if (x < -3) return -1
  const x2 = x * x
  return (x * (27 + x2)) / (27 + 9 * x2)
}

function polyblep(t, dt) {
  if (t < dt) {
    t /= dt
    return 2 * t - t * t - 1
  }
  if (t > 1 - dt) {
    t = (t - 1) / dt
    return t * t + 2 * t + 1
  }
  return 0
}
/** shape 0 triangle, 1 saw, 2 square, at phase p (0..1) moving dt a sample */
function wave(shape, p, dt) {
  if (shape === 0) return 4 * Math.abs(frac(p - 0.25) - 0.5) - 1
  if (shape === 1) {
    const u = frac(p + 0.5)
    return 2 * u - 1 - polyblep(u, dt)
  }
  return (p < 0.5 ? 1 : -1) + polyblep(p, dt) - polyblep(frac(p + 0.5), dt)
}

/** a two-pole low-pass (RBJ) */
class LowPass {
  constructor(hz, q) {
    const w = (2 * Math.PI * hz) / sampleRate
    const alpha = Math.sin(w) / (2 * q)
    const cos = Math.cos(w)
    const a0 = 1 + alpha
    this.b0 = (1 - cos) / 2 / a0
    this.b1 = (1 - cos) / a0
    this.a1 = (-2 * cos) / a0
    this.a2 = (1 - alpha) / a0
    this.z1 = this.z2 = 0
  }
  run(x) {
    const y = this.b0 * x + this.z1
    this.z1 = this.b1 * x - this.a1 * y + this.z2
    this.z2 = this.b0 * x - this.a2 * y
    return y
  }
}

// ---- the sequencer's step order: a port of the firmware's sequence_engine.c
class StepOrder {
  constructor() {
    this.style = UP
    this.step = 0
    this.restart = true
    this.goingUp = true
    this.secondStride = false
    this.order = [0, 1, 2, 3, 4, 5, 6, 7]
    this.orderPos = 0
  }
  setStyle(style) {
    if (style === this.style) return
    this.style = style
    this.restart = true
  }
  /** one clock; `active`: which steps are not skipped */
  advance(active) {
    const steps = []
    for (let i = 0; i < STEPS; i++) if (active[i]) steps.push(i)
    const n = steps.length
    if (!n) return this.step // every step skipped: hold
    const below = (n * Math.random()) | 0
    const rank = steps.filter((s) => s < this.step).length
    const on = active[this.step]
    /** `by` active steps away, wrapping; a step skipped since it was reached does not count as one */
    const stride = (by) => steps[(((rank + by - (by > 0 && !on ? 1 : 0)) % n) + n) % n]
    const nextInOrder = (offset) => {
      for (let k = 0; k < STEPS; k++) {
        const pos = (this.orderPos + offset + k) % STEPS
        if (active[this.order[pos]]) {
          this.orderPos = pos
          break
        }
      }
      return this.order[this.orderPos]
    }
    if (this.restart) {
      this.restart = false
      this.goingUp = true
      this.secondStride = false
      if (this.style === DOWN) this.step = steps[n - 1]
      else if (this.style === RANDOM) this.step = steps[below]
      else if (this.style === SHUFFLE) {
        for (let i = STEPS - 1; i > 0; i--) {
          const j = ((i + 1) * Math.random()) | 0
          ;[this.order[i], this.order[j]] = [this.order[j], this.order[i]]
        }
        this.orderPos = 0
        this.step = nextInOrder(0)
      } else this.step = steps[0]
      return this.step
    }
    switch (this.style) {
      case UP_DOWN: {
        const above = rank + (on ? 1 : 0)
        let target = this.goingUp ? above : rank - 1
        if (n < 2) target = 0
        else if (target >= n) {
          target = rank - 1
          this.goingUp = false
        } else if (target < 0) {
          target = above
          this.goingUp = true
        }
        this.step = steps[target]
        break
      }
      case DOWN:
        this.step = stride(-1)
        break
      case RANDOM:
        this.step = steps[below]
        break
      case WALK:
        this.step = stride(Math.random() < 0.5 ? 1 : -1)
        break
      case INC2_DEC1:
        this.step = stride(this.secondStride ? -1 : 2)
        this.secondStride = !this.secondStride
        break
      case DEC3_INC5:
        this.step = stride(this.secondStride ? 5 : -3)
        this.secondStride = !this.secondStride
        break
      case SHUFFLE:
        this.step = nextInOrder(1)
        break
      default:
        this.step = stride(1)
    }
    return this.step
  }
}

class LambProcessor extends AudioWorkletProcessor {
  constructor() {
    super()
    this.target = {} // every control, 0..1, as last set
    this.knob = {} // the same, eased: what the knobs are read as
    this.ready = false
    this.running = false // idle while the other view is the one being heard
    this.inputs = {} // input jack -> indices of the outputs that drive it (through any multiples)
    this.out = new Float64Array(OUTPUTS.length) // volts at every output jack

    this.dlfo = ABC.map(() => ({ phase: 0, inc: 0, duty: 0.5, square: false, value: 0, level: 0 }))
    this.clock = { high: false, since: 0, period: 0, edges: 0, locked: false }
    this.env = ABC.map(() => ({ level: 0, rising: false, armed: true }))
    this.lfoA = { phase: 0, inc: 0, syncHigh: false }
    this.lfoB = { phase: 0, inc: 0 }
    this.seq = { order: new StepOrder(), gateHigh: false, volts: 0, glide: 1, level: 0, pending: 0, started: false }
    this.voices = ABCD.map(() => ({ phase: 0, dt: 0, a: 0, b: 1, ga: 0, gb: 0, gaNow: 0, gbNow: 0, sub: 0, subNow: 0 }))
    this.drive = 1
    this.hardClip = false
    this.volume = 0
    this.lpf = { g: 0.1, damping: 2, reso: 0, ic1: 0, ic2: 0 }
    this.lpfOut = new LowPass(7200, 1)
    this.delay = {
      line: new Float32Array(Math.ceil(sampleRate * (DELAY_MAX + 0.05))),
      at: 0,
      time: 0.1,
      timeTo: 0.1,
      wet: 0,
      feedback: 0,
      pre: 0,
      post1: 0,
      post2: 0,
      dc: 0,
    }
    this.fxDc = 0 // what RETURN's capacitor holds back
    this.final = new LowPass(10600, 0.5)
    this.sinceLeds = 0
    this.ledEvery = Math.round(sampleRate / 60)

    this.port.onmessage = ({ data }) => {
      if (data.type === 'controls') {
        Object.assign(this.target, data.values)
        if (!this.ready) Object.assign(this.knob, data.values)
        this.ready = true
      } else if (data.type === 'control') this.target[data.id] = data.value
      else if (data.type === 'cables') {
        this.inputs = {}
        for (const [jack, from] of Object.entries(data.inputs)) this.inputs[jack] = from.map((id) => O[id])
      } else if (data.type === 'step') this.seq.pending++
      else if (data.type === 'restart') {
        this.seq.order.restart = true
        this.seq.started = false // as at power-up: the first step plays without waiting for a clock
      } else if (data.type === 'run') this.running = data.on
    }
  }

  /**
   * volts at an input jack. With nothing plugged in: what the jack is normalled to, or NaN. Any plug opens the
   * jack's switch: a cable with nothing at its far end reads as `idle`.
   */
  volts(jack, idle = NaN) {
    const from = this.inputs[jack]
    if (!from) {
      const normal = NORMAL[jack]
      return normal === undefined ? NaN : this.out[normal]
    }
    if (!from.length) return idle
    let sum = 0
    for (let i = 0; i < from.length; i++) sum += this.out[from[i]]
    return sum / from.length // outputs joined by a multiple: each drives it through 1K
  }
  /**
   * What a CV does to the knob it is aimed at, through that input's attenuverter (centre = nothing): the knob is
   * moved by up to half its travel. The attenuverter pivots on the virtual ground, so a source resting at 0 V
   * pulls the knob down as much as 3 V above it pushes it up.
   */
  cv(jack, amount) {
    const v = this.volts(jack)
    return v !== v ? 0 : 0.5 * (2 * this.knob[amount] - 1) * ((clamp(v, -0.7, 6.9) - 3) / 3)
  }

  /** everything set by a knob, a switch or a CV, every CONTROL_RATE samples */
  update() {
    const { knob, target } = this
    const dt = CONTROL_RATE / sampleRate
    const ease = 1 - Math.exp(-dt / KNOB_SMOOTHING)
    for (const id in target) knob[id] += (target[id] - knob[id]) * ease

    // ---- clock in: with a clock, each LFO rate knob picks a ratio of it
    const clock = this.clock
    if (clock.locked && clock.since > Math.min(2 * clock.period + 0.05, CLOCK_MAX_PERIOD)) {
      clock.locked = false
      clock.edges = 0
    }
    // CONTROL up doubles the fader LFOs, CONTROL down holds them where they are
    const hurry = target.control_down ? 0 : target.control_up ? 2 : 1

    for (let i = 0; i < 3; i++) {
      const lfo = this.dlfo[i]
      const ids = DLFO_IDS[i]
      const x = clamp(knob[ids.f] + this.cv(ids.freq, ids.freq_amt), 0, 1)
      let hz = span(target[ids.range] ? DLFO_HI : DLFO_LO, x)
      let lead = 1
      if (clock.locked) {
        const zone = Math.min(16, Math.floor(x * 17))
        const free = CLOCK_RATIOS[zone] / clock.period
        hz = clamp(free, DLFO_LO[0], DLFO_HI[1])
        if (hz === free && hurry === 1) {
          // lean towards the phase the clock asks for; never a jump
          const div = CLOCK_DIVS[zone]
          const want = frac(((clock.edges % div) + Math.min(1, clock.since / clock.period)) * CLOCK_RATIOS[zone])
          let err = want - lfo.phase
          err -= Math.round(err)
          lead = clamp(1 + (0.25 * err) / (hz * DLFO_BUFFER), 0.5, 2)
        }
      }
      lfo.inc = (hz * hurry * lead) / sampleRate
      lfo.duty = Math.min(clamp(knob[ids.pwm] + this.cv(ids.duty, ids.duty_amt), 0, 1), 1 - DLFO_SAMPLE * hz)
      lfo.square = !target[ids.wave]
    }

    this.lfoA.inc = span(LFO_A, knob.lfo_a_rate) / sampleRate
    this.lfoB.inc = span(LFO_B, knob.lfo_b_rate) / sampleRate

    this.attack = 1 / (span(ENV_ATTACK, knob.env_atk) * sampleRate)
    this.release = Math.exp(-1 / (span(ENV_RELEASE, knob.env_rel) * sampleRate))

    // ---- sequencer
    const seq = this.seq
    seq.order.setStyle(Math.round(target.seq_style * 7))
    seq.glide = 1 - Math.exp(-1 / ((100 + 100e3 * knob.glide) * 1e-6 * sampleRate))
    seq.level = knob[STEP_IDS[seq.order.step]] * SEQ_OUT_VOLTS

    // ---- voices
    const scale = SCALE_HZ[Math.min(SCALES.length - 1, Math.floor(target.scale * SCALES.length))]
    const root = Math.round(knob.root * 1100) / 100 // semitones
    for (let i = 0; i < 4; i++) {
      const voice = this.voices[i]
      const ids = VCO_IDS[i]
      const x = clamp(knob[ids.f] + this.cv(ids.freq, ids.freq_amt), 0, 1) // the sequence, with nothing plugged in
      let hz = C1 * 2 ** (5 * x)
      if (scale) {
        let nearest = scale[0]
        for (let k = 1; k < scale.length; k++) if (Math.abs(scale[k] - hz) < Math.abs(nearest - hz)) nearest = scale[k]
        hz = nearest * 2 ** (Math.round(root) / 12)
      } else hz *= 2 ** (root / 12)
      voice.dt = clamp(hz, C1, C6) / sampleRate
      // triangle - saw - square, each pair crossfaded at equal power
      const shape = 2 * clamp(knob[ids.shape] + this.cv(ids.shape, ids.shape_amt), 0, 1)
      const a = Math.min(1, Math.floor(shape))
      const turn = ((shape - a) * Math.PI) / 2
      if (a !== voice.a) {
        // the pair changed: the wave they share (the saw) carries on at the level it had
        if (a > voice.a) [voice.gaNow, voice.gbNow] = [voice.gbNow, 0]
        else [voice.gaNow, voice.gbNow] = [0, voice.gaNow]
        voice.a = a
        voice.b = a + 1
      }
      voice.ga = Math.cos(turn) * WAVE_TRIM[a]
      voice.gb = Math.sin(turn) * WAVE_TRIM[a + 1]
      voice.sub = knob[ids.sub]
    }

    // ---- volume (audio taper), distortion, filter, delay
    this.volume = knob.volume * knob.volume
    this.drive = Math.exp(DRIVE_LN_RANGE * clamp(knob.drive + this.cv('dist_cv', 'dist_cv_amt'), 0, 1))
    this.hardClip = !!target.clip

    const lpfCv = this.volts('lpf_cv')
    const octaves =
      LPF_OCTAVES * knob.lpf + (lpfCv === lpfCv ? LPF_CV_OCT_PER_VOLT * (2 * knob.lpf_cv_amt - 1) * (lpfCv - 3) : 0)
    this.lpf.g = Math.tan(
      (Math.PI * clamp(LPF_MIN * 2 ** octaves, 20, Math.min(LPF_MAX, 0.45 * sampleRate))) / sampleRate
    )
    this.lpf.reso = LPF_RESONANCE_GAIN * knob.reso

    // TIME: the timing resistor is 590K across (18K + the 1M pot); the CV lights a photo-FET across the pot, so it
    // can only shorten the delay, and does nothing below about half a volt
    const delay = this.delay
    let pot = 1000 * knob.time
    const u = clamp((knob.dly_cv_amt * this.volts('dly_cv', 0) - 0.5) / 4.5, 0, 1)
    if (u > 0) {
      const fet = 0.3 + 60 * (1 / u - 1)
      pot = (pot * fet) / (pot + fet)
    }
    const r = (590 * (18 + pot)) / (590 + 18 + pot)
    delay.timeTo = (DELAY_MAX * r) / DELAY_R_MAX
    delay.wet = knob.delay
    delay.feedback = DELAY_FEEDBACK * knob.fb
  }

  process(_inputs, outputs) {
    const left = outputs[0][0]
    if (!this.ready || !this.running) return true
    const out = this.out
    const { dlfo, env, lfoA, lfoB, seq, voices, lpf, delay, clock, target } = this
    const dt = 1 / sampleRate
    const ease = 1 - Math.exp(-dt / 0.004) // levels inside a voice
    const bbd = 1 - Math.exp((-2 * Math.PI * DELAY_BANDWIDTH) / sampleRate)
    const timeEase = 1 - Math.exp(-dt / 0.06)
    const dcEase = 1 - Math.exp((-2 * Math.PI * 20) / sampleRate)
    const fxEase = 1 - Math.exp((-2 * Math.PI * FX_RETURN_CORNER) / sampleRate)
    const active = SKIP_IDS.map((id) => !target[id])

    for (let i = 0; i < left.length; i++) {
      if (i % CONTROL_RATE === 0) this.update()

      // ---- analog LFOs
      const sync = this.volts('lfo_a_sync', 0) >= ENV_TRIGGER
      if (sync && !lfoA.syncHigh) lfoA.phase = 0
      lfoA.syncHigh = sync
      lfoA.phase = frac(lfoA.phase + lfoA.inc)
      lfoB.phase = frac(lfoB.phase + lfoB.inc)
      const triA = 1 - Math.abs(2 * lfoA.phase - 1)
      const triB = 1 - Math.abs(2 * lfoB.phase - 1)
      out[O.lfo_a_saw] = 0.32 + 5.6 * lfoA.phase
      out[O.lfo_a_tri] = 0.55 + 5.08 * triA
      out[O.lfo_a_sq] = lfoA.phase < 0.5 ? 5.9 : 0.1
      out[O.lfo_b_tri] = Math.min(6, 0.7 + 5.4 * triB)
      out[O.lfo_b_sq] = lfoB.phase < 0.5 ? 5.9 : 0.1

      // ---- clock in
      clock.since += dt
      const clockVolts = this.volts('clock_in', 0)
      if (clock.high ? clockVolts < CLOCK_LOW : clockVolts > CLOCK_HIGH) {
        clock.high = !clock.high
        if (clock.high && clock.since >= CLOCK_MIN_PERIOD) {
          if (clock.edges && clock.since <= CLOCK_MAX_PERIOD) {
            clock.period = clock.since
            clock.locked = true
          }
          clock.edges++
          clock.since = 0
        }
      }

      // ---- digital LFOs, and the envelope each one fires near the top of its swing
      for (let n = 0; n < 3; n++) {
        const lfo = dlfo[n]
        lfo.phase = frac(lfo.phase + lfo.inc)
        const { phase, duty } = lfo
        const v = lfo.square
          ? +(phase < duty)
          : clamp(phase < duty ? phase / duty : 1 - (phase - duty) / Math.max(1 - duty, 1e-9), 0, 1)
        lfo.value = v
        lfo.level += (v - lfo.level) * 0.5 // the board smooths the fader's CV a little
        const volts = (out[n] = DLFO_OUT_VOLTS * v)

        const e = env[n]
        if (volts >= ENV_TRIGGER) {
          if (e.armed) {
            e.armed = false
            e.level = 0
            e.rising = true
          }
        } else if (volts < ENV_TRIGGER - 0.1) e.armed = true
        if (e.rising) {
          e.level += this.attack
          if (e.level >= 1) {
            e.level = 1
            e.rising = false
          }
        } else e.level = e.level < 1e-5 ? 0 : e.level * this.release
        out[O.env_a + n] = ENV_OUT_VOLTS * e.level
      }

      // ---- sequencer: one step per rising edge at GATE IN, which follows LFO A while nothing is plugged in
      const gate = this.volts('seq_gate_in', 0)
      let clocks = seq.pending
      seq.pending = 0
      if (seq.gateHigh ? gate < GATE_THRESHOLD - 0.05 : gate > GATE_THRESHOLD + 0.05) {
        seq.gateHigh = !seq.gateHigh
        if (seq.gateHigh) clocks++
      }
      if (!seq.started) {
        seq.started = true
        clocks = 1 // power-up plays the first step
      }
      for (; clocks > 0; clocks--) seq.level = this.knob[STEP_IDS[seq.order.advance(active)]] * SEQ_OUT_VOLTS
      seq.volts += (seq.level - seq.volts) * seq.glide
      out[O.seq_out_1] = out[O.seq_out_2] = seq.volts

      // ---- voices
      let va, vb, vc, vd
      for (let n = 0; n < 4; n++) {
        const voice = voices[n]
        voice.phase += voice.dt
        if (voice.phase >= 2) voice.phase -= 2
        voice.gaNow += (voice.ga - voice.gaNow) * ease
        voice.gbNow += (voice.gb - voice.gbNow) * ease
        voice.subNow += (voice.sub - voice.subNow) * ease
        const p = voice.phase >= 1 ? voice.phase - 1 : voice.phase
        let s = voice.gaNow * wave(voice.a, p, voice.dt) + voice.gbNow * wave(voice.b, p, voice.dt)
        const subLevel = voice.subNow
        if (subLevel > 1e-4) {
          // the sub: the same wave an octave down, locked to it. The voice keeps its own level; only the
          // peaks the two build together are rounded off, by a cubic that touches full scale where they top out
          const half = voice.phase / 2
          const sub = voice.gaNow * wave(voice.a, half, voice.dt / 2) + voice.gbNow * wave(voice.b, half, voice.dt / 2)
          const top = clamp(
            Math.min(voice.gaNow + voice.gbNow, 1) +
              subLevel * (voice.gaNow * SUB_REACH[voice.a] + voice.gbNow * SUB_REACH[voice.b]),
            1,
            SUB_TOP
          )
          const x = clamp(s + subLevel * sub, -SUB_TOP, SUB_TOP)
          s = x - ((top - 1) / (top * top * top)) * x * x * x
        }
        if (n === 0) va = s
        else if (n === 1) vb = s
        else if (n === 2) vc = s
        else vd = s
      }

      // ---- the fader chain: C mixes voice C with D, B mixes voice B with that, A mixes voice A with that.
      // An LFO at the top of its swing brings its own voice up. Each input saturates softly.
      const a = dlfo[0].level
      const b = dlfo[1].level
      const c = dlfo[2].level
      const own = (v) => FADER_GAIN * Math.exp(FADER_LN_RANGE * (v - 1))
      const rest = (v) => FADER_GAIN * Math.exp(-FADER_LN_RANGE * v)
      const faderC = own(c) * tanh(vc) + rest(c) * tanh(vd)
      const faderB = own(b) * tanh(vb) + rest(b) * tanh(faderC)
      const faderA = own(a) * tanh(va) + rest(a) * tanh(faderB)
      let x = faderA * this.volume

      // ---- distortion: diodes in the feedback loop (soft: past the knee the gain falls back to one), or, with
      // CLIP in, diodes to ground (hard)
      if (this.hardClip) {
        const u = this.drive * x
        x = u / Math.sqrt(Math.sqrt(1 + u * u * u * u))
      } else x += tanh((this.drive - 1) * x)

      // ---- low-pass: two poles, with clipping diodes in the resonance path, so it sings without running away
      const bp = lpf.ic1
      const squash = Math.abs(bp) > 1e-4 ? tanh(bp) / bp : 1
      const k = 2 - lpf.reso * squash
      const a1 = 1 / (1 + lpf.g * (lpf.g + k))
      const a2 = lpf.g * a1
      const v3 = x + 1e-7 * (Math.random() - 0.5) - lpf.ic2
      const v1 = a1 * lpf.ic1 + a2 * v3
      const v2 = lpf.ic2 + a2 * lpf.ic1 + lpf.g * a2 * v3
      lpf.ic1 = 2 * v1 - lpf.ic1
      lpf.ic2 = 2 * v2 - lpf.ic2
      x = this.lpfOut.run(LPF_GAIN * v2)

      // ---- delay: the dry signal always passes; DELAY is the level of the repeats
      delay.time += (delay.timeTo - delay.time) * timeEase
      const line = delay.line
      const back = delay.at - delay.time * sampleRate
      const at = back < 0 ? back + line.length : back
      const i0 = at | 0
      const tap = line[i0] + (at - i0) * (line[i0 + 1 === line.length ? 0 : i0 + 1] - line[i0])
      delay.post1 += (tap - delay.post1) * bbd
      delay.post2 += (delay.post1 - delay.post2) * bbd
      const wet = delay.post2
      delay.dc += (wet - delay.dc) * dcEase
      delay.pre += (x + delay.feedback * (wet - delay.dc) - delay.pre) * bbd
      line[delay.at] = tanh(delay.pre) // the compander and the chip's headroom
      if (++delay.at === line.length) delay.at = 0
      x += delay.wet * wet

      // ---- FX loop: SEND always carries the sound. A plug in RETURN opens the jack's switch, and what the cable
      // brings is heard in its place: the sound again if it comes from SEND, nothing if its far end is free
      out[O.fx_send] = FX_VOLTS * x
      const returned = this.inputs.fx_return
      if (returned) {
        let v = 0
        for (let n = 0; n < returned.length; n++) v += out[returned[n]]
        if (returned.length) v /= returned.length
        this.fxDc += (v - this.fxDc) * fxEase
        x = (v - this.fxDc) / FX_VOLTS
      }

      left[i] = tanh(0.6 * this.final.run(x))

      if (++this.sinceLeds >= this.ledEvery) {
        this.sinceLeds = 0
        // each voice's share of the fader chain, squared, as the firmware lights its LED
        const shares = [a, (1 - a) * b, (1 - a) * (1 - b) * c, (1 - a) * (1 - b) * (1 - c)]
        this.port.postMessage({
          type: 'leds',
          levels: [
            dlfo[0].value, dlfo[1].value, dlfo[2].value,
            env[0].level, env[1].level, env[2].level, 0,
            triA, triB,
            ...shares.map((s) => s * s),
            seq.order.step,
          ],
        }) // prettier-ignore
      }
    }
    for (let ch = 1; ch < outputs[0].length; ch++) outputs[0][ch].set(left)
    return true
  }
}

registerProcessor('lamb', LambProcessor)
