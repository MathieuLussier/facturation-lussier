import { isIPv4 } from 'node:net';

/** Express compare le pair TCP à cette adresse pour déterminer req.ip. */
export function trustedCaddyAddress(address: string | undefined): string | false {
  if (address === undefined) return false;
  if (!isIPv4(address)) throw new Error('TRUSTED_CADDY_IPV4 doit être une adresse IPv4 unique.');
  return address;
}
