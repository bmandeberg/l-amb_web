// AudioWorkletGlobalScope
//
// The page's one-knob reverb for the 3D view (the hardware has none): stereo in, stereo out, after the instrument.
//
// A port of the reverb in Mutable Instruments Beads (beads/dsp/fx/reverb.h and fx_engine.h, and the knob's mapping
// in beads/dsp/processor.cc), copyright 2014 Emilie Gillet, used under the MIT licence:
//
//   Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated
//   documentation files (the "Software"), to deal in the Software without restriction, including without limitation
//   the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and
//   to permit persons to whom the Software is furnished to do so, subject to the following conditions:
//
//   The above copyright notice and this permission notice shall be included in all copies or substantial portions of
//   the Software.
//
//   THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO
//   THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
//   AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF
//   CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS
//   IN THE SOFTWARE.
//
// The Griesinger topology of Dattorro's paper: four allpass diffusers on the input, then a loop of two branches,
// each two allpasses and a long delay. The first diffuser and both long delays are slowly modulated. All the lines
// share one memory that the write position walks backwards through, as in the original.
//
// Differences from the original: float memory (its is 16-bit, which also clips); line lengths and the loop's
// low-pass scaled from its 48 kHz to this context's rate; the knob smoothed here.

const RATE = 48000 // what the lengths below are for
// ap1..ap4 (input diffusers), dap1a, dap1b, del1 (first branch), dap2a, dap2b, del2 (second branch)
const LENGTHS = [150, 214, 319, 527, 2182, 2690, 4501, 2525, 2197, 6312]
const KAP = 0.625 // allpass coefficient
const LP_HZ = 7000 // the loop's low-pass: the original's coefficient of 0.6 at 48 kHz
const SILENT = 1e-5

class PageReverb extends AudioWorkletProcessor {
  constructor() {
    super()
    const k = sampleRate / RATE
    const length = LENGTHS.map((n) => Math.round(n * k))
    const base = []
    let at = 0
    for (const n of length) {
      base.push(at)
      at += n + 1
    }
    let size = 1
    while (size < at) size <<= 1
    this.memory = new Float32Array(size)
    this.write = 0
    this.empty = true

    // modulated read positions, in samples
    this.smearAt = 10 * k
    this.smearDepth = 80 * k
    this.smearTo = Math.round(100 * k)
    this.depth1 = 40 * k
    this.depth2 = 50 * k
    // where each line starts (b) and ends (t) in the memory, and the long delays' modulated taps
    const [b1, b2, b3, b4, b5, b6, b7, b8, b9, b10] = base
    const end = (line) => base[line] + length[line] - 1
    this.lines = {
      ...{ b1, b2, b3, b4, b5, b6, b7, b8, b9, b10 },
      ...{ t1: end(0), t2: end(1), t3: end(2), t4: end(3), t5: end(4), t6: end(5), t8: end(7), t9: end(8) },
      at1: length[6] - 1 - this.depth1,
      at2: length[9] - 1 - this.depth2,
    }
    this.klp = 1 - Math.exp((-2 * Math.PI * LP_HZ) / sampleRate)

    this.phase1 = 0
    this.phase2 = 0
    this.lfo1 = 1
    this.lfo2 = 1
    this.lp1 = 0
    this.lp2 = 0

    this.target = 0 // the knob, 0..1
    this.amount = 0 // the knob, smoothed
    this.send = 0
    this.dry = 1
    this.port.onmessage = ({ data }) => {
      if (data.type === 'amount') this.target = Math.min(1, Math.max(0, data.value))
    }
  }

  process(inputs, outputs) {
    const left = inputs[0][0]
    const right = inputs[0][1] || left
    const outLeft = outputs[0][0]
    const outRight = outputs[0][1]
    const frames = outLeft.length

    // nothing coming in and nothing left ringing: no work
    let silent = true
    if (left) for (let i = 0; i < frames && silent; i++) silent = left[i] === 0 && right[i] === 0
    if (silent && this.empty) return true
    // the knob at none, and nothing ringing: the sound goes straight through
    if (this.empty && this.target === 0 && this.amount === 0 && this.send === 0) {
      outLeft.set(left)
      if (outRight) outRight.set(right)
      return true
    }

    // one knob, as Beads maps it: more reverb is also longer reverb
    this.amount += (this.target - this.amount) * 0.12
    if (Math.abs(this.target - this.amount) < 1e-4) this.amount = this.target
    const knob = this.amount
    const mix = knob * knob * 0.9
    const krt = 0.3 + 0.6 * knob * knob * knob
    const inputGain = 0.2 * (1 - 0.333 * krt)
    const wet = 0.4 / inputGain
    const sendRoot = mix * (2 - mix)
    const sendTo = sendRoot * (2 - sendRoot) * inputGain
    const dryTo = (1 - mix) * (1 + mix)
    const sendStep = (sendTo - this.send) / frames
    const dryStep = (dryTo - this.dry) / frames
    let send = this.send
    let dry = this.dry

    const m = this.memory
    const mask = m.length - 1
    const { b1, b2, b3, b4, b5, b6, b7, b8, b9, b10, t1, t2, t3, t4, t5, t6, t8, t9, at1, at2 } = this.lines
    const { smearAt, smearDepth, smearTo, depth1, depth2, klp } = this
    let { write, lfo1, lfo2, lp1, lp2 } = this
    let peak = 0

    for (let i = 0; i < frames; i++) {
      send += sendStep
      dry += dryStep
      const l = left ? left[i] : 0
      const r = left ? right[i] : 0

      write = (write - 1) & mask
      if ((write & 31) === 0) {
        this.phase1 = (this.phase1 + (32 * 0.5) / sampleRate) % 1
        this.phase2 = (this.phase2 + (32 * 0.3) / sampleRate) % 1
        lfo1 = 0.5 + 0.5 * Math.cos(2 * Math.PI * this.phase1)
        lfo2 = 0.5 + 0.5 * Math.cos(2 * Math.PI * this.phase2)
      }

      // smear the first diffuser: what is part-way along it is put back further along
      let offset = smearAt + smearDepth * lfo1
      let whole = offset | 0
      let a = m[(write + b1 + whole) & mask]
      m[(write + b1 + smearTo) & mask] = a + (m[(write + b1 + whole + 1) & mask] - a) * (offset - whole)

      // four allpass diffusers
      let acc = (l + r) * send
      let read = m[(write + t1) & mask]
      acc += read * KAP
      m[(write + b1) & mask] = acc
      acc = read - acc * KAP
      read = m[(write + t2) & mask]
      acc += read * KAP
      m[(write + b2) & mask] = acc
      acc = read - acc * KAP
      read = m[(write + t3) & mask]
      acc += read * KAP
      m[(write + b3) & mask] = acc
      acc = read - acc * KAP
      read = m[(write + t4) & mask]
      acc += read * KAP
      m[(write + b4) & mask] = acc
      const diffused = read - acc * KAP

      // first branch: fed by the end of the second
      offset = at2 + depth2 * lfo2
      whole = offset | 0
      a = m[(write + b10 + whole) & mask]
      acc = diffused + (a + (m[(write + b10 + whole + 1) & mask] - a) * (offset - whole)) * krt
      lp1 += klp * (acc - lp1)
      acc = lp1
      read = m[(write + t5) & mask]
      acc -= read * KAP
      m[(write + b5) & mask] = acc
      acc = read + acc * KAP
      read = m[(write + t6) & mask]
      acc += read * KAP
      m[(write + b6) & mask] = acc
      acc = read - acc * KAP
      m[(write + b7) & mask] = acc
      const wetLeft = acc

      // second branch: fed by the end of the first
      offset = at1 + depth1 * lfo1
      whole = offset | 0
      a = m[(write + b7 + whole) & mask]
      acc = diffused + (a + (m[(write + b7 + whole + 1) & mask] - a) * (offset - whole)) * krt
      lp2 += klp * (acc - lp2)
      acc = lp2
      read = m[(write + t8) & mask]
      acc += read * KAP
      m[(write + b8) & mask] = acc
      acc = read - acc * KAP
      read = m[(write + t9) & mask]
      acc -= read * KAP
      m[(write + b9) & mask] = acc
      acc = read + acc * KAP
      m[(write + b10) & mask] = acc

      outLeft[i] = l * dry + wetLeft * wet
      if (outRight) outRight[i] = r * dry + acc * wet
      const size = Math.abs(wetLeft) + Math.abs(acc)
      if (size > peak) peak = size
    }

    this.write = write
    this.lfo1 = lfo1
    this.lfo2 = lfo2
    this.lp1 = lp1
    this.lp2 = lp2
    const fed = !silent && (this.send > 0 || sendTo > 0)
    this.send = sendTo
    this.dry = dryTo

    // nothing went in and the tail has died away: empty the memory, so that the next sound starts clean and this
    // can rest
    this.empty = false
    if (!fed && peak < SILENT) {
      m.fill(0)
      this.lp1 = this.lp2 = 0
      this.empty = true
    }
    return true
  }
}

registerProcessor('page-reverb', PageReverb)
