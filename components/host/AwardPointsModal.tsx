"use client";

import { useMemo, useRef, useState } from "react";
import { isRepeatAward, noteAward, type AwardHistory } from "@/lib/live/awardGuard";
import type { LiveTeamScore } from "@/lib/live/types";
import { buttonClass } from "@anchor-nights/kit/ui";

export type AwardPreset = {
  label: string;
  points: number;
};

type AwardPointsModalProps = {
  open: boolean;
  teams: LiveTeamScore[];
  presets: AwardPreset[];
  /** Default for the free-typed bonus box: the active game's configured challenge bonus. */
  defaultBonusPoints?: number;
  onClose: () => void;
  onAddTeam: (name: string) => void;
  onRemoveTeam: (teamId: string) => void;
  /** Returns false when the award was not taken (no control). */
  onAward: (team: LiveTeamScore, points: number, label: string) => boolean | void;
};

export function AwardPointsModal({
  open,
  teams,
  presets,
  defaultBonusPoints,
  onClose,
  onAddTeam,
  onRemoveTeam,
  onAward,
}: AwardPointsModalProps): React.JSX.Element | null {
  const [teamName, setTeamName] = useState("");
  const [bonusInputsByTeam, setBonusInputsByTeam] = useState<Record<string, string>>({});
  // What the last press did, so the host sees it landed without looking at the TV.
  const [lastAward, setLastAward] = useState<string>("");
  const historyRef = useRef<AwardHistory>({});
  const sortedTeams = useMemo(
    () => [...teams].sort((a, b) => a.name.localeCompare(b.name)),
    [teams]
  );

  if (!open) return null;

  function award(team: LiveTeamScore, points: number, label: string): void {
    const now = Date.now();
    if (
      isRepeatAward(historyRef.current, team.id, label, now) &&
      !window.confirm(`${team.name} already got ${label} in the last two minutes. Award it again?`)
    ) {
      setLastAward(`Not awarded again: ${label} to ${team.name}.`);
      return;
    }
    if (onAward(team, points, label) === false) {
      setLastAward("Not awarded: this console is not in control.");
      return;
    }
    historyRef.current = noteAward(historyRef.current, team.id, label, now);
    setLastAward(`Awarded ${label} +${points} to ${team.name}.`);
  }

  function submitTeam(): void {
    const name = teamName.trim();
    if (!name) return;
    onAddTeam(name);
    setTeamName("");
  }

  return (
    <div className="score-modal-backdrop" role="dialog" aria-modal="true" aria-label="Award points">
      <div className="score-modal">
        <div className="score-modal-head">
          <div>
            <h2>Award Points</h2>
            <p>Add teams, then tap the correct award for the team that won it.</p>
          </div>
          <button type="button" className={buttonClass({ variant: "outline", size: "sm" })} onClick={onClose}>
            Close
          </button>
        </div>

        <p className="score-last-award" role="status" aria-live="polite">
          {lastAward}
        </p>

        <div className="score-add-row">
          <input
            value={teamName}
            onChange={(e) => setTeamName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") submitTeam();
            }}
            placeholder="Team name"
          />
          <button type="button" className={buttonClass({ variant: "primary", size: "sm" })} onClick={submitTeam}>
            Add Team
          </button>
        </div>

        {sortedTeams.length === 0 ? (
          <div className="score-empty">
            Add team names before the first quiz or as players arrive.
          </div>
        ) : (
          <div className="score-team-list">
            {sortedTeams.map((team) => (
              <TeamScoreRow
                key={team.id}
                team={team}
                presets={presets}
                bonusInput={bonusInputsByTeam[team.id] ?? String(defaultBonusPoints ?? 10)}
                onBonusInput={(value) =>
                  setBonusInputsByTeam((prev) => ({ ...prev, [team.id]: value }))
                }
                onAward={award}
                onRemoveTeam={onRemoveTeam}
              />
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

function TeamScoreRow({
  team,
  presets,
  bonusInput,
  onBonusInput,
  onAward,
  onRemoveTeam,
}: {
  team: LiveTeamScore;
  presets: AwardPreset[];
  bonusInput: string;
  onBonusInput: (value: string) => void;
  onAward: (team: LiveTeamScore, points: number, label: string) => void;
  onRemoveTeam: (teamId: string) => void;
}): React.JSX.Element {
  const bonusPoints = Number.parseInt(bonusInput, 10);
  const canAwardBonus = Number.isFinite(bonusPoints) && bonusPoints > 0;

  return (
    <div className="score-team-row">
      <div className="score-team-main">
        <div className="score-team-name">{team.name}</div>
        <div className="score-team-total">{team.score} pts</div>
      </div>
      <div className="score-actions">
        {presets.map((preset) => (
          <button
            type="button"
            className={buttonClass({ variant: "primary", size: "sm" })}
            key={`${team.id}-${preset.label}`}
            onClick={() => onAward(team, preset.points, preset.label)}
          >
            {preset.label} +{preset.points}
          </button>
        ))}
        <input
          className="score-team-bonus"
          type="number"
          min={1}
          step={1}
          value={bonusInput}
          onChange={(e) => onBonusInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && canAwardBonus) {
              onAward(team, bonusPoints, "Bonus");
            }
          }}
          aria-label={`Bonus points for ${team.name}`}
        />
        <button
          type="button"
          className={buttonClass({ variant: "primary", size: "sm" })}
          disabled={!canAwardBonus}
          onClick={() => onAward(team, bonusPoints, "Bonus")}
        >
          Bonus +{canAwardBonus ? bonusPoints : 0}
        </button>
        <button
          type="button"
          className={buttonClass({ variant: "outline", size: "sm" })}
          onClick={() => onRemoveTeam(team.id)}
          title={`Remove ${team.name}`}
        >
          Remove
        </button>
      </div>
    </div>
  );
}
