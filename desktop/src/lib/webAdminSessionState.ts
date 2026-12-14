let webAdminSession = false

export function isWebAdminSession(): boolean {
  return webAdminSession
}

export function setWebAdminSession(enabled: boolean): void {
  webAdminSession = enabled
}
