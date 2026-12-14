// Attaches a preview of a message's first link (`chat.unfurl`): it reads the page, at most 512 KiB of it within
// `pageTimeoutMs`, and attaches its title, description, image and site (`attachPreview`, which acks the effect in its
// commit). A page that is not HTML, or that does not answer in time, gets no preview.
//
//   SNAPBACK6_URL=http://127.0.0.1:4400 SNAPBACK6_SERVICE_TOKEN=… bun workers/unfurl.mjs

import { EFFECTS, createServiceApi } from '../generated.ts';
import { logError, runFromEnvironment, watch } from './lib/service.mjs';

const PAGE_BYTES = 512 * 1024;

/**
 * Starts previewing links; `onSettled(effect, outcome, error?)` hears `previewed`, `no-link`, `no-page` (not an HTML
 * page that answered in time), `had-preview`, `gone` (the message no longer exists) or `failed`
 */
export function startUnfurl({ service, waitMs = 15_000, pageTimeoutMs = 5000, onSettled, onError = logError('unfurl') }) {
  const api = createServiceApi(service);
  return watch(service, { opTags: [EFFECTS.CHAT_UNFURL], acked: ['previewed'], onSettled, waitMs, onError }, async effect => {
    const { chat, key } = effect.payload;
    const { data } = await service.queryFn('messageText', { partition: `root:chats:${chat}`, key });
    if (!data?.row) {
      return 'gone';
    }
    const link = /https?:\/\/[^\s<>"']+/i.exec(data.row.body ?? '')?.[0];
    if (!link) {
      return 'no-link';
    }
    const preview = await read(link, pageTimeoutMs);
    if (!preview) {
      return 'no-page';
    }
    const attached = await api.ops.attachPreview(chat, { key, preview: JSON.stringify(preview) }, { ackEffectId: effect.effectId, leaseToken: effect.leaseToken });
    if (attached.accepted) {
      return 'previewed';
    }
    if (attached.code === 'HAS_PREVIEW') {
      return 'had-preview';
    }
    throw new Error(`attachPreview refused: ${attached.code} ${attached.detail ?? ''}`.trim());
  });
}

// The page's title, description, image and site, losing what it must to fit the message's 4,000 bytes; or null when
// it is not an HTML page that answers in time, or its preview does not fit even without its description and image
async function read(link, timeoutMs) {
  let response;
  try {
    response = await fetch(link, { redirect: 'follow', signal: AbortSignal.timeout(timeoutMs), headers: { accept: 'text/html' } });
  } catch {
    return null;
  }
  if (!response.ok || !(response.headers.get('content-type') ?? '').includes('text/html') || !response.body) {
    await response.body?.cancel();
    return null;
  }
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    while (size < PAGE_BYTES) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      chunks.push(value);
      size += value.byteLength;
    }
  } catch {
    return null;
  } finally {
    await reader.cancel().catch(() => {});
  }
  const html = new TextDecoder().decode(Buffer.concat(chunks).subarray(0, PAGE_BYTES));
  const meta = name => new RegExp(`<meta[^>]+(?:property|name)=["']${name}["'][^>]+content=["']([^"']*)["']`, 'i').exec(html)?.[1]
    ?? new RegExp(`<meta[^>]+content=["']([^"']*)["'][^>]+(?:property|name)=["']${name}["']`, 'i').exec(html)?.[1];
  const preview = {
    url: response.url,
    title: (meta('og:title') ?? /<title[^>]*>([^<]*)<\/title>/i.exec(html)?.[1]?.trim())?.slice(0, 300) ?? null,
    description: (meta('og:description') ?? meta('description'))?.slice(0, 500) ?? null,
    image: meta('og:image') ?? null,
    site: meta('og:site_name') ?? new URL(response.url).hostname,
  };
  // The first that fits: the whole preview, then without its description, without its image, without both
  const fits = candidate => new TextEncoder().encode(JSON.stringify(candidate)).length <= 4000;
  return [preview, { ...preview, description: null }, { ...preview, image: null }, { ...preview, description: null, image: null }].find(fits) ?? null;
}

if (import.meta.main) {
  runFromEnvironment('unfurl', service => startUnfurl({ service }));
}
