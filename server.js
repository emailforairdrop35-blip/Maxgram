const http = require('http');
const fs = require('fs');
const path = require('path');
const WebSocket = require('ws');
const url = require('url');

const DATA_FILE = path.join(__dirname, 'db.json');

function initDb() {
  const defaultDb = { users: [], sessions: [], messages: [], channels: [], posts: [] };
  if (!fs.existsSync(DATA_FILE)) {
    fs.writeFileSync(DATA_FILE, JSON.stringify(defaultDb, null, 2), 'utf-8');
    return defaultDb;
  }
  try {
    const raw = fs.readFileSync(DATA_FILE, 'utf-8');
    const parsed = JSON.parse(raw);
    if (!parsed.users) parsed.users = [];
    if (!parsed.sessions) parsed.sessions = [];
    if (!parsed.messages) parsed.messages = [];
    if (!parsed.channels) parsed.channels = [];
    if (!parsed.posts) parsed.posts = [];
    return parsed;
  } catch (e) {
    fs.writeFileSync(DATA_FILE, JSON.stringify(defaultDb, null, 2), 'utf-8');
    return defaultDb;
  }
}

function loadDb() { 
  const db = initDb(); 
  db.channels.forEach(c => {
    if (!c.subscribers) c.subscribers = [c.ownerId];
  });
  return db;
}
function saveDb(db) { fs.writeFileSync(DATA_FILE, JSON.stringify(db, null, 2), 'utf-8'); }

function generateSessionToken() {
  return 's_' + Math.random().toString(36).substring(2) + Date.now().toString(36);
}

function sendJson(res, status, obj) {
  const data = JSON.stringify(obj);
  // Add CORS headers to API responses if needed
  res.writeHead(status, { 
    'Content-Type': 'application/json', 
    'Content-Length': Buffer.byteLength(data),
    'Access-Control-Allow-Origin': '*'
  });
  res.end(data);
}

function parseBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      try { resolve(JSON.parse(body || '{}')); } catch (e) { reject(e); }
    });
  });
}

const server = http.createServer(async (req, res) => {
  const parsedUrl = url.parse(req.url, true);

  // Handle preflight requests for API
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'OPTIONS, POST, GET',
      'Access-Control-Allow-Headers': 'Content-Type'
    });
    res.end();
    return;
  }

  if (req.method === 'POST' && parsedUrl.pathname === '/api/register') {
    const { nick, password } = await parseBody(req);
    if (!nick || !password) return sendJson(res, 400, { error: 'nick and password required' });
    const db = loadDb();
    if (db.users.find(u => u.nick === nick)) return sendJson(res, 400, { error: 'nick already exists' });

    const userId = nick.toLowerCase().replace(/[^a-z0-9]+/g, '-') + '-' + Math.floor(Math.random() * 90 + 10);
    const user = { id: db.users.length + 1, nick, password, userId, displayName: nick, avatar: '' };
    db.users.push(user);

    const token = generateSessionToken();
    db.sessions.push({ token, userId: user.id });
    saveDb(db);
    return sendJson(res, 200, { token, user: { nick, userId, displayName: user.displayName, avatar: user.avatar } });
  }

  if (req.method === 'POST' && parsedUrl.pathname === '/api/login') {
    const { nick, password } = await parseBody(req);
    const db = loadDb();
    const user = db.users.find(u => u.nick === nick);
    if (!user || user.password !== password) return sendJson(res, 400, { error: 'invalid credentials' });
    const token = generateSessionToken();
    db.sessions.push({ token, userId: user.id });
    saveDb(db);
    return sendJson(res, 200, { token, user: { nick: user.nick, userId: user.userId, displayName: user.displayName, avatar: user.avatar } });
  }

  if (req.method === 'POST' && parsedUrl.pathname === '/api/profile') {
    const { token, displayName, avatar, desiredId } = await parseBody(req);
    const db = loadDb();
    const session = db.sessions.find(s => s.token === token);
    if (!session) return sendJson(res, 401, { error: 'invalid session' });
    const user = db.users.find(u => u.id === session.userId);
    if (typeof displayName === 'string') user.displayName = displayName;
    if (typeof avatar === 'string') user.avatar = avatar;

    if (desiredId && desiredId !== user.userId) {
      if (db.users.find(u => u.userId === desiredId)) return sendJson(res, 400, { error: 'userId taken' });

      const oldId = user.userId;

      db.messages.forEach(m => {
        if(m.fromId === oldId) m.fromId = desiredId;
        if(m.toId === oldId) m.toId = desiredId;
        if(m.reactions && m.reactions[oldId]) { m.reactions[desiredId] = m.reactions[oldId]; delete m.reactions[oldId]; }
      });
      db.posts.forEach(p => {
        if(p.fromId === oldId) p.fromId = desiredId;
        if(p.reactions && p.reactions[oldId]) { p.reactions[desiredId] = p.reactions[oldId]; delete p.reactions[oldId]; }
      });
      db.channels.forEach(c => {
        if(c.ownerId === oldId) c.ownerId = desiredId;
        if(c.admins) { const idx = c.admins.indexOf(oldId); if(idx !== -1) c.admins[idx] = desiredId; }
        if(c.subscribers) { const idx = c.subscribers.indexOf(oldId); if(idx !== -1) c.subscribers[idx] = desiredId; }
      });

      user.userId = desiredId;
    }

    saveDb(db);
    return sendJson(res, 200, { ok: true, user: { nick: user.nick, userId: user.userId, displayName: user.displayName, avatar: user.avatar } });
  }

  if (req.method === 'GET' && parsedUrl.pathname === '/api/sync') {
    const token = parsedUrl.query.token;
    const db = loadDb();
    const session = db.sessions.find(s => s.token === token);
    if (!session) return sendJson(res, 401, { error: 'invalid session' });
    const user = db.users.find(u => u.id === session.userId);
    if (!user) return sendJson(res, 404, { error: 'user not found' });

    const safeUsers = db.users.map(u => ({ userId: u.userId, nick: u.nick, displayName: u.displayName, avatar: u.avatar }));
    const myMessages = db.messages.filter(m => m.fromId === user.userId || m.toId === user.userId || !m.toId);

    return sendJson(res, 200, {
       me: { nick: user.nick, userId: user.userId, displayName: user.displayName, avatar: user.avatar },
       users: safeUsers,
       messages: myMessages,
       channels: db.channels || [],
       posts: db.posts || []
    });
  }

  const publicPaths = ['/', '/index.html', '/app.js', '/style.css'];
  if (req.method === 'GET' && publicPaths.includes(parsedUrl.pathname)) {
    let filePath = '.' + (parsedUrl.pathname === '/' ? '/index.html' : parsedUrl.pathname);
    const extname = path.extname(filePath);
    let contentType = 'text/html';
    if (extname === '.js') contentType = 'text/javascript';
    if (extname === '.css') contentType = 'text/css';

    fs.readFile(filePath, (error, content) => {
      if (error) { res.writeHead(404); res.end(); }
      else { 
        res.writeHead(200, { 'Content-Type': contentType }); 
        res.end(content, 'utf-8'); 
      }
    });
    return;
  }

  res.writeHead(404); res.end('Not found');
});

const wss = new WebSocket.Server({ server, maxPayload: 50 * 1024 * 1024 });
const wsClients = new Map();

wss.on('connection', (ws) => {
  let userId = null;

  ws.on('message', (message) => {
    try {
      const data = JSON.parse(message.toString());
      const db = loadDb();

      if (data.type === 'register') {
        userId = data.userId;
        wsClients.set(userId, ws);
        return;
      }

      if (data.type === 'message') {
        const fromUser = db.users.find(u => u.userId === data.payload.fromId);
        const newMsg = {
          id: 'msg_' + Date.now() + Math.floor(Math.random()*1000),
          fromId: data.payload.fromId,
          toId: data.toId || null,
          text: (data.payload.text || '').substring(0, 1000),
          attachments: (data.payload.attachments || []).slice(0, 10),
          createdAt: Date.now(),
          reactions: {},
          isEdited: false,
          isDeleted: false
        };
        db.messages.push(newMsg);
        saveDb(db);

        const broadcastData = JSON.stringify({ type: 'message', message: newMsg, user: { nick: fromUser?.nick, displayName: fromUser?.displayName, avatar: fromUser?.avatar } });
        if (data.toId) {
          const target = wsClients.get(data.toId);
          if (target) target.send(broadcastData);
          ws.send(broadcastData);
        } else {
          wss.clients.forEach(c => c.send(broadcastData));
        }
      }

      if (data.type === 'create_channel') {
        const newChan = { id: 'ch_' + Date.now(), ownerId: userId, admins: [], subscribers: [userId], name: data.name, avatar: data.avatar, createdAt: Date.now() };
        db.channels.push(newChan);
        saveDb(db);
        wss.clients.forEach(c => c.send(JSON.stringify({ type: 'channel_updated', channel: newChan })));
      }

      if (data.type === 'join_channel') {
        const chan = db.channels.find(c => c.id === data.channelId);
        if (chan && !chan.subscribers.includes(userId)) {
          chan.subscribers.push(userId);
          saveDb(db);
          wss.clients.forEach(c => c.send(JSON.stringify({ type: 'channel_updated', channel: chan })));
        }
      }

      if (data.type === 'leave_channel') {
        const chan = db.channels.find(c => c.id === data.channelId);
        if (chan && chan.ownerId !== userId) {
          chan.subscribers = chan.subscribers.filter(id => id !== userId);
          saveDb(db);
          wss.clients.forEach(c => c.send(JSON.stringify({ type: 'channel_updated', channel: chan })));
        }
      }

      if (data.type === 'add_admin') {
        const chan = db.channels.find(c => c.id === data.channelId);
        if (chan && chan.ownerId === userId) {
          if (!chan.admins) chan.admins = [];
          const newAdmin = (data.adminId || '').trim();
          if (newAdmin && !chan.admins.includes(newAdmin)) {
            chan.admins.push(newAdmin);
            saveDb(db);
            wss.clients.forEach(c => c.send(JSON.stringify({ type: 'channel_updated', channel: chan })));
          }
        }
      }

      if (data.type === 'remove_admin') {
        const chan = db.channels.find(c => c.id === data.channelId);
        if (chan && chan.ownerId === userId) {
          if (chan.admins) {
            chan.admins = chan.admins.filter(a => a !== data.adminId);
            saveDb(db);
            wss.clients.forEach(c => c.send(JSON.stringify({ type: 'channel_updated', channel: chan })));
          }
        }
      }

      if (data.type === 'channel_post') {
        const chan = db.channels.find(c => c.id === data.channelId);
        if (chan && (chan.ownerId === userId || (chan.admins && chan.admins.includes(userId)))) {
          const newPost = {
            id: 'post_' + Date.now(),
            channelId: data.channelId,
            fromId: userId,
            text: (data.payload.text || '').substring(0, 1000),
            attachments: (data.payload.attachments || []).slice(0, 10),
            createdAt: Date.now(),
            reactions: {},
            isEdited: false,
            isDeleted: false
          };
          db.posts.push(newPost);
          saveDb(db);
          wss.clients.forEach(c => c.send(JSON.stringify({ type: 'channel_post', post: newPost })));
        }
      }

      if (data.type === 'reaction') {
        const targetList = data.targetType === 'post' ? db.posts : db.messages;
        const item = targetList.find(m => m.id === data.targetId);
        if (item && !item.isDeleted) {
          if (!item.reactions) item.reactions = {};
          if (item.reactions[userId] === data.emoji) delete item.reactions[userId];
          else item.reactions[userId] = data.emoji;
          saveDb(db);
          wss.clients.forEach(c => c.send(JSON.stringify({
            type: 'reaction_update', targetType: data.targetType, targetId: data.targetId, reactions: item.reactions
          })));
        }
      }

      if (data.type === 'edit_message') {
        const list = data.targetType === 'post' ? db.posts : db.messages;
        const msg = list.find(m => m.id === data.targetId);
        if (msg && msg.fromId === userId && !msg.isDeleted && Date.now() - msg.createdAt <= 20 * 60 * 1000) {
          msg.text = (data.newText || '').substring(0, 1000);
          msg.isEdited = true;
          saveDb(db);
          wss.clients.forEach(c => c.send(JSON.stringify({ type: 'message_updated', targetType: data.targetType, msg })));
        }
      }

      if (data.type === 'delete_message') {
        const list = data.targetType === 'post' ? db.posts : db.messages;
        const msg = list.find(m => m.id === data.targetId);
        if (msg && msg.fromId === userId) {
          msg.isDeleted = true;
          msg.text = '';
          msg.attachments = [];
          msg.content = '';
          saveDb(db);
          wss.clients.forEach(c => c.send(JSON.stringify({ type: 'message_updated', targetType: data.targetType, msg })));
        }
      }

    } catch (e) { console.error('WS message error', e); }
  });

  ws.on('close', () => { if (userId && wsClients.get(userId) === ws) wsClients.delete(userId); });
});

// Use environment variable PORT if available (required for hosting platforms)
const PORT = process.env.PORT || 8080;
server.listen(PORT, '0.0.0.0', () => console.log(`Server running on port ${PORT}`));
