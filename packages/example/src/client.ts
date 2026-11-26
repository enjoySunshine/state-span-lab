import '@colyseus/sdk/debug';
import { Client, Room } from '@colyseus/sdk';

import type { server } from './server/vite.ts';
import type { MyRoom } from './MyRoom.ts';
import { drawPlayers, type PlayerStateLike } from './canvasPlayers.ts';

export { drawPlayers } from './canvasPlayers.ts';

const doc = typeof document === 'undefined' ? undefined : document;
const logElement = doc?.querySelector<HTMLPreElement>('#log') ?? null;
const button = doc?.querySelector<HTMLButtonElement>('#connect') ?? null;
const statusEl = doc?.querySelector<HTMLSpanElement>('#status') ?? null;
const canvas = doc?.querySelector<HTMLCanvasElement>('#game') ?? null;
const ctx = canvas?.getContext('2d') ?? null;

let room: Room<MyRoom> | null = null;

function draw() {
  if (ctx && canvas) {
    drawPlayers(
      ctx,
      canvas,
      room?.state as PlayerStateLike | undefined,
      room?.sessionId,
    );
  }

  requestAnimationFrame(draw);
}

// One persistent render loop for the single 800×600 canvas, regardless of how
// many players join or whether the connection is replaced.
if (typeof requestAnimationFrame === 'function') {
  requestAnimationFrame(draw);
}

// HTTP endpoint buttons — work without a room connection
const httpEndpoint = typeof location === 'undefined'
  ? 'http://localhost'
  : `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}`;
const httpClient = new Client<typeof server>(httpEndpoint);

doc?.getElementById('btn-hello')?.addEventListener('click', async () => {
  const res = await httpClient.http.get('/hello');
  log(`/hello: ${JSON.stringify(res.data)}`);
});

doc?.getElementById('btn-time')?.addEventListener('click', async () => {
  const res = await httpClient.http.get('/time');
  log(`/time: ${JSON.stringify(res.data)}`);
});

doc?.getElementById('btn-express')?.addEventListener('click', async () => {
  const res = await fetch(`${location.origin}/express-hello`);
  log(`/express-hello: ${JSON.stringify(await res.json())}`);
});

function log(message: string) {
  if (logElement) {
    logElement.textContent = message;
  }
}

function setStatus(
  state: 'idle' | 'connecting' | 'connected' | 'disconnected',
  text: string,
) {
  if (!statusEl) return;
  statusEl.className = state;
  statusEl.innerHTML = `<span class="dot"></span>${text}`;
}

button?.addEventListener('click', async () => {
  if (room) {
    room.leave();
    return;
  }

  button.textContent = 'Connecting...';
  button.disabled = true;
  setStatus('connecting', 'Connecting...');

  try {
    const client = new Client<typeof server>(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}`);
    room = await client.joinOrCreate('my_room');

    // allow reconnection immediately.
    room.reconnection.minUptime = 0;

    setStatus('connected', `Room ${room.roomId} | Session ${room.sessionId}`);
    button.textContent = 'Leave';
    button.disabled = false;

    // Rendering reads room.state.players directly every frame, so decoded
    // full snapshots and incremental patches always drive the same points.

    room.onLeave((code) => {
      setStatus('disconnected', `Disconnected (code: ${code})`);
      log(`Left room (code: ${code})`);
      button.textContent = 'Join my_room';
      button.disabled = false;
      room = null;
    });

    room.onError((code, message) => {
      log(`Error ${code}: ${message}`);
    });

    // Arrow key movement
    const speed = 5;
    const keys = new Set<string>();

    const onKeyDown = (e: KeyboardEvent) => {
      if (['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'w', 'a', 's', 'd'].includes(e.key)) {
        e.preventDefault();
        keys.add(e.key);
      }
    };
    const onKeyUp = (e: KeyboardEvent) => keys.delete(e.key);

    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);

    const moveLoop = setInterval(() => {
      if (keys.size === 0 || !room) return;
      let x = 0, y = 0;
      if (keys.has('ArrowLeft') || keys.has('a')) x -= speed;
      if (keys.has('ArrowRight') || keys.has('d')) x += speed;
      if (keys.has('ArrowUp') || keys.has('w')) y -= speed;
      if (keys.has('ArrowDown') || keys.has('s')) y += speed;
      if (x !== 0 || y !== 0) {
        const me = room.state.players.get(room.sessionId);
        room.send('move', { x: (me?.x ?? 0) + x, y: (me?.y ?? 0) + y });
      }
    }, 1000 / 30);

    room.onLeave(() => {
      clearInterval(moveLoop);
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
    });

  } catch (e) {
    setStatus('disconnected', 'Connection failed');
    log(`Connection failed: ${e instanceof Error ? e.message : String(e)}`);
    button.textContent = 'Join my_room';
    button.disabled = false;
    room = null;
  }
});
