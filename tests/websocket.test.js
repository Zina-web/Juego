import { describe, it, expect, beforeEach, afterEach } from 'vitest';
const { io } = require('socket.io-client');
const { createServer } = require('../server');

describe('WebSocket - integración multijugador', () => {
  let server;
  let url;
  let clients;

  async function connectClient() {
    const socket = io(url, {
      transports: ['websocket'],
      reconnection: false,
      timeout: 3000
    });

    clients.push(socket);

    await new Promise((resolve, reject) => {
      socket.once('connect', resolve);
      socket.once('connect_error', reject);
    });

    return socket;
  }

  async function emitAck(socket, event, payload = {}) {
    return socket.timeout(3000).emitWithAck(event, payload);
  }

  async function createDrawingGame() {
    const first = await connectClient();
    const second = await connectClient();

    const created = await emitAck(first, 'room:create', {
      name: 'Dibujante'
    });

    const joined = await emitAck(second, 'room:join', {
      code: created.room.code,
      name: 'Adivinador'
    });

    const optionsPromise = new Promise(resolve => {
      first.once('game:options', resolve);
    });

    const started = await emitAck(first, 'room:start', {
      code: created.room.code
    });

    const optionsData = await optionsPromise;
    const chosen = optionsData.options[0];

    const selected = await emitAck(first, 'game:choose-word', {
      gameId: started.game.id,
      wordId: chosen.id
    });

    if (!selected.ok || selected.game.status !== 'DRAWING') {
      throw new Error('No se pudo preparar el turno de dibujo.');
    }

    return { first, second, created, joined, started, chosen };
  }

  const validStroke = gameId => ({
    gameId,
    type: 'start',
    x: 0.25,
    y: 0.5,
    color: '#ff00aa',
    thickness: 4,
    pressure: 1
  });

  beforeEach(async () => {
    clients = [];
    server = createServer({ maxPlayers: 2, randomIndex: () => 0, interTurnDelayMs: 100 });

    await new Promise(resolve => {
      server.httpServer.listen(0, '127.0.0.1', resolve);
    });

    const port = server.httpServer.address().port;
    url = `http://127.0.0.1:${port}`;
  });

  afterEach(async () => {
    for (const client of clients) {
      if (client.connected) client.disconnect();
    }

    await new Promise(resolve => server.close(resolve));
  });

  it('permite crear una sala y conectar un segundo jugador', async () => {
    const first = await connectClient();
    const second = await connectClient();

    const created = await emitAck(first, 'room:create', {
      name: 'Jugador Uno'
    });

    expect(created.ok).toBe(true);
    expect(created.room.status).toBe('WAITING');
    expect(created.room.players).toHaveLength(1);

    const joined = await emitAck(second, 'room:join', {
      code: created.room.code,
      name: 'Jugador Dos'
    });

    expect(joined.ok).toBe(true);
    expect(joined.room.players).toHaveLength(2);
    expect(joined.room.players[1].name).toBe('Jugador Dos');
  });

  it('no permite que el cliente aumente la capacidad de la sala', async () => {
    const first = await connectClient();
    const second = await connectClient();
    const third = await connectClient();

    const created = await emitAck(first, 'room:create', {
      name: 'Creador',
      maxPlayers: 50
    });

    expect(created.ok).toBe(true);
    expect(created.room.maxPlayers).toBe(2);

    await emitAck(second, 'room:join', {
      code: created.room.code,
      name: 'Jugador Dos'
    });

    const rejected = await emitAck(third, 'room:join', {
      code: created.room.code,
      name: 'Jugador Tres'
    });

    expect(rejected.ok).toBe(false);
  });

  it('impide entrar cuando la sala está completa', async () => {
    const first = await connectClient();
    const second = await connectClient();
    const third = await connectClient();

    const created = await emitAck(first, 'room:create', {
      name: 'Jugador Uno'
    });

    const joined = await emitAck(second, 'room:join', {
      code: created.room.code,
      name: 'Jugador Dos'
    });

    expect(joined.ok).toBe(true);

    const rejected = await emitAck(third, 'room:join', {
      code: created.room.code,
      name: 'Jugador Tres'
    });

    expect(rejected.ok).toBe(false);
  });

  it('solo permite comenzar al creador y con dos jugadores', async () => {
    const first = await connectClient();
    const second = await connectClient();

    const created = await emitAck(first, 'room:create', {
      name: 'Creador'
    });

    const earlyStart = await emitAck(first, 'room:start', {
      code: created.room.code
    });

    expect(earlyStart.ok).toBe(false);

    await emitAck(second, 'room:join', {
      code: created.room.code,
      name: 'Invitado'
    });

    const unauthorized = await emitAck(second, 'room:start', {
      code: created.room.code
    });

    expect(unauthorized.ok).toBe(false);

    const started = await emitAck(first, 'room:start', {
      code: created.room.code
    });

    expect(started.ok).toBe(true);
    expect(started.room.status).toBe('PLAYING');
  });

  it('integra inicio, palabra secreta, adivinanza y puntuación', async () => {
    const first = await connectClient();
    const second = await connectClient();

    const created = await emitAck(first, 'room:create', {
      name: 'Dibujante'
    });

    const joined = await emitAck(second, 'room:join', {
      code: created.room.code,
      name: 'Adivinador'
    });

    let receivedOptions = false;
    let secondReceivedOptions = false;
    let receivedSecret = false;
    let secondReceivedSecret = false;

    const optionsPromise = new Promise(resolve => {
      first.once('game:options', data => {
        receivedOptions = true;
        resolve(data);
      });
    });

    second.on('game:options', () => {
      secondReceivedOptions = true;
    });

    second.on('game:secret', () => {
      secondReceivedSecret = true;
    });

    const started = await emitAck(first, 'room:start', {
      code: created.room.code
    });

    expect(started.ok).toBe(true);
    expect(started.game.status).toBe('CHOOSING_WORD');
    expect(JSON.stringify(started.game)).not.toContain('"word"');

    const optionsData = await optionsPromise;
    expect(optionsData.options).toHaveLength(3);

    const chosen = optionsData.options[0];

    const secretPromise = new Promise(resolve => {
      first.once('game:secret', data => {
        receivedSecret = true;
        resolve(data);
      });
    });

    const chosenResult = await emitAck(first, 'game:choose-word', {
      gameId: started.game.id,
      wordId: chosen.id
    });

    expect(chosenResult.ok).toBe(true);
    expect(chosenResult.game.status).toBe('DRAWING');

    const secret = await secretPromise;
    expect(secret.word).toBe(chosen.word);

    await new Promise(resolve => setTimeout(resolve, 30));

    expect(receivedOptions).toBe(true);
    expect(secondReceivedOptions).toBe(false);
    expect(receivedSecret).toBe(true);
    expect(secondReceivedSecret).toBe(false);

    const resultPromise = new Promise(resolve => {
      first.once('game:turn-result', resolve);
    });

    const guessResult = await emitAck(second, 'game:guess', {
      gameId: started.game.id,
      guess: chosen.word.toUpperCase()
    });

    expect(guessResult.ok).toBe(true);
    expect(guessResult.correct).toBe(true);
    expect(guessResult.points).toBe(100);
    expect(guessResult.drawerPoints).toBe(10);

    const turnResult = await resultPromise;

    expect(turnResult.reason).toBe('CORRECT_GUESS');
    expect(turnResult.answer).toBe(chosen.word);
    expect(turnResult.state.players.find(p => p.id === created.playerId).score)
      .toBe(10);
    expect(turnResult.state.players.find(p => p.id === joined.playerId).score)
      .toBe(100);
  });

  it('permite al dibujante conversar sin convertir el mensaje en una adivinanza', async () => {
    const { first, second, started } = await createDrawingGame();

    const receivedByDrawer = new Promise(resolve => {
      first.once('game:chat-message', resolve);
    });
    const receivedByGuesser = new Promise(resolve => {
      second.once('game:chat-message', resolve);
    });

    const response = await emitAck(first, 'game:chat', {
      gameId: started.game.id,
      message: '¡Qué lindo dibujo!'
    });

    expect(response.ok).toBe(true);

    const [drawerMessage, guesserMessage] = await Promise.all([
      receivedByDrawer,
      receivedByGuesser
    ]);

    expect(drawerMessage.message).toBe('¡Qué lindo dibujo!');
    expect(guesserMessage).toEqual(drawerMessage);
    expect(drawerMessage.name).toBe('Dibujante');
  });

  it('permite reconectar usando el token privado', async () => {
    const first = await connectClient();
    const second = await connectClient();

    const created = await emitAck(first, 'room:create', {
      name: 'Creador'
    });

    await emitAck(second, 'room:join', {
      code: created.room.code,
      name: 'Invitado'
    });

    const playerId = created.playerId;

    const disconnectedState = new Promise(resolve => {
      const handler = room => {
        const player = room.players.find(item => item.id === playerId);

        if (player && !player.connected) {
          second.off('room:state', handler);
          resolve(room);
        }
      };

      second.on('room:state', handler);
    });

    first.disconnect();

    const roomAfterDisconnect = await disconnectedState;

    expect(
      roomAfterDisconnect.players.find(item => item.id === playerId).connected
    ).toBe(false);

    const recovered = await connectClient();

    const result = await emitAck(recovered, 'room:reconnect', {
      code: created.room.code,
      reconnectToken: created.reconnectToken
    });

    expect(result.ok).toBe(true);
    expect(result.playerId).toBe(playerId);

    const player = result.room.players.find(item => item.id === playerId);
    expect(player.connected).toBe(true);
  });

  it('permite dibujar y borrar, y sincroniza ambos eventos', async () => {
    const { first, second, started } = await createDrawingGame();
    const gameId = started.game.id;

    const drawPromise = new Promise(resolve => {
      second.once('game:draw', resolve);
    });

    const drawResult = await emitAck(first, 'game:draw', validStroke(gameId));

    expect(drawResult.ok).toBe(true);
    expect(drawResult.sequence).toBe(0);

    const received = await drawPromise;
    expect(received.gameId).toBe(gameId);
    expect(received.drawing).toMatchObject({
      sequence: 0,
      type: 'start',
      x: 0.25,
      y: 0.5,
      color: '#ff00aa',
      thickness: 4,
      pressure: 1
    });

    const game = server.websocket.gameEngine.games.get(gameId);
    expect(game.drawingHistory).toHaveLength(1);

    const clearPromise = new Promise(resolve => {
      second.once('game:clear', resolve);
    });

    const clearResult = await emitAck(first, 'game:clear', { gameId });
    expect(clearResult.ok).toBe(true);

    const cleared = await clearPromise;
    expect(cleared.gameId).toBe(gameId);
    expect(cleared.playerId).toBe(started.game.drawerId);
    expect(game.drawingHistory).toHaveLength(0);
  });

  it('acepta y sincroniza figuras y relleno', async () => {
    const { first, second, started } = await createDrawingGame();
    const gameId = started.game.id;

    const shapePromise = new Promise(resolve => {
      second.once('game:draw', resolve);
    });

    const shapeResult = await emitAck(first, 'game:draw', {
      gameId,
      type: 'shape',
      shape: 'rectangle',
      x: 0.1,
      y: 0.2,
      x2: 0.8,
      y2: 0.7,
      color: '#22c55e',
      thickness: 5
    });

    expect(shapeResult.ok).toBe(true);
    const shapeReceived = await shapePromise;
    expect(shapeReceived.drawing).toMatchObject({
      type: 'shape',
      shape: 'rectangle',
      x: 0.1,
      y: 0.2,
      x2: 0.8,
      y2: 0.7,
      color: '#22c55e',
      thickness: 5
    });

    const fillPromise = new Promise(resolve => {
      second.once('game:draw', resolve);
    });

    const fillResult = await emitAck(first, 'game:draw', {
      gameId,
      type: 'fill',
      x: 0.5,
      y: 0.5,
      color: '#ef4444'
    });

    expect(fillResult.ok).toBe(true);
    const fillReceived = await fillPromise;
    expect(fillReceived.drawing).toMatchObject({
      type: 'fill',
      x: 0.5,
      y: 0.5,
      color: '#ef4444'
    });

    const game = server.websocket.gameEngine.games.get(gameId);
    expect(game.drawingHistory).toHaveLength(2);
  });

  it('rechaza dibujo y borrado del jugador que no es el dibujante', async () => {
    const { first, second, started } = await createDrawingGame();
    const gameId = started.game.id;
    const game = server.websocket.gameEngine.games.get(gameId);

    const drawResult = await emitAck(
      second, 'game:draw', validStroke(gameId)
    );

    expect(drawResult.ok).toBe(false);
    expect(drawResult.error).toBe('NOT_DRAWER');

    const clearResult = await emitAck(
      second, 'game:clear', { gameId }
    );

    expect(clearResult.ok).toBe(false);
    expect(clearResult.error).toBe('NOT_DRAWER');
    expect(game.drawingHistory).toHaveLength(0);
  });

  it('rechaza payloads y parámetros de dibujo inválidos', async () => {
    const { first, started } = await createDrawingGame();
    const gameId = started.game.id;

    const invalidPayload = await emitAck(first, 'game:draw', null);
    expect(invalidPayload.ok).toBe(false);
    expect(invalidPayload.error).toBe('INVALID_DRAWING');

    const invalidType = await emitAck(first, 'game:draw', {
      ...validStroke(gameId),
      type: 'erase'
    });
    expect(invalidType.error).toBe('INVALID_DRAWING_TYPE');

    const invalidCoordinates = await emitAck(first, 'game:draw', {
      ...validStroke(gameId),
      x: 1.5
    });
    expect(invalidCoordinates.error).toBe('INVALID_COORDINATES');

    const invalidColor = await emitAck(first, 'game:draw', {
      ...validStroke(gameId),
      color: 'red'
    });
    expect(invalidColor.error).toBe('INVALID_COLOR');

    const invalidThickness = await emitAck(first, 'game:draw', {
      ...validStroke(gameId),
      thickness: 30
    });
    expect(invalidThickness.error).toBe('INVALID_THICKNESS');

    const invalidPressure = await emitAck(first, 'game:draw', {
      ...validStroke(gameId),
      pressure: 2
    });
    expect(invalidPressure.error).toBe('INVALID_PRESSURE');

    const unexpectedField = await emitAck(first, 'game:draw', {
      ...validStroke(gameId),
      secretWord: 'trampa'
    });
    expect(unexpectedField.error).toBe('INVALID_DRAWING');

    const game = server.websocket.gameEngine.games.get(gameId);
    expect(game.drawingHistory).toHaveLength(0);
  });

  it('recupera el historial de dibujo al reconectar', async () => {
    const { first, second, created, started } = await createDrawingGame();
    const gameId = started.game.id;

    await emitAck(first, 'game:draw', validStroke(gameId));
    await emitAck(first, 'game:draw', {
      ...validStroke(gameId),
      type: 'move',
      x: 0.75,
      y: 0.8
    });

    const disconnectedPromise = new Promise(resolve => {
      const handler = room => {
        const player = room.players.find(item => item.id === created.playerId);
        if (player && !player.connected) {
          second.off('room:state', handler);
          resolve(room);
        }
      };
      second.on('room:state', handler);
    });

    first.disconnect();
    await disconnectedPromise;

    const recovered = await connectClient();
    const historyPromise = new Promise(resolve => {
      recovered.once('game:drawing-history', resolve);
    });

    const result = await emitAck(recovered, 'room:reconnect', {
      code: created.room.code,
      reconnectToken: created.reconnectToken
    });

    expect(result.ok).toBe(true);

    const history = await historyPromise;
    expect(history.gameId).toBe(gameId);
    expect(history.history).toHaveLength(2);
    expect(history.history[0].sequence).toBe(0);
    expect(history.history[1]).toMatchObject({
      sequence: 1,
      type: 'move',
      x: 0.75,
      y: 0.8
    });
  });

  it('rechaza dibujar después de completar el turno', async () => {
    const { first, second, started, chosen } = await createDrawingGame();
    const gameId = started.game.id;

    const guess = await emitAck(second, 'game:guess', {
      gameId,
      guess: chosen.word
    });

    expect(guess.ok).toBe(true);
    expect(guess.correct).toBe(true);

    const drawResult = await emitAck(
      first, 'game:draw', validStroke(gameId)
    );

    expect(drawResult.ok).toBe(false);
    expect(drawResult.error).toBe('TURN_NOT_ACTIVE');
  });

  it('rechaza trazos si venció el deadline aunque el timer no haya actuado', async () => {
    const { first, started } = await createDrawingGame();
    const gameId = started.game.id;
    const game = server.websocket.gameEngine.games.get(gameId);

    game.deadline = Date.now() - 1;

    const drawResult = await emitAck(
      first, 'game:draw', validStroke(gameId)
    );

    expect(drawResult.ok).toBe(false);
    expect(drawResult.error).toBe('TURN_NOT_ACTIVE');
    expect(game.status).toBe('TURN_COMPLETE');
  });


  it('completa seis turnos y permite una revancha solo al creador', async () => {
    const { first, second, created, started, chosen } = await createDrawingGame();
    const gameId = started.game.id;
    const playerIds = started.game.players.map(player => player.id);

    const socketByPlayer = new Map([
      [created.playerId, first],
      [playerIds.find(id => id !== created.playerId), second]
    ]);

    function waitForState() {
      return new Promise(resolve => {
        const handlers = clients.map(socket => {
          const handler = state => {
            if (
              state.id !== gameId ||
              !['CHOOSING_WORD', 'FINISHED'].includes(state.status)
            ) return;

            cleanup();
            resolve(state);
          };

          socket.on('game:state', handler);
          return [socket, handler];
        });

        function cleanup() {
          for (const [socket, handler] of handlers) {
            socket.off('game:state', handler);
          }
        }
      });
    }

    function waitForOptions() {
      return new Promise(resolve => {
        const handlers = clients.map(socket => {
          const handler = data => {
            if (data.gameId !== gameId) return;

            cleanup();
            resolve({ socket, options: data.options });
          };

          socket.on('game:options', handler);
          return [socket, handler];
        });

        function cleanup() {
          for (const [socket, handler] of handlers) {
            socket.off('game:options', handler);
          }
        }
      });
    }

    let state = server.websocket.gameEngine.getPublicState(gameId);
    let word = chosen.word;
    let pendingOptions = null;

    for (let turn = 0; turn < 6; turn++) {
      const drawerSocket = socketByPlayer.get(state.drawerId);
      const guesserSocket = socketByPlayer.get(
        playerIds.find(id => id !== state.drawerId)
      );

      expect(drawerSocket).toBeDefined();
      expect(guesserSocket).toBeDefined();

      if (state.status === 'CHOOSING_WORD') {
        expect(pendingOptions).not.toBeNull();

        const received = await pendingOptions;
        expect(received.options).toHaveLength(3);

        const option = received.options[0];
        word = option.word;

        const selection = await emitAck(drawerSocket, 'game:choose-word', {
          gameId,
          wordId: option.id
        });

        expect(selection.ok).toBe(true);
        expect(selection.game.status).toBe('DRAWING');
      } else {
        expect(state.status).toBe('DRAWING');
      }

      const nextStatePromise = waitForState();
      pendingOptions = turn < 5 ? waitForOptions() : null;

      const guess = await emitAck(guesserSocket, 'game:guess', {
        gameId,
        guess: word
      });

      expect(guess.ok).toBe(true);
      expect(guess.correct).toBe(true);

      state = await nextStatePromise;
    }

    expect(state.status).toBe('FINISHED');
    expect(state.turnIndex).toBe(6);
    expect(state.totalTurns).toBe(6);
    expect(state.turnsPerPlayer).toBe(3);
    expect(state.players).toHaveLength(2);
    expect(state.players.every(player => player.score > 0)).toBe(true);

    const guestRematch = await emitAck(second, 'room:rematch', {
      code: created.room.code
    });

    expect(guestRematch.ok).toBe(false);
    expect(guestRematch.error).toBe('NOT_CREATOR');

    const third = await connectClient();
    const lateJoin = await emitAck(third, 'room:join', {
      code: created.room.code,
      name: 'Jugador tardío'
    });

    expect(lateJoin.ok).toBe(false);

    const rematch = await emitAck(first, 'room:rematch', {
      code: created.room.code
    });

    expect(rematch.ok).toBe(true);
    expect(rematch.game.id).not.toBe(gameId);
    expect(rematch.game.status).toBe('CHOOSING_WORD');
    expect(rematch.game.turnIndex).toBe(0);
    expect(rematch.game.totalTurns).toBe(6);
    expect(rematch.game.turnsPerPlayer).toBe(3);
    expect(rematch.game.players.every(player => player.score === 0)).toBe(true);
    expect(rematch.room.status).toBe('PLAYING');
    expect(rematch.room.players).toHaveLength(2);
  });


  it('permite renovar las opciones solo al dibujante', async () => {
    const first = await connectClient();
    const second = await connectClient();

    const created = await emitAck(first, 'room:create', {
      name: 'Dibujante'
    });
    await emitAck(second, 'room:join', {
      code: created.room.code,
      name: 'Adivinador'
    });

    let optionsReceivedBySecond = 0;
    second.on('game:options', () => {
      optionsReceivedBySecond += 1;
    });

    const initialPromise = new Promise(resolve => {
      first.once('game:options', resolve);
    });
    const started = await emitAck(first, 'room:start', {
      code: created.room.code
    });
    const initial = await initialPromise;

    const renewedPromise = new Promise(resolve => {
      first.once('game:options', resolve);
    });
    const result = await emitAck(first, 'game:reroll-options', {
      gameId: started.game.id
    });
    const renewed = await renewedPromise;

    expect(result.ok).toBe(true);
    expect(renewed.options).toHaveLength(3);
    expect(renewed.options.some(option =>
      initial.options.some(previous => previous.id === option.id)
    )).toBe(false);
    expect(optionsReceivedBySecond).toBe(0);

    const unauthorized = await emitAck(second, 'game:reroll-options', {
      gameId: started.game.id
    });
    expect(unauthorized.ok).toBe(false);
    expect(unauthorized.error).toBe('NOT_DRAWER');
  });

});
