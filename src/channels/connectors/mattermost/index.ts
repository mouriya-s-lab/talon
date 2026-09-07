/**
 * Mattermost channel connector — public surface.
 */

export {
  MattermostConnector,
  decodeExternalThreadId,
  type MattermostConnectorTestHooks,
} from './mattermost-connector.js';
export {
  decideTriage,
  hasMention,
  type TriageInput,
  type TriageContext,
} from './mattermost-triage.js';
export { markdownToMattermost } from './mattermost-format.js';
export {
  parseMattermostAuth,
  type MattermostAuth,
  type MattermostChannelConfig,
  type MattermostChannelMeta,
  type MattermostChannelType,
  type MattermostPost,
  type MattermostTriageDecision,
  type MattermostUser,
  type MattermostWsFrame,
} from './mattermost-types.js';
export {
  parsePostedFrame,
  projectToInboundEvent,
  type ParsedPostedFrame,
} from './mattermost-inbound.js';
export {
  createMattermostRestClient,
  deriveWebsocketUrl,
  normalizeBaseUrl,
  type MattermostRestClient,
  type RestClientOptions,
  type CreatePostInput,
  type UploadFileInput,
} from './mattermost-rest.js';
export {
  MattermostWsClient,
  defaultWsFactory,
  type WsClientOptions,
  type WsFactory,
  type WsLike,
} from './mattermost-ws.js';
