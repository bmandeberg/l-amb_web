// The hardware view's factory sounds, seeded into a new visitor's preset library: the first is what the view
// opens on when the visitor has no patch of their own.

import type { Preset } from '@/util/presets'
import { DEFAULT_CONTROLS, HardwarePatch } from './panel'

export const HARDWARE_PRESETS: Preset<HardwarePatch>[] = [
  {
    // the sequence plays all four voices (out 1 straight to voice B, out 2 through the multiple to the rest),
    // and envelope A, fired by LFO A, opens the filter
    id: 'factory-rain-racer',
    name: 'Rain Racer',
    patch: {
      controls: {
        ...DEFAULT_CONTROLS,
        dlfo_a_f: 0.883,
        dlfo_b_f: 0.388,
        dlfo_c_f: 0.252,
        dlfo_a_pwm: 0,
        dlfo_b_pwm: 0.5,
        dlfo_c_pwm: 0.5,
        dlfo_a_wave: 1,
        dlfo_b_wave: 1,
        dlfo_c_wave: 1,
        lfo_a_rate: 0,
        lfo_b_rate: 0.162,
        vco_a_f: 0.533,
        vco_b_f: 0.683,
        vco_c_f: 0.8,
        vco_d_f: 0.417,
        vco_a_freq_amt: 1,
        vco_b_freq_amt: 0.79,
        vco_c_freq_amt: 0.785,
        vco_d_freq_amt: 0.82,
        vco_a_shape: 0.976,
        vco_b_shape: 0.728,
        vco_c_shape: 0.261,
        vco_d_shape: 0.388,
        root: 0,
        scale: 0.938,
        env_atk: 0,
        env_rel: 0.46,
        lpf_cv_amt: 0.725,
        clip: 1,
        drive: 0.459,
        lpf: 0.323,
        reso: 0.751,
        delay: 0.578,
        time: 0.619,
        fb: 0.855,
        volume: 0.868,
        seq_style: 0.571,
        glide: 0,
        step_1: 0.281,
        step_2: 0.642,
        step_3: 0.53,
        step_4: 0.603,
        step_5: 0.716,
        step_6: 0.263,
        step_7: 0.66,
        step_8: 0.552,
      },
      // the shortest leads that make these six connections
      cables: [
        ['seq_out_1', 'vco_b_freq'],
        ['seq_out_2', 'mult_3'],
        ['mult_2', 'vco_a_freq'],
        ['mult_4', 'vco_c_freq'],
        ['mult_1', 'vco_d_freq'],
        ['env_a', 'lpf_cv'],
      ],
    },
  },
]

export const defaultPatch = (): HardwarePatch => structuredClone(HARDWARE_PRESETS[0].patch)
