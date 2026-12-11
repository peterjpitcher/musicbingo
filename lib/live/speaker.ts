import type { PlaybackDevice } from "@/lib/live/types";

/**
 * The name of the device Spotify is actually playing on when it is not the
 * pinned speaker, else null. Nothing is pinned, nothing is active, or the
 * active device has no id: no warning, since we cannot tell.
 */
export function speakerMismatch(
  pinned: PlaybackDevice | null | undefined,
  activeDevice: { id: string | null; name: string } | null | undefined
): string | null {
  if (!pinned || !activeDevice || !activeDevice.id) return null;
  return activeDevice.id === pinned.id ? null : activeDevice.name;
}
