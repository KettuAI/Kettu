// A filter the SSH audit log's next opening starts with, as a Bot's settings set for its records.

let pendingQuery = ''

/** Opens the audit log's next showing filtered to `query`, such as a Bot's name. */
export function openSshAuditFor(query: string): void {
  pendingQuery = query
}

/** The filter set for this opening, once: a later opening starts empty again. */
export function takePendingAuditQuery(): string {
  const query = pendingQuery
  pendingQuery = ''
  return query
}
