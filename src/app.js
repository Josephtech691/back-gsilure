require('dotenv').config();

const express = require('express');
const app = express();

/*
 * CORS / preflight Vercel:
 * - This middleware must run before requestMonitor and every API route.
 * - OPTIONS is answered here, so it never reaches controllers or the DB.
 * - Explicit FRONTEND_URL is supported, as are Vercel deployments.
 */
const configuredOrigins = [
  process.env.FRONTEND_URL,
  process.env.FRONTEND_URL_2,
  'https://gsilure.vercel.app',
  'http://localhost:5173',
].filter(Boolean).map((value) => {
  try {
    return new URL(value).origin;
  } catch {
    return String(value).trim().replace(/\/+$/, '');
  }
});

function originAllowed(origin) {
  if (!origin) return true; // server-to-server, cron, and same-origin requests
  let normalized;
  try {
    const parsed = new URL(origin);
    if (!['http:', 'https:'].includes(parsed.protocol)) return false;
    normalized = parsed.origin;
  } catch {
    return false;
  }

  if (configuredOrigins.includes(normalized)) return true;

  // Vercel preview + production domains. API authentication remains mandatory
  // for protected endpoints; CORS is not used as an authorization mechanism.
  try {
    const host = new URL(normalized).hostname.toLowerCase();
    return host === 'vercel.app' || host.endsWith('.vercel.app');
  } catch {
    return false;
  }
}

app.use((req, res, next) => {
  const origin = req.headers.origin;

  res.setHeader('Vary', 'Origin');
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');

  if (origin && originAllowed(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Credentials', 'true');
  }

  // Always terminate browser preflight before monitoring, parsers, DB or routes.
  if (req.method === 'OPTIONS') {
    if (origin && !originAllowed(origin)) {
      return res.status(403).json({ message: 'Origine non autorisée par CORS.' });
    }

    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS, HEAD');
    const requestedHeaders = req.headers['access-control-request-headers'];
    res.setHeader(
      'Access-Control-Allow-Headers',
      requestedHeaders || 'Content-Type, Authorization, X-Requested-With'
    );
    res.setHeader('Access-Control-Max-Age', '86400');
    return res.status(204).end();
  }

  // Reject only invalid origins; allow non-browser requests without Origin.
  if (origin && !originAllowed(origin)) {
    return res.status(403).json({ message: 'Origine non autorisée par CORS.' });
  }

  next();
});

app.set('etag', false);

// Journal automatique des erreurs : après CORS afin que les OPTIONS ne soient
// jamais journalisées comme erreurs applicatives.
app.use(require('./middleware/requestMonitor').requestMonitor);

app.use(express.json({ limit: '2mb' }));
app.use(express.urlencoded({ extended: true, limit: '2mb' }));

app.use('/api/auth', require('./routes/auth'));
app.use('/api/ventes', require('./routes/ventes'));
app.use('/api/caisse', require('./routes/caisse'));
app.use('/api/transferts-caisse', require('./routes/transfertsCaisse'));
app.use('/api/stocks', require('./routes/stocks'));
app.use('/api/stocks-employe', require('./routes/stocksEmploye'));
app.use('/api/periodes-employe', require('./routes/periodesEmploye'));
app.use('/api/chat', require('./routes/chat'));
app.use('/api/notifications', require('./routes/notifications'));
app.use('/api/cron', require('./routes/cron'));
app.use('/api/pertes', require('./routes/pertes'));
app.use('/api/periodes', require('./routes/periodes'));
app.use('/api/clients', require('./routes/clients'));
app.use('/api/rapports', require('./routes/rapports'));
app.use('/api/errors', require('./routes/errors'));
app.use('/api/dev', require('./routes/dev'));

app.get('/', (req, res) => {
  res.json({ status: 'ok', service: 'poissonnerie-backend', health: '/health' });
});

app.get('/health', (req, res) => {
  res.status(200).json({
    status: 'ok',
    service: 'poissonnerie-backend',
    timestamp: new Date().toISOString(),
    environment: process.env.NODE_ENV || 'development',
  });
});

app.use((req, res) => {
  res.status(404).json({ message: 'Route non trouvée.' });
});

app.use((err, req, res, next) => {
  console.error(err);

  if (err && err.code === 'LIMIT_FILE_SIZE') {
    return res.status(413).json({ message: 'Fichier trop volumineux.' });
  }

  if (res.headersSent) return next(err);

  res.status(err.status || 500).json({
    message: process.env.NODE_ENV === 'production'
      ? 'Erreur serveur.'
      : (err.message || 'Erreur serveur.'),
  });
});

module.exports = app;
