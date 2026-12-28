import Image from 'next/image'

// The two faces of the instrument as small icons in the page's pink: the tree mark from the logotype, and the
// hardware as a line drawing of the case in its true proportions (a wedge, seen from above its front right
// corner) with six knobs on its top face. The outline was projected from the case's dimensions.

const KNOBS = [
  'M13.25 7 13.52 6.47 13.5 5.93 13.19 5.45 12.63 5.11 11.92 4.96 11.16 5.03 10.46 5.3 9.94 5.73 9.67 6.26 9.7 6.8 10.01 7.28 10.56 7.62 11.28 7.77 12.04 7.7 12.73 7.43Z',
  'M18.35 8.96 18.62 8.43 18.6 7.89 18.29 7.41 17.73 7.07 17.02 6.92 16.26 6.99 15.57 7.26 15.04 7.69 14.77 8.22 14.8 8.76 15.11 9.24 15.66 9.58 16.38 9.73 17.14 9.66 17.83 9.4Z',
  'M23.45 10.93 23.72 10.4 23.7 9.85 23.39 9.37 22.83 9.03 22.12 8.89 21.36 8.95 20.67 9.22 20.15 9.65 19.88 10.18 19.9 10.73 20.21 11.21 20.77 11.55 21.48 11.69 22.24 11.63 22.93 11.36Z',
  'M9.89 11.08 10.16 10.55 10.14 10.01 9.83 9.53 9.27 9.19 8.56 9.04 7.8 9.11 7.1 9.38 6.58 9.81 6.31 10.34 6.34 10.88 6.65 11.36 7.2 11.7 7.92 11.85 8.68 11.78 9.37 11.51Z',
  'M14.99 13.05 15.26 12.52 15.24 11.97 14.93 11.49 14.37 11.15 13.66 11 12.9 11.07 12.21 11.34 11.68 11.77 11.41 12.3 11.44 12.85 11.75 13.33 12.3 13.66 13.02 13.81 13.78 13.75 14.47 13.48Z',
  'M20.09 15.01 20.36 14.48 20.34 13.93 20.03 13.45 19.47 13.12 18.76 12.97 18 13.03 17.31 13.3 16.79 13.73 16.52 14.26 16.54 14.81 16.85 15.29 17.41 15.63 18.12 15.78 18.88 15.71 19.57 15.44Z',
]

export default function ViewIcon({ view, height = 21 }: { view: 'tree' | '3d'; height?: number }) {
  if (view === 'tree')
    return <Image src="/tree-icon.png" alt="Tree view" width={(height * 170) / 96} height={height} draggable="false" />
  return (
    <svg
      width={(height * 30) / 24.06}
      height={height}
      viewBox="0 0 30 24.06"
      aria-hidden="true"
      fill="none"
      stroke="var(--secondary-color)"
      strokeWidth={1}
      strokeLinejoin="round"
      strokeLinecap="round">
      {/* top face, front face, right side */}
      <path d="M1 12.62 19.43 19.71 29 8.09 10.57 1Z" />
      <path d="M1 12.62v3.35l18.43 7.09v-3.35M19.43 23.06 29 13.63V8.09" />
      {KNOBS.map((d) => (
        <path key={d} d={d} strokeWidth={0.8} />
      ))}
    </svg>
  )
}
