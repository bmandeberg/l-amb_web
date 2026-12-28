import type { Metadata } from 'next'
import { preload } from 'react-dom'
import ModelViewer from '@/components/ModelViewer'

export const metadata: Metadata = {
  title: 'L-AMB 3D',
  description: 'Interactive 3D model of the L-AMB synthesizer',
}

export default function ModelPage() {
  // The two large textures (written by build_scene.py --gltf). The viewer only learns their names from the model,
  // so without this they would start downloading after it has arrived. Same request mode as three's image loader.
  preload('/model/print-top.png', { as: 'image', crossOrigin: 'anonymous' })
  preload('/model/ao-top.jpg', { as: 'image', crossOrigin: 'anonymous' })
  return <ModelViewer />
}
