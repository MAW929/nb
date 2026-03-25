import * as THREE from 'three'
import RAPIER from '@dimforge/rapier3d-compat'
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js'
import { InputManager } from './input'
import { clamp, damp, randRange } from './util'
import type { GameConfig, GamePublicApi, HudState, TeamId } from './types'

type Player = {
  id: number
  team: TeamId
  isHuman: boolean
  yaw: number
  pitch: number
  basisForward: THREE.Vector3
  basisRight: THREE.Vector3
  surfacePos: THREE.Vector3 // position on ellipsoid surface
  vel: THREE.Vector3
  mesh: THREE.Object3D
  canPassAt: number
  holdingSun: boolean
  isJumping: boolean
  jumpTime: number
  jumpHeight: number
}

type Planet = {
  mesh: THREE.Mesh
  vel: THREE.Vector3
  holderId: number | null
  heldForSec: number
}

type SunItem = {
  id: number
  mesh: THREE.Mesh
  vel: THREE.Vector3
  holderId: number | null
  alive: boolean
  light: THREE.PointLight
}

export class NullballGame implements GamePublicApi {
  private readonly host: HTMLElement
  private readonly config: GameConfig
  private readonly arenaHalf: THREE.Vector3
  private readonly arenaCornerRadius: number

  private readonly renderer: THREE.WebGLRenderer
  private readonly scene3: THREE.Scene
  private readonly camera: THREE.PerspectiveCamera
  private readonly clock = new THREE.Clock()
  private readonly gltf = new GLTFLoader()

  private modelAlien: THREE.Object3D | null = null
  private modelAstronautA: THREE.Object3D | null = null
  private modelAstronautB: THREE.Object3D | null = null

  private arenaGroup: THREE.Group | null = null
  private particlePoints: THREE.Points | null = null
  private planetLight: THREE.PointLight | null = null
  private teamTextureA: THREE.CanvasTexture | null = null
  private teamTextureB: THREE.CanvasTexture | null = null
  private ballTexture: THREE.CanvasTexture | null = null
  private sunTexture: THREE.CanvasTexture | null = null

  // Rapier physics
  private rapierWorld: RAPIER.World | null = null
  private planetBody: RAPIER.RigidBody | null = null

  private readonly input: InputManager
  private raf = 0
  private paused = false
  private initialized = false
  private controlledPlayerId = 0
  private controlledLane: 0 | 1 | 2 = 1

  private players: Player[] = []
  private planet!: Planet
  private suns: SunItem[] = []
  private nextSunId = 1
  private sunSpawnAt = 0
  private pendingPassTargetId: number | null = null
  private pendingPassTimeSec = 0
  private activeShot:
    | {
        team: TeamId
        target: THREE.Object3D
        power: number
        willScore: boolean
        orbitTimeSec: number
        orbitDurationSec: number
        orbitAngle: number
        orbitRadius: number
        orbitDir: number
      }
    | null = null
  private cameraTarget = new THREE.Vector3()
  private formationStabilizeSec = 0

  private running = true
  private timeLeftSec: number
  private score: [number, number] = [0, 0]
  private possessionTeam: TeamId | null = null
  private possessionGauge01 = 0
  private message: string | null =
    'Click to lock mouse. WASD move. U pass/pickup SUN. I shoot/throw SUN.'

  private goalA!: THREE.Object3D
  private goalB!: THREE.Object3D

  constructor(host: HTMLElement, config?: Partial<GameConfig>) {
    this.host = host
    this.config = {
      matchDurationSec: 180,
      // More Rocket League-like proportions
      arenaHalfExtents: { x: 14, y: 7, z: 20 },
      arenaCornerRadius: 4.8,
      playerRadius: 0.7,
      playerSpeed: 8.5,
      passRange: 8,
      passCooldownSec: 0.35,
      destabilizeHoldSec: 6.5,
      gaugeBuildPerSec: 0.05,
      gaugeDecayPerSec: 0.03,
      sunSpawnIntervalSec: 3.0,
      sunMaxCount: 5,
      ...config,
    }
    this.arenaHalf = new THREE.Vector3(
      this.config.arenaHalfExtents.x,
      this.config.arenaHalfExtents.y,
      this.config.arenaHalfExtents.z,
    )
    this.arenaCornerRadius = this.config.arenaCornerRadius

    this.timeLeftSec = this.config.matchDurationSec

    this.renderer = new THREE.WebGLRenderer({ antialias: true, alpha: false })
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2))
    this.renderer.setClearColor(0x0b0c10, 1)
    this.renderer.outputColorSpace = THREE.SRGBColorSpace
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping
    this.renderer.toneMappingExposure = 2.15

    this.scene3 = new THREE.Scene()
    this.scene3.fog = new THREE.FogExp2(0x05060a, 0.03)

    this.camera = new THREE.PerspectiveCamera(60, 1, 0.1, 300)
    this.camera.position.set(0, 6, 22)

    this.input = new InputManager(this.renderer.domElement)

    this.buildScene()

    // Physics init is async for Rapier; start game once ready.
    RAPIER.init().then(() => {
      // Use real gravity so loose-ball rebounds/falls feel natural.
      this.rapierWorld = new RAPIER.World({ x: 0, y: -14.5, z: 0 })
      this.buildArenaPhysics()
      this.loadModels().then(() => {
        this.spawnEntities()
      })
    })

    this.host.appendChild(this.renderer.domElement)
    this.resize()
    window.addEventListener('resize', this.resize, { passive: true })

    this.loop = this.loop.bind(this)
    this.resize = this.resize.bind(this)
    this.loop()
  }

  rendererDomElement() {
    return this.renderer.domElement
  }

  scene() {
    return this.scene3
  }

  dispose() {
    window.removeEventListener('resize', this.resize)
    window.cancelAnimationFrame(this.raf)
    this.input.dispose()

    this.scene3.traverse((obj) => {
      const mesh = obj as THREE.Mesh
      if (mesh.geometry) mesh.geometry.dispose?.()
      if (Array.isArray(mesh.material)) mesh.material.forEach((m) => m.dispose?.())
      else (mesh.material as THREE.Material | undefined)?.dispose?.()
    })

    this.renderer.dispose()
    this.host.removeChild(this.renderer.domElement)
  }

  setPaused(paused: boolean) {
    this.paused = paused
  }

  resetMatch() {
    if (!this.initialized) return
    this.score = [0, 0]
    this.timeLeftSec = this.config.matchDurationSec
    this.running = true
    this.possessionGauge01 = 0
    this.message = 'Match reset. Planet starts in your hands.'

    // reset positions and planet
    for (let i = 0; i < this.players.length; i++) {
      const p = this.players[i]
      p.vel.set(0, 0, 0)
      p.surfacePos.copy(this.spawnPointOnFloor(p.team, i % 3))
      {
        const nP = this.arenaNormalAt(p.surfacePos)
        const worldFwd = new THREE.Vector3(0, 0, -1)
        p.basisForward = this.safeTangent(worldFwd.sub(nP.clone().multiplyScalar(worldFwd.dot(nP))))
        p.basisRight = this.safeTangent(new THREE.Vector3().crossVectors(p.basisForward, nP))
      }
      p.isJumping = false
      p.jumpTime = 0
      p.jumpHeight = 0
    }
    const human = this.players[0]
    const n = this.arenaNormalAt(human.surfacePos)
    this.planet.holderId = human.id
    this.planet.heldForSec = 0
    this.planet.vel.set(0, 0, 0)
    this.planet.mesh.position.copy(human.surfacePos).addScaledVector(n, 2.2)
    this.possessionTeam = human.team
    this.suns.forEach((s) => (s.alive = false))
    this.suns = []
    this.sunSpawnAt = 0
    this.pendingPassTargetId = null
    this.pendingPassTimeSec = 0
    this.activeShot = null
  }

  getHudState(): HudState {
    if (!this.initialized || !this.planet) {
      return {
        running: false,
        timeLeftSec: this.config.matchDurationSec,
        score: this.score,
        possessionTeam: null,
        possessionGauge01: 0,
        destabilizeLeftSec: null,
        message: this.message,
      }
    }
    return {
      running: this.running,
      timeLeftSec: this.timeLeftSec,
      score: this.score,
      possessionTeam: this.possessionTeam,
      possessionGauge01: this.possessionGauge01,
      destabilizeLeftSec:
        this.planet.holderId === null
          ? null
          : Math.max(0, this.config.destabilizeHoldSec - this.planet.heldForSec),
      message: this.message,
    }
  }

  private buildScene() {
    this.applyCosmicSkybox()

    const ambient = new THREE.AmbientLight(0xffffff, 0.95)
    this.scene3.add(ambient)

    const hemi = new THREE.HemisphereLight(0xcfe9ff, 0x25102f, 1.25)
    this.scene3.add(hemi)

    const key = new THREE.DirectionalLight(0xd7efff, 2.35)
    key.position.set(20, 24, 12)
    this.scene3.add(key)

    const rim = new THREE.DirectionalLight(0xffa0ff, 1.05)
    rim.position.set(-18, -10, -22)
    this.scene3.add(rim)

    // Big fill light so gameplay is always readable
    const fill = new THREE.PointLight(0xffffff, 35, 200)
    fill.position.set(0, this.arenaHalf.y * 0.6, 0)
    this.scene3.add(fill)

    // Arena: Rocket League–style rounded rectangle (visual approximation)
    this.arenaGroup = new THREE.Group()
    this.scene3.add(this.arenaGroup)

    const arenaGeo = new THREE.BoxGeometry(this.arenaHalf.x * 2, this.arenaHalf.y * 2, this.arenaHalf.z * 2, 1, 1, 1)
    const arenaMat = new THREE.MeshStandardMaterial({
      color: 0x202636,
      emissive: 0x0f1a33,
      emissiveIntensity: 0.95,
      metalness: 0.2,
      roughness: 0.85,
      transparent: true,
      opacity: 0.28,
    })
    const arena = new THREE.Mesh(arenaGeo, arenaMat)
    this.arenaGroup.add(arena)

    const edges = new THREE.LineSegments(
      new THREE.EdgesGeometry(arenaGeo, 18),
      new THREE.LineBasicMaterial({ color: 0x9db6ff, transparent: true, opacity: 0.55 }),
    )
    this.arenaGroup.add(edges)

    // Neon “court” grid on the midplane for readability
    const grid = new THREE.GridHelper(this.arenaHalf.x * 2, 20, 0x66ccff, 0x334a66)
    grid.position.y = -this.arenaHalf.y + 0.02
    ;(grid.material as THREE.Material).transparent = true
    ;(grid.material as THREE.Material).opacity = 0.55
    this.arenaGroup.add(grid)

    // Halfcourt line (z=0)
    const halfLineGeo = new THREE.BufferGeometry().setFromPoints([
      new THREE.Vector3(-this.arenaHalf.x, -this.arenaHalf.y + 0.03, 0),
      new THREE.Vector3(this.arenaHalf.x, -this.arenaHalf.y + 0.03, 0),
    ])
    const halfLine = new THREE.Line(halfLineGeo, new THREE.LineBasicMaterial({ color: 0xffdd55, transparent: true, opacity: 0.75 }))
    this.arenaGroup.add(halfLine)

    const stars = new THREE.BufferGeometry()
    const starCount = 900
    const positions = new Float32Array(starCount * 3)
    for (let i = 0; i < starCount; i++) {
      const r = randRange(60, 150)
      const dir = new THREE.Vector3(randRange(-1, 1), randRange(-1, 1), randRange(-1, 1)).normalize()
      positions[i * 3 + 0] = dir.x * r
      positions[i * 3 + 1] = dir.y * r
      positions[i * 3 + 2] = dir.z * r
    }
    stars.setAttribute('position', new THREE.BufferAttribute(positions, 3))
    const starsMat = new THREE.PointsMaterial({ color: 0xaab2ff, size: 0.08, sizeAttenuation: true, transparent: true, opacity: 0.8 })
    this.scene3.add(new THREE.Points(stars, starsMat))

    // Goals: opposing black holes along +Z and -Z
    this.goalA = this.makeGoal(0x55aaff)
    this.goalA.position.set(0, 0, this.arenaHalf.z - 1.0)
    this.goalA.rotation.y = Math.PI
    this.scene3.add(this.goalA)

    this.goalB = this.makeGoal(0xff55cc)
    this.goalB.position.set(0, 0, -this.arenaHalf.z + 1.0)
    this.scene3.add(this.goalB)

    // Goal lights to ensure visibility and focus
    const goalLightA = new THREE.PointLight(0x55aaff, 55, 120)
    goalLightA.position.copy(this.goalA.position).add(new THREE.Vector3(0, 0, -3))
    this.scene3.add(goalLightA)

    const goalLightB = new THREE.PointLight(0xff55cc, 55, 120)
    goalLightB.position.copy(this.goalB.position).add(new THREE.Vector3(0, 0, 3))
    this.scene3.add(goalLightB)

    // Floating “cosmic dust” particles inside arena volume
    this.particlePoints = this.makeArenaParticles()
    this.scene3.add(this.particlePoints)
  }

  private makeArenaParticles() {
    const count = 900
    const geo = new THREE.BufferGeometry()
    const pos = new Float32Array(count * 3)
    for (let i = 0; i < count; i++) {
      pos[i * 3 + 0] = randRange(-this.arenaHalf.x * 0.95, this.arenaHalf.x * 0.95)
      pos[i * 3 + 1] = randRange(-this.arenaHalf.y * 0.95, this.arenaHalf.y * 0.95)
      pos[i * 3 + 2] = randRange(-this.arenaHalf.z * 0.95, this.arenaHalf.z * 0.95)
    }
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3))
    const mat = new THREE.PointsMaterial({
      color: 0xbad7ff,
      size: 0.06,
      transparent: true,
      opacity: 0.35,
      depthWrite: false,
    })
    return new THREE.Points(geo, mat)
  }

  private makeStripedTexture(c1: string, c2: string) {
    const size = 128
    const canvas = document.createElement('canvas')
    canvas.width = size
    canvas.height = size
    const ctx = canvas.getContext('2d')
    if (!ctx) return null
    ctx.fillStyle = c1
    ctx.fillRect(0, 0, size, size)
    ctx.fillStyle = c2
    for (let y = -size; y < size * 2; y += 18) {
      ctx.fillRect(0, y, size, 8)
    }
    const tex = new THREE.CanvasTexture(canvas)
    tex.colorSpace = THREE.SRGBColorSpace
    tex.wrapS = THREE.RepeatWrapping
    tex.wrapT = THREE.RepeatWrapping
    tex.repeat.set(2, 2)
    return tex
  }

  private makeDotsTexture(base: string, dot: string) {
    const size = 128
    const canvas = document.createElement('canvas')
    canvas.width = size
    canvas.height = size
    const ctx = canvas.getContext('2d')
    if (!ctx) return null
    ctx.fillStyle = base
    ctx.fillRect(0, 0, size, size)
    ctx.fillStyle = dot
    for (let y = 12; y < size; y += 24) {
      for (let x = 12; x < size; x += 24) {
        ctx.beginPath()
        ctx.arc(x, y, 4.5, 0, Math.PI * 2)
        ctx.fill()
      }
    }
    const tex = new THREE.CanvasTexture(canvas)
    tex.colorSpace = THREE.SRGBColorSpace
    tex.wrapS = THREE.RepeatWrapping
    tex.wrapT = THREE.RepeatWrapping
    tex.repeat.set(2, 2)
    return tex
  }

  private applyCosmicSkybox() {
    // Procedural “cosmic” background so the game isn’t pitch black.
    const size = 1024
    const canvas = document.createElement('canvas')
    canvas.width = size
    canvas.height = size
    const ctx = canvas.getContext('2d')
    if (!ctx) return

    // Base gradient
    const g = ctx.createRadialGradient(size * 0.35, size * 0.35, size * 0.1, size * 0.5, size * 0.5, size * 0.75)
    g.addColorStop(0, '#253a66')
    g.addColorStop(0.45, '#111a33')
    g.addColorStop(1, '#080a12')
    ctx.fillStyle = g
    ctx.fillRect(0, 0, size, size)

    // Nebula blobs
    const blobs = [
      { x: 0.25, y: 0.55, r: 0.32, c: 'rgba(140, 90, 255, 0.16)' },
      { x: 0.62, y: 0.35, r: 0.28, c: 'rgba(80, 200, 255, 0.14)' },
      { x: 0.75, y: 0.7, r: 0.22, c: 'rgba(255, 120, 200, 0.10)' },
    ]
    for (const b of blobs) {
      const gg = ctx.createRadialGradient(size * b.x, size * b.y, size * 0.02, size * b.x, size * b.y, size * b.r)
      gg.addColorStop(0, b.c)
      gg.addColorStop(1, 'rgba(0,0,0,0)')
      ctx.fillStyle = gg
      ctx.fillRect(0, 0, size, size)
    }

    // Stars
    const starCount = 2200
    for (let i = 0; i < starCount; i++) {
      const x = Math.random() * size
      const y = Math.random() * size
      const bright = Math.random()
      const r = bright > 0.985 ? 1.7 : bright > 0.94 ? 1.1 : 0.7
      const a = bright > 0.985 ? 0.95 : bright > 0.94 ? 0.65 : 0.35
      ctx.fillStyle = `rgba(235,245,255,${a})`
      ctx.beginPath()
      ctx.arc(x, y, r, 0, Math.PI * 2)
      ctx.fill()
    }

    const tex = new THREE.CanvasTexture(canvas)
    tex.colorSpace = THREE.SRGBColorSpace
    tex.wrapS = THREE.RepeatWrapping
    tex.wrapT = THREE.ClampToEdgeWrapping
    tex.repeat.set(2, 1)

    this.scene3.background = tex
    // Keep fog but make it less crushing
    this.scene3.fog = new THREE.FogExp2(0x111a33, 0.012)
    // Also lift the clear color a bit so edges never go to pure black
    this.renderer.setClearColor(0x111a33, 1)
  }

  private buildArenaPhysics() {
    if (!this.rapierWorld) return
    const hx = this.arenaHalf.x
    const hy = this.arenaHalf.y
    const hz = this.arenaHalf.z
    const wallThickness = 1

    const make = (d: RAPIER.ColliderDesc) => {
      this.rapierWorld!.createCollider(d.setRestitution(0.7).setFriction(0.35))
    }

    // Axis-aligned “stadium box” colliders (we’ll add real rounded corners next)
    make(RAPIER.ColliderDesc.cuboid(hx, hy, wallThickness).setTranslation(0, 0, hz + wallThickness))
    make(RAPIER.ColliderDesc.cuboid(hx, hy, wallThickness).setTranslation(0, 0, -hz - wallThickness))
    make(RAPIER.ColliderDesc.cuboid(wallThickness, hy, hz).setTranslation(hx + wallThickness, 0, 0))
    make(RAPIER.ColliderDesc.cuboid(wallThickness, hy, hz).setTranslation(-hx - wallThickness, 0, 0))
    make(RAPIER.ColliderDesc.cuboid(hx, wallThickness, hz).setTranslation(0, -hy - wallThickness, 0).setFriction(0.9))
    make(RAPIER.ColliderDesc.cuboid(hx, wallThickness, hz).setTranslation(0, hy + wallThickness, 0).setFriction(0.9))
  }

  private async loadModels() {
    const [alien, aA, aB] = await Promise.all([
      this.loadGltf('/assets/models/alien.glb'),
      this.loadGltf('/assets/models/astronautA.glb'),
      this.loadGltf('/assets/models/astronautB.glb'),
    ])
    this.modelAlien = alien
    this.modelAstronautA = aA
    this.modelAstronautB = aB
  }

  private loadGltf(url: string) {
    return new Promise<THREE.Object3D>((resolve, reject) => {
      this.gltf.load(
        url,
        (g) => resolve(g.scene),
        undefined,
        (e) => reject(e),
      )
    })
  }

  private makeGoal(color: number) {
    const group = new THREE.Group()

    const ringGeo = new THREE.TorusGeometry(2.4, 0.14, 12, 64)
    const ringMat = new THREE.MeshStandardMaterial({ color, emissive: color, emissiveIntensity: 0.55, metalness: 0.2, roughness: 0.3 })
    const ring = new THREE.Mesh(ringGeo, ringMat)
    ring.rotation.x = Math.PI / 2
    group.add(ring)

    const holeGeo = new THREE.SphereGeometry(1.2, 32, 16)
    const holeMat = new THREE.MeshStandardMaterial({ color: 0x050509, emissive: 0x000000, metalness: 0.0, roughness: 1.0 })
    const hole = new THREE.Mesh(holeGeo, holeMat)
    group.add(hole)

    return group
  }

  private spawnEntities() {
    this.teamTextureA = this.makeStripedTexture('#7cd8ff', '#1f8fff')
    this.teamTextureB = this.makeStripedTexture('#ffd28a', '#ff7a1f')
    this.ballTexture = this.makeDotsTexture('#7eff9a', '#1dbf53')
    this.sunTexture = this.makeDotsTexture('#ffe28a', '#ff9800')

    // Players
    const mkPlayer = (id: number, team: TeamId, isHuman: boolean, angle: number): Player => {
      const base =
        team === 0
          ? (this.modelAstronautA ?? this.modelAstronautB ?? this.modelAlien)
          : (this.modelAlien ?? this.modelAstronautB ?? this.modelAstronautA)
      const mesh = (base ? base.clone(true) : new THREE.Mesh(new THREE.CapsuleGeometry(this.config.playerRadius, 1.05, 6, 12))) as THREE.Object3D
      mesh.scale.setScalar(1.15)
      mesh.traverse((obj) => {
        const m = obj as THREE.Mesh
        if (!('isMesh' in m) || !(m as any).isMesh) return
        const mat = (m as THREE.Mesh).material
        const tune = (material: THREE.Material) => {
          const std = (material as THREE.MeshStandardMaterial).clone()
          ;(m as THREE.Mesh).material = std
          if ('emissive' in std) {
            std.emissive = new THREE.Color(team === 0 ? 0x2aa6ff : 0xff6a00)
            std.emissiveIntensity = 0.65
          }
          if ('color' in std) {
            std.color = new THREE.Color(team === 0 ? 0x9fe0ff : 0xffd3a1)
          }
          std.map = team === 0 ? this.teamTextureA : this.teamTextureB
          std.needsUpdate = true
          if ('roughness' in std) std.roughness = 0.5
          if ('metalness' in std) std.metalness = 0.05
        }
        if (Array.isArray(mat)) mat.forEach(tune)
        else if (mat) tune(mat)
      })
      // Team marker ring for quick readability.
      const ring = new THREE.Mesh(
        new THREE.TorusGeometry(0.95, 0.06, 10, 24),
        new THREE.MeshBasicMaterial({
          color: team === 0 ? 0x32b8ff : 0xff8a1f,
          transparent: true,
          opacity: 0.9,
        }),
      )
      ring.rotation.x = Math.PI / 2
      ring.position.y = 1.9
      mesh.add(ring)
      this.scene3.add(mesh)

      const pos = this.spawnPointOnFloor(team, id % 3)
      const n = this.arenaNormalAt(pos)
      const worldFwd = new THREE.Vector3(0, 0, -1)
      const basisForward = this.safeTangent(worldFwd.sub(n.clone().multiplyScalar(worldFwd.dot(n))))
      const basisRight = this.safeTangent(new THREE.Vector3().crossVectors(basisForward, n))
      return {
        id,
        team,
        isHuman,
        yaw: angle + Math.PI,
        pitch: 0,
        basisForward,
        basisRight,
        surfacePos: pos,
        vel: new THREE.Vector3(),
        mesh,
        canPassAt: 0,
        holdingSun: false,
        isJumping: false,
        jumpTime: 0,
        jumpHeight: 0,
      }
    }

    this.players = [
      mkPlayer(0, 0, true, 0.0),
      mkPlayer(1, 0, false, 1.8),
      mkPlayer(2, 0, false, -1.8),
    ]

    // Planet (same size as suns but unique shape + green color)
    const planetObj = new THREE.Group()
    const core = new THREE.Mesh(
      new THREE.SphereGeometry(0.46, 20, 12),
      new THREE.MeshStandardMaterial({
        color: 0x8cff9e,
        emissive: 0x24d85b,
        emissiveIntensity: 1.35,
        metalness: 0.05,
        roughness: 0.35,
        map: this.ballTexture ?? undefined,
      }),
    )
    const ring = new THREE.Mesh(
      new THREE.TorusGeometry(0.72, 0.05, 10, 28),
      new THREE.MeshBasicMaterial({ color: 0x29ff73, transparent: true, opacity: 0.9 }),
    )
    ring.rotation.x = Math.PI / 2.4
    planetObj.add(core)
    planetObj.add(ring)
    const planetMesh = core as unknown as THREE.Mesh
    this.scene3.add(planetMesh)
    this.planet = { mesh: planetMesh, vel: new THREE.Vector3(), holderId: null, heldForSec: 0 }
    this.planetLight = new THREE.PointLight(0x5cff8f, 36, 52)
    this.scene3.add(this.planetLight)

    if (!this.rapierWorld) return

    const rbDesc = RAPIER.RigidBodyDesc.dynamic()
      .setCanSleep(false)
      .setCcdEnabled(true)
      .setLinearDamping(0.32)
      .setAngularDamping(0.55)
    const body = this.rapierWorld.createRigidBody(rbDesc)
    this.rapierWorld.createCollider(
      RAPIER.ColliderDesc.ball(0.55).setRestitution(0.46).setFriction(0.62),
      body,
    )
    this.planetBody = body
    // Start with human holding the planet
    const human = this.players[0]
    const n = this.arenaNormalAt(human.surfacePos)
    const startPos = new THREE.Vector3().copy(human.surfacePos).addScaledVector(n, 2.2)
    this.planet.mesh.position.copy(startPos)
    this.planet.vel.set(0, 0, 0)
    this.planet.holderId = human.id
    this.planet.heldForSec = 0
    this.possessionTeam = human.team
    this.message = 'Planet secured. Move with WASD, U to pass/pickup, I to shoot/throw.'

    // keep Rapier body in sync
    if (this.planetBody) {
      this.planetBody.setTranslation(startPos, true)
      this.planetBody.setLinvel({ x: 0, y: 0, z: 0 }, true)
    }
    if (this.planetLight) this.planetLight.position.copy(startPos)

    this.initialized = true
  }

  private resize = () => {
    const rect = this.host.getBoundingClientRect()
    const w = Math.max(1, Math.floor(rect.width))
    const h = Math.max(1, Math.floor(rect.height))
    this.renderer.setSize(w, h, false)
    this.camera.aspect = w / Math.max(1, h)
    this.camera.updateProjectionMatrix()
  }

  private loop() {
    this.raf = window.requestAnimationFrame(this.loop)
    if (this.paused) return

    const dt = clamp(this.clock.getDelta(), 0, 0.033)
    if (this.rapierWorld && this.initialized) {
      this.step(dt)
    }
    this.renderer.render(this.scene3, this.camera)
  }

  private step(dt: number) {
    if (this.running) {
      this.timeLeftSec = Math.max(0, this.timeLeftSec - dt)
      if (this.timeLeftSec <= 0) {
        this.running = false
        this.message = 'Time! Press R to reset (not wired yet).'
      }
    }

    // possession gauge logic
    const holder = this.planet.holderId === null ? null : this.players[this.planet.holderId]
    // Keep possession team sticky while ball is loose so passes don't zero gauge.
    const newPossessionTeam: TeamId | null = holder ? holder.team : this.possessionTeam
    if (newPossessionTeam !== this.possessionTeam) {
      this.possessionTeam = newPossessionTeam
      this.possessionGauge01 = 0
    }
    if (holder && this.possessionTeam !== null) {
      this.possessionGauge01 = clamp(this.possessionGauge01 + this.config.gaugeBuildPerSec * dt, 0, 1)
    } else {
      // Slight decay while loose to keep pressure without wiping pass chains.
      this.possessionGauge01 = clamp(this.possessionGauge01 - this.config.gaugeDecayPerSec * dt, 0, 1)
    }

    this.updatePlayers(dt)

    // Step Rapier world for ball/wall interactions
    this.rapierWorld!.timestep = dt
    this.rapierWorld!.step()

    this.updatePlanet(dt)
    this.updateSuns(dt)
    this.spawnSuns(dt)
    this.stepCosmicTheme(dt)
    this.updateCamera(dt)
  }

  private stepCosmicTheme(dt: number) {
    if (this.particlePoints) {
      const arr = this.particlePoints.geometry.getAttribute('position') as THREE.BufferAttribute
      for (let i = 0; i < arr.count; i++) {
        const z = arr.getZ(i) + dt * 0.35
        arr.setZ(i, z > this.arenaHalf.z ? -this.arenaHalf.z : z)
      }
      arr.needsUpdate = true
    }
  }

  private updatePlayers(dt: number) {
    const human = this.players[this.controlledPlayerId] ?? this.players[0]
    const input = this.input.snapshot()
    if (this.formationStabilizeSec > 0) {
      this.formationStabilizeSec = Math.max(0, this.formationStabilizeSec - dt)
    }

    if (input.jumpPressed && !human.isJumping) {
      human.isJumping = true
      human.jumpTime = 0
    }

    // movement desired (tangent to surface at current position)
    const move = new THREE.Vector3(input.moveX, 0, input.moveY)
    if (move.lengthSq() > 1e-6) move.normalize()

    // Floor-only controls: movement is always camera-relative on XZ.
    const camForward = new THREE.Vector3(0, 0, -1).applyQuaternion(this.camera.quaternion)
    camForward.y = 0
    const fwdT = this.safeTangent(camForward)
    const right = this.safeTangent(new THREE.Vector3().crossVectors(fwdT, new THREE.Vector3(0, 1, 0)))

    const desired = new THREE.Vector3()
      .addScaledVector(right, move.x)
      .addScaledVector(fwdT, move.z)
      .normalize()
      .multiplyScalar(this.config.playerSpeed)

    human.vel.x = damp(human.vel.x, desired.x, 12, dt)
    human.vel.y = damp(human.vel.y, desired.y, 12, dt)
    human.vel.z = damp(human.vel.z, desired.z, 12, dt)

    // abilities (MVP placeholders)
    const now = performance.now() / 1000
    if (input.passPressed && now >= human.canPassAt) {
      human.canPassAt = now + this.config.passCooldownSec
      if (this.planet.holderId === human.id) {
        this.passPlanet(human)
      } else {
        this.tryPickupSun(human)
      }
    }

    if (input.throwPressed) {
      if (this.planet.holderId === human.id) {
        const shotDir = fwdT.clone()
        this.shootPlanet(human, shotDir)
      } else {
        this.tryThrowSun(human)
      }
    }

    // Offense practice AI: maintain lane formation unless ball is loose.
    if (this.formationStabilizeSec > 0) {
      for (const p of this.players) {
        if (p.id === this.controlledPlayerId) continue
        p.vel.x = damp(p.vel.x, 0, 10, dt)
        p.vel.y = 0
        p.vel.z = damp(p.vel.z, 0, 10, dt)
      }
    } else {
      const laneTargets = this.computeOffenseLaneTargets()
      for (const p of this.players) {
        if (p.id === this.controlledPlayerId) continue
        const t = laneTargets.get(p.id)
        this.stepBot(p, dt, t ?? p.surfacePos)
      }
    }

    // integrate positions on floor plane
    for (const p of this.players) {
      p.surfacePos.addScaledVector(p.vel, dt)
      p.surfacePos.y = this.floorY()
      p.surfacePos.x = clamp(p.surfacePos.x, -this.arenaHalf.x + 0.8, this.arenaHalf.x - 0.8)
      p.surfacePos.z = clamp(p.surfacePos.z, -this.arenaHalf.z + 0.8, this.arenaHalf.z - 0.8)
      if (p.isJumping) {
        const duration = 0.6
        p.jumpTime += dt
        if (p.jumpTime >= duration) {
          p.isJumping = false
          p.jumpTime = 0
          p.jumpHeight = 0
        } else {
          const phase = p.jumpTime / duration
          // simple hop: sin curve
          p.jumpHeight = Math.sin(Math.PI * phase) * 1.6
        }
      } else {
        p.jumpHeight = 0
      }
      this.orientPlayerMesh(p)
    }
  }

  private stepBot(p: Player, dt: number, targetPos: THREE.Vector3) {
    // If ball is loose, nearest player should go for it.
    if (this.planet.holderId === null) {
      const ballPos = this.planet.mesh.position
      // Add small role-based offset so bots don't stack/collide on same point.
      const roleOffsetX = p.id % 2 === 0 ? -0.9 : 0.9
      const targetX = ballPos.x + roleOffsetX
      const toBall = new THREE.Vector3(targetX - p.surfacePos.x, 0, ballPos.z - p.surfacePos.z)
      const desired = toBall.lengthSq() > 1e-6 ? toBall.normalize().multiplyScalar(this.config.playerSpeed * 0.85) : toBall
      p.vel.x = damp(p.vel.x, desired.x, 7.5, dt)
      p.vel.y = 0
      p.vel.z = damp(p.vel.z, desired.z, 7.5, dt)

      const d = p.surfacePos.distanceTo(this.planet.mesh.position)
      if (d < 1.5) this.pickupPlanet(p)
      return
    }

    // Otherwise, hold formation.
    const to = new THREE.Vector3(targetPos.x - p.surfacePos.x, 0, targetPos.z - p.surfacePos.z)
    // Deadzone prevents micro jitter when already in-lane.
    if (to.lengthSq() < 0.45 * 0.45) {
      p.vel.x = damp(p.vel.x, 0, 10, dt)
      p.vel.y = 0
      p.vel.z = damp(p.vel.z, 0, 10, dt)
      return
    }
    const desired = to.lengthSq() > 1e-6 ? to.normalize().multiplyScalar(this.config.playerSpeed * 0.65) : to

    p.vel.x = damp(p.vel.x, desired.x, 6.5, dt)
    p.vel.y = 0
    p.vel.z = damp(p.vel.z, desired.z, 6.5, dt)
  }

  private orientPlayerMesh(p: Player) {
    const offset = p.jumpHeight
    p.mesh.position.set(p.surfacePos.x, this.floorY() + offset, p.surfacePos.z)
    if (p.vel.lengthSq() > 0.001) {
      const yaw = Math.atan2(p.vel.x, p.vel.z)
      p.mesh.rotation.set(0, yaw, 0)
    } else {
      p.mesh.rotation.set(0, p.mesh.rotation.y, 0)
    }
  }

  private updatePlanet(dt: number) {
    if (this.planet.holderId !== null) {
      const holder = this.players[this.planet.holderId]
      this.planet.heldForSec += dt
      const yaw = holder.mesh.rotation.y
      const fwd = new THREE.Vector3(Math.sin(yaw), 0, Math.cos(yaw))
      this.planet.mesh.position.set(
        holder.surfacePos.x + fwd.x * 0.9,
        this.floorY() + 2.0,
        holder.surfacePos.z + fwd.z * 0.9,
      )

       // keep Rapier body attached to holder
       if (this.planetBody) {
         this.planetBody.setTranslation(this.planet.mesh.position, true)
         this.planetBody.setLinvel({ x: 0, y: 0, z: 0 }, true)
       }
      if (this.planetLight) this.planetLight.position.copy(this.planet.mesh.position)

      if (this.planet.heldForSec >= this.config.destabilizeHoldSec) {
        this.handleDestabilizeTurnover(holder.team)
        return
      }

      return
    }

    if (this.pendingPassTimeSec > 0) {
      this.pendingPassTimeSec = Math.max(0, this.pendingPassTimeSec - dt)
    }

    // Use Rapier body for position / bounce
    if (this.planetBody) {
      const t = this.planetBody.translation()
      this.planet.mesh.position.set(t.x, t.y, t.z)
      const v = this.planetBody.linvel()
      this.planet.vel.set(v.x, v.y, v.z)
      if (this.planetLight) this.planetLight.position.copy(this.planet.mesh.position)
      // Hard constraint: never allow ball outside arena volume.
      const beforeX = this.planet.mesh.position.x
      const beforeY = this.planet.mesh.position.y
      const beforeZ = this.planet.mesh.position.z
      this.constrainToArenaVolume(this.planet.mesh.position, this.planet.vel, 0.75)
      if (
        this.planet.mesh.position.x !== beforeX ||
        this.planet.mesh.position.y !== beforeY ||
        this.planet.mesh.position.z !== beforeZ
      ) {
        this.planetBody.setTranslation(this.planet.mesh.position, true)
        this.planetBody.setLinvel({ x: this.planet.vel.x, y: this.planet.vel.y, z: this.planet.vel.z }, true)
        if (this.planetLight) this.planetLight.position.copy(this.planet.mesh.position)
      }
    } else {
      this.planet.mesh.position.addScaledVector(this.planet.vel, dt)
      this.planet.vel.multiplyScalar(0.996)
      this.constrainToArenaVolume(this.planet.mesh.position, this.planet.vel, 0.55)
    }

    // Shot behavior around black holes: deterministic orbit, then score or escape.
    if (this.activeShot) {
      const center = new THREE.Vector3().setFromMatrixPosition(this.activeShot.target.matrixWorld)
      this.activeShot.orbitTimeSec += dt
      const t = clamp(this.activeShot.orbitTimeSec / this.activeShot.orbitDurationSec, 0, 1)
      const omega = (2.7 + this.activeShot.power * 2.2) * this.activeShot.orbitDir
      this.activeShot.orbitAngle += omega * dt

      if (this.activeShot.willScore) {
        // Spiral inward late in orbit.
        const pull = t < 0.45 ? 0 : 2.3 + this.activeShot.power * 2.4
        this.activeShot.orbitRadius = Math.max(0.75, this.activeShot.orbitRadius - pull * dt)
      } else {
        // Misses orbit for a bit, then drift outward and break.
        const out = t < 0.65 ? 0.0 : 2.2 + (1 - this.activeShot.power) * 2.0
        this.activeShot.orbitRadius = Math.min(7.2, this.activeShot.orbitRadius + out * dt)
      }

      const px = center.x + Math.cos(this.activeShot.orbitAngle) * this.activeShot.orbitRadius
      const pz = center.z + Math.sin(this.activeShot.orbitAngle) * this.activeShot.orbitRadius
      // Orbit directly around black hole center plane.
      this.planet.mesh.position.set(px, center.y, pz)
      const tangentVel = new THREE.Vector3(
        -Math.sin(this.activeShot.orbitAngle) * omega * this.activeShot.orbitRadius,
        0,
        Math.cos(this.activeShot.orbitAngle) * omega * this.activeShot.orbitRadius,
      )
      this.planet.vel.copy(tangentVel)

      if (this.planetBody) {
        this.planetBody.setTranslation(this.planet.mesh.position, true)
        this.planetBody.setLinvel({ x: tangentVel.x, y: 0, z: tangentVel.z }, true)
      }
      if (this.planetLight) this.planetLight.position.copy(this.planet.mesh.position)

      if (this.activeShot.willScore && this.activeShot.orbitRadius <= 0.95) {
        this.handleScore(this.activeShot.team)
        this.activeShot = null
        return
      }
      // Full gauge shot should always resolve as a score even if radius
      // threshold wasn't crossed due frame timing.
      if (this.activeShot.willScore && this.activeShot.power >= 0.985 && this.activeShot.orbitTimeSec >= this.activeShot.orbitDurationSec) {
        this.handleScore(this.activeShot.team)
        this.activeShot = null
        return
      }
      if (!this.activeShot.willScore && this.activeShot.orbitRadius >= 6.8) {
        // Miss resolved: hand back to normal physics with current velocity.
        this.activeShot = null
      }
    }

    // pickup by proximity
    if (this.pendingPassTargetId !== null) {
      const target = this.players.find((p) => p.id === this.pendingPassTargetId)
      if (target) {
        // Assisted pass: gently steer ball toward receiver and prioritize their catch.
        const to = new THREE.Vector3().subVectors(target.surfacePos, this.planet.mesh.position)
        to.y = 0
        if (to.lengthSq() > 1e-6) {
          const dir = to.normalize()
          const assistVel = dir.multiplyScalar(16)
          this.planet.vel.lerp(assistVel, 0.16)
          if (this.planetBody) {
            this.planetBody.setLinvel(
              { x: this.planet.vel.x, y: this.planet.vel.y, z: this.planet.vel.z },
              true,
            )
          }
        }
        if (target.surfacePos.distanceTo(this.planet.mesh.position) < 1.5 || this.pendingPassTimeSec <= 0) {
          this.pickupPlanet(target)
          return
        }
      }
    }

    for (const p of this.players) {
      if (p.surfacePos.distanceTo(this.planet.mesh.position) < 1.35) {
        this.pickupPlanet(p)
        break
      }
    }

    this.checkGoal()
  }

  private updateSuns(dt: number) {
    for (const s of this.suns) {
      if (!s.alive) continue
      if (s.holderId !== null) {
        const holder = this.players[s.holderId]
        s.mesh.position.set(holder.surfacePos.x, this.floorY() + 1.7, holder.surfacePos.z)
        s.light.position.copy(s.mesh.position)
        s.vel.set(0, 0, 0)
        continue
      }

      s.mesh.position.addScaledVector(s.vel, dt)
      s.vel.multiplyScalar(0.985)
      s.mesh.position.y = this.floorY() + 0.55
      s.mesh.position.x = clamp(s.mesh.position.x, -this.arenaHalf.x + 0.6, this.arenaHalf.x - 0.6)
      s.mesh.position.z = clamp(s.mesh.position.z, -this.arenaHalf.z + 0.6, this.arenaHalf.z - 0.6)
      s.light.position.copy(s.mesh.position)

      // hit detection (knockdown = drop planet)
      for (const p of this.players) {
        const d = p.surfacePos.distanceTo(s.mesh.position)
        if (d < 1.2) {
          s.alive = false
          s.mesh.visible = false
          s.light.visible = false
          if (this.planet.holderId === p.id) {
            this.dropPlanetWithImpulse(p, new THREE.Vector3().subVectors(p.surfacePos, s.mesh.position).normalize().multiplyScalar(6))
            this.message = 'Hit! Planet dropped.'
          }
          break
        }
      }
    }
  }

  private spawnSuns(dt: number) {
    this.sunSpawnAt -= dt
    if (this.sunSpawnAt > 0) return
    this.sunSpawnAt = this.config.sunSpawnIntervalSec

    const aliveCount = this.suns.filter((s) => s.alive).length
    if (aliveCount >= this.config.sunMaxCount) return

    const geo = new THREE.IcosahedronGeometry(0.46, 0)
    const mat = new THREE.MeshStandardMaterial({
      color: 0xfff2a0,
      emissive: 0xffb100,
      emissiveIntensity: 2.0,
      metalness: 0.02,
      roughness: 0.25,
      map: this.sunTexture ?? undefined,
    })
    const mesh = new THREE.Mesh(geo, mat)
    const light = new THREE.PointLight(0xffc455, 14, 18)

    // Spawn near players so you can actually pick them up
    const near = this.players[Math.floor(Math.random() * this.players.length)]
    const offset = new THREE.Vector3(randRange(-3.5, 3.5), 0, randRange(-3.5, 3.5))
    mesh.position.set(
      clamp(near.surfacePos.x + offset.x, -this.arenaHalf.x + 0.6, this.arenaHalf.x - 0.6),
      this.floorY() + 0.55,
      clamp(near.surfacePos.z + offset.z, -this.arenaHalf.z + 0.6, this.arenaHalf.z - 0.6),
    )
    this.scene3.add(mesh)
    this.scene3.add(light)

    this.suns.push({ id: this.nextSunId++, mesh, vel: new THREE.Vector3(), holderId: null, alive: true, light })
  }

  private tryPickupSun(p: Player) {
    if (p.holdingSun) return
    let best: SunItem | null = null
    let bestD = Infinity
    for (const s of this.suns) {
      if (!s.alive || s.holderId !== null) continue
      const d = p.surfacePos.distanceTo(s.mesh.position)
      if (d < 2.6 && d < bestD) {
        best = s
        bestD = d
      }
    }
    if (!best) {
      this.message = 'No sun in range. Look for glowing yellow spheres, then press F.'
      return
    }
    best.holderId = p.id
    p.holdingSun = true
    this.message = 'Sun acquired.'
  }

  private tryThrowSun(p: Player) {
    if (!p.holdingSun) return
    const s = this.suns.find((x) => x.alive && x.holderId === p.id)
    if (!s) {
      p.holdingSun = false
      return
    }

    s.holderId = null
    p.holdingSun = false

    // throw along player's tangent forward basis
    const n = this.arenaNormalAt(p.surfacePos)
    const tangent = this.safeTangent(
      p.basisForward.clone().sub(n.multiplyScalar(p.basisForward.dot(n))),
    )
    s.vel.copy(tangent).multiplyScalar(16)
    this.message = 'Sun thrown.'
  }

  private passPlanet(p: Player) {
    const teammates = this.players.filter((x) => x.team === p.team && x.id !== p.id)
    let best: Player | null = null
    let bestD = Infinity
    for (const t of teammates) {
      const d = p.surfacePos.distanceTo(t.surfacePos)
      if (d < bestD) {
        bestD = d
        best = t
      }
    }
    if (!best || bestD > this.config.passRange) {
      this.message = 'No teammate in range.'
      return
    }

    // Visible pass travel: release ball and send toward teammate.
    const recv = best
    this.planet.holderId = null
    this.planet.heldForSec = 0
    const from = this.planet.mesh.position.clone()
    const to = new THREE.Vector3(recv.surfacePos.x, this.floorY() + 2.2, recv.surfacePos.z)
    const dir = new THREE.Vector3().subVectors(to, from).normalize()
    const passSpeed = 15.5
    this.planet.mesh.position.copy(from)
    this.planet.vel.copy(dir).multiplyScalar(passSpeed)
    this.pendingPassTargetId = recv.id
    this.pendingPassTimeSec = 1.1
    if (this.planetBody) {
      this.planetBody.setTranslation(from, true)
      this.planetBody.setLinvel({ x: this.planet.vel.x, y: this.planet.vel.y, z: this.planet.vel.z }, true)
    }
    this.message = `Pass sent → Player ${recv.id + 1}`
  }

  private shootPlanet(p: Player, aimTangent: THREE.Vector3) {
    const power = this.possessionGauge01
    const base = 12
    const extra = 10 * power
    const speed = base + extra

    this.planet.holderId = null
    this.planet.heldForSec = 0
    const goal = p.team === 0 ? this.goalB : this.goalA
    const goalPos = new THREE.Vector3().setFromMatrixPosition(goal.matrixWorld)
    const launchPos = new THREE.Vector3().copy(p.surfacePos).addScaledVector(aimTangent, 1.2)
    const dirToGoal = new THREE.Vector3().subVectors(goalPos, launchPos).normalize()
    this.planet.mesh.position.copy(launchPos)
    this.planet.vel.copy(dirToGoal).multiplyScalar(speed)
    const targetGoal = p.team === 0 ? this.goalB : this.goalA
    // Round-safe "full gauge" guarantee:
    // HUD may display 100% while raw float is slightly below 1.
    const fullGaugeThreshold = 0.985
    const guaranteed = power >= fullGaugeThreshold
    const willScore = guaranteed || Math.random() < power
    const orbitDurationSec = 0.55 + (1 - power) * 2.35
    const center = new THREE.Vector3().setFromMatrixPosition(targetGoal.matrixWorld)
    const rel = new THREE.Vector3(launchPos.x - center.x, 0, launchPos.z - center.z)
    const radius = clamp(rel.length(), 2.2, 5.8)
    const angle = Math.atan2(rel.z, rel.x)
    this.activeShot = {
      team: p.team,
      target: targetGoal,
      power,
      willScore,
      orbitTimeSec: 0,
      orbitDurationSec,
      orbitAngle: angle,
      orbitRadius: radius,
      orbitDir: Math.random() < 0.5 ? -1 : 1,
    }
    this.pendingPassTargetId = null
    this.pendingPassTimeSec = 0
    if (this.planetBody) {
      this.planetBody.setTranslation(launchPos, true)
      this.planetBody.setLinvel(
        { x: this.planet.vel.x, y: this.planet.vel.y, z: this.planet.vel.z },
        true,
      )
    }

    // shooting consumes gauge
    this.possessionGauge01 = clamp(this.possessionGauge01 - 0.55, 0, 1)
    this.message = power >= 0.98 ? 'POWER SHOT!' : 'Shot!'
  }

  private pickupPlanet(p: Player) {
    const wasLoose = this.planet.holderId === null
    this.planet.holderId = p.id
    this.planet.heldForSec = 0
    this.planet.vel.set(0, 0, 0)
    this.pendingPassTargetId = null
    this.pendingPassTimeSec = 0
    this.activeShot = null
    if (p.team === 0) {
      this.controlledPlayerId = p.id
    }
    if (wasLoose) {
      // Small settle window avoids teammate jitter right on catch.
      this.formationStabilizeSec = 0.16
      for (const pl of this.players) {
        if (pl.id !== p.id) {
          pl.vel.set(0, 0, 0)
        }
      }
    }
    this.message = p.isHuman ? 'Planet secured.' : this.message
  }

  private dropPlanetWithImpulse(p: Player, impulse: THREE.Vector3) {
    this.planet.holderId = null
    this.planet.heldForSec = 0
    this.planet.vel.copy(impulse)
    this.planet.mesh.position.copy(p.surfacePos)
    if (this.planetBody) {
      this.planetBody.setTranslation(this.planet.mesh.position, true)
      this.planetBody.setLinvel(
        { x: impulse.x, y: impulse.y, z: impulse.z },
        true,
      )
    }
    if (this.planetLight) this.planetLight.position.copy(this.planet.mesh.position)
  }

  private kickoffToTeam(team: TeamId) {
    // Reset players to floor lanes for a clean post-score restart.
    for (let i = 0; i < this.players.length; i++) {
      const p = this.players[i]
      p.vel.set(0, 0, 0)
      p.surfacePos.copy(this.spawnPointOnFloor(p.team, i % 3))
      p.jumpHeight = 0
      p.jumpTime = 0
      p.isJumping = false
      this.orientPlayerMesh(p)
    }

    const receiver = this.players.find((p) => p.team === team) ?? this.players[0]
    const n = this.arenaNormalAt(receiver.surfacePos)
    const pos = new THREE.Vector3().copy(receiver.surfacePos).addScaledVector(n, 2.2)

    this.planet.holderId = receiver.id
    this.planet.heldForSec = 0
    this.planet.vel.set(0, 0, 0)
    this.planet.mesh.position.copy(pos)
    if (this.planetBody) {
      this.planetBody.setTranslation(pos, true)
      this.planetBody.setLinvel({ x: 0, y: 0, z: 0 }, true)
    }
    if (this.planetLight) this.planetLight.position.copy(pos)

    this.controlledPlayerId = receiver.id
    this.possessionTeam = receiver.team
    this.activeShot = null
    this.pendingPassTargetId = null
    this.pendingPassTimeSec = 0
  }

  private handleScore(teamScoring: TeamId) {
    this.score[teamScoring]++
    this.message = teamScoring === 0 ? 'Team A scores!' : 'Team B scores!'
    // Offense-only playtest flow.
    this.kickoffToTeam(0)
    this.possessionGauge01 = 0
  }

  private handleDestabilizeTurnover(teamWithBall: TeamId) {
    // For offense testing with one team active: explode and drop to center floor.
    this.message = `Destabilized! Turnover from Team ${teamWithBall === 0 ? 'A' : 'B'}.`
    this.planet.holderId = null
    this.planet.heldForSec = 0
    this.possessionTeam = null
    this.possessionGauge01 = 0
    this.pendingPassTargetId = null
    this.pendingPassTimeSec = 0
    this.activeShot = null

    const pos = new THREE.Vector3(0, this.floorY() + 0.9, 0)
    this.planet.mesh.position.copy(pos)
    this.planet.vel.set(0, 0, 0)
    if (this.planetBody) {
      this.planetBody.setTranslation(pos, true)
      this.planetBody.setLinvel({ x: 0, y: 0, z: 0 }, true)
    }
    if (this.planetLight) this.planetLight.position.copy(pos)
  }

  private checkGoal() {
    const pos = this.planet.mesh.position
    const aPos = new THREE.Vector3().setFromMatrixPosition(this.goalA.matrixWorld)
    const bPos = new THREE.Vector3().setFromMatrixPosition(this.goalB.matrixWorld)

    // Offense-only scoring target: enemy black hole only.
    if (pos.distanceTo(bPos) < 1.15) {
      if (!this.activeShot || this.activeShot.willScore) {
        this.handleScore(0)
        return
      }
      // If this shot was determined to miss, force a bounce out.
      const out = new THREE.Vector3().subVectors(pos, bPos).normalize().multiplyScalar(12)
      this.planet.vel.copy(out)
      if (this.planetBody) this.planetBody.setLinvel({ x: out.x, y: out.y, z: out.z }, true)
      this.activeShot = null
    }

    // Ignore own-goal score events for offense practice.
    if (pos.distanceTo(aPos) < 1.15) {
      this.message = 'Own goal ignored in offense practice.'
      this.kickoffToTeam(0)
      this.possessionGauge01 = 0
      return
    }

    // Keep non-shot ball behavior purely normal physics.
  }

  private updateCamera(dt: number) {
    const rawTarget = this.planet?.mesh?.position ? this.planet.mesh.position : new THREE.Vector3(0, 0, 0)
    // Smooth look target to remove brief pass-catch camera shake.
    this.cameraTarget.lerp(rawTarget, 1 - Math.exp(-8 * dt))
    const target = this.cameraTarget

    // Broadcast camera: behind/above enemy goal (+Z), but only as far as needed
    // to frame the whole arena.
    const fov = (this.camera.fov * Math.PI) / 180
    const aspect = this.camera.aspect || 1

    // Fit a bounding sphere of the arena (slightly padded).
    const r = this.arenaHalf.length() * 1.05
    const fitByV = r / Math.sin(fov / 2)
    const hFov = 2 * Math.atan(Math.tan(fov / 2) * aspect)
    const fitByH = r / Math.sin(hFov / 2)
    const fitDist = Math.max(fitByV, fitByH)

    // Desired camera direction (from target) is from +Z and +Y.
    const dir = new THREE.Vector3(0, 0.55, 1).normalize()
    const desired = new THREE.Vector3().copy(target).addScaledVector(dir, fitDist)

    // Gentle lateral framing to keep action visible.
    desired.x += clamp(target.x * 0.1, -1.8, 1.8)

    this.camera.position.lerp(desired, 1 - Math.exp(-5.5 * dt))
    this.camera.lookAt(target)
  }

  private spawnPointOnFloor(team: TeamId, lane: number) {
    const lanes = [-this.arenaHalf.x * 0.45, 0, this.arenaHalf.x * 0.45]
    const x = lanes[Math.max(0, Math.min(2, lane))]
    // Offense practice: Team A attacks -Z goal, so spawn on +Z side.
    const zBase = team === 0 ? this.arenaHalf.z * 0.45 : -this.arenaHalf.z * 0.45
    return new THREE.Vector3(x, this.floorY(), zBase + randRange(-1.2, 1.2))
  }

  private floorY() {
    return -this.arenaHalf.y + 0.25
  }

  private offenseLaneAnchors(zCenter: number) {
    // Relative to attacking the -Z goal.
    const xL = this.arenaHalf.x * 0.45
    const z = clamp(zCenter, -this.arenaHalf.z * 0.75, this.arenaHalf.z * 0.75)
    return [
      new THREE.Vector3(-xL, this.floorY(), z), // left
      new THREE.Vector3(0, this.floorY(), z), // middle
      new THREE.Vector3(xL, this.floorY(), z), // right
    ]
  }

  private computeOffenseLaneTargets() {
    const targets = new Map<number, THREE.Vector3>()
    const me = this.players[this.controlledPlayerId] ?? this.players[0]

    // Stable lane detection from X thresholds prevents rapid lane flip jitter.
    const laneThreshold = this.arenaHalf.x * 0.18
    let meLane: 0 | 1 | 2 = this.controlledLane
    if (me.surfacePos.x < -laneThreshold) meLane = 0
    else if (me.surfacePos.x > laneThreshold) meLane = 2
    else meLane = 1
    this.controlledLane = meLane

    // Formation moves up/down court with ball-carrier.
    const anchors = this.offenseLaneAnchors(me.surfacePos.z)

    const remaining = [0, 1, 2].filter((i) => i !== meLane)
    const bots = this.players.filter((p) => p.id !== this.controlledPlayerId)

    if (bots.length === 1) {
      targets.set(bots[0].id, anchors[remaining[0]])
      return targets
    }
    if (bots.length >= 2) {
      // Stable assignment by id order to avoid oscillation.
      const sortedBots = [...bots].sort((a, b) => a.id - b.id)
      targets.set(sortedBots[0].id, anchors[remaining[0]])
      targets.set(sortedBots[1].id, anchors[remaining[1]])
    }
    return targets
  }

  // Rounded box SDF helpers (Rocket League–like arena with spherical edges)
  private signedDistanceRoundedBox(p: THREE.Vector3) {
    const q = new THREE.Vector3(Math.abs(p.x), Math.abs(p.y), Math.abs(p.z)).sub(
      new THREE.Vector3(this.arenaHalf.x - this.arenaCornerRadius, this.arenaHalf.y - this.arenaCornerRadius, this.arenaHalf.z - this.arenaCornerRadius),
    )
    const outside = new THREE.Vector3(Math.max(q.x, 0), Math.max(q.y, 0), Math.max(q.z, 0))
    const outsideLen = outside.length()
    const inside = Math.min(Math.max(q.x, Math.max(q.y, q.z)), 0)
    return outsideLen + inside - this.arenaCornerRadius
  }

  private arenaNormalAt(p: THREE.Vector3) {
    const eps = 0.02
    const dx = this.signedDistanceRoundedBox(new THREE.Vector3(p.x + eps, p.y, p.z)) - this.signedDistanceRoundedBox(new THREE.Vector3(p.x - eps, p.y, p.z))
    const dy = this.signedDistanceRoundedBox(new THREE.Vector3(p.x, p.y + eps, p.z)) - this.signedDistanceRoundedBox(new THREE.Vector3(p.x, p.y - eps, p.z))
    const dz = this.signedDistanceRoundedBox(new THREE.Vector3(p.x, p.y, p.z + eps)) - this.signedDistanceRoundedBox(new THREE.Vector3(p.x, p.y, p.z - eps))
    const n = new THREE.Vector3(dx, dy, dz)
    if (n.lengthSq() < 1e-8) return new THREE.Vector3(0, 1, 0)
    return n.normalize()
  }

  private constrainToArenaVolume(pos: THREE.Vector3, vel: THREE.Vector3, radius: number) {
    // If outside (distance > 0), push in and reflect velocity
    const d = this.signedDistanceRoundedBox(pos) + radius
    if (d <= 0) return
    const n = this.arenaNormalAt(pos)
    pos.addScaledVector(n, -d)
    const vn = vel.dot(n)
    if (vn > 0) vel.addScaledVector(n, -(1.9 * vn)) // bounce
  }

  private safeTangent(v: THREE.Vector3) {
    if (v.lengthSq() < 1e-10) return new THREE.Vector3(1, 0, 0)
    return v.normalize()
  }
}

