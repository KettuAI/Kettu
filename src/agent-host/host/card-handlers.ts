// Host RPC handlers and session lookup for Marketplace reply cards.

import type { HostMethod } from '@shared/agent-host'
import { findCard, validateCardFiles, type CardFileEntry } from '@shared/market-cards'
import {
  checkSavedCardTable,
  parseReplyCard,
  type ReplyCard,
  type ReplyCardMode,
} from '@shared/reply-cards'
import { cardToArtifact } from '@shared/reply-cards/artifact'
import type { ArtifactStore } from '../artifacts/store'
import { ContentError, type ArtifactTypes } from '../artifacts/types/registry'
import { HostError, invalidParams, notFound } from '../errors'
import type { MarketCommunityService } from '../marketplace/community'
import type { CardDrafts } from '../reply-cards/drafts'
import { pageOf, type ReplyCardStore } from '../reply-cards/store'
import type { Handlers } from '../rpc'
import type { SessionReplyCards } from '../sessions/card-mistakes'

export interface CardArtifactHost {
  readonly artifacts: ArtifactStore
  readonly artifactTypes: ArtifactTypes
  readonly sessions: {
    sessionProject(sessionId: string): string | null
    projectOf(sessionId: string): { path: string } | null
  }
}

const entryOf = (file: { path: string; data: Buffer }): CardFileEntry => ({
  path: file.path,
  bytes: new Uint8Array(file.data),
})

export function sessionReplyCards(
  cards: ReplyCardStore,
  drafts: CardDrafts,
  mode: ReplyCardMode | undefined,
  sessionId: string,
): SessionReplyCards {
  const enabled = cards.installed().filter((card) => card.enabled)
  const waiting = drafts.waitingFor(sessionId)
  const kept = new Set(enabled.map((card) => card.ref))
  return {
    mode: mode ?? 'auto',
    cards: [...enabled, ...waiting.filter((card) => !kept.has(card.ref))],
    ready: cards.isLoaded() && drafts.isLoaded(),
  }
}

export function cardHandlers(
  cards: ReplyCardStore,
  drafts: CardDrafts,
  market: MarketCommunityService,
  host: CardArtifactHost,
): Pick<Handlers, Extract<HostMethod, `cards.${string}`>> {
  return {
    'cards.list': async () => ({ cards: await cards.list(), waiting: await drafts.list() }),
    'cards.page': ({ ref, waiting }) => (waiting ? drafts.page(ref) : cards.page(ref)),
    'cards.keep': ({ ref, ...words }) => drafts.keep(ref, words),
    'cards.drop': ({ ref }) => drafts.drop(ref),
    'cards.preview': async ({ id }) => {
      const files = (await market.download(id, 'card')).files.map(entryOf)
      const checked = validateCardFiles(files)
      if (!checked.ok) {
        throw new HostError('invalid_params', checked.problems[0]?.message ?? 'Not a card.')
      }
      return {
        version: checked.manifest.version,
        page: pageOf(checked.page, files),
        sample: checked.sample,
      }
    },
    'cards.installFolder': ({ path }) => cards.installFolder(path),
    'cards.installMarketplace': async ({ id }) => {
      const { listing, files } = await market.download(id, 'card')
      const outcome = await cards.install(
        files.map(entryOf),
        {
          kind: 'marketplace',
          listingId: listing.id,
          handle: listing.handle,
          slug: listing.slug,
          version: listing.version,
        },
        { version: listing.version },
      )
      if (!outcome.ok) {
        throw new HostError('invalid_params', outcome.problems[0]?.message ?? 'Not a card.')
      }
      await market.count(listing.id, listing.version, 'install')
      return { card: outcome.card }
    },
    'cards.setEnabled': ({ ref, enabled }) => cards.setEnabled(ref, enabled),
    'cards.remove': ({ ref }) => cards.remove(ref),
    'cards.saveArtifact': async ({ sessionId, name, source, table, title }) => {
      if (!host.sessions.sessionProject(sessionId)) throw notFound('Session not found')
      const project = host.sessions.projectOf(sessionId)?.path ?? null
      if (!project) throw invalidParams('Session has no project')
      let parsed: ReplyCard
      if (table && source === undefined) {
        parsed = {
          type: 'table',
          set: {},
          outs: [],
          head: table.head,
          rows: table.rows,
          raw: null,
          text: null,
          done: true,
        }
      } else {
        const installed = await cards.list()
        const base = parseReplyCard(
          name,
          source ?? '',
          true,
          (said) => findCard(installed, said)?.ref ?? null,
        )
        parsed = table
          ? { ...base, type: 'table', head: table.head, rows: table.rows, text: null }
          : base
        if (!table && (parsed.head !== null || parsed.rows.length > 0)) {
          const problem = checkSavedCardTable(parsed.head ?? [], parsed.rows)
          if (problem) throw invalidParams(problem)
        }
      }
      const built = cardToArtifact(parsed, title)
      const bytes = new TextEncoder().encode(built.content)
      const typeInfo =
        built.type !== null
          ? { name: built.type, format: host.artifactTypes.current(built.type) }
          : null
      if (typeInfo) {
        try {
          host.artifactTypes.check(typeInfo, {
            paths: new Set([built.entry]),
            entry: built.content,
            changed: new Map([[built.entry, bytes]]),
          })
        } catch (error) {
          if (error instanceof ContentError) throw invalidParams(error.message)
          throw error
        }
      }
      return host.artifacts.create({
        project,
        sessionId,
        title: built.title,
        files: [{ path: built.entry, data: bytes }],
        pages: 1,
        note: null,
        ...(typeInfo ? { type: typeInfo } : {}),
      })
    },
  }
}
