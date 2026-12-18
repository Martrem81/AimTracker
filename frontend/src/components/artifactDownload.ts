/**
 * Handing a generated artifact to the browser as a file.
 *
 * Panels build their artifacts as plain `{ name, mime, content }` payloads and
 * never touch the DOM themselves: the page that mounts them decides whether a
 * download exists at all. This is the one place that turns such a payload into
 * a download, so the four surfaces that offer one behave the same way.
 *
 * Nothing is uploaded and no URL is left alive: the object URL is revoked as
 * soon as the anchor has been clicked.
 */

export interface DownloadableArtifact {
  /** File name the browser will propose, extension included. */
  name: string;
  /** MIME type of `content`. */
  mime: string;
  /** Whole file, already serialized by the domain that built it. */
  content: string;
}

export const downloadArtifact = (artifact: DownloadableArtifact): void => {
  if (typeof document === 'undefined' || typeof URL === 'undefined') return;
  const blob = new Blob([artifact.content], { type: artifact.mime });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = artifact.name;
  anchor.rel = 'noopener';
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  URL.revokeObjectURL(url);
};
