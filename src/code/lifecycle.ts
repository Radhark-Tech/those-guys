type CloseHook = (pid: string) => boolean | Promise<boolean>

const hooks = new Set<CloseHook>()

export const onProjectClose = (hook: CloseHook) => (hooks.add(hook), () => hooks.delete(hook))

export async function closeProjectCode(pid: string): Promise<boolean> {
  for (const hook of hooks) if (!(await hook(pid))) return false
  return true
}
