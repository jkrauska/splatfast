// Static file server for web/ (any static host works; this one just needs node).
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(import.meta.dirname, 'web');
const types = {'.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.json': 'application/json', '.css': 'text/css', '.wasm': 'application/wasm', '.txt': 'text/plain'};

/** Serve web/ on 127.0.0.1:port; resolves with the listening server. */
export function serve(port) {
  return new Promise((resolve, reject) => {
    const server = createServer(async (req, res) => {
      const path = normalize(decodeURIComponent(new URL(req.url, 'http://x').pathname)).replace(/^(\.\.[/\\])+/, '');
      try {
        const body = await readFile(join(root, path.endsWith('/') ? `${path}index.html` : path));
        res.writeHead(200, {'content-type': types[extname(path) || '.html'] || 'application/octet-stream', 'cache-control': 'no-cache'});
        res.end(body);
      } catch {
        res.writeHead(404).end('not found');
      }
    });
    server.once('error', reject).listen(port, '127.0.0.1', () => resolve(server));
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const server = await serve(+(process.argv[2] || process.env.PORT || 8000));
  console.log(`splatfast at http://127.0.0.1:${server.address().port}/`);
}
