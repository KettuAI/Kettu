// A draft: the page of the thing itself, with its name, its line, its facts, its sentences and its
// description written where they stand, and over it how it stands and the way to publish it.

import { useState } from 'react'
import { Message01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { ListingOrigin } from '@shared/market-inspect'
import { hasText, sameCode, textTooLong } from '@shared/market-listing-text'
import { LISTING_LINE_CHARS, LISTING_NAME_CHARS } from '@shared/market-publish'
import { PublishDetails } from '@renderer/features/session/entries/market-publish-entry'
import { WorkflowChart } from '@renderer/features/tasks/workflow-chart'
import { bytes } from '@renderer/lib/format'
import { GithubNeedAction } from './github-need'
import { ItemAlert, ItemNotice } from './item-frame'
import { useMyMaker } from './use-my-account'
import { CardPreview } from './market-entries'
import { sourceFact, versionFact, websiteFact } from './market-facts'
import { MarketButton, Shelf } from './market-ui'
import { useKindName } from './publish-sources'
import { knownSession, openKnownSession } from './published-model'
import { CompareShelf, ThemeChecksShelf, UploadsDialog } from './publish-draft-parts'
import { useLeftRows } from './publish-left'
import {
  AddMore,
  CategoryPick,
  ExamplesShelf,
  LicensePick,
  RefusedHere,
  WebsiteFact,
} from './publish-extras'
import { licenseName, splitReason } from './publish-words'
import type { PublishFlow } from './publish-flow'
import { languageName } from './publish-language'
import {
  DraftArticle,
  DraftBar,
  InPlace,
  LanguagePick,
  LeftPick,
  OriginTag,
  PinnedTag,
  SourceTag,
  StandingTag,
} from './publish-page'
import { SubmitDialog } from './publish-panel'
import { ProblemList } from './publish-parts'
import { DescriptionShelf, SkillFileShelf } from './publish-readme'
import type { Block, PublishReview } from './publish-review-state'
import { ScreenshotsShelf } from './publish-screenshots'
import { useShotPicker } from './publish-shot-picker'
import { DraftTile } from './publish-tile'
import { VersionDialog } from './publish-version'

export function DraftPage({ review, flow }: { review: PublishReview; flow: PublishFlow }) {
  const { t } = useTranslation(['marketplace', 'session'])
  const kindName = useKindName()
  const maker = useMyMaker()
  const [categoryOpen, setCategoryOpen] = useState(false)
  const [licenseOpen, setLicenseOpen] = useState(false)
  const [websiteOpen, setWebsiteOpen] = useState(false)
  const [filesOpen, setFilesOpen] = useState(false)
  const [exampleAt, setExampleAt] = useState<number | null>(null)
  const picker = useShotPicker(review.shotsChange ? review.shots.add : null)
  const rows = useLeftRows(review, {
    pickCategory: () => {
      review.setMode('edit')
      setCategoryOpen(true)
    },
    pickLicense: () => {
      review.setMode('edit')
      setLicenseOpen(true)
    },
  })
  const { ask, plan, text, listing, mode, newVersion, refusal, shownLanguage, isOriginal } = review
  if (!ask || !text) return null

  const edit = mode === 'edit'
  const kindLabel = kindName(ask.item.kind)
  const original = text.texts[text.original]!
  const own = text.texts[shownLanguage]
  const shown = review.shownText(shownLanguage)
  const name = (own?.name || shown?.value.name || original.name).trim()
  const line = own?.description ?? ''
  const fallbackLine = shown?.value.description ?? original.description

  const pinned = (path: string) => edit && listing?.pins?.includes(path) === true
  const unpinTag = (path: string) => (
    <PinnedTag busy={review.unpinning !== null} onUnpin={() => void review.unpin(path)} />
  )
  /** Where the repository gave a text, or that it was changed here since. */
  const tagOf = (origin: ListingOrigin | undefined, path: string) =>
    pinned(path) ? unpinTag(path) : edit && origin ? <OriginTag origin={origin} /> : null
  /** Where a pin keeps `field` of the language shown. */
  const pathOf = (field: 'name' | 'description' | 'readme') =>
    isOriginal ? field : `locales.${shownLanguage}.${field}`
  const refusedAt = (block: Block) => refusal && review.refusedBlock === block && <RefusedHere />

  const lineTag = (() => {
    if (!edit || review.editing === 'line' || line.trim() === '') return null
    if (own?.origin === 'machine' && !isOriginal) {
      return (
        <SourceTag kind="machine">
          {t('marketplace:publishPage.lang.machineShort')}
          <button
            type="button"
            onClick={() => {
              review.writeLanguage(shownLanguage, true)
              review.confirmLanguage(shownLanguage)
            }}
          >
            {t('marketplace:publishPage.confirm')}
          </button>
        </SourceTag>
      )
    }
    const { textOrigins } = review
    return tagOf(
      review.lineTouched
        ? undefined
        : isOriginal
          ? textOrigins.description
          : textOrigins.locales?.[shownLanguage],
      pathOf('description'),
    )
  })()
  const readmeTag = (() => {
    if (pinned(pathOf('readme'))) return unpinTag(pathOf('readme'))
    const { textOrigins } = review
    const origin = isOriginal ? textOrigins.readme : textOrigins.readmes?.[shownLanguage]
    return origin && (review.repositoryReadme !== null || !review.readmeTouched) ? (
      <OriginTag origin={origin} />
    ) : null
  })()

  const doneWith = (what: 'name' | 'line') => {
    // Escape closed it already.
    if (!review.fieldOpen()) return
    if (!review.leaveField()) review.writeLanguage(shownLanguage)
    if (review.editing === what) review.openBlock(null)
  }
  const { github } = plan ?? {}
  const repository =
    github?.canonicalUrl ??
    (listing?.source?.private ? null : (listing?.source?.repository ?? null))
  const textOnly = ask.item.kind === 'skill' && ask.files.length === 1
  const facts = [
    {
      label: t('marketplace:market.facts.contains'),
      value: textOnly
        ? t('marketplace:market.facts.textOnly')
        : t('session:marketPublish.filesSize', {
            count: ask.files.length,
            size: bytes(ask.bytes),
          }),
      onClick: () => setFilesOpen(true),
    },
    versionFact(t, ask.version),
    review.textApi &&
      (edit
        ? {
            label: t('marketplace:market.facts.license'),
            value: (
              <LicensePick
                value={review.license}
                needed={review.licenseNeeded}
                open={licenseOpen}
                onOpenChange={setLicenseOpen}
                onChange={(next) => review.setLink('license', next)}
              />
            ),
          }
        : review.license
          ? {
              label: t('marketplace:market.facts.license'),
              value: licenseName(review.license),
            }
          : null),
    edit &&
      (review.categoryRequired || review.categories.length > 0) && {
        label: t('marketplace:publishPage.block.category'),
        value: (
          <CategoryPick
            value={review.categories}
            max={review.maxCategories}
            open={categoryOpen}
            onOpenChange={setCategoryOpen}
            onChange={review.setCategories}
          />
        ),
      },
    review.textApi &&
      (!!review.homepage || websiteOpen) &&
      (edit
        ? {
            label: t('marketplace:market.facts.website'),
            value: (
              <WebsiteFact
                value={review.homepage}
                writing={websiteOpen}
                onWriting={setWebsiteOpen}
                onChange={(next) => review.setLink('homepage', next)}
              />
            ),
          }
        : websiteFact(t, review.homepage)),
    sourceFact(t, repository),
  ]
  // What was changed here among the facts, and no longer follows the repository.
  const pinnedFacts = (
    [
      ['license', t('marketplace:market.facts.license')],
      ['category', t('marketplace:publishPage.block.category')],
      ['homepage', t('marketplace:market.facts.website')],
    ] as const
  ).filter(([path]) => pinned(path))

  const reason = refusal ? splitReason(refusal.reason) : null
  const agentFix = (
    <MarketButton onClick={review.fixWithAgent}>
      {t('marketplace:market.publish.agentFix')}
    </MarketButton>
  )
  const checkAgain = (
    <MarketButton busy={review.checking} onClick={review.checkAgain}>
      {t('marketplace:publishFlow.review.checkAgain')}
    </MarketButton>
  )
  const { failure } = review
  const adds =
    ask.item.kind !== 'skill' || ask.adds.length > 0 || ask.runs.length > 0 || ask.fromTask
  const noteLanguage = edit ? shownLanguage : review.mine
  const publishWord = refusal
    ? t('marketplace:market.publish.again')
    : newVersion && ask.version
      ? t('marketplace:market.version.go', { version: review.version ?? ask.version })
      : t('marketplace:market.publish.title')

  return (
    <>
      <DraftBar
        onBack={review.leave}
        standing={
          refusal ? (
            <StandingTag tone="red">{t('marketplace:market.publish.refused')}</StandingTag>
          ) : review.heldVersion ? (
            <StandingTag tone="gray">{t('marketplace:market.publish.inReview')}</StandingTag>
          ) : (
            <StandingTag>{t('marketplace:market.publish.draft')}</StandingTag>
          )
        }
        word={
          review.waiting.length > 0
            ? t('marketplace:publishPage.bar.waiting', { count: review.waiting.length })
            : null
        }
        mode={mode}
        onMode={(next) => {
          review.setMode(next)
          review.openBlock(null)
          setExampleAt(null)
          setWebsiteOpen(false)
        }}
        language={
          <LanguagePick
            listing={text}
            languages={review.languages}
            current={shownLanguage}
            manifest={ask.manifest}
            onPick={(code) => {
              review.setLanguage(code)
              review.openBlock(null)
            }}
          />
        }
        left={<LeftPick {...rows} />}
      >
        <MarketButton
          look="main"
          disabled={!review.ready || review.unchanged}
          title={review.unchanged ? t('marketplace:market.draft.fixFirst') : undefined}
          onClick={() => review.setPanel(true)}
        >
          {publishWord}
        </MarketButton>
      </DraftBar>

      <DraftArticle
        mode={mode}
        tile={<DraftTile ask={ask} listing={listing} size="big" />}
        title={
          <>
            <InPlace
              mode={mode}
              editing={review.editing === 'name'}
              label={t('marketplace:publishPage.block.name')}
              value={own?.name ?? name}
              max={LISTING_NAME_CHARS}
              invalid={textTooLong({ name: own?.name ?? '', description: '', origin: 'original' })}
              onOpen={() => review.openBlock('name')}
              onChange={(value) => review.setTextOf(shownLanguage, 'name', value)}
              onDone={() => doneWith('name')}
              onCancel={review.cancelField}
            >
              {name}
            </InPlace>
            {review.editing !== 'name' &&
              tagOf(
                review.lineTouched || !isOriginal ? undefined : review.textOrigins.name,
                pathOf('name'),
              )}
          </>
        }
        maker={maker}
        kindLabel={kindLabel}
        line={
          <>
            <InPlace
              mode={mode}
              editing={review.editing === 'line'}
              label={t('marketplace:publishPage.block.line')}
              value={line}
              max={LISTING_LINE_CHARS}
              invalid={textTooLong({ name, description: line, origin: 'original' })}
              note={
                isOriginal || hasText(own)
                  ? null
                  : t('marketplace:publishPage.originalIs', { text: original.description })
              }
              onOpen={() => review.openBlock('line')}
              onChange={(value) => review.setTextOf(shownLanguage, 'description', value)}
              onDone={() => doneWith('line')}
              onCancel={review.cancelField}
            >
              {line.trim() ||
                (edit ? (
                  <span className="mkt-unsaid">
                    {isOriginal
                      ? t('marketplace:publishPage.line.empty')
                      : t('marketplace:publishPage.line.emptyIn', {
                          language: languageName(shownLanguage),
                        })}
                  </span>
                ) : (
                  fallbackLine
                ))}
            </InPlace>
            {lineTag}
            {refusedAt('name')}
            {refusedAt('line')}
          </>
        }
        facts={facts}
        side={
          (pinnedFacts.length > 0 || refusedAt('category') || refusedAt('links')) && (
            <div className="mkt-pinned">
              {refusedAt('category')}
              {refusedAt('links')}
              {pinnedFacts.map(([path, label]) => (
                <div key={path}>
                  <b>{label}</b>
                  {unpinTag(path)}
                </div>
              ))}
            </div>
          )
        }
      >
        {review.asked && (
          <ItemNotice
            icon={Message01Icon}
            title={t('marketplace:publishFlow.review.asked', { agent: review.agentLabel })}
            line={
              review.draft?.sessionTitle
                ? t('marketplace:publishFlow.review.askedIn', {
                    session: review.draft.sessionTitle,
                  })
                : t('marketplace:publishFlow.review.askedAnywhere')
            }
          >
            <MarketButton
              look="quiet"
              busy={review.discarding}
              onClick={() => void review.discardDraft()}
            >
              {t('marketplace:published.needs.discard')}
            </MarketButton>
            {knownSession(review.draft?.sessionId) && (
              <MarketButton onClick={() => openKnownSession(review.draft?.sessionId)}>
                {t('marketplace:published.listing.openSession')}
              </MarketButton>
            )}
          </ItemNotice>
        )}
        {reason && (
          <ItemAlert tone="red" title={reason.title} line={reason.line}>
            {agentFix}
          </ItemAlert>
        )}
        <ProblemList problems={refusal ? review.refusedProblems : []} />
        {review.checkError && (
          <ItemAlert
            tone="red"
            title={t('marketplace:publishFlow.review.checkFailed', { source: ask.folder })}
            line={review.checkError}
          >
            {checkAgain}
          </ItemAlert>
        )}
        {review.problems.length > 0 && (
          <>
            <ItemAlert
              tone="red"
              title={t('marketplace:publishFlow.review.problemsTitle', {
                count: review.problems.length,
              })}
              line={t('marketplace:market.draft.nothingSent')}
            >
              {checkAgain}
              {!refusal && agentFix}
            </ItemAlert>
            <ProblemList problems={review.problems} />
          </>
        )}
        {review.writeError && (
          <ItemAlert title={t('marketplace:publishPage.writeFailed')} line={review.writeError}>
            <MarketButton onClick={review.clearWriteError}>
              {t('marketplace:market.do.close')}
            </MarketButton>
          </ItemAlert>
        )}
        {failure && !review.panel && (
          <>
            <ItemAlert
              tone="red"
              title={t('marketplace:publishFlow.review.publishFailed', { name: original.name })}
              line={failure.message}
            >
              {failure.need ? (
                <GithubNeedAction need={failure.need} onLeave={() => {}} />
              ) : (
                checkAgain
              )}
            </ItemAlert>
            <ProblemList problems={failure.problems} />
          </>
        )}

        {newVersion && !review.firstOut && (
          <CompareShelf
            ask={ask}
            plan={plan}
            listing={listing}
            follows={review.follows}
            onFiles={() => setFilesOpen(true)}
          />
        )}
        {review.textApi && (
          <ScreenshotsShelf
            mode={mode}
            shots={review.shots}
            changes={review.shotsChange}
            picker={picker}
            tag={
              edit &&
              tagOf(
                listing || review.shots.picked ? undefined : review.textOrigins.screenshots,
                'screenshots',
              )
            }
          />
        )}
        {refusedAt('screenshots')}
        {ask.workflow && (
          <Shelf title={t('marketplace:publishFlow.review.steps')}>
            <div className="mkt-chart">
              <WorkflowChart workflow={ask.workflow} hostId={null} />
            </div>
          </Shelf>
        )}
        {review.textApi && (
          <ExamplesShelf
            mode={mode}
            examples={review.examples}
            tag={tagOf(
              review.examples.length > 0 ? review.extraOrigin('examples') : undefined,
              'examples',
            )}
            at={exampleAt}
            onAt={setExampleAt}
            onChange={review.setExamples}
          />
        )}
        {refusedAt('examples')}
        <DescriptionShelf
          mode={mode}
          text={review.about}
          editing={review.editing === 'readme'}
          locked={review.readmeLocked}
          tag={readmeTag}
          note={
            review.about.trim() !== '' &&
            review.otherReadme === null &&
            !sameCode(noteLanguage, text.original)
              ? t('marketplace:publishPage.readme.originalIs', {
                  language: languageName(text.original),
                })
              : null
          }
          written={review.readmeDraft}
          rewriting={review.writing === 'readme' && review.writingFor === shownLanguage}
          onOpen={() => review.openBlock('readme')}
          onChange={review.setAbout}
          onDone={() => {
            review.commitReadme(review.about)
            review.openBlock(null)
          }}
          onAgain={() => void review.writeReadme()}
          onAdopt={() => {
            const written = review.readmeDraft ?? ''
            review.setAbout(written)
            review.commitReadme(written)
            review.dropReadmeDraft()
          }}
          onEditWritten={() => {
            review.setAbout(review.readmeDraft ?? '')
            review.dropReadmeDraft()
            review.openBlock('readme')
          }}
        />
        {refusedAt('readme')}
        {plan?.skillFile && (
          <SkillFileShelf
            text={plan.skillFile}
            reason={refusal?.reason ?? null}
            problems={[...review.problems, ...review.refusedProblems]}
            findings={review.findings}
          />
        )}
        {ask.theme && <ThemeChecksShelf theme={ask.theme} />}
        {adds && (
          <Shelf title={t('marketplace:publishFlow.review.details')}>
            <div className="mkt-adds">
              <PublishDetails entry={ask} />
            </div>
          </Shelf>
        )}
        {/* A line of the file that is marked says it already. */}
        {!review.unchanged && refusedAt('install')}
        {edit && (
          <AddMore
            busy={review.writing === 'readme'}
            items={[
              review.textApi &&
                review.examples.length === 0 &&
                exampleAt === null && {
                  label: t('marketplace:publishPage.block.examples'),
                  run: () => setExampleAt(0),
                },
              review.textApi &&
                review.shotsChange &&
                review.shots.shown.length === 0 && {
                  label: t('marketplace:publishPage.block.screenshots'),
                  run: picker.pick,
                },
              review.textApi &&
                !review.homepage &&
                !websiteOpen && {
                  label: t('marketplace:market.facts.website'),
                  run: () => setWebsiteOpen(true),
                },
              review.repositoryReadme === null &&
                review.about.trim() === '' &&
                review.readmeDraft === null &&
                review.editing !== 'readme' && {
                  label: t('marketplace:publishPage.block.readme'),
                  run: () => {
                    review.setLanguage(review.readmeLanguage)
                    review.openBlock('readme', review.readmeLanguage)
                  },
                  // Written in the one language it can have, which the page then shows.
                  byAgent: () => {
                    review.setLanguage(review.readmeLanguage)
                    void review.writeReadme(review.readmeLanguage)
                  },
                },
            ]}
          />
        )}
        {picker.input}
        {!edit && (
          <Shelf title={t('marketplace:publishPage.inDiscover')}>
            <div className="mkt-card-alone">
              <CardPreview
                kind={ask.item.kind}
                tile={<DraftTile ask={ask} listing={listing} />}
                name={name}
                maker={maker}
                description={line || fallbackLine}
              />
            </div>
          </Shelf>
        )}
      </DraftArticle>

      <UploadsDialog
        open={filesOpen}
        onOpenChange={setFilesOpen}
        tile={<DraftTile ask={ask} listing={listing} />}
        ask={ask}
      />
      {review.panel && review.firstOut && (
        <SubmitDialog
          review={review}
          tile={<DraftTile ask={ask} listing={listing} />}
          kindLabel={kindLabel}
        />
      )}
      {review.panel && !review.firstOut && listing && (
        <VersionDialog
          review={review}
          listing={listing}
          folder={flow.staged ? null : ask.folder}
          onClose={() => review.setPanel(false)}
        />
      )}
    </>
  )
}
