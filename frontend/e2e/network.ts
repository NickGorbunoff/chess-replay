import type { BrowserContext, Route } from '@playwright/test';
import { testApiPrefix, testOrigin } from './test-server';

export function rejectUnexpectedTraffic(route: Route, rejected: string[]) {
  const request = route.request();
  const url = new URL(request.url());
  if (
    url.origin === testOrigin &&
    !['fetch', 'xhr', 'eventsource', 'websocket'].includes(request.resourceType()) &&
    url.pathname !== testApiPrefix &&
    !url.pathname.startsWith(testApiPrefix + '/')
  ) {
    return route.continue();
  }
  rejected.push(`${request.method()} ${url.origin}${url.pathname}`);
  return route.abort('blockedbyclient');
}

export async function isolateBrowser(context: BrowserContext, rejected: string[]) {
  await context.route('**/*', (route) => rejectUnexpectedTraffic(route, rejected));
  await context.routeWebSocket('**/*', (socket) => {
    const url = new URL(socket.url());
    if (
      url.protocol === 'ws:' &&
      url.host === new URL(testOrigin).host &&
      url.pathname === '/' &&
      url.searchParams.has('token')
    ) {
      // Vite's local client can open its own control socket while loading assets.
      socket.connectToServer();
      return;
    }
    rejected.push(`WebSocket ${url.origin}${url.pathname}`);
    return socket.close({ code: 1008, reason: 'Unexpected Playwright WebSocket' });
  });
}
