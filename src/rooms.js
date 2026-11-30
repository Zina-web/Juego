const crypto = require('node:crypto');

const ROOM_CODE_LENGTH = 6;
const RECONNECT_TIMEOUT = 90_000;
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function fail(code, message) {
  const error = new Error(message);
  error.code = code;
  throw error;
}

function normalizeCode(code) {
  return String(code || '').trim().toUpperCase();
}

function validateName(name) {
  const value = String(name || '').trim();
  if (!value || value.length > 20) {
    fail('INVALID_NAME', 'El nombre debe tener entre 1 y 20 caracteres.');
  }
  return value;
}

function snapshot(room) {
  return structuredClone(room);
}

class RoomManager {
  constructor({ codeGenerator } = {}) {
    this.rooms = new Map();
    this.codeGenerator = codeGenerator || (() => {
      const bytes = crypto.randomBytes(ROOM_CODE_LENGTH);
      return Array.from(bytes, byte => CODE_CHARS[byte % CODE_CHARS.length]).join('');
    });
  }

  createRoom({ playerId, name, maxPlayers = 2, minPlayers = 2 }) {
    if (!playerId) fail('INVALID_PLAYER', 'Identificador de jugador inválido.');
    if (!Number.isInteger(maxPlayers) || maxPlayers < 2 || maxPlayers > 50) {
      fail('INVALID_CAPACITY', 'La capacidad debe estar entre 2 y 50 jugadores.');
    }
    if (!Number.isInteger(minPlayers) || minPlayers < 2 || minPlayers > maxPlayers) {
      fail('INVALID_MINIMUM', 'Cantidad mínima de jugadores inválida.');
    }

    const playerName = validateName(name);
    let code;

    for (let attempt = 0; attempt < 20; attempt++) {
      code = normalizeCode(this.codeGenerator());
      if (code.length === ROOM_CODE_LENGTH && !this.rooms.has(code)) break;
      code = null;
    }

    if (!code) fail('CODE_GENERATION_FAILED', 'No se pudo generar un código único.');

    const room = {
      code,
      status: 'WAITING',
      creatorId: String(playerId),
      minPlayers,
      maxPlayers,
      createdAt: Date.now(),
      players: [{
        id: String(playerId),
        name: playerName,
        connected: true,
        reconnectUntil: null,
        score: 0
      }]
    };

    this.rooms.set(code, room);
    return snapshot(room);
  }

  joinRoom({ code, playerId, name }) {
    const normalized = normalizeCode(code);
    const room = this.rooms.get(normalized);

    if (!room) fail('ROOM_NOT_FOUND', 'La sala no existe.');
    if (room.status !== 'WAITING') fail('ROOM_STARTED', 'La partida ya comenzó.');
    if (!playerId) fail('INVALID_PLAYER', 'Identificador de jugador inválido.');

    const id = String(playerId);
    if (room.players.some(player => player.id === id)) {
      fail('ALREADY_JOINED', 'Este jugador ya pertenece a la sala.');
    }
    if (room.players.length >= room.maxPlayers) {
      fail('ROOM_FULL', 'La sala está completa.');
    }

    room.players.push({
      id,
      name: validateName(name),
      connected: true,
      reconnectUntil: null,
      score: 0
    });

    return snapshot(room);
  }

  startRoom({ code, playerId }) {
    const room = this.rooms.get(normalizeCode(code));

    if (!room) fail('ROOM_NOT_FOUND', 'La sala no existe.');
    if (room.status !== 'WAITING') fail('ROOM_STARTED', 'La partida ya comenzó.');
    if (room.creatorId !== String(playerId)) {
      fail('NOT_CREATOR', 'Solo el creador puede comenzar la partida.');
    }

    const connected = room.players.filter(player => player.connected).length;
    if (connected < room.minPlayers) {
      fail('NOT_ENOUGH_PLAYERS', 'Todavía no hay suficientes jugadores conectados.');
    }

    room.status = 'PLAYING';
    room.startedAt = Date.now();

    return snapshot(room);
  }

  prepareRematch({ code, playerId }) {
    const room = this.rooms.get(normalizeCode(code));

    if (!room) fail('ROOM_NOT_FOUND', 'La sala no existe.');
    if (room.status !== 'PLAYING') {
      fail('ROOM_NOT_PLAYING', 'Esta sala no tiene una partida finalizada.');
    }
    if (room.creatorId !== String(playerId)) {
      fail('NOT_CREATOR', 'Solo el creador puede iniciar la revancha.');
    }

    const connected = room.players.filter(player => player.connected).length;
    if (connected < room.minPlayers) {
      fail('NOT_ENOUGH_PLAYERS', 'Se necesitan suficientes jugadores conectados para la revancha.');
    }

    for (const player of room.players) player.score = 0;
    room.startedAt = Date.now();
    return snapshot(room);
  }

  disconnectPlayer({ code, playerId, now = Date.now() }) {
    const room = this.rooms.get(normalizeCode(code));
    if (!room) fail('ROOM_NOT_FOUND', 'La sala no existe.');

    const player = room.players.find(item => item.id === String(playerId));
    if (!player) fail('PLAYER_NOT_FOUND', 'El jugador no pertenece a esta sala.');

    player.connected = false;
    player.reconnectUntil = now + RECONNECT_TIMEOUT;

    if (room.status === 'WAITING' && room.creatorId === player.id) {
      const nextCreator = room.players.find(item => item.connected);
      if (nextCreator) room.creatorId = nextCreator.id;
    }

    return snapshot(room);
  }

  reconnectPlayer({ code, playerId, now = Date.now() }) {
    const room = this.rooms.get(normalizeCode(code));
    if (!room) fail('ROOM_NOT_FOUND', 'La sala ya no existe.');

    const player = room.players.find(item => item.id === String(playerId));
    if (!player) fail('PLAYER_NOT_FOUND', 'No se encontró al jugador.');

    if (player.connected) {
      fail('PLAYER_CONNECTED', 'El jugador ya está conectado.');
    }
    if (player.reconnectUntil === null || now > player.reconnectUntil) {
      fail('RECONNECT_EXPIRED', 'El tiempo para reconectarse terminó.');
    }

    player.connected = true;
    player.reconnectUntil = null;

    return snapshot(room);
  }

  getRoom(code) {
    const room = this.rooms.get(normalizeCode(code));
    return room ? snapshot(room) : null;
  }

  sweepExpired(now = Date.now()) {
    let removedPlayers = 0;
    let removedRooms = 0;

    for (const [code, room] of this.rooms) {
      const previousLength = room.players.length;

      room.players = room.players.filter(player =>
        player.connected ||
        player.reconnectUntil === null ||
        now <= player.reconnectUntil
      );

      removedPlayers += previousLength - room.players.length;

      if (room.players.length === 0) {
        this.rooms.delete(code);
        removedRooms++;
        continue;
      }

      if (!room.players.some(player => player.id === room.creatorId)) {
        room.creatorId = room.players.find(player => player.connected)?.id
          || room.players[0].id;
      }
    }

    return { removedPlayers, removedRooms };
  }
}

module.exports = { RoomManager, RECONNECT_TIMEOUT };
