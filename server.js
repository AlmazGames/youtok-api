import express from 'express';
import pg from 'pg';

const { Pool } = pg;
const app = express();
app.use(express.json());

app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PATCH,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type,x-user-id,x-role,x-admin-token');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_URL?.includes('localhost') ? false : { rejectUnauthorized: false },
});

const asyncHandler = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

app.get('/health', (_req, res) => res.json({ ok: true }));

// Регистрация нового пользователя (ID выдаёт Postgres)
app.post('/api/users', asyncHandler(async (req, res) => {
  const rawUsername = String(req.body?.username || '').trim().toLowerCase().replace(/^@+/, '');
  const nickname = String(req.body?.nickname || '').trim();

  if (!rawUsername || !nickname) {
    return res.status(400).json({ error: 'Нужны username и nickname' });
  }
  if (!/^[a-z0-9_]{3,24}$/.test(rawUsername)) {
    return res.status(400).json({ error: 'Юзер: 3-24 символа (a-z, 0-9, _)' });
  }

  const existing = await pool.query(
    'SELECT id FROM users WHERE LOWER(username) = $1',
    [rawUsername]
  );
  if (existing.rows.length > 0) {
    return res.status(409).json({ error: 'Такой юзер уже занят' });
  }

  const { rows } = await pool.query(
    `INSERT INTO users (username, nickname)
     VALUES ($1, $2)
     RETURNING id, username, nickname`,
    [rawUsername, nickname]
  );

  return res.status(201).json(rows[0]);
}));

// Смена только ника (id и username менять нельзя)
app.patch('/api/users/:id', asyncHandler(async (req, res) => {
  const id = Number(req.params.id);
  const nickname = String(req.body?.nickname || '').trim();

  if (!Number.isInteger(id) || id <= 0) {
    return res.status(400).json({ error: 'Некорректный ID' });
  }
  if (!nickname) {
    return res.status(400).json({ error: 'Ник не может быть пустым' });
  }

  const { rows } = await pool.query(
    `UPDATE users
     SET nickname = $1
     WHERE id = $2
     RETURNING id, username, nickname`,
    [nickname, id]
  );

  if (rows.length === 0) {
    return res.status(404).json({ error: 'Пользователь не найден' });
  }

  return res.json(rows[0]);
}));

// Публичный профиль пользователя, суммарная статистика и его видео
app.get('/api/users/:username', asyncHandler(async (req, res) => {
  const username = String(req.params.username || '').trim().toLowerCase().replace(/^@+/, '');
  if (!username) {
    return res.status(400).json({ error: 'bad username' });
  }

  const userRes = await pool.query(
    `SELECT id, username, nickname
     FROM users
     WHERE LOWER(username) = $1`,
    [username]
  );
  if (userRes.rows.length === 0) {
    return res.status(404).json({ error: 'Пользователь не найден' });
  }
  const user = userRes.rows[0];

  const videosRes = await pool.query(
    `SELECT v.id, v.video_url, v.caption, v.created_at,
            (SELECT COUNT(*)::int FROM video_views vv WHERE vv.video_id = v.id) AS views,
            (SELECT COUNT(*)::int FROM video_likes vl WHERE vl.video_id = v.id) AS likes
     FROM videos v
     WHERE v.author_id = $1 AND v.status = 'active'
     ORDER BY v.id DESC`,
    [user.id]
  );

  const videos = videosRes.rows;
  const totalLikes = videos.reduce((acc, v) => acc + Number(v.likes || 0), 0);
  const totalViews = videos.reduce((acc, v) => acc + Number(v.views || 0), 0);

  res.json({
    user,
    stats: {
      videos: videos.length,
      likes: totalLikes,
      views: totalViews,
    },
    videos,
  });
}));

app.get('/api/feed', asyncHandler(async (req, res) => {
  const limit = Math.min(Math.max(Number(req.query.limit) || 5, 1), 20);
  const cursor = Math.max(Number(req.query.cursor) || 0, 0);

  const { rows } = await pool.query(
    `SELECT v.id, v.video_url, v.caption, v.created_at,
            u.username, u.nickname,
            (SELECT COUNT(*)::int FROM video_views vv WHERE vv.video_id = v.id) AS views,
            (SELECT COUNT(*)::int FROM video_likes vl WHERE vl.video_id = v.id) AS likes
     FROM videos v
     JOIN users u ON u.id = v.author_id
     WHERE v.status = 'active' AND ($1 = 0 OR v.id < $1)
     ORDER BY v.id DESC
     LIMIT $2`,
    [cursor, limit]
  );

  res.json({ items: rows, nextCursor: rows.at(-1)?.id ?? null });
}));

app.post('/api/videos', asyncHandler(async (req, res) => {
  const authorId = Number(req.header('x-user-id'));
  const { video_url, caption = '' } = req.body || {};
  if (!Number.isInteger(authorId) || authorId <= 0 || !video_url) {
    return res.status(400).json({ error: 'authorId and video_url required' });
  }

  const { rows } = await pool.query(
    `INSERT INTO videos (author_id, video_url, caption)
     VALUES ($1, $2, $3)
     RETURNING id, video_url, caption, status, created_at`,
    [authorId, video_url, caption]
  );
  res.status(201).json(rows[0]);
}));

app.post('/api/videos/:id/view', asyncHandler(async (req, res) => {
  const userId = Number(req.header('x-user-id'));
  const videoId = Number(req.params.id);
  if (!Number.isInteger(userId) || userId <= 0 || !Number.isInteger(videoId) || videoId <= 0) {
    return res.status(400).json({ error: 'bad input' });
  }

  const r = await pool.query(
    `INSERT INTO video_views (user_id, video_id)
     VALUES ($1, $2)
     ON CONFLICT DO NOTHING`,
    [userId, videoId]
  );
  res.json({ counted: r.rowCount > 0 });
}));

app.post('/api/videos/:id/like', asyncHandler(async (req, res) => {
  const userId = Number(req.header('x-user-id'));
  const videoId = Number(req.params.id);
  if (!Number.isInteger(userId) || userId <= 0 || !Number.isInteger(videoId) || videoId <= 0) {
    return res.status(400).json({ error: 'bad input' });
  }

  const del = await pool.query(
    `DELETE FROM video_likes WHERE user_id = $1 AND video_id = $2`,
    [userId, videoId]
  );
  if (del.rowCount > 0) return res.json({ liked: false });

  await pool.query(
    `INSERT INTO video_likes (user_id, video_id)
     VALUES ($1, $2)
     ON CONFLICT DO NOTHING`,
    [userId, videoId]
  );
  res.json({ liked: true });
}));

app.post('/api/videos/:id/hide', asyncHandler(async (req, res) => {
  const videoId = Number(req.params.id);
  if (!Number.isInteger(videoId) || videoId <= 0) {
    return res.status(400).json({ error: 'bad input' });
  }

  const adminToken = process.env.ADMIN_TOKEN;
  const isAdmin = req.header('x-role') === 'admin' && (!adminToken || req.header('x-admin-token') === adminToken);
  if (!isAdmin) return res.status(403).json({ error: 'forbidden' });

  await pool.query(`UPDATE videos SET status = 'hidden' WHERE id = $1`, [videoId]);
  res.json({ ok: true });
}));

app.use((err, _req, res, _next) => {
  console.error(err);
  res.status(500).json({ error: 'internal server error' });
});

app.listen(process.env.PORT || 3000);
