/** Maximum bytes in a single NDJSON frame before it is discarded. Mirrors MCP stdio. */
const MAX_FRAME_BYTES = 16 * 1024 * 1024

const decoder = new TextDecoder()

/** Stateful splitter that reassembles newline-delimited NDJSON across binary chunks. */
export interface Splitter {
  /** Feed the next chunk of raw bytes from the child process stdout. */
  deliver(chunk: Uint8Array): void
  /** Flush any unterminated bytes remaining after the stream closes. */
  flush(): void
}

/**
 * Creates a splitter that reassembles newline-framed NDJSON lines from arbitrary-sized
 * binary chunks and calls `onLine` for each decoded line.
 *
 * Lines longer than `maxFrameBytes` trigger `onOverflow` and are discarded; this keeps
 * memory bounded for runaway processes (same limit as the MCP stdio transport).
 */
export function createSplitter(
  onLine: (line: string) => void,
  opts?: { maxFrameBytes?: number; onOverflow?: (bytes: number) => void },
): Splitter {
  const max = opts?.maxFrameBytes ?? MAX_FRAME_BYTES
  const onOverflow = opts?.onOverflow
  let pending: Array<Uint8Array> = []
  let pendingBytes = 0

  const receive = (line: Uint8Array) => {
    const text = decoder.decode(line.at(-1) === 13 ? line.subarray(0, -1) : line)
    if (text.trim() === "") return
    onLine(text)
  }

  const overflow = () => {
    const bytes = pendingBytes
    pending = []
    pendingBytes = 0
    onOverflow?.(bytes)
  }

  return {
    deliver(chunk: Uint8Array): void {
      let start = 0
      let newline = chunk.indexOf(10)
      while (newline !== -1) {
        const line = chunk.subarray(start, newline)
        const size = pendingBytes + line.length
        if (size > max) {
          overflow()
        } else {
          receive(pending.length === 0 ? line : Buffer.concat([...pending, line], size))
          pending = []
          pendingBytes = 0
        }
        start = newline + 1
        newline = chunk.indexOf(10, start)
      }
      if (start === chunk.length) return
      pendingBytes += chunk.length - start
      if (pendingBytes > max) {
        overflow()
        return
      }
      // A view is enough: the runtime hands out a fresh buffer for every pipe read.
      pending.push(start === 0 ? chunk : chunk.subarray(start))
    },

    flush(): void {
      if (pendingBytes === 0) return
      const joined = Buffer.concat(pending, pendingBytes)
      pending = []
      pendingBytes = 0
      const text = decoder.decode(joined.at(-1) === 13 ? joined.subarray(0, -1) : joined).trim()
      if (text.length > 0) onLine(text)
    },
  }
}
