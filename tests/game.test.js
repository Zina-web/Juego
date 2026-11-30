import { describe, it, expect, beforeEach } from 'vitest';

const { GameEngine, normalizeAnswer } = require('../src/game');

describe('GameEngine - reglas de partida', () => {
  let engine;
  let room;

  beforeEach(() => {
    engine = new GameEngine({ turnsPerPlayer: 1,
      turnDurationMs: 60_000,
      random: () => 0,
      randomIndex: () => 0
    });

    room = {
      code: 'ABC234',
      status: 'PLAYING',
      players: [
        { id: 'p1', name: 'Jugador Uno', connected: true, score: 0 },
        { id: 'p2', name: 'Jugador Dos', connected: true, score: 0 }
      ]
    };
  });

  it('inicia una partida con turnos alternados', () => {
    const game = engine.start({ room, now: 1000 });

    expect(game.status).toBe('CHOOSING_WORD');
    expect(game.drawerId).toBe('p1');
    expect(game.totalTurns).toBe(2);
    expect(game.round).toBe(1);
    expect(game.deadline).toBe(null);
  });

  it('puede sortear al segundo jugador y alterna desde él', () => {
    const randomEngine = new GameEngine({
      random: () => 0,
      randomIndex: () => 1
    });

    const game = randomEngine.start({ room, now: 1000 });

    expect(game.drawerId).toBe('p2');

    const option = randomEngine.getOptionsFor(game.id, 'p2')[0];

    randomEngine.chooseWord({
      gameId: game.id,
      playerId: 'p2',
      wordId: option.id,
      now: 1000
    });

    randomEngine.expireTurn({
      gameId: game.id,
      now: 62_000
    });

    const next = randomEngine.nextTurn({ gameId: game.id });

    expect(next.drawerId).toBe('p1');
    expect(next.turnIndex).toBe(1);
  });

  it('solo entrega las tres opciones al dibujante', () => {
    const game = engine.start({ room });

    const drawerOptions = engine.getOptionsFor(game.id, 'p1');
    const otherOptions = engine.getOptionsFor(game.id, 'p2');

    expect(drawerOptions).toHaveLength(3);
    expect(new Set(drawerOptions.map(option => option.id)).size).toBe(3);
    expect(drawerOptions.every(option => typeof option.word === 'string')).toBe(true);
    expect(drawerOptions.every(option => !('difficulty' in option))).toBe(true);
    expect(drawerOptions.every(option => !('points' in option))).toBe(true);
    expect(otherOptions).toHaveLength(0);

    expect(JSON.stringify(game)).not.toContain('"word"');
  });

  it('impide que otro jugador elija la palabra', () => {
    const game = engine.start({ room });
    const option = engine.getOptionsFor(game.id, 'p1')[0];

    expect(() => engine.chooseWord({
      gameId: game.id,
      playerId: 'p2',
      wordId: option.id
    })).toThrowError('Solo el dibujante puede elegir la palabra.');
  });

  it('impide elegir una palabra que no fue ofrecida', () => {
    const game = engine.start({ room });

    expect(() => engine.chooseWord({
      gameId: game.id,
      playerId: 'p1',
      wordId: 'inventada'
    })).toThrowError('Esa palabra no está entre las opciones.');
  });

  it('el dibujante recibe la palabra secreta y el resto no', () => {
    const game = engine.start({ room });
    const option = engine.getOptionsFor(game.id, 'p1')[0];

    const publicState = engine.chooseWord({
      gameId: game.id,
      playerId: 'p1',
      wordId: option.id,
      now: 1000
    });

    expect(publicState.status).toBe('DRAWING');
    expect(publicState.deadline).toBe(61_000);
    expect(engine.getSecretWordFor(game.id, 'p1').word).toBe('gato');
    expect(engine.getSecretWordFor(game.id, 'p2')).toBe(null);
    expect(JSON.stringify(publicState)).not.toContain('gato');
  });

  it('otorga 100 puntos por acertar durante los primeros diez segundos y el 10% al dibujante', () => {
    const game = engine.start({ room });
    const option = engine.getOptionsFor(game.id, 'p1')[0];

    engine.chooseWord({
      gameId: game.id,
      playerId: 'p1',
      wordId: option.id,
      now: 1000
    });

    const result = engine.submitGuess({
      gameId: game.id,
      playerId: 'p2',
      guess: option.word.toUpperCase(),
      now: 5000
    });

    expect(result.correct).toBe(true);
    expect(result.points).toBe(100);
    expect(result.drawerPoints).toBe(10);
    expect(result.game.players.find(p => p.id === 'p2').score).toBe(100);
    expect(result.game.players.find(p => p.id === 'p1').score).toBe(10);
    expect(result.game.status).toBe('TURN_COMPLETE');
  });

  it('calcula puntos según el tiempo transcurrido y respeta el mínimo de un punto', () => {
    const cases = [
      { elapsed: 9999, expected: 100 },
      { elapsed: 10_000, expected: 100 },
      { elapsed: 20_000, expected: 78 },
      { elapsed: 30_000, expected: 56 },
      { elapsed: 40_000, expected: 34 },
      { elapsed: 50_000, expected: 12 },
      { elapsed: 55_000, expected: 1 },
      { elapsed: 59_000, expected: 1 }
    ];

    for (const testCase of cases) {
      const game = engine.start({ room, now: 1000 });
      const option = engine.getOptionsFor(game.id, 'p1')[0];

      engine.chooseWord({
        gameId: game.id,
        playerId: 'p1',
        wordId: option.id,
        now: 1000
      });

      const result = engine.submitGuess({
        gameId: game.id,
        playerId: 'p2',
        guess: option.word,
        now: 1000 + testCase.elapsed
      });

      expect(result.points).toBe(testCase.expected);
      expect(result.drawerPoints).toBe(Math.floor(testCase.expected * 0.10));
    }
  });

  it('no otorga puntos por una respuesta incorrecta', () => {
    const game = engine.start({ room });
    const option = engine.getOptionsFor(game.id, 'p1')[0];

    engine.chooseWord({
      gameId: game.id,
      playerId: 'p1',
      wordId: option.id,
      now: 1000
    });

    const result = engine.submitGuess({
      gameId: game.id,
      playerId: 'p2',
      guess: 'avion',
      now: 2000
    });

    expect(result.correct).toBe(false);
    expect(engine.getPublicState(game.id).status).toBe('DRAWING');
    expect(engine.getPublicState(game.id).players.every(p => p.score === 0)).toBe(true);
  });

  it('no permite que el dibujante adivine su propia palabra', () => {
    const game = engine.start({ room });
    const option = engine.getOptionsFor(game.id, 'p1')[0];

    engine.chooseWord({
      gameId: game.id,
      playerId: 'p1',
      wordId: option.id
    });

    expect(() => engine.submitGuess({
      gameId: game.id,
      playerId: 'p1',
      guess: 'gato'
    })).toThrowError('El dibujante no puede adivinar.');
  });

  it('finaliza el turno cuando vence el cronómetro', () => {
    const game = engine.start({ room });
    const option = engine.getOptionsFor(game.id, 'p1')[0];

    engine.chooseWord({
      gameId: game.id,
      playerId: 'p1',
      wordId: option.id,
      now: 1000
    });

    expect(engine.expireTurn({
      gameId: game.id,
      now: 60_999
    })).toBe(false);

    expect(engine.expireTurn({
      gameId: game.id,
      now: 61_000
    })).toBe(true);

    expect(engine.getPublicState(game.id).completedReason).toBe('TIME_EXPIRED');
  });

  it('al terminar el turno pasa al siguiente dibujante', () => {
    const game = engine.start({ room });
    const option = engine.getOptionsFor(game.id, 'p1')[0];

    engine.chooseWord({
      gameId: game.id,
      playerId: 'p1',
      wordId: option.id
    });

    engine.expireTurn({
      gameId: game.id,
      now: Date.now() + 60_001
    });

    const next = engine.nextTurn({ gameId: game.id });

    expect(next.status).toBe('CHOOSING_WORD');
    expect(next.drawerId).toBe('p2');
    expect(next.round).toBe(1);
    expect(next.turnIndex).toBe(1);
  });

  it('finaliza la partida después de que todos dibujan', () => {
    const game = engine.start({ room });

    let options = engine.getOptionsFor(game.id, 'p1');
    engine.chooseWord({
      gameId: game.id,
      playerId: 'p1',
      wordId: options[0].id
    });

    engine.expireTurn({
      gameId: game.id,
      now: Date.now() + 60_001
    });

    engine.nextTurn({ gameId: game.id });

    options = engine.getOptionsFor(game.id, 'p2');
    engine.chooseWord({
      gameId: game.id,
      playerId: 'p2',
      wordId: options[0].id
    });

    engine.expireTurn({
      gameId: game.id,
      now: Date.now() + 60_001
    });

    const finished = engine.nextTurn({ gameId: game.id });

    expect(finished.status).toBe('FINISHED');
    expect(finished.deadline).toBe(null);
  });

  it('usa tres rondas completas por defecto: tres dibujos de cada jugador', () => {
    const defaultEngine = new GameEngine({ randomIndex: () => 0 });
    const game = defaultEngine.start({ room, now: 1000 });

    expect(game.turnsPerPlayer).toBe(3);
    expect(game.totalTurns).toBe(6);

    const drawers = [];
    const rounds = [];

    for (let turn = 0; turn < 6; turn++) {
      const state = defaultEngine.getPublicState(game.id);
      drawers.push(state.drawerId);
      rounds.push(state.round);

      const option = defaultEngine.getOptionsFor(game.id, state.drawerId)[0];
      defaultEngine.chooseWord({
        gameId: game.id,
        playerId: state.drawerId,
        wordId: option.id,
        now: 1000 + turn * 1000
      });
      defaultEngine.expireTurn({
        gameId: game.id,
        now: 1000 + turn * 1000 + 60_001
      });
      var result = defaultEngine.nextTurn({ gameId: game.id });
    }

    expect(drawers.filter(id => id === 'p1')).toHaveLength(3);
    expect(drawers.filter(id => id === 'p2')).toHaveLength(3);
    expect(rounds).toEqual([1, 1, 2, 2, 3, 3]);
    expect(result.status).toBe('FINISHED');
  });

  it('no repite las opciones ofrecidas durante los seis turnos si hay palabras disponibles', () => {
    const testEngine = new GameEngine({
      random: () => 0,
      randomIndex: () => 0
    });

    const game = testEngine.start({ room, now: 1000 });
    const offeredIds = [];

    for (let turn = 0; turn < 6; turn++) {
      const state = testEngine.getPublicState(game.id);
      const options = testEngine.getOptionsFor(game.id, state.drawerId);

      expect(options).toHaveLength(3);
      expect(new Set(options.map(option => option.id)).size).toBe(3);

      for (const option of options) {
        expect(offeredIds).not.toContain(option.id);
        offeredIds.push(option.id);
      }

      testEngine.chooseWord({
        gameId: game.id,
        playerId: state.drawerId,
        wordId: options[0].id,
        now: 1000 + turn * 1000
      });

      testEngine.expireTurn({
        gameId: game.id,
        now: 1000 + turn * 1000 + 60_001
      });

      testEngine.nextTurn({ gameId: game.id });
    }

    expect(offeredIds).toHaveLength(18);
    expect(new Set(offeredIds).size).toBe(18);
  });

  it('normaliza mayúsculas, espacios y acentos', () => {
    expect(normalizeAnswer('  ÁRBOL  ')).toBe('arbol');
    expect(normalizeAnswer('  CASA   GRANDE ')).toBe('casa grande');
  });
});


describe('GameEngine - renovación de opciones y pistas', () => {
  const makeRoom = () => ({
    code: 'XYZ234',
    status: 'PLAYING',
    players: [
      { id: 'p1', name: 'Dibujante', connected: true, score: 0 },
      { id: 'p2', name: 'Adivinador', connected: true, score: 0 }
    ]
  });

  const makeEngine = words => new GameEngine({
    words,
    random: () => 0,
    randomIndex: () => 0,
    turnDurationMs: 60_000
  });

  it('renueva las tres opciones sin repetir las recién descartadas', () => {
    const words = Array.from({ length: 9 }, (_, index) => ({
      id: `word-${index}`,
      word: `palabra${index}`,
      category: 'Prueba'
    }));
    const testEngine = makeEngine(words);
    const game = testEngine.start({ room: makeRoom(), now: 1000 });
    const previous = testEngine.getOptionsFor(game.id, 'p1').map(option => option.id);

    const renewed = testEngine.rerollOptions({
      gameId: game.id,
      playerId: 'p1'
    });

    expect(renewed).toHaveLength(3);
    expect(new Set(renewed.map(option => option.id)).size).toBe(3);
    expect(renewed.some(option => previous.includes(option.id))).toBe(false);
    expect(testEngine.getPublicState(game.id).status).toBe('CHOOSING_WORD');
  });

  it('impide que otro jugador renueve las opciones', () => {
    const words = Array.from({ length: 6 }, (_, index) => ({
      id: `word-${index}`,
      word: `palabra${index}`,
      category: 'Prueba'
    }));
    const testEngine = makeEngine(words);
    const game = testEngine.start({ room: makeRoom() });

    expect(() => testEngine.rerollOptions({
      gameId: game.id,
      playerId: 'p2'
    })).toThrowError('Solo el dibujante puede cambiar las opciones.');
  });

  it('muestra guiones al inicio y revela letras de palabras cortas', () => {
    const testEngine = makeEngine([
      { id: 'short', word: 'gato', category: 'Prueba' },
      { id: 'other1', word: 'mesa', category: 'Prueba' },
      { id: 'other2', word: 'silla', category: 'Prueba' }
    ]);
    const game = testEngine.start({ room: makeRoom(), now: 1000 });
    testEngine.chooseWord({
      gameId: game.id, playerId: 'p1', wordId: 'short', now: 1000
    });

    const initial = testEngine.getLetterHintFor(game.id, 1000).pattern.split(' ');
    const first = testEngine.getLetterHintFor(game.id, 21_000).pattern.split(' ');
    const second = testEngine.getLetterHintFor(game.id, 41_000).pattern.split(' ');
    const final = testEngine.getLetterHintFor(game.id, 51_000).pattern.split(' ');

    expect(initial).toEqual(['_', '_', '_', '_']);
    expect(first.filter(char => char !== '_')).toHaveLength(1);
    expect(second.filter(char => char !== '_')).toHaveLength(2);
    expect(final.filter(char => char !== '_')).toHaveLength(3);
    expect(first.every((char, index) => char === '_' || second[index] === char)).toBe(true);
    expect(second.every((char, index) => char === '_' || final[index] === char)).toBe(true);
    expect(final.filter(char => char === '_')).toHaveLength(1);
  });

  it('revela letras más rápido en palabras largas y nunca muestra la palabra completa', () => {
    const testEngine = makeEngine([
      { id: 'long', word: 'elefante', category: 'Prueba' },
      { id: 'other1', word: 'jirafa', category: 'Prueba' },
      { id: 'other2', word: 'hipopotamo', category: 'Prueba' }
    ]);
    const game = testEngine.start({ room: makeRoom(), now: 1000 });
    testEngine.chooseWord({
      gameId: game.id, playerId: 'p1', wordId: 'long', now: 1000
    });

    const first = testEngine.getLetterHintFor(game.id, 11_000).pattern.split(' ');
    const later = testEngine.getLetterHintFor(game.id, 51_000).pattern.split(' ');

    expect(first.filter(char => char !== '_')).toHaveLength(1);
    expect(later.filter(char => char !== '_')).toHaveLength(5);
    expect(later.filter(char => char === '_').length).toBeGreaterThanOrEqual(1);
    expect(first.every((char, index) => char === '_' || later[index] === char)).toBe(true);
  });

  it('conserva los espacios entre palabras en las pistas', () => {
    const testEngine = makeEngine([
      { id: 'phrase', word: 'pan árabe', category: 'Prueba' },
      { id: 'other1', word: 'mesa grande', category: 'Prueba' },
      { id: 'other2', word: 'casa roja', category: 'Prueba' }
    ]);
    const game = testEngine.start({ room: makeRoom(), now: 1000 });
    testEngine.chooseWord({
      gameId: game.id, playerId: 'p1', wordId: 'phrase', now: 1000
    });

    expect(testEngine.getLetterHintFor(game.id, 1000).pattern).toContain(' ');
    const finalHint = testEngine.getLetterHintFor(game.id, 51_000).pattern;
    expect(finalHint).toContain(' ');
    expect(finalHint).toContain('_');

    const originalLetters = Array.from('pan árabe');
    const hintedLetters = finalHint.split(' ').filter(char => /^\p{L}$/u.test(char));
    expect(hintedLetters).toHaveLength(5);
    expect(hintedLetters.every(char => originalLetters.includes(char))).toBe(true);
  });
});
