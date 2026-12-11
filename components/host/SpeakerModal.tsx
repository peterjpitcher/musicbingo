"use client";

import { useCallback, useEffect, useState } from "react";
import { buttonClass } from "@anchor-nights/kit/ui";

import type { PlaybackDevice } from "@/lib/live/types";

type ListedDevice = {
  id: string;
  name: string;
  type: string;
  isActive: boolean;
  isRestricted: boolean;
};

type SpeakerModalProps = {
  open: boolean;
  pinned: PlaybackDevice | null;
  onClose: () => void;
  onPick: (device: PlaybackDevice | null) => void;
};

/**
 * Lets the host pin the Spotify app the music must play on (the laptop in the
 * cupboard). Devices are fetched when the modal opens, never on page load.
 */
export function SpeakerModal({ open, pinned, onClose, onPick }: SpeakerModalProps): React.JSX.Element | null {
  const [devices, setDevices] = useState<ListedDevice[]>([]);
  const [loading, setLoading] = useState(false);
  const [problem, setProblem] = useState("");

  const refresh = useCallback(async (): Promise<void> => {
    setLoading(true);
    setProblem("");
    try {
      const res = await fetch("/api/spotify/live/devices", { cache: "no-store" });
      if (!res.ok) {
        const text = await res.text().catch(() => "");
        setProblem(text.trim() ? text.trim().split("\n")[0] : "Could not list Spotify devices.");
        setDevices([]);
        return;
      }
      const data = (await res.json()) as { devices?: ListedDevice[] };
      setDevices(Array.isArray(data.devices) ? data.devices : []);
    } catch {
      setProblem("Could not list Spotify devices.");
      setDevices([]);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (open) void refresh();
  }, [open, refresh]);

  if (!open) return null;

  return (
    <div className="score-modal-backdrop" role="dialog" aria-modal="true" aria-label="Choose speaker">
      <div className="score-modal">
        <div className="score-modal-head">
          <div>
            <h2>Choose Speaker</h2>
            <p>Pick the laptop in the cupboard so the music never plays from your phone.</p>
          </div>
          <button type="button" className={buttonClass({ variant: "outline", size: "sm" })} onClick={onClose}>
            Close
          </button>
        </div>

        <div className="score-add-row">
          <div>{pinned ? `Pinned: ${pinned.name}` : "No speaker pinned"}</div>
          <div className="score-actions">
            <button
              type="button"
              className={buttonClass({ variant: "outline", size: "sm" })}
              onClick={() => void refresh()}
              disabled={loading}
            >
              {loading ? "Looking..." : "Refresh"}
            </button>
            <button
              type="button"
              className={buttonClass({ variant: "outline", size: "sm" })}
              onClick={() => {
                onPick(null);
                onClose();
              }}
              disabled={!pinned}
            >
              Clear
            </button>
          </div>
        </div>

        {problem ? <div className="score-empty">{problem}</div> : null}
        {!problem && !loading && devices.length === 0 ? (
          <div className="score-empty">
            No Spotify apps are open. Open Spotify on the laptop, then press Refresh.
          </div>
        ) : null}

        <div className="score-team-list">
          {devices.map((device) => (
            <div className="score-team-row" key={device.id}>
              <div className="score-team-main">
                <div className="score-team-name">{device.name}</div>
                <div className="score-team-total">
                  {device.type}
                  {device.isActive ? " · playing now" : ""}
                  {pinned?.id === device.id ? " · pinned" : ""}
                </div>
              </div>
              <div className="score-actions">
                <button
                  type="button"
                  className={buttonClass({ variant: "primary", size: "sm" })}
                  disabled={device.isRestricted}
                  title={device.isRestricted ? "Spotify does not let apps control this device." : undefined}
                  onClick={() => {
                    onPick({ id: device.id, name: device.name, type: device.type });
                    onClose();
                  }}
                >
                  {device.isRestricted ? "Not available" : "Use this speaker"}
                </button>
              </div>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
