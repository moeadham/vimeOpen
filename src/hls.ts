export function hlsReferences(manifest: string): string[] {
  const references: string[] = [];
  for (const rawLine of manifest.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (!line.startsWith("#")) {
      references.push(line);
      continue;
    }
    for (const match of line.matchAll(/\bURI="([^"]+)"/g)) {
      if (match[1]) references.push(match[1]);
    }
  }
  return references;
}

export function resolveHlsReference(parentKey: string, reference: string, allowedPrefix: string): string {
  if (!reference || reference.startsWith("/") || /^[A-Za-z][A-Za-z0-9+.-]*:/.test(reference)) {
    throw new Error(`Unsafe HLS reference: ${reference}`);
  }
  const resolved = new URL(reference, `https://hls.invalid/${parentKey}`);
  const key = decodeURIComponent(resolved.pathname.replace(/^\/+/, ""));
  if (!key.startsWith(allowedPrefix) || key.includes("\0")) {
    throw new Error(`HLS reference escapes its version: ${reference}`);
  }
  return key;
}
