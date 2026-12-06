// The truth contract's one mechanism: a state machine as data. A table
// lists, for every designed state, the complete set of states it may move
// to; an empty list is a terminal state. The tables are the reviewed
// statement (design §5.2); PostgreSQL enforces them (R4a mirrors this into
// app.state_transitions). Imports: none.
export type TransitionTable<State extends string> = Readonly<Record<State, readonly State[]>>

export class InvalidTransitionError extends Error {
  constructor(
    readonly machine: string,
    readonly from: string,
    readonly to: string
  ) {
    super(`invalid transition: ${machine} cannot move from '${from}' to '${to}'`)
    this.name = 'InvalidTransitionError'
  }
}

export function nextStates<State extends string>(
  table: TransitionTable<State>,
  from: State
): readonly State[] {
  return table[from] ?? []
}

export function canTransition<State extends string>(
  table: TransitionTable<State>,
  from: State,
  to: State
): boolean {
  return nextStates(table, from).includes(to)
}

export function assertTransition<State extends string>(
  machine: string,
  table: TransitionTable<State>,
  from: State,
  to: State
): void {
  if (!canTransition(table, from, to)) {
    throw new InvalidTransitionError(machine, from, to)
  }
}
