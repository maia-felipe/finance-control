import { useEffect, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import { usePlaidLink } from 'react-plaid-link'
import type { PlaidLinkOnSuccessMetadata } from 'react-plaid-link'
import { toast } from '../../lib/toast'

interface PlaidLinkProps {
  token: string
  /** Both can be null when renewing, which needs neither. */
  onSuccess: (publicToken: string | null, institution: PlaidLinkOnSuccessMetadata['institution']) => void
  onClose: () => void
}

/** Opens Plaid's own window as soon as it is ready. Renders nothing itself. */
export function PlaidLink({ token, onSuccess, onClose }: PlaidLinkProps) {
  const { t } = useTranslation()
  const opened = useRef(false)

  const { open, ready, error } = usePlaidLink({
    token,
    onSuccess: (publicToken, { institution }) => onSuccess(publicToken, institution),
    onExit: exitError => {
      if (exitError) toast.error(t('bank.errors.unexpected'))
      onClose()
    },
  })

  useEffect(() => {
    if (!ready || opened.current) return
    opened.current = true
    open()
  }, [ready, open])

  useEffect(() => {
    if (!error) return
    toast.error(t('bank.errors.unexpected'))
    onClose()
  }, [error, onClose, t])

  return null
}
