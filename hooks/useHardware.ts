'use client'

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createHardwareEngine, HardwareEngine } from '@/synth/engine'
import { Cable, CONTROLS, DEFAULT_CONTROLS, HardwarePatch, MOMENTARY, NORMALS, withoutNormalled } from '@/synth/panel'
import { scaleKnob } from '@/synth/scales'
import { HARDWARE_PRESETS, defaultPatch } from '@/synth/patches'
import { carryToHardware, carryToTree } from '@/synth/translate'
import {
  deepEqual,
  getLivePatch,
  getParamFromQueryString,
  getStoredPresets,
  initStateParam,
  PresetStore,
  setLivePatch,
  setStoredPresets,
  updateLocalParam,
  WRITE_DELAY_MS,
} from '@/util/presets'
import { constrain } from '@/util/math'
import type { ModelViewerHandle } from '@/components/ModelViewer'

// The hardware view's state: its patch (knob positions and cables), kept in localStorage beside the tree view's,
// and its sound engine. Entering the view carries across what was changed in the tree view meanwhile, leaving it
// carries the other way (synth/translate.ts).
//
// Only the visitor's changes count. The tree also rewrites its own patch a little after it is handed one (its fit
// of what the hardware says), so its patch is compared with one taken once the tree view has been shown and has
// settled; until then there is nothing to carry, and the hardware's patch is shown exactly as it was left.

const PATCH_KEY = 'hardware'
// The view's reverb knob, 0..1: the hardware has none, so it is the page's, like the volume, and not part of a patch
const REVERB_KEY = 'hardwareReverb'
const REVERB_PARAM = 'verb' // in a link to a sound: how much reverb it had (absent = none)
const SYNC_KEY = 'viewSync' // both patches as they were when last brought together
const PRESETS_KEY = 'hardwarePresets'
const FORMAT_KEY = 'hardwareFormat' // what the stored knob positions mean: absent = 1
// 1: the SCALE knob had 8 sections (free and the seven modes). 2: it has 12. 3: the sequence is normalled to the
// voices' FREQ CV jacks. 4: the two bottom-right MULT jacks are the FX send and return. 5: those two take no cables
const FORMAT = 5
/** `settled`: `tree` was taken with the tree view shown and settled, so a difference from it is the visitor's */
type Sync = { tree: Record<string, unknown>; hardware: HardwarePatch; settled?: boolean }
// how long the tree view is given to finish writing its fit of a patch it was handed
const SETTLE_MS = WRITE_DELAY_MS + 300

const read = <T>(key: string): T | null => {
  try {
    return JSON.parse(window.localStorage.getItem(key) ?? 'null')
  } catch {
    return null
  }
}
const write = (key: string, value: unknown) => window.localStorage.setItem(key, JSON.stringify(value))

/** moves a patch from when the SCALE knob had 8 sections to the middle of the section its scale has now */
function fromFormat1(patch?: HardwarePatch | null) {
  const controls = patch?.controls
  if (controls && typeof controls.scale === 'number')
    controls.scale = scaleKnob(Math.min(7, Math.floor(controls.scale * 8)))
}
/**
 * Keeps a patch from before the sequence was normalled to the voices' FREQ CV jacks sounding as it did: an amount
 * knob with nothing plugged in below it did nothing, so it goes to its centre, and the cables that brought the
 * sequence there are not needed
 */
function fromFormat2(patch?: HardwarePatch | null) {
  if (!patch?.controls || !Array.isArray(patch.cables)) return
  const plugged = new Set(patch.cables.flat())
  for (const jack in NORMALS) if (!plugged.has(jack)) patch.controls[`${jack}_amt`] = 0.5
  patch.cables = withoutNormalled(patch.cables)
}
/**
 * A patch from when there were four MULT jacks: two of them are now the FX send and return. Cables in those two move
 * to the MULT jacks that are left while one is free; the rest come out
 */
function fromFormat3(patch?: HardwarePatch | null) {
  if (!patch || !Array.isArray(patch.cables)) return
  const gone = (jack: string) => jack === 'mult_3' || jack === 'mult_4'
  const plugged = new Set(patch.cables.flat())
  const free = ['mult_1', 'mult_2'].filter((jack) => !plugged.has(jack))
  patch.cables = patch.cables.flatMap((cable): Cable[] => {
    if (!cable.some(gone)) return [cable]
    const moved = cable.map((jack) => (gone(jack) ? free.shift() : jack))
    return moved.every((jack) => jack) ? [moved as Cable] : []
  })
}
/** the FX send and return took cables for a day: they come out */
function fromFormat4(patch?: HardwarePatch | null) {
  if (!patch || !Array.isArray(patch.cables)) return
  patch.cables = patch.cables.filter((cable) => !cable.some((jack) => jack === 'fx_send' || jack === 'fx_return'))
}
/** brings a patch in format `from` up to this one */
function fromFormat(from: number, patch?: HardwarePatch | null) {
  if (from < 2) fromFormat1(patch)
  if (from < 3) fromFormat2(patch)
  if (from < 4) fromFormat3(patch)
  if (from < 5) fromFormat4(patch)
}
/** brings what a visitor's browser holds from an earlier format up to this one */
function updateStored() {
  const format = read<number>(FORMAT_KEY) ?? 1
  if (format === FORMAT) return
  const patch = read<HardwarePatch>(PATCH_KEY)
  const sync = read<Sync>(SYNC_KEY)
  const presets = getStoredPresets<HardwarePatch>(PRESETS_KEY)
  for (const old of [patch, sync?.hardware, ...presets.map((preset) => preset?.patch)]) fromFormat(format, old)
  if (patch) write(PATCH_KEY, patch)
  if (sync) write(SYNC_KEY, sync)
  if (presets.length) setStoredPresets(PRESETS_KEY, presets) // an absent library stays absent: it is yet to be seeded
  write(FORMAT_KEY, FORMAT)
}
// once, as the page loads: before anything reads what is stored
if (typeof window !== 'undefined' && window.localStorage) updateStored()

// a patch in a link: the controls in panel order, to three places, and the cables
const LINKED = CONTROLS.map(([id]) => id).filter((id) => !MOMENTARY.has(id))
export const encodePatch = ({ controls, cables }: HardwarePatch) =>
  btoa(JSON.stringify({ v: FORMAT, c: LINKED.map((id) => Math.round(controls[id] * 1000) / 1000), k: cables }))
function decodePatch(encoded: string | null): HardwarePatch | null {
  if (!encoded) return null
  try {
    const { v, c, k } = JSON.parse(atob(encoded))
    if (!Number.isInteger(v) || v < 1 || v > FORMAT || !Array.isArray(c) || !Array.isArray(k)) return null
    const controls = { ...DEFAULT_CONTROLS }
    LINKED.forEach((id, i) => typeof c[i] === 'number' && (controls[id] = constrain(c[i], 0, 1)))
    const patch = {
      controls,
      cables: k.filter((pair) => Array.isArray(pair) && pair.length === 2).map(([a, b]) => [`${a}`, `${b}`] as Cable),
    }
    fromFormat(v, patch)
    return patch
  } catch {
    return null
  }
}

/**
 * `active`: the hardware view is the one shown and heard. `volume`: the page's volume knob. `rehydrateTree`: makes
 * the tree view read its patch again (after this has rewritten it).
 */
export default function useHardware(
  initialized: boolean,
  playing: boolean,
  active: boolean,
  volume: number,
  rehydrateTree: () => void
) {
  const viewer = useRef<ModelViewerHandle | null>(null)
  /** the viewer's handle, as it comes and goes with the view: it is given the patch when it arrives */
  const attach = useCallback((handle: ModelViewerHandle | null) => {
    viewer.current = handle
    if (handle && patch.current) handle.setPatch(patch.current)
  }, [])
  const engine = useRef<HardwareEngine | null>(null)
  const patch = useRef<HardwarePatch | null>(null)
  const shown = useRef(active)
  shown.current = active
  const loudness = useRef(volume)
  loudness.current = volume
  const [reverb, setReverbAmount] = useState<number>(() => {
    if (getParamFromQueryString('hw') === null) return initStateParam(REVERB_KEY, 0, 'number') as number
    const linked = Number(getParamFromQueryString(REVERB_PARAM))
    const amount = linked >= 0 && linked <= 1 ? linked : 0
    updateLocalParam(REVERB_KEY, amount)
    return amount
  })
  const setReverb = useCallback((amount: number) => {
    setReverbAmount(amount)
    updateLocalParam(REVERB_KEY, amount)
  }, [])
  const reverbNow = useRef(reverb)
  reverbNow.current = reverb

  // told when the patch has changed (the preset library, to say whether it is still the saved one)
  const listeners = useRef(new Set<() => void>())
  const changed = useCallback(() => listeners.current.forEach((cb) => cb()), [])
  const saveSoon = useRef(0)
  const save = useCallback(() => {
    clearTimeout(saveSoon.current)
    saveSoon.current = window.setTimeout(() => {
      write(PATCH_KEY, patch.current)
      changed()
    }, 150)
  }, [changed])

  /** makes `next` the patch: stored, shown and heard */
  const apply = useCallback(
    (next: HardwarePatch) => {
      clearTimeout(saveSoon.current)
      patch.current = next
      write(PATCH_KEY, next)
      viewer.current?.setPatch(next)
      engine.current?.setPatch(next)
      changed()
    },
    [changed]
  )

  // entering and leaving the view
  useEffect(() => {
    if (!active) {
      // the tree view is shown (the page opened on it, or the hardware was left): once it has settled, its patch
      // is the one to compare with when the hardware is next shown
      if (read<Sync>(SYNC_KEY)?.settled) return
      const settling = window.setTimeout(() => {
        const sync = read<Sync>(SYNC_KEY)
        if (sync) write(SYNC_KEY, { ...sync, tree: getLivePatch(), settled: true })
      }, SETTLE_MS)
      return () => clearTimeout(settling)
    }
    /** puts what has changed on the hardware since `before` into the tree's patch, and returns that patch */
    const carry = (hardware: HardwarePatch, before: HardwarePatch | null) => {
      const tree = getLivePatch()
      const next = carryToTree(hardware, before, tree)
      if (deepEqual(next, tree)) return tree
      setLivePatch(next)
      rehydrateTree()
      return next
    }
    let tree = getLivePatch()
    const linked = decodePatch(getParamFromQueryString('hw'))
    const stored = patch.current ?? read<HardwarePatch>(PATCH_KEY)
    const sync = read<Sync>(SYNC_KEY)
    // a first visit opens on the view's own default sound, not on the tree's
    const hardware =
      linked ?? (stored ? (sync?.settled ? carryToHardware(tree, sync.tree, stored) : stored) : defaultPatch())
    // what was changed here on a visit that ended with the page being closed, not with a switch to the tree
    if (!linked && stored && sync) tree = carry(stored, sync.hardware)
    apply(hardware)
    write(SYNC_KEY, { tree, hardware })

    return () => {
      clearTimeout(saveSoon.current)
      const hardware = patch.current! // a preset may have replaced the one this visit began with
      const tree = carry(hardware, read<Sync>(SYNC_KEY)?.hardware ?? null)
      write(PATCH_KEY, hardware)
      write(SYNC_KEY, { tree, hardware })
    }
  }, [active, rehydrateTree, apply])

  // the engine: made once audio may start, and kept
  useEffect(() => {
    if (!initialized) return
    let gone = false
    createHardwareEngine()
      .then((made) => {
        if (gone) return made.dispose()
        engine.current = made
        made.onLeds((levels) => viewer.current?.setLeds(levels))
        if (patch.current) made.setPatch(patch.current)
        made.setVolume(loudness.current)
        made.setReverb(reverbNow.current)
        made.run(shown.current)
      })
      .catch((err) => console.error('L-AMB hardware engine failed to start', err?.name, err?.message, err?.stack))
    return () => {
      gone = true
      engine.current?.dispose()
      engine.current = null
    }
  }, [initialized])
  useEffect(() => {
    engine.current?.run(active)
  }, [active])
  useEffect(() => {
    engine.current?.setVolume(volume)
  }, [volume])
  useEffect(() => {
    engine.current?.setReverb(reverb)
  }, [reverb])
  useEffect(() => {
    if (!playing) viewer.current?.setLeds(null) // stopped: the LEDs go dark
  }, [playing])

  const onControl = useCallback(
    (id: string, value: number) => {
      if (id === 'shift') {
        if (value) engine.current?.step()
        return
      }
      engine.current?.setControl(id, value)
      if (MOMENTARY.has(id) || !patch.current) return
      patch.current.controls[id] = value
      save()
    },
    [save]
  )
  const onCables = useCallback(
    (cables: Cable[]) => {
      if (!patch.current) return
      patch.current.cables = cables
      engine.current?.setCables(cables)
      save()
    },
    [save]
  )
  /** a link that opens the hardware view on this patch, with the page's reverb as it is */
  const link = useCallback(
    () =>
      `${window.location.origin}${window.location.pathname}?view=3d${patch.current ? `&hw=${encodeURIComponent(encodePatch(patch.current))}` : ''}${reverbNow.current > 0 ? `&${REVERB_PARAM}=${Math.round(reverbNow.current * 1000) / 1000}` : ''}`,
    []
  )

  /** the view's preset library, for usePresetManager */
  const presets = useMemo<PresetStore<HardwarePatch>>(
    () => ({
      presetsKey: PRESETS_KEY,
      activeKey: 'hardwareActivePreset',
      defaults: HARDWARE_PRESETS,
      linked: () => getParamFromQueryString('hw') !== null,
      getPatch: () => patch.current,
      // a preset starts its sequence from the first step
      setPatch: (next) => {
        apply(next)
        engine.current?.restart()
      },
      onChange: (cb) => {
        listeners.current.add(cb)
        return () => void listeners.current.delete(cb)
      },
    }),
    [apply]
  )

  const faceOn = useCallback(() => viewer.current?.faceOn(), [])

  return { attach, onControl, onCables, faceOn, link, presets, reverb, setReverb }
}
