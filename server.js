const express = require('express');
const http = require('node:http');
const path = require('node:path');
const { Server } = require('socket.io');
const { createWebSocket } = require('./src/websocket');

function createServer(options = {}) {
  const app = express();
  const httpServer = http.createServer(app);

  const io = new Server(httpServer, {
    maxHttpBufferSize: 100_000,
    pingInterval: 25_000,
    pingTimeout: 20_000
  });

  app.disable('x-powered-by');

  app.get('/health', (req, res) => {
    res.json({
      status: 'ok',
      service: 'DibujAR',
      timestamp: new Date().toISOString()
    });
  });

  app.use(express.static(path.join(__dirname, 'public')));

  const websocket = createWebSocket(io, options);

  const cleanupInterval = setInterval(() => {
    websocket.sweepExpired();
  }, 10_000);

  cleanupInterval.unref();

  return {
    app,
    httpServer,
    io,
    websocket,
    close(callback) {
      clearInterval(cleanupInterval);
      io.close(() => {
        if (httpServer.listening) {
          httpServer.close(callback);
        } else if (callback) {
          callback();
        }
      });
    }
  };
}

if (require.main === module) {
  const port = Number(process.env.PORT) || 3000;
  const host = process.env.HOST || '0.0.0.0';
  const server = createServer();

  server.httpServer.listen(port, host, () => {
    console.log(`DibujAR activo en http://${host}:${port}`);
  });

  process.on('SIGINT', () => {
    server.close(() => process.exit(0));
  });

  process.on('SIGTERM', () => {
    server.close(() => process.exit(0));
  });
}

module.exports = { createServer };
