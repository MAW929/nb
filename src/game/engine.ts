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
  private modelPlanet: THREE.Object3D | null = null

  private arenaGroup: THREE.Group | null = null
  private particlePoints: THREE.Points | null = null
  private planetLight: THREE.PointLight | null = null

  // Rapier physics
  private rapierWorld: RAPIER.World | null = null
  private planetBody: RAPIER.RigidBody | null = null

  private readonly input: InputManager
  private raf = 0
  private paused = false
  private initialized = false
  private controlledPlayerId = 0

  private players: Player[] = []
  private planet!: Planet
  private suns: SunItem[] = []
  private nextSunId = 1
  private sunSpawnAt = 0

  private running = true
  private timeLeftSec: number
  private score: [number, number] = [0, 0]
  private possessionTeam: TeamId | null = null
  private possessionGauge01 = 0
  private message: string | null =
    'Click to lock mouse. WASD move. E pass/shoot. F pick up SUN. Q (or click) throw SUN. Walk into planet to pick it up.'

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
      gaugeBuildPerSec: 0.18,
      gaugeDecayPerSec: 0.08,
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
      this.rapierWorld = new RAPIER.World({ x: 0, y: 0, z: 0 }) // no global gravity; we apply custom impulses if needed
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
      p.isJumping = false
      p.jumpTime = 0
      p.jumpHeight = 0
    }
    const human = this.players[0]
    const n = this.arenaNormalAt(human.surfacePos)
    this.planet.holderId = human.id
    this.planet.heldForSec = 0
    this.planet.vel.set(0, 0, 0)
    this.planet.mesh.position.copy(human.surfacePos).addScaledVector(n, 1.2)
    this.possessionTeam = human.team
    this.suns.forEach((s) => (s.alive = false))
    this.suns = []
    this.sunSpawnAt = 0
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
        this.planet.holderId === null ? null : Math.max(0, this.config.destabilizeHoldSec - this.planet.heldForSec),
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
    const [alien, aA, aB, planet] = await Promise.all([
      this.loadGltf('/assets/models/alien.glb'),
      this.loadGltf('/assets/models/astronautA.glb'),
      this.loadGltf('/assets/models/astronautB.glb'),
      this.loadGltf('/assets/models/planet.glb'),
    ])
    this.modelAlien = alien
    this.modelAstronautA = aA
    this.modelAstronautB = aB
    this.modelPlanet = planet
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
    // Players
    const mkPlayer = (id: number, team: TeamId, isHuman: boolean, angle: number): Player => {
      const base =
        team === 0
          ? (this.modelAstronautA ?? this.modelAlien)
          : (this.modelAstronautB ?? this.modelAlien)
      const mesh = (base ? base.clone(true) : new THREE.Mesh(new THREE.CapsuleGeometry(this.config.playerRadius, 1.05, 6, 12))) as THREE.Object3D
      mesh.scale.setScalar(1.15)
      mesh.traverse((obj) => {
        const m = obj as THREE.Mesh
        if (!('isMesh' in m) || !(m as any).isMesh) return
        const mat = (m as THREE.Mesh).material
        const tune = (material: THREE.Material) => {
          const std = material as THREE.MeshStandardMaterial
          if ('emissive' in std) {
            std.emissive = new THREE.Color(team === 0 ? 0x2aa6ff : 0xff2aa6)
            std.emissiveIntensity = 0.45
          }
          if ('color' in std) {
            std.color = new THREE.Color(team === 0 ? 0x9fe0ff : 0xffb3de)
          }
          if ('roughness' in std) std.roughness = 0.5
          if ('metalness' in std) std.metalness = 0.05
          material.needsUpdate = true
        }
        if (Array.isArray(mat)) mat.forEach(tune)
        else if (mat) tune(mat)
      })
      this.scene3.add(mesh)

      const pos = this.spawnPointOnFloor(team, id % 3)
      return {
        id,
        team,
        isHuman,
        yaw: angle + Math.PI,
        pitch: 0,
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
      mkPlayer(3, 1, false, Math.PI),
      mkPlayer(4, 1, false, Math.PI + 1.6),
      mkPlayer(5, 1, false, Math.PI - 1.6),
    ]

    // Planet
    const planetObj = (this.modelPlanet ? this.modelPlanet.clone(true) : new THREE.Mesh(new THREE.IcosahedronGeometry(0.55, 2))) as THREE.Object3D
    planetObj.scale.setScalar(1.45)
    const planetMesh = planetObj as unknown as THREE.Mesh
    planetObj.traverse((obj) => {
      const m = obj as THREE.Mesh
      if (!('isMesh' in m) || !(m as any).isMesh) return
      const mat = (m as THREE.Mesh).material
      const tune = (material: THREE.Material) => {
        const std = material as THREE.MeshStandardMaterial
        if ('emissive' in std) {
          std.emissive = new THREE.Color(0x3a66ff)
          std.emissiveIntensity = 0.55
        }
        if ('color' in std) std.color = new THREE.Color(0xf7fbff)
        if ('roughness' in std) std.roughness = 0.35
        if ('metalness' in std) std.metalness = 0.0
        material.needsUpdate = true
      }
      if (Array.isArray(mat)) mat.forEach(tune)
      else if (mat) tune(mat)
    })
    this.scene3.add(planetMesh)
    this.planet = { mesh: planetMesh, vel: new THREE.Vector3(), holderId: null, heldForSec: 0 }
    this.planetLight = new THREE.PointLight(0x79a9ff, 26, 42)
    this.scene3.add(this.planetLight)

    if (!this.rapierWorld) return

    const rbDesc = RAPIER.RigidBodyDesc.dynamic()
      .setCanSleep(false)
      .setCcdEnabled(true)
      .setLinearDamping(0.08)
      .setAngularDamping(0.15)
    const body = this.rapierWorld.createRigidBody(rbDesc)
    this.planetBody = body
    // Start with human holding the planet
    const human = this.players[0]
    const n = this.arenaNormalAt(human.surfacePos)
    const startPos = new THREE.Vector3().copy(human.surfacePos).addScaledVector(n, 1.2)
    this.planet.mesh.position.copy(startPos)
    this.planet.vel.set(0, 0, 0)
    this.planet.holderId = human.id
    this.planet.heldForSec = 0
    this.possessionTeam = human.team
    this.message = 'Planet secured. Move with WASD, E to pass/shoot.'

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
    const newPossessionTeam: TeamId | null = holder ? holder.team : null
    if (newPossessionTeam !== this.possessionTeam) {
      this.possessionTeam = newPossessionTeam
      this.possessionGauge01 = 0
    }
    if (this.possessionTeam !== null) {
      this.possessionGauge01 = clamp(this.possessionGauge01 + this.config.gaugeBuildPerSec * dt, 0, 1)
    } else {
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

    // look
    const lookSensitivity = 0.0022
    human.yaw += input.lookYawDelta * lookSensitivity
    human.pitch = clamp(human.pitch + input.lookPitchDelta * lookSensitivity, -1.1, 1.1)

    if (input.jumpPressed && !human.isJumping) {
      human.isJumping = true
      human.jumpTime = 0
    }

    // movement desired (tangent to surface at current position)
    const move = new THREE.Vector3(input.moveX, 0, input.moveY)
    if (move.lengthSq() > 1e-6) move.normalize()

    // build basis from yaw around "up" = surface normal
    const n = this.arenaNormalAt(human.surfacePos)
    const forward = new THREE.Vector3(0, 0, -1).applyAxisAngle(n, human.yaw).normalize()
    const right = this.safeTangent(new THREE.Vector3().crossVectors(forward, n)).multiplyScalar(-1)
    const fwdT = this.safeTangent(new THREE.Vector3().crossVectors(n, right))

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
      this.tryPassOrShoot(human)
    }

    if (input.pickupPressed) {
      this.tryPickupSun(human)
    }

    if (input.throwPressed) {
      this.tryThrowSun(human)
    }

    // Simple AI: orbit toward ball / defend
    for (const p of this.players) {
      if (p.isHuman) continue
      this.stepBot(p, dt)
    }

    // integrate positions onto arena surface
    for (const p of this.players) {
      p.surfacePos.addScaledVector(p.vel, dt)
      p.surfacePos.copy(this.projectToArenaSurface(p.surfacePos))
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

  private stepBot(p: Player, dt: number) {
    const ballPos = this.planet.mesh.position
    const to = new THREE.Vector3().subVectors(ballPos, p.surfacePos)

    // tangent direction
    const n = this.arenaNormalAt(p.surfacePos)
    const tangent = to.sub(n.multiplyScalar(to.dot(n)))
    const desired = tangent.lengthSq() > 1e-6 ? tangent.normalize().multiplyScalar(this.config.playerSpeed * 0.7) : tangent

    p.vel.x = damp(p.vel.x, desired.x, 6.5, dt)
    p.vel.y = damp(p.vel.y, desired.y, 6.5, dt)
    p.vel.z = damp(p.vel.z, desired.z, 6.5, dt)

    // If bot close to loose planet, pick it up
    if (this.planet.holderId === null) {
      const d = p.surfacePos.distanceTo(this.planet.mesh.position)
      if (d < 1.5) this.pickupPlanet(p)
    }
  }

  private orientPlayerMesh(p: Player) {
    const n = this.arenaNormalAt(p.surfacePos)
    const offset = p.jumpHeight
    p.mesh.position.copy(p.surfacePos).addScaledVector(n, offset)

    // align capsule "up" with normal
    const up = new THREE.Vector3(0, 1, 0)
    const q = new THREE.Quaternion().setFromUnitVectors(up, n)
    p.mesh.quaternion.copy(q)
  }

  private updatePlanet(dt: number) {
    if (this.planet.holderId !== null) {
      const holder = this.players[this.planet.holderId]
      this.planet.heldForSec += dt
      const n = this.arenaNormalAt(holder.surfacePos)
      this.planet.mesh.position.copy(holder.surfacePos).addScaledVector(n, 1.15)

       // keep Rapier body attached to holder
       if (this.planetBody) {
         this.planetBody.setTranslation(this.planet.mesh.position, true)
         this.planetBody.setLinvel({ x: 0, y: 0, z: 0 }, true)
       }
      if (this.planetLight) this.planetLight.position.copy(this.planet.mesh.position)

      if (this.planet.heldForSec >= this.config.destabilizeHoldSec) {
        this.turnover('Destabilized! Turnover.')
      }
      return
    }

    // Use Rapier body for position / bounce
    if (this.planetBody) {
      const t = this.planetBody.translation()
      this.planet.mesh.position.set(t.x, t.y, t.z)
      const v = this.planetBody.linvel()
      this.planet.vel.set(v.x, v.y, v.z)
      if (this.planetLight) this.planetLight.position.copy(this.planet.mesh.position)
    } else {
      this.planet.mesh.position.addScaledVector(this.planet.vel, dt)
      this.planet.vel.multiplyScalar(0.996)
      this.constrainToArenaVolume(this.planet.mesh.position, this.planet.vel, 0.55)
    }

    // pickup by proximity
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
        const n = this.arenaNormalAt(holder.surfacePos)
        s.mesh.position.copy(holder.surfacePos).addScaledVector(n, 1.45)
        s.light.position.copy(s.mesh.position)
        s.vel.set(0, 0, 0)
        continue
      }

      s.mesh.position.addScaledVector(s.vel, dt)
      s.vel.multiplyScalar(0.985)
      this.constrainToArenaVolume(s.mesh.position, s.vel, 0.28)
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

    const geo = new THREE.SphereGeometry(0.46, 20, 12)
    const mat = new THREE.MeshStandardMaterial({ color: 0xfff2a0, emissive: 0xffb100, emissiveIntensity: 2.0, metalness: 0.02, roughness: 0.25 })
    const mesh = new THREE.Mesh(geo, mat)
    const light = new THREE.PointLight(0xffc455, 14, 18)

    // Spawn near players so you can actually pick them up
    const near = this.players[Math.floor(Math.random() * this.players.length)]
    const n = this.arenaNormalAt(near.surfacePos)
    const tangentA = new THREE.Vector3().crossVectors(n, new THREE.Vector3(0, 1, 0))
    if (tangentA.lengthSq() < 1e-6) tangentA.set(1, 0, 0)
    tangentA.normalize()
    const tangentB = new THREE.Vector3().crossVectors(n, tangentA).normalize()
    const offset = new THREE.Vector3()
      .addScaledVector(tangentA, randRange(-3.5, 3.5))
      .addScaledVector(tangentB, randRange(-3.5, 3.5))
    mesh.position.copy(this.projectToArenaSurface(new THREE.Vector3().copy(near.surfacePos).add(offset))).addScaledVector(n, 0.8)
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

    // throw along tangent forward from human yaw; bots throw toward ball carrier if exists
    const n = this.arenaNormalAt(p.surfacePos)
    const forward = new THREE.Vector3(0, 0, -1).applyAxisAngle(n, p.yaw)
    const tangent = forward.sub(n.multiplyScalar(forward.dot(n))).normalize()
    s.vel.copy(tangent).multiplyScalar(16)
    this.message = 'Sun thrown.'
  }

  private tryPassOrShoot(p: Player) {
    if (this.planet.holderId !== p.id) {
      // if close enough to loose planet, pickup; else do nothing
      if (this.planet.holderId === null && p.surfacePos.distanceTo(this.planet.mesh.position) < 1.6) {
        this.pickupPlanet(p)
      }
      return
    }

    // Decide: if aimed near enemy goal direction, shoot; else pass to nearest teammate
    const goal = p.team === 0 ? this.goalB : this.goalA
    const goalPos = new THREE.Vector3().setFromMatrixPosition(goal.matrixWorld)
    const toGoal = new THREE.Vector3().subVectors(goalPos, p.surfacePos).normalize()

    const n = this.arenaNormalAt(p.surfacePos)
    const forward = new THREE.Vector3(0, 0, -1).applyAxisAngle(n, p.yaw).normalize()
    const aim = this.safeTangent(forward.sub(n.multiplyScalar(forward.dot(n))))

    const aimDot = aim.dot(toGoal)
    if (aimDot > 0.55) {
      this.shootPlanet(p, aim)
    } else {
      this.passPlanet(p)
    }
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

    // MVP “clean pass”: immediately transfer possession to receiver
    const recv = best
    const nRecv = this.arenaNormalAt(recv.surfacePos)
    this.planet.holderId = recv.id
    this.planet.heldForSec = 0
    this.planet.vel.set(0, 0, 0)
    this.planet.mesh.position.copy(recv.surfacePos).addScaledVector(nRecv, 1.15)
    this.controlledPlayerId = recv.id
    this.message = `Pass → Player ${recv.id + 1}`
  }

  private shootPlanet(p: Player, aimTangent: THREE.Vector3) {
    const power = this.possessionGauge01
    const base = 12
    const extra = 10 * power
    const speed = base + extra

    this.planet.holderId = null
    this.planet.heldForSec = 0
    const launchPos = new THREE.Vector3().copy(p.surfacePos).addScaledVector(aimTangent, 1.6)
    this.planet.mesh.position.copy(launchPos)
    this.planet.vel.copy(aimTangent).multiplyScalar(speed)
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
    this.planet.holderId = p.id
    this.planet.heldForSec = 0
    this.planet.vel.set(0, 0, 0)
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

  private turnover(msg: string) {
    this.respawnLoosePlanetCenterFloor()
    this.possessionGauge01 = 0
    this.message = msg
  }

  private respawnLoosePlanetCenterFloor() {
    const pos = new THREE.Vector3(0, -this.arenaHalf.y + 1.1, 0)
    this.planet.holderId = null
    this.planet.heldForSec = 0
    this.planet.vel.set(0, 0, 0)
    this.planet.mesh.position.copy(pos)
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

    const scoreGoal = (teamScoring: TeamId) => {
      this.score[teamScoring]++
      this.message = teamScoring === 0 ? 'Team A scores!' : 'Team B scores!'
      this.respawnLoosePlanetCenterFloor()
      this.possessionGauge01 = 0
    }

    // event horizon radius
    if (pos.distanceTo(aPos) < 1.15) scoreGoal(1)
    if (pos.distanceTo(bPos) < 1.15) scoreGoal(0)

    // gravitational field: curve trajectory toward hole
    const applyGrav = (center: THREE.Vector3) => {
      const to = new THREE.Vector3().subVectors(center, pos)
      const d = to.length()
      if (d > 6.0 || d < 1.15) return
      const strength = (1 / Math.max(1.5, d)) * 22
      this.planet.vel.addScaledVector(to.normalize(), strength * 0.016)
    }
    applyGrav(aPos)
    applyGrav(bPos)
  }

  private updateCamera(dt: number) {
    const target = this.planet?.mesh?.position ? this.planet.mesh.position : new THREE.Vector3(0, 0, 0)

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
    const zBase = team === 0 ? -this.arenaHalf.z * 0.45 : this.arenaHalf.z * 0.45
    const pos = new THREE.Vector3(x, -this.arenaHalf.y + 0.02, zBase + randRange(-1.2, 1.2))
    return this.projectToArenaSurface(pos)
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

  private projectToArenaSurface(p: THREE.Vector3) {
    // Iterate along gradient to reach the surface (distance ~ 0)
    const out = new THREE.Vector3().copy(p)
    if (out.lengthSq() < 1e-8) out.set(0.01, 0.02, 0.03)
    for (let i = 0; i < 8; i++) {
      const d = this.signedDistanceRoundedBox(out)
      const n = this.arenaNormalAt(out)
      out.addScaledVector(n, -d)
      if (Math.abs(d) < 1e-3) break
    }
    return out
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

