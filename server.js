'use strict';

const http = require('node:http');
const config = require('./lib/config');
const { openDb, closeDb } = require('./lib/db');
const { createRequestHandler } = require('./lib/app');
const { createAdminHandler } = require('./lib/admin');

const db = openDb();
const server = http.createServer(createRequestHandler(db));
server.requestTimeout = 0; // streaming generations can run longer than the default
server.headersTimeout = 60_000;
server.keepAliveTimeout = 65_000;

server.on('error', (err) => {
  console.error('[server] listen error:', err && err.message ? err.message : String(err));
  process.exitCode = 1;
});

server.listen(config.port, config.host, () => {
  console.log(`[server] godcoder Web listening on http://${config.host}:${config.port} (model: ${config.model})`);
});

const adminServer = http.createServer(createAdminHandler(db));
adminServer.requestTimeout = 0;
adminServer.headersTimeout = 60_000;
adminServer.keepAliveTimeout = 65_000;
adminServer.on('error', (err) => {
  console.error('[admin] listen error:', err && err.message ? err.message : String(err));
});
adminServer.listen(config.adminPort, config.host, () => {
  console.log(`[admin] godcoder Admin panel listening on http://${config.host}:${config.adminPort} (basic auth required)`);
});

let shuttingDown = false;
function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[server] ${signal} received; shutting down`);
  const finish = () => {
    closeDb();
    process.exit(0);
  };
  if (typeof adminServer.closeAllConnections === 'function') adminServer.closeAllConnections();
  if (typeof adminServer.closeIdleConnections === 'function') adminServer.closeIdleConnections();
  adminServer.close(finish);
  if (typeof server.closeIdleConnections === 'function') server.closeIdleConnections();
  server.close(finish);
  setTimeout(finish, 5000).unref();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

process.on('uncaughtException', (err) => {
  console.error('[server] uncaught exception:', err && err.message ? err.message : String(err));
});
process.on('unhandledRejection', (err) => {
  console.error('[server] unhandled rejection:', err && err.message ? err.message : String(err));
});
