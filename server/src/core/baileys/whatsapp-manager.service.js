import makeWASocket, {
  DisconnectReason,
  fetchLatestBaileysVersion,
  isJidGroup,
} from '@whiskeysockets/baileys';
import pino from 'pino';
import QRCode from 'qrcode';
import { useMySQLAuthState } from './mysql-auth-store.js';
import { pool } from '../db/pool.js';
import { claimJobs, completeJob, extendLease, retryJob } from '../queue/outboxBus.js';
import { dispatchJob } from '../queue/outboxBus.js';
import { EVENT_TYPES } from '../../contracts/event-types.js';
import { LeadBotService } from '../../modules/marketing/services/lead-bot.service.js';
import { normalizePhoneNumber } from '../../modules/marketing/services/csv-parser.service.js';

const WHATSAPP_LEADER_LOCK = 'se_admissions_whatsapp_socket';

class WhatsAppManagerService {
  constructor() {
    this.sock = null;
    this.status = 'DISCONNECTED';
    this.connectedPhone = null;
    this.qrString = null;
    this.qrDataUrl = null;
    this.lastError = null;
    this.isPolling = false;
    this.isStarting = false;
    this.isStopped = false;
    this.pollTimer = null;
    this.pollBusy = false;
    this.pollTask = null;
    this.pollDelayMs = 500;
    this.reconnectTimer = null;
    this.statusHeartbeat = null;
    this.leaderConnection = null;
    this.reconnectDelayMs = 2000;
    this.qrListeners = [];
    this.studentQueues = new Map();
  }

  /**
   * Enqueues tasks per student phone number so that:
   * 1. Different students run concurrently in parallel with zero blocking
   * 2. Multiple rapid messages from the SAME student are processed in strict FIFO order
   */
  enqueueForStudent(phone, task) {
    const key = String(phone);
    const prev = this.studentQueues.get(key) || Promise.resolve();
    const next = prev.catch(() => {}).then(task);
    this.studentQueues.set(key, next);
    next.finally(() => {
      if (this.studentQueues.get(key) === next) {
        this.studentQueues.delete(key);
      }
    });
    return next;
  }

  static extractMessageText(content) {
    let message = content;
    for (let depth = 0; depth < 4; depth += 1) {
      const wrapped = message?.ephemeralMessage?.message ||
        message?.viewOnceMessage?.message ||
        message?.viewOnceMessageV2?.message ||
        message?.documentWithCaptionMessage?.message;
      if (!wrapped) break;
      message = wrapped;
    }
    return message?.conversation ||
      message?.extendedTextMessage?.text ||
      message?.imageMessage?.caption ||
      message?.videoMessage?.caption ||
      message?.documentMessage?.caption ||
      message?.buttonsResponseMessage?.selectedDisplayText ||
      message?.listResponseMessage?.title ||
      message?.templateButtonReplyMessage?.selectedDisplayText ||
      message?.interactiveResponseMessage?.body?.text ||
      '';
  }

  scheduleReconnect(db = pool, requestedDelayMs = null) {
    if (this.isStopped || this.reconnectTimer) return;
    const delay = requestedDelayMs ?? this.reconnectDelayMs;
    this.reconnectDelayMs = Math.min(this.reconnectDelayMs * 2, 30_000);
    console.warn(`[WhatsApp] Reconnecting in ${Math.ceil(delay / 1000)}s.`);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.startSocket(db);
    }, delay);
  }

  async stop() {
    const wasOwner = Boolean(this.sock || this.leaderConnection);
    this.isStopped = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    if (this.pollTimer) clearTimeout(this.pollTimer);
    this.pollTimer = null;
    this.isPolling = false;
    if (this.statusHeartbeat) clearInterval(this.statusHeartbeat);
    this.statusHeartbeat = null;
    if (this.sock) {
      const socket = this.sock;
      this.sock = null;
      try { socket.end(undefined); } catch {}
    }
    if (this.pollTask) await this.pollTask.catch(() => {});
    if (wasOwner) await this.recordStatus({ status: 'DISCONNECTED', error: 'WhatsApp service stopped.' });
    if (this.leaderConnection) {
      try { await this.leaderConnection.query('SELECT RELEASE_LOCK(?)', [WHATSAPP_LEADER_LOCK]); } catch {}
      this.leaderConnection.release();
      this.leaderConnection = null;
    }
  }

  async acquireLeaderLock(db) {
    if (this.leaderConnection) return true;
    if (typeof db.getConnection !== 'function') return true;
    const connection = await db.getConnection();
    try {
      const [rows] = await connection.query('SELECT GET_LOCK(?, 0) AS acquired', [WHATSAPP_LEADER_LOCK]);
      if (Number(rows?.[0]?.acquired) !== 1) {
        connection.release();
        return false;
      }
      this.leaderConnection = connection;
      return true;
    } catch (error) {
      connection.release();
      throw error;
    }
  }

  async recordStatus({ status, phone = null, qr = false, qrDataUrl = null, qrString = null, error = null }, db = pool) {
    try {
      this.status = status;
      if (phone) this.connectedPhone = phone;
      this.qrDataUrl = qrDataUrl;
      this.qrString = qrString;
      this.lastError = error;

      const payload = JSON.stringify({
        status,
        phone: this.connectedPhone,
        qr,
        qrDataUrl,
        qrString,
        error,
        updatedAt: new Date().toISOString(),
      });

      await db.execute(
        `INSERT INTO sys_settings (setting_key, setting_value)
         VALUES ('whatsapp_session_status', ?)
         ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value), updated_at = CURRENT_TIMESTAMP(3)`,
        [payload]
      );
    } catch (err) {
      console.warn('[WhatsApp Status DB write warning]:', err.message);
    }
  }

  async getStatus(db = pool) {
    // First check memory
    if (this.sock?.user) {
      const userJid = this.sock.user?.id || '';
      const userPhone = userJid.split(':')[0] || userJid.split('@')[0];
      return {
        connected: true,
        status: 'CONNECTED',
        phone: userPhone,
        qrDataUrl: null,
        qrString: null,
        updatedAt: new Date().toISOString(),
      };
    }

    // Check sys_settings in database
    try {
      const [rows] = await db.query(
        `SELECT setting_value, updated_at FROM sys_settings WHERE setting_key = 'whatsapp_session_status' LIMIT 1`
      );
      if (rows && rows.length) {
        const val = typeof rows[0].setting_value === 'string' ? JSON.parse(rows[0].setting_value) : rows[0].setting_value;
        return {
          connected: val?.status === 'CONNECTED',
          status: val?.status || 'DISCONNECTED',
          phone: val?.phone || this.connectedPhone || null,
          qrDataUrl: val?.qrDataUrl || this.qrDataUrl || null,
          qrString: val?.qrString || this.qrString || null,
          updatedAt: rows[0].updated_at ? new Date(rows[0].updated_at).toISOString() : new Date().toISOString(),
          error: val?.error || null,
        };
      }
    } catch {}

    return {
      connected: this.status === 'CONNECTED',
      status: this.status,
      phone: this.connectedPhone,
      qrDataUrl: this.qrDataUrl,
      qrString: this.qrString,
      updatedAt: new Date().toISOString(),
      error: this.lastError,
    };
  }

  async startSocket(db = pool) {
    this.isStopped = false;
    if (this.isStarting || this.sock) return;
    this.isStarting = true;

    try {
      if (!(await this.acquireLeaderLock(db))) {
        console.info('[WhatsApp] Another process owns the WhatsApp session; this process will retry shortly.');
        this.scheduleReconnect(db, 10_000);
        return;
      }
      const { state, saveCreds } = await useMySQLAuthState('default', db);
      const { version } = await fetchLatestBaileysVersion();
      if (this.isStopped) return;

      const socket = makeWASocket({
        version,
        auth: state,
        logger: pino({ level: 'silent' }),
        printQRInTerminal: false,
        syncFullHistory: false,
      });
      this.sock = socket;

      socket.ev.on('creds.update', saveCreds);

      socket.ev.on('connection.update', async (update) => {
        if (socket !== this.sock) return;
        const { connection, lastDisconnect, qr } = update;

        if (qr) {
          this.qrString = qr;
          try {
            this.qrDataUrl = await QRCode.toDataURL(qr, {
              margin: 2,
              width: 320,
              color: { dark: '#0f172a', light: '#ffffff' },
            });
          } catch (qrErr) {
            console.warn('[QR Render error]:', qrErr.message);
          }

          await this.recordStatus({
            status: 'NEEDS_QR',
            qr: true,
            qrDataUrl: this.qrDataUrl,
            qrString: qr,
          }, db);

          // Notify any waiting listeners
          while (this.qrListeners.length > 0) {
            const listener = this.qrListeners.shift();
            listener(this.qrDataUrl);
          }
        }

        if (connection === 'close') {
          const statusCode = lastDisconnect?.error?.output?.statusCode;
          const shouldReconnect = statusCode !== DisconnectReason.loggedOut;
          console.warn(`[WhatsApp] Connection closed (code ${statusCode || 'unknown'}).`);
          this.sock = null;
          if (this.statusHeartbeat) clearInterval(this.statusHeartbeat);
          this.statusHeartbeat = null;
          this.status = shouldReconnect ? 'RECONNECTING' : 'DISCONNECTED';
          await this.recordStatus({
            status: shouldReconnect ? 'RECONNECTING' : 'DISCONNECTED',
            error: statusCode ? `Closed code ${statusCode}` : 'Disconnected',
          }, db);

          if (shouldReconnect) this.scheduleReconnect(db);
        } else if (connection === 'open') {
          this.reconnectDelayMs = 2000;
          const userJid = socket.user?.id || '';
          const userPhone = userJid.split(':')[0] || userJid.split('@')[0];
          this.connectedPhone = userPhone;
          this.qrDataUrl = null;
          this.qrString = null;
          await this.recordStatus({
            status: 'CONNECTED',
            phone: userPhone,
            qr: false,
            qrDataUrl: null,
            qrString: null,
          }, db);
          if (this.statusHeartbeat) clearInterval(this.statusHeartbeat);
          this.statusHeartbeat = setInterval(() => {
            if (socket !== this.sock || !socket.user) return;
            void (async () => {
              try {
                if (this.leaderConnection) {
                  const [lockRows] = await this.leaderConnection.query(
                    'SELECT IS_USED_LOCK(?) AS owner, CONNECTION_ID() AS connectionId',
                    [WHATSAPP_LEADER_LOCK]
                  );
                  if (String(lockRows?.[0]?.owner) !== String(lockRows?.[0]?.connectionId)) {
                    throw new Error('WhatsApp process lock was lost.');
                  }
                }
                await this.recordStatus({ status: 'CONNECTED', phone: userPhone }, db);
              } catch (error) {
                console.error('[WhatsApp] Session ownership heartbeat failed:', error.message);
                if (socket !== this.sock) return;
                this.sock = null;
                if (this.statusHeartbeat) clearInterval(this.statusHeartbeat);
                this.statusHeartbeat = null;
                try { socket.end(undefined); } catch {}
                if (this.leaderConnection) {
                  try { this.leaderConnection.release(); } catch {}
                  this.leaderConnection = null;
                }
                this.status = 'RECONNECTING';
                await this.recordStatus({ status: 'RECONNECTING', error: error.message }, db);
                this.scheduleReconnect(db);
              }
            })();
          }, 30_000);
          console.info(`[WhatsApp] Connected as +${userPhone}.`);
        }
      });

      // Listen to inbound messages
      socket.ev.on('messages.upsert', async ({ messages, type }) => {
        if (type !== 'notify' || !Array.isArray(messages)) return;

        // Process all inbound student messages in parallel across students
        await Promise.allSettled(
          messages.map(async (msg) => {
            if (!msg.message || msg.key?.fromMe) return;
            const jid = msg.key?.remoteJid;
            if (!jid || isJidGroup(jid) || jid.endsWith('@broadcast')) return;

            const rawText = WhatsAppManagerService.extractMessageText(msg.message) ||
              'I received your message. I can currently read text and captions. Please send your question as text.';

            let senderPhone = null;
            if (jid.endsWith('@lid')) {
              const alt = msg.key.remoteJidAlt || msg.key.participantAlt || msg.key.participant;
              if (alt && (alt.endsWith('@s.whatsapp.net') || alt.includes('@s.whatsapp.net'))) {
                senderPhone = normalizePhoneNumber(alt.split('@')[0]);
              }
            }
            if (!senderPhone) {
              senderPhone = normalizePhoneNumber(jid.split('@')[0]);
            }
            if (!senderPhone) return;
            console.info(`[WhatsApp] Incoming message from +${senderPhone}; queueing a reply.`);

            // Enqueue sequentially for this specific student, but concurrently across other students
            return this.enqueueForStudent(senderPhone, async () => {
              try {
                await socket.sendPresenceUpdate('composing', jid).catch(() => {});
                const turnResult = await LeadBotService.processIncomingMessage({
                  fromPhone: senderPhone,
                  messageBody: rawText,
                  queueReply: true,
                  recipientJid: jid,
                }, db);
                if (!turnResult?.leadId && turnResult?.reply) {
                  await dispatchJob({
                    queueName: 'whatsapp_replies',
                    jobType: EVENT_TYPES.WHATSAPP_MESSAGE,
                    payload: { recipientPhone: senderPhone, messageType: 'TRANSACTIONAL', messageText: turnResult.reply },
                  });
                }
              } catch (err) {
                console.error(`[LeadBot Error for ${senderPhone}]:`, err.message);
                try {
                  await dispatchJob({
                    queueName: 'whatsapp_replies',
                    jobType: EVENT_TYPES.WHATSAPP_MESSAGE,
                    payload: {
                      recipientPhone: senderPhone,
                      messageType: 'TRANSACTIONAL',
                      messageText: 'Thank you for your message. I am having a temporary issue and will reply as soon as I can. Please send your question as text if you sent a voice note or attachment.',
                      metadata: { recipientJid: jid },
                    },
                  });
                } catch (queueErr) {
                  console.error(`[WhatsApp Reply Queue Error for ${senderPhone}]:`, queueErr.message);
                }
              } finally {
                await socket.sendPresenceUpdate('paused', jid).catch(() => {});
              }
            });
          })
        );
      });

      this.startOutboxPollingLoop(db);
    } catch (err) {
      console.warn('[WhatsApp Socket start deferred]:', err.message);
      this.status = 'RECONNECTING';
      this.lastError = err.message;
      await this.recordStatus({ status: 'RECONNECTING', error: err.message }, db);
      if (!this.isStopped) this.scheduleReconnect(db);
    } finally {
      this.isStarting = false;
    }
  }

  async resetSession(db = pool) {
    try {
      if (!(await this.acquireLeaderLock(db))) {
        throw new Error('Another process currently owns the WhatsApp session. Stop that process before resetting the session.');
      }
      if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
      if (this.statusHeartbeat) clearInterval(this.statusHeartbeat);
      this.statusHeartbeat = null;
      if (this.sock) {
        const socket = this.sock;
        this.sock = null;
        try { socket.end(undefined); } catch {}
      }
      this.isStopped = false;

      // Wipe session credentials from sys_baileys_auth
      await db.execute(`DELETE FROM sys_baileys_auth WHERE session_id = 'default'`);

      this.connectedPhone = null;
      this.qrDataUrl = null;
      this.qrString = null;
      this.status = 'NEEDS_QR';

      await this.recordStatus({
        status: 'NEEDS_QR',
        phone: null,
        qr: true,
        qrDataUrl: null,
      }, db);

      // Start socket and wait for fresh QR
      const qrPromise = new Promise((resolve) => {
        const timer = setTimeout(() => resolve(null), 8000);
        this.qrListeners.push((dataUrl) => {
          clearTimeout(timer);
          resolve(dataUrl);
        });
      });

      void this.startSocket(db);
      const generatedQrUrl = await qrPromise;

      return {
        status: 'NEEDS_QR',
        qrDataUrl: generatedQrUrl || this.qrDataUrl,
        message: 'Session reset. Scan the QR code to pair your WhatsApp number.',
      };
    } catch (err) {
      throw new Error(`Failed to reset WhatsApp session: ${err.message}`);
    }
  }

  startOutboxPollingLoop(db = pool) {
    if (this.isPolling) return;
    this.isPolling = true;
    const poll = async () => {
      if (!this.isPolling || this.isStopped) return;
      if (this.pollBusy || !this.sock?.user || this.status !== 'CONNECTED') {
        this.pollTimer = setTimeout(() => { this.pollTask = poll(); }, this.pollDelayMs);
        return;
      }
      this.pollBusy = true;
      try {
        const socket = this.sock;
        const { jobs, lockOwner } = await claimJobs({ batchSize: 1, jobTypes: [EVENT_TYPES.WHATSAPP_MESSAGE] });
        for (const job of jobs) {
          const heartbeat = setInterval(() => {
            void extendLease(job.id, lockOwner).catch((error) => console.error(`[WhatsApp] Lease renewal failed for job ${job.id}:`, error.message));
          }, 20_000);
          const { recipientPhone, messageText } = job.payload;
          const jid = job.payload?.metadata?.recipientJid || `${recipientPhone}@s.whatsapp.net`;
          try {
            if (socket !== this.sock || !socket.user) throw new Error('WhatsApp disconnected before delivery.');
            await socket.sendMessage(jid, { text: messageText });
            await completeJob(job.id, lockOwner);
            if (job.payload?.metadata?.snapshotId && job.payload?.metadata?.studentId) {
              await db.execute(
                `UPDATE mrt_entries SET notification_sent = TRUE, notification_sent_at = CURRENT_TIMESTAMP(3)
                 WHERE snapshot_id = ? AND student_id = ?`,
                [job.payload.metadata.snapshotId, job.payload.metadata.studentId]
              ).catch((error) => console.error('[WhatsApp] Could not update notification status:', error.message));
            }
            console.info(`[WhatsApp] Sent outbox job ${job.id} to ${jid}.`);
          } catch (deliveryErr) {
            console.error(`[WhatsApp] Delivery attempt ${job.attempts} failed for job ${job.id} (${jid}):`, deliveryErr.message);
            if (job.attempts >= 8) {
              console.error(`[WhatsApp] Job ${job.id} exhausted retries and is marked FAILED. Check the recipient number and WhatsApp connection.`);
            }
            await retryJob(job, lockOwner, deliveryErr, {
              maxAttempts: 8,
              delaySeconds: [5, 15, 30, 60, 120, 300, 600],
            }).catch((error) => console.error(`[WhatsApp] Could not schedule retry for job ${job.id}:`, error.message));
          } finally {
            clearInterval(heartbeat);
          }
        }
        this.pollDelayMs = 500;
      } catch (error) {
        console.error('[WhatsApp] Outbox poll failed:', error.message);
        this.pollDelayMs = Math.min(this.pollDelayMs * 2, 30_000);
      } finally {
        this.pollBusy = false;
        if (this.isPolling && !this.isStopped) {
          this.pollTimer = setTimeout(() => { this.pollTask = poll(); }, this.pollDelayMs);
        }
      }
    };
    this.pollTask = poll();
  }
}

export const WhatsAppManager = new WhatsAppManagerService();
