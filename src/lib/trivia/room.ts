import { DurableObject } from 'cloudflare:workers';
import { TRIVIA_QUESTIONS, TOTAL_QUESTIONS, type TriviaPhase } from './questions';

interface PlayerRecord {
  id: string;
  name: string;
  color: string;
  score: number;
  streak: number;
  lastPoints: number;
  lastCorrect: boolean | null;
  connected: boolean;
  joinedAt: number;
}

interface AnswerRecord {
  choiceIndex: number;
  answeredAt: number;
}

interface PersistedState {
  roomCode: string;
  phase: TriviaPhase;
  questionIndex: number;
  questionStartedAt: number | null;
  questionEndsAt: number | null;
  hostId: string | null;
  hostPlays: boolean;
  players: Record<string, PlayerRecord>;
  answers: Record<string, AnswerRecord>;
}

interface SocketAttachment {
  playerId: string;
}

type ClientMessage =
  | { type: 'join'; playerId: string; name: string; wantHost?: boolean }
  | { type: 'toggle_host_plays' }
  | { type: 'start_game' }
  | { type: 'submit_answer'; choiceIndex: number }
  | { type: 'reveal_now' }
  | { type: 'next_question' }
  | { type: 'show_final' }
  | { type: 'reset_game' }
  | { type: 'kick_player'; targetId: string };

const PLAYER_COLORS = [
  '#268bd2',
  '#cb4b16',
  '#859900',
  '#d33682',
  '#2aa198',
  '#6c71c4',
  '#b58900',
  '#dc322f',
];

const MAX_PLAYERS = 24;
const SPEED_BONUS_MAX = 500;
const STREAK_BONUS = 100;

function sanitizeName(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw.trim().replace(/\s+/g, ' ').slice(0, 24);
}

export class TriviaRoom extends DurableObject<Env> {
  private state: PersistedState;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.state = {
      roomCode: 'HOLIDAY',
      phase: 'lobby',
      questionIndex: 0,
      questionStartedAt: null,
      questionEndsAt: null,
      hostId: null,
      hostPlays: true,
      players: {},
      answers: {},
    };

    ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS room_state (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          payload TEXT NOT NULL
        )
      `);
      const row = this.ctx.storage.sql
        .exec<{ payload: string }>('SELECT payload FROM room_state WHERE id = 1')
        .toArray()[0];
      if (row) {
        this.state = JSON.parse(row.payload) as PersistedState;
      }
      this.syncConnectedFlags();
    });
  }

  private persist(): void {
    this.ctx.storage.sql.exec(
      'INSERT INTO room_state (id, payload) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET payload = excluded.payload',
      JSON.stringify(this.state),
    );
  }

  private syncConnectedFlags(): void {
    const activeIds = new Set<string>();
    for (const ws of this.ctx.getWebSockets()) {
      const att = ws.deserializeAttachment() as SocketAttachment | null;
      if (att?.playerId) activeIds.add(att.playerId);
    }
    for (const player of Object.values(this.state.players)) {
      player.connected = activeIds.has(player.id);
    }
  }

  private pickColor(playerId: string): string {
    const used = new Set(Object.values(this.state.players).map((p) => p.color));
    const available = PLAYER_COLORS.find((c) => !used.has(c));
    if (available) return available;
    let hash = 0;
    for (let i = 0; i < playerId.length; i++) {
      hash = (hash * 31 + playerId.charCodeAt(i)) >>> 0;
    }
    return PLAYER_COLORS[hash % PLAYER_COLORS.length];
  }

  private getEligiblePlayerIds(): string[] {
    return Object.values(this.state.players)
      .filter((p) => p.connected && (this.state.hostPlays || p.id !== this.state.hostId))
      .map((p) => p.id);
  }

  private buildSnapshot(forPlayerId: string | null) {
    const question = TRIVIA_QUESTIONS[this.state.questionIndex] ?? TRIVIA_QUESTIONS[0];
    const eligibleIds = this.getEligiblePlayerIds();
    const answeredEligible = eligibleIds.filter((id) => id in this.state.answers).length;
    const myAnswer = forPlayerId ? this.state.answers[forPlayerId]?.choiceIndex ?? null : null;

    const playersList = Object.values(this.state.players)
      .map((p) => ({
        id: p.id,
        name: p.name,
        color: p.color,
        score: p.score,
        streak: p.streak,
        lastPoints: p.lastPoints,
        lastCorrect: p.lastCorrect,
        connected: p.connected,
        isHost: p.id === this.state.hostId,
        hasAnswered: p.id in this.state.answers,
        canPlay: this.state.hostPlays || p.id !== this.state.hostId,
      }))
      .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));

    const choiceCounts: [number, number, number, number] = [0, 0, 0, 0];
    if (this.state.phase === 'reveal') {
      for (const ans of Object.values(this.state.answers)) {
        if (ans.choiceIndex >= 0 && ans.choiceIndex < 4) {
          choiceCounts[ans.choiceIndex] += 1;
        }
      }
    }

    return {
      type: 'state',
      serverNow: Date.now(),
      roomCode: this.state.roomCode,
      phase: this.state.phase,
      questionIndex: this.state.questionIndex,
      totalQuestions: TOTAL_QUESTIONS,
      questionStartedAt: this.state.questionStartedAt,
      questionEndsAt: this.state.questionEndsAt,
      hostId: this.state.hostId,
      hostPlays: this.state.hostPlays,
      you: forPlayerId
        ? {
            id: forPlayerId,
            isHost: forPlayerId === this.state.hostId,
            myAnswer,
            canPlay: this.state.hostPlays || forPlayerId !== this.state.hostId,
          }
        : null,
      answeredCount: answeredEligible,
      eligibleCount: eligibleIds.length,
      players: playersList,
      question:
        this.state.phase === 'question' || this.state.phase === 'reveal'
          ? {
              id: question.id,
              round: question.round,
              roundTitle: question.roundTitle,
              prompt: question.prompt,
              choices: question.choices,
              timeLimitSec: question.timeLimitSec,
              points: question.points,
              isFinal: Boolean(question.isFinal),
              ...(this.state.phase === 'reveal'
                ? {
                    correctIndex: question.correctIndex,
                    funFact: question.funFact,
                    choiceCounts,
                  }
                : {}),
            }
          : null,
    };
  }

  private broadcast(): void {
    this.syncConnectedFlags();
    for (const ws of this.ctx.getWebSockets()) {
      const att = ws.deserializeAttachment() as SocketAttachment | null;
      const snapshot = this.buildSnapshot(att?.playerId ?? null);
      try {
        ws.send(JSON.stringify(snapshot));
      } catch {
        // Socket likely closed
      }
    }
  }

  private sendTo(ws: WebSocket, payload: unknown): void {
    try {
      ws.send(JSON.stringify(payload));
    } catch {
      // Ignore closed socket
    }
  }

  private scoreCurrentQuestion(): void {
    const question = TRIVIA_QUESTIONS[this.state.questionIndex];
    if (!question) return;

    const startedAt = this.state.questionStartedAt ?? Date.now();
    const totalMs = Math.max(1000, question.timeLimitSec * 1000);

    for (const player of Object.values(this.state.players)) {
      if (!this.state.hostPlays && player.id === this.state.hostId) {
        player.lastPoints = 0;
        player.lastCorrect = null;
        continue;
      }

      const ans = this.state.answers[player.id];
      if (!ans) {
        player.streak = 0;
        player.lastPoints = 0;
        player.lastCorrect = false;
        continue;
      }

      if (ans.choiceIndex === question.correctIndex) {
        const elapsed = Math.min(totalMs, Math.max(0, ans.answeredAt - startedAt));
        const remainingRatio = Math.max(0, 1 - elapsed / totalMs);
        const speedBonus = Math.round(remainingRatio * SPEED_BONUS_MAX);
        const streakBonus = player.streak >= 1 ? Math.min(player.streak, 3) * STREAK_BONUS : 0;
        const gained = question.points + speedBonus + streakBonus;

        player.score += gained;
        player.streak += 1;
        player.lastPoints = gained;
        player.lastCorrect = true;
      } else {
        player.streak = 0;
        player.lastPoints = 0;
        player.lastCorrect = false;
      }
    }
  }

  private async revealQuestion(): Promise<void> {
    if (this.state.phase !== 'question') return;
    await this.ctx.storage.deleteAlarm();
    this.scoreCurrentQuestion();
    this.state.phase = 'reveal';
    this.state.questionEndsAt = null;
    this.persist();
    this.broadcast();
  }

  private async startQuestion(index: number): Promise<void> {
    const question = TRIVIA_QUESTIONS[index];
    if (!question) {
      await this.ctx.storage.deleteAlarm();
      this.state.phase = 'final';
      this.state.questionStartedAt = null;
      this.state.questionEndsAt = null;
      this.persist();
      this.broadcast();
      return;
    }

    const now = Date.now();
    const endsAt = now + question.timeLimitSec * 1000;

    this.state.phase = 'question';
    this.state.questionIndex = index;
    this.state.questionStartedAt = now;
    this.state.questionEndsAt = endsAt;
    this.state.answers = {};
    for (const player of Object.values(this.state.players)) {
      player.lastPoints = 0;
      player.lastCorrect = null;
    }

    this.persist();
    await this.ctx.storage.setAlarm(endsAt);
    this.broadcast();
  }

  async alarm(): Promise<void> {
    if (this.state.phase === 'question') {
      await this.revealQuestion();
    }
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const code = decodeURIComponent(url.pathname.split('/').pop() || 'HOLIDAY')
      .toUpperCase()
      .replace(/[^A-Z0-9-]/g, '')
      .slice(0, 24);
    if (code && this.state.roomCode !== code) {
      this.state.roomCode = code;
      this.persist();
    }

    if (request.headers.get('Upgrade') !== 'websocket') {
      return Response.json({
        roomCode: this.state.roomCode,
        phase: this.state.phase,
        playerCount: Object.keys(this.state.players).length,
      });
    }

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);

    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ playerId: '' } satisfies SocketAttachment);

    return new Response(null, {
      status: 101,
      webSocket: client,
    });
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    if (typeof message !== 'string') return;

    let msg: ClientMessage;
    try {
      msg = JSON.parse(message) as ClientMessage;
    } catch {
      this.sendTo(ws, { type: 'error', message: 'Invalid message format.' });
      return;
    }

    const attachment = ws.deserializeAttachment() as SocketAttachment | null;
    const senderId = attachment?.playerId || '';

    switch (msg.type) {
      case 'join': {
        const playerId = typeof msg.playerId === 'string' && msg.playerId.trim().length > 0
          ? msg.playerId.trim().slice(0, 64)
          : crypto.randomUUID();
        const name = sanitizeName(msg.name);

        if (!name) {
          this.sendTo(ws, { type: 'error', message: 'Please enter a display name.' });
          return;
        }

        const existing = this.state.players[playerId];
        if (!existing && Object.keys(this.state.players).length >= MAX_PLAYERS) {
          this.sendTo(ws, { type: 'error', message: 'This room is full (max 24 players).' });
          return;
        }

        if (existing) {
          existing.name = name;
          existing.connected = true;
        } else {
          this.state.players[playerId] = {
            id: playerId,
            name,
            color: this.pickColor(playerId),
            score: 0,
            streak: 0,
            lastPoints: 0,
            lastCorrect: null,
            connected: true,
            joinedAt: Date.now(),
          };
        }

        if (!this.state.hostId || !(this.state.hostId in this.state.players)) {
          this.state.hostId = playerId;
        } else if (msg.wantHost && !this.state.players[this.state.hostId]?.connected) {
          this.state.hostId = playerId;
        }

        ws.serializeAttachment({ playerId } satisfies SocketAttachment);
        this.persist();
        this.broadcast();
        return;
      }

      case 'toggle_host_plays': {
        if (senderId !== this.state.hostId) return;
        this.state.hostPlays = !this.state.hostPlays;
        this.persist();
        this.broadcast();
        return;
      }

      case 'start_game': {
        if (senderId !== this.state.hostId) return;
        for (const p of Object.values(this.state.players)) {
          p.score = 0;
          p.streak = 0;
          p.lastPoints = 0;
          p.lastCorrect = null;
        }
        await this.startQuestion(0);
        return;
      }

      case 'submit_answer': {
        if (this.state.phase !== 'question') return;
        if (!senderId || !(senderId in this.state.players)) return;
        if (!this.state.hostPlays && senderId === this.state.hostId) return;
        if (senderId in this.state.answers) return;

        const choiceIndex = Number(msg.choiceIndex);
        if (!Number.isInteger(choiceIndex) || choiceIndex < 0 || choiceIndex > 3) return;

        this.state.answers[senderId] = {
          choiceIndex,
          answeredAt: Date.now(),
        };

        this.persist();

        const eligibleIds = this.getEligiblePlayerIds();
        const allAnswered =
          eligibleIds.length > 0 && eligibleIds.every((id) => id in this.state.answers);

        if (allAnswered) {
          await this.revealQuestion();
        } else {
          this.broadcast();
        }
        return;
      }

      case 'reveal_now': {
        if (senderId !== this.state.hostId) return;
        await this.revealQuestion();
        return;
      }

      case 'next_question': {
        if (senderId !== this.state.hostId) return;
        const nextIndex = this.state.questionIndex + 1;
        await this.startQuestion(nextIndex);
        return;
      }

      case 'show_final': {
        if (senderId !== this.state.hostId) return;
        await this.ctx.storage.deleteAlarm();
        this.state.phase = 'final';
        this.state.questionStartedAt = null;
        this.state.questionEndsAt = null;
        this.persist();
        this.broadcast();
        return;
      }

      case 'reset_game': {
        if (senderId !== this.state.hostId) return;
        await this.ctx.storage.deleteAlarm();
        this.state.phase = 'lobby';
        this.state.questionIndex = 0;
        this.state.questionStartedAt = null;
        this.state.questionEndsAt = null;
        this.state.answers = {};
        for (const p of Object.values(this.state.players)) {
          p.score = 0;
          p.streak = 0;
          p.lastPoints = 0;
          p.lastCorrect = null;
        }
        this.persist();
        this.broadcast();
        return;
      }

      case 'kick_player': {
        if (senderId !== this.state.hostId) return;
        const targetId = msg.targetId;
        if (!targetId || targetId === this.state.hostId) return;
        delete this.state.players[targetId];
        delete this.state.answers[targetId];
        for (const socket of this.ctx.getWebSockets()) {
          const att = socket.deserializeAttachment() as SocketAttachment | null;
          if (att?.playerId === targetId) {
            this.sendTo(socket, { type: 'kicked' });
            socket.close(1000, 'Removed by host');
          }
        }
        this.persist();
        this.broadcast();
        return;
      }
    }
  }

  async webSocketClose(ws: WebSocket): Promise<void> {
    const att = ws.deserializeAttachment() as SocketAttachment | null;
    if (att?.playerId && this.state.players[att.playerId]) {
      this.syncConnectedFlags();
      this.persist();
      this.broadcast();
    }
  }

  async webSocketError(): Promise<void> {
    this.syncConnectedFlags();
    this.persist();
    this.broadcast();
  }
}
