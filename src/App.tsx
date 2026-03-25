import { useEffect, useMemo, useRef, useState } from 'react'
import { NullballGame } from './game/engine'
import type { HudState } from './game/types'
import './App.css'

function App() {
  const hostRef = useRef<HTMLDivElement | null>(null)
  const gameRef = useRef<NullballGame | null>(null)
  const [hud, setHud] = useState<HudState | null>(null)

  useEffect(() => {
    const host = hostRef.current
    if (!host) return

    const game = new NullballGame(host)
    gameRef.current = game

    let raf = 0
    const tickHud = () => {
      raf = window.requestAnimationFrame(tickHud)
      setHud(game.getHudState())
    }
    tickHud()

    return () => {
      window.cancelAnimationFrame(raf)
      game.dispose()
      gameRef.current = null
    }
  }, [])

  const timeStr = useMemo(() => {
    if (!hud) return '—:—'
    const t = Math.max(0, Math.floor(hud.timeLeftSec))
    const m = Math.floor(t / 60)
    const s = String(t % 60).padStart(2, '0')
    return `${m}:${s}`
  }, [hud])

  return (
    <div className="app">
      <div ref={hostRef} className="viewport" />
      <div className="hud">
        <div className="topRow">
          <div className="pill">
            <span className="label">Time</span>
            <span className="value">{timeStr}</span>
          </div>
          <div className="score">
            <span className="teamA">{hud?.score[0] ?? 0}</span>
            <span className="sep">—</span>
            <span className="teamB">{hud?.score[1] ?? 0}</span>
          </div>
          <div className="pill">
            <span className="label">Gauge</span>
            <span className="value">{Math.round((hud?.possessionGauge01 ?? 0) * 100)}%</span>
          </div>
        </div>

        <div className="barWrap">
          <div className="bar">
            <div className="barFill" style={{ width: `${Math.round((hud?.possessionGauge01 ?? 0) * 100)}%` }} />
          </div>
          <div className="barLabel">
            Possession: {hud?.possessionTeam === null ? 'None' : hud?.possessionTeam === 0 ? 'Team A' : 'Team B'}
            {hud?.destabilizeLeftSec !== null
              ? ` · Destabilize in ${hud?.destabilizeLeftSec.toFixed(1)}s`
              : ''}
          </div>
        </div>

        <div className="controlsPanel">
          <span className="controlsTitle">Controls</span>
          <span>`WASD` move · `Space` jump</span>
          <span>`U` pass (offense) / pick up sun (defense)</span>
          <span>`I` shoot (offense) / throw sun (defense)</span>
        </div>

        {hud?.message ? <div className="msg">{hud.message}</div> : null}
      </div>
    </div>
  )
}

export default App
