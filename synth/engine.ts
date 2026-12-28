import * as Tone from 'tone'
import { Cable, HardwarePatch, MOMENTARY, inputsOf } from './panel'

// The hardware's sound: one AudioWorklet (public/worklets/lamb-processor.js) that models the whole instrument,
// on the same audio context as the tree view's Tone.js graph.

let loaded: Promise<void> | null = null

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
  Tone.connect(node, level)
  const send = (message: object) => node.port.postMessage(message)
  const setCables = (cables: Cable[]) => send({ type: 'cables', inputs: inputsOf(cables) })
  const released = Object.fromEntries([...MOMENTARY].map((id) => [id, 0]))

  return {
    setPatch({ controls, cables }: HardwarePatch) {
      send({ type: 'controls', values: { ...controls, ...released } })
      setCables(cables)
    },
    setControl: (id: string, value: number) => send({ type: 'control', id, value }),
    setCables,
    /** SHIFT: one sequencer step by hand */
    step: () => send({ type: 'step' }),
    /** heard and running, or silent and idle; its level is the panel's own VOLUME knob */
    run(on: boolean) {
      send({ type: 'run', on })
      level.gain.value = on ? 1 : 0
    },
    /** called about 60 times a second with the LED levels (see LEDS in ./panel) */
    onLeds(listener: (levels: number[]) => void) {
      node.port.onmessage = ({ data }) => data.type === 'leds' && listener(data.levels)
    },
    dispose() {
      node.port.onmessage = null
      node.disconnect()
      level.dispose()
    },
  }
}
