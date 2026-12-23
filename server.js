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

function parseUserIdHeader(req) {
  const raw = req.header('x-user-id');
  if (!raw) return null;
  const id = Number(raw);
  return Number.isInteger(id) && id > 0 ? id : null;
}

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

// Публичный профиль пользователя, статистика подписок/лайков/просмотров и его видео
app.get('/api/users/:username', asyncHandler(async (req, res) => {
  const username = String(req.params.username || '').trim().toLowerCase().replace(/^@+/, '');
  if (!username) {
    return res.status(400).json({ error: 'bad username' });
  }

  const viewerId = parseUserIdHeader(req);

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

  const [videosRes, followStatsRes, isFollowingRes] = await Promise.all([
    pool.query(
      `SELECT v.id, v.video_url, v.caption, v.created_at,
              (SELECT COUNT(*)::int FROM video_views vv WHERE vv.video_id = v.id) AS views,
              (SELECT COUNT(*)::int FROM video_likes vl WHERE vl.video_id = v.id) AS likes,
              (SELECT COUNT(*)::int FROM comments c WHERE c.video_id = v.id) AS comments_count
       FROM videos v
       WHERE v.author_id = $1 AND v.status = 'active'
       ORDER BY v.id DESC`,
      [user.id]
    ),
    pool.query(
      `SELECT
         (SELECT COUNT(*)::int FROM follows WHERE following_id = $1) AS followers,
         (SELECT COUNT(*)::int FROM follows WHERE follower_id = $1) AS following`,
      [user.id]
    ),
    viewerId
      ? pool.query(
          `SELECT 1 FROM follows WHERE follower_id = $1 AND following_id = $2 LIMIT 1`,
          [viewerId, user.id]
        )
      : Promise.resolve({ rows: [] }),
  ]);

  const videos = videosRes.rows;
  const totalLikes = videos.reduce((acc, v) => acc + Number(v.likes || 0), 0);
  const totalViews = videos.reduce((acc, v) => acc + Number(v.views || 0), 0);
  const fStats = followStatsRes.rows[0] || { followers: 0, following: 0 };

  res.json({
    user,
    stats: {
      videos: videos.length,
      likes: totalLikes,
      views: totalViews,
      followers: Number(fStats.followers || 0),
      following: Number(fStats.following || 0),
      isFollowing: isFollowingRes.rows.length > 0,
    },
    videos,
  });
}));

// Подписка / отписка от пользователя
app.post('/api/users/:username/follow', asyncHandler(async (req, res) => {
  const followerId = parseUserIdHeader(req);
  if (!followerId) {
    return res.status(401).json({ error: 'Нужен аккаунт (x-user-id)' });
  }

  const username = String(req.params.username || '').trim().toLowerCase().replace(/^@+/, '');
  const targetRes = await pool.query(
    `SELECT id FROM users WHERE LOWER(username) = $1`,
    [username]
  );
  if (targetRes.rows.length === 0) {
    return res.status(404).json({ error: 'Пользователь не найден' });
  }
  const followingId = targetRes.rows[0].id;

  if (followerId === followingId) {
    return res.status(400).json({ error: 'Нельзя подписаться на самого себя' });
  }

  const del = await pool.query(
    `DELETE FROM follows WHERE follower_id = $1 AND following_id = $2`,
    [followerId, followingId]
  );

  let following = false;
  if (del.rowCount === 0) {
    await pool.query(
      `INSERT INTO follows (follower_id, following_id)
       VALUES ($1, $2)
       ON CONFLICT DO NOTHING`,
      [followerId, followingId]
    );
    following = true;
  }

  const countRes = await pool.query(
    `SELECT COUNT(*)::int AS followers FROM follows WHERE following_id = $1`,
    [followingId]
  );

  res.json({
    following,
    followers: Number(countRes.rows[0]?.followers || 0),
  });
}));

app.get('/api/feed', asyncHandler(async (req, res) => {
  const limit = Math.min(Math.max(Number(req.query.limit) || 5, 1), 20);
  const cursor = Math.max(Number(req.query.cursor) || 0, 0);

  const { rows } = await pool.query(
    `SELECT v.id, v.video_url, v.caption, v.created_at,
            u.username, u.nickname,
            (SELECT COUNT(*)::int FROM video_views vv WHERE vv.video_id = v.id) AS views,
            (SELECT COUNT(*)::int FROM video_likes vl WHERE vl.video_id = v.id) AS likes,
            (SELECT COUNT(*)::int FROM comments c WHERE c.video_id = v.id) AS comments_count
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
  const authorId = parseUserIdHeader(req);
  const { video_url, caption = '' } = req.body || {};
  if (!authorId || !video_url) {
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
  const userId = parseUserIdHeader(req);
  const videoId = Number(req.params.id);
  if (!userId || !Number.isInteger(videoId) || videoId <= 0) {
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
  const userId = parseUserIdHeader(req);
  const videoId = Number(req.params.id);
  if (!userId || !Number.isInteger(videoId) || videoId <= 0) {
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

// Список комментариев и ответов к видео
app.get('/api/videos/:id/comments', asyncHandler(async (req, res) => {
  const videoId = Number(req.params.id);
  if (!Number.isInteger(videoId) || videoId <= 0) {
    return res.status(400).json({ error: 'bad video id' });
  }

  const viewerId = parseUserIdHeader(req);

  const { rows } = await pool.query(
    `SELECT c.id, c.video_id, c.author_id, c.parent_id, c.body, c.created_at,
            u.username AS author_username,
            u.nickname AS author_nickname,
            (SELECT COUNT(*)::int FROM comment_likes cl WHERE cl.comment_id = c.id) AS likes,
            CASE WHEN $2::int IS NULL THEN false
                 ELSE EXISTS(
                   SELECT 1 FROM comment_likes cl2
                   WHERE cl2.comment_id = c.id AND cl2.user_id = $2::int
                 )
            END AS liked
     FROM comments c
     JOIN users u ON u.id = c.author_id
     WHERE c.video_id = $1
     ORDER BY c.id ASC`,
    [videoId, viewerId]
  );

  res.json({ items: rows });
}));

// Создать комментарий или ответ на комментарий
app.post('/api/videos/:id/comments', asyncHandler(async (req, res) => {
  const authorId = parseUserIdHeader(req);
  const videoId = Number(req.params.id);
  const body = String(req.body?.body || '').trim();
  const rawParentId = req.body?.parent_id;
  const parentId = rawParentId === null || rawParentId === undefined || rawParentId === ''
    ? null
    : Number(rawParentId);

  if (!authorId || !Number.isInteger(videoId) || videoId <= 0) {
    return res.status(400).json({ error: 'bad input' });
  }
  if (!body || body.length > 500) {
    return res.status(400).json({ error: 'Комментарий должен быть от 1 до 500 символов' });
  }

  let resolvedParentId = null;
  if (parentId !== null) {
    if (!Number.isInteger(parentId) || parentId <= 0) {
      return res.status(400).json({ error: 'bad parent_id' });
    }
    const parentRes = await pool.query(
      `SELECT id, parent_id FROM comments WHERE id = $1 AND video_id = $2`,
      [parentId, videoId]
    );
    if (parentRes.rows.length === 0) {
      return res.status(404).json({ error: 'Родительский комментарий не найден' });
    }
    // Держим максимум 1 уровень вложенности (ответ на ответ крепится к корневому комментарию)
    resolvedParentId = parentRes.rows[0].parent_id ?? parentRes.rows[0].id;
  }

  const { rows } = await pool.query(
    `INSERT INTO comments (video_id, author_id, parent_id, body)
     VALUES ($1, $2, $3, $4)
     RETURNING id, video_id, author_id, parent_id, body, created_at`,
    [videoId, authorId, resolvedParentId, body]
  );

  const userRes = await pool.query(
    `SELECT username, nickname FROM users WHERE id = $1`,
    [authorId]
  );

  res.status(201).json({
    ...rows[0],
    author_username: userRes.rows[0]?.username || 'user',
    author_nickname: userRes.rows[0]?.nickname || 'Пользователь',
    likes: 0,
    liked: false,
  });
}));

// Лайк / дизлайк комментария
app.post('/api/comments/:id/like', asyncHandler(async (req, res) => {
  const userId = parseUserIdHeader(req);
  const commentId = Number(req.params.id);
  if (!userId || !Number.isInteger(commentId) || commentId <= 0) {
    return res.status(400).json({ error: 'bad input' });
  }

  const del = await pool.query(
    `DELETE FROM comment_likes WHERE user_id = $1 AND comment_id = $2`,
    [userId, commentId]
  );

  let liked = false;
  if (del.rowCount === 0) {
    await pool.query(
      `INSERT INTO comment_likes (user_id, comment_id)
       VALUES ($1, $2)
       ON CONFLICT DO NOTHING`,
      [userId, commentId]
    );
    liked = true;
  }

  const countRes = await pool.query(
    `SELECT COUNT(*)::int AS likes FROM comment_likes WHERE comment_id = $1`,
    [commentId]
  );

  res.json({ liked, likes: Number(countRes.rows[0]?.likes || 0) });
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
