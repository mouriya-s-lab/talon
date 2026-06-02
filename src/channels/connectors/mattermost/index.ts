/**
 * Mattermost channel connector — public surface.
 */

export { MattermostConnector } from './mattermost-connector.js';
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
