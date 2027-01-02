'use client'

import { CSSProperties as CSS, useState, useCallback, useEffect, useMemo, useRef } from 'react'
import Image from 'next/image'
import dynamic from 'next/dynamic'
import * as Tone from 'tone'
import cn from 'classnames'
import ReactSwitch from 'react-switch'
import getNativeContext from '@/util/getNativeContext'
import isTouchDevice from '@/util/touchDevice'
import ViewIcon from '@/components/ViewIcon'
import { primaryColor, secondaryColor, gray, screenWidth, screenHeight } from './globals'
import { LFOParameters } from '@/tone/createLFO'
import { midiNoteNumberToNoteName, noteNames } from '@/util/midi'
import { constrain } from '@/util/math'
import useLFO from '@/hooks/useLFO'
import Voice, { minPitch, maxPitch } from '@/components/Voice'
import { ScaleName, scaleOptions } from '@/synth/scales'
import BinaryTree from '@/components/BinaryTree'
import LFOScope from '@/components/LFOScope'
import LFOControls from '@/components/LFOControls'
import LinearKnob from '@/components/LinearKnob'
import Sequencer from '@/components/Sequencer'
import ModMatrix from '@/components/ModMatrix'
import TiltContainer from '@/components/TiltContainer'
import ContainerGraphic from '@/components/ContainerGraphic'
import Checkbox from '@/components/Checkbox'
import VoiceTypeSelector, { VoiceType, MAX_DETUNE } from '@/components/VoiceTypeSelector'
import Effects, {
  DEFAULT_DIST,
  DEFAULT_LPF,
  DEFAULT_RESONANCE,
  DEFAULT_DLY,
  DEFAULT_DLY_TIME,
  DEFAULT_DLY_FDBK,
  DEFAULT_REVERB,
} from '@/components/Effects'
import {
  initState,
  updateLocalStorage,
  copyPresetUrl,
  initStateParam,
  updateLocalParam,
  getParamFromQueryString,
} from '@/util/presets'
import usePresetManager, { TREE_PRESETS } from '@/hooks/usePresetManager'
import { PresetContext } from '@/hooks/PresetContext'
import Presets, { StoredPresets } from '@/components/Presets'
import useHardware, { REVERB_PARAM } from '@/hooks/useHardware'
import styles from './page.module.css'

const lfo1Default: LFOParameters = {
  frequency: initState('freq', 0.39, 'lfo1') as number,
  dutyCycle: initState('dutyCycle', 0, 'lfo1') as number,
  shape: initState('shape', true, 'lfo1') ? 1 : 0,
  latch: initState('solo2', false) || initState('solo3', false) ? 1 : 0,
}
const lfo2Default: LFOParameters = {
  frequency: initState('freq', 0.39, 'lfo2') as number,
  dutyCycle: initState('dutyCycle', 0.5, 'lfo2') as number,
  shape: initState('shape', true, 'lfo2') ? 1 : 0,
  latch: initState('solo3', false) ? 1 : 0,
}
const lfo3Default: LFOParameters = {
  frequency: initState('freq', 0.19, 'lfo3') as number,
  dutyCycle: initState('dutyCycle', 0.5, 'lfo3') as number,
  shape: initState('shape', true, 'lfo3') ? 1 : 0,
}

// the 3D model of the hardware: loaded only when that view is opened
const ModelViewer = dynamic(() => import('@/components/ModelViewer'), { ssr: false })
type View = 'tree' | '3d'

const BG_WIDTH = 2048 / 2
const BG_HEIGHT = 1328 / 2

const VOICE_VOLUME = -15
const REVERB_DECAY = 3

// localStorage: the view the visitor last switched to. (Not 'view': that held the view last shown, which was the
// tree for everyone who came before the hardware was the view the page opens on.)
const VIEW_KEY = 'viewPicked'
const LEAVE_MS = 450 // the hardware view's exit

export default function LAMBApp() {
  const [initialized, setInitialized] = useState(false)
  const [mounted, setMounted] = useState(false)
  const [linkCopied, setLinkCopied] = useState(false)
  const [screenSizeRatio, setScreenSizeRatio] = useState(1)
  const [showInfo, setShowInfo] = useState(false)
  const [playing, setPlaying] = useState(false)
  // which face of the instrument is shown and heard: the hardware in 3D, or the tree of crossfaders (?view=tree)
  const [view, setView] = useState<View>('tree')
  const [modOff, setModOff] = useState<boolean>(() => initState('modOff', false) as boolean)
  const [syncLfos, setSyncLfos] = useState<boolean>(() => initState('syncLfos', false) as boolean)
  const [solo2, setSolo2] = useState<boolean>(() => initState('solo2', false) as boolean)
  const [solo3, setSolo3] = useState<boolean>(() => initState('solo3', false) as boolean)
  const bgGraphicRef = useRef<SVGLinearGradientElement>(null)

  const [transpose, setTranspose] = useState<number>(() => initState('transpose', 0) as number)
  const [scale, setScale] = useState<number>(() => initState('scale', 7) as number)

  const [pitch1, setPitch1] = useState<number>(() => initState('pitch', 49, 'voice1') as number)
  const [pitch2, setPitch2] = useState<number>(() => initState('pitch', 72, 'voice2') as number)
  const [pitch3, setPitch3] = useState<number>(() => initState('pitch', 65, 'voice3') as number)
  const [pitch4, setPitch4] = useState<number>(() => initState('pitch', 56, 'voice4') as number)
  const voice1Ref = useRef<Tone.OmniOscillator<Tone.Oscillator> | null>(null)
  const voice2Ref = useRef<Tone.OmniOscillator<Tone.Oscillator> | null>(null)
  const voice3Ref = useRef<Tone.OmniOscillator<Tone.Oscillator> | null>(null)
  const voice4Ref = useRef<Tone.OmniOscillator<Tone.Oscillator> | null>(null)
  const [voice1Type, setVoice1Type] = useState<VoiceType>(() => initState('type', 'fatsawtooth', 'voice1') as VoiceType)
  const [voice2Type, setVoice2Type] = useState<VoiceType>(() => initState('type', 'fatsawtooth', 'voice2') as VoiceType)
  const [voice3Type, setVoice3Type] = useState<VoiceType>(() => initState('type', 'pulse', 'voice3') as VoiceType)
  const [voice4Type, setVoice4Type] = useState<VoiceType>(() => initState('type', 'fatsawtooth', 'voice4') as VoiceType)

  const pitch1NoteName = useMemo(
    () => midiNoteNumberToNoteName(constrain(pitch1 + transpose, minPitch, maxPitch)),
    [pitch1, transpose]
  )
  const pitch2NoteName = useMemo(
    () => midiNoteNumberToNoteName(constrain(pitch2 + transpose, minPitch, maxPitch)),
    [pitch2, transpose]
  )
  const pitch3NoteName = useMemo(
    () => midiNoteNumberToNoteName(constrain(pitch3 + transpose, minPitch, maxPitch)),
    [pitch3, transpose]
  )
  const pitch4NoteName = useMemo(
    () => midiNoteNumberToNoteName(constrain(pitch4 + transpose, minPitch, maxPitch)),
    [pitch4, transpose]
  )

  // update voice frequencies when pitches change
  useEffect(() => {
    if (voice1Ref.current) voice1Ref.current.frequency.value = pitch1NoteName
    if (voice2Ref.current) voice2Ref.current.frequency.value = pitch2NoteName
    if (voice3Ref.current) voice3Ref.current.frequency.value = pitch3NoteName
    if (voice4Ref.current) voice4Ref.current.frequency.value = pitch4NoteName
  }, [pitch1NoteName, pitch2NoteName, pitch3NoteName, pitch4NoteName])

  // global volume
  const [volume, setVolume] = useState<number>(() => initStateParam('volume', 0.5, 'number') as number)
  const globalVolume = useRef<Tone.Gain | null>(null)
  const updateVolume = useCallback((volume: number) => {
    setVolume(volume)
    updateLocalParam('volume', volume)
  }, [])
  // the 3D view's reverb: the hardware has none, so it is the page's, like the volume, and not part of a patch.
  // A link to a hardware sound says how much it had (none, if it does not say)
  const [hardwareReverb, setHardwareReverb] = useState<number>(() => {
    if (getParamFromQueryString('hw') === null) return initStateParam('hardwareReverb', 0, 'number') as number
    const linked = Number(getParamFromQueryString(REVERB_PARAM))
    const wet = linked >= 0 && linked <= 1 ? linked : 0
    updateLocalParam('hardwareReverb', wet)
    return wet
  })
  const updateHardwareReverb = useCallback((wet: number) => {
    setHardwareReverb(wet)
    updateLocalParam('hardwareReverb', wet)
  }, [])
  // only the view that is shown is heard
  useEffect(() => {
    if (globalVolume.current) globalVolume.current.gain.value = view === 'tree' ? volume : 0
  }, [volume, view, initialized])

  const [lfo1Freq, setLfo1Freq] = useState<number>(() => initState('freq', 0.39, 'lfo1') as number)

  const lfo1Latch = useMemo(() => solo2 || solo3, [solo2, solo3])

  const {
    valueRef: lfo1Ref,
    setFrequency: setLfo1Frequency,
    setDuty: setLfo1Duty,
    setShape: setLfo1Shape,
    phase: lfo1Phase,
    node: lfo1Node,
  } = useLFO(initialized, lfo1Default, lfo1Latch)
  const {
    valueRef: lfo2Ref,
    setFrequency: setLfo2Frequency,
    setDuty: setLfo2Duty,
    setShape: setLfo2Shape,
    setPhase: setLfo2Phase,
    node: lfo2Node,
  } = useLFO(initialized, lfo2Default, solo3)
  const {
    valueRef: lfo3Ref,
    setFrequency: setLfo3Frequency,
    setDuty: setLfo3Duty,
    setShape: setLfo3Shape,
    setPhase: setLfo3Phase,
    node: lfo3Node,
  } = useLFO(initialized, lfo3Default)

  // fx
  const delay = useRef<Tone.FeedbackDelay | null>(null)
  const filter = useRef<Tone.Filter | null>(null)
  const distortion = useRef<Tone.Distortion | null>(null)
  const reverb = useRef<Tone.Reverb | null>(null)

  // init audio path and fx
  useEffect(() => {
    if (!initialized || !lfo3Node || !lfo2Node || !lfo1Node) return

    const voice1Gain = new Tone.Gain(0)
    voice1Ref.current = new Tone.OmniOscillator({
      volume: VOICE_VOLUME,
      frequency: pitch1NoteName,
      type: initState('type', 'fatsawtooth', 'voice1') as VoiceType,
      spread: initState('fatSpread', MAX_DETUNE, 'voice1') as number,
      width: initState('pulseWidth', 0.5, 'voice1') as number,
    })
      .connect(voice1Gain)
      .start()
    Tone.connect(lfo3Node, new Tone.Subtract(1).connect(new Tone.Pow(2).connect(voice1Gain.gain)))

    const voice2Gain = new Tone.Gain(0)
    voice2Ref.current = new Tone.OmniOscillator({
      volume: VOICE_VOLUME,
      frequency: pitch2NoteName,
      type: initState('type', 'fatsawtooth', 'voice2') as VoiceType,
      spread: initState('fatSpread', MAX_DETUNE, 'voice2') as number,
      width: initState('pulseWidth', 0.5, 'voice2') as number,
    })
      .connect(voice2Gain)
      .start()
    Tone.connect(lfo3Node, new Tone.Pow(2).connect(voice2Gain.gain))

    const voice12Gain = new Tone.Gain(0)
    voice1Gain.connect(voice12Gain)
    voice2Gain.connect(voice12Gain)
    Tone.connect(lfo2Node, new Tone.Subtract(1).connect(new Tone.Pow(2).connect(voice12Gain.gain)))

    const voice3Gain = new Tone.Gain(0)
    voice3Ref.current = new Tone.OmniOscillator({
      volume: VOICE_VOLUME,
      frequency: pitch3NoteName,
      type: initState('type', 'pulse', 'voice3') as VoiceType,
      spread: initState('fatSpread', MAX_DETUNE, 'voice3') as number,
      width: initState('pulseWidth', 0.818, 'voice3') as number,
    })
      .connect(voice3Gain)
      .start()
    Tone.connect(lfo2Node, new Tone.Pow(2).connect(voice3Gain.gain))

    const voice123Gain = new Tone.Gain(0)
    voice12Gain.connect(voice123Gain)
    voice3Gain.connect(voice123Gain)
    Tone.connect(lfo1Node, new Tone.Subtract(1).connect(new Tone.Pow(2).connect(voice123Gain.gain)))

    const voice4Gain = new Tone.Gain(0)
    voice4Ref.current = new Tone.OmniOscillator({
      volume: VOICE_VOLUME,
      frequency: pitch4NoteName,
      type: initState('type', 'fatsawtooth', 'voice4') as VoiceType,
      spread: initState('fatSpread', 60, 'voice4') as number,
      width: initState('pulseWidth', 0.5, 'voice4') as number,
    })
      .connect(voice4Gain)
      .start()
    Tone.connect(lfo1Node, new Tone.Pow(2).connect(voice4Gain.gain))

    globalVolume.current = new Tone.Gain(view === 'tree' ? volume : 0).toDestination()

    // fx
    reverb.current = new Tone.Reverb(REVERB_DECAY).connect(globalVolume.current)
    reverb.current.set({ wet: initState('reverbAmount', DEFAULT_REVERB, 'fx') as number })
    delay.current = new Tone.FeedbackDelay(
      initState('delayTime', DEFAULT_DLY_TIME, 'fx') as number,
      initState('delayFeedback', DEFAULT_DLY_FDBK, 'fx') as number
    ).connect(reverb.current)
    delay.current.set({ wet: initState('delayAmount', DEFAULT_DLY, 'fx') as number })
    filter.current = new Tone.Filter(initState('lpfCutoff', DEFAULT_LPF, 'fx') as number, 'lowpass').connect(
      delay.current
    )
    filter.current.set({ Q: initState('lpfResonance', DEFAULT_RESONANCE, 'fx') as number })
    distortion.current = new Tone.Distortion(initState('distortionAmount', DEFAULT_DIST, 'fx') as number).connect(
      filter.current
    )

    voice123Gain.connect(distortion.current)
    voice4Gain.connect(distortion.current)

    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialized, lfo3Node, lfo2Node, lfo1Node])

  const playStop = useCallback(async () => {
    if (!initialized) {
      await Tone.start()
      setInitialized(true)
    }

    setPlaying((playing) => {
      const ctx = getNativeContext()
      if (!playing) {
        ctx.resume()
        setShowInfo(false)
      } else {
        ctx.suspend()
      }

      return !playing
    })
  }, [initialized])

  // play/stop on spacebar
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.code === 'Space') {
        // don't hijack the spacebar while typing (e.g. preset name)
        const el = document.activeElement
        if (el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA')) return
        e.preventDefault() // prevent scrolling
        playStop()
      }
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => {
      window.removeEventListener('keydown', handleKeyDown)
    }
  }, [playStop])

  // update linear gradient on the background container when the mouse moves
  useEffect(() => {
    // mouse-position effect — nothing to track on touch devices
    if (isTouchDevice()) return

    let rafId: number

    function mouseMoveHandler(e: MouseEvent) {
      if (!window) return
      if (rafId) cancelAnimationFrame(rafId)

      rafId = requestAnimationFrame(() => {
        if (!bgGraphicRef.current) return
        const { clientX, clientY } = e

        const maxStopOpacity = constrain(1 - clientY / window.innerHeight, 0.1, 0.3)
        bgGraphicRef.current.children[0].setAttribute(
          'stop-opacity',
          String((clientX / window.innerWidth) * maxStopOpacity)
        )
        bgGraphicRef.current.children[1].setAttribute(
          'stop-opacity',
          String((1 - clientX / window.innerWidth) * maxStopOpacity)
        )
      })
    }

    window.addEventListener('mousemove', mouseMoveHandler)
    return () => {
      window.removeEventListener('mousemove', mouseMoveHandler)
    }
  }, [])

  // resize window
  useEffect(() => {
    function handleResize() {
      if (!window) return

      setScreenSizeRatio(window.innerWidth / screenWidth)
    }

    // run once on startup
    handleResize()
    // the view the address asks for (by name, or by the sound it carries), or else the one the visitor last
    // switched to, or else the hardware
    const asked = getParamFromQueryString('view')
    const sound = getParamFromQueryString('hw') ? '3d' : getParamFromQueryString('preset') ? 'tree' : null
    const start = (asked === '3d' || asked === 'tree' ? asked : sound) ?? window.localStorage.getItem(VIEW_KEY)
    if (start !== 'tree') {
      setView('3d')
      setShown3d(true)
    }
    setMounted(true)

    window.addEventListener('resize', handleResize)
    return () => {
      window.removeEventListener('resize', handleResize)
    }
  }, [])

  // modulation
  const [sequencerValue, setSequencerValue] = useState(0)
  const [auxLfoFreq, setAuxLfoFreq] = useState<number>(() => initState('freq', 0.1, 'auxLfo') as number)
  const [auxLfoShape, setLocalAuxLfoShape] = useState<boolean>(() => initState('shape', true, 'auxLfo') as boolean)

  const {
    valueRef: auxLfoRef,
    setFrequency: setAuxLfoFrequency,
    setShape: setAuxLfoShape,
  } = useLFO(initialized, { frequency: auxLfoFreq, shape: auxLfoShape ? 1 : 0, dutyCycle: 0.5 } as LFOParameters)

  // Coalesce all four LFO values into a single render per animation frame.
  // Each useLFO writes its value to a ref every worklet tick (~60fps); sampling
  // them together here means the page reconciles at most once per frame instead
  // of once per tick per LFO. Resolution is unchanged; the render churn drops ~4x.
  const [lfoValues, setLfoValues] = useState<[number, number, number, number]>([0, 0, 0, 0])
  const [lfo1, lfo2, lfo3, auxLfo] = lfoValues

  useEffect(() => {
    if (!initialized || !playing || view !== 'tree') return
    let raf: number
    // touch devices get every other frame (~30fps) — halves render work, glows/scopes stay smooth enough
    const frameSkip = isTouchDevice() ? 2 : 1
    let frame = 0
    const sample = () => {
      raf = requestAnimationFrame(sample)
      if (frame++ % frameSkip !== 0) return
      setLfoValues((prev) => {
        const next: [number, number, number, number] = [
          lfo1Ref.current,
          lfo2Ref.current,
          lfo3Ref.current,
          auxLfoRef.current,
        ]
        // bail out (no re-render) when nothing moved, e.g. while latched/soloed
        return next[0] === prev[0] && next[1] === prev[1] && next[2] === prev[2] && next[3] === prev[3] ? prev : next
      })
    }
    raf = requestAnimationFrame(sample)
    return () => cancelAnimationFrame(raf)
    // the lfo refs are stable; only re-arm when play state changes
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialized, playing, view])

  const updateAuxLfoShape = useCallback(
    (newShape: boolean) => {
      setLocalAuxLfoShape(newShape)
      setAuxLfoShape?.current?.(newShape ? 1 : 0)
      updateLocalStorage('shape', newShape, 'auxLfo')
    },
    [setAuxLfoShape]
  )

  const updateAuxLfoFreq = useCallback(
    (hz: number) => {
      setAuxLfoFreq(hz)
      setAuxLfoFrequency?.current?.(hz)
      updateLocalStorage('freq', hz, 'auxLfo')
    },
    [setAuxLfoFrequency]
  )

  // apply modulation
  const [modMatrix, setModMatrix] = useState<number[][]>(() => defaultModMatrix()) // [destination][source]
  const updateModMatrix = useCallback((modMatrix: number[][]) => {
    setModMatrix(modMatrix)
    updateLocalStorage('modMatrix', modMatrix)
  }, [])

  // presets
  const {
    presetOptions,
    activeId: activePresetId,
    isPlaceholder,
    name: presetName,
    setName: setPresetName,
    dirty: presetDirty,
    epoch: presetEpoch,
    rehydrate: rehydratePatch,
    loadPreset,
    savePreset,
    saveAsNew,
    deletePreset,
  } = usePresetManager(TREE_PRESETS)
  const presetContextValue = useMemo(() => ({ epoch: presetEpoch }), [presetEpoch])

  // the hardware view
  const [shown3d, setShown3d] = useState(false)
  // cables see-through, so that the panel under them can be read (kept between visits)
  const [ghostCables, setGhostCables] = useState(false)
  useEffect(() => setGhostCables(window.localStorage.getItem('ghostCables') === '1'), [])
  const toggleGhostCables = useCallback(
    () =>
      setGhostCables((on) => {
        window.localStorage.setItem('ghostCables', on ? '0' : '1')
        return !on
      }),
    []
  )
  const leaving = useRef(0)
  const hardware = useHardware(initialized, playing, view === '3d', volume, hardwareReverb, rehydratePatch)
  const switchView = useCallback((to: View) => {
    // the address says which view; a sound it carried (?preset=, ?hw=) has been taken in by now, and would
    // override what is carried between the views if it stayed
    window.history.replaceState(null, '', window.location.pathname + (to === 'tree' ? '?view=tree' : ''))
    updateLocalParam(VIEW_KEY, to)
    setView(to)
    // the hardware stays up while it animates out
    clearTimeout(leaving.current)
    if (to === '3d') setShown3d(true)
    else leaving.current = window.setTimeout(() => setShown3d(false), LEAVE_MS)
  }, [])
  // F faces the panel, like the icon in the header
  const { faceOn } = hardware
  useEffect(() => {
    if (view !== '3d') return
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.code !== 'KeyF' || e.repeat || e.metaKey || e.ctrlKey || e.altKey) return
      // not while typing (e.g. preset name)
      const el = document.activeElement
      if (el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA')) return
      faceOn()
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [view, faceOn])
  const copyLink = useCallback(() => {
    if (view === '3d') navigator.clipboard?.writeText(hardware.link())
    else copyPresetUrl()
    setLinkCopied(true)
    setTimeout(() => setLinkCopied(false), 2000)
  }, [view, hardware])

  // re-apply page-level state when a preset is loaded (the live patch in
  // localStorage was already swapped; here we push it into state + audio without
  // tearing down the Tone.js graph). Child components rehydrate via useRehydrate.
  useEffect(() => {
    if (presetEpoch === 0) return
    setTranspose(initState('transpose', 0) as number)
    setScale(initState('scale', 7) as number)
    setPitch1(initState('pitch', 49, 'voice1') as number)
    setPitch2(initState('pitch', 72, 'voice2') as number)
    setPitch3(initState('pitch', 65, 'voice3') as number)
    setPitch4(initState('pitch', 56, 'voice4') as number)
    setVoice1Type(initState('type', 'fatsawtooth', 'voice1') as VoiceType)
    setVoice2Type(initState('type', 'fatsawtooth', 'voice2') as VoiceType)
    setVoice3Type(initState('type', 'pulse', 'voice3') as VoiceType)
    setVoice4Type(initState('type', 'fatsawtooth', 'voice4') as VoiceType)
    setModOff(initState('modOff', false) as boolean)
    setSyncLfos(initState('syncLfos', false) as boolean)
    setSolo2(initState('solo2', false) as boolean)
    setSolo3(initState('solo3', false) as boolean)
    setLfo1Freq(initState('freq', 0.39, 'lfo1') as number)
    setModMatrix(initState('modMatrix', seedModMatrix()) as number[][])

    const newAuxFreq = initState('freq', 0.1, 'auxLfo') as number
    setAuxLfoFreq(newAuxFreq)
    setAuxLfoFrequency?.current?.(newAuxFreq)
    const newAuxShape = initState('shape', true, 'auxLfo') as boolean
    setLocalAuxLfoShape(newAuxShape)
    setAuxLfoShape?.current?.(newAuxShape ? 1 : 0)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [presetEpoch])

  const modVal = useCallback(
    (destinationIndex: number) => {
      if (modOff) return 0

      const modSources = [lfo1, lfo2, lfo3, sequencerValue, auxLfo]
      return modSources.reduce(
        (acc, source, sourceIndex) => acc + (source - 0.5) * modMatrix[destinationIndex][sourceIndex],
        0
      )
    },
    [modMatrix, modOff, lfo1, lfo2, lfo3, auxLfo, sequencerValue]
  )

  // the tree is unfolded while it plays and is the view shown
  const open = playing && view === 'tree'
  const showLfo1Controls = useMemo(() => open && !solo2 && !solo3, [open, solo2, solo3])
  const showLfo2Controls = useMemo(() => open && !solo3, [open, solo3])

  const pitch1Level = useMemo(() => (1 - lfo3) * (1 - lfo2) * (1 - lfo1), [lfo1, lfo2, lfo3])
  const pitch2Level = useMemo(() => lfo3 * (1 - lfo2) * (1 - lfo1), [lfo1, lfo2, lfo3])
  const pitch3Level = useMemo(() => lfo2 * (1 - lfo1), [lfo1, lfo2])

  const [instaLinkSrc, setInstaLinkSrc] = useState<string>('/insta-pink.png')
  const [emailLinkSrc, setEmailLinkSrc] = useState<string>('/email-pink.png')

  if (!mounted) return null

  // the parts of the header that both views show
  const logo = <Image src="/logotype.png" alt="L-AMB Logo" width={289.36} height={40} />
  // one volume for both views
  const volumeKnob = (
    <div className={styles.globalKnob}>
      <LinearKnob min={0} max={1} value={volume} onChange={updateVolume} strokeColor={secondaryColor} label="Volume" />
    </div>
  )
  const playStopButton = (
    <Image
      className={styles.playStopButton}
      src={!playing ? '/play.svg' : '/stop.svg'}
      alt="Play/Stop Button"
      width={40}
      height={40}
      onClick={playStop}
    />
  )
  const linkButton = (
    <Image
      className={styles.linkIcon}
      src="/link.png"
      alt="Link Icon"
      width={21}
      height={21}
      title="Copy link to this sound"
      onClick={copyLink}
    />
  )
  const manbergLink = (
    <a className={styles.manbergLink} href="https://phasemachine.com">
      <Image src="/manberg.png" alt="Manberg Logo" width={141.84} height={40} style={{ marginTop: -4 }} />
    </a>
  )

  return (
    <PresetContext.Provider value={presetContextValue}>
      {shown3d && (
        <div
          className={cn(styles.hardware, { [styles.leaving]: view !== '3d' })}
          style={
            {
              '--primary-color': primaryColor,
              '--secondary-color': secondaryColor,
              '--gray': gray,
              '--leave-time': LEAVE_MS + 'ms',
            } as CSS
          }>
          <div className={styles.hardwareModel}>
            <ModelViewer
              handle={hardware.attach}
              onControl={hardware.onControl}
              onCables={hardware.onCables}
              ghostCables={ghostCables}
            />
          </div>
          {/* the page's own header, at the page's scale */}
          <div
            className={styles.hardwareBar}
            style={{ transform: `scale(${screenSizeRatio})`, width: `${100 / screenSizeRatio}%` }}>
            <div className={styles.header}>
              <div className={styles.headerLeft}>
                {logo}
                {playStopButton}
                <div className={cn(styles.globalControls, { [styles.active]: playing })}>
                  {volumeKnob}
                  <div className={styles.globalKnob}>
                    <LinearKnob
                      min={0}
                      max={1}
                      value={hardwareReverb}
                      onChange={updateHardwareReverb}
                      strokeColor={secondaryColor}
                      label="Reverb"
                    />
                  </div>
                  <StoredPresets store={hardware.presets} />
                </div>
              </div>
              <div className={styles.headerRight}>
                <div className={cn(styles.copySnackbar, { [styles.active]: linkCopied })}>
                  link copied to clipboard!
                </div>
                <button className={styles.viewToggle} title="Face the panel (F)" onClick={faceOn}>
                  <svg
                    width={24}
                    height={21}
                    viewBox="0 0 24 21"
                    fill="none"
                    stroke="var(--secondary-color)"
                    strokeWidth={2.2}
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    aria-hidden="true">
                    {/* the panel, framed: four corners around it */}
                    <path d="M1.5 6V1.5H6M18 1.5h4.5V6M22.5 15v4.5H18M6 19.5H1.5V15" />
                    <rect x="6.5" y="6.5" width="11" height="8" rx="1" />
                  </svg>
                </button>
                <button
                  className={cn(styles.viewToggle, { [styles.dim]: ghostCables })}
                  title={ghostCables ? 'Show the cables solid' : 'Make the cables see-through'}
                  onClick={toggleGhostCables}>
                  <svg
                    width={24}
                    height={21}
                    viewBox="0 0 24 21"
                    fill="none"
                    stroke="var(--secondary-color)"
                    strokeWidth={2.2}
                    strokeLinecap="round"
                    aria-hidden="true">
                    {/* a patch cable: a lead sagging between two jacks */}
                    <circle cx="4.2" cy="4.2" r="3" />
                    <circle cx="19.8" cy="16.8" r="3" />
                    <path d="M4.2 7.2C4.2 21 12 18.5 12 10.5S19.8 0 19.8 13.8" />
                  </svg>
                </button>
                <button className={styles.viewToggle} title="Tree view" onClick={() => switchView('tree')}>
                  <ViewIcon view="tree" />
                </button>
                {linkButton}
                {manbergLink}
              </div>
            </div>
          </div>
        </div>
      )}
      <div
        className={cn(styles.page, { [styles.loaded]: mounted })}
        style={
          {
            '--primary-color': primaryColor,
            '--secondary-color': secondaryColor,
            '--gray': gray,
            '--screen-width': screenWidth + 'px',
            '--screen-height': screenHeight + 'px',
            transform: `scale(${screenSizeRatio})`,
          } as CSS
        }>
        {/* background */}
        <Image
          className={styles.backgroundImage}
          src="/bg.jpg"
          alt="Background"
          width={BG_WIDTH}
          height={BG_HEIGHT}
          draggable="false"
        />

        {/* the tree view: folded shut and faded out while the hardware is shown */}
        <div className={cn(styles.treeLayer, { [styles.away]: view === '3d' })} inert={view === '3d'}>
          {/* info text */}
          <Image
            className={cn(styles.infoText, { [styles.active]: showInfo })}
            src="/info-text.webp"
            alt="Hi! This is a web version of a hardware synthesizer I'm developing. It will be available soon! Feel free to hit me up @manberg_llc on Instagram or manberg@manberg.zone. Each one of these arcs represents a crossfader. It fades between a synthesizer voice on the right side, and the next crossfader down the tree on the left side. The position of the crossfade is determined by a low frequency oscillator, where you can select the frequency, shape, and duty cycle (symmetry). So, the bottom crossfader will only be heard when both other crossfaders are playing their left sides. The right section is all about modulation. We have a sequencer and an LFO, but you can also use the core LFO's as mod sources. The modulation routing happens in the mod matrix. There are four synthesizer voices. You can tune them to specific keys and scales."
            width={1727}
            height={958}
          />
          <a href="https://www.instagram.com/manberg_llc/" target="_blank" rel="noopener noreferrer">
            <Image
              className={cn(styles.instaLink, { [styles.active]: showInfo })}
              src={instaLinkSrc}
              alt="Instagram: @manberg_llc"
              width={208.5}
              height={39.5}
              onMouseEnter={() => setInstaLinkSrc('/insta-blue.png')}
              onMouseLeave={() => setInstaLinkSrc('/insta-pink.png')}
            />
          </a>
          <a href="mailto:manberg@manberg.zone" target="_blank" rel="noopener noreferrer">
            <Image
              className={cn(styles.emailLink, { [styles.active]: showInfo })}
              src={emailLinkSrc}
              alt="Email: manberg@manberg.zone"
              width={307}
              height={43.5}
              onMouseEnter={() => setEmailLinkSrc('/email-blue.png')}
              onMouseLeave={() => setEmailLinkSrc('/email-pink.png')}
            />
          </a>

          {/* container graphic */}
          <TiltContainer maxTilt={1} perspective={700}>
            <ContainerGraphic playing={open} gradientRef={bgGraphicRef} />
          </TiltContainer>

          {/* info overlay */}
          <div className={styles.infoLayer}>
            {/* header */}
            <div className={styles.header}>
              <div className={styles.headerLeft}>
                {logo}
                {playStopButton}
                <div className={cn(styles.globalControls, { [styles.active]: open })}>
                  {volumeKnob}
                  <Presets
                    presetOptions={presetOptions}
                    activeId={activePresetId}
                    name={presetName}
                    setName={setPresetName}
                    dirty={presetDirty}
                    isPlaceholder={isPlaceholder}
                    loadPreset={loadPreset}
                    savePreset={savePreset}
                    saveAsNew={saveAsNew}
                    deletePreset={deletePreset}
                  />
                </div>
              </div>
              <div className={styles.headerRight}>
                <div className={cn(styles.copySnackbar, { [styles.active]: linkCopied })}>
                  link copied to clipboard!
                </div>
                <button className={styles.viewToggle} title="3D view" onClick={() => switchView('3d')}>
                  <ViewIcon view="3d" />
                </button>
                {linkButton}
                <Image
                  className={styles.infoIcon}
                  src="/info.png"
                  alt="Info Icon"
                  width={24}
                  height={24}
                  title="What's this?"
                  onClick={() => {
                    if (!showInfo && playing) playStop()
                    setShowInfo((showInfo) => !showInfo)
                  }}
                />
                {manbergLink}
              </div>
            </div>

            <TiltContainer maxTilt={0.5} perspective={900}>
              <div className={cn(styles.infoBody, { [styles.active]: open })}>
                {/* main LFO controls */}
                <div className={styles.lfoControls}>
                  <div className={cn(styles.lfoControlContainer, { [styles.active]: showLfo1Controls })}>
                    <div className={styles.lfoControlHeader}>
                      <p>LFO1</p>
                      <div>
                        <Checkbox
                          checked={syncLfos}
                          onChange={(syncLfos) => {
                            setSyncLfos(syncLfos)
                            updateLocalStorage('syncLfos', syncLfos)
                          }}
                          label="SYNC"
                        />
                      </div>
                    </div>
                    <div className={styles.lfoControl}>
                      <LFOScope value={lfo1} />
                      <LFOControls
                        init={lfo1Default}
                        setFrequency={setLfo1Frequency}
                        setDutyCycle={setLfo1Duty}
                        setShape={setLfo1Shape}
                        lfo1Freq={lfo1Freq}
                        setLfo1Freq={setLfo1Freq}
                        freqMod={modVal(0)}
                        dutyMod={modVal(1)}
                        index={1}
                      />
                    </div>
                  </div>
                  <div
                    className={cn(styles.lfoControlContainer, { [styles.active]: showLfo2Controls })}
                    style={{ marginRight: 100 }}>
                    <div className={styles.lfoControlHeader}>
                      <p>LFO2</p>
                      <div>
                        <Checkbox
                          checked={solo2}
                          onChange={(solo2) => {
                            setSolo2(solo2)
                            updateLocalStorage('solo2', solo2)
                          }}
                          label="SOLO"
                        />
                      </div>
                    </div>
                    <div className={styles.lfoControl}>
                      <LFOScope value={lfo2} />
                      <LFOControls
                        init={lfo2Default}
                        setFrequency={setLfo2Frequency}
                        setDutyCycle={setLfo2Duty}
                        setShape={setLfo2Shape}
                        freqMod={modVal(2)}
                        dutyMod={modVal(3)}
                        syncLfos={syncLfos}
                        lfo1Freq={lfo1Freq}
                        lfo1Phase={lfo1Phase}
                        setPhase={setLfo2Phase}
                        index={2}
                      />
                    </div>
                  </div>
                  <div
                    className={cn(styles.lfoControlContainer, { [styles.active]: open })}
                    style={{ marginRight: 197 }}>
                    <div className={styles.lfoControlHeader}>
                      <p>LFO3</p>
                      <div>
                        <Checkbox
                          checked={solo3}
                          onChange={(solo3) => {
                            setSolo3(solo3)
                            updateLocalStorage('solo3', solo3)
                          }}
                          label="SOLO"
                        />
                      </div>
                    </div>
                    <div className={styles.lfoControl}>
                      <LFOScope value={lfo3} />
                      <LFOControls
                        init={lfo3Default}
                        setFrequency={setLfo3Frequency}
                        setDutyCycle={setLfo3Duty}
                        setShape={setLfo3Shape}
                        freqMod={modVal(4)}
                        dutyMod={modVal(5)}
                        lfo1Freq={lfo1Freq}
                        syncLfos={syncLfos}
                        lfo1Phase={lfo1Phase}
                        setPhase={setLfo3Phase}
                        index={3}
                      />
                    </div>
                  </div>
                </div>

                {/* voice controls */}
                <div className={cn(styles.voiceAux, { [styles.active]: open })}>
                  <div className={styles.voiceAuxControl} style={{ marginRight: 270 }}>
                    <p suppressHydrationWarning>{pitch1NoteName}</p>
                  </div>
                  <div className={styles.voiceAuxControl}>
                    <p suppressHydrationWarning>{pitch2NoteName}</p>
                  </div>
                  <div className={styles.voiceAuxControl}>
                    <p suppressHydrationWarning>{pitch3NoteName}</p>
                  </div>
                  <div className={styles.voiceAuxControl}>
                    <p suppressHydrationWarning>{pitch4NoteName}</p>

                    {/* voice global controls */}
                    <div className={styles.voiceGlobalControls}>
                      <div className={styles.voiceGlobalControl}>
                        <LinearKnob
                          min={0}
                          max={11}
                          step={1}
                          value={transpose}
                          onChange={(transpose) => {
                            setTranspose(transpose)
                            updateLocalStorage('transpose', transpose)
                          }}
                          strokeColor={secondaryColor}
                        />
                        <p>
                          root:
                          <br />
                          {noteNames[transpose]}
                        </p>
                      </div>
                      <div className={styles.voiceGlobalControl}>
                        <LinearKnob
                          min={0}
                          max={scaleOptions.length - 1}
                          step={1}
                          value={scale}
                          onChange={(scale) => {
                            setScale(scale)
                            updateLocalStorage('scale', scale)
                          }}
                          strokeColor={secondaryColor}
                        />
                        <p>
                          scale:
                          <br />
                          {scaleOptions[scale]}
                        </p>
                      </div>
                      <svg className={styles.voiceGlobalControlDivider} width="60" height="40">
                        <line x1="0" y1="20" x2="60" y2="20" stroke={secondaryColor} strokeWidth="2" />
                        <line x1="59" y1="0" x2="59" y2="40" stroke={secondaryColor} strokeWidth="2" />
                      </svg>
                    </div>
                  </div>
                </div>

                {/* modulation */}
                <div
                  className={cn(styles.modulationContainer, {
                    [styles.active]: open,
                    [styles.bypassed]: modOff,
                  })}>
                  <Sequencer
                    setSequencerValue={setSequencerValue}
                    initialized={initialized}
                    lfo1Phase={lfo1Phase}
                    playing={open}
                    lfo1Freq={lfo1Freq}
                  />

                  <div className={styles.horizontalDivider} style={{ marginTop: -18 }}></div>

                  <div className={styles.auxLfoContainer}>
                    <p>LFO4</p>

                    <div className={styles.auxLfoControl}>
                      <LinearKnob
                        min={0.1}
                        max={10}
                        value={auxLfoFreq}
                        onChange={updateAuxLfoFreq}
                        strokeColor={secondaryColor}
                        taper="log"
                      />
                      <p className={styles.auxLfoFreq}>{auxLfoFreq.toFixed(2)} Hz</p>
                    </div>

                    <div className={styles.auxLfoIndicator} style={{ opacity: auxLfo * 0.7 + 0.3 }}></div>
                  </div>

                  <div className={styles.shapeControl}>
                    <svg width={14} height={14} viewBox="0 0 14 14">
                      <rect
                        x={0}
                        y={0}
                        width={14}
                        height={14}
                        stroke={auxLfoShape ? gray : secondaryColor}
                        strokeWidth={4}
                        fill="none"
                      />
                    </svg>
                    <ReactSwitch
                      onChange={updateAuxLfoShape}
                      checked={auxLfoShape}
                      uncheckedIcon={false}
                      checkedIcon={false}
                      width={48}
                      height={24}
                    />
                    <svg width={14} height={14} viewBox="0 0 14 14">
                      <polygon
                        points="7,1 13,13 1,13"
                        stroke={auxLfoShape ? secondaryColor : gray}
                        strokeWidth={2}
                        fill="none"
                      />
                    </svg>
                  </div>

                  <div className={styles.horizontalDivider} style={{ marginLeft: 190, marginTop: 30, width: 70 }}></div>

                  <div className={styles.modOff}>
                    <p>MOD OFF</p>
                    <svg
                      className={styles.modOffToggle}
                      width="13"
                      height="13"
                      viewBox="0 0 13 13"
                      onClick={() => {
                        setModOff((modOff) => {
                          updateLocalStorage('modOff', !modOff)
                          return !modOff
                        })
                      }}>
                      <line x1="0" y1="0" x2="13" y2="13" stroke={modOff ? secondaryColor : gray} strokeWidth="2" />
                      <line x1="13" y1="0" x2="0" y2="13" stroke={modOff ? secondaryColor : gray} strokeWidth="2" />
                    </svg>
                  </div>

                  {/* mod matrix */}
                  <ModMatrix playing={open} modMatrix={modMatrix} setModMatrix={updateModMatrix} />
                  <p className={styles.modMatrixLabel}>MOD MATRIX</p>
                </div>

                {/* effects */}
                <Effects
                  delay={delay}
                  filter={filter}
                  distortion={distortion}
                  reverb={reverb}
                  distMod={modVal(10)}
                  lpfMod={modVal(11)}
                  dlyTimeMod={modVal(12)}
                  playing={open}
                />
              </div>
            </TiltContainer>
          </div>

          {/* main binary tree graph */}
          <TiltContainer maxTilt={1} perspective={900}>
            <BinaryTree lfo1={lfo1} lfo2={lfo2} lfo3={lfo3} allOn={!open} solo2={solo2} solo3={solo3} />

            {/* voices */}
            <div className={cn(styles.voices, { [styles.active]: open })}>
              <div className={styles.voiceContainer} style={{ marginRight: 268 }}>
                <VoiceTypeSelector voiceType={voice1Type} setVoiceType={setVoice1Type} voiceRef={voice1Ref} index={1} />
                <Voice
                  pitch={pitch1}
                  setPitch={setPitch1}
                  scale={scaleOptions[scale] as ScaleName}
                  modVal={modVal(6)}
                  level={pitch1Level}
                  index={0}
                />
              </div>
              <div className={styles.voiceContainer}>
                <VoiceTypeSelector voiceType={voice2Type} setVoiceType={setVoice2Type} voiceRef={voice2Ref} index={2} />
                <Voice
                  pitch={pitch2}
                  setPitch={setPitch2}
                  scale={scaleOptions[scale] as ScaleName}
                  modVal={modVal(7)}
                  level={pitch2Level}
                  index={1}
                />
              </div>
              <div className={styles.voiceContainer}>
                <VoiceTypeSelector
                  voiceType={voice3Type}
                  setVoiceType={setVoice3Type}
                  voiceRef={voice3Ref}
                  pulseInit={0.818}
                  index={3}
                />
                <Voice
                  pitch={pitch3}
                  setPitch={setPitch3}
                  scale={scaleOptions[scale] as ScaleName}
                  modVal={modVal(8)}
                  level={pitch3Level}
                  index={2}
                />
              </div>
              <div className={styles.voiceContainer}>
                <VoiceTypeSelector
                  voiceType={voice4Type}
                  setVoiceType={setVoice4Type}
                  voiceRef={voice4Ref}
                  fatInit={60}
                  index={4}
                />
                <Voice
                  pitch={pitch4}
                  setPitch={setPitch4}
                  scale={scaleOptions[scale] as ScaleName}
                  modVal={modVal(9)}
                  level={lfo1}
                  index={3}
                />
              </div>
            </div>
          </TiltContainer>
        </div>
      </div>
    </PresetContext.Provider>
  )
}

const NUM_MOD_SOURCES = 5
const NUM_MOD_DESTINATIONS = 13

// the factory mod-matrix routing used when no value is stored
function seedModMatrix(): number[][] {
  const modMatrix = Array.from({ length: NUM_MOD_DESTINATIONS }, () => Array(NUM_MOD_SOURCES).fill(0))
  modMatrix[6][3] = 0.64
  modMatrix[7][3] = 0.57
  modMatrix[8][3] = 0.58
  modMatrix[9][3] = 1
  modMatrix[11][4] = 0.39
  return modMatrix
}

function defaultModMatrix(): number[][] {
  return initState('modMatrix', seedModMatrix()) as number[][]
}
