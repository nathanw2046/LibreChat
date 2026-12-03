import axios from 'axios';
import { EModelEndpoint } from 'librechat-data-provider';
import type { Response } from 'express';
import type { ModelsServiceDeps } from './service';
import type { ServerRequest } from '~/types';
import { resolveServedCustomEndpoints } from '~/endpoints/custom/config';
import { respondAuthenticationFailure } from '~/auth/failure';
import { getAppConfigOptionsFromUser } from '~/app/service';
import { resolveHeaders } from '~/utils';

/** A server-only same-origin metadata bridge for permission-aware gateways. */
export function createModelAccessController(deps: Pick<ModelsServiceDeps, 'getAppConfig'>) {
  return async (req: ServerRequest, res: Response): Promise<Response> => {
    try {
      const name = req.query.endpoint;
      if (typeof name !== 'string' || !name)
        return res.status(400).json({ error: 'Invalid endpoint' });
      const config = req.config ?? (await deps.getAppConfig(getAppConfigOptionsFromUser(req.user)));
      const definitions = config?.endpoints?.[EModelEndpoint.custom] ?? [];
      const endpoint = resolveServedCustomEndpoints(definitions).get(name);
      if (!endpoint?.models?.strict || !endpoint.resourcesURL) {
        return res.status(404).json({ error: 'Model metadata not configured' });
      }
      const url = new URL(endpoint.resourcesURL);
      if (url.origin !== new URL(endpoint.baseURL).origin || url.username || url.password) {
        return res.status(503).json({ error: 'Invalid model metadata configuration' });
      }
      const headers = resolveHeaders({
        headers: endpoint.headers,
        user: req.user,
        stripUnresolved: true,
      });
      if (
        !Object.entries(headers).some(
          ([key, value]) => key.toLowerCase() === 'authorization' && /^Bearer \S+$/.test(value),
        )
      ) {
        return res.status(401).json({ error: 'User token unavailable' });
      }
      const response = await axios.get(url.toString(), {
        headers,
        timeout: 5000,
        maxRedirects: 0,
        maxContentLength: 1024 * 1024,
      });
      const body = response.data;
      if (!Array.isArray(body?.models) || body.models.length > 1000)
        throw new Error('Invalid metadata');
      const models = body.models.map((model: Record<string, unknown>) => {
        if (typeof model.model_id !== 'string' || typeof model.display_name !== 'string')
          throw new Error('Invalid metadata');
        return {
          model_id: model.model_id,
          display_name: model.display_name,
          source: model.source,
          valid_from: model.valid_from,
          valid_until: model.valid_until,
        };
      });
      return res.json({
        models,
        policy_version: body.policy_version,
        catalog_version: body.catalog_version,
        checked_at: body.checked_at,
        quota: { status: body.quota?.status === 'not_configured' ? 'not_configured' : 'unknown' },
      });
    } catch (error) {
      return respondAuthenticationFailure(error, res, {
        status: 503,
        body: { error: 'Model metadata unavailable' },
      });
    }
  };
}
