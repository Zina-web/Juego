(() => {
  class Multiplayer {
    constructor() {
      this.socket = window.io({
        reconnection: true,
        reconnectionAttempts: 10,
        reconnectionDelay: 1000,
        timeout: 10000
      });
    }

    on(event, callback) {
      this.socket.on(event, callback);
    }

    createRoom(name) {
      return this.emit('room:create', { name });
    }

    joinRoom(code, name) {
      return this.emit('room:join', { code, name });
    }

    startRoom(code) {
      return this.emit('room:start', { code });
    }

    reconnectRoom(code, reconnectToken) {
      return this.emit('room:reconnect', { code, reconnectToken });
    }

    emit(event, payload) {
      return new Promise((resolve, reject) => {
        if (!this.socket.connected) {
          reject(new Error('No hay conexión con el servidor.'));
          return;
        }

        this.socket.timeout(5000).emit(event, payload, (error, response) => {
          if (error) {
            reject(new Error('El servidor tardó demasiado en responder.'));
            return;
          }

          if (!response || !response.ok) {
            reject(new Error(response?.message || 'No se pudo completar la operación.'));
            return;
          }

          resolve(response);
        });
      });
    }
  }

  window.multiplayer = new Multiplayer();
})();
