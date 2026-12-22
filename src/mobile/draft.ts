// A steer can still be in flight when a question expires or an upload finishes.
export function remainingText(current: string, submitted: string) {
  if (!submitted || !current.startsWith(submitted)) return current
  return current.slice(submitted.length).replace(/^\n\n/, '')
}

export function remainingImages(current: string[], submitted: string[]) {
  return current.filter((image) => !submitted.includes(image))
}
