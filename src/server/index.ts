import { serve } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import { createHash, timingSafeEqual } from 'node:crypto';
import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { basicAuth } from 'hono/basic-auth';
import { bodyLimit } from 'hono/body-limit';
import { z } from 'zod';
import { config } from './config.ts';
import { waitForEs } from './es.ts';
import { seed } from './seed.ts';
import { embedOne } from './embeddings.ts';
import { provisionKibana } from './kibana.ts';
import { searchRoutes } from './routes/search.ts';
import { adminRoutes } from './routes/admin.ts';

const app = new Hono();

app.onError((err, c) => {
  if (err instanceof HTTPException) return err.getResponse(); // e.g. 401 + login prompt from basicAuth
  if (err instanceof z.ZodError) return c.json({ error: 'invalid request', details: err.issues }, 400);
  if (err instanceof SyntaxError) return c.json({ error: 'invalid JSON body' }, 400);
  console.error(err);
  return c.json({ error: 'internal error' }, 500);
});

app.get('/api/health', (c) => c.json({ ok: true }));

// Backoffice: one shared password, any username. The browser's own Basic-auth prompt keeps the SPA unchanged,
// and once given it is resent on the admin API calls. Hashing first makes the compare constant-time.
if (config.adminPassword) {
  const digest = (s: string) => createHash('sha256').update(s).digest();
  const expected = digest(config.adminPassword);
  const guard = basicAuth({
    realm: 'WeRoad backoffice',
    verifyUser: (_user, password) => timingSafeEqual(digest(password), expected),
  });
  for (const path of ['/admin', '/admin/*', '/api/admin/*']) app.use(path, guard);
} else {
  console.warn('[boot] ADMIN_PASSWORD not set: /admin is open');
}

// Trips are the biggest legitimate bodies (~10 KB); anything far larger is a mistake or abuse.
app.use('/api/*', bodyLimit({ maxSize: 64 * 1024, onError: (c) => c.json({ error: 'request body too large' }, 413) }));
app.route('/api', searchRoutes);
app.route('/api/admin', adminRoutes);
app.all('/api/*', (c) => c.json({ error: 'not found' }, 404));

// Production: the built SPA. Every non-API path gets index.html (client-side pages: / and /admin).
app.use('/*', serveStatic({ root: './dist/web' }));
app.get('/*', serveStatic({ path: './dist/web/index.html' }));

console.log(`[boot] waiting for Elasticsearch at ${config.esUrl}`);
await waitForEs();
console.log('[boot] Elasticsearch ready, checking the catalog');
if (await seed()) console.log('[boot] seeded trips and FAQs from samples/');
console.log('[boot] loading the embedding model');
await embedOne('warm up'); // load the embedding model before the first visitor
void provisionKibana();

serve({ fetch: app.fetch, port: config.port }, ({ port }) => console.log(`API on http://localhost:${port}`));
