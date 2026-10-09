// The shell hands the sidecar where its resources are, as Electron did.
declare namespace NodeJS {
  interface Process {
    resourcesPath: string
  }
}
