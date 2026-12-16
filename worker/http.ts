// API の共通部品（応答・要求の文脈）。
export interface RequestContext<E = unknown> {
  request: Request;
  env: E;
  userId: string;
  isAdmin: boolean;
  params: Record<string, string>;
}

/** API の応答は JSON・キャッシュさせない。 */
export function json(body: unknown, init: ResponseInit = {}): Response {
  const headers = new Headers(init.headers);
  headers.set("cache-control", "no-store");
  return Response.json(body, { ...init, headers });
}
