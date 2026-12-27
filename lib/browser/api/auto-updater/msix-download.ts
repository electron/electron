import { posix } from 'path';
import { MIMEType } from 'util';

function hasMsixExtension(name: string) {
  return /\.msix(bundle)?$/i.test(name);
}

export function isMsixDownload(url: string, response: Response): boolean {
  const pathname = new URL(response.url || url).pathname;
  if (hasMsixExtension(pathname)) return true;
  if (!response.redirected || response.status !== 200 || posix.extname(pathname)) return false;

  // GitHub Releases redirects to an opaque asset URL with the original
  // filename in Content-Disposition. Prefer filename* over filename.
  const disposition = response.headers.get('content-disposition');
  if (disposition) {
    try {
      // Disposition parameters use the same quoting rules as MIME parameters.
      const { params } = new MIMEType(`application/${disposition}`);
      const encoded = params.get('filename*')?.match(/^utf-8'[^']*'(.*)$/i);
      const filename = encoded ? decodeURIComponent(encoded[1]) : params.get('filename');
      return filename !== null && hasMsixExtension(filename);
    } catch {
      return false;
    }
  }

  // Some CDNs serve the package as an unnamed binary blob. In that case
  // the original URL must identify an MSIX package.
  const contentType = response.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase();
  return contentType === 'application/octet-stream' && hasMsixExtension(new URL(url).pathname);
}
