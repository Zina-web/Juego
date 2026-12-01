import { describe, it, expect } from 'vitest';

const { GameEngine } = require('../src/game');

function drawing(count = 4) {
  const engine = new GameEngine({ turnsPerPlayer: 1, random: () => 0, randomIndex: () => 0 });
  const players = Array.from({ length: count }, (_, i) => (
    { id: 'p' + (i + 1), name: 'J' + (i + 1), connected: true, score: 0 }
  ));
  const id = engine.start({ room: { code: 'ABC234', status: 'PLAYING', players }, now: 1000 }).id;
  const option = engine.getOptionsFor(id, 'p1')[0];
  engine.chooseWord({ gameId: id, playerId: 'p1', wordId: option.id, now: 1000 });
  const guess = (playerId, extra = {}) =>
    engine.submitGuess({ gameId: id, playerId, guess: option.word, now: 2000, ...extra });
  return { engine, id, guess };
}

describe('GameEngine - varios adivinadores', () => {
  it('el turno sigue hasta que aciertan todos y el dibujante suma por cada uno', () => {
    const { engine, id, guess } = drawing();
    expect(guess('p2').turnComplete).toBe(false);
    expect(guess('p3').turnComplete).toBe(false);
    expect(guess('p4').turnComplete).toBe(true);
    const state = engine.getPublicState(id);
    expect(state.status).toBe('TURN_COMPLETE');
    expect(state.turnPoints).toEqual({ p1: 30, p2: 100, p3: 100, p4: 100 });
  });

  it('no vuelve a sumar a quien ya acertó', () => {
    const { engine, id, guess } = drawing();
    guess('p2');
    expect(guess('p2').alreadyGuessed).toBe(true);
    expect(engine.getPublicState(id).players[1].score).toBe(100);
  });

  it('no espera a los desconectados', () => {
    const { engine, id, guess } = drawing();
    guess('p2');
    expect(engine.completeIfAllGuessed({ gameId: id, connectedIds: ['p1', 'p2', 'p3'] })).toBe(false);
    expect(engine.completeIfAllGuessed({ gameId: id, connectedIds: ['p1', 'p2'] })).toBe(true);
  });

  it('limpia los aciertos en el turno siguiente', () => {
    const { engine, id, guess } = drawing(2);
    guess('p2');
    const next = engine.nextTurn({ gameId: id });
    expect(next.guessedIds).toEqual([]);
    expect(next.turnPoints).toEqual({});
  });
});
