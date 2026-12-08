import { apiRequest } from '../../core/api/apiClient.js';

export const operationsApi = {
  async listOutbox(status = 'FAILED') {
    const params = new URLSearchParams({ status, limit: '100' });
    const res = await apiRequest(`/ops/outbox?${params}`, {}, true);
    return res.data;
  },

  async retryOutboxJob(jobId) {
    return apiRequest(`/ops/outbox/${encodeURIComponent(jobId)}/retry`, { method: 'POST' }, true);
  },
};
