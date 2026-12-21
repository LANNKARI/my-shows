"use client";

import { useAccount } from "@/components/AccountAccess";
import { tmdbImageUrl } from "@/lib/tmdb-image";
import { prepareImages } from "@/lib/prepare-images";
import React, { useEffect, useState, useCallback, useRef } from "react";
import Link from "next/link";

import { GameHeader, useGamePreview } from "../GameHeader";
interface MovieData {
  id: number;
  title: string;
  posterUrl: string;
  rating?: number;
  year?: string;
}

interface GameRoundData {
  preview?: string[];
  reward?: number;
  practice?: boolean;
  practiceAvailable?: boolean;
  roundId: string;
  bank: number;
  phase: "question" | "answered" | "failed" | "paid";
  limitReached: boolean;
  message?: string;
  attemptsLeft: number;
  round: number;
  questionType: "rating" | "year";
  rewardForRound: number;
  leftMovie: MovieData;
  rightMovie: MovieData;
}

async function fetchGameRound(signal?: AbortSignal): Promise<GameRoundData> {
  const res = await fetch("/api/higher-lower", { signal });
  const json = await res.json();
  if (!res.ok) throw new Error(json.error || "Не удалось загрузить игру");
  await prepareRoundImages(json, signal);
  return json;
}

async function prepareRoundImages(json: GameRoundData, signal?: AbortSignal) {
  if (!json.limitReached && json.phase !== "paid") {
    await prepareImages(
      [json.leftMovie?.posterUrl, json.rightMovie?.posterUrl],
      signal,
    );
  }
}

export default function HigherLowerPage() {
  const { account } = useAccount();
  const [data, setData] = useState<GameRoundData | null>(null);
  useGamePreview(data?.preview);
  const [loading, setLoading] = useState(true);
  const [currentRound, setCurrentRound] = useState(1);
  const [accumulatedBank, setAccumulatedBank] = useState(0);
  const rewardFactor = account?.premium.active && !data?.practice ? 2 : 1;
  const displayedBank = accumulatedBank * rewardFactor;

  const [hasAnswered, setHasAnswered] = useState(false);
  const [isCorrect, setIsCorrect] = useState<boolean | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [cashoutDone, setCashoutDone] = useState(false);

  const [error, setError] = useState<string | null>(null);
  const actionPending = useRef(false);

  const applyRound = useCallback((json: GameRoundData) => {
    setData(json);
    setCurrentRound(json.round || 1);
    setAccumulatedBank(json.bank || 0);
    setHasAnswered(["answered", "failed", "paid"].includes(json.phase));
    setIsCorrect(json.phase === "question" ? null : json.phase !== "failed");
    setCashoutDone(json.phase === "paid");
  }, []);

  const loadRound = useCallback(
    async (signal?: AbortSignal) => {
      try {
        const json = await fetchGameRound(signal);
        if (!signal?.aborted) applyRound(json);
      } catch (e) {
        if (!signal?.aborted)
          setError(e instanceof Error ? e.message : "Ошибка сети");
      } finally {
        if (!signal?.aborted) setLoading(false);
      }
    },
    [applyRound],
  );

  useEffect(() => {
    const controller = new AbortController();
    fetchGameRound(controller.signal)
      .then((json) => {
        if (!controller.signal.aborted) applyRound(json);
      })
      .catch((e: Error) => {
        if (!controller.signal.aborted) setError(e.message);
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [applyRound]);

  const requestAction = async (action: string, choice?: "higher" | "lower") => {
    if (actionPending.current || !data) return;
    actionPending.current = true;
    setSubmitting(true);
    setError(null);
    try {
      const res = await fetch("/api/higher-lower", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action, roundId: data.roundId, choice }),
      });
      const json = await res.json();
      if (!res.ok)
        throw new Error(json.error || "Не удалось выполнить действие");
      if (json.phase === "question") await prepareRoundImages(json);
      applyRound(json);
      if (json.phase === "paid")
        window.dispatchEvent(new Event("popcorn-updated"));
    } catch (e) {
      setError(e instanceof Error ? e.message : "Ошибка сети");
    } finally {
      actionPending.current = false;
      setSubmitting(false);
    }
  };

  const handleChoice = (choice: "higher" | "lower") => {
    if (!hasAnswered) void requestAction("answer", choice);
  };
  const handleCashout = () => {
    void requestAction("cashout");
  };
  const handleRestart = () => {
    void requestAction("restart");
  };
  const handleNextRound = () => {
    void requestAction("next");
  };

  if (loading) {
    return (
      <div className="max-w-4xl mx-auto py-20 px-4 text-center space-y-4">
        <div className="w-10 h-10 border-4 border-amber-500 border-t-transparent rounded-full animate-spin mx-auto" />
        <p className="text-xs text-neutral-400">
          Подбираем сбалансированную пару фильмов...
        </p>
      </div>
    );
  }

  if (error || !data) {
    return (
      <div className="max-w-md mx-auto py-16 text-center space-y-5">
        <p role="alert" className="text-neutral-300">
          {error || "Не удалось загрузить игру"}
        </p>
        <button
          type="button"
          onClick={() => {
            setLoading(true);
            setError(null);
            void loadRound();
          }}
          className="btn btn-primary"
        >
          Попробовать ещё раз
        </button>
        <Link href="/rewards" className="block text-blue-400">
          Вернуться в центр наград
        </Link>
      </div>
    );
  }

  if (data?.limitReached || cashoutDone) {
    return (
      <div className="max-w-md mx-auto py-16 px-4 text-center space-y-5">
        <div className="text-6xl animate-bounce">
          {cashoutDone ? "🏆" : "🛑"}
        </div>
        <h1 className="text-2xl font-black">
          {cashoutDone ? "Отличный куш!" : "Игра на сегодня завершена"}
        </h1>
        <p className="text-xs text-neutral-400 leading-relaxed">
          {cashoutDone
            ? data?.practice
              ? "Тренировка завершена. Валюта не начисляется."
              : `Начислено +${data?.reward ?? 0} 🍿 на баланс.`
            : data?.message || "Вы исчерпали все 5 попыток на сегодня."}
        </p>
        {data?.practiceAvailable && (
          <button
            type="button"
            className="btn btn-secondary"
            disabled={submitting}
            onClick={() => void requestAction("practice")}
          >
            Сыграть ещё
          </button>
        )}
        <div className="pt-2">
          <Link
            href="/rewards"
            className="inline-flex items-center gap-2 px-6 py-3 bg-amber-500 hover:bg-amber-400 text-black font-bold rounded-xl text-xs transition-transform hover:scale-105 shadow-lg shadow-amber-500/20"
          >
            <span>← Вернуться в центр наград</span>
          </Link>
        </div>
      </div>
    );
  }

  const { questionType, leftMovie, rightMovie } = data!;

  return (
    <div className="game-shell">
      <GameHeader
        title={
          questionType === "rating"
            ? "Рейтинг фильма справа"
            : "Когда вышел фильм справа?"
        }
        current={currentRound}
        total={5}
        reward={
          data.practice
            ? "Тренировка"
            : `+${rewardFactor} 🍿 · Банк: ${displayedBank} 🍿`
        }
      />
      <div className="game-card">
        <div className="game-pair">
          {[leftMovie, rightMovie].map((movie, i) => (
            <div key={i}>
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img
                key={movie.posterUrl}
                src={tmdbImageUrl(movie.posterUrl)}
                alt={movie.title}
              />
              <h2>{movie.title}</h2>
              <strong>
                {i && !hasAnswered
                  ? "?"
                  : questionType === "rating"
                    ? `★ ${movie.rating}`
                    : movie.year}
              </strong>
            </div>
          ))}
        </div>
        {!hasAnswered ? (
          <div className="game-options duel-actions">
            <button
              className="quiz-option"
              disabled={submitting}
              onClick={() => handleChoice("higher")}
            >
              <b>▲</b> {questionType === "rating" ? "ВЫШЕ" : "ПОЗЖЕ"}
            </button>
            <button
              className="quiz-option"
              disabled={submitting}
              onClick={() => handleChoice("lower")}
            >
              <b>▼</b> {questionType === "rating" ? "НИЖЕ" : "РАНЬШЕ"}
            </button>
          </div>
        ) : (
          <div className="text-center p-4 space-y-3">
            <p role="status">{isCorrect ? "Верно!" : "Ошибка! Банк сгорел."}</p>
            <div className="flex flex-wrap gap-3 justify-center">
              {isCorrect ? (
                <>
                  <button
                    className="btn btn-primary"
                    disabled={submitting}
                    onClick={handleNextRound}
                  >
                    Продолжить → Раунд {currentRound + 1}
                  </button>
                  <button
                    className="btn btn-secondary"
                    disabled={submitting}
                    onClick={handleCashout}
                  >
                    {data.practice
                      ? "Завершить"
                      : `💰 Забрать ${displayedBank} 🍿 и завершить`}
                  </button>
                </>
              ) : (
                <button
                  className="btn btn-primary"
                  disabled={submitting}
                  onClick={handleRestart}
                >
                  Попробовать снова
                </button>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
