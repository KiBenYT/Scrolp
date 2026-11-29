'use strict';

require('dotenv').config();

const express = require('express');
const cors = require('cors');
const multer = require('multer');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

// ============================================================================
// CONFIGURAÇÕES PRINCIPAIS (Wispbyte / Local / Produção)
// ============================================================================
const PORT = process.env.PORT || 3000;
const ADMIN_KEY = process.env.ADMIN_KEY || 'scrolp-admin-secret-2026';
const MAX_VIDEO_DURATION_SEC = 120;
const MAX_VIDEO_FILE_BYTES = 120 * 1024 * 1024; // 120 MB
const MAX_AVATAR_FILE_BYTES = 5 * 1024 * 1024;   // 5 MB

const ROOT_DIR = __dirname;
const DATA_DIR = path.join(ROOT_DIR, 'data');
const UPLOADS_DIR = path.join(ROOT_DIR, 'uploads');
const VIDEOS_DIR = path.join(UPLOADS_DIR, 'videos');
const AVATARS_DIR = path.join(UPLOADS_DIR, 'avatars');
const DB_FILE = path.join(DATA_DIR, 'db.json');

// Garante a existência das pastas obrigatórias ao iniciar
for (const dir of [DATA_DIR, UPLOADS_DIR, VIDEOS_DIR, AVATARS_DIR]) {
  fs.mkdirSync(dir, { recursive: true });
}

// ============================================================================
// PERSISTÊNCIA LOCAL (JSON atômico em /data/db.json)
// ============================================================================
const DEFAULT_DB = {
  users: [],
  sessions: {},
  videos: [],
  follows: [],       // { followerId, followingId, createdAt }
  likes: [],         // { userId, videoId, createdAt }
  saves: [],         // { userId, videoId, createdAt }
  comments: [],      // { id, videoId, userId, text, createdAt }
  commentLikes: [],  // { userId, commentId, createdAt }
  commentReplies: [],// { id, commentId, videoId, userId, text, createdAt }
  messages: [],      // { id, fromId, toId, text, videoId, read, createdAt }
  notifications: [], // { id, type: 'system'|'like'|'comment'|'follow', title, message, targetUserId, actorId, videoId, createdAt, readBy: [] }
};

function loadDb() {
  if (!fs.existsSync(DB_FILE)) {
    const initial = structuredClone(DEFAULT_DB);
    fs.writeFileSync(DB_FILE, JSON.stringify(initial, null, 2), 'utf8');
    return initial;
  }
  try {
    const raw = fs.readFileSync(DB_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    return {
      users: Array.isArray(parsed.users) ? parsed.users : [],
      sessions: parsed.sessions && typeof parsed.sessions === 'object' ? parsed.sessions : {},
      videos: Array.isArray(parsed.videos) ? parsed.videos : [],
      follows: Array.isArray(parsed.follows) ? parsed.follows : [],
      likes: Array.isArray(parsed.likes) ? parsed.likes : [],
      saves: Array.isArray(parsed.saves) ? parsed.saves : [],
      comments: Array.isArray(parsed.comments) ? parsed.comments : [],
      commentLikes: Array.isArray(parsed.commentLikes) ? parsed.commentLikes : [],
      commentReplies: Array.isArray(parsed.commentReplies) ? parsed.commentReplies : [],
      messages: Array.isArray(parsed.messages) ? parsed.messages : [],
      notifications: Array.isArray(parsed.notifications) ? parsed.notifications : [],
    };
  } catch (err) {
    console.error('[DB] Erro ao ler db.json, criando backup e reinicializando:', err.message);
    const backupPath = path.join(DATA_DIR, `db.corrupt.${Date.now()}.json`);
    try { fs.copyFileSync(DB_FILE, backupPath); } catch (_) {}
    const fresh = structuredClone(DEFAULT_DB);
    fs.writeFileSync(DB_FILE, JSON.stringify(fresh, null, 2), 'utf8');
    return fresh;
  }
}

const db = loadDb();

function saveDb() {
  const tmpPath = `${DB_FILE}.${process.pid}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(db, null, 2), 'utf8');
  fs.renameSync(tmpPath, DB_FILE);
}

// ============================================================================
// SEGURANÇA: HASH DE SENHA (scrypt) E TOKENS DE SESSÃO
// ============================================================================
function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${derived}`;
}

function verifyPassword(password, storedHash) {
  const parts = String(storedHash || '').split(':');
  if (parts.length !== 2) return false;
  const [salt, keyHex] = parts;
  const keyBuf = Buffer.from(keyHex, 'hex');
  const derivedBuf = crypto.scryptSync(password, salt, 64);
  if (keyBuf.length !== derivedBuf.length) return false;
  return crypto.timingSafeEqual(keyBuf, derivedBuf);
}

function generateId(prefix = '') {
  return `${prefix}${crypto.randomBytes(8).toString('hex')}`;
}

function createSession(userId) {
  const token = crypto.randomBytes(32).toString('hex');
  db.sessions[token] = {
    userId,
    createdAt: Date.now(),
  };
  saveDb();
  return token;
}

function getAuthUser(req) {
  const authHeader = req.headers.authorization || '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  if (!token) return null;
  const session = db.sessions[token];
  if (!session) return null;
  return db.users.find((u) => u.id === session.userId) || null;
}

function requireAuth(req, res, next) {
  const user = getAuthUser(req);
  if (!user) {
    return res.status(401).json({ error: 'Não autorizado. Faça login para continuar.' });
  }
  req.user = user;
  req.authToken = (req.headers.authorization || '').slice(7).trim();
  next();
}

function optionalAuth(req, _res, next) {
  req.user = getAuthUser(req);
  next();
}

// ============================================================================
// PARSER DE DURAÇÃO DE VÍDEO EM NODE PURO (MP4 / MOV / WEBM)
// ============================================================================
function parseMp4Duration(filePath) {
  const fd = fs.openSync(filePath, 'r');
  try {
    const stat = fs.fstatSync(fd);
    const fileSize = stat.size;
    const headerBuf = Buffer.alloc(16);

    function scanBoxes(start, end) {
      let pos = start;
      while (pos + 8 <= end) {
        const bytesRead = fs.readSync(fd, headerBuf, 0, 8, pos);
        if (bytesRead < 8) break;

        let boxSize = headerBuf.readUInt32BE(0);
        const boxType = headerBuf.toString('ascii', 4, 8);
        let headerLen = 8;

        if (boxSize === 1) {
          if (pos + 16 > end) break;
          fs.readSync(fd, headerBuf, 8, 8, pos + 8);
          const bigSize = Number(headerBuf.readBigUInt64BE(8));
          boxSize = bigSize;
          headerLen = 16;
        } else if (boxSize === 0) {
          boxSize = end - pos;
        }

        if (boxSize < headerLen || pos + boxSize > end) break;

        if (boxType === 'moov') {
          const found = scanBoxes(pos + headerLen, pos + boxSize);
          if (found !== null) return found;
        } else if (boxType === 'mvhd') {
          const payloadSize = Math.min(boxSize - headerLen, 64);
          if (payloadSize >= 20) {
            const mvhd = Buffer.alloc(payloadSize);
            fs.readSync(fd, mvhd, 0, payloadSize, pos + headerLen);
            const version = mvhd.readUInt8(0);
            if (version === 0 && payloadSize >= 20) {
              const timescale = mvhd.readUInt32BE(12);
              const duration = mvhd.readUInt32BE(16);
              if (timescale > 0) return duration / timescale;
            } else if (version === 1 && payloadSize >= 32) {
              const timescale = mvhd.readUInt32BE(20);
              const duration = Number(mvhd.readBigUInt64BE(24));
              if (timescale > 0) return duration / timescale;
            }
          }
        }

        pos += boxSize;
      }
      return null;
    }

    return scanBoxes(0, fileSize);
  } finally {
    fs.closeSync(fd);
  }
}

function readEbmlVint(buf, offset, maskFirstBit = true) {
  if (offset >= buf.length) return null;
  const first = buf[offset];
  if (first === 0) return null;
  let len = 1;
  let mask = 0x80;
  while (len <= 8 && (first & mask) === 0) {
    mask >>= 1;
    len++;
  }
  if (len > 8 || offset + len > buf.length) return null;
  let value = maskFirstBit ? (first & (mask - 1)) : first;
  for (let i = 1; i < len; i++) {
    value = value * 256 + buf[offset + i];
  }
  const allOnes = maskFirstBit && value === Math.pow(2, 7 * len) - 1;
  return { value: allOnes ? null : value, length: len };
}

function parseWebmDuration(filePath) {
  const fd = fs.openSync(filePath, 'r');
  try {
    const stat = fs.fstatSync(fd);
    const readSize = Math.min(stat.size, 2 * 1024 * 1024); // Info geralmente está nos primeiros 2MB
    const buf = Buffer.alloc(readSize);
    fs.readSync(fd, buf, 0, readSize, 0);

    let timecodeScale = 1000000; // padrão Matroska/WebM: 1ms em nanossegundos
    let rawDuration = null;

    function scanEbml(start, end) {
      let pos = start;
      while (pos < end) {
        const idVint = readEbmlVint(buf, pos, false);
        if (!idVint) break;
        pos += idVint.length;
        const sizeVint = readEbmlVint(buf, pos, true);
        if (!sizeVint) break;
        pos += sizeVint.length;

        const elemSize = sizeVint.value === null ? (end - pos) : sizeVint.value;
        const elemEnd = Math.min(end, pos + elemSize);

        // Segment (0x18538067) ou Info (0x1549A966)
        if (idVint.value === 0x18538067 || idVint.value === 0x1549A966) {
          scanEbml(pos, elemEnd);
          if (rawDuration !== null) return;
        } else if (idVint.value === 0x2AD7B1) {
          // TimecodeScale (uint)
          let val = 0;
          for (let i = pos; i < elemEnd; i++) val = val * 256 + buf[i];
          if (val > 0) timecodeScale = val;
        } else if (idVint.value === 0x4489) {
          // Duration (float 4 ou 8 bytes)
          if (elemSize === 4 && pos + 4 <= buf.length) {
            rawDuration = buf.readFloatBE(pos);
          } else if (elemSize === 8 && pos + 8 <= buf.length) {
            rawDuration = buf.readDoubleBE(pos);
          }
        }

        pos = elemEnd;
      }
    }

    scanEbml(0, buf.length);
    if (rawDuration !== null && rawDuration > 0) {
      return (rawDuration * timecodeScale) / 1e9;
    }
    return null;
  } finally {
    fs.closeSync(fd);
  }
}

function inspectVideoDuration(filePath, ext) {
  try {
    if (ext === '.mp4' || ext === '.mov') {
      return parseMp4Duration(filePath);
    }
    if (ext === '.webm') {
      return parseWebmDuration(filePath);
    }
  } catch (err) {
    console.warn('[VideoDuration] Falha ao ler metadados do arquivo:', err.message);
  }
  return null;
}

// ============================================================================
// CONFIGURAÇÃO DO MULTER (UPLOAD REAL EM /uploads)
// ============================================================================
const ALLOWED_VIDEO_EXTS = new Set(['.mp4', '.webm', '.mov']);
const ALLOWED_VIDEO_MIMES = new Set(['video/mp4', 'video/webm', 'video/quicktime']);

const videoStorage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, VIDEOS_DIR),
  filename: (_req, file, cb) => {
    const ext = path.extname(file.originalname || '').toLowerCase();
    cb(null, `vid_${Date.now()}_${crypto.randomBytes(6).toString('hex')}${ext}`);
  },
});

const uploadVideo = multer({
  storage: videoStorage,
  limits: { fileSize: MAX_VIDEO_FILE_BYTES },
  fileFilter: (_req, file, cb) => {
    const ext = path.extname(file.originalname || '').toLowerCase();
    if (!ALLOWED_VIDEO_EXTS.has(ext) || !ALLOWED_VIDEO_MIMES.has(file.mimetype)) {
      return cb(new Error('Formato de vídeo não suportado. Use .mp4, .webm ou .mov.'));
    }
    cb(null, true);
  },
});

const ALLOWED_IMAGE_EXTS = new Set(['.jpg', '.jpeg', '.png', '.webp', '.gif']);
const ALLOWED_IMAGE_MIMES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif']);

const avatarStorage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, AVATARS_DIR),
  filename: (_req, file, cb) => {
    const ext = path.extname(file.originalname || '').toLowerCase();
    cb(null, `av_${Date.now()}_${crypto.randomBytes(6).toString('hex')}${ext}`);
  },
});

const uploadAvatar = multer({
  storage: avatarStorage,
  limits: { fileSize: MAX_AVATAR_FILE_BYTES },
  fileFilter: (_req, file, cb) => {
    const ext = path.extname(file.originalname || '').toLowerCase();
    if (!ALLOWED_IMAGE_EXTS.has(ext) || !ALLOWED_IMAGE_MIMES.has(file.mimetype)) {
      return cb(new Error('Formato de imagem inválido. Use .jpg, .png, .webp ou .gif.'));
    }
    cb(null, true);
  },
});

// ============================================================================
// HELPERS DE DOMÍNIO
// ============================================================================
function isFollowing(followerId, followingId) {
  return db.follows.some((f) => f.followerId === followerId && f.followingId === followingId);
}

function isMutualFollow(userAId, userBId) {
  if (!userAId || !userBId || userAId === userBId) return false;
  return isFollowing(userAId, userBId) && isFollowing(userBId, userAId);
}

function sanitizeUser(user, viewerId = null) {
  if (!user) return null;
  const followersCount = db.follows.filter((f) => f.followingId === user.id).length;
  const followingCount = db.follows.filter((f) => f.followerId === user.id).length;
  const userVideoIds = new Set(db.videos.filter((v) => v.userId === user.id).map((v) => v.id));
  const totalLikes = db.likes.filter((l) => userVideoIds.has(l.videoId)).length;

  return {
    id: user.id,
    username: user.username,
    displayName: user.displayName || user.username,
    bio: user.bio || '',
    avatarUrl: user.avatarUrl || '',
    followersCount,
    followingCount,
    totalLikes,
    isFollowing: viewerId ? isFollowing(viewerId, user.id) : false,
    isMutual: viewerId ? isMutualFollow(viewerId, user.id) : false,
    createdAt: user.createdAt,
  };
}

function formatCommentAuthor(userId) {
  const author = db.users.find((u) => u.id === userId);
  return author
    ? {
        id: author.id,
        username: author.username,
        displayName: author.displayName || author.username,
        avatarUrl: author.avatarUrl || '',
      }
    : {
        id: userId,
        username: 'usuario',
        displayName: 'Usuário',
        avatarUrl: '',
      };
}

function formatCommentReply(reply) {
  return {
    id: reply.id,
    commentId: reply.commentId,
    videoId: reply.videoId,
    text: reply.text,
    createdAt: reply.createdAt,
    author: formatCommentAuthor(reply.userId),
  };
}

function formatComment(comment, viewerId = null) {
  const likesCount = db.commentLikes.filter((cl) => cl.commentId === comment.id).length;
  const isLiked = viewerId
    ? db.commentLikes.some((cl) => cl.commentId === comment.id && cl.userId === viewerId)
    : false;
  const replies = db.commentReplies
    .filter((r) => r.commentId === comment.id)
    .sort((a, b) => a.createdAt - b.createdAt)
    .map(formatCommentReply);

  return {
    id: comment.id,
    videoId: comment.videoId,
    text: comment.text,
    createdAt: comment.createdAt,
    likesCount,
    isLiked,
    repliesCount: replies.length,
    replies,
    author: formatCommentAuthor(comment.userId),
  };
}

function getVideoCommentsCount(videoId) {
  return (
    db.comments.filter((c) => c.videoId === videoId).length +
    db.commentReplies.filter((r) => r.videoId === videoId).length
  );
}

function formatVideo(video, viewerId = null) {
  const author = db.users.find((u) => u.id === video.userId);
  const likesCount = db.likes.filter((l) => l.videoId === video.id).length;
  const commentsCount = getVideoCommentsCount(video.id);
  const savesCount = db.saves.filter((s) => s.videoId === video.id).length;

  return {
    id: video.id,
    userId: video.userId,
    caption: video.caption || '',
    videoUrl: video.videoUrl,
    duration: video.duration,
    sharesCount: video.sharesCount || 0,
    likesCount,
    commentsCount,
    savesCount,
    isLiked: viewerId ? db.likes.some((l) => l.videoId === video.id && l.userId === viewerId) : false,
    isSaved: viewerId ? db.saves.some((s) => s.videoId === video.id && s.userId === viewerId) : false,
    isFollowingAuthor: viewerId ? isFollowing(viewerId, video.userId) : false,
    createdAt: video.createdAt,
    author: author
      ? {
          id: author.id,
          username: author.username,
          displayName: author.displayName || author.username,
          avatarUrl: author.avatarUrl || '',
        }
      : {
          id: video.userId,
          username: 'usuario',
          displayName: 'Usuário',
          avatarUrl: '',
        },
  };
}

function safeUnlink(filePath) {
  if (!filePath) return;
  try {
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
  } catch (_) {}
}

function createInteractionNotification({ type, targetUserId, actorId, videoId = null, title, message }) {
  if (!targetUserId || targetUserId === actorId) return;
  db.notifications.unshift({
    id: generateId('ntf_'),
    type,
    title,
    message,
    targetUserId,
    actorId,
    videoId,
    createdAt: Date.now(),
    readBy: [],
  });
  // Mantém histórico enxuto
  if (db.notifications.length > 2000) {
    db.notifications.length = 2000;
  }
}

// ============================================================================
// APP EXPRESS
// ============================================================================
const app = express();

const corsOptions = {
  origin: '*',
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'x-admin-key'],
  optionsSuccessStatus: 204,
};

app.use(cors(corsOptions));
app.options('*', cors(corsOptions));

app.use(express.json({ limit: '1mb' }));
app.use(express.urlencoded({ extended: true }));

// Servir arquivos de mídia reais (Express static suporta Range requests para <video>)
app.use('/uploads', express.static(UPLOADS_DIR, {
  acceptRanges: true,
  maxAge: '1d',
}));

// Servir apenas as páginas HTML públicas (nunca expor /data, server.js ou .env)
app.get('/', (_req, res) => {
  res.sendFile(path.join(ROOT_DIR, 'index.html'));
});
app.get('/index.html', (_req, res) => {
  res.sendFile(path.join(ROOT_DIR, 'index.html'));
});
app.get('/mobile', (_req, res) => {
  res.sendFile(path.join(ROOT_DIR, 'mobile.html'));
});
app.get('/mobile.html', (_req, res) => {
  res.sendFile(path.join(ROOT_DIR, 'mobile.html'));
});

// ============================================================================
// HEALTH CHECK
// ============================================================================
app.get('/api/health', (_req, res) => {
  res.json({
    ok: true,
    service: 'Scrolp API',
    usersCount: db.users.length,
    videosCount: db.videos.length,
    timestamp: Date.now(),
  });
});

// ============================================================================
// ROTAS DE AUTENTICAÇÃO E PERFIL
// ============================================================================
app.post('/api/auth/register', (req, res) => {
  const rawUsername = String(req.body.username || '').trim();
  const password = String(req.body.password || '');

  const username = rawUsername.replace(/^@+/, '');
  if (!/^[a-zA-Z0-9._]{3,24}$/.test(username)) {
    return res.status(400).json({
      error: 'Username inválido. Use 3 a 24 caracteres (letras, números, ponto ou _).',
    });
  }
  if (password.length < 4 || password.length > 128) {
    return res.status(400).json({
      error: 'A senha deve ter entre 4 e 128 caracteres.',
    });
  }

  const exists = db.users.some((u) => u.username.toLowerCase() === username.toLowerCase());
  if (exists) {
    return res.status(409).json({ error: 'Este nome de usuário já está em uso.' });
  }

  const newUser = {
    id: generateId('usr_'),
    username,
    displayName: username,
    bio: '',
    avatarUrl: '',
    passwordHash: hashPassword(password),
    createdAt: Date.now(),
  };

  db.users.push(newUser);
  const token = createSession(newUser.id);
  saveDb();

  res.status(201).json({
    token,
    user: sanitizeUser(newUser, newUser.id),
  });
});

app.post('/api/auth/login', (req, res) => {
  const rawUsername = String(req.body.username || '').trim().replace(/^@+/, '');
  const password = String(req.body.password || '');

  if (!rawUsername || !password) {
    return res.status(400).json({ error: 'Informe username e senha.' });
  }

  const user = db.users.find((u) => u.username.toLowerCase() === rawUsername.toLowerCase());
  if (!user || !verifyPassword(password, user.passwordHash)) {
    return res.status(401).json({ error: 'Usuário ou senha incorretos.' });
  }

  const token = createSession(user.id);
  res.json({
    token,
    user: sanitizeUser(user, user.id),
  });
});

app.post('/api/auth/logout', requireAuth, (req, res) => {
  delete db.sessions[req.authToken];
  saveDb();
  res.json({ ok: true });
});

app.get('/api/auth/me', requireAuth, (req, res) => {
  res.json({ user: sanitizeUser(req.user, req.user.id) });
});

function handleProfileUpdate(req, res) {
  const user = req.user;
  const { displayName, bio, avatarUrl } = req.body || {};

  if (typeof displayName === 'string') {
    const trimmed = displayName.trim();
    if (!trimmed || trimmed.length > 40) {
      if (req.file) safeUnlink(req.file.path);
      return res.status(400).json({ error: 'Nome de exibição deve ter entre 1 e 40 caracteres.' });
    }
    user.displayName = trimmed;
  }

  if (typeof bio === 'string') {
    const trimmedBio = bio.trim();
    if (trimmedBio.length > 160) {
      if (req.file) safeUnlink(req.file.path);
      return res.status(400).json({ error: 'A bio deve ter no máximo 160 caracteres.' });
    }
    user.bio = trimmedBio;
  }

  if (req.file) {
    // Remove avatar anterior se era um arquivo local em /uploads/avatars
    if (user.avatarUrl && user.avatarUrl.startsWith('/uploads/avatars/')) {
      safeUnlink(path.join(ROOT_DIR, user.avatarUrl));
    }
    user.avatarUrl = `/uploads/avatars/${req.file.filename}`;
  } else if (typeof avatarUrl === 'string') {
    const trimmedUrl = avatarUrl.trim();
    if (trimmedUrl === '') {
      if (user.avatarUrl && user.avatarUrl.startsWith('/uploads/avatars/')) {
        safeUnlink(path.join(ROOT_DIR, user.avatarUrl));
      }
      user.avatarUrl = '';
    } else if (/^https?:\/\/.+/i.test(trimmedUrl) || trimmedUrl.startsWith('/uploads/avatars/')) {
      user.avatarUrl = trimmedUrl;
    } else {
      return res.status(400).json({ error: 'URL de avatar inválida. Use http(s):// ou envie uma imagem.' });
    }
  }

  saveDb();
  res.json({ user: sanitizeUser(user, user.id) });
}

app.put('/api/profile', requireAuth, uploadAvatar.single('avatar'), handleProfileUpdate);
app.patch('/api/profile', requireAuth, uploadAvatar.single('avatar'), handleProfileUpdate);

app.get('/api/users/:id', optionalAuth, (req, res) => {
  const viewerId = req.user ? req.user.id : null;
  const target = db.users.find(
    (u) => u.id === req.params.id || u.username.toLowerCase() === req.params.id.toLowerCase()
  );
  if (!target) {
    return res.status(404).json({ error: 'Usuário não encontrado.' });
  }
  res.json({ user: sanitizeUser(target, viewerId) });
});

app.get('/api/users/:id/videos', optionalAuth, (req, res) => {
  const viewerId = req.user ? req.user.id : null;
  const target = db.users.find(
    (u) => u.id === req.params.id || u.username.toLowerCase() === req.params.id.toLowerCase()
  );
  if (!target) {
    return res.status(404).json({ error: 'Usuário não encontrado.' });
  }

  const tab = req.query.tab === 'saved' ? 'saved' : 'posted';
  let list = [];
  if (tab === 'saved') {
    if (viewerId !== target.id) {
      return res.status(403).json({ error: 'Vídeos salvos são privados deste usuário.' });
    }
    const savedIds = db.saves
      .filter((s) => s.userId === target.id)
      .sort((a, b) => b.createdAt - a.createdAt)
      .map((s) => s.videoId);
    list = savedIds
      .map((vid) => db.videos.find((v) => v.id === vid))
      .filter(Boolean);
  } else {
    list = db.videos
      .filter((v) => v.userId === target.id)
      .sort((a, b) => b.createdAt - a.createdAt);
  }

  res.json({ videos: list.map((v) => formatVideo(v, viewerId)) });
});

app.post('/api/users/:id/follow', requireAuth, (req, res) => {
  const target = db.users.find((u) => u.id === req.params.id);
  if (!target) {
    return res.status(404).json({ error: 'Usuário não encontrado.' });
  }
  if (target.id === req.user.id) {
    return res.status(400).json({ error: 'Você não pode seguir a si mesmo.' });
  }

  const existingIdx = db.follows.findIndex(
    (f) => f.followerId === req.user.id && f.followingId === target.id
  );

  let following;
  if (existingIdx >= 0) {
    db.follows.splice(existingIdx, 1);
    following = false;
  } else {
    db.follows.push({
      followerId: req.user.id,
      followingId: target.id,
      createdAt: Date.now(),
    });
    following = true;

    createInteractionNotification({
      type: 'follow',
      targetUserId: target.id,
      actorId: req.user.id,
      title: 'Novo seguidor',
      message: `@${req.user.username} começou a seguir você.`,
    });
  }

  saveDb();
  const followersCount = db.follows.filter((f) => f.followingId === target.id).length;
  res.json({
    following,
    isMutual: isMutualFollow(req.user.id, target.id),
    followersCount,
  });
});

// ============================================================================
// ROTAS DE VÍDEOS & FEED
// ============================================================================
app.post('/api/videos', requireAuth, uploadVideo.single('video'), (req, res) => {
  if (!req.file) {
    return res.status(400).json({ error: 'Envie um arquivo de vídeo (.mp4, .webm ou .mov).' });
  }

  const ext = path.extname(req.file.originalname || '').toLowerCase();
  const clientDuration = Number(req.body.duration);
  const parsedDuration = inspectVideoDuration(req.file.path, ext);

  let effectiveDuration = parsedDuration;
  if (effectiveDuration === null || !Number.isFinite(effectiveDuration) || effectiveDuration <= 0) {
    if (Number.isFinite(clientDuration) && clientDuration > 0) {
      effectiveDuration = clientDuration;
    } else {
      safeUnlink(req.file.path);
      return res.status(400).json({
        error: 'Não foi possível validar a duração do vídeo. Tente reexportar em MP4/WebM.',
      });
    }
  }

  if (effectiveDuration > MAX_VIDEO_DURATION_SEC) {
    safeUnlink(req.file.path);
    return res.status(400).json({
      error: `O vídeo tem ${Math.ceil(effectiveDuration)}s e excede o limite máximo de ${MAX_VIDEO_DURATION_SEC} segundos.`,
    });
  }

  const caption = String(req.body.caption || '').trim().slice(0, 300);

  const newVideo = {
    id: generateId('vid_'),
    userId: req.user.id,
    caption,
    videoUrl: `/uploads/videos/${req.file.filename}`,
    duration: Math.round(effectiveDuration * 10) / 10,
    sharesCount: 0,
    createdAt: Date.now(),
  };

  db.videos.unshift(newVideo);
  saveDb();

  res.status(201).json({ video: formatVideo(newVideo, req.user.id) });
});

app.get('/api/feed', optionalAuth, (req, res) => {
  const viewerId = req.user ? req.user.id : null;
  const tab = req.query.tab === 'following' ? 'following' : 'foryou';

  let list = [...db.videos];

  if (tab === 'following') {
    if (!viewerId) {
      return res.json({ videos: [], requiresAuth: true });
    }
    const followingIds = new Set(
      db.follows.filter((f) => f.followerId === viewerId).map((f) => f.followingId)
    );
    list = list.filter((v) => followingIds.has(v.userId));
  }

  list.sort((a, b) => b.createdAt - a.createdAt);

  res.json({
    videos: list.map((v) => formatVideo(v, viewerId)),
  });
});

app.get('/api/videos/:id', optionalAuth, (req, res) => {
  const video = db.videos.find((v) => v.id === req.params.id);
  if (!video) {
    return res.status(404).json({ error: 'Vídeo não encontrado.' });
  }
  const viewerId = req.user ? req.user.id : null;
  res.json({ video: formatVideo(video, viewerId) });
});

app.delete('/api/videos/:id', requireAuth, (req, res) => {
  const idx = db.videos.findIndex((v) => v.id === req.params.id);
  if (idx < 0) {
    return res.status(404).json({ error: 'Vídeo não encontrado.' });
  }
  const video = db.videos[idx];
  if (video.userId !== req.user.id) {
    return res.status(403).json({ error: 'Você só pode excluir seus próprios vídeos.' });
  }

  const removedCommentIds = new Set(
    db.comments.filter((c) => c.videoId === video.id).map((c) => c.id)
  );
  db.videos.splice(idx, 1);
  db.likes = db.likes.filter((l) => l.videoId !== video.id);
  db.saves = db.saves.filter((s) => s.videoId !== video.id);
  db.comments = db.comments.filter((c) => c.videoId !== video.id);
  db.commentReplies = db.commentReplies.filter((r) => r.videoId !== video.id);
  db.commentLikes = db.commentLikes.filter((cl) => !removedCommentIds.has(cl.commentId));

  if (video.videoUrl && video.videoUrl.startsWith('/uploads/videos/')) {
    safeUnlink(path.join(ROOT_DIR, video.videoUrl));
  }

  saveDb();
  res.json({ ok: true });
});

app.post('/api/videos/:id/like', requireAuth, (req, res) => {
  const video = db.videos.find((v) => v.id === req.params.id);
  if (!video) return res.status(404).json({ error: 'Vídeo não encontrado.' });

  const idx = db.likes.findIndex((l) => l.videoId === video.id && l.userId === req.user.id);
  let liked;
  if (idx >= 0) {
    db.likes.splice(idx, 1);
    liked = false;
  } else {
    db.likes.push({ userId: req.user.id, videoId: video.id, createdAt: Date.now() });
    liked = true;
    createInteractionNotification({
      type: 'like',
      targetUserId: video.userId,
      actorId: req.user.id,
      videoId: video.id,
      title: 'Nova curtida',
      message: `@${req.user.username} curtiu seu vídeo.`,
    });
  }

  saveDb();
  const likesCount = db.likes.filter((l) => l.videoId === video.id).length;
  res.json({ liked, likesCount });
});

app.post('/api/videos/:id/save', requireAuth, (req, res) => {
  const video = db.videos.find((v) => v.id === req.params.id);
  if (!video) return res.status(404).json({ error: 'Vídeo não encontrado.' });

  const idx = db.saves.findIndex((s) => s.videoId === video.id && s.userId === req.user.id);
  let saved;
  if (idx >= 0) {
    db.saves.splice(idx, 1);
    saved = false;
  } else {
    db.saves.push({ userId: req.user.id, videoId: video.id, createdAt: Date.now() });
    saved = true;
  }

  saveDb();
  const savesCount = db.saves.filter((s) => s.videoId === video.id).length;
  res.json({ saved, savesCount });
});

app.post('/api/videos/:id/share', optionalAuth, (req, res) => {
  const video = db.videos.find((v) => v.id === req.params.id);
  if (!video) return res.status(404).json({ error: 'Vídeo não encontrado.' });

  video.sharesCount = (video.sharesCount || 0) + 1;
  saveDb();
  res.json({ sharesCount: video.sharesCount });
});

app.get('/api/videos/:id/comments', optionalAuth, (req, res) => {
  const video = db.videos.find((v) => v.id === req.params.id);
  if (!video) return res.status(404).json({ error: 'Vídeo não encontrado.' });

  const viewerId = req.user ? req.user.id : null;
  const comments = db.comments
    .filter((c) => c.videoId === video.id)
    .sort((a, b) => b.createdAt - a.createdAt)
    .map((c) => formatComment(c, viewerId));

  res.json({ comments });
});

app.post('/api/videos/:id/comments', requireAuth, (req, res) => {
  const video = db.videos.find((v) => v.id === req.params.id);
  if (!video) return res.status(404).json({ error: 'Vídeo não encontrado.' });

  const text = String(req.body.text || '').trim();
  if (!text || text.length > 300) {
    return res.status(400).json({ error: 'O comentário deve ter entre 1 e 300 caracteres.' });
  }

  const comment = {
    id: generateId('cmt_'),
    videoId: video.id,
    userId: req.user.id,
    text,
    createdAt: Date.now(),
  };

  db.comments.push(comment);
  createInteractionNotification({
    type: 'comment',
    targetUserId: video.userId,
    actorId: req.user.id,
    videoId: video.id,
    title: 'Novo comentário',
    message: `@${req.user.username} comentou: "${text.slice(0, 60)}"`,
  });
  saveDb();

  const commentsCount = getVideoCommentsCount(video.id);
  res.status(201).json({
    comment: formatComment(comment, req.user.id),
    commentsCount,
  });
});

app.post('/api/comments/:commentId/like', requireAuth, (req, res) => {
  const comment = db.comments.find((c) => c.id === req.params.commentId);
  if (!comment) return res.status(404).json({ error: 'Comentário não encontrado.' });

  const idx = db.commentLikes.findIndex(
    (cl) => cl.commentId === comment.id && cl.userId === req.user.id
  );
  let liked;
  if (idx >= 0) {
    db.commentLikes.splice(idx, 1);
    liked = false;
  } else {
    db.commentLikes.push({
      userId: req.user.id,
      commentId: comment.id,
      createdAt: Date.now(),
    });
    liked = true;
    createInteractionNotification({
      type: 'like',
      targetUserId: comment.userId,
      actorId: req.user.id,
      videoId: comment.videoId,
      title: 'Curtida no comentário',
      message: `@${req.user.username} curtiu seu comentário.`,
    });
  }

  saveDb();
  const likesCount = db.commentLikes.filter((cl) => cl.commentId === comment.id).length;
  res.json({ liked, likesCount });
});

app.get('/api/comments/:commentId/replies', optionalAuth, (req, res) => {
  const comment = db.comments.find((c) => c.id === req.params.commentId);
  if (!comment) return res.status(404).json({ error: 'Comentário não encontrado.' });

  const replies = db.commentReplies
    .filter((r) => r.commentId === comment.id)
    .sort((a, b) => a.createdAt - b.createdAt)
    .map(formatCommentReply);

  res.json({ replies, repliesCount: replies.length });
});

app.post('/api/comments/:commentId/replies', requireAuth, (req, res) => {
  const comment = db.comments.find((c) => c.id === req.params.commentId);
  if (!comment) return res.status(404).json({ error: 'Comentário não encontrado.' });

  const text = String(req.body.text || '').trim();
  if (!text || text.length > 300) {
    return res.status(400).json({ error: 'A resposta deve ter entre 1 e 300 caracteres.' });
  }

  const reply = {
    id: generateId('rep_'),
    commentId: comment.id,
    videoId: comment.videoId,
    userId: req.user.id,
    text,
    createdAt: Date.now(),
  };

  db.commentReplies.push(reply);
  createInteractionNotification({
    type: 'comment',
    targetUserId: comment.userId,
    actorId: req.user.id,
    videoId: comment.videoId,
    title: 'Nova resposta',
    message: `@${req.user.username} respondeu ao seu comentário: "${text.slice(0, 60)}"`,
  });
  saveDb();

  const repliesCount = db.commentReplies.filter((r) => r.commentId === comment.id).length;
  const commentsCount = getVideoCommentsCount(comment.videoId);
  res.status(201).json({
    reply: formatCommentReply(reply),
    repliesCount,
    commentsCount,
  });
});

// ============================================================================
// ROTAS DE DMs MÚTUAS
// ============================================================================
function getMutualContacts(userId) {
  const followingIds = db.follows
    .filter((f) => f.followerId === userId)
    .map((f) => f.followingId);

  const mutualUsers = followingIds
    .filter((otherId) => isFollowing(otherId, userId))
    .map((otherId) => db.users.find((u) => u.id === otherId))
    .filter(Boolean);

  return mutualUsers.map((partner) => {
    const convMsgs = db.messages.filter(
      (m) =>
        (m.fromId === userId && m.toId === partner.id) ||
        (m.fromId === partner.id && m.toId === userId)
    );
    convMsgs.sort((a, b) => b.createdAt - a.createdAt);
    const lastMsg = convMsgs[0] || null;
    const unreadCount = convMsgs.filter((m) => m.toId === userId && !m.read).length;

    return {
      user: sanitizeUser(partner, userId),
      lastMessage: lastMsg
        ? {
            id: lastMsg.id,
            text: lastMsg.text,
            hasVideo: Boolean(lastMsg.videoId),
            fromMe: lastMsg.fromId === userId,
            createdAt: lastMsg.createdAt,
          }
        : null,
      unreadCount,
    };
  }).sort((a, b) => {
    const tA = a.lastMessage ? a.lastMessage.createdAt : 0;
    const tB = b.lastMessage ? b.lastMessage.createdAt : 0;
    return tB - tA;
  });
}

function formatDmMessage(msg, viewerId) {
  let sharedVideo = null;
  if (msg.videoId) {
    const vid = db.videos.find((v) => v.id === msg.videoId);
    if (vid) sharedVideo = formatVideo(vid, viewerId);
  }
  return {
    id: msg.id,
    fromId: msg.fromId,
    toId: msg.toId,
    text: msg.text,
    videoId: msg.videoId || null,
    sharedVideo,
    read: Boolean(msg.read),
    createdAt: msg.createdAt,
  };
}

app.get('/api/dms/contacts', requireAuth, (req, res) => {
  res.json({ contacts: getMutualContacts(req.user.id) });
});

app.get('/api/dms/:partnerId', requireAuth, (req, res) => {
  const partner = db.users.find((u) => u.id === req.params.partnerId);
  if (!partner) {
    return res.status(404).json({ error: 'Usuário não encontrado.' });
  }
  if (!isMutualFollow(req.user.id, partner.id)) {
    return res.status(403).json({
      error: 'DMs disponíveis apenas entre usuários que se seguem mutuamente.',
    });
  }

  let updated = false;
  const messages = db.messages
    .filter(
      (m) =>
        (m.fromId === req.user.id && m.toId === partner.id) ||
        (m.fromId === partner.id && m.toId === req.user.id)
    )
    .sort((a, b) => a.createdAt - b.createdAt);

  for (const m of messages) {
    if (m.toId === req.user.id && !m.read) {
      m.read = true;
      updated = true;
    }
  }
  if (updated) saveDb();

  res.json({
    partner: sanitizeUser(partner, req.user.id),
    messages: messages.map((m) => formatDmMessage(m, req.user.id)),
  });
});

app.post('/api/dms/:partnerId', requireAuth, (req, res) => {
  const partner = db.users.find((u) => u.id === req.params.partnerId);
  if (!partner) {
    return res.status(404).json({ error: 'Usuário não encontrado.' });
  }
  if (!isMutualFollow(req.user.id, partner.id)) {
    return res.status(403).json({
      error: 'Você só pode enviar mensagens para usuários que também seguem você.',
    });
  }

  const text = String(req.body.text || '').trim().slice(0, 1000);
  const videoId = req.body.videoId ? String(req.body.videoId).trim() : null;

  if (!text && !videoId) {
    return res.status(400).json({ error: 'Escreva uma mensagem ou selecione um vídeo para enviar.' });
  }

  if (videoId) {
    const vid = db.videos.find((v) => v.id === videoId);
    if (!vid) {
      return res.status(404).json({ error: 'Vídeo compartilhado não encontrado.' });
    }
    vid.sharesCount = (vid.sharesCount || 0) + 1;
  }

  const msg = {
    id: generateId('msg_'),
    fromId: req.user.id,
    toId: partner.id,
    text,
    videoId,
    read: false,
    createdAt: Date.now(),
  };

  db.messages.push(msg);
  saveDb();

  res.status(201).json({
    message: formatDmMessage(msg, req.user.id),
  });
});

// ============================================================================
// ROTAS DE NOTIFICAÇÕES & BROADCAST ADMIN
// ============================================================================
app.get('/api/notifications', requireAuth, (req, res) => {
  const userId = req.user.id;
  const items = db.notifications
    .filter((n) => n.type === 'system' || n.targetUserId === userId)
    .sort((a, b) => b.createdAt - a.createdAt)
    .slice(0, 100)
    .map((n) => {
      const actor = n.actorId ? db.users.find((u) => u.id === n.actorId) : null;
      return {
        id: n.id,
        type: n.type,
        title: n.title,
        message: n.message,
        videoId: n.videoId || null,
        read: Array.isArray(n.readBy) ? n.readBy.includes(userId) : false,
        createdAt: n.createdAt,
        actor: actor
          ? {
              id: actor.id,
              username: actor.username,
              displayName: actor.displayName || actor.username,
              avatarUrl: actor.avatarUrl || '',
            }
          : null,
      };
    });

  const unreadCount = items.filter((i) => !i.read).length;
  res.json({ notifications: items, unreadCount });
});

app.post('/api/notifications/read', requireAuth, (req, res) => {
  const userId = req.user.id;
  let changed = false;
  for (const n of db.notifications) {
    if (n.type === 'system' || n.targetUserId === userId) {
      if (!Array.isArray(n.readBy)) n.readBy = [];
      if (!n.readBy.includes(userId)) {
        n.readBy.push(userId);
        changed = true;
      }
    }
  }
  if (changed) saveDb();
  res.json({ ok: true });
});

app.post('/api/admin/broadcast', (req, res) => {
  const bearer = (req.headers.authorization || '').startsWith('Bearer ')
    ? req.headers.authorization.slice(7).trim()
    : '';
  const providedKey = String(req.headers['x-admin-key'] || bearer || req.body.adminKey || '').trim();

  const expectedBuf = Buffer.from(ADMIN_KEY, 'utf8');
  const providedBuf = Buffer.from(providedKey, 'utf8');
  const valid =
    expectedBuf.length === providedBuf.length &&
    crypto.timingSafeEqual(expectedBuf, providedBuf);

  if (!valid) {
    return res.status(403).json({ error: 'Chave de administrador (ADMIN_KEY) inválida.' });
  }

  const title = String(req.body.title || '').trim();
  const message = String(req.body.message || '').trim();

  if (!title || !message) {
    return res.status(400).json({ error: 'Informe title e message para enviar a notificação.' });
  }

  const notification = {
    id: generateId('sys_'),
    type: 'system',
    title: title.slice(0, 100),
    message: message.slice(0, 500),
    targetUserId: null,
    actorId: null,
    videoId: null,
    createdAt: Date.now(),
    readBy: [],
  };

  db.notifications.unshift(notification);
  saveDb();

  res.status(201).json({
    ok: true,
    sentToUsersCount: db.users.length,
    notification: {
      id: notification.id,
      title: notification.title,
      message: notification.message,
      createdAt: notification.createdAt,
    },
  });
});

// ============================================================================
// TRATAMENTO GLOBAL DE ERROS (Multer, JSON inválido, etc.)
// ============================================================================
app.use((err, _req, res, _next) => {
  if (err instanceof multer.MulterError) {
    if (err.code === 'LIMIT_FILE_SIZE') {
      return res.status(413).json({ error: 'Arquivo muito grande. Verifique o limite de upload.' });
    }
    return res.status(400).json({ error: `Erro no upload: ${err.message}` });
  }
  if (err && err.type === 'entity.parse.failed') {
    return res.status(400).json({ error: 'JSON inválido na requisição.' });
  }
  if (err) {
    return res.status(400).json({ error: err.message || 'Erro inesperado no servidor.' });
  }
  res.status(500).json({ error: 'Erro interno do servidor.' });
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`[Scrolp] Servidor rodando em http://localhost:${PORT}`);
  console.log(`[Scrolp] Pastas verificadas: /data, /uploads/videos, /uploads/avatars`);
});
