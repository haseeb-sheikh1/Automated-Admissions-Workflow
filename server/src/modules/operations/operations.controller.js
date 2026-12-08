import { pool } from '../../core/db/pool.js';
import { logAudit } from '../../core/audit/audit-logger.js';
import { AppError } from '../../core/errors/app-error.js';

const VALID_STATUSES = new Set(['PENDING', 'PROCESSING', 'COMPLETED', 'FAILED']);

export class OperationsController {
  static async listOutbox(req, res, next) {
    try {
      const status = String(req.query.status || 'FAILED').toUpperCase();
      if (!VALID_STATUSES.has(status)) throw new AppError(400, 'INVALID_JOB_STATUS', 'Choose a valid background job status.');
      const limit = Math.min(100, Math.max(1, Number.parseInt(req.query.limit, 10) || 50));
      const offset = Math.max(0, Number.parseInt(req.query.offset, 10) || 0);
      const [counts] = await pool.query(`SELECT status, COUNT(*) AS total FROM outbox_jobs GROUP BY status`);
      const summary = Object.fromEntries([...VALID_STATUSES].map((value) => [value, 0]));
      for (const row of counts) summary[row.status] = Number(row.total);
      const [jobs] = await pool.execute(
        `SELECT id, queue_name, job_type, status, attempts, available_at, locked_at, last_error, created_at, updated_at
           FROM outbox_jobs WHERE status = ? ORDER BY updated_at DESC, id DESC LIMIT ? OFFSET ?`,
        [status, limit, offset],
      );
      res.json({
        status: 'success',
        data: {
          summary,
          jobs: jobs.map((job) => ({
            ...job,
            id: String(job.id),
            attempts: Number(job.attempts),
            last_error: job.last_error ? String(job.last_error).replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 800) : null,
          })),
          limit,
          offset,
        },
      });
    } catch (error) { next(error); }
  }

  static async retryOutboxJob(req, res, next) {
    let connection;
    try {
      const jobId = String(req.params.jobId || '');
      if (!/^\d{1,20}$/.test(jobId) || /^0+$/.test(jobId)) {
        throw new AppError(400, 'INVALID_JOB_ID', 'The background job ID is invalid.');
      }
      connection = await pool.getConnection();
      await connection.beginTransaction();
      const [result] = await connection.execute(
        `UPDATE outbox_jobs
            SET status = 'PENDING', attempts = 0, available_at = CURRENT_TIMESTAMP(3),
                locked_at = NULL, lock_owner = NULL, last_error = NULL
          WHERE id = ? AND status = 'FAILED'`,
        [jobId],
      );
      if (!result.affectedRows) {
        await connection.rollback();
        throw new AppError(409, 'JOB_NOT_RETRYABLE', 'This job is no longer failed. Refresh the list and try again.');
      }
      await logAudit({
        connection,
        actorId: req.auth.userId,
        action: 'OUTBOX_JOB_RETRIED',
        entityTable: 'outbox_jobs',
        entityId: jobId,
        after: { status: 'PENDING' },
        ipAddress: req.ip,
      });
      await connection.commit();
      res.json({ status: 'success', data: { jobId, status: 'PENDING' } });
    } catch (error) {
      if (connection) await connection.rollback().catch(() => {});
      next(error);
    } finally {
      connection?.release();
    }
  }
}
