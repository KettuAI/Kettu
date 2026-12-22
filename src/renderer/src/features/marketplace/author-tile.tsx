// The tile a listing without an icon of its own shows: its author's avatar. A person is round, an
// organization a rounded square, and with no avatar the author's initials on a color fixed by
// their account. Every list, search result, Installed row and item page draws it through
// `ItemTile`; other views may use `AuthorTile` directly.

import { authorInitials, type TileAuthor } from './author-tile-model'
import { tileColorFor, type TileSize } from './tile-art'

/** The author's avatar as a tile, sized like `ItemTile`. */
export function AuthorTile({ author, size = 'row' }: { author: TileAuthor; size?: TileSize }) {
  const sized = size === 'row' ? undefined : size
  if (author.avatar) {
    return (
      <span
        aria-hidden
        className="ui-as-int-logo k-mkt-tile mk-author-tile"
        data-size={sized}
        data-shape={author.kind}
        data-image=""
      >
        <img className="mk-author-tile__img" src={author.avatar} alt="" draggable={false} />
      </span>
    )
  }
  return (
    <span
      aria-hidden
      className="ui-as-int-logo k-mkt-tile mk-author-tile"
      data-size={sized}
      data-shape={author.kind}
      data-filled=""
      style={{ background: tileColorFor(author.key ?? author.name), color: 'var(--tile-ink)' }}
    >
      <span className="mk-author-tile__initials">{authorInitials(author.name)}</span>
    </span>
  )
}
