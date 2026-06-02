# Trunk patches in `mouriya-s-lab/talon`

This fork tracks `ivo-toby/talon` via rebase. Most customizations are
additive (new files under `src/channels/connectors/<name>/`, new skills,
new docs). Some changes must land in upstream files because there is no
extension / register API for the affected concern. Each such "trunk patch"
is registered below — every upstream rebase walks this list, confirms each
patch still applies, and checks whether upstream has introduced an API that
would let us migrate the customization out of upstream files.

Verification after rebase:

```bash
npm run build && npm run lint && \
  npx vitest run tests/unit/channels/connectors/mattermost/
```

If `ChannelConfigSchema.safeParse({type:'mattermost',...})` rejects or
`createConnector('mattermost', ...)` returns `null`, the rebase wiped a
patch and it must be re-applied.

---

## mattermost connector (umbrella `mouriya-s-lab/talon#1`)

Four upstream files are touched. The RFC umbrella body listed three; the
fourth (`src/cli/config-utils.ts`) was missed during drafting because that
table duplicates the schema enum at a different layer.

### 1. `src/core/config/config-schema.ts`

- **Concern**: `ChannelConfigSchema.type` is a zod `z.enum([...])` literal
  list — unknown types are rejected at config-load time.
- **Patch**: add `'mattermost'` to the enum.
- **Removal condition**: upstream introduces a `registerChannelType(name)`
  API or moves the enum to a runtime-augmented registry. When that lands,
  drop this patch and call the registry from the connector's
  `src/channels/connectors/mattermost/index.ts`.

### 2. `src/cli/config-utils.ts`

- **Concern**: `VALID_CHANNEL_TYPES` is a frozen tuple, manually kept in
  sync with `ChannelConfigSchema.type`. `addChannel()` and the setup skill
  both gate on this.
- **Patch**: add `'mattermost'` to the tuple.
- **Removal condition**: same as patch #1 — once channels self-register a
  CLI-visible type, drop this duplicate list.

### 3. `src/daemon/channel-factory.ts`

- **Concern**: `createConnector(type, ...)` is a switch that instantiates
  a connector class per known type.
- **Patch**: import `MattermostConnector` + `MattermostChannelConfig`,
  add `case 'mattermost'` returning a new instance.
- **Removal condition**: upstream replaces the factory switch with a
  registry whose entries are populated by connector modules at import
  time. The Mattermost module would then self-register via that API.

### 4. `src/cli/commands/add-channel.ts`

- **Concern**: `buildPlaceholderConfig(type)` is a switch keyed on channel
  type returning a stub yaml object for the `talonctl add-channel` flow.
- **Patch**: add `case 'mattermost'` returning the connector's placeholder
  config (`baseUrl`, `token`, `channels`, `allowDirectMessages`,
  `requireMention`).
- **Removal condition**: same as patch #3 — once channels register their
  placeholder via a registry, drop this case.

---

## Maintenance checklist (run at every rebase)

1. `git rebase upstream/main` — resolve any conflicts in the four files
   above. Expected conflict sites are narrow (one line in each except
   `channel-factory.ts` which has two adjacent lines).
2. Re-run the verification command at the top of this file.
3. For each patch above, check upstream commits since last rebase for any
   change introducing a register API or moving the data structure. If
   found, migrate the customization out of upstream and remove the patch
   entry here.
4. If a patch's removal condition has been met but migration is deferred,
   add a `TODO(<rebase-date>):` line to the patch entry so it surfaces at
   the next rebase.
