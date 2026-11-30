(() => {
  class DrawingBoard {
    constructor() {
      this.canvas = document.getElementById('drawing-canvas');
      this.ctx = this.canvas.getContext('2d', { willReadFrequently: true });

      // Superficie lógica fija: todos los jugadores dibujan sobre el mismo tamaño.
      this.width = 450;
      this.height = 800;
      this.canvas.width = this.width;
      this.canvas.height = this.height;

      this.color = '#172033';
      this.thickness = 4;
      this.tool = 'brush';
      this.shape = 'line';
      this.enabled = false;
      this.gameId = null;
      this.history = [];
      this.pointerDown = false;
      this.lastSentAt = 0;
      this.lastPoint = null;
      this.shapeStart = null;
      this.previewPoint = null;
      this.lastDrawPoint = null;

      this.canvas.addEventListener('pointerdown', event => {
        if (this.enabled) {
          const screen = document.getElementById('game-screen');
          const toggle = document.getElementById('tools-toggle');
          screen.classList.remove('tools-open');
          toggle.setAttribute('aria-expanded', 'false');
          toggle.textContent = '🛠️';
          toggle.setAttribute('aria-label', 'Abrir herramientas');
        }
        this.onPointerDown(event);
      });
      this.canvas.addEventListener('pointermove', event => this.onPointerMove(event));
      this.canvas.addEventListener('pointerup', event => this.onPointerUp(event));
      this.canvas.addEventListener('pointercancel', event => this.onPointerUp(event));
      this.canvas.addEventListener('lostpointercapture', () => {
        this.pointerDown = false;
        this.lastPoint = null;
        this.shapeStart = null;
        this.previewPoint = null;
      });

      this.paintBackground();
    }

    resize() {
      // El tamaño interno no cambia al redimensionar el teléfono.
      this.redraw();
    }

    paintBackground() {
      this.ctx.save();
      this.ctx.fillStyle = '#ffffff';
      this.ctx.fillRect(0, 0, this.width, this.height);
      this.ctx.restore();
    }

    setGame(gameId) {
      if (this.gameId !== gameId) {
        this.gameId = gameId;
        this.history = [];
        this.lastDrawPoint = null;
        this.redraw();
      }
    }

    setEnabled(enabled) {
      this.enabled = Boolean(enabled);
      this.canvas.classList.toggle('canvas-disabled', !this.enabled);
    }

    setColor(color) {
      if (/^#[0-9a-fA-F]{6}$/.test(color)) this.color = color.toLowerCase();
    }

    setThickness(value) {
      this.thickness = Math.max(1, Math.min(24, Number(value) || 4));
    }

    setTool(tool) {
      if (!['brush', 'eraser', 'line', 'rectangle', 'ellipse', 'fill'].includes(tool)) {
        return;
      }
      this.tool = tool;
    }

    pointFromEvent(event) {
      const rect = this.canvas.getBoundingClientRect();
      return {
        x: Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width)),
        y: Math.max(0, Math.min(1, (event.clientY - rect.top) / rect.height)),
        pressure: event.pressure
      };
    }

    makeEvent(type, point) {
      return {
        gameId: this.gameId,
        type,
        x: point.x,
        y: point.y,
        color: this.tool === 'eraser' ? '#ffffff' : this.color,
        thickness: this.thickness,
        pressure: eventPressure(point.pressure)
      };
    }

    send(event) {
      if (!this.gameId || !window.multiplayer?.socket?.connected) return;

      window.multiplayer.socket.emit('game:draw', event, response => {
        if (response && !response.ok) {
          const error = document.getElementById('board-error');
          if (error) {
            error.textContent = response.message || 'No se pudo sincronizar el dibujo. El trazo local se conserva.';
          }
        }
      });
    }
    onPointerDown(event) {
      if (!this.enabled || !this.gameId) return;
      if (event.pointerType === 'mouse' && event.button !== 0) return;

      event.preventDefault();
      this.canvas.setPointerCapture(event.pointerId);

      const point = this.pointFromEvent(event);

      if (this.tool === 'fill') {
        const drawing = {
          gameId: this.gameId,
          type: 'fill',
          x: point.x,
          y: point.y,
          color: this.color
        };
        this.history.push(drawing);
        this.drawEvent(drawing);
        this.send(drawing);
        return;
      }

      this.pointerDown = true;
      this.lastPoint = point;
      this.lastSentAt = performance.now();

      if (['line', 'rectangle', 'ellipse'].includes(this.tool)) {
        this.shapeStart = point;
        this.previewPoint = point;
        return;
      }

      const stroke = this.makeEvent('start', point);
      this.history.push(stroke);
      this.drawEvent(stroke);
      this.send(stroke);
    }

    onPointerMove(event) {
      if (!this.enabled || !this.pointerDown || !this.lastPoint) return;
      event.preventDefault();

      const point = this.pointFromEvent(event);

      if (this.shapeStart) {
        this.previewPoint = point;
        this.redraw(true);
        return;
      }

      // El dibujo local nunca se limita por la velocidad de la red.
      const stroke = this.makeEvent('move', point);
      this.history.push(stroke);
      this.drawEvent(stroke);

      // Solo se limita la frecuencia de sincronización.
      const now = performance.now();
      if (now - this.lastSentAt >= 25) {
        this.send(stroke);
        this.lastSentAt = now;
      }

      this.lastPoint = point;
    }
    onPointerUp(event) {
      if (!this.pointerDown) return;

      const point = this.pointFromEvent(event);

      if (this.shapeStart) {
        const drawing = {
          gameId: this.gameId,
          type: 'shape',
          shape: this.tool,
          x: this.shapeStart.x,
          y: this.shapeStart.y,
          x2: point.x,
          y2: point.y,
          color: this.color,
          thickness: this.thickness
        };

        this.history.push(drawing);
        this.send(drawing);
        this.shapeStart = null;
        this.previewPoint = null;
        this.redraw();
      } else if (this.enabled && this.lastPoint) {
        const stroke = this.makeEvent('end', point);
        this.history.push(stroke);
        this.drawEvent(stroke);
        this.send(stroke);
      }

      this.pointerDown = false;
      this.lastPoint = null;
    }

    drawShape(event) {
      const x1 = event.x * this.width;
      const y1 = event.y * this.height;
      const x2 = event.x2 * this.width;
      const y2 = event.y2 * this.height;

      this.ctx.save();
      this.ctx.strokeStyle = event.color;
      this.ctx.lineWidth = event.thickness;
      this.ctx.lineCap = 'round';
      this.ctx.lineJoin = 'round';
      this.ctx.beginPath();

      if (event.shape === 'line') {
        this.ctx.moveTo(x1, y1);
        this.ctx.lineTo(x2, y2);
      } else if (event.shape === 'rectangle') {
        this.ctx.rect(x1, y1, x2 - x1, y2 - y1);
      } else if (event.shape === 'ellipse') {
        const rx = Math.abs(x2 - x1) / 2;
        const ry = Math.abs(y2 - y1) / 2;
        this.ctx.ellipse(
          (x1 + x2) / 2,
          (y1 + y2) / 2,
          Math.max(rx, 0.5),
          Math.max(ry, 0.5),
          0, 0, Math.PI * 2
        );
      }

      this.ctx.stroke();
      this.ctx.restore();
    }

    floodFill(normalizedX, normalizedY, color) {
      const x = Math.max(0, Math.min(this.width - 1, Math.floor(normalizedX * this.width)));
      const y = Math.max(0, Math.min(this.height - 1, Math.floor(normalizedY * this.height)));
      const image = this.ctx.getImageData(0, 0, this.width, this.height);
      const data = image.data;
      const startPixel = y * this.width + x;
      const start = startPixel * 4;

      const targetR = data[start];
      const targetG = data[start + 1];
      const targetB = data[start + 2];

      const hex = color.slice(1);
      const fillR = parseInt(hex.slice(0, 2), 16);
      const fillG = parseInt(hex.slice(2, 4), 16);
      const fillB = parseInt(hex.slice(4, 6), 16);

      if (targetR === fillR && targetG === fillG && targetB === fillB) return;

      const tolerance = 18;
      const matches = pixel => {
        const i = pixel * 4;
        return Math.abs(data[i] - targetR) <= tolerance &&
          Math.abs(data[i + 1] - targetG) <= tolerance &&
          Math.abs(data[i + 2] - targetB) <= tolerance;
      };

      // Cada píxel se marca al entrar en la pila: nunca se duplica.
      const visited = new Uint8Array(this.width * this.height);
      const stack = new Int32Array(this.width * this.height);
      let top = 0;

      visited[startPixel] = 1;
      stack[top++] = startPixel;

      while (top > 0) {
        const pixel = stack[--top];
        const i = pixel * 4;

        if (!matches(pixel)) continue;

        data[i] = fillR;
        data[i + 1] = fillG;
        data[i + 2] = fillB;
        data[i + 3] = 255;

        const px = pixel % this.width;
        const py = Math.floor(pixel / this.width);

        const neighbors = [];
        if (px > 0) neighbors.push(pixel - 1);
        if (px < this.width - 1) neighbors.push(pixel + 1);
        if (py > 0) neighbors.push(pixel - this.width);
        if (py < this.height - 1) neighbors.push(pixel + this.width);

        for (const next of neighbors) {
          if (!visited[next] && matches(next)) {
            visited[next] = 1;
            stack[top++] = next;
          }
        }
      }

      this.ctx.putImageData(image, 0, 0);
    }

    drawEvent(event) {
      if (event.type === 'fill') {
        this.lastDrawPoint = null;
        this.floodFill(event.x, event.y, event.color);
        this.updateSurroundColor();
        return;
      }

      if (event.type === 'shape') {
        this.lastDrawPoint = null;
        this.drawShape(event);
        return;
      }

      const x = event.x * this.width;
      const y = event.y * this.height;

      this.ctx.save();
      this.ctx.lineCap = 'round';
      this.ctx.lineJoin = 'round';
      this.ctx.strokeStyle = event.color;
      this.ctx.fillStyle = event.color;
      this.ctx.lineWidth = event.thickness;

      if (event.type === 'start') {
        this.ctx.beginPath();
        this.ctx.arc(x, y, event.thickness / 2, 0, Math.PI * 2);
        this.ctx.fill();
      } else {
        const previous = this.lastDrawPoint;
        this.ctx.beginPath();

        if (previous) {
          this.ctx.moveTo(previous.x, previous.y);
          this.ctx.lineTo(x, y);
          this.ctx.stroke();
        } else {
          this.ctx.arc(x, y, event.thickness / 2, 0, Math.PI * 2);
          this.ctx.fill();
        }
      }

      this.ctx.restore();
      this.lastDrawPoint = event.type === 'end' ? null : { x, y };
    }

    receive(event) {
      if (!event || event.gameId !== this.gameId || !event.drawing) return;
      this.history.push(event.drawing);
      this.drawEvent(event.drawing);
    }

    clear() {
      this.history = [];
      this.lastDrawPoint = null;
      this.redraw();
    }

    redraw(preview = false) {
      this.redrawInner(preview);
      if (!preview) this.updateSurroundColor();
    }

    redrawInner(preview = false) {
      this.paintBackground();
      this.lastDrawPoint = null;

      for (const event of this.history) this.drawEvent(event);

      if (preview && this.shapeStart && this.previewPoint) {
        this.drawShape({
          shape: this.tool,
          x: this.shapeStart.x,
          y: this.shapeStart.y,
          x2: this.previewPoint.x,
          y2: this.previewPoint.y,
          color: this.color,
          thickness: this.thickness
        });
      }
    }

    updateSurroundColor() {
      try {
        const w = this.width;
        const h = this.height;
        const pts = [[2, 2], [w - 3, 2], [2, h - 3], [w - 3, h - 3]];
        const counts = {};
        let best = null;
        for (const p of pts) {
          const d = this.ctx.getImageData(p[0], p[1], 1, 1).data;
          const key = 'rgb(' + d[0] + ', ' + d[1] + ', ' + d[2] + ')';
          counts[key] = (counts[key] || 0) + 1;
          if (!best || counts[key] > counts[best]) best = key;
        }
        document.documentElement.style.setProperty('--dibujar-board-bg', best);
      } catch (error) {}
    }

    restore(history, gameId) {
      if (gameId !== this.gameId || !Array.isArray(history)) return;
      this.history = history.slice();
      this.redraw();
    }
  }

  function eventPressure(value) {
    if (Number.isFinite(value) && value >= 0.1 && value <= 1) return value;
    return 1;
  }

  window.drawingBoard = new DrawingBoard();
})();
