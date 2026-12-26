// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { claimVideoSolo, pauseAllVideos, pauseOffscreenVideos, releaseVideoSolo } from '../src/renderer/src/utils/video-solo'

function makeVideo(): { video: HTMLVideoElement, pause: ReturnType<typeof vi.fn> } {
  const video = document.createElement('video')
  const pause = vi.fn()
  video.pause = pause
  return { video, pause }
}

function setRect(el: HTMLElement, top: number, bottom: number) {
  el.getBoundingClientRect = () => ({
    x: 0,
    y: top,
    top,
    bottom,
    left: 0,
    right: 100,
    width: 100,
    height: bottom - top,
    toJSON: () => ({}),
  })
}

afterEach(() => {
  document.body.innerHTML = ''
  pauseAllVideos()
})

describe('video-solo', () => {
  it('新视频开播时暂停其它已登记视频', () => {
    const first = makeVideo()
    const second = makeVideo()

    claimVideoSolo(first.video)
    claimVideoSolo(second.video)

    expect(first.pause).toHaveBeenCalledTimes(1)
    expect(second.pause).not.toHaveBeenCalled()
  })

  it('重复声明同一个视频不会暂停它自己', () => {
    const { video, pause } = makeVideo()
    claimVideoSolo(video)
    claimVideoSolo(video)
    expect(pause).not.toHaveBeenCalled()
  })

  it('release 之后的视频不再受 pauseAll 影响', () => {
    const first = makeVideo()
    const second = makeVideo()
    claimVideoSolo(first.video)
    claimVideoSolo(second.video)
    first.pause.mockClear()

    releaseVideoSolo(second.video)
    pauseAllVideos()

    expect(first.pause).toHaveBeenCalledTimes(1)
    expect(second.pause).not.toHaveBeenCalled()
  })

  it('pauseAllVideos 暂停全部并清空登记', () => {
    const first = makeVideo()
    const second = makeVideo()
    claimVideoSolo(first.video)
    claimVideoSolo(second.video)
    first.pause.mockClear()
    second.pause.mockClear()

    pauseAllVideos()
    pauseAllVideos()

    expect(first.pause).toHaveBeenCalledTimes(1)
    expect(second.pause).toHaveBeenCalledTimes(1)
  })

  it('容器滚动后暂停已离开视野的视频，保留视野内视频', () => {
    const container = document.createElement('div')
    document.body.appendChild(container)
    setRect(container, 100, 300)
    const visible = makeVideo()
    const above = makeVideo()
    const below = makeVideo()
    document.body.append(visible.video, above.video, below.video)
    setRect(visible.video, 150, 200)
    setRect(above.video, 0, 100)
    setRect(below.video, 300, 400)

    claimVideoSolo(visible.video)
    claimVideoSolo(above.video)
    claimVideoSolo(below.video)
    visible.pause.mockClear()
    above.pause.mockClear()
    below.pause.mockClear()

    pauseOffscreenVideos(container)

    expect(visible.pause).not.toHaveBeenCalled()
    expect(above.pause).toHaveBeenCalledTimes(1)
    expect(below.pause).toHaveBeenCalledTimes(1)
  })

  it('已从文档移除的视频直接清理登记且不再 pause', () => {
    const container = document.createElement('div')
    document.body.appendChild(container)
    setRect(container, 100, 300)
    const detached = makeVideo()
    claimVideoSolo(detached.video)

    pauseOffscreenVideos(container)

    expect(detached.pause).not.toHaveBeenCalled()
    pauseAllVideos()
    expect(detached.pause).not.toHaveBeenCalled()
  })
})
