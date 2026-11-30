// Minimal stand-in for `next start`, used by the server lifecycle tests.
import http from 'node:http';

const port = Number(process.argv[2]);
http
  .createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('User-agent: *');
  })
  .listen(port, '127.0.0.1');
