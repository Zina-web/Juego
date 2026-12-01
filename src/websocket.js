const crypto = require('node:crypto');
const { RoomManager } = require('./rooms');
const { GameEngine } = require('./game');

function createWebSocket(io, options = {}) {
  const manager = options.manager || new RoomManager();
  const gameEngine = options.gameEngine || new GameEngine({
    turnDurationMs: options.turnDurationMs ?? 60_000,
    turnsPerPlayer: options.turnsPerPlayer ?? 3,
    randomIndex: options.randomIndex
  });

  const sessions = new Map();
  const gamesByRoom = new Map();
  const gameTimers = new Map();
  const drawingRateLimits = new Map();
  const chatRateLimits = new Map();
  const MAX_DRAWING_EVENTS_PER_SECOND = 60;
  const MAX_DRAWING_HISTORY = 5000;
  const MAX_DRAWING_PAYLOAD_KEYS = new Set([
  'gameId', 'type', 'x', 'y', 'x2', 'y2',
  'color', 'thickness', 'pressure', 'shape'
]);

  const defaultMaxPlayers = options.maxPlayers ?? 8;
  const minPlayers = options.minPlayers ?? 2;
  const interTurnDelayMs = options.interTurnDelayMs ?? 3000;

  if (!Number.isInteger(defaultMaxPlayers) ||
      defaultMaxPlayers < 2 ||
      defaultMaxPlayers > 50) {
    throw new TypeError('maxPlayers debe ser un entero entre 2 y 50.');
  }

  if (!Number.isInteger(minPlayers) ||
      minPlayers < 2 ||
      minPlayers > defaultMaxPlayers) {
    throw new TypeError('minPlayers debe estar entre 2 y maxPlayers.');
  }

  function publicRoom(room) {
    return {
      code: room.code,
      status: room.status,
      creatorId: room.creatorId,
      minPlayers: room.minPlayers,
      maxPlayers: room.maxPlayers,
      players: room.players.map(player => ({
        id: player.id,
        name: player.name,
        connected: player.connected,
        score: player.score
      }))
    };
  }

  function createIdentity() {
    return {
      playerId: crypto.randomUUID(),
      token: crypto.randomBytes(32).toString('hex')
    };
  }

  function sendError(callback, error) {
    if (typeof callback === 'function') {
      callback({
        ok: false,
        error: error.code || 'INTERNAL_ERROR',
        message: error.message || 'Error interno.'
      });
    }
  }

  function sendSuccess(callback, data) {
    if (typeof callback === 'function') {
      callback({ ok: true, ...data });
    }
  }

  function broadcastRoom(code) {
    const room = manager.getRoom(code);
    if (room) {
      io.to(`room:${code}`).emit('room:state', publicRoom(room));
    }
  }

  function broadcastGame(gameId) {
    const state = gameEngine.getPublicState(gameId);
    io.to(`room:${state.roomCode}`).emit('game:state', state);
    return state;
  }

  function saveSession(token, code, playerId, socket) {
    sessions.set(token, {
      code,
      playerId,
      socketId: socket.id
    });

    socket.data.code = code;
    socket.data.playerId = playerId;
    socket.data.token = token;
  }

  function getGameId(code) {
    return gamesByRoom.get(code);
  }

  function drawingError(code, message) {
    const error = new Error(message);
    error.code = code;
    return error;
  }

  function authorizeDrawing(socket, payload) {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      throw drawingError('INVALID_DRAWING', 'Datos de dibujo inválidos.');
    }

    const { code, playerId, token } = socket.data;
    const session = sessions.get(token);

    if (
      !code ||
      !playerId ||
      !session ||
      session.code !== code ||
      session.playerId !== playerId ||
      session.socketId !== socket.id
    ) {
      throw drawingError('UNAUTHORIZED', 'La sesión no está activa.');
    }

    const room = manager.getRoom(code);
    const player = room?.players.find(item => item.id === playerId);

    if (!player || !player.connected || !socket.rooms.has(`room:${code}`)) {
      throw drawingError('PLAYER_NOT_CONNECTED', 'El jugador no está conectado a la sala.');
    }

    const gameId = getGameId(code);

    if (!gameId || payload.gameId !== gameId) {
      throw drawingError('GAME_NOT_FOUND', 'La partida no existe.');
    }

    const game = gameEngine.games.get(gameId);

    if (!game || game.id !== gameId || game.roomCode !== code ||
        !Array.isArray(game.drawingHistory)) {
      throw drawingError('GAME_NOT_FOUND', 'No se encontró el estado de dibujo.');
    }

    if (game.status !== 'DRAWING') {
      throw drawingError('TURN_NOT_ACTIVE', 'No hay un turno de dibujo activo.');
    }

    if (Date.now() >= game.deadline) {
      if (gameEngine.expireTurn({ gameId })) {
        finishTurn(gameId, 'TIME_EXPIRED');
      }
      throw drawingError('TURN_NOT_ACTIVE', 'El tiempo de dibujo terminó.');
    }

    if (game.drawerId !== playerId) {
      throw drawingError('NOT_DRAWER', 'Solo el dibujante puede modificar la pizarra.');
    }

    return { code, playerId, gameId, game };
  }

  function consumeDrawingRate(socket) {
    const now = Date.now();
    const current = drawingRateLimits.get(socket.id);

    if (!current || now - current.startedAt >= 1000) {
      drawingRateLimits.set(socket.id, { startedAt: now, count: 1 });
      return;
    }

    if (current.count >= MAX_DRAWING_EVENTS_PER_SECOND) {
      throw drawingError('DRAWING_RATE_LIMIT', 'Estás dibujando demasiado rápido.');
    }

    current.count++;
  }

  function clearGameTimers(gameId) {
    const timers = gameTimers.get(gameId);
    if (!timers) return;

    if (timers.turn) clearTimeout(timers.turn);
    if (timers.advance) clearTimeout(timers.advance);
    if (timers.choose) clearTimeout(timers.choose);
    if (timers.hints) clearTimeout(timers.hints);

    gameTimers.delete(gameId);
  }

  function notifyDrawerOptions(gameId) {
    scheduleChooseTimer(gameId);
    const state = gameEngine.getPublicState(gameId);
    const options = gameEngine.getOptionsFor(gameId, state.drawerId);

    for (const session of sessions.values()) {
      if (
        session.code === state.roomCode &&
        session.playerId === state.drawerId
      ) {
        io.to(session.socketId).emit('game:options', {
          gameId,
          options
        });
        return;
      }
    }
  }

  function getLetterHintTimes(game) {
    const letterCount = Array.from(game.secretWord.word.normalize('NFC'))
      .filter(character => /^\p{L}$/u.test(character)).length;
    const interval = letterCount <= 5 ? 20_000 : 10_000;
    const lastHintAt = game.turnDurationMs - 10_000;
    const times = [];

    if (lastHintAt > 0) {
      for (let time = interval; time < lastHintAt; time += interval) {
        times.push(time);
      }
      times.push(lastHintAt);
    }

    return times;
  }

  function emitLetterHint(gameId) {
    const state = gameEngine.getPublicState(gameId);
    if (state.status !== 'DRAWING') return;

    const hint = gameEngine.getLetterHintFor(gameId);
    if (!hint) return;

    // La pista se envía individualmente a cada adivinador, nunca al dibujante.
    for (const session of sessions.values()) {
      if (
        session.code === state.roomCode &&
        session.playerId !== state.drawerId
      ) {
        io.to(session.socketId).emit('game:letter-hint', {
          gameId,
          pattern: hint.pattern
        });
      }
    }
  }

  function scheduleLetterHints(gameId) {
    const game = gameEngine.games.get(gameId);
    if (!game || !game.secretWord) return;

    // El patrón inicial se muestra inmediatamente.
    emitLetterHint(gameId);

    const times = getLetterHintTimes(game);
    const startedAt = game.turnStartedAt;
    let index = 0;

    function scheduleNext() {
      const state = gameEngine.getPublicState(gameId);
      if (state.status !== 'DRAWING' || index >= times.length) return;

      const timers = gameTimers.get(gameId) || {};
      timers.hints = setTimeout(() => {
        const current = gameEngine.getPublicState(gameId);
        if (current.status !== 'DRAWING') return;

        emitLetterHint(gameId);
        index += 1;
        scheduleNext();
      }, Math.max(0, startedAt + times[index] - Date.now()));

      timers.hints.unref?.();
      gameTimers.set(gameId, timers);
    }

    scheduleNext();
  }

  function scheduleChooseTimer(gameId) {
    const game = gameEngine.games.get(gameId);
    if (!game || game.status !== 'CHOOSING_WORD' || !game.chooseDeadline) return;

    const timers = gameTimers.get(gameId) || {};
    if (timers.choose) clearTimeout(timers.choose);

    const turnIndex = game.turnIndex;
    timers.choose = setTimeout(() => {
      try {
        const state = gameEngine.expireChoice({ gameId, turnIndex });
        if (!state) return;

        const secret = gameEngine.getSecretWordFor(gameId, state.drawerId);
        for (const session of sessions.values()) {
          if (secret && session.code === state.roomCode && session.playerId === state.drawerId) {
            io.to(session.socketId).emit('game:secret', { gameId, ...secret });
            break;
          }
        }

        io.to(`room:${state.roomCode}`).emit('game:chat-message', {
          playerId: null,
          name: 'Aviso',
          message: 'Se acabó el tiempo: se eligió una palabra al azar'
        });
        broadcastGame(gameId);
        scheduleTurnTimer(gameId);
        scheduleLetterHints(gameId);
      } catch (error) {
        // Si el turno cambió mientras tanto, no hay nada que hacer.
      }
    }, Math.max(0, game.chooseDeadline - Date.now()));

    timers.choose.unref?.();
    gameTimers.set(gameId, timers);
  }

  function scheduleTurnTimer(gameId) {
    const state = gameEngine.getPublicState(gameId);
    const timers = gameTimers.get(gameId) || {};

    if (timers.turn) clearTimeout(timers.turn);

    timers.turn = setTimeout(() => {
      const expired = gameEngine.expireTurn({ gameId });

      if (expired) {
        finishTurn(gameId, 'TIME_EXPIRED');
      }
    }, Math.max(0, state.deadline - Date.now()));

    timers.turn.unref?.();
    gameTimers.set(gameId, timers);
  }

  function finishTurn(gameId, reason, result = {}) {
    const state = gameEngine.getPublicState(gameId);

    if (state.status !== 'TURN_COMPLETE') return;

    const timers = gameTimers.get(gameId) || {};
    if (timers.turn) clearTimeout(timers.turn);
    if (timers.hints) clearTimeout(timers.hints);
    delete timers.hints;

    const secret = gameEngine.getSecretWordFor(gameId, state.drawerId);

    io.to(`room:${state.roomCode}`).emit('game:turn-result', {
      reason,
      answer: secret?.word || null,
      points: result.points || 0,
      drawerPoints: result.drawerPoints || 0,
      state: gameEngine.getPublicState(gameId)
    });

    const advanceTimer = setTimeout(() => {
      try {
        const next = gameEngine.nextTurn({ gameId });

        if (next.status === 'FINISHED') {
          clearGameTimers(gameId);
          io.to(`room:${next.roomCode}`).emit('game:finished', next);
          io.to(`room:${next.roomCode}`).emit('game:state', next);
          return;
        }

        broadcastGame(gameId);
        notifyDrawerOptions(gameId);
      } catch (error) {
        io.to(`room:${state.roomCode}`).emit('game:error', {
          code: error.code || 'TURN_ADVANCE_ERROR',
          message: error.message
        });
      }
    }, interTurnDelayMs);

    advanceTimer.unref?.();
    timers.advance = advanceTimer;
    gameTimers.set(gameId, timers);
  }

  function connectedIds(code) {
    return (manager.getRoom(code)?.players || [])
      .filter(player => player.connected)
      .map(player => player.id);
  }

  // El chat de quienes ya adivinaron no lo ve quien todavía está adivinando.
  function emitToSolvers(state, event, data) {
    for (const session of sessions.values()) {
      if (session.code === state.roomCode &&
          (session.playerId === state.drawerId || state.guessedIds.includes(session.playerId))) {
        io.to(session.socketId).emit(event, data);
      }
    }
  }

  io.on('connection', socket => {

    socket.on('room:create', (payload = {}, callback) => {
      try {
        const identity = createIdentity();

        const room = manager.createRoom({
          playerId: identity.playerId,
          name: payload.name,
          maxPlayers: defaultMaxPlayers,
          minPlayers
        });

        saveSession(identity.token, room.code, identity.playerId, socket);
        socket.join(`room:${room.code}`);

        sendSuccess(callback, {
          room: publicRoom(room),
          playerId: identity.playerId,
          reconnectToken: identity.token
        });

        broadcastRoom(room.code);
      } catch (error) {
        sendError(callback, error);
      }
    });

    socket.on('room:join', (payload = {}, callback) => {
      try {
        const identity = createIdentity();

        const room = manager.joinRoom({
          code: payload.code,
          playerId: identity.playerId,
          name: payload.name
        });

        saveSession(identity.token, room.code, identity.playerId, socket);
        socket.join(`room:${room.code}`);

        sendSuccess(callback, {
          room: publicRoom(room),
          playerId: identity.playerId,
          reconnectToken: identity.token
        });

        broadcastRoom(room.code);
      } catch (error) {
        sendError(callback, error);
      }
    });

    socket.on('room:start', (payload = {}, callback) => {
      try {
        const code = socket.data.code;

        if (!code || code !== String(payload.code || '').toUpperCase()) {
          const error = new Error('No pertenecés a esta sala.');
          error.code = 'NOT_IN_ROOM';
          throw error;
        }

        const room = manager.startRoom({
          code,
          playerId: socket.data.playerId
        });

        const game = gameEngine.start({ room });
        gamesByRoom.set(code, game.id);

        sendSuccess(callback, {
          room: publicRoom(room),
          game
        });

        broadcastRoom(code);
        broadcastGame(game.id);
        notifyDrawerOptions(game.id);
      } catch (error) {
        sendError(callback, error);
      }
    });

    socket.on('room:rematch', (payload = {}, callback) => {
      try {
        const code = socket.data.code;

        if (!code || code !== String(payload.code || '').toUpperCase()) {
          const error = new Error('No pertenecés a esta sala.');
          error.code = 'NOT_IN_ROOM';
          throw error;
        }

        const oldGameId = gamesByRoom.get(code);
        if (!oldGameId) {
          const error = new Error('No hay una partida para reiniciar.');
          error.code = 'GAME_NOT_FOUND';
          throw error;
        }

        const oldState = gameEngine.getPublicState(oldGameId);
        if (oldState.status !== 'FINISHED') {
          const error = new Error('La revancha solo está disponible cuando termina la partida.');
          error.code = 'GAME_NOT_FINISHED';
          throw error;
        }

        const room = manager.prepareRematch({
          code,
          playerId: socket.data.playerId
        });

        clearGameTimers(oldGameId);
        const game = gameEngine.start({ room });
        gamesByRoom.set(code, game.id);
        if (gameEngine.games && typeof gameEngine.games.delete === 'function') {
          gameEngine.games.delete(oldGameId);
        }

        sendSuccess(callback, {
          room: publicRoom(room),
          game
        });

        broadcastRoom(code);
        broadcastGame(game.id);
        notifyDrawerOptions(game.id);
      } catch (error) {
        sendError(callback, error);
      }
    });

    socket.on('room:reconnect', (payload = {}, callback) => {
      try {
        const token = String(payload.reconnectToken || '');
        const session = sessions.get(token);

        if (!session || session.code !== String(payload.code || '').toUpperCase()) {
          const error = new Error('Token de reconexión inválido.');
          error.code = 'INVALID_TOKEN';
          throw error;
        }

        const room = manager.reconnectPlayer({
          code: session.code,
          playerId: session.playerId
        });

        saveSession(token, session.code, session.playerId, socket);
        socket.join(`room:${session.code}`);

        sendSuccess(callback, {
          room: publicRoom(room),
          playerId: session.playerId
        });

        broadcastRoom(session.code);

        const gameId = getGameId(session.code);
        if (gameId) {
          const state = broadcastGame(gameId);

          if (state.drawerId === session.playerId &&
              state.status === 'CHOOSING_WORD') {
            notifyDrawerOptions(gameId);
          }

          if (state.drawerId === session.playerId &&
              state.status === 'DRAWING') {
            const secret = gameEngine.getSecretWordFor(gameId, session.playerId);
            socket.emit('game:secret', { gameId, ...secret });
          }

          if (state.status === 'DRAWING' && state.drawerId !== session.playerId) {
            const hint = gameEngine.getLetterHintFor(gameId);
            if (hint) socket.emit('game:letter-hint', { gameId, pattern: hint.pattern });
          }

          const game = gameEngine.games.get(gameId);
          if (game && Array.isArray(game.drawingHistory)) {
            socket.emit('game:drawing-history', {
              gameId,
              history: game.drawingHistory
            });
          }
        }
      } catch (error) {
        sendError(callback, error);
      }
    });

    socket.on('game:reroll-options', (payload = {}, callback) => {
      try {
        const code = socket.data.code;
        const gameId = code && getGameId(code);

        if (!gameId || payload.gameId !== gameId) {
          const error = new Error('La partida no existe.');
          error.code = 'GAME_NOT_FOUND';
          throw error;
        }

        gameEngine.rerollOptions({
          gameId,
          playerId: socket.data.playerId
        });

        {
          const rs = gameEngine.getPublicState(gameId);
          const rp = rs.players.find(p => p.id === socket.data.playerId);
          io.to(`room:${rs.roomCode}`).emit('game:chat-message', {
            playerId: null,
            name: 'Aviso',
            message: `${rp ? rp.name : 'El dibujante'} cambió de palabra (−${rs.rerollCost} puntos)`
          });
          broadcastGame(gameId);
        }

        sendSuccess(callback, {});
        notifyDrawerOptions(gameId);
      } catch (error) {
        sendError(callback, error);
      }
    });

    socket.on('game:choose-word', (payload = {}, callback) => {
      try {
        const code = socket.data.code;
        const gameId = code && getGameId(code);

        if (!gameId || payload.gameId !== gameId) {
          const error = new Error('La partida no existe.');
          error.code = 'GAME_NOT_FOUND';
          throw error;
        }

        const state = gameEngine.chooseWord({
          gameId,
          playerId: socket.data.playerId,
          wordId: payload.wordId
        });

        const secret = gameEngine.getSecretWordFor(gameId, socket.data.playerId);
        socket.emit('game:secret', { gameId, ...secret });

        sendSuccess(callback, { game: state });
        broadcastGame(gameId);
        scheduleTurnTimer(gameId);
        scheduleLetterHints(gameId);
      } catch (error) {
        sendError(callback, error);
      }
    });

    socket.on('game:draw', (payload = {}, callback) => {
      try {
        if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
          throw drawingError('INVALID_DRAWING', 'Datos de dibujo inválidos.');
        }

        if (Object.keys(payload).some(key => !MAX_DRAWING_PAYLOAD_KEYS.has(key))) {
          throw drawingError('INVALID_DRAWING', 'El evento contiene campos no permitidos.');
        }

        const { code, playerId, gameId, game } = authorizeDrawing(socket, payload);
        const type = payload.type;

        if (!['start', 'move', 'end', 'shape', 'fill'].includes(type)) {
          throw drawingError('INVALID_DRAWING_TYPE', 'Tipo de herramienta inválido.');
        }

        const validCoordinate = value =>
          Number.isFinite(value) && value >= 0 && value <= 1;

        if (!validCoordinate(payload.x) || !validCoordinate(payload.y)) {
          throw drawingError('INVALID_COORDINATES', 'Las coordenadas deben estar entre 0 y 1.');
        }

        if (
          typeof payload.color !== 'string' ||
          !/^#[0-9a-fA-F]{6}$/.test(payload.color)
        ) {
          throw drawingError('INVALID_COLOR', 'El color debe ser hexadecimal de seis dígitos.');
        }

        const eventKeys = {
          start: ['gameId', 'type', 'x', 'y', 'color', 'thickness', 'pressure'],
          move: ['gameId', 'type', 'x', 'y', 'color', 'thickness', 'pressure'],
          end: ['gameId', 'type', 'x', 'y', 'color', 'thickness', 'pressure'],
          shape: ['gameId', 'type', 'x', 'y', 'x2', 'y2', 'color', 'thickness', 'shape'],
          fill: ['gameId', 'type', 'x', 'y', 'color']
        };

        if (Object.keys(payload).some(key => !eventKeys[type].includes(key))) {
          throw drawingError('INVALID_DRAWING', 'Campos incorrectos para esta herramienta.');
        }

        const drawingEvent = {
          sequence: game.drawingHistory.length,
          playerId,
          type,
          x: payload.x,
          y: payload.y,
          color: payload.color.toLowerCase()
        };

        if (type === 'start' || type === 'move' || type === 'end') {
          if (!Number.isFinite(payload.thickness) ||
              payload.thickness < 1 || payload.thickness > 24) {
            throw drawingError('INVALID_THICKNESS', 'El grosor debe estar entre 1 y 24.');
          }

          const pressure = payload.pressure === undefined ? 1 : payload.pressure;
          if (!Number.isFinite(pressure) || pressure < 0.1 || pressure > 1) {
            throw drawingError('INVALID_PRESSURE', 'La presión debe estar entre 0.1 y 1.');
          }

          drawingEvent.thickness = payload.thickness;
          drawingEvent.pressure = pressure;
        }

        if (type === 'shape') {
          if (!['line', 'rectangle', 'ellipse'].includes(payload.shape)) {
            throw drawingError('INVALID_SHAPE', 'La figura solicitada no es válida.');
          }

          if (!validCoordinate(payload.x2) || !validCoordinate(payload.y2)) {
            throw drawingError('INVALID_COORDINATES', 'Las coordenadas finales no son válidas.');
          }

          if (!Number.isFinite(payload.thickness) ||
              payload.thickness < 1 || payload.thickness > 24) {
            throw drawingError('INVALID_THICKNESS', 'El grosor debe estar entre 1 y 24.');
          }

          drawingEvent.shape = payload.shape;
          drawingEvent.x2 = payload.x2;
          drawingEvent.y2 = payload.y2;
          drawingEvent.thickness = payload.thickness;
        }

        if (type === 'fill') {
          const lastFillAt = socket.data.lastFillAt || 0;
          const now = Date.now();

          if (now - lastFillAt < 350) {
            throw drawingError('DRAWING_RATE_LIMIT', 'Esperá un momento antes de volver a rellenar.');
          }

          const fillsThisTurn = game.drawingHistory.filter(item => item.type === 'fill').length;
          if (fillsThisTurn >= 20) {
            throw drawingError('FILL_LIMIT_REACHED', 'Se alcanzó el límite de rellenos de este turno.');
          }

          socket.data.lastFillAt = now;
        }

        consumeDrawingRate(socket);

        if (game.drawingHistory.length >= MAX_DRAWING_HISTORY) {
          throw drawingError('DRAWING_HISTORY_FULL', 'Se alcanzó el límite de eventos de este turno.');
        }

        game.drawingHistory.push(drawingEvent);

        socket.to(`room:${code}`).emit('game:draw', {
          gameId,
          drawing: drawingEvent
        });

        sendSuccess(callback, { sequence: drawingEvent.sequence });
      } catch (error) {
        sendError(callback, error);
      }
    });

    socket.on('game:clear', (payload = {}, callback) => {
      try {
        if (
          !payload ||
          typeof payload !== 'object' ||
          Array.isArray(payload) ||
          Object.keys(payload).some(key => key !== 'gameId')
        ) {
          throw drawingError('INVALID_DRAWING', 'Solicitud de borrado inválida.');
        }

        const { code, playerId, gameId, game } = authorizeDrawing(socket, payload);
        consumeDrawingRate(socket);

        game.drawingHistory = [];
        socket.to(`room:${code}`).emit('game:clear', {
          gameId,
          playerId
        });

        sendSuccess(callback, {});
      } catch (error) {
        sendError(callback, error);
      }
    });


    socket.on('game:chat', (payload = {}, callback) => {
      try {
        const { code, playerId, token } = socket.data;
        const session = sessions.get(token);

        if (
          !code || !playerId || !token || !session ||
          session.code !== code ||
          session.playerId !== playerId ||
          session.socketId !== socket.id ||
          !socket.rooms.has(`room:${code}`)
        ) {
          const error = new Error('La sesión no está activa.');
          error.code = 'UNAUTHORIZED';
          throw error;
        }

        const gameId = getGameId(code);
        if (!gameId || payload.gameId !== gameId) {
          const error = new Error('La partida no existe.');
          error.code = 'GAME_NOT_FOUND';
          throw error;
        }

        const game = gameEngine.games.get(gameId);
        const room = manager.getRoom(code);
        const player = room?.players.find(item => item.id === playerId);

        if (
          !game ||
          !['CHOOSING_WORD', 'DRAWING'].includes(game.status) ||
          !player ||
          !player.connected
        ) {
          const error = new Error('El chat no está disponible en este momento.');
          error.code = 'TURN_NOT_ACTIVE';
          throw error;
        }

        if (typeof payload.message !== 'string') {
          const error = new Error('Mensaje inválido.');
          error.code = 'INVALID_CHAT_MESSAGE';
          throw error;
        }

        const message = payload.message.trim();
        if (!message || message.length > 200) {
          const error = new Error('El mensaje debe tener entre 1 y 200 caracteres.');
          error.code = 'INVALID_CHAT_MESSAGE';
          throw error;
        }

        const now = Date.now();
        const previous = chatRateLimits.get(socket.id);

        if (previous && now - previous.startedAt < 5000 && previous.count >= 5) {
          const error = new Error('Esperá unos segundos antes de enviar más mensajes.');
          error.code = 'CHAT_RATE_LIMIT';
          throw error;
        }

        if (!previous || now - previous.startedAt >= 5000) {
          chatRateLimits.set(socket.id, { startedAt: now, count: 1 });
        } else {
          previous.count += 1;
        }

        io.to(`room:${code}`).emit('game:chat-message', {
          playerId,
          name: player.name || 'Jugador',
          message
        });

        sendSuccess(callback, {});
      } catch (error) {
        sendError(callback, error);
      }
    });

    socket.on('game:guess', (payload = {}, callback) => {
      try {
        const code = socket.data.code;
        const gameId = code && getGameId(code);

        if (!gameId || payload.gameId !== gameId) {
          const error = new Error('La partida no existe.');
          error.code = 'GAME_NOT_FOUND';
          throw error;
        }

        const guess = String(payload.guess || '').trim();

        if (!guess || guess.length > 80) {
          const error = new Error('La respuesta debe tener entre 1 y 80 caracteres.');
          error.code = 'INVALID_GUESS';
          throw error;
        }

        const result = gameEngine.submitGuess({
          gameId,
          playerId: socket.data.playerId,
          guess,
          connectedIds: connectedIds(code)
        });

        const guesserName = manager.getRoom(code)?.players
          .find(item => item.id === socket.data.playerId)?.name || 'Jugador';

        if (result.alreadyGuessed) {
          emitToSolvers(gameEngine.getPublicState(gameId), 'game:chat-message', {
            playerId: socket.data.playerId,
            name: `✅ ${guesserName}`,
            message: guess
          });
          sendSuccess(callback, { correct: false, alreadyGuessed: true });
        } else if (result.correct) {
          sendSuccess(callback, {
            correct: true,
            points: result.points,
            drawerPoints: result.drawerPoints
          });

          const state = gameEngine.getPublicState(gameId);
          io.to(`room:${code}`).emit('game:player-guessed', {
            gameId,
            players: state.players,
            guessedIds: state.guessedIds
          });
          io.to(`room:${code}`).emit('game:chat-message', {
            playerId: null,
            name: 'Aviso',
            message: `${guesserName} adivinó la palabra (+${result.points} puntos)`
          });

          if (result.turnComplete) finishTurn(gameId, 'CORRECT_GUESS', result);
        } else if (result.expired) {
          sendSuccess(callback, {
            correct: false,
            expired: true
          });

          finishTurn(gameId, 'TIME_EXPIRED');
        } else {
          const room = manager.getRoom(code);
          const player = room?.players.find(
            item => item.id === socket.data.playerId
          );

          io.to(`room:${code}`).emit('game:guess-message', {
            playerId: socket.data.playerId,
            name: player?.name || 'Jugador',
            guess
          });

          sendSuccess(callback, { correct: false });
        }
      } catch (error) {
        sendError(callback, error);
      }
    });

    socket.on('disconnect', () => {
      drawingRateLimits.delete(socket.id);
      chatRateLimits.delete(socket.id);
      const { code, playerId, token } = socket.data;

      if (!code || !playerId) return;

      const session = sessions.get(token);

      if (!session || session.socketId !== socket.id) return;

      try {
        manager.disconnectPlayer({ code, playerId });
        broadcastRoom(code);

        // Si quienes siguen conectados ya adivinaron, no hace falta esperar.
        const gameId = getGameId(code);
        if (gameId && gameEngine.completeIfAllGuessed({ gameId, connectedIds: connectedIds(code) })) {
          finishTurn(gameId, 'CORRECT_GUESS');
        }
      } catch {
        // La sala pudo haber expirado.
      }
    });
  });

  function sweepExpired(now = Date.now()) {
    const result = manager.sweepExpired(now);

    for (const [token, session] of sessions) {
      const room = manager.getRoom(session.code);
      const playerExists = room?.players.some(
        player => player.id === session.playerId
      );

      if (!playerExists) sessions.delete(token);
    }

    return result;
  }

  return {
    manager,
    gameEngine,
    sweepExpired,
    getSessionCount: () => sessions.size
  };
}

module.exports = { createWebSocket };
