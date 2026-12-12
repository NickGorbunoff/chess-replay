import type { ServerResponse } from 'node:http';

export function operationLocation(
  response: ServerResponse,
  routeSegments: number,
  collection: 'analyses' | 'puzzle-generations',
  id: string,
) {
  // Resolve against the initiating POST, including any external mount path.
  const path = response.req.url?.split('?')[0];
  const parents = routeSegments - (path?.endsWith('/') ? 0 : 1);
  const location = '../'.repeat(parents) + collection + '/' + id;
  response.setHeader('Location', location);
  return location;
}
