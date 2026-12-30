// The page of a listing of the Kettu Marketplace that is neither a skill nor an MCP server.

import { ListedBotTemplatePage } from './market-listing-bot-template'
import { ListedCardPage } from './market-listing-card'
import { ListedFlowPage } from './market-listing-flow'
import { ListedPackPage } from './market-listing-pack'
import { ListedPluginPage } from './market-listing-plugin'
import { ListedRolePage } from './market-listing-role'
import { ListedThemePage } from './market-listing-theme'
import type { ListedPageProps } from './listed-page'

export function ListedOtherPage(props: ListedPageProps) {
  switch (props.listing.kind) {
    case 'workflow':
      return <ListedFlowPage {...props} />
    case 'card':
      return <ListedCardPage {...props} />
    case 'theme':
      return <ListedThemePage {...props} />
    case 'avatar-pack':
      return <ListedPackPage {...props} />
    case 'bot-template':
      return <ListedBotTemplatePage {...props} />
    case 'role':
      return <ListedRolePage {...props} />
    default:
      return <ListedPluginPage {...props} />
  }
}
