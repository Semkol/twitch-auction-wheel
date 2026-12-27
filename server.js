require('dotenv').config();
const express = require('express');
const http = require('http');
const path = require('path');
const fs = require('fs');
const WebSocket = require('ws');
const { Server } = require('socket.io');

const { TWITCH_CLIENT_ID, TWITCH_CLIENT_SECRET, TWITCH_CHANNEL = 'semkol', PORT = 3000, ADMIN_PASSWORD } = process.env;
if (!TWITCH_CLIENT_ID || !TWITCH_CLIENT_SECRET) {
  console.error('Заполните TWITCH_CLIENT_ID и TWITCH_CLIENT_SECRET в файле .env');
  process.exit(1);
}
const REDIRECT_URI = process.env.TWITCH_REDIRECT_URI || `http://localhost:${PORT}/auth/callback`;
const DATA_DIR = process.env.DATA_DIR || __dirname;
fs.mkdirSync(DATA_DIR, { recursive: true });
const TOKEN_FILE = process.env.TOKEN_FILE || path.join(DATA_DIR, '.tokens.json');
const STATE_FILE = process.env.STATE_FILE || path.join(DATA_DIR, 'auction-state.json');
const app = express();
const server = http.createServer(app);
const io = new Server(server);
function adminBasicAuth(req, res, next) {
  const header = req.headers.authorization || '';
  const encoded = header.startsWith('Basic ') ? header.slice(6) : '';
  let supplied = '';
  try { supplied = Buffer.from(encoded, 'base64').toString('utf8').split(':').slice(1).join(':'); } catch {}
  if (!ADMIN_PASSWORD) return res.status(503).send('ADMIN_PASSWORD не настроен на сервере.');
  if (supplied !== ADMIN_PASSWORD) {
    res.setHeader('WWW-Authenticate', 'Basic realm="Auction Wheel Admin"');
    return res.status(401).send('Требуется пароль модератора.');
  }
  next();
}
app.use((req, res, next) => {
  if (req.path === '/overlay' || req.path.startsWith('/socket.io/')) return next();
  if (req.path === '/' || req.path === '/index.html' || req.path === '/api/admin/key') return adminBasicAuth(req, res, next);
  next();
});
app.use(express.static(path.join(__dirname, 'public')));
let auctionState = { people: [], eliminated: [] };
try { if (fs.existsSync(STATE_FILE)) auctionState = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')); } catch (e) { console.error('Не удалось загрузить состояние аукциона:', e.message); }
app.get('/overlay', (req, res) => res.sendFile(path.join(__dirname, 'public', 'overlay.html')));
app.get('/music-overlay', (req,res)=>res.sendFile(path.join(__dirname,'public','music-overlay.html')));
io.use((socket, next) => {
  socket.isAdmin = !!ADMIN_PASSWORD && socket.handshake.auth?.adminKey === ADMIN_PASSWORD;
  next();
});
io.on('connection', socket => {
  socket.emit('auction-state', auctionState);
  socket.emit('music-state',{queue:trackQueue,current:currentTrack});
  socket.on('music-next',()=>{if(!socket.isAdmin)return; currentTrack=trackQueue.shift()||null;publishMusic();});
  socket.on('music-add', data=>{ if(!socket.isAdmin)return; const input=String(data?.url||'').trim(); const videoId=getYoutubeId(input); const user=String(data?.user||'').trim().slice(0,40)||'Вручную'; if(!videoId){socket.emit('music-add-error','Не удалось распознать YouTube-ссылку.');return;} trackQueue.push({id:require('crypto').randomUUID(),videoId,url:`https://www.youtube.com/watch?v=${videoId}`,user,input,createdAt:Date.now()}); publishMusic(); socket.emit('music-add-success','Трек добавлен в очередь.'); console.log('Manual track added:',videoId,'by',user); });
  socket.on('music-remove',id=>{if(!socket.isAdmin)return;trackQueue=trackQueue.filter(t=>t.id!==id);publishMusic();});
  socket.on('auction-state-update', state => {
    if (!socket.isAdmin) return;
    if (!state || !Array.isArray(state.people) || !Array.isArray(state.eliminated)) return;
    auctionState = { people: state.people.slice(0, 500), eliminated: state.eliminated.slice(0, 500) };
    try { fs.writeFileSync(STATE_FILE, JSON.stringify(auctionState)); } catch (e) { console.error('Не удалось сохранить состояние:', e.message); }
    socket.broadcast.emit('auction-state', auctionState);
  });
  socket.on('wheel-spin', data => { if (!socket.isAdmin) return; if (data && Number.isFinite(data.delta) && Number.isFinite(data.duration)) socket.broadcast.emit('wheel-spin', data); });
});
app.get('/auth/login', (req, res) => {
  const state = require('crypto').randomBytes(24).toString('hex');
  req.app.locals.oauthState = state;
  const params = new URLSearchParams({
    client_id: TWITCH_CLIENT_ID,
    redirect_uri: REDIRECT_URI,
    response_type: 'code',
    scope: 'user:read:chat channel:read:redemptions',
    state
  });
  res.redirect(`https://id.twitch.tv/oauth2/authorize?${params}`);
});

let accessToken = null;
let refreshToken = null;
let moderatorUserId = null;
let broadcasterUserId = null;
let eventSocket = null;
let twitchConnected = false;
let trackQueue = [];
let currentTrack = null;
function publishMusic(){ io.emit('music-state',{queue:trackQueue,current:currentTrack}); }
function getYoutubeId(input){ try { const raw=String(input||'').trim(); const candidate=raw.match(/https?:\/\/[^\s]+/i)?.[0] || raw; const u=new URL(candidate); const host=u.hostname.replace(/^www\./,''); if(host==='youtu.be') return u.pathname.split('/').filter(Boolean)[0] || null; if(host==='youtube.com' || host==='m.youtube.com') return u.searchParams.get('v') || u.pathname.split('/').filter(Boolean).pop() || null; } catch {} return null; }
let twitchStatusMessage = 'Twitch не подключён';
let reconnecting = false;
function setTwitchStatus(connected, message) {
  twitchConnected = connected;
  twitchStatusMessage = message;
  io.emit('twitch-status', { connected, message });
}

async function helix(url, token = accessToken, options = {}) {
  const response = await fetch(url, { ...options, headers: {
    'Client-Id': TWITCH_CLIENT_ID,
    'Authorization': `Bearer ${token}`,
    ...(options.headers || {})
  }});
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(`Twitch API ${response.status}: ${JSON.stringify(data)}`);
  return data;
}
async function refreshAccessToken() {
  if (!refreshToken) throw new Error('Нет refresh token. Повторно подключите Twitch через кнопку «Подключить Twitch».');
  const response = await fetch('https://id.twitch.tv/oauth2/token', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: refreshToken, client_id: TWITCH_CLIENT_ID, client_secret: TWITCH_CLIENT_SECRET })
  });
  const data = await response.json();
  if (!response.ok) throw new Error(`Не удалось обновить Twitch token: ${JSON.stringify(data)}`);
  accessToken = data.access_token;
  refreshToken = data.refresh_token || refreshToken;
  fs.writeFileSync(TOKEN_FILE, JSON.stringify({ access_token: accessToken, refresh_token: refreshToken, expires_at: Date.now() + data.expires_in * 1000 }, null, 2), { mode: 0o600 });
}
async function restoreTwitchSession() {
  try {
    if (!fs.existsSync(TOKEN_FILE)) return;
    const saved = JSON.parse(fs.readFileSync(TOKEN_FILE, 'utf8'));
    accessToken = saved.access_token;
    refreshToken = saved.refresh_token;
    if (!accessToken || !refreshToken) return;
    if (!saved.expires_at || saved.expires_at < Date.now() + 60000) await refreshAccessToken();
    await getIds();
    connectEventSub();
    console.log(`Восстановлена Twitch-сессия для ${TWITCH_CHANNEL}`);
  } catch (err) {
    console.error('Не удалось восстановить Twitch-сессию:', err.message);
    setTwitchStatus(false, 'Нужно заново подключить Twitch');
  }
}

async function getIds() {
  const me = await helix('https://api.twitch.tv/helix/users');
  moderatorUserId = me.data?.[0]?.id;
  const channel = await helix(`https://api.twitch.tv/helix/users?login=${encodeURIComponent(TWITCH_CHANNEL)}`);
  broadcasterUserId = channel.data?.[0]?.id;
  if (!moderatorUserId || !broadcasterUserId) throw new Error('Не удалось определить ID модератора или канала.');
  if (moderatorUserId !== broadcasterUserId) throw new Error(`Войдите именно под аккаунтом владельца канала ${TWITCH_CHANNEL}.`);
}
async function subscribeToChat(sessionId) {
  console.log('EventSub: registering subscriptions for broadcaster', broadcasterUserId, 'session', sessionId);
  const chatSub = await helix('https://api.twitch.tv/helix/eventsub/subscriptions', accessToken, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      type: 'channel.chat.message', version: '1',
      condition: { broadcaster_user_id: broadcasterUserId, user_id: moderatorUserId },
      transport: { method: 'websocket', session_id: sessionId }
    })
  });
  console.log('EventSub chat subscription response:', JSON.stringify(chatSub));
  const redemptionSub = await helix('https://api.twitch.tv/helix/eventsub/subscriptions', accessToken, { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({ type:'channel.channel_points_custom_reward_redemption.add', version:'1', condition:{broadcaster_user_id:broadcasterUserId}, transport:{method:'websocket',session_id:sessionId} }) });
  console.log('EventSub redemption subscription response:', JSON.stringify(redemptionSub));
  setTwitchStatus(true, `Чат и заказы треков ${TWITCH_CHANNEL} подключены`);
  console.log(`EventSub подписка активна: ${TWITCH_CHANNEL}`);
}
function connectEventSub() {
  if (eventSocket && eventSocket.readyState === WebSocket.OPEN) return;
  eventSocket = new WebSocket('wss://eventsub.wss.twitch.tv/ws');
  eventSocket.on('message', async raw => {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch { return; }
    const type = msg.metadata?.message_type;
    if (type === 'session_welcome') {
      const sessionId = msg.payload?.session?.id;
      try { await subscribeToChat(sessionId); }
      catch (err) {
        console.error(err.message);
        setTwitchStatus(false, err.message);
      }
    } else if (type === 'notification') {
      console.log('EventSub notification received:', msg.metadata?.subscription_type, JSON.stringify(msg.payload?.event));
      if (msg.metadata?.subscription_type === 'channel.channel_points_custom_reward_redemption.add') {
        const event = msg.payload?.event;
        const input = String(event?.user_input || '').trim();
        const videoId = getYoutubeId(input);
        console.log('Channel points redemption received:', JSON.stringify({ reward: event?.reward?.title, user: event?.user_name, input, videoId }));
        if (videoId) {
          trackQueue.push({ id: require('crypto').randomUUID(), videoId, url: `https://www.youtube.com/watch?v=${videoId}`, user: event?.user_name || 'Зритель', input, createdAt: Date.now() });
          publishMusic();
          console.log('YouTube track added to queue:', videoId);
        } else {
          console.log('Redemption ignored: no valid YouTube URL in user input.');
        }
      }
      if (msg.metadata?.subscription_type === 'channel.chat.message') {
        const event = msg.payload?.event;
        const chatText = (event?.message?.text || '').trim();
        console.log('Twitch chat message received:', event?.chatter_user_name, chatText);
        if (chatText.toLowerCase() === '!лысыйдайголд') {
          const username = String(event.chatter_user_name || '').trim().replace(/^@/, '');
          const exists = [...auctionState.people, ...auctionState.eliminated].some(name => String(name).toLowerCase() === username.toLowerCase());
          if (username && !exists) {
            auctionState = { ...auctionState, people: [...auctionState.people, username].slice(0, 500) };
            try { fs.writeFileSync(STATE_FILE, JSON.stringify(auctionState)); }
            catch (err) { console.error('Не удалось сохранить участника из чата:', err.message); }
            io.emit('auction-state', auctionState);
            console.log('Участник добавлен из Twitch-чата:', username);
          } else if (username) {
            console.log('Повторная команда участника пропущена:', username);
          }
        }
      }
    } else if (type === 'session_reconnect') {
      const url = msg.payload?.session?.reconnect_url;
      if (url) {
        const next = new WebSocket(url);
        next.on('message', data => {
          // Twitch migrates the session; reconnecting the standard endpoint is a safe fallback.
          try {
            const parsed = JSON.parse(data.toString());
            if (parsed.metadata?.message_type === 'session_welcome') {
              eventSocket = next;
              subscribeToChat(parsed.payload.session.id).catch(e => console.error(e.message));
            }
          } catch {}
        });
      }
    } else if (type === 'revocation') {
      setTwitchStatus(false, 'Twitch отозвал подписку на чат.');
    }
  });
  eventSocket.on('open', () => setTwitchStatus(false, 'Соединяемся с Twitch…'));
  eventSocket.on('close', () => {
    setTwitchStatus(false, 'Соединение с Twitch закрыто. Перезапустите сервер.');
  });
  eventSocket.on('error', err => console.error('EventSub WebSocket:', err.message));
}

app.get('/auth/callback', async (req, res) => {
  if (!req.query.state || req.query.state !== req.app.locals.oauthState) return res.status(400).send('OAuth state не совпал. Вернитесь на главную и попробуйте снова.');
  if (req.query.error) return res.status(400).send(`Twitch отказал в авторизации: ${req.query.error}`);
  try {
    const tokenResponse = await fetch('https://id.twitch.tv/oauth2/token', {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: TWITCH_CLIENT_ID, client_secret: TWITCH_CLIENT_SECRET, code: req.query.code, grant_type: 'authorization_code', redirect_uri: REDIRECT_URI })
    });
    const tokens = await tokenResponse.json();
    if (!tokenResponse.ok) throw new Error(JSON.stringify(tokens));
    accessToken = tokens.access_token;
    refreshToken = tokens.refresh_token;
    fs.writeFileSync(TOKEN_FILE, JSON.stringify({ access_token: accessToken, refresh_token: refreshToken, expires_at: Date.now() + tokens.expires_in * 1000 }, null, 2), { mode: 0o600 });
    await getIds();
    connectEventSub();
    res.send('<h2>Авторизация Twitch успешна!</h2><p>Можно вернуться на вкладку с колесом. Окно можно закрыть.</p><a href="/">Открыть колесо</a>');
  } catch (err) {
    console.error(err);
    res.status(500).send(`Ошибка подключения: ${err.message}`);
  }
});
app.get('/api/admin/key', adminBasicAuth, (req, res) => res.json({ adminKey: ADMIN_PASSWORD }));
app.get('/api/status', (req, res) => res.json({ authorized: !!accessToken, connected: twitchConnected, message: twitchStatusMessage, channel: TWITCH_CHANNEL }));
app.get('/api/connect', (req, res) => res.redirect('/auth/login'));

server.listen(Number(PORT), '0.0.0.0', () => {
  console.log(`Колесо запущено на порту ${PORT}`);
  console.log(`OAuth Redirect URL: ${REDIRECT_URI}`);
  restoreTwitchSession();
});
