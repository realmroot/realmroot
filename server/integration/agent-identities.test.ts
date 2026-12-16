import { applyD1Migrations, env, reset } from 'cloudflare:test'
import {
  agent,
  agentApplicationCreation,
  agentAuditEvent,
  agentCapabilityGrant,
  agentHost,
  agentIdentity,
  agentIdentityBinding,
  approvalRequest,
  externalTokenLease,
  providerCredential,
  resourceScopeEntitlement,
} from '@server/db/schema'
import { agentGovernanceAuditRecord } from '@server/usecases/agent-audit'
import {
  createAdditionalAgentEnrollmentIntent,
  createAgentEnrollmentIntent,
  createAgentWithInstallation,
  deleteAgentIdentity,
  getAgent,
} from '@server/usecases/agent-identities'
import { createResource } from '@server/usecases/authorization'
import {
  createAccessRequest,
  createAccessRequestCredential,
  listAgentResourceServers,
} from '@server/usecases/external-resources'
import type { CreateAgent } from '@shared/api/agent-api'
import { uuidV7Pattern } from '@shared/api/identifiers'
import { realmrootCliClientId, realmrootOrganizationClaim } from '@shared/oauth-token-profile'
import { eq } from 'drizzle-orm'
import { decodeProtectedHeader, exportJWK, generateKeyPair, importJWK, type JWK, jwtVerify, SignJWT } from 'jose'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  baseURL,
  createHarness,
  createUser,
  resourceOpenApiFetch as describedResourceFetch,
  type Harness,
  platformOrganizationId,
  realmrootResourceServerId,
  seedAgent,
  signIn,
  signInAdmin,
} from './harness'

afterEach(async () => {
  await reset()
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS)
})

describe('Agent identity enrollment over real D1', () => {
  let harness: Harness
  let adminCookie: string
  let ownerCookie: string
  let userId: string

  beforeEach(async () => {
    harness = await createHarness({ validAudiences: [baseURL, `${baseURL}/api`] })
    adminCookie = await signInAdmin(harness)
    userId = await createUser(harness, adminCookie, {
      email: 'identity-owner@example.com',
      username: 'identityowner',
      displayName: 'Identity Owner',
      password: 'identity-owner-password-2026',
    })
    const membership = await harness.request(`/api/organizations/${platformOrganizationId}/members`, {
      method: 'POST',
      headers: jsonHeaders(adminCookie),
      body: JSON.stringify({ userId, roles: ['owner'] }),
    })
    expect(membership.status, await membership.clone().text()).toBe(201)
    ownerCookie = await signIn(harness, 'identity-owner@example.com', 'identity-owner-password-2026')
  })

  it('creates an active User-owned Agent without an approval resource [spec: agent-identity/application-agent-creation]', async () => {
    const { publicKey } = await generateKeyPair('Ed25519')
    const publicJwk = { ...(await exportJWK(publicKey)), kid: 'ama-key-1' } as CreateAgent['installation']['publicKey']
    const input: CreateAgent = {
      username: 'ama-worker',
      name: 'AMA Worker',
      runtime: 'ama',
      installation: {
        agentId: 'ama-protocol-agent-1',
        hostId: 'ama-host-1',
        name: 'AMA Runner',
        kid: 'ama-key-1',
        publicKey: publicJwk,
      },
    }

    const created = await createAgentWithInstallation(harness.deps, input, {
      applicationId: 'ama-application',
      actorUserId: userId,
      issuer: 'http://localhost/api/auth',
      idempotencyKey: 'ama-agent-1',
    })
    const replay = await createAgentWithInstallation(harness.deps, input, {
      applicationId: 'ama-application',
      actorUserId: userId,
      issuer: 'http://localhost/api/auth',
      idempotencyKey: 'ama-agent-1',
    })

    expect(created).toMatchObject({ replayed: false, agent: { status: 'active', subject: expect.any(String) } })
    expect(replay).toEqual({ replayed: true, agent: created.agent })
    expect(created.agent.id).toMatch(uuidV7Pattern)
    expect(created.agent.subject).toMatch(uuidV7Pattern)
    await expect(
      createAgentWithInstallation(
        harness.deps,
        { ...input, name: 'Changed' },
        {
          applicationId: 'ama-application',
          actorUserId: userId,
          issuer: 'http://localhost/api/auth',
          idempotencyKey: 'ama-agent-1',
        },
      ),
    ).rejects.toMatchObject({ status: 409 })
    await expect(
      createAgentWithInstallation(harness.deps, input, {
        applicationId: 'ama-application',
        actorUserId: userId,
        issuer: 'http://localhost/api/auth',
        idempotencyKey: 'different-key-same-installation',
      }),
    ).rejects.toMatchObject({ status: 409 })
    const [protocolAgents, hosts, identities, bindings, audits, reservations, approvals] = await Promise.all([
      harness.db.select().from(agent),
      harness.db.select().from(agentHost),
      harness.db.select().from(agentIdentity),
      harness.db.select().from(agentIdentityBinding).where(eq(agentIdentityBinding.agentIdentityId, created.agent.id)),
      harness.db.select().from(agentAuditEvent).where(eq(agentAuditEvent.agentIdentityId, created.agent.id)),
      harness.db
        .select()
        .from(agentApplicationCreation)
        .where(eq(agentApplicationCreation.agentIdentityId, created.agent.id)),
      harness.db.select().from(approvalRequest),
    ])
    expect(protocolAgents.filter((item) => item.name === 'AMA Worker')).toHaveLength(1)
    expect(hosts.filter((item) => item.name === 'AMA Runner')).toHaveLength(1)
    expect(identities).toEqual([expect.objectContaining({ ownerUserId: userId })])
    expect(protocolAgents).toContainEqual(expect.objectContaining({ name: 'AMA Worker', userId }))
    expect(hosts).toContainEqual(expect.objectContaining({ name: 'AMA Runner', userId }))
    expect(bindings).toHaveLength(1)
    expect(bindings[0]?.id).toMatch(uuidV7Pattern)
    expect(audits).toEqual([
      expect.objectContaining({
        action: 'agent.identity_enrolled',
        result: 'allowed',
        controllerUserId: userId,
        agentIdentityId: created.agent.id,
        hostId: 'ama-host-1',
      }),
    ])
    expect(audits[0]?.id).toMatch(uuidV7Pattern)
    expect(reservations).toEqual([
      expect.objectContaining({
        id: expect.stringMatching(uuidV7Pattern),
        applicationId: 'ama-application',
        actorUserId: userId,
        idempotencyKey: 'ama-agent-1',
        requestFingerprint: expect.stringMatching(/^[0-9a-f]{64}$/),
        agentIdentityId: created.agent.id,
      }),
    ])
    expect(approvals).toHaveLength(0)
  })

  it('reads historical prefixed Agent identity and subject values without generating them [spec: agent-identity/application-agent-creation]', async () => {
    const now = new Date()
    await harness.db.insert(agentIdentity).values({
      id: 'agi_historical',
      issuer: 'http://localhost/api/auth',
      subject: 'agt_historical',
      username: 'historical-agent',
      name: 'Historical Agent',
      runtime: 'legacy',
      ownerUserId: userId,
      status: 'active',
      deletedAt: null,
      createdAt: now,
      updatedAt: now,
    })

    await expect(getAgent(harness.deps, 'agi_historical')).resolves.toMatchObject({
      id: 'agi_historical',
      subject: 'agt_historical',
    })
  })

  it('replays a successful pre-reservation deployment and lazily records its UUIDv7 reservation [spec: agent-identity/application-agent-creation]', async () => {
    const fixture = await seedLegacyApplicationAgent(harness, userId, 'rollout-replay')

    const replay = await createAgentWithInstallation(harness.deps, fixture.input, fixture.context)

    expect(replay).toEqual({ agent: expect.objectContaining({ id: fixture.identityId }), replayed: true })
    const [identities, bindings, protocolAgents, hosts, audits, reservations] = await Promise.all([
      harness.db.select().from(agentIdentity),
      harness.db.select().from(agentIdentityBinding),
      harness.db.select().from(agent),
      harness.db.select().from(agentHost),
      harness.db.select().from(agentAuditEvent),
      harness.db.select().from(agentApplicationCreation),
    ])
    expect(identities).toHaveLength(1)
    expect(bindings).toHaveLength(1)
    expect(protocolAgents).toHaveLength(1)
    expect(hosts).toHaveLength(1)
    expect(audits).toHaveLength(1)
    expect(reservations).toEqual([
      expect.objectContaining({
        id: expect.stringMatching(uuidV7Pattern),
        agentIdentityId: fixture.identityId,
        applicationId: fixture.context.applicationId,
        actorUserId: userId,
        idempotencyKey: fixture.context.idempotencyKey,
        requestFingerprint: expect.stringMatching(/^[0-9a-f]{64}$/),
      }),
    ])
  })

  it('concurrently replays one pre-reservation deployment through one winning durable reservation [spec: agent-identity/application-agent-creation]', async () => {
    const fixture = await seedLegacyApplicationAgent(harness, userId, 'rollout-concurrent')

    const results = await Promise.all([
      createAgentWithInstallation(harness.deps, fixture.input, fixture.context),
      createAgentWithInstallation(harness.deps, fixture.input, fixture.context),
    ])

    expect(results).toEqual([
      { agent: expect.objectContaining({ id: fixture.identityId }), replayed: true },
      { agent: expect.objectContaining({ id: fixture.identityId }), replayed: true },
    ])
    await expect(
      harness.db
        .select()
        .from(agentApplicationCreation)
        .where(eq(agentApplicationCreation.idempotencyKey, fixture.context.idempotencyKey)),
    ).resolves.toHaveLength(1)
  })

  it('rejects changed data for a pre-reservation deployment without recording a reservation [spec: agent-identity/application-agent-creation]', async () => {
    const fixture = await seedLegacyApplicationAgent(harness, userId, 'rollout-conflict')

    await expect(
      createAgentWithInstallation(harness.deps, { ...fixture.input, name: 'Changed Agent' }, fixture.context),
    ).rejects.toMatchObject({ status: 409, code: 'conflict' })
    await expect(harness.db.select().from(agentApplicationCreation)).resolves.toHaveLength(0)
  })

  it('lets a concurrent identical request replay only the winning durable reservation [spec: agent-identity/application-agent-creation]', async () => {
    const { publicKey } = await generateKeyPair('Ed25519')
    const input: CreateAgent = {
      username: 'concurrent-agent',
      name: 'Concurrent Agent',
      runtime: 'ama',
      installation: {
        agentId: 'concurrent-protocol-agent',
        hostId: 'concurrent-host',
        name: 'Concurrent Host',
        kid: 'concurrent-key',
        publicKey: {
          ...(await exportJWK(publicKey)),
          kid: 'concurrent-key',
        } as CreateAgent['installation']['publicKey'],
      },
    }
    const context = {
      applicationId: 'concurrent-application',
      actorUserId: userId,
      issuer: 'http://localhost/api/auth',
      idempotencyKey: 'concurrent-create',
    }

    const results = await Promise.all([
      createAgentWithInstallation(harness.deps, input, context),
      createAgentWithInstallation(harness.deps, input, context),
    ])

    expect(results.map((result) => result.replayed).sort()).toEqual([false, true])
    expect(results[1]?.agent).toEqual(results[0]?.agent)
    await expect(
      harness.db
        .select()
        .from(agentApplicationCreation)
        .where(eq(agentApplicationCreation.idempotencyKey, context.idempotencyKey)),
    ).resolves.toHaveLength(1)
  })

  it('[spec: agent-identity/agent-identity-deletion] keeps deleted Agent identity keys permanently reserved', async () => {
    const { publicKey } = await generateKeyPair('Ed25519')
    const publicJwk = {
      ...(await exportJWK(publicKey)),
      kid: 'reserved-key-1',
    } as CreateAgent['installation']['publicKey']
    const input: CreateAgent = {
      username: 'reserved-agent',
      name: 'Reserved Agent',
      runtime: 'codex',
      installation: {
        agentId: 'reserved-protocol-agent-1',
        hostId: 'reserved-host-1',
        name: 'Reserved Runner',
        kid: 'reserved-key-1',
        publicKey: publicJwk,
      },
    }
    const context = {
      applicationId: 'reserved-application',
      actorUserId: userId,
      issuer: 'http://localhost/api/auth',
      idempotencyKey: 'reserved-agent-1',
    }
    const created = await createAgentWithInstallation(harness.deps, input, context)
    await deleteAgentIdentity(harness.deps, created.agent.id, userId)

    await expect(
      createAgentWithInstallation(
        harness.deps,
        {
          ...input,
          username: 'different-reserved-agent',
          installation: {
            ...input.installation,
            agentId: 'reserved-protocol-agent-2',
            hostId: 'reserved-host-2',
          },
        },
        context,
      ),
    ).rejects.toMatchObject({ status: 409, code: 'conflict' })

    await expect(
      createAgentWithInstallation(
        harness.deps,
        {
          ...input,
          installation: {
            ...input.installation,
            agentId: 'reserved-protocol-agent-3',
            hostId: 'reserved-host-3',
          },
        },
        { ...context, idempotencyKey: 'reserved-agent-2' },
      ),
    ).rejects.toMatchObject({ status: 409, code: 'conflict' })
  })

  it('rolls back Agent, Host, Identity, Binding, and Audit when the atomic installation commit fails', async () => {
    await env.DB.prepare(`
      CREATE TRIGGER fail_agent_installation_audit
      BEFORE INSERT ON agent_audit_event
      WHEN NEW.action = 'agent.identity_enrolled'
      BEGIN
        SELECT RAISE(ABORT, 'forced audit failure');
      END
    `).run()
    const { publicKey } = await generateKeyPair('Ed25519')
    const publicJwk = {
      ...(await exportJWK(publicKey)),
      kid: 'atomic-key-1',
    } as CreateAgent['installation']['publicKey']

    await expect(
      createAgentWithInstallation(
        harness.deps,
        {
          username: 'atomic-worker',
          name: 'Atomic Worker',
          runtime: 'ama',
          installation: {
            agentId: 'atomic-protocol-agent',
            hostId: 'atomic-host',
            name: 'Atomic Runner',
            kid: 'atomic-key-1',
            publicKey: publicJwk,
          },
        },
        {
          applicationId: 'ama-application',
          actorUserId: userId,
          issuer: 'http://localhost/api/auth',
          idempotencyKey: 'atomic-agent-1',
        },
      ),
    ).rejects.toThrow()

    const [protocolAgents, hosts, identities, bindings, audits, reservations] = await Promise.all([
      harness.db.select().from(agent).where(eq(agent.id, 'atomic-protocol-agent')),
      harness.db.select().from(agentHost).where(eq(agentHost.id, 'atomic-host')),
      harness.db.select().from(agentIdentity),
      harness.db.select().from(agentIdentityBinding),
      harness.db.select().from(agentAuditEvent).where(eq(agentAuditEvent.action, 'agent.identity_enrolled')),
      harness.db
        .select()
        .from(agentApplicationCreation)
        .where(eq(agentApplicationCreation.idempotencyKey, 'atomic-agent-1')),
    ])
    expect(protocolAgents).toHaveLength(0)
    expect(hosts).toHaveLength(0)
    expect(identities).toHaveLength(0)
    expect(bindings).toHaveLength(0)
    expect(audits).toHaveLength(0)
    expect(reservations).toHaveLength(0)
  })

  it('creates and idempotently replays one complete installation through real OAuth, HTTP, and D1', async () => {
    const applicationResponse = await harness.request('/api/applications', {
      method: 'POST',
      headers: jsonHeaders(adminCookie),
      body: JSON.stringify({
        name: 'AMA Control Plane',
        clientType: 'confidential_web',
        redirectUris: ['https://ama.example.com/callback'],
        ownerOrganizationId: platformOrganizationId,
        resourceScopes: [{ resourceServerId: realmrootResourceServerId, scopes: ['agents:write'] }],
        consentRequired: false,
      }),
    })
    expect(applicationResponse.status, await applicationResponse.clone().text()).toBe(201)
    const application = (await applicationResponse.json()) as {
      id: string
      clientId: string
      clientSecret: string
    }
    const authorizeCode = async (verifier: string) => {
      const parameters = new URLSearchParams({
        response_type: 'code',
        client_id: application.clientId,
        redirect_uri: 'https://ama.example.com/callback',
        scope: 'openid offline_access agents:write',
        resource: `${baseURL}/api`,
        code_challenge: await pkceChallenge(verifier),
        code_challenge_method: 'S256',
      })
      const authorize = await harness.request(`/api/auth/oauth2/authorize?${parameters}`, {
        headers: { cookie: ownerCookie },
        redirect: 'manual',
      })
      expect(authorize.status, await authorize.clone().text()).toBe(302)
      const callback = new URL(authorize.headers.get('location') ?? '', baseURL)
      expect(callback.pathname).toBe('/callback')
      const code = callback.searchParams.get('code')
      expect(code, callback.toString()).toBeTruthy()
      return code ?? ''
    }
    const tokenRequestBody = (code: string, verifier: string) =>
      new URLSearchParams({
        grant_type: 'authorization_code',
        redirect_uri: 'https://ama.example.com/callback',
        code,
        code_verifier: verifier,
      })
    const tokenAuthorization = `Basic ${btoa(`${encodeURIComponent(application.clientId)}:${encodeURIComponent(application.clientSecret)}`)}`

    const verifier = 'agent-create-pkce-verifier-0123456789abcdefghijklmnop'
    const code = await authorizeCode(verifier)
    const token = await harness.request('/api/auth/oauth2/token', {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        authorization: tokenAuthorization,
      },
      body: tokenRequestBody(code, verifier),
    })
    expect(token.status, await token.clone().text()).toBe(200)
    const tokenBody = (await token.json()) as {
      access_token: string
      refresh_token: string
      token_type: string
      scope: string
    }
    expect(tokenBody.token_type).toBe('Bearer')
    expect(tokenBody.scope.split(' ').sort()).toEqual(['agents:write', 'offline_access', 'openid'])
    const accessToken = tokenBody.access_token

    const { publicKey } = await generateKeyPair('Ed25519')
    const body = {
      username: 'http-worker',
      name: 'HTTP Worker',
      runtime: 'ama',
      installation: {
        agentId: 'http-protocol-agent',
        hostId: 'http-host',
        name: 'HTTP Runner',
        kid: 'http-key-1',
        publicKey: { ...(await exportJWK(publicKey)), kid: 'http-key-1' },
      },
    }
    const create = (bearer = accessToken) => {
      return harness.request('/api/agents', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${bearer}`,
          'content-type': 'application/json',
          'idempotency-key': 'http-agent-1',
        },
        body: JSON.stringify(body),
      })
    }
    const created = await create()
    expect(created.status, await created.clone().text()).toBe(201)
    const representation = (await created.json()) as { id: string; subject: string }
    const refresh = await harness.request('/api/auth/oauth2/token', {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        authorization: tokenAuthorization,
      },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: tokenBody.refresh_token,
        scope: tokenBody.scope,
        resource: `${baseURL}/api`,
      }),
    })
    expect(refresh.status, await refresh.clone().text()).toBe(200)
    const refreshed = (await refresh.json()) as {
      access_token: string
      refresh_token: string
      token_type: string
      scope: string
    }
    expect(refreshed.token_type).toBe('Bearer')
    const refreshedClaims = decodeJwtPayload(refreshed.access_token)
    expect(refreshedClaims).toMatchObject({
      sub: userId,
      client_id: application.clientId,
      scope: expect.stringContaining('agents:write'),
    })
    expect(refreshedClaims).not.toHaveProperty('cnf')

    const replay = await create(refreshed.access_token)
    expect(replay.status, await replay.clone().text()).toBe(201)
    expect(replay.headers.get('idempotency-replayed')).toBe('true')
    await expect(replay.json()).resolves.toMatchObject(representation)

    const [protocolAgents, hosts, identities, bindings, audits] = await Promise.all([
      harness.db.select().from(agent).where(eq(agent.id, body.installation.agentId)),
      harness.db.select().from(agentHost).where(eq(agentHost.id, body.installation.hostId)),
      harness.db.select().from(agentIdentity).where(eq(agentIdentity.id, representation.id)),
      harness.db.select().from(agentIdentityBinding).where(eq(agentIdentityBinding.agentIdentityId, representation.id)),
      harness.db.select().from(agentAuditEvent).where(eq(agentAuditEvent.agentIdentityId, representation.id)),
    ])
    expect(protocolAgents).toHaveLength(1)
    expect(hosts).toHaveLength(1)
    expect(identities).toHaveLength(1)
    expect(identities[0]?.issuer).toBe(`${baseURL}/api/auth`)
    expect(bindings).toHaveLength(1)
    expect(audits).toHaveLength(1)
  })

  it('commits controller approval decisions through the Realmroot account boundary [spec: agent-identity/agent-identity-enrollment] [spec: agent-identity/agent-management-authority]', async () => {
    const createdAt = new Date('2026-07-29T00:00:00.000Z')
    const expiresAt = new Date(Date.now() + 5 * 60 * 1000)
    await harness.db.insert(agentHost).values({
      id: 'approval-host',
      name: 'Approval Host',
      status: 'pending',
      createdAt,
      updatedAt: createdAt,
    })
    await harness.db.insert(agent).values({
      id: 'approval-agent',
      name: 'Approval Agent',
      hostId: 'approval-host',
      status: 'pending',
      mode: 'delegated',
      publicKey: '{"kty":"OKP","crv":"Ed25519","x":"approval"}',
      createdAt,
      updatedAt: createdAt,
    })
    await harness.db.insert(approvalRequest).values({
      id: 'approval-login',
      method: 'device_authorization',
      agentId: 'approval-agent',
      hostId: 'approval-host',
      status: 'pending',
      userCodeHash: await hashApprovalCode('ABCD-1234'),
      interval: 5,
      expiresAt,
      createdAt,
      updatedAt: createdAt,
    })

    const loginApproval = await harness.request('/api/account/agent-enrollments/approval-agent/decision', {
      method: 'PUT',
      headers: jsonHeaders(ownerCookie),
      body: JSON.stringify({
        kind: 'protocol',
        userCode: 'ABCD-1234',
        decision: 'approve',
      }),
    })
    expect(loginApproval.status, await loginApproval.clone().text()).toBe(200)
    await expect(loginApproval.json()).resolves.toEqual({ status: 'approved' })

    const [[approvedAgent], [approvedHost], [approvedLogin]] = await Promise.all([
      harness.db.select().from(agent).where(eq(agent.id, 'approval-agent')),
      harness.db.select().from(agentHost).where(eq(agentHost.id, 'approval-host')),
      harness.db.select().from(approvalRequest).where(eq(approvalRequest.id, 'approval-login')),
    ])
    expect(approvedAgent).toMatchObject({ status: 'active', userId })
    expect(approvedHost).toMatchObject({ status: 'active', userId })
    expect(approvedLogin.status).toBe('approved')

    await harness.db.insert(agentCapabilityGrant).values({
      id: 'approval-management-grant',
      agentId: 'approval-agent',
      capability: 'applications:read',
      status: 'pending',
      createdAt,
      updatedAt: createdAt,
    })
    await harness.db.insert(approvalRequest).values({
      id: 'approval-management',
      method: 'device_authorization',
      agentId: 'approval-agent',
      hostId: 'approval-host',
      capabilities: 'applications:read',
      status: 'pending',
      userCodeHash: await hashApprovalCode('WXYZ-5678'),
      interval: 5,
      expiresAt,
      createdAt,
      updatedAt: createdAt,
    })

    const capabilityApproval = await harness.request('/api/account/agent-enrollments/approval-agent/decision', {
      method: 'PUT',
      headers: jsonHeaders(ownerCookie),
      body: JSON.stringify({
        kind: 'protocol',
        userCode: 'WXYZ-5678',
        decision: 'approve',
      }),
    })
    expect(capabilityApproval.status, await capabilityApproval.clone().text()).toBe(200)

    const [[grant], [capabilityRequest]] = await Promise.all([
      harness.db.select().from(agentCapabilityGrant).where(eq(agentCapabilityGrant.id, 'approval-management-grant')),
      harness.db.select().from(approvalRequest).where(eq(approvalRequest.id, 'approval-management')),
    ])
    expect(grant).toMatchObject({ status: 'denied', grantedBy: null, deniedBy: userId })
    expect(capabilityRequest.status).toBe('approved')

    await harness.db.insert(approvalRequest).values({
      id: 'approval-concurrent',
      method: 'device_authorization',
      agentId: 'approval-agent',
      hostId: 'approval-host',
      status: 'pending',
      userCodeHash: await hashApprovalCode('CONC-1234'),
      interval: 5,
      expiresAt,
      createdAt,
      updatedAt: createdAt,
    })
    const decision = {
      agentId: 'approval-agent',
      userCodeHash: await hashApprovalCode('CONC-1234'),
      userId,
      now: new Date(),
    }
    const audit = (result: 'allowed' | 'denied') =>
      agentGovernanceAuditRecord(harness.deps.ids.generate(), {
        action: 'agent.capability_decided',
        result,
        tenant: { type: 'user', id: userId },
        controllerUserId: userId,
      })
    const [approved, denied] = await Promise.allSettled([
      harness.deps.agents.decideApproval(
        { ...decision, action: 'approve' },
        { ...audit('allowed'), id: 'approval-concurrent-audit-approve' },
      ),
      harness.deps.agents.decideApproval(
        { ...decision, action: 'deny' },
        { ...audit('denied'), id: 'approval-concurrent-audit-deny' },
      ),
    ])
    expect([approved.status, denied.status].sort()).toEqual(['fulfilled', 'rejected'])
    const concurrentAudits = (await harness.db.select({ id: agentAuditEvent.id }).from(agentAuditEvent)).filter((row) =>
      row.id.startsWith('approval-concurrent-audit-'),
    )
    expect(concurrentAudits).toHaveLength(1)
  })

  it('allows only one controller to claim an unowned Agent through concurrent approval requests [spec: agent-identity/agent-management-authority]', async () => {
    const competingUserId = await createUser(harness, adminCookie, {
      email: 'competing-owner@example.com',
      username: 'competingowner',
      displayName: 'Competing Owner',
      password: 'competing-owner-password-2026',
    })
    const createdAt = new Date('2026-07-29T00:00:00.000Z')
    const expiresAt = new Date(Date.now() + 5 * 60 * 1000)
    await harness.db.insert(agentHost).values({
      id: 'controller-claim-host',
      name: 'Controller Claim Host',
      status: 'pending',
      createdAt,
      updatedAt: createdAt,
    })
    await harness.db.insert(agent).values({
      id: 'controller-claim-agent',
      name: 'Controller Claim Agent',
      hostId: 'controller-claim-host',
      status: 'pending',
      mode: 'delegated',
      publicKey: '{"kty":"OKP","crv":"Ed25519","x":"controller-claim"}',
      createdAt,
      updatedAt: createdAt,
    })
    await harness.db.insert(approvalRequest).values([
      {
        id: 'controller-claim-first',
        method: 'device_authorization',
        agentId: 'controller-claim-agent',
        hostId: 'controller-claim-host',
        status: 'pending',
        userCodeHash: await hashApprovalCode('CLAIM-1111'),
        interval: 5,
        expiresAt,
        createdAt,
        updatedAt: createdAt,
      },
      {
        id: 'controller-claim-second',
        method: 'device_authorization',
        agentId: 'controller-claim-agent',
        hostId: 'controller-claim-host',
        status: 'pending',
        userCodeHash: await hashApprovalCode('CLAIM-2222'),
        interval: 5,
        expiresAt,
        createdAt,
        updatedAt: createdAt,
      },
    ])

    const decide = (claimUserId: string, userCodeHash: string, auditId: string) =>
      harness.deps.agents.decideApproval(
        {
          agentId: 'controller-claim-agent',
          userCodeHash,
          userId: claimUserId,
          action: 'approve',
          now: new Date(),
        },
        agentGovernanceAuditRecord(auditId, {
          action: 'agent.capability_decided',
          result: 'allowed',
          tenant: { type: 'user', id: claimUserId },
          controllerUserId: claimUserId,
        }),
      )
    const outcomes = await Promise.allSettled([
      decide(userId, await hashApprovalCode('CLAIM-1111'), 'controller-claim-audit-first'),
      decide(competingUserId, await hashApprovalCode('CLAIM-2222'), 'controller-claim-audit-second'),
    ])
    expect(outcomes.map((outcome) => outcome.status).sort()).toEqual(['fulfilled', 'rejected'])

    const [[claimedAgent], [claimedHost], requests, audits] = await Promise.all([
      harness.db.select().from(agent).where(eq(agent.id, 'controller-claim-agent')),
      harness.db.select().from(agentHost).where(eq(agentHost.id, 'controller-claim-host')),
      harness.db.select().from(approvalRequest),
      harness.db.select({ id: agentAuditEvent.id }).from(agentAuditEvent),
    ])
    expect([userId, competingUserId]).toContain(claimedAgent.userId)
    expect(claimedHost.userId).toBe(claimedAgent.userId)
    expect(
      requests.filter((request) => request.id.startsWith('controller-claim-') && request.status === 'approved'),
    ).toHaveLength(1)
    expect(audits.filter((row) => row.id.startsWith('controller-claim-audit-'))).toHaveLength(1)
  })

  it(`enrolls a stable identity, adds and revokes hosts, recovers, toggles, and soft-deletes it
      [spec: agent-identity/agent-identity-enrollment]
      [spec: agent-identity/agent-multi-host-continuity]
      [spec: agent-identity/agent-host-revocation]
      [spec: agent-identity/agent-identity-recovery]
      [spec: agent-identity/agent-identity-deletion]
      [spec: agent-identity/public-agent-profile]
      [spec: agent-identity/agent-stable-issuer]`, async () => {
    const first = await seedAgent(harness, userId, 'identity-first')
    const firstIntent = await createIntent(harness, userId, {
      name: 'Release Agent',
      protocolAgentId: first.agentId,
    })
    const approved = await approveIntent(harness, ownerCookie, firstIntent.id)

    expect(approved.agent).toMatchObject({
      issuer: 'http://localhost/api/auth',
      username: 'agent-identity-first',
      name: 'Release Agent',
      status: 'active',
      homeSpace: { type: 'personal', userId },
    })
    const stableSubject = approved.agent.subject

    const publicProfile = await harness.request(`/api/public/agents/${encodeURIComponent(stableSubject)}?view=full`)
    expect(publicProfile.status, await publicProfile.clone().text()).toBe(200)
    await expect(publicProfile.json()).resolves.toMatchObject({
      type: 'agent',
      view: 'full',
      issuer: 'http://localhost/api/auth',
      subject: stableSubject,
      name: 'Release Agent',
      owner: { type: 'user', id: userId, username: 'identityowner', displayName: 'Identity Owner' },
      activity: { total: expect.any(Number) },
      activityDays: expect.any(Array),
      recentActivity: expect.any(Array),
    })

    const usernameProfile = await harness.request(
      `/api/public/agents/${encodeURIComponent(approved.agent.username)}?view=summary`,
    )
    expect(usernameProfile.status, await usernameProfile.clone().text()).toBe(200)
    await expect(usernameProfile.json()).resolves.toMatchObject({
      subject: stableSubject,
      username: approved.agent.username,
    })

    const second = await seedAgent(harness, userId, 'identity-second')
    const reservationKey = 'second-installation-enrollment'
    const firstReservation = await createAdditionalAgentEnrollmentIntent(
      harness.deps,
      approved.agent.id,
      second.agentId,
      userId,
      reservationKey,
    )
    const replayedReservation = await createAdditionalAgentEnrollmentIntent(
      harness.deps,
      approved.agent.id,
      second.agentId,
      userId,
      reservationKey,
    )
    expect(firstReservation.replayed).toBe(false)
    expect(replayedReservation).toMatchObject({ intent: { id: firstReservation.intent.id }, replayed: true })
    const secondIntent = firstReservation.intent
    const multiHost = await approveIntent(harness, ownerCookie, secondIntent.id)
    expect(multiHost.agent.subject).toBe(stableSubject)
    const activeBindings = await harness.db
      .select()
      .from(agentIdentityBinding)
      .where(eq(agentIdentityBinding.agentIdentityId, approved.agent.id))
    expect(activeBindings.filter((binding) => binding.status === 'active')).toHaveLength(2)

    const recover = await harness.request(`/api/account/agents/${approved.agent.id}/recovery`, {
      method: 'POST',
      headers: { cookie: ownerCookie },
    })
    expect(recover.status).toBe(202)
    const [inactive] = await harness.db.select().from(agentIdentity).where(eq(agentIdentity.id, approved.agent.id))
    expect(inactive).toMatchObject({ subject: stableSubject, status: 'inactive' })

    const replacement = await seedAgent(harness, userId, 'identity-replacement')
    const replacementIntent = await createIntent(harness, userId, {
      agentIdentityId: approved.agent.id,
      protocolAgentId: replacement.agentId,
    })
    const recovered = await approveIntent(harness, ownerCookie, replacementIntent.id)
    expect(recovered.agent).toMatchObject({ subject: stableSubject, status: 'inactive' })

    const activate = await harness.request(`/api/account/agents/${approved.agent.id}/activation`, {
      method: 'PUT',
      headers: { cookie: ownerCookie },
    })
    expect(activate.status).toBe(204)

    const deletion = await harness.request(`/api/account/agents/${approved.agent.id}`, {
      method: 'DELETE',
      headers: { cookie: ownerCookie },
    })
    expect(deletion.status).toBe(204)
    const [deleted] = await harness.db.select().from(agentIdentity).where(eq(agentIdentity.id, approved.agent.id))
    const bindings = await harness.db
      .select()
      .from(agentIdentityBinding)
      .where(eq(agentIdentityBinding.agentIdentityId, approved.agent.id))
    expect(deleted).toMatchObject({ subject: stableSubject, status: 'inactive' })
    expect(deleted.deletedAt).toBeInstanceOf(Date)
    expect(bindings.some((binding) => binding.status === 'active')).toBe(false)

    const deletedProfile = await harness.request(`/api/public/agents/${encodeURIComponent(stableSubject)}`)
    expect(deletedProfile.status).toBe(404)
    const deletedDetail = await harness.request(`/api/account/agents/${approved.agent.id}`, {
      headers: { cookie: ownerCookie },
    })
    expect(deletedDetail.status).toBe(404)
  })

  it('rejects anonymous Agent enrollment', async () => {
    expect(
      (
        await harness.request('/api/agent/enrollments', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name: 'No Session' }),
        })
      ).status,
    ).toBe(401)
  })

  it(`uses one access request and grant flow for a native API
      [spec: agent-identity/native-api-resource-registration]
      [spec: agent-identity/native-api-resource-access-request]
      [spec: agent-identity/native-api-resource-token]
      [spec: agent-identity/agent-resource-entitlement-policy]`, async () => {
    const seeded = await seedAgent(harness, userId, 'token')
    const intent = await createIntent(harness, userId, {
      name: 'Token Agent',
      protocolAgentId: seeded.agentId,
    })
    const approved = await approveIntent(harness, ownerCookie, intent.id)
    harness.deps.externalHttp.fetch = resourceOpenApiFetch('https://api.example.com', 'repo:read')
    const resource = await createResource(harness.deps, {
      identifier: 'native-api',
      resourceUrl: 'https://api.example.com',
      authorizationModel: 'native',
      ownerOrganizationId: platformOrganizationId,
    })
    const automaticScope = await harness.request(`/api/resource-servers/${resource.id}`, {
      method: 'PATCH',
      headers: jsonHeaders(ownerCookie),
      body: JSON.stringify({ scopeGrantModes: [{ scope: 'repo:read', grantMode: 'assigned' }] }),
    })
    expect(automaticScope.status, await automaticScope.clone().text()).toBe(200)
    const active = await harness.deps.agentIdentities.findActiveBindingByProtocolAgent(seeded.agentId)
    if (!active) throw new Error('Approved Agent identity binding was not persisted.')
    const principal = {
      issuer: approved.agent.issuer,
      subject: approved.agent.subject,
      identityId: approved.agent.id,
      protocolAgentId: seeded.agentId,
      hostId: seeded.hostId,
      identity: active.identity,
      binding: active.binding,
    }

    const discovery = await listAgentResourceServers(
      harness.deps,
      principal,
      { limit: 20, offset: 0 },
      'http://localhost',
    )
    expect(discovery.items).toEqual([
      expect.objectContaining({
        id: resource.id,
        description: 'Read private code repositories',
        connection: { status: 'not_required', displayName: null, authorizedScopes: [] },
      }),
      expect.objectContaining({
        id: realmrootResourceServerId,
        identifier: 'realmroot',
        resourceUrl: 'http://localhost/api',
        connection: expect.objectContaining({ status: 'not_required' }),
      }),
    ])

    const accessRequest = await createAccessRequest(
      harness.deps,
      {
        resourceServerId: resource.id,
        scopes: ['repo:read'],
        authorizationDetails: [{ type: 'realmroot_authority', authority: 'organization', id: platformOrganizationId }],
        reason: 'Read repositories',
      },
      principal,
      'http://localhost',
    )
    expect(accessRequest).toMatchObject({
      resourceServerId: resource.id,
      authorizationDetails: [{ type: 'realmroot_authority', authority: 'organization', id: platformOrganizationId }],
    })
    expect(accessRequest).not.toHaveProperty('grantId')

    const invalidApproval = await harness.request(`/api/account/access-requests/${accessRequest.id}/decision`, {
      method: 'PUT',
      headers: jsonHeaders(ownerCookie),
      body: JSON.stringify({ decision: 'approve', mode: 'persistent', authorizationDetails: null }),
    })
    expect(invalidApproval.status).toBe(400)

    const approval = await harness.request(`/api/account/access-requests/${accessRequest.id}/decision`, {
      method: 'PUT',
      headers: jsonHeaders(ownerCookie),
      body: JSON.stringify({
        decision: 'approve',
        mode: 'persistent',
        authorizationDetails: [{ type: 'realmroot_authority', authority: 'organization', id: platformOrganizationId }],
      }),
    })
    expect(approval.status, await approval.clone().text()).toBe(200)
    expect(await approval.json()).not.toHaveProperty('grantId')
    const tokenUrl = `http://localhost/api/access-requests/${accessRequest.id}/credentials`
    const proof = await createDpopProof('POST', tokenUrl, 'native-token-proof')
    const issued = await createAccessRequestCredential(
      harness.deps,
      accessRequest.id,
      proof.compact,
      tokenUrl,
      principal,
      harness.agentTokenSigner,
    )
    expect(issued).toMatchObject({
      tokenType: 'DPoP',
      scopes: ['repo:read'],
      resourceUrl: 'https://api.example.com',
    })
    const jwksResponse = await harness.request('/api/auth/jwks')
    expect(jwksResponse.status).toBe(200)
    const jwks = (await jwksResponse.json()) as { keys: Array<JWK & { alg: string }> }
    const verified = await jwtVerify(issued.accessToken, await importJWK(jwks.keys[0]!, jwks.keys[0]!.alg), {
      issuer: 'http://localhost/api/auth',
      audience: 'https://api.example.com',
    })
    expect(verified.payload).toMatchObject({
      sub: userId,
      scope: 'repo:read',
      cnf: { jkt: expect.any(String) },
      act: {
        iss: 'http://localhost/api/auth',
        sub: approved.agent.subject,
      },
      client_id: realmrootCliClientId,
      [realmrootOrganizationClaim]: platformOrganizationId,
    })
    expect(decodeProtectedHeader(issued.accessToken)).toMatchObject({
      alg: jwks.keys[0]!.alg,
      kid: jwks.keys[0]!.kid,
      typ: 'at+jwt',
    })
    const secondProof = await createDpopProof('POST', tokenUrl, 'native-token-proof-2')
    await expect(
      createAccessRequestCredential(
        harness.deps,
        accessRequest.id,
        secondProof.compact,
        tokenUrl,
        principal,
        harness.agentTokenSigner,
      ),
    ).resolves.toMatchObject({ tokenType: 'DPoP', scopes: ['repo:read'] })
    await expect(
      createAccessRequestCredential(
        harness.deps,
        accessRequest.id,
        proof.compact,
        tokenUrl,
        principal,
        harness.agentTokenSigner,
      ),
    ).rejects.toMatchObject({ status: 400 })
  })

  it('approves a new request after the same limited permission expired [spec: agent-identity/agent-resource-reapproval-after-expiry]', async () => {
    const seeded = await seedAgent(harness, userId, 'expired')
    const intent = await createIntent(harness, userId, { name: 'Expired Agent', protocolAgentId: seeded.agentId })
    const approved = await approveIntent(harness, ownerCookie, intent.id)
    const active = await harness.deps.agentIdentities.findActiveBindingByProtocolAgent(seeded.agentId)
    if (!active) throw new Error('Approved Agent identity binding was not persisted.')
    const principal = {
      issuer: approved.agent.issuer,
      subject: approved.agent.subject,
      identityId: approved.agent.id,
      protocolAgentId: seeded.agentId,
      hostId: seeded.hostId,
      identity: active.identity,
      binding: active.binding,
    }
    const authorizationDetails = [
      { type: 'realmroot_authority', authority: 'organization', id: platformOrganizationId },
    ]
    const requestAndApprove = async (body: Record<string, unknown>) => {
      const request = await createAccessRequest(
        harness.deps,
        {
          resourceServerId: realmrootResourceServerId,
          scopes: ['applications:read', 'applications:write'],
          authorizationDetails,
          reason: 'Manage applications',
        },
        principal,
        'http://localhost',
      )
      return harness.request(`/api/account/access-requests/${request.id}/decision`, {
        method: 'PUT',
        headers: jsonHeaders(ownerCookie),
        body: JSON.stringify({ decision: 'approve', authorizationDetails, ...body }),
      })
    }

    const first = await requestAndApprove({ mode: 'until', expiresAt: new Date(Date.now() + 86_400_000).toISOString() })
    expect(first.status, await first.clone().text()).toBe(200)
    const expiredAt = new Date(Date.now() - 1000)
    await harness.db
      .update(resourceScopeEntitlement)
      .set({ expiresAt: expiredAt })
      .where(eq(resourceScopeEntitlement.agentIdentityId, approved.agent.id))

    const second = await requestAndApprove({ mode: 'persistent' })
    expect(second.status, await second.clone().text()).toBe(200)
    const entitlements = await harness.db
      .select()
      .from(resourceScopeEntitlement)
      .where(eq(resourceScopeEntitlement.agentIdentityId, approved.agent.id))
    expect(entitlements.filter((entitlement) => entitlement.endedAt === null)).toEqual([
      expect.objectContaining({ scope: 'applications:read', mode: 'persistent', expiresAt: null }),
      expect.objectContaining({ scope: 'applications:write', mode: 'persistent', expiresAt: null }),
    ])
    expect(entitlements.filter((entitlement) => entitlement.endedAt !== null)).toEqual([
      expect.objectContaining({ scope: 'applications:read', endReason: 'expired' }),
      expect.objectContaining({ scope: 'applications:write', endReason: 'expired' }),
    ])
  })
  it(`adds an uncovered Context through one approval and binds the returned Context
      [spec: agent-identity/external-resource-uncovered-context-request]`, async () => {
    const seeded = await seedAgent(harness, userId, 'uncovered')
    const intent = await createIntent(harness, userId, { name: 'Context Agent', protocolAgentId: seeded.agentId })
    const approved = await approveIntent(harness, ownerCookie, intent.id)
    const active = await harness.deps.agentIdentities.findActiveBindingByProtocolAgent(seeded.agentId)
    if (!active) throw new Error('Approved Agent identity binding was not persisted.')
    const principal = {
      issuer: approved.agent.issuer,
      subject: approved.agent.subject,
      identityId: approved.agent.id,
      protocolAgentId: seeded.agentId,
      hostId: seeded.hostId,
      identity: active.identity,
      binding: active.binding,
    }
    const authorizationServer = fakeContextAuthorizationServer()
    harness.deps.externalHttp.fetch = authorizationServer.fetch
    const connector = await harness.deps.connectors.create(contextConnector())
    const created = await harness.request('/api/resource-servers', {
      method: 'POST',
      headers: jsonHeaders(adminCookie),
      body: JSON.stringify({
        identifier: 'context-projects-api',
        resourceUrl: 'https://projects.example.com/api',
        authorizationModel: 'external',
        connectorId: connector.id,
        ownerOrganizationId: platformOrganizationId,
        authorizationDetails: [{ type: 'project_access', actions: ['read'] }],
      }),
    })
    expect(created.status, await created.clone().text()).toBe(201)
    const resource = (await created.json()) as { id: string }

    // The controller connects an account that covers only project-1.
    const connect = await harness.request('/api/account/account-connections', {
      method: 'POST',
      headers: jsonHeaders(ownerCookie),
      body: JSON.stringify({
        context: 'resource',
        apiResourceId: resource.id,
        owner: { type: 'user' },
        scopes: ['projects:read'],
      }),
    })
    expect(connect.status, await connect.clone().text()).toBe(201)
    authorizationServer.grant(['project-1'])
    await completeConnection(harness, ((await connect.json()) as { authorizationUrl: string }).authorizationUrl)

    const requestContext = (identifier: string) =>
      createAccessRequest(
        harness.deps,
        {
          resourceServerId: resource.id,
          scopes: ['projects:read'],
          authorizationDetails: [{ type: 'project_access', identifier }],
          reason: 'Read the project',
        },
        principal,
        'http://localhost',
      )
    // An identifier a connected Context already carries is a request for that Context.
    await expect(requestContext('project-1')).resolves.toMatchObject({
      status: 'pending',
      authorizationDetails: [authorizationServer.detail('project-1')],
    })

    const accessRequest = await requestContext('project-2')
    expect(accessRequest).toMatchObject({
      status: 'pending',
      authorizationDetails: [{ type: 'project_access', identifier: 'project-2' }],
    })
    const approvalToken = new URLSearchParams(new URL(accessRequest.interaction.url!).hash.slice(1)).get('token')!
    const approval = await harness.request(`/api/account/access-requests?approvalToken=${approvalToken}`, {
      headers: { cookie: ownerCookie },
    })
    expect(approval.status, await approval.clone().text()).toBe(200)
    await expect(approval.json()).resolves.toMatchObject({
      items: [{ authorizationDetail: { name: 'project-2' }, authorizationDetails: [{ identifier: 'project-2' }] }],
    })
    const connections = await harness.request(`/api/account/account-connections?approvalToken=${approvalToken}`, {
      headers: { cookie: ownerCookie },
    })
    await expect(connections.json()).resolves.toMatchObject({ items: [{ scopes: [] }] })

    const startReauthorization = async () => {
      const response = await harness.request('/api/account/account-connections', {
        method: 'POST',
        headers: jsonHeaders(ownerCookie),
        body: JSON.stringify({ context: 'access-request', accessRequestId: accessRequest.id, approvalToken }),
      })
      expect(response.status, await response.clone().text()).toBe(201)
      const { authorizationUrl } = (await response.json()) as { authorizationUrl: string }
      expect(JSON.parse(new URL(authorizationUrl).searchParams.get('authorization_details')!)).toEqual([
        { type: 'project_access', identifier: 'project-2' },
      ])
      return authorizationUrl
    }

    // An authorization server that does not return the identifier fails the approval and grants nothing.
    authorizationServer.grant(['project-1'])
    const refused = await completeConnection(harness, await startReauthorization())
    expect(refused.pathname).toBe('/agent/access')
    expect(Object.fromEntries(refused.searchParams)).toEqual({
      resource_connection: 'failed',
      error: 'invalid_authorization_details',
      error_description: 'The authorization server did not grant the requested Context "project-2".',
    })
    const prematureApproval = await harness.request(`/api/account/access-requests/${accessRequest.id}/decision`, {
      method: 'PUT',
      headers: jsonHeaders(ownerCookie),
      body: JSON.stringify({
        decision: 'approve',
        mode: 'persistent',
        approvalToken,
        authorizationDetails: [authorizationServer.detail('project-2')],
      }),
    })
    expect(prematureApproval.status).toBe(400)

    authorizationServer.grant(['project-1', 'project-2'])
    const returned = await completeConnection(harness, await startReauthorization())
    expect(returned.toString()).toBe('http://localhost/agent/access')
    const resolved = await harness.request(`/api/account/access-requests?approvalToken=${approvalToken}`, {
      headers: { cookie: ownerCookie },
    })
    await expect(resolved.json()).resolves.toMatchObject({
      items: [{ status: 'pending', authorizationDetail: { name: 'Project project-2' } }],
    })

    const bareIdentifier = await harness.request(`/api/account/access-requests/${accessRequest.id}/decision`, {
      method: 'PUT',
      headers: jsonHeaders(ownerCookie),
      body: JSON.stringify({
        decision: 'approve',
        mode: 'persistent',
        approvalToken,
        authorizationDetails: [{ type: 'project_access', identifier: 'project-2' }],
      }),
    })
    expect(bareIdentifier.status).toBe(400)

    const decision = await harness.request(`/api/account/access-requests/${accessRequest.id}/decision`, {
      method: 'PUT',
      headers: jsonHeaders(ownerCookie),
      body: JSON.stringify({
        decision: 'approve',
        mode: 'persistent',
        approvalToken,
        authorizationDetails: [authorizationServer.detail('project-2')],
      }),
    })
    expect(decision.status, await decision.clone().text()).toBe(200)
    await expect(decision.json()).resolves.toMatchObject({
      status: 'approved',
      authorizationDetails: [authorizationServer.detail('project-2')],
    })
    const entitlements = await harness.db
      .select()
      .from(resourceScopeEntitlement)
      .where(eq(resourceScopeEntitlement.agentIdentityId, approved.agent.id))
    expect(entitlements).toEqual([
      expect.objectContaining({
        scope: 'projects:read',
        authorizationDetails: [authorizationServer.detail('project-2')],
        endedAt: null,
      }),
    ])
  })

  it('issues a token for a grant approved before its Context was enriched [spec: agent-identity/external-resource-enriched-context-token]', async () => {
    const seeded = await seedAgent(harness, userId, 'enriched')
    const intent = await createIntent(harness, userId, { name: 'Enriched Agent', protocolAgentId: seeded.agentId })
    const approved = await approveIntent(harness, ownerCookie, intent.id)
    const active = await harness.deps.agentIdentities.findActiveBindingByProtocolAgent(seeded.agentId)
    if (!active) throw new Error('Approved Agent identity binding was not persisted.')
    const principal = {
      issuer: approved.agent.issuer,
      subject: approved.agent.subject,
      identityId: approved.agent.id,
      protocolAgentId: seeded.agentId,
      hostId: seeded.hostId,
      identity: active.identity,
      binding: active.binding,
    }
    const authorizationServer = fakeContextAuthorizationServer()
    harness.deps.externalHttp.fetch = authorizationServer.fetch
    const connector = await harness.deps.connectors.create(contextConnector())
    const created = await harness.request('/api/resource-servers', {
      method: 'POST',
      headers: jsonHeaders(adminCookie),
      body: JSON.stringify({
        identifier: 'enriched-projects-api',
        resourceUrl: 'https://projects.example.com/api',
        authorizationModel: 'external',
        connectorId: connector.id,
        ownerOrganizationId: platformOrganizationId,
        authorizationDetails: [{ type: 'project_access', actions: ['read'] }],
      }),
    })
    expect(created.status, await created.clone().text()).toBe(201)
    const resource = (await created.json()) as { id: string }
    const connectAccount = async () => {
      const connect = await harness.request('/api/account/account-connections', {
        method: 'POST',
        headers: jsonHeaders(ownerCookie),
        body: JSON.stringify({
          context: 'resource',
          apiResourceId: resource.id,
          owner: { type: 'user' },
          scopes: ['projects:read'],
        }),
      })
      expect(connect.status, await connect.clone().text()).toBe(201)
      await completeConnection(harness, ((await connect.json()) as { authorizationUrl: string }).authorizationUrl)
    }
    const requestProject = () =>
      createAccessRequest(
        harness.deps,
        {
          resourceServerId: resource.id,
          scopes: ['projects:read'],
          authorizationDetails: [{ type: 'project_access', identifier: 'project-1' }],
          reason: 'Read the project',
        },
        principal,
        'http://localhost',
      )
    authorizationServer.grant(['project-1'])
    await connectAccount()
    const stored = authorizationServer.detail('project-1')
    const first = await requestProject()
    const decision = await harness.request(`/api/account/access-requests/${first.id}/decision`, {
      method: 'PUT',
      headers: jsonHeaders(ownerCookie),
      body: JSON.stringify({ decision: 'approve', mode: 'persistent', authorizationDetails: [stored] }),
    })
    expect(decision.status, await decision.clone().text()).toBe(200)
    const [grant] = await harness.db
      .select()
      .from(resourceScopeEntitlement)
      .where(eq(resourceScopeEntitlement.agentIdentityId, approved.agent.id))

    // The authorization server now returns the same Context with an added member.
    authorizationServer.enrich({ account_login: 'project-owner' })
    await connectAccount()
    const enriched = authorizationServer.detail('project-1')
    expect(enriched).toEqual({ ...stored, account_login: 'project-owner' })

    const reused = await requestProject()
    expect(reused).toMatchObject({ status: 'approved', authorizationDetails: [enriched] })
    const tokenUrl = `http://localhost/api/access-requests/${reused.id}/credentials`
    const proof = await createDpopProof('POST', 'https://projects.example.com/token', 'enriched-token-proof')
    await expect(
      createAccessRequestCredential(
        harness.deps,
        reused.id,
        proof.compact,
        tokenUrl,
        principal,
        harness.agentTokenSigner,
      ),
    ).resolves.toMatchObject({ tokenType: 'DPoP', scopes: ['projects:read'], authorizationDetails: [enriched] })
    await expect(
      harness.db
        .select({ entitlementIds: externalTokenLease.entitlementIds })
        .from(externalTokenLease)
        .where(eq(externalTokenLease.requestId, reused.id)),
    ).resolves.toEqual([{ entitlementIds: [grant!.id] }])
    await expect(
      harness.db
        .select({ id: resourceScopeEntitlement.id })
        .from(resourceScopeEntitlement)
        .where(eq(resourceScopeEntitlement.agentIdentityId, approved.agent.id)),
    ).resolves.toEqual([{ id: grant!.id }])
  })

  it('reuses an active Entitlement on a direct grant after its Context is enriched [spec: agent-identity/direct-agent-permission-enriched-context]', async () => {
    const seeded = await seedAgent(harness, userId, 'direct-enriched')
    const intent = await createIntent(harness, userId, {
      name: 'Direct Enriched Agent',
      protocolAgentId: seeded.agentId,
    })
    const approved = await approveIntent(harness, ownerCookie, intent.id)
    const active = await harness.deps.agentIdentities.findActiveBindingByProtocolAgent(seeded.agentId)
    if (!active) throw new Error('Approved Agent identity binding was not persisted.')
    const principal = {
      issuer: approved.agent.issuer,
      subject: approved.agent.subject,
      identityId: approved.agent.id,
      protocolAgentId: seeded.agentId,
      hostId: seeded.hostId,
      identity: active.identity,
      binding: active.binding,
    }
    const authorizationServer = fakeContextAuthorizationServer()
    harness.deps.externalHttp.fetch = authorizationServer.fetch
    const connector = await harness.deps.connectors.create(contextConnector())
    const created = await harness.request('/api/resource-servers', {
      method: 'POST',
      headers: jsonHeaders(adminCookie),
      body: JSON.stringify({
        identifier: 'direct-enriched-projects-api',
        resourceUrl: 'https://projects.example.com/api',
        authorizationModel: 'external',
        connectorId: connector.id,
        ownerOrganizationId: platformOrganizationId,
        authorizationDetails: [{ type: 'project_access', actions: ['read'] }],
      }),
    })
    expect(created.status, await created.clone().text()).toBe(201)
    const resource = (await created.json()) as { id: string }
    const connectAccount = async () => {
      const connect = await harness.request('/api/account/account-connections', {
        method: 'POST',
        headers: jsonHeaders(ownerCookie),
        body: JSON.stringify({
          context: 'resource',
          apiResourceId: resource.id,
          owner: { type: 'user' },
          scopes: ['projects:read'],
        }),
      })
      expect(connect.status, await connect.clone().text()).toBe(201)
      await completeConnection(harness, ((await connect.json()) as { authorizationUrl: string }).authorizationUrl)
    }

    authorizationServer.grant(['project-1'])
    await connectAccount()
    const stored = authorizationServer.detail('project-1')
    const initialGrant = await harness.request(`/api/agents/${approved.agent.id}/permissions`, {
      method: 'POST',
      headers: jsonHeaders(ownerCookie),
      body: JSON.stringify({
        resource: 'https://projects.example.com/api',
        scopes: ['projects:read'],
        mode: 'until',
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      }),
    })
    expect(initialGrant.status, await initialGrant.clone().text()).toBe(201)
    const {
      items: [original],
    } = (await initialGrant.json()) as { items: Array<{ id: string; mode: string }> }
    expect(original).toMatchObject({ mode: 'until' })

    // Provider enriches project-1 and adds a genuinely different Context (project-2).
    authorizationServer.enrich({ account_login: 'project-owner' })
    authorizationServer.grant(['project-1', 'project-2'])
    await connectAccount()
    const enriched = authorizationServer.detail('project-1')
    const other = authorizationServer.detail('project-2')
    expect(enriched).toEqual({ ...stored, account_login: 'project-owner' })

    // Direct grant after enrichment must reuse project-1 (upgrading lifetime) and create a separate grant for project-2.
    const directGrant = await harness.request(`/api/agents/${approved.agent.id}/permissions`, {
      method: 'POST',
      headers: jsonHeaders(ownerCookie),
      body: JSON.stringify({
        resource: 'https://projects.example.com/api',
        scopes: ['projects:read'],
        mode: 'persistent',
      }),
    })
    expect(directGrant.status, await directGrant.clone().text()).toBe(201)
    const { items: directItems } = (await directGrant.json()) as {
      items: Array<{ id: string; mode: string; authorizationDetails: unknown[] }>
    }
    expect(directItems).toHaveLength(2)
    expect(directItems[0]).toMatchObject({ id: original!.id, mode: 'persistent', authorizationDetails: [stored] })
    expect(directItems[1]?.id).not.toBe(original!.id)
    expect(directItems[1]).toMatchObject({ mode: 'persistent', authorizationDetails: [other] })

    const storedRows = await harness.db
      .select()
      .from(resourceScopeEntitlement)
      .where(eq(resourceScopeEntitlement.agentIdentityId, approved.agent.id))
    expect(storedRows).toHaveLength(2)

    // Token issuance still succeeds against the reused pre-enrichment Entitlement (#284).
    const request = await createAccessRequest(
      harness.deps,
      {
        resourceServerId: resource.id,
        scopes: ['projects:read'],
        authorizationDetails: [{ type: 'project_access', identifier: 'project-1' }],
        reason: 'Read after direct grant on enriched Context',
      },
      principal,
      'http://localhost',
    )
    expect(request).toMatchObject({ status: 'approved', authorizationDetails: [enriched] })
    const proof = await createDpopProof('POST', 'https://projects.example.com/token', 'direct-enriched-token-proof')
    await expect(
      createAccessRequestCredential(
        harness.deps,
        request.id,
        proof.compact,
        `http://localhost/api/access-requests/${request.id}/credentials`,
        principal,
        harness.agentTokenSigner,
      ),
    ).resolves.toMatchObject({ tokenType: 'DPoP', scopes: ['projects:read'], authorizationDetails: [enriched] })

    // Repository-level createScopeEntitlement also dedupes enriched details directly without widening narrower ones.
    const originalRow = storedRows.find((row) => row.id === original!.id)!
    const now = new Date()
    const repoReused = await harness.deps.authorization.createScopeEntitlement(
      {
        ...originalRow,
        id: 'repo-enriched-attempt',
        authorizationDetails: [enriched],
        authorizationContextHash: 'enriched-context-hash',
        createdAt: now,
        updatedAt: now,
      },
      now,
    )
    expect(repoReused.id).toBe(original!.id)
    expect(repoReused.authorizationContextHash).toBe(originalRow.authorizationContextHash)

    // A narrower detail missing a stored member must never match the richer stored grant for project-2.
    const project2Row = storedRows.find((row) => row.id === directItems[1]!.id)!
    const narrower = { type: 'project_access', identifier: 'project-2', actions: ['read'] }
    const repoSeparate = await harness.deps.authorization.createScopeEntitlement(
      {
        ...project2Row,
        id: 'repo-narrower-attempt',
        authorizationDetails: [narrower],
        authorizationContextHash: 'narrower-context-hash',
        createdAt: now,
        updatedAt: now,
      },
      now,
    )
    expect(repoSeparate.id).toBe('repo-narrower-attempt')
    expect(
      await harness.db
        .select()
        .from(resourceScopeEntitlement)
        .where(eq(resourceScopeEntitlement.agentIdentityId, approved.agent.id)),
    ).toHaveLength(3)
  })

  it('allows retrying with the same target DPoP proof after a concurrent provider refresh while rejecting replay after issuance [spec: agent-identity/external-resource-concurrent-refresh-dpop-retry]', async () => {
    const seeded = await seedAgent(harness, userId, 'concurrent-refresh')
    const intent = await createIntent(harness, userId, {
      name: 'Concurrent Refresh Agent',
      protocolAgentId: seeded.agentId,
    })
    const approved = await approveIntent(harness, ownerCookie, intent.id)
    const active = await harness.deps.agentIdentities.findActiveBindingByProtocolAgent(seeded.agentId)
    if (!active) throw new Error('Approved Agent identity binding was not persisted.')
    const principal = {
      issuer: approved.agent.issuer,
      subject: approved.agent.subject,
      identityId: approved.agent.id,
      protocolAgentId: seeded.agentId,
      hostId: seeded.hostId,
      identity: active.identity,
      binding: active.binding,
    }
    const authorizationServer = fakeContextAuthorizationServer()
    harness.deps.externalHttp.fetch = authorizationServer.fetch
    const connector = await harness.deps.connectors.create(contextConnector())
    const created = await harness.request('/api/resource-servers', {
      method: 'POST',
      headers: jsonHeaders(adminCookie),
      body: JSON.stringify({
        identifier: 'concurrent-refresh-projects-api',
        resourceUrl: 'https://projects.example.com/api',
        authorizationModel: 'external',
        connectorId: connector.id,
        ownerOrganizationId: platformOrganizationId,
        authorizationDetails: [{ type: 'project_access', actions: ['read'] }],
      }),
    })
    expect(created.status, await created.clone().text()).toBe(201)
    const resource = (await created.json()) as { id: string }
    authorizationServer.grant(['project-1'])
    const connect = await harness.request('/api/account/account-connections', {
      method: 'POST',
      headers: jsonHeaders(ownerCookie),
      body: JSON.stringify({
        context: 'resource',
        apiResourceId: resource.id,
        owner: { type: 'user' },
        scopes: ['projects:read'],
      }),
    })
    expect(connect.status, await connect.clone().text()).toBe(201)
    await completeConnection(harness, ((await connect.json()) as { authorizationUrl: string }).authorizationUrl)
    const detail = authorizationServer.detail('project-1')
    const accessRequest = await createAccessRequest(
      harness.deps,
      {
        resourceServerId: resource.id,
        scopes: ['projects:read'],
        authorizationDetails: [detail],
        reason: 'Concurrent refresh retry check',
      },
      principal,
      'http://localhost',
    )
    const decision = await harness.request(`/api/account/access-requests/${accessRequest.id}/decision`, {
      method: 'PUT',
      headers: jsonHeaders(ownerCookie),
      body: JSON.stringify({ decision: 'approve', mode: 'persistent', authorizationDetails: [detail] }),
    })
    expect(decision.status, await decision.clone().text()).toBe(200)

    // Expire the stored provider credential so the next token issuance claims a provider refresh.
    await harness.db.update(providerCredential).set({ credentialExpiresAt: new Date(0) })

    const tokenUrl = `http://localhost/api/access-requests/${accessRequest.id}/credentials`
    const firstProof = await createDpopProof('POST', 'https://projects.example.com/token', 'concurrent-proof-1')
    const secondProof = await createDpopProof('POST', 'https://projects.example.com/token', 'concurrent-proof-2')

    const hold = authorizationServer.holdNextRefresh()
    const firstRequest = createAccessRequestCredential(
      harness.deps,
      accessRequest.id,
      firstProof.compact,
      tokenUrl,
      principal,
      harness.agentTokenSigner,
    )
    await hold.started

    await expect(
      createAccessRequestCredential(
        harness.deps,
        accessRequest.id,
        secondProof.compact,
        tokenUrl,
        principal,
        harness.agentTokenSigner,
      ),
    ).rejects.toMatchObject({ status: 503, error: 'temporarily_unavailable' })

    hold.release()
    await expect(firstRequest).resolves.toMatchObject({ tokenType: 'DPoP', scopes: ['projects:read'] })

    // Retrying with the exact same proof after the concurrent refresh completes succeeds.
    await expect(
      createAccessRequestCredential(
        harness.deps,
        accessRequest.id,
        secondProof.compact,
        tokenUrl,
        principal,
        harness.agentTokenSigner,
      ),
    ).resolves.toMatchObject({ tokenType: 'DPoP', scopes: ['projects:read'] })

    // Replaying that proof once a token was issued is still rejected.
    await expect(
      createAccessRequestCredential(
        harness.deps,
        accessRequest.id,
        secondProof.compact,
        tokenUrl,
        principal,
        harness.agentTokenSigner,
      ),
    ).rejects.toMatchObject({ status: 400, message: 'DPoP proof was already used.' })

    // Two concurrent requests carrying the same target proof cannot both succeed.
    const sharedProof = await createDpopProof('POST', 'https://projects.example.com/token', 'concurrent-shared-proof')
    const results = await Promise.allSettled([
      createAccessRequestCredential(
        harness.deps,
        accessRequest.id,
        sharedProof.compact,
        tokenUrl,
        principal,
        harness.agentTokenSigner,
      ),
      createAccessRequestCredential(
        harness.deps,
        accessRequest.id,
        sharedProof.compact,
        tokenUrl,
        principal,
        harness.agentTokenSigner,
      ),
    ])
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1)
    expect(results.filter((result) => result.status === 'rejected')).toMatchObject([
      { status: 'rejected', reason: { status: 400, message: 'DPoP proof was already used.' } },
    ])
  })
})

function resourceOpenApiFetch(resourceUrl: string, scope: string) {
  return async (request: Request) => {
    if (request.url.includes('/.well-known/oauth-protected-resource')) {
      return Response.json({ resource: resourceUrl, scopes_supported: [scope] })
    }
    if (request.url === new URL(resourceUrl).toString()) {
      return new Response(null, { headers: { link: '</openapi.json>; rel="service-desc"' } })
    }
    if (request.url === new URL('/openapi.json', resourceUrl).toString()) {
      return Response.json({
        openapi: '3.1.0',
        info: { title: 'Native API', description: 'Read private code repositories', version: '1.0.0' },
        components: {
          securitySchemes: {
            oauth: {
              type: 'oauth2',
              flows: {
                clientCredentials: {
                  tokenUrl: 'https://api.example.com/token',
                  scopes: { [scope]: scope },
                },
              },
            },
          },
        },
        paths: {
          '/resource': {
            get: { security: [{ oauth: [scope] }], responses: {} },
          },
        },
      })
    }
    return new Response(null, { status: 404 })
  }
}

async function createIntent(
  harness: Harness,
  actorUserId: string,
  input: { name?: string; agentIdentityId?: string; protocolAgentId: string },
) {
  if (input.agentIdentityId) {
    const result = await createAdditionalAgentEnrollmentIntent(
      harness.deps,
      input.agentIdentityId,
      input.protocolAgentId,
      actorUserId,
      `${input.protocolAgentId}:${input.agentIdentityId}`,
    )
    return result.intent
  }
  if (!input.name) throw new Error('A new Agent enrollment requires a name.')
  const result = await createAgentEnrollmentIntent(
    harness.deps,
    {
      nickname: input.name,
      username: input.protocolAgentId,
      runtime: 'codex',
      protocolAgentId: input.protocolAgentId,
    },
    actorUserId,
    `${input.protocolAgentId}:new-identity`,
  )
  return result.intent
}

async function approveIntent(harness: Harness, cookie: string, intentId: string) {
  const response = await harness.request(`/api/account/agent-enrollments/${intentId}/decision`, {
    method: 'PUT',
    headers: jsonHeaders(cookie),
    body: JSON.stringify({ kind: 'identity', decision: 'approve' }),
  })
  expect(response.status, await response.clone().text()).toBe(200)
  return (await response.json()) as {
    agent: {
      id: string
      issuer: string
      subject: string
      username: string
      status: string
    }
  }
}

async function completeConnection(harness: Harness, authorizationUrl: string) {
  const state = new URL(authorizationUrl).searchParams.get('state')!
  const callback = await harness.request(`/oauth/account-connection/callback?state=${state}&code=context-code`)
  expect(callback.status, await callback.clone().text()).toBe(302)
  return new URL(callback.headers.get('location')!)
}

/** An external authorization server that echoes each requested Context `identifier` it grants. */
function fakeContextAuthorizationServer() {
  let granted: string[] = []
  let enrichment: Record<string, string> = {}
  let issuedTokens = 0
  let refreshGate: { started: () => void; wait: Promise<void> } | null = null
  const detail = (identifier: string) => ({
    type: 'project_access',
    identifier,
    actions: ['read'],
    project_name: `Project ${identifier}`,
    ...enrichment,
  })
  const fetch = async (request: Request) => {
    const url = new URL(request.url)
    if (url.pathname === '/.well-known/oauth-protected-resource/api') {
      return Response.json({
        resource: 'https://projects.example.com/api',
        authorization_servers: ['https://projects.example.com'],
        scopes_supported: ['projects:read'],
      })
    }
    if (url.pathname === '/token') {
      const form = new URLSearchParams(await request.text())
      if (form.get('grant_type') === 'refresh_token' && refreshGate) {
        const activeGate = refreshGate
        refreshGate = null
        activeGate.started()
        await activeGate.wait
      }
      if (form.get('grant_type') === 'urn:ietf:params:oauth:grant-type:jwt-bearer') {
        return Response.json({ access_token: 'actor-token', token_type: 'Bearer', expires_in: 300 })
      }
      if (form.get('grant_type') === 'urn:ietf:params:oauth:grant-type:token-exchange') {
        issuedTokens += 1
        return Response.json({
          access_token: `target-token-${issuedTokens}`,
          token_type: 'DPoP',
          expires_in: 300,
          scope: form.get('scope'),
          authorization_details: JSON.parse(form.get('authorization_details') ?? '[]'),
        })
      }
      return Response.json({
        access_token: `access-${granted.join('-')}`,
        refresh_token: 'refresh-context',
        token_type: 'Bearer',
        expires_in: 3600,
        scope: 'openid offline_access projects:read',
        authorization_details: granted.map(detail),
      })
    }
    if (url.pathname === '/userinfo') return Response.json({ sub: 'project-user', name: 'Project User' })
    return describedResourceFetch(request)
  }
  return {
    fetch,
    detail,
    grant(identifiers: string[]) {
      granted = identifiers
    },
    enrich(members: Record<string, string>) {
      enrichment = members
    },
    holdNextRefresh() {
      let notifyStarted!: () => void
      let release!: () => void
      const started = new Promise<void>((resolve) => {
        notifyStarted = resolve
      })
      const wait = new Promise<void>((resolve) => {
        release = resolve
      })
      refreshGate = { started: notifyStarted, wait }
      return { started, release }
    },
  }
}

function contextConnector() {
  const now = new Date()
  const metadata = {
    grant_types_supported: [
      'authorization_code',
      'refresh_token',
      'urn:ietf:params:oauth:grant-type:jwt-bearer',
      'urn:ietf:params:oauth:grant-type:token-exchange',
    ],
    dpop_signing_alg_values_supported: ['ES256'],
    authorization_details_types_supported: ['project_access'],
  }
  return {
    id: 'connector-context-projects',
    slug: 'context-projects',
    providerType: 'generic_oauth',
    providerId: 'context-projects',
    displayName: 'Context Projects',
    enabled: true,
    authenticationEnabled: false,
    clientId: 'context-projects-client',
    clientSecret: 'context-projects-secret',
    clientSecretContext: null,
    issuer: 'https://projects.example.com',
    authorizationEndpoint: 'https://projects.example.com/authorize',
    tokenEndpoint: 'https://projects.example.com/token',
    userInfoEndpoint: 'https://projects.example.com/userinfo',
    jwksEndpoint: 'https://projects.example.com/jwks',
    registrationEndpoint: null,
    revocationEndpoint: 'https://projects.example.com/revoke',
    registrationMode: 'manual',
    registrationAccessToken: null,
    registrationAccessTokenContext: null,
    scopes: ['openid', 'offline_access', 'projects:read'],
    attributeMapping: null,
    providerMetadata: metadata,
    resourceAuthorizationEnabled: true,
    resourceClientId: 'context-projects-client',
    resourceClientSecret: 'context-projects-secret',
    resourceIssuer: 'https://projects.example.com',
    resourceAuthorizationEndpoint: 'https://projects.example.com/authorize',
    resourceTokenEndpoint: 'https://projects.example.com/token',
    resourceUserInfoEndpoint: 'https://projects.example.com/userinfo',
    resourceJwksEndpoint: 'https://projects.example.com/jwks',
    resourceRevocationEndpoint: 'https://projects.example.com/revoke',
    resourceProviderMetadata: metadata,
    createdAt: now,
    updatedAt: now,
  } satisfies Parameters<Harness['deps']['connectors']['create']>[0]
}

function jsonHeaders(cookie: string) {
  return { 'content-type': 'application/json', cookie }
}

async function seedLegacyApplicationAgent(harness: Harness, actorUserId: string, suffix: string) {
  const { publicKey } = await generateKeyPair('Ed25519')
  const kid = `${suffix}-key`
  const input: CreateAgent = {
    username: `${suffix}-agent`,
    name: `${suffix} Agent`,
    runtime: 'ama',
    installation: {
      agentId: `${suffix}-protocol-agent`,
      hostId: `${suffix}-host`,
      name: `${suffix} Host`,
      kid,
      publicKey: { ...(await exportJWK(publicKey)), kid } as CreateAgent['installation']['publicKey'],
    },
  }
  const context = {
    applicationId: `${suffix}-application`,
    actorUserId,
    issuer: 'http://localhost/api/auth',
    idempotencyKey: `${suffix}-key`,
  }
  const hash = await sha256Hex(`${context.applicationId}\u0000${context.actorUserId}\u0000${context.idempotencyKey}`)
  const identityId = `agi_${hash}`
  const subject = `agt_${hash}`
  const bindingId = `agb_${hash}`
  const now = new Date()
  const publicKeyJson = canonicalJson(input.installation.publicKey)
  await harness.db.batch([
    harness.db.insert(agentHost).values({
      id: input.installation.hostId,
      name: input.installation.name,
      userId: actorUserId,
      defaultCapabilities: JSON.stringify([]),
      publicKey: publicKeyJson,
      kid,
      jwksUrl: null,
      enrollmentTokenHash: null,
      enrollmentTokenExpiresAt: null,
      status: 'active',
      activatedAt: now,
      expiresAt: null,
      lastUsedAt: null,
      createdAt: now,
      updatedAt: now,
    }),
    harness.db.insert(agent).values({
      id: input.installation.agentId,
      name: input.name,
      userId: actorUserId,
      hostId: input.installation.hostId,
      status: 'active',
      mode: 'delegated',
      publicKey: publicKeyJson,
      kid,
      jwksUrl: null,
      lastUsedAt: null,
      activatedAt: now,
      expiresAt: null,
      metadata: null,
      createdAt: now,
      updatedAt: now,
    }),
    harness.db.insert(agentIdentity).values({
      id: identityId,
      issuer: context.issuer,
      subject,
      username: input.username,
      name: input.name,
      runtime: input.runtime,
      ownerUserId: actorUserId,
      status: 'active',
      deletedAt: null,
      createdAt: now,
      updatedAt: now,
    }),
    harness.db.insert(agentIdentityBinding).values({
      id: bindingId,
      agentIdentityId: identityId,
      protocolAgentId: input.installation.agentId,
      status: 'active',
      boundAt: now,
      revokedAt: null,
      createdAt: now,
      updatedAt: now,
    }),
    harness.db.insert(agentAuditEvent).values(
      agentGovernanceAuditRecord(`aga_${hash}`, {
        action: 'agent.identity_enrolled',
        result: 'allowed',
        tenant: { type: 'user', id: actorUserId },
        controllerUserId: actorUserId,
        issuer: context.issuer,
        subject,
        agentIdentityId: identityId,
        hostId: input.installation.hostId,
        metadata: { source: 'application', applicationId: context.applicationId },
      }),
    ),
  ])
  return { input, context, identityId }
}

async function sha256Hex(value: string) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('')
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  if (value && typeof value === 'object') {
    return `{${Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, member]) => `${JSON.stringify(key)}:${canonicalJson(member)}`)
      .join(',')}}`
  }
  return JSON.stringify(value)
}

function hashApprovalCode(code: string) {
  const stripped = code.replaceAll(/[^A-Z0-9]/gi, '').toUpperCase()
  const normalized = stripped.length === 8 ? `${stripped.slice(0, 4)}-${stripped.slice(4)}` : code.toUpperCase()
  return sha256(normalized)
}

async function pkceChallenge(verifier: string) {
  return sha256(verifier)
}

async function createDpopProof(
  method: string,
  url: string,
  jti: string,
  existingPrivateKey?: CryptoKey,
  existingPublicJwk?: JsonWebKey,
  accessToken?: string,
) {
  const keyPair = existingPrivateKey ? null : await generateKeyPair('ES256')
  const privateKey = existingPrivateKey ?? keyPair!.privateKey
  const publicJwk = existingPublicJwk ?? (await exportJWK(keyPair!.publicKey))
  const htu = new URL(url)
  htu.search = ''
  htu.hash = ''
  const claims: Record<string, string | number> = {
    jti,
    htm: method,
    htu: htu.toString(),
    iat: Math.floor(Date.now() / 1000),
  }
  if (accessToken) claims.ath = await sha256(accessToken)
  const compact = await new SignJWT(claims)
    .setProtectedHeader({ typ: 'dpop+jwt', alg: 'ES256', jwk: publicJwk })
    .sign(privateKey)
  return {
    request: new Request(url, { method, headers: { dpop: compact } }),
    compact,
    privateKey,
    publicJwk,
  }
}

async function sha256(value: string) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))
  return btoa(String.fromCharCode(...new Uint8Array(digest)))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replace(/=+$/, '')
}

function decodeJwtPayload(token: string): Record<string, unknown> {
  const payload = token.split('.')[1] ?? ''
  const padded = payload.padEnd(Math.ceil(payload.length / 4) * 4, '=')
  return JSON.parse(atob(padded.replaceAll('-', '+').replaceAll('_', '/'))) as Record<string, unknown>
}
