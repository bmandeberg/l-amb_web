'use client'

import { useState, useCallback, useEffect, useMemo } from 'react'
import {
  Preset,
  PresetStore,
  getLivePatch,
  setLivePatch,
  getStoredPresets,
  setStoredPresets,
  seedDefaultPresetsIfUnset,
  getActivePresetId,
  setActivePresetId,
  getParamFromQueryString,
  deepEqual,
  onPatchChange,
} from '@/util/presets'
import { defaultPresets } from '@/util/defaultPresets'

/** the tree view's library */
export const TREE_PRESETS: PresetStore<Record<string, unknown>> = {
  presetsKey: 'presets',
  activeKey: 'activePreset',
  defaults: defaultPresets,
  linked: () => getParamFromQueryString('preset') !== null,
  getPatch: getLivePatch,
  setPatch: setLivePatch,
  onChange: onPatchChange,
}

const NEW_PRESET_NAME = 'New Preset'

function newId(): string {
  if (typeof crypto !== 'undefined' && crypto.randomUUID) return crypto.randomUUID()
  return `${Date.now()}-${Math.random().toString(36).slice(2)}`
}

/** `store` must stay the same object from render to render */
export default function usePresetManager<P>(store: PresetStore<P>) {
  const { presetsKey, activeKey } = store
  const [presets, setPresets] = useState<Preset<P>[]>(() => seedDefaultPresetsIfUnset(store))
  const [activeId, setActiveId] = useState<string | null>(() => getActivePresetId(activeKey))
  const [name, setName] = useState<string>('')
  const [epoch, setEpoch] = useState(0)
  // bumps whenever the live patch changes, so `dirty` recomputes
  const [patchVersion, setPatchVersion] = useState(0)

  // persist the presets list
  useEffect(() => {
    setStoredPresets(presetsKey, presets)
  }, [presets, presetsKey])

  // recompute dirty when the live patch changes. Defer to a microtask: initState
  // writes default values during component render (in useState initializers), and
  // bumping state synchronously there would update this component mid-render.
  useEffect(() => {
    let scheduled = false
    return store.onChange(() => {
      if (scheduled) return
      scheduled = true
      queueMicrotask(() => {
        scheduled = false
        setPatchVersion((v) => v + 1)
      })
    })
  }, [store])

  const activePreset = useMemo(() => presets.find((p) => p.id === activeId) ?? null, [presets, activeId])

  // reflect the active preset's name in the editable field
  useEffect(() => {
    setName(activePreset ? activePreset.name : NEW_PRESET_NAME)
  }, [activePreset])

  const dirty = useMemo(() => {
    void patchVersion // dependency: recompute when the live patch changes
    if (!activePreset) return true // unsaved placeholder
    // a renamed (but otherwise unchanged) preset is still unsaved
    return name.trim() !== activePreset.name || !deepEqual(store.getPatch(), activePreset.patch)
  }, [activePreset, patchVersion, name, store])

  const dedupName = useCallback((rawName: string, id: string | null, list: { id: string; name: string }[]): string => {
    const base0 = rawName.trim() || NEW_PRESET_NAME
    const clash = list.find((p) => p.name === base0 && p.id !== id)
    if (!clash) return base0
    const base = base0.replace(/\s\(\d+\)$/, '')
    const escaped = base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const re = new RegExp('^' + escaped + '\\s\\((\\d+)\\)$')
    let max = 1
    list.forEach((p) => {
      const m = p.name.match(re)
      if (m && p.id !== id) max = Math.max(max, +m[1])
    })
    return `${base} (${max + 1})`
  }, [])

  const loadPreset = useCallback(
    (id: string) => {
      const preset = getStoredPresets<P>(presetsKey).find((p) => p.id === id)
      if (!preset) return
      store.setPatch(preset.patch)
      setActiveId(id)
      setActivePresetId(activeKey, id)
      setEpoch((e) => e + 1)
    },
    [store, presetsKey, activeKey]
  )

  // Save: overwrite the active preset, or create one if on a placeholder.
  const savePreset = useCallback(() => {
    const live = store.getPatch()
    if (!live) return
    const patch = structuredClone(live)
    setPresets((list) => {
      const i = list.findIndex((p) => p.id === activeId)
      if (i !== -1) {
        const copy = list.slice()
        copy[i] = { ...copy[i], name: dedupName(name, copy[i].id, list), patch }
        return copy
      }
      const id = newId()
      setActiveId(id)
      setActivePresetId(activeKey, id)
      return [...list, { id, name: dedupName(name, id, list), patch }]
    })
  }, [activeId, name, dedupName, store, activeKey])

  // Save as new: always create a fresh preset from the current sound.
  const saveAsNew = useCallback(() => {
    const live = store.getPatch()
    if (!live) return
    const patch = structuredClone(live)
    const id = newId()
    setPresets((list) => [...list, { id, name: dedupName(name, id, list), patch }])
    setActiveId(id)
    setActivePresetId(activeKey, id)
  }, [name, dedupName, store, activeKey])

  // Delete the active preset; the current sound stays loaded as a placeholder.
  const deletePreset = useCallback(() => {
    if (!activeId) return
    setPresets((list) => list.filter((p) => p.id !== activeId))
    setActiveId(null)
    setActivePresetId(activeKey, null)
  }, [activeId, activeKey])

  // the live patch was rewritten from outside (the hardware view): every control reads it again
  const rehydrate = useCallback(() => setEpoch((e) => e + 1), [])

  const presetOptions = useMemo(() => presets.map((p) => ({ label: p.name, value: p.id })), [presets])

  return {
    presets,
    presetOptions,
    activeId,
    isPlaceholder: !activePreset,
    name,
    setName,
    dirty,
    epoch,
    rehydrate,
    loadPreset,
    savePreset,
    saveAsNew,
    deletePreset,
  }
}
