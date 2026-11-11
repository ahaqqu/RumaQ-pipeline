// Canonical fs-IO error wrapper. Every module that touches the filesystem
// (novelty state, the publish outbox, the pipeline's per-run items file)
// maps failures the same way: `Effect.tryPromise` around the node:fs call,
// rejections mapped into a tagged error carrying op/path/cause/message.
// `wrapIo(ErrorClass)` builds that wrapper for one tagged error class, so a
// module keeps its own error tag without re-copying the mapping body.

import { open, rename, rm } from 'node:fs/promises'

import { Effect } from 'effect'

import { atomicTempPath, pruneStaleAtomicTemps } from './atomic-temp.js'

/** Fields every wrapIo-produced tagged error carries. */
export interface IoErrorArgs {
  op: string
  path: string
  cause: unknown
  message: string
}

/**
 * Atomic file replace: write `data` to a temp file in the same directory,
 * then rename() it over `file` (atomic on POSIX). A crash or OOM-kill
 * mid-save leaves the temp file behind — never a truncated target — so the
 * pipeline's durable state (catalog, embeddings, novelty state) cannot be
 * bricked by an interrupted write. The temp file is best-effort removed if
 * the rename fails, and a leftover from an earlier crash is swept by the next
 * write of the same file (issue #91).
 */
export async function writeFileAtomic(file: string, data: string): Promise<void> {
  return writeFileAtomicParts(file, [data])
}

/**
 * Atomic file replace for data produced in pieces — the #63 embedding cache
 * writes a header and then base64 chunks so the ~64 MB payload string never
 * has to be concatenated with the header (one more whole-file copy). Each
 * piece is written sequentially to the temp file and the rename still
 * publishes the completed file in one step; a failure removes the temp file
 * and leaves the previous target untouched.
 */
export async function writeFileAtomicParts(file: string, parts: Iterable<string>): Promise<void> {
  // Issue #91: the writer is the cleanup owner. A crash between the write and
  // the rename leaves this file's temp behind, and nothing else sweeps the
  // state dir — `pruneRunLogs` owns run logs only. Sweep this target's OWN
  // stale temps first, pid-checked, so a live writer's temp is kept.
  await pruneStaleAtomicTemps(file)
  const temp = atomicTempPath(file)
  let handle: Awaited<ReturnType<typeof open>> | undefined
  try {
    handle = await open(temp, 'w')
    for (const part of parts) {
      const buffer = Buffer.from(part, 'utf8')
      let offset = 0
      while (offset < buffer.length) {
        const { bytesWritten } = await handle.write(buffer, offset, buffer.length - offset)
        if (bytesWritten === 0) throw new Error(`short write to ${temp}`)
        offset += bytesWritten
      }
    }
    await handle.close()
    handle = undefined
    await rename(temp, file)
  } catch (cause) {
    await handle?.close().catch(() => undefined)
    await rm(temp, { force: true }).catch(() => undefined)
    throw cause
  }
}

/** Constructor of a tagged error class whose fields are exactly IoErrorArgs. */
export type IoErrorClass<E> = new (args: IoErrorArgs) => E

/**
 * Build an fs-IO wrapper for a tagged error class: `const io = wrapIo(StateIo)`
 * yields `io(op, path, run)` — an Effect that runs `run()` and maps any
 * rejection to `new ErrorClass({ op, path: file, cause, message })`.
 */
export function wrapIo<E>(ErrorClass: IoErrorClass<E>) {
  return <A>(op: string, file: string, run: () => Promise<A>): Effect.Effect<A, E> =>
    Effect.tryPromise({
      try: run,
      catch: (cause) =>
        new ErrorClass({
          op,
          path: file,
          cause,
          message: `${op} ${file} failed: ${String(cause)}`,
        }),
    })
}
