import { describe, expect, it } from 'vitest'
import { describesStoredDetail } from './authorization-details'

describe('stored authorization details', () => {
  const stored = { type: 'project_access', project_id: 'project-1', scope: { org: 'acme', repos: ['a'] } }

  it('[spec: agent-identity/external-resource-enriched-authorization-details] still describes a Context the authorization server enriched', () => {
    expect(describesStoredDetail(stored, stored)).toBe(true)
    expect(describesStoredDetail({ ...stored, identifier: 'project-1' }, stored)).toBe(true)
    expect(
      describesStoredDetail(
        { scope: { repos: ['a'], org: 'acme' }, project_id: 'project-1', type: 'project_access' },
        stored,
      ),
    ).toBe(true)
  })

  it('treats a changed or missing stored member as another Context', () => {
    expect(describesStoredDetail({ ...stored, project_id: 'project-2' }, stored)).toBe(false)
    expect(describesStoredDetail({ ...stored, scope: { org: 'acme', repos: ['a', 'b'] } }, stored)).toBe(false)
    expect(describesStoredDetail({ type: 'project_access', scope: stored.scope }, stored)).toBe(false)
    expect(describesStoredDetail({ ...stored, project_id: null }, { ...stored, project_id: null })).toBe(true)
  })
})
