import { useEffect, useRef } from 'react'
import * as THREE from 'three'

function App() {
  const hostRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    const host = hostRef.current
    if (!host) return

    const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: false })
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2))
    renderer.setClearColor(0x0b0c10, 1)
    host.appendChild(renderer.domElement)

    const scene = new THREE.Scene()

    const camera = new THREE.PerspectiveCamera(55, 1, 0.1, 100)
    camera.position.set(0, 0.8, 3.2)

    const ambient = new THREE.AmbientLight(0xffffff, 0.35)
    scene.add(ambient)

    const key = new THREE.DirectionalLight(0xffffff, 1.2)
    key.position.set(3, 4, 2)
    scene.add(key)

    const ballGeo = new THREE.SphereGeometry(0.7, 48, 32)
    const ballMat = new THREE.MeshStandardMaterial({
      color: 0xe5e7eb,
      metalness: 0.15,
      roughness: 0.35,
    })
    const ball = new THREE.Mesh(ballGeo, ballMat)
    scene.add(ball)

    const resize = () => {
      const { width, height } = host.getBoundingClientRect()
      renderer.setSize(Math.max(1, Math.floor(width)), Math.max(1, Math.floor(height)), false)
      camera.aspect = width / Math.max(1, height)
      camera.updateProjectionMatrix()
    }
    resize()

    let raf = 0
    const clock = new THREE.Clock()
    const animate = () => {
      raf = window.requestAnimationFrame(animate)
      const t = clock.getElapsedTime()
      ball.rotation.y = t * 0.9
      ball.rotation.x = t * 0.35
      renderer.render(scene, camera)
    }
    animate()

    window.addEventListener('resize', resize, { passive: true })

    return () => {
      window.removeEventListener('resize', resize)
      window.cancelAnimationFrame(raf)

      ballGeo.dispose()
      ballMat.dispose()
      renderer.dispose()

      host.removeChild(renderer.domElement)
    }
  }, [])

  return <div ref={hostRef} style={{ width: '100%', height: '100%' }} />
}

export default App
