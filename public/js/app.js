(() => {
  const $ = id => document.getElementById(id);

  // Adaptar la partida al espacio visible cuando aparece el teclado móvil.
  const updateVisibleGameArea = () => {
    const viewport = window.visualViewport;
    const height = viewport ? viewport.height : window.innerHeight;
    const root = document.documentElement;
    const w = window.innerWidth;
    const stored = Number(root.dataset.boardH || 0);
    const storedW = Number(root.dataset.boardW || 0);
    const keyboardOpen = stored > 0 && w === storedW && stored - height >= 200;
    if (!keyboardOpen) {
      root.dataset.boardH = height;
      root.dataset.boardW = w;
      root.style.setProperty('--dibujar-board-height', `${height}px`);
    }
    const gameScreen = document.getElementById('game-screen');
    if (gameScreen) gameScreen.classList.toggle('keyboard-open', keyboardOpen);
  };

  updateVisibleGameArea();
  window.addEventListener('resize', updateVisibleGameArea);
  if (window.visualViewport) {
    window.visualViewport.addEventListener('resize', updateVisibleGameArea);
    window.visualViewport.addEventListener('scroll', updateVisibleGameArea);
  }

  const screens = {
    home: $('home-screen'),
    lobby: $('lobby-screen'),
    game: $('game-screen')
  };

  const nameInput = $('player-name');
  const codeInput = $('room-code');
  const createButton = $('create-room');
  const joinButton = $('join-room');
  const startButton = $('start-game');

  let currentRoom = null;
  let currentPlayerId = null;
  let currentGame = null;
  let pendingGameOptions = null;
  let currentSecret = null;
  let isCreator = false;
  let busy = false;
  let timerInterval = null;
  let selectedColor = '#172033';

  function showScreen(name) {
    Object.entries(screens).forEach(([key, element]) => {
      element.classList.toggle('hidden', key !== name);
    });
    if (name === 'game') {
      requestAnimationFrame(() => window.drawingBoard?.resize());
    }
  }

  function setError(elementId, message = '') {
    $(elementId).textContent = message;
  }

  function setBusy(value) {
    busy = value;
    updateEntryButtons();
    startButton.disabled = busy || !canStart();
  }

  function playerName() {
    return nameInput.value.trim();
  }

  function updateEntryButtons() {
    const validName = playerName().length > 0 && playerName().length <= 20;
    createButton.disabled = busy || !validName;
    joinButton.disabled = busy || !validName || codeInput.value.trim().length !== 6;
  }

  function canStart() {
    if (!currentRoom || !isCreator || currentRoom.status !== 'WAITING') return false;
    return currentRoom.players.filter(player => player.connected).length >= currentRoom.minPlayers;
  }

  function renderRoom(room) {
    currentRoom = room;

    $('display-room-code').textContent = room.code;
    $('player-count').textContent =
      `${room.players.filter(player => player.connected).length} / ${room.maxPlayers}`;

    const list = $('player-list');
    list.replaceChildren();

    room.players.forEach((player, index) => {
      const item = document.createElement('div');
      item.className = 'player-item';

      const avatar = document.createElement('span');
      avatar.className = 'player-avatar';
      avatar.textContent = index === 0 ? '🎨' : '🖌️';

      const details = document.createElement('div');
      details.className = 'player-details';

      const name = document.createElement('strong');
      name.textContent = player.name;

      const status = document.createElement('small');
      status.textContent = player.connected ? 'Conectado' : 'Desconectado';
      status.className = player.connected ? 'online-text' : 'offline-text';

      details.append(name, status);

      const role = document.createElement('span');
      role.className = 'player-role';
      role.textContent = player.id === room.creatorId ? 'CREADOR' : '';

      item.append(avatar, details, role);
      list.append(item);
    });

    isCreator = room.creatorId === currentPlayerId;
    $('creator-note').textContent = isCreator
      ? 'Sos el creador. Podés comenzar desde 2 jugadores.'
      : 'Esperando a que el creador inicie la partida.';

    startButton.classList.toggle('hidden', !isCreator);
    startButton.disabled = busy || !canStart();

    $('lobby-status').textContent = room.status === 'PLAYING'
      ? '¡La partida está comenzando!'
      : canStart()
        ? 'Ya podés comenzar, o esperar a que entren más.'
        : room.players.filter(player => player.connected).length >= room.minPlayers
          ? 'Esperando a que el creador comience...'
          : 'Esperando más jugadores (mínimo 2)...';

    if (room.status === 'PLAYING') showScreen('game');
  }

  function saveSession(response, code) {
    currentPlayerId = response.playerId;
    sessionStorage.setItem('dibujar-session', JSON.stringify({
      code,
      reconnectToken: response.reconnectToken
    }));
  }

  async function createRoom() {
    setError('home-error');
    setBusy(true);

    try {
      const response = await window.multiplayer.createRoom(playerName());
      saveSession(response, response.room.code);
      showScreen('lobby');
      renderRoom(response.room);
    } catch (error) {
      setError('home-error', error.message);
    } finally {
      setBusy(false);
    }
  }

  async function joinRoom() {
    setError('home-error');
    setBusy(true);

    try {
      const code = codeInput.value.trim().toUpperCase();
      const response = await window.multiplayer.joinRoom(code, playerName());
      saveSession(response, code);
      showScreen('lobby');
      renderRoom(response.room);
    } catch (error) {
      setError('home-error', error.message);
    } finally {
      setBusy(false);
    }
  }

  async function startGame() {
    if (!canStart() || busy) return;

    setError('lobby-error');
    setBusy(true);

    try {
      const response = await window.multiplayer.startRoom(currentRoom.code);
      renderRoom(response.room);
      renderGame(response.game);
    } catch (error) {
      setError('lobby-error', error.message);
    } finally {
      setBusy(false);
    }
  }

  async function tryReconnect() {
    let saved;

    try {
      saved = JSON.parse(sessionStorage.getItem('dibujar-session'));
    } catch {
      sessionStorage.removeItem('dibujar-session');
      return;
    }

    if (!saved?.code || !saved?.reconnectToken) return;

    try {
      const response = await window.multiplayer.reconnectRoom(
        saved.code,
        saved.reconnectToken
      );

      currentPlayerId = response.playerId;
      showScreen('lobby');
      renderRoom(response.room);
    } catch {
      sessionStorage.removeItem('dibujar-session');
    }
  }

  let chatAutoCloseTimer = null;
  let chatAutoOpened = false;
  let chatInitialized = false;

  function addChatMessage(text, kind = '') {
    const screen = $('game-screen');
    const container = $('chat-messages');
    const wasClosed = !screen.classList.contains('chat-open');

    const message = document.createElement('div');
    message.className = `chat-message ${kind}`;
    message.textContent = text;
    container.append(message);
    container.scrollTop = container.scrollHeight;

    while (container.children.length > 80) {
      container.firstElementChild.remove();
    }

    // Si estaba cerrado, el mensaje lo abre automáticamente.
    // Los mensajes siguientes reinician los cuatro segundos.
    if (wasClosed || chatAutoOpened) {
      screen.classList.add('chat-open');
      chatAutoOpened = true;

      $('chat-toggle').setAttribute('aria-expanded', 'true');
      $('chat-toggle-arrow').textContent = '⌄';

      clearTimeout(chatAutoCloseTimer);
      chatAutoCloseTimer = setTimeout(() => {
        screen.classList.remove('chat-open');
        $('chat-toggle').setAttribute('aria-expanded', 'false');
        $('chat-toggle-arrow').textContent = '⌃';
        chatAutoOpened = false;
        chatAutoCloseTimer = null;
      }, 4000);
    }
  }

  function renderScores(game) {
    const list = $('score-list');
    list.replaceChildren();

    const sorted = [...game.players].sort((a, b) => b.score - a.score);
    sorted.forEach((player, index) => {
      const item = document.createElement('div');
      item.className = 'score-item';

      const rank = document.createElement('span');
      rank.className = 'score-rank';
      rank.textContent = index === 0 ? '👑' : String(index + 1);

      const name = document.createElement('strong');
      name.textContent = player.name + (player.id === currentPlayerId ? ' (vos)' : '');

      const points = document.createElement('b');
      points.textContent = `${player.score} pts`;

      item.append(rank, name, points);
      list.append(item);
    });
  }

  function renderFinalResults(game) {
    const panel = $('final-results');
    const list = $('final-score-list');
    const sorted = [...game.players].sort((a, b) => b.score - a.score);
    const highest = sorted[0]?.score ?? 0;
    const winners = sorted.filter(player => player.score === highest);

    $('final-title').textContent = winners.length > 1
      ? '¡Tenemos un empate!'
      : `¡Ganó ${winners[0]?.name || 'un jugador'}!`;
    $('final-subtitle').textContent =
      `${game.turnsPerPlayer || 3} dibujos por jugador · ${game.totalTurns} turnos`;

    list.replaceChildren();
    sorted.forEach((player, index) => {
      const item = document.createElement('div');
      item.className = 'final-score-item' + (index === 0 ? ' final-score-winner' : '');

      const rank = document.createElement('span');
      rank.className = 'final-score-rank';
      rank.textContent = index === 0 ? '🥇' : index === 1 ? '🥈' : `${index + 1}º`;

      const name = document.createElement('strong');
      name.textContent = player.name + (player.id === currentPlayerId ? ' (vos)' : '');

      const points = document.createElement('b');
      points.textContent = `${player.score} pts`;

      item.append(rank, name, points);
      list.append(item);
    });

    const rematch = $('final-rematch');
    const creator = Boolean(currentRoom && currentRoom.creatorId === currentPlayerId);
    rematch.classList.toggle('hidden', !creator);
    $('final-message').textContent = creator
      ? 'Podés iniciar otra partida con los mismos jugadores.'
      : 'Esperá a que el creador decida si quieren jugar otra vez.';
    panel.classList.remove('hidden');
    $('game-screen').classList.add('finished-screen');
  }

  function renderGame(game) {
    if (!chatInitialized) {
      $('game-screen').classList.add('chat-open');
      $('chat-toggle').setAttribute('aria-expanded', 'true');
      $('chat-toggle-arrow').textContent = '⌄';
      chatInitialized = true;
    }
    if (!game) return;

    const previousGame = currentGame;
    const changedGame = !previousGame || previousGame.id !== game.id;
    const changedTurn = Boolean(
      previousGame &&
      previousGame.id === game.id &&
      previousGame.turnIndex !== game.turnIndex
    );
    const newChoosingTurn = game.status === 'CHOOSING_WORD' && (
      changedGame ||
      previousGame.status !== 'CHOOSING_WORD' ||
      previousGame.drawerId !== game.drawerId ||
      previousGame.turnIndex !== game.turnIndex
    );

    currentGame = game;

    if (pendingGameOptions && pendingGameOptions.gameId !== game.id) {
      pendingGameOptions = null;
    }

    showScreen('game');

    window.drawingBoard.setGame(game.id);

    if (changedGame || changedTurn) {
      window.drawingBoard.clear();
    }
    if (changedGame) {
      $('chat-messages').replaceChildren();
      $('game-screen').classList.remove('scores-open');
      $('scores-toggle').setAttribute('aria-expanded', 'false');
      $('scores-toggle-arrow').textContent = '⌃';
      $('final-results').classList.add('hidden');
      $('game-screen').classList.remove('finished-screen');
    }

    renderScores(game);
    if (game.status === 'FINISHED') {
      renderFinalResults(game);
      stopTimer();
      return;
    }
    $('final-results').classList.add('hidden');
    $('game-screen').classList.remove('finished-screen');

    $('round-label').textContent = `Ronda ${game.round} · Turno ${game.turnIndex + 1}/${game.totalTurns}`;

    const isDrawer = game.drawerId === currentPlayerId;
    const isDrawing = game.status === 'DRAWING';
    const choosing = game.status === 'CHOOSING_WORD';

    const letterHints = $('letter-hints');
    if (changedGame || changedTurn || !isDrawing || isDrawer) {
      letterHints.textContent = '';
      letterHints.classList.add('hidden');
    }

    $('game-screen').classList.toggle('choosing-word-screen', choosing);
    $('game-screen').classList.toggle(
      'choosing-drawer-screen',
      choosing && isDrawer
    );
    $('game-screen').classList.toggle(
      'choosing-waiting-screen',
      choosing && !isDrawer
    );

    $('turn-status').textContent = game.status === 'FINISHED'
      ? '¡Partida terminada!'
      : choosing
        ? (isDrawer ? 'Elegí tu palabra' : `${game.drawerName} está eligiendo una palabra`)
        : isDrawing
          ? (isDrawer ? '¡Dibujá la palabra!' : `${game.drawerName} está dibujando`)
          : 'Turno finalizado';

    $('board-role').textContent = isDrawer
      ? 'Tu turno de dibujo'
      : `Dibuja: ${game.drawerName}`;

    $('word-chooser').classList.toggle('hidden', !(choosing && isDrawer));
    const rerollBtn = $('reroll-words');
    if (rerollBtn) {
      const cost = game.rerollCost ?? 10;
      rerollBtn.textContent = game.rerollUsed ? '🔄 Ya cambiaste las palabras' : `🔄 Otras palabras (−${cost} puntos)`;
      rerollBtn.disabled = Boolean(game.rerollUsed);
    }
    $('secret-word-panel').classList.toggle('hidden', !(isDrawing && isDrawer));
    $('guessing-hint').classList.toggle(
      'hidden',
      !((isDrawing || choosing) && !isDrawer)
    );

    if (choosing && !isDrawer) {
      $('guessing-hint').querySelector('strong').textContent =
        '⏳ El dibujante está eligiendo';
      $('guessing-hint').querySelector('span').textContent =
        'La pizarra aparecerá cuando elija su palabra.';
    } else if (isDrawing && !isDrawer) {
      $('guessing-hint').querySelector('strong').textContent =
        '🤔 ¡Adiviná el dibujo!';
      $('guessing-hint').querySelector('span').textContent =
        'Escribí tu respuesta en el chat.';
    }

    const canDraw = isDrawing && isDrawer;
    $('game-screen').classList.remove('tools-open');
    $('tools-toggle').classList.toggle('hidden', !canDraw);
    $('tools-toggle').setAttribute('aria-expanded', 'false');
    $('tools-toggle').textContent = '🛠️';
    $('tools-toggle').setAttribute('aria-label', 'Abrir herramientas');

    window.drawingBoard.setEnabled(canDraw);

    $('drawing-toolbar').classList.toggle('toolbar-disabled', !canDraw);
    $('clear-board').disabled = !canDraw;
    document.querySelectorAll('[data-tool], .color-choice, #brush-size').forEach(control => {
      control.disabled = !canDraw;
    });
    $('board-placeholder').classList.toggle('hidden', isDrawing);

    $('guess-input').disabled = !(isDrawing || choosing);
    $('guess-input').placeholder = isDrawer
      ? 'Escribí en el chat...'
      : 'Escribí tu respuesta...';
    $('guess-form').classList.toggle('form-disabled', !(isDrawing || choosing));

    if (game.deadline && isDrawing) {
      startTimer(game.deadline);
    } else if (choosing && game.chooseDeadline) {
      stopTimer();
      startTimer(game.chooseDeadline);
    } else {
      stopTimer();
      $('game-timer').textContent = game.status === 'FINISHED' ? '✓' : '—';
    }

    if (newChoosingTurn) {
      $('word-options').replaceChildren();
      $('word-options').dataset.gameId = game.id;
    }

    if (
      pendingGameOptions &&
      pendingGameOptions.gameId === game.id &&
      choosing &&
      isDrawer
    ) {
      const options = pendingGameOptions;
      pendingGameOptions = null;
      renderOptions(options);
    }

    if (!isDrawing) {
      $('turn-result').classList.add('hidden');
    }

    applyGuessedState();
  }

  function applyGuessedState() {
    if (!currentGame || currentGame.status !== 'DRAWING' ||
        !currentGame.guessedIds?.includes(currentPlayerId)) return;

    $('letter-hints').textContent = '';
    $('letter-hints').classList.add('hidden');
    $('guessing-hint').querySelector('strong').textContent = '✅ ¡Adivinaste!';
    $('guessing-hint').querySelector('span').textContent = 'Esperá a que termine el turno.';
    $('guess-input').placeholder = 'Chat con quienes ya adivinaron...';
  }

  function startTimer(deadline) {
    stopTimer();

    const update = () => {
      const remaining = Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
      $('game-timer').textContent = String(remaining);
      $('game-timer').classList.toggle('timer-low', remaining <= 10);
      if (remaining <= 0) stopTimer();
    };

    update();
    timerInterval = setInterval(update, 250);
  }

  function stopTimer() {
    if (timerInterval) clearInterval(timerInterval);
    timerInterval = null;
  }

  function renderOptions(data) {
    if (!data || !Array.isArray(data.options)) return;

    if (
      !currentGame ||
      data.gameId !== currentGame.id ||
      currentGame.status !== 'CHOOSING_WORD'
    ) {
      pendingGameOptions = data;
      return;
    }

    if (currentGame.drawerId !== currentPlayerId) return;

    pendingGameOptions = null;
    const container = $('word-options');
    container.replaceChildren();
    $('reroll-words').disabled = Boolean(currentGame && currentGame.rerollUsed);

    data.options.forEach(option => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'word-option';

      const word = document.createElement('strong');
      word.textContent = option.word;

      button.append(word);
      button.addEventListener('click', async () => {
        button.disabled = true;
        try {
          await window.multiplayer.emit('game:choose-word', {
            gameId: data.gameId,
            wordId: option.id
          });
        } catch (error) {
          button.disabled = false;
          setError('board-error', error.message);
        }
      });

      container.append(button);
    });
  }

  function renderSecret(data) {
    if (!data || !currentGame || data.gameId !== currentGame.id) return;
    currentSecret = data;
    $('secret-word').textContent = data.word || '—';
  }

  async function submitGuess(event) {
    event.preventDefault();
    setError('guess-error');

    const message = $('guess-input').value.trim();
    if (!message || !currentGame) return;

    const isDrawer = currentGame.drawerId === currentPlayerId;

    try {
      if (isDrawer) {
        await window.multiplayer.emit('game:chat', {
          gameId: currentGame.id,
          message
        });
      } else {
        await window.multiplayer.emit('game:guess', {
          gameId: currentGame.id,
          guess: message
        });
      }

      $('guess-input').value = '';
    } catch (error) {
      setError('guess-error', error.message);
    }
  }

  function showTurnResult(data) {
    stopTimer();

    $('letter-hints').textContent = '';
    $('letter-hints').classList.add('hidden');

    const result = $('turn-result');
    const state = data.state;
    const correct = data.reason === 'CORRECT_GUESS' || Boolean(state?.guessedIds?.length);
    const answer = data.answer || 'Sin respuesta';

    const earnedPoints = Number(state?.turnPoints?.[currentPlayerId] ?? 0);

    const updatedPlayer = state?.players.find(
      player => player.id === currentPlayerId
    );
    const totalScore = updatedPlayer?.score ?? 0;

    result.replaceChildren();
    result.classList.remove('hidden', 'turn-celebration');
    void result.offsetWidth;

    const title = document.createElement('strong');
    title.className = 'result-title';
    title.textContent = correct
      ? '🎉 ¡PALABRA ADIVINADA!'
      : '⏰ ¡SE TERMINÓ EL TIEMPO!';

    const answerLine = document.createElement('span');
    answerLine.className = 'result-answer';
    answerLine.textContent = correct
      ? `La palabra era: ${answer}`
      : `La palabra era: ${answer}`;

    result.append(title, answerLine);

    if (correct) {
      const reward = document.createElement('strong');
      reward.className = 'result-earned';
      reward.textContent = `+${earnedPoints} PUNTOS`;

      const total = document.createElement('span');
      total.className = 'result-total';
      total.textContent = `Tu puntaje total: ${totalScore} pts`;

      result.append(reward, total);
      result.classList.add('turn-celebration');
      $('game-screen').classList.add('guess-celebration');

      setTimeout(() => {
        result.classList.remove('turn-celebration');
        $('game-screen').classList.remove('guess-celebration');
        result.classList.add('hidden');
      }, 3600);
    } else {
      result.classList.add('turn-celebration');
      setTimeout(() => {
        result.classList.remove('turn-celebration');
        result.classList.add('hidden');
      }, 3000);
    }

    addChatMessage(
      correct
        ? `¡Palabra adivinada! +${earnedPoints} puntos. Total: ${totalScore} pts.`
        : `Se terminó el tiempo. La palabra era ${answer}.`,
      'chat-system'
    );

    if (state) {
      currentGame = state;
      renderScores(state);
    }
  }

  nameInput.addEventListener('input', updateEntryButtons);

  codeInput.addEventListener('input', () => {
    codeInput.value = codeInput.value.toUpperCase().replace(/[^A-Z0-9]/g, '');
    updateEntryButtons();
  });

  createButton.addEventListener('click', createRoom);
  joinButton.addEventListener('click', joinRoom);
  startButton.addEventListener('click', startGame);
  $('guess-form').addEventListener('submit', submitGuess);
  $('final-rematch').addEventListener('click', async () => {
    if (!currentRoom || currentRoom.creatorId !== currentPlayerId || busy) return;

    setBusy(true);
    $('final-rematch').disabled = true;
    try {
      const response = await window.multiplayer.emit('room:rematch', {
        code: currentRoom.code
      });
      renderRoom(response.room);
      renderGame(response.game);
    } catch (error) {
      $('final-message').textContent = error.message || 'No se pudo iniciar la revancha.';
    } finally {
      setBusy(false);
      $('final-rematch').disabled = false;
    }
  });



  $('copy-code').addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(currentRoom.code);
      $('copy-code').textContent = '¡Copiado!';
      setTimeout(() => $('copy-code').textContent = 'Copiar', 1500);
    } catch {
      setError('lobby-error', 'No se pudo copiar. Anotá el código manualmente.');
    }
  });

  $('leave-room').addEventListener('click', () => {
    sessionStorage.removeItem('dibujar-session');
    window.multiplayer.socket.disconnect();
    window.location.reload();
  });

  $('game-leave').addEventListener('click', () => {
    sessionStorage.removeItem('dibujar-session');
    window.multiplayer.socket.disconnect();
    window.location.reload();
  });

  $('tools-toggle').addEventListener('click', () => {
    const screen = $('game-screen');
    const open = screen.classList.toggle('tools-open');
    $('tools-toggle').setAttribute('aria-expanded', String(open));
    $('tools-toggle').textContent = open ? '✕' : '🛠️';
    $('tools-toggle').setAttribute('aria-label', open ? 'Cerrar herramientas' : 'Abrir herramientas');
  });

  $('reroll-words').addEventListener('click', async () => {
    if (!currentGame || currentGame.status !== 'CHOOSING_WORD' ||
        currentGame.drawerId !== currentPlayerId) return;

    const button = $('reroll-words');
    button.disabled = true;
    try {
      await window.multiplayer.emit('game:reroll-options', {
        gameId: currentGame.id
      });
    } catch (error) {
      button.disabled = false;
      setError('board-error', error.message);
    }
  });

  $('chat-toggle').addEventListener('click', () => {
    const screen = $('game-screen');
    const open = screen.classList.toggle('chat-open');

    // Una acción manual prevalece sobre el cierre automático.
    clearTimeout(chatAutoCloseTimer);
    chatAutoCloseTimer = null;
    chatAutoOpened = false;

    $('chat-toggle').setAttribute('aria-expanded', String(open));
    $('chat-toggle-arrow').textContent = open ? '⌄' : '⌃';
  });

  $('scores-toggle').addEventListener('click', () => {
    const screen = $('game-screen');
    const open = screen.classList.toggle('scores-open');
    $('scores-toggle').setAttribute('aria-expanded', String(open));
    $('scores-toggle-arrow').textContent = open ? '⌄' : '⌃';
  });

  document.querySelectorAll('.color-choice').forEach(button => {
    button.addEventListener('click', () => {
      selectedColor = button.dataset.color;
      window.drawingBoard.setColor(selectedColor);
      document.querySelectorAll('.color-choice').forEach(item => {
        item.classList.toggle('selected', item === button);
      });
    });
  });

  document.querySelectorAll('[data-tool]').forEach(button => {
    button.addEventListener('click', () => {
      const tool = button.dataset.tool;
      window.drawingBoard.setTool(tool);
      document.querySelectorAll('[data-tool]').forEach(item => {
        const active = item === button;
        item.classList.toggle('active', active);
        item.setAttribute('aria-pressed', String(active));
      });
    });
  });

  $('brush-size').addEventListener('input', event => {
    const value = Number(event.target.value);
    window.drawingBoard.setThickness(value);
    $('brush-size-value').textContent = String(value);
  });

  $('clear-board').addEventListener('click', async () => {
    if (!currentGame || !currentGame.id) return;
    setError('board-error');

    try {
      await window.multiplayer.emit('game:clear', { gameId: currentGame.id });
      window.drawingBoard.clear();
    } catch (error) {
      setError('board-error', error.message);
    }
  });

  window.multiplayer.on('connect', () => {
    $('connection-dot').classList.add('connected');
    $('connection-label').textContent = 'Conectado';
    tryReconnect();
  });

  window.multiplayer.on('disconnect', () => {
    $('connection-dot').classList.remove('connected');
    $('connection-label').textContent = 'Reconectando...';
  });

  window.multiplayer.on('connect_error', () => {
    $('connection-dot').classList.remove('connected');
    $('connection-label').textContent = 'Sin conexión';
  });

  window.multiplayer.on('room:state', room => {
    if (!currentRoom || room.code !== currentRoom.code) return;
    renderRoom(room);
  });

  window.multiplayer.on('game:state', game => {
    if (currentRoom && game.roomCode !== currentRoom.code) return;
    const changedGame = !currentGame || currentGame.id !== game.id;
    if (changedGame) {
      $('chat-messages').replaceChildren();
      window.drawingBoard.setGame(game.id);
    }
    renderGame(game);
  });

  window.multiplayer.on('game:options', renderOptions);
  window.multiplayer.on('game:secret', renderSecret);

  window.multiplayer.on('game:letter-hint', data => {
    if (!data || typeof data.pattern !== 'string' || !currentGame ||
        data.gameId !== currentGame.id || currentGame.status !== 'DRAWING' ||
        currentGame.drawerId === currentPlayerId ||
        currentGame.guessedIds?.includes(currentPlayerId)) return;

    const node = $('letter-hints');
    node.textContent = data.pattern;
    node.classList.remove('hidden');
  });

  window.multiplayer.on('game:player-guessed', data => {
    if (!currentGame || data.gameId !== currentGame.id) return;
    currentGame = { ...currentGame, players: data.players, guessedIds: data.guessedIds };
    renderScores(currentGame);
    applyGuessedState();
  });

  window.multiplayer.on('game:draw', data => {
    window.drawingBoard.receive(data);
  });

  window.multiplayer.on('game:clear', data => {
    if (currentGame && data.gameId === currentGame.id) {
      window.drawingBoard.clear();
    }
  });

  window.multiplayer.on('game:drawing-history', data => {
    window.drawingBoard.restore(data.history, data.gameId);
  });

  window.multiplayer.on('game:guess-message', data => {
    addChatMessage(`${data.name}: ${data.guess}`);
  });

  window.multiplayer.on('game:chat-message', data => {
    addChatMessage(`${data.name}: ${data.message}`, 'chat-system');
  });

  window.multiplayer.on('game:turn-result', showTurnResult);

  window.multiplayer.on('game:finished', game => {
    renderGame(game);
    $('turn-status').textContent = '¡Partida terminada! 🎉';
    $('game-timer').textContent = '✓';
    addChatMessage('¡La partida terminó!', 'chat-system');
  });

  window.multiplayer.on('game:error', data => {
    setError('board-error', data.message || 'Ocurrió un error en la partida.');
  });

  window.multiplayer.on('game:error', data => {
    if (data?.code === 'TURN_ADVANCE_ERROR') {
      setError('guess-error', data.message || 'No se pudo avanzar el turno.');
    }
  });

  updateEntryButtons();
})();
