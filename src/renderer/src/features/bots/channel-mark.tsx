// A chat channel's mark where its chats show: the chat strip, a message's source line, a reply
// card and the Bot's tasks.

import { Plug01Icon } from '@hugeicons/core-free-icons'
import type { BotChannelView } from '@shared/bots'
import { Glyph } from '@renderer/features/shell/glyph'

/** The channel plugin's icon, or a plug while the plugin has none. */
export function ChannelMark({
  channel,
  size,
}: {
  channel: BotChannelView | undefined
  size: number
}) {
  return channel?.pluginIcon ? (
    <img
      src={channel.pluginIcon}
      alt=""
      width={size}
      height={size}
      className="shrink-0 rounded-[24%]"
    />
  ) : (
    <Glyph icon={Plug01Icon} size={size} />
  )
}
