export function jsonResponse(
  data: unknown,
  status = 200,
  headers: Record<string, string> = {}
): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  });
}

/** The caller's address as Cloudflare reports it — the key for every per-IP limit. */
export function clientIp(request: Request): string | null {
  // The only public entry point is the Cloudflare custom domain.
  return request.headers.get('CF-Connecting-IP')?.trim() || null;
}
