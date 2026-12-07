import { WhatsAppManager } from '../src/core/baileys/whatsapp-manager.service.js';
import { closePool } from '../src/core/db/pool.js';

console.info('[WhatsApp] Starting the shared WhatsApp service.');
await WhatsAppManager.startSocket();

let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.info(`[WhatsApp] ${signal} received; stopping cleanly.`);
  await WhatsAppManager.stop();
  await closePool();
}

process.once('SIGTERM', () => { void shutdown('SIGTERM'); });
process.once('SIGINT', () => { void shutdown('SIGINT'); });
