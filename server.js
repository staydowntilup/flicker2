const express = require('express');          /* web server */
const session = require('express-session');  /* remembers users between pages */
const crypto = require('crypto');            /* hashes passwords */
const path = require('path');
const { Pool } = require('pg');              /* talks to PostgreSQL */

const app = express();
const PORT = process.env.PORT || 3000;

/* Database connection.
   Either set DATABASE_URL, or set DB_PASSWORD (plus DB_USER, DB_NAME, DB_HOST, DB_PORT if different from the defaults).
   Separate settings avoid problems with special characters in a password. */
const searchPath = '-c search_path=' + (process.env.DB_SCHEMA || 'public');
const pool = new Pool(
  process.env.DATABASE_URL
    ? { connectionString: process.env.DATABASE_URL, options: searchPath }
    : {
        host: process.env.DB_HOST || 'localhost',
        port: Number(process.env.DB_PORT || 5432),
        user: process.env.DB_USER || 'postgres',
        password: String(process.env.DB_PASSWORD || ''),
        database: process.env.DB_NAME || 'mediaguide',
        options: searchPath
      }
);
pool.on('error', err => console.error('Database pool error', err));

/* Read form data and JSON */
app.use(express.urlencoded({ extended: false }));
app.use(express.json());

app.use(session({
  secret: process.env.SESSION_SECRET || 'dev-only-secret-change-me',
  resave: false,
  saveUninitialized: false,
  cookie: { httpOnly: true, sameSite: 'lax' }
}));

/* Serve the pages in /public */
app.use(express.static(path.join(__dirname, 'public')));

/* ---------- Helpers ---------- */

/* Hash a password */
function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${hash}`;
}

/* Check a typed password against the saved hash */
function verifyPassword(password, stored) {
  const [salt, hash] = stored.split(':');
  const attempt = crypto.scryptSync(password, salt, 64);
  return crypto.timingSafeEqual(attempt, Buffer.from(hash, 'hex'));
}

/* Only allow redirects to pages on this site (blocks open redirects) */
function safeNext(n) {
  return typeof n === 'string' && /^\/(?![\/\\])[^\s\\]*$/.test(n) ? n : '';
}

/* Start a fresh session for a member (a new session id on every login) */
function startSession(req, member) {
  return new Promise((resolve, reject) => {
    req.session.regenerate(err => {
      if (err) return reject(err);
      req.session.memberId = member.member_id;
      req.session.username = member.username;
      req.session.save(err2 => (err2 ? reject(err2) : resolve()));
    });
  });
}

/* Send database errors back as a 500 instead of crashing */
const wrap = fn => (req, res) => fn(req, res).catch(e => {
  console.error(e);
  res.status(500).json({ error: 'Server error' });
});

/* Columns shared by every list of titles */
const TITLE_COLS = `s.media_id, s.title, s.media_type, to_char(m.release_date, 'YYYY') AS year,
                    s.review_count, s.avg_rating`;
const TITLE_FROM = `media_rating_summary s JOIN media m ON m.media_id = s.media_id`;

/* Every watch order for a series, with its titles in sequence */
async function getOrders(seriesId) {
  const r = await pool.query(
    `SELECT o.order_name, o.description,
            json_agg(json_build_object('media_id', x.media_id, 'title', x.title, 'position', e.position,
                                       'skip', e.skip_flag, 'note', e.skip_note) ORDER BY e.position) AS entries
     FROM watch_order o
     JOIN order_entry e ON e.order_id = o.order_id
     JOIN media x ON x.media_id = e.media_id
     WHERE o.series_id = $1 GROUP BY o.order_id ORDER BY o.order_name`, [seriesId]);
  return r.rows;
}

/* ---------- Accounts ---------- */

/* POST /register - make a new member, sign them in, and open their profile */
app.post('/register', async (req, res) => {
  const username = String(req.body.username || '').trim();
  const email = String(req.body.email || '').trim();
  const password = String(req.body.password || '');
  const back = code => res.redirect('/register.html?error=' + code);

  if (!username || !email || !password) return back('missing');
  if (!/^[A-Za-z0-9_.-]{3,30}$/.test(username)) return back('username');
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return back('email');
  if (password.length < 8 || password.length > 200) return back('password');

  try {
    const r = await pool.query(
      'INSERT INTO member (username, email, password_hash) VALUES ($1, $2, $3) RETURNING member_id, username',
      [username, email, hashPassword(password)]
    );
    await startSession(req, r.rows[0]);
    res.redirect('/profile.html?notice=welcome');
  } catch (err) {
    /* 23505 = username or e-mail already used */
    if (err.code === '23505') return back('taken');
    console.error(err);
    back('server');
  }
});

/* POST /login - check the password and start a session */
app.post('/login', async (req, res) => {
  const { username, password } = req.body;
  const next = safeNext(req.body.next);
  const fail = code => res.redirect('/login.html?error=' + code + (next ? '&next=' + encodeURIComponent(next) : ''));

  try {
    let member = null;
    if (username && password) {
      const result = await pool.query(
        'SELECT member_id, username, password_hash FROM member WHERE LOWER(username) = LOWER($1)',
        [username]
      );
      if (result.rows.length === 1 && verifyPassword(password, result.rows[0].password_hash)) {
        member = result.rows[0];
      }
    }
    if (!member) return fail('bad');

    await startSession(req, member);
    const dest = next || '/';
    res.redirect(dest + (dest.includes('?') ? '&' : '?') + 'notice=loggedin');
  } catch (err) {
    console.error(err);
    fail('server');
  }
});

/* POST /logout - destroy the session */
app.post('/logout', (req, res) => {
  req.session.destroy(err => {
    if (err) console.error(err);
    res.clearCookie('connect.sid'); /* remove the cookie too */
    res.redirect('/?notice=loggedout');
  });
});

/* Old links still work */
app.get('/logout', (req, res) => res.redirect('/'));
app.get('/profile', (req, res) => res.redirect('/profile.html'));

/* tells who is logged in */
app.get('/api/me', (req, res) => res.json({ username: req.session.username || null }));

/* The signed-in member's details, review stats, and reviews */
app.get('/api/profile', wrap(async (req, res) => {
  if (!req.session.memberId) return res.status(401).json({ error: 'Log in to see your profile.' });
  const id = req.session.memberId;

  const [m, rv] = await Promise.all([
    pool.query(`SELECT username, email, to_char(join_date, 'YYYY-MM-DD') AS join_date
                FROM member WHERE member_id = $1`, [id]),
    pool.query(`SELECT r.rating, r.review_text, to_char(r.review_date, 'YYYY-MM-DD') AS review_date,
                       x.media_id, x.title, x.media_type
                FROM review r JOIN media x ON x.media_id = r.media_id
                WHERE r.member_id = $1 ORDER BY r.review_date DESC, r.review_id DESC`, [id])
  ]);
  if (!m.rows.length) return res.status(401).json({ error: 'Log in to see your profile.' });

  const ratings = rv.rows.map(r => r.rating);
  res.json({
    ...m.rows[0],
    review_count: ratings.length,
    avg_rating: ratings.length ? (ratings.reduce((a, b) => a + b, 0) / ratings.length).toFixed(1) : null,
    reviews: rv.rows
  });
}));

/* ---------- Guide data ---------- */

/* Everything the home page needs in one request */
app.get('/api/home', wrap(async (req, res) => {
  const [stats, top, newest, recent, genres, series, spotlight] = await Promise.all([
    pool.query(`SELECT (SELECT count(*) FROM media)::int AS titles,
                       (SELECT count(*) FROM series)::int AS series,
                       (SELECT count(*) FROM review)::int AS reviews,
                       (SELECT count(*) FROM member)::int AS members`),
    pool.query(`SELECT ${TITLE_COLS} FROM ${TITLE_FROM}
                WHERE s.review_count > 0
                ORDER BY s.avg_rating DESC NULLS LAST, s.review_count DESC, s.title LIMIT 6`),
    pool.query(`SELECT ${TITLE_COLS} FROM ${TITLE_FROM}
                ORDER BY m.release_date DESC NULLS LAST, s.title LIMIT 6`),
    pool.query(`SELECT r.rating, r.review_text, to_char(r.review_date, 'YYYY-MM-DD') AS review_date,
                       mem.username, x.media_id, x.title, x.media_type
                FROM review r JOIN member mem ON mem.member_id = r.member_id
                              JOIN media x ON x.media_id = r.media_id
                ORDER BY r.review_date DESC, r.review_id DESC LIMIT 5`),
    pool.query(`SELECT g.genre_name, count(mg.media_id)::int AS n
                FROM genre g LEFT JOIN media_genre mg ON mg.genre_id = g.genre_id
                GROUP BY g.genre_id, g.genre_name ORDER BY g.genre_name`),
    pool.query(`SELECT se.series_id, se.series_name, count(m.media_id)::int AS title_count
                FROM series se LEFT JOIN media m ON m.series_id = se.series_id
                GROUP BY se.series_id, se.series_name
                ORDER BY title_count DESC, se.series_name LIMIT 4`),
    pool.query(`SELECT o.order_name, o.description, se.series_id, se.series_name,
                       json_agg(json_build_object('media_id', x.media_id, 'title', x.title,
                                                  'position', e.position, 'skip', e.skip_flag)
                                ORDER BY e.position) AS entries
                FROM watch_order o
                JOIN series se ON se.series_id = o.series_id
                JOIN order_entry e ON e.order_id = o.order_id
                JOIN media x ON x.media_id = e.media_id
                GROUP BY o.order_id, se.series_id, se.series_name
                ORDER BY count(*) DESC, o.order_id LIMIT 1`)
  ]);
  res.json({
    stats: stats.rows[0], topRated: top.rows, newest: newest.rows, recentReviews: recent.rows,
    genres: genres.rows, series: series.rows, spotlight: spotlight.rows[0] || null
  });
}));

/* Genre names for the filter */
app.get('/api/genres', wrap(async (req, res) => {
  const r = await pool.query('SELECT genre_name FROM genre ORDER BY genre_name');
  res.json(r.rows.map(row => row.genre_name));
}));

/* Search and filter titles */
app.get('/api/media', wrap(async (req, res) => {
  const { q = '', type = '', genre = '', sort = 'title' } = req.query;
  /* Fixed sort list */
  const order = {
    title: 's.title',
    rating: 's.avg_rating DESC NULLS LAST, s.title',
    newest: 'm.release_date DESC NULLS LAST, s.title'
  }[sort] || 's.title';

  const r = await pool.query(
    `SELECT ${TITLE_COLS} FROM ${TITLE_FROM}
     WHERE ($1::text = '' OR s.title ILIKE '%' || $1::text || '%')
       AND ($2::text = '' OR s.media_type = $2::text)
       AND ($3::text = '' OR EXISTS (SELECT 1 FROM media_genre mg JOIN genre g ON g.genre_id = mg.genre_id
                                     WHERE mg.media_id = s.media_id AND g.genre_name = $3::text))
     ORDER BY ${order}`,
    [String(q), String(type), String(genre)]);
  res.json(r.rows);
}));

/* One title with its genres, reviews, viewing orders, and similar titles */
app.get('/api/media/:id', wrap(async (req, res) => {
  if (!/^\d+$/.test(req.params.id)) return res.status(404).json({ error: 'Not found' });
  const id = Number(req.params.id);

  const [m, g, rv, rel, mine] = await Promise.all([
    pool.query(`SELECT m.media_id, m.series_id, m.title, m.media_type, m.synopsis,
                       to_char(m.release_date, 'YYYY-MM-DD') AS release_date,
                       se.series_name, ms.avg_rating, ms.review_count
                FROM media m
                LEFT JOIN series se ON se.series_id = m.series_id
                JOIN media_rating_summary ms ON ms.media_id = m.media_id
                WHERE m.media_id = $1`, [id]),
    pool.query(`SELECT g.genre_name FROM media_genre mg JOIN genre g ON g.genre_id = mg.genre_id
                WHERE mg.media_id = $1 ORDER BY 1`, [id]),
    pool.query(`SELECT r.rating, r.review_text, to_char(r.review_date, 'YYYY-MM-DD') AS review_date, mem.username
                FROM review r JOIN member mem ON mem.member_id = r.member_id
                WHERE r.media_id = $1 ORDER BY r.review_date DESC, r.review_id DESC`, [id]),
    pool.query(`SELECT ${TITLE_COLS} FROM ${TITLE_FROM}
                WHERE s.media_id <> $1
                  AND EXISTS (SELECT 1 FROM media_genre a JOIN media_genre b ON a.genre_id = b.genre_id
                              WHERE a.media_id = $1 AND b.media_id = s.media_id)
                ORDER BY s.avg_rating DESC NULLS LAST, s.title LIMIT 6`, [id]),
    req.session.memberId
      ? pool.query('SELECT rating, review_text FROM review WHERE member_id = $1 AND media_id = $2',
                   [req.session.memberId, id])
      : Promise.resolve({ rows: [] })
  ]);
  if (!m.rows.length) return res.status(404).json({ error: 'Not found' });

  const media = m.rows[0];
  const orders = media.series_id ? await getOrders(media.series_id) : [];
  res.json({
    ...media, genres: g.rows.map(x => x.genre_name), reviews: rv.rows, orders,
    related: rel.rows, myReview: mine.rows[0] || null
  });
}));

/* Every series with a quick summary */
app.get('/api/series', wrap(async (req, res) => {
  const r = await pool.query(
    `SELECT se.series_id, se.series_name, count(DISTINCT m.media_id)::int AS title_count,
            (SELECT count(*)::int FROM watch_order o WHERE o.series_id = se.series_id) AS order_count,
            (SELECT ROUND(AVG(rv.rating), 1) FROM review rv JOIN media mm ON mm.media_id = rv.media_id
             WHERE mm.series_id = se.series_id) AS avg_rating
     FROM series se LEFT JOIN media m ON m.series_id = se.series_id
     GROUP BY se.series_id, se.series_name ORDER BY se.series_name`);
  res.json(r.rows);
}));

/* One series with its titles and every way to experience it */
app.get('/api/series/:id', wrap(async (req, res) => {
  if (!/^\d+$/.test(req.params.id)) return res.status(404).json({ error: 'Not found' });
  const id = Number(req.params.id);

  const [se, titles] = await Promise.all([
    pool.query('SELECT series_id, series_name FROM series WHERE series_id = $1', [id]),
    pool.query(`SELECT ${TITLE_COLS} FROM ${TITLE_FROM}
                WHERE m.series_id = $1 ORDER BY m.release_date NULLS LAST, s.title`, [id])
  ]);
  if (!se.rows.length) return res.status(404).json({ error: 'Not found' });
  res.json({ ...se.rows[0], titles: titles.rows, orders: await getOrders(id) });
}));

/* ---------- Reviews ---------- */

/* members can add or update their own review */
app.post('/api/reviews', wrap(async (req, res) => {
  /* The member id comes from the session */
  if (!req.session.memberId) return res.status(401).json({ error: 'Please log in to post a review.' });

  const mediaId = Number(req.body.media_id);
  const rating = Number(req.body.rating);
  const text = String(req.body.review_text || '').trim().slice(0, 2000) || null;
  if (!Number.isInteger(mediaId) || !Number.isInteger(rating) || rating < 1 || rating > 10) {
    return res.status(400).json({ error: 'Choose a rating from 1 to 10.' });
  }

  try {
    /* One review per member per title */
    await pool.query(
      `INSERT INTO review (member_id, media_id, rating, review_text) VALUES ($1, $2, $3, $4)
       ON CONFLICT (member_id, media_id)
       DO UPDATE SET rating = EXCLUDED.rating, review_text = EXCLUDED.review_text, review_date = CURRENT_DATE`,
      [req.session.memberId, mediaId, rating, text]);
    res.json({ ok: true });
  } catch (err) {
    if (err.code === '23503') return res.status(404).json({ error: 'Title not found.' });
    throw err;
  }
}));

/* members can remove their own review */
app.delete('/api/reviews/:mediaId', wrap(async (req, res) => {
  if (!req.session.memberId) return res.status(401).json({ error: 'Please log in first.' });
  if (!/^\d+$/.test(req.params.mediaId)) return res.status(404).json({ error: 'Not found' });
  await pool.query('DELETE FROM review WHERE member_id = $1 AND media_id = $2',
    [req.session.memberId, Number(req.params.mediaId)]);
  res.json({ ok: true });
}));

/* ---------- Not found ---------- */
app.use('/api', (req, res) => res.status(404).json({ error: 'Not found' }));
app.use((req, res) => res.status(404).sendFile(path.join(__dirname, 'public', '404.html')));

/* Start the server */
app.listen(PORT, () => console.log(`Server running at http://localhost:${PORT}/`));
