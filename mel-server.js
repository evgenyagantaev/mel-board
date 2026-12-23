const http = require('http');
const { createMelApp } = require('./lib/create-app');

const PORT = Number(process.env.PORT) || 3847;
const { app, hub, isRoomId } = createMelApp({ serveStatic: true });

// Local / VPS entry: listen only when this file is the process main module.
// On the published host, static files come from public/ and API from api/index.js.
if (require.main === module)
{
  const server = http.createServer(app);
  server.listen(PORT, '0.0.0.0', () =>
  {
    console.log(`Mel chalkboard listening on http://127.0.0.1:${PORT}`);
  });
}

// Default export is the Express app (required by serverless Express hosts).
module.exports = app;
module.exports.app = app;
module.exports.hub = hub;
module.exports.isRoomId = isRoomId;
