import type { HostMethod, HostParams } from '@shared/agent-host'

export type Validators = { [M in HostMethod]: (params: unknown) => HostParams<M> }

/** The validators of the methods whose name starts with one of these areas. */
export type ValidatorsOf<Area extends string> = Pick<
  Validators,
  Extract<HostMethod, `${Area}.${string}`>
>
