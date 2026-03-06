
function localMarkReadDM(peerId) {
  let updated = false;
  state.messages.forEach(m => {
    if (!m.groupId && m.fromId === peerId && m.toId === state.me.userId) {
      if (!m.readBy) m.readBy = [];
      if (!m.readBy.includes(state.me.userId)) { m.readBy.push(state.me.userId); updated = true; }
    }
  });
  return updated;
}
function localMarkReadGroup(groupId) {
  let updated = false;
  state.messages.forEach(m => {
    if (m.groupId === groupId && m.fromId !== state.me.userId) {
      if (!m.readBy) m.readBy = [];
      if (!m.readBy.includes(state.me.userId)) { m.readBy.push(state.me.userId); updated = true; }
    }
  });
  return updated;
}
function localMarkReadChannel(channelId) {
  let updated = false;
  state.posts.forEach(p => {
    if (p.channelId === channelId) {
      if (!p.readBy) p.readBy = [];
      if (!p.readBy.includes(state.me.userId)) { p.readBy.push(state.me.userId); updated = true; }
    }
  });
  return updated;
}

let wsQueue = [];

let lastPongAt = Date.now();
let heartbeatTimer = null;
let healthTimer = null;

function startHeartbeat() {
  stopHeartbeat();
  lastPongAt = Date.now();
  heartbeatTimer = setInterval(() => {
    wsSend({ type: 'ping' });
  }, 10000);
  healthTimer = setInterval(() => {
    if (Date.now() - lastPongAt > 25000) {
      if (ws) { try { ws.close(); } catch(e) {} }
      else { connectWs(); }
    }
  }, 5000);
}

function stopHeartbeat() {
  if (heartbeatTimer) clearInterval(heartbeatTimer);
  if (healthTimer) clearInterval(healthTimer);
  heartbeatTimer = null;
  healthTimer = null;
}

function wsSend(obj) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(obj));
    return;
  }
  wsQueue.push(obj);
  if (!ws || ws.readyState === WebSocket.CLOSING || ws.readyState === WebSocket.CLOSED) {
    isReconnecting = true;
    try { connectWs(); } catch(e){}
  }
}

function smartReplaceOrPush(list, tempId, clientMsgId, newObj) {
  let found = false;
  if (tempId) {
    let idx = list.findIndex(x => x.id === tempId);
    if (idx >= 0) { list[idx] = newObj; found = true; }
  }
  if (!found && clientMsgId) {
    let idx = list.findIndex(x => x.clientMsgId === clientMsgId);
    if (idx >= 0) { list[idx] = newObj; found = true; }
  }
  if (!found) {
    let idx = list.findIndex(x => x.id === newObj.id);
    if (idx >= 0) { list[idx] = newObj; found = true; }
  }
  if (!found) {
    list.push(newObj);
  }
}

function flushWsQueue() {
  if (ws && ws.readyState === WebSocket.OPEN) {
    const q = wsQueue.slice();
    wsQueue = [];
    q.forEach(x => ws.send(JSON.stringify(x)));
  }
}

async function resyncState() {
  const token = localStorage.getItem('token');
  if (!token) return;
  try {
    const data = await api('/api/sync?token=' + token);
    if (!data || data.error) return;

    const prevPendingMsgs = (state && state.messages) ? state.messages.filter(m => m.isPending) : [];
    const prevPendingPosts = (state && state.posts) ? state.posts.filter(p => p.isPending) : [];

    state = data;

    // Restore pending
    if (prevPendingMsgs.length) {
      prevPendingMsgs.forEach(pm => {
        if (!state.messages.find(m => m.clientMsgId === pm.clientMsgId)) state.messages.push(pm);
      });
    }
    if (prevPendingPosts.length) {
      prevPendingPosts.forEach(pp => {
        if (!state.posts.find(p => p.clientMsgId === pp.clientMsgId)) state.posts.push(pp);
      });
    }

    localStorage.setItem('chat_state_cache', JSON.stringify(state));

    renderHome();
    if (activeMode === 'chat' || activeMode === 'group' || activeMode === 'channel') renderMessages();
  } catch (err) {
    console.error('resync error', err);
  }
}
function linkify(text) {
  if (!text) return '';
  // First escape HTML
  let safeText = text.replace(/</g, '&lt;').replace(/>/g, '&gt;');
  // Then replace URLs with links
  const urlRegex = /(https?:\/\/[^\s]+)|(www\.[^\s]+)/ig;
  return safeText.replace(urlRegex, function(url) {
    let href = url;
    if (url.toLowerCase().startsWith('www.')) {
      href = 'http://' + url;
    }
    return `<a href="${href}" target="_blank" rel="noopener noreferrer" style="color:var(--primary-color); text-decoration:underline;">${url}</a>`;
  });
}
const $ = id => document.getElementById(id);

const protocol = window.location.protocol === 'https:' ? 'https:' : 'http:';
const wsProtocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
const host = window.location.host;

const API_BASE = `${protocol}//${host}`;
const WS_URL = `${wsProtocol}//${host}`;

let ws, state = { me: null, users: [], messages: [], channels: [], posts: [], groups: [] };
let activeChatId = null;
let activeChannelId = null;
let activeGroupId = null;
let activeMode = 'chat';

let pendingAttachments = [];
let editingMsgId = null;
let targetReactId = null;
let activeAdminChannelId = null;
let activeAdminGroupId = null;
let replyTarget = null;
let typingTimers = {};

const avatarColors = ['#e17076', '#faa774', '#a695e7', '#7bc862', '#6ec9cb', '#65aadd', '#ee7aae'];
let isLoginMode = true;

document.addEventListener('DOMContentLoaded', () => {
  $('tab-login').onclick = () => { isLoginMode = true; $('tab-login').classList.add('active'); $('tab-register').classList.remove('active'); $('auth-btn').textContent = 'Log in'; };
  $('tab-register').onclick = () => { isLoginMode = false; $('tab-register').classList.add('active'); $('tab-login').classList.remove('active'); $('auth-btn').textContent = 'Sign up'; };

  $('auth-btn').onclick = async () => {
    const nick = $('auth-nick').value.trim(); const password = $('auth-password').value;
    if (!nick || !password) return $('auth-error').textContent = 'Empty fields';
    const btn = $('auth-btn'); const origText = btn.textContent; btn.textContent = 'Loading...'; btn.disabled = true;
    const data = await api(isLoginMode ? '/api/login' : '/api/register', { nick, password });
    btn.textContent = origText; btn.disabled = false;
    if (data.error) return $('auth-error').textContent = data.error;
    $('auth-error').textContent = '';
    localStorage.setItem('token', data.token);
    initApp();
  };

  $('nav-home').onclick = () => nav('home');
  $('nav-explore').onclick = () => nav('explore');
  $('nav-profile').onclick = () => nav('profile');

  $('search-input').oninput = renderHome;
  $('explore-input').oninput = renderExplore;

  let createEntityType = '';
  let userUploadedAvatar = false;

  window.toggleCreateMenu = () => {
    $('create-menu').classList.remove('hidden');
    $('create-menu-backdrop').classList.remove('hidden');
  };

  window.closeCreateMenu = () => {
    $('create-menu').classList.add('hidden');
    $('create-menu-backdrop').classList.add('hidden');
  };

  $('fab-create').onclick = toggleCreateMenu;

  window.openCreateModal = (type) => {
    closeCreateMenu();
    createEntityType = type;
    userUploadedAvatar = false;
    $('create-modal-title').textContent = type === 'channel' ? 'New Channel' : 'New Group';
    $('create-entity-name').value = '';
    $('create-entity-desc').value = '';
    $('create-avatar-img').src = generateAvatar(type === 'channel' ? 'C' : 'G');
    $('create-modal').classList.remove('hidden');
  };

  window.closeCreateModal = () => {
    $('create-modal').classList.add('hidden');
  };

  $('create-entity-name').oninput = (e) => {
    if (!userUploadedAvatar) {
      const n = e.target.value.trim() || (createEntityType === 'channel' ? 'C' : 'G');
      $('create-avatar-img').src = generateAvatar(n);
    }
  };

  window.handleCreateAvatar = (e) => {
    const f = e.target.files[0]; if(!f) return;
    userUploadedAvatar = true;
    const r = new FileReader(); r.onload = () => $('create-avatar-img').src = r.result; r.readAsDataURL(f);
  };

  window.submitCreateEntity = () => {
    const name = $('create-entity-name').value.trim();
    const desc = $('create-entity-desc').value.trim();
    const avatar = $('create-avatar-img').src;
    if (!name) return alert('Name is required');

    if (createEntityType === 'channel' && ws && ws.readyState === WebSocket.OPEN) {
      wsSend({ type: 'create_channel', name, description: desc, avatar });
    } else if (createEntityType === 'group' && ws && ws.readyState === WebSocket.OPEN) {
      wsSend({ type: 'create_group', name, description: desc, avatar, members: [] });
    }
    closeCreateModal();
  };

  $('prof-avatar-input').onchange = e => {
    const f = e.target.files[0]; if (!f) return;
    const r = new FileReader(); r.onload = () => $('prof-avatar-img').src = r.result; r.readAsDataURL(f);
  };

  $('btn-save-profile').onclick = async () => {
    const res = await api('/api/profile', { token: localStorage.getItem('token'), displayName: $('prof-name').value, desiredId: $('prof-id').value, avatar: $('prof-avatar-img').src, about: $('prof-about').value });
    if (res.error) { alert(res.error); }
    else { alert('Saved! Re-syncing...'); initApp(); }
  };

  $('btn-logout').onclick = () => { localStorage.removeItem('token'); if (ws) ws.close(); showView('auth'); };

  $('btn-chat-back').onclick = () => showView('main');

  $('btn-channel-leave').onclick = () => {
    if (activeMode === 'channel') {
      if (confirm('Leave this channel?') && ws && activeChannelId) {
        wsSend({ type: 'leave_channel', channelId: activeChannelId });
        showView('main');
      }
    } else if (activeMode === 'group') {
      if (confirm('Leave this group?') && ws && activeGroupId) {
        wsSend({ type: 'group_remove_member', groupId: activeGroupId, userId: state.me.userId });
        showView('main');
      }
    }
  };

  $('btn-channel-admin').onclick = () => {
    if (activeMode === 'channel') {
      activeAdminChannelId = activeChannelId;
      $('admin-modal').dataset.mode = 'channel';
      $('admin-modal').classList.remove('hidden');
      renderAdminList();
    } else if (activeMode === 'group') {
      activeAdminGroupId = activeGroupId;
      $('admin-modal').dataset.mode = 'group';
      $('admin-modal').classList.remove('hidden');
      renderAdminList();
    }
  };

  $('btn-attach').onclick = () => $('chat-file-input').click();
  $('chat-file-input').onchange = async e => {
    const files = Array.from(e.target.files).slice(0, 10 - pendingAttachments.length);
    for (let f of files) {
      const r = new FileReader();
      const data = await new Promise(res => { r.onload = () => res(r.result); r.readAsDataURL(f); });
      pendingAttachments.push({ type: f.type.startsWith('video') ? 'video' : 'image', data });
    }
    renderAttachmentPreview();
    $('chat-file-input').value = '';
  };

  $('btn-cancel-edit').onclick = cancelEdit;
  $('btn-send').onclick = sendPayload;

  $('chat-text-input').onkeypress = e => { if (e.key === 'Enter') sendPayload(); };
  $('chat-text-input').oninput = handleTyping;



  if($('btn-record-audio')) $('btn-record-audio').onclick = () => startRecording(false);
  if($('btn-record-video')) $('btn-record-video').onclick = () => startRecording(true);
  initApp();
});

function generateAvatar(text) {
  const char = (text || 'U').charAt(0).toUpperCase();
  const colorIndex = char.charCodeAt(0) % avatarColors.length;
  const bgColor = avatarColors[colorIndex];

  const c = document.createElement('canvas'); c.width = 100; c.height = 100;
  const ctx = c.getContext('2d');
  ctx.fillStyle = bgColor; ctx.fillRect(0, 0, 100, 100);
  ctx.fillStyle = '#ffffff'; ctx.font = 'bold 44px sans-serif'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  ctx.fillText(char, 50, 54);
  return c.toDataURL();
}

async function api(path, body) {
  try {
    const req = { method: body ? 'POST' : 'GET', headers: {} };
    if (body) { req.headers['Content-Type'] = 'application/json'; req.body = JSON.stringify(body); }
    const res = await fetch(API_BASE + path, req);
    return await res.json();
  } catch (err) {
    console.error('API error:', err);
    return { error: 'Network error. Server might be down.' };
  }
}

async function initApp() {
  const token = localStorage.getItem('token');
  if (!token) {
    showView('auth');
    return;
  }

  // Show cached state immediately for fast UI

  // Show cached state immediately for fast UI
  const cachedState = localStorage.getItem('chat_state_cache');
  let loadedFromCache = false;
  if (cachedState) {
    try {
      const parsed = JSON.parse(cachedState);
      if (parsed && parsed.me && parsed.users) {
        state = parsed;
        showView('main');
        renderHome();
        loadedFromCache = true;
      }
    } catch(e){}
  }


  // Fetch fresh data in background
  const data = await api('/api/sync?token=' + token);
  if (data.error) {
    localStorage.removeItem('token');
    localStorage.removeItem('chat_state_cache');
    return showView('auth');
  }

  // Update state and cache it
  state = data;
  localStorage.setItem('chat_state_cache', JSON.stringify(state));

  if (ws) ws.close();
  if (!loadedFromCache) { showView('main'); renderHome(); } else { renderHome(); }
  connectWs();
}

function showView(v) {
  $('view-auth').classList.add('hidden'); $('view-main').classList.add('hidden'); $('view-chat').classList.add('hidden');
  $('view-' + v).classList.remove('hidden');
  if (v === 'main') nav('home');
}

function nav(p) {
  $('page-home').classList.add('hidden'); $('page-explore').classList.add('hidden'); $('page-profile').classList.add('hidden');
  $('page-' + p).classList.remove('hidden');
  $('nav-home').classList.remove('active'); $('nav-explore').classList.remove('active'); $('nav-profile').classList.remove('active');
  $('nav-' + p).classList.add('active');
  if (p === 'home') renderHome(); if (p === 'explore') renderExplore(); if (p === 'profile') renderProfile();
}

function isUserOnline(userId) {
  const u = state.users.find(x => x.userId === userId);
  if (!u) return false;
  if (u.online !== undefined) return u.online;
  return (Date.now() - u.lastSeen) < 30000;
}


function markAsRead(type, id) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    wsSend({ type: 'mark_read', entityType: type, entityId: id });
  }
}

function renderHome() {
  const q = $('search-input').value.toLowerCase();
  let items = [];

  items.push({ id: '', type: 'global', name: 'Global Chat', avatar: generateAvatar('Global'), sub: 'Public space', time: 0 });

  const peerMap = new Map();
  state.messages.forEach(m => {
    if (m.groupId) return;
    let peerId = m.toId ? (m.fromId === state.me.userId ? m.toId : m.fromId) : '';
    if (!peerMap.has(peerId) || peerMap.get(peerId).createdAt < m.createdAt) peerMap.set(peerId, m);
  });

  peerMap.forEach((msg, peerId) => {
    if (peerId === '') {
      items[0].time = msg.createdAt;
      items[0].sub = msg.isDeleted ? 'Deleted message' : (msg.text || (msg.attachments?.length ? 'Photo' : 'Message'));
      return;
    }
    let u = state.users.find(x => x.userId === peerId);
    if (u) {
      items.push({
        id: peerId, type: 'user', name: u.displayName, nick: u.nick, avatar: u.avatar || generateAvatar(u.displayName),
        sub: msg.isDeleted ? 'Deleted message' : (msg.text || (msg.attachments?.length ? 'Photo' : 'Message')),
        time: msg.createdAt,
        online: isUserOnline(peerId),
        unreadCount: state.messages.filter(m => !m.groupId && m.fromId === peerId && m.toId === state.me.userId && (!m.readBy || !m.readBy.includes(state.me.userId))).length
      });
    }
  });

  if (q) {
    state.users.forEach(u => {
      if (u.userId !== state.me.userId && !peerMap.has(u.userId)) {
        items.push({ id: u.userId, type: 'user', name: u.displayName, nick: u.nick, avatar: u.avatar || generateAvatar(u.displayName), sub: '@' + u.userId, time: 0, online: isUserOnline(u.userId) });
      }
    });
  }

  const groupMap = new Map();
  state.messages.forEach(m => {
    if (!m.groupId) return;
    if (!groupMap.has(m.groupId) || groupMap.get(m.groupId).createdAt < m.createdAt) groupMap.set(m.groupId, m);
  });

  state.groups.forEach(g => {
    const latest = groupMap.get(g.id);
    items.push({
      id: g.id,
      type: 'group',
      name: g.name,
      avatar: g.avatar || generateAvatar(g.name),
      sub: latest ? (latest.isDeleted ? 'Deleted message' : (latest.text || (latest.attachments?.length ? 'Photo' : 'Message'))) : 'Group chat',
      time: latest ? latest.createdAt : g.createdAt,
      isGroup: true,
      unreadCount: state.messages.filter(m => m.groupId === g.id && m.fromId !== state.me.userId && (!m.readBy || !m.readBy.includes(state.me.userId))).length
    });
  });

  const chanMap = new Map();
  state.posts.forEach(p => {
    if (!chanMap.has(p.channelId) || chanMap.get(p.channelId).createdAt < p.createdAt) chanMap.set(p.channelId, p);
  });

  state.channels.forEach(c => {
    const isSubbed = c.subscribers && c.subscribers.includes(state.me.userId);
    if (isSubbed) {
      const latest = chanMap.get(c.id);
      items.push({
        id: c.id, type: 'channel', name: c.name, avatar: c.avatar || generateAvatar(c.name),
        sub: latest ? (latest.isDeleted ? 'Deleted message' : (latest.text || (latest.attachments?.length ? 'Photo' : 'Post'))) : 'Channel',
        time: latest ? latest.createdAt : c.createdAt, isChannel: true,
        unreadCount: state.posts.filter(p => p.channelId === c.id && (!p.readBy || !p.readBy.includes(state.me.userId))).length
      });
    }
  });

  if (q) {
    items = items.filter(i => (i.name && i.name.toLowerCase().includes(q)) || (i.nick && i.nick.toLowerCase().includes(q)) || (i.id && i.id.toLowerCase().includes(q)));
  }
  items.sort((a, b) => b.time - a.time);

  $('chat-list').innerHTML = items.map(i => {
    let timeStr = i.time ? new Date(i.time).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '';
    let icon = i.isChannel ? '📢 ' : (i.isGroup ? '👥 ' : '');
    const showStatusDot = (i.type === 'user');
    const statusDot = showStatusDot ? `<span class="status-dot ${i.online ? 'online' : 'offline'}"></span>` : '';
    const avatarHtml = i.type === 'user' ? `<div class="avatar-wrapper"><img src="${i.avatar}">${statusDot}</div>` : `<img src="${i.avatar}">`;
    return `
      <div class="item" onclick="openItem('${i.type}', '${i.id}')">
        ${avatarHtml}
        <div class="item-info"><div class="item-name">${icon}${i.name}</div><div class="item-sub">${i.sub}</div></div>
        <div class="item-meta" style="display:flex; flex-direction:column; align-items:flex-end;"><div>${timeStr}</div>${i.unreadCount ? `<div class="unread-badge">${i.unreadCount}</div>` : ''}</div>
      </div>
    `;
  }).join('');
}

function renderExplore() {
  const q = $('explore-input').value.toLowerCase();
  let items = state.channels;
  if (q) items = items.filter(i => i.name.toLowerCase().includes(q));

  $('explore-list').innerHTML = items.map(c => {
    const subCount = c.subscribers ? c.subscribers.length : 1;
    return `
      <div class="item" onclick="openItem('channel', '${c.id}')">
        <img src="${c.avatar || generateAvatar(c.name)}">
        <div class="item-info">
          <div class="item-name">📢 ${c.name}</div>
          <div class="item-sub">${subCount} subscriber${subCount !== 1 ? 's' : ''}</div>
        </div>
      </div>
    `;
  }).join('');
}

window.openItem = (type, id) => {
  if (type === 'user') openChat(id);
  if (type === 'channel') openChannel(id);
  if (type === 'group') openGroup(id);
  if (type === 'global') openChat('');
};

function renderProfile() {
  $('prof-avatar-img').src = state.me.avatar || generateAvatar(state.me.displayName);
  $('prof-name').value = state.me.displayName;
  $('prof-id').value = state.me.userId;
  if(document.getElementById('prof-about')) document.getElementById('prof-about').value = state.me.about || '';
}

function openChat(peerId) {
  if(window.forwardMessageData) { setTimeout(() => { $("reply-bar").classList.remove("hidden"); $("reply-author").textContent="Forwarding message"; $("reply-text").textContent=(window.forwardMessageData.text||"Attachment").slice(0,80); }, 50); } else { replyTarget=null; $("reply-bar").classList.add("hidden"); }
  activeMode = 'chat'; activeChatId = peerId; if(peerId) { if(localMarkReadDM(peerId)) { renderHome(); } markAsRead('user', peerId); } activeChannelId = null; activeGroupId = null;
  const u = peerId ? state.users.find(x => x.userId === peerId) : null;
  $('chat-peer-name').textContent = u ? u.displayName : 'Global Chat';
  if (u) $('chat-peer-sub').textContent = isUserOnline(peerId) ? 'online' : 'offline';
  else $('chat-peer-sub').textContent = 'Public space';
  $('chat-peer-avatar').src = u ? (u.avatar || generateAvatar(u.displayName)) : generateAvatar('Global');

  $('chat-input-bar').classList.remove('hidden');
  $('join-bar').classList.add('hidden');
  $('btn-channel-admin').classList.add('hidden');
  $('btn-channel-leave').classList.add('hidden');

  cancelEdit(); if (!window.forwardMessageData) { replyTarget = null; $('reply-bar').classList.add('hidden'); }
  showView('chat'); renderMessages();
}

function openGroup(groupId) {
  if(window.forwardMessageData) { setTimeout(() => { $("reply-bar").classList.remove("hidden"); $("reply-author").textContent="Forwarding message"; $("reply-text").textContent=(window.forwardMessageData.text||"Attachment").slice(0,80); }, 50); } else { replyTarget=null; $("reply-bar").classList.add("hidden"); }
  activeMode = 'group'; activeGroupId = groupId; if(localMarkReadGroup(groupId)) { renderHome(); } markAsRead('group', groupId); activeChatId = null; activeChannelId = null;
  const g = state.groups.find(gr => gr.id === groupId);
  if (!g) return;
  $('chat-peer-name').textContent = g.name;
  $('chat-peer-sub').textContent = `${g.members.length} members`;
  $('chat-peer-avatar').src = g.avatar || generateAvatar(g.name);

  $('btn-channel-admin').classList.remove('hidden');
  $('btn-channel-leave').classList.toggle('hidden', !g.members.includes(state.me.userId));

  $('chat-input-bar').classList.remove('hidden');
  $('join-bar').classList.add('hidden');

  cancelEdit(); if (!window.forwardMessageData) { replyTarget = null; $('reply-bar').classList.add('hidden'); }
  showView('chat'); renderMessages();
}

function openChannel(chanId) {
  if(window.forwardMessageData) { setTimeout(() => { $("reply-bar").classList.remove("hidden"); $("reply-author").textContent="Forwarding message"; $("reply-text").textContent=(window.forwardMessageData.text||"Attachment").slice(0,80); }, 50); } else { replyTarget=null; $("reply-bar").classList.add("hidden"); }
  activeMode = 'channel'; activeChannelId = chanId; if(localMarkReadChannel(chanId)) { renderHome(); } markAsRead('channel', chanId); activeChatId = null; activeGroupId = null;
  const c = state.channels.find(x => x.id === chanId);
  if (!c) return;
  if (!c.subscribers) c.subscribers = [c.ownerId];

  $('chat-peer-name').textContent = c.name;
  const subCount = c.subscribers.length;
  $('chat-peer-sub').textContent = subCount + (subCount === 1 ? ' subscriber' : ' subscribers');
  $('chat-peer-avatar').src = c.avatar || generateAvatar(c.name);

  const isOwner = c.ownerId === state.me.userId;
  const isAdmin = c.admins && c.admins.includes(state.me.userId);
  const isSubscribed = c.subscribers.includes(state.me.userId);

  $('btn-channel-admin').classList.toggle('hidden', !isSubscribed);
  $('btn-channel-leave').classList.toggle('hidden', !(isSubscribed && !isOwner));

  if (!isSubscribed) {
    $('chat-input-bar').classList.add('hidden');
    $('join-bar').classList.remove('hidden');
  } else {
    $('join-bar').classList.add('hidden');
    if (isOwner || isAdmin) $('chat-input-bar').classList.remove('hidden');
    else $('chat-input-bar').classList.add('hidden');
  }

  cancelEdit(); if (!window.forwardMessageData) { replyTarget = null; $('reply-bar').classList.add('hidden'); }
  showView('chat'); renderMessages();
}

window.joinChannel = () => { if (ws && activeChannelId) wsSend({ type: 'join_channel', channelId: activeChannelId }); };

window.closeAdminModal = () => { $('admin-modal').classList.add('hidden'); activeAdminChannelId = null; activeAdminGroupId = null; };

window.handleEditAvatar = (e) => {
  const f = e.target.files[0]; if(!f) return;
  const r = new FileReader(); r.onload = () => $('edit-avatar-img').src = r.result; r.readAsDataURL(f);
};

window.saveEntityInfo = () => {
  const mode = $('admin-modal').dataset.mode;
  const name = $('edit-entity-name').value.trim();
  const desc = $('edit-entity-desc').value.trim();
  const avatar = $('edit-avatar-img').src;

  if (!name) return alert('Name cannot be empty');

  if (mode === 'channel' && ws && activeAdminChannelId) {
     wsSend({type: 'edit_channel', channelId: activeAdminChannelId, name, description: desc, avatar});
  } else if (mode === 'group' && ws && activeAdminGroupId) {
     wsSend({type: 'edit_group', groupId: activeAdminGroupId, name, description: desc, avatar});
  }
};

window.renderAdminList = () => {
  const mode = $('admin-modal').dataset.mode;
  const infoForm = $('entity-info-form');
  const addForm = $('admin-add-form');

  const isAdminOrOwner = (entity) => entity.ownerId === state.me.userId || (entity.admins && entity.admins.includes(state.me.userId));

  if (mode === 'channel') {
    if (!activeAdminChannelId) return;
    const chan = state.channels.find(c => c.id === activeAdminChannelId);
    if (!chan) return closeAdminModal();
    const isAdmin = isAdminOrOwner(chan);
    const isOwner = chan.ownerId === state.me.userId;

    $('admin-title').textContent = 'Channel Info';

    infoForm.innerHTML = `
      <div style="display:flex; align-items:center; gap:15px;">
        <label style="position:relative; cursor:${isAdmin?'pointer':'default'}; flex-shrink:0;">
          <img id="edit-avatar-img" src="${chan.avatar || generateAvatar(chan.name)}" style="width:70px; height:70px; border-radius:50%; object-fit:cover; background:var(--panel-color);">
          ${isAdmin ? `<div style="position:absolute; bottom:0; right:0; background:var(--primary-color); color:#fff; border-radius:50%; width:24px; height:24px; display:flex; justify-content:center; align-items:center; font-size:12px; border:2px solid var(--panel-color);" title="Change Avatar">✎</div><input type="file" id="edit-avatar-input" accept="image/*" hidden onchange="handleEditAvatar(event)">` : ''}
        </label>
        <div style="flex:1;">
          ${isAdmin ? `<input id="edit-entity-name" value="${chan.name}" style="width:100%; padding:10px; margin-bottom:8px; background:var(--bg-color); border:none; border-radius:6px; color:var(--text-color); font-weight:bold;">` : `<div style="font-weight:bold; font-size:18px; margin-bottom:5px;">${chan.name}</div>`}
          ${isAdmin ? `<textarea id="edit-entity-desc" placeholder="Description" style="width:100%; padding:10px; background:var(--bg-color); border:none; border-radius:6px; color:var(--text-color); resize:none; font-size:13px;" rows="2">${chan.description||''}</textarea>` : `<div style="font-size:13px; color:var(--sub-text);">${chan.description||'No description'}</div>`}
        </div>
      </div>
      ${isAdmin ? `<button class="btn-primary" onclick="saveEntityInfo()" style="margin-top:15px; width:100%; padding:12px;">Save Changes</button>` : ''}
    `;

    if (isAdmin) {
       $('admin-tabs-container').style.display = 'block';
       $('modal-tab-subs').className = activeAdminTab === 'subs' ? 'active' : '';
       $('modal-tab-admins').className = activeAdminTab === 'admins' ? 'active' : '';

       if (activeAdminTab === 'subs') {
          addForm.style.display = 'none';
          const subs = chan.subscribers || [];
          $('admin-list').innerHTML = subs.length === 0 ? '<div style="color:var(--sub-text); text-align:center; padding: 10px;">Empty</div>' : subs.map(uid => {
             const u = state.users.find(x => x.userId === uid);
             const isUserAdmin = chan.admins && chan.admins.includes(uid);
             const role = uid === chan.ownerId ? 'owner' : (isUserAdmin ? 'admin' : 'subscriber');
             const online = isUserOnline(uid);
             let actions = '';
             if (isOwner && uid !== chan.ownerId) {
                actions += `<button class="btn-icon text-danger" onclick="kickFromChannel('${uid}')">✖</button>`;
                actions += isUserAdmin ? `<button class="btn-icon" onclick="removeAdmin('${uid}')">−A</button>` : `<button class="btn-icon" onclick="addAdmin('${uid}')">+A</button>`;
             }
             return `<div class="admin-item"><div class="member-info"><img src="${u?.avatar || generateAvatar(u?.displayName || uid)}" onclick="openUserProfile('${uid}')" style="cursor:pointer;"><div class="member-text"><div>${u?.displayName || uid}</div><div class="member-sub">${online ? 'online' : 'offline'} • ${role}</div></div></div><div class="member-actions">${actions}</div></div>`;
          }).join('');
       } else {
          addForm.style.display = isOwner ? 'flex' : 'none';
          $('new-admin-id').placeholder = 'New Admin User ID';
          const admins = chan.admins || [];
          $('admin-list').innerHTML = admins.length === 0 ? '<div style="color:var(--sub-text); text-align:center; padding: 10px;">No admins yet</div>' : admins.map(uid => {
             const u = state.users.find(x => x.userId === uid);
             const online = isUserOnline(uid);
             let actions = isOwner && uid !== chan.ownerId ? `<button class="btn-icon text-danger" onclick="removeAdmin('${uid}')">✖</button>` : '';
             return `<div class="admin-item"><div class="member-info"><img src="${u?.avatar || generateAvatar(u?.displayName || uid)}" onclick="openUserProfile('${uid}')" style="cursor:pointer;"><div class="member-text"><div>${u?.displayName || uid}</div><div class="member-sub">${online ? 'online' : 'offline'} • admin</div></div></div><div class="member-actions">${actions}</div></div>`;
          }).join('');
       }
    } else {
       $('admin-tabs-container').style.display = 'none';
       addForm.style.display = 'none';
       $('admin-list').innerHTML = '<div style="text-align:center; padding:15px; color:var(--sub-text);">Members are hidden</div>';
    }
  } else if (mode === 'group') {
    if (!activeAdminGroupId) return;
    const g = state.groups.find(gr => gr.id === activeAdminGroupId);
    if (!g) return closeAdminModal();
    const isAdmin = isAdminOrOwner(g);
    const isOwner = g.ownerId === state.me.userId;

    $('admin-title').textContent = 'Group Info';

    infoForm.innerHTML = `
      <div style="display:flex; align-items:center; gap:15px;">
        <label style="position:relative; cursor:${isAdmin?'pointer':'default'}; flex-shrink:0;">
          <img id="edit-avatar-img" src="${g.avatar || generateAvatar(g.name)}" style="width:70px; height:70px; border-radius:50%; object-fit:cover; background:var(--panel-color);">
          ${isAdmin ? `<div style="position:absolute; bottom:0; right:0; background:var(--primary-color); color:#fff; border-radius:50%; width:24px; height:24px; display:flex; justify-content:center; align-items:center; font-size:12px; border:2px solid var(--panel-color);" title="Change Avatar">✎</div><input type="file" id="edit-avatar-input" accept="image/*" hidden onchange="handleEditAvatar(event)">` : ''}
        </label>
        <div style="flex:1;">
          ${isAdmin ? `<input id="edit-entity-name" value="${g.name}" style="width:100%; padding:10px; margin-bottom:8px; background:var(--bg-color); border:none; border-radius:6px; color:var(--text-color); font-weight:bold;">` : `<div style="font-weight:bold; font-size:18px; margin-bottom:5px;">${g.name}</div>`}
          ${isAdmin ? `<textarea id="edit-entity-desc" placeholder="Description" style="width:100%; padding:10px; background:var(--bg-color); border:none; border-radius:6px; color:var(--text-color); resize:none; font-size:13px;" rows="2">${g.description||''}</textarea>` : `<div style="font-size:13px; color:var(--sub-text);">${g.description||'No description'}</div>`}
        </div>
      </div>
      ${isAdmin ? `<button class="btn-primary" onclick="saveEntityInfo()" style="margin-top:15px; width:100%; padding:12px;">Save Changes</button>` : ''}
    `;

    if (isAdmin) {
       addForm.style.display = 'flex';
       $('new-admin-id').placeholder = 'User ID to add';
    } else {
       addForm.style.display = 'none';
    }

    const membersHtml = g.members.map(uid => {
      const u = state.users.find(x => x.userId === uid);
      const isUserAdmin = g.admins && g.admins.includes(uid);
      const role = uid === g.ownerId ? 'owner' : (isUserAdmin ? 'admin' : 'member');
      const online = isUserOnline(uid);

      let actions = '';
      if (isAdmin && uid !== g.ownerId) {
         actions += `<button class="btn-icon text-danger" onclick="kickFromGroup('${uid}')">✖</button>`;
         if (isOwner) {
            actions += isUserAdmin ? `<button class="btn-icon" onclick="toggleGroupAdmin('${uid}', false)">−A</button>` : `<button class="btn-icon" onclick="toggleGroupAdmin('${uid}', true)">+A</button>`;
         }
      }

      return `
        <div class="admin-item">
          <div class="member-info">
            <img src="${u?.avatar || generateAvatar(u?.displayName || uid)}" onclick="openUserProfile('${uid}')">
            <div class="member-text">
              <div>${u?.displayName || uid}</div>
              <div class="member-sub">${online ? 'online' : 'offline'} • ${role}</div>
            </div>
          </div>
          <div class="member-actions">${actions}</div>
        </div>
      `;
    }).join('');
    $('admin-list').innerHTML = membersHtml || '<div style="color:var(--sub-text); text-align:center; padding: 10px;">Empty</div>';
  }
};

window.addAdmin = (overrideUid) => {
  const mode = $('admin-modal').dataset.mode;
  const uid = (typeof overrideUid === 'string') ? overrideUid : $('new-admin-id').value.trim();
  if (!uid) return;
  if (mode === 'channel') {
    if (ws && activeAdminChannelId) wsSend({ type: 'add_admin', channelId: activeAdminChannelId, adminId: uid });
  } else if (mode === 'group') {
    if (ws && activeAdminGroupId) wsSend({ type: 'group_add_member', groupId: activeAdminGroupId, userId: uid });
  }
  $('new-admin-id').value = '';
};

window.removeAdmin = uid => { if (ws && activeAdminChannelId) wsSend({ type: 'remove_admin', channelId: activeAdminChannelId, adminId: uid }); };
window.kickFromGroup = uid => { if (ws && activeAdminGroupId) wsSend({ type: 'group_remove_member', groupId: activeAdminGroupId, userId: uid }); };
window.toggleGroupAdmin = (uid, makeAdmin) => { if (ws && activeAdminGroupId) wsSend({ type: makeAdmin ? 'group_add_admin' : 'group_remove_admin', groupId: activeAdminGroupId, userId: uid }); };

function renderMessages() {
  let list = [];
  if (activeMode === 'chat') {
    list = state.messages.filter(m => !m.groupId && (activeChatId ? (m.fromId === activeChatId && m.toId === state.me.userId) || (m.fromId === state.me.userId && m.toId === activeChatId) : !m.toId));
  } else if (activeMode === 'group') {
    list = state.messages.filter(m => m.groupId === activeGroupId);
  } else {
    list = state.posts.filter(p => p.channelId === activeChannelId);
  }

  $('messages-container').innerHTML = list.map(m => {
    const isSelf = (activeMode !== 'channel') && m.fromId === state.me.userId;
    const rowClass = activeMode === 'channel' ? 'other' : (isSelf ? 'self' : 'other');
    let bubbleExtraClass = '';
    let effText = m.text || m.forwardedText;
    let effAtt = (m.attachments && m.attachments.length > 0) ? m.attachments : (m.forwardedAttachments || []);
    if (effAtt.length === 1 && effAtt[0].type === 'video' && !effText && !m.replyTo && (!m.text || m.text.length === 0)) {
      bubbleExtraClass = 'msg-bubble-video-note';
    }


    const isGlobal = activeMode === 'chat' && !activeChatId;
    const isGroup = activeMode === 'group';
    const showAvatar = !isSelf && (isGlobal || isGroup);

    let senderAvatarHtml = '';
    if (showAvatar) {
      const u = state.users.find(u => u.userId === m.fromId);
      const av = u?.avatar || generateAvatar(u?.displayName || m.fromId);
      senderAvatarHtml = `<img src="${av}" class="msg-sender-avatar" title="${u?.displayName || m.fromId}" onclick="openUserProfile('${m.fromId}')">`;
    }

    let contentHtml = '';

    const renderAtts = (atts) => {
      if (!atts || atts.length === 0) return '';
      let res = '<div class="msg-attachments">';
      atts.forEach(att => {
        if (att.type === 'audio') res += `<audio controls src="${att.data}" style="height: 40px; width: 220px; margin-top:5px;"></audio>`;
        else if (att.type === 'image') res += `<img src="${att.data}" onclick="openImageViewer('${att.data}')" style="cursor:pointer;">`;
        else res += `<div class="video-note-wrapper"><div class="video-note-container" onclick="toggleVideo(event)"><video class="v-note-vid" src="${att.data}" loop playsinline muted></video></div></div>`;
      });
      res += '</div>';
      return res;
    };

    if (m.replyTo && !m.isDeleted) {
      const previewText = linkify((m.replyTo.text || '').slice(0, 80));
      contentHtml += `<div class="reply-preview-in-bubble">
        <div class="reply-author">${m.replyTo.fromId === state.me.userId ? 'You' : (state.users.find(u=>u.userId===m.replyTo.fromId)?.displayName || m.replyTo.fromId)}</div>
        <div class="reply-text">${previewText || 'Attachment'}</div>
      </div>`;
    }

    if (m.isDeleted) {
      contentHtml += '<div class="msg-deleted">Deleted message</div>';
    } else {
      if (m.forwardFromId) {
        const fwdUser = state.users.find(u => u.userId === m.forwardFromId);
        const fwdName = fwdUser ? fwdUser.displayName : m.forwardFromId;

        const hasMyText = m.text && m.text.length > 0;
        const hasMyAtt = m.attachments && m.attachments.length > 0;
        const hasFwdAtt = m.forwardedAttachments && m.forwardedAttachments.length > 0;

        if (hasMyText || hasMyAtt) {
          if (m.text) contentHtml += `<div>${linkify(m.text)}</div>`;
          if (hasMyAtt) contentHtml += renderAtts(m.attachments);

          let fwdPreview = m.forwardedText || '';
          if (hasFwdAtt) {
             fwdPreview += (fwdPreview ? ' ' : '') + (m.forwardedAttachments[0].type === 'video' ? '[Video message]' : (m.forwardedAttachments[0].type === 'audio' ? '[Voice message]' : '[Photo]'));
          }
          contentHtml += `
            <div class="reply-preview-in-bubble" style="margin-top: 8px;">
              <div class="reply-author">↪ Forwarded from ${fwdName}</div>
              <div class="reply-text">${linkify(fwdPreview)}</div>
            </div>`;
        } else {
          contentHtml += `<div class="msg-forward-info" style="font-size:12px; color:var(--primary-color); margin-bottom:4px; font-weight:500;">↪ Forwarded from ${fwdName}</div>`;
          if (m.forwardedText) contentHtml += `<div>${linkify(m.forwardedText)}</div>`;
          if (hasFwdAtt) contentHtml += renderAtts(m.forwardedAttachments);
        }
      } else {
        if (m.text) contentHtml += `<div>${linkify(m.text)}</div>`;
        if (m.attachments && m.attachments.length > 0) contentHtml += renderAtts(m.attachments);
      }

      let t = new Date(m.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
      
      
      let ticksHtml = '';
      if (m.isPending) {
         ticksHtml = `<span style="margin-left:5px; font-size:11px;">⏱</span>`;
      } else if (m.fromId === state.me.userId && !m.groupId && m.toId) {
        const isRead = m.readBy && m.readBy.length > 0;
        ticksHtml = `<span style="margin-left:5px; color:${isRead?'#4ade80':'#9ca3af'}; font-weight:bold; font-size:11px;">${isRead?'✓✓':'✓'}</span>`;
      } else if (m.fromId === state.me.userId && m.groupId) {
        const isRead = m.readBy && m.readBy.length > 0;
        ticksHtml = `<span style="margin-left:5px; color:${isRead?'#4ade80':'#9ca3af'}; font-weight:bold; font-size:11px;">${isRead?'✓✓':'✓'}</span>`;
      }
      contentHtml += `<div class="msg-status">${m.isEdited ? 'edited ' : ''}${t}${ticksHtml}</div><div style="clear:both"></div>`;

    }

    const counts = {}; for (let u in (m.reactions || {})) { let e = m.reactions[u]; counts[e] = (counts[e] || 0) + 1; }
    let reactHtml = Object.keys(counts).map(e => {
      let mine = m.reactions && m.reactions[state.me.userId] === e;
      return `<span class="reaction ${mine ? 'mine' : ''}" onclick="toggleReact(event, '${m.id}','${e}')">${e} ${counts[e]}</span>`;
    }).join('');

    let author = '';
    if (activeMode === 'channel') {
      const chan = state.channels.find(c => c.id === m.channelId);
      author = `<div class="msg-author">${chan ? chan.name : 'Channel'}</div>`;
    } else if (activeMode === 'group' || isGlobal) {
      if (!isSelf) {
        const u = state.users.find(u => u.userId === m.fromId);
        author = `<div class="msg-author">${u?.displayName || m.fromId}</div>`;
      }
    } else if (!isSelf && activeChatId) {
      author = '';
    } else if (!isSelf) {
      author = `<div class="msg-author">${state.users.find(u => u.userId === m.fromId)?.displayName || m.fromId}</div>`;
    }

    return `<div class="msg-row ${rowClass}">
      ${senderAvatarHtml}
      <div class="msg-bubble ${bubbleExtraClass}" oncontextmenu="handleContextMenu(event, '${m.id}')" onpointerdown="handlePointerDown(event, '${m.id}')" onpointermove="handlePointerMove(event)" onpointerup="handlePointerUp(event, '${m.id}')" onpointercancel="handlePointerCancel(event)">
        ${author}
        ${contentHtml}
        ${!m.isDeleted && reactHtml ? `<div class="reactions">${reactHtml}</div>` : ''}
      </div>
    </div>`;
  }).join('');
  $('messages-container').scrollTop = $('messages-container').scrollHeight;
}

function renderAttachmentPreview() {
  const bar = $('attachment-preview-bar');
  if (pendingAttachments.length === 0) { bar.classList.add('hidden'); bar.innerHTML = ''; return; }
  bar.classList.remove('hidden');
  bar.innerHTML = pendingAttachments.map((a, i) => `
    <div class="att-preview-item">
      ${a.type === 'image' ? `<img src="${a.data}">` : `<video src="${a.data}"></video>`}
      <div class="att-remove" onclick="removeAttachment(${i})">✖</div>
    </div>
  `).join('');
}

window.removeAttachment = i => { pendingAttachments.splice(i, 1); renderAttachmentPreview(); };

function handleTyping() {
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  const isEmpty = !$('chat-text-input').value.trim();
  const payload = { type: 'typing', toId: activeMode === 'chat' ? activeChatId : null, groupId: activeMode === 'group' ? activeGroupId : null, isTyping: !isEmpty };
  wsSend(payload);
}

function showActionMenu(e, id) {
  if (e.target.classList.contains('reaction')) return;

  targetReactId = id;
  const list = activeMode === 'channel' ? state.posts : state.messages;
  const msg = list.find(x => x.id === id);
  if (!msg || msg.isDeleted) return;

  const mnu = $('action-menu');
  mnu.classList.remove('hidden');

  const phoneRect = $('app-container').getBoundingClientRect();

  // Offset by 15px so we don't accidentally click a reaction immediately
  let rx = e.clientX - phoneRect.left + 15; 
  let ry = e.clientY - phoneRect.top + 15;

  // Prevent going off-screen
  if (rx > phoneRect.width - 220) rx = e.clientX - phoneRect.left - 220;
  if (ry > phoneRect.height - 200) ry = e.clientY - phoneRect.top - 200;

  mnu.style.left = rx + 'px';
  mnu.style.top = ry + 'px';

  if ($('action-menu-backdrop')) $('action-menu-backdrop').classList.remove('hidden');

  const isSelf = activeMode === 'channel' ? (msg.authorId === state.me.userId) : (msg.fromId === state.me.userId);
  if (isSelf) {
    $('owner-actions').classList.remove('hidden');
    const canEdit = (Date.now() - msg.createdAt) <= 20 * 60 * 1000;
    $('btn-edit-msg').style.display = canEdit ? 'block' : 'none';
  } else {
    $('owner-actions').classList.add('hidden');
  }


}

window.cancelReply = () => { replyTarget = null; window.forwardMessageData = null; $('reply-bar').classList.add('hidden'); };

window.toggleReact = (e, id, emoji) => { e.stopPropagation(); sendReaction(emoji, id); };
window.sendReaction = (emoji, idOverride) => {
  const id = idOverride || targetReactId;
  if (ws && id) wsSend({ type: 'reaction', targetType: activeMode === 'channel' ? 'post' : 'message', targetId: id, emoji });
  closeActionMenu();
};

window.initEditMessage = () => {
  const list = activeMode === 'channel' ? state.posts : state.messages;
  const msg = list.find(x => x.id === targetReactId);
  if (!msg) return;
  editingMsgId = msg.id;
  $('chat-text-input').value = msg.text || '';
  $('chat-text-input').placeholder = 'Editing message...';
  $('btn-cancel-edit').classList.remove('hidden');
  $('btn-attach').style.display = 'none';
  closeActionMenu();
};

window.deleteMessage = () => {
  if (confirm('Delete this message?') && ws) {
    wsSend({ type: 'delete_message', targetType: activeMode === 'channel' ? 'post' : 'message', targetId: targetReactId });
  }
  closeActionMenu();
};

function cancelEdit() {
  editingMsgId = null;
  $('chat-text-input').value = '';
  $('chat-text-input').placeholder = 'Message';
  $('btn-cancel-edit').classList.add('hidden');
  $('btn-attach').style.display = 'flex';
}

function sendPayload() {
  const t = $('chat-text-input').value.trim();

  if (editingMsgId) {
    if (t) wsSend({ type: 'edit_message', targetType: activeMode === 'channel' ? 'post' : 'message', targetId: editingMsgId, newText: t, channelId: activeChannelId });
    cancelEdit();
    return;
  }

  if (!t && pendingAttachments.length === 0 && !window.forwardMessageData) return;
  let payload = { text: t, attachments: pendingAttachments, fromId: state.me.userId };
  if (window.forwardMessageData) {
    payload.forwardFromId = window.forwardMessageData.fromId;
    payload.forwardedText = window.forwardMessageData.text || '';
    payload.forwardedAttachments = window.forwardMessageData.attachments || [];
  }

  const tempId = 'temp_' + Date.now();
  const clientMsgId = 'cmsg_' + Date.now() + '_' + Math.floor(Math.random() * 100000);

  const tempMsg = {
    id: tempId,
    clientMsgId: clientMsgId,
    fromId: state.me.userId,
    toId: activeChatId || null,
    groupId: activeGroupId || null,
    text: payload.text,
    attachments: payload.attachments,
    createdAt: Date.now(),
    reactions: {},
    isEdited: false,
    isDeleted: false,
    readBy: [],
    forwardFromId: payload.forwardFromId || null,
    forwardedText: payload.forwardedText || '',
    forwardedAttachments: payload.forwardedAttachments || [],
    replyTo: replyTarget || null,
    isPending: true
  };

  if (activeMode === 'channel') {
    tempMsg.channelId = activeChannelId;
    tempMsg.authorId = state.me.userId;
    state.posts.push(tempMsg);
    wsSend({ type: 'channel_post', channelId: activeChannelId, payload, tempId, clientMsgId, replyTo: replyTarget });
  } else if (activeMode === 'group') {
    state.messages.push(tempMsg);
    wsSend({ type: 'message', groupId: activeGroupId, payload, replyTo: replyTarget, tempId, clientMsgId });
  } else {
    state.messages.push(tempMsg);
    wsSend({ type: 'message', toId: activeChatId, payload, replyTo: replyTarget, tempId, clientMsgId });
  }

  $('chat-text-input').value = '';
  pendingAttachments = [];
  renderAttachmentPreview();
  replyTarget = null; window.forwardMessageData = null; $('reply-bar').classList.add('hidden');

  renderMessages();
  renderHome();
}


let isReconnecting = false;
let pingInterval;
function connectWs() {
  if (ws) {
    ws.onclose = null;
    ws.close();
  }
  ws = new WebSocket(WS_URL);

  ws.onopen = () => { 
    ws.send(JSON.stringify({ type: 'register', userId: state.me.userId })); 
    flushWsQueue(); 
    startHeartbeat();
    if (isReconnecting) { resyncState(); }
    isReconnecting = true;
  };

  ws.onmessage = e => {
    const d = JSON.parse(e.data);
    if (d.type === 'pong') { lastPongAt = Date.now(); return; }

    if (d.type === 'message') {
      smartReplaceOrPush(state.messages, d.tempId, d.message ? d.message.clientMsgId : null, d.message);

      if (!state.users.find(u => u.userId === d.message.fromId) && d.user) {
         state.users.push({ ...d.user, userId: d.message.fromId });
      }

      renderHome();
      if (activeMode === 'chat' || activeMode === 'group') renderMessages();

      if (d.message.groupId) {
        if (!$('view-chat').classList.contains('hidden') && activeMode === 'group' && activeGroupId === d.message.groupId && document.hasFocus()) markAsRead('group', d.message.groupId);
      } else if (d.message.fromId !== state.me.userId && !d.message.toId?.startsWith('channel_')) {
        const isLookingAtChat = !$('view-chat').classList.contains('hidden') && activeMode === 'chat' && activeChatId === d.message.fromId && document.hasFocus();
        if (isLookingAtChat) markAsRead('user', d.message.fromId);
        if (!isLookingAtChat && 'Notification' in window && Notification.permission === 'granted') {
           const sender = state.users.find(u => u.userId === d.message.fromId);
           let nt = d.message.text || 'Photo/File';
           new Notification(sender ? sender.displayName : 'New message', { body: nt });
        }
      }
    }

    if (d.type === 'channel_post') {
      smartReplaceOrPush(state.posts, d.tempId, d.post ? d.post.clientMsgId : null, d.post);

      if (!$('view-chat').classList.contains('hidden') && activeMode === 'channel' && activeChannelId === d.post.channelId && document.hasFocus()) markAsRead('channel', d.post.channelId);
      renderHome();
      if (activeMode === 'channel') renderMessages();
    }

    if (d.type === 'user_status') {
      let u = state.users.find(x => x.userId === d.userId);
      if (u) {
        u.online = d.online;
        u.lastSeen = d.lastSeen;
      } else {
        state.users.push({ userId: d.userId, online: d.online, lastSeen: d.lastSeen });
      }
      renderHome();
      if (activeMode === 'chat' && activeChatId === d.userId) {
         if ($('chat-peer-sub').textContent !== 'typing...') {
           $('chat-peer-sub').textContent = d.online ? 'online' : 'offline';
         }
      }
    }

    if (d.type === 'typing') handleTypingEvent(d);

    if (d.type === 'group_updated') {
      const idx = state.groups.findIndex(g => g.id === d.group.id);
      if (idx >= 0) state.groups[idx] = d.group; else state.groups.push(d.group);
      renderHome();
      if (activeGroupId === d.group.id) openGroup(d.group.id);
      if (activeAdminGroupId === d.group.id) renderAdminList();
    }
    if (d.type === 'message_updated') {
      let list = d.targetType === 'post' ? state.posts : state.messages;
      let idx = list.findIndex(x => x.id === d.msg.id);
      if (idx >= 0) list[idx] = { ...list[idx], ...d.msg };
      renderHome();
      renderMessages();
    }
    if (d.type === 'reaction_update') {
      let list = d.targetType === 'post' ? state.posts : state.messages;
      let item = list.find(x => x.id === d.targetId);
      if (item) item.reactions = d.reactions;
      renderMessages();
    }
    if (d.type === 'channel_updated') {
      const idx = state.channels.findIndex(c => c.id === d.channel.id);
      if (idx >= 0) state.channels[idx] = d.channel; else state.channels.push(d.channel);
      renderHome();
      if (!$('page-explore').classList.contains('hidden')) renderExplore();
      if (activeMode === 'channel' && activeChannelId === d.channel.id) openChannel(d.channel.id);
      if (activeAdminChannelId === d.channel.id) renderAdminList();
    }
    if (d.type === 'messages_read') {
      const list = d.entityType === 'channel' ? state.posts : state.messages;
      d.messageIds.forEach(id => {
        const m = list.find(x => x.id === id);
        if (m) {
          if (!m.readBy) m.readBy = [];
          if (!m.readBy.includes(d.readByUserId)) m.readBy.push(d.readByUserId);
        }
      });
      if (activeMode === 'chat' || activeMode === 'group' || activeMode === 'channel') renderMessages();
      renderHome();
    }
  };

  ws.onclose = () => { 
    stopHeartbeat(); 
    isReconnecting = true; 
    ws = null; 
    setTimeout(connectWs, 2000); 
  };
}

function handleTypingEvent(evt) {
  if (activeMode === 'chat') {
    const peerId = activeChatId;
    if (!peerId || evt.fromId !== peerId || evt.groupId) return;
    const subEl = $('chat-peer-sub');
    if (evt.isTyping) {
      subEl.textContent = 'typing...';
      if (typingTimers[peerId]) clearTimeout(typingTimers[peerId]);
      typingTimers[peerId] = setTimeout(() => { if (subEl.textContent === 'typing...') subEl.textContent = isUserOnline(peerId) ? 'online' : 'offline'; }, 3000);
    } else {
      if (subEl.textContent === 'typing...') subEl.textContent = isUserOnline(peerId) ? 'online' : 'offline';
    }
  } else if (activeMode === 'group') {
    if (evt.groupId !== activeGroupId) return;
    const g = state.groups.find(gr => gr.id === activeGroupId);
    if (!g) return;
    const subEl = $('chat-peer-sub');
    if (evt.isTyping) {
      const u = state.users.find(x => x.userId === evt.fromId);
      subEl.textContent = (u?.displayName || evt.fromId) + ' is typing...';
    } else {
      subEl.textContent = `${g.members.length} members`;
    }
  }
}


let viewedUserId = null;

window.openUserProfile = (uid) => {
  const u = state.users.find(x => x.userId === uid) || (state.me.userId === uid ? state.me : null);
  if (!u) return;
  viewedUserId = uid;
  document.getElementById('user-prof-avatar').src = u.avatar || generateAvatar(u.displayName || u.nick || uid);
  document.getElementById('user-prof-name').textContent = u.displayName || u.nick || uid;
  document.getElementById('user-prof-username').textContent = '@' + (u.userId || uid);
  document.getElementById('user-prof-about').textContent = u.about || '';
  document.getElementById('view-main').classList.add('hidden');
  document.getElementById('view-chat').classList.add('hidden');
  document.getElementById('view-auth').classList.add('hidden');
  document.getElementById('view-user-profile').classList.remove('hidden');
};

window.closeUserProfile = () => {
  document.getElementById('view-user-profile').classList.add('hidden');
  if (!document.getElementById('view-chat').classList.contains('hidden')) {
    document.getElementById('view-chat').classList.remove('hidden');
  } else {
    document.getElementById('view-main').classList.remove('hidden');
  }
};


window.openUserProfileFromHeader = () => {
  if (activeMode === 'chat' && activeChatId) {
    openUserProfile(activeChatId);
  }
};

window.toggleVideo = (e) => {
  e.stopPropagation(); // prevent action menu from opening on video click
  const container = e.currentTarget;
  const vid = container.querySelector('video');
  const btn = container.querySelector('.video-play-btn');

  if (vid.paused) {
    vid.play();
    btn.classList.add('hidden-btn'); // we can fade it out or change icon
  } else {
    vid.pause();
    btn.classList.remove('hidden-btn');
  }
};

let mediaRecorder;
let recordedChunks = [];
let recordingInterval;
let recordingSeconds = 0;
let isVideoRecording = false;

window.startRecording = async (video) => {
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: video ? { facingMode: "user" } : false });
    isVideoRecording = video;
    recordedChunks = [];
    mediaRecorder = new MediaRecorder(stream);
    if (video) {
      $('recording-preview-container').classList.remove('hidden');
      $('recording-preview-video').srcObject = stream;
    } else {
      $('recording-preview-container').classList.add('hidden');
    }

    mediaRecorder.ondataavailable = e => {
      if (e.data.size > 0) recordedChunks.push(e.data);
    };

    mediaRecorder.onstop = async () => {
      const mimeType = isVideoRecording ? 'video/webm' : 'audio/webm';
      const blob = new Blob(recordedChunks, { type: mimeType });
      const reader = new FileReader();
      reader.onload = () => {
        if (!isCancelledRecording) {
            pendingAttachments.push({ type: isVideoRecording ? 'video' : 'audio', data: reader.result });
            sendPayload(); // auto send
        }
      };
      reader.readAsDataURL(blob);
      stream.getTracks().forEach(track => track.stop());
      $('recording-preview-container').classList.add('hidden');
      $('recording-preview-video').srcObject = null;
      $('recording-overlay').classList.add('hidden');
      clearInterval(recordingInterval);
    };

    $('recording-overlay').classList.remove('hidden');
    recordingSeconds = 0;
    $('recording-time').textContent = '00:00';

    recordingInterval = setInterval(() => {
      recordingSeconds++;
      const m = String(Math.floor(recordingSeconds / 60)).padStart(2, '0');
      const s = String(recordingSeconds % 60).padStart(2, '0');
      $('recording-time').textContent = `${m}:${s}`;
    }, 1000);

    mediaRecorder.start();
    isCancelledRecording = false;
  } catch (err) {
    alert('Microphone/Camera permission denied or unavailable.');
  }
};

let isCancelledRecording = false;
window.cancelRecording = () => {
  isCancelledRecording = true;
  if (mediaRecorder && mediaRecorder.state !== 'inactive') {
    mediaRecorder.stop();
  } else {
    $('recording-overlay').classList.add('hidden');
    clearInterval(recordingInterval);
    $('recording-preview-container').classList.add('hidden');
    $('recording-preview-video').srcObject = null;
  }
};

window.stopAndSendRecording = () => {
  if (mediaRecorder && mediaRecorder.state !== 'inactive') {
    mediaRecorder.stop();
  }
};


window.initReply = (id) => {
  const list = activeMode === 'channel' ? state.posts : state.messages;
  const msg = list.find(x => x.id === id);
  if (!msg || msg.isDeleted) return;

  replyTarget = { id: msg.id, fromId: msg.fromId, text: msg.text || '' };
  const rt = $('reply-bar');
  rt.classList.remove('hidden');
  $('reply-author').textContent = msg.fromId === state.me.userId ? 'You' : (state.users.find(u => u.userId === msg.fromId)?.displayName || msg.fromId);
  $('reply-text').textContent = (msg.text || 'Attachment').slice(0, 80);
  closeActionMenu();
};

let ptDownX = 0;
let ptDownY = 0;
let ptDownTime = 0;
let longPressTimer = null;
let isSwiping = false;

window.handlePointerDown = (e, id) => {
  if (e.target.closest('.reaction') || e.target.closest('.video-note-container') || e.target.closest('video')) return;
  ptDownX = e.clientX;
  ptDownY = e.clientY;
  ptDownTime = Date.now();
  isSwiping = false;
  e.currentTarget.style.transition = 'none';

  if (e.pointerType === 'touch') {
    longPressTimer = setTimeout(() => {
      if (!isSwiping) {
        if (navigator.vibrate) navigator.vibrate(50);
        showActionMenu({clientX: ptDownX, clientY: ptDownY, target: e.target}, id);
        ptDownTime = 0; 
      }
    }, 500);
  }
};

window.handlePointerMove = (e) => {
  if (!ptDownTime) return;
  const dx = ptDownX - e.clientX;
  const dy = Math.abs(ptDownY - e.clientY);

  if (Math.abs(dx) > 10 || dy > 10) {
    clearTimeout(longPressTimer);
    isSwiping = true;
  }

  if (e.pointerType === 'touch' && dx > 0 && dy < 40) {
     const shift = Math.min(dx, 60);
     e.currentTarget.style.transform = `translateX(${-shift}px)`;
  }
};

let clickTimer = null;
let clickCount = 0;

window.handlePointerUp = (e, id) => {
  if (e.target.closest('.reaction') || e.target.closest('.video-note-container') || e.target.closest('video')) return;
  clearTimeout(longPressTimer);

  e.currentTarget.style.transition = 'transform 0.2s ease-out';
  e.currentTarget.style.transform = '';

  if (!ptDownTime) return;
  const dx = ptDownX - e.clientX;
  const dy = Math.abs(ptDownY - e.clientY);
  ptDownTime = 0;

  if (e.pointerType === 'mouse') {
    if (e.button === 0 && dx < 10 && dy < 10) {
      clickCount++;
      if (clickCount === 1) {
        clickTimer = setTimeout(() => {
          clickCount = 0;
          initReply(id); // Single click -> Reply
        }, 250);
      } else if (clickCount === 2) {
        clearTimeout(clickTimer);
        clickCount = 0;
        showActionMenu(e, id); // Double click -> Action Menu (Forward/React)
      }
    }
    return;
  }

  if (e.pointerType === 'touch' && isSwiping && dx > 40 && dy < 40) {
    initReply(id); // Swipe left -> Reply
    if (navigator.vibrate) navigator.vibrate(50);
  }
};

window.handlePointerCancel = (e) => {
  clearTimeout(longPressTimer);
  if (e.currentTarget) {
    e.currentTarget.style.transition = 'transform 0.2s ease-out';
    e.currentTarget.style.transform = '';
  }
  ptDownTime = 0;
};

window.handleContextMenu = (e, id) => {
  e.preventDefault();
  if (e.pointerType === 'mouse' || !e.pointerType) {
    showActionMenu(e, id);
  } else if (e.pointerType === 'touch') {
    showActionMenu({clientX: e.clientX, clientY: e.clientY, target: e.target}, id);
  }
};


window.forwardMessageData = null;
window.initForward = () => {
  const list = activeMode === 'channel' ? state.posts : state.messages;
  const msg = list.find(x => x.id === targetReactId);
  if (!msg) return;
  window.forwardMessageData = msg;
  closeActionMenu();
  renderForwardList();
  $('forward-modal').classList.remove('hidden');
};

window.closeForwardModal = () => {
  $('forward-modal').classList.add('hidden');
};

window.performForward = (type, id) => {
  closeForwardModal();
  openItem(type, id);
};

window.renderForwardList = () => {
  let items = [];
  items.push({ id: '', type: 'global', name: 'Global Chat', avatar: generateAvatar('Global'), sub: 'Public space' });

  const peerMap = new Map();
  state.messages.forEach(m => {
    if (m.groupId) return;
    let peerId = m.toId ? (m.fromId === state.me.userId ? m.toId : m.fromId) : '';
    if (!peerMap.has(peerId)) peerMap.set(peerId, true);
  });
  peerMap.forEach((_, peerId) => {
    if (peerId !== '') {
      let u = state.users.find(x => x.userId === peerId);
      if (u) items.push({ id: peerId, type: 'user', name: u.displayName, avatar: u.avatar || generateAvatar(u.displayName), sub: '@' + u.userId });
    }
  });

  state.groups.forEach(g => {
    items.push({ id: g.id, type: 'group', name: g.name, avatar: g.avatar || generateAvatar(g.name), sub: 'Group' });
  });

  state.channels.forEach(c => {
    if (c.subscribers && c.subscribers.includes(state.me.userId)) {
      items.push({ id: c.id, type: 'channel', name: c.name, avatar: c.avatar || generateAvatar(c.name), sub: 'Channel' });
    }
  });

  $('forward-list').innerHTML = items.map(i => `
    <div class="item" onclick="performForward('${i.type}', '${i.id}')">
      <img src="${i.avatar}">
      <div class="item-info">
        <div class="item-name">${i.name}</div>
        <div class="item-sub">${i.sub}</div>
      </div>
    </div>
  `).join('');
};


window.closeActionMenu = () => {
  $('action-menu').classList.add('hidden');
  if ($('action-menu-backdrop')) $('action-menu-backdrop').classList.add('hidden');
};

let activeAdminTab = 'subs';
window.switchAdminTab = (tab) => {
  activeAdminTab = tab;
  renderAdminList();
};

window.kickFromChannel = (uid) => {
  if (ws && activeAdminChannelId) wsSend({ type: 'remove_subscriber', channelId: activeAdminChannelId, targetId: uid });
};


window.openImageViewer = (src) => {
  $('image-viewer-img').src = src;
  $('image-viewer').classList.remove('hidden');
  $('image-viewer').style.display = 'flex'; // override class logic
};
window.closeImageViewer = () => {
  $('image-viewer').classList.add('hidden');
  $('image-viewer').style.display = 'none';
  $('image-viewer-img').src = '';
};


function requestNotificationPermission() {
  if ('Notification' in window && Notification.permission === 'default') {
    Notification.requestPermission();
  }
}
document.addEventListener('click', requestNotificationPermission, { once: true });


window.addEventListener('focus', () => {
  if (!$('view-chat').classList.contains('hidden')) {
    if (activeMode === 'chat' && activeChatId) markAsRead('user', activeChatId);
    if (activeMode === 'group' && activeGroupId) markAsRead('group', activeGroupId);
    if (activeMode === 'channel' && activeChannelId) markAsRead('channel', activeChannelId);
  }
});
