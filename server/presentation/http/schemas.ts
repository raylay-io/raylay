import { t } from 'elysia'

/**
 * App descriptor schema — deliberately permissive at the Elysia validator level;
 * full validation happens in `validateAppDescriptor` so error messages match the domain layer.
 */
export const appDescriptorSchema = t.Object({
  appId: t.String({ minLength: 3, maxLength: 32 }),
  runtimeApiVersion: t.String({ minLength: 5, maxLength: 32 }),
  title: t.Optional(t.String({ maxLength: 80 })),
  icon: t.Optional(t.String({ maxLength: 8 })),
  capabilities: t.Optional(t.Array(t.String())),
  config: t.Optional(t.Record(t.String(), t.Unknown())),
})

export const createRoomSchema = t.Object({
  mode: t.Optional(t.Union([t.Literal('controller'), t.Literal('broadcast'), t.Literal('edge')])),
  relayEnabled: t.Optional(t.Boolean()),
  app: t.Optional(appDescriptorSchema),
})

export const resolveTokenSchema = t.Object({
  token: t.String({ minLength: 16, maxLength: 128 }),
})
