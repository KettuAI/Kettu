// The page of a listing of the Kettu Marketplace that is neither a skill nor an MCP server.

import { ListedCardPage } from './market-listing-card'
import { ListedFlowPage } from './market-listing-flow'
import { ListedPackPage } from './market-listing-pack'
import { ListedPluginPage } from './market-listing-plugin'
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
    default:
      return <ListedPluginPage {...props} />
  }
}
