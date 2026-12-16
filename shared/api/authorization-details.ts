import { z } from 'zod'
import { paginationMetadataSchema } from './pagination'

const nonEmptyString = z.string().trim().min(1)

export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue }

const jsonValueSchema = z.custom<JsonValue>(isJsonValue, 'Expected a JSON value.').meta({
  type: ['string', 'number', 'boolean', 'null', 'array', 'object'],
})

export const authorizationDetailSchema = z.object({ type: nonEmptyString }).catchall(jsonValueSchema)

export const authorizationDetailsSchema = z.array(authorizationDetailSchema)

export const authorizationDetailCatalogItemSchema = z
  .object({
    id: nonEmptyString.optional(),
    authorizationDetail: authorizationDetailSchema,
    grantedScopes: z.array(nonEmptyString).optional(),
    display: z
      .object({
        label: nonEmptyString,
        description: z.string().trim().min(1).nullable().optional(),
        metadata: z.record(nonEmptyString, z.string()).optional(),
      })
      .strict(),
  })
  .strict()

export const authorizationDetailCatalogSchema = z
  .object({
    items: z.array(authorizationDetailCatalogItemSchema),
    pagination: paginationMetadataSchema,
  })
  .strict()

export type AuthorizationDetail = z.infer<typeof authorizationDetailSchema>
export type AuthorizationDetailCatalogItem = z.infer<typeof authorizationDetailCatalogItemSchema>
export type ContextIdentifierDetail = AuthorizationDetail & { identifier: string }

/**
 * An RFC 9396 detail that names a Context only by its type and opaque `identifier`.
 * The external authorization server resolves it into a Context that carries the same identifier.
 */
export function isContextIdentifierDetail(detail: AuthorizationDetail): detail is ContextIdentifierDetail {
  const keys = Object.keys(detail)
  return (
    keys.length === 2 &&
    keys.includes('identifier') &&
    typeof detail.identifier === 'string' &&
    detail.identifier.trim().length > 0
  )
}

/**
 * RFC 9396 lets an authorization server enrich the details it returns. A stored detail still
 * names the same Context when every member it carries is unchanged in the current detail.
 */
export function describesStoredDetail(current: AuthorizationDetail, stored: AuthorizationDetail) {
  return Object.entries(stored).every(([key, value]) => canonicalJsonValue(current[key]) === canonicalJsonValue(value))
}

/** Each stored detail is described by a distinct current detail from the authorization server or request. */
export function currentDetailsDescribeStored(current: AuthorizationDetail[], stored: AuthorizationDetail[]) {
  if (current.length !== stored.length) return false
  const remaining = [...current]
  for (const detail of stored) {
    const index = remaining.findIndex((candidate) => describesStoredDetail(candidate, detail))
    if (index === -1) return false
    remaining.splice(index, 1)
  }
  return true
}

/** Two detail sets carry the exact same canonical members regardless of array or object key order. */
export function exactAuthorizationDetails(left: AuthorizationDetail[], right: AuthorizationDetail[]) {
  if (left.length !== right.length) return false
  const leftEntries = left.map(canonicalJsonValue).sort()
  const rightEntries = right.map(canonicalJsonValue).sort()
  return leftEntries.every((value, index) => value === rightEntries[index])
}

function canonicalJsonValue(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJsonValue).join(',')}]`
  if (value && typeof value === 'object') {
    return `{${Object.entries(value)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJsonValue(entry)}`)
      .join(',')}}`
  }
  return String(JSON.stringify(value))
}

function isJsonValue(value: unknown): value is JsonValue {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true
  if (typeof value === 'number') return Number.isFinite(value)
  if (Array.isArray(value)) return value.every(isJsonValue)
  if (typeof value !== 'object') return false
  return Object.values(value as Record<string, unknown>).every(isJsonValue)
}
