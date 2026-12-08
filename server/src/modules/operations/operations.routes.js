import { Router } from 'express';
import { authenticate, requirePermission } from '../auth/index.js';
import { PERMISSIONS } from '../auth/auth.constants.js';
import { OperationsController } from './operations.controller.js';

export const operationsRoutes = Router();

operationsRoutes.get('/outbox', authenticate, requirePermission(PERMISSIONS.SETTINGS_MANAGE), OperationsController.listOutbox);
operationsRoutes.post('/outbox/:jobId/retry', authenticate, requirePermission(PERMISSIONS.SETTINGS_MANAGE), OperationsController.retryOutboxJob);
