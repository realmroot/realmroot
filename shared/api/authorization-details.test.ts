import { describe, expect, it } from 'vitest'
import {
  currentDetailsDescribeStored,
  describesStoredDetail,
  exactAuthorizationDetails,
  isContextIdentifierDetail,
} from './authorization-details'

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

  it('matches detail arrays tolerantly or exactly regardless of key or entry order', () => {
    const other = { type: 'project_access', project_id: 'project-2' }
    const enriched = { ...stored, identifier: 'project-1' }
    const reordered = { scope: { repos: ['a'], org: 'acme' }, project_id: 'project-1', type: 'project_access' }
    expect(currentDetailsDescribeStored([other, enriched], [stored, other])).toBe(true)
    expect(currentDetailsDescribeStored([stored], [enriched])).toBe(false)
    expect(currentDetailsDescribeStored([enriched], [stored, other])).toBe(false)
    expect(exactAuthorizationDetails([other, reordered], [stored, other])).toBe(true)
    expect(exactAuthorizationDetails([enriched], [stored])).toBe(false)
    expect(exactAuthorizationDetails([stored], [stored, other])).toBe(false)
  })
})

describe('Context identifier authorization details', () => {
  it('[spec: agent-identity/external-resource-uncovered-context-request] recognizes only a type and a non-empty identifier', () => {
    expect(isContextIdentifierDetail({ type: 'project_access', identifier: 'eslsoft' })).toBe(true)
    expect(isContextIdentifierDetail({ type: 'project_access', identifier: ' ' })).toBe(false)
    expect(isContextIdentifierDetail({ type: 'project_access', identifier: 7 })).toBe(false)
    expect(isContextIdentifierDetail({ type: 'project_access', name: 'eslsoft' })).toBe(false)
    expect(isContextIdentifierDetail({ type: 'project_access', identifier: 'eslsoft', actions: ['read'] })).toBe(false)
  })

  it('binds a returned Context by exact type and identifier', () => {
    const request = { type: 'project_access', identifier: 'eslsoft' }
    expect(describesStoredDetail({ ...request, installation_id: '1' }, request)).toBe(true)
    expect(describesStoredDetail({ type: 'project_access', identifier: 'EslSoft' }, request)).toBe(false)
    expect(describesStoredDetail({ type: 'other', identifier: 'eslsoft' }, request)).toBe(false)
  })
})
