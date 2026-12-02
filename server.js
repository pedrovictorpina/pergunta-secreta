'use strict';

const express = require('express');
const http = require('http');
const path = require('path');
const crypto = require('crypto');
const { Server } = require('socket.io');

const app = express();
const httpServer = http.createServer(app);
const io = new Server(httpServer, { transports: ['polling', 'websocket'], maxHttpBufferSize: 65536, pingInterval: 25000, pingTimeout: 20000 });
app.disable('x-powered-by');
app.use(express.static(path.join(__dirname, 'public'), { index: 'index.html' }));
app.get('/health', (_, res) => res.json({ ok: true }));

const QUESTION_THEMES = {
  gerais: ['Conhecimentos gerais', require('./perguntas/gerais.json')],
  filmes: ['Filmes', require('./perguntas/filmes.json')],
  paises: ['Países', require('./perguntas/paises.json')],
  musica: ['Música', require('./perguntas/musica.json')],
  ciencia: ['Ciência e natureza', require('./perguntas/ciencia.json')],
  biblia: ['Bíblia', require('./perguntas/biblia.json')]
};
const QUESTION_DIFFICULTIES = { facil: 'Fácil', medio: 'Médio', dificil: 'Difícil' };

const rooms = new Map();
const MAX_PLAYERS = 12;
const MAX_ROOMS = 400;
const ROOM_TTL = 4 * 60 * 60 * 1000;
const TURN_TIME = 30000;
const NAME_PATTERN = /\S/;
const ROOM_CHANNEL = code => 'room:' + code;
const normalize = text => String(text || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-zA-Z0-9 ]/g, ' ').toLowerCase().replace(/\s+/g, ' ').trim();
const shorten = (v, max) => typeof v === 'string' ? v.trim().slice(0, max) : '';
const wordsOf = q => q.trim().match(/\S+/g) || [];
const genToken = () => crypto.randomBytes(24).toString('hex');
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const genCode = () => Array.from(crypto.randomBytes(7), x => CODE_CHARS[x % CODE_CHARS.length]).join('');
const ok = (ack, result) => typeof ack === 'function' && ack({ ok: true, ...result });
const fail = (ack, message) => typeof ack === 'function' && ack({ ok: false, message });

function createCode() {
  for (let i = 0; i < 50; i++) {
    const code = genCode();
    if (!rooms.has(code)) return code;
  }
  throw new Error('Sem códigos de sala disponíveis.');
}
function addLog(room, message) {
  room.events.push(message);
}
function player(room, id) { return room.players.find(p => p.id === id); }
function connected(room, id) { return Boolean(player(room, id)?.connected); }
function canPlay(p) { return Boolean(p?.connected && !p.spectator); }
function nameOf(room, id) { return player(room, id)?.name || 'Participante'; }
function currentPicker(room) { return room.players[room.turnIndex]; }
function turnPlayer(room) {
  if (room.phase === 'pick') return canPlay(currentPicker(room)) ? currentPicker(room) : null;
  if (room.phase === 'guess') return player(room, room.guessOrder[room.guessIndex]);
  return null;
}
function syncTimer(room, reset = false) {
  const p = turnPlayer(room);
  const key = p?.connected && !room.paused ? `${room.phase}:${p.id}` : null;
  if (!reset && room.timerKey === key) return;
  clearTimeout(room.turnTimer);
  room.turnTimer = null;
  room.timerKey = key;
  room.turnDeadline = null;
  if (!key) return;
  const remaining = room.pausedTime ?? TURN_TIME;
  room.pausedTime = null;
  room.turnDeadline = Date.now() + remaining;
  room.turnTimer = setTimeout(() => expireTurn(room), remaining);
  room.turnTimer.unref?.();
}
function expireTurn(room) {
  if (!rooms.has(room.code) || room.paused || !room.turnDeadline || Date.now() < room.turnDeadline) return false;
  const p = turnPlayer(room);
  if (!p?.connected) return false;
  addLog(room, `${p.name} ficou sem tempo e passou a vez.`);
  if (room.phase === 'guess') advanceGuess(room);
  else room.turnIndex = nextConnectedIndex(room, room.turnIndex);
  syncTimer(room, true);
  publish(room);
  return true;
}
function nextConnectedIndex(room, current) {
  if (!room.players.length) return 0;
  for (let n = 1; n <= room.players.length; n++) {
    const index = (current + n) % room.players.length;
    if (canPlay(room.players[index])) return index;
  }
  return current;
}
function advanceGuess(room) {
  room.guessIndex++;
  while (room.guessIndex < room.guessOrder.length && !connected(room, room.guessOrder[room.guessIndex])) room.guessIndex++;
  if (room.guessIndex < room.guessOrder.length) return;
  if (Object.keys(room.revealed).length === room.wordCount) {
    endRound(room, null);
    return;
  }
  room.phase = 'pick';
  room.turnIndex = nextConnectedIndex(room, room.turnIndex);
  room.guessOrder = [];
  room.guessIndex = 0;
  const picker = currentPicker(room);
  addLog(room, canPlay(picker) ? `Agora ${picker.name} escolhe uma palavra.` : 'Aguardando um jogador se reconectar.');
}
function endRound(room, winnerId) {
  room.phase = 'ended';
  room.result = { winnerId, winnerName: winnerId ? nameOf(room, winnerId) : null, question: room.question, answer: room.answer.split('|')[0].trim() };
  if (room.round === room.matchLength) {
    const ranked = room.players.filter(p => !p.spectator).sort((a, b) => b.score - a.score || a.name.localeCompare(b.name, 'pt-BR'));
    room.result.standings = ranked.map(({ name, score }) => ({ name, score, rank: ranked.findIndex(p => p.score === score) + 1 }));
  }
  room.guessOrder = [];
  room.guessIndex = 0;
  if (winnerId) addLog(room, `${nameOf(room, winnerId)} acertou e ganhou 1 ponto!`);
  else addLog(room, 'Ninguém acertou a pergunta.');
}
function nextConnectedAtOrAfter(room, start) {
  if (!room.players.length) return 0;
  for (let n = 0; n < room.players.length; n++) {
    const index = ((start + n) % room.players.length + room.players.length) % room.players.length;
    if (canPlay(room.players[index])) return index;
  }
  return ((start % room.players.length) + room.players.length) % room.players.length;
}

function repairTurn(room) {
  if (room.paused || (room.phase !== 'pick' && room.phase !== 'guess')) return;
  if (room.players.every(p => p.spectator)) {
    endRound(room, null);
  } else if (room.phase === 'pick' && !canPlay(currentPicker(room))) {
    room.turnIndex = nextConnectedAtOrAfter(room, room.turnIndex);
  } else if (room.phase === 'guess' && !connected(room, room.guessOrder[room.guessIndex])) {
    // advanceGuess começa avançando uma posição; retrocede para não pular quem vem depois.
    room.guessIndex--;
    advanceGuess(room);
  }
}

// Remove uma pessoa do jogo e reorganiza os turnos, inclusive durante a rodada.
function removePlayer(room, p, { kicked = false } = {}) {
  const oldIndex = room.players.findIndex(x => x.id === p.id);
  if (oldIndex === -1) return;
  const wasPicker = room.turnIndex === oldIndex;
  const guessPosition = room.guessOrder.indexOf(p.id);
  const sock = p.socketId && io.sockets.sockets.get(p.socketId);
  if (sock) {
    if (kicked) sock.emit('removedFromRoom', { code: room.code, message: 'O anfitrião removeu você da sala.' });
    sock.data.session = null;
    sock.leave(ROOM_CHANNEL(room.code));
  }
  p.connected = false;
  p.socketId = null;
  if (kicked) {
    room.kickedTokens.add(p.token);
    room.kickedNames.add(normalize(p.name));
  }
  room.players.splice(oldIndex, 1);
  if (guessPosition !== -1) {
    room.guessOrder.splice(guessPosition, 1);
    if (guessPosition < room.guessIndex) room.guessIndex--;
  }
  if (room.players.length === 0) {
    clearTimeout(room.hostTimer);
    clearTimeout(room.turnTimer);
    rooms.delete(room.code);
    return;
  }
  if (room.phase === 'guess' && wasPicker) {
    // turnIndex aponta para o predecessor do próximo jogador que pedirá uma dica.
    room.turnIndex = (oldIndex - 1 + room.players.length) % room.players.length;
  } else if (wasPicker) {
    room.turnIndex = nextConnectedAtOrAfter(room, oldIndex % room.players.length);
  } else if (oldIndex < room.turnIndex) {
    room.turnIndex--;
  }
  if (room.hostId === p.id) {
    clearTimeout(room.hostTimer);
    room.hostTimer = null;
    const replacement = room.players.find(x => x.connected) || room.players[0];
    room.hostId = replacement.id;
    addLog(room, `${replacement.name} agora é o anfitrião.`);
  }
  repairTurn(room);
}

function closeRoom(room) {
  io.to(ROOM_CHANNEL(room.code)).emit('roomClosed', { code: room.code, message: 'O anfitrião encerrou a sala para todos.' });
  for (const p of room.players) {
    const sock = p.socketId && io.sockets.sockets.get(p.socketId);
    if (sock) {
      sock.data.session = null;
      sock.leave(ROOM_CHANNEL(room.code));
    }
  }
  clearTimeout(room.hostTimer);
  clearTimeout(room.turnTimer);
  rooms.delete(room.code);
}

function publicState(room, eventOffset = 0) {
  return {
    phase: room.phase, paused: room.paused, turnDeadline: room.turnDeadline, turnRemaining: room.paused ? room.pausedTime : null, serverTime: Date.now(), round: room.round, matchLength: room.matchLength, questionLabel: room.questionLabel,
    players: room.players.map(p => ({ id: p.id, name: p.name, score: p.score, connected: p.connected, spectator: p.spectator === true })),
    hostId: room.hostId, turnIndex: room.turnIndex, guessOrder: room.guessOrder,
    guessIndex: room.guessIndex, wordCount: room.wordCount,
    revealed: room.revealed, clueIndex: room.phase === 'guess' ? room.clueIndex : null,
    eventVersion: room.eventVersion, eventOffset, events: room.events.slice(eventOffset), result: room.result
  };
}
function publish(room) {
  syncTimer(room);
  room.lastActivity = Date.now();
  const state = publicState(room, room.publishedEvents);
  room.publishedEvents = room.events.length;
  io.to(ROOM_CHANNEL(room.code)).emit('roomState', state);
}
function releaseCurrentSocket(socket) {
  const session = socket.data.session;
  if (!session) return;
  socket.leave(ROOM_CHANNEL(session.roomCode));
  socket.data.session = null;
  const room = rooms.get(session.roomCode);
  const p = room && player(room, session.playerId);
  if (!room || !p || p.socketId !== socket.id) return;
  p.connected = false;
  p.socketId = null;
  addLog(room, `${p.name} desconectou.`);
  repairTurn(room);
  if (room.hostId === p.id) {
    const expectedHostId = p.id;
    clearTimeout(room.hostTimer);
    room.hostTimer = setTimeout(() => {
      if (room.hostId !== expectedHostId || connected(room, expectedHostId)) return;
      const replacement = room.players.find(x => x.connected);
      if (replacement) {
        room.hostId = replacement.id;
        addLog(room, `${replacement.name} assumiu como anfitrião.`);
        publish(room);
      }
    }, 12000);
    room.hostTimer.unref?.();
  }
  publish(room);
}
function bindPlayer(socket, room, p) {
  const existing = p.socketId && io.sockets.sockets.get(p.socketId);
  if (existing && existing.id !== socket.id) {
    existing.emit('sessionReplaced');
    existing.data.session = null;
    existing.leave(ROOM_CHANNEL(room.code));
    existing.disconnect(true);
  }
  releaseCurrentSocket(socket);
  p.socketId = socket.id;
  p.connected = true;
  socket.join(ROOM_CHANNEL(room.code));
  socket.data.session = { roomCode: room.code, playerId: p.id };
  if (!room.paused && room.phase === 'pick' && canPlay(p) && !canPlay(currentPicker(room))) room.turnIndex = room.players.indexOf(p);
  syncTimer(room);
  if (room.hostTimer && room.hostId === p.id) clearTimeout(room.hostTimer);
}
function getSession(socket) {
  const session = socket.data.session;
  const room = session && rooms.get(session.roomCode);
  const p = room && player(room, session.playerId);
  if (!room || !p || p.socketId !== socket.id || !p.connected) return null;
  return { room, p };
}

function parseRoundSettings(input) {
  if (input?.mode === 'custom') {
    const question = shorten(input.question, 320);
    const answer = shorten(input.answer, 180);
    if (wordsOf(question).length < 2 || !answer.split('|').some(normalize)) return { error: 'Preencha a pergunta com pelo menos duas palavras e informe a resposta.' };
    return { settings: { mode: 'custom', question, answer } };
  }
  const theme = input?.theme ?? 'gerais';
  const difficulty = input?.difficulty ?? 'medio';
  const maxWords = input?.maxWords ?? null;
  if (typeof theme !== 'string' || !Object.hasOwn(QUESTION_THEMES, theme)) return { error: 'Escolha um tema disponível.' };
  if (typeof difficulty !== 'string' || !Object.hasOwn(QUESTION_DIFFICULTIES, difficulty)) return { error: 'Escolha Fácil, Médio ou Difícil.' };
  if (maxWords !== null && ![10, 15, 20].includes(maxWords)) return { error: 'Escolha um limite de palavras disponível.' };
  return { settings: { mode: 'surprise', theme, difficulty, maxWords } };
}

function handleAction(room, p, payload) {
  const action = payload?.action;
  if (action === 'pause' || action === 'resume') {
    if (room.hostId !== p.id) return 'Somente o anfitrião pode pausar ou retomar a partida.';
    const pause = action === 'pause';
    if (pause === room.paused || (room.phase !== 'pick' && room.phase !== 'guess')) return 'Esta ação não está disponível agora.';
    if (pause) room.pausedTime = room.turnDeadline ? Math.max(0, room.turnDeadline - Date.now()) : null;
    room.paused = pause;
    addLog(room, pause ? 'Partida pausada pelo anfitrião.' : 'Partida retomada pelo anfitrião.');
    if (!pause) {
      const previous = room.timerPlayerId;
      repairTurn(room);
      if (turnPlayer(room)?.id !== previous) room.pausedTime = null;
    } else room.timerPlayerId = turnPlayer(room)?.id;
    syncTimer(room, true);
    return null;
  }
  if (room.paused && action !== 'restart') return 'A partida está pausada. Aguarde o anfitrião retomar.';
  if (action === 'start') {
    if (room.hostId !== p.id || (room.phase !== 'lobby' && room.phase !== 'ended')) return 'Só o anfitrião pode começar a rodada.';
    if (room.result?.standings) return 'A partida acabou. Inicie uma revanche para jogar de novo.';
    if (!room.players.some(canPlay)) return 'Aguarde pelo menos um jogador conectado para começar.';
    const matchLength = payload.matchLength ?? room.matchLength;
    if (room.round && matchLength !== room.matchLength) return 'O número de rodadas já foi definido para esta partida.';
    if (matchLength !== 5 && matchLength !== 10) return 'Escolha uma partida de 5 ou 10 rodadas.';
    const settingsInput = payload.mode !== undefined || payload.theme !== undefined || payload.difficulty !== undefined ? payload : room.nextSettings;
    const { settings, error } = parseRoundSettings(settingsInput);
    if (error) return error;
    let { question, answer } = settings;
    let questionLabel = null;
    if (settings.mode === 'surprise') {
      const { theme, difficulty } = settings;
      const [themeLabel, catalog] = QUESTION_THEMES[theme];
      const questions = catalog[difficulty];
      let asked = room.asked.get(questions);
      if (!asked) {
        asked = new Set();
        room.asked.set(questions, asked);
      }
      const eligible = questions.map((_, i) => i).filter(i => settings.maxWords === null || wordsOf(questions[i][0]).length <= settings.maxWords);
      if (!eligible.length) return 'Não há perguntas para esse tema, dificuldade e limite de palavras.';
      let available = eligible.filter(i => !asked.has(i));
      if (!available.length) {
        eligible.forEach(i => asked.delete(i));
        available = eligible;
      }
      const i = available[crypto.randomInt(available.length)];
      asked.add(i);
      [question, answer] = questions[i];
      questionLabel = `${themeLabel} · ${QUESTION_DIFFICULTIES[difficulty]}`;
    }
    room.question = question;
    room.answer = answer;
    room.questionLabel = questionLabel;
    room.wordTokens = wordsOf(question);
    room.wordCount = room.wordTokens.length;
    room.matchLength = matchLength;
    room.nextSettings = null;
    if (room.round === 0) {
      room.events = [];
      room.publishedEvents = 0;
      room.eventVersion++;
    }
    room.round++;
    room.phase = 'pick';
    room.revealed = {};
    room.guessOrder = [];
    room.guessIndex = 0;
    room.result = null;
    if (!canPlay(currentPicker(room))) room.turnIndex = nextConnectedIndex(room, room.turnIndex);
    addLog(room, `Rodada ${room.round} iniciada. Pergunta escondida!`);
    return null;
  }
  if (action === 'nextRound' || action === 'rematch' || action === 'restart') {
    const restart = action === 'restart';
    if (room.hostId !== p.id) return 'Somente o anfitrião pode preparar ou reiniciar a partida.';
    if (restart ? room.round === 0 : room.phase !== 'ended') return 'Esta ação não está disponível agora.';
    const rematch = action === 'rematch';
    const matchEnded = Boolean(room.result?.standings);
    if (!restart && rematch !== matchEnded) return matchEnded ? 'A partida acabou. Inicie uma revanche para jogar de novo.' : 'Termine a partida antes de começar uma revanche.';
    if (rematch || restart) {
      room.round = 0;
      room.players.forEach(player => { player.score = 0; });
      room.events = [];
      room.publishedEvents = 0;
      room.eventVersion++;
    }
    room.paused = false;
    room.pausedTime = null;
    room.phase = 'lobby';
    room.turnIndex = nextConnectedIndex(room, room.turnIndex);
    room.wordCount = 0; room.wordTokens = []; room.answer = ''; room.question = '';
    room.questionLabel = null;
    room.revealed = {}; room.result = null; room.guessOrder = []; room.guessIndex = 0;
    addLog(room, restart ? 'Partida reiniciada pelo anfitrião.' : rematch ? 'Preparando a revanche.' : 'Preparando uma nova rodada.');
    return null;
  }
  if (p.spectator) return 'Quem só organiza acompanha a rodada sem jogar.';
  if (action === 'reveal' && room.phase === 'pick' && currentPicker(room)?.id === p.id) {
    const i = Number(payload.index);
    if (!Number.isInteger(i) || i < 0 || i >= room.wordCount || Object.hasOwn(room.revealed, String(i))) return 'Esta palavra não está disponível.';
    room.revealed[i] = room.wordTokens[i];
    room.clueIndex = i;
    room.phase = 'guess';
    room.guessOrder = room.players.slice(room.turnIndex).concat(room.players.slice(0, room.turnIndex)).filter(canPlay).map(x => x.id);
    room.guessIndex = 0;
    addLog(room, `${p.name} pediu a palavra ${i + 1}: ${room.wordTokens[i]}`);
    return null;
  }
  if (action === 'skipPick' && room.phase === 'pick' && currentPicker(room)?.id === p.id && room.players.filter(canPlay).length > 1) {
    room.turnIndex = nextConnectedIndex(room, room.turnIndex);
    addLog(room, `${p.name} passou a vez de pedir dica.`);
    return null;
  }
  if ((action === 'guess' || action === 'skipGuess') && room.phase === 'guess' && room.guessOrder[room.guessIndex] === p.id) {
    if (action === 'skipGuess') {
      addLog(room, `${p.name} passou o palpite.`);
      advanceGuess(room);
      return null;
    }
    const guess = shorten(payload.guess, 120);
    if (!normalize(guess)) return 'Informe um palpite válido.';
    const correct = room.answer.split('|').some(x => normalize(x) === normalize(guess));
    if (correct) { p.score++; endRound(room, p.id); }
    else { addLog(room, `${p.name} tentou “${guess}” e não acertou.`); advanceGuess(room); }
    return null;
  }
  return 'Ainda não é a sua vez ou a ação não está disponível.';
}

io.on('connection', socket => {
  socket.on('createRoom', (data, ack) => {
    const name = shorten(data?.name, 24);
    if (!NAME_PATTERN.test(name)) return fail(ack, 'Informe seu nome.');
    if (rooms.size >= MAX_ROOMS) return fail(ack, 'Muitas salas ativas no momento.');
    const code = createCode();
    const p = { id: crypto.randomUUID(), name, score: 0, token: genToken(), connected: false, socketId: null, spectator: data?.spectator === true };
    const room = { code, hostId: p.id, players: [p], phase: 'lobby', paused: false, round: 0, matchLength: 5, nextSettings: null, turnIndex: 0, guessOrder: [], guessIndex: 0,
      wordCount: 0, wordTokens: [], question: '', answer: '', questionLabel: null, revealed: {}, result: null,
      events: ['Sala criada. Compartilhe o link com seus colegas.'], eventVersion: 0, publishedEvents: 0, asked: new Map(), kickedTokens: new Set(), kickedNames: new Set(), lastActivity: Date.now(), hostTimer: null };
    rooms.set(code, room);
    bindPlayer(socket, room, p);
    ok(ack, { code, playerId: p.id, token: p.token, name: p.name, hostId: room.hostId, state: publicState(room) });
    publish(room);
  });
  socket.on('joinRoom', (data, ack) => {
    const code = shorten(data?.code, 14).toUpperCase().replace(/[^A-Z0-9]/g, '');
    const name = shorten(data?.name, 24);
    const token = shorten(data?.token, 128);
    const room = rooms.get(code);
    if (!room) return fail(ack, 'Sala não encontrada. Confira o código. Se o servidor reiniciou, é necessário criar outra sala.');
    if (token && room.kickedTokens.has(token)) return fail(ack, 'Você foi removido desta sala pelo anfitrião.');
    let p = token && room.players.find(x => x.token === token);
    if (data?.resume === true && !p) return fail(ack, 'Sua sessão nesta sala expirou. Entre novamente com seu nome.');
    if (!p) {
      if (!NAME_PATTERN.test(name)) return fail(ack, 'Informe seu nome.');
      if (room.kickedNames.has(normalize(name))) return fail(ack, 'Você foi removido desta sala pelo anfitrião.');
      if (room.players.length >= MAX_PLAYERS) return fail(ack, 'A sala está cheia (máximo de 12 participantes).');
      if (room.players.some(x => normalize(x.name) === normalize(name))) return fail(ack, 'Esse nome já está em uso. Escolha outro.');
      p = { id: crypto.randomUUID(), name, token: genToken(), score: 0, connected: false, socketId: null };
      room.players.push(p);
      addLog(room, `${p.name} entrou na sala.`);
    } else addLog(room, `${p.name} voltou para a sala.`);
    bindPlayer(socket, room, p);
    ok(ack, { code: room.code, playerId: p.id, token: p.token, name: p.name, hostId: room.hostId, state: publicState(room) });
    publish(room);
  });
  socket.on('action', (data, ack) => {
    const session = getSession(socket);
    if (!session) return fail(ack, 'A sessão expirou. Recarregue a página e entre novamente.');
    if (expireTurn(session.room)) return fail(ack, 'O tempo terminou. A vez passou para o próximo jogador.');
    const message = handleAction(session.room, session.p, data);
    if (message) return fail(ack, message);
    if (['start', 'reveal', 'skipPick', 'guess', 'skipGuess', 'restart', 'nextRound', 'rematch'].includes(data?.action)) {
      session.room.pausedTime = null;
      syncTimer(session.room, true);
    }
    ok(ack, {});
    publish(session.room);
  });
  socket.on('nextSettings', (data, ack) => {
    const session = getSession(socket);
    if (!session || session.room.hostId !== session.p.id) return fail(ack, 'Somente o anfitrião pode editar a próxima rodada.');
    const { room } = session;
    if (data != null) {
      const { settings, error } = parseRoundSettings(data);
      if (error) return fail(ack, error);
      room.nextSettings = settings;
    }
    ok(ack, { settings: room.nextSettings });
  });
  socket.on('leaveRoom', (_, ack) => {
    const session = getSession(socket);
    if (!session) return fail(ack, 'Você não está em uma sala.');
    const { room, p } = session;
    removePlayer(room, p);
    if (rooms.has(room.code)) {
      addLog(room, `${p.name} saiu da sala.`);
      publish(room);
    }
    ok(ack, {});
  });
  socket.on('kickPlayer', (data, ack) => {
    const session = getSession(socket);
    if (!session) return fail(ack, 'Você não está em uma sala.');
    const { room, p } = session;
    if (room.hostId !== p.id) return fail(ack, 'Somente o anfitrião pode remover participantes.');
    const target = player(room, data?.playerId);
    if (!target) return fail(ack, 'Participante não encontrado.');
    if (target.id === p.id) return fail(ack, 'Use Sair da sala para sair.');
    removePlayer(room, target, { kicked: true });
    addLog(room, `${target.name} foi removido pelo anfitrião.`);
    publish(room);
    ok(ack, {});
  });
  socket.on('closeRoom', (_, ack) => {
    const session = getSession(socket);
    if (!session) return fail(ack, 'Você não está em uma sala.');
    const { room, p } = session;
    if (room.hostId !== p.id) return fail(ack, 'Somente o anfitrião pode encerrar a sala.');
    closeRoom(room);
    ok(ack, {});
  });
  socket.on('disconnect', () => releaseCurrentSocket(socket));
});

const cleanRooms = setInterval(() => {
  for (const [code, room] of rooms) {
    if (Date.now() - room.lastActivity > ROOM_TTL && !room.players.some(x => x.connected)) {
      clearTimeout(room.hostTimer);
      clearTimeout(room.turnTimer);
      rooms.delete(code);
    }
  }
}, 60000);
cleanRooms.unref?.();

const port = Number(process.env.PORT || 3000);
if (require.main === module) {
  httpServer.listen(port, '0.0.0.0', () => console.log(`Jogo em http://localhost:${port}`));
}
module.exports = { app, httpServer, io, rooms, handleAction, publicState };
