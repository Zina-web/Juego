import { describe, it, expect } from 'vitest';
import { RoomManager, RECONNECT_TIMEOUT } from '../src/rooms.js';

function setup() {
  let counter = 0;
  const manager = new RoomManager({
    codeGenerator: () => `ROOM${String(++counter).padStart(2, '0')}`
  });
  return manager;
}

describe('RoomManager', () => {
  it('crea una sala con el creador', () => {
    const manager = setup();
    const room = manager.createRoom({ playerId: 'p1', name: 'Ana' });

    expect(room.code).toBe('ROOM01');
    expect(room.status).toBe('WAITING');
    expect(room.players).toHaveLength(1);
    expect(room.creatorId).toBe('p1');
  });

  it('permite que un segundo jugador se una', () => {
    const manager = setup();
    const room = manager.createRoom({ playerId: 'p1', name: 'Ana' });

    const updated = manager.joinRoom({
      code: room.code,
      playerId: 'p2',
      name: 'Luis'
    });

    expect(updated.players).toHaveLength(2);
  });

  it('rechaza un tercer jugador cuando el límite es dos', () => {
    const manager = setup();
    const room = manager.createRoom({ playerId: 'p1', name: 'Ana' });

    manager.joinRoom({ code: room.code, playerId: 'p2', name: 'Luis' });

    expect(() => manager.joinRoom({
      code: room.code,
      playerId: 'p3',
      name: 'Eva'
    })).toThrowError(expect.objectContaining({ code: 'ROOM_FULL' }));
  });

  it('solo permite comenzar al creador y con suficientes jugadores', () => {
    const manager = setup();
    const room = manager.createRoom({ playerId: 'p1', name: 'Ana' });

    expect(() => manager.startRoom({
      code: room.code,
      playerId: 'p1'
    })).toThrowError(expect.objectContaining({ code: 'NOT_ENOUGH_PLAYERS' }));

    manager.joinRoom({ code: room.code, playerId: 'p2', name: 'Luis' });

    expect(() => manager.startRoom({
      code: room.code,
      playerId: 'p2'
    })).toThrowError(expect.objectContaining({ code: 'NOT_CREATOR' }));

    expect(manager.startRoom({
      code: room.code,
      playerId: 'p1'
    }).status).toBe('PLAYING');
  });

  it('rechaza nuevos jugadores cuando la partida comenzó', () => {
    const manager = setup();
    const room = manager.createRoom({ playerId: 'p1', name: 'Ana' });

    manager.joinRoom({ code: room.code, playerId: 'p2', name: 'Luis' });
    manager.startRoom({ code: room.code, playerId: 'p1' });

    expect(() => manager.joinRoom({
      code: room.code,
      playerId: 'p3',
      name: 'Eva'
    })).toThrowError(expect.objectContaining({ code: 'ROOM_STARTED' }));
  });

  it('permite reconectarse dentro de los 90 segundos', () => {
    const manager = setup();
    const room = manager.createRoom({ playerId: 'p1', name: 'Ana' });

    manager.joinRoom({ code: room.code, playerId: 'p2', name: 'Luis' });
    manager.disconnectPlayer({ code: room.code, playerId: 'p2', now: 1000 });

    const updated = manager.reconnectPlayer({
      code: room.code,
      playerId: 'p2',
      now: 1000 + RECONNECT_TIMEOUT
    });

    expect(updated.players.find(p => p.id === 'p2').connected).toBe(true);
  });

  it('expulsa al jugador cuando vence el plazo de reconexión', () => {
    const manager = setup();
    const room = manager.createRoom({ playerId: 'p1', name: 'Ana' });

    manager.joinRoom({ code: room.code, playerId: 'p2', name: 'Luis' });
    manager.disconnectPlayer({ code: room.code, playerId: 'p2', now: 1000 });

    manager.sweepExpired(1000 + RECONNECT_TIMEOUT + 1);

    expect(manager.getRoom(room.code).players).toHaveLength(1);
  });

  it('transfiere el control si el creador se desconecta en la espera', () => {
    const manager = setup();
    const room = manager.createRoom({ playerId: 'p1', name: 'Ana' });

    manager.joinRoom({ code: room.code, playerId: 'p2', name: 'Luis' });
    const updated = manager.disconnectPlayer({
      code: room.code,
      playerId: 'p1',
      now: 1000
    });

    expect(updated.creatorId).toBe('p2');
  });

  it('rechaza nombres vacíos y códigos inexistentes', () => {
    const manager = setup();

    expect(() => manager.createRoom({
      playerId: 'p1',
      name: ' '
    })).toThrowError(expect.objectContaining({ code: 'INVALID_NAME' }));

    expect(() => manager.joinRoom({
      code: 'XXXXXX',
      playerId: 'p2',
      name: 'Luis'
    })).toThrowError(expect.objectContaining({ code: 'ROOM_NOT_FOUND' }));
  });
});
