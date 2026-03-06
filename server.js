const http = require('http');
const fs = require('fs');
const path = require('path');
const url = require('url');
const { WebSocketServer } = require('ws');

const DATA_FILE = path.join(__dirname, 'db.json');

// --- IN-MEMORY DB ---
let db = { users: [], messages: [], channels: [], posts: [], groups: [], sessions: [] };
let saveTimeout = null;

function loadDb() {
  if (fs.existsSync(DATA_FILE)) {
    try {
      const data = fs.readFileSync(DATA_FILE, 'utf-8');
      const parsed = JSON.parse(data);
      if (parsed) {
        db = { ...db, ...parsed };
      }
    } catch(e) {
      console.error('Error reading db.json', e);
    }
  }
  // Migrations
  db.channels.forEach(c => {
    if (!c.subscribers) c.subscribers = [c.ownerId];
    if (c.description === undefined) c.description = '';
  });
  db.groups.forEach(g => {
    if (!g.members) g.members = [g.ownerId];
    if (!g.admins) g.admins = [g.ownerId];
    if (g.description === undefined) g.description = '';
  });
}
loadDb();

function saveDb() {
  if (saveTimeout) return;
  saveTimeout = setTimeout(() => {
    try {
      const dataStr = JSON.stringify(db);
      fs.writeFile(DATA_FILE, dataStr, 'utf-8', (err) => {
        if (err) console.error('Failed to save DB:', err);
      });
    } catch(e) {
      console.error('DB Stringify error:', e);
    }
    saveTimeout = null;
  }, 1000);
}

function generateSessionToken() {
  return 's_' + Math.random().toString(36).substring(2) + Date.now().toString(36);
}

function sendJson(res, status, obj) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
  res.end(JSON.stringify(obj));
}

function parseBody(req) {
  return new Promise(resolve => {
    let body = '';
    req.on('data', chunk => body += chunk.toString());
    req.on('end', () => {
      try { resolve(JSON.parse(body || '{}')); } catch (e) { resolve({}); }
    });
  });
}

function isGroupMember(groupId, userId) {
  const g = db.groups.find(x => x.id === groupId);
  return g && g.members && g.members.includes(userId);
}

const server = http.createServer(async (req, res) => {
  const parsedUrl = url.parse(req.url, true);

  if (req.method === 'OPTIONS') {
    res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET,POST,OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' });
    return res.end();
  }

  if (req.method === 'POST' && parsedUrl.pathname === '/api/register') {
    const { nick, password } = await parseBody(req);
    if (!nick || !password) return sendJson(res, 400, { error: 'nick and password required' });
    if (db.users.find(u => u.nick === nick)) return sendJson(res, 400, { error: 'nick already exists' });

    const userId = nick.toLowerCase().replace(/[^a-z0-9]+/g, '-') + '-' + Math.floor(Math.random() * 90 + 10);
    const user = { id: db.users.length + 1, nick, password, userId, displayName: nick, avatar: '', lastSeen: Date.now() };
    db.users.push(user);

    const token = generateSessionToken();
    db.sessions.push({ token, userId: user.id });
    saveDb();
    return sendJson(res, 200, { token, user: { nick, userId, displayName: user.displayName, avatar: user.avatar, lastSeen: user.lastSeen } });
  }

  if (req.method === 'POST' && parsedUrl.pathname === '/api/login') {
    const { nick, password } = await parseBody(req);
    const user = db.users.find(u => u.nick === nick && u.password === password);
    if (!user) return sendJson(res, 401, { error: 'invalid credentials' });

    user.lastSeen = Date.now();
    const token = generateSessionToken();
    db.sessions.push({ token, userId: user.id });
    saveDb();
    return sendJson(res, 200, { token, user: { nick, userId: user.userId, displayName: user.displayName, avatar: user.avatar, lastSeen: user.lastSeen } });
  }

  if (req.method === 'GET' && parsedUrl.pathname === '/api/sync') {
    const token = parsedUrl.query.token;
    const session = db.sessions.find(s => s.token === token);
    if (!session) return sendJson(res, 401, { error: 'invalid session' });
    const user = db.users.find(u => u.id === session.userId);
    if (!user) return sendJson(res, 404, { error: 'user not found' });

    user.lastSeen = Date.now();

    const safeUsers = db.users.map(u => ({ userId: u.userId, nick: u.nick, displayName: u.displayName, avatar: u.avatar, about: u.about || '', lastSeen: u.lastSeen || 0, online: wsClients.has(u.userId) }));
    const myMessages = db.messages.filter(m => m.fromId === user.userId || m.toId === user.userId || !m.toId || (m.groupId && isGroupMember(m.groupId, user.userId)));
    const myGroups = db.groups.filter(g => g.members && g.members.includes(user.userId));

    return sendJson(res, 200, {
      me: { nick: user.nick, userId: user.userId, displayName: user.displayName, avatar: user.avatar, about: user.about || '' },
      users: safeUsers,
      channels: db.channels,
      groups: myGroups,
      posts: db.posts,
      messages: myMessages
    });
  }

  if (req.method === 'POST' && parsedUrl.pathname === '/api/profile') {
    const { token, displayName, desiredId, avatar, about } = await parseBody(req);
    const session = db.sessions.find(s => s.token === token);
    if (!session) return sendJson(res, 401, { error: 'invalid session' });
    const user = db.users.find(u => u.id === session.userId);
    if (!user) return sendJson(res, 404, { error: 'user not found' });

    if (desiredId && desiredId !== user.userId) {
      if (!/^[a-z0-9_.-]+$/.test(desiredId)) return sendJson(res, 400, { error: 'ID can only contain lowercase letters, numbers, dash, underscore, dot' });
      if (db.users.find(u => u.userId === desiredId)) return sendJson(res, 400, { error: 'This ID is already taken' });

      const oldId = user.userId;
      user.userId = desiredId;

      db.messages.forEach(m => {
        if (m.fromId === oldId) m.fromId = desiredId;
        if (m.toId === oldId) m.toId = desiredId;
        if (m.forwardFromId === oldId) m.forwardFromId = desiredId;
        if (m.readBy) {
          const idx = m.readBy.indexOf(oldId);
          if (idx !== -1) m.readBy[idx] = desiredId;
        }
        for (let k in (m.reactions||{})) { if (k === oldId) { m.reactions[desiredId] = m.reactions[k]; delete m.reactions[k]; } }
      });
      db.posts.forEach(p => {
        if (p.authorId === oldId) p.authorId = desiredId;
        if (p.readBy) {
          const idx = p.readBy.indexOf(oldId);
          if (idx !== -1) p.readBy[idx] = desiredId;
        }
        for (let k in (p.reactions||{})) { if (k === oldId) { p.reactions[desiredId] = p.reactions[k]; delete p.reactions[k]; } }
      });
      db.channels.forEach(c => {
        if (c.ownerId === oldId) c.ownerId = desiredId;
        if (c.subscribers) { const idx = c.subscribers.indexOf(oldId); if (idx !== -1) c.subscribers[idx] = desiredId; }
        if (c.admins) { const idx = c.admins.indexOf(oldId); if (idx !== -1) c.admins[idx] = desiredId; }
      });
      db.groups.forEach(g => {
        if (g.ownerId === oldId) g.ownerId = desiredId;
        if (g.members) { const idx = g.members.indexOf(oldId); if (idx !== -1) g.members[idx] = desiredId; }
        if (g.admins) { const idx = g.admins.indexOf(oldId); if (idx !== -1) g.admins[idx] = desiredId; }
      });
    }

    if (displayName) user.displayName = displayName.substring(0, 50);
    if (avatar !== undefined) user.avatar = avatar;
    if (about !== undefined) user.about = about.substring(0, 150);

    saveDb();

    broadcastAll({
      type: 'user_updated',
      user: { userId: user.userId, nick: user.nick, displayName: user.displayName, avatar: user.avatar, about: user.about || '', lastSeen: user.lastSeen || 0, online: true }
    });

    return sendJson(res, 200, { success: true });
  }

  let filePath = path.join(__dirname, parsedUrl.pathname === '/' ? 'index.html' : parsedUrl.pathname);
  const ext = path.extname(filePath);
  const mimeTypes = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml' };

  if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
    res.writeHead(200, { 'Content-Type': mimeTypes[ext] || 'application/octet-stream' });
    fs.createReadStream(filePath).pipe(res);
  } else {
    res.writeHead(404);
    res.end('Not found');
  }
});

const wss = new WebSocketServer({ server });
const wsClients = new Map();

function broadcastAll(obj) {
  const msg = JSON.stringify(obj);
  wss.clients.forEach(c => {
    if (c.readyState === 1) c.send(msg);
  });
}

function sendToUser(userId, obj) {
  const clients = wsClients.get(userId);
  if (clients) {
    const msg = JSON.stringify(obj);
    clients.forEach(c => {
      if (c.readyState === 1) c.send(msg);
    });
  }
}

wss.on('connection', ws => {
  let userId = null;
  ws.isAlive = true;

  ws.on('pong', () => { ws.isAlive = true; });

  ws.on('message', message => {
    let data;
    try { data = JSON.parse(message); } catch(e) { return; }

    if (data.type === 'ping') {
      if (userId) {
        const u = db.users.find(x => x.userId === userId);
        if (u) { u.lastSeen = Date.now(); }
      }
      try { ws.send(JSON.stringify({ type: 'pong' })); } catch(e) {}
      return;
    }

    if (data.type === 'register') {
      userId = data.userId;
      if (!wsClients.has(userId)) wsClients.set(userId, new Set());

      const isNewLogin = wsClients.get(userId).size === 0;
      wsClients.get(userId).add(ws);

      const u = db.users.find(x => x.userId === userId);
      if (u) { u.lastSeen = Date.now(); }

      if (isNewLogin) {
        broadcastAll({ type: 'user_status', userId, online: true, lastSeen: Date.now() });
      }
      return;
    }

    if (!userId) return;

    const fromUser = db.users.find(u => u.userId === userId);

    if (data.type === 'message') {
      const hasText = (data.payload?.text || '').trim().length > 0;
      const hasAtt = Array.isArray(data.payload?.attachments) && data.payload.attachments.length > 0;
      const hasFwdText = (data.payload?.forwardedText || '').trim().length > 0;
      const hasFwdAtt = Array.isArray(data.payload?.forwardedAttachments) && data.payload.forwardedAttachments.length > 0;
      if (!hasText && !hasAtt && !hasFwdText && !hasFwdAtt) return;

      const newMsg = {
        id: 'msg_' + Date.now() + Math.floor(Math.random() * 1000),
        clientMsgId: data.clientMsgId || null,
        fromId: userId,
        toId: data.toId || null,
        groupId: data.groupId || null,
        text: (data.payload.text || '').substring(0, 1000),
        attachments: (data.payload.attachments || []).slice(0, 10),
        createdAt: Date.now(),
        reactions: {},
        isEdited: false,
        isDeleted: false,
        readBy: [],
        forwardFromId: data.payload.forwardFromId || null,
        forwardedText: data.payload.forwardedText || '',
        forwardedAttachments: data.payload.forwardedAttachments || [],
        replyTo: data.replyTo || null
      };

      db.messages.push(newMsg);
      if (fromUser) { fromUser.lastSeen = Date.now(); }
      saveDb();

      const broadcastData = {
        type: 'message', 
        message: newMsg, 
        tempId: data.tempId || null,
        user: fromUser ? { nick: fromUser.nick, displayName: fromUser.displayName, avatar: fromUser.avatar, lastSeen: fromUser.lastSeen } : null
      };

      if (data.groupId) {
        const g = db.groups.find(gr => gr.id === data.groupId);
        if (g && g.members) {
          g.members.forEach(mid => sendToUser(mid, broadcastData));
        }
      } else if (data.toId) {
        sendToUser(data.toId, broadcastData);
        sendToUser(userId, broadcastData); 
      } else {
        broadcastAll(broadcastData);
      }
      return;
    }

    if (data.type === 'typing') {
      const payload = { type: 'typing', fromId: userId, toId: data.toId || null, groupId: data.groupId || null, isTyping: data.isTyping };
      if (data.groupId) {
        const g = db.groups.find(gr => gr.id === data.groupId);
        if (g && g.members) {
          g.members.forEach(mid => { if (mid !== userId) sendToUser(mid, payload); });
        }
      } else if (data.toId) {
        sendToUser(data.toId, payload);
      } else {
        const msgStr = JSON.stringify(payload);
        wss.clients.forEach(c => { if (c !== ws && c.readyState === 1) c.send(msgStr); });
      }
      return;
    }

    if (data.type === 'channel_post') {
      const c = db.channels.find(x => x.id === data.channelId);
      if (!c || (c.ownerId !== userId && !(c.admins||[]).includes(userId))) return;

      const newPost = {
        id: 'post_' + Date.now() + Math.floor(Math.random() * 1000),
        clientMsgId: data.clientMsgId || null,
        channelId: data.channelId,
        authorId: userId,
        text: (data.payload?.text || '').substring(0, 1000),
        attachments: (data.payload?.attachments || []).slice(0, 10),
        createdAt: Date.now(),
        reactions: {},
        isEdited: false,
        isDeleted: false,
        readBy: [],
        forwardFromId: data.payload?.forwardFromId || null,
        forwardedText: data.payload?.forwardedText || '',
        forwardedAttachments: data.payload?.forwardedAttachments || [],
        replyTo: data.replyTo || null
      };
      db.posts.push(newPost);
      saveDb();

      const payload = { type: 'channel_post', post: newPost, tempId: data.tempId || null };
      if (c.subscribers) {
        c.subscribers.forEach(subId => sendToUser(subId, payload));
      }
      return;
    }

    // --- OTHER EVENT HANDLERS ---
    if (data.type === 'mark_read') {
      const { entityType, entityId } = data;
      let updatedIds = [];
      if (entityType === 'user') {
        db.messages.forEach(m => {
          if (!m.groupId && m.fromId === entityId && m.toId === userId) {
            if (!m.readBy) m.readBy = [];
            if (!m.readBy.includes(userId)) { m.readBy.push(userId); updatedIds.push(m.id); }
          }
        });
        if (updatedIds.length > 0) {
          saveDb();
          sendToUser(entityId, { type: 'messages_read', entityType: 'user', entityId: userId, messageIds: updatedIds, readByUserId: userId });
          sendToUser(userId, { type: 'messages_read', entityType: 'user', entityId, messageIds: updatedIds, readByUserId: userId });
        }
      } else if (entityType === 'group') {
        db.messages.forEach(m => {
          if (m.groupId === entityId && m.fromId !== userId) {
            if (!m.readBy) m.readBy = [];
            if (!m.readBy.includes(userId)) { m.readBy.push(userId); updatedIds.push(m.id); }
          }
        });
        if (updatedIds.length > 0) {
          saveDb();
          const g = db.groups.find(x => x.id === entityId);
          if (g && g.members) {
            const payload = { type: 'messages_read', entityType: 'group', entityId, messageIds: updatedIds, readByUserId: userId };
            g.members.forEach(mid => sendToUser(mid, payload));
          }
        }
      } else if (entityType === 'channel') {
        db.posts.forEach(p => {
          if (p.channelId === entityId) {
            if (!p.readBy) p.readBy = [];
            if (!p.readBy.includes(userId)) { p.readBy.push(userId); updatedIds.push(p.id); }
          }
        });
        if (updatedIds.length > 0) {
          saveDb();
          const c = db.channels.find(x => x.id === entityId);
          if (c && c.subscribers) {
            const payload = { type: 'messages_read', entityType: 'channel', entityId, messageIds: updatedIds, readByUserId: userId };
            c.subscribers.forEach(subId => sendToUser(subId, payload));
          }
        }
      }
      return;
    }

    if (data.type === 'edit_message') {
      const list = data.targetType === 'post' ? db.posts : db.messages;
      const m = list.find(x => x.id === data.targetId);
      if (!m || m.isDeleted) return;
      if (data.targetType === 'post') {
         if (m.authorId !== userId) return;
      } else {
         if (m.fromId !== userId) return;
      }
      m.text = (data.newText || '').substring(0, 1000);
      m.isEdited = true;
      saveDb();

      const payload = { type: 'message_updated', targetType: data.targetType, msg: m };
      if (data.targetType === 'post') {
        const c = db.channels.find(x => x.id === m.channelId);
        if (c && c.subscribers) c.subscribers.forEach(subId => sendToUser(subId, payload));
      } else {
        if (m.groupId) {
          const g = db.groups.find(x => x.id === m.groupId);
          if (g && g.members) g.members.forEach(mid => sendToUser(mid, payload));
        } else if (m.toId) {
          sendToUser(m.toId, payload);
          sendToUser(m.fromId, payload);
        } else {
          broadcastAll(payload);
        }
      }
      return;
    }

    if (data.type === 'delete_message') {
      const list = data.targetType === 'post' ? db.posts : db.messages;
      const m = list.find(x => x.id === data.targetId);
      if (!m || m.isDeleted) return;
      if (data.targetType === 'post') {
         if (m.authorId !== userId) return;
      } else {
         if (m.fromId !== userId) return;
      }
      m.isDeleted = true;
      m.text = '';
      m.attachments = [];
      m.forwardedText = '';
      m.forwardedAttachments = [];
      saveDb();

      const payload = { type: 'message_updated', targetType: data.targetType, msg: m };
      if (data.targetType === 'post') {
        const c = db.channels.find(x => x.id === m.channelId);
        if (c && c.subscribers) c.subscribers.forEach(subId => sendToUser(subId, payload));
      } else {
        if (m.groupId) {
          const g = db.groups.find(x => x.id === m.groupId);
          if (g && g.members) g.members.forEach(mid => sendToUser(mid, payload));
        } else if (m.toId) {
          sendToUser(m.toId, payload);
          sendToUser(m.fromId, payload);
        } else {
          broadcastAll(payload);
        }
      }
      return;
    }

    if (data.type === 'reaction') {
      const list = data.targetType === 'post' ? db.posts : db.messages;
      const item = list.find(x => x.id === data.targetId);
      if (!item) return;
      if (!item.reactions) item.reactions = {};

      if (data.emoji) item.reactions[userId] = data.emoji;
      else delete item.reactions[userId];

      saveDb();

      const payload = { type: 'reaction_update', targetType: data.targetType, targetId: item.id, reactions: item.reactions };
      if (data.targetType === 'post') {
        const c = db.channels.find(x => x.id === item.channelId);
        if (c && c.subscribers) c.subscribers.forEach(subId => sendToUser(subId, payload));
      } else {
        if (item.groupId) {
          const g = db.groups.find(x => x.id === item.groupId);
          if (g && g.members) g.members.forEach(mid => sendToUser(mid, payload));
        } else if (item.toId) {
          sendToUser(item.toId, payload);
          sendToUser(item.fromId, payload);
        } else {
          broadcastAll(payload);
        }
      }
      return;
    }

    if (data.type === 'create_group') {
      const name = (data.name || 'New group').substring(0, 60);
      const initialMembers = Array.isArray(data.members) ? data.members.filter(m => m && m !== userId) : [];
      const group = {
        id: 'grp_' + Date.now(),
        ownerId: userId,
        admins: [userId],
        members: [userId, ...new Set(initialMembers)],
        name,
        description: (data.description || '').substring(0, 200),
        avatar: data.avatar || ''
      };
      db.groups.push(group);
      saveDb();
      const payload = { type: 'group_updated', group };
      group.members.forEach(mid => sendToUser(mid, payload));
      return;
    }

    if (data.type === 'create_channel') {
      const channel = {
        id: 'chan_' + Date.now(),
        ownerId: userId,
        admins: [userId],
        subscribers: [userId],
        name: (data.name || 'New channel').substring(0, 60),
        description: (data.description || '').substring(0, 200),
        avatar: data.avatar || ''
      };
      db.channels.push(channel);
      saveDb();
      broadcastAll({ type: 'channel_updated', channel });
      return;
    }

    if (data.type === 'edit_group') {
      const g = db.groups.find(x => x.id === data.groupId);
      if (!g || (g.ownerId !== userId && !(g.admins||[]).includes(userId))) return;
      if (data.name !== undefined) g.name = data.name.substring(0,60);
      if (data.description !== undefined) g.description = data.description.substring(0,200);
      if (data.avatar !== undefined) g.avatar = data.avatar;
      if (data.members !== undefined) {
         g.members = [g.ownerId, ...new Set(data.members.filter(m => m))];
         if (!g.members.includes(userId) && (g.admins||[]).includes(userId)) g.members.push(userId);
      }
      saveDb();
      const payload = { type: 'group_updated', group: g };
      g.members.forEach(mid => sendToUser(mid, payload));
      return;
    }

    if (data.type === 'edit_channel') {
      const c = db.channels.find(x => x.id === data.channelId);
      if (!c || (c.ownerId !== userId && !(c.admins||[]).includes(userId))) return;
      if (data.name !== undefined) c.name = data.name.substring(0,60);
      if (data.description !== undefined) c.description = data.description.substring(0,200);
      if (data.avatar !== undefined) c.avatar = data.avatar;
      saveDb();
      broadcastAll({ type: 'channel_updated', channel: c });
      return;
    }

    if (data.type === 'join_channel') {
      const c = db.channels.find(x => x.id === data.channelId);
      if (c && c.subscribers && !c.subscribers.includes(userId)) {
        c.subscribers.push(userId);
        saveDb();
        broadcastAll({ type: 'channel_updated', channel: c });
      }
      return;
    }

    if (data.type === 'leave_channel') {
      const c = db.channels.find(x => x.id === data.channelId);
      if (c && c.subscribers && c.ownerId !== userId) {
        c.subscribers = c.subscribers.filter(x => x !== userId);
        if (c.admins) c.admins = c.admins.filter(x => x !== userId);
        saveDb();
        broadcastAll({ type: 'channel_updated', channel: c });
      }
      return;
    }

    if (data.type === 'delete_channel') {
      const idx = db.channels.findIndex(x => x.id === data.channelId);
      if (idx !== -1 && db.channels[idx].ownerId === userId) {
        db.channels.splice(idx, 1);
        db.posts = db.posts.filter(p => p.channelId !== data.channelId);
        saveDb();
        broadcastAll({ type: 'channel_deleted', channelId: data.channelId });
      }
      return;
    }

    if (data.type === 'delete_group') {
      const idx = db.groups.findIndex(x => x.id === data.groupId);
      if (idx !== -1 && db.groups[idx].ownerId === userId) {
        const members = db.groups[idx].members;
        db.groups.splice(idx, 1);
        db.messages = db.messages.filter(m => m.groupId !== data.groupId);
        saveDb();
        const payload = { type: 'group_deleted', groupId: data.groupId };
        members.forEach(mid => sendToUser(mid, payload));
      }
      return;
    }
  });

  ws.on('close', () => {
    if (userId && wsClients.has(userId)) {
      const clients = wsClients.get(userId);
      clients.delete(ws);
      if (clients.size === 0) {
        wsClients.delete(userId);
        const u = db.users.find(x => x.userId === userId);
        if (u) { u.lastSeen = Date.now(); } // memory only
        broadcastAll({ type: 'user_status', userId, online: false, lastSeen: Date.now() });
      }
    }
  });
});

setInterval(() => {
  wss.clients.forEach(ws => {
    if (!ws.isAlive) return ws.terminate();
    ws.isAlive = false;
    ws.ping();
  });
}, 30000);

const PORT = process.env.PORT || 8080;
server.listen(PORT, '0.0.0.0', () => console.log(`Server running on port ${PORT}`));
