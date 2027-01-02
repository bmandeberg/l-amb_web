import * as Tone from 'tone'
import { Cable, HardwarePatch, MOMENTARY, inputsOf } from './panel'

// The hardware's sound: one AudioWorklet (public/worklets/lamb-processor.js) that models the whole instrument,
// on the same audio context as the tree view's Tone.js graph.

let loaded: Promise<void> | null = null

// The model's output sits close to full scale, as a line-level instrument's does (the factory sounds average
// about -8 dBFS; the tree view's about -20 with its volume knob at half). This brings it down so that the page's
// one volume knob gives much the same loudness in either view.
const OUTPUT_TRIM = 0.5
// The page's reverb: not on the hardware. One amount, as the tree view has it, after the instrument's own output
const REVERB_DECAY = 3 // s

export type HardwareEngine = Awaited<ReturnType<typeof createHardwareEngine>>

export async function createHardwareEngine() {
  // not Tone's addAudioWorkletModule: it loads one module per context, and the tree view's LFO has taken that
  loaded ??= Tone.getContext().rawContext.audioWorklet.addModule('/worklets/lamb-processor.js')
  await loaded
  const node = Tone.getContext().createAudioWorkletNode('lamb', {
    numberOfOutputs: 1,
    outputChannelCount: [2],
  })
  const level = new Tone.Gain(0).toDestination()
  const reverb = new Tone.Reverb(REVERB_DECAY).connect(level)
  reverb.wet.value = 0
  Tone.connect(node, reverb)
  const send = (message: object) => node.port.postMessage(message)
  const setCables = (cables: Cable[]) => send({ type: 'cables', inputs: inputsOf(cables) })
  const released = Object.fromEntries([...MOMENTARY].map((id) => [id, 0]))
  let running = false
  let volume = 0
  const setLevel = () => (level.gain.value = running ? OUTPUT_TRIM * volume : 0)

  return {
    setPatch({ controls, cables }: HardwarePatch) {
      send({ type: 'controls', values: { ...controls, ...released } })
      setCables(cables)
    },
    setControl: (id: string, value: number) => send({ type: 'control', id, value }),
    setCables,
    /** SHIFT: one sequencer step by hand */
    step: () => send({ type: 'step' }),
    /** the sequencer back at its first step */
    restart: () => send({ type: 'restart' }),
    /** heard and running, or silent and idle */
    run(on: boolean) {
      send({ type: 'run', on })
      running = on
      setLevel()
    },
    /** the page's volume knob, 0..1: the output level, after the panel's own VOLUME (which also sets the drive) */
    setVolume(to: number) {
      volume = to
      setLevel()
    },
    /** the page's reverb knob, 0..1: how much of the output is the reverb's */
    setReverb: (wet: number) => reverb.wet.rampTo(Math.min(1, Math.max(0, wet)), 0.03),
    /** called about 60 times a second with the LED levels (see LEDS in ./panel) */
    onLeds(listener: (levels: number[]) => void) {
      node.port.onmessage = ({ data }) => data.type === 'leds' && listener(data.levels)
    },
    dispose() {
      node.port.onmessage = null
      node.disconnect()
      reverb.dispose()
      level.dispose()
    },
  }
}
