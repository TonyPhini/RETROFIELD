// Quali indirizzi stanno nella rete locale (ricevitore Wi-Fi, server in ufficio): per
// raggiungerli Android 17 vuole un permesso, che si chiede in invoke.ts.

/// Il nome o l'indirizzo IP dentro un URL, o il testo così com'è se non è un URL.
export function hostOf(address: string): string {
  try {
    return address.includes('://') ? new URL(address).hostname : address;
  } catch {
    return ''; // scritto male: lo segnala chi si collega
  }
}

/// Indirizzi privati, nomi senza punto o con un suffisso di casa.
export function isLocalAddress(address: string): boolean {
  const h = hostOf(address).trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (/^(f[cd][0-9a-f]{2}|fe[89ab][0-9a-f]):/.test(h)) return true;
  const ip = /^(\d+)\.(\d+)\.\d+\.\d+$/.exec(h);
  if (ip) {
    const [a, b] = [Number(ip[1]), Number(ip[2])];
    return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127);
  }
  if (h === 'localhost' || h.includes(':')) return false;
  return !!h && (!h.includes('.') || /\.(local|lan|home|internal|localdomain|home\.arpa|fritz\.box)$/.test(h));
}
