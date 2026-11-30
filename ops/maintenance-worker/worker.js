// Temporary maintenance responder while the web origin is unavailable.
// Returns 503 + Retry-After so search engines treat the outage as temporary
// and keep the indexed pages, instead of seeing Vercel's 402.
const RETRY_AFTER_SECONDS = 3600;

const HTML = `<!doctype html>
<html lang="es">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>Emisoras Latinas - Volvemos pronto</title>
<style>
  body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;
       font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;background:#0f172a;color:#e2e8f0;text-align:center;padding:16px}
  h1{font-size:1.6rem;margin:0 0 .5rem}
  p{margin:.25rem 0;color:#94a3b8}
</style>
</head>
<body>
  <main>
    <h1>Emisoras Latinas</h1>
    <p>Estamos realizando tareas de mantenimiento.</p>
    <p>Volvemos en breve. Gracias por tu paciencia.</p>
  </main>
</body>
</html>`;

export default {
  async fetch() {
    return new Response(HTML, {
      status: 503,
      headers: {
        "content-type": "text/html; charset=utf-8",
        "retry-after": String(RETRY_AFTER_SECONDS),
        "cache-control": "no-store",
      },
    });
  },
};
