/** Browser multipart transfer. XHR reports wire bytes, including multipart overhead.
 * The canonical same-origin endpoint must not redirect (XHR has no redirect:error option).
 * Split-origin deployments use fetch with redirect:error in the API client instead.
 */
export interface BrowserUploadProgress { loaded: number; total?: number }
export interface BrowserUploadOptions {
  signal?: AbortSignal;
  onProgress?: (progress: BrowserUploadProgress) => void;
}
export const BROWSER_PLUGIN_INSTALL_ENDPOINT = '/infra/browsers/plugins/install';

export function validUploadProgress(loaded: number, total?: number): BrowserUploadProgress | undefined {
  if (!Number.isSafeInteger(loaded) || loaded < 0) return undefined;
  if (total !== undefined && (!Number.isSafeInteger(total) || total <= 0 || loaded > total)) return undefined;
  return total === undefined ? { loaded } : { loaded, total };
}

export function uploadBrowserMultipart(url: URL, origin: string, body: FormData, headers: Headers,
  options: BrowserUploadOptions = {}, createXhr: () => XMLHttpRequest = () => new XMLHttpRequest()): Promise<Response> {
  if (url.origin !== origin || !['http:', 'https:'].includes(url.protocol) ||
      url.pathname !== `/api${BROWSER_PLUGIN_INSTALL_ENDPOINT}` || url.search || url.hash || url.username || url.password)
    return Promise.reject(new Error('UPLOAD_ENDPOINT_INVALID'));
  if (options.signal?.aborted) return Promise.reject(new DOMException('Upload stopped', 'AbortError'));
  return new Promise<Response>((resolve, reject) => {
    const xhr = createXhr();
    let settled = false;
    const abort = () => { xhr.abort(); finish(undefined, new DOMException('Upload stopped', 'AbortError')); };
    function finish(response?: Response, error?: unknown) {
      if (settled) return;
      settled = true;
      options.signal?.removeEventListener('abort', abort);
      xhr.upload.onprogress = null;
      xhr.onload = xhr.onerror = xhr.onabort = xhr.ontimeout = null;
      if (response) resolve(response); else reject(error);
    }
    try {
      xhr.open('POST', url.href);
      // Browser must generate Content-Type and Content-Length from the actual FormData.
      headers.forEach((value, key) => {
        if (key !== 'content-type' && key !== 'content-length') xhr.setRequestHeader(key, value);
      });
      xhr.upload.onprogress = event => {
        const progress = validUploadProgress(event.loaded, event.lengthComputable ? event.total : undefined);
        if (progress && !settled) options.onProgress?.(progress);
      };
      xhr.onload = () => {
        try {
          // Diagnostic only: XHR has already followed redirects by this point. No success is trusted from a different endpoint.
          if (!xhr.responseURL || new URL(xhr.responseURL).href !== url.href) throw new Error('UPLOAD_UNEXPECTED_RESPONSE_URL');
          const responseHeaders = new Headers();
          for (const name of ['Content-Type', 'Retry-After']) {
            const value = xhr.getResponseHeader(name); if (value !== null) responseHeaders.set(name, value);
          }
          finish(new Response([204, 205, 304].includes(xhr.status) ? null : xhr.responseText,
            { status: xhr.status, headers: responseHeaders }));
        } catch (error) { finish(undefined, error); }
      };
      xhr.onerror = () => finish(undefined, new Error('UPLOAD_NETWORK_ERROR'));
      xhr.ontimeout = () => finish(undefined, new Error('UPLOAD_TIMEOUT'));
      xhr.onabort = () => finish(undefined, new DOMException('Upload stopped', 'AbortError'));
      options.signal?.addEventListener('abort', abort, { once: true });
      xhr.send(body);
    } catch (error) { finish(undefined, error); }
  });
}
