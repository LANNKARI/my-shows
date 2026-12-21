import Link from "next/link";
import { useEffect } from "react";
import { prepareImages } from "@/lib/prepare-images";
import "./games.css";

export function useGamePreview(preview?: string | string[]) {
  const sources = typeof preview === "string" ? [preview] : preview;
  const first = sources?.[0],
    second = sources?.[1];
  useEffect(() => {
    if (!first) return;
    const controller = new AbortController();
    // Speculative loads must never block play. Retry normally on navigation.
    void prepareImages([first, second], controller.signal).catch(() => {});
    return () => controller.abort();
  }, [first, second]);
}

export function GameHeader({
  title,
  current,
  total,
  reward,
}: {
  title: string;
  current: number;
  total: number;
  reward: string;
}) {
  return (
    <>
      <div className="game-line">
        <Link href="/rewards">←　Центр наград</Link>
        <strong>{reward}</strong>
      </div>
      <div className="game-line">
        <h1>{title}</h1>
        <span>
          {current} <small>/ {total}</small>
        </span>
      </div>
      <div
        className="game-progress"
        role="progressbar"
        aria-label="Раунд"
        aria-valuenow={current}
        aria-valuemin={0}
        aria-valuemax={total}
      >
        {Array.from({ length: total }, (_, i) => (
          <i key={i} data-active={i < current} />
        ))}
      </div>
    </>
  );
}
