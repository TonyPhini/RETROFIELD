/// Un file a pezzi in Base64, uno alla volta: una mappa offline può pesare centinaia di MB, e non
/// deve stare tutta in una stringa. Lo usa `invokeBytes` (invoke.ts) su Android.
export async function* base64Parts(blob: Blob, size = 3 << 20): AsyncGenerator<{ offset: number; dataB64: string }> {
  for (let offset = 0; offset < blob.size; offset += size) {
    const bytes = new Uint8Array(await blob.slice(offset, offset + size).arrayBuffer());
    let text = '';
    // `fromCharCode` accetta un numero limitato di argomenti.
    for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    yield { offset, dataB64: btoa(text) };
  }
}
