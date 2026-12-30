'use client'

import { useCallback, useEffect, useMemo, useRef } from 'react'
import { createHardwareEngine, HardwareEngine } from '@/synth/engine'
import { Cable, CONTROLS, DEFAULT_CONTROLS, HardwarePatch, MOMENTARY } from '@/synth/panel'
import { HARDWARE_PRESETS, defaultPatch } from '@/synth/patches'
import { carryToHardware, carryToTree } from '@/synth/translate'
import { deepEqual, getLivePatch, getParamFromQueryString, PresetStore, setLivePatch } from '@/util/presets'
import { constrain } from '@/util/math'
import type { ModelViewerHandle } from '@/components/ModelViewer'

// The hardware view's state: its patch (knob positions and cables), kept in localStorage beside the tree view's,
// and its sound engine. Entering the view carries across what changed in the tree view meanwhile, leaving it
// carries the other way (synth/translate.ts).

const PATCH_KEY = 'hardware'
const SYNC_KEY = 'viewSync' // both patches as they were when last brought together
type Sync = { tree: Record<string, unknown>; hardware: HardwarePatch }

const read = <T>(key: string): T | null => {
  try {
    return JSON.parse(window.localStorage.getItem(key) ?? 'null')
  } catch {
    return null
  }
}
const write = (key: string, value: unknown) => window.localStorage.setItem(key, JSON.stringify(value))

// a patch in a link: the controls in panel order, to three places, and the cables
const LINKED = CONTROLS.map(([id]) => id).filter((id) => !MOMENTARY.has(id))
export const encodePatch = ({ controls, cables }: HardwarePatch) =>
  btoa(JSON.stringify({ v: 1, c: LINKED.map((id) => Math.round(controls[id] * 1000) / 1000), k: cables }))
function decodePatch(encoded: string | null): HardwarePatch | null {
  if (!encoded) return null
  try {
    const { v, c, k } = JSON.parse(atob(encoded))
    if (v !== 1 || !Array.isArray(c) || !Array.isArray(k)) return null
    const controls = { ...DEFAULT_CONTROLS }
    LINKED.forEach((id, i) => typeof c[i] === 'number' && (controls[id] = constrain(c[i], 0, 1)))
    return {
      controls,
      cables: k.filter((pair) => Array.isArray(pair) && pair.length === 2).map(([a, b]) => [`${a}`, `${b}`]),
    }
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
    if (!active) return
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
    const hardware = linked ?? (stored ? carryToHardware(tree, sync?.tree ?? null, stored) : defaultPatch())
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
  /** a link that opens the hardware view on this patch */
  const link = useCallback(
    () =>
      `${window.location.origin}${window.location.pathname}?view=3d${patch.current ? `&hw=${encodeURIComponent(encodePatch(patch.current))}` : ''}`,
    []
  )

  /** the view's preset library, for usePresetManager */
  const presets = useMemo<PresetStore<HardwarePatch>>(
    () => ({
      presetsKey: 'hardwarePresets',
      activeKey: 'hardwareActivePreset',
      defaults: HARDWARE_PRESETS,
      linked: () => getParamFromQueryString('hw') !== null,
      getPatch: () => patch.current,
      setPatch: apply,
      onChange: (cb) => {
        listeners.current.add(cb)
        return () => void listeners.current.delete(cb)
      },
    }),
    [apply]
  )

  const faceOn = useCallback(() => viewer.current?.faceOn(), [])

  return { attach, onControl, onCables, faceOn, link, presets }
}
