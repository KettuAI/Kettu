import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MotionGlobalConfig } from 'motion/react'
import { useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { MediaGrant } from '@shared/media'
import type { BotView } from '@shared/bots'
import { TooltipProvider } from '@renderer/components/ui/tooltip'
import { BotSpacePreview } from '@renderer/features/bots/bot-panel-views'
import { FilePreview } from '@renderer/features/files/file-preview'
import type { PlayedMedia } from '@renderer/features/session/media/carried'
import { LocalAudio } from '@renderer/features/session/media/local-audio'
import { LocalVideo } from '@renderer/features/session/media/local-video'
import { MediaViewer } from '@renderer/features/session/media/media-viewer'
import { usePictureZoom } from '@renderer/features/session/media/picture-zoom'
import { StageItem } from '@renderer/features/session/media/viewer-stage'
import { MAX_ZOOM, type Size } from '@renderer/features/session/media/zoom'
import { ZoomControls } from '@renderer/features/session/media/zoom-controls'
import { applyLanguage } from '@renderer/lib/i18n'
import { useBotsStore } from '@renderer/stores/bots'
import type { OpenFile } from '@renderer/stores/files'
import { useThreadsStore } from '@renderer/stores/threads'
import { closedViewer, openViewer } from '@renderer/stores/viewer'
import { mountGuard, seedStores } from './fixtures'

/** Stands in for main's copy, so no test touches the computer's clipboard. */
const copyImage = vi.hoisted(() => {
  const fake = { calls: [] as { url: string; finish: () => void }[] }
  Object.assign(window.kettu, {
    media: {
      copyImage: (media: unknown) =>
        new Promise<void>((resolve) => {
          fake.calls.push({ url: String(media), finish: resolve })
        }),
    },
  })
  return fake
})

let guard: ReturnType<typeof mountGuard>

beforeEach(() => {
  applyLanguage('en')
  seedStores()
  copyImage.calls.length = 0
  guard = mountGuard()
})

afterEach(() => {
  cleanup()
  act(() => closedViewer())
  guard.restore()
  vi.restoreAllMocks()
})

describe('The zoom of a picture', () => {
  const STAGE: Size = { width: 900, height: 700 }

  function Picture({ natural }: { natural: Size }) {
    const [element, setElement] = useState<HTMLDivElement | null>(null)
    const { picture, controls, zoom, zoomed } = usePictureZoom({
      natural,
      stage: STAGE,
      element,
      margin: 48,
    })
    return (
      <TooltipProvider>
        <div ref={setElement} data-testid="stage" data-zoomed={zoomed}>
          <img ref={picture} alt="" />
        </div>
        {zoom && <ZoomControls zoom={zoom} controls={controls} />}
      </TooltipProvider>
    )
  }

  const level = (action: string) =>
    screen.findByRole('button', { name: new RegExp(action, 'i') }, { timeout: 3000 })
  const stage = () => screen.getByTestId('stage')

  it('goes back to 100% after a glide to the fit', async () => {
    // Fits whose logarithm does not come back exactly: some land above, some below.
    for (const width of [1000, 1234, 1920, 2560, 3024, 4032]) {
      const { unmount } = render(<Picture natural={{ width, height: 1000 }} />, guard.rootOptions)
      const percent = `${Math.round(Math.min((900 - 96) / width, (700 - 96) / 1000) * 100)}%`
      for (let round = 0; round < 2; round++) {
        fireEvent.click(await level('actual size'))
        await waitFor(() => expect(screen.getByText('100%')).toBeTruthy())
        fireEvent.click(await level('zoom to fit'))
        await waitFor(() => expect(screen.getByText(percent)).toBeTruthy())
        await waitFor(() => expect(stage().dataset.zoomed, `${width} wide`).toBe('false'))
      }
      await level('actual size')
      unmount()
    }
  })

  it('stops zooming in at the most', async () => {
    render(<Picture natural={{ width: 400, height: 300 }} />, guard.rootOptions)
    const zoomIn = screen.getByRole('button', { name: 'Zoom in' })
    for (let i = 0; i < 12; i++) {
      fireEvent.click(zoomIn)
      await act(() => new Promise((resolve) => setTimeout(resolve, 200)))
    }
    expect(screen.getByText(`${MAX_ZOOM * 100}%`)).toBeTruthy()
    expect(zoomIn.getAttribute('aria-disabled')).toBe('true')
  }, 15_000)
})

const grant = (kind: MediaGrant['kind'], url: string, version: string): MediaGrant => ({
  url,
  kind,
  mimeType: kind === 'audio' ? 'audio/mpeg' : kind === 'video' ? 'video/mp4' : 'image/png',
  size: 1000,
  version,
})

describe('Copying a picture in the viewer', () => {
  // happy-dom rejects an animation's promise when Motion cancels it.
  beforeEach(() => void (MotionGlobalConfig.skipAnimations = true))
  afterEach(() => void (MotionGlobalConfig.skipAnimations = false))

  it('says the shown picture is being copied when the one before it is done', async () => {
    const entry = (id: string) => ({
      id,
      kind: 'agent',
      markdown: '',
      attachments: [{ kind: 'image', mimeType: 'image/png', data: btoa(id) }],
    })
    useThreadsStore.setState({
      replicas: {
        running: { state: { order: ['a', 'b'], byId: { a: entry('a'), b: entry('b') } } },
      },
    } as never)
    render(
      <TooltipProvider>
        <MediaViewer />
      </TooltipProvider>,
      guard.rootOptions,
    )
    act(() =>
      openViewer({
        sessionId: 'running',
        projectPath: null,
        draft: null,
        item: {
          key: 'a:ref:0',
          source: { kind: 'bytes', media: 'image', mimeType: 'image/png', data: btoa('a') },
          name: null,
          alt: '',
        },
        from: null,
      }),
    )
    fireEvent.click(await screen.findByRole('button', { name: 'Copy image' }))
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'ArrowRight' })
    fireEvent.click(await screen.findByRole('button', { name: 'Copy image' }))
    expect(copyImage.calls).toHaveLength(2)
    await act(async () => copyImage.calls[0]!.finish())
    // The first copy says nothing of itself, and leaves the second to say what it does.
    expect(await screen.findByRole('button', { name: 'Copying\u2026' })).toBeTruthy()
    await act(async () => copyImage.calls[1]!.finish())
    expect(await screen.findByRole('button', { name: 'Copied' })).toBeTruthy()
  })
})

describe('The players of a reply', () => {
  const file = (media: MediaGrant): PlayedMedia => ({ kind: 'file', path: '/a/file', grant: media })

  it('drops the length of a sound its file no longer has', () => {
    const view = (media: PlayedMedia) => (
      <TooltipProvider>
        <LocalAudio media={media} name="sound.mp3" onFailed={() => {}} />
      </TooltipProvider>
    )
    const load = (seconds: number) => {
      const player = screen.getByLabelText<HTMLAudioElement>('sound.mp3')
      Object.defineProperty(player, 'duration', { value: seconds, configurable: true })
      fireEvent.loadedMetadata(player)
    }
    const { rerender } = render(
      view(file(grant('audio', 'kettu-media://1', 'v1'))),
      guard.rootOptions,
    )
    load(65)
    expect(screen.getByText(/1:05/)).toBeTruthy()
    // A fresh grant for the same file has the same length.
    rerender(view(file(grant('audio', 'kettu-media://2', 'v1'))))
    expect(screen.getByText(/1:05/)).toBeTruthy()
    rerender(view(file(grant('audio', 'kettu-media://3', 'v2'))))
    expect(screen.queryByText(/1:05/)).toBeNull()
    load(7)
    expect(screen.getByText(/0:07/)).toBeTruthy()
  })

  it('says why a clip does not play, unless it was stopped', async () => {
    render(
      <TooltipProvider>
        <LocalVideo
          media={file(grant('video', 'kettu-media://1', 'v1'))}
          name="clip.mp4"
          onFailed={() => {}}
        />
      </TooltipProvider>,
      guard.rootOptions,
    )
    const play = vi.spyOn(HTMLMediaElement.prototype, 'play')
    const press = () =>
      act(async () => void fireEvent.click(screen.getByRole('button', { name: 'Play clip.mp4' })))
    play.mockRejectedValue(new DOMException('interrupted by pause', 'AbortError'))
    await press()
    expect(screen.queryByText(/interrupted/)).toBeNull()
    play.mockRejectedValue(new DOMException('not allowed here', 'NotAllowedError'))
    await press()
    expect(screen.getByText("Couldn't play the video. not allowed here")).toBeTruthy()
    play.mockResolvedValue()
    await press()
    expect(screen.queryByText(/not allowed here/)).toBeNull()
  })

  it('sets playsInline on video players in MediaViewer stage, FilePreview, and BotSpacePreview (#11938)', async () => {
    MotionGlobalConfig.skipAnimations = true
    try {
      const stageView = render(
        <TooltipProvider>
          <StageItem
            itemKey="clip-1"
            alt="clip.mp4"
            shown={{
              state: 'ready',
              kind: 'video',
              src: 'kettu-media://clip',
              mimeType: 'video/mp4',
            }}
            stage={{ width: 800, height: 600 }}
            direction={0}
            from={null}
            leaving={false}
            onLeft={() => {}}
            onView={() => {}}
            onBackground={() => {}}
            onFailed={() => {}}
            onRetry={() => {}}
            onControls={() => {}}
            onVideoReady={() => {}}
          />
        </TooltipProvider>,
        guard.rootOptions,
      )
      const stageVideo = stageView.container.querySelector('video')
      expect(stageVideo).not.toBeNull()
      expect(stageVideo!.hasAttribute('playsinline')).toBe(true)
      stageView.unmount()

      const videoFile: OpenFile = {
        path: 'demo.mp4',
        line: null,
        jump: 0,
        content: {
          kind: 'media',
          path: 'demo.mp4',
          grant: grant('video', 'kettu-media://demo', 'v1'),
        },
        error: null,
        missing: false,
        dirty: false,
        changedOnDisk: false,
        diskVersion: null,
        diskKind: null,
        kept: null,
        saving: false,
        saveError: null,
        resets: 0,
      }
      const fileView = render(
        <TooltipProvider>
          <FilePreview projectPath="/project" panel="p1" file={videoFile} change={undefined} />
        </TooltipProvider>,
        guard.rootOptions,
      )
      const fileVideo = fileView.container.querySelector('video')
      expect(fileVideo).not.toBeNull()
      expect(fileVideo!.hasAttribute('playsinline')).toBe(true)
      fileView.unmount()

      const originalReadWorkspaceFile = useBotsStore.getState().readWorkspaceFile
      const readWorkspaceFile = vi.fn(async () => ({
        path: 'clip.mp4',
        content: '',
        binary: true,
        size: 1000,
        truncated: false,
        workspacePath: '/bots/b1',
        media: grant('video', 'kettu-media://bot-clip', 'v1'),
      }))
      useBotsStore.setState({
        homes: { 'bot-1': null },
        readWorkspaceFile: readWorkspaceFile as never,
      })
      try {
        const botView = render(
          <TooltipProvider>
            <BotSpacePreview
              bot={{ id: 'bot-1', name: 'Bot', handle: 'bot' } as unknown as BotView}
              entry={{
                name: 'clip.mp4',
                path: 'clip.mp4',
                kind: 'file',
                size: 1000,
                updatedAt: 1,
              }}
              currentFolder={null}
              onBack={() => {}}
            />
          </TooltipProvider>,
          guard.rootOptions,
        )
        guard.expectNoCrash('BotSpacePreview')
        await waitFor(() => expect(botView.container.querySelector('video')).not.toBeNull())
        const botVideo = botView.container.querySelector('video')!
        expect(botVideo.hasAttribute('playsinline')).toBe(true)
        botView.unmount()
      } finally {
        useBotsStore.setState({ readWorkspaceFile: originalReadWorkspaceFile })
      }
    } finally {
      MotionGlobalConfig.skipAnimations = false
    }
  })
})
