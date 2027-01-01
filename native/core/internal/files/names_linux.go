package files

import "syscall"

// compares is not needed: a change is told before the call that made it returns.
const compares = false

func folderStamp(string) stamp { return stamp{} }

func changedAt(info *syscall.Stat_t) int64 { return info.Ctim.Nano() }
