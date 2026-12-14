import type { FormEvent } from 'react'
import { useState } from 'react'
import { readStoredH5Connection, saveAndVerifyH5Connection, saveAndVerifyWebAdminConnection } from '../../lib/desktopRuntime'
import { Button } from '@/components/ui/Button'
import { Input } from '@/components/ui/Input'
import { BrandSeal } from '@/components/composite/BrandSeal'
import { useTranslation } from '../../i18n'

type H5ConnectionViewProps = {
  initialServerUrl?: string | null
  error?: string | null
  connectionKind?: 'h5' | 'admin'
  onConnected: () => void
}

export function H5ConnectionView({
  initialServerUrl,
  error: initialError,
  connectionKind = 'h5',
  onConnected,
}: H5ConnectionViewProps) {
  const t = useTranslation()
  const adminConnection = connectionKind === 'admin'
  const textKey = adminConnection ? 'webAdminConnect' : 'h5Connect'
  const [serverUrl, setServerUrl] = useState(initialServerUrl ?? '')
  const [token, setToken] = useState('')
  const [error, setError] = useState(initialError ?? '')
  const [submitting, setSubmitting] = useState(false)
  const remembered = readStoredH5Connection()
  const canRetry = !adminConnection && remembered.token && remembered.serverUrl === serverUrl.trim().replace(/\/$/, '')

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    setSubmitting(true)
    setError('')

    try {
      if (adminConnection) {
        await saveAndVerifyWebAdminConnection(token)
      } else {
        await saveAndVerifyH5Connection(serverUrl, token)
      }
      onConnected()
    } catch (submitError) {
      setError(
        submitError instanceof Error ? submitError.message : t(`${textKey}.failed`),
      )
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <div className="animate-screen-pop app-shell-viewport v6c-ambient-shell flex items-center justify-center px-6">
      <section
        data-testid="h5-connection-card"
        className="dialog-glass w-full max-w-[400px] rounded-[var(--radius-3xl)] px-6 pb-6 pt-7"
      >
        <div className="mb-5 flex flex-col items-center gap-3 text-center">
          <BrandSeal size="lg" />
          <h1 className="mt-1 text-[18px] font-semibold leading-snug tracking-tight text-[var(--color-text-primary)]">
            {t(`${textKey}.title`)}
          </h1>
          <p className="text-[13px] leading-6 text-[var(--color-text-tertiary)]">
            {t(`${textKey}.subtitle`)}
          </p>
        </div>

        <form className="space-y-4" onSubmit={handleSubmit}>
          {!adminConnection && (
            <Input
              label={t('h5Connect.serverUrl')}
              placeholder="https://chat.example.com"
              value={serverUrl}
              onChange={(event) => setServerUrl(event.target.value)}
              autoComplete="url"
              required
            />
          )}
          <Input
            label={t(`${textKey}.token`)}
            type="password"
            placeholder={adminConnection ? 'cch_srv_...' : 'h5_...'}
            value={token}
            onChange={(event) => setToken(event.target.value)}
            autoComplete="current-password"
            aria-describedby={error ? 'h5-connection-error' : undefined}
            required
          />

          {error ? (
            <div
              id="h5-connection-error"
              role="alert"
              className="rounded-[var(--radius-md)] bg-[var(--color-error-container)] px-3 py-2 text-[13px] text-[var(--color-on-error-container)]"
            >
              {error}
            </div>
          ) : null}

          <Button type="submit" size="lg" className="w-full" loading={submitting}>
            {t('h5Connect.submit')}
          </Button>
          {canRetry && <Button type="button" variant="secondary" className="w-full" disabled={submitting} onClick={async () => {
            setSubmitting(true)
            setError('')
            try {
              await saveAndVerifyH5Connection(serverUrl, remembered.token!)
              onConnected()
            } catch (retryError) {
              setError(retryError instanceof Error ? retryError.message : t('h5Connect.failed'))
            } finally { setSubmitting(false) }
          }}>{t('common.retry')}</Button>}
        </form>
      </section>
    </div>
  )
}
