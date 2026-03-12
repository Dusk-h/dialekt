// ─────────────────────────────────────────────
//  DIALEKT — server.js
//  Run: node server.js
//  Open: http://localhost:3000
// ─────────────────────────────────────────────

const http    = require('http');
const fs      = require('fs');
const path    = require('path');
const { WebSocketServer } = require('ws');

const PORT = 3000;

// ── HTTP Server (serves the HTML file) ────────
const httpServer = http.createServer((req, res) => {
  const filePath = path.join(__dirname, 'public', 'index.html');
  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404);
      res.end('Not found');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end(data);
  });
});

// ── WebSocket Server ──────────────────────────
const wss = new WebSocketServer({ server: httpServer });

// Stage state
const stage = {
  speakers: [],    // max 2 — stores { ws, name, id }
  spectators: [],  // unlimited watchers
  messages: [],    // full chat history
  speakerCount: 0, // ever-incrementing ID
};

function broadcast(data, exclude = null) {
  const msg = JSON.stringify(data);
  [...stage.speakers, ...stage.spectators].forEach(client => {
    if (client.ws !== exclude && client.ws.readyState === 1) {
      client.ws.send(msg);
    }
  });
}

function sendTo(ws, data) {
  if (ws.readyState === 1) ws.send(JSON.stringify(data));
}

function getStageInfo() {
  return {
    type: 'stage_info',
    speakerCount: stage.speakers.length,
    spectatorCount: stage.spectators.length,
    speakers: stage.speakers.map(s => ({ name: s.name, id: s.id })),
    history: stage.messages.slice(-50), // last 50 messages
  };
}

wss.on('connection', (ws) => {
  let thisClient = null; // will be set on 'join'

  ws.on('message', (raw) => {
    let data;
    try { data = JSON.parse(raw); } catch { return; }

    // ── JOIN ──────────────────────────────────
    if (data.type === 'join') {
      const name = (data.name || 'Anonymous').trim().slice(0, 24);

      if (stage.speakers.length < 2) {
        // Become a speaker
        stage.speakerCount++;
        thisClient = { ws, name, id: stage.speakerCount, role: 'speaker' };
        stage.speakers.push(thisClient);

        sendTo(ws, {
          type: 'joined',
          role: 'speaker',
          name,
          id: thisClient.id,
          message: `You are on stage as "${name}". Start speaking!`,
        });

        broadcast({ type: 'system', text: `🎙 ${name} joined as a speaker.` }, ws);
      } else {
        // Become a spectator
        thisClient = { ws, name, id: null, role: 'spectator' };
        stage.spectators.push(thisClient);

        sendTo(ws, {
          type: 'joined',
          role: 'spectator',
          name,
          message: `You are watching as "${name}". The stage is full — enjoy the conversation.`,
        });

        broadcast({ type: 'system', text: `👁 ${name} is now watching.` }, ws);
      }

      // Send current stage state to the new joiner
      sendTo(ws, getStageInfo());
    }

    // ── CHAT MESSAGE (speakers only) ──────────
    if (data.type === 'message') {
      if (!thisClient || thisClient.role !== 'speaker') {
        sendTo(ws, { type: 'error', text: 'Spectators cannot send messages.' });
        return;
      }

      const text = (data.text || '').trim().slice(0, 500);
      if (!text) return;

      const msgObj = {
        type: 'message',
        from: thisClient.name,
        id: thisClient.id,
        text,
        time: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
        ts: Date.now(),
      };

      stage.messages.push(msgObj);
      if (stage.messages.length > 200) stage.messages.shift(); // cap history

      broadcast(msgObj); // send to everyone including sender
    }

    // ── PING (keep-alive) ─────────────────────
    if (data.type === 'ping') {
      sendTo(ws, { type: 'pong' });
    }
  });

  // ── DISCONNECT ────────────────────────────
  ws.on('close', () => {
    if (!thisClient) return;

    if (thisClient.role === 'speaker') {
      stage.speakers = stage.speakers.filter(s => s !== thisClient);
      broadcast({ type: 'system', text: `🎙 ${thisClient.name} left the stage.` });

      // Promote first spectator to speaker if any
      if (stage.spectators.length > 0) {
        const promoted = stage.spectators.shift();
        promoted.role = 'speaker';
        stage.speakerCount++;
        promoted.id = stage.speakerCount;
        stage.speakers.push(promoted);

        sendTo(promoted.ws, {
          type: 'promoted',
          role: 'speaker',
          name: promoted.name,
          id: promoted.id,
          message: `A speaker left — you've been promoted to the stage!`,
        });

        broadcast({ type: 'system', text: `🎙 ${promoted.name} was promoted to speaker.` }, promoted.ws);
      }
    } else {
      stage.spectators = stage.spectators.filter(s => s !== thisClient);
      broadcast({ type: 'system', text: `👁 ${thisClient.name} stopped watching.` });
    }

    broadcast(getStageInfo());
  });

  ws.on('error', () => {}); // silence connection errors
});

// ── Start ─────────────────────────────────────
httpServer.listen(PORT, () => {
  console.log('');
  console.log('  ██████╗ ██╗ █████╗ ██╗     ███████╗██╗  ██╗████████╗');
  console.log('  ██╔══██╗██║██╔══██╗██║     ██╔════╝██║ ██╔╝╚══██╔══╝');
  console.log('  ██║  ██║██║███████║██║     █████╗  █████╔╝    ██║   ');
  console.log('  ██║  ██║██║██╔══██║██║     ██╔══╝  ██╔═██╗    ██║   ');
  console.log('  ██████╔╝██║██║  ██║███████╗███████╗██║  ██╗   ██║   ');
  console.log('  ╚═════╝ ╚═╝╚═╝  ╚═╝╚══════╝╚══════╝╚═╝  ╚═╝   ╚═╝   ');
  console.log('');
  console.log(`  Server running at → http://localhost:${PORT}`);
  console.log(`  WebSocket ready   → ws://localhost:${PORT}`);
  console.log('');
  console.log('  Open multiple browser tabs to test.');
  console.log('  First 2 users = Speakers. Rest = Spectators.');
  console.log('  Press Ctrl+C to stop.\n');
});
