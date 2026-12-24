// The part of Bun's FFI peer.ts uses (its full types would replace Node's).
declare module 'bun:ffi' {
  export function dlopen(path: string, symbols: Record<string, { args: string[]; returns: string }>): { symbols: Record<string, (...args: any[]) => any> }
  export function ptr(view: ArrayBufferView): number
}
