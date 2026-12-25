// Artifacts shared online: where main publishes, the accounts it publishes with and the pages it
// published.

/** Where a page is published: Kettu's own sharing service, or the user's Cloudflare account. */
export type SharingTarget = 'kettu' | 'cloudflare'

export const SHARING_TARGETS: readonly SharingTarget[] = ['kettu', 'cloudflare']

/**
 * Who can open a page published to Kettu: only its publisher signed in to their Kettu account,
 * whoever enters its access code, or anyone with the link. Pages on Cloudflare are always public.
 */
export type ShareAccess = 'private' | 'code' | 'public'

export const SHARE_ACCESS: readonly ShareAccess[] = ['private', 'code', 'public']

/** The wider of two levels: the one more people can open a page at. */
export function widestAccess(a: ShareAccess, b: ShareAccess): ShareAccess {
  return SHARE_ACCESS.indexOf(a) >= SHARE_ACCESS.indexOf(b) ? a : b
}

/** The level to show for a page: the widest it may have while a change to it is unanswered. */
export function shownAccess(page: Pick<PublishedArtifact, 'access' | 'unconfirmed'>): ShareAccess {
  return page.unconfirmed ?? page.access
}

/** What a new page published to Kettu is, unless the user picks another level. */
export const DEFAULT_SHARE_ACCESS: ShareAccess = 'private'

/** Minimum and maximum length of a Kettu page access code. */
export const ACCESS_CODE_MIN = 4
export const ACCESS_CODE_MAX = 16

/**
 * A valid Kettu page access code: 4 to 16 lowercase ASCII letters or digits.
 * System-generated random codes draw 4 characters without 0, o, 1, l or i.
 */
export const ACCESS_CODE = /^[a-z0-9]{4,16}$/

const RANDOM_CODE_ALPHABET = '23456789abcdefghjkmnpqrstuvwxyz'

/** Normalizes a typed access code by trimming outer whitespace and lowercasing. */
export function normalizeAccessCode(raw: string): string {
  return raw.trim().toLowerCase()
}

/** Validates and normalizes an access code; returns null when not 4–16 ASCII alphanumerics. */
export function parseAccessCode(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const normalized = normalizeAccessCode(raw)
  return ACCESS_CODE.test(normalized) ? normalized : null
}

/** Generates a 4-character random access code without ambiguous characters (0/o/1/l/i). */
export function generateRandomAccessCode(): string {
  const alphabet = RANDOM_CODE_ALPHABET
  const ceiling = 256 - (256 % alphabet.length)
  let out = ''
  const buf = new Uint8Array(ACCESS_CODE_MIN * 2)
  while (out.length < ACCESS_CODE_MIN) {
    crypto.getRandomValues(buf)
    for (const byte of buf) {
      if (byte < ceiling && out.length < ACCESS_CODE_MIN) {
        out += alphabet[byte % alphabet.length]
      }
    }
  }
  return out
}

/** Cloudflare's account IDs: 32 hex characters. */
export const CLOUDFLARE_ACCOUNT_ID = /^[0-9a-f]{32}$/

/** An API token as a header can carry it: printable ASCII without spaces. */
export const CLOUDFLARE_TOKEN = /^[\x21-\x7e]{1,256}$/

/**
 * Where to create the API token: Cloudflare's form for a new one, with Workers Scripts Edit on every
 * account and the name Kettu filled in, so the user only creates it and copies it.
 */
export const CLOUDFLARE_TOKENS_URL =
  'https://dash.cloudflare.com/profile/api-tokens?permissionGroupKeys=%5B%7B%22key%22%3A%22workers_scripts%22%2C%22type%22%3A%22edit%22%7D%5D&accountId=%2A&zoneId=all&name=Kettu'

/** Where an account picks its `workers.dev` subdomain. */
export const CLOUDFLARE_DASHBOARD_URL = 'https://dash.cloudflare.com/'

/** Workers an account on Cloudflare's free plan can have at once. */
export const CLOUDFLARE_FREE_WORKERS = 100

export interface CloudflareAccount {
  accountId: string
  /** The account's subdomain of `workers.dev`, which every page's URL ends in. */
  subdomain: string
  /** The token is stored without the system's encryption, as on Linux without a keyring. */
  plainText: boolean
}

export interface PublishedArtifact {
  id: string
  /** Always the address the target gave; Kettu's may change when the service moves its domain. */
  url: string
  /** The version the page shows. */
  version: number
  publishedAt: number
  target: SharingTarget
  /**
   * Published with another account than the one signed in or connected, which cannot change it; a
   * Kettu page while the host is signed out counts too.
   */
  otherAccount: boolean
  /** The email of the Kettu account a page of another account was published with. */
  accountEmail: string | null
  /** As the service last said, never only what was asked for; public on Cloudflare. */
  access: ShareAccess
  /** The page's access code while its level is `code`. */
  code: string | null
  /** The service takes no access code for the page for now, after too many wrong ones. */
  codeLocked: boolean
  /**
   * A change to who can open the page, its code or its being online got no answer, so `access` and
   * `code` may be out of date: the widest level the page may have. Absent once the service has said
   * again, and from hosts older than 0.1.102.
   */
  unconfirmed?: ShareAccess
  /**
   * One or more embedded diagrams shown on this published page have changed since it was last
   * published, even if the document or slide deck's own version stayed the same.
   */
  diagramsChanged?: boolean
}

/**
 * An artifact's first publish to Kettu that got no answer: its page may be online, so the artifact
 * is neither published nor not.
 */
export interface UnansweredArtifact {
  /** The artifact's id. */
  id: string
  /** The level asked for: who can open the page if it is online. */
  access: ShareAccess
  /** Sent with another account than the one signed in, which alone can check. */
  otherAccount: boolean
  /**
   * The account's pages were read and which one it is, if any, cannot be told: the ones it may be
   * are among `unlinked`, and the artifact can be published again.
   */
  unmatched?: true
}

/**
 * A page of the Kettu account that no artifact of the host is known to have, such as one published
 * from another computer or left by an earlier version.
 */
export interface UnlinkedPage {
  /** The page's own id at the service. */
  ref: string
  url: string
  access: ShareAccess
  /** Null from a service that does not say. */
  createdAt: number | null
}

/** A Kettu account's cloud storage, in bytes, as the service last said. */
export interface SharingStorage {
  used: number
  limit: number
}

/** Publishing to Kettu: the Kettu account the host is signed in to, and its storage. */
export interface KettuSharing {
  /** Null when the host is signed out. */
  account: { email: string } | null
  /** Null until the service answered for the account signed in. */
  storage: SharingStorage | null
  /** The service could not be asked about the pages last time, so they are as it said before that. */
  unreached?: true
}

/** An account a token can publish to, for the user to choose from. */
export interface CloudflareAccountChoice {
  id: string
  name: string
  /** The account's `workers.dev` subdomain; null when it has none. */
  subdomain: string | null
}

/** Why an artifact was not published to Kettu on its own: the account has no room, or it is too big. */
export type AutoBlock = 'storage_full' | 'page_too_large'

/**
 * Publishing to Kettu on its own: new artifacts go up as private and every page on Kettu follows
 * the artifact's latest version, while the switch is on.
 */
export interface AutoPublish {
  /** The switch in Settings › Sharing. */
  enabled: boolean
  /** Something waits for the one-time notice before it is uploaded. */
  notice: boolean
  /** The artifacts left out, each with its reason. */
  blocked: { id: string; reason: AutoBlock }[]
}

/** What `sharing:status` and `sharing:changed` carry; the token never leaves main. */
export interface SharingStatus {
  kettu: KettuSharing
  cloudflare: CloudflareAccount | null
  published: PublishedArtifact[]
  auto: AutoPublish
  /** Absent when there are none, and from hosts older than 0.1.102. */
  unanswered?: UnansweredArtifact[]
  /** The signed-in Kettu account's, as last listed; absent as `unanswered` is. */
  unlinked?: UnlinkedPage[]
}

/**
 * Why a sharing call failed. `invalid_token`: Cloudflare refused the token, or it reaches no account
 * it can publish to. `invalid_code`: the custom access code is not 4 to 16 ASCII letters or
 * numbers, or cannot be set for the requested access level. `no_subdomain`: the account has no
 * `workers.dev` subdomain. `worker_limit`: the account has as many Workers as its plan allows.
 * `network`: the target could not be reached. `no_account`: no Cloudflare account is connected.
 * `signed_out`: the host is not signed in to a Kettu account, or the service no longer takes its
 * sign-in. `other_account`: the page was published with another account. `storage_full`: the Kettu
 * account's cloud storage has no room for the page. `page_too_large`: the page is larger than Kettu
 * publishes. `taken_down`: Kettu took the page down. `rate_limited`: too many publishes in a short
 * time. `encryption`: the system cannot encrypt the token. `not_found`: the host does not have the
 * artifact or version, or the target no longer has the page. `unavailable`: the host did not
 * answer. `failed`: anything else, with the target's own words.
 */
export type SharingFailure =
  | 'invalid_token'
  | 'invalid_code'
  | 'no_subdomain'
  | 'worker_limit'
  | 'network'
  | 'no_account'
  | 'signed_out'
  | 'other_account'
  | 'storage_full'
  | 'page_too_large'
  | 'taken_down'
  | 'rate_limited'
  | 'encryption'
  | 'not_found'
  | 'unavailable'
  | 'failed'

export type SharingResult =
  | { status: SharingStatus }
  | {
      failed: SharingFailure
      message: string | null
      /**
       * Changing or stopping a page failed and it is certainly as it was before. Without it nobody
       * can say, as when the host itself did not answer or is older than 0.1.102.
       */
      unchanged?: true
    }

/** A one-time address that opens the publisher's own page, or why there is none. */
export type SharingOpenResult = { url: string } | { failed: SharingFailure; message: string | null }

/** What a connect answers: the account kept, a failure, or the accounts the token reaches. */
export type SharingConnectResult = SharingResult | { accounts: CloudflareAccountChoice[] }

/** The calls about one page that is online; `ipc.ts` holds the others. */
export interface SharingPageInvokes {
  'sharing:open-link': { args: [id: string]; result: SharingOpenResult }
  'sharing:visitors': { args: [id: string]; result: number | null }
  'sharing:unpublish': { args: [id: string]; result: SharingResult }
  // A page of the account that no artifact is known to have, by its own id at the service.
  'sharing:open-page': { args: [ref: string]; result: SharingOpenResult }
  'sharing:stop-page': { args: [ref: string]; result: SharingResult }
}

/** The account's pages that no artifact is known to have, each by its own id at the service. */
export interface UnlinkedPagesApi {
  /** An address that opens the page for its publisher. */
  openPage(ref: string): Promise<SharingOpenResult>
  /** Takes the page down. */
  stopPage(ref: string): Promise<SharingResult>
}
