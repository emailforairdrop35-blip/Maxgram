const $ = id => document.getElementById(id);

// Ensure we use the correct API and WS endpoints when hosted
const protocol = window.location.protocol === 'https:' ? 'https:' : 'http:';
const wsProtocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
const host = window.location.host;

const API_BASE = `${protocol}//${host}`;
const WS_URL = `${wsProtocol}//${host}`;

let ws, state = { me: null, users: [], messages: [], channels: [], posts: [] };
let activeChatId = null; 
let activeChannelId = null; 
let activeMode = 'chat';

let pendingAttachments = [];
let editingMsgId = null;
let targetReactId = null;
let activeAdminChannelId = null;

// Colors for default avatars
const avatarColors = ['#e17076', '#faa774', '#a695e7', '#7bc862', '#6ec9cb', '#65aadd', '#ee7aae'];

let isLoginMode = true;

// Ensure DOM elements exist before assigning events
document.addEventListener("DOMContentLoaded", () => {
  $('tab-login').onclick = () => { isLoginMode = true; $('tab-login').classList.add('active'); $('tab-register').classList.remove('active'); $('auth-btn').textContent = 'Log in'; };
  $('tab-register').onclick = () => { isLoginMode = false; $('tab-register').classList.add('active'); $('tab-login').classList.remove('active'); $('auth-btn').textContent = 'Sign up'; };

  $('auth-btn').onclick = async () => {
    const nick = $('auth-nick').value.trim(); const password = $('auth-password').value;
    if(!nick || !password) return $('auth-error').textContent = 'Empty fields';
    const data = await api(isLoginMode ? '/api/login' : '/api/register', {nick, password});
    if(data.error) return $('auth-error').textContent = data.error;
    localStorage.setItem('token', data.token); initApp();
  };

  $('nav-home').onclick=()=>nav('home'); 
  $('nav-explore').onclick=()=>nav('explore'); 
  $('nav-profile').onclick=()=>nav('profile');

  $('search-input').oninput = renderHome;
  $('explore-input').oninput = renderExplore;

  $('fab-create').onclick = () => {
    const name = prompt("Channel name:");
    if(name && ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: 'create_channel', name, avatar: generateAvatar(name) }));
    } else if (!ws || ws.readyState !== WebSocket.OPEN) {
      alert("No connection to server. Try again in a moment.");
    }
  };

  $('prof-avatar-input').onchange = (e) => {
    const f = e.target.files[0]; if(!f) return;
    const r = new FileReader(); r.onload = () => $('prof-avatar-img').src = r.result; r.readAsDataURL(f);
  };

  $('btn-save-profile').onclick = async () => {
    const res = await api('/api/profile', { token: localStorage.getItem('token'), displayName: $('prof-name').value, desiredId: $('prof-id').value, avatar: $('prof-avatar-img').src });
    if(res.error) { alert(res.error); } 
    else { alert('Saved! Re-syncing...'); initApp(); }
  };

  $('btn-logout').onclick = () => { localStorage.removeItem('token'); if(ws) ws.close(); showView('auth'); };

  $('btn-chat-back').onclick = () => showView('main');

  $('btn-channel-leave').onclick = () => {
    if(confirm("Leave this channel?") && ws && activeChannelId) {
      ws.send(JSON.stringify({ type: 'leave_channel', channelId: activeChannelId }));
      showView('main');
    }
  };

  $('btn-channel-admin').onclick = () => {
    activeAdminChannelId = activeChannelId;
    $('admin-modal').classList.remove('hidden');
    renderAdminList();
  };

  $('btn-attach').onclick = () => $('chat-file-input').click();
  $('chat-file-input').onchange = async (e) => {
    const files = Array.from(e.target.files).slice(0, 10 - pendingAttachments.length);
    for(let f of files) {
      const r = new FileReader();
      const data = await new Promise(res => { r.onload = () => res(r.result); r.readAsDataURL(f); });
      pendingAttachments.push({ type: f.type.startsWith('video') ? 'video' : 'image', data });
    }
    renderAttachmentPreview();
    $('chat-file-input').value = '';
  };

  $('btn-cancel-edit').onclick = cancelEdit;
  $('btn-send').onclick = sendPayload;
  $('chat-text-input').onkeypress = (e) => { if(e.key==='Enter') sendPayload(); };

  document.addEventListener('click', (e) => {
    if(!e.target.closest('#action-menu') && !e.target.closest('.msg-bubble')) {
       const mnu = $('action-menu');
       if(mnu) mnu.classList.add('hidden');
    }
  });

  // Start app
  initApp();
});

function generateAvatar(text) {
  const char = (text || 'U').charAt(0).toUpperCase();
  const colorIndex = char.charCodeAt(0) % avatarColors.length;
  const bgColor = avatarColors[colorIndex];

  const c = document.createElement('canvas'); c.width = 100; c.height = 100;
  const ctx = c.getContext('2d');
  ctx.fillStyle = bgColor; ctx.fillRect(0,0,100,100);
  ctx.fillStyle = '#ffffff'; ctx.font = 'bold 44px sans-serif'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  ctx.fillText(char, 50, 54);
  return c.toDataURL();
}

async function api(path, body) {
  try {
    const req = { method: body ? 'POST' : 'GET', headers: {} };
    if(body) { req.headers['Content-Type']='application/json'; req.body = JSON.stringify(body); }
    const res = await fetch(API_BASE + path, req); 
    return await res.json();
  } catch (err) {
    console.error("API error:", err);
    return { error: "Network error. Server might be down." };
  }
}

async function initApp() {
  const token = localStorage.getItem('token');
  if(!token) return showView('auth');
  const data = await api('/api/sync?token='+token);
  if(data.error) return showView('auth');
  state = data; 
  if(ws) ws.close();
  showView('main'); 
  renderHome(); 
  connectWs();
}

function showView(v) {
  $('view-auth').classList.add('hidden'); $('view-main').classList.add('hidden'); $('view-chat').classList.add('hidden');
  $('view-'+v).classList.remove('hidden');
  if(v==='main') nav('home');
}

function nav(p) {
  $('page-home').classList.add('hidden'); $('page-explore').classList.add('hidden'); $('page-profile').classList.add('hidden');
  $('page-'+p).classList.remove('hidden');
  $('nav-home').classList.remove('active'); $('nav-explore').classList.remove('active'); $('nav-profile').classList.remove('active');
  $('nav-'+p).classList.add('active');
  if(p==='home') renderHome(); if(p==='explore') renderExplore(); if(p==='profile') renderProfile();
}

function renderHome() {
  const q = $('search-input').value.toLowerCase();
  let items = [];

  items.push({
    id: '', type: 'user', name: 'Global Chat', avatar: generateAvatar('Global'),
    sub: 'Public space', time: 0
  });

  const peerMap = new Map();
  state.messages.forEach(m => {
    let peerId = m.fromId === state.me.userId ? m.toId : m.fromId;
    if(!peerId) peerId = '';
    if(!peerMap.has(peerId) || peerMap.get(peerId).createdAt < m.createdAt) peerMap.set(peerId, m);
  });

  peerMap.forEach((msg, peerId) => {
    if(peerId === '') {
      items[0].time = msg.createdAt;
      items[0].sub = msg.isDeleted ? 'Deleted message' : (msg.text || (msg.attachments?.length ? 'Photo' : 'Message'));
      return;
    }
    let u = state.users.find(x => x.userId === peerId);
    if(u) {
      items.push({
        id: peerId, type: 'user', name: u.displayName, nick: u.nick, avatar: u.avatar || generateAvatar(u.displayName),
        sub: msg.isDeleted ? 'Deleted message' : (msg.text || (msg.attachments?.length ? 'Photo' : 'Message')),
        time: msg.createdAt
      });
    }
  });

  if(q) {
    state.users.forEach(u => {
      if(u.userId !== state.me.userId && !peerMap.has(u.userId)) {
        items.push({ 
          id: u.userId, type: 'user', name: u.displayName, nick: u.nick, 
          avatar: u.avatar || generateAvatar(u.displayName), 
          sub: '@' + u.userId, time: 0 
        });
      }
    });
  }

  const chanMap = new Map();
  state.posts.forEach(p => {
    if(!chanMap.has(p.channelId) || chanMap.get(p.channelId).createdAt < p.createdAt) chanMap.set(p.channelId, p);
  });

  state.channels.forEach(c => {
    const isSubbed = c.subscribers && c.subscribers.includes(state.me.userId);
    if(isSubbed) {
      const latest = chanMap.get(c.id);
      items.push({
        id: c.id, type: 'channel', name: c.name, avatar: c.avatar || generateAvatar(c.name),
        sub: latest ? (latest.isDeleted ? 'Deleted message' : (latest.text || 'Post')) : 'Channel',
        time: latest ? latest.createdAt : c.createdAt, isChannel: true
      });
    }
  });

  if(q) {
    items = items.filter(i => 
      (i.name && i.name.toLowerCase().includes(q)) || 
      (i.nick && i.nick.toLowerCase().includes(q)) || 
      (i.id && i.id.toLowerCase().includes(q))
    );
  }
  items.sort((a,b) => b.time - a.time);

  $('chat-list').innerHTML = items.map(i => {
    let timeStr = i.time ? new Date(i.time).toLocaleTimeString([], {hour: '2-digit', minute:'2-digit'}) : '';
    let icon = i.isChannel ? '📢 ' : '';
    return `
      <div class="item" onclick="openItem('${i.type}', '${i.id}')">
        <img src="${i.avatar}">
        <div class="item-info"><div class="item-name">${icon}${i.name}</div><div class="item-sub">${i.sub}</div></div>
        <div class="item-meta">${timeStr}</div>
      </div>
    `;
  }).join('');
}

function renderExplore() {
  const q = $('explore-input').value.toLowerCase();
  let items = state.channels;
  if(q) items = items.filter(i => i.name.toLowerCase().includes(q));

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
  if(type === 'user') openChat(id);
  if(type === 'channel') openChannel(id);
};

function renderProfile() {
  $('prof-avatar-img').src = state.me.avatar || generateAvatar(state.me.displayName);
  $('prof-name').value = state.me.displayName;
  $('prof-id').value = state.me.userId;
}

function openChat(peerId) {
  activeMode = 'chat'; activeChatId = peerId;
  const u = peerId ? state.users.find(x=>x.userId===peerId) : null;
  $('chat-peer-name').textContent = u ? u.displayName : 'Global Chat';
  $('chat-peer-sub').textContent = u ? ('@' + u.userId) : 'Public space';
  $('chat-peer-avatar').src = u ? (u.avatar||generateAvatar(u.displayName)) : generateAvatar('Global');

  $('chat-input-bar').classList.remove('hidden');
  $('join-bar').classList.add('hidden');
  $('btn-channel-admin').classList.add('hidden');
  $('btn-channel-leave').classList.add('hidden');

  cancelEdit();
  showView('chat'); renderMessages();
}

function openChannel(chanId) {
  activeMode = 'channel'; activeChannelId = chanId;
  const c = state.channels.find(x=>x.id===chanId);
  if(!c.subscribers) c.subscribers = [c.ownerId];

  $('chat-peer-name').textContent = c.name;
  const subCount = c.subscribers.length;
  $('chat-peer-sub').textContent = subCount + (subCount === 1 ? ' subscriber' : ' subscribers');
  $('chat-peer-avatar').src = c.avatar || generateAvatar(c.name);

  const isOwner = c.ownerId === state.me.userId;
  const isAdmin = c.admins && c.admins.includes(state.me.userId);
  const isSubscribed = c.subscribers.includes(state.me.userId);

  $('btn-channel-admin').classList.toggle('hidden', !isOwner);
  $('btn-channel-leave').classList.toggle('hidden', !(isSubscribed && !isOwner));

  if (!isSubscribed) {
     $('chat-input-bar').classList.add('hidden');
     $('join-bar').classList.remove('hidden');
  } else {
     $('join-bar').classList.add('hidden');
     if (isOwner || isAdmin) {
         $('chat-input-bar').classList.remove('hidden');
     } else {
         $('chat-input-bar').classList.add('hidden');
     }
  }

  cancelEdit();
  showView('chat'); renderMessages();
}

window.joinChannel = () => {
  if(ws && activeChannelId) ws.send(JSON.stringify({ type: 'join_channel', channelId: activeChannelId }));
};

window.closeAdminModal = () => { $('admin-modal').classList.add('hidden'); activeAdminChannelId = null; };

window.renderAdminList = () => {
  if(!activeAdminChannelId) return;
  const chan = state.channels.find(c => c.id === activeAdminChannelId);
  if(!chan) return closeAdminModal();

  const admins = chan.admins || [];
  if(admins.length === 0) {
    $('admin-list').innerHTML = '<div style="color:var(--sub-text); text-align:center; padding: 10px;">No admins yet</div>';
  } else {
    $('admin-list').innerHTML = admins.map(adminId => `
      <div class="admin-item">
        <span>${adminId}</span>
        <button class="btn-icon text-danger" onclick="removeAdmin('${adminId}')">✖</button>
      </div>
    `).join('');
  }
};

window.addAdmin = () => {
  const uid = $('new-admin-id').value.trim();
  if(uid && ws && activeAdminChannelId) {
    ws.send(JSON.stringify({ type: 'add_admin', channelId: activeAdminChannelId, adminId: uid }));
    $('new-admin-id').value = '';
  }
};

window.removeAdmin = (uid) => {
  if(ws && activeAdminChannelId) ws.send(JSON.stringify({ type: 'remove_admin', channelId: activeAdminChannelId, adminId: uid }));
};

function renderMessages() {
  let list = [];
  if(activeMode === 'chat') {
    list = state.messages.filter(m => activeChatId ? (m.fromId===activeChatId && m.toId===state.me.userId)||(m.fromId===state.me.userId && m.toId===activeChatId) : !m.toId);
  } else {
    list = state.posts.filter(p => p.channelId === activeChannelId);
  }

  $('messages-container').innerHTML = list.map(m => {
    const isSelf = m.fromId === state.me.userId;
    let contentHtml = '';

    if (m.isDeleted) {
      contentHtml = '<div class="msg-deleted">Deleted message</div>';
    } else {
      if(m.text) contentHtml += `<div>${m.text.replace(/</g, "&lt;")}</div>`;
      if(m.attachments && m.attachments.length > 0) {
        contentHtml += `<div class="msg-attachments">`;
        m.attachments.forEach(att => {
          if(att.type === 'image') contentHtml += `<img src="${att.data}">`;
          else contentHtml += `<video controls src="${att.data}"></video>`;
        });
        contentHtml += `</div>`;
      }

      let t = new Date(m.createdAt).toLocaleTimeString([], {hour: '2-digit', minute:'2-digit'});
      contentHtml += `<div class="msg-status">${m.isEdited?'edited ':''}${t}</div><div style="clear:both"></div>`;
    }

    const counts = {}; for(let u in (m.reactions||{})) { let e = m.reactions[u]; counts[e] = (counts[e]||0)+1; }
    let reactHtml = Object.keys(counts).map(e => {
       let mine = m.reactions && m.reactions[state.me.userId] === e;
       return `<span class="reaction ${mine?'mine':''}" onclick="toggleReact(event, '${m.id}','${e}')">${e} ${counts[e]}</span>`;
    }).join('');

    const author = (isSelf || activeMode==='channel') ? '' : `<div class="msg-author">${activeMode==='chat' && activeChatId ? '' : (state.users.find(u=>u.userId===m.fromId)?.displayName || m.fromId)}</div>`;

    return `<div class="msg-row ${isSelf?'self':'other'}">
              <div class="msg-bubble" onclick="showActionMenu(event, '${m.id}')">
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
  if(pendingAttachments.length === 0) { bar.classList.add('hidden'); bar.innerHTML = ''; return; }
  bar.classList.remove('hidden');
  bar.innerHTML = pendingAttachments.map((a, i) => `
    <div class="att-preview-item">
      ${a.type==='image' ? `<img src="${a.data}">` : `<video src="${a.data}"></video>`}
      <div class="att-remove" onclick="removeAttachment(${i})">✖</div>
    </div>
  `).join('');
}

window.removeAttachment = (i) => { pendingAttachments.splice(i, 1); renderAttachmentPreview(); };

function showActionMenu(e, id) {
  if(e.target.classList.contains('reaction')) return;

  targetReactId = id;
  const list = activeMode === 'chat' ? state.messages : state.posts;
  const msg = list.find(x => x.id === id);
  if(!msg || msg.isDeleted) return;

  const mnu = $('action-menu');
  mnu.classList.remove('hidden');

  const phoneRect = $('app-container').getBoundingClientRect();
  let rx = e.clientX - phoneRect.left;
  let ry = e.clientY - phoneRect.top;

  if (rx > phoneRect.width - 200) rx = phoneRect.width - 200;
  if (ry < 150) ry = 150;

  mnu.style.left = rx + 'px';
  mnu.style.top = (ry - 30) + 'px';

  const isSelf = msg.fromId === state.me.userId;
  if(isSelf) {
    $('owner-actions').classList.remove('hidden');
    const canEdit = (Date.now() - msg.createdAt) <= 20 * 60 * 1000;
    $('btn-edit-msg').style.display = canEdit ? 'block' : 'none';
  } else {
    $('owner-actions').classList.add('hidden');
  }
}

window.toggleReact = (e, id, emoji) => { e.stopPropagation(); sendReaction(emoji, id); };
window.sendReaction = (emoji, idOverride) => {
  const id = idOverride || targetReactId;
  if(ws && id) ws.send(JSON.stringify({ type: 'reaction', targetType: activeMode==='chat'?'message':'post', targetId: id, emoji }));
  $('action-menu').classList.add('hidden');
};

window.initEditMessage = () => {
  const list = activeMode === 'chat' ? state.messages : state.posts;
  const msg = list.find(x => x.id === targetReactId);
  if(!msg) return;
  editingMsgId = msg.id;
  $('chat-text-input').value = msg.text || '';
  $('chat-text-input').placeholder = "Editing message...";
  $('btn-cancel-edit').classList.remove('hidden');
  $('btn-attach').style.display = 'none';
  $('action-menu').classList.add('hidden');
};

window.deleteMessage = () => {
  if(confirm("Delete this message?") && ws) {
    ws.send(JSON.stringify({ type: 'delete_message', targetType: activeMode==='chat'?'message':'post', targetId: targetReactId }));
  }
  $('action-menu').classList.add('hidden');
};

function cancelEdit() {
  editingMsgId = null;
  $('chat-text-input').value = '';
  $('chat-text-input').placeholder = "Message";
  $('btn-cancel-edit').classList.add('hidden');
  $('btn-attach').style.display = 'flex';
}

function sendPayload() {
  if(!ws || ws.readyState !== WebSocket.OPEN) {
    console.error("WS not connected");
    return;
  }

  const t = $('chat-text-input').value.trim();

  if (editingMsgId) {
    if(t) ws.send(JSON.stringify({ type: 'edit_message', targetType: activeMode==='chat'?'message':'post', targetId: editingMsgId, newText: t }));
    cancelEdit();
    return;
  }

  if (!t && pendingAttachments.length === 0) return;
  const payload = { text: t, attachments: pendingAttachments, fromId: state.me.userId };

  if(activeMode === 'chat') ws.send(JSON.stringify({ type: 'message', toId: activeChatId, payload }));
  else ws.send(JSON.stringify({ type: 'channel_post', channelId: activeChannelId, payload }));

  $('chat-text-input').value = '';
  pendingAttachments = [];
  renderAttachmentPreview();
}

function connectWs() {
  if(ws) ws.close();
  ws = new WebSocket(WS_URL);

  ws.onopen = () => {
    console.log("WebSocket connected");
    ws.send(JSON.stringify({ type: 'register', userId: state.me.userId }));
  };

  ws.onmessage = (e) => {
    const d = JSON.parse(e.data);
    if(d.type === 'message') { 
      state.messages.push(d.message); 
      if(!state.users.find(u=>u.userId===d.message.fromId) && d.user) state.users.push({...d.user, userId: d.message.fromId}); 
    }
    if(d.type === 'channel_updated') {
      const idx = state.channels.findIndex(c => c.id === d.channel.id);
      if(idx >= 0) state.channels[idx] = d.channel; else state.channels.push(d.channel);

      if(activeChannelId === d.channel.id) {
         openChannel(d.channel.id);
      }
      if(activeAdminChannelId === d.channel.id) renderAdminList();
    }
    if(d.type === 'channel_post') state.posts.push(d.post);
    if(d.type === 'message_updated') {
      let list = d.targetType==='post' ? state.posts : state.messages;
      let idx = list.findIndex(x=>x.id===d.msg.id);
      if(idx >= 0) list[idx] = { ...list[idx], ...d.msg };
    }
    if(d.type === 'reaction_update') {
       let list = d.targetType==='post' ? state.posts : state.messages;
       let item = list.find(x=>x.id===d.targetId);
       if(item) item.reactions = d.reactions;
    }
    renderHome(); 
    if(!$('page-explore').classList.contains('hidden')) renderExplore();
    if(!$('view-chat').classList.contains('hidden')) renderMessages();
  };

  ws.onclose = () => {
    console.log("WebSocket disconnected. Reconnecting...");
    setTimeout(connectWs, 2000);
  };

  ws.onerror = (err) => {
    console.error("WebSocket error:", err);
  };
}
