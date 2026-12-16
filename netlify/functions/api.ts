import serverless from 'serverless-http';
import { createApiApp } from '../../server.ts';

process.env.NETLIFY = process.env.NETLIFY || 'true';

let cachedHandler: ReturnType<typeof serverless> | null = null;

function getHandler(): ReturnType<typeof serverless> {
  if (!cachedHandler) {
    const app = createApiApp();
    cachedHandler = serverless(app);
  }
  return cachedHandler;
}

export const handler = async (
  event: Record<string, unknown>,
  context: Record<string, unknown>
) => {
  if (context && typeof context === 'object') {
    (context as { callbackWaitsForEmptyEventLoop?: boolean }).callbackWaitsForEmptyEventLoop = false;
  }
  const fn = getHandler();
  return fn(event, context);
};
