import { redirect } from 'next/navigation'

// the 3D model is now a view of the instrument itself
export default function ModelPage() {
  redirect('/?view=3d')
}
