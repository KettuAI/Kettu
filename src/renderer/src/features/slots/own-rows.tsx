import { OWN_SLOTS } from './own-slots'

/** The rows parts of the app add to a page of Settings. */
export function OwnRows({ section }: { section: 'remote' }) {
  return OWN_SLOTS['settings.row']
    .filter((row) => row.section === section)
    .map(({ key, Row }) => <Row key={key} />)
}
