const crypto = require('node:crypto');
const defaultWords = require('../data/words.json');

const REROLL_COST = 10;
const CHOOSE_TIME_MS = 30_000;

const POINTS = Object.freeze({
  MAX: 100,
  MIN: 1,
  DRAWER_PERCENT: 0.10,
  FAST_WINDOW_MS: 10_000,
  LAST_SECONDS_MS: 5_000
});

const DEFAULT_TURN_DURATION = 60_000;

function normalizeAnswer(value) {
  return String(value ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N} ]/gu, '')
    .trim()
    .replace(/\s+/g, ' ');
}

class GameEngine {
  constructor(options = {}) {
    this.words = options.words || defaultWords;
    this.turnDurationMs = options.turnDurationMs ?? DEFAULT_TURN_DURATION;
    this.turnsPerPlayer = options.turnsPerPlayer ?? 3;
    this.random = options.random || Math.random;
    this.randomIndex = options.randomIndex || (length => crypto.randomInt(length));
    this.games = new Map();

    if (!Number.isInteger(this.turnDurationMs) || this.turnDurationMs < 1000) {
      throw new TypeError('La duración del turno debe ser de al menos 1000 ms.');
    }

    if (!Number.isInteger(this.turnsPerPlayer) || this.turnsPerPlayer < 1) {
      throw new TypeError('turnsPerPlayer debe ser un entero positivo.');
    }

    this.validateWordBank();
  }

  validateWordBank() {
    if (!Array.isArray(this.words) || this.words.length < 3) {
      throw new TypeError('El banco necesita al menos tres palabras.');
    }

    const ids = new Set();

    for (const entry of this.words) {
      if (
        !entry ||
        typeof entry.id !== 'string' ||
        typeof entry.word !== 'string' ||
        !entry.word.trim() ||
        ids.has(entry.id)
      ) {
        throw new TypeError('El banco contiene una palabra inválida o duplicada.');
      }

      ids.add(entry.id);
    }

  }

  selectOptions(usedWordIds = new Set(), excludedIds = new Set()) {
    const selectedOptions = [];
    const selectedIds = new Set();

    while (selectedOptions.length < 3) {
      // Prioriza palabras nuevas y evita las opciones recién descartadas.
      let candidates = this.words.filter(entry =>
        !usedWordIds.has(entry.id) &&
        !selectedIds.has(entry.id) &&
        !excludedIds.has(entry.id)
      );

      // Si se agotaron las nuevas, recicla otras palabras antes de repetir.
      if (candidates.length === 0) {
        candidates = this.words.filter(entry =>
          !selectedIds.has(entry.id) && !excludedIds.has(entry.id)
        );
      }

      // Con un banco muy pequeño puede ser inevitable repetir alguna opción.
      if (candidates.length === 0) {
        candidates = this.words.filter(entry => !selectedIds.has(entry.id));
      }

      const index = Math.max(
        0,
        Math.min(candidates.length - 1, Math.floor(this.random() * candidates.length))
      );

      const selected = candidates[index];
      selectedIds.add(selected.id);
      usedWordIds.add(selected.id);

      selectedOptions.push({
        id: selected.id,
        word: selected.word,
        category: selected.category
      });
    }

    return selectedOptions;
  }

  start({ room, now = Date.now() }) {
    if (!room || room.status !== 'PLAYING') {
      throw this.error('ROOM_NOT_PLAYING', 'La sala todavía no está en juego.');
    }

    const players = room.players
      .filter(player => player.connected)
      .map(player => ({
        id: player.id,
        name: player.name,
        score: Number.isFinite(player.score) ? player.score : 0
      }));

    if (players.length < 2) {
      throw this.error('NOT_ENOUGH_PLAYERS', 'Se necesitan al menos dos jugadores.');
    }

    const startingDrawerIndex = this.randomIndex(players.length);

    if (!Number.isInteger(startingDrawerIndex) ||
        startingDrawerIndex < 0 ||
        startingDrawerIndex >= players.length) {
      throw new TypeError('randomIndex devolvió un índice inválido.');
    }

    const usedWordIds = new Set();

    const game = {
      id: crypto.randomUUID(),
      usedWordIds,
      roomCode: room.code,
      status: 'CHOOSING_WORD',
      players,
      turnsPerPlayer: this.turnsPerPlayer,
      totalTurns: players.length * this.turnsPerPlayer,
      turnIndex: 0,
      startingDrawerIndex,
      round: 1,
      drawerId: players[startingDrawerIndex].id,
      options: this.selectOptions(usedWordIds),
      rerollUsed: false,
      chooseDeadline: now + CHOOSE_TIME_MS,
      secretWord: null,
      deadline: null,
      turnStartedAt: null,
      drawingHistory: [],
      turnDurationMs: this.turnDurationMs,
      createdAt: now,
      completedReason: null,
      guessedIds: [],
      turnPoints: {}
    };

    this.games.set(game.id, game);
    return this.getPublicState(game.id);
  }

  chooseWord({ gameId, playerId, wordId, now = Date.now() }) {
    const game = this.getGame(gameId);

    if (game.status !== 'CHOOSING_WORD') {
      throw this.error('NOT_CHOOSING', 'Ahora no se están eligiendo palabras.');
    }

    if (game.drawerId !== playerId) {
      throw this.error('NOT_DRAWER', 'Solo el dibujante puede elegir la palabra.');
    }

    const selected = game.options.find(option => option.id === wordId);

    if (!selected) {
      throw this.error('INVALID_WORD', 'Esa palabra no está entre las opciones.');
    }

    game.secretWord = selected;

    const hintCharacters = Array.from(selected.word.normalize('NFC'));
    game.hintPositions = hintCharacters
      .map((character, index) => /^\p{L}$/u.test(character) ? index : -1)
      .filter(index => index !== -1);

    for (let i = game.hintPositions.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [game.hintPositions[i], game.hintPositions[j]] =
        [game.hintPositions[j], game.hintPositions[i]];
    }

    game.options = null;
    game.status = 'DRAWING';
    game.turnStartedAt = now;
    game.deadline = now + game.turnDurationMs;

    return this.getPublicState(gameId);
  }

  expireChoice({ gameId, turnIndex, now = Date.now() }) {
    const game = this.games.get(gameId);

    if (!game || game.status !== 'CHOOSING_WORD' || game.turnIndex !== turnIndex) return null;
    if (!Array.isArray(game.options) || game.options.length === 0) return null;

    const pick = game.options[Math.floor(Math.random() * game.options.length)];
    return this.chooseWord({ gameId, playerId: game.drawerId, wordId: pick.id, now });
  }

  getOptionsFor(gameId, playerId) {
    const game = this.getGame(gameId);

    if (game.status !== 'CHOOSING_WORD' || game.drawerId !== playerId) {
      return [];
    }

    return game.options.map(option => ({ ...option }));
  }

  rerollOptions({ gameId, playerId }) {
    const game = this.getGame(gameId);

    if (game.status !== 'CHOOSING_WORD') {
      throw this.error('NOT_CHOOSING', 'Ahora no se están eligiendo palabras.');
    }

    if (game.drawerId !== playerId) {
      throw this.error('NOT_DRAWER', 'Solo el dibujante puede cambiar las opciones.');
    }

    if (game.rerollUsed) {
      throw this.error('REROLL_USED', 'Ya cambiaste las palabras en este turno.');
    }

    const rerollPlayer = game.players.find(p => p.id === playerId);
    const excludedIds = new Set((game.options || []).map(option => option.id));
    game.options = this.selectOptions(game.usedWordIds, excludedIds);
    game.rerollUsed = true;
    if (rerollPlayer) {
      rerollPlayer.score = (Number.isFinite(rerollPlayer.score) ? rerollPlayer.score : 0) - REROLL_COST;
    }

    return game.options.map(option => ({ ...option }));
  }

  getLetterHintFor(gameId, now = Date.now()) {
    const game = this.getGame(gameId);

    if (game.status !== 'DRAWING' || !game.secretWord) return null;

    const characters = Array.from(game.secretWord.word.normalize('NFC'));
    const letterPositions = [];

    characters.forEach((character, index) => {
      if (/^\p{L}$/u.test(character)) letterPositions.push(index);
    });

    const interval = letterPositions.length <= 5 ? 20_000 : 10_000;
    const lastHintAt = game.turnDurationMs - 10_000;
    const hintTimes = [];

    if (lastHintAt > 0) {
      for (let time = interval; time < lastHintAt; time += interval) {
        hintTimes.push(time);
      }
      hintTimes.push(lastHintAt);
    }

    const elapsed = Math.max(0, now - game.turnStartedAt);
    const revealedCount = Math.min(
      Math.max(0, letterPositions.length - 1),
      hintTimes.filter(time => elapsed >= time).length
    );

    const hintOrder = game.hintPositions || letterPositions;
    const revealed = new Set(hintOrder.slice(0, revealedCount));
    const letterSet = new Set(letterPositions);

    return {
      pattern: characters.map((character, index) => {
        if (!letterSet.has(index)) return character;
        return revealed.has(index) ? character : '_';
      }).join(' ')
    };
  }

  allGuessed(game, connectedIds) {
    if (game.guessedIds.length === 0) return false;
    return game.players
      .filter(p => p.id !== game.drawerId && (!connectedIds || connectedIds.includes(p.id)))
      .every(p => game.guessedIds.includes(p.id));
  }

  completeTurn(game, reason, now) {
    game.status = 'TURN_COMPLETE';
    game.completedReason = reason;
    game.completedAt = now;
  }

  completeIfAllGuessed({ gameId, connectedIds, now = Date.now() }) {
    const game = this.getGame(gameId);
    if (game.status !== 'DRAWING' || !this.allGuessed(game, connectedIds)) return false;
    this.completeTurn(game, 'CORRECT_GUESS', now);
    return true;
  }

  submitGuess({ gameId, playerId, guess, connectedIds, now = Date.now() }) {
    const game = this.getGame(gameId);

    if (game.status !== 'DRAWING') {
      throw this.error('TURN_NOT_ACTIVE', 'No hay un turno activo.');
    }

    if (!game.players.some(player => player.id === playerId)) {
      throw this.error('PLAYER_NOT_IN_GAME', 'No pertenecés a esta partida.');
    }

    if (game.drawerId === playerId) {
      throw this.error('DRAWER_CANNOT_GUESS', 'El dibujante no puede adivinar.');
    }

    if (now >= game.deadline) {
      this.expireTurn({ gameId, now });
      return {
        correct: false,
        expired: true,
        game: this.getPublicState(gameId)
      };
    }

    if (game.guessedIds.includes(playerId)) {
      return { correct: false, expired: false, alreadyGuessed: true };
    }

    const correct = normalizeAnswer(guess) === normalizeAnswer(game.secretWord.word);

    if (!correct) {
      return { correct: false, expired: false };
    }

    const guesser = game.players.find(player => player.id === playerId);
    const drawer = game.players.find(player => player.id === game.drawerId);

    const startedAt = game.turnStartedAt ?? (game.deadline - game.turnDurationMs);
    const elapsed = Math.max(0, Math.min(game.turnDurationMs, now - startedAt));
    const fastWindow = Math.min(POINTS.FAST_WINDOW_MS, game.turnDurationMs - POINTS.LAST_SECONDS_MS);
    const lastWindowStart = game.turnDurationMs - POINTS.LAST_SECONDS_MS;

    let points;
    if (elapsed <= fastWindow) {
      points = POINTS.MAX;
    } else if (elapsed >= lastWindowStart) {
      points = POINTS.MIN;
    } else {
      const progress = (elapsed - fastWindow) / (lastWindowStart - fastWindow);
      points = Math.max(
        POINTS.MIN,
        Math.ceil(POINTS.MAX - progress * (POINTS.MAX - POINTS.MIN))
      );
    }

    const drawerPoints = Math.floor(points * POINTS.DRAWER_PERCENT);
    guesser.score += points;
    drawer.score += drawerPoints;

    game.guessedIds.push(playerId);
    game.turnPoints[playerId] = points;
    game.turnPoints[drawer.id] = (game.turnPoints[drawer.id] || 0) + drawerPoints;

    const turnComplete = this.completeIfAllGuessed({ gameId, connectedIds, now });

    return {
      correct: true,
      turnComplete,
      points,
      drawerPoints,
      game: this.getPublicState(gameId)
    };
  }

  expireTurn({ gameId, now = Date.now() }) {
    const game = this.getGame(gameId);

    if (game.status !== 'DRAWING' || now < game.deadline) {
      return false;
    }

    game.status = 'TURN_COMPLETE';
    game.completedReason = 'TIME_EXPIRED';
    game.completedAt = now;

    return true;
  }

  nextTurn({ gameId, now = Date.now() }) {
    const game = this.getGame(gameId);

    if (game.status !== 'TURN_COMPLETE') {
      throw this.error('TURN_NOT_COMPLETE', 'El turno todavía no terminó.');
    }

    game.turnIndex += 1;

    if (game.turnIndex >= game.totalTurns) {
      game.status = 'FINISHED';
      game.deadline = null;
      game.secretWord = null;
      game.options = null;
      return this.getPublicState(gameId);
    }

    // Cada turno comienza con una pizarra completamente nueva.
    game.drawingHistory = [];

    const playerIndex =
      (game.startingDrawerIndex + game.turnIndex) % game.players.length;
    game.drawerId = game.players[playerIndex].id;
    game.round = Math.floor(game.turnIndex / game.players.length) + 1;
    game.status = 'CHOOSING_WORD';
    game.options = this.selectOptions(game.usedWordIds);
    game.rerollUsed = false;
    game.guessedIds = [];
    game.turnPoints = {};
    game.chooseDeadline = Date.now() + CHOOSE_TIME_MS;
    game.secretWord = null;
    game.deadline = null;
    game.turnStartedAt = null;
    game.completedReason = null;

    return this.getPublicState(gameId);
  }

  getPublicState(gameId) {
    const game = this.getGame(gameId);

    return {
      id: game.id,
      roomCode: game.roomCode,
      status: game.status,
      players: game.players.map(player => ({ ...player })),
      turnsPerPlayer: game.turnsPerPlayer,
      totalTurns: game.totalTurns,
      turnIndex: game.turnIndex,
      round: game.round,
      drawerId: game.drawerId,
      drawerName: game.players.find(player => player.id === game.drawerId)?.name,
      deadline: game.deadline,
      chooseDeadline: game.status === 'CHOOSING_WORD' ? (game.chooseDeadline ?? null) : null,
      rerollUsed: Boolean(game.rerollUsed),
      rerollCost: REROLL_COST,
      turnDurationMs: game.turnDurationMs,
      wordLength: game.secretWord?.word.length ?? null,
      completedReason: game.completedReason,
      guessedIds: [...game.guessedIds],
      turnPoints: { ...game.turnPoints }
    };
  }

  getSecretWordFor(gameId, playerId) {
    const game = this.getGame(gameId);

    if (game.drawerId !== playerId || !game.secretWord) return null;

    return {
      word: game.secretWord.word,
      category: game.secretWord.category
    };
  }

  getGame(gameId) {
    const game = this.games.get(gameId);

    if (!game) {
      throw this.error('GAME_NOT_FOUND', 'La partida no existe.');
    }

    return game;
  }

  error(code, message) {
    const error = new Error(message);
    error.code = code;
    return error;
  }
}

module.exports = {
  GameEngine,
  POINTS,
  DEFAULT_TURN_DURATION,
  normalizeAnswer
};
