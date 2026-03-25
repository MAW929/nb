import { clamp } from './util'
import type { PlayerInputSnapshot } from './types'

type KeyState = {
  down: boolean
  pressed: boolean
}

export class InputManager {
  private readonly el: HTMLElement
  private readonly keys = new Map<string, KeyState>()
  private pointerLocked = false
  private lookYawDelta = 0
  private lookPitchDelta = 0

  constructor(el: HTMLElement) {
    this.el = el
    this.el.tabIndex = 0

    this.onKeyDown = this.onKeyDown.bind(this)
    this.onKeyUp = this.onKeyUp.bind(this)
    this.onMouseMove = this.onMouseMove.bind(this)
    this.onPointerLockChange = this.onPointerLockChange.bind(this)
    this.onMouseDown = this.onMouseDown.bind(this)

    window.addEventListener('keydown', this.onKeyDown)
    window.addEventListener('keyup', this.onKeyUp)
    window.addEventListener('mousemove', this.onMouseMove)
    document.addEventListener('pointerlockchange', this.onPointerLockChange)
    this.el.addEventListener('mousedown', this.onMouseDown)
  }

  dispose() {
    window.removeEventListener('keydown', this.onKeyDown)
    window.removeEventListener('keyup', this.onKeyUp)
    window.removeEventListener('mousemove', this.onMouseMove)
    document.removeEventListener('pointerlockchange', this.onPointerLockChange)
    this.el.removeEventListener('mousedown', this.onMouseDown)
  }

  private getKey(code: string): KeyState {
    const existing = this.keys.get(code)
    if (existing) return existing
    const created: KeyState = { down: false, pressed: false }
    this.keys.set(code, created)
    return created
  }

  private onKeyDown(e: KeyboardEvent) {
    const k = this.getKey(e.code)
    if (!k.down) k.pressed = true
    k.down = true
  }

  private onKeyUp(e: KeyboardEvent) {
    const k = this.getKey(e.code)
    k.down = false
  }

  private onMouseMove(e: MouseEvent) {
    if (!this.pointerLocked) return
    this.lookYawDelta += e.movementX
    this.lookPitchDelta += e.movementY
  }

  private onPointerLockChange() {
    this.pointerLocked = document.pointerLockElement === this.el
  }

  private onMouseDown(e: MouseEvent) {
    if (e.button !== 0) return
    if (!this.pointerLocked) {
      this.el.requestPointerLock()
      return
    }
    this.markMouse0Pressed()
  }

  snapshot(): PlayerInputSnapshot {
    const w = this.getKey('KeyW').down ? 1 : 0
    const s = this.getKey('KeyS').down ? 1 : 0
    const d = this.getKey('KeyD').down ? 1 : 0
    const a = this.getKey('KeyA').down ? 1 : 0

    const moveY = w - s
    const moveX = d - a

    const jumpPressed = this.consumePressed('Space')
    // Context-sensitive actions:
    // U = pass (offense) / pickup sun (defense)
    // I = shoot (offense) / throw sun (defense)
    const passPressed = this.consumePressed('KeyU')
    const pickupPressed = false
    const throwPressed = this.consumePressed('KeyI')

    const lookYawDelta = this.lookYawDelta
    const lookPitchDelta = this.lookPitchDelta
    this.lookYawDelta = 0
    this.lookPitchDelta = 0

    return {
      moveX: clamp(moveX, -1, 1),
      moveY: clamp(moveY, -1, 1),
      lookYawDelta,
      lookPitchDelta,
      jumpPressed,
      passPressed,
      throwPressed,
      pickupPressed,
    }
  }

  private consumePressed(code: string): boolean {
    if (code === 'Mouse0') {
      // Mouse clicks are captured via pointer lock request; treat left mouse as "throwPressed"
      // by mapping it to Space-like semantics via a synthetic key state.
      const m = this.getKey('Mouse0')
      const was = m.pressed
      m.pressed = false
      return was
    }

    const k = this.getKey(code)
    const wasPressed = k.pressed
    k.pressed = false
    return wasPressed
  }

  markMouse0Pressed() {
    const m = this.getKey('Mouse0')
    m.pressed = true
  }
}

