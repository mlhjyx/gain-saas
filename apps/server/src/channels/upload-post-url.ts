export function uploadPostConfiguredUrl(value: string): URL {
  const url = URL.parse(value);
  const loopback = url?.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (!url || (!loopback && url.protocol !== 'https:') || url.username || url.password) {
    throw new Error('UPLOAD_POST_URL_INVALID');
  }
  return url;
}
