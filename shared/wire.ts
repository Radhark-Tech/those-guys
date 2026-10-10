// Bytes between the page and the sidecar: the line is JSON, which has no bytes, so a Uint8Array (or Buffer) crosses as
// `{ $bytes: base64 }` and comes out a Uint8Array. Applied at the two ends only (bridge/tauri.ts, sidecar/host).

/** Bytes inside `v` (any depth of arrays and plain objects) as `{ $bytes }`. */
export function toWire(v: unknown): unknown {
  if (v instanceof Uint8Array) {
    let s = ''
    for (let i = 0; i < v.length; i += 0x8000) s += String.fromCharCode(...v.subarray(i, i + 0x8000))
    return { $bytes: btoa(s) }
  }
  if (Array.isArray(v)) return v.map(toWire)
  if (plain(v)) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, toWire(x)]))
  return v
}

/** `{ $bytes }` inside `v` back to Uint8Arrays. */
export function fromWire(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(fromWire)
  if (!plain(v)) return v
  if (typeof v.$bytes === 'string' && Object.keys(v).length === 1) return Uint8Array.from(atob(v.$bytes), (c) => c.charCodeAt(0))
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, fromWire(x)]))
}

const plain = (v: unknown): v is Record<string, unknown> => {
  if (typeof v !== 'object' || v === null) return false
  const proto = Object.getPrototypeOf(v)
  return proto === Object.prototype || proto === null
}
