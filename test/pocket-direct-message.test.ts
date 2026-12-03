/**
 * 消息盒子（私信）映射：主进程只回原始条目，形状归一全在渲染层这个纯函数里，
 * 所以这里按「服务端原始形状 → 会话 / 单条消息」逐条钉住口径。
 */
import { describe, expect, it } from 'vitest'
import { toConversation, toDirectMessage } from '../src/renderer/src/utils/pocket-direct-message'

describe('会话条目映射', () => {
  it('取会话 ID、俱乐部优先的名字与未读数', () => {
    const conversation = toConversation({
      conversationId: 100,
      clubId: 900,
      club: { clubName: 'TEAM SII', clubAvatar: '/club.jpg' },
      user: { userId: 200, nickname: '成员' },
      newestMessage: '你好',
      newestMessagetime: 123456,
      noreadNum: 3,
    })
    expect(conversation).toMatchObject({
      id: '100',
      targetUserId: '200',
      name: 'TEAM SII',
      avatar: '/club.jpg',
      preview: '你好',
      timestamp: 123456,
      unreadCount: 3,
    })
  })

  it('没有 ID 的条目直接丢弃，不退化成空行', () => {
    expect(toConversation({ user: { nickname: '无 ID' } })).toBeNull()
    expect(toConversation({ conversationId: 0 })).toBeNull()
  })

  it('预览是序列化媒体对象时降级成类型提示', () => {
    const audio = toConversation({ conversationId: 5, newestMessage: JSON.stringify({ url: 'https://mp4.48.cn/a.m4a', duration: 2000 }) })
    expect(audio?.preview).toBe('[语音消息]')
    const video = toConversation({ conversationId: 6, newestMessage: JSON.stringify({ url: 'https://mp4.48.cn/a.mp4' }) })
    expect(video?.preview).toBe('[视频消息]')
    // 纯文本 / Markdown 外壳的摘要照原样展示，不去猜媒体
    const plain = toConversation({ conversationId: 7, newestMessage: '[语音](https://mp4.48.cn/a.m4a)' })
    expect(plain?.preview).toBe('[语音](https://mp4.48.cn/a.m4a)')
  })
})

describe('单条私信映射', () => {
  it('保留文本、发送者与时间戳', () => {
    const message = toDirectMessage({
      messageId: 500,
      user: { userId: 200, nickName: '成员' },
      messageType: 'TEXT',
      content: { text: '晚安' },
      timestamp: 123456,
    })
    expect(message).toMatchObject({
      id: '500',
      senderId: '200',
      senderName: '成员',
      senderIsClub: false,
      text: '晚安',
      image: '',
      timestamp: 123456,
    })
  })

  it('语音 Markdown 解成可播放附件，正文不再重复 URL', () => {
    const message = toDirectMessage({
      messageId: 501,
      user: { userId: 200, nickname: '成员' },
      messageType: 'AUDIO',
      content: { text: JSON.stringify({ url: 'https://mp4.48.cn/voice.m4a', duration: 3000 }) },
      timestamp: 1,
    })
    expect(message?.audio?.url).toBe('https://mp4.48.cn/voice.m4a')
    expect(message?.text).toBe('')
    expect(message?.video).toBeUndefined()
  })

  it('视频翻牌（answerType=3）按视频处理，文字保留提示语', () => {
    const message = toDirectMessage({
      messageId: 502,
      user: { userId: 200, nickname: '成员' },
      messageType: 'FLIPCARD_ANSWER',
      content: { text: JSON.stringify({ url: 'https://mp4.48.cn/answer.mp4' }), answerType: 3 },
      timestamp: 2,
    })
    expect(message?.video?.url).toBe('https://mp4.48.cn/answer.mp4')
    expect(message?.audio).toBeUndefined()
    expect(message?.text).toBe('[翻牌回答·视频]')
  })

  it('非白名单主机的媒体链接不上屏，退回文字提示', () => {
    const message = toDirectMessage({
      messageId: 503,
      user: { userId: 200, nickname: '成员' },
      messageType: 'TEXT',
      content: { text: 'https://evil.example.com/a.mp4' },
      timestamp: 3,
    })
    expect(message?.video).toBeUndefined()
    expect(message?.text).toBe('https://evil.example.com/a.mp4')
  })

  it('图片消息只留图片，不把裸 URL 当正文', () => {
    const message = toDirectMessage({
      messageId: 504,
      user: { userId: 200, nickname: '成员' },
      messageType: 'IMAGE',
      content: { image: 'https://source.48.cn/a.jpg' },
      timestamp: 4,
    })
    expect(message?.image).toBe('https://source.48.cn/a.jpg')
    expect(message?.text).toBe('')
  })
})
