import type * as THREE from 'three'

export type TeamId = 0 | 1

export type ControlScheme = 'keyboard-mouse'

export type PlayerInputSnapshot = {
  moveX: number
  moveY: number
  lookYawDelta: number
  lookPitchDelta: number
  jumpPressed: boolean
  passPressed: boolean
  throwPressed: boolean
  pickupPressed: boolean
}

export type HudState = {
  running: boolean
  timeLeftSec: number
  score: [number, number]
  possessionTeam: TeamId | null
  possessionGauge01: number
  destabilizeLeftSec: number | null
  message: string | null
}

export type GameConfig = {
  matchDurationSec: number
  arenaHalfExtents: { x: number; y: number; z: number }
  arenaCornerRadius: number
  playerRadius: number
  playerSpeed: number
  passRange: number
  passCooldownSec: number
  destabilizeHoldSec: number
  gaugeBuildPerSec: number
  gaugeDecayPerSec: number
  sunSpawnIntervalSec: number
  sunMaxCount: number
}

export type GamePublicApi = {
  dispose(): void
  setPaused(paused: boolean): void
  resetMatch(): void
  getHudState(): HudState
  rendererDomElement(): HTMLCanvasElement
  scene(): THREE.Scene
}

