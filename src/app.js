require('dotenv').config();

const express = require('express');

const app = express();

// Aucune mise en cache des réponses de l'API : toujours des données fraîches, jamais de 304 périmé.
app.set('etag', false);
app.use((req, res, next) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  next();
});

const allowedOrigins = [
  process.env.FRONTEND_URL,
  'https://gsilure.vercel.app',
  'http://localhost:5173',
].filter(Boolean).map((value) => {
  try { return new URL(value).origin; }
  catch { return String(value).trim().replace(/\/$/, ''); }
});

function isAllowedOrigin(origin) {
  if (!origin) return true;
  let normalizedOrigin = origin;
  try { normalizedOrigin = new URL(origin).origin; } catch { return false; }
  if (allowedOrigins.includes(normalizedOrigin)) return true;

  // Optional: allow Vercel preview deployments for the configured project.
  if (process.env.ALLOW_VERCEL_PREVIEWS === 'true') {
    return /^https:\/\/[a-z0-9-]+\.vercel\.app$/i.test(normalizedOrigin);
  }
  return false;
}

// Handle browser preflight requests before monitoring, parsers and API routes.
// This prevents OPTIONS requests from reaching business logic or error logging.
app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (origin && !isAllowedOrigin(origin)) {
    return res.status(403).json({ message: 'Origine non autorisée par CORS.' });
  }

  res.setHeader('Vary', 'Origin');
  if (origin) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Credentials', 'true');
  }

  if (req.method === 'OPTIONS') {
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,PATCH,DELETE,OPTIONS');
    const requestedHeaders = req.headers['access-control-request-headers'];
    res.setHeader('Access-Control-Allow-Headers', requestedHeaders || 'Content-Type,Authorization');
    res.setHeader('Access-Control-Max-Age', '86400');
    return res.status(204).end();
  }
  next();
});

// Journal automatique des erreurs (doit précéder les parseurs pour capter aussi leurs erreurs)
app.use(require('./middleware/requestMonitor').requestMonitor);

// Vercel/serverless: keep payload limits explicit.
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
  res.json({
    status: 'ok',
    timestamp: new Date().toISOString(),
    environment: process.env.NODE_ENV || 'development',
  });
});

app.use((req, res) => {
  res.status(404).json({ message: 'Route non trouvée.' });
});

app.use((err, req, res, next) => {
  console.error(err);

  if (err && err.message && err.message.includes('CORS')) {
    return res.status(403).json({ message: err.message });
  }

  if (err && err.code === 'LIMIT_FILE_SIZE') {
    return res.status(413).json({ message: 'Fichier trop volumineux.' });
  }

  res.status(err.status || 500).json({
    message: err.message || 'Erreur serveur.',
  });
});

module.exports = app;
