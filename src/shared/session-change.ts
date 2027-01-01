/** What archiving, restoring or deleting a session came to; hosts before 0.1.105 say nothing. */
export interface SessionChangeOutcome {
  /** The agents that had nothing of the session, so only Kettu's own copy changed. */
  notFoundIn?: string[]
}

/** Calls that restore, delete or move a session. */
export interface SessionChangeContract {
  'sessions.unarchive': { params: { sessionId: string }; result: SessionChangeOutcome | undefined }
  'sessions.delete': { params: { sessionId: string }; result: SessionChangeOutcome | undefined }
  // Moves a session between turns to another project, or with `projectPath` null to a new folder of
  // its own under No project: its agent lets its session go, and the next message starts one in the
  // new folder with the conversation so far. `expectedProjectPath`: the folder the window saw it in.
  'sessions.moveToProject': {
    params: {
      sessionId: string
      projectPath: string | null
      /** The project of several that have the folder; left out, the one whose own folder it is. */
      projectOwner?: string
      expectedProjectPath: string
    }
    // `projectName`: the project it is in afterwards, as the marker in its conversation names it;
    // null for No project. `moved` is false when it already was there.
    result: { moved: boolean; projectName: string | null }
  }
}

/** The other spellings of a project's folder, by which moving a session to it finds it. */
export interface ProjectAliases {
  /**
   * Other spellings of the project's own folder, such as the real path behind a link or that of a
   * copy merged into it: searched for, never opened. Absent when there are none and on older hosts.
   */
  aliases?: string[]
}
