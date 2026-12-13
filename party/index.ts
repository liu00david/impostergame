import { Server, routePartykitRequest } from 'partyserver'
import type { Connection, WSMessage } from 'partyserver'
import type {
  OnlineGameState,
  OnlinePlayer,
  ClientMessage,
  ServerMessage,
} from '../src/lib/partyTypes'

import { CATEGORIES, WORD_DATA as WORD_LISTS } from '../src/lib/wordData'

const IMPOSTOR_MIN_PLAYERS: Record<number, number> = { 1: 3, 2: 5, 3: 7 }

function rand(): number {
  const buf = new Uint32Array(1)
  crypto.getRandomValues(buf)
  return buf[0] / 0x100000000
}

function shuffle<T>(arr: T[]): T[] {
  const a = [...arr]
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1))
    ;[a[i], a[j]] = [a[j], a[i]]
  }
  return a
}

function pickWordFromList(words: string[], used: Set<string>): string {
  if (used.size >= words.length) used.clear()
  const available = words.filter(w => !used.has(w))
  const word = available[Math.floor(rand() * available.length)]
  used.add(word)
  return word
}

function makeInterrogationPairs(names: string[]): [string, string][] {
  const shuffled = shuffle(names)
  return shuffled.map((name, i) => [name, shuffled[(i + 1) % shuffled.length]] as [string, string])
}

const initialState = (): OnlineGameState => ({
  phase: 'lobby',
  players: [],
  selectedCategory: null,
  useRandomCategory: false,
  selectedCounts: [],
  impostorCount: 1,
  secretWord: null,
  startingPlayerId: null,
  signalOrder: [],
  interrogationPairs: [],
  ballots: [],
  elapsedSeconds: 0,
  settings: {
    spiesKnowEachOther: true,
    spiesVoteCount: true,
    signalMode: 'interrogation',
  },
})

const DISCONNECT_GRACE_MS = 300_000 // 5 minutes

export class SpyhuntServer extends Server<Env> {
  state: OnlineGameState = initialState()
  usedWords: Map<string, Set<string>> = new Map()
  timerInterval: ReturnType<typeof setInterval> | null = null
  disconnectTimers: Map<string, ReturnType<typeof setTimeout>> = new Map()

  // Assign host to next best player and broadcast HOST_CHANGED if someone new gets it
  reassignHost(previousHostId: string) {
    const nextHost = this.state.players
      .filter(p => p.isConnected)
      .sort((a, b) => a.order - b.order)[0]
      ?? this.state.players.sort((a, b) => a.order - b.order)[0]
    if (nextHost) {
      nextHost.isHost = true
      this.broadcastMsg({ type: 'HOST_CHANGED', newHostName: nextHost.name })
    }
  }

  // Reset room if no active (non-left) players remain
  resetIfEmpty() {
    if (this.state.players.filter(p => !p.hasLeft).length === 0) {
      this.stopTimer()
      this.state = initialState()
    }
  }

  broadcastMsg(msg: ServerMessage) {
    this.broadcast(JSON.stringify(msg))
  }

  sendTo(conn: Connection, msg: ServerMessage) {
    conn.send(JSON.stringify(msg))
  }

  onConnect(conn: Connection) {
    // Mark player as connected if they're reconnecting
    const existing = this.state.players.find(p => p.id === conn.id)
    if (existing) {
      existing.isConnected = true
      this.broadcastMsg({ type: 'STATE', state: this.state })
    }
    // Send current state to the new connection
    this.sendTo(conn, { type: 'STATE', state: this.state })
  }

  onClose(conn: Connection) {
    const player = this.state.players.find(p => p.id === conn.id)
    if (!player) return

    // Mark disconnected immediately so UI reflects it
    player.isConnected = false

    // Immediately promote a new host if this player was host
    if (player.isHost) {
      player.isHost = false
      this.reassignHost(conn.id)
    }

    this.broadcastMsg({ type: 'STATE', state: this.state })

    // Grace period before actually removing/demoting
    const timer = setTimeout(() => {
      this.disconnectTimers.delete(conn.id)
      // Player didn't reconnect in time
      if (this.state.phase === 'lobby') {
        this.state.players = this.state.players.filter(p => p.id !== conn.id)
      }
      this.resetIfEmpty()
      this.broadcastMsg({ type: 'STATE', state: this.state })
    }, DISCONNECT_GRACE_MS)

    this.disconnectTimers.set(conn.id, timer)
  }

  onMessage(sender: Connection, message: WSMessage) {
    if (typeof message !== 'string') return
    const msg = JSON.parse(message) as ClientMessage

    switch (msg.type) {
      case 'SET_NAME': {
        const existing = this.state.players.find(p => p.id === sender.id)
        const trimmedName = msg.name.trim()

        if (this.state.phase !== 'lobby') {
          // Game in progress: only allow rejoining by matching an existing disconnected player name
          const matchByName = this.state.players.find(
            p => p.name.toLowerCase() === trimmedName.toLowerCase()
          )
          if (!matchByName) {
            this.sendTo(sender, { type: 'ERROR', message: 'Game in progress — new players cannot join' })
            break
          }
          if (matchByName.isConnected && matchByName.id !== sender.id) {
            this.sendTo(sender, { type: 'ERROR', message: `${matchByName.name} is already online` })
            break
          }
          // Reconnect: cancel grace timer, reassign connection slot
          const pendingTimer = this.disconnectTimers.get(matchByName.id)
          if (pendingTimer) {
            clearTimeout(pendingTimer)
            this.disconnectTimers.delete(matchByName.id)
          }
          matchByName.id = sender.id
          matchByName.isConnected = true
          this.sendTo(sender, { type: 'STATE', state: this.state })
          this.broadcastMsg({ type: 'STATE', state: this.state })
          break
        }

        // Lobby: check for name collision (always, even if this connection already has a slot)
        const matchByName = this.state.players.find(
          p => p.id !== sender.id && p.name.toLowerCase() === trimmedName.toLowerCase()
        )
        if (matchByName) {
          if (matchByName.isConnected) {
            // Active player — hard block
            this.sendTo(sender, { type: 'ERROR', message: 'Name already taken' })
            break
          } else {
            // Disconnected slot in grace period — allow reclaim
            const pendingTimer = this.disconnectTimers.get(matchByName.id)
            if (pendingTimer) { clearTimeout(pendingTimer); this.disconnectTimers.delete(matchByName.id) }
            // Remove existing slot for this connection if any
            if (existing) this.state.players = this.state.players.filter(p => p.id !== sender.id)
            matchByName.id = sender.id
            matchByName.isConnected = true
            this.broadcastMsg({ type: 'STATE', state: this.state })
            break
          }
        }
        const isFirst = this.state.players.length === 0
        if (existing) {
          existing.name = trimmedName
          existing.isConnected = true
        } else {
          const newPlayer: OnlinePlayer = {
            id: sender.id,
            name: trimmedName,
            isHost: isFirst,
            isConnected: true,
            isImpostor: false,
            hasSeenRole: false,
            hasVoted: false,
            order: this.state.players.length,
          }
          this.state.players.push(newPlayer)
          if (this.state.players.length === 3 && this.state.selectedCounts.length === 0) {
            this.state.selectedCounts = [1]
          }
        }
        this.broadcastMsg({ type: 'STATE', state: this.state })
        break
      }

      case 'TOGGLE_SPY_COUNT': {
        if (!this.isHost(sender.id)) break
        const { count } = msg
        const already = this.state.selectedCounts.includes(count)
        this.state.selectedCounts = already
          ? this.state.selectedCounts.filter(c => c !== count)
          : ([...this.state.selectedCounts, count].sort() as (1 | 2 | 3)[])
        this.broadcastMsg({ type: 'STATE', state: this.state })
        break
      }

      case 'SET_CATEGORY': {
        if (!this.isHost(sender.id)) break
        this.state.selectedCategory = msg.category
        this.state.useRandomCategory = false
        this.broadcastMsg({ type: 'STATE', state: this.state })
        break
      }

      case 'SET_RANDOM_CATEGORY': {
        if (!this.isHost(sender.id)) break
        this.state.useRandomCategory = true
        this.state.selectedCategory = null
        this.broadcastMsg({ type: 'STATE', state: this.state })
        break
      }

      case 'UPDATE_SETTINGS': {
        if (!this.isHost(sender.id)) break
        this.state.settings = { ...this.state.settings, ...msg.settings }
        this.broadcastMsg({ type: 'STATE', state: this.state })
        break
      }

      case 'START_GAME': {
        if (!this.isHost(sender.id)) break
        if (this.state.selectedCounts.length === 0) break
        if (!this.state.selectedCategory && !this.state.useRandomCategory) break

        const category = this.state.useRandomCategory
          ? CATEGORIES[Math.floor(rand() * CATEGORIES.length)]
          : this.state.selectedCategory!

        const impostorCount = this.state.selectedCounts[
          Math.floor(rand() * this.state.selectedCounts.length)
        ] as 1 | 2 | 3

        // Assign roles
        const shuffled = shuffle(this.state.players)
        shuffled.forEach((p, i) => {
          p.isImpostor = i < impostorCount
          p.hasSeenRole = false
          p.hasVoted = false
        })

        const activePlayers = this.state.players.filter(p => !p.hasLeft)
        const startingPlayer = activePlayers[
          Math.floor(rand() * activePlayers.length)
        ]
        const restShuffled = shuffle(activePlayers.filter(p => p.id !== startingPlayer.id))
        const signalOrder = [startingPlayer, ...restShuffled].map(p => p.name)

        const activeNames = activePlayers.map(p => p.name)
        const interrogationPairs = this.state.settings.signalMode === 'interrogation'
          ? makeInterrogationPairs(activeNames)
          : []

        this.state.phase = 'reveal'
        this.state.selectedCategory = category
        this.state.impostorCount = impostorCount
        const wordList = WORD_LISTS[category] ?? WORD_LISTS['Food']
        if (!this.usedWords.has(category)) this.usedWords.set(category, new Set())
        this.state.secretWord = pickWordFromList(wordList, this.usedWords.get(category)!)
        this.state.startingPlayerId = startingPlayer.id
        this.state.signalOrder = signalOrder
        this.state.interrogationPairs = interrogationPairs
        this.state.ballots = []
        this.state.elapsedSeconds = 0

        this.broadcastMsg({ type: 'STATE', state: this.state })
        break
      }

      case 'MARK_ROLE_SEEN': {
        const player = this.state.players.find(p => p.id === sender.id)
        if (player) {
          player.hasSeenRole = true
          // If all have seen, advance to game phase
          if (this.state.players.every(p => p.hasSeenRole)) {
            this.state.phase = 'game'
            this.startTimer()
          }
          this.broadcastMsg({ type: 'STATE', state: this.state })
        }
        break
      }

      case 'FORCE_START': {
        if (!this.isHost(sender.id)) break
        if (this.state.phase !== 'reveal') break
        this.state.phase = 'game'
        this.startTimer()
        this.broadcastMsg({ type: 'STATE', state: this.state })
        break
      }

      case 'SIGNAL_COMPLETE': {
        if (!this.isHost(sender.id)) break
        this.stopTimer()
        this.state.elapsedSeconds = 0
        this.state.phase = 'debrief'
        this.startTimer()
        this.broadcastMsg({ type: 'STATE', state: this.state })
        break
      }

      case 'DEBRIEF_COMPLETE': {
        if (!this.isHost(sender.id)) break
        this.stopTimer()
        this.state.phase = 'vote'
        this.broadcastMsg({ type: 'STATE', state: this.state })
        break
      }

      case 'CAST_VOTE': {
        const voter = this.state.players.find(p => p.id === sender.id)
        if (!voter || voter.hasVoted) break
        voter.hasVoted = true
        this.state.ballots.push({ voterId: sender.id, suspects: msg.suspects })
        if (this.state.players.every(p => p.hasVoted)) {
          this.state.phase = 'results'
        }
        this.broadcastMsg({ type: 'STATE', state: this.state })
        break
      }

      case 'FORCE_RESULTS': {
        if (!this.isHost(sender.id)) break
        if (this.state.phase !== 'vote') break
        this.state.phase = 'results'
        this.broadcastMsg({ type: 'STATE', state: this.state })
        break
      }

      case 'RESET_GAME': {
        if (!this.isHost(sender.id)) break
        this.stopTimer()
        const preserved = {
          players: this.state.players
            .filter(p => !p.hasLeft)
            .sort((a, b) => a.order - b.order)
            .map(p => ({ ...p, isImpostor: false, hasSeenRole: false, hasVoted: false, hasLeft: false })),
          selectedCounts: this.state.selectedCounts,
          selectedCategory: this.state.useRandomCategory ? null : this.state.selectedCategory,
          useRandomCategory: this.state.useRandomCategory,
          settings: this.state.settings,
        }
        this.state = { ...initialState(), ...preserved }
        this.broadcastMsg({ type: 'STATE', state: this.state })
        break
      }

      case 'LEAVE_GAME': {
        const leaving = this.state.players.find(p => p.id === sender.id)
        if (!leaving) break
        // Cancel any pending disconnect timer
        const t = this.disconnectTimers.get(sender.id)
        if (t) { clearTimeout(t); this.disconnectTimers.delete(sender.id) }
        const inGame = ['reveal', 'game', 'debrief', 'vote'].includes(this.state.phase)
        if (inGame) {
          // Keep player in list so signal order and results display are preserved
          leaving.hasLeft = true
          leaving.isConnected = false
          leaving.isHost = false
        } else {
          this.state.players = this.state.players.filter(p => p.id !== sender.id)
        }
        if (leaving.isHost) this.reassignHost(sender.id)
        // If mid-game and all spies have now left, advance to results
        if (inGame && this.state.players.filter(p => !p.hasLeft).length > 0) {
          const remainingSpies = this.state.players.filter(p => p.isImpostor && !p.hasLeft)
          if (remainingSpies.length === 0) {
            this.stopTimer()
            this.state.phase = 'results'
          }
        }
        this.resetIfEmpty()
        this.broadcastMsg({ type: 'STATE', state: this.state })
        break
      }

      case 'DISBAND_ROOM': {
        if (!this.isHost(sender.id)) break
        // Kick every non-host player
        for (const p of this.state.players) {
          if (p.id === sender.id) continue
          const conn = this.getConnection(p.id)
          if (conn) { this.sendTo(conn, { type: 'KICKED' }); conn.close() }
        }
        // Clear all players and reset
        this.stopTimer()
        this.state = initialState()
        break
      }

      case 'MAKE_HOST': {
        if (!this.isHost(sender.id)) break
        const newHost = this.state.players.find(p => p.id === msg.playerId)
        if (!newHost) break
        // Demote current host, promote new one
        this.state.players.forEach(p => { p.isHost = false })
        newHost.isHost = true
        this.broadcastMsg({ type: 'HOST_CHANGED', newHostName: newHost.name })
        this.broadcastMsg({ type: 'STATE', state: this.state })
        break
      }

      case 'KICK_PLAYER': {
        if (!this.isHost(sender.id)) break
        const kicked = this.state.players.find(p => p.id === msg.playerId)
        const kickedConn = this.getConnection(msg.playerId)
        // Notify and close the kicked connection
        if (kickedConn) {
          this.sendTo(kickedConn, { type: 'KICKED' })
          kickedConn.close()
        }
        const inGame = ['reveal', 'game', 'debrief', 'vote'].includes(this.state.phase)
        if (kicked && inGame) {
          // Keep player in list so signal order and results display are preserved
          kicked.hasLeft = true
          kicked.isConnected = false
          kicked.isHost = false
        } else {
          this.state.players = this.state.players.filter(p => p.id !== msg.playerId)
        }
        // If all spies are now gone mid-game, advance to results
        if (inGame && this.state.players.filter(p => !p.hasLeft).length > 0) {
          const remainingSpies = this.state.players.filter(p => p.isImpostor && !p.hasLeft)
          if (remainingSpies.length === 0) {
            this.stopTimer()
            this.state.phase = 'results'
          }
        }
        this.resetIfEmpty()
        this.broadcastMsg({ type: 'STATE', state: this.state })
        break
      }
    }
  }

  isHost(id: string): boolean {
    return this.state.players.find(p => p.id === id)?.isHost ?? false
  }

  startTimer() {
    this.stopTimer()
    this.timerInterval = setInterval(() => {
      this.state.elapsedSeconds++
      this.broadcastMsg({ type: 'STATE', state: this.state })
    }, 1000)
  }

  stopTimer() {
    if (this.timerInterval) {
      clearInterval(this.timerInterval)
      this.timerInterval = null
    }
  }
}

// Worker entry: routes /parties/main/<room> to the SpyhuntServer Durable Object
// (binding "Main" -> party "main", the partysocket default, so clients are unchanged).
export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    return (
      (await routePartykitRequest(request, env)) ??
      new Response('Not Found', { status: 404 })
    )
  },
} satisfies ExportedHandler<Env>
