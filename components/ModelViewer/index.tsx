'use client'

import { Ref, useEffect, useImperativeHandle, useRef, useState } from 'react'
import * as THREE from 'three'
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js'
import { DRACOLoader } from 'three/examples/jsm/loaders/DRACOLoader.js'
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js'
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js'
import { CONTROLS, LEDS, STEP_LEDS, indexAt, nameAt, type Cable as Patched, type HardwarePatch } from '@/synth/panel'
import isTouchDevice from '@/util/touchDevice'
import { archHeight, leadLifts, type Run } from './clearance'
import styles from './index.module.css'

// Everything in public/model/ is written by one command from the product-render scene:
//   design/renders/source/build_scene.py <data dir> <out dir> --gltf public/model/l-amb.glb
// The model carries what this file needs to know about it as custom properties (userData): 'line' on the knob
// materials, 'print' / 'mask' / 'ao' on the printed ones, 'grain' (powder coat strength), 'shade', 'thickness'
// and 'tint' (frosted plastic) where they apply; on every panel part its kind, and px / py (plate mm), by which
// the controls and LEDs get their names (synth/panel.ts).

const ENV_INTENSITY = 0.3
const FILL_INTENSITY = 0.9
const FILL_TINT = [0.94, 0.97, 1.0] as const
// Bare metal shows almost nothing but its reflections, and the scene-wide environment is kept low to leave room
// for the key light: metals get the same studio at this higher level, so nuts and screws read as bright metal.
const METAL_ENV_INTENSITY = 1.0

// the key soft box as a grid of shadow-casting lights: more lights and a wider spread give a softer penumbra
const KEY_INTENSITY = 2.3
const KEY_SPREAD = 0.2 // m, half-width of the grid
const KEY_POS = [-0.75, 0.95, 0.55] as const
const KEY_TINT = [1.0, 0.97, 0.94] as const

const REST_DELAY = 180 // ms without a change before the full-resolution frame

// What the picture costs. Touch devices get a lighter version of it: fewer and smaller shadow maps (a slightly
// harder shadow edge), fewer pixels, and the LEDs redrawn less often.
const FULL = {
  keyGrid: 3, // key lights along each side of the soft box
  shadowMap: 1536, // px, each key light's
  pixelRatio: 2, // at most
  movingPixelRatio: 1.25, // at most while the view is moving; the full one comes back when it rests
  frosting: 0.5, // the frosted parts' copy of the scene, as a share of full size
  ledInterval: 0, // ms between LED redraws, at least
  sceneHalo: false, // the halo round the synth drawn in the scene (createHalo), not by the page's CSS filter
}
const LITE: typeof FULL = {
  keyGrid: 2,
  shadowMap: 1024,
  pixelRatio: 1.5,
  movingPixelRatio: 1,
  frosting: 0.35,
  ledInterval: 1000 / 30,
  sceneHalo: true, // the filter costs a blur of the whole screen at every frame, and phones may drop it
}

// the opening view = the render's hero shot (28 degrees left of front, 45 degrees up)
const OPENING_DISTANCE = 1.08
const OPENING_POLAR = THREE.MathUtils.degToRad(45)
const OPENING_AZIMUTH = THREE.MathUtils.degToRad(-28)
const MIN_DISTANCE = 0.3
const MAX_DISTANCE = 2.4

// The entrance: the synth rises into place while the view swings round to the opening angle and closes in.
// The face-on view: looking straight down the panel's normal. The panel leans towards the front by the wedge's angle.
const FACE_POLAR = Math.atan((86.5 - 52.2) / 222.1)
const FACE_SIZE = [0.2674, 0.2221] // m: the panel's width and depth
const FACE_FILL = [0.88, 0.72] // of the window's width and height, at most: the header keeps the top
const FACE_MS = 900
const INTRO_MS = 2200
const INTRO_DONE = 0.85 // of the run: by then less than a thousandth of the move is left, so it ends there
const INTRO_TURN = THREE.MathUtils.degToRad(-100) // extra azimuth at the start
const INTRO_TILT = THREE.MathUtils.degToRad(22) // extra polar angle at the start: seen from lower down
const INTRO_PULL_BACK = 0.45 // extra distance at the start, as a fraction
const INTRO_DROP = 0.09 // m below its place at the start

const GRAIN_TILE = 18 // mm of surface one repeat of the grain texture covers

// ---------------------------------------------------------------- panel controls
const KNOB_SWEEP = THREE.MathUtils.degToRad(300)
const BUTTON_TRAVEL = -1.1 // mm, a latched button
const ROCKER_TOP = -1 // the sign of a rocker's tilt with its top half pressed in
const Y_AXIS = new THREE.Vector3(0, 1, 0)
/** the turn about the part's own axis, straight from the quaternion (an Euler angle folds over past 90 degrees) */
const yaw = (o: THREE.Object3D) => 2 * Math.atan2(o.quaternion.y, o.quaternion.w)

/** how one kind of panel part shows a value: knobs 0..1 across their sweep, switches 0 or 1 */
type ControlKind = {
  drag: boolean
  cursor: string
  read: (o: THREE.Object3D) => number
  write: (o: THREE.Object3D, v: number) => void
}
const TURN: ControlKind = {
  drag: true,
  cursor: 'ns-resize',
  read: (o) => 0.5 - yaw(o) / KNOB_SWEEP,
  write: (o, v) => o.quaternion.setFromAxisAngle(Y_AXIS, (0.5 - v) * KNOB_SWEEP),
}
const BUTTON: ControlKind = {
  drag: false,
  cursor: 'pointer',
  read: (o) => +(o.position.y < BUTTON_TRAVEL / 2),
  write: (o, v) => (o.position.y = v ? BUTTON_TRAVEL : 0),
}
const ROCKER: ControlKind = {
  drag: false,
  cursor: 'pointer',
  // 1 with the top half (HI, triangle) pressed in; keeps the throw it was modelled with
  read: (o) => +(o.rotation.x * ROCKER_TOP > 0),
  write: (o, v) => (o.rotation.x = (v ? 1 : -1) * ROCKER_TOP * Math.abs(o.rotation.x)),
}
// The sequence switch: 8 positions 45 degrees apart with end stops, as printed round it. Clockwise from lower
// left: UP, UP/DN, DOWN, RAND, WALK, +2-1, -3+5, ? - so position 0 is 135 degrees anticlockwise of straight up.
const ROTARY_POSITIONS = 8
const ROTARY_STEP = THREE.MathUtils.degToRad(45)
const ROTARY_FIRST = THREE.MathUtils.degToRad(135)
const ROTARY: ControlKind = {
  drag: true,
  cursor: TURN.cursor,
  read: (o) =>
    THREE.MathUtils.euclideanModulo(Math.round((ROTARY_FIRST - yaw(o)) / ROTARY_STEP), ROTARY_POSITIONS) /
    (ROTARY_POSITIONS - 1),
  write: (o, v) => {
    const position = Math.round(THREE.MathUtils.clamp(v, 0, 1) * (ROTARY_POSITIONS - 1))
    o.quaternion.setFromAxisAngle(Y_AXIS, ROTARY_FIRST - position * ROTARY_STEP)
  },
}

const CONTROL_KINDS: Record<string, ControlKind> = {
  knob: TURN,
  knob_p: TURN,
  knob_g: TURN,
  shaft: TURN,
  rotary: ROTARY,
  button: BUTTON,
  button_r: BUTTON,
  rocker: ROCKER,
}
/** momentary: in only while held (SHIFT, CONTROL up / down); the other push buttons latch */
type Control = { id: string; kind: ControlKind; object: THREE.Object3D; value: number; momentary: boolean }

// An LED: its lens shows this much of the modelled colour unlit and fully lit (any more and the studio's white
// light greys the blue). Lit, it also glows: the lens a pure blue, the die inside it burning out towards white.
// The LEDs are left out of the tone mapping, which would grey a strong blue. Their light spills on the panel.
const LED_OFF = 0.26
const LED_ON = 0.55
const LED_GLOW = new THREE.Color().setRGB(0.02, 0.2, 1)
const LED_LENS = 1.6
const LED_DIE_GLOW = new THREE.Color().setRGB(0.3, 0.6, 1)
const LED_DIE = 2.2
// light: on a white panel a deep blue could only darken it, and a faint deep blue reads as grey
const LED_SPILL = new THREE.Color().setRGB(0.2, 0.6, 1)
const LED_SPILL_SIZE = 22 // mm across, fading to nothing at its edge
const LED_SPILL_OPACITY = 0.6
/** a round patch of light: opaque at the centre, clear at the edge */
function spillTexture() {
  const size = 128
  const canvas = document.createElement('canvas')
  canvas.width = canvas.height = size
  const ctx = canvas.getContext('2d')!
  const fade = ctx.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2)
  // a bell: no bright point in the middle and no edge to see
  for (let i = 0; i <= 24; i++) {
    const r = i / 24
    fade.addColorStop(r, `rgba(255,255,255,${Math.exp(-6 * r * r) * (1 - r * r)})`)
  }
  ctx.fillStyle = fade
  ctx.fillRect(0, 0, size, size)
  return new THREE.CanvasTexture(canvas)
}

// ---------------------------------------------------------------- patch cables
// The model names every jack (userData.jack) and says which way its signal goes (userData.dir); it also carries
// one plug, which is copied for each end of a cable. Everything here is in the panel's own space: mm, y up from
// the panel's surface.
/** `id`: the jack's name on the board; `closed`: not for patching here */
type Jack = { id: string; dir: 'in' | 'out' | 'mult'; position: THREE.Vector3; cable: Cable | null; closed: boolean }
// the line inputs (the global one and one per voice) take outside audio, which the site has none of; the FX send
// and return are for an outside effect, which it has none of either
const CLOSED_JACKS = new Set(['line_in', 'in_1', 'in_2', 'in_3', 'in_4', 'fx_send', 'fx_return'])
/** `bend`: the lead's two bezier handles, which swing after the plugs on springs; `swing`: their velocities */
type Cable = {
  ends: [Jack | null, Jack | null]
  plugs: [THREE.Mesh, THREE.Mesh]
  lead: THREE.Mesh
  curve: THREE.CubicBezierCurve3
  bend: [THREE.Vector3, THREE.Vector3]
  swing: [THREE.Vector3, THREE.Vector3]
  /** which of CABLE_MIX it is */
  color: number
  /** mm that its lead's handles rest higher than they otherwise would, to clear the other leads (./clearance) */
  lift: number
}
// the cables' colours run from the model's own cable pink to this purple: each is this far along the way (hue,
// saturation and lightness each go straight across, so the ones between stay as strong as the two ends). The
// order sets neighbours apart. A new cable takes the one fewest cables have, so that no two match until there
// are more cables than colours.
const CABLE_PURPLE = '#9250e8'
const CABLE_MIX = [0, 4 / 7, 2 / 7, 6 / 7, 1 / 7, 5 / 7, 3 / 7, 1]
const JACK_REACH = 6.5 // mm from a jack's centre that still counts as on it
const JACK_SNAP = 9 // the same for a plug being carried
const JACK_TOP = 3 // mm above the panel: the height at which the pointer is taken to touch a jack
const PLUG_HOVER = 24 // mm above the panel that a carried plug floats: clear of the knobs
const LEAD_RADIUS = 1.5
// the lead's springiness: how fast it swings (the spring's natural frequency) and how soon it settles
const LEAD_SWING_HZ = 2.6
const LEAD_DAMPING = 0.42 // 1 would be no overshoot at all
const LEAD_STIFFNESS = (2 * Math.PI * LEAD_SWING_HZ) ** 2
const LEAD_DRAG = 2 * LEAD_DAMPING * 2 * Math.PI * LEAD_SWING_HZ
const LEAD_STEP = 1 / 120 // s, the longest step the spring is integrated over
const LEAD_TOUCH = 5 // mm from a lead's centre line that the pointer counts as on it
const LEAD_SAMPLES = 16 // places along a lead where that is tested
// a pointer brushing a lead pushes it along: the lead takes up this much of the pointer's speed, up to a limit
const BRUSH_GAIN = 0.9
const BRUSH_MAX = 420 // mm/s
const GHOST_OPACITY = 0.16 // of a see-through cable

/** an output goes to an input; a mult (a passive multiple) takes either; one plug per jack; none in a closed one */
const canPatch = (from: Jack, to: Jack) =>
  from !== to && !to.cable && !to.closed && (from.dir === 'mult' || to.dir === 'mult' || from.dir !== to.dir)

/**
 * Where the lead's handle above the plug at `from` rests: straight up, higher the further apart the plugs are, and
 * by `lift` more (./clearance, which works the lift out from this same shape)
 */
const bendRest = (from: THREE.Vector3, to: THREE.Vector3, plugLength: number, lift: number, out: THREE.Vector3) =>
  out.copy(from).setY(from.y + plugLength + archHeight(from.distanceTo(to)) + lift)

/**
 * The jacks of a model and the cables between them. `bores` are the model's jack meshes (userData.jack and .dir),
 * `template` its one plug; null if it has no jacks.
 */
function createPatchbay(bores: THREE.Object3D[], template: THREE.Mesh) {
  const panel = bores[0]?.parent
  if (!panel) return null
  const plugGeometry = template.geometry
  plugGeometry.computeBoundingBox()
  const plugLength = plugGeometry.boundingBox!.max.y
  const material = template.material as THREE.MeshStandardMaterial
  // a plug held over a jack it may not go into
  const refused = material.clone()
  refused.color.setRGB(0.8, 0.05, 0.04)
  refused.transparent = true
  refused.opacity = 0.45
  // each colour's two looks: solid, and see-through so that the panel under the cable can be read
  const base = material.color.getHSL({ h: 0, s: 0, l: 0 }, THREE.SRGBColorSpace)
  const purple = new THREE.Color(CABLE_PURPLE).getHSL({ h: 0, s: 0, l: 0 }, THREE.SRGBColorSpace)
  const turn = ((purple.h - base.h + 1.5) % 1) - 0.5 // the short way round the hue circle
  const looks = CABLE_MIX.map((t) => {
    const solid = material.clone()
    solid.color.setHSL(
      (base.h + turn * t + 1) % 1,
      base.s + (purple.s - base.s) * t,
      base.l + (purple.l - base.l) * t,
      THREE.SRGBColorSpace
    )
    const faint = solid.clone()
    faint.transparent = true
    faint.opacity = GHOST_OPACITY
    return { solid, faint }
  })
  const jacks: Jack[] = bores.map((bore) => ({
    id: bore.userData.jack,
    dir: bore.userData.dir,
    position: new THREE.Vector3(bore.position.x, 0, bore.position.z),
    cable: null,
    closed: CLOSED_JACKS.has(bore.userData.jack),
  }))

  const local = new THREE.Ray()
  const toPanel = new THREE.Matrix4()
  const level = new THREE.Plane(new THREE.Vector3(0, 1, 0))
  const point = new THREE.Vector3()
  /** where a ray (world space) crosses the plane `height` mm above the panel */
  const onPanel = (ray: THREE.Ray, height: number) => {
    level.constant = -height
    return local.copy(ray).applyMatrix4(toPanel.copy(panel.matrixWorld).invert()).intersectPlane(level, point)
  }
  const jackAt = (ray: THREE.Ray, reach = JACK_REACH) => {
    const p = onPanel(ray, JACK_TOP)
    let nearest: Jack | null = null
    if (p)
      for (const jack of jacks) {
        const d = Math.hypot(jack.position.x - p.x, jack.position.z - p.z)
        if (d < reach) {
          reach = d
          nearest = jack
        }
      }
    return nearest
  }

  const part = (geometry: THREE.BufferGeometry, material: THREE.Material) => {
    const mesh = new THREE.Mesh(geometry, material)
    mesh.castShadow = mesh.receiveShadow = true
    panel.add(mesh)
    return mesh
  }
  /** rebuilds the lead: out of the top of each plug and through its two handles */
  const lay = (cable: Cable) => {
    const [a, b] = cable.plugs.map((plug) => plug.position.clone().setY(plug.position.y + plugLength))
    cable.curve = new THREE.CubicBezierCurve3(a, cable.bend[0], cable.bend[1], b)
    cable.lead.geometry.dispose()
    cable.lead.geometry = new THREE.TubeGeometry(cable.curve, 40, LEAD_RADIUS, 8)
  }
  const cables = new Set<Cable>()
  // cables whose lead is still swinging
  const swinging = new Set<Cable>()
  const rest = new THREE.Vector3()
  const pull = new THREE.Vector3()
  /** sets `rest` to where handle i of the cable's lead comes to rest */
  const restOf = (cable: Cable, i: 0 | 1) =>
    bendRest(cable.plugs[i].position, cable.plugs[1 - i].position, plugLength, cable.lift, rest)
  /**
   * Raises the leads that would otherwise pass through another, for whenever a plug goes in or comes out; a
   * lead with a plug out gets no lift. Returns the cables whose lead now rests somewhere else.
   */
  const clear = () => {
    const plugged = [...cables].flatMap((cable) => {
      const [a, b] = cable.ends
      return a && b
        ? [
            {
              cable,
              run: [
                [a.position.x, a.position.z],
                [b.position.x, b.position.z],
              ] as Run,
            },
          ]
        : []
    })
    const lifts = new Map<Cable, number>()
    leadLifts(plugged.map(({ run }) => run)).forEach((lift, i) => lifts.set(plugged[i].cable, lift))
    return [...cables].filter((cable) => {
      const lift = lifts.get(cable) ?? 0
      const changed = Math.abs(cable.lift - lift) >= 0.01
      cable.lift = lift
      return changed
    })
  }
  /** the same, and their springs take them there */
  const clearAndSwing = () => clear().forEach((cable) => swinging.add(cable))
  const paint = (cable: Cable, m: THREE.Material) => {
    for (const mesh of [cable.lead, ...cable.plugs]) {
      mesh.material = m
      mesh.castShadow = m !== looks[cable.color].faint
    }
  }
  // see-through cables: all but the one under the pointer and the one in the hand
  let ghost = false
  let hovered: Cable | null = null
  /** gives every cable at rest the look it should have; true if any changed */
  const dress = () => {
    let changed = false
    for (const cable of cables) {
      if (cable === carried?.cable) continue
      const look = looks[cable.color][ghost && cable !== hovered ? 'faint' : 'solid']
      if (cable.lead.material !== look) {
        paint(cable, look)
        changed = true
      }
    }
    return changed
  }
  const along = new THREE.Vector3()
  /** the lead that a ray (world space) passes closest to, within reach: which cable, and how far along it */
  const leadAt = (ray: THREE.Ray) => {
    local.copy(ray).applyMatrix4(toPanel.copy(panel.matrixWorld).invert())
    let found: { cable: Cable; t: number; height: number } | null = null
    let nearest = LEAD_TOUCH ** 2
    for (const cable of cables) {
      if (cable === carried?.cable) continue
      for (let i = 0; i <= LEAD_SAMPLES; i++) {
        const d = local.distanceSqToPoint(cable.curve.getPoint(i / LEAD_SAMPLES, along))
        if (d < nearest) {
          nearest = d
          found = { cable, t: i / LEAD_SAMPLES, height: along.y }
        }
      }
    }
    return found
  }
  // where the pointer last was, for the speed of a brush
  const lastRay = new THREE.Ray()
  let lastTime = 0
  const push = new THREE.Vector3()

  /** a new cable with both its plugs at `jack`, one of them in it */
  const string = (jack: Jack): Cable => {
    // the colour fewest cables have, the first of them in the list
    const used = CABLE_MIX.map(() => 0)
    for (const { color } of cables) used[color]++
    const color = used.indexOf(Math.min(...used))
    const { solid } = looks[color]
    const [a, b] = [part(plugGeometry, solid), part(plugGeometry, solid)]
    a.position.copy(jack.position)
    b.position.copy(jack.position)
    const bend = bendRest(a.position, b.position, plugLength, 0, new THREE.Vector3())
    const cable: Cable = {
      ends: [jack, null],
      plugs: [a, b],
      lead: part(new THREE.BufferGeometry(), solid),
      curve: new THREE.CubicBezierCurve3(),
      bend: [bend, bend.clone()],
      swing: [new THREE.Vector3(), new THREE.Vector3()],
      color,
      lift: 0,
    }
    jack.cable = cable
    cables.add(cable)
    return cable
  }
  const remove = (cable: Cable) => {
    for (const end of cable.ends) if (end) end.cable = null
    cables.delete(cable)
    swinging.delete(cable)
    if (hovered === cable) hovered = null
    panel.remove(cable.lead, ...cable.plugs)
    cable.lead.geometry.dispose()
  }

  // the plug in the user's hand: `end` of `cable`, whose other end stands in `from`; `over` is the jack it
  // would go into if let go now
  let carried: { cable: Cable; end: 0 | 1; from: Jack; over: Jack | null } | null = null

  return {
    jackAt,
    /** lifts the plug out of a jack, or starts a new cable from an empty one; the pointer carries the free end */
    grab(jack: Jack) {
      let cable = jack.cable
      let end: 0 | 1 = 1
      if (cable) {
        end = cable.ends[0] === jack ? 0 : 1
        cable.ends[end] = null
        jack.cable = null
      } else cable = string(jack)
      const from = cable.ends[1 - end]!
      carried = { cable, end, from, over: null }
      paint(cable, looks[cable.color].solid)
      clearAndSwing()
    },
    /**
     * Moves the carried plug under the pointer. `refused`: it is held over a jack that it may not go into;
     * `changed`: there is something new to draw.
     */
    carry(ray: THREE.Ray) {
      const { cable, end, from } = carried!
      const target = jackAt(ray, JACK_SNAP)
      const over = target && canPatch(from, target) ? target : null
      const at = over?.position ?? onPanel(ray, PLUG_HOVER)
      const refuse = !!target && !over && target !== from
      const look = refuse ? refused : looks[cable.color].solid
      const plug = cable.plugs[end]
      const changed = (!!at && !at.equals(plug.position)) || cable.lead.material !== look
      carried!.over = over
      if (changed) {
        if (at) plug.position.copy(at)
        paint(cable, look)
        swinging.add(cable)
      }
      return { refused: refuse, changed }
    },
    /** lets the carried plug go: into the jack under it, or else the cable is taken away */
    drop() {
      const { cable, end, over } = carried!
      carried = null
      paint(cable, looks[cable.color].solid)
      if (over) {
        cable.ends[end] = over
        over.cable = cable
      } else remove(cable)
      clearAndSwing()
      dress()
    },
    /** see-through cables on or off; true if there is something new to draw */
    setGhost(on: boolean) {
      ghost = on
      return dress()
    },
    /**
     * The pointer passes over the panel with nothing in hand (`now` in seconds; no ray: it has left). The cable
     * under it shows solid, and a lead it brushes across is pushed along. True if there is something new to draw.
     */
    brush(ray: THREE.Ray | null, now: number) {
      const touched = ray && leadAt(ray)
      const over = touched?.cable ?? (ray && jackAt(ray)?.cable) ?? null
      let changed = false
      if (over !== hovered) {
        hovered = over
        changed = dress()
      }
      const dt = now - lastTime
      if (touched && dt > 0 && dt < 0.1) {
        // the pointer's speed across the lead, at the lead's height
        const here = onPanel(ray, touched.height)
        const was = here && push.copy(here) && onPanel(lastRay, touched.height)
        if (was) {
          push
            .sub(was)
            .multiplyScalar(BRUSH_GAIN / dt)
            .clampLength(0, BRUSH_MAX)
          const { cable, t } = touched
          cable.swing[0].addScaledVector(push, 1 - t).clampLength(0, BRUSH_MAX)
          cable.swing[1].addScaledVector(push, t).clampLength(0, BRUSH_MAX)
          swinging.add(cable)
          changed = true
        }
      }
      if (ray) {
        lastRay.copy(ray)
        lastTime = now
      } else lastTime = 0
      return changed
    },
    /** the cables with both ends in a jack, as pairs of jack names */
    patched(): Patched[] {
      return [...cables].flatMap(({ ends: [a, b] }): Patched[] => (a && b ? [[a.id, b.id]] : []))
    },
    /** replaces every cable; nothing may be carried meanwhile */
    patch(pairs: Patched[]) {
      for (const cable of [...cables]) remove(cable)
      for (const pair of pairs) {
        const [a, b] = pair.map((id) => jacks.find((jack) => jack.id === id))
        if (!a || !b || a.cable || b.cable) continue
        const cable = string(a)
        cable.ends[1] = b
        b.cable = cable
        cable.plugs[1].position.copy(b.position)
      }
      clear()
      // straight to rest, with no swinging
      for (const cable of cables) {
        for (const i of [0, 1] as const) cable.bend[i].copy(restOf(cable, i))
        lay(cable)
      }
      dress()
    },
    /** moves the swinging leads on by dt seconds; true if any lead was redrawn */
    settle(dt: number) {
      const redrawn = swinging.size > 0
      for (const cable of swinging) {
        for (let left = dt; left > 0; left -= LEAD_STEP) {
          const h = Math.min(left, LEAD_STEP)
          for (const i of [0, 1] as const) {
            pull
              .subVectors(restOf(cable, i), cable.bend[i])
              .multiplyScalar(LEAD_STIFFNESS)
              .addScaledVector(cable.swing[i], -LEAD_DRAG)
            cable.swing[i].addScaledVector(pull, h)
            cable.bend[i].addScaledVector(cable.swing[i], h)
          }
        }
        let moving = false
        for (const i of [0, 1] as const) {
          if (cable.swing[i].lengthSq() > 1 || cable.bend[i].distanceToSquared(restOf(cable, i)) > 0.01) moving = true
          else {
            cable.bend[i].copy(rest)
            cable.swing[i].setScalar(0)
          }
        }
        lay(cable)
        if (!moving) swinging.delete(cable) // drawn once more at rest, by this last frame
      }
      return redrawn
    },
    dispose() {
      plugGeometry.dispose()
      refused.dispose()
      for (const look of looks.flatMap(({ solid, faint }) => [solid, faint])) look.dispose()
    },
  }
}

// ---------------------------------------------------------------- shader parts
type Edit = (src: string) => string
const after =
  (chunk: string, code: string): Edit =>
  (s) =>
    s.replace(`#include <${chunk}>`, `#include <${chunk}>\n${code}`)
const before =
  (chunk: string, code: string): Edit =>
  (s) =>
    s.replace(`#include <${chunk}>`, `${code}\n#include <${chunk}>`)
const instead =
  (chunk: string, code: string): Edit =>
  (s) =>
    s.replace(`#include <${chunk}>`, code)
type ShaderPart = { key: string; uniforms?: Record<string, { value: unknown }>; vertex?: Edit[]; fragment?: Edit[] }

/** extend a built-in material's shader with the given parts, in order; marks it userData.patched */
function patch(mat: THREE.Material, ...parts: ShaderPart[]) {
  mat.userData.patched = true
  mat.onBeforeCompile = (shader) => {
    for (const p of parts) {
      Object.assign(shader.uniforms, p.uniforms)
      for (const e of p.vertex ?? []) shader.vertexShader = e(shader.vertexShader)
      for (const e of p.fragment ?? []) shader.fragmentShader = e(shader.fragmentShader)
    }
  }
  mat.customProgramCacheKey = () => parts.map((p) => p.key).join('|')
}

const OBJECT_VARYINGS = 'varying vec3 vObjPos;\nvarying vec3 vObjNormal;'
/** position and normal in the part's own space (mm). The export turns Blender's (x, y, z) into (x, z, -y). */
const OBJECT_SPACE: ShaderPart = {
  key: 'obj',
  vertex: [after('common', OBJECT_VARYINGS), after('begin_vertex', 'vObjPos = position;\nvObjNormal = normal;')],
  fragment: [after('common', OBJECT_VARYINGS)],
}

/** pointer line painted on a knob: |x| < halfW, toward the back of y > yMin, above z > zMin (Blender axes) */
function pointerLine([r, g, b, halfW, yMin, zMin]: number[]): ShaderPart {
  return {
    key: `line-${halfW}-${yMin}-${zMin}`,
    uniforms: { uLine: { value: new THREE.Color().setRGB(r, g, b) } },
    fragment: [
      after('common', 'uniform vec3 uLine;\nfloat lineMask = 0.0;'),
      after(
        'color_fragment',
        `{
          float w = fwidth(vObjPos.x);
          lineMask = 1.0 - smoothstep(${halfW.toFixed(3)} - w, ${halfW.toFixed(3)} + w, abs(vObjPos.x));
          lineMask *= step(${yMin.toFixed(3)}, -vObjPos.z) * step(${zMin.toFixed(3)}, vObjPos.y);
          diffuseColor.rgb = mix(diffuseColor.rgb, uLine, lineMask);
        }`
      ),
      // on a translucent part the painted line itself stays opaque...
      after('lights_physical_fragment', '#ifdef USE_TRANSMISSION\n material.transmission *= 1.0 - lineMask;\n#endif'),
      // ...and plain paint, whatever the light on it, so it reads against the frosted body
      before(
        'opaque_fragment',
        '#ifdef USE_TRANSMISSION\n outgoingLight = mix(outgoingLight, uLine, lineMask);\n#endif'
      ),
    ],
  }
}

/** powder coat: tilt the shading normal by a fine grain, projected along the three object axes (the case has no UVs) */
function grain(strength: number): ShaderPart {
  return {
    key: `grain-${strength}`,
    uniforms: { uGrain: { value: powderGrain() } },
    fragment: [
      after('common', 'uniform sampler2D uGrain;\nuniform mat3 normalMatrix;'),
      after(
        'normal_fragment_maps',
        `{
          vec3 pn = normalize(vObjNormal);
          vec3 w = pn * pn;
          vec3 q = vObjPos / ${GRAIN_TILE.toFixed(1)};
          vec2 gx = texture2D(uGrain, q.yz).rg - 0.5;
          vec2 gy = texture2D(uGrain, q.xz).rg - 0.5;
          vec2 gz = texture2D(uGrain, q.xy).rg - 0.5;
          vec3 tilt = w.x * vec3(0.0, gx) + w.y * vec3(gy.x, 0.0, gy.y) + w.z * vec3(gz, 0.0);
          normal = normalize(normalMatrix * (pn + ${strength.toFixed(2)} * tilt)) * faceDirection;
        }`
      ),
    ],
  }
}

/** the artwork: the material's map slot holds a mask, and the surface takes the print colour where it is white */
function print(color: number[]): ShaderPart {
  return {
    key: 'print',
    uniforms: { uPrint: { value: new THREE.Color().setRGB(color[0], color[1], color[2]) } },
    fragment: [
      after('common', 'uniform vec3 uPrint;'),
      instead(
        'map_fragment',
        // a straight ramp, not a threshold: fine lines keep their weight when the mask is minified
        'diffuseColor.rgb = mix(diffuseColor.rgb, uPrint, clamp(texture2D(map, vMapUv).r * 1.6 - 0.1, 0.0, 1.0));\n' +
          // the baked occlusion also takes a little off the direct light, so the hardware sits in a pool of shade
          '#ifdef USE_AOMAP\n diffuseColor.rgb *= mix(1.0, texture2D(aoMap, vAoMapUv).r, 0.45);\n#endif'
      ),
    ],
  }
}

/** rocker switches: shade deepening toward the panel and into the centre crease, so the two facets read as a form */
const SHADES: Record<string, ShaderPart> = {}
SHADES.rocker = {
  key: 'rocker',
  fragment: [
    after(
      'color_fragment',
      `{
        float rise = smoothstep(-2.0, 4.2, vObjPos.y);                 // 0 at the panel, 1 at the paddle tips
        float crease = 1.0 - smoothstep(0.0, 3.5, abs(vObjPos.z));     // 1 along the fold between the two facets
        diffuseColor.rgb *= mix(0.72, 1.0, rise) * (1.0 - 0.14 * crease);
      }`
    ),
  ],
}

/** tileable slope map (dh/du, dh/dv in R and G) of a fine orange-peel surface, for the powder coat */
let grainTexture: THREE.DataTexture | null = null
function powderGrain() {
  if (grainTexture) return grainTexture
  const N = 256
  let seed = 11
  const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296) * 2 - 1
  // wrap-around box blur, three passes each way (close to a gaussian, and it keeps the texture tileable),
  // as a running sum along each row or column
  const blur = (src: Float32Array, r: number) => {
    let a = src
    for (let pass = 0; pass < 3; pass++) {
      for (const [step, line] of [
        [1, N],
        [N, 1],
      ]) {
        const b = new Float32Array(N * N)
        for (let l = 0; l < N; l++) {
          const at = (i: number) => a[l * line + ((i + N) % N) * step]
          let sum = 0
          for (let k = -r; k <= r; k++) sum += at(k)
          for (let i = 0; i < N; i++) {
            b[l * line + i * step] = sum / (2 * r + 1)
            sum += at(i + r + 1) - at(i - r)
          }
        }
        a = b
      }
    }
    return a
  }
  const white = Float32Array.from({ length: N * N }, rnd)
  const fine = blur(white, 1)
  const coarse = blur(white, 4)
  const h = new Float32Array(N * N)
  const rms = (f: Float32Array) => Math.sqrt(f.reduce((t, v) => t + v * v, 0) / f.length)
  const rf = rms(fine)
  const rc = rms(coarse)
  for (let i = 0; i < N * N; i++) h[i] = fine[i] / rf + (1.6 * coarse[i]) / rc
  const data = new Uint8Array(N * N * 4)
  let peak = 0
  const grad = new Float32Array(N * N * 2)
  for (let y = 0; y < N; y++)
    for (let x = 0; x < N; x++) {
      const gx = h[y * N + ((x + 1) % N)] - h[y * N + ((x + N - 1) % N)]
      const gy = h[((y + 1) % N) * N + x] - h[((y + N - 1) % N) * N + x]
      grad[(y * N + x) * 2] = gx
      grad[(y * N + x) * 2 + 1] = gy
      peak = Math.max(peak, Math.abs(gx), Math.abs(gy))
    }
  for (let i = 0; i < N * N; i++) {
    data[i * 4] = 128 + (127 * grad[i * 2]) / peak
    data[i * 4 + 1] = 128 + (127 * grad[i * 2 + 1]) / peak
    data[i * 4 + 2] = 128
    data[i * 4 + 3] = 255
  }
  const t = new THREE.DataTexture(data, N, N, THREE.RGBAFormat)
  t.wrapS = t.wrapT = THREE.RepeatWrapping
  t.minFilter = THREE.LinearMipmapLinearFilter // minified, the slopes average out: the grain fades with distance
  t.magFilter = THREE.LinearFilter
  t.generateMipmaps = true
  t.anisotropy = 4
  t.needsUpdate = true
  grainTexture = t
  return t
}

/**
 * Merges the meshes under root that skip() does not hold back into one mesh per material (and per castShadow),
 * so a frame and each of its shadow passes draw tens of objects, not hundreds. The merged meshes keep only
 * position and normal.
 */
function mergeStatic(root: THREE.Object3D, skip: (mesh: THREE.Mesh) => boolean) {
  root.updateMatrixWorld(true)
  const toRoot = root.matrixWorld.clone().invert()
  const batches = new Map<string, THREE.Mesh[]>()
  root.traverse((o) => {
    const mesh = o as THREE.Mesh
    if (!mesh.isMesh || mesh.children.length || skip(mesh)) return
    const key = `${(mesh.material as THREE.Material).uuid}${mesh.castShadow}`
    if (!batches.has(key)) batches.set(key, [])
    batches.get(key)!.push(mesh)
  })
  const m4 = new THREE.Matrix4()
  for (const parts of batches.values()) {
    if (parts.length < 2) continue
    const geometries = parts.map((part) => {
      const g = part.geometry.clone()
      for (const name of Object.keys(g.attributes))
        if (name !== 'position' && name !== 'normal') g.deleteAttribute(name)
      m4.multiplyMatrices(toRoot, part.matrixWorld)
      const index = g.getIndex()
      if (index && m4.determinant() < 0) {
        // mirrored: keep the faces outward
        for (let i = 0; i < index.count; i += 3) {
          const a = index.getX(i)
          index.setX(i, index.getX(i + 1))
          index.setX(i + 1, a)
        }
      }
      return g.applyMatrix4(m4)
    })
    const merged = mergeGeometries(geometries)
    geometries.forEach((g) => g.dispose())
    if (!merged) continue
    const batch = new THREE.Mesh(merged, parts[0].material)
    batch.castShadow = parts[0].castShadow
    batch.receiveShadow = true
    root.add(batch)
    for (const part of parts) {
      part.removeFromParent()
      part.geometry.dispose()
    }
  }
}

function disposeMeshes(root: THREE.Object3D) {
  root.traverse((o) => {
    const mesh = o as THREE.Mesh
    if (!mesh.isMesh) return
    mesh.geometry.dispose()
    const mat = mesh.material as THREE.MeshStandardMaterial
    mat.map?.dispose()
    mat.alphaMap?.dispose()
    mat.aoMap?.dispose()
    mat.dispose()
  })
}

/** the render's studio (soft boxes over a grey sweep) as an environment map */
// ---------------------------------------------------------------- halo
// What the page's CSS filter does (index.module.css), done in the scene: a bright halo hugging the synth's outline
// and a wide blue shade beyond it. The outline is drawn small and blurred, only when it has changed, and each
// frame lays the result behind the synth.
const HALO_TEXEL = 4 // screen px to one texel of the outline
const HALO_SIGMA = [5, 26] // screen px: the blurs of the halo and of the shade (a little tighter than the filter's)
// layers: what the outline pass leaves out is on a layer of its own
const HALO_LAYER = 1 // the halo itself, and the LEDs' light on the panel
const FROSTED_LAYER = 2 // drawing a frosted part makes three.js draw the whole scene once more for it to refract

const SCREEN_VERTEX =
  'varying vec2 vUv; void main() { vUv = position.xy * 0.5 + 0.5; gl_Position = vec4(position.xy, 1.0, 1.0); }'
const BLUR_FRAGMENT = `
  uniform sampler2D map;
  uniform vec2 stride;
  uniform float sigma;
  varying vec2 vUv;
  void main() {
    float sum = 0.0, weight = 0.0;
    for (int i = -22; i <= 22; i++) {
      float w = exp(-float(i * i) / (2.0 * sigma * sigma));
      sum += w * texture2D(map, vUv + stride * float(i)).r;
      weight += w;
    }
    gl_FragColor = vec4(sum / weight);
  }`
const HALO_FRAGMENT = `
  uniform sampler2D halo;
  uniform sampler2D shade;
  varying vec2 vUv;
  void main() {
    float h = 0.9 * texture2D(halo, vUv).r;
    float s = 0.55 * texture2D(shade, vUv).r;
    vec4 lit = vec4(vec3(h) + vec3(0.07, 0.29, 0.455) * s * (1.0 - h), h + s * (1.0 - h));
    // a grain finer than the screen's 256 levels, or the wide, shallow fade of the shade shows as bands
    float grain = fract(sin(dot(gl_FragCoord.xy, vec2(12.9898, 78.233))) * 43758.5453) - 0.5;
    gl_FragColor = max(lit + grain / 255.0 * min(1.0, lit.a * 40.0), 0.0);
  }`

function createHalo(
  renderer: THREE.WebGLRenderer,
  scene: THREE.Scene,
  camera: THREE.Camera,
  shadowLights: THREE.DirectionalLight[]
) {
  // the outline with smoothed edges, or it would crawl in steps of a texel as the synth turns; the blurs in more
  // than 8 bits, or their fades would be stepped
  const outline = new THREE.WebGLRenderTarget(1, 1, { depthBuffer: false, samples: 4 })
  const soft = () => new THREE.WebGLRenderTarget(1, 1, { depthBuffer: false, type: THREE.HalfFloatType })
  const pass = soft()
  const halo = soft()
  const shade = soft()
  const flat = new THREE.MeshBasicMaterial({ depthTest: false, side: THREE.DoubleSide })
  const screen = new THREE.BufferGeometry()
  screen.setAttribute('position', new THREE.Float32BufferAttribute([-1, -1, 0, 3, -1, 0, -1, 3, 0], 3))

  const blur = new THREE.ShaderMaterial({
    uniforms: { map: { value: null }, stride: { value: new THREE.Vector2() }, sigma: { value: 1 } },
    vertexShader: SCREEN_VERTEX,
    fragmentShader: BLUR_FRAGMENT,
    depthTest: false,
  })
  const blurScene = new THREE.Scene()
  blurScene.add(new THREE.Mesh(screen, blur))
  const run = (from: THREE.WebGLRenderTarget, to: THREE.WebGLRenderTarget, x: number, y: number, sigma: number) => {
    blur.uniforms.map.value = from.texture
    blur.uniforms.stride.value.set(x / from.width, y / from.height)
    blur.uniforms.sigma.value = sigma / HALO_TEXEL
    renderer.setRenderTarget(to)
    renderer.render(blurScene, camera)
  }

  // behind everything: drawn first, straight onto the clear canvas
  const mesh = new THREE.Mesh(
    screen,
    new THREE.ShaderMaterial({
      uniforms: { halo: { value: halo.texture }, shade: { value: shade.texture } },
      vertexShader: SCREEN_VERTEX,
      fragmentShader: HALO_FRAGMENT,
      depthTest: false,
      depthWrite: false,
      toneMapped: false,
    })
  )
  mesh.renderOrder = -1000
  mesh.frustumCulled = false
  mesh.layers.set(HALO_LAYER)
  scene.add(mesh)

  return {
    resize(width: number, height: number) {
      const w = Math.max(1, Math.round(width / HALO_TEXEL))
      const h = Math.max(1, Math.round(height / HALO_TEXEL))
      for (const t of [outline, pass, halo, shade]) t.setSize(w, h)
    },
    /** draws the outline again, as the scene now stands */
    update() {
      // the shadow maps are not this pass's to draw: it leaves parts out
      const due = shadowLights.map((l) => l.shadow.needsUpdate)
      for (const l of shadowLights) l.shadow.needsUpdate = false
      const layers = camera.layers.mask
      camera.layers.set(0)
      scene.overrideMaterial = flat
      renderer.setRenderTarget(outline)
      renderer.render(scene, camera)
      scene.overrideMaterial = null
      camera.layers.mask = layers
      shadowLights.forEach((l, i) => (l.shadow.needsUpdate = due[i]))
      run(outline, pass, 1, 0, HALO_SIGMA[0])
      run(pass, halo, 0, 1, HALO_SIGMA[0])
      run(outline, pass, 1, 0, HALO_SIGMA[1])
      run(pass, shade, 0, 1, HALO_SIGMA[1])
      renderer.setRenderTarget(null)
    },
    dispose() {
      for (const t of [outline, pass, halo, shade]) t.dispose()
      flat.dispose()
      blur.dispose()
    },
  }
}

function studioEnvironment(renderer: THREE.WebGLRenderer) {
  const env = new THREE.Scene()
  env.background = new THREE.Color().setRGB(0.24, 0.24, 0.245)
  const box = (
    [x, y, z]: readonly number[],
    w: number,
    h: number,
    radiance: number,
    tint: readonly number[] = [1, 1, 1]
  ) => {
    const m = new THREE.MeshBasicMaterial({ side: THREE.DoubleSide, toneMapped: false })
    m.color.setRGB(tint[0] * radiance, tint[1] * radiance, tint[2] * radiance)
    const p = new THREE.Mesh(new THREE.PlaneGeometry(w, h), m)
    p.position.set(x, y, z)
    p.lookAt(0, 0.04, 0)
    env.add(p)
  }
  box(KEY_POS, 1.1, 1.1, 9, KEY_TINT) // key
  box([0.95, 0.45, 0.6], 1.4, 0.9, 5, FILL_TINT) // fill
  box([0, 0.25, 1.3], 2.4, 0.7, 2.2) // low front card: lifts the faces turned toward the viewer
  box([0.25, 0.75, -0.95], 1.8, 0.5, 8) // rim
  box([0, 1.5, 0], 1.6, 1.6, 2.2) // top
  const floor = new THREE.Mesh(
    new THREE.CircleGeometry(6, 48),
    new THREE.MeshBasicMaterial({ color: new THREE.Color().setRGB(0.38, 0.38, 0.38), toneMapped: false })
  )
  floor.rotation.x = -Math.PI / 2
  floor.position.y = -0.02
  env.add(floor)
  const pmrem = new THREE.PMREMGenerator(renderer)
  const texture = pmrem.fromScene(env, 0.03).texture
  pmrem.dispose()
  disposeMeshes(env)
  return texture
}

export type ModelViewerHandle = {
  /** sets every control and cable; before the model has loaded, it is kept for when it has */
  setPatch(patch: HardwarePatch): void
  /** lights the LEDs: levels 0..1 in the order of LEDS, with the sequencer's step in place of the eight step LEDs */
  setLeds(levels: ArrayLike<number> | null): void
  /** turns and zooms the view to show the panel straight on, filling the window */
  faceOn(): void
}
type ModelViewerProps = {
  handle?: Ref<ModelViewerHandle>
  /** the user moved a control (momentary buttons: 1 on press, 0 on release) */
  onControl?: (id: string, value: number) => void
  /** the user plugged or pulled a cable: the cables now in place */
  onCables?: (cables: Patched[]) => void
  /** cables see-through, but for the one under the pointer */
  ghostCables?: boolean
}

export default function ModelViewer({ handle, onControl, onCables, ghostCables = false }: ModelViewerProps) {
  const mount = useRef<HTMLDivElement>(null)
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading')
  const handlers = useRef({ onControl, onCables })
  handlers.current = { onControl, onCables }
  // filled in by the effect below once the model is in; until then a patch waits in `pending`
  const live = useRef<(Omit<ModelViewerHandle, 'faceOn'> & { setGhost(on: boolean): void }) | null>(null)
  const pending = useRef<HardwarePatch | null>(null)
  const faceOn = useRef<() => void>(undefined)
  // once the model is in (status), and whenever the choice changes
  useEffect(() => {
    live.current?.setGhost(ghostCables)
  }, [ghostCables, status])
  // made once: a new handle is handed the whole patch again, which would take a cable out of the hand
  useImperativeHandle(
    handle,
    () => ({
      setPatch: (patch) => (live.current ? live.current.setPatch(patch) : (pending.current = patch)),
      setLeds: (levels) => live.current?.setLeds(levels),
      faceOn: () => faceOn.current?.(),
    }),
    []
  )

  useEffect(() => {
    const el = mount.current
    if (!el) return
    let disposed = false

    // the downloads first, so they overlap with setting the scene up
    const draco = new DRACOLoader().setDecoderPath('/draco/')
    draco.preload()
    const loading = new GLTFLoader().setDRACOLoader(draco).loadAsync('/model/l-amb.glb')

    const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, powerPreference: 'high-performance' })
    const quality = isTouchDevice() ? LITE : FULL
    const fullRatio = Math.min(window.devicePixelRatio, quality.pixelRatio)
    const movingRatio = Math.min(fullRatio, quality.movingPixelRatio)
    renderer.setPixelRatio(fullRatio)
    // The frosted trims and LEDs blur what is behind them anyway: a reduced copy of the scene is enough for them.
    // That copy keeps the same size in pixels at either pixel ratio, or the frosting would change when a run starts.
    renderer.transmissionResolutionScale = quality.frosting
    renderer.toneMapping = THREE.NeutralToneMapping
    renderer.toneMappingExposure = 0.9
    renderer.shadowMap.enabled = true
    const canvas = renderer.domElement
    el.appendChild(canvas)

    const scene = new THREE.Scene()
    // no background: the canvas is clear where the model is not, and the page's mountain photo shows through
    const envMap = studioEnvironment(renderer)
    scene.environment = envMap
    scene.environmentIntensity = ENV_INTENSITY

    const camera = new THREE.PerspectiveCamera(20, 1, 0.05, 20)
    camera.layers.enableAll()
    const controls = new OrbitControls(camera, canvas)
    controls.enableDamping = true
    controls.dampingFactor = 0.08
    controls.enablePan = false
    controls.maxPolarAngle = THREE.MathUtils.degToRad(88)
    controls.target.set(0, 0.03, 0)
    // narrow windows: pull back so the instrument's width still fits
    const fit = () => Math.max(1, 1.25 / camera.aspect)

    // Direct light. The render's key is a 1.1 m soft box: a grid of shadow-casting lights spread over it stands in
    // for its penumbra. The fill, from the viewer's right and front, casts no shadow and keeps the sides from going dark.
    const lightRig = new THREE.Group()
    scene.add(lightRig)
    const keyOffsets: number[][] = []
    const grid = quality.keyGrid
    for (let a = 0; a < grid; a++)
      for (let b = 0; b < grid; b++)
        keyOffsets.push([(a / (grid - 1) - 0.5) * 2 * KEY_SPREAD, (b / (grid - 1) - 0.5) * 2 * KEY_SPREAD])
    const keys = keyOffsets.map(([jx, jz]) => {
      const key = new THREE.DirectionalLight(new THREE.Color().setRGB(...KEY_TINT), KEY_INTENSITY / keyOffsets.length)
      key.position.set(KEY_POS[0] + jx, KEY_POS[1], KEY_POS[2] + jz)
      key.castShadow = true
      key.shadow.mapSize.set(quality.shadowMap, quality.shadowMap)
      const sc = key.shadow.camera
      sc.left = sc.bottom = -0.28
      sc.right = sc.top = 0.28
      sc.near = 0.5
      sc.far = 2.4
      key.shadow.bias = -0.0003
      key.shadow.normalBias = 0.0005
      key.shadow.radius = 2.5
      key.shadow.autoUpdate = false // only when the studio turns or something on the panel moves
      lightRig.add(key)
      return key
    })
    const fill = new THREE.DirectionalLight(new THREE.Color().setRGB(...FILL_TINT), FILL_INTENSITY)
    fill.position.set(0.95, 0.45, 0.9)
    lightRig.add(fill)
    const updateShadows = () => keys.forEach((k) => (k.shadow.needsUpdate = true))
    const halo = quality.sceneHalo ? createHalo(renderer, scene, camera, keys) : null
    if (halo) el.style.filter = 'none'

    // no floor: the synth floats in front of the photo, and a shadow cast on thin air would look wrong

    // ------------------------------------------------------------ render on demand
    // A frame is requested only when something changed; while the orbit is still easing, controls.update() keeps
    // reporting changes, which keeps the frames coming. Idle, nothing runs.
    // Frames while the view is orbiting or zooming are drawn at a lower pixel ratio; once nothing has changed for a
    // moment, one full-resolution frame replaces them. Turning a knob keeps the full ratio: with the view still,
    // the drop in sharpness shows.
    let raf = 0
    let dirty = false
    let rest = 0
    let moving = false // the view, as opposed to a knob
    let patchbay: ReturnType<typeof createPatchbay> = null
    let lastFrame = 0
    let ledsDrawn = 0
    let outlineChanged = true // the synth's outline on screen: the halo is to be drawn again
    const draw = () => {
      if (halo && outlineChanged) halo.update()
      outlineChanged = false
      renderer.render(scene, camera)
    }
    /** true if it changed anything */
    const setRatio = (ratio: number) => {
      if (renderer.getPixelRatio() === ratio) return false
      renderer.transmissionResolutionScale = (quality.frosting * fullRatio) / ratio
      renderer.setPixelRatio(ratio)
      return true
    }
    // The entrance animation, while it runs. It moves the camera only until the user takes hold of the view
    // (a press or the wheel): from then on the view is theirs, and only the synth's rise plays out. The rise is
    // the view (camera and orbit centre together) coming down from `lift` above its place: on screen that is the
    // synth coming up, and the synth itself stays where the lights and their shadow maps are aimed.
    let intro: { start: number; camera: boolean } | null = null
    let lift = 0
    const introPose = (t: number, moveCamera: boolean) => {
      const left = Math.pow(1 - t, 4) // what is left of the move: eases out, settling slowly
      const rise = INTRO_DROP * left - lift
      lift += rise
      controls.target.y += rise
      if (moveCamera)
        camera.position
          .setFromSphericalCoords(
            OPENING_DISTANCE * fit() * (1 + INTRO_PULL_BACK * left),
            OPENING_POLAR + INTRO_TILT * left,
            OPENING_AZIMUTH + INTRO_TURN * left
          )
          .add(controls.target)
      else camera.position.y += rise
    }
    // The move to the face-on view, while it runs: from where the camera was, around the orbit centre.
    let facing: { start: number; from: THREE.Spherical } | null = null
    const takeView = () => {
      if (intro) intro.camera = false
      facing = null
    }
    const facePose = (from: THREE.Spherical, t: number) => {
      const reach = 2 * Math.tan(THREE.MathUtils.degToRad(camera.fov / 2))
      const distance = THREE.MathUtils.clamp(
        Math.max(FACE_SIZE[0] / (reach * camera.aspect * FACE_FILL[0]), FACE_SIZE[1] / (reach * FACE_FILL[1])),
        controls.minDistance,
        controls.maxDistance
      )
      const eased = t * t * (3 - 2 * t)
      camera.position
        .setFromSphericalCoords(
          THREE.MathUtils.lerp(from.radius, distance, eased),
          THREE.MathUtils.lerp(from.phi, FACE_POLAR, eased),
          from.theta * (1 - eased)
        )
        .add(controls.target)
    }
    faceOn.current = () => {
      takeView()
      const from = new THREE.Spherical().setFromVector3(camera.position.clone().sub(controls.target))
      const still = window.matchMedia('(prefers-reduced-motion: reduce)').matches
      facing = { start: still ? -Infinity : performance.now(), from }
      invalidate()
    }
    const frame = () => {
      raf = 0
      const now = performance.now()
      let again = false
      if (intro) {
        const t = (now - intro.start) / INTRO_MS
        introPose(t < INTRO_DONE ? t : 1, intro.camera)
        dirty = true
        if (t < INTRO_DONE) again = true
        else intro = null
      }
      if (facing) {
        const t = Math.min((now - facing.start) / FACE_MS, 1)
        facePose(facing.from, t)
        dirty = true
        if (t < 1) again = true
        else facing = null
      }
      if (again) raf = requestAnimationFrame(frame)
      // patch leads swing on after their plugs: they keep the frames coming until they have settled
      if (patchbay?.settle(Math.min((now - lastFrame) / 1000, 1 / 30))) redraw()
      lastFrame = now
      controls.update()
      if (!dirty) return
      dirty = false
      if (moving) setRatio(movingRatio)
      draw()
    }
    /** the view moved: the full-resolution frame waits until it has rested (frames for the LEDs do not put it off) */
    const viewMoved = () => {
      moving = true
      outlineChanged = true
      clearTimeout(rest)
      rest = window.setTimeout(() => {
        moving = false
        if (setRatio(fullRatio)) draw() // at once: resizing the canvas clears it
      }, REST_DELAY)
    }
    const invalidate = () => {
      dirty = true
      if (!raf) raf = requestAnimationFrame(frame)
    }
    /** something on the panel moved */
    const redraw = () => {
      updateShadows()
      outlineChanged = true
      invalidate()
    }
    // the studio stays put relative to the viewer, as in the renders: orbiting turns the synth under fixed lights,
    // so the shading and the cast shadows move across it
    let studioAz = NaN
    const turnStudio = () => {
      const az = controls.getAzimuthalAngle()
      if (az === studioAz) return
      studioAz = az
      lightRig.rotation.y = az
      scene.environmentRotation.y = az
      for (const m of metals) m.envMapRotation.y = az
      updateShadows()
    }
    controls.addEventListener('change', () => {
      viewMoved()
      turnStudio()
      invalidate()
    })

    const resize = () => {
      const w = el.clientWidth
      const h = el.clientHeight
      if (!w || !h) return
      renderer.setSize(w, h)
      halo?.resize(w, h)
      outlineChanged = true
      camera.aspect = w / h
      controls.minDistance = MIN_DISTANCE * fit()
      controls.maxDistance = MAX_DISTANCE * fit()
      camera.updateProjectionMatrix()
      invalidate()
    }
    const ro = new ResizeObserver(resize)
    ro.observe(el)

    // ------------------------------------------------------------ model
    const spillShape = new THREE.PlaneGeometry(LED_SPILL_SIZE, LED_SPILL_SIZE)
    const spillMap = spillTexture()
    const pickable: THREE.Object3D[] = []
    const metals: THREE.MeshStandardMaterial[] = []
    const textures = new THREE.TextureLoader()
    // textures still downloading (null: one that failed): nothing is shown before they are all in
    const arriving: Promise<THREE.Texture | null>[] = []
    /** a data texture from public/model, in glTF's texture coordinates; single-channel ones are read from .r only */
    const dataTexture = (file: string, { red = false, anisotropy = renderer.capabilities.getMaxAnisotropy() } = {}) => {
      let t!: THREE.Texture
      arriving.push(
        new Promise((done) => {
          t = textures.load(`/model/${file}`, done, undefined, () => done(null))
        })
      )
      t.flipY = false
      t.colorSpace = THREE.NoColorSpace
      t.anisotropy = anisotropy
      if (red) t.format = THREE.RedFormat // a quarter of the GPU memory of RGBA
      return t
    }
    loading
      .then((gltf) => {
        if (disposed) return
        draco.dispose() // the decoder's workers are not needed again
        const model = gltf.scene
        const done = new Set<THREE.Material>()
        const bores: THREE.Object3D[] = [] // the jacks, for patching
        let plug: THREE.Mesh | undefined // the one plug the model carries, copied for every cable end
        const named = new Map<string, Control>()
        const leds: { material: THREE.MeshStandardMaterial; lit: THREE.Color; glow: number }[][] = LEDS.map(() => [])
        const spills: THREE.Mesh<THREE.PlaneGeometry, THREE.MeshBasicMaterial>[] = []
        model.traverse((o) => {
          const mesh = o as THREE.Mesh
          if (!mesh.isMesh) return
          if (mesh.userData.jack) bores.push(mesh)
          if (mesh.userData.kind === 'plug') plug = mesh
          mesh.receiveShadow = true
          mesh.castShadow = !mesh.userData.noShadow
          const kind = CONTROL_KINDS[mesh.userData.kind]
          const { px, py } = mesh.userData
          if (kind) {
            const control: Control = {
              id: nameAt(CONTROLS, px, py) ?? '',
              kind,
              object: mesh,
              value: kind.read(mesh),
              momentary: !!mesh.userData.momentary,
            }
            mesh.userData.control = control
            pickable.push(mesh)
            named.set(control.id, control)
          }

          const mat = mesh.material as THREE.MeshPhysicalMaterial
          if (done.has(mat)) return
          done.add(mat)
          const { line, print: ink, mask, ao, decal, grain: grainStrength, shade, thickness, tint } = mat.userData
          const parts: ShaderPart[] = []
          if (grainStrength) parts.push(grain(grainStrength)) // powder coat
          if (shade) parts.push(SHADES[shade])
          if (line) parts.push(pointerLine(line))
          if (ink) {
            // the printed top face
            mat.map = dataTexture(mask, { red: true })
            // baked in Blender: the soft shade the knobs and jacks leave on the panel
            mat.aoMap = dataTexture(ao, { red: true, anisotropy: 4 })
            mat.aoMapIntensity = 1.5
            parts.push(print(ink))
          }
          if (parts.length) patch(mat, OBJECT_SPACE, ...parts)
          if (decal) {
            // print on the back plate, a quad 0.03 mm off it: keep it from fighting the plate for depth
            mat.alphaMap = dataTexture(mask)
            mat.transparent = true
            mat.depthWrite = false
            mat.polygonOffset = true
            mat.polygonOffsetFactor = -2
            mat.polygonOffsetUnits = -2
          }
          if (mat.metalness > 0.5) {
            mat.envMap = envMap
            mat.envMapIntensity = METAL_ENV_INTENSITY
            metals.push(mat)
          }
          // frosted translucent plastic (three.js draws the opaque scene once more to refract it): thickness in
          // mm, the part's own units; the trims carry a touch of smoke so the white pointer on top stands out
          if (thickness) mat.thickness = thickness
          if (tint) mat.color.setRGB(tint[0], tint[1], tint[2])
        })
        // each LED gets its own copy of its two materials (lens and die), dark until it is lit
        model.traverse((o) => {
          const mesh = o as THREE.Mesh
          const [, shape, die] = /^(r?led)(_core)?$/.exec(mesh.userData.kind ?? '') ?? []
          const led = shape ? indexAt(LEDS, mesh.userData.px, mesh.userData.py) : -1
          if (led < 0) return
          const material = (mesh.material as THREE.MeshStandardMaterial).clone()
          material.emissive.copy(die ? LED_DIE_GLOW : LED_GLOW)
          material.emissiveIntensity = 0
          material.toneMapped = false
          const lit = die ? LED_GLOW.clone().lerp(material.color, 0.3) : material.color.clone()
          material.color.copy(lit).multiplyScalar(LED_OFF)
          mesh.material = material
          mesh.userData.led = true
          leds[led].push({ material, lit, glow: die ? LED_DIE : LED_LENS })
          if (die) return
          // its light on the panel: a soft blue patch lying on the surface round it
          const spill = new THREE.Mesh(
            spillShape,
            new THREE.MeshBasicMaterial({
              map: spillMap,
              color: LED_SPILL,
              transparent: true,
              opacity: 0,
              depthWrite: false,
              toneMapped: false,
            })
          )
          spill.rotation.x = -Math.PI / 2
          spill.position.set(mesh.position.x, 0.2, mesh.position.z)
          spill.visible = false
          spill.layers.set(HALO_LAYER)
          spill.userData.led = true
          spills[led] = spill
          mesh.parent?.add(spill) // not visited by this traverse, which took its count of children already
        })

        // The fixed hardware (nuts, bushings, screws, jack bodies, feet: most of the meshes) is merged. Held back:
        // the controls and what rides on them, and materials that are layered or shaded in the part's own space.
        if (plug) patchbay = createPatchbay(bores, plug)
        plug?.removeFromParent()
        const moves = (o: THREE.Object3D | null): boolean => !!o && (!!o.userData.control || moves(o.parent))
        mergeStatic(model, (mesh) => {
          const mat = mesh.material as THREE.MeshPhysicalMaterial
          return moves(mesh) || mesh.userData.led || mat.userData.decal || mat.userData.patched || mat.transmission > 0
        })

        const setPatch = (patch: HardwarePatch) => {
          for (const [id, value] of Object.entries(patch.controls)) {
            const control = named.get(id)
            if (!control) continue
            control.value = value
            control.kind.write(control.object, value)
          }
          patchbay?.patch(patch.cables)
          redraw()
        }
        live.current = {
          setPatch,
          setGhost(on) {
            if (patchbay?.setGhost(on)) invalidate()
          },
          setLeds(levels) {
            // going dark (null) is never skipped
            if (quality.ledInterval && levels) {
              const now = performance.now()
              if (now - ledsDrawn < quality.ledInterval) return
              ledsDrawn = now
            }
            let changed = false
            leds.forEach((parts, i) => {
              const level = !levels ? 0 : i < STEP_LEDS ? levels[i] : +(levels[STEP_LEDS] === i - STEP_LEDS)
              for (const { material, lit, glow } of parts) {
                if (Math.abs(material.emissiveIntensity - level * glow) < 0.004 * glow) continue
                material.emissiveIntensity = level * glow
                material.color.copy(lit).multiplyScalar(LED_OFF + (LED_ON - LED_OFF) * level)
                changed = true
              }
              const spill = spills[i]
              if (spill) {
                spill.material.opacity = LED_SPILL_OPACITY * level
                spill.visible = level > 0.01
              }
            })
            if (changed) invalidate()
          },
        }
        if (pending.current) setPatch(pending.current)
        pending.current = null

        // centre it over the origin, feet on the floor
        const box = new THREE.Box3().setFromObject(model)
        const c = box.getCenter(new THREE.Vector3())
        model.position.set(-c.x, -box.min.y, -c.z)
        model.traverse((o) => {
          const frosted = ((o as THREE.Mesh).material as THREE.MeshPhysicalMaterial | undefined)?.transmission
          if (frosted) o.layers.set(FROSTED_LAYER)
        })
        scene.add(model)

        // Nothing is shown until it can be shown whole: every texture downloaded and on the GPU, every shader
        // compiled, and one frame drawn while the canvas is still invisible. Then the canvas fades in on the
        // entrance, which ends on the opening view.
        const still = window.matchMedia('(prefers-reduced-motion: reduce)').matches
        introPose(still ? 1 : 0, true)
        controls.update()
        return Promise.all(arriving)
          .then((loaded) => {
            if (disposed) return
            for (const t of loaded) if (t) renderer.initTexture(t)
            return renderer.compileAsync(scene, camera)
          })
          .then(() => {
            if (disposed) return
            turnStudio()
            updateShadows()
            moving = false
            draw()
            if (!still) {
              intro = { start: performance.now(), camera: true }
              invalidate()
            }
            setStatus('ready')
          })
      })
      .catch((err) => {
        console.error('L-AMB model failed to load', err)
        if (!disposed) setStatus('error')
      })

    // ------------------------------------------------------------ turning knobs, pressing switches, patching
    const ray = new THREE.Raycaster()
    ray.layers.enableAll()
    const ptr = new THREE.Vector2()
    const aim = (e: PointerEvent) => {
      const r = canvas.getBoundingClientRect()
      ptr.set(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1)
      ray.setFromCamera(ptr, camera)
    }
    /** the control under the pointer; leaves `ray` aimed there */
    const hit = (e: PointerEvent): Control | null => {
      aim(e)
      const first = ray.intersectObjects(pickable, false)[0]
      return first ? (first.object.userData.control as Control) : null
    }
    /** the user's doing: the control is set and the page is told */
    const setValue = (c: Control, v: number) => {
      c.kind.write(c.object, v)
      redraw()
      const value = c.kind.drag ? c.kind.read(c.object) : v // as it settled: the sequence switch has detents
      if (value === c.value) return
      c.value = value
      handlers.current.onControl?.(c.id, value)
    }
    /** what the pressed pointer is doing: turning or pressing a control, or carrying a plug. One at a time. */
    let gesture: { move(e: PointerEvent): void; end(): void } | null = null
    let pointer = 0 // the id of the pointer whose gesture it is: other fingers are ignored meanwhile
    const workControl = (control: Control, e: PointerEvent): typeof gesture => {
      const y = e.clientY
      const start = control.value
      let moved = false
      if (control.momentary) setValue(control, 1)
      return {
        move(e) {
          const dy = y - e.clientY
          if (Math.abs(dy) > 3) moved = true
          if (control.kind.drag) setValue(control, THREE.MathUtils.clamp(start + dy / 220, 0, 1))
        },
        end() {
          if (control.momentary) setValue(control, 0)
          else if (!moved && !control.kind.drag) setValue(control, control.value ? 0 : 1)
        },
      }
    }
    const carryPlug = (bay: NonNullable<typeof patchbay>, jack: Jack, e: PointerEvent): typeof gesture => {
      const move = (e: PointerEvent) => {
        aim(e)
        const { refused, changed } = bay.carry(ray.ray)
        canvas.style.cursor = refused ? 'not-allowed' : 'grabbing'
        if (changed) redraw()
      }
      const tell = () => handlers.current.onCables?.(bay.patched())
      const lifted = !!jack.cable
      bay.grab(jack)
      if (lifted) tell() // a plug pulled out: that connection is gone already
      move(e)
      return {
        move,
        end() {
          bay.drop()
          canvas.style.cursor = ''
          redraw()
          tell()
        },
      }
    }
    /** the jack under the pointer that `aim` or `hit` last took, if a cable may start there */
    const openJack = () => {
      const jack = patchbay?.jackAt(ray.ray)
      return jack && !jack.closed ? jack : null
    }
    const down = (e: PointerEvent) => {
      takeView()
      if (gesture) return
      const control = hit(e)
      const jack = control ? null : openJack()
      if (control) gesture = workControl(control, e)
      else if (jack) gesture = carryPlug(patchbay!, jack, e)
      else return
      pointer = e.pointerId
      controls.enabled = false
      canvas.setPointerCapture(pointer)
    }
    const move = (e: PointerEvent) => {
      if (gesture) {
        if (e.pointerId === pointer) gesture.move(e)
      } else if (e.pointerType === 'mouse' && !e.buttons) {
        // hover cursor; not while a button is held, which is an orbit drag
        canvas.style.cursor = hit(e)?.kind.cursor ?? (openJack() ? 'pointer' : '')
        if (patchbay?.brush(ray.ray, e.timeStamp / 1000)) redraw()
      }
    }
    const leave = () => {
      if (!gesture && patchbay?.brush(null, 0)) redraw()
    }
    const up = (e: PointerEvent) => {
      if (!gesture || e.pointerId !== pointer) return
      gesture.end()
      gesture = null
      controls.enabled = true
      canvas.releasePointerCapture(pointer)
    }
    canvas.addEventListener('pointerdown', down, { capture: true })
    canvas.addEventListener('pointermove', move)
    canvas.addEventListener('pointerup', up)
    canvas.addEventListener('wheel', takeView, { capture: true, passive: true })
    canvas.addEventListener('pointercancel', up)
    canvas.addEventListener('pointerleave', leave)

    resize()

    return () => {
      disposed = true
      cancelAnimationFrame(raf)
      clearTimeout(rest)
      ro.disconnect()
      canvas.removeEventListener('pointerdown', down, { capture: true })
      canvas.removeEventListener('pointermove', move)
      canvas.removeEventListener('pointerup', up)
      canvas.removeEventListener('wheel', takeView, { capture: true })
      canvas.removeEventListener('pointercancel', up)
      canvas.removeEventListener('pointerleave', leave)
      live.current = null
      spillMap.dispose()
      controls.dispose()
      draco.dispose()
      patchbay?.dispose()
      halo?.dispose()
      disposeMeshes(scene)
      envMap.dispose()
      renderer.dispose()
      canvas.remove()
    }
  }, [])

  return (
    <div className={styles.viewer}>
      <div ref={mount} className={status === 'ready' ? `${styles.canvas} ${styles.shown}` : styles.canvas} />
      {status === 'error' && <p className={styles.status}>the 3D model could not be loaded</p>}
    </div>
  )
}
