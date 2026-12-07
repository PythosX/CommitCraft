/**
 * CommitCraft Cloudflare Worker Entry Point.
 * Routes REST API requests and executes Cron Trigger scheduled publishing jobs.
 */
import { AppError, buildCorsHeaders, errorJson, json, withSecurityHeaders } from './utils/http.js';
import { handleAuthRoutes } from './auth/routes.js';
import { handleGithubRoutes } from './github/routes.js';
import { handleUploadRoutes } from './uploads/routes.js';
import { handleSchedulerRoutes } from './scheduler/routes.js';
import { handleTimelineRoutes } from './timeline/routes.js';
import { handleCommitRoutes } from './commits/routes.js';
import { handleAccessCodeRoutes } from './access-codes/routes.js';
import { handleAdminRoutes } from './admin/routes.js';
import { handleSupportRoutes } from './support/routes.js';
import { runCronScheduler } from './scheduler/engine.js';
import { isStorageConfigured } from './storage/supabase.js';

export default {
  async fetch(request, env, ctx) {
    const method = request.method.toUpperCase();

    if (method === 'OPTIONS') {
      const headers = buildCorsHeaders(request, env);
      withSecurityHeaders(headers);
      return new Response(null, { status: 204, headers });
    }

    const url = new URL(request.url);
    const path = url.pathname;

    try {
      if (path === '/api/health' && method === 'GET') {
        const dbCheck = await env.DB.prepare('SELECT 1 as ok').first();
        return json(
          {
            ok: true,
            service: 'commitcraft-api',
            database: Boolean(dbCheck?.ok === 1),
            storage: isStorageConfigured(env),
            timestamp: new Date().toISOString(),
          },
          200,
          request,
          env
        );
      }

      const handlers = [
        handleAuthRoutes,
        handleGithubRoutes,
        handleUploadRoutes,
        handleSchedulerRoutes,
        handleTimelineRoutes,
        handleCommitRoutes,
        handleAccessCodeRoutes,
        handleAdminRoutes,
        handleSupportRoutes,
      ];

      for (const handler of handlers) {
        const response = await handler(request, env, path, method, ctx);
        if (response) return response;
      }

      throw new AppError(404, 'ROUTE_NOT_FOUND', `Endpoint ${method} ${path} does not exist.`);
    } catch (err) {
      return errorJson(err, request, env);
    }
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(
      runCronScheduler(env).then((summary) => {
        console.log('CommitCraft cron run:', JSON.stringify(summary));
      })
    );
  },
};
