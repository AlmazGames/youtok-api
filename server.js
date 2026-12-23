import express from 'express';
import pg from 'pg';

const { Pool } = pg;
const app = express();
app.use(express.json());

// Разрешаем запросы с твоего будущего сайта (фронта)
app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type,x-user-id,x-role');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_URL?.includes('localhost') ? false : { rejectUnauthorized: false },
});

app.get('/health', (_req, res) => res.json({ ok: true }));

app.get('/api/feed', async (req, res) => {
  const limit = Math.min(Number(req.query.limit) || 5, 20);
  const cursor = Number(req.query.cursor) || 0;

  const { rows } = await pool.query(
    `SELECT v.id, v.video_url, v.caption, v.created_at,
            u.username, u.nickname, u.avatar_url,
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
});

app.post('/api/videos', async (req, res) => {
  const authorId = Number(req.header('x-user-id'));
  const { video_url, caption = '' } = req.body || {};
  if (!authorId || !video_url) return res.status(400).json({ error: 'authorId and video_url required' });

  const { rows } = await pool.query(
    `INSERT INTO videos (author_id, video_url, caption)
     VALUES ($1, $2, $3)
     RETURNING id, video_url, caption, status, created_at`,
    [authorId, video_url, caption]
  );
  res.status(201).json(rows[0]);
});

app.post('/api/videos/:id/view', async (req, res) => {
  const userId = Number(req.header('x-user-id'));
  const videoId = Number(req.params.id);
  if (!userId || !videoId) return res.status(400).json({ error: 'bad input' });

  const r = await pool.query(
    `INSERT INTO video_views (user_id, video_id)
     VALUES ($1, $2)
     ON CONFLICT DO NOTHING`,
    [userId, videoId]
  );
  res.json({ counted: r.rowCount > 0 });
});

app.post('/api/videos/:id/like', async (req, res) => {
  const userId = Number(req.header('x-user-id'));
  const videoId = Number(req.params.id);
  if (!userId || !videoId) return res.status(400).json({ error: 'bad input' });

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
});

app.post('/api/videos/:id/hide', async (req, res) => {
  if (req.header('x-role') !== 'admin') return res.status(403).json({ error: 'forbidden' });
  await pool.query(`UPDATE videos SET status = 'hidden' WHERE id = $1`, [Number(req.params.id)]);
  res.json({ ok: true });
});

app.listen(process.env.PORT || 3000);
