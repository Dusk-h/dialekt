// ─────────────────────────────────────────────
//  DIALEKT — server.js  v2.0
//  Features: Voting, Reputation, Persistent Usernames
//  Run: node server.js
// ─────────────────────────────────────────────

const http = require('http');
const fs   = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 3000;

// ── Persistent storage (simple JSON file) ─────
const DATA_FILE = path.join(__dirname, 'data.json');

function loadData() {
  try {
    if (fs.existsSync(DATA_FILE)) return JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
  } catch {}
  return { users: {}, history: [] };
}

function saveData() {
  try { fs.writeFileSync(DATA_FILE, JSON.stringify(db, null, 2)); } catch {}
}

// db.users  = { username: { username, reputation, debates, wins } }
// db.history = [ ...past messages ]
const db = loadData();

// ── HTTP Server ────────────────────────────────
const httpServer = http.createServer((req, res) => {
  const filePath = path.join(__dirname, 'public', 'index.html');
  fs.readFile(filePath, (err, data) => {
    if (err) { res.writeHead(404); res.end('Not found'); return; }
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end(data);
  });
});

// ── WebSocket Server ───────────────────────────
const wss = new WebSocketServer({ server: httpServer });

// Stage state
const stage = {
  speakers:     [],
  spectators:   [],
  messages:     [],
  speakerCount: 0,
  votes:        {},
  votingOpen:   false,
};

function broadcast(data, exclude = null) {
  const msg = JSON.stringify(data);
  [...stage.speakers, ...stage.spectators].forEach(c => {
    if (c.ws !== exclude && c.ws.readyState === 1) c.ws.send(msg);
  });
}

function sendTo(ws, data) {
  if (ws.readyState === 1) ws.send(JSON.stringify(data));
}

function getStageInfo() {
  const voteMap = {};
  stage.speakers.forEach(s => {
    voteMap[s.id] = stage.votes[s.id] ? stage.votes[s.id].size : 0;
  });
  return {
    type:           'stage_info',
    speakerCount:   stage.speakers.length,
    spectatorCount: stage.spectators.length,
    speakers:       stage.speakers.map(s => ({
      name: s.name, id: s.id,
      reputation: getUserRep(s.name),
      debates:    getUserDebates(s.name),
      wins:       getUserWins(s.name),
    })),
    history:    stage.messages.slice(-50),
    votes:      voteMap,
    votingOpen: stage.votingOpen,
  };
}

function getUserRep(name)     { return db.users[name] ? db.users[name].reputation : 0; }
function getUserDebates(name) { return db.users[name] ? db.users[name].debates    : 0; }
function getUserWins(name)    { return db.users[name] ? db.users[name].wins       : 0; }

function ensureUser(name) {
  if (!db.users[name]) {
    db.users[name] = { username: name, reputation: 0, debates: 0, wins: 0 };
    saveData();
  }
}

function checkOpenVoting() {
  const speakerMsgs = stage.messages.filter(m => m.type === 'message');
  if (speakerMsgs.length >= 3 && !stage.votingOpen && stage.speakers.length === 2) {
    stage.votingOpen = true;
    stage.speakers.forEach(s => { if (!stage.votes[s.id]) stage.votes[s.id] = new Set(); });
    broadcast({ type: 'system', text: '🗳 Voting is now open! Vote for your favourite speaker.' });
    broadcast({ type: 'voting_open', speakers: stage.speakers.map(s => ({ name: s.name, id: s.id })) });
  }
}

function tallyVotes() {
  if (!stage.votingOpen) return;
  stage.votingOpen = false;

  let winner = null;
  let maxVotes = -1;
  const results = {};

  stage.speakers.forEach(s => {
    const count = stage.votes[s.id] ? stage.votes[s.id].size : 0;
    results[s.name] = count;
    ensureUser(s.name);
    db.users[s.name].debates += 1;
    db.users[s.name].reputation += count;
    if (count > maxVotes) { maxVotes = count; winner = s.name; }
  });

  if (winner && maxVotes > 0) {
    db.users[winner].reputation += 5;
    db.users[winner].wins += 1;
  }

  saveData();

  const summary = Object.entries(results).map(([n, v]) => `${n}: ${v} vote${v !== 1 ? 's' : ''}`).join(' · ');
  broadcast({ type: 'system', text: `🗳 Final — ${summary}${winner && maxVotes > 0 ? ` · 🏆 ${winner} wins +5 rep!` : ''}` });
  broadcast({ type: 'vote_result', results, winner: maxVotes > 0 ? winner : null });
  broadcast(getStageInfo());
}

// ── Connections ────────────────────────────────
wss.on('connection', (ws) => {
  let thisClient = null;

  ws.on('message', (raw) => {
    let data;
    try { data = JSON.parse(raw); } catch { return; }

    // JOIN
    if (data.type === 'join') {
      const name = (data.name || 'Anonymous').trim().slice(0, 24);
      ensureUser(name);

      if (stage.speakers.length < 2) {
        stage.speakerCount++;
        thisClient = { ws, name, id: stage.speakerCount, role: 'speaker' };
        stage.speakers.push(thisClient);
        stage.votes[thisClient.id] = new Set();
        sendTo(ws, { type: 'joined', role: 'speaker', name, id: thisClient.id,
          message: `You are on stage as "${name}". Start speaking!`, userData: db.users[name] });
        broadcast({ type: 'system', text: `🎙 ${name} joined as a speaker.` }, ws);
      } else {
        thisClient = { ws, name, id: null, role: 'spectator' };
        stage.spectators.push(thisClient);
        sendTo(ws, { type: 'joined', role: 'spectator', name, id: null,
          message: `You are watching as "${name}". Vote for your favourite speaker!`, userData: db.users[name] });
        broadcast({ type: 'system', text: `👁 ${name} is now watching.` }, ws);
      }

      sendTo(ws, getStageInfo());
      sendTo(ws, { type: 'profile', userData: db.users[name] });
    }

    // CHAT MESSAGE
    if (data.type === 'message') {
      if (!thisClient || thisClient.role !== 'speaker') {
        sendTo(ws, { type: 'error', text: 'Spectators cannot send messages.' }); return;
      }
      const text = (data.text || '').trim().slice(0, 500);
      if (!text) return;
      const msgObj = { type: 'message', from: thisClient.name, id: thisClient.id, text,
        time: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }), ts: Date.now() };
      stage.messages.push(msgObj);
      db.history.push({ ...msgObj });
      if (db.history.length > 500) db.history.shift();
      if (stage.messages.length > 200) stage.messages.shift();
      saveData();
      broadcast(msgObj);
      checkOpenVoting();
    }

    // VOTE
    if (data.type === 'vote') {
      if (!thisClient) return;
      if (!stage.votingOpen) { sendTo(ws, { type: 'error', text: 'Voting is not open yet.' }); return; }
      const targetId = data.targetId;
      const target = stage.speakers.find(s => s.id === targetId);
      if (!target) return;
      if (thisClient.role === 'speaker' && thisClient.id === targetId) {
        sendTo(ws, { type: 'error', text: "You can't vote for yourself!" }); return;
      }
      const alreadyVoted = Object.values(stage.votes).some(set => set.has(thisClient.name));
      if (alreadyVoted) { sendTo(ws, { type: 'error', text: 'You have already voted!' }); return; }
      stage.votes[targetId].add(thisClient.name);
      const voteMap = {};
      stage.speakers.forEach(s => { voteMap[s.id] = stage.votes[s.id].size; });
      sendTo(ws, { type: 'vote_cast', targetId, message: `✅ Vote cast for ${target.name}!` });
      broadcast({ type: 'vote_update', votes: voteMap });
      broadcast({ type: 'system', text: `🗳 ${thisClient.name} voted.` }, ws);
    }

    // END DEBATE
    if (data.type === 'end_debate') {
      if (!thisClient || thisClient.role !== 'speaker') return;
      broadcast({ type: 'system', text: `🔔 ${thisClient.name} ended the debate. Tallying votes...` });
      tallyVotes();
    }

    // GET LEADERBOARD
    if (data.type === 'get_leaderboard') {
      const top = Object.values(db.users)
        .sort((a, b) => b.reputation - a.reputation)
        .slice(0, 10);
      sendTo(ws, { type: 'leaderboard', users: top });
    }

    if (data.type === 'ping') sendTo(ws, { type: 'pong' });
  });

  ws.on('close', () => {
    if (!thisClient) return;
    if (thisClient.role === 'speaker') {
      if (stage.votingOpen) tallyVotes();
      stage.speakers = stage.speakers.filter(s => s !== thisClient);
      broadcast({ type: 'system', text: `🎙 ${thisClient.name} left the stage.` });
      if (stage.spectators.length > 0) {
        const promoted = stage.spectators.shift();
        promoted.role = 'speaker'; stage.speakerCount++; promoted.id = stage.speakerCount;
        stage.speakers.push(promoted); stage.votes[promoted.id] = new Set();
        sendTo(promoted.ws, { type: 'promoted', role: 'speaker', name: promoted.name,
          id: promoted.id, message: `A speaker left — you've been promoted to the stage!` });
        broadcast({ type: 'system', text: `🎙 ${promoted.name} was promoted to speaker.` }, promoted.ws);
      }
    } else {
      stage.spectators = stage.spectators.filter(s => s !== thisClient);
      broadcast({ type: 'system', text: `👁 ${thisClient.name} stopped watching.` });
    }
    broadcast(getStageInfo());
  });

  ws.on('error', () => {});
});

httpServer.listen(PORT, () => {
  console.log(`\n  DIALEKT v2.0 — http://localhost:${PORT}`);
  console.log('  Voting · Reputation · Persistent Profiles\n');
});