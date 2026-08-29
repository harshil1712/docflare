import { createKumoToastManager } from '@cloudflare/kumo'

/**
 * Module-scope toast manager so non-React code paths (upload fetch handlers)
 * can dispatch toasts through the same <Toasty> provider mounted in the root.
 */
export const appToast = createKumoToastManager()
