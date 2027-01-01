// 侧边栏「定时任务」导航条目的状态信号与实时运行计数（供主窗口与菜单栏托盘共享）。

export {
  filterOnlineRoutines,
  routineUnseenCount,
  routineUnseenKind,
  runningRoutinesCount,
  strongestSignal,
  type RoutineSignal,
  type RoutineUnseenKind,
} from '@shared/routine-signal'
