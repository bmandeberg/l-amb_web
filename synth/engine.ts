import * as Tone from 'tone'
import { Cable, HardwarePatch, MOMENTARY, inputsOf } from './panel'

// The hardware's sound: one AudioWorklet (public/worklets/lamb-processor.js) that models the whole instrument,
// on the same audio context as the tree view's Tone.js graph, followed by the page's reverb and volume.

let loaded: Promise<unknown> | null = null

// The model's output sits close to full scale, as a line-level instrument's does (the factory sounds average
// about -8 dBFS; the tree view's about -20 with its volume knob at half). This brings it down so that the page's
// one volume knob gives much the same loudness in either view.
const OUTPUT_TRIM = 0.5

export type HardwareEngine = Awaited<ReturnType<typeof createHardwareEngine>>

export async function createHardwareEngine() {
  // not Tone's addAudioWorkletModule: it loads one module per context, and the tree view's LFO has taken that
  const { audioWorklet } = Tone.getContext().rawContext
  loaded ??= Promise.all([
    audioWorklet.addModule('/worklets/lamb-processor.js'),
    audioWorklet.addModule('/worklets/reverb-processor.js'),
  ])
  await loaded
  const node = Tone.getContext().createAudioWorkletNode('lamb', {
    numberOfOutputs: 1,
    outputChannelCount: [2],
  })
  const level = new Tone.Gain(0).toDestination()
  // The page's reverb (not on the hardware): a second worklet after the instrument's own output, one knob that sets
  // amount and decay together (public/worklets/reverb-processor.js, a port of the one in Mutable Instruments Beads)
  const reverb = Tone.getContext().createAudioWorkletNode('page-reverb', { outputChannelCount: [2] })
  Tone.connect(node, reverb)
  Tone.connect(reverb, level)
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
    /** the page's reverb knob, 0..1: none, to mostly reverb with a long tail */
    setReverb: (amount: number) => reverb.port.postMessage({ type: 'amount', value: amount }),
    /** called about 60 times a second with the LED levels (see LEDS in ./panel) */
    onLeds(listener: (levels: number[]) => void) {
      node.port.onmessage = ({ data }) => data.type === 'leds' && listener(data.levels)
    },
    dispose() {
      node.port.onmessage = null
      node.disconnect()
      reverb.disconnect()
      level.dispose()
    },
  }
}
