import { useEffect, useState } from "react";
import { parseAttachmentUrl } from "@pizza-bot/core";
import type { ApiClient } from "@/api-client";

export function loadAttachmentObjectUrl(
  id: string,
  client: Pick<ApiClient, "fetchAttachment">,
  onSrc: (src: string | undefined) => void,
): () => void {
  let active = true;
  let objectUrl: string | undefined;
  void client
    .fetchAttachment(id)
    .then((blob) => {
      if (!active) return;
      objectUrl = URL.createObjectURL(blob);
      onSrc(objectUrl);
    })
    .catch(() => {
      if (active) onSrc(undefined);
    });
  return () => {
    active = false;
    if (objectUrl) URL.revokeObjectURL(objectUrl);
  };
}

// Attachment routes require the bearer token, so fetch through the client and
// hand the view an object URL rather than pointing <img>/<a> at the raw route
// (which the browser requests without the Authorization header).
export function useAttachmentSrc(
  url: string,
  client: Pick<ApiClient, "fetchAttachment">,
): string | undefined {
  const id = parseAttachmentUrl(url);
  // Keyed by what was loaded so the render that switches id or client drops the
  // old object URL before the effect cleanup revokes it.
  const [loaded, setLoaded] = useState<{ id: string; client: object; src: string | undefined }>();

  useEffect(() => {
    if (!id) return;
    const release = loadAttachmentObjectUrl(id, client, (src) => setLoaded({ id, client, src }));
    return () => {
      setLoaded(undefined);
      release();
    };
  }, [client, id]);

  if (!id) return url;
  return loaded?.id === id && loaded.client === client ? loaded.src : undefined;
}
