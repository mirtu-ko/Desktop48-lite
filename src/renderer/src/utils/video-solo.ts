/**
 * 房间消息列表内视频的「单播 + 离开视野自动暂停」管控。
 *
 * - 同一时刻最多一个列表视频在播：新视频 play 时暂停其它视频；
 * - 列表滚动 / 媒体加载后暂停已滚出容器可视区的视频；
 * - 页面隐藏、切换房间或列表失活时全部暂停。
 */

const playing = new Set<HTMLVideoElement>()

export function claimVideoSolo(video: HTMLVideoElement): void {
  for (const other of playing) {
    if (other !== video)
      other.pause()
  }
  playing.add(video)
}

export function releaseVideoSolo(video: HTMLVideoElement): void {
  playing.delete(video)
}

export function pauseAllVideos(): void {
  const videos = [...playing]
  playing.clear()
  for (const video of videos)
    video.pause()
}

export function pauseOffscreenVideos(container: HTMLElement): void {
  if (playing.size === 0)
    return
  const box = container.getBoundingClientRect()
  for (const video of [...playing]) {
    if (!video.isConnected) {
      playing.delete(video)
      continue
    }
    const rect = video.getBoundingClientRect()
    if (rect.bottom <= box.top || rect.top >= box.bottom)
      video.pause()
  }
}
