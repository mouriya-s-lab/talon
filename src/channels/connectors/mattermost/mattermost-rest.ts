/**
 * Mattermost REST helpers.
 *
 * REST operations delegate to `@mouriya-s-lab/mattermost-ts-client`, the
 * OpenAPI-generated client mandated by the RFC umbrella `mouriya-s-lab/talon#1`
 * (Hey API: typed sdk + zod over the official Mattermost v4 spec). Each
 * operation maps the generated client's `{ data, error, response }` result to
 * either the connector's domain type or a `ChannelError`, so the connector can
 * keep composing with `Result` at its own boundary.
 *
 * Pure URL/auth helpers (`normalizeBaseUrl`, `deriveWebsocketUrl`,
 * `authHeader`) stay here — the WS client and connector import them.
 */

import {
  createMattermostClient,
  createPost as sdkCreatePost,
  getChannel as sdkGetChannel,
  getUser as sdkGetUser,
  uploadFile as sdkUploadFile,
} from '@mouriya-s-lab/mattermost-ts-client';

import { ChannelError } from '../../../core/errors/error-types.js';
import type {
  MattermostAuth,
  MattermostChannelMeta,
  MattermostPost,
  MattermostUser,
} from './mattermost-types.js';

// ---------------------------------------------------------------------------
// URL helpers
// ---------------------------------------------------------------------------

/**
 * Normalize a Mattermost base URL.
 *
 * - Strips trailing slashes.
 * - Strips trailing `/api/v4` (the caller's REST builder appends it).
 * - Throws if the result is empty.
 */
export function normalizeBaseUrl(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/u, '');
  if (trimmed.length === 0) {
    throw new ChannelError('mattermost: `baseUrl` must not be empty.');
  }
  return trimmed.endsWith('/api/v4') ? trimmed.slice(0, -'/api/v4'.length) : trimmed;
}

/**
 * Build the WebSocket URL from a normalized REST base URL.
 * `https://host` → `wss://host/api/v4/websocket`,
 * `http://host`  → `ws://host/api/v4/websocket`.
 */
export function deriveWebsocketUrl(baseUrl: string): string {
  const normalized = normalizeBaseUrl(baseUrl);
  if (normalized.startsWith('https://')) {
    return `wss://${normalized.slice('https://'.length)}/api/v4/websocket`;
  }
  if (normalized.startsWith('http://')) {
    return `ws://${normalized.slice('http://'.length)}/api/v4/websocket`;
  }
  throw new ChannelError(
    `mattermost: \`baseUrl\` must start with http:// or https:// — got "${baseUrl}".`,
  );
}

/**
 * Build an `Authorization: Bearer <token>` header from any auth variant.
 * All three Mattermost auth kinds (PAT, session, OAuth bearer) send the
 * same Authorization Bearer form at the HTTP layer.
 */
export function authHeader(auth: MattermostAuth): string {
  return `Bearer ${auth.token}`;
}

// ---------------------------------------------------------------------------
// REST client
// ---------------------------------------------------------------------------

/**
 * Injectable REST client surface. The connector receives one of these in
 * `start()`. Tests substitute a fake.
 */
export interface MattermostRestClient {
  getMe(): Promise<MattermostUser>;
  getChannel(channelId: string): Promise<MattermostChannelMeta>;
  createPost(input: CreatePostInput): Promise<MattermostPost>;
  uploadFiles(channelId: string, files: readonly UploadFileInput[]): Promise<readonly string[]>;
}

export interface CreatePostInput {
  channel_id: string;
  message: string;
  root_id?: string;
  file_ids?: readonly string[];
}

export interface UploadFileInput {
  filename: string;
  mimeType: string;
  data: Buffer;
}

export interface RestClientOptions {
  baseUrl: string;
  auth: MattermostAuth;
  /** Override the client's `fetch` — used by tests. */
  fetchImpl?: typeof globalThis.fetch;
}

/** Shape every generated-sdk call resolves to (Hey API result envelope). */
interface SdkResult {
  data?: unknown;
  error?: unknown;
  response: Response;
}

/**
 * Default implementation backed by `@mouriya-s-lab/mattermost-ts-client`.
 * The generated sdk functions return `{ data, error, response }` (they do not
 * throw on HTTP errors by default); we normalize that envelope to a domain
 * value or a `ChannelError` here so the connector boundary stays unchanged.
 */
export function createMattermostRestClient(opts: RestClientOptions): MattermostRestClient {
  const client = createMattermostClient({
    baseUrl: normalizeBaseUrl(opts.baseUrl),
    token: opts.auth.token,
    ...(opts.fetchImpl ? { fetch: opts.fetchImpl } : {}),
  });

  async function call<T>(label: string, pending: Promise<SdkResult>): Promise<T> {
    let res: SdkResult;
    try {
      res = await pending;
    } catch (e) {
      throw new ChannelError(
        `mattermost: ${label} network error: ${String(e)}`,
        e instanceof Error ? e : undefined,
      );
    }
    if (res.error !== undefined || !res.response.ok) {
      const detail =
        res.error !== undefined ? JSON.stringify(res.error).slice(0, 256) : '';
      throw new ChannelError(
        `mattermost: ${label} returned HTTP ${res.response.status}${detail ? `: ${detail}` : ''}`,
      );
    }
    return res.data as T;
  }

  return {
    getMe: () =>
      call<MattermostUser>(
        'GET /users/me',
        sdkGetUser({ client, path: { user_id: 'me' } }) as unknown as Promise<SdkResult>,
      ),
    getChannel: (channelId) =>
      call<MattermostChannelMeta>(
        `GET /channels/${channelId}`,
        sdkGetChannel({ client, path: { channel_id: channelId } }) as unknown as Promise<SdkResult>,
      ),
    createPost: (input) =>
      call<MattermostPost>(
        'POST /posts',
        sdkCreatePost({
          client,
          body: {
            channel_id: input.channel_id,
            message: input.message,
            ...(input.root_id === undefined ? {} : { root_id: input.root_id }),
            ...(input.file_ids === undefined ? {} : { file_ids: [...input.file_ids] }),
          },
        }) as unknown as Promise<SdkResult>,
      ),
    uploadFiles: async (channelId, files): Promise<readonly string[]> => {
      if (files.length === 0) return [];
      // The generated `uploadFile` models a single file per call (multipart via
      // Hey API's formData serializer). Upload sequentially to preserve order.
      const ids: string[] = [];
      for (const f of files) {
        const blob = new Blob([new Uint8Array(f.data)], { type: f.mimeType });
        const data = await call<{ file_infos?: ReadonlyArray<{ id: string }> }>(
          'POST /files',
          sdkUploadFile({
            client,
            body: { files: blob, channel_id: channelId },
          }) as unknown as Promise<SdkResult>,
        );
        const id = data.file_infos?.[0]?.id;
        if (id === undefined) {
          throw new ChannelError(
            `mattermost: POST /files returned no file id for "${f.filename}".`,
          );
        }
        ids.push(id);
      }
      if (ids.length !== files.length) {
        throw new ChannelError(
          `mattermost: uploaded ${ids.length} ids for ${files.length} files (mismatch).`,
        );
      }
      return ids;
    },
  };
}
